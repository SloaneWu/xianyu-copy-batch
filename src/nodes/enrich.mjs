// 素材预处理节点：公网目标地址校验（防 SSRF + DNS 重绑定固定 IP）、手动重定向检查、流式解压字节截断、URL 哈希缓存及过期缓存清理。
import { readFileSync, readdirSync, unlinkSync, lstatSync } from 'node:fs';
import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { join, extname } from 'node:path';
import { createGunzip, createUnzip, createBrotliDecompress } from 'node:zlib';
import { assertSafeId, safeChildPath } from '../config.mjs';
import { sha256Hex } from '../contracts.mjs';
import { ensureDir, writeFileAtomic } from '../store.mjs';

const MIME_EXT = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
};
const ALLOWED_IMG_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif']);
const ENTITIES = {
  '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'", '&#39;': "'",
  '&nbsp;': ' ', '&yen;': '¥', '&copy;': '©', '&reg;': '®', '&trade;': '™',
};
const REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);

function isForbiddenIPv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;          // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true;                    // 链路本地与云元数据 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true;           // 私网 172.16.0.0/12
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 88 && c === 99) return true;         // 6to4 中继任播 192.88.99.0/24
  if (a === 192 && b === 168) return true;                    // 私网 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true;       // 基准测试网段 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;                                  // 组播与保留网段
  return false;
}

function wordsToIPv4(hi, lo) {
  return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
}

function parseIPv6Words(ip) {
  let norm;
  try { norm = new URL(`http://[${ip}]/`).hostname.slice(1, -1); } catch { return null; }
  const halves = norm.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = halves.length === 2 ? 8 - left.length - right.length : 0;
  if (fill < 0 || (halves.length === 1 && left.length !== 8)) return null;
  const words = [...left, ...Array(fill).fill('0'), ...right].map(h =>
    /^[0-9a-f]{1,4}$/i.test(h) ? parseInt(h, 16) : NaN
  );
  return words.length === 8 && words.every(w => w >= 0 && w <= 0xffff) ? words : null;
}

/** 判断 IP（含全展开 IPv6、IPv4 映射/兼容、NAT64、6to4、Teredo 等）是否属于受限地址 */
export function isForbiddenIp(rawIp) {
  const raw = String(rawIp || '').trim();
  if (!raw || raw.includes('%')) return true;
  const ip = raw.replace(/^\[|\]$/g, '').toLowerCase();
  const ver = isIP(ip);
  if (ver === 4) return isForbiddenIPv4(ip);
  if (ver !== 6) return true;

  const w = parseIPv6Words(ip);
  if (!w) return true;
  const [w0, w1, w2, w3, w4, w5, w6, w7] = w;

  if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0) {
    return true;                                              // ::/96（含 ::、::1 与 IPv4 兼容地址 ::a.b.c.d）
  }
  if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0xffff) {
    return isForbiddenIPv4(wordsToIPv4(w6, w7));              // ::ffff:0:0/96 IPv4 映射地址
  }
  if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0xffff && w5 === 0) {
    return isForbiddenIPv4(wordsToIPv4(w6, w7));              // ::ffff:0:0:0/96 SIIT 转换地址
  }
  if (w0 === 0x0064 && w1 === 0xff9b && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0) {
    return isForbiddenIPv4(wordsToIPv4(w6, w7));              // 64:ff9b::/96 NAT64 公认前缀
  }
  if (w0 === 0x0064 && w1 === 0xff9b && w2 === 0x0001) return true; // 64:ff9b:1::/48 本地 NAT64
  if (w0 === 0x0100 && w1 === 0 && w2 === 0 && w3 === 0) return true; // 100::/64 丢弃前缀
  if (w0 === 0x2001 && (w1 & 0xfe00) === 0x0000) return true; // 2001::/23（含 Teredo 2001::/32 与基准网段）
  if (w0 === 0x2001 && w1 === 0x0db8) return true;            // 2001:db8::/32 文档保留
  if (w0 === 0x2002) return isForbiddenIPv4(wordsToIPv4(w1, w2)); // 2002::/16 6to4 嵌入 IPv4
  if ((w0 & 0xfe00) === 0xfc00) return true;                  // fc00::/7 唯一本地
  if ((w0 & 0xffc0) === 0xfe80) return true;                  // fe80::/10 链路本地
  if ((w0 & 0xffc0) === 0xfec0) return true;                  // fec0::/10 废弃站点本地
  if ((w0 & 0xff00) === 0xff00) return true;                  // ff00::/8 组播
  return false;
}

