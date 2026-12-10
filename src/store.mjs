// 持久化层：原子文件写入、整目录原子替换、容错断点读取、review-state.json 跨轮次状态与防公式注入 RFC4180 CSV。
import {
  readFileSync, writeFileSync, readdirSync, mkdirSync, renameSync, rmSync, unlinkSync, existsSync, lstatSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { assertSafeId, safeChildPath } from './config.mjs';
import { validateGenResult } from './contracts.mjs';

const FORMULA_WRITE_RE = /^'*(?:[\t\r\n ]*[=+\-@]|[\t\r])/;
const FORMULA_READ_RE = /^'+(?:[\t\r\n ]*[=+\-@]|[\t\r])/;

export function ensureDir(dir) {
  mkdirSync(dir, { recursive: true });
}

function uniqueSuffix() {
  return `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/** 临时文件 + 原子重命名，防止半截文件落盘且拒绝符号链接目标 */
export function writeFileAtomic(targetPath, content) {
  const fullTarget = resolve(targetPath);
  const targetStat = lstatSync(fullTarget, { throwIfNoEntry: false });
  if (targetStat?.isSymbolicLink()) {
    throw new Error(`目标文件不允许为符号链接: ${targetPath}`);
  }
  const dir = dirname(fullTarget);
  ensureDir(dir);
  const tmp = join(dir, `.tmp-${uniqueSuffix()}`);
  try {
    if (Buffer.isBuffer(content)) writeFileSync(tmp, content);
    else writeFileSync(tmp, content, 'utf8');
    renameSync(tmp, fullTarget);
  } catch (err) {
    try { if (existsSync(tmp)) unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

/** 先在同级临时目录构建完整新内容，成功后原子替换整个目标目录（含空目录场景） */
export async function replaceDirAtomic(targetDir, populateFn) {
  const fullTarget = resolve(targetDir);
  const targetStat = lstatSync(fullTarget, { throwIfNoEntry: false });
  if (targetStat?.isSymbolicLink()) {
    throw new Error(`目标目录不允许为符号链接: ${targetDir}`);
  }
  const parent = dirname(fullTarget);
  ensureDir(parent);
  const staging = join(parent, `.staging-${uniqueSuffix()}`);
  const backup = join(parent, `.backup-${uniqueSuffix()}`);
  ensureDir(staging);
  try {
    await populateFn(staging);
    if (lstatSync(fullTarget, { throwIfNoEntry: false })) renameSync(fullTarget, backup);
    try {
      renameSync(staging, fullTarget);
    } catch (swapErr) {
      if (lstatSync(backup, { throwIfNoEntry: false }) && !lstatSync(fullTarget, { throwIfNoEntry: false })) {
        try { renameSync(backup, fullTarget); } catch { /* ignore */ }
      }
      throw swapErr;
    }
    if (lstatSync(backup, { throwIfNoEntry: false })) rmSync(backup, { recursive: true, force: true });
  } catch (err) {
    rmSync(staging, { recursive: true, force: true });
    throw err;
  }
}

export function writeJsonl(path, rows) {
  writeFileAtomic(path, rows.map(r => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''));
}

export function readJsonl(path) {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st) return [];
  if (st.isSymbolicLink()) throw new Error(`JSONL 文件不允许为符号链接: ${path}`);
  const out = [];
  const lines = readFileSync(path, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    try { out.push(JSON.parse(trimmed)); }
    catch (e) { throw new Error(`${path}:${i + 1} JSON 解析失败: ${e.message}`); }
  }
  return out;
}

export function writeGenResult(genDir, result) {
  const errors = validateGenResult(result);
  if (errors.length) throw new Error(`GenResult 校验失败 (${result?.source_id}): ${errors.join('；')}`);
  const sid = assertSafeId(result.source_id, 'source_id');
  const dest = safeChildPath(genDir, `${sid}.json`, '生成结果文件');
  writeFileAtomic(dest, JSON.stringify(result, null, 2) + '\n');
}

/** 逐条校验读取生成结果；单件 JSON 损坏时降级为对应 source_id 的 failed 记录，不阻断整批导出 */
export function readGenResults(genDir) {
  const map = new Map();
  const dirStat = lstatSync(genDir, { throwIfNoEntry: false });
  if (!dirStat) return map;
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error(`生成结果目录非法或为符号链接: ${genDir}`);
  }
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

export const REQUIRED_REVIEW_HEADERS = [
  'source_id', 'project_id', 'name', 'status', 'risk_flags',
  'title_1', 'title_2', 'title_3', 'chosen_title',
  'content', 'hashtags', 'keywords', 'category_suggestion', 'stickers', 'uncertain_points',
  'images', 'user_name', 'price_yuan', 'channel_cat_id', 'stock', 'express_fee_yuan', 'approve',
];

export const REVIEW_HEADERS = [
  'source_id', 'project_id', 'name', 'status', 'risk_flags', 'censor_status', 'censor_reason',
  'title_1', 'title_2', 'title_3', 'chosen_title',
  'content', 'hashtags', 'keywords', 'category_suggestion', 'stickers', 'uncertain_points',
  'images', 'user_name', 'price_yuan', 'channel_cat_id', 'stock', 'express_fee_yuan', 'approve',
];

export function isApprovedFlag(val) {
  return /^(y|yes|1|true)$/i.test(String(val ?? '').trim());
}

/** 表格公式注入防护（双向无损双射：写出时加前导单引号，读回时精准剥离） */
export function sanitizeFormulaCell(value) {
  const s = value == null ? '' : String(value);
  return FORMULA_WRITE_RE.test(s) ? `'${s}` : s;
}

export function unsanitizeFormulaCell(value) {
  const s = value == null ? '' : String(value);
  return FORMULA_READ_RE.test(s) ? s.slice(1) : s;
}

export function readReviewState(path) {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st) return { version: 1, exported_ids: [], items: {} };
  if (st.isSymbolicLink()) throw new Error(`复核状态文件不允许为符号链接: ${path}`);
  const parsed = JSON.parse(readFileSync(path, 'utf8'));
  return {
    version: 1,
    exported_ids: Array.isArray(parsed?.exported_ids) ? parsed.exported_ids.map(String) : [],
    items: parsed?.items && typeof parsed.items === 'object' && !Array.isArray(parsed.items) ? parsed.items : {},
  };
}

