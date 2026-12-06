// 持久化层：原子文件写入、整目录原子替换、容错断点读取、review-state.json 跨轮次状态与 RFC4180 CSV。
import {
  readFileSync, writeFileSync, readdirSync, mkdirSync, renameSync, rmSync, unlinkSync, existsSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { assertSafeId, safeChildPath } from './config.mjs';
import { validateGenResult } from './contracts.mjs';

export function ensureDir(dir) {
  mkdirSync(dir, { recursive: true });
}

function uniqueSuffix() {
  return `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/** 临时文件 + 原子重命名，防止半截文件落盘 */
export function writeFileAtomic(targetPath, content) {
  const dir = dirname(resolve(targetPath));
  ensureDir(dir);
  const tmp = join(dir, `.tmp-${uniqueSuffix()}`);
  try {
    if (Buffer.isBuffer(content)) writeFileSync(tmp, content);
    else writeFileSync(tmp, content, 'utf8');
    renameSync(tmp, targetPath);
  } catch (err) {
    try { if (existsSync(tmp)) unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

/** 先在同级临时目录构建完整新内容，成功后原子替换整个目标目录（含空目录场景） */
export async function replaceDirAtomic(targetDir, populateFn) {
  const fullTarget = resolve(targetDir);
  const parent = dirname(fullTarget);
  ensureDir(parent);
  const staging = join(parent, `.staging-${uniqueSuffix()}`);
  const backup = join(parent, `.backup-${uniqueSuffix()}`);
  ensureDir(staging);
  try {
    await populateFn(staging);
    if (existsSync(fullTarget)) renameSync(fullTarget, backup);
    try {
      renameSync(staging, fullTarget);
    } catch (swapErr) {
      if (existsSync(backup) && !existsSync(fullTarget)) {
        try { renameSync(backup, fullTarget); } catch { /* ignore */ }
      }
      throw swapErr;
    }
    if (existsSync(backup)) rmSync(backup, { recursive: true, force: true });
  } catch (err) {
    rmSync(staging, { recursive: true, force: true });
    throw err;
  }
}

export function writeJsonl(path, rows) {
  writeFileAtomic(path, rows.map(r => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''));
}

export function readJsonl(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').split(/\r?\n/).filter(Boolean).map((line, i) => {
    try { return JSON.parse(line); } catch (e) { throw new Error(`${path}:${i + 1} JSON 解析失败: ${e.message}`); }
  });
}

export function writeGenResult(genDir, result) {
  const errors = validateGenResult(result);
  if (errors.length) throw new Error(`GenResult 校验失败 (${result?.source_id}): ${errors.join('；')}`);
  const sid = assertSafeId(result.source_id, 'source_id');
  const dest = safeChildPath(genDir, `${sid}.json`, '生成结果文件');
  writeFileAtomic(dest, JSON.stringify(result, null, 2) + '\n');
}

/** 逐条校验读取生成结果；单件损坏时降级为对应 source_id 的 failed 记录，不阻断整批导出 */
export function readGenResults(genDir) {
  const map = new Map();
  if (!existsSync(genDir)) return map;
  for (const name of readdirSync(genDir)) {
    if (!name.endsWith('.json') || name.startsWith('.')) continue;
    const fileSid = name.slice(0, -5);
    let sid;
    try { sid = assertSafeId(fileSid, 'source_id'); } catch { continue; }
    const full = safeChildPath(genDir, name, '生成结果文件');
    try {
      const obj = JSON.parse(readFileSync(full, 'utf8'));
      if (String(obj?.source_id || '') !== sid) throw new Error(`文件内 source_id (${obj?.source_id}) 与文件名 (${sid}) 不一致`);
      const errs = validateGenResult(obj);
      if (errs.length) throw new Error(errs.join('；'));
      map.set(sid, obj);
    } catch (err) {
      map.set(sid, {
        source_id: sid,
        status: 'failed',
        copy: null,
        check: null,
        rounds: 0,
        duration_ms: 0,
        generator: 'corrupt',
        input_fingerprint: '',
        error: `生成结果损坏已隔离: ${err.message}`,
        created_at: '',
      });
    }
  }
  return map;
}

export const REVIEW_HEADERS = [
  'source_id', 'project_id', 'name', 'status', 'risk_flags',
  'title_1', 'title_2', 'title_3', 'chosen_title',
  'content', 'hashtags', 'keywords', 'category_suggestion', 'stickers', 'uncertain_points',
  'images', 'user_name', 'price_yuan', 'channel_cat_id', 'stock', 'express_fee_yuan', 'approve',
];

export function isApprovedFlag(val) {
  return /^(y|yes|1|true)$/i.test(String(val ?? '').trim());
}

export function readReviewState(path) {
  if (!existsSync(path)) return { version: 1, items: {} };
  const parsed = JSON.parse(readFileSync(path, 'utf8'));
  return { version: 1, items: parsed?.items && typeof parsed.items === 'object' ? parsed.items : {} };
}

export function writeReviewState(path, state) {
  writeFileAtomic(path, JSON.stringify({ version: 1, items: state.items || {} }, null, 2) + '\n');
}

/**
 * 将当前 review.csv 中的人工修改合并回持久化的 review-state.json（不在本次 CSV 中的商品记录原样保留）。
 * 通过与上次导出的 baseline 比对，精准识别未批准行的手改正文/图片，以及批准时的草稿要素快照。
 */
export function syncCsvIntoReviewState(csvRows, state) {
  const items = { ...(state?.items || {}) };
  for (const rawRow of csvRows) {
    const rawSid = String(rawRow.source_id ?? '').trim();
    if (!rawSid) continue;
    const sid = assertSafeId(rawSid, 'CSV source_id');
    const prev = items[sid] || { baseline: null, human: {}, approval_lock: null };
    const base = prev.baseline;

    const csvContent = String(rawRow.content ?? '').replace(/\r\n/g, '\n').trim();
    const csvImages = String(rawRow.images ?? '').trim();

    const customContent = csvContent === ''
      ? null
      : (!base || csvContent !== base.content ? csvContent : null);
    const customImages = csvImages === ''
      ? null
      : (!base || csvImages !== base.images ? csvImages : null);

    const human = {
      chosen_title: String(rawRow.chosen_title ?? '').trim(),
      content: customContent,
      images: customImages,
      user_name: String(rawRow.user_name ?? '').trim(),
      price_yuan: String(rawRow.price_yuan ?? '').trim(),
      channel_cat_id: String(rawRow.channel_cat_id ?? '').trim(),
      stock: String(rawRow.stock ?? '').trim(),
      express_fee_yuan: String(rawRow.express_fee_yuan ?? '').trim(),
      approve: isApprovedFlag(rawRow.approve) ? 'Y' : '',
    };

    const finalTitle = String(human.chosen_title || rawRow.title_1 || '').trim();
    const approval_lock = human.approve === 'Y'
      ? {
          project_id: String(rawRow.project_id ?? '').trim(),
          final_title: finalTitle,
          content: csvContent,
          images: csvImages,
        }
      : null;

    items[sid] = { baseline: base, human, approval_lock };
  }
  return { version: 1, items };
}

function escapeCell(value) {
  const s = value == null ? '' : String(value);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(headers, rows) {
  const lines = [headers.map(escapeCell).join(',')];
  for (const row of rows) lines.push(headers.map(h => escapeCell(row[h] ?? '')).join(','));
  return '\uFEFF' + lines.join('\r\n') + '\r\n';
}

/** RFC 4180 CSV 解析（支持引号内多行文本与转义双引号） */
export function parseCsv(raw) {
  const text = raw.replace(/^\uFEFF/, '');
  const records = [];
  let row = [], cell = '', inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') inQuotes = false;
      else cell += ch;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell); cell = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      if (row.length > 1 || row[0] !== '') records.push(row);
      row = [];
    } else {
      cell += ch;
    }
  }
  if (inQuotes) throw new Error('CSV 格式错误：存在未闭合的双引号');
  if (cell !== '' || row.length) { row.push(cell); records.push(row); }
  if (!records.length) return [];
  const [headers, ...body] = records;
  return body.map(vals => Object.fromEntries(headers.map((h, idx) => [h, vals[idx] ?? ''])));
}

export function writeReviewCsv(path, rows) {
  writeFileAtomic(path, toCsv(REVIEW_HEADERS, rows));
}

export function readReviewCsv(path) {
  return existsSync(path) ? parseCsv(readFileSync(path, 'utf8')) : [];
}
