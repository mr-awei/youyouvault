import { db } from './db.js';
import { computePHash, computeDHash, hammingHex, hashPopcount } from './phash.js';
import * as lib from './library.js';
import * as clip from './clip.js';
import * as ai from './ai.js';
import { rgbToOklab, oklabDist, oklabChroma } from './lib/oklab.js';
import { rerankHitsByContent } from './lib/content-kind.js';
import * as dino from './lib/dino.js';

/* ------------------------------- 颜色工具 ------------------------------- */

function parsePalette(str) {
  const out = [];
  if (!str) return out;
  let arr = null;
  try {
    const v = JSON.parse(str);
    if (Array.isArray(v)) arr = v;
  } catch {
    /* not JSON */
  }
  if (!arr) {
    // 兼容旧格式：纯 hex 字符串或单个 hex
    if (typeof str === 'string' && str.trim()) out.push({ hex: str.trim(), pop: 1 });
    return out;
  }
  for (const x of arr) {
    if (typeof x === 'string') out.push({ hex: x, pop: 1 });
    else if (x && typeof x.h === 'string') out.push({ hex: x.h, pop: typeof x.p === 'number' ? x.p : 0.1 });
  }
  return out;
}

/* 感知均匀颜色空间 OKLab（Björn Ottosson）。相比 CIELAB 更均匀、计算更轻，
 * 现代主色提取库（color-thief v3 / imagecolorpicker）已默认 OKLCH/OKLab 量化与匹配。
 * 这里用 OKLab 欧氏距离衡量“感知色差”——属于感知均匀度量，绝非 RGB 欧氏距离。
 * OKLab 相关换算统一在 ./lib/oklab.js（颜色搜索与查询共用同一实现）。 */

const OKLAB_NEUTRAL_CHROMA = 0.022; // 低于此彩度的颜色视为中性（灰/黑/白）
const MIN_POP = 0.04;       // 命中色至少要占画面 4% 才纳入结果
const MIN_POP_TIGHT = 0.01; // 占比不足 4% 时，需 ≥1% 且颜色几乎完全一致才放行
const TIGHT_DIST = 0.03;    // “几乎完全一致”的 OKLab 距离上限

/**
 * 颜色打分核心（对标 Eagle 调色板搜索 + MPEG-7 DominantColor；颜色搜索与图库精确颜色筛选共用）：
 * 给定目标颜色，返回「主色/调色板与之相近」的图片，并按“相似度 × 颜色占比”排序，
 * 让“画面主色就是该颜色”的图排在最前（精准），同时保留小面积同色作为召回。
 * 距离用 OKLab 感知均匀空间（非 RGB 欧氏），中性色（黑/白/灰）不会蹭进彩色查询。
 * tol 为 UI 滑块 0..160，映射到 OKLab 截止距离 ~0..0.5（≈0 几乎同色，越大越宽松）。
 */
/**
 * 「调色板字符串 → OKLab 颜色」缓存。
 * 颜色筛选每次请求都要把全库 palette JSON 解析一遍再做 RGB→OKLab 转换，
 * 而这些值只在入库/重新分析时变化。按 dominant|palette 串缓存，重复查询基本零解析。
 * 上限 2 万条（约十几 MB），超出按插入顺序淘汰最早的一条。
 */
const paletteLabCache = new Map();
const PALETTE_CACHE_MAX = 20000;

function paletteLabs(dominant, palette) {
  const key = `${dominant || ''}#${palette || ''}`;
  const hit = paletteLabCache.get(key);
  if (hit) return hit;
  const pal = parsePalette(palette);
  const raw = pal.length ? pal : dominant ? [{ hex: dominant, pop: 1 }] : [];
  const out = [];
  for (const c of raw) {
    const lab = rgbToOklab(c.hex);
    if (!lab) continue;
    out.push({ hex: c.hex, pop: c.pop, lab, chroma: oklabChroma(lab) });
  }
  if (paletteLabCache.size >= PALETTE_CACHE_MAX) {
    const first = paletteLabCache.keys().next().value;
    if (first !== undefined) paletteLabCache.delete(first);
  }
  paletteLabCache.set(key, out);
  return out;
}

const COLOR_SCAN_BATCH = 2000;

/**
 * 查询色预处理：OKLab 目标 + 是否中性色（黑/白/灰）。
 * @param {string} hex
 */
