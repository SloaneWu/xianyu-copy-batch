// 持久化层：JSONL、gen/<source_id>.json 断点结果、RFC 4180 多行 CSV（带 UTF-8 BOM 方便表格软件直接打开）。
import { readFileSync, writeFileSync, readdirSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { validateGenResult } from './contracts.mjs';

export function ensureDir(dir) {
  mkdirSync(dir, { recursive: true });
}

export function writeJsonl(path, rows) {
  ensureDir(dirname(path));
  writeFileSync(path, rows.map(r => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''), 'utf8');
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
  ensureDir(genDir);
  writeFileSync(join(genDir, `${result.source_id}.json`), JSON.stringify(result, null, 2) + '\n', 'utf8');
}

export function readGenResults(genDir) {
  const map = new Map();
  if (!existsSync(genDir)) return map;
  for (const name of readdirSync(genDir)) {
    if (!name.endsWith('.json')) continue;
    const obj = JSON.parse(readFileSync(join(genDir, name), 'utf8'));
    if (obj?.source_id) map.set(String(obj.source_id), obj);
  }
  return map;
}

export const REVIEW_HEADERS = [
  'source_id', 'project_id', 'name', 'status', 'risk_flags',
  'title_1', 'title_2', 'title_3', 'chosen_title',
  'content', 'hashtags', 'keywords', 'category_suggestion', 'stickers', 'uncertain_points',
  'images', 'user_name', 'price_yuan', 'channel_cat_id', 'stock', 'express_fee_yuan', 'approve',
];

export const HUMAN_COLUMNS = ['chosen_title', 'user_name', 'price_yuan', 'channel_cat_id', 'stock', 'express_fee_yuan', 'approve'];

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
  ensureDir(dirname(path));
  writeFileSync(path, toCsv(REVIEW_HEADERS, rows), 'utf8');
}

export function readReviewCsv(path) {
  return existsSync(path) ? parseCsv(readFileSync(path, 'utf8')) : [];
}
