// 素材预处理节点：公网目标地址校验（防 SSRF）、手动重定向检查、流式字节截断、URL 哈希缓存及过期缓存清理。
import { readFileSync, readdirSync, unlinkSync, existsSync, statSync } from 'node:fs';
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { join, extname } from 'node:path';
import { assertSafeId, safeChildPath } from '../config.mjs';
import { sha256Hex } from '../contracts.mjs';
import { ensureDir, writeFileAtomic } from '../store.mjs';

const MIME_EXT = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif' };
const ENTITIES = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&nbsp;': ' ', '&yen;': '¥' };
const REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);

function isForbiddenIPv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;          // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true;                    // 链路本地与云元数据
  if (a === 172 && b >= 16 && b <= 31) return true;           // 私网 172.16.0.0/12
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 168) return true;                    // 私网 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true;       // 基准测试网段
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;                                  // 组播与保留网段
  return false;
}

/** 判断 IP（含 IPv4 映射的 IPv6 地址）是否属于环回、私网、链路本地或保留地址 */
export function isForbiddenIp(rawIp) {
  const ip = String(rawIp || '').replace(/^\[|\]$/g, '').split('%')[0].trim().toLowerCase();
  const ver = isIP(ip);
  if (ver === 4) return isForbiddenIPv4(ip);
  if (ver !== 6) return true;

  if (ip === '::' || ip === '::1') return true;
  if (ip.startsWith('::ffff:')) {
    const tail = ip.slice(7);
    if (isIP(tail) === 4) return isForbiddenIPv4(tail);
    const hextets = tail.split(':');
    if (hextets.length === 2) {
      const hi = parseInt(hextets[0], 16), lo = parseInt(hextets[1], 16);
      if (Number.isFinite(hi) && Number.isFinite(lo)) {
        return isForbiddenIPv4(`${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`);
      }
    }
    return true;
  }
  const first = parseInt(ip.split(':')[0] || '0', 16);
  if ((first & 0xfe00) === 0xfc00) return true;               // fc00::/7 唯一本地
  if ((first & 0xffc0) === 0xfe80) return true;               // fe80::/10 链路本地
  if ((first & 0xff00) === 0xff00) return true;               // ff00::/8 组播
  if (ip.startsWith('2001:db8:') || ip.startsWith('2001:0db8:')) return true;
  return false;
}

/** 校验 URL 协议、主机名及 DNS 解析出的全部 IP 均为公网地址 */
export async function assertSafeUrl(urlStr, lookupFn = dnsLookup) {
  let parsed;
  try { parsed = new URL(urlStr); } catch { throw new Error(`无效 URL: ${urlStr}`); }
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error(`不允许的协议: ${parsed.protocol}`);
  if (parsed.username || parsed.password) throw new Error('不允许携带认证信息的 URL');

  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error(`禁止访问本地或内网主机: ${host || urlStr}`);
  }
  if (isIP(host)) {
    if (isForbiddenIp(host)) throw new Error(`禁止访问内网或保留 IP: ${host}`);
    return parsed;
  }
  const records = await lookupFn(host, { all: true, verbatim: true });
  if (!Array.isArray(records) || !records.length) throw new Error(`DNS 无法解析主机: ${host}`);
  for (const rec of records) {
    if (isForbiddenIp(rec.address)) throw new Error(`主机 ${host} 解析到受限地址 ${rec.address}`);
  }
  return parsed;
}

async function readStreamBounded(body, maxBytes, truncate) {
  if (!body) return Buffer.alloc(0);
  const chunks = [];
  let total = 0;
  const reader = body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const buf = Buffer.from(value);
      if (total + buf.length > maxBytes) {
        if (truncate) {
          const remain = maxBytes - total;
          if (remain > 0) { chunks.push(buf.subarray(0, remain)); total += remain; }
          await reader.cancel().catch(() => {});
          break;
        }
        await reader.cancel().catch(() => {});
        throw new Error(`响应超过字节上限 (${maxBytes}B)`);
      }
      chunks.push(buf);
      total += buf.length;
    }
  } finally {
    reader.releaseLock?.();
  }
  return Buffer.concat(chunks, total);
}