function prepColorTarget(hex) {
  const t = rgbToOklab(hex);
  if (!t) throw new Error('无效的颜色值，请用 #rrggbb');
  const chroma = oklabChroma(t);
  return { hex, t, neutral: chroma < OKLAB_NEUTRAL_CHROMA || t.L < 0.02 || t.L > 0.98 };
}

/** 把 hex 串 / 数组统一成颜色数组（多色用逗号分隔） */
function normalizeColorList(input) {
  const raw = Array.isArray(input) ? input : String(input ?? '').split(',');
  return raw.map((h) => String(h || '').trim()).filter(Boolean);
}

/**
 * 颜色打分：按 id 游标分批扫表，只保留质量最高的 topK 个命中。
 * 旧实现 `.all()` 把全库 dominant/palette 一次性物化后再对全量排序，
 * 百万级库一次颜色搜索就要几百 MB 常驻；现在常驻内存 = 一批 2000 行 + topK 结果。
 * topK=0 时才保留全部命中（仅供离线分析用，HTTP 路径一律传 limit）。
 *
 * 支持多色组合（hexes = ['#d32b2b', '#1f6feb']）：每个颜色都必须真的出现在画面里，
 * 得分取「最弱的那个颜色」的质量 —— 这是 Eagle「配色搜索」的做法：
 * 只凑齐一两个色的图不该排在真正是这套配色的图前面。
 *
 * @param {string|string[]} hexes
 * @param {number} [tol]
 * @param {number} [topK]
 */