export function writeReviewState(path, state) {
  writeFileAtomic(path, JSON.stringify({
    version: 1,
    exported_ids: Array.isArray(state?.exported_ids) ? state.exported_ids : [],
    items: state?.items || {},
  }, null, 2) + '\n');
}

export function readBatchMeta(path) {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st) return null;
  if (st.isSymbolicLink() || !st.isFile()) throw new Error(`批次元数据文件非法或为符号链接: ${path}`);
  const parsed = JSON.parse(readFileSync(path, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`批次元数据格式非法: ${path}`);
  }
  return parsed;
}

export function writeBatchMeta(path, meta) {
  writeFileAtomic(path, JSON.stringify({
    version: 1,
    ...meta,
    updated_at: new Date().toISOString(),
  }, null, 2) + '\n');
}

export function readCensoredMap(path) {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st) return { version: 1, items: {} };
  if (st.isSymbolicLink() || !st.isFile()) throw new Error(`打码图映射文件非法或为符号链接: ${path}`);
  const parsed = JSON.parse(readFileSync(path, 'utf8'));
  return {
    version: 1,
    items: parsed?.items && typeof parsed.items === 'object' && !Array.isArray(parsed.items) ? parsed.items : {},
  };
}

export function writeCensoredMap(path, data) {
  writeFileAtomic(path, JSON.stringify({
    version: 1,
    items: data?.items || {},
  }, null, 2) + '\n');
}

export function readHostedMap(path) {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st) return { version: 1, items: {} };
  if (st.isSymbolicLink() || !st.isFile()) throw new Error(`转存图映射文件非法或为符号链接: ${path}`);
  const parsed = JSON.parse(readFileSync(path, 'utf8'));
  return {
    version: 1,
    items: parsed?.items && typeof parsed.items === 'object' && !Array.isArray(parsed.items) ? parsed.items : {},
  };
}

export function writeHostedMap(path, data) {
  writeFileAtomic(path, JSON.stringify({
    version: 1,
    items: data?.items || {},
  }, null, 2) + '\n');
}

/**
 * 将当前 review.csv 中的人工修改合并回持久化的 review-state.json。
 * - 不在本次 exported_ids 但在历史 items 中的商品（如 fetch --limit 缩批）原样保留；
 * - 曾出现在上次 exported_ids 却被人工从 CSV 删除的行，自动清除旧批准锁防止静默复活。
 */
