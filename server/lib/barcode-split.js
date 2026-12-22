// @ts-check
/**
 * 拍摄流程第一段：从一堆拍摄原图里按「条码照片」切出产品分组。
 *
 * 现场约定：摄影师随手建一个文件夹，把当天所有照片都丢进去；每拍完一个产品，
 * 先拍一张黄色送货单（条码），再拍这个产品。因此：
 *   - 大片黄色的照片 = 条码照片；
 *   - 两张条码照片之间的照片 = 前一张条码对应的产品；
 *   - 条码照片本身不属于任何产品，不进入产品文件夹。
 *
 * 这里只做「读目录 + 判黄 + OCR + 分组 + 建议日期」，不落盘、不移动原图；
 * 真正复制由 routes/barcode.js 完成，方便单测与失败重试。
 */
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import zxing from '@zxing/library';
import { parseExif } from './exif.js';
import { ocrImage } from './ocr.js';

const { MultiFormatReader, RGBLuminanceSource, BinaryBitmap, HybridBinarizer, DecodeHintType, BarcodeFormat } =
  zxing;

/** 条码流程认的照片扩展名（扫描 / 列图 / 接口校验共用这一份） */
export const PHOTO_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.bmp', '.tif', '.tiff', '.heic', '.heif']);

/** 跳过这些子目录：系统垃圾夹和挂载缓存里的同名目录都不是素材 */
export const SKIP_SUBDIR_RE = /^(node_modules|@eadir|system volume information|\$recycle\.bin)$/i;
/**
 * 编码夹（45661-Y01Y0001-QD08）：哪怕图都放在机位子目录里也算同一个产品。
 * 后半段必须带字母 —— 否则 2026-10-28 这种日期夹会被误认成编码，整批产品夹都被它挡住。
 */
export const CODE_DIR_RE = /^\d{4,6}(?:-[A-Za-z0-9]*[A-Za-z][A-Za-z0-9]*)+$/;

/** 面单上常见一维码：Code128 为主，其余一并交给 zxing 尝试 */
const DECODE_HINTS = new Map();
DECODE_HINTS.set(DecodeHintType.TRY_HARDER, true);
DECODE_HINTS.set(DecodeHintType.POSSIBLE_FORMATS, [
  BarcodeFormat.CODE_128,
  BarcodeFormat.CODE_39,
  BarcodeFormat.CODE_93,
  BarcodeFormat.ITF,
  BarcodeFormat.EAN_13,
  BarcodeFormat.EAN_8,
  BarcodeFormat.UPC_A,
]);

/**
 * 标签上一定有的字样；黄色产品包装不会有这些词。
 * 两种现场标签：
 *   - 白底送货单：拍照送货 / 送货单 / 主 SKU / PO 号
 *   - 黄色贴纸：SKU / PO / 中文名称 / 平台 / 座位（SKU 直接印完整编码，没有条码）
 * OCR 常把字读花，所以放宽两处：
 *   - 「送货单」允许中间夹 1~2 个错字（实测「照送甾单」）；
 *   - PO 号里的字母 O 常被读成数字 0（实测「P02612030056」）。
 */
const LABEL_TEXT_RE = /拍照送货|送.{0,2}单|主\s*SKU|主SKU|中文名称|座位|P[O0]\s*\d{6,}|(?:^|[\s，,：:])(?:主\s*)?S\s*K\s*[UIJ1|]/i;

/** 黄色占比达到这个比例才算面单（白底产品图实测 < 8%） */
const YELLOW_MIN_RATIO = 0.08;

/** 黄占比高到这个程度，基本就是整张黄纸面单：可作 OCR 读花时的旁证 */
const YELLOW_STRONG_RATIO = 0.35;

/** 完整编码（45661-Y01Y0001-QD08）本身就是强标签特征：条码可能拍不到，但编码会印在贴纸上。
 *  前两段里至少一段含字母，避免把 2026-12-11 这种日期当成编码。 */
const CODE_BODY = '[A-Z0-9]{2,}';
const FULL_CODE_RE = new RegExp(`\\d{4,6}-(?=[A-Z0-9]*[A-Z])${CODE_BODY}(?:-${CODE_BODY})+`);

/**
 * OCR 常把连字符读成中文「一」、长横线、下划线或竖线，两侧还带空格：
 * 实测 `46530 一 w02B0001-X002R9RL6V`。编码段之间允许最多 4 个这类噪声分隔符。
 */
const CODE_SEP = '[\\s\\-_—–－~～|一]{1,6}';
const FULL_CODE_FUZZY_RE = new RegExp(
  `\\d{4,6}${CODE_SEP}(?=[A-Z0-9]*[A-Z])${CODE_BODY}(?:${CODE_SEP}${CODE_BODY})+`
);