/** 解析并校验目标 URL 及全部 DNS 记录，返回可固定绑定的公网 IP 集合 */
export async function resolveSafeTarget(urlStr, lookupFn = dnsLookup) {
  let parsed;
  try { parsed = new URL(urlStr); } catch { throw new Error(`无效 URL: ${urlStr}`); }
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error(`不允许的协议: ${parsed.protocol}`);
  if (parsed.username || parsed.password) throw new Error('不允许携带认证信息的 URL');

  const rawHost = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const host = rawHost.replace(/\.+$/, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error(`禁止访问本地或内网主机: ${rawHost || urlStr}`);
  }
  const ipVer = isIP(host);
  if (ipVer) {
    if (rawHost !== host || isForbiddenIp(host)) throw new Error(`禁止访问内网或保留 IP: ${rawHost}`);
    return { parsed, host, records: [{ address: host, family: ipVer }] };
  }
  const records = await lookupFn(host, { all: true, verbatim: true });
  if (!Array.isArray(records) || !records.length) throw new Error(`DNS 无法解析主机: ${host}`);
  const pinned = [];
  for (const rec of records) {
    const fam = isIP(rec?.address);
    if (!fam || isForbiddenIp(rec.address)) throw new Error(`主机 ${host} 解析到受限地址 ${rec?.address}`);
    pinned.push({ address: rec.address, family: fam });
  }
  return { parsed, host, records: pinned };
}

/** 校验 URL 协议、主机名及 DNS 解析出的全部 IP 均为公网地址 */
export async function assertSafeUrl(urlStr, lookupFn = dnsLookup) {
  const { parsed } = await resolveSafeTarget(urlStr, lookupFn);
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
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err;
  } finally {
    reader.releaseLock?.();
  }
  return Buffer.concat(chunks, total);
}

function makePinnedLookup(pinnedRecords) {
  return (_hostname, opts, cb) => {
    const options = typeof opts === 'function' ? {} : (opts || {});
    const callback = typeof opts === 'function' ? opts : cb;
    const wantFamily = options.family === 4 || options.family === 6 ? options.family : 0;
    const matched = wantFamily ? pinnedRecords.filter(r => r.family === wantFamily) : pinnedRecords;
    if (!matched.length) {
      callback(Object.assign(new Error('无匹配的已校验公网 IP'), { code: 'ENOTFOUND' }));
      return;
    }
    if (options.all) callback(null, matched);
    else callback(null, matched[0].address, matched[0].family);
  };
}

function pinnedRequestHop(target, { headers, signal, maxBytes, truncate }) {
  const { parsed, host, records } = target;
  const reqFn = parsed.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolvePromise, reject) => {
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      err ? reject(err) : resolvePromise(val);
    };

    const req = reqFn({
      protocol: parsed.protocol,
      hostname: host,
      port: parsed.port || undefined,
      path: `${parsed.pathname}${parsed.search}`,
      method: 'GET',
      agent: false,
      servername: isIP(host) ? undefined : host,
      lookup: makePinnedLookup(records),
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
        'Accept-Encoding': 'gzip, deflate, br',
        ...headers,
      },
      signal,
    }, res => {
      const status = res.statusCode || 0;
      if (REDIRECT_CODES.has(status)) {
        res.resume();
        finish(null, { redirect: true, status, location: String(res.headers.location || '') });
        return;
      }
      if (status < 200 || status >= 300) {
        res.resume();
        finish(new Error(`HTTP ${status}`));
        return;
      }

      const encoding = String(res.headers['content-encoding'] || '').trim().toLowerCase();
      const declared = Number(res.headers['content-length'] || 0);
      if (!encoding && !truncate && declared > maxBytes) {
        res.destroy();
        finish(new Error(`内容长度超过上限 (${declared}B > ${maxBytes}B)`));
        return;
      }

      let stream = res;
      if (encoding === 'gzip' || encoding === 'x-gzip') stream = res.pipe(createGunzip());
      else if (encoding === 'deflate') stream = res.pipe(createUnzip());
      else if (encoding === 'br') stream = res.pipe(createBrotliDecompress());
      else if (encoding && encoding !== 'identity') {
        res.destroy();
        finish(new Error(`不支持的响应压缩格式: ${encoding}`));
        return;
      }

      const chunks = [];
      let total = 0;
      const cleanup = () => {
        if (stream !== res) stream.destroy();
        res.destroy();
      };
      const onAbort = () => {
        cleanup();
        finish(signal.reason || new Error('请求超时'));
      };
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener('abort', onAbort, { once: true });

      res.on('error', err => { signal.removeEventListener('abort', onAbort); cleanup(); finish(err); });
      if (stream !== res) {
        stream.on('error', err => { signal.removeEventListener('abort', onAbort); cleanup(); finish(err); });
      }
      stream.on('data', chunk => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (total + buf.length > maxBytes) {
          signal.removeEventListener('abort', onAbort);
          if (truncate) {
            const remain = maxBytes - total;
            if (remain > 0) { chunks.push(buf.subarray(0, remain)); total += remain; }
            cleanup();
            finish(null, {
              redirect: false,
              buffer: Buffer.concat(chunks, total),
              contentType: String(res.headers['content-type'] || ''),
            });
          } else {
            cleanup();
            finish(new Error(`响应超过字节上限 (${maxBytes}B)`));
          }
          return;
        }
        chunks.push(buf);
        total += buf.length;
      });
      stream.on('end', () => {
        signal.removeEventListener('abort', onAbort);
        finish(null, {
          redirect: false,
          buffer: Buffer.concat(chunks, total),
          contentType: String(res.headers['content-type'] || ''),
        });
      });
    });

    req.on('error', err => finish(err));
    req.end();
  });
}

