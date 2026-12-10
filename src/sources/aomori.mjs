// 青森国贸 CLI 薄封装：只通过子进程读取 sources.list、执行 goofish.create / goofish.link 本地离线预览，或调用 goofish-publish.mjs upload 上传图片。
import { spawn } from 'node:child_process';
import { readFileSync, existsSync, lstatSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { assertUploadHost } from '../config.mjs';
import { parseJsonSafeInts, sha256Hex, toProductInput } from '../contracts.mjs';

const INT64_MAX = 9223372036854775807n;
const MAX_SOURCE_ID_RANGE = 500;

function opsScript(cfg) {
  const script = join(cfg.aomoriRepo, 'scripts', 'aomori-ops.mjs');
  if (!existsSync(script)) throw new Error(`未找到青森国贸脚本：${script}（请检查 AOMORI_REPO 配置）`);
  return script;
}

function publishScript(cfg) {
  const script = join(cfg.aomoriRepo, 'scripts', 'goofish-publish.mjs');
  if (!existsSync(script)) throw new Error(`未找到青森图床脚本：${script}（请检查 AOMORI_REPO 配置）`);
  return script;
}

/** 解析 --source-ids 列表或区间（如 "766-768"、"766,768,770"），保序去重并限制展开上限 */
export function parseSourceIdsSpec(raw) {
  const text = String(raw ?? '').trim();
  if (!text) throw new Error('--source-ids 不能为空');
  const tokens = text.split(',').map(s => s.trim()).filter(Boolean);
  if (!tokens.length) throw new Error('--source-ids 不能为空');

  const out = [];
  const seen = new Set();
  const pushId = big => {
    if (big < 1n || big > INT64_MAX) throw new Error(`--source-ids 超出有效正整数范围：${big}`);
    const s = big.toString();
    if (!seen.has(s)) {
      if (out.length >= MAX_SOURCE_ID_RANGE) {
        throw new Error(`--source-ids 单次最多指定 ${MAX_SOURCE_ID_RANGE} 个货源 ID`);
      }
      seen.add(s);
      out.push(s);
    }
  };

  for (const tok of tokens) {
    if (/^[1-9]\d*$/.test(tok)) {
      pushId(BigInt(tok));
      continue;
    }
    const m = tok.match(/^([1-9]\d*)-([1-9]\d*)$/);
    if (!m) throw new Error(`--source-ids 格式非法："${tok}"（请使用正整数或区间，如 766-768,770）`);
    const start = BigInt(m[1]);
    const end = BigInt(m[2]);
    if (start > end) throw new Error(`--source-ids 区间起点不能大于终点："${tok}"`);
    if (end - start + 1n > BigInt(MAX_SOURCE_ID_RANGE)) {
      throw new Error(`--source-ids 区间 "${tok}" 超过单次上限 ${MAX_SOURCE_ID_RANGE}`);
    }
    for (let cur = start; cur <= end; cur += 1n) pushId(cur);
  }
  return out;
}

/** 调用 aomori-ops.mjs（严禁传入 --apply，从根源阻断线上写操作） */
export function runAomoriCli(cfg, action, payload = {}) {
  const script = opsScript(cfg);
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [script, action, '--input', '-'], {
      cwd: cfg.aomoriRepo,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stdoutChunks = [], stderrChunks = [];
    let settled = false;
    let killTimer = null;

    const settle = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      err ? reject(err) : resolvePromise(val);
    };

    const graceMs = Math.min(1500, Math.max(100, cfg.cliTimeoutMs));
    const timer = setTimeout(() => {
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      killTimer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }, graceMs);
      killTimer.unref?.();
      settle(new Error(`调用 aomori-ops ${action} 超时（>${cfg.cliTimeoutMs}ms）`));
    }, cfg.cliTimeoutMs);

    child.stdin.on('error', () => {});
    child.stdout.on('data', d => stdoutChunks.push(Buffer.isBuffer(d) ? d : Buffer.from(d)));
    child.stderr.on('data', d => stderrChunks.push(Buffer.isBuffer(d) ? d : Buffer.from(d)));
    child.on('error', err => {
      if (killTimer) clearTimeout(killTimer);
      settle(err);
    });
    child.on('close', code => {
      if (killTimer) clearTimeout(killTimer);
      if (settled) return;
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      let parsed = null;
      try { parsed = parseJsonSafeInts(stdout); } catch { /* 非 JSON 输出按原始错误回报 */ }
      if (code === 0 && parsed?.ok) {
        settle(null, parsed);
        return;
      }
      const msg = parsed?.error || stderr.trim() || stdout.trim() || `退出码 ${code}`;
      const hint = /login|session|auth|token|unauthorized|401/i.test(msg)
        ? `\n提示：请先在终端登录青森国贸 CLI：cd "${cfg.aomoriRepo}" && node scripts/aomori-ops.mjs login`
        : '';
      settle(new Error(`aomori-ops ${action} 失败：${msg}${hint}`));
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

/** 读取货源列表（支持 --fixture、--project、--source-ids 组合或单独使用，校验无重复与无缺失） */
export async function fetchProducts(cfg, { projectId = null, sourceIds = null, fixturePath = null, limit = null } = {}) {
  const wantedIds = Array.isArray(sourceIds) && sourceIds.length ? sourceIds.map(String) : null;
  let rows;
  if (fixturePath) {
    const raw = parseJsonSafeInts(readFileSync(resolve(fixturePath), 'utf8').replace(/^\uFEFF/, ''));
    rows = Array.isArray(raw) ? raw : raw?.result;
    if (!Array.isArray(rows)) throw new Error('fixture 文件必须是商品数组或 { result: [...] }');
    if (projectId != null) rows = rows.filter(r => String(r.project_id) === String(projectId));
  } else {
    const query = {};
    if (projectId != null) query.project_id = String(projectId);
    else if (wantedIds && wantedIds.length === 1) query.id = wantedIds[0];
    const res = await runAomoriCli(cfg, 'sources.list', query);
    rows = res.result;
    if (!Array.isArray(rows)) throw new Error('aomori-ops sources.list 返回结果缺少数组 result');
  }

  let products;
  if (wantedIds) {
    const wantedSet = new Set(wantedIds);
    const rawById = new Map();
    for (const row of rows) {
      if (!row || typeof row !== 'object' || row.id == null) continue;
      const rawId = typeof row.id === 'number'
        ? (Number.isSafeInteger(row.id) ? String(row.id) : null)
        : String(row.id).trim();
      if (!rawId || !wantedSet.has(rawId)) continue;
      if (rawById.has(rawId)) throw new Error(`货源列表存在重复 source_id: ${rawId}`);
      rawById.set(rawId, row);
    }
    const missing = wantedIds.filter(id => !rawById.has(id));
    if (missing.length) {
      throw new Error(`未在货源库中找到以下 source_id：${missing.join(', ')}`);
    }
    products = wantedIds.map(id => toProductInput(rawById.get(id)));
  } else {
    products = rows.map(toProductInput);
  }

  const sliced = limit != null && limit > 0 ? products.slice(0, limit) : products;
  const seen = new Set();
  for (const p of sliced) {
    if (seen.has(p.source_id)) throw new Error(`货源列表存在重复 source_id: ${p.source_id}`);
    seen.add(p.source_id);
  }
  return sliced;
}

/** 调用青森 goofish-publish.mjs upload 压缩并上传本地图片（按字节 SHA-256 去重；host=r2 时屏蔽 Imgbb Key 直传 R2，绝不触发 create/publish） */
export async function uploadImagesToAomoriHost(cfg, localPaths, { host = cfg.uploadHost || 'r2' } = {}) {
  if (!Array.isArray(localPaths) || !localPaths.length) {
    throw new Error('缺少待上传的图片路径');
  }
  const targetHost = assertUploadHost(host, '--host');
  const script = publishScript(cfg);
  const resolvedList = [];
  const uniquePaths = [];
  const uniqueByHash = new Map();

  for (const rawPath of localPaths) {
    const full = resolve(String(rawPath));
    const st = lstatSync(full, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isFile() || st.size <= 0) {
      throw new Error(`待上传图片不存在、为空或为符号链接：${rawPath}`);
    }
    const hash = sha256Hex(readFileSync(full));
    resolvedList.push({ full, hash });
    if (!uniqueByHash.has(hash)) {
      uniqueByHash.set(hash, uniquePaths.length);
      uniquePaths.push(full);
    }
  }

  const childEnv = targetHost === 'r2'
    ? { ...process.env, IMGBB_API_KEY: '', VITE_IMGBB_API_KEY: '' }
    : { ...process.env };

  const parsed = await new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [script, 'upload', ...uniquePaths], {
      cwd: cfg.aomoriRepo,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdoutChunks = [], stderrChunks = [];
    let settled = false;
    let killTimer = null;

    const settle = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      err ? reject(err) : resolvePromise(val);
    };

    const graceMs = Math.min(1500, Math.max(100, cfg.cliTimeoutMs));
    const timer = setTimeout(() => {
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      killTimer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }, graceMs);
      killTimer.unref?.();
      settle(new Error(`调用 goofish-publish upload 超时（>${cfg.cliTimeoutMs}ms）`));
    }, cfg.cliTimeoutMs);

    child.stdout.on('data', d => stdoutChunks.push(Buffer.isBuffer(d) ? d : Buffer.from(d)));
    child.stderr.on('data', d => stderrChunks.push(Buffer.isBuffer(d) ? d : Buffer.from(d)));
    child.on('error', err => {
      if (killTimer) clearTimeout(killTimer);
      settle(err);
    });
    child.on('close', code => {
      if (killTimer) clearTimeout(killTimer);
      if (settled) return;
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      let json = null;
      try { json = parseJsonSafeInts(stdout); } catch { /* ignore */ }
      if (code === 0 && json?.ok) {
        settle(null, json);
        return;
      }
      const msg = json?.error || stderr.trim() || stdout.trim() || `退出码 ${code}`;
      settle(new Error(`goofish-publish upload 失败：${msg}`));
    });
  });

  const uploadedUrls = Array.isArray(parsed?.urls) ? parsed.urls : [];
  const uploadedMeta = Array.isArray(parsed?.images) ? parsed.images : [];
  if (uploadedUrls.length !== uniquePaths.length) {
    throw new Error(`goofish-publish upload 返回 URL 数量 (${uploadedUrls.length}) 与上传文件数 (${uniquePaths.length}) 不一致`);
  }

  for (let i = 0; i < uploadedUrls.length; i++) {
    const u = uploadedUrls[i];
    if (typeof u !== 'string' || u.length > 4096) throw new Error(`上传返回的 URL 非法：${u}`);
    let parsedUrl;
    try { parsedUrl = new URL(u); } catch { throw new Error(`上传返回的 URL 格式非法：${u}`); }
    if (!['http:', 'https:'].includes(parsedUrl.protocol) || parsedUrl.username || parsedUrl.password) {
      throw new Error(`上传返回的 URL 协议或鉴权非法：${u}`);
    }
    const actualHost = String(uploadedMeta[i]?.host || '').trim().toLowerCase();
    if (targetHost === 'r2' && actualHost !== 'r2') {
      throw new Error(`预期上传至 R2 图床，但实际返回 host="${actualHost || '未知'}" (${u})；已中止防止静默落回不可用图床`);
    }
    if (targetHost === 'imgbb' && actualHost !== 'imgbb') {
      throw new Error(`预期上传至 Imgbb 图床，但实际返回 host="${actualHost || '未知'}" (${u})`);
    }
  }

  const items = resolvedList.map(({ full, hash }) => {
    const idx = uniqueByHash.get(hash);
    return {
      local_path: full,
      sha256: hash,
      url: uploadedUrls[idx],
      host: String(uploadedMeta[idx]?.host || ''),
    };
  });
  return {
    items,
    urls: items.map(x => x.url),
    hosts: items.map(x => x.host),
    target_host: targetHost,
    unique_uploaded: uniquePaths.length,
  };
}

/** 兼容旧导出名：上传已复查打码图 */
export const uploadCensoredImages = uploadImagesToAomoriHost;

/** 调用 goofish.create 默认本地预览模式（无 --apply，不联网、不写库） */
export async function previewGoofishDraft(cfg, draft) {
  const res = await runAomoriCli(cfg, 'goofish.create', draft);
  if (res.mode !== 'preview') throw new Error(`预期 preview 模式，实际返回 ${res.mode}`);
  return res.payload;
}

/** 调用 goofish.link 默认本地预览模式，验证绑定请求体符合青森契约 */
export async function previewGoofishLink(cfg, linkPayload) {
  const res = await runAomoriCli(cfg, 'goofish.link', linkPayload);
  if (res.mode !== 'preview') throw new Error(`预期 preview 模式，实际返回 ${res.mode}`);
  return res.payload;
}
