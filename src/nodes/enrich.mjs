// 素材预处理节点：下载前 K 张商品图到本地缓存供只读子代理识图，并抓取官网页面摘要（失败自动跳过，不阻塞主流程）。
import { writeFileSync, readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join, extname } from 'node:path';
import { ensureDir } from '../store.mjs';

const MIME_EXT = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif' };
const ENTITIES = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&nbsp;': ' ', '&yen;': '¥' };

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

/** 纯函数：从网页原始字节提取标题、描述与正文摘要（兼容日文站常见的 Shift_JIS / UTF-8） */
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

function findCachedImage(itemDir, index) {
  if (!existsSync(itemDir)) return null;
  const hit = readdirSync(itemDir).find(f => f.startsWith(`img_${index}.`));
  if (!hit) return null;
  const full = join(itemDir, hit);
  return statSync(full).size > 0 ? full : null;
}

async function downloadImage(urlStr, itemDir, index, cfg) {
  const cached = findCachedImage(itemDir, index);
  if (cached) return cached;
  const res = await fetch(urlStr, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' },
    signal: AbortSignal.timeout(cfg.fetchTimeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const declared = Number(res.headers.get('content-length') || 0);
  if (declared > cfg.maxImageBytes) throw new Error(`图片超过上限 (${declared}B)`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (!buf.length || buf.length > cfg.maxImageBytes) throw new Error(`图片字节异常 (${buf.length}B)`);
  ensureDir(itemDir);
  const dest = join(itemDir, `img_${index}${guessExt(urlStr, res.headers.get('content-type') || '')}`);
  writeFileSync(dest, buf);
  return dest;
}

async function fetchExcerpt(urlStr, itemDir, cfg) {
  const cacheFile = join(itemDir, 'excerpt.txt');
  if (existsSync(cacheFile)) return readFileSync(cacheFile, 'utf8') || null;
  const res = await fetch(urlStr, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', Accept: 'text/html,application/xhtml+xml' },
    signal: AbortSignal.timeout(cfg.fetchTimeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  const excerpt = extractHtmlExcerpt(bytes, res.headers.get('content-type') || '', cfg.officialExcerptChars);
  if (excerpt) { ensureDir(itemDir); writeFileSync(cacheFile, excerpt, 'utf8'); }
  return excerpt;
}

export async function enrichProduct(product, cacheDir, cfg) {
  const itemDir = join(cacheDir, product.source_id);
  const local_images = [];
  const enrich_errors = [];
  const targets = product.image_urls.slice(0, cfg.maxImages);
  for (let i = 0; i < targets.length; i++) {
    try { local_images.push(await downloadImage(targets[i], itemDir, i, cfg)); }
    catch (e) { enrich_errors.push(`image[${i}]: ${e.message}`); }
  }
  let official_excerpt = product.official_excerpt || null;
  if (!official_excerpt && product.product_url) {
    try { official_excerpt = await fetchExcerpt(product.product_url, itemDir, cfg); }
    catch (e) { enrich_errors.push(`product_url: ${e.message}`); }
  }
  return { ...product, local_images, official_excerpt, enrich_errors };
}

/** 固定并发池执行素材预处理 */
export async function enrichAll(products, cacheDir, cfg) {
  const out = new Array(products.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(cfg.fetchConcurrency, products.length) }, async () => {
    while (cursor < products.length) {
      const idx = cursor++;
      out[idx] = await enrichProduct(products[idx], cacheDir, cfg);
    }
  });
  await Promise.all(workers);
  return out;
}