/** 4 位年份不是主 SKU：黄色贴纸上的日期会被 OCR 读成独立数字 */
function isYear(value) {
  return /^(19|20)\d{2}$/.test(String(value || ''));
}

/** 自然排序：MG_2 排在 MG_10 前面，中文目录名也按拼音稳定比较 */
const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });

export function naturalCompare(a, b) {
  return collator.compare(String(a ?? ''), String(b ?? ''));
}

export function naturalSort(list) {
  return [...list].sort(naturalCompare);
}

/** 全角 → 半角；OCR 对数字/字母常输出全角字符 */
function toHalfWidth(text) {
  return String(text || '')
    .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/\u3000/g, ' ');
}

/**
 * 从 OCR 文本里解析编码。
 * 优先级：完整编码（45661-Y01Y0001-QD08）> 主 SKU > 送货单上的独立 5 位数字 > PO 号（仅候选）。
 *
 * 现场送货单上通常只印 PO 号和主 SKU，完整编码不在单子上；而且系统 OCR 很容易把
 * 「主 SKU」认成 `=SKIJ` / `±SKIJ`，把 PO 的 O 认成 0。所以这里不能只认字面量：
 * 先按标签找，再退回「4–6 位独立数字」——送货单上那一串就是主 SKU。
 */
export function parseBarcodeText(raw, barcodeText = '') {
  const rawText = String(raw || '');
  const text = toHalfWidth(rawText).toUpperCase();
  // OCR 常在连字符两侧断词（45661 - Y01Y0001 - QD08），压缩空白后再匹配
  const compact = text.replace(/\s+/g, '');
  // 一维码解码结果才是「面单上没直接展示的 SKU」最可靠的来源
  const barcode = toHalfWidth(barcodeText).replace(/\s+/g, '').toUpperCase();
  const barcodeIsPo = /^P[0O]\d{8,}$/.test(barcode);

  const strictCodeRe = FULL_CODE_RE;
  // 主 SKU 标签：主/MAIN 可选；SKU 常被认成 SKIJ / 5KU / SK1J
  const skuRe = /(?:主|MAIN)?\s*S\s*K\s*[UIJ1|]\s*[:：]?\s*([0-9][0-9A-Z-]{3,})/;
  // PO 号：字母 O 与数字 0 常混
  const poRe = /\bP\s*[0O]\s*\d{8,}\b/;
  // 独立数字（前后都不是字母/数字）：排除 PO 的长数字串与日期里的两位数字
  const numericRe = /(?<![0-9A-Z])(\d{4,6})(?![0-9A-Z])/g;

  /** 把 OCR 读花的段间分隔符统一回 '-'，得到可用于建夹/查 OMS 的完整编码 */
  const normalizeCode = (s) =>
    String(s || '')
      .toUpperCase()
      .replace(/[\s\-_—–－~～|一]+/g, '-')
      .replace(/-{2,}/g, '-')
      .replace(/^-+|-+$/g, '');

  // 模糊匹配会把标签上的普通词拼进编码：实测「44739 Amazon P2t」→ 44739-AMAZON-P2T、
  // 「45964 Shopee 26 年」→ 45964-SHOPEE-26、「P02610260280 KU 44124 Ebay」→ 260280-KU-44124-EBAY。
  // 真是完整编码时，除首段外的每一段都是带数字的料号（W02B0001 / X002R9RL6V / QD08）；
  // 平台名、KU、日期数字、纯字母后缀都不满足，宁可退回主 SKU 也不能建错文件夹。
  const isPlausibleFullCode = (s) => {
    const segs = normalizeCode(s).split('-');
    return (
      segs.length >= 3 &&
      /^\d{4,6}$/.test(segs[0]) &&
      segs.slice(1).every((seg) => /^[A-Z0-9]{3,}$/.test(seg) && /\d/.test(seg))
    );
  };
  const strictMatch = text.match(strictCodeRe) || compact.match(strictCodeRe);
  let codeMatch = strictMatch;
  if (!codeMatch) {
    const strictGlobal = new RegExp(FULL_CODE_FUZZY_RE.source, 'g');
    // 只匹配保留空格的原文：compact 会把相邻两列文字粘成一个「料号」（X002R1 LJSF → X002R1LJSF）骗过校验
    for (const m of text.matchAll(strictGlobal)) {
      if (isPlausibleFullCode(m[0])) {
        codeMatch = m;
        break;
      }
    }
  }
  const fullCode = codeMatch ? normalizeCode(codeMatch[0]) : '';
  const skuMatch = text.match(skuRe) || compact.match(skuRe);
  const poMatch = text.match(poRe) || compact.match(poRe);
  // 年份（2026）不能当成主 SKU，否则会拿日期去后台查
  const numerics = [...text.matchAll(numericRe)].map((m) => m[1]).filter((n) => !isYear(n));

  /**
   * 主 SKU 现场统一是 5 位。OCR 偶尔把 5 位读成 4 位（44124 → 4404），
   * 所以同一段文本里若另有 5 位数字，优先信 5 位，而不是标签后面紧跟的那个。
   */
  // 标签后面可能跟一串 PO 号或价格（77778666 这种 8 位数）：主 SKU 只可能是 4~6 位
  const rawLabeled = skuMatch?.[1] || '';
  const labeledSku = /^\d{4,6}$/.test(rawLabeled) || /^\d{4,6}-/.test(rawLabeled) ? rawLabeled : '';
  const fiveDigit = numerics.find((n) => n.length === 5);
  // 只有「标签后紧跟的是 4 位数字」时才用文本里另一个 5 位数字救 OCR 缺字；
  // 若紧跟的是完整编码（带 -），不能拿 5 位主 SKU 把它顶替掉。
  const primarySku =
    fiveDigit && /^\d{4}$/.test(labeledSku)
      ? fiveDigit
      : labeledSku || fiveDigit || numerics[0] || '';

  const candidates = [];
  const add = (v) => {
    const s = normalizeCode(v);
    if (s && !candidates.includes(s)) candidates.push(s);
  };
  // PO 条码不是产品编码，只做展示，不进候选
  if (barcode && !barcodeIsPo) add(barcode);
  add(fullCode);
  add(labeledSku);
  add(primarySku);
  for (const n of numerics.slice(0, 3)) add(n);
  add(poMatch?.[0]);

  const code = (barcode && !barcodeIsPo ? barcode : '') || fullCode || primarySku || '';
  return {
    code,
    candidates,
    rawText,
    barcodeText: barcode,
    /** barcode = 一维码内容；full = 完整编码；sku/number = 只有主 SKU，完整编码还需人工补 */
    codeSource: barcode && !barcodeIsPo ? 'barcode' : fullCode ? 'full' : code ? 'sku' : '',
  };
}