/** 安全抓取：每次重定向重新校验并固定绑定已解析的公网 IP（防 DNS 重绑定），全程共享单一总超时 */
export async function safeFetchBytes(urlStr, { maxBytes, timeoutMs, maxRedirects = 3, truncate = false, headers = {}, fetchFn, lookupFn = dnsLookup }) {
  let current = urlStr;
  const signal = AbortSignal.timeout(timeoutMs);

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const target = await resolveSafeTarget(current, lookupFn);
    if (fetchFn === undefined) {
      const hopRes = await pinnedRequestHop(target, { headers, signal, maxBytes, truncate });
      if (hopRes.redirect) {
        if (!hopRes.location) throw new Error(`HTTP ${hopRes.status} 缺少跳转地址`);
        if (hop === maxRedirects) throw new Error(`重定向超过上限 (${maxRedirects})`);
        current = new URL(hopRes.location, current).toString();
        continue;
      }
      return { buffer: hopRes.buffer, contentType: hopRes.contentType, finalUrl: current };
    }

    const res = await fetchFn(current, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', ...headers },
      redirect: 'manual',
      signal,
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
  return s.replace(/&(?:#(\d{1,7})|#x([0-9a-fA-F]{1,6})|amp|lt|gt|quot|apos|#39|nbsp|yen|copy|reg|trade);/gi, (m, dec, hex) => {
    if (dec !== undefined || hex !== undefined) {
      const cp = dec !== undefined ? parseInt(dec, 10) : parseInt(hex, 16);
      if (cp >= 0x20 && cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff)) {
        return String.fromCodePoint(cp);
      }
      return m;
    }
    return ENTITIES[m.toLowerCase()] ?? m;
  });
}

