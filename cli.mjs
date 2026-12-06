#!/usr/bin/env node
// CLI 主入口：fetch（取数与素材缓存）| check（单条规则校验）| export（合成复核表）| drafts（生成草稿并本地预检）| status（批次进度）
import { readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ROOT, loadConfig, batchPaths } from './src/config.mjs';
import { loadWordLists, checkCopy } from './src/nodes/rules.mjs';
import { loadCommonTemplate, assembleContent, buildDraft } from './src/nodes/assemble.mjs';
import { fetchProducts, previewGoofishDraft } from './src/sources/aomori.mjs';
import { enrichAll } from './src/nodes/enrich.mjs';
import { ensureDir, writeJsonl, readJsonl, readGenResults, writeReviewCsv, readReviewCsv, HUMAN_COLUMNS } from './src/store.mjs';

function parseArgs(argv) {
  const [cmd = 'help', ...rest] = argv;
  const opts = {};
  for (let i = 0; i < rest.length; i++) {
    const k = rest[i];
    if (!k.startsWith('--')) throw new Error(`未知参数：${k}`);
    const name = k.slice(2);
    if (['skip-enrich', 'overwrite'].includes(name)) opts[name] = true;
    else if (rest[i + 1] !== undefined && !rest[i + 1].startsWith('--')) opts[name] = rest[++i];
    else throw new Error(`选项 ${k} 缺少值`);
  }
  return { cmd, opts };
}

async function readJsonInput(spec) {
  if (!spec) throw new Error('请通过 --input <文件路径 | -> 提供 JSON');
  if (spec === '-') {
    let raw = '';
    for await (const chunk of process.stdin) raw += chunk;
    return JSON.parse(raw);
  }
  return JSON.parse(readFileSync(resolve(spec), 'utf8'));
}

function summarizeCounts(products, genMap) {
  const counts = { total: products.length, ok: 0, needs_review: 0, failed: 0, pending: 0 };
  for (const p of products) {
    const g = genMap.get(p.source_id);
    if (!g) counts.pending++;
    else counts[g.status] = (counts[g.status] || 0) + 1;
  }
  return counts;
}

async function cmdFetch(cfg, opts) {
  const batch = opts.batch || (opts.project ? `project-${opts.project}` : 'default');
  if (!opts.project && !opts.fixture) throw new Error('fetch 需要指定 --project <项目ID> 或 --fixture <样例JSON>');
  const paths = batchPaths(cfg, batch);
  const limit = opts.limit ? Number(opts.limit) : null;
  const start = Date.now();
  let products = await fetchProducts(cfg, { projectId: opts.project ?? null, fixturePath: opts.fixture ?? null, limit });
  if (!opts['skip-enrich']) products = await enrichAll(products, paths.cache, cfg);
  writeJsonl(paths.products, products);
  return {
    ok: true, action: 'fetch', batch, count: products.length,
    downloaded_images: products.reduce((n, p) => n + p.local_images.length, 0),
    with_excerpt: products.filter(p => p.official_excerpt).length,
    enrich_warnings: products.filter(p => p.enrich_errors.length).length,
    duration_ms: Date.now() - start,
    products_path: paths.products,
  };
}

async function cmdCheck(cfg, opts) {
  const raw = await readJsonInput(opts.input);
  const lists = loadWordLists(ROOT);
  const res = checkCopy(raw, cfg, lists);
  return { ok: res.violations.length === 0, status: res.status, violations: res.violations, warnings: res.warnings, copy: res.copy };
}

function cmdExport(cfg, opts) {
  if (!opts.batch) throw new Error('export 需要 --batch <批次名>');
  const paths = batchPaths(cfg, opts.batch);
  const products = readJsonl(paths.products);
  if (!products.length) throw new Error(`批次 ${opts.batch} 尚无商品数据，请先执行 fetch`);
  const genMap = readGenResults(paths.gen);
  const common = loadCommonTemplate(ROOT);
  const prevById = opts.overwrite ? new Map() : new Map(readReviewCsv(paths.review).map(r => [String(r.source_id), r]));

  const rows = products.map(p => {
    const g = genMap.get(p.source_id);
    const copy = g?.copy || null;
    const prev = prevById.get(p.source_id) || {};
    const freshContent = copy ? assembleContent(copy.body, common, copy.hashtags) : '';
    const isApproved = /^(y|yes|1|true)$/i.test(String(prev.approve || '').trim());
    const allKw = copy ? [...copy.keywords.core, ...copy.keywords.slang, ...copy.keywords.longtail].join(' | ') : '';

    const row = {
      source_id: p.source_id,
      project_id: p.project_id,
      name: p.name,
      status: g?.status || 'pending',
      risk_flags: copy ? copy.risk_flags.join(' | ') : (g?.error || ''),
      title_1: copy?.titles[0]?.text || '',
      title_2: copy?.titles[1]?.text || '',
      title_3: copy?.titles[2]?.text || '',
      chosen_title: '',
      content: isApproved && prev.content ? prev.content : freshContent,
      hashtags: copy ? copy.hashtags.join(' ') : '',
      keywords: allKw,
      category_suggestion: copy ? `${copy.category.suggestion}${copy.category.attributes.length ? ` (${copy.category.attributes.join('; ')})` : ''}` : '',
      stickers: copy ? copy.cover_stickers.join(' | ') : '',
      uncertain_points: copy ? copy.uncertain_points.join(' | ') : '',
      images: p.image_urls.slice(0, cfg.maxListingImages).join('|'),
      user_name: cfg.defaultUserName,
      price_yuan: '',
      channel_cat_id: '',
      stock: cfg.defaultStock ?? '',
      express_fee_yuan: cfg.defaultExpressFeeYuan ?? '',
      approve: '',
    };
    for (const col of HUMAN_COLUMNS) if (prev[col] !== undefined && prev[col] !== '') row[col] = prev[col];
    return row;
  });

  writeReviewCsv(paths.review, rows);
  return { ok: true, action: 'export', batch: opts.batch, counts: summarizeCounts(products, genMap), review_csv: paths.review };
}

