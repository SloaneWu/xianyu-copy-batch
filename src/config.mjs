// 配置与路径边界校验：.env.example 提供全部默认值，.env 与进程环境变量依次覆盖。
import { readFileSync, existsSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { dirname, resolve, join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** 统一单段标识符校验（与 Python 端保持一致，拒绝 . / .. / 路径分隔符 / 控制字符） */
export function assertSafeId(value, label = '标识符') {
  const s = String(value ?? '').trim();
  if (!SAFE_ID_RE.test(s)) {
    throw new Error(`${label} "${value ?? ''}" 非法：仅允许字母数字开头，由字母、数字、下划线或短横线组成（1–64 字符）`);
  }
  return s;
}

/** 确保拼接后的子路径严格位于 baseDir 直接下级，阻断任何目录越界 */
export function safeChildPath(baseDir, leafName, label = '文件名') {
  const leaf = String(leafName ?? '').trim();
  if (!leaf || leaf.startsWith('.') || /[/\\\0]/.test(leaf)) {
    throw new Error(`${label} "${leafName ?? ''}" 含非法路径字符`);
  }
  const parent = resolve(baseDir);
  const full = resolve(parent, leaf);
  if (dirname(full) !== parent) throw new Error(`${label} "${leafName}" 越出目标目录边界`);
  return full;
}

function readEnvFile(path) {
  return existsSync(path) ? parseEnv(readFileSync(path, 'utf8')) : {};
}

function expandPath(value) {
  const p = value.startsWith('~/') ? join(homedir(), value.slice(2)) : value;
  return resolve(ROOT, p);
}

/** @param {Record<string,string>} [overrides] */
export function loadConfig(overrides = {}) {
  const defaults = readEnvFile(join(ROOT, '.env.example'));
  const raw = { ...defaults, ...readEnvFile(join(ROOT, '.env')) };
  for (const key of Object.keys(defaults)) if (process.env[key] !== undefined) raw[key] = process.env[key];
  Object.assign(raw, overrides);

  const str = key => String(raw[key] ?? '').trim();
  const int = key => {
    const n = Number(str(key));
    if (str(key) === '' || !Number.isInteger(n) || n < 0) throw new Error(`配置 ${key} 必须是非负整数，当前为 "${raw[key] ?? ''}"`);
    return n;
  };
  const optNumber = key => {
    if (str(key) === '') return null;
    const n = Number(str(key));
    if (!Number.isFinite(n) || n < 0) throw new Error(`配置 ${key} 必须是非负数字或留空`);
    return n;
  };
  const oneOf = (key, allowed) => {
    if (!allowed.includes(str(key))) throw new Error(`配置 ${key} 只能是 ${allowed.join(' / ')}`);
    return str(key);
  };

  return Object.freeze({
    aomoriRepo: expandPath(str('AOMORI_REPO')),
    dataDir: expandPath(str('DATA_DIR')),
    cliTimeoutMs: int('CLI_TIMEOUT_MS'),
    fetchConcurrency: Math.max(1, int('FETCH_CONCURRENCY')),
    fetchTimeoutMs: int('FETCH_TIMEOUT_MS'),
    maxImages: int('MAX_IMAGES'),
    maxImageBytes: int('MAX_IMAGE_BYTES'),
    maxHtmlBytes: Math.max(1024, int('MAX_HTML_BYTES')),
    maxRedirects: int('MAX_REDIRECTS'),
    officialExcerptChars: int('OFFICIAL_EXCERPT_CHARS'),
    agentType: str('AGENT_TYPE'),
    agentModel: oneOf('AGENT_MODEL', ['flash_lite', 'flash', 'pro', 'inherit']),
    chunk: Math.max(1, int('CHUNK')),
    maxRepair: int('MAX_REPAIR'),
    searchMax: int('SEARCH_MAX'),
    titleMaxWeighted: int('TITLE_MAX_WEIGHTED'),
    titleMaxLength: int('TITLE_MAX_LENGTH'),
    titleFrontChars: int('TITLE_FRONT_CHARS'),
    titleCount: int('TITLE_COUNT'),
    stickerCount: int('STICKER_COUNT'),
    stickerMaxChars: int('STICKER_MAX_CHARS'),
    hashtagMin: int('HASHTAG_MIN'),
    hashtagMax: int('HASHTAG_MAX'),
    keywordMin: int('KEYWORD_MIN'),
    keywordMax: int('KEYWORD_MAX'),
    contentMin: int('CONTENT_MIN'),
    contentMax: int('CONTENT_MAX'),
    maxListingImages: int('MAX_LISTING_IMAGES'),
    defaultUserName: str('DEFAULT_USER_NAME'),
    defaultExpressFeeYuan: optNumber('DEFAULT_EXPRESS_FEE_YUAN'),
    defaultStock: optNumber('DEFAULT_STOCK'),
  });
}

/** 批次目录布局（单一来源，强制单段批次名校验） */
export function batchPaths(cfg, batch) {
  const safeBatch = assertSafeId(batch, '批次名');
  const dir = safeChildPath(cfg.dataDir, safeBatch, '批次名');
  return {
    dir,
    products: join(dir, 'products.jsonl'),
    cache: join(dir, 'cache'),
    gen: join(dir, 'gen'),
    mockGen: join(dir, 'mock_gen'),
    reviewState: join(dir, 'review-state.json'),
    review: join(dir, 'review.csv'),
    drafts: join(dir, 'drafts'),
  };
}
