#!/usr/bin/env node
// CLI 主入口：fetch | check | export | drafts | link-payload | status
import { readFileSync, readdirSync, existsSync, unlinkSync, lstatSync } from 'node:fs';
import { resolve } from 'node:path';
import { ROOT, loadConfig, batchPaths, assertSafeId, safeChildPath } from './src/config.mjs';
import { loadWordLists, checkCopy } from './src/nodes/rules.mjs';
import { loadCommonTemplate, assembleContent, buildDraft, buildLinkPayload } from './src/nodes/assemble.mjs';
import { fetchProducts, previewGoofishDraft, previewGoofishLink } from './src/sources/aomori.mjs';
import { enrichAll } from './src/nodes/enrich.mjs';
import {
  writeFileAtomic, replaceDirAtomic, writeJsonl, readJsonl, readGenResults,
  writeReviewCsv, readReviewCsv, readReviewState, writeReviewState, syncCsvIntoReviewState, isApprovedFlag,
} from './src/store.mjs';

const BOOL_FLAGS = new Set(['skip-enrich', 'overwrite', 'mock']);
const ALLOWED_OPTS = {
  fetch: new Set(['batch', 'project', 'fixture', 'limit', 'skip-enrich']),
  check: new Set(['input']),
  export: new Set(['batch', 'overwrite', 'mock']),
  drafts: new Set(['batch', 'mock']),
  'link-payload': new Set(['batch', 'source-id', 'goofish-product-id', 'mock']),
  status: new Set(['batch', 'mock']),
};

function parseArgs(argv) {
  if (!argv.length || argv.includes('--help') || argv.includes('-h') || argv[0] === 'help') {
    return { cmd: 'help', opts: {} };
  }
  const [cmd, ...rest] = argv;
  const opts = {};
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (!token.startsWith('--')) throw new Error(`未知参数：${token}`);
    const eqIdx = token.indexOf('=');
    const name = eqIdx === -1 ? token.slice(2) : token.slice(2, eqIdx);
    if (!name) throw new Error(`未知参数：${token}`);
    if ( Object.hasOwn(opts, name) ) throw new Error(`重复选项：--${name}`);

    if (BOOL_FLAGS.has(name)) {
      if (eqIdx === -1) opts[name] = true;
      else {
        const v = token.slice(eqIdx + 1).trim().toLowerCase();
        if (v === 'true' || v === '1') opts[name] = true;
        else if (v === 'false' || v === '0') opts[name] = false;
        else throw new Error(`布尔选项 --${name} 不支持值 "${token.slice(eqIdx + 1)}"`);
      }
    } else if (eqIdx !== -1) {
      const val = token.slice(eqIdx + 1);
      if (val === '') throw new Error(`选项 --${name} 缺少值`);
      opts[name] = val;
    } else if (rest[i + 1] !== undefined && !rest[i + 1].startsWith('--')) {
      opts[name] = rest[++i];
    } else {
      throw new Error(`选项 --${name} 缺少值`);
    }
  }
  const allowed = ALLOWED_OPTS[cmd];
  if (allowed) {
    for (const k of Object.keys(opts)) {
      if (!allowed.has(k)) throw new Error(`子命令 ${cmd} 不支持选项 --${k}`);
    }
  }
  return { cmd, opts };
}

async function readJsonInput(spec) {
  if (!spec) throw new Error('请通过 --input <文件路径 | -> 提供 JSON');
  if (spec === '-') {
    const chunks = [];
    for await (const chunk of process.stdin) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, ''));
  }
  return JSON.parse(readFileSync(resolve(spec), 'utf8').replace(/^\uFEFF/, ''));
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

function parsePositiveLimit(raw) {
  if (raw === undefined) return null;
  const s = String(raw).trim();
  if (!/^[1-9]\d*$/.test(s)) throw new Error('--limit 必须是正整数');
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n < 1) throw new Error('--limit 必须是安全范围内的正整数');
  return n;
}

