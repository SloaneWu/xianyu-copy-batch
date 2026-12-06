// 确定性拼接与草稿构造：把 AI 正文、通用发货模板、话题标签合成为闲鱼详情，并组装 goofish.create 草稿。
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
 * 将人工复核后的 CSV 行与商品记录组装为 goofish.create 输入 + goofish.link 旁路信息。
 * 售价与类目严禁默认或估算，缺失即报错拦截。
 */
export function buildDraft(row, product, cfg, lists) {
  const errors = [];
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

  const rawImages = String(row.images || '').split('|').map(s => s.trim()).filter(Boolean);
  const urls = (rawImages.length ? rawImages : (product?.image_urls || [])).slice(0, cfg.maxListingImages);
  if (!urls.length) errors.push('至少需要 1 张商品远程图片 URL');
  for (const u of urls) {
    try {
      const parsed = new URL(u);
      if (!['http:', 'https:'].includes(parsed.protocol)) errors.push(`无效图片协议：${u}`);
    } catch { errors.push(`无效图片 URL：${u}`); }
  }

  for (const v of checkListing(title, content, cfg, lists))
    errors.push(`[${v.code}] ${v.field}: ${v.detail}`);

  if (errors.length) return { draft: null, link: null, errors };

  const projectId = String(row.project_id || product?.project_id || '').trim();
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
    link: projectId ? { project_id: projectId, source_ids: [String(row.source_id)] } : null,
  };
}
