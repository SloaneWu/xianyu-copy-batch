// 配置与路径边界校验：.env.example 提供全部默认值，.env 与进程环境变量依次覆盖。
import { readFileSync, existsSync, lstatSync, realpathSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { dirname, resolve, join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
export const SALE_MODES = ['spot', 'preorder'];
export const UPLOAD_HOSTS = ['r2', 'auto', 'imgbb'];
const OS_ROOT_SYMLINKS = new Set(['/tmp', '/var', '/etc']);

/** 校验售卖模式（spot 回国现货 / preorder 提前预定） */
export function assertSaleMode(value, label = '售卖模式') {
  const s = String(value ?? '').trim().toLowerCase();
  if (!SALE_MODES.includes(s)) {
    throw new Error(`${label} "${value ?? ''}" 非法：仅支持 ${SALE_MODES.join(' / ')}`);
  }
  return s;
}

/** 校验图床上传策略（r2 直传青森 Cloudflare R2 / auto 青森默认 / imgbb） */
export function assertUploadHost(value, label = '图床模式') {
  const s = String(value ?? '').trim().toLowerCase();
  if (!UPLOAD_HOSTS.includes(s)) {
    throw new Error(`${label} "${value ?? ''}" 非法：仅支持 ${UPLOAD_HOSTS.join(' / ')}`);
  }
  return s;
}

/** 统一单段标识符校验（与 Python 端保持一致，拒绝 . / .. / 路径分隔符 / 控制字符） */
export function assertSafeId(value, label = '标识符') {
  const s = String(value ?? '').trim();
  if (!SAFE_ID_RE.test(s)) {
    throw new Error(`${label} "${value ?? ''}" 非法：仅允许字母数字开头，由字母、数字、下划线或短横线组成（1–64 字符）`);
  }
  return s;
}

/** 确保拼接后的子路径严格位于 baseDir 直接下级，阻断符号链接逃逸与目录越界 */
export function safeChildPath(baseDir, leafName, label = '文件名') {
  const leaf = String(leafName ?? '').trim();
  if (!leaf || leaf.startsWith('.') || /[/\\\0]/.test(leaf)) {
    throw new Error(`${label} "${leafName ?? ''}" 含非法路径字符`);
  }
  const parent = resolve(baseDir);
  const full = resolve(parent, leaf);
  if (dirname(full) !== parent) throw new Error(`${label} "${leafName}" 越出目标目录边界`);

  const parentStat = lstatSync(parent, { throwIfNoEntry: false });
  if (parentStat) {
    if (parentStat.isSymbolicLink() && !OS_ROOT_SYMLINKS.has(parent)) {
      throw new Error(`${label}父目录 "${baseDir}" 不允许为符号链接`);
    }
    if (!parentStat.isDirectory() && !parentStat.isSymbolicLink()) {
      throw new Error(`${label}父路径 "${baseDir}" 不是有效目录`);
    }
  }

  const fullStat = lstatSync(full, { throwIfNoEntry: false });
  if (fullStat) {
    if (fullStat.isSymbolicLink()) {
      throw new Error(`${label} "${leafName}" 不允许为符号链接`);
    }
    if (parentStat) {
      const realParent = realpathSync(parent);
      const realFull = realpathSync(full);
      if (dirname(realFull) !== realParent) {
        throw new Error(`${label} "${leafName}" 真实路径越出目标目录边界`);
      }
    }
  }
  return full;
}

function readEnvFile(path) {
  return existsSync(path) ? parseEnv(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')) : {};
}

function expandPath(value, key) {
  const raw = String(value ?? '').trim();
  if (!raw) throw new Error(`配置 ${key} 不能为空`);
  const p = raw === '~' ? homedir() : (raw.startsWith('~/') ? join(homedir(), raw.slice(2)) : raw);
  return resolve(ROOT, p);
}

/** @param {Record<string,string>} [overrides] */
export function loadConfig(overrides = {}) {
  const defaults = readEnvFile(join(ROOT, '.env.example'));
  const raw = { ...defaults, ...readEnvFile(join(ROOT, '.env')) };
  for (const key of Object.keys(defaults)) if (process.env[key] !== undefined) raw[key] = process.env[key];
  Object.assign(raw, overrides);

  const str = key => String(raw[key] ?? '').trim();
  const intRange = (key, min = 0, max = Number.MAX_SAFE_INTEGER) => {
    const s = str(key);
    if (!/^\d+$/.test(s)) throw new Error(`配置 ${key} 必须是 ${min}..${max} 的十进制整数，当前为 "${raw[key] ?? ''}"`);
    const n = Number(s);
    if (!Number.isSafeInteger(n) || n < min || n > max) {
      throw new Error(`配置 ${key} 超出允许范围 (${min}..${max})，当前为 "${raw[key] ?? ''}"`);
    }
    return n;
  };
  const optMoney = (key, min = 0) => {
    const s = str(key);
    if (s === '') return null;
    if (!/^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/.test(s)) {
      throw new Error(`配置 ${key} 必须是非负金额（最多 2 位小数）或留空，当前为 "${raw[key] ?? ''}"`);
    }
    const n = Number(s);
    if (!Number.isFinite(n) || n < min || n > 1e12) {
      throw new Error(`配置 ${key} 超出金额允许范围 (${min}..1000000000000)`);
    }
    return n;
  };
  const optStock = key => {
    const s = str(key);
    if (s === '') return null;
    if (!/^[1-9]\d*$/.test(s)) throw new Error(`配置 ${key} 必须是 1..399960 的正整数或留空`);
    const n = Number(s);
    if (!Number.isSafeInteger(n) || n < 1 || n > 399960) {
      throw new Error(`配置 ${key} 必须是 1..399960 的正整数或留空`);
    }
    return n;
  };
  const oneOf = (key, allowed) => {
    if (!allowed.includes(str(key))) throw new Error(`配置 ${key} 只能是 ${allowed.join(' / ')}`);
    return str(key);
  };
  const boolOpt = key => {
    const s = str(key).toLowerCase();
    if (s === 'true' || s === '1') return true;
    if (s === 'false' || s === '0') return false;
    throw new Error(`配置 ${key} 只能是 true / false，当前为 "${raw[key] ?? ''}"`);
  };
  const hostList = key => {
    const items = str(key).split(',').map(s => s.trim().toLowerCase().replace(/\.+$/, '')).filter(Boolean);
    for (const h of items) {
      if (!/^[a-z0-9.-]+$/.test(h) || h.includes('..') || h.startsWith('.') || h.endsWith('.')) {
        throw new Error(`配置 ${key} 包含非法域名 "${h}"`);
      }
    }
    return Object.freeze([...new Set(items)]);
  };

  const aomoriRepo = expandPath(raw.AOMORI_REPO, 'AOMORI_REPO');
  const dataDir = expandPath(raw.DATA_DIR, 'DATA_DIR');
  if (dataDir === ROOT) throw new Error('配置 DATA_DIR 不能指向项目根目录');
  if (dataDir === aomoriRepo) throw new Error('配置 DATA_DIR 不能与 AOMORI_REPO 相同');

  const agentType = str('AGENT_TYPE');
  if (!agentType) throw new Error('配置 AGENT_TYPE 不能为空');

  const hashtagMin = intRange('HASHTAG_MIN', 1, 20);
  const hashtagMax = intRange('HASHTAG_MAX', 1, 20);
  if (hashtagMin > hashtagMax) throw new Error('配置 HASHTAG_MIN 不能大于 HASHTAG_MAX');

  const keywordMin = intRange('KEYWORD_MIN', 1, 50);
  const keywordMax = intRange('KEYWORD_MAX', 1, 50);
  if (keywordMin > keywordMax) throw new Error('配置 KEYWORD_MIN 不能大于 KEYWORD_MAX');

  const contentMin = intRange('CONTENT_MIN', 5, 5000);
  const contentMax = intRange('CONTENT_MAX', 5, 5000);
  if (contentMin > contentMax) throw new Error('配置 CONTENT_MIN 不能大于 CONTENT_MAX');

  const defaultUserName = str('DEFAULT_USER_NAME');
  if (defaultUserName.length > 128) throw new Error('配置 DEFAULT_USER_NAME 长度不能超过 128 个字符');

  const safeImageHosts = hostList('SAFE_IMAGE_HOSTS');
  const requireSafeImageHost = boolOpt('REQUIRE_SAFE_IMAGE_HOST');
  if (requireSafeImageHost && !safeImageHosts.length) {
    throw new Error('配置 REQUIRE_SAFE_IMAGE_HOST=true 时 SAFE_IMAGE_HOSTS 不能为空');
  }

  return Object.freeze({
    aomoriRepo,
    dataDir,
    cliTimeoutMs: intRange('CLI_TIMEOUT_MS', 1),
    fetchConcurrency: intRange('FETCH_CONCURRENCY', 1),
    fetchTimeoutMs: intRange('FETCH_TIMEOUT_MS', 1),
    maxImages: intRange('MAX_IMAGES', 0, 50),
    maxImageBytes: intRange('MAX_IMAGE_BYTES', 1),
    maxHtmlBytes: intRange('MAX_HTML_BYTES', 1024),
    maxRedirects: intRange('MAX_REDIRECTS', 0, 20),
    officialExcerptChars: intRange('OFFICIAL_EXCERPT_CHARS', 1),
    agentType,
    agentModel: oneOf('AGENT_MODEL', ['flash_lite', 'flash', 'pro', 'inherit']),
    chunk: intRange('CHUNK', 1),
    maxRepair: intRange('MAX_REPAIR', 0, 20),
    searchMax: intRange('SEARCH_MAX', 0, 50),
    titleMaxWeighted: intRange('TITLE_MAX_WEIGHTED', 1, 120),
    titleMaxLength: intRange('TITLE_MAX_LENGTH', 1, 60),
    titleFrontChars: intRange('TITLE_FRONT_CHARS', 1, 60),
    titleCount: intRange('TITLE_COUNT', 1, 10),
    stickerCount: intRange('STICKER_COUNT', 1, 10),
    stickerMaxChars: intRange('STICKER_MAX_CHARS', 1, 30),
    hashtagMin,
    hashtagMax,
    keywordMin,
    keywordMax,
    contentMin,
    contentMax,
    maxListingImages: intRange('MAX_LISTING_IMAGES', 1, 9),
    defaultSaleMode: oneOf('DEFAULT_SALE_MODE', SALE_MODES),
    uploadHost: oneOf('UPLOAD_HOST', UPLOAD_HOSTS),
    safeImageHosts,
    requireSafeImageHost,
    defaultUserName,
    defaultExpressFeeYuan: optMoney('DEFAULT_EXPRESS_FEE_YUAN', 0),
    defaultStock: optStock('DEFAULT_STOCK'),
  });
}

/** 批次目录布局（单一来源，强制单段批次名校验；mock 与正式目录完全物理隔离） */
export function batchPaths(cfg, batch, { mock = false } = {}) {
  const safeBatch = assertSafeId(batch, '批次名');
  const dir = safeChildPath(cfg.dataDir, safeBatch, '批次名');
  const gen = safeChildPath(dir, 'gen', '生成目录');
  const mockGen = safeChildPath(dir, 'mock_gen', '模拟生成目录');
  const reviewState = safeChildPath(dir, 'review-state.json', '复核状态文件');
  const review = safeChildPath(dir, 'review.csv', '复核表文件');
  const drafts = safeChildPath(dir, 'drafts', '草稿目录');
  const mockReviewState = safeChildPath(dir, 'mock_review-state.json', '模拟复核状态文件');
  const mockReview = safeChildPath(dir, 'mock_review.csv', '模拟复核表文件');
  const mockDrafts = safeChildPath(dir, 'mock_drafts', '模拟草稿目录');
  const censorInput = safeChildPath(dir, 'censor_input', '打码输入目录');
  const censoredDir = safeChildPath(dir, 'censored', '打码输出目录');
  const censoredReview = safeChildPath(dir, 'censored_review', '打码复查目录');
  const mockCensorInput = safeChildPath(dir, 'mock_censor_input', '模拟打码输入目录');
  const mockCensoredDir = safeChildPath(dir, 'mock_censored', '模拟打码输出目录');
  const mockCensoredReview = safeChildPath(dir, 'mock_censored_review', '模拟打码复查目录');
  const censoredMap = safeChildPath(dir, 'censored-images.json', '打码图映射文件');
  const mockCensoredMap = safeChildPath(dir, 'mock_censored-images.json', '模拟打码图映射文件');
  const hostedMap = safeChildPath(dir, 'hosted-images.json', '转存图映射文件');
  const mockHostedMap = safeChildPath(dir, 'mock_hosted-images.json', '模拟转存图映射文件');
  const censorManifest = safeChildPath(dir, 'censor-manifest.json', '打码清单文件');
  const mockCensorManifest = safeChildPath(dir, 'mock_censor-manifest.json', '模拟打码清单文件');
  return {
    dir,
    products: safeChildPath(dir, 'products.jsonl', '商品列表文件'),
    batchMeta: safeChildPath(dir, 'batch-meta.json', '批次元数据文件'),
    cache: safeChildPath(dir, 'cache', '缓存目录'),
    censorInput,
    censoredDir,
    censoredReview,
    mockCensorInput,
    mockCensoredDir,
    mockCensoredReview,
    gen,
    mockGen,
    reviewState,
    review,
    drafts,
    censoredMap,
    hostedMap,
    censorManifest,
    mockReviewState,
    mockReview,
    mockDrafts,
    mockCensoredMap,
    mockHostedMap,
    mockCensorManifest,
    activeGen: mock ? mockGen : gen,
    activeReviewState: mock ? mockReviewState : reviewState,
    activeReview: mock ? mockReview : review,
    activeDrafts: mock ? mockDrafts : drafts,
    activeCensoredMap: mock ? mockCensoredMap : censoredMap,
    activeHostedMap: mock ? mockHostedMap : hostedMap,
    activeCensorManifest: mock ? mockCensorManifest : censorManifest,
    activeCensorInput: mock ? mockCensorInput : censorInput,
    activeCensoredDir: mock ? mockCensoredDir : censoredDir,
    activeCensoredReview: mock ? mockCensoredReview : censoredReview,
  };
}