export function syncCsvIntoReviewState(csvRows, state, fallbackBaselines = null) {
  const items = structuredClone(state?.items || {});
  const seenInCsv = new Set();

  for (const rawRow of csvRows) {
    const rawSid = String(rawRow.source_id ?? '').trim();
    if (!rawSid) continue;
    const sid = assertSafeId(rawSid, 'CSV source_id');
    seenInCsv.add(sid);
    const prev = items[sid] || { baseline: null, human: {}, approval_lock: null };
    const base = prev.baseline;
    const refBase = base || fallbackBaselines?.[sid] || null;

    const csvContent = String(rawRow.content ?? '').replace(/\r\n?/g, '\n').trim();
    const csvImages = String(rawRow.images ?? '').trim();

    const customContent = csvContent === ''
      ? null
      : (refBase ? (csvContent !== refBase.content ? csvContent : null) : (isApprovedFlag(rawRow.approve) ? csvContent : null));
    const customImages = csvImages === ''
      ? null
      : (refBase ? (csvImages !== refBase.images ? csvImages : null) : (isApprovedFlag(rawRow.approve) ? csvImages : null));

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
    const effectiveImages = csvImages || refBase?.images || '';
    const approval_lock = base && human.approve === 'Y'
      ? {
          project_id: String(rawRow.project_id ?? '').trim(),
          final_title: finalTitle,
          content: csvContent,
          images: effectiveImages,
        }
      : null;

    items[sid] = { baseline: base, human, approval_lock };
  }

  const prevExported = Array.isArray(state?.exported_ids) ? state.exported_ids.map(String) : [];
  for (const sid of prevExported) {
    if (!seenInCsv.has(sid) && items[sid]) {
      items[sid] = {
        ...items[sid],
        human: { ...(items[sid].human || {}), approve: '' },
        approval_lock: null,
      };
    }
  }

  return {
    version: 1,
    exported_ids: prevExported.filter(sid => seenInCsv.has(sid)),
    items,
  };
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

function parseCsvRecords(raw) {
  const text = String(raw ?? '').replace(/^\uFEFF/, '');
  const records = [];
  let row = [], cell = '', inQuotes = false, cellStart = true, afterQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') { inQuotes = false; afterQuotes = true; }
      else cell += ch;
      continue;
    }
    if (afterQuotes && ch !== ',' && ch !== '\r' && ch !== '\n') {
      throw new Error('CSV 格式错误：闭合双引号后存在未分隔字符');
    }
    if (ch === '"') {
      if (!cellStart) throw new Error('CSV 格式错误：未加引号的单元格内不能包含双引号');
      inQuotes = true;
      cellStart = false;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
      cellStart = true;
      afterQuotes = false;
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell);
      cell = '';
      cellStart = true;
      afterQuotes = false;
      if (!row.every(c => c.trim() === '')) records.push(row);
      row = [];
    } else {
      cell += ch;
      cellStart = false;
    }
  }

  if (inQuotes) throw new Error('CSV 格式错误：存在未闭合的双引号');
  if (cell !== '' || afterQuotes || row.length) {
    row.push(cell);
    if (!row.every(c => c.trim() === '')) records.push(row);
  }
  return records;
}

/** 严格 RFC 4180 CSV 解析（支持引号内多行文本、转义双引号、自动跳过空白空行） */
export function parseCsv(raw) {
  const records = parseCsvRecords(raw);
  if (!records.length) return [];
  const [headers, ...body] = records;
  return body.map((vals, rowIdx) => {
    if (vals.length > headers.length && vals.slice(headers.length).some(v => v.trim() !== '')) {
      throw new Error(`CSV 第 ${rowIdx + 2} 行列数 (${vals.length}) 超出表头列数 (${headers.length})`);
    }
    return Object.fromEntries(headers.map((h, idx) => [h, vals[idx] ?? '']));
  });
}

export function writeReviewCsv(path, rows) {
  const safeRows = rows.map(row =>
    Object.fromEntries(REVIEW_HEADERS.map(h => [h, sanitizeFormulaCell(row[h] ?? '')]))
  );
  writeFileAtomic(path, toCsv(REVIEW_HEADERS, safeRows));
}

export function readReviewCsv(path) {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st) return [];
  if (st.isSymbolicLink()) throw new Error(`复核表文件不允许为符号链接: ${path}`);

  const records = parseCsvRecords(readFileSync(path, 'utf8'));
  if (!records.length) throw new Error('review.csv 表头缺失或文件为空');

  const [rawHeaders, ...body] = records;
  const headers = rawHeaders.map(h => unsanitizeFormulaCell(h).trim());
  const nonEmptyHeaders = headers.filter(Boolean);
  if (new Set(nonEmptyHeaders).size !== nonEmptyHeaders.length) {
    throw new Error('review.csv 存在重复表头列');
  }
  const headerSet = new Set(nonEmptyHeaders);
  const missing = REQUIRED_REVIEW_HEADERS.filter(h => !headerSet.has(h));
  if (missing.length) {
    throw new Error(`review.csv 缺少必要表头列 (${missing.join(', ')})，请确认使用逗号分隔并保留原始表头`);
  }

  const seenIds = new Set();
  return body.map((vals, idx) => {
    if (vals.length > headers.length && vals.slice(headers.length).some(v => v.trim() !== '')) {
      throw new Error(`review.csv 第 ${idx + 2} 行列数 (${vals.length}) 超出表头列数 (${headers.length})`);
    }
    const obj = {};
    for (let i = 0; i < headers.length; i++) {
      if (!headers[i]) continue;
      obj[headers[i]] = unsanitizeFormulaCell(vals[i] ?? '').replace(/\r\n?/g, '\n');
    }
    const rawSid = String(obj.source_id ?? '').trim();
    if (!rawSid) {
      throw new Error(`review.csv 第 ${idx + 2} 行缺少 source_id`);
    }
    const sid = assertSafeId(rawSid, 'CSV source_id');
    if (seenIds.has(sid)) {
      throw new Error(`review.csv 中存在重复 source_id: ${sid}`);
    }
    seenIds.add(sid);
    obj.source_id = sid;
    return obj;
  });
}
