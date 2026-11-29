// @ts-check
/**
 * 本地零样本打标：不配置任何 AI 供应商、断网也能给素材打上大类标签。
 *
 * 原理：CLIP 的图像塔与文本塔落在同一投影空间，把「一张猫的照片」这类短语编码成
 * 向量，与图片向量算余弦 —— 谁高就是谁。这是零样本分类，不是「AI 猜你想什么」：
 * 只会从下面这份固定清单里选，选不中的（余弦太低）宁可不打标，也不硬塞一个错的。
 *
 * 与外部 AI 的关系：外部 AI 仍能给出更细的描述（场景、风格、物体关系），
 * 但它是可选的；这条路径保证「没配 key / 断网」时自动标签不是不可用。
 */
import * as clip from '../clip.js';
import sharp from 'sharp';
import { db } from '../db.js';
import * as lib from '../library.js';
import { analyzeImageProfile } from './image-profile.js';
import { classifyContentVec } from './content-kind.js';

/**
 * 标签清单：tag 是落到库里中文名，prompt 是给文本塔的英文短语。
 * 英文短语比中文命中率明显高（CLIP 训练集以英文为主），但用户看到的仍是中文标签。
 */
export const LOCAL_TAGS = [
  { tag: '人像', prompt: 'a portrait photo of a person' },
  { tag: '多人合影', prompt: 'a group photo of many people' },
  { tag: '自拍', prompt: 'a selfie taken with a phone' },
  { tag: '猫', prompt: 'a photo of a cat' },
  { tag: '狗', prompt: 'a photo of a dog' },
  { tag: '鸟', prompt: 'a photo of a bird' },
  { tag: '野生动物', prompt: 'a photo of a wild animal in nature' },
  { tag: '风景', prompt: 'a landscape photo of scenery' },
  { tag: '海景', prompt: 'a photo of the ocean and beach' },
  { tag: '山景', prompt: 'a photo of mountains' },
  { tag: '天空', prompt: 'a photo of the sky and clouds' },
  { tag: '夜景', prompt: 'a night photo of a city with lights' },
  { tag: '日落', prompt: 'a sunset or sunrise photo' },
  { tag: '雪景', prompt: 'a photo of snow in winter' },
  { tag: '森林', prompt: 'a photo of a forest with trees' },
  { tag: '花', prompt: 'a close up photo of flowers' },
  { tag: '植物', prompt: 'a photo of a plant or leaves' },
  { tag: '食物', prompt: 'a photo of food on a plate' },
  { tag: '咖啡', prompt: 'a photo of a cup of coffee' },
  { tag: '饮品', prompt: 'a photo of a drink in a glass' },
  { tag: '建筑', prompt: 'a photo of a building or architecture' },
  { tag: '室内', prompt: 'an indoor photo of a room' },
  { tag: '街道', prompt: 'a photo of a city street' },
  { tag: '交通工具', prompt: 'a photo of a car or vehicle' },
  { tag: '飞机', prompt: 'a photo of an airplane' },
  { tag: '火车', prompt: 'a photo of a train' },
  { tag: '船', prompt: 'a photo of a boat on water' },
  { tag: '家具', prompt: 'a photo of furniture in a room' },
  { tag: '服装', prompt: 'a photo of clothes or fashion' },
  { tag: '鞋子', prompt: 'a photo of shoes' },
  { tag: '包', prompt: 'a photo of a bag or handbag' },
  { tag: '首饰', prompt: 'a photo of jewelry' },
  { tag: '化妆品', prompt: 'a photo of cosmetics or skincare products' },
  { tag: '电子产品', prompt: 'a photo of an electronic device' },
  { tag: '手机', prompt: 'a photo of a smartphone' },
  { tag: '电脑', prompt: 'a photo of a laptop or computer' },
  { tag: '截图', prompt: 'a screenshot of a computer or phone interface' },
  { tag: '文字', prompt: 'an image containing a lot of text' },
  { tag: '图表', prompt: 'a chart or infographic with data' },
  { tag: '文档', prompt: 'a scanned document or paper page' },
  { tag: '海报', prompt: 'a poster or flyer design' },
  { tag: '标志', prompt: 'a logo on a plain background' },
  { tag: '插画', prompt: 'an illustration or digital drawing' },
  { tag: '动漫', prompt: 'an anime style illustration' },
  { tag: '游戏', prompt: 'a video game screenshot' },
  { tag: '3D 渲染', prompt: 'a 3d render of an object' },
  { tag: '白底图', prompt: 'a product photo on a pure white background' },
  { tag: '产品图', prompt: 'a commercial product photography shot' },
  { tag: '室内设计', prompt: 'an interior design photo of a decorated room' },
  { tag: '婚礼', prompt: 'a wedding photo' },
  { tag: '运动', prompt: 'a sports action photo' },
  { tag: '音乐', prompt: 'a photo of a musical instrument' },
  { tag: '书', prompt: 'a photo of a book' },
  { tag: '玩具', prompt: 'a photo of a toy' },
  { tag: '纹理', prompt: 'a close up texture or pattern' },
  { tag: '抽象', prompt: 'an abstract colorful composition' },
  // —— 扩展：具体物品与场景 ——
  // CLIP 对「大类」很稳，但用户搜的往往是具体名词（花束、火锅、运动鞋）。
  // 这些标签补的是检索命中率，阈值仍由 minCos 统一把关。
  { tag: '花束', prompt: 'a bouquet of flowers' },
  { tag: '盆栽', prompt: 'a potted plant in a pot' },
  { tag: '水果', prompt: 'fresh fruit on a table' },
  { tag: '蔬菜', prompt: 'fresh vegetables' },
  { tag: '蛋糕', prompt: 'a slice of cake or a birthday cake' },
  { tag: '面包', prompt: 'bread or bakery products' },
  { tag: '火锅', prompt: 'a chinese hot pot meal' },
  { tag: '寿司', prompt: 'sushi on a plate' },
  { tag: '面条', prompt: 'a bowl of noodles' },
  { tag: '烧烤', prompt: 'barbecue skewers on a grill' },
  { tag: '酒', prompt: 'a glass of wine or liquor' },
  { tag: '茶', prompt: 'a cup of tea' },
  { tag: '香水', prompt: 'a perfume bottle' },
  { tag: '口红', prompt: 'a lipstick product' },
  { tag: '护肤品', prompt: 'skincare bottles and cream jars' },
  { tag: '手表', prompt: 'a wristwatch' },
  { tag: '眼镜', prompt: 'a pair of eyeglasses' },
  { tag: '帽子', prompt: 'a hat or cap' },
  { tag: '围巾', prompt: 'a scarf' },
  { tag: '西装', prompt: 'a business suit' },
  { tag: '连衣裙', prompt: 'a dress' },
  { tag: '运动鞋', prompt: 'a pair of sneakers' },
  { tag: '高跟鞋', prompt: 'a pair of high heels' },
  { tag: '沙发', prompt: 'a sofa in a living room' },
  { tag: '床', prompt: 'a bed in a bedroom' },
  { tag: '灯具', prompt: 'a lamp or lighting fixture' },
  { tag: '厨房', prompt: 'a kitchen interior' },
  { tag: '餐具', prompt: 'tableware plates and bowls' },
  { tag: '书架', prompt: 'a bookshelf with books' },
  { tag: '办公室', prompt: 'an office workspace' },
  { tag: '教室', prompt: 'a classroom' },
  { tag: '商场', prompt: 'a shopping mall interior' },
  { tag: '舞台', prompt: 'a concert stage with lights' },
  { tag: '婚礼现场', prompt: 'a wedding ceremony decoration' },
  { tag: '桥梁', prompt: 'a bridge' },
  { tag: '湖泊', prompt: 'a lake' },
  { tag: '海滩', prompt: 'a sandy beach by the sea' },
  { tag: '瀑布', prompt: 'a waterfall' },
  { tag: '草原', prompt: 'a grassland prairie' },
  { tag: '沙漠', prompt: 'a desert landscape' },
  { tag: '城市天际线', prompt: 'a city skyline with tall buildings' },
  { tag: '地铁', prompt: 'a subway train or station' },
  { tag: '自行车', prompt: 'a bicycle' },
  { tag: '摩托车', prompt: 'a motorcycle' },
  { tag: '宠物', prompt: 'a pet animal at home' },
  { tag: '书籍', prompt: 'books on a table' },
  { tag: '吉他', prompt: 'an acoustic guitar' },
  { tag: '钢琴', prompt: 'a piano' },
  { tag: '足球', prompt: 'a soccer ball or soccer game' },
  { tag: '健身', prompt: 'a gym workout' },
];

