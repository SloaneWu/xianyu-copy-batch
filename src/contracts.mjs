// 数据契约：JSDoc 类型 + 零依赖的手写校验器。各节点只通过这些结构交换数据。

/**
 * @typedef {Object} ProductInput  来自青森国贸 sources.list 的商品（货源）
 * @property {string} source_id
 * @property {string} project_id
 * @property {string} name
 * @property {number|null} price_jpy        采购单价，仅内部参考，不进入提示词
 * @property {string|null} product_url      官网/货源链接
 * @property {string[]} image_urls          远程图片（发布时使用）
 * @property {string[]} local_images        已下载到批次 cache 的图片（给子代理看）
 * @property {string|null} official_excerpt 官网页面摘要
 * @property {string[]} enrich_errors
 */

/**
 * @typedef {Object} SeoCopy  子代理交付结构，对应 schema/seo_copy.schema.json
 * @property {{brand_or_ip:string, official_name:string, spec:string, official_price:string, event:string}} facts
 * @property {{suggestion:string, attributes:string[]}} category
 * @property {string[]} cover_stickers
 * @property {{intent:'precise'|'scarcity'|'scene', text:string}[]} titles
 * @property {string} body
 * @property {string[]} hashtags
 * @property {{core:string[], slang:string[], longtail:string[]}} keywords
 * @property {string[]} uncertain_points
 * @property {string[]} risk_flags
 */

/**
 * @typedef {Object} Issue
 * @property {string} code
 * @property {string} field
 * @property {string} detail
 */

/**
 * @typedef {Object} GenResult  gen/<source_id>.json：生成器与下游之间唯一的契约
 * @property {string} source_id
 * @property {'ok'|'needs_review'|'failed'} status
 * @property {SeoCopy|null} copy
 * @property {{violations:Issue[], warnings:Issue[]}|null} check
 * @property {number} rounds
 * @property {number} duration_ms
 * @property {string} generator
 * @property {string|null} error
 * @property {string} created_at
 */

export const GEN_STATUSES = ['ok', 'needs_review', 'failed'];
export const TITLE_INTENTS = ['precise', 'scarcity', 'scene'];

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const isStrArray = v => Array.isArray(v) && v.every(x => typeof x === 'string');

/** 结构校验（与 JSON Schema 对齐）。返回错误描述列表，空数组表示通过。 */
export function validateSeoCopy(copy) {
  const errors = [];
  const need = (cond, msg) => { if (!cond) errors.push(msg); };
  if (!isObj(copy)) return ['copy 必须是对象'];
  need(isObj(copy.facts), 'facts 必须是对象');
  if (isObj(copy.facts)) for (const k of ['brand_or_ip', 'official_name', 'spec', 'official_price', 'event'])
    need(typeof copy.facts[k] === 'string', `facts.${k} 必须是字符串`);
  need(isObj(copy.category), 'category 必须是对象');
  if (isObj(copy.category)) {
    need(typeof copy.category.suggestion === 'string', 'category.suggestion 必须是字符串');
    need(isStrArray(copy.category.attributes), 'category.attributes 必须是字符串数组');
  }
  need(isStrArray(copy.cover_stickers), 'cover_stickers 必须是字符串数组');
  need(Array.isArray(copy.titles) && copy.titles.every(t => isObj(t) && typeof t.text === 'string' && TITLE_INTENTS.includes(t.intent)),
    `titles 必须是 {intent: ${TITLE_INTENTS.join('|')}, text} 数组`);
  need(typeof copy.body === 'string', 'body 必须是字符串');
  need(isStrArray(copy.hashtags), 'hashtags 必须是字符串数组');
  need(isObj(copy.keywords), 'keywords 必须是对象');
  if (isObj(copy.keywords)) for (const k of ['core', 'slang', 'longtail'])
    need(isStrArray(copy.keywords[k]), `keywords.${k} 必须是字符串数组`);
  need(isStrArray(copy.uncertain_points), 'uncertain_points 必须是字符串数组');
  need(isStrArray(copy.risk_flags), 'risk_flags 必须是字符串数组');
  return errors;
}

/** 确定性规范化：去首尾空白、补 # 前缀、关键词跨组去重。只在结构校验通过后调用。 */
export function normalizeSeoCopy(copy) {
  const clean = arr => arr.map(s => s.trim()).filter(Boolean);
  const seen = new Set();
  const dedupe = arr => clean(arr).filter(w => { const k = w.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
  return {
    facts: Object.fromEntries(Object.entries(copy.facts).map(([k, v]) => [k, v.trim()])),
    category: { suggestion: copy.category.suggestion.trim(), attributes: clean(copy.category.attributes) },
    cover_stickers: clean(copy.cover_stickers),
    titles: copy.titles.map(t => ({ intent: t.intent, text: t.text.trim() })),
    body: copy.body.replace(/\r\n/g, '\n').trim(),
    hashtags: [...new Set(clean(copy.hashtags).map(t => `#${t.replace(/^[#＃]+/, '').trim()}`))].filter(t => t.length > 1),
    keywords: { core: dedupe(copy.keywords.core), slang: dedupe(copy.keywords.slang), longtail: dedupe(copy.keywords.longtail) },
    uncertain_points: clean(copy.uncertain_points),
    risk_flags: clean(copy.risk_flags),
  };
}

/** 校验写入 gen/ 的结果结构 */
export function validateGenResult(r) {
  const errors = [];
  if (!isObj(r)) return ['结果必须是对象'];
  if (typeof r.source_id !== 'string' || !r.source_id) errors.push('source_id 缺失');
  if (!GEN_STATUSES.includes(r.status)) errors.push(`status 必须是 ${GEN_STATUSES.join('/')}`);
  if (r.status !== 'failed') {
    const e = validateSeoCopy(r.copy);
    if (e.length) errors.push(`copy 结构错误：${e.join('；')}`);
  }
  for (const k of ['rounds', 'duration_ms']) if (!Number.isInteger(r[k]) || r[k] < 0) errors.push(`${k} 必须是非负整数`);
  if (typeof r.generator !== 'string') errors.push('generator 必须是字符串');
  return errors;
}

/** 把 sources.list 返回的 products 行映射为 ProductInput（未补充 enrich 字段） */
export function toProductInput(row) {
  if (!isObj(row) || row.id == null || typeof row.name !== 'string') throw new Error('sources.list 行缺少 id 或 name');
  const urls = Array.isArray(row.image_urls) && row.image_urls.length ? row.image_urls : (row.image_url ? [row.image_url] : []);
  return {
    source_id: String(row.id),
    project_id: row.project_id == null ? '' : String(row.project_id),
    name: row.name.trim(),
    price_jpy: typeof row.price_jpy === 'number' ? row.price_jpy : null,
    product_url: row.product_url || null,
    image_urls: urls.filter(u => typeof u === 'string' && /^https?:\/\//.test(u)),
    local_images: [],
    official_excerpt: null,
    enrich_errors: [],
  };
}