export function scoreByColors(hexes, tol = 48, topK = 0) {
  const list = normalizeColorList(hexes);
  if (!list.length) throw new Error('无效的颜色值，请用 #rrggbb');
  const targets = list.map(prepColorTarget);
  const single = targets.length === 1;
  const cutoff = Math.max(0.001, (Math.max(0, Math.min(160, tol)) / 160) * 0.5);
  const SCALE = 0.12; // 距离对质量的衰减尺度：越小越强调“颜色要近”
  const cap = Math.max(0, Number(topK) || 0);

  // SQL 粗筛 box：以目标 OKLab 为中心、半宽 = cutoff + 余量。半宽 ≥ cutoff 保证「精确球面 ⊂ box」，
  // 主色命中的图绝不会被误删；余量覆盖画面内调色板相对主色的离散，避免把那些低质量召回丢掉。
  // 未回填 / 空主色（dominant_l IS NULL）的行仍全量兜底，保证正确性。
  // 多色查询不能用主色 box：组合里的某个颜色常常只是次要色，主色离它很远，粗筛会误删。
  const boxW = cutoff + 0.18;
  const box = single
    ? [
        targets[0].t.L - boxW,
        targets[0].t.L + boxW,
        targets[0].t.a - boxW,
        targets[0].t.a + boxW,
        targets[0].t.b - boxW,
        targets[0].t.b + boxW,
      ]
    : [];
  const stmt = single
    ? db.prepare(
        `SELECT id, dominant, palette FROM images
         WHERE (dominant <> '' OR palette <> '')
           AND (dominant_l BETWEEN ? AND ? AND dominant_a BETWEEN ? AND ? AND dominant_b BETWEEN ? AND ? OR dominant_l IS NULL)
           AND id < ? ORDER BY id DESC LIMIT ?`
      )
    : db.prepare(
        `SELECT id, dominant, palette FROM images
         WHERE (dominant <> '' OR palette <> '') AND id < ? ORDER BY id DESC LIMIT ?`
      );

  /** 单个目标色在图调色板里的匹配：{ quality, d, hex, pop } 或 null */
  const matchOne = (colors, target) => {
    let best = null;
    // 整幅画面对目标色的「覆盖量」：Σ 占比 × 感知核衰减。
    // 这是软直方图相交（Gaussian-kernel EMD）的形式，比只看最接近的单块颜色更贴近
    // 「这张图整体是不是这个色调」—— 一片近色的多个色块会被累计，孤零零的小色块不会。
    let covered = 0;
    for (const c of colors) {
      const { lab, chroma } = c;
      if (target.neutral) {
        // 查询是黑/白/灰：只与同样中性的颜色匹配，并以其占比加权
        if (chroma >= OKLAB_NEUTRAL_CHROMA && lab.L >= 0.02 && lab.L <= 0.98) continue;
      } else {
        // 彩色查询：跳过中性色候选，避免灰图蹭进彩色结果
        if (chroma < OKLAB_NEUTRAL_CHROMA || lab.L < 0.02 || lab.L > 0.98) continue;
      }
      const d = oklabDist(target.t, lab);
      if (d > cutoff) continue;
      // 精度门槛：该颜色必须在画面里占到一定比例才算“有这种颜色”，
      // 否则 0.03% 的红色噪点会把整张图拽进红色结果（召回变噪音）。
      // 占比不足时，只有颜色几乎完全一致（d ≤ TIGHT_DIST）且至少 ~1% 存在感才放行。
      if (c.pop < MIN_POP && !(c.pop >= MIN_POP_TIGHT && d <= TIGHT_DIST)) continue;
      const pop = Math.max(0.01, c.pop);
      // 质量 = 颜色占比 × 距离衰减：主色图优先，但远处小色块也保留为召回
      const quality = pop * Math.exp(-d / SCALE);
      covered += quality;
      if (!best || quality > best.quality) best = { quality, d, hex: c.hex, pop };
    }
    if (!best) return null;
    // 单色精确度仍是主导（主色就是该颜色的图排最前），覆盖量负责压制「只有一角同色」的图
    return { quality: 0.6 * best.quality + 0.4 * Math.min(1, covered), d: best.d, hex: best.hex, pop: best.pop, coverage: covered };
  };

  const scored = [];
  let cursor = Number.MAX_SAFE_INTEGER;
  for (;;) {
    const rows = single
      ? stmt.all(box[0], box[1], box[2], box[3], box[4], box[5], cursor, COLOR_SCAN_BATCH)
      : stmt.all(cursor, COLOR_SCAN_BATCH);
    if (!rows.length) break;
    cursor = rows[rows.length - 1].id;
    for (const r of rows) {
      const colors = paletteLabs(r.dominant, r.palette);
      const per = [];
      let missing = false;
      for (const target of targets) {
        const m = matchOne(colors, target);
        if (!m) {
          missing = true;
          break; // 组合里缺一个颜色就不算这套配色
        }
        per.push(m);
      }
      if (missing || !per.length) continue;
      // 多色取最弱的一项：每个颜色都真的在画面里，才算命中；总分再叠加平均覆盖作为排序细化
      let weakest = per[0];
      let sum = 0;
      for (const p of per) {
        sum += p.quality;
        if (p.quality < weakest.quality) weakest = p;
      }
      const quality = single ? weakest.quality : 0.75 * weakest.quality + 0.25 * (sum / per.length);
      scored.push({
        id: r.id,
        quality,
        d: weakest.d,
        hex: weakest.hex,
        pop: weakest.pop,
        coverage: weakest.coverage,
      });
    }
    if (cap) {
      scored.sort((a, b) => b.quality - a.quality);
      if (scored.length > cap) scored.length = cap;
    }
  }
  scored.sort((a, b) => b.quality - a.quality);
  return cap ? scored.slice(0, cap) : scored;
}

/** 单色入口（既有调用方与测试沿用这个签名） */
export function scoreByColor(hex, tol = 48, topK = 0) {
  return scoreByColors(hex, tol, topK);
}

/** 颜色搜索：打分后取前 limit 个，回填完整 DTO 与命中信息（hex 可为多色逗号串/数组） */
export function searchByColor(hex, tol = 48, limit = 120) {
  const scored = scoreByColors(hex, tol, limit);
  const ids = scored.slice(0, limit).map((s) => s.id);
  if (!ids.length) return [];
  const placeholders = ids.map(() => '?').join(',');
  const map = new Map(
    db.prepare(`SELECT * FROM images WHERE id IN (${placeholders})`).all(...ids).map((r) => [r.id, r])
  );
  const scoreMap = new Map(scored.map((s) => [s.id, s]));
  return ids
    .map((id) => {
      const row = map.get(id);
      if (!row) return null;
      const dto = lib.toDTO(row);
      const sc = scoreMap.get(id);
      dto.matchHex = sc?.hex;
      dto.dist = sc ? Math.round(sc.d * 1000) / 1000 : undefined;
      return dto;
    })
    .filter(Boolean);
}

/* ------------------------------- 以图搜图（视觉搜索） ------------------------------- */

/* ---------------------- 以图搜图：CLIP × DINOv2 双路融合 ---------------------- */

const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);

