// 数据契约：JSDoc 类型、零依赖手写校验器及生成输入指纹计算（与 Python 端完全一致）。
import { createHash } from 'node:crypto';
import { readFileSync, lstatSync, realpathSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { assertSafeId } from './config.mjs';

export const GEN_STATUSES = ['ok', 'needs_review', 'failed'];
export const TITLE_INTENTS = ['precise', 'scarcity', 'scene'];
export const FACT_KEYS = ['brand_or_ip', 'official_name', 'spec', 'official_price', 'event'];

const SPEC_FILES = [
  'schema/seo_copy.schema.json',
  'prompts/seo_agent.md',
  'prompts/batch_adapter.md',
  'prompts/repair.md',
  'rules/banned_words.txt',
  'rules/allow_words.txt',
];

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const isStrArray = v => Array.isArray(v) && v.every(x => typeof x === 'string');

export function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

/** 解析 JSON 并把超出 JS 安全整数范围的整数字面量保留为字符串（与青森 api.mjs 对齐） */
export function parseJsonSafeInts(source) {
  const preserved = String(source).replace(/"(?:\\.|[^"\\])*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g, token => {
    if (/^-?\d+$/.test(token) && !Number.isSafeInteger(Number(token))) return JSON.stringify(token);
    return token;
  });
  return JSON.parse(preserved);
}

/** 计算提示词、Schema、词表与定量规则阈值的联合摘要 */
export function computeSpecDigest(root, cfg) {
  const h = createHash('sha256');
  for (const rel of SPEC_FILES) {
    h.update(rel + '\0');
    h.update(readFileSync(join(root, rel), 'utf8').replace(/\r\n?/g, '\n') + '\0');
  }
  const limits = [
    cfg.titleMaxWeighted, cfg.titleMaxLength, cfg.titleFrontChars, cfg.titleCount,
    cfg.stickerCount, cfg.stickerMaxChars, cfg.hashtagMin, cfg.hashtagMax, cfg.keywordMin, cfg.keywordMax,
    cfg.searchMax, cfg.maxImages, cfg.contentMin, cfg.contentMax,
  ].join(',');
  h.update(`limits:${limits}`);
  return h.digest('hex');
}