function pruneUnapprovedDraftFiles(draftsDir, activeApprovedIds) {
  const st = lstatSync(draftsDir, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return;
  for (const f of readdirSync(draftsDir)) {
    if (f.startsWith('.') || !f.endsWith('.json')) continue;
    const sid = f.endsWith('.link-template.json')
      ? f.slice(0, -'.link-template.json'.length)
      : (f.endsWith('.link.json') ? f.slice(0, -'.link.json'.length) : f.slice(0, -'.json'.length));
    if (!activeApprovedIds.has(sid)) {
      try { unlinkSync(safeChildPath(draftsDir, f, '过期草稿文件')); } catch { /* ignore */ }
    }
  }
}

function evaluateApprovedRow(sid, row, prod, prevState, syncedState, genMap, common, cfg, lists) {
  const prevBase = prevState.items?.[sid]?.baseline || null;
  const staleErrors = [];

  if (!prevBase) {
    staleErrors.push('缺少复核导出基线（review-state.json），请先执行 export 并重新确认批准');
  }
  const g = genMap.get(sid);
  if (!g || g.status === 'failed' || !g.copy) {
    staleErrors.push('该商品尚未完成有效文案生成（或生成状态为 failed），请重新生成后执行 export 复核');
  }

  if (prod && prevBase) {
    if (String(prevBase.project_id ?? '') !== String(prod.project_id ?? '')) {
      staleErrors.push('货源所属项目 project_id 已变更，请先执行 export 并重新确认批准');
    }
    const curImages = prod.image_urls.slice(0, cfg.maxListingImages).join('|');
    if (prevBase.images !== curImages) {
      staleErrors.push('货源图片已在 fetch 中更新，请先执行 export 并重新确认批准');
    }
    const curTitle1 = g?.copy?.titles[0]?.text || '';
    const curContent = g?.copy ? assembleContent(g.copy.body, common, g.copy.hashtags) : '';
    if (!String(row.chosen_title || '').trim() && prevBase.title_1 !== curTitle1) {
      staleErrors.push('默认首条生成标题已更新但尚未重新导出，请先执行 export 并重新确认批准');
    }
    if (syncedState.items?.[sid]?.human?.content == null && prevBase.content !== curContent) {
      staleErrors.push('生成正文或通用模板已更新但尚未重新导出，请先执行 export 并重新确认批准');
    }
  }

  const built = buildDraft(row, prod, cfg, lists);
  return { errors: [...staleErrors, ...built.errors], built };
}

function canonicalDraftSignature(d) {
  return JSON.stringify({
    user_name: String(d?.user_name ?? '').trim(),
    title: String(d?.title ?? '').trim(),
    content: String(d?.content ?? '').replace(/\r\n?/g, '\n').trim(),
    images: Array.isArray(d?.images) ? d.images.map(u => String(u).trim()) : [],
    channel_cat_id: String(d?.channel_cat_id ?? '').trim(),
    price_yuan: d?.price_yuan,
    express_fee_yuan: d?.express_fee_yuan,
    stock: d?.stock,
  });
}

async function cmdFetch(cfg, opts) {
  const projectId = opts.project !== undefined ? assertSafeId(opts.project, 'project') : null;
  const batch = opts.batch ? assertSafeId(opts.batch, '批次名') : (projectId ? `project-${projectId}` : 'default');
  if (projectId == null && !opts.fixture) throw new Error('fetch 需要指定 --project <项目ID> 或 --fixture <样例JSON>');
  const paths = batchPaths(cfg, batch);
  const limit = parsePositiveLimit(opts.limit);
  const start = Date.now();
  let products = await fetchProducts(cfg, { projectId, fixturePath: opts.fixture ?? null, limit });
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
  const commonText = loadCommonTemplate(ROOT);
  const res = checkCopy(raw, cfg, lists, { commonText });
  if (res.violations.length > 0) process.exitCode = 1;
  return { ok: res.violations.length === 0, status: res.status, violations: res.violations, warnings: res.warnings, copy: res.copy };
}

function cmdExport(cfg, opts) {
  if (!opts.batch) throw new Error('export 需要 --batch <批次名>');
  const mock = Boolean(opts.mock);
  const paths = batchPaths(cfg, opts.batch, { mock });
  const products = readJsonl(paths.products);
  if (!products.length) throw new Error(`批次 ${opts.batch} 尚无商品数据，请先执行 fetch`);
  assertUniqueProducts(products);

  const genMap = readGenResults(paths.activeGen);
  const common = loadCommonTemplate(ROOT);

  const fallbackBaselines = {};
  for (const p of products) {
    const g = genMap.get(p.source_id);
    const copy = g && g.status !== 'failed' ? (g.copy || null) : null;
    fallbackBaselines[p.source_id] = {
      project_id: p.project_id,
      title_1: copy?.titles[0]?.text || '',
      content: copy ? assembleContent(copy.body, common, copy.hashtags) : '',
      images: p.image_urls.slice(0, cfg.maxListingImages).join('|'),
    };
  }

  const state = opts.overwrite
    ? { version: 1, exported_ids: [], items: {} }
    : syncCsvIntoReviewState(readReviewCsv(paths.activeReview), readReviewState(paths.activeReviewState), fallbackBaselines);

  let invalidatedApprovals = 0;
  const activeApprovedIds = new Set();

  const rows = products.map(p => {
    const g = genMap.get(p.source_id);
    const hasUsableGen = Boolean(g && g.status !== 'failed' && g.copy);
    const copy = hasUsableGen ? g.copy : null;
    const freshTitle1 = copy?.titles[0]?.text || '';
    const freshContent = copy ? assembleContent(copy.body, common, copy.hashtags) : '';
    const freshImages = p.image_urls.slice(0, cfg.maxListingImages).join('|');
    const allowedImgSet = new Set(p.image_urls || []);

    const prevEntry = state.items[p.source_id] || { baseline: null, human: {}, approval_lock: null };
    const human = { ...(prevEntry.human || {}) };

    // 若货源远程图片发生变更，或手改图片包含不属于当前货源/超限的 URL，则重置为最新货源图片
    if (prevEntry.baseline && prevEntry.baseline.images !== freshImages) {
      human.images = null;
    } else if (human.images != null) {
      const customUrls = String(human.images).split('|').map(s => s.trim()).filter(Boolean);
      if (!customUrls.length || customUrls.length > cfg.maxListingImages || customUrls.some(u => !allowedImgSet.has(u))) {
        human.images = null;
      }
    }

    const chosenTitle = String(human.chosen_title || '').trim();
    const effectiveTitle = chosenTitle || freshTitle1;
    const effectiveContent = human.content != null ? human.content : freshContent;
    const effectiveImages = human.images != null ? human.images : freshImages;

    let approve = human.approve === 'Y' ? 'Y' : '';
    let reapprovalNote = '';
    if (approve === 'Y') {
      const lock = prevEntry.approval_lock;
      const unchanged = hasUsableGen
        && lock
        && lock.project_id === p.project_id
        && lock.final_title === effectiveTitle
        && lock.content === effectiveContent
        && lock.images === effectiveImages;
      if (!unchanged) {
        approve = '';
        human.approve = '';
        invalidatedApprovals++;
        reapprovalNote = hasUsableGen
          ? '[需重审：上游图片或生成文案已变更]'
          : '[需重审：生成结果缺失或失败]';
      }
    }

    if (approve === 'Y') activeApprovedIds.add(p.source_id);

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
    const riskItems = [
      ...(copy?.risk_flags || []),
      ...((g?.check?.violations || []).map(v => `[${v.code}] ${v.field}: ${v.detail}`)),
      g?.error || '',
    ].filter(Boolean);

    return {
      source_id: p.source_id,
      project_id: p.project_id,
      name: p.name,
      status: rowStatus,
      risk_flags: [...new Set(riskItems)].join(' | '),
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

  state.exported_ids = products.map(p => p.source_id);
  writeReviewState(paths.activeReviewState, state);
  writeReviewCsv(paths.activeReview, rows);
  pruneUnapprovedDraftFiles(paths.activeDrafts, activeApprovedIds);

  return {
    ok: true, action: 'export', batch: opts.batch, mock,
    counts: summarizeCounts(products, genMap),
    invalidated_approvals: invalidatedApprovals,
    review_csv: paths.activeReview,
  };
}

async function cmdDrafts(cfg, opts) {
  if (!opts.batch) throw new Error('drafts 需要 --batch <批次名>');
  const mock = Boolean(opts.mock);
  const paths = batchPaths(cfg, opts.batch, { mock });
  const productsList = readJsonl(paths.products);
  if (!productsList.length) throw new Error(`批次 ${opts.batch} 尚无商品数据，请先执行 fetch`);
  const products = assertUniqueProducts(productsList);

  if (!existsSync(paths.activeReview)) throw new Error(`未找到复核表 ${paths.activeReview}，请先执行 export${mock ? ' --mock' : ''}`);
  const rows = readReviewCsv(paths.activeReview);

  const prevState = readReviewState(paths.activeReviewState);
  const syncedState = syncCsvIntoReviewState(rows, prevState);
  writeReviewState(paths.activeReviewState, syncedState);

  const approved = rows.filter(r => isApprovedFlag(r.approve));
  if (!approved.length) {
    await replaceDirAtomic(paths.activeDrafts, async () => {});
    return {
      ok: true, action: 'drafts', batch: opts.batch, mock,
      approved_count: 0, passed_count: 0, rejected_count: 0,
      drafts_dir: paths.activeDrafts, passed: [], rejected: [],
      note: '复核表中尚无 approve=Y 的行，已清空旧草稿目录',
    };
  }

  const genMap = readGenResults(paths.activeGen);
  const common = loadCommonTemplate(ROOT);
  const lists = loadWordLists(ROOT);
  const passed = [], rejected = [], stagedPayloads = [];

  for (const row of approved) {
    const sid = assertSafeId(row.source_id, 'CSV source_id');
    const prod = products.get(sid);
    const { errors, built } = evaluateApprovedRow(sid, row, prod, prevState, syncedState, genMap, common, cfg, lists);
    if (errors.length) {
      rejected.push({ source_id: sid, name: row.name, errors });
      continue;
    }

    try {
      const normalized = await previewGoofishDraft(cfg, built.draft);
      stagedPayloads.push({ sid, name: row.name, normalized, linkTemplate: built.linkTemplate });
    } catch (e) {
      rejected.push({ source_id: sid, name: row.name, errors: [e.message] });
    }
  }

  await replaceDirAtomic(paths.activeDrafts, async stagingDir => {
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
        draft_file: safeChildPath(paths.activeDrafts, `${item.sid}.json`, '草稿文件'),
      });
    }
  });

  if (rejected.length) process.exitCode = 1;
  return {
    ok: rejected.length === 0, action: 'drafts', batch: opts.batch, mock,
    approved_count: approved.length, passed_count: passed.length, rejected_count: rejected.length,
    drafts_dir: paths.activeDrafts, passed, rejected,
  };
}

async function cmdLinkPayload(cfg, opts) {
  if (!opts.batch || !opts['source-id'] || !opts['goofish-product-id']) {
    throw new Error('link-payload 需要 --batch <批次名> --source-id <货源ID> --goofish-product-id <闲鱼商品ID>');
  }
  const mock = Boolean(opts.mock);
  const paths = batchPaths(cfg, opts.batch, { mock });
  const sid = assertSafeId(opts['source-id'], 'source-id');
  const draftFile = safeChildPath(paths.activeDrafts, `${sid}.json`, '草稿文件');
  const tplFile = safeChildPath(paths.activeDrafts, `${sid}.link-template.json`, '绑定模板文件');
  if (!existsSync(draftFile) || !existsSync(tplFile)) {
    throw new Error(`未找到货源 ${sid} 的已通过草稿或绑定模板，请确认该商品当前已在 drafts 中通过预检`);
  }

  const productsList = readJsonl(paths.products);
  if (!productsList.length) throw new Error(`批次 ${opts.batch} 尚无商品数据，请先执行 fetch`);
  const products = assertUniqueProducts(productsList);
  const prod = products.get(sid);
  if (!prod) {
    throw new Error(`货源 ${sid} 已不在当前批次 products.jsonl 中，旧草稿已失效，请重新执行 export 与 drafts`);
  }

  if (!existsSync(paths.activeReview)) {
    throw new Error(`未找到复核表 ${paths.activeReview}，无法校验草稿批准状态`);
  }
  const rows = readReviewCsv(paths.activeReview);
  const row = rows.find(r => r.source_id === sid);
  if (!row || !isApprovedFlag(row.approve)) {
    throw new Error(`货源 ${sid} 在当前复核表中未处于 approve=Y 批准状态，请重新确认并执行 drafts`);
  }

  const prevState = readReviewState(paths.activeReviewState);
  const syncedState = syncCsvIntoReviewState(rows, prevState);
  const genMap = readGenResults(paths.activeGen);
  const common = loadCommonTemplate(ROOT);
  const lists = loadWordLists(ROOT);
  const { errors, built } = evaluateApprovedRow(sid, row, prod, prevState, syncedState, genMap, common, cfg, lists);
  if (errors.length) {
    throw new Error(`货源 ${sid} 的草稿已过期或失效：${errors.join('；')}`);
  }

  const onDiskDraft = JSON.parse(readFileSync(draftFile, 'utf8'));
  if (canonicalDraftSignature(onDiskDraft) !== canonicalDraftSignature(built.draft)) {
    throw new Error(`货源 ${sid} 的复核表内容已变更但尚未重新生成草稿，请先重新执行 drafts`);
  }

  const template = JSON.parse(readFileSync(tplFile, 'utf8'));
  if (String(template?.project_id ?? '').trim() !== String(prod.project_id ?? '').trim()) {
    throw new Error(`绑定模板 project_id (${template?.project_id}) 与当前货源 (${prod.project_id}) 不一致，请重新执行 export 与 drafts`);
  }
  const tplSids = Array.isArray(template?.source_ids) ? template.source_ids.map(s => String(s).trim()) : [];
  if (tplSids.length !== 1 || tplSids[0] !== sid) {
    throw new Error(`绑定模板 source_ids 与目标货源 ${sid} 不一致`);
  }

  const payload = buildLinkPayload(template, opts['goofish-product-id']);
  const verified = await previewGoofishLink(cfg, payload);
  const linkFile = safeChildPath(paths.activeDrafts, `${sid}.link.json`, '正式绑定文件');
  writeFileAtomic(linkFile, JSON.stringify(verified, null, 2) + '\n');
  return { ok: true, action: 'link-payload', batch: opts.batch, mock, source_id: sid, link_file: linkFile, payload: verified };
}

function cmdStatus(cfg, opts) {
  if (!opts.batch) throw new Error('status 需要 --batch <批次名>');
  const mock = Boolean(opts.mock);
  const paths = batchPaths(cfg, opts.batch, { mock });
  const products = readJsonl(paths.products);
  const genMap = readGenResults(paths.activeGen);
  const reviewRows = readReviewCsv(paths.activeReview);
  const approved = reviewRows.filter(r => isApprovedFlag(r.approve)).length;
  const draftFiles = existsSync(paths.activeDrafts)
    ? readdirSync(paths.activeDrafts).filter(f =>
        !f.startsWith('.') && f.endsWith('.json') && !f.endsWith('.link-template.json') && !f.endsWith('.link.json')
      ).length
    : 0;
  return {
    ok: true, action: 'status', batch: opts.batch, mock,
    counts: summarizeCounts(products, genMap),
    review_rows: reviewRows.length,
    approved_rows: approved,
    draft_files: draftFiles,
  };
}

async function main() {
  const { cmd, opts } = parseArgs(process.argv.slice(2));
  if (cmd === 'help') {
    process.stdout.write(JSON.stringify({
      usage: [
        'node cli.mjs fetch        --batch <name> (--project <id> | --fixture <json>) [--limit <n>] [--skip-enrich]',
        'node cli.mjs check        --input <copy.json | ->',
        'node cli.mjs export       --batch <name> [--overwrite] [--mock]',
        'node cli.mjs drafts       --batch <name> [--mock]',
        'node cli.mjs link-payload --batch <name> --source-id <sid> --goofish-product-id <gid> [--mock]',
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