/**
 * 双路向量 → 融合排名（以图搜图与「相似图」共用同一个内核）。
 *
 * 两路各管一件事，谁也替不了谁：
 *  - DINOv2（实例级）：同一物体换角度 / 裁剪 / 调色 → 0.7~0.95，不同物体普遍 < 0.2；
 *  - CLIP（语义级）：同一类场景 / 主体 → 0.8+，同款换色的商品也能召回。
 * 只用 CLIP 会漏掉「裁剪过的同一张」，只用 DINO 会把「同类不同物」挡在门外。
 * 所以两路各取宽候选，按各自分布归一化后加权融合，命中条件取并集（任一路够强即召回）。
 *
 * @param {{clipVec?: Float32Array|null, dinoVec?: Float32Array|null, limit?: number, minCos?: number, excludeId?: number}} opts
 * @returns {Promise<{id:number, clipCos:number, dinoCos:number, score:number, contentBonus:number}[]>}
 */
export async function nearestImages({ clipVec = null, dinoVec = null, limit = 24, minCos = 0.8, excludeId = 0 } = {}) {
  const wide = Math.min(320, Math.max(limit * 4, limit));
  /** @type {Map<number, {id:number, clipCos:number, dinoCos:number}>} */
  const pool = new Map();
  const touch = (id) => {
    let e = pool.get(id);
    if (!e) {
      e = { id, clipCos: 0, dinoCos: 0 };
      pool.set(id, e);
    }
    return e;
  };

  if (clipVec && clip.clipReady()) {
    // 阈值刻意放低：融合阶段还要靠 DINO 把「实例命中但语义偏」的图捞回来
    const hits = await clip.topSimilar(clipVec, { k: wide, minCos: Math.max(0.62, minCos - 0.12), excludeId });
    for (const h of hits) touch(h.id).clipCos = h.cos;
  }
  if (dinoVec && dino.dinoReady()) {
    const hits = await dino.topSimilar(dinoVec, { k: wide, minCos: 0.4, excludeId });
    for (const h of hits) touch(h.id).dinoCos = h.cos;
  }

  const hits = [...pool.values()]
    .map((h) => {
      const cn = clamp01((h.clipCos - 0.68) / 0.3);
      const dn = clamp01((h.dinoCos - 0.35) / 0.6);
      // 只有一路命中时打折：另一路没认可，证据天然弱一些
      const score = h.clipCos && h.dinoCos ? 0.42 * cn + 0.58 * dn : 0.85 * Math.max(cn, dn);
      return { ...h, score, contentBonus: 0 };
    })
    // 并集命中：CLIP 达到用户阈值，或 DINO 达到实例级强匹配（实测同图裁剪 0.73 / 旋 0.90、异图 0.11）
    .filter((h) => h.clipCos >= minCos || h.dinoCos >= 0.72)
    .sort((a, b) => b.score - a.score);

  if (clipVec && clip.textEncoderReady() && hits.length) {
    try {
      const reranked = await rerankHitsByContent(
        clipVec,
        hits.map((h) => ({ id: h.id, cos: h.score }))
      );
      const bonus = new Map(reranked.map((r) => [r.id, r.contentBonus]));
      for (const h of hits) h.contentBonus = bonus.get(h.id) || 0;
      hits.sort((a, b) => b.score + b.contentBonus - (a.score + a.contentBonus));
    } catch (err) {
      console.warn('[search] 内容重排失败，按融合分排序：', err?.message || err);
    }
  }

  return hits.slice(0, limit);
}

/**
 * 以图搜图：计算上传图的 pHash，找出感知哈希最接近的图（近邻 = 同一张/相似构图）。
 * maxHamming 越大越宽松（0=完全相同，10 左右=高度相似）。
 *
 * 优先走 CLIP + DINOv2 双路向量；模型都没就绪时退回哈希方案。
 *
 * 误匹配治理（参考 PhotoPrism / image-match 的本地做法）：
 * 1. 纯色、近黑的图 pHash 会退化（几乎全 0 或全 1），彼此汉明距离很近却毫不相干——
 *    查询图或候选图哈希信息量过低时，只接受「几乎完全相同」的距离；
 * 2. 对 pHash 粗筛出的候选，重读文件再算一次 dHash（梯度哈希）做第二重校验，
 *    两个哈希都接近才算命中，避免暗色图撞 pHash 带出的无关结果。
 */
