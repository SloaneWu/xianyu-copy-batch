// 青森国贸 CLI 薄封装：只通过子进程读取 sources.list 或执行 goofish.create / goofish.link 本地离线预览。
import { spawn } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { toProductInput } from '../contracts.mjs';

function opsScript(cfg) {
  const script = join(cfg.aomoriRepo, 'scripts', 'aomori-ops.mjs');
  if (!existsSync(script)) throw new Error(`未找到青森国贸脚本：${script}（请检查 AOMORI_REPO 配置）`);
  return script;
}

/** 调用 aomori-ops.mjs（严禁传入 --apply，从根源阻断线上写操作） */
export function runAomoriCli(cfg, action, payload = {}) {
  const script = opsScript(cfg);
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [script, action, '--input', '-'], {
      cwd: cfg.aomoriRepo,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`调用 aomori-ops ${action} 超时（>${cfg.cliTimeoutMs}ms）`));
    }, cfg.cliTimeoutMs);

    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    child.on('error', err => { clearTimeout(timer); reject(err); });
    child.on('close', code => {
      clearTimeout(timer);
      let parsed = null;
      try { parsed = JSON.parse(stdout); } catch { /* 非 JSON 输出按原始错误回报 */ }
      if (code === 0 && parsed?.ok) return resolvePromise(parsed);
      const msg = parsed?.error || stderr.trim() || stdout.trim() || `退出码 ${code}`;
      const hint = /login|session|auth|token|unauthorized|401/i.test(msg)
        ? `\n提示：请先在终端登录青森国贸 CLI：cd "${cfg.aomoriRepo}" && node scripts/aomori-ops.mjs login`
        : '';
      reject(new Error(`aomori-ops ${action} 失败：${msg}${hint}`));
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

/** 读取货源列表（支持 --fixture 本地 JSON 离线验证，校验无重复 source_id） */
export async function fetchProducts(cfg, { projectId = null, fixturePath = null, limit = null } = {}) {
  let rows;
  if (fixturePath) {
    const raw = JSON.parse(readFileSync(resolve(fixturePath), 'utf8'));
    rows = Array.isArray(raw) ? raw : raw.result;
    if (!Array.isArray(rows)) throw new Error('fixture 文件必须是商品数组或 { result: [...] }');
    if (projectId != null) rows = rows.filter(r => String(r.project_id) === String(projectId));
  } else {
    const query = projectId != null ? { project_id: String(projectId) } : {};
    const res = await runAomoriCli(cfg, 'sources.list', query);
    rows = res.result;
  }
  const products = rows.map(toProductInput);
  const sliced = limit != null && limit > 0 ? products.slice(0, limit) : products;
  const seen = new Set();
  for (const p of sliced) {
    if (seen.has(p.source_id)) throw new Error(`货源列表存在重复 source_id: ${p.source_id}`);
    seen.add(p.source_id);
  }
  return sliced;
}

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
