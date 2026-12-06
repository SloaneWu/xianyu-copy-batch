#!/usr/bin/env node
// CLI 主入口：fetch | check | export | drafts | link-payload | status
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { ROOT, loadConfig, batchPaths, assertSafeId, safeChildPath } from './src/config.mjs';
import { loadWordLists, checkCopy } from './src/nodes/rules.mjs';
import { loadCommonTemplate, assembleContent, buildDraft, buildLinkPayload } from './src/nodes/assemble.mjs';
import { fetchProducts, previewGoofishDraft, previewGoofishLink } from './src/sources/aomori.mjs';
import { enrichAll } from './src/nodes/enrich.mjs';
import {
  writeFileAtomic, replaceDirAtomic, writeJsonl, readJsonl, readGenResults,
  writeReviewCsv, readReviewCsv, readReviewState, writeReviewState, syncCsvIntoReviewState, isApprovedFlag,
} from './src/store.mjs';
import { resolve } from 'node:path';

const BOOL_FLAGS = new Set(['skip-enrich', 'overwrite', 'mock']);

function parseArgs(argv) {
  const [cmd = 'help', ...rest] = argv;
  const opts = {};
  for (let i = 0; i < rest.length; i++) {
    const k = rest[i];
    if (!k.startsWith('--')) throw new Error(`未知参数：${k}`);
    const name = k.slice(2);
    if (BOOL_FLAGS.has(name)) opts[name] = true;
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

function assertUniqueProducts(products) {
  const map = new Map();
  for (const p of products) {
    const sid = assertSafeId(p.source_id, 'products.jsonl source_id');
    if (map.has(sid)) throw new Error(`products.jsonl 中存在重复 source_id: ${sid}`);
    map.set(sid, p);
  }
  return map;
}

async function cmdFetch(cfg, opts) {
  const batch = opts.batch || (opts.project ? `project-${assertSafeId(opts.project, 'project')}` : 'default');
  if (!opts.project && !opts.fixture) throw new Error('fetch 需要指定 --project <项目ID> 或 --fixture <样例JSON>');
  const paths = batchPaths(cfg, batch);
  const limit = opts.limit ? Number(opts.limit) : null;
  if (opts.limit !== undefined && (!Number.isInteger(limit) || limit < 1)) throw new Error('--limit 必须是正整数');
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
  assertUniqueProducts(products);

  const genDir = opts.mock ? paths.mockGen : paths.gen;
  const genMap = readGenResults(genDir);
  const common = loadCommonTemplate(ROOT);

  let state = opts.overwrite
    ? { version: 1, items: {} }
    : syncCsvIntoReviewState(readReviewCsv(paths.review), readReviewState(paths.reviewState));

  let invalidatedApprovals = 0;
  const rows = products.map(p => {
    const g = genMap.get(p.source_id);
    const copy = g?.copy || null;
    const freshTitle1 = copy?.titles[0]?.text || '';
    const freshContent = copy ? assembleContent(copy.body, common, copy.hashtags) : '';
    const freshImages = p.image_urls.slice(0, cfg.maxListingImages).join('|');

    const prevEntry = state.items[p.source_id] || { baseline: null, human: {}, approval_lock: null };
    const human = { ...(prevEntry.human || {}) };

    // 若货源远程图片发生变更，丢弃旧图片手改缓存，强制展示最新货源图片
    if (prevEntry.baseline && prevEntry.baseline.images !== freshImages) {
      human.images = null;
    }

    const chosenTitle = String(human.chosen_title || '').trim();
    const effectiveTitle = chosenTitle || freshTitle1;
    const effectiveContent = human.content != null ? human.content : freshContent;
    const effectiveImages = human.images != null ? human.images : freshImages;

    let approve = human.approve === 'Y' ? 'Y' : '';
    let reapprovalNote = '';
    if (approve === 'Y') {
      const lock = prevEntry.approval_lock;
      const unchanged = lock
        && lock.project_id === p.project_id
        && lock.final_title === effectiveTitle
        && lock.content === effectiveContent
        && lock.images === effectiveImages;
      if (!unchanged) {
        approve = '';
        human.approve = '';
        invalidatedApprovals++;
        reapprovalNote = '[需重审：上游图片或生成文案已变更]';
      }
    }

    state.items[p.source_id] = {
      baseline: { project_id: p.project_id, title_1: freshTitle1, content: freshContent, images: freshImages },
      human: { ...human, approve },
      approval_lock: approve === 'Y'
        ? { project_id: p.project_id, final_title: effectiveTitle, content: effectiveContent, images: effectiveImages }
        : null,
    };

    const allKw = copy ? [...copy.keywords.core, ...copy.keywords.slang, ...copy.keywords.longtail].join(' | ') : '';
    const baseStatus = g?.status || 'pending';
    const rowStatus = reapprovalNote && baseStatus === 'ok' ? 'needs_review' : baseStatus;
    const uncertainList = [reapprovalNote, ...(copy?.uncertain_points || [])].filter(Boolean);

    return {
      source_id: p.source_id,
      project_id: p.project_id,
      name: p.name,
      status: rowStatus,
      risk_flags: copy ? copy.risk_flags.join(' | ') : (g?.error || ''),
      title_1: freshTitle1,
      title_2: copy?.titles[1]?.text || '',
      title_3: copy?.titles[2]?.text || '',
      chosen_title: chosenTitle,
      content: effectiveContent,
      hashtags: copy ? copy.hashtags.join(' ') : '',
      keywords: allKw,
      category_suggestion: copy ? `${copy.category.suggestion}${copy.category.attributes.length ? ` (${copy.category.attributes.join('; ')})` : ''}` : '',
      stickers: copy ? copy.cover_stickers.join(' | ') : '',
      uncertain_points: uncertainList.join(' | '),
      images: effectiveImages,
      user_name: human.user_name || cfg.defaultUserName,
      price_yuan: human.price_yuan || '',
      channel_cat_id: human.channel_cat_id || '',
      stock: human.stock !== undefined && human.stock !== '' ? human.stock : (cfg.defaultStock ?? ''),
      express_fee_yuan: human.express_fee_yuan !== undefined && human.express_fee_yuan !== '' ? human.express_fee_yuan : (cfg.defaultExpressFeeYuan ?? ''),
      approve,
    };
  });

  writeReviewState(paths.reviewState, state);
  writeReviewCsv(paths.review, rows);
  return {
    ok: true, action: 'export', batch: opts.batch, mock: Boolean(opts.mock),
    counts: summarizeCounts(products, genMap),
    invalidated_approvals: invalidatedApprovals,
    review_csv: paths.review,
  };
}

async function cmdDrafts(cfg, opts) {
  if (!opts.batch) throw new Error('drafts 需要 --batch <批次名>');
  const paths = batchPaths(cfg, opts.batch);
  const productsList = readJsonl(paths.products);
  if (!productsList.length) throw new Error(`批次 ${opts.batch} 尚无商品数据，请先执行 fetch`);
  const products = assertUniqueProducts(productsList);

  if (!existsSync(paths.review)) throw new Error(`未找到复核表 ${paths.review}，请先执行 export`);
  const rows = readReviewCsv(paths.review);
  const seenCsvIds = new Set();
  for (const r of rows) {
    const sid = assertSafeId(r.source_id, 'CSV source_id');
    if (seenCsvIds.has(sid)) throw new Error(`review.csv 中存在重复 source_id: ${sid}`);
    seenCsvIds.add(sid);
  }

  const prevState = readReviewState(paths.reviewState);
  const syncedState = syncCsvIntoReviewState(rows, prevState);
  writeReviewState(paths.reviewState, syncedState);

  const approved = rows.filter(r => isApprovedFlag(r.approve));
  if (!approved.length) {
    await replaceDirAtomic(paths.drafts, async () => {});
    return { ok: true, action: 'drafts', batch: opts.batch, approved_count: 0, passed_count: 0, rejected_count: 0, drafts_dir: paths.drafts, passed: [], rejected: [], note: 'review.csv 中尚无 approve=Y 的行，已清空旧草稿目录' };
  }

  const genMap = readGenResults(opts.mock ? paths.mockGen : paths.gen);
  const common = loadCommonTemplate(ROOT);
  const lists = loadWordLists(ROOT);
  const passed = [], rejected = [], stagedPayloads = [];

  for (const row of approved) {
    const sid = assertSafeId(row.source_id, 'CSV source_id');
    const prod = products.get(sid);
    const prevBase = prevState.items?.[sid]?.baseline || null;
    const staleErrors = [];

    if (prod && prevBase) {
      const curImages = prod.image_urls.slice(0, cfg.maxListingImages).join('|');
      if (prevBase.images !== curImages) {
        staleErrors.push('货源图片已在 fetch 中更新，请先执行 export 并重新确认批准');
      }
      const g = genMap.get(sid);
      if (g?.copy) {
        const curTitle1 = g.copy.titles[0]?.text || '';
        const curContent = assembleContent(g.copy.body, common, g.copy.hashtags);
        if (!String(row.chosen_title || '').trim() && prevBase.title_1 !== curTitle1) {
          staleErrors.push('默认首条生成标题已更新但尚未重新导出，请先执行 export 并重新确认批准');
        }
        if (syncedState.items?.[sid]?.human?.content == null && prevBase.content !== curContent) {
          staleErrors.push('生成正文或通用模板已更新但尚未重新导出，请先执行 export 并重新确认批准');
        }
      }
    }

    const built = buildDraft(row, prod, cfg, lists);
    const allErrors = [...staleErrors, ...built.errors];
    if (allErrors.length) {
      rejected.push({ source_id: sid, name: row.name, errors: allErrors });
      continue;
    }

    try {
      const normalized = await previewGoofishDraft(cfg, built.draft);
      stagedPayloads.push({ sid, name: row.name, normalized, linkTemplate: built.linkTemplate });
    } catch (e) {
      rejected.push({ source_id: sid, name: row.name, errors: [e.message] });
    }
  }

  await replaceDirAtomic(paths.drafts, async stagingDir => {
    for (const item of stagedPayloads) {
      writeFileAtomic(safeChildPath(stagingDir, `${item.sid}.json`, '草稿文件'), JSON.stringify(item.normalized, null, 2) + '\n');
      if (item.linkTemplate) {
        writeFileAtomic(safeChildPath(stagingDir, `${item.sid}.link-template.json`, '绑定模板文件'), JSON.stringify(item.linkTemplate, null, 2) + '\n');
      }
      passed.push({
        source_id: item.sid,
        name: item.name,
        title: item.normalized.title,
        price_yuan: item.normalized.price_yuan,
        draft_file: safeChildPath(paths.drafts, `${item.sid}.json`, '草稿文件'),
      });
    }
  });

  if (rejected.length) process.exitCode = 1;
  return {
    ok: rejected.length === 0, action: 'drafts', batch: opts.batch,
    approved_count: approved.length, passed_count: passed.length, rejected_count: rejected.length,
    drafts_dir: paths.drafts, passed, rejected,
  };
}

async function cmdLinkPayload(cfg, opts) {
  if (!opts.batch || !opts['source-id'] || !opts['goofish-product-id']) {
    throw new Error('link-payload 需要 --batch <批次名> --source-id <货源ID> --goofish-product-id <闲鱼商品ID>');
  }
  const paths = batchPaths(cfg, opts.batch);
  const sid = assertSafeId(opts['source-id'], 'source-id');
  const draftFile = safeChildPath(paths.drafts, `${sid}.json`, '草稿文件');
  const tplFile = safeChildPath(paths.drafts, `${sid}.link-template.json`, '绑定模板文件');
  if (!existsSync(draftFile) || !existsSync(tplFile)) {
    throw new Error(`未找到货源 ${sid} 的已通过草稿或绑定模板，请确认该商品当前已在 drafts 中通过预检`);
  }
  const template = JSON.parse(readFileSync(tplFile, 'utf8'));
  const payload = buildLinkPayload(template, opts['goofish-product-id']);
  const verified = await previewGoofishLink(cfg, payload);
  const linkFile = safeChildPath(paths.drafts, `${sid}.link.json`, '正式绑定文件');
  writeFileAtomic(linkFile, JSON.stringify(verified, null, 2) + '\n');
  return { ok: true, action: 'link-payload', batch: opts.batch, source_id: sid, link_file: linkFile, payload: verified };
}

function cmdStatus(cfg, opts) {
  if (!opts.batch) throw new Error('status 需要 --batch <批次名>');
  const paths = batchPaths(cfg, opts.batch);
  const products = readJsonl(paths.products);
  const genMap = readGenResults(opts.mock ? paths.mockGen : paths.gen);
  const reviewRows = readReviewCsv(paths.review);
  const approved = reviewRows.filter(r => isApprovedFlag(r.approve)).length;
  const draftFiles = existsSync(paths.drafts)
    ? readdirSync(paths.drafts).filter(f =>
        !f.startsWith('.') && f.endsWith('.json') && !f.endsWith('.link-template.json') && !f.endsWith('.link.json')
      ).length
    : 0;
  return { ok: true, action: 'status', batch: opts.batch, mock: Boolean(opts.mock), counts: summarizeCounts(products, genMap), review_rows: reviewRows.length, approved_rows: approved, draft_files: draftFiles };
}

async function main() {
  const { cmd, opts } = parseArgs(process.argv.slice(2));
  if (cmd === 'help' || cmd === '--help') {
    process.stdout.write(JSON.stringify({
      usage: [
        'node cli.mjs fetch        --batch <name> (--project <id> | --fixture <json>) [--limit <n>] [--skip-enrich]',
        'node cli.mjs check        --input <copy.json | ->',
        'node cli.mjs export       --batch <name> [--overwrite] [--mock]',
        'node cli.mjs drafts       --batch <name> [--mock]',
        'node cli.mjs link-payload --batch <name> --source-id <sid> --goofish-product-id <gid>',
        'node cli.mjs status       --batch <name> [--mock]',
      ],
    }, null, 2) + '\n');
    return;
  }
  const cfg = loadConfig();
  const handlers = { fetch: cmdFetch, check: cmdCheck, export: cmdExport, drafts: cmdDrafts, 'link-payload': cmdLinkPayload, status: cmdStatus };
  if (!handlers[cmd]) throw new Error(`未知子命令：${cmd}`);
  const result = await handlers[cmd](cfg, opts);
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}

main().catch(err => {
  process.stdout.write(JSON.stringify({ ok: false, error: err.message }, null, 2) + '\n');
  process.exitCode = 1;
});