export async function searchByImageBuffer(buffer, { limit = 24, maxHamming = 10 } = {}) {
  // 向量优先：对裁剪/旋转/加滤镜的同类图远比哈希鲁棒（模型未就绪时自动退回哈希方案）
  // 返回值必须带上真实引擎：两种模式的可信度差一个量级，前端不能都写成「高度相似」
  let clipVec = null;
  let dinoVec = null;
  if (clip.clipReady()) {
    try {
      clipVec = await clip.embedImage(buffer);
    } catch (err) {
      console.error('[clip] 以图搜图编码失败，改用其它引擎：', err?.message || err);
    }
  }
  if (dino.dinoReady()) {
    try {
      dinoVec = await dino.embedImage(buffer);
    } catch (err) {
      console.error('[dino] 以图搜图编码失败，改用其它引擎：', err?.message || err);
    }
  }
  if (clipVec || dinoVec) {
    try {
      const hits = await nearestImages({ clipVec, dinoVec, limit, minCos: 0.8 });
      if (hits.length) {
        const byId = new Map(hits.map((h) => [h.id, h]));
        const rows = db
          .prepare(`SELECT * FROM images WHERE id IN (${hits.map(() => '?').join(',')})`)
          .all(...hits.map((h) => h.id));
        const sorted = rows.sort((a, b) => byId.get(b.id).score - byId.get(a.id).score);
        return {
          engine: clipVec && dinoVec ? 'clip+dino' : clipVec ? 'clip' : 'dino',
          items: sorted.map((r) => {
            const h = byId.get(r.id);
            return {
              ...lib.toDTO(r),
              cos: h.clipCos ? +h.clipCos.toFixed(4) : undefined,
              dinoCos: h.dinoCos ? +h.dinoCos.toFixed(4) : undefined,
            };
          }),
        };
      }
    } catch (err) {
      console.error('[search] 向量检索失败，退回哈希方案', err?.message || err);
    }
  }

  const phash = await computePHash(buffer);
  if (!phash) throw new Error('无法读取图片');
  const dhash = await computeDHash(buffer);
  // 查询图信息量过低（纯色/纯黑屏截图等）时，pHash 距离不可信
  const weakQuery = hashPopcount(phash) <= 6 || hashPopcount(phash) >= 58;

  // 走内存分桶索引取候选，不再把全表（含大文本列）读进内存逐个比
  const near = lib.findSimilarByPhash(phash, maxHamming, Math.max(240, limit * 8));
  const scored = [];
  if (near.length) {
    const byId = new Map();
    for (let i = 0; i < near.length; i += 400) {
      const ids = near.slice(i, i + 400).map((n) => n.id);
      const rows = db
        .prepare(`SELECT * FROM images WHERE id IN (${ids.map(() => '?').join(',')})`)
        .all(...ids);
      for (const r of rows) byId.set(r.id, r);
    }
    for (const n of near) {
      const r = byId.get(n.id);
      if (!r) continue;
      // 候选图自身哈希退化，且不是几乎完全相同 → 大概率是暗色图撞哈希，直接丢弃
      if (!weakQuery && (hashPopcount(r.phash) <= 6 || hashPopcount(r.phash) >= 58) && n.dist > 2) continue;
      scored.push({ row: r, dist: n.dist });
    }
    scored.sort((a, b) => a.dist - b.dist);
  }

  // 第二重校验：只对头部候选重算 dHash（读原图，本地库里几十张的开销可以接受）
  const dhashLimit = Math.max(12, maxHamming + 2);
  const verified = [];
  const candidates = scored.slice(0, Math.max(limit, 24));
  for (const c of candidates) {
    if (dhash && !weakQuery) {
      try {
        const dh = await computeDHash(c.row.thumb || c.row.abs_path);
        if (dh && hammingHex(dhash, dh) > dhashLimit) continue; // pHash 近但 dHash 远 → 无关图
      } catch {
        /* 文件读不到就不拦（缩略图会显示文件缺失） */
      }
    }
    verified.push(c);
  }

  return {
    engine: 'phash',
    items: verified.slice(0, limit).map((s) => ({ ...lib.toDTO(s.row), hamming: s.dist })),
  };
}