/**
 * 多轮 OCR（常规 + 增强）结果里选最可信的一次。
 * 一维码 / 完整编码最可靠；否则优先 5 位主 SKU（44124 比 4 位的 4404 更可信），
 * 同长度时取后加入的增强轮。
 * @param {Array<ReturnType<typeof parseBarcodeText>>} list
 */
export function pickBestOcrParsed(list) {
  const all = Array.isArray(list) ? list.filter(Boolean) : [];
  if (!all.length) return null;
  const strong = all.find((p) => p.codeSource === 'barcode' || p.codeSource === 'full');
  if (strong) return strong;
  const withCode = all.filter((p) => p.code);
  if (!withCode.length) return null;
  const five = withCode.filter((p) => p.code.length === 5);
  return five.length ? five[five.length - 1] : withCode[withCode.length - 1];
}

/**
 * 按条码照片切组。entries 必须已按拍摄顺序排好：
 * [{ name, isBarcode, code?, candidates?, rawText?, ocrError? }]
 */
export function groupFiles(entries) {
  const groups = [];
  const ungrouped = [];
  const warnings = [];
  let current = null;

  for (const e of entries) {
    const name = String(e?.name || '');
    if (e?.isBarcode) {
      if (current && current.files.length === 0) {
        current.warnings.push({ code: 'consecutive', text: '连续出现两张条码，这一组没有产品图' });
        warnings.push({ code: 'consecutive', text: `「${current.barcodeFile}」与下一张条码连续，中间没有产品图` });
      }
      current = {
        code: String(e.code || ''),
        candidates: Array.isArray(e.candidates) ? [...e.candidates] : [],
        rawText: String(e.rawText || ''),
        barcodeText: String(e.barcodeText || ''),
        barcodeFile: name,
        files: [],
        warnings: [],
      };
      if (e.ocrError) current.warnings.push({ code: 'ocr', text: `条码识别失败：${e.ocrError}` });
      if (!current.code) current.warnings.push({ code: 'noCode', text: '没有识别到编码，请手动填写或跳过' });
      // 「只识别到主 SKU」不再在这里提示：前端会先查 OMS，拿到完整编码就不提示；
      // 真查不到时再由前端给出更显眼的补全提示。
      groups.push(current);
    } else if (current) {
      current.files.push(name);
    } else {
      // 第一张条码之前的照片：不知道属于谁，单独列出来让用户处理
      ungrouped.push(name);
    }
  }

  for (const g of groups) {
    if (!g.files.length && !g.warnings.some((w) => w.code === 'consecutive')) {
      g.warnings.push({ code: 'empty', text: '这一组没有产品图' });
    }
  }
  return { groups, ungrouped, warnings };
}

