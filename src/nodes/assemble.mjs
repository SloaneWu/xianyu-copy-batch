// 确定性拼接与草稿构造：按售卖模式合成详情正文、结合打码图映射校验归属、输出 goofish.create 草稿与待补全绑定模板。
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { assertSaleMode } from '../config.mjs';
import { checkListing } from './rules.mjs';

const INT64_MAX = 9223372036854775807n;

export function loadCommonTemplate(root, saleMode = 'spot') {
  const mode = assertSaleMode(saleMode);
  const file = mode === 'preorder' ? 'preorder.md' : 'common.md';
  return readFileSync(join(root, 'templates', file), 'utf8').replace(/\r\n?/g, '\n').trim();
}

function sameUrlList(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((u, i) => u === b[i]);
}

/** 检测图片 URL 域名是否全部在闲管家国内稳定拉取白名单中，并标记 .webp 后缀提醒 */
export function inspectImageHosts(urls, safeImageHosts = []) {
  const safeSet = new Set((safeImageHosts || []).map(h => String(h).trim().toLowerCase().replace(/\.+$/, '')));
  const unsafeHosts = [];
  const seenUnsafe = new Set();
  const webpUrls = [];

  for (const raw of (urls || [])) {
    try {
      const u = new URL(String(raw).trim());
      const host = u.hostname.toLowerCase().replace(/\.+$/, '');
      if (safeSet.size > 0 && !safeSet.has(host) && !seenUnsafe.has(host)) {
        seenUnsafe.add(host);
        unsafeHosts.push(host);
      }
      if (/\.webp$/i.test(u.pathname)) webpUrls.push(String(raw).trim());
    } catch { /* 无效 URL 留待 buildDraft 主校验报错 */ }
  }
  return {
    allSafe: unsafeHosts.length === 0,
    unsafeHosts,
    webpUrls,
  };
}

/**
 * 结合生成结果、打码图映射与非打码转存映射，解析单件商品当前的打码状态、图片来源、推荐导出图片与允许草稿集合。
 * 强安全优先级：censored_uploaded > pending_censor（严禁 hostedEntry 绕过） > mirrored > raw。
 */
export function resolveEffectiveImages(product, genResult, censorEntry, cfg, hostedEntry = null) {
  const rawUrls = Array.isArray(product?.image_urls) ? product.image_urls : [];
  const hasUsableGen = Boolean(genResult && genResult.status !== 'failed' && genResult.copy);
  const needsCensor = hasUsableGen ? Boolean(genResult.copy.needs_censor) : false;
  const sameCensor = Boolean(censorEntry && sameUrlList(censorEntry.source_image_urls, rawUrls));
  const sameHosted = Boolean(hostedEntry && sameUrlList(hostedEntry.source_image_urls, rawUrls));

  if (sameCensor && censorEntry.reviewed === true && Array.isArray(censorEntry.uploaded_urls) && censorEntry.uploaded_urls.length > 0) {
    const freshImages = censorEntry.uploaded_urls.slice(0, cfg.maxListingImages);
    return {
      censorStatus: 'censored_uploaded',
      imageSource: 'censored',
      freshImages,
      allowedImageUrls: censorEntry.uploaded_urls,
      staleCensor: false,
      staleHosted: false,
      hostCheck: inspectImageHosts(freshImages, cfg.safeImageHosts),
    };
  }

  const isSkipped = sameCensor && censorEntry.skipped === true;
  if (needsCensor && !isSkipped) {
    const freshImages = rawUrls.slice(0, cfg.maxListingImages);
    return {
      censorStatus: 'pending_censor',
      imageSource: 'raw',
      freshImages,
      allowedImageUrls: rawUrls,
      staleCensor: Boolean(censorEntry && !sameCensor),
      staleHosted: false,
      hostCheck: inspectImageHosts(freshImages, cfg.safeImageHosts),
    };
  }

  const censorStatus = isSkipped ? 'censor_skipped' : 'not_needed';
  if (sameHosted && Array.isArray(hostedEntry.uploaded_urls) && hostedEntry.uploaded_urls.length > 0) {
    const freshImages = hostedEntry.uploaded_urls.slice(0, cfg.maxListingImages);
    return {
      censorStatus,
      imageSource: 'mirrored',
      freshImages,
      allowedImageUrls: hostedEntry.uploaded_urls,
      staleCensor: Boolean(censorEntry && !sameCensor),
      staleHosted: false,
      hostCheck: inspectImageHosts(freshImages, cfg.safeImageHosts),
    };
  }

  const freshImages = rawUrls.slice(0, cfg.maxListingImages);
  return {
    censorStatus,
    imageSource: 'raw',
    freshImages,
    allowedImageUrls: rawUrls,
    staleCensor: Boolean(censorEntry && !sameCensor),
    staleHosted: Boolean(hostedEntry && !sameHosted),
    hostCheck: inspectImageHosts(freshImages, cfg.safeImageHosts),
  };
}