export async function searchByImageDataUrl(dataUrl, opts = {}) {
  const m = String(dataUrl || '').match(/^data:image\/[a-zA-Z+]+;base64,(.+)$/);
  if (!m) throw new Error('需要 base64 图片（data:image/...;base64,...）');
  const buffer = Buffer.from(m[1], 'base64');
  return searchByImageBuffer(buffer, opts);
}

/* ------------------------------- 自然语言搜图（本地 CLIP） ------------------------------- */

/**
 * 本地语义检索：一句话 → CLIP 文本塔 512 维 → 与已建索引的图像向量比余弦。
 *
 * 和下面的 aiSearch 是两回事，别混：
 *  - 这里是真的跨模态召回，能搜「暖色调的日落海边」这种库里的标签根本没写过的描述；
 *  - aiSearch 是 LLM 抽词 + LIKE，标题/标签/描述里没有那个词就搜不到。
 *
 * 模型没就绪、文本塔加载失败、或者库里一张向量都没有时，退回 aiSearch，
 * 并把 degraded/reason 如实带出去（前端不能把关键词结果标成语义搜索）。
 */
export async function semanticSearch(query, { limit = 60, minCos = 0.18 } = {}) {
  const q = String(query || '').trim();
  if (!q) return { items: [], engine: 'keyword', degraded: false, reason: '查询为空', keywords: [] };

  let reason;
  // 文本塔是独立懒加载的：首次要下 ~85MB（已缓存约 10 秒）。绝不能把请求挂在那里等，
  // 先把加载点着，给 4 秒窗口；没就绪就回 loading，前端隔几秒自动重试。
  if (!clip.textEncoderReady()) {
    const loading = clip.textEncoderLoad();
    loading.catch(() => {});
    await Promise.race([
      loading.then(() => true).catch(() => true),
      new Promise((r) => setTimeout(() => r(false), 4000)),
    ]);
  }

  if (clip.textEncoderReady()) {
    try {
      const vec = await clip.embedText(q);
      const hits = await clip.topSimilar(vec, { k: limit, minCos });
      const indexed = clip.embeddingCount();
      const total = db.prepare('SELECT COUNT(*) AS c FROM images').get().c;
      if (hits.length) {
        const byId = new Map(hits.map((h) => [h.id, h.cos]));
        const rows = db
          .prepare(`SELECT * FROM images WHERE id IN (${hits.map(() => '?').join(',')})`)
          .all(...hits.map((h) => h.id));
        const sorted = rows.sort((a, b) => byId.get(b.id) - byId.get(a.id));
        return {
          engine: 'clip',
          items: sorted.map((r) => ({ ...lib.toDTO(r), cos: +byId.get(r.id).toFixed(4) })),
          keywords: [],
          degraded: false,
          reason: '',
          covered: { indexed, total },
        };
      }
      // 模型可用但没命中：**不要**退回关键词。语义模式下用户描述的画面本来就可能
      // 一个字都不在标题/标签里，退回 LIKE 只会给一堆看似相关的噪音。
      return {
        engine: 'clip',
        items: [],
        keywords: [],
        degraded: false,
        reason: '',
        covered: { indexed, total },
      };
    } catch (err) {
      reason = `语义检索失败：${String(err?.message || err).slice(0, 160)}`;
    }
  } else {
    // 4 秒还没好：没报错就是还在下载/加载 —— 回「加载中」，后台继续，前端几秒后自动重试
    const loadError = clip.textEncoderError();
    if (!loadError) {
      return {
        items: [],
        engine: 'loading',
        keywords: [],
        degraded: false,
        reason: '文本模型首次加载中（约 85MB），几秒后自动重试',
      };
    }
    reason = `文本模型加载失败：${String(loadError).slice(0, 160)}`;
  }

  // 降级：LLM 抽词 / 关键词。engine 保持 keyword，degraded 明确为 true
  const fallback = await aiSearch(q, { limit });
  return { ...fallback, degraded: true, reason: reason || fallback.reason };
}

/* ------------------------------- 混合检索（关键词 + 向量） ------------------------------- */

/**
 * RRF（Reciprocal Rank Fusion）融合两路排名。
 *
 * 为什么不用「分数相加」：FTS 的 bm25 分和余弦相似度量纲完全不同，直接相加是玄学；
 * RRF 只看名次，天然免疫量纲，也是搜索引擎里最稳的默认融合方式。
 * k=60 是 Cormack 等人给出的经验值：名次差在前几位时区分度足够，又不至于把
 * 两路的长尾压死。
 */