function detectCharset(bytes, contentType = '') {
  const headerMatch = contentType.match(/charset\s*=\s*["']?([\w.-]+)/i);
  const headAscii = Buffer.from(bytes.subarray(0, 4096)).toString('latin1');
  const metaMatch = headAscii.match(/charset\s*=\s*["']?([\w.-]+)/i);
  const raw = (headerMatch?.[1] || metaMatch?.[1] || 'utf-8').trim().toLowerCase();
  if (/shift[_-]?jis|^sjis$|^x-sjis$|^ms932$|^cp932$|^windows-31j$/.test(raw)) return 'shift_jis';
  if (/euc[_-]?jp/.test(raw)) return 'euc-jp';
  return raw || 'utf-8';
}

function extractMetaDescription(html) {
  const metaTagRe = /<meta\b[^>]*>/gi;
  const attrRe = /([a-zA-Z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  let tagMatch;
  while ((tagMatch = metaTagRe.exec(html)) !== null) {
    const attrs = {};
    let m;
    attrRe.lastIndex = 0;
    while ((m = attrRe.exec(tagMatch[0])) !== null) {
      attrs[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? '';
    }
    const key = (attrs.name || attrs.property || '').toLowerCase();
    if ((key === 'description' || key === 'og:description') && attrs.content) {
      const cleaned = decodeHtmlEntities(attrs.content.replace(/\s+/g, ' ').trim());
      if (cleaned) return cleaned;
    }
  }
  return '';
}

/** 纯函数：从网页原始字节提取标题、描述与正文摘要（兼容 UTF-8 / Shift_JIS / EUC-JP 等，无孤立代理项） */
export function extractHtmlExcerpt(bytes, contentType = '', maxChars = 1500) {
  let html;
  try { html = new TextDecoder(detectCharset(bytes, contentType)).decode(bytes); }
  catch { html = new TextDecoder('utf-8').decode(bytes); }

  const withoutNoise = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|template)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');

  const title = decodeHtmlEntities((withoutNoise.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '').replace(/\s+/g, ' ').trim());
  const metaDesc = extractMetaDescription(withoutNoise);

  const bodyText = decodeHtmlEntities(
    withoutNoise
      .replace(/<(header|footer|nav)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  );

  const combined = [title && `标题: ${title}`, metaDesc && `简介: ${metaDesc}`, bodyText && `正文: ${bodyText}`]
    .filter(Boolean)
    .join('\n')
    .toWellFormed();
  if (!combined) return null;
  const sliced = combined.slice(0, maxChars).replace(/[\uD800-\uDBFF]$/, '');
  return sliced || null;
}

function sniffMagicExt(buf) {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return '.png';
  if (buf.length >= 6 && (buf.subarray(0, 6).toString('latin1') === 'GIF87a' || buf.subarray(0, 6).toString('latin1') === 'GIF89a')) return '.gif';
  if (buf.length >= 12 && buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return '.webp';
  return null;
}

function resolveImageExt(urlStr, contentType = '', buf = Buffer.alloc(0)) {
  const mime = contentType.split(';')[0].trim().toLowerCase();
  if (mime) {
    if (MIME_EXT[mime]) return MIME_EXT[mime];
    if (mime !== 'application/octet-stream' && mime !== 'binary/octet-stream') {
      throw new Error(`非受支持的图片 Content-Type: ${mime}`);
    }
  }
  const magic = sniffMagicExt(buf);
  if (magic) return magic;
  const head = buf.subarray(0, 64).toString('latin1').trimStart().toLowerCase();
  if (head.startsWith('<!doctype') || head.startsWith('<html') || head.startsWith('<svg') || head.startsWith('<?xml')) {
    throw new Error('响应内容为网页或矢量标记而非位图');
  }
  try {
    const ext = extname(new URL(urlStr).pathname).toLowerCase();
    if (ALLOWED_IMG_EXTS.has(ext)) return ext === '.jpeg' ? '.jpg' : ext;
  } catch { /* ignore */ }
  if (!mime) return '.jpg';
  throw new Error(`无法从响应识别受支持的图片格式: ${contentType}`);
}

function findCachedByPrefix(itemDir, prefix) {
  const dirStat = lstatSync(itemDir, { throwIfNoEntry: false });
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null;
  for (const f of readdirSync(itemDir)) {
    if (!f.startsWith(prefix) || f.includes('.tmp-')) continue;
    let full;
    try { full = safeChildPath(itemDir, f, '缓存图片文件名'); } catch { continue; }
    const st = lstatSync(full, { throwIfNoEntry: false });
    if (st && !st.isSymbolicLink() && st.isFile() && st.size > 0) return { full, name: f };
  }
  return null;
}

async function downloadImage(urlStr, itemDir, index, cfg, netOpts) {
  const urlHash = sha256Hex(urlStr).slice(0, 8);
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
  const ext = resolveImageExt(finalUrl, contentType, buffer);
  ensureDir(itemDir);
  const name = `img_${index}_${urlHash}${ext}`;
  const full = safeChildPath(itemDir, name, '缓存图片文件名');
  writeFileAtomic(full, buffer);
  return { full, name };
}

async function fetchExcerpt(urlStr, itemDir, cfg, netOpts) {
  const urlHash = sha256Hex(urlStr).slice(0, 16);
  const name = `excerpt_${urlHash}.txt`;
  const cacheFile = safeChildPath(itemDir, name, '缓存摘要文件名');
  const st = lstatSync(cacheFile, { throwIfNoEntry: false });
  if (st && st.isFile()) return { excerpt: readFileSync(cacheFile, 'utf8') || null, name };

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
  const dirStat = lstatSync(itemDir, { throwIfNoEntry: false });
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return;
  for (const f of readdirSync(itemDir)) {
    if (!activeNames.has(f)) {
      const target = join(itemDir, f);
      const st = lstatSync(target, { throwIfNoEntry: false });
      if (st && (st.isFile() || st.isSymbolicLink())) {
        try { unlinkSync(target); } catch { /* ignore */ }
      }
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

/** 补齐商品拟上架范围（最多 maxListingImages 张）的本地原图缓存，供打码流程使用 */
export async function ensureListingImagesCached(product, cacheDir, cfg, netOpts = {}) {
  const sid = assertSafeId(product.source_id, 'source_id');
  const itemDir = safeChildPath(cacheDir, sid, 'source_id');
  const targets = (product.image_urls || []).slice(0, cfg.maxListingImages);
  const local_images = [];
  const errors = [];
  for (let i = 0; i < targets.length; i++) {
    try {
      const { full } = await downloadImage(targets[i], itemDir, i, cfg, netOpts);
      local_images.push(full);
    } catch (e) {
      errors.push(`image[${i}]: ${e.message}`);
    }
  }
  return { local_images, errors };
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