/** 文本向量缓存：60 条短语只编码一次，之后每张图都是一次点积 */
let labelVecs = null;

async function ensureLabelVecs() {
  if (labelVecs) return labelVecs;
  labelVecs = await clip.embedTexts(LOCAL_TAGS.map((l) => l.prompt));
  return labelVecs;
}

function dot(a, b) {
  let s = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) s += a[i] * b[i];
  return s;
}

/** 像素类型 → 标签。产品/动漫不在这里下结论：必须由内容识别确认，避免白底人像被打成产品 */
const KIND_TAGS = {
  anime: '动漫',
  screenshot: '截图',
  document: '文档',
  graphic: '图形',
  lowlight: '夜景',
  noisy: '高噪点',
};

/**
 * 产品类标签必须由内容识别确认：白底人像的 CLIP 分也会命中「白底图/产品图」，
 * 这正是之前把人物打成产品的原因。人像/风景等一律过滤这些词。
 */
const PRODUCT_TAGS = new Set(['产品图', '白底图', '商品', '静物', '电商']);

/**
 * 内容类型 → 与之天然一致的标签。命中就加一点分：
 * CLIP 在整图上判断「有个人/是张产品图」很稳，但具体标签之间常只差 0.01，
 * 用内容类型做一次轻微先验，能把「人像」从「产品图」旁边拽回来。
 */