export function rrfFuse(listA = [], listB = [], { k = 60, weightB = 1 } = {}) {
  const score = new Map();
  const from = new Map();
  const add = (ids, w, tag) => {
    ids.forEach((id, i) => {
      score.set(id, (score.get(id) || 0) + w / (k + i + 1));
      if (!from.has(id)) from.set(id, []);
      from.get(id).push(tag);
    });
  };
  add(listA, 1, 'keyword');
  add(listB, weightB, 'clip');
  return [...score.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([id, s]) => ({ id, score: s, sources: from.get(id) }));
}

/**
 * 混合检索：关键词（标题/标签/描述）与 CLIP 语义两路各取 top-N，再用 RRF 融合。
 *
 * 两路各有盲区：关键词搜不到「描述性说法」，向量搜不到「专有代号/文件名」。
 * 融合的意义不是「更聪明的排序」，而是让两类查询都能出结果，并且如实告诉用户
 * 每条是怎么命中的（sources）。
 */
export async function hybridSearch(query, { limit = 60, vectorWeight = 1 } = {}) {
  const q = String(query || '').trim();
  if (!q) return { items: [], engine: 'keyword', keywords: [], degraded: false, reason: '', sources: {} };

  // 关键词侧：走既有筛选 SQL（含 tag:/color: 等前缀语法）
  let kwIds = [];
  try {
    const kw = lib.listImages({ q, pageSize: Math.min(120, Math.max(limit, 24)) });
    kwIds = (kw.items || []).map((it) => it.id);
  } catch (err) {
    console.warn('[search] 混合检索的关键词侧失败', err?.message || err);
  }

  // 向量侧：沿用语义检索的加载等待与降级策略
  let vecIds = [];
  let vecReason = '';
  let covered = null;
  if (clip.textEncoderReady() || clip.embeddingCount() > 0) {
    try {
      if (!clip.textEncoderReady()) {
        const loading = clip.textEncoderLoad();
        loading.catch(() => {});
        await Promise.race([
          loading.then(() => true).catch(() => true),
          new Promise((r) => setTimeout(() => r(false), 4000)),
        ]);
      }
      if (clip.textEncoderReady()) {
        const vec = await clip.embedText(q);
        const hits = await clip.topSimilar(vec, { k: limit, minCos: 0.15 });
        vecIds = hits.map((h) => h.id);
        covered = { indexed: clip.embeddingCount(), total: db.prepare('SELECT COUNT(*) AS c FROM images').get().c };
      } else {
        vecReason = clip.textEncoderError() ? '文本模型加载失败' : '文本模型加载中';
      }
    } catch (err) {
      vecReason = `语义侧失败：${String(err?.message || err).slice(0, 120)}`;
    }
  } else {
    vecReason = '向量索引为空（先在设置里建立 CLIP 索引）';
  }

  const fused = rrfFuse(kwIds, vecIds, { weightB: vectorWeight }).slice(0, limit);
  if (!fused.length) {
    return {
      items: [],
      total: 0,
      engine: vecIds.length || kwIds.length ? 'hybrid' : 'keyword',
      keywords: [],
      degraded: false,
      reason: '',
      sources: {},
    };
  }
  const byId = new Map(fused.map((f, i) => [f.id, { ...f, rank: i }]));
  const rows = db
    .prepare(`SELECT * FROM images WHERE id IN (${fused.map(() => '?').join(',')})`)
    .all(...fused.map((f) => f.id));
  rows.sort((a, b) => byId.get(a.id).rank - byId.get(b.id).rank);
  const sources = {};
  for (const f of fused) sources[f.id] = f.sources;
  return {
    items: rows.map((r) => ({ ...lib.toDTO(r), sources: byId.get(r.id).sources })),
    total: rows.length,
    engine: 'hybrid',
    keywords: [],
    degraded: !vecIds.length,
    reason: vecIds.length ? '' : vecReason,
    covered,
    sources,
  };
}

/* ------------------------------- AI 语义 / 视觉搜索 ------------------------------- */

/**
 * AI 语义搜索：把自然语言交给 LLM，转成「结构化过滤条件 + 关键词」，再在本地库检索。
 * 复用现有 OpenAI 兼容 AI（无需 embedding）。
 *
 * 注意：这里**没有** embedding/向量召回，本质是「LLM 抽词 + LIKE」。所以必须把
 * engine/degraded 一起返回：未配置 AI 或解析失败时结果只是整句关键词匹配，
 * 页面上不能再标成「AI 语义搜索」。
 */
