// 确定性拼接与草稿构造：合成详情正文、校验当前批次货源归属、输出 goofish.create 草稿与待补全绑定模板。
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkListing } from './rules.mjs';

export function loadCommonTemplate(root) {
  return readFileSync(join(root, 'templates', 'common.md'), 'utf8').replace(/\r\n/g, '\n').trim();
}

/** 合成完整闲鱼描述：AI 正文 + 通用发货模板 + 末尾 #话题标签 */
export function assembleContent(body, commonText, hashtags = []) {
  const tagLine = hashtags.map(t => `#${t.replace(/^[#＃]+/, '').trim()}`).filter(t => t.length > 1).join(' ');
  return [body.replace(/\r\n/g, '\n').trim(), commonText.trim(), tagLine].filter(Boolean).join('\n\n');
}

function parseMoney(raw, label, min) {
  if (raw === '' || raw == null) return { value: null, error: `${label}必填` };
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min) return { value: null, error: `${label}必须是 ≥ ${min} 的数字` };
  if (Math.abs(n * 100 - Math.round(n * 100)) > 0.001) return { value: null, error: `${label}最多保留 2 位小数` };
  return { value: n, error: null };
}

/**
 * 将人工复核后的 CSV 行与当前批次商品记录组装为 goofish.create 输入 + 待填商品 ID 的绑定模板。
 * 强制要求 product 存在于当前批次且 project_id、图片集合一致；售价与类目缺失直接拦截。
 */
export function buildDraft(row, product, cfg, lists) {
  const errors = [];
  if (!product) {
    return { draft: null, linkTemplate: null, errors: [`货源 ${row.source_id} 不在当前批次 products.jsonl 中，请先重新执行 export`] };
  }

  const rowProj = String(row.project_id ?? '').trim();
  const prodProj = String(product.project_id ?? '').trim();
  if (rowProj !== prodProj) {
    errors.push(`CSV 的 project_id (${rowProj || '空'}) 与当前批次货源 (${prodProj || '空'}) 不一致`);
  }

  const user_name = String(row.user_name || cfg.defaultUserName || '').trim();
  if (!user_name) errors.push('缺少发布店铺 user_name（可在 review.csv 或 .env 的 DEFAULT_USER_NAME 填写）');

  const title = String(row.chosen_title || row.title_1 || '').trim();
  const content = String(row.content || '').replace(/\r\n/g, '\n').trim();
  const channel_cat_id = String(row.channel_cat_id || '').trim();
  if (!channel_cat_id) errors.push('缺少闲鱼类目 ID channel_cat_id');

  const price = parseMoney(String(row.price_yuan ?? '').trim(), '售价 price_yuan', 0.01);
  if (price.error) errors.push(price.error);

  const expressRaw = String(row.express_fee_yuan ?? '').trim();
  const express = parseMoney(expressRaw !== '' ? expressRaw : cfg.defaultExpressFeeYuan, '运费 express_fee_yuan', 0);
  if (express.error) errors.push(express.error);

  const stockRaw = String(row.stock ?? '').trim();
  const stockNum = stockRaw !== '' ? Number(stockRaw) : cfg.defaultStock;
  if (!Number.isInteger(stockNum) || stockNum < 1 || stockNum > 399960)
    errors.push('库存 stock 必须是 1–399960 的整数');

  const allowedImages = new Set(product.image_urls || []);
  const rawImages = String(row.images || '').split('|').map(s => s.trim()).filter(Boolean);
  const urls = (rawImages.length ? rawImages : (product.image_urls || [])).slice(0, cfg.maxListingImages);
  if (!urls.length) errors.push('至少需要 1 张商品远程图片 URL');
  for (const u of urls) {
    try {
      const parsed = new URL(u);
      if (!['http:', 'https:'].includes(parsed.protocol)) errors.push(`无效图片协议：${u}`);
    } catch { errors.push(`无效图片 URL：${u}`); }
    if (allowedImages.size && !allowedImages.has(u)) {
      errors.push(`图片 URL 不属于当前批次货源：${u}（若货源已换图，请重新执行 export 并复核）`);
    }
  }

  for (const v of checkListing(title, content, cfg, lists))
    errors.push(`[${v.code}] ${v.field}: ${v.detail}`);

  if (errors.length) return { draft: null, linkTemplate: null, errors };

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
  const gid = String(goofishProductId ?? '').trim();
  if (!/^[1-9][0-9]*$/.test(gid)) throw new Error(`无效 goofish_product_id "${goofishProductId ?? ''}"：必须是正整数十进制字符串`);
  const proj = String(template?.project_id ?? '').trim();
  if (!/^[1-9][0-9]*$/.test(proj)) throw new Error(`绑定模板缺少有效十进制 project_id "${proj}"`);
  const sids = Array.isArray(template?.source_ids) ? template.source_ids.map(s => String(s).trim()) : [];
  if (!sids.length || sids.some(s => !/^[1-9][0-9]*$/.test(s))) throw new Error('绑定模板缺少有效十进制 source_ids');
  return { project_id: proj, goofish_product_id: gid, source_ids: sids };
}