/** 安全抓取：每次重定向均重新校验目标 URL 与公网 IP，并按流式字节上限读取 */
export async function safeFetchBytes(urlStr, { maxBytes, timeoutMs, maxRedirects = 3, truncate = false, headers = {}, fetchFn = fetch, lookupFn = dnsLookup }) {
  let current = urlStr;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    await assertSafeUrl(current, lookupFn);
    const res = await fetchFn(current, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', ...headers },
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (REDIRECT_CODES.has(res.status)) {
      await res.body?.cancel?.().catch(() => {});
      const loc = res.headers.get('location');
      if (!loc) throw new Error(`HTTP ${res.status} 缺少跳转地址`);
      if (hop === maxRedirects) throw new Error(`重定向超过上限 (${maxRedirects})`);
      current = new URL(loc, current).toString();
      continue;
    }
    if (!res.ok) {
      await res.body?.cancel?.().catch(() => {});
      throw new Error(`HTTP ${res.status}`);
    }
    const declared = Number(res.headers.get('content-length') || 0);
    if (!truncate && declared > maxBytes) {
      await res.body?.cancel?.().catch(() => {});
      throw new Error(`内容长度超过上限 (${declared}B > ${maxBytes}B)`);
    }
    const buffer = await readStreamBounded(res.body, maxBytes, truncate);
    return { buffer, contentType: res.headers.get('content-type') || '', finalUrl: current };
  }
  throw new Error('抓取未返回最终响应');
}