/** 同批重复编码提示（复制阶段会直接并进同一个文件夹，不再加后缀） */
export function markDuplicates(groups) {
  const seen = new Map();
  groups.forEach((g, i) => {
    const key = String(g.code || '').trim().toLowerCase();
    if (!key) return;
    if (seen.has(key)) {
      g.warnings.push({
        code: 'duplicate',
        text: `与第 ${seen.get(key) + 1} 组编码相同，照片会合并到同一个文件夹`,
      });
    } else {
      seen.set(key, i);
    }
  });
}

/** 编码 → 可安全用作文件夹名的字符串；非法字符换成 -，空串表示不能建文件夹 */
export function safeCodeName(code) {
  return String(code ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[\\/:*?"<>|]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, 80)
    .trim()
    .replace(/[.\s]+$/g, '');
}

/**
 * 递归列图（条码流程唯一实现）：返回按相对路径自然排序的 [{abs, rel}]。
 * 素材常按机位/批次分子目录，只读一层会把子目录里的图当成不存在。
 * @param {string} dir
 * @param {{skipNestedCodeDirs?: boolean}} [opts]
 *   skipNestedCodeDirs：把「编码样子」的子目录当成别人的产品跳过去
 *   （收集夹里套着多个编码时用，否则两个编码的图会被混成一组）
 */
export async function listImagesDeep(dir, { skipNestedCodeDirs = false } = {}) {
  const out = [];
  async function walk(absDir, relDir) {
    let entries;
    try {
      entries = await fsp.readdir(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const name = e.name;
      if (name.startsWith('.')) continue;
      const abs = path.join(absDir, name);
      const rel = relDir ? `${relDir}/${name}` : name;
      if (e.isDirectory()) {
        if (SKIP_SUBDIR_RE.test(name)) continue;
        if (skipNestedCodeDirs && CODE_DIR_RE.test(name)) continue;
        await walk(abs, rel);
      } else if (e.isFile() && PHOTO_EXTS.has(path.extname(name).toLowerCase())) {
        out.push({ abs, rel });
      }
    }
  }
  await walk(dir, '');
  out.sort((a, b) => naturalCompare(a.rel, b.rel));
  return out;
}

/** 递归列图：只认位图后缀，跳过隐藏目录与系统垃圾目录；按相对路径自然排序 */
export function collectImages(dir) {
  return listImagesDeep(dir);
}

/**
 * 一组文件相对扫描根的公共目录前缀（用 / 分段）。
 * 整组都在同一个「新建文件夹」里时返回该层；文件直接位于根目录或来源目录分叉时返回 ''。
 * @param {string[]} rels
 */
export function commonDirPrefix(rels) {
  const dirParts = (Array.isArray(rels) ? rels : [])
    .map((rel) => path.dirname(String(rel)).split(/[\\/]+/).filter(Boolean))
    .filter((parts) => parts.length);
  if (!dirParts.length) return '';
  /** @type {string[]} */
  const prefix = [];
  for (let i = 0; ; i++) {
    const seg = dirParts[0][i];
    if (seg === undefined || !dirParts.every((parts) => parts[i] === seg)) break;
    prefix.push(seg);
  }
  return prefix.join('/');
}

/**
 * 黄色送货单 = 条码照片。缩到 64px 只统计比例，避免整图解码。
 *
 * 现场面单经常是浅黄 / 过曝的黄，也可能因为曝光不足偏暗；旧阈值要求 b < 100，
 * 结果一张占画面 30% 的黄色面单只算出 1.3%，被判成产品图（整组多分/漏分）。
 * 这里用两档：
 *   - 严格档：正常曝光下的浅黄；
 *   - 宽松档：偏暗 / 偏灰的黄色（r、g 仍明显高于 b）；
 * 白底产品图的黄色占比实测都 < 8%，所以阈值保持 8%，避免把暖白背景误判成面单。
 *
 * 还有一类漏判：整张拍得很暗（欠曝）的面单，像素值只有 90/80/12，
 * 连宽松档的 r > 110 都过不去，于是被当成产品图留在上一组里。
 * 所以先按整图平均亮度做一次增益（最多 3 倍），把欠曝的照片拉回正常曝光再判定；
 * 亮图增益为 1，判定结果与原规则一致。
 */
export async function isBarcodeImage(abs) {
  return (await yellowRatioOf(abs)) >= YELLOW_MIN_RATIO;
}

/**
 * 黄色像素占比（0~1），带欠曝增益。与 isBarcodeImage 同一套判定，
 * 只是把比例也交出去：占比很高（>= 0.35）时即便 OCR 把「送货单」读花，
 * 也能作为面单的旁证，避免整张漏判。
 */
export async function yellowRatioOf(abs) {
  const { data, info } = await sharp(abs, { failOn: 'none' })
    .rotate()
    .resize(64, 64, { fit: 'inside' })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const channels = info.channels;
  let sum = 0;
  let pixels = 0;
  for (let i = 0; i + channels <= data.length; i += channels) {
    sum += (data[i] + data[i + 1] + data[i + 2]) / 3;
    pixels++;
  }
  const mean = pixels ? sum / pixels : 0;
  const gain = Math.min(3, Math.max(1, 96 / Math.max(1, mean)));
  let yellow = 0;
  let total = 0;
  for (let i = 0; i + channels <= data.length; i += channels) {
    const r = Math.min(255, data[i] * gain);
    const g = Math.min(255, data[i + 1] * gain);
    const b = Math.min(255, data[i + 2] * gain);
    total++;
    const strict = r > 160 && g > 140 && b < 200 && r - b > 40 && g - b > 25 && r >= g - 15;
    const relaxed = r > 110 && g > 95 && b < 210 && r - b > 28 && g - b > 16 && r >= g - 22;
    if (strict || relaxed) yellow++;
  }
  return total > 0 ? yellow / total : 0;
}

function localDate(d) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 第一张条码的 EXIF 拍摄日期；读不到退回文件修改时间 */
async function suggestDate(abs, fallbackAbs) {
  for (const target of [abs, fallbackAbs]) {
    if (!target) continue;
    try {
      const meta = await sharp(target, { failOn: 'none' }).metadata();
      const exif = meta?.exif ? parseExif(meta.exif) : null;
      const raw = String(exif?.takenAt || exif?.modified || '');
      const m = raw.match(/^(\d{4})[:/-](\d{2})[:/-](\d{2})/);
      if (m) return { date: `${m[1]}-${m[2]}-${m[3]}`, source: 'exif' };
    } catch {
      /* 读不到 EXIF 不是错误 */
    }
    try {
      const st = await fsp.stat(target);
      return { date: localDate(st.mtime), source: 'mtime' };
    } catch {
      /* 试下一个 */
    }
  }
  return { date: localDate(new Date()), source: 'mtime' };
}

/** 并发限流：判黄可以快，OCR 要控住进程数 */
async function mapLimit(items, limit, fn) {
  let next = 0;
  const workers = Math.min(Math.max(1, limit), items.length);
  await Promise.all(
    Array.from({ length: workers }, async () => {
      for (;;) {
        const i = next++;
        if (i >= items.length) return;
        await fn(items[i], i);
      }
    })
  );
}

let quietDepth = 0;
let originalWarn = console.warn;

/** zxing 每次未命中都会 console.warn 整段堆栈，扫码时临时静音（并发用计数避免互相踩） */
function quietly(fn) {
  if (quietDepth++ === 0) {
    originalWarn = console.warn;
    console.warn = () => {};
  }
  try {
    return fn();
  } finally {
    if (--quietDepth === 0) console.warn = originalWarn;
  }
}

/**
 * 解码面单一维码（Code128 为主）。
 * 条码只占画面一部分，直接扫整图经常找不到起点，所以先灰度再二值化再交给 zxing。
 * 现场照片曝光差异很大：
 *   - 过暗：整体亮度低，固定阈值会把条码和背景一起压黑；
 *   - 过亮：黄色面单接近纯白，固定阈值会把条码吃掉。
 * 因此每个方向先试「原始灰度」「对比度拉伸」，再试 7 档阈值（90~210）。
 * 图像预处理只在每个方向做一次，后面的变体在内存里生成，避免 30 多次 sharp 调用。
 */
export async function decodeBarcodeImage(abs) {
  for (const angle of [0, 90, 180, 270]) {
    let raw;
    try {
      raw = await sharp(abs, { failOn: 'none' })
        .rotate(angle)
        .greyscale()
        .resize(1800, 1800, { fit: 'inside', withoutEnlargement: false })
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
    } catch {
      continue;
    }
    const variants = [
      { kind: 'normal' },
      { kind: 'stretch' },
      { kind: 'threshold', threshold: 130 },
      { kind: 'threshold', threshold: 150 },
      { kind: 'threshold', threshold: 110 },
      { kind: 'threshold', threshold: 170 },
      { kind: 'threshold', threshold: 90 },
      { kind: 'threshold', threshold: 190 },
      { kind: 'threshold', threshold: 210 },
    ];
    for (const v of variants) {
      const pixels = makeVariant(raw.data, v);
      const source = new RGBLuminanceSource(pixels, raw.info.width, raw.info.height);
      const bitmap = new BinaryBitmap(new HybridBinarizer(source));
      try {
        const result = quietly(() => new MultiFormatReader().decode(bitmap, DECODE_HINTS));
        const text = String(result.getText() || '').trim();
        if (text) return { text, format: String(result.getBarcodeFormat()) };
      } catch {
        /* 换阈值 / 方向继续 */
      }
    }
  }
  return null;
}

/**
 * 生成一个解码变体。data 是 sharp 输出的 RGBA 灰度图（R=G=B）。
 * @param {Buffer} data
 * @param {{ kind: string, threshold?: number }} v
 */
function makeVariant(data, v) {
  const out = new Uint8ClampedArray(data.length);
  if (v.kind === 'normal') {
    out.set(data);
    return out;
  }
  if (v.kind === 'stretch') {
    // 找 1%~99% 的亮度范围做拉伸，避免个别高光/阴影把对比度吃掉
    const hist = new Uint32Array(256);
    for (let i = 0; i < data.length; i += 4) hist[data[i]]++;
    const total = Math.floor(data.length / 4);
    const lowCut = total * 0.01;
    const highCut = total * 0.99;
    let acc = 0;
    let lo = 0;
    let hi = 255;
    for (let i = 0; i < 256; i++) {
      acc += hist[i];
      if (acc >= lowCut) {
        lo = i;
        break;
      }
    }
    acc = 0;
    for (let i = 0; i < 256; i++) {
      acc += hist[i];
      if (acc >= highCut) {
        hi = i;
        break;
      }
    }
    const span = Math.max(1, hi - lo);
    for (let i = 0; i < data.length; i += 4) {
      const value = Math.max(0, Math.min(255, Math.round(((data[i] - lo) * 255) / span)));
      out[i] = out[i + 1] = out[i + 2] = value;
      out[i + 3] = 255;
    }
    return out;
  }
  const threshold = Number(v.threshold) || 128;
  for (let i = 0; i < data.length; i += 4) {
    const value = data[i] >= threshold ? 255 : 0;
    out[i] = out[i + 1] = out[i + 2] = value;
    out[i + 3] = 255;
  }
  return out;
}

/**
 * OCR 预处理三档：
 *   - base：常规彩色，1800px，最快的一档，同时兼作「这张图到底有没有字」的探针；
 *   - sharp：灰度 + 自动对比 + 锐化，2800px。黄色贴纸上的主 SKU 字号很小，
 *     常规档经常把 44124 读成 404 / 4404；这一档在实测里能稳定读回 44124。
 *   - sharp2：3000px + 略强锐化，作为兜底；只有前两档都没拿到 5 位主 SKU 时才跑。
 * 结果统一交给 pickBestOcrParsed 择优，避免只靠某一档的偶然结果。
 */
const OCR_VARIANTS = [
  { tag: 'base', size: 1800, quality: 92, enhance: 'none', probe: true },
  { tag: 'sharp', size: 2800, quality: 95, enhance: 'default' },
  { tag: 'sharp2', size: 3000, quality: 95, enhance: 'sigma12', rescue: true },
];

/** 已经拿到 5 位主 SKU 时，不用再跑兜底档 */
function hasFiveDigitCode(list) {
  return list.some((p) => p?.code && p.code.length === 5);
}

/**
 * 这张图里到底有没有「字」。
 *
 * 黄筛会收进一堆黄色产品图（黄蓝塑料件、黄色包装），它们第一次 OCR 出来基本是空的：
 * 实测 48 张误判图全是 0 字符，而 24 张真面单是 49~111 字符。
 * 第一档就读不出字就不要继续 —— 每多跑一档 / 一个方向，就多起一个 PowerShell 进程。
 */
function hasLabelishText(text) {
  const compact = String(text || '').replace(/\s+/g, '');
  return compact.length >= 8 || /\d{4,6}/.test(compact);
}

/**
 * 读一张面单：OCR 为主，一维码解码兜底。
 *
 * 顺序是「先便宜后昂贵」：
 *   1. 第一档 OCR：读不出字时不能直接放弃，补跑一档灰度增强（实测纯黄底/斜拍面单
 *      常规档返回空或「€b」噪声，灰度+自动对比+锐化能完整读出 主SKU 和编码）；
 *   2. 常规 + 增强档：拿到主 SKU / 完整编码就返回；
 *   3. 全都不行才解一维码（全分辨率 9 变体，单张好几秒），解出的多半是 PO 号；
 *      strongYellow（黄纸占大半张）即使 OCR 全空也值得解码一次，避免漏掉清晰条码。
 * Windows OCR 不认 EXIF 方向、小图识别率也差，所以先放大重编码再识别。
 */
export async function readLabelPhoto(abs, lang, isCancelled, { strongYellow = false } = {}) {
  const stopNow = () => {
    if (isCancelled?.()) throw new ScanCancelledError();
  };
  stopNow();
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'tuku-barcode-'));
  const base = path.join(tmpDir, 'shot');
  let bestText = '';
  /** @type {Array<ReturnType<typeof parseBarcodeText>>} */
  const parsedList = [];
  try {
    // 连续两个方向都读不出字 = 白底产品图：立刻收工，别再烧 6~10 个 OCR 进程
    let blankAngles = 0;
    for (const angle of [0, 90, 180, 270]) {
      stopNow();
      /** 这个方向的探针档（第一档）读出来的字 */
      let angleText = '';
      for (const v of OCR_VARIANTS) {
        stopNow();
        // 兜底档只在还没拿到 5 位主 SKU 时才跑，正常面单少一次 OCR
        if (v.rescue && hasFiveDigitCode(parsedList)) continue;
        // 探针档没读出像样文字时，仍补跑一档 sharp 灰度增强；
        // 更贵的 sharp2 只在方向已确认有字、但还没拿到 5 位主 SKU 时再用
        if (v !== OCR_VARIANTS[0] && v.tag !== 'sharp' && !hasLabelishText(angleText)) continue;
        const file = `${base}-${angle}-${v.tag}.jpg`;
        try {
          let pipe = sharp(abs, { failOn: 'none' })
            .rotate(angle)
            .resize(v.size, v.size, { fit: 'inside', withoutEnlargement: false });
          if (v.enhance === 'default') pipe = pipe.greyscale().normalise().sharpen();
          else if (v.enhance === 'sigma12') pipe = pipe.greyscale().normalise().sharpen({ sigma: 1.2 });
          await pipe.jpeg({ quality: v.quality }).toFile(file);
        } catch {
          continue;
        }
        let r;
        try {
          r = await ocrImage(file, { lang });
        } catch {
          r = { ok: false, text: '' };
        }
        await fsp.rm(file, { force: true });
        stopNow();
        if (!r.ok) continue;
        const text = String(r.text || '');
        if (v.probe || (!hasLabelishText(angleText) && hasLabelishText(text))) angleText = text;
        if (text.length > bestText.length) bestText = text;
        const parsed = parseBarcodeText(text, '');
        parsedList.push(parsed);
        // 完整编码不需要再比，直接返回
        if (parsed.codeSource === 'barcode' || parsed.codeSource === 'full') return parsed;
      }
      if (!hasLabelishText(angleText)) {
        // 有可能相机横着拍：给 90° 再试一次，两个方向都没字才认定是产品图
        blankAngles += 1;
        if (blankAngles >= 2) {
          // 整张黄纸面单（黄占比 >= 35%）即使 OCR 全空，也可能条码本身清晰
          if (strongYellow) {
            stopNow();
            const bc = await decodeBarcodeImage(abs).catch(() => null);
            if (bc?.text) return parseBarcodeText(bestText, bc.text);
          }
          return parseBarcodeText(bestText);
        }
        continue;
      }
      blankAngles = 0;
      const best = pickBestOcrParsed(parsedList);
      if (best) return best;
      // 这一方向已经读到像样的文字（只是没有编码）就不必再转方向
      if (bestText.trim().length > 8) break;
    }
    const ocrBest = pickBestOcrParsed(parsedList);
    if (ocrBest?.code) return ocrBest;
    stopNow();
    // OCR 没给出编码：最后一招才是解码一维码，把内容并进候选（PO 号只做展示）
    const bc = await decodeBarcodeImage(abs).catch(() => null);
    if (bc?.text) return parseBarcodeText(bestText, bc.text);
    return ocrBest || parseBarcodeText(bestText, '');
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
}

/** 用户中途点了「停止扫描」 */
export class ScanCancelledError extends Error {
  constructor() {
    super('扫描已取消');
    this.name = 'ScanCancelledError';
  }
}

/**
 * 扫描一个拍摄目录。
 * @param {string} dir 绝对路径
 * @param {{lang?: string, onProgress?: (p: {phase: string, done: number, total: number}) => void, isCancelled?: () => boolean}} [opts]
 */
export async function scanDir(dir, { lang = '', onProgress, isCancelled } = {}) {
  const throwIfCancelled = () => {
    if (isCancelled?.()) throw new ScanCancelledError();
  };
  const files = await collectImages(dir);
  const skipped = [];
  const entries = new Array(files.length);
  let filtered = 0;
  onProgress?.({ phase: 'filter', done: 0, total: files.length });

  // 判黄只是缩到 64px 算黄像素占比，24 核只开 6 路会白白空转；按核数放大同时封顶，
  // 低配机仍保持原并发。OCR 每张要起 PowerShell 进程，核多时提到 8 路，把十几分钟压下来。
  const cores = Math.max(1, os.cpus()?.length || 1);
  const filterWorkers = Math.min(12, Math.max(6, Math.floor(cores / 2)));
  const ocrWorkers = Math.min(8, Math.max(3, Math.floor(cores / 3)));

  await mapLimit(files, filterWorkers, async (f, i) => {
    throwIfCancelled();
    let barcode = false;
    let yellow = 0;
    let reason = '';
    try {
      yellow = await yellowRatioOf(f.abs);
      barcode = yellow >= YELLOW_MIN_RATIO;
    } catch (err) {
      reason = String(err instanceof Error ? err.message : err).slice(0, 160);
    }
    entries[i] = {
      name: f.rel,
      abs: f.abs,
      isBarcode: barcode,
      yellow,
      code: '',
      codeSource: '',
      candidates: [],
      rawText: '',
      barcodeText: '',
      ocrError: '',
    };
    if (reason) skipped.push({ file: f.rel, reason });
    filtered += 1;
    // 每 5 张报一次进度，避免几百张图刷屏
    if (filtered % 5 === 0 || filtered === files.length) {
      onProgress?.({ phase: 'filter', done: filtered, total: files.length });
    }
  });

  // 只对黄色候选跑解码 + OCR：其余照片不需要，省下大量时间。
  // 并发 3：OCR 是这条流程的主要耗时，2 路时 10 张面单要排好几轮。
  const candidates = entries.filter((e) => e.isBarcode);
  let ocrDone = 0;
  onProgress?.({ phase: 'ocr', done: 0, total: candidates.length });
  await mapLimit(candidates, ocrWorkers, async (e) => {
    throwIfCancelled();
    try {
      const parsed = await readLabelPhoto(e.abs, lang, isCancelled, {
        strongYellow: e.yellow >= YELLOW_STRONG_RATIO,
      });
      // OCR 常把空格/全角读乱，先归一化再判标签特征
      const normalized = toHalfWidth(parsed.rawText).toUpperCase().replace(/\s+/g, ' ');
      const compactText = normalized.replace(/\s+/g, '');
      const labelHint = LABEL_TEXT_RE.test(normalized) || FULL_CODE_RE.test(compactText);
      const decoded = !!parsed.barcodeText;
      /**
       * 必须有「明确的主 SKU」才算条码照片：5 位/4~6 位独立数字，或完整编码。
       * 黄色木雕、黄色包装盒这类照片也会过黄筛，OCR 常把包装上的长串数字
       * （77778666）读出来，之前会被当成编码开新组；这里只认 4~6 位。
       */
      const skuCode = String(parsed.code || '').trim();
      const hasSku =
        /^\d{4,6}(?:-|$)/.test(skuCode) ||
        (Array.isArray(parsed.candidates) && parsed.candidates.some((c) => /^\d{4,6}(?:-|$)/.test(String(c).trim())));
      /**
       * 黄纸占了大半张画面，本身就说明是面单：OCR 把「送货单」读花
       * （实测「照送甾单」）时不该整张退回产品图，只要读到 4~6 位主 SKU 就留下。
       */
      const strongYellow = e.yellow >= YELLOW_STRONG_RATIO;
      // 黄色包装盒 / 黄色产品：既没有送货单字样，也没有 4~6 位主 SKU，退回产品图
      if (!hasSku || (!decoded && !labelHint && !strongYellow)) {
        e.isBarcode = false;
        e.code = '';
        e.codeSource = '';
        e.candidates = [];
        e.rawText = '';
        e.barcodeText = '';
        return;
      }
      e.code = parsed.code;
      e.codeSource = parsed.codeSource;
      e.candidates = parsed.candidates;
      e.rawText = parsed.rawText;
      e.barcodeText = parsed.barcodeText;
    } catch (err) {
      // 取消耗尽的 OCR 必须往上抛，不能被当成「这张没读出来」继续扫完整目录
      if (err instanceof ScanCancelledError) throw err;
      e.ocrError = String(err instanceof Error ? err.message : err);
    } finally {
      ocrDone += 1;
      onProgress?.({ phase: 'ocr', done: ocrDone, total: candidates.length });
    }
  });

  const barcodes = entries.filter((e) => e.isBarcode);
  const grouped = groupFiles(entries);
  markDuplicates(grouped.groups);

  const { date, source } = await suggestDate(barcodes[0]?.abs, files[0]?.abs);
  return {
    dir,
    total: files.length,
    barcodeCount: barcodes.length,
    date,
    dateSource: source,
    groups: grouped.groups,
    ungrouped: grouped.ungrouped,
    warnings: grouped.warnings,
    skipped,
  };
}
