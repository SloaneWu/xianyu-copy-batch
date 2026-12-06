#!/usr/bin/env node
// 测试内置替身：严格复刻青森国贸 scripts/ops/domain.mjs 对 sources.list / goofish.create / goofish.link 的校验规则，使默认 npm test 无需外部仓库即可独立运行。
function fail(msg) { throw new Error(msg); }
function id(v, key) {
  if (!/^[1-9][0-9]*$/.test(String(v))) fail(`Invalid ${key}`);
  return String(v);
}
function text(v, key, max = 5000) {
  if (typeof v !== 'string' || !v.trim() || v.trim().length > max) fail(`${key} must be a nonempty string (max ${max})`);
  return v.trim();
}
function money(v, key, min = 0) {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min) fail(`Invalid ${key}`);
  if (Math.abs(v * 100 - Math.round(v * 100)) > 0.001) fail(`${key} accepts at most 2 decimal places`);
  return v;
}
function url(v, key) {
  const s = text(v, key, 4096);
  const u = new URL(s);
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) fail(`Invalid ${key} URL`);
  return s;
}
function keys(p, allowed) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) fail('Input must be a JSON object');
  const extra = Object.keys(p).filter(k => !allowed.includes(k));
  if (extra.length) fail(`Unknown fields: ${extra.join(', ')}`);
}

async function main() {
  const [action, flag, spec] = process.argv.slice(2);
  if (flag !== '--input' || spec !== '-') fail('Expected --input -');
  let raw = '';
  for await (const c of process.stdin) raw += c;
  const p = raw ? JSON.parse(raw) : {};

  if (action === 'goofish.create') {
    keys(p, ['user_name', 'title', 'content', 'images', 'channel_cat_id', 'price_yuan', 'express_fee_yuan', 'stock']);
    const content = text(p.content, 'content');
    if (content.length < 5) fail('content must have at least 5 characters');
    if (!Array.isArray(p.images) || p.images.length < 1 || p.images.length > 9) fail('Provide 1–9 image URLs');
    if (!Number.isInteger(p.stock) || p.stock < 1 || p.stock > 399960) fail('Invalid stock');
    const payload = {
      user_name: text(p.user_name, 'user_name', 128),
      title: text(p.title, 'title', 60),
      content,
      images: p.images.map(v => url(v, 'image')),
      channel_cat_id: text(p.channel_cat_id, 'channel_cat_id', 128),
      price_yuan: money(p.price_yuan, 'price_yuan', 0.01),
      express_fee_yuan: money(p.express_fee_yuan, 'express_fee_yuan', 0),
      stock: p.stock,
    };
    process.stdout.write(JSON.stringify({ ok: true, mode: 'preview', action, payload }) + '\n');
    return;
  }

  if (action === 'goofish.link') {
    keys(p, ['project_id', 'goofish_product_id', 'source_ids']);
    if (!Array.isArray(p.source_ids) || !p.source_ids.length) fail('source_ids required');
    const source_ids = p.source_ids.map(v => id(v, 'source_id'));
    if (new Set(source_ids).size !== source_ids.length) fail('Duplicate source_ids');
    const payload = {
      project_id: id(p.project_id, 'project_id'),
      goofish_product_id: id(p.goofish_product_id, 'goofish_product_id'),
      source_ids,
    };
    process.stdout.write(JSON.stringify({ ok: true, mode: 'preview', action, payload }) + '\n');
    return;
  }

  fail(`Unsupported stub action: ${action}`);
}

main().catch(e => {
  process.stdout.write(JSON.stringify({ ok: false, error: e.message }) + '\n');
  process.exitCode = 1;
});
