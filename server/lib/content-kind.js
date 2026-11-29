// @ts-check
/**
 * 画面内容识别（本地 CLIP 零样本）。
 *
 * 为什么需要单独一层：白底人像、白底产品图在像素统计上几乎一样（白底 + 一个主体），
 * 只看「白底占比」必然把人物误判成产品。CLIP 跨模态特征能区分「人」和「商品」，
 * 而且复用语义搜索已经加载的图像塔/文本塔，不额外下载模型。
 *
 * 用途：
 * - 画质增强：人物/风景/产品走不同模型与锐化参数；
 * - AI 打标：只给真正的商品棚拍打「产品」，人像永远不打产品标签；
 * - 以图搜图：同内容类型的候选加权，避免「白底人像」搜出一堆白底商品。
 */
import * as clip from '../clip.js';

/**
 * @typedef {'person'|'landscape'|'product'|'food'|'animal'|'architecture'|'vehicle'|'plant'|'event'|'anime'|'document'} ContentKind
 * @typedef {{kind: ContentKind, label: string, confidence: number, scores: Record<string, number>}} ContentResult
 */

/** 每个类别用多条提示词取平均，单条提示对 CLIP 太敏感 */
const CATEGORIES = [
  {
    kind: 'person',
    label: '人物',
    prompts: [
      'a photo of a person',
      'a portrait photo of a man or woman',
      'people posing in the photo',
      'a selfie of a person',
    ],
  },
  {
    kind: 'landscape',
    label: '风景',
    prompts: [
      'a landscape photo of nature',
      'mountains, lakes, forests and sky',
      'an outdoor scenic view',
      'a travel landscape photograph',
    ],
  },
  {
    kind: 'product',
    label: '产品',
    prompts: [
      'a product photo of a single object on a white background',
      'an e-commerce packshot of merchandise',
      'a commercial product photography of a bottle or device',
      'a catalog photo of a product for sale',
    ],
  },
  {
    kind: 'food',
    label: '美食',
    prompts: ['a photo of food', 'a meal or dish on a table', 'delicious food photography'],
  },
  {
    kind: 'animal',
    label: '动物',
    prompts: ['a photo of an animal', 'a pet cat or dog', 'wildlife photography'],
  },
  {
    kind: 'architecture',
    label: '建筑',
    prompts: ['a building or architecture photo', 'city buildings and streets', 'an interior room photo'],
  },
  {
    kind: 'vehicle',
    label: '车辆',
    prompts: ['a car or motorcycle', 'a vehicle on the road', 'transportation photography'],
  },
  {
    kind: 'plant',
    label: '植物',
    prompts: ['flowers and plants', 'a garden or houseplant', 'a bouquet of flowers'],
  },
  {
    kind: 'event',
    label: '活动',
    prompts: ['a wedding or party event', 'people celebrating at an event', 'a concert or stage performance'],
  },
  {
    kind: 'anime',
    label: '动漫',
    prompts: ['an anime or cartoon illustration', 'a digital painting of a character', 'a manga style drawing'],
  },
  {
    kind: 'document',
    label: '文档',
    prompts: ['a screenshot of a computer interface', 'a document with text', 'a scanned page'],
  },
];

/** @type {Map<ContentKind, Float32Array> | null} */
let protoCache = null;
/** @type {Map<string, string>} */
const LABEL = new Map(CATEGORIES.map((c) => [c.kind, c.label]));

const norm = (v) => {
  let s = 0;
  for (let i = 0; i < v.length; i++) s += v[i] * v[i];
  s = Math.sqrt(s) || 1;
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = v[i] / s;
  return out;
};