function decodeHtmlEntities(s) {
  return s.replace(/&(?:amp|lt|gt|quot|#39|nbsp|yen);/g, m => ENTITIES[m] ?? m);
}

function detectCharset(bytes, contentType = '') {
  const headerMatch = contentType.match(/charset=([\w-]+)/i);
  const headAscii = Buffer.from(bytes.subarray(0, 2048)).toString('latin1');
  const metaMatch = headAscii.match(/charset=["']?([\w-]+)/i);
  const raw = (headerMatch?.[1] || metaMatch?.[1] || 'utf-8').toLowerCase();
  if (raw.includes('shift') || raw === 'sjis' || raw === 'ms932') return 'shift_jis';
  if (raw.includes('euc-jp')) return 'euc-jp';
  return 'utf-8';
}

/** 纯函数：从网页原始字节提取标题、描述与正文摘要（兼容 UTF-8 / Shift_JIS） */
export function extractHtmlExcerpt(bytes, contentType = '', maxChars = 1500) {
  let html;
  try { html = new TextDecoder(detectCharset(bytes, contentType)).decode(bytes); }
  catch { html = new TextDecoder('utf-8').decode(bytes); }

  const pick = re => decodeHtmlEntities((html.match(re)?.[1] || '').replace(/\s+/g, ' ').trim());
  const title = pick(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const metaDesc = pick(/<meta[^>]+(?:name|property)=["'](?:description|og:description)["'][^>]+content=["']([^"']*)/i)
    || pick(/<meta[^>]+content=["']([^"']*)["'][^>]+(?:name|property)=["'](?:description|og:description)["']/i);

  const bodyText = decodeHtmlEntities(
    html
      .replace(/<(script|style|noscript|svg|header|footer|nav)[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  );

  const combined = [title && `标题: ${title}`, metaDesc && `简介: ${metaDesc}`, bodyText && `正文: ${bodyText}`]
    .filter(Boolean)
    .join('\n');
  return combined.slice(0, maxChars) || null;
}

function guessExt(urlStr, contentType = '') {
  const mime = contentType.split(';')[0].trim().toLowerCase();
  if (MIME_EXT[mime]) return MIME_EXT[mime];
  try {
    const ext = extname(new URL(urlStr).pathname).toLowerCase();
    if (['.jpg', '.jpeg', '.png', '.webp', '.gif'].includes(ext)) return ext === '.jpeg' ? '.jpg' : ext;
  } catch { /* ignore */ }
  return '.jpg';
}

function findCachedByPrefix(itemDir, prefix) {
  if (!existsSync(itemDir)) return null;
  const hit = readdirSync(itemDir).find(f => f.startsWith(prefix) && !f.includes('.tmp-'));
  if (!hit) return null;
  const full = join(itemDir, hit);
  return statSync(full).size > 0 ? { full, name: hit } : null;
}

async function downloadImage(urlStr, itemDir, index, cfg, netOpts) {
  const urlHash = sha256Hex(urlStr).slice(0, 16);
  const prefix = `img_${index}_${urlHash}.`;
  const cached = findCachedByPrefix(itemDir, prefix);
  if (cached) return cached;

  const { buffer, contentType, finalUrl } = await safeFetchBytes(urlStr, {
    maxBytes: cfg.maxImageBytes,
    timeoutMs: cfg.fetchTimeoutMs,
    maxRedirects: cfg.maxRedirects,
    truncate: false,
    ...netOpts,
  });
  if (!buffer.length) throw new Error('图片字节为空');
  ensureDir(itemDir);
  const name = `img_${index}_${urlHash}${guessExt(finalUrl, contentType)}`;
  const full = safeChildPath(itemDir, name, '缓存图片文件名');
  writeFileAtomic(full, buffer);
  return { full, name };
}

async function fetchExcerpt(urlStr, itemDir, cfg, netOpts) {
  const urlHash = sha256Hex(urlStr).slice(0, 16);
  const name = `excerpt_${urlHash}.txt`;
  const cacheFile = safeChildPath(itemDir, name, '缓存摘要文件名');
  if (existsSync(cacheFile)) return { excerpt: readFileSync(cacheFile, 'utf8') || null, name };

  const { buffer, contentType } = await safeFetchBytes(urlStr, {
    maxBytes: cfg.maxHtmlBytes,
    timeoutMs: cfg.fetchTimeoutMs,
    maxRedirects: cfg.maxRedirects,
    truncate: true,
    headers: { Accept: 'text/html,application/xhtml+xml' },
    ...netOpts,
  });
  const excerpt = extractHtmlExcerpt(new Uint8Array(buffer), contentType, cfg.officialExcerptChars);
  if (excerpt) { ensureDir(itemDir); writeFileAtomic(cacheFile, excerpt); }
  return { excerpt, name: excerpt ? name : null };
}

function pruneStaleCache(itemDir, activeNames) {
  if (!existsSync(itemDir)) return;
  for (const f of readdirSync(itemDir)) {
    if (!activeNames.has(f)) {
      try { unlinkSync(join(itemDir, f)); } catch { /* ignore */ }
    }
  }
}

export async function enrichProduct(product, cacheDir, cfg, netOpts = {}) {
  const sid = assertSafeId(product.source_id, 'source_id');
  const itemDir = safeChildPath(cacheDir, sid, 'source_id');
  const local_images = [];
  const enrich_errors = [];
  const activeNames = new Set();

  const targets = product.image_urls.slice(0, cfg.maxImages);
  for (let i = 0; i < targets.length; i++) {
    try {
      const { full, name } = await downloadImage(targets[i], itemDir, i, cfg, netOpts);
      local_images.push(full);
      activeNames.add(name);
    } catch (e) {
      enrich_errors.push(`image[${i}]: ${e.message}`);
    }
  }

  let official_excerpt = null;
  if (product.product_url) {
    try {
      const { excerpt, name } = await fetchExcerpt(product.product_url, itemDir, cfg, netOpts);
      official_excerpt = excerpt;
      if (name) activeNames.add(name);
    } catch (e) {
      enrich_errors.push(`product_url: ${e.message}`);
    }
  }

  pruneStaleCache(itemDir, activeNames);
  return { ...product, local_images, official_excerpt, enrich_errors };
}

/** 固定并发池执行素材预处理 */
export async function enrichAll(products, cacheDir, cfg, netOpts = {}) {
  const out = new Array(products.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(cfg.fetchConcurrency, Math.max(1, products.length)) }, async () => {
    while (cursor < products.length) {
      const idx = cursor++;
      out[idx] = await enrichProduct(products[idx], cacheDir, cfg, netOpts);
    }
  });
  await Promise.all(workers);
  return out;
}
