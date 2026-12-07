#!/usr/bin/env node
// 测试内置替身：严格复刻青森国贸 scripts/ops/domain.mjs 与 api.mjs 对 sources.list / goofish.create / goofish.link 的校验规则。
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const INT64_MAX = 9223372036854775807n;
const DEFAULT_FIXTURE = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'sample_sources.json');

function fail(msg) { throw new Error(msg); }

function parseJSON(source) {
  const preserved = String(source).replace(/"(?:\\.|[^"\\])*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g, token => {
    if (/^-?\d+$/.test(token) && !Number.isSafeInteger(Number(token))) return JSON.stringify(token);
    return token;
  });
  return JSON.parse(preserved);
}

function id(v, key = 'id') {
  if (typeof v === 'number' && !Number.isSafeInteger(v)) fail(`${key}: use a decimal string for large IDs`);
  const s = String(v ?? '');
  if (!/^[1-9][0-9]*$/.test(s) || BigInt(s) > INT64_MAX) fail(`Invalid ${key}`);
  return s;
}

function text(v, key, max = 5000) {
  if (typeof v !== 'string' || !v.trim() || v.trim().length > max) fail(`${key} must be a nonempty string (max ${max})`);
  return v.trim();
}

function money(v, key, min = 0) {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || Math.abs(v) > 1e12) fail(`Invalid ${key}`);
  if (Math.abs(v * 100 - Math.round(v * 100)) > 0.001) fail(`${key} accepts at most 2 decimal places`);
  return v;
}

function url(v, key) {
  const s = text(v, key, 4096);
  let u;
  try { u = new URL(s); } catch { fail(`Invalid ${key} URL`); }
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
  const chunks = [];
  for await (const c of process.stdin) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  const raw = Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, '');
  const p = raw.trim() ? parseJSON(raw) : {};

  if (action === 'sources.list') {
    keys(p, ['id', 'project_id', 'name']);
    const queryId = p.id != null ? id(p.id, 'id') : null;
    const queryProj = p.project_id != null ? id(p.project_id, 'project_id') : null;
    const queryName = p.name != null ? text(p.name, 'name', 500) : null;
    const fixtureFile = process.env.FAKE_AOMORI_SOURCES ? resolve(process.env.FAKE_AOMORI_SOURCES) : DEFAULT_FIXTURE;
    const rawList = existsSync(fixtureFile) ? parseJSON(readFileSync(fixtureFile, 'utf8').replace(/^\uFEFF/, '')) : [];
    let rows = Array.isArray(rawList) ? rawList : (rawList?.result || []);
    if (queryId !== null) rows = rows.filter(r => String(r.id) === queryId);
    if (queryProj !== null) rows = rows.filter(r => String(r.project_id) === queryProj);
    if (queryName !== null) rows = rows.filter(r => String(r.name || '').includes(queryName));
    process.stdout.write(JSON.stringify({ ok: true, action, result: rows }) + '\n');
    return;
  }

  if (action === 'goofish.create') {
    keys(p, ['user_name', 'title', 'content', 'images', 'channel_cat_id', 'price_yuan', 'express_fee_yuan', 'stock']);
    const content = text(p.content, 'content');
    if (content.length < 5) fail('content must have at least 5 characters');
    if (!Array.isArray(p.images) || p.images.length < 1 || p.images.length > 9) fail('Provide 1–9 image URLs');
    if (!Number.isSafeInteger(p.stock) || p.stock < 1 || p.stock > 399960) fail('Invalid stock');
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