export async function aiSearch(query, { limit = 60 } = {}) {
  const q = String(query || '').trim();
  if (!q) return { items: [], engine: 'keyword', degraded: false, reason: '', keywords: [] };

  const configured = ai.aiStatus().ready;
  let filters = {};
  let keywords = [];
  let reason = '';

  if (configured) {
    try {
      const parsed = await ai.chatJson(
        [
          {
            role: 'system',
            content:
              '你是图库检索助手。用户用自然语言描述想要的图片，请输出严格 JSON：' +
              '{"filters":{"favorite":"yes"|"no"|null,"minRating":0,"orientation":"landscape"|"portrait"|"square"|null,' +
              '"source":null,"minWidth":0,"minScore":0,"tagsInclude":[]},"keywords":["用于匹配画面内容/场景/主体的词，如 山、演唱会、舞台、红色"]}。' +
              '只输出 JSON，不要解释。',
          },
          { role: 'user', content: q },
        ],
        { temperature: 0.1, timeout: 8000 }
      );
      filters = parsed?.filters || {};
      keywords = Array.isArray(parsed?.keywords) ? parsed.keywords.filter(Boolean) : [];
      if (!keywords.length) reason = 'AI 没有抽出可用关键词';
    } catch (err) {
      reason = String(err?.message || err).slice(0, 200);
    }
  } else {
    reason = '未配置 AI，直接按关键词匹配';
  }

  const engine = keywords.length && !reason ? 'llm' : 'keyword';
  // 只有「配了 AI 却没解析成功」才算降级；本来就没配属于正常的关键词模式
  const degraded = configured && engine !== 'llm';
  // 没有可用关键词时，用整句做关键词
  if (!keywords.length) keywords = [q];

  return { items: runStructuredSearch(filters, keywords, limit), engine, degraded, reason, keywords, filters };
}

/** 结构化条件 + 关键词混合检索（本地 SQL，零额外依赖） */
export function runStructuredSearch(filters = {}, keywords = [], limit = 60) {
  const where = [];
  const params = [];

  const fav = filters?.favorite;
  if (fav === 'yes') where.push('favorite = 1');
  else if (fav === 'no') where.push('favorite = 0');

  if (filters?.minRating > 0) {
    where.push('rating >= ?');
    params.push(Number(filters.minRating));
  }
  if (filters?.minScore > 0) {
    where.push('score >= ?');
    params.push(Number(filters.minScore));
  }
  if (filters?.minWidth > 0) {
    where.push('MAX(width, height) >= ?');
    params.push(Number(filters.minWidth));
  }
  const ori = filters?.orientation;
  if (ori === 'landscape') where.push('width > height * 1.15');
  else if (ori === 'portrait') where.push('height > width * 1.15');
  else if (ori === 'square') where.push('ABS(width - height) <= width * 0.15');

  const src = filters?.source;
  if (typeof src === 'string' && src) {
    where.push('source = ?');
    params.push(src);
  }

  const inc = Array.isArray(filters?.tagsInclude) ? filters.tagsInclude.filter(Boolean) : [];
  for (const t of inc) {
    // 标签倒排表（item_tags，触发器自动同步）：主键索引精确命中，替代此前的
    // (','||tags||',') LIKE '%,tag,%' 全表扫描；语义一致（完整标签匹配）
    where.push('id IN (SELECT image_id FROM item_tags WHERE tag = ?)');
    params.push(String(t).trim());
  }

  // 关键词：匹配标题 / 标签 / 备注 / AI 看图描述
  const kwList = (keywords || []).map((k) => String(k).trim()).filter(Boolean);
  if (kwList.length) {
    const like = kwList
      .map(() => '(title LIKE ? OR tags LIKE ? OR keyword LIKE ? OR note LIKE ? OR id IN (SELECT image_id FROM ai_desc WHERE description LIKE ?))')
      .join(' AND ');
    for (const k of kwList) {
      const p = `%${k}%`;
      params.push(p, p, p, p, p);
    }
    where.push(`(${like})`);
  }

  const sql = `SELECT * FROM images ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY score DESC, created_at DESC LIMIT ?`;
  const rows = db.prepare(sql).all(...params, limit);
  return rows.map(lib.toDTO);
}