const CONTENT_BOOST = {
  person: new Set(['人像', '多人合影', '自拍', '婚礼', '运动', '舞台']),
  landscape: new Set(['风景', '海景', '山景', '天空', '日落', '雪景', '森林', '海滩', '湖泊', '瀑布', '草原', '沙漠', '城市天际线']),
  product: new Set(['产品图', '白底图', '静物', '化妆品', '护肤品', '香水', '手表', '首饰']),
  food: new Set(['食物', '咖啡', '饮品', '水果', '蛋糕', '面包', '火锅', '寿司', '面条', '烧烤', '茶', '酒']),
  animal: new Set(['猫', '狗', '鸟', '野生动物', '宠物']),
  architecture: new Set(['建筑', '室内', '室内设计', '厨房', '办公室', '桥梁', '城市天际线']),
  vehicle: new Set(['交通工具', '飞机', '火车', '船', '自行车', '摩托车', '地铁']),
  plant: new Set(['花', '花束', '植物', '盆栽', '森林']),
  event: new Set(['婚礼', '婚礼现场', '舞台', '运动']),
  anime: new Set(['动漫', '插画', '游戏', '3D 渲染', '抽象']),
  document: new Set(['文档', '截图', '文字', '图表', '海报', '标志']),
};
const CONTENT_BOOST_VALUE = 0.03;

/**
 * 中心裁剪一份给 CLIP 的「第二视角」。
 * 整图上小物体（商品、菜肴）占比太小，224 输入下特征会被背景稀释；
 * 再取一次中心 62% 区域，两个视角各算一遍标签分取较高者（测试时增强）。
 */
async function centerCropBuffer(file) {
  const meta = await sharp(file, { failOn: 'none' }).metadata();
  const W = Number(meta.width) || 0;
  const H = Number(meta.height) || 0;
  if (W < 64 || H < 64) return null;
  const w = Math.round(W * 0.62);
  const h = Math.round(H * 0.62);
  return sharp(file, { failOn: 'none' })
    .extract({ left: Math.round((W - w) / 2), top: Math.round((H - h) / 2), width: w, height: h })
    .resize(448, 448, { fit: 'inside' })
    .jpeg({ quality: 92 })
    .toBuffer();
}


/**
 * 猜一张图的标签。
 * 先用像素统计补上「类型 / 主色 / 画幅」这类零误判标签，再叠加 CLIP 的语义标签。
 * @param {number} imageId
 * @param {{top?:number, minCos?:number}} [opts]
 * @returns {Promise<{tags:string[], scores:{tag:string, cos:number}[]}>}
 */