/** 校验本地缓存图路径为常规非符号链接文件（若指定 cacheDir 则强制校验位于其真实目录内部） */
export function isSafeLocalImage(filePath, cacheDir = null) {
  if (typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\0')) return false;
  try {
    const st = lstatSync(filePath, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isFile()) return false;
    const dirStat = lstatSync(dirname(filePath), { throwIfNoEntry: false });
    if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return false;
    if (cacheDir) {
      const cacheStat = lstatSync(cacheDir, { throwIfNoEntry: false });
      if (!cacheStat || cacheStat.isSymbolicLink() || !cacheStat.isDirectory()) return false;
      const realCache = realpathSync(cacheDir);
      const realFile = realpathSync(filePath);
      if (!realFile.startsWith(realCache + sep)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** 计算单个商品的输入指纹（涵盖品名、日元原价、链接、远程图列表、本地缓存图字节哈希、官网摘要、售卖模式与规则版本） */
export function computeInputFingerprint(product, specDigest, cacheDir = null, opts = {}) {
  const localHashes = (product.local_images || []).map(p =>
    isSafeLocalImage(p, cacheDir) ? sha256Hex(readFileSync(p)) : `missing:${p}`
  );
  const priceJpy = typeof product.price_jpy === 'number' && Number.isFinite(product.price_jpy) ? product.price_jpy : null;
  const saleMode = String(opts.saleMode || 'spot').trim().toLowerCase() || 'spot';
  const canonical = JSON.stringify({
    image_urls: product.image_urls || [],
    local_image_sha256s: localHashes,
    name: product.name || '',
    official_excerpt: product.official_excerpt || '',
    price_jpy: priceJpy,
    product_url: product.product_url || '',
    sale_mode: saleMode,
    spec_digest: specDigest,
  });
  return sha256Hex(canonical);
}

/** 结构校验（与 JSON Schema 对齐）。返回错误描述列表，空数组表示通过。 */
export function validateSeoCopy(copy) {
  const errors = [];
  const need = (cond, msg) => { if (!cond) errors.push(msg); };
  if (!isObj(copy)) return ['copy 必须是对象'];
  need(isObj(copy.facts), 'facts 必须是对象');
  if (isObj(copy.facts)) {
    for (const k of FACT_KEYS) need(typeof copy.facts[k] === 'string', `facts.${k} 必须是字符串`);
  }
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
  if (copy.needs_censor !== undefined) need(typeof copy.needs_censor === 'boolean', 'needs_censor 必须是布尔值');
  if (copy.censor_reason !== undefined) need(typeof copy.censor_reason === 'string', 'censor_reason 必须是字符串');
  return errors;
}

/** 确定性规范化：去首尾空白、补 # 前缀、关键词跨组去重。只在结构校验通过后调用。 */
export function normalizeSeoCopy(copy) {
  const clean = arr => arr.map(s => s.trim()).filter(Boolean);
  const seen = new Set();
  const dedupe = arr => clean(arr).filter(w => { const k = w.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
  return {
    facts: Object.fromEntries(FACT_KEYS.map(k => [k, copy.facts[k].trim()])),
    category: { suggestion: copy.category.suggestion.trim(), attributes: clean(copy.category.attributes) },
    cover_stickers: clean(copy.cover_stickers),
    titles: copy.titles.map(t => ({ intent: t.intent, text: t.text.trim() })),
    body: copy.body.replace(/\r\n?/g, '\n').trim(),
    hashtags: [...new Set(clean(copy.hashtags).map(t => `#${t.replace(/^[#＃]+/, '').trim()}`))].filter(t => t.length > 1),
    keywords: { core: dedupe(copy.keywords.core), slang: dedupe(copy.keywords.slang), longtail: dedupe(copy.keywords.longtail) },
    uncertain_points: clean(copy.uncertain_points),
    risk_flags: clean(copy.risk_flags),
    needs_censor: Boolean(copy.needs_censor),
    censor_reason: copy.needs_censor ? String(copy.censor_reason ?? '').trim() : '',
  };
}

/** 校验写入 gen/ 或 mock_gen/ 的结果结构 */
export function validateGenResult(r) {
  const errors = [];
  if (!isObj(r)) return ['结果必须是对象'];
  try { assertSafeId(r.source_id, 'source_id'); } catch (e) { errors.push(e.message); }
  if (!GEN_STATUSES.includes(r.status)) errors.push(`status 必须是 ${GEN_STATUSES.join('/')}`);
  if (typeof r.input_fingerprint !== 'string' || !/^[0-9a-f]{16,64}$/.test(r.input_fingerprint))
    errors.push('input_fingerprint 缺失或格式非法');
  if (r.status !== 'failed') {
    const e = validateSeoCopy(r.copy);
    if (e.length) errors.push(`copy 结构错误：${e.join('；')}`);
  } else if (r.copy != null) {
    const e = validateSeoCopy(r.copy);
    if (e.length) errors.push(`failed 状态下附带的 copy 结构错误：${e.join('；')}`);
  }
  for (const k of ['rounds', 'duration_ms']) if (!Number.isInteger(r[k]) || r[k] < 0) errors.push(`${k} 必须是非负整数`);
  if (typeof r.generator !== 'string' || !r.generator) errors.push('generator 必须是非空字符串');
  return errors;
}

function sanitizeHttpUrl(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s || s.length > 4096 || !/^https?:\/\//i.test(s)) return null;
  try {
    const u = new URL(s);
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) return null;
    return s.toWellFormed();
  } catch {
    return null;
  }
}

/** 把 sources.list 返回的 products 行映射为 ProductInput（校验 source_id、大整数安全边界与 URL 格式） */
export function toProductInput(row) {
  if (!isObj(row) || row.id == null || typeof row.name !== 'string' || !row.name.trim())
    throw new Error('sources.list 行缺少有效 id 或 name');
  if (typeof row.id === 'number' && !Number.isSafeInteger(row.id))
    throw new Error('source_id 超出 JS 安全整数范围，请使用十进制字符串');
  if (typeof row.project_id === 'number' && !Number.isSafeInteger(row.project_id))
    throw new Error('project_id 超出 JS 安全整数范围，请使用十进制字符串');

  const source_id = assertSafeId(row.id, 'source_id');
  const project_id = row.project_id == null || String(row.project_id).trim() === ''
    ? ''
    : assertSafeId(row.project_id, 'project_id');
  const urls = Array.isArray(row.image_urls) && row.image_urls.length ? row.image_urls : (row.image_url ? [row.image_url] : []);
  return {
    source_id,
    project_id,
    name: row.name.trim().toWellFormed(),
    price_jpy: typeof row.price_jpy === 'number' && Number.isFinite(row.price_jpy) ? row.price_jpy : null,
    product_url: sanitizeHttpUrl(row.product_url),
    image_urls: urls.map(sanitizeHttpUrl).filter(Boolean),
    local_images: [],
    official_excerpt: null,
    enrich_errors: [],
  };
}