function dot(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

/** 文本原型只需要算一次；文本塔没就绪时直接失败，由调用方决定是否降级 */
async function ensureProtos() {
  if (protoCache) return protoCache;
  const prompts = CATEGORIES.flatMap((c) => c.prompts);
  const vecs = await clip.embedTexts(prompts);
  const map = new Map();
  let i = 0;
  for (const c of CATEGORIES) {
    const dim = vecs[i].length;
    const sum = new Float32Array(dim);
    for (let k = 0; k < c.prompts.length; k++) {
      const v = norm(vecs[i + k]);
      for (let d = 0; d < dim; d++) sum[d] += v[d];
    }
    i += c.prompts.length;
    map.set(c.kind, norm(sum));
  }
  protoCache = map;
  return map;
}

/**
 * 用已经算好的图片向量分类（打标/以图搜图复用同一个向量，不再解码一次）。
 * @param {ArrayLike<number>} vec
 * @returns {Promise<ContentResult>}
 */
export async function classifyContentVec(vec) {
  const protos = await ensureProtos();
  const v = norm(Float32Array.from(vec));
  const scores = /** @type {Record<string, number>} */ ({});
  for (const c of CATEGORIES) {
    scores[c.kind] = dot(v, protos.get(c.kind));
  }
  return pickContentKind(scores);
}

/**
 * @param {string} absPath
 * @returns {Promise<ContentResult>}
 */
export async function classifyContent(absPath) {
  return classifyContentVec(await clip.embedImage(absPath));
}

/** 选出内容类型；人像与产品容易同时高分，人物优先，避免白底人像被打成产品。
 *  纯函数，方便单测守住「人物 → 产品」这条回归。
 * @param {Record<string, number>} rawScores
 * @returns {ContentResult}
 */
export function pickContentKind(rawScores) {
  const entries = Object.entries(rawScores).sort((a, b) => b[1] - a[1]);
  const [topKind, topScore] = entries[0];
  const secondScore = entries[1]?.[1] || 0;
  let kind = /** @type {ContentKind} */ (topKind);

  if (topKind === 'document' && topScore >= secondScore + 0.01) {
    // 截图/文档优先：界面截图里往往嵌着产品图、人像，不能被局部内容带跑
    kind = 'document';
  } else if (rawScores.anime >= topScore - 0.012 && rawScores.anime > rawScores.person) {
    // 动漫插画常被 CLIP 读成「document/person」，线条和平涂特征会抬高 anime 分
    kind = 'anime';
  } else if (
    rawScores.person >= rawScores.product - 0.015 &&
    rawScores.person >= topScore - 0.03 &&
    rawScores.person > 0.2
  ) {
    // 人物与产品分数接近时判人物：白底人像是典型场景
    kind = 'person';
  } else if (topKind === 'product') {
    kind = 'product';
  }

  const scores = /** @type {Record<string, number>} */ ({});
  for (const [k, s] of entries) scores[k] = Math.round(s * 1000) / 1000;
  const margin = Math.max(0, (scores[kind] || 0) - (kind === topKind ? secondScore : topScore));
  const confidence = Math.max(0.4, Math.min(0.95, 0.55 + margin * 4));
  return { kind, label: LABEL.get(kind) || '画面', confidence: Math.round(confidence * 100) / 100, scores };
}

/**
 * 以图搜图的内容重排：CLIP 余弦负责语义，内容类型一致再加分。
 * 参考现代检索系统「粗排 → 轻量特征重排」的两阶段做法，避免把语义相近但内容不同的图排前面。
 * @param {ArrayLike<number>} queryVec
 * @param {{id:number, cos:number}[]} hits
 * @returns {Promise<{id:number, cos:number, contentBonus:number, kind:string}[]>}
 */
export async function rerankHitsByContent(queryVec, hits) {
  if (!hits.length) return [];
  let q;
  try {
    q = await classifyContentVec(queryVec);
  } catch {
    return hits.map((h) => ({ ...h, contentBonus: 0, kind: '' }));
  }
  const out = [];
  for (const h of hits) {
    let kind = '';
    let bonus = 0;
    const v = clip.getEmbedding(h.id);
    if (v) {
      try {
        const c = await classifyContentVec(v);
        kind = c.kind;
        if (c.kind === q.kind) bonus = c.confidence >= 0.55 ? 0.035 : 0.02;
        else if ((q.kind === 'person' && c.kind === 'product') || (q.kind === 'product' && c.kind === 'person')) {
          bonus = -0.03; // 人像与产品互相排斥，明确降权
        }
      } catch {
        /* 单个候选失败不影响整体 */
      }
    }
    out.push({ ...h, contentBonus: bonus, kind });
  }
  out.sort((a, b) => b.cos + b.contentBonus - (a.cos + a.contentBonus));
  return out;
}