async function cmdDrafts(cfg, opts) {
  if (!opts.batch) throw new Error('drafts 需要 --batch <批次名>');
  const paths = batchPaths(cfg, opts.batch);
  const products = new Map(readJsonl(paths.products).map(p => [p.source_id, p]));
  const rows = readReviewCsv(paths.review);
  if (!rows.length) throw new Error(`未找到复核表 ${paths.review}，请先执行 export`);
  const approved = rows.filter(r => /^(y|yes|1|true)$/i.test(String(r.approve || '').trim()));
  if (!approved.length) return { ok: true, action: 'drafts', batch: opts.batch, approved_count: 0, passed: [], rejected: [], note: 'review.csv 中尚无 approve=Y 的行' };

  const lists = loadWordLists(ROOT);
  ensureDir(paths.drafts);
  const passed = [], rejected = [];

  for (const row of approved) {
    const built = buildDraft(row, products.get(String(row.source_id)), cfg, lists);
    if (built.errors.length) {
      rejected.push({ source_id: row.source_id, name: row.name, errors: built.errors });
      continue;
    }
    try {
      const normalized = await previewGoofishDraft(cfg, built.draft);
      const draftFile = join(paths.drafts, `${row.source_id}.json`);
      writeFileSync(draftFile, JSON.stringify(normalized, null, 2) + '\n', 'utf8');
      if (built.link) writeFileSync(join(paths.drafts, `${row.source_id}.link.json`), JSON.stringify(built.link, null, 2) + '\n', 'utf8');
      passed.push({ source_id: row.source_id, name: row.name, title: normalized.title, price_yuan: normalized.price_yuan, draft_file: draftFile });
    } catch (e) {
      rejected.push({ source_id: row.source_id, name: row.name, errors: [e.message] });
    }
  }
  if (rejected.length) process.exitCode = 1;
  return { ok: rejected.length === 0, action: 'drafts', batch: opts.batch, approved_count: approved.length, passed_count: passed.length, rejected_count: rejected.length, drafts_dir: paths.drafts, passed, rejected };
}

function cmdStatus(cfg, opts) {
  if (!opts.batch) throw new Error('status 需要 --batch <批次名>');
  const paths = batchPaths(cfg, opts.batch);
  const products = readJsonl(paths.products);
  const genMap = readGenResults(paths.gen);
  const reviewRows = readReviewCsv(paths.review);
  const approved = reviewRows.filter(r => /^(y|yes|1|true)$/i.test(String(r.approve || '').trim())).length;
  const draftFiles = existsSync(paths.drafts) ? readdirSync(paths.drafts).filter(f => f.endsWith('.json') && !f.endsWith('.link.json')).length : 0;
  return { ok: true, action: 'status', batch: opts.batch, counts: summarizeCounts(products, genMap), review_rows: reviewRows.length, approved_rows: approved, draft_files: draftFiles };
}

async function main() {
  const { cmd, opts } = parseArgs(process.argv.slice(2));
  if (cmd === 'help' || cmd === '--help') {
    process.stdout.write(JSON.stringify({
      usage: [
        'node cli.mjs fetch  --batch <name> (--project <id> | --fixture <json>) [--limit <n>] [--skip-enrich]',
        'node cli.mjs check  --input <copy.json | ->',
        'node cli.mjs export --batch <name> [--overwrite]',
        'node cli.mjs drafts --batch <name>',
        'node cli.mjs status --batch <name>',
      ],
    }, null, 2) + '\n');
    return;
  }
  const cfg = loadConfig();
  const handlers = { fetch: cmdFetch, check: cmdCheck, export: cmdExport, drafts: cmdDrafts, status: cmdStatus };
  if (!handlers[cmd]) throw new Error(`未知子命令：${cmd}`);
  const result = await handlers[cmd](cfg, opts);
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}

main().catch(err => {
  process.stdout.write(JSON.stringify({ ok: false, error: err.message }, null, 2) + '\n');
  process.exitCode = 1;
});