export async function guessTags(imageId, { top = 3, minCos = 0.24 } = {}) {
  const id = Number(imageId) || 0;
  const row = db.prepare('SELECT id, abs_path FROM images WHERE id = ?').get(id);
  if (!row) throw new Error('图片不存在');
  let vec = clip.getEmbedding(id);
  if (!vec) {
    vec = await clip.embedImage(row.abs_path);
    clip.saveEmbedding(id, vec);
  }
  const vecs = await ensureLabelVecs();
  let content = null;
  try {
    // 复用同一份图像向量，不再解码一次；文本原型已在 ensureLabelVecs 里就绪
    content = await classifyContentVec(vec);
  } catch {
    /* 内容识别失败不影响 CLIP 标签 */
  }
  const scores = LOCAL_TAGS.map((l, i) => ({ tag: l.tag, cos: dot(vec, vecs[i]) }));
  // 第二视角：中心裁剪再算一遍，取较高者（小主体图的标签召回明显更好）
  try {
    const buf = await centerCropBuffer(row.abs_path);
    if (buf) {
      const cropVec = await clip.embedImage(buf);
      for (let i = 0; i < scores.length; i++) {
        const cropCos = dot(cropVec, vecs[i]);
        if (cropCos > scores[i].cos) scores[i].cos = cropCos;
      }
    }
  } catch {
    /* 裁剪失败（RAW/损坏文件）就只用整图 */
  }
  // 内容类型先验：与画面内容一致的标签轻微加分，避免「人像」被「产品图」压下去
  if (content) {
    const boost = CONTENT_BOOST[content.kind];
    if (boost) {
      for (const s of scores) if (boost.has(s.tag)) s.cos += CONTENT_BOOST_VALUE;
    }
  }
  scores.sort((a, b) => b.cos - a.cos);
  const sortedScores = scores.map((s) => ({ tag: s.tag, cos: Math.round(s.cos * 1000) / 1000 }));
  // 阈值卡在「至少有把握」的位置：低于阈值宁可不打标，也别往库里塞错的
  const picked = sortedScores
    .filter((s) => s.cos >= minCos)
    .filter((s) => content?.kind === 'product' || !PRODUCT_TAGS.has(s.tag))
    .slice(0, Math.max(1, Math.min(8, top)));

  // 统计标签不依赖 CLIP，准确率接近 100%，放在前面让搜索先命中
  const derived = [];
  try {
    const p = await analyzeImageProfile(row.abs_path);
    // 有内容识别时以内容为准：白底商品常被像素规则读成文档/截图，白底人像又常被读成产品。
    if (content) {
      if (content.kind === 'document') {
        derived.push('文档');
        if (p.kind === 'screenshot') derived.push('截图');
      } else if (content.kind === 'product') {
        if (content.confidence >= 0.45) derived.push('产品');
      } else {
        derived.push(content.label);
      }
    } else if (KIND_TAGS[p.kind]) {
      // 没有内容识别（文本塔不可用）时才退回像素类型
      derived.push(KIND_TAGS[p.kind]);
    }
    // 技术缺陷与内容无关：夜景/噪点图同时也可以是人像或产品
    if (p.kind === 'lowlight') derived.push('夜景');
    if (p.kind === 'noisy') derived.push('高噪点');
    if (p.dominantColor && p.dominantColor !== '低饱和') derived.push(p.dominantColor);
    if (p.orientation !== '方图') derived.push(p.orientation);
  } catch {
    /* 文件读不了就只保留 CLIP 的结果 */
  }
  const tags = [...new Set([...derived, ...picked.map((p) => p.tag)])].slice(0, Math.max(3, top + 2));
  return { tags, scores: sortedScores.slice(0, 5) };
}

/**
 * 批量给最近素材打本地标签。
 * 已有标签不重复加；dryRun 只回报「会打什么」，方便先看准确率。
 * @param {{limit?:number, top?:number, minCos?:number, dryRun?:boolean}} [opts]
 */
export async function tagBatch({ limit = 20, top = 3, minCos = 0.24, dryRun = true } = {}) {
  if (!clip.clipReady() && !clip.textEncoderReady()) {
    return { ok: false, error: 'CLIP 模型未就绪：先在设置里下载语义模型（之后离线可用）', done: 0, added: 0, remain: 0 };
  }
  const n = Math.max(1, Math.min(200, Number(limit) || 20));
  // 优先处理还没打标签的：打过的再跑一遍只是重复劳动
  const rows = db
    .prepare(
      `SELECT id, tags FROM images
        WHERE (tags = '' OR tags IS NULL) AND abs_path <> ''
        ORDER BY id DESC LIMIT ?`
    )
    .all(n);
  let added = 0;
  const samples = [];
  for (const row of rows) {
    const { tags } = await guessTags(row.id, { top, minCos });
    if (!tags.length) continue;
    samples.push({ id: row.id, tags });
    if (dryRun) continue;
    const cur = String(row.tags || '')
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
    const merged = [...new Set([...cur, ...tags])];
    if (merged.length === cur.length) continue;
    lib.setTags(row.id, merged);
    added++;
  }
  const remain = Number(
    db.prepare("SELECT COUNT(*) AS n FROM images WHERE (tags = '' OR tags IS NULL) AND abs_path <> ''").get()?.n || 0
  );
  return { ok: true, done: rows.length, added, remain, samples: samples.slice(0, 10), dryRun };
}