/** 合成完整闲鱼描述：AI 正文 + 通用发货模板 + 末尾 #话题标签 */
export function assembleContent(body, commonText, hashtags = []) {
  const tagLine = hashtags.map(t => `#${t.replace(/^[#＃]+/, '').trim()}`).filter(t => t.length > 1).join(' ');
  return [body.replace(/\r\n?/g, '\n').trim(), commonText.trim(), tagLine].filter(Boolean).join('\n\n');
}

export function parseMoney(raw, label, min) {
  if (raw === '' || raw == null) return { value: null, error: `${label}必填` };
  if (typeof raw === 'number' && !Number.isFinite(raw)) return { value: null, error: `${label}必须是有效数字` };
  const s = String(raw).trim();
  if (!s) return { value: null, error: `${label}必填` };
  if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(s)) {
    return { value: null, error: `${label}必须是十进制数字（最多保留 2 位小数）` };
  }
  if (s.startsWith('-')) return { value: null, error: `${label}必须是 ≥ ${min} 的数字` };
  if (/\.\d{3,}$/.test(s)) return { value: null, error: `${label}最多保留 2 位小数` };
  const n = Math.round(Number(s) * 100) / 100;
  if (!Number.isFinite(n) || n < min || n > 1e12) {
    return { value: null, error: `${label}必须在 ${min}–1000000000000 之间` };
  }
  return { value: n, error: null };
}

function parsePositiveInt64(raw, label) {
  if (typeof raw === 'number' && !Number.isSafeInteger(raw)) {
    throw new Error(`无效 ${label} "${raw}"：超出安全整数范围，请使用十进制字符串`);
  }
  const s = String(raw ?? '').trim();
  if (!/^[1-9][0-9]*$/.test(s) || BigInt(s) > INT64_MAX) {
    throw new Error(`无效 ${label} "${raw ?? ''}"：必须是 1..9223372036854775807 的正整数十进制字符串`);
  }
  return s;
}

/**
 * 将人工复核后的 CSV 行与当前批次商品记录组装为 goofish.create 输入 + 待填商品 ID 的绑定模板。
 * 强制要求 product 存在于当前批次且 project_id、图片集合一致；售价与类目缺失直接拦截。
 */
export function buildDraft(row, product, cfg, lists, opts = {}) {
  const errors = [];
  const warnings = [];
  if (!product) {
    return { draft: null, linkTemplate: null, errors: [`货源 ${row.source_id} 不在当前批次 products.jsonl 中，请先重新执行 export`], warnings };
  }

  if (opts.censorStatus === 'pending_censor') {
    errors.push('该商品标记为需打码 (needs_censor=true)，尚未完成打码复查与图床上传，禁止直接导出原图草稿（请先按 image-censor 复查后执行 censor-upload --reviewed，如系误报可执行 censor-skip）');
  }

  const rowProj = String(row.project_id ?? '').trim();
  const prodProj = String(product.project_id ?? '').trim();
  if (rowProj !== prodProj) {
    errors.push(`CSV 的 project_id (${rowProj || '空'}) 与当前批次货源 (${prodProj || '空'}) 不一致`);
  }

  const user_name = String(row.user_name || cfg.defaultUserName || '').trim();
  if (!user_name) errors.push('缺少发布店铺 user_name（可在 review.csv 或 .env 的 DEFAULT_USER_NAME 填写）');
  else if (user_name.length > 128) errors.push('发布店铺 user_name 长度不能超过 128 字符');

  const title = String(row.chosen_title || row.title_1 || '').trim();
  const content = String(row.content || '').replace(/\r\n?/g, '\n').trim();
  const channel_cat_id = String(row.channel_cat_id || '').trim();
  if (!channel_cat_id) errors.push('缺少闲鱼类目 ID channel_cat_id');
  else if (channel_cat_id.length > 128) errors.push('闲鱼类目 ID channel_cat_id 长度不能超过 128 字符');

  const price = parseMoney(String(row.price_yuan ?? '').trim(), '售价 price_yuan', 0.01);
  if (price.error) errors.push(price.error);

  const expressRaw = String(row.express_fee_yuan ?? '').trim();
  const express = parseMoney(expressRaw !== '' ? expressRaw : cfg.defaultExpressFeeYuan, '运费 express_fee_yuan', 0);
  if (express.error) errors.push(express.error);

  const stockRaw = String(row.stock ?? '').trim();
  let stockNum = null;
  if (stockRaw !== '') {
    if (/^[1-9]\d*$/.test(stockRaw)) stockNum = Number(stockRaw);
  } else if (cfg.defaultStock != null) {
    stockNum = cfg.defaultStock;
  }
  if (!Number.isSafeInteger(stockNum) || stockNum < 1 || stockNum > 399960) {
    errors.push('库存 stock 必须是 1–399960 的整数');
  }

  const effectivePool = Array.isArray(opts.allowedImageUrls) ? opts.allowedImageUrls : (product.image_urls || []);
  const allowedImages = new Set(effectivePool);
  const rawImages = String(row.images || '').split('|').map(s => s.trim()).filter(Boolean);
  if (rawImages.length > cfg.maxListingImages) {
    errors.push(`商品图片最多允许 ${cfg.maxListingImages} 张，当前填写了 ${rawImages.length} 张`);
  }
  const urls = (rawImages.length ? rawImages : effectivePool).slice(0, cfg.maxListingImages);
  if (!urls.length) errors.push('至少需要 1 张商品远程图片 URL');
  for (const u of urls) {
    if (u.length > 4096) {
      errors.push(`图片 URL 长度超过 4096 字符：${u.slice(0, 64)}...`);
      continue;
    }
    try {
      const parsed = new URL(u);
      if (!['http:', 'https:'].includes(parsed.protocol)) errors.push(`无效图片协议：${u}`);
      else if (parsed.username || parsed.password) errors.push(`图片 URL 不允许携带认证信息：${u}`);
    } catch { errors.push(`无效图片 URL：${u}`); }
    if (!allowedImages.has(u)) {
      errors.push(
        opts.censorStatus === 'censored_uploaded'
          ? `图片 URL 不属于当前已登记的打码图列表：${u}（禁止回填未打码原图，请先重新执行 export）`
          : `图片 URL 不属于当前批次货源：${u}（若货源已换图，请重新执行 export 并复核）`
      );
    }
  }

  const hostCheck = inspectImageHosts(urls, cfg.safeImageHosts);
  if (!hostCheck.allSafe) {
    const tip = opts.censorStatus === 'censored_uploaded'
      ? '请先执行 censor-upload --reviewed --host r2 重传至 R2'
      : '请先执行 mirror-images --host r2 转存至 R2';
    const msg = `图片含非白名单海外/日站域名 (${hostCheck.unsafeHosts.join(', ')})，闲管家国内服务器上架可能报“上传第1张图片失败”（${tip}）`;
    if (opts.requireSafeImageHost) errors.push(msg);
    else warnings.push(msg);
  }
  if (hostCheck.webpUrls.length) {
    warnings.push(`图片含 .webp 后缀 (${hostCheck.webpUrls.length} 张)，部分闲管家通道对 webp 兼容性较差`);
  }

  for (const v of checkListing(title, content, cfg, lists))
    errors.push(`[${v.code}] ${v.field}: ${v.detail}`);

  if (errors.length) return { draft: null, linkTemplate: null, errors, warnings };

  const linkTemplate = prodProj
    ? {
        _template: true,
        _note: '待 goofish.create 创建闲鱼商品取得 product_id 后，执行 node cli.mjs link-payload 填入并校验生成正式 goofish.link 输入',
        project_id: prodProj,
        goofish_product_id: null,
        source_ids: [String(product.source_id)],
      }
    : null;

  return {
    errors: [],
    warnings,
    draft: {
      user_name,
      title,
      content,
      images: urls,
      channel_cat_id,
      price_yuan: price.value,
      express_fee_yuan: express.value,
      stock: stockNum,
    },
    linkTemplate,
  };
}

/** 将绑定模板与创建后取得的闲鱼商品 ID 合成为正式 goofish.link 请求体 */
export function buildLinkPayload(template, goofishProductId) {
  const gid = parsePositiveInt64(goofishProductId, 'goofish_product_id');
  let proj;
  try { proj = parsePositiveInt64(template?.project_id, 'project_id'); }
  catch { throw new Error(`绑定模板缺少有效十进制 project_id "${template?.project_id ?? ''}"`); }
  if (!Array.isArray(template?.source_ids) || !template.source_ids.length) {
    throw new Error('绑定模板缺少有效十进制 source_ids');
  }
  const sids = template.source_ids.map(s => {
    try { return parsePositiveInt64(s, 'source_id'); }
    catch { throw new Error('绑定模板缺少有效十进制 source_ids'); }
  });
  if (new Set(sids).size !== sids.length) throw new Error('绑定模板存在重复 source_ids');
  return { project_id: proj, goofish_product_id: gid, source_ids: sids };
}
