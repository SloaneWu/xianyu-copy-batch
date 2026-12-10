#!/usr/bin/env node
// CLI 主入口：fetch | check | export | drafts | link-payload | status | censor-prepare | censor-upload | censor-skip | mirror-images
import { readFileSync, readdirSync, existsSync, unlinkSync, lstatSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { ROOT, loadConfig, batchPaths, assertSafeId, assertSaleMode, assertUploadHost, safeChildPath } from './src/config.mjs';
import { isSafeLocalImage } from './src/contracts.mjs';
import { loadWordLists, checkCopy } from './src/nodes/rules.mjs';
import { loadCommonTemplate, assembleContent, inspectImageHosts, resolveEffectiveImages, buildDraft, buildLinkPayload } from './src/nodes/assemble.mjs';
import { parseSourceIdsSpec, fetchProducts, previewGoofishDraft, previewGoofishLink, uploadImagesToAomoriHost } from './src/sources/aomori.mjs';
import { enrichAll, ensureListingImagesCached } from './src/nodes/enrich.mjs';
import {
  writeFileAtomic, replaceDirAtomic, writeJsonl, readJsonl, readGenResults,
  writeReviewCsv, readReviewCsv, readReviewState, writeReviewState, syncCsvIntoReviewState, isApprovedFlag,
  readBatchMeta, writeBatchMeta, readCensoredMap, writeCensoredMap, readHostedMap, writeHostedMap,
} from './src/store.mjs';

const BOOL_FLAGS = new Set(['skip-enrich', 'overwrite', 'mock', 'all', 'reviewed', 'strict-image-host']);
const ALLOWED_OPTS = {
  fetch: new Set(['batch', 'project', 'source-ids', 'fixture', 'limit', 'skip-enrich', 'mode']),
  check: new Set(['input', 'mode']),
  export: new Set(['batch', 'overwrite', 'mock', 'mode']),
  drafts: new Set(['batch', 'mock', 'mode', 'strict-image-host']),
  'link-payload': new Set(['batch', 'source-id', 'goofish-product-id', 'mock', 'mode', 'strict-image-host']),
  status: new Set(['batch', 'mock', 'mode']),
  'censor-prepare': new Set(['batch', 'source-ids', 'all', 'mock']),
  'censor-upload': new Set(['batch', 'source-ids', 'reviewed', 'host', 'mock']),
  'censor-skip': new Set(['batch', 'source-id', 'reason', 'mock']),
  'mirror-images': new Set(['batch', 'source-ids', 'host', 'all', 'mock']),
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

function resolveBatchSaleMode(paths, cfg, opts = {}) {
  if (opts.mode !== undefined) return assertSaleMode(opts.mode, '--mode');
  const meta = readBatchMeta(paths.batchMeta);
  if (meta?.sale_mode) return assertSaleMode(meta.sale_mode, 'batch-meta.json sale_mode');
  return cfg.defaultSaleMode;
}

function summarizeCensorCounts(products, genMap, censoredMap, hostedMap, cfg) {
  const counts = { not_needed: 0, pending_censor: 0, censored_uploaded: 0, censor_skipped: 0 };
  let hostedMirrored = 0;
  let unsafeImageHostItems = 0;
  for (const p of products) {
    const imgState = resolveEffectiveImages(p, genMap.get(p.source_id), censoredMap.items[p.source_id], cfg, hostedMap.items[p.source_id]);
    counts[imgState.censorStatus] = (counts[imgState.censorStatus] || 0) + 1;
    if (imgState.imageSource === 'mirrored') hostedMirrored++;
    if (!imgState.hostCheck.allSafe) unsafeImageHostItems++;
  }
  return { censorCounts: counts, hostedMirrored, unsafeImageHostItems };
}

function evaluateApprovedRow(sid, row, prod, prevState, syncedState, genMap, censoredMap, hostedMap, common, cfg, lists, opts = {}) {
  const prevBase = prevState.items?.[sid]?.baseline || null;
  const staleErrors = [];

  if (!prevBase) {
    staleErrors.push('缺少复核导出基线（review-state.json），请先执行 export 并重新确认批准');
  }
  const g = genMap.get(sid);
  if (!g || g.status === 'failed' || !g.copy) {
    staleErrors.push('该商品尚未完成有效文案生成（或生成状态为 failed），请重新生成后执行 export 复核');
  }

  const imgState = prod ? resolveEffectiveImages(prod, g, censoredMap.items[sid], cfg, hostedMap.items[sid]) : null;

  if (prod && prevBase && imgState) {
    if (String(prevBase.project_id ?? '') !== String(prod.project_id ?? '')) {
      staleErrors.push('货源所属项目 project_id 已变更，请先执行 export 并重新确认批准');
    }
    const curImages = imgState.freshImages.join('|');
    if (prevBase.images !== curImages) {
      staleErrors.push('商品有效图片（货源原图、转存图或打码登记图）已更新，请先执行 export 并重新确认批准');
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

  const built = buildDraft(row, prod, cfg, lists, {
    allowedImageUrls: imgState?.allowedImageUrls,
    censorStatus: imgState?.censorStatus,
    requireSafeImageHost: Boolean(opts.requireSafeImageHost),
  });
  return { errors: [...staleErrors, ...built.errors], warnings: built.warnings || [], built };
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
  const sourceIds = opts['source-ids'] !== undefined ? parseSourceIdsSpec(opts['source-ids']) : null;
  if (projectId == null && !sourceIds && !opts.fixture) {
    throw new Error('fetch 需要指定 --project <项目ID>、--source-ids <ID或区间> 或 --fixture <样例JSON>');
  }
  const defaultBatch = sourceIds
    ? (sourceIds.length === 1 ? `id-${sourceIds[0]}` : `ids-${sourceIds[0]}-${sourceIds[sourceIds.length - 1]}`)
    : (projectId ? `project-${projectId}` : 'default');
  const batch = opts.batch ? assertSafeId(opts.batch, '批次名') : defaultBatch;
  const paths = batchPaths(cfg, batch);
  const saleMode = resolveBatchSaleMode(paths, cfg, opts);
  const limit = parsePositiveLimit(opts.limit);
  const start = Date.now();
  let products = await fetchProducts(cfg, { projectId, sourceIds, fixturePath: opts.fixture ?? null, limit });
  if (!opts['skip-enrich']) products = await enrichAll(products, paths.cache, cfg);
  writeJsonl(paths.products, products);
  writeBatchMeta(paths.batchMeta, { sale_mode: saleMode, project_id: projectId, source_ids: sourceIds });
  return {
    ok: true, action: 'fetch', batch, sale_mode: saleMode, count: products.length,
    downloaded_images: products.reduce((n, p) => n + p.local_images.length, 0),
    with_excerpt: products.filter(p => p.official_excerpt).length,
    enrich_warnings: products.filter(p => p.enrich_errors.length).length,
    duration_ms: Date.now() - start,
    products_path: paths.products,
  };
}

async function cmdCheck(cfg, opts) {
  const raw = await readJsonInput(opts.input);
  const saleMode = opts.mode !== undefined ? assertSaleMode(opts.mode, '--mode') : cfg.defaultSaleMode;
  const lists = loadWordLists(ROOT);
  const commonText = loadCommonTemplate(ROOT, saleMode);
  const res = checkCopy(raw, cfg, lists, { commonText, saleMode });
  if (res.violations.length > 0) process.exitCode = 1;
  return { ok: res.violations.length === 0, status: res.status, sale_mode: saleMode, violations: res.violations, warnings: res.warnings, copy: res.copy };
}

function cmdExport(cfg, opts) {
  if (!opts.batch) throw new Error('export 需要 --batch <批次名>');
  const mock = Boolean(opts.mock);
  const paths = batchPaths(cfg, opts.batch, { mock });
  const products = readJsonl(paths.products);
  if (!products.length) throw new Error(`批次 ${opts.batch} 尚无商品数据，请先执行 fetch`);
  assertUniqueProducts(products);

  const saleMode = resolveBatchSaleMode(paths, cfg, opts);
  const genMap = readGenResults(paths.activeGen);
  const censoredMap = readCensoredMap(paths.activeCensoredMap);
  const hostedMap = readHostedMap(paths.activeHostedMap);
  const common = loadCommonTemplate(ROOT, saleMode);

  const fallbackBaselines = {};
  for (const p of products) {
    const g = genMap.get(p.source_id);
    const copy = g && g.status !== 'failed' ? (g.copy || null) : null;
    const imgState = resolveEffectiveImages(p, g, censoredMap.items[p.source_id], cfg, hostedMap.items[p.source_id]);
    fallbackBaselines[p.source_id] = {
      project_id: p.project_id,
      title_1: copy?.titles[0]?.text || '',
      content: copy ? assembleContent(copy.body, common, copy.hashtags) : '',
      images: imgState.freshImages.join('|'),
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
    const imgState = resolveEffectiveImages(p, g, censoredMap.items[p.source_id], cfg, hostedMap.items[p.source_id]);
    const freshTitle1 = copy?.titles[0]?.text || '';
    const freshContent = copy ? assembleContent(copy.body, common, copy.hashtags) : '';
    const freshImages = imgState.freshImages.join('|');
    const allowedImgSet = new Set(imgState.allowedImageUrls);

    const prevEntry = state.items[p.source_id] || { baseline: null, human: {}, approval_lock: null };
    const human = { ...(prevEntry.human || {}) };

    // 若货源远程图片或打码图映射发生变更，或手改图片包含不在允许集合/超限的 URL，则重置为最新有效图片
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
        && imgState.censorStatus !== 'pending_censor'
        && lock
        && lock.project_id === p.project_id
        && lock.final_title === effectiveTitle
        && lock.content === effectiveContent
        && lock.images === effectiveImages;
      if (!unchanged) {
        approve = '';
        human.approve = '';
        invalidatedApprovals++;
        reapprovalNote = !hasUsableGen
          ? '[需重审：生成结果缺失或失败]'
          : (imgState.censorStatus === 'pending_censor'
              ? '[需重审：商品待打码或上游换图导致旧打码图失效]'
              : '[需重审：上游图片、模板或生成文案已变更]');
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
    const staleCensorNote = imgState.staleCensor ? '[需重打码：上游货源图片已更新，旧打码图已失效]' : '';
    const staleHostedNote = imgState.staleHosted ? '[需重转存：上游货源图片已更新，旧 R2 转存图已失效]' : '';
    const effectiveHostCheck = inspectImageHosts(effectiveImages.split('|').filter(Boolean), cfg.safeImageHosts);
    const unsafeHostNote = !effectiveHostCheck.allSafe
      ? `[图床预警：含非白名单域名 (${effectiveHostCheck.unsafeHosts.join(', ')})，闲管家上架可能失败，建议运行 ${
          imgState.censorStatus === 'censored_uploaded'
            ? 'censor-upload --reviewed --host r2'
            : (imgState.censorStatus === 'pending_censor' ? 'image-censor + censor-upload --reviewed --host r2' : 'mirror-images --host r2')
        }]`
      : '';
    const uncertainList = [reapprovalNote, staleCensorNote, staleHostedNote, unsafeHostNote, ...(copy?.uncertain_points || [])].filter(Boolean);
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
      censor_status: imgState.censorStatus,
      censor_reason: copy?.censor_reason || '',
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

  const imageSummary = summarizeCensorCounts(products, genMap, censoredMap, hostedMap, cfg);
  return {
    ok: true, action: 'export', batch: opts.batch, mock, sale_mode: saleMode,
    counts: summarizeCounts(products, genMap),
    censor_counts: imageSummary.censorCounts,
    hosted_mirrored_items: imageSummary.hostedMirrored,
    unsafe_image_host_items: imageSummary.unsafeImageHostItems,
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

  const saleMode = resolveBatchSaleMode(paths, cfg, opts);
  const requireSafeImageHost = opts['strict-image-host'] !== undefined
    ? Boolean(opts['strict-image-host'])
    : cfg.requireSafeImageHost;
  const genMap = readGenResults(paths.activeGen);
  const censoredMap = readCensoredMap(paths.activeCensoredMap);
  const hostedMap = readHostedMap(paths.activeHostedMap);
  const common = loadCommonTemplate(ROOT, saleMode);
  const lists = loadWordLists(ROOT);
  const passed = [], rejected = [], warnings = [], stagedPayloads = [];

  for (const row of approved) {
    const sid = assertSafeId(row.source_id, 'CSV source_id');
    const prod = products.get(sid);
    const { errors, warnings: rowWarnings, built } = evaluateApprovedRow(
      sid, row, prod, prevState, syncedState, genMap, censoredMap, hostedMap, common, cfg, lists, { requireSafeImageHost }
    );
    if (rowWarnings.length) warnings.push({ source_id: sid, name: row.name, warnings: rowWarnings });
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
    drafts_dir: paths.activeDrafts, passed, rejected, warnings,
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
  const saleMode = resolveBatchSaleMode(paths, cfg, opts);
  const requireSafeImageHost = opts['strict-image-host'] !== undefined
    ? Boolean(opts['strict-image-host'])
    : cfg.requireSafeImageHost;
  const genMap = readGenResults(paths.activeGen);
  const censoredMap = readCensoredMap(paths.activeCensoredMap);
  const hostedMap = readHostedMap(paths.activeHostedMap);
  const common = loadCommonTemplate(ROOT, saleMode);
  const lists = loadWordLists(ROOT);
  const { errors, built } = evaluateApprovedRow(
    sid, row, prod, prevState, syncedState, genMap, censoredMap, hostedMap, common, cfg, lists, { requireSafeImageHost }
  );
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

const CENSOR_SUPPORTED_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp']);

function readCensorManifest(path) {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st) return { version: 1, items: {} };
  if (st.isSymbolicLink() || !st.isFile()) throw new Error(`打码清单文件非法或为符号链接: ${path}`);
  const parsed = JSON.parse(readFileSync(path, 'utf8'));
  return {
    version: 1,
    items: parsed?.items && typeof parsed.items === 'object' && !Array.isArray(parsed.items) ? parsed.items : {},
  };
}

async function cmdCensorPrepare(cfg, opts) {
  if (!opts.batch) throw new Error('censor-prepare 需要 --batch <批次名>');
  const mock = Boolean(opts.mock);
  const paths = batchPaths(cfg, opts.batch, { mock });
  const productsList = readJsonl(paths.products);
  if (!productsList.length) throw new Error(`批次 ${opts.batch} 尚无商品数据，请先执行 fetch`);
  const productsById = assertUniqueProducts(productsList);

  const genMap = readGenResults(paths.activeGen);
  const censoredMap = readCensoredMap(paths.activeCensoredMap);

  let targets;
  if (opts['source-ids']) {
    const ids = parseSourceIdsSpec(opts['source-ids']);
    const missing = ids.filter(id => !productsById.has(id));
    if (missing.length) throw new Error(`批次 ${opts.batch} 中不存在以下 source_id：${missing.join(', ')}`);
    targets = ids.map(id => productsById.get(id));
  } else if (opts.all) {
    targets = productsList;
  } else {
    targets = productsList.filter(p =>
      resolveEffectiveImages(p, genMap.get(p.source_id), censoredMap.items[p.source_id], cfg).censorStatus === 'pending_censor'
    );
  }

  const manifest = opts['source-ids']
    ? readCensorManifest(paths.activeCensorManifest)
    : { version: 1, items: {} };

  const stagedEntries = [];
  for (const prod of targets) {
    const sid = prod.source_id;
    const expectedUrls = (prod.image_urls || []).slice(0, cfg.maxListingImages);
    if (!expectedUrls.length) throw new Error(`货源 ${sid} 没有任何图片 URL，无法准备打码`);

    const existingSafe = (prod.local_images || []).filter(p => isSafeLocalImage(p, paths.cache));
    let localFiles = existingSafe;
    if (localFiles.length < expectedUrls.length) {
      const ensured = await ensureListingImagesCached(prod, paths.cache, cfg);
      if (ensured.errors.length || ensured.local_images.length < expectedUrls.length) {
        throw new Error(`货源 ${sid} 补齐拟上架原图失败：${ensured.errors.join('；')}`);
      }
      localFiles = ensured.local_images;
    } else {
      localFiles = localFiles.slice(0, expectedUrls.length);
    }

    const filePairs = [];
    for (let i = 0; i < localFiles.length; i++) {
      const ext = (extname(localFiles[i]) || '.jpg').toLowerCase();
      if (!CENSOR_SUPPORTED_EXTS.has(ext)) {
        throw new Error(`货源 ${sid} 的图片格式 "${ext}" 不受 image-censor 支持（仅支持 png/jpg/jpeg/webp/bmp），请先转换格式或人工处理`);
      }
      filePairs.push({ src: localFiles[i], name: `${String(i).padStart(2, '0')}${ext}` });
    }
    stagedEntries.push({ prod, sid, filePairs });
  }

  const prepared = [];
  if (!opts['source-ids']) {
    // 整批准备时原子重建 activeCensorInput，清除已完成商品的残留待打码目录
    await replaceDirAtomic(paths.activeCensorInput, async stagingRoot => {
      for (const { prod, sid, filePairs } of stagedEntries) {
        const subDir = safeChildPath(stagingRoot, sid, '打码商品输入目录');
        for (const { src, name } of filePairs) {
          writeFileAtomic(safeChildPath(subDir, name, '待打码图片'), readFileSync(src));
        }
        const stagedNames = filePairs.map(x => x.name);
        manifest.items[sid] = {
          source_image_urls: prod.image_urls,
          files: stagedNames,
          staged_at: new Date().toISOString(),
        };
        prepared.push({
          source_id: sid,
          name: prod.name,
          files: stagedNames,
          dir: safeChildPath(paths.activeCensorInput, sid, '打码商品输入目录'),
        });
      }
    });
  } else {
    for (const { prod, sid, filePairs } of stagedEntries) {
      const itemInputDir = safeChildPath(paths.activeCensorInput, sid, '打码商品输入目录');
      await replaceDirAtomic(itemInputDir, async stagingDir => {
        for (const { src, name } of filePairs) {
          writeFileAtomic(safeChildPath(stagingDir, name, '待打码图片'), readFileSync(src));
        }
      });
      const stagedNames = filePairs.map(x => x.name);
      manifest.items[sid] = {
        source_image_urls: prod.image_urls,
        files: stagedNames,
        staged_at: new Date().toISOString(),
      };
      prepared.push({ source_id: sid, name: prod.name, files: stagedNames, dir: itemInputDir });
    }
  }

  writeFileAtomic(paths.activeCensorManifest, JSON.stringify(manifest, null, 2) + '\n');
  return {
    ok: true, action: 'censor-prepare', batch: opts.batch, mock,
    prepared_count: prepared.length,
    censor_input: paths.activeCensorInput,
    censored_dir: paths.activeCensoredDir,
    censored_review: paths.activeCensoredReview,
    items: prepared,
  };
}

async function cmdCensorUpload(cfg, opts) {
  if (!opts.batch) throw new Error('censor-upload 需要 --batch <批次名>');
  if (!opts.reviewed) {
    throw new Error('censor-upload 必须显式传入 --reviewed，以确认已按 image-censor 逐张红网格复查补框无漏遮');
  }
  const mock = Boolean(opts.mock);
  const paths = batchPaths(cfg, opts.batch, { mock });
  const productsList = readJsonl(paths.products);
  if (!productsList.length) throw new Error(`批次 ${opts.batch} 尚无商品数据，请先执行 fetch`);
  const productsById = assertUniqueProducts(productsList);

  const manifest = readCensorManifest(paths.activeCensorManifest);
  const censoredMap = readCensoredMap(paths.activeCensoredMap);

  const targetIds = opts['source-ids']
    ? parseSourceIdsSpec(opts['source-ids'])
    : Object.keys(manifest.items).filter(sid => productsById.has(sid));
  if (!targetIds.length) {
    throw new Error(`批次 ${opts.batch} 尚无待上传的打码清单，请先执行 censor-prepare`);
  }

  const perItemPlans = [];
  const flatLocalPaths = [];
  for (const sid of targetIds) {
    const prod = productsById.get(sid);
    if (!prod) throw new Error(`货源 ${sid} 不在当前批次 products.jsonl 中`);
    const entry = manifest.items[sid];
    if (!entry || !Array.isArray(entry.files) || !entry.files.length) {
      throw new Error(`货源 ${sid} 未在打码清单中，请先执行 censor-prepare`);
    }
    const sameSrc = Array.isArray(entry.source_image_urls)
      && entry.source_image_urls.length === prod.image_urls.length
      && entry.source_image_urls.every((u, i) => u === prod.image_urls[i]);
    if (!sameSrc) {
      throw new Error(`货源 ${sid} 的上游图片已在 fetch 中变更，旧打码图已失效，请重新执行 censor-prepare 与打码复查`);
    }

    const itemOutDir = safeChildPath(paths.activeCensoredDir, sid, '打码输出商品目录');
    const startIdx = flatLocalPaths.length;
    for (const fileName of entry.files) {
      const full = safeChildPath(itemOutDir, fileName, '打码输出图片');
      const st = lstatSync(full, { throwIfNoEntry: false });
      if (!st || st.isSymbolicLink() || !st.isFile() || st.size <= 0) {
        throw new Error(`未找到已打码图片 ${full}，请先运行 image-censor 输出至 ${paths.activeCensoredDir}`);
      }
      flatLocalPaths.push(full);
    }
    perItemPlans.push({ sid, prod, files: entry.files, startIdx, count: entry.files.length });
  }

  const uploadHost = opts.host !== undefined ? assertUploadHost(opts.host, '--host') : cfg.uploadHost;
  const uploaded = await uploadImagesToAomoriHost(cfg, flatLocalPaths, { host: uploadHost });
  const now = new Date().toISOString();
  const uploadedItems = [];
  for (const plan of perItemPlans) {
    const slice = uploaded.items.slice(plan.startIdx, plan.startIdx + plan.count);
    const urls = slice.map(x => x.url);
    const hosts = slice.map(x => x.host);
    censoredMap.items[plan.sid] = {
      source_image_urls: plan.prod.image_urls,
      local_files: plan.files,
      reviewed: true,
      skipped: false,
      uploaded_urls: urls,
      hosts,
      updated_at: now,
    };
    uploadedItems.push({ source_id: plan.sid, uploaded_urls: urls, hosts });
  }

  writeCensoredMap(paths.activeCensoredMap, censoredMap);
  return {
    ok: true, action: 'censor-upload', batch: opts.batch, mock,
    target_host: uploadHost,
    uploaded_items: uploadedItems.length,
    total_files: flatLocalPaths.length,
    unique_uploaded: uploaded.unique_uploaded,
    censored_map: paths.activeCensoredMap,
    items: uploadedItems,
  };
}

async function cmdMirrorImages(cfg, opts) {
  if (!opts.batch) throw new Error('mirror-images 需要 --batch <批次名>');
  const mock = Boolean(opts.mock);
  const uploadHost = opts.host !== undefined ? assertUploadHost(opts.host, '--host') : cfg.uploadHost;
  const paths = batchPaths(cfg, opts.batch, { mock });
  const productsList = readJsonl(paths.products);
  if (!productsList.length) throw new Error(`批次 ${opts.batch} 尚无商品数据，请先执行 fetch`);
  const productsById = assertUniqueProducts(productsList);

  const genMap = readGenResults(paths.activeGen);
  const censoredMap = readCensoredMap(paths.activeCensoredMap);
  const hostedMap = readHostedMap(paths.activeHostedMap);

  const explicitIds = opts['source-ids'] ? parseSourceIdsSpec(opts['source-ids']) : null;
  let candidates;
  if (explicitIds) {
    const missing = explicitIds.filter(id => !productsById.has(id));
    if (missing.length) throw new Error(`批次 ${opts.batch} 中不存在以下 source_id：${missing.join(', ')}`);
    candidates = explicitIds.map(id => productsById.get(id));
  } else {
    candidates = productsList;
  }

  const selected = [];
  const skippedPendingGen = [];
  const skippedPendingCensor = [];
  const skippedCensored = [];
  const skippedAlreadySafe = [];

  for (const prod of candidates) {
    const sid = prod.source_id;
    const genRes = genMap.get(sid);
    const hasUsableGen = Boolean(genRes && genRes.status !== 'failed' && genRes.copy);
    const imgState = resolveEffectiveImages(prod, genRes, censoredMap.items[sid], cfg, hostedMap.items[sid]);
    if (imgState.censorStatus === 'pending_censor') {
      if (explicitIds) {
        throw new Error(`货源 ${sid} 处于待打码状态 (pending_censor)，严禁通过 mirror-images 上传未打码原图；请先走 image-censor 复查后执行 censor-upload --reviewed，或如系误报先执行 censor-skip`);
      }
      skippedPendingCensor.push(sid);
      continue;
    }
    if (imgState.censorStatus === 'censored_uploaded') {
      if (explicitIds) {
        throw new Error(`货源 ${sid} 已登记打码图 (censored_uploaded)，如需切至 R2 图床请执行 censor-upload --reviewed --host r2，不要用 mirror-images 覆盖打码图`);
      }
      skippedCensored.push(sid);
      continue;
    }
    if (!hasUsableGen && imgState.censorStatus !== 'censor_skipped') {
      if (explicitIds) {
        throw new Error(`货源 ${sid} 尚未完成有效 AI 生成筛查（无法判断是否需打码），请先运行 workflows/generate.py，或人工确认无需打码后执行 censor-skip`);
      }
      skippedPendingGen.push(sid);
      continue;
    }
    if (!opts.all && !explicitIds && imgState.hostCheck.allSafe) {
      skippedAlreadySafe.push(sid);
      continue;
    }
    selected.push(prod);
  }

  if (!selected.length) {
    return {
      ok: true, action: 'mirror-images', batch: opts.batch, mock,
      target_host: uploadHost,
      mirrored_items: 0, total_files: 0, unique_uploaded: 0,
      skipped_pending_gen: skippedPendingGen,
      skipped_pending_censor: skippedPendingCensor,
      skipped_censored: skippedCensored,
      skipped_already_safe: skippedAlreadySafe,
      hosted_map: paths.activeHostedMap,
      items: [],
    };
  }

  const perItemPlans = [];
  const flatLocalPaths = [];
  for (const prod of selected) {
    const sid = prod.source_id;
    const expectedUrls = (prod.image_urls || []).slice(0, cfg.maxListingImages);
    if (!expectedUrls.length) throw new Error(`货源 ${sid} 没有任何图片 URL，无法转存`);

    const existingSafe = (prod.local_images || []).filter(p => isSafeLocalImage(p, paths.cache));
    let localFiles = existingSafe;
    if (localFiles.length < expectedUrls.length) {
      const ensured = await ensureListingImagesCached(prod, paths.cache, cfg);
      if (ensured.errors.length || ensured.local_images.length < expectedUrls.length) {
        throw new Error(`货源 ${sid} 补齐拟上架原图失败：${ensured.errors.join('；')}`);
      }
      localFiles = ensured.local_images;
    } else {
      localFiles = localFiles.slice(0, expectedUrls.length);
    }

    const startIdx = flatLocalPaths.length;
    for (const f of localFiles) flatLocalPaths.push(f);
    perItemPlans.push({ sid, prod, startIdx, count: localFiles.length });
  }

  const uploaded = await uploadImagesToAomoriHost(cfg, flatLocalPaths, { host: uploadHost });
  const now = new Date().toISOString();
  const mirroredItems = [];
  for (const plan of perItemPlans) {
    const slice = uploaded.items.slice(plan.startIdx, plan.startIdx + plan.count);
    const urls = slice.map(x => x.url);
    const hosts = slice.map(x => x.host);
    hostedMap.items[plan.sid] = {
      source_image_urls: plan.prod.image_urls,
      uploaded_urls: urls,
      hosts,
      updated_at: now,
    };
    mirroredItems.push({ source_id: plan.sid, uploaded_urls: urls, hosts });
  }

  writeHostedMap(paths.activeHostedMap, hostedMap);
  return {
    ok: true, action: 'mirror-images', batch: opts.batch, mock,
    target_host: uploadHost,
    mirrored_items: mirroredItems.length,
    total_files: flatLocalPaths.length,
    unique_uploaded: uploaded.unique_uploaded,
    skipped_pending_gen: skippedPendingGen,
    skipped_pending_censor: skippedPendingCensor,
    skipped_censored: skippedCensored,
    skipped_already_safe: skippedAlreadySafe,
    hosted_map: paths.activeHostedMap,
    items: mirroredItems,
  };
}

function cmdCensorSkip(cfg, opts) {
  if (!opts.batch || !opts['source-id']) {
    throw new Error('censor-skip 需要 --batch <批次名> --source-id <货源ID>');
  }
  const mock = Boolean(opts.mock);
  const paths = batchPaths(cfg, opts.batch, { mock });
  const productsList = readJsonl(paths.products);
  if (!productsList.length) throw new Error(`批次 ${opts.batch} 尚无商品数据，请先执行 fetch`);
  const productsById = assertUniqueProducts(productsList);
  const sid = assertSafeId(opts['source-id'], 'source-id');
  const prod = productsById.get(sid);
  if (!prod) throw new Error(`货源 ${sid} 不在当前批次 products.jsonl 中`);

  const censoredMap = readCensoredMap(paths.activeCensoredMap);
  censoredMap.items[sid] = {
    source_image_urls: prod.image_urls,
    reviewed: false,
    skipped: true,
    skip_reason: String(opts.reason || '人工确认无需打码').trim(),
    uploaded_urls: [],
    updated_at: new Date().toISOString(),
  };
  writeCensoredMap(paths.activeCensoredMap, censoredMap);
  return { ok: true, action: 'censor-skip', batch: opts.batch, mock, source_id: sid, censored_map: paths.activeCensoredMap };
}

function cmdStatus(cfg, opts) {
  if (!opts.batch) throw new Error('status 需要 --batch <批次名>');
  const mock = Boolean(opts.mock);
  const paths = batchPaths(cfg, opts.batch, { mock });
  const products = readJsonl(paths.products);
  const saleMode = resolveBatchSaleMode(paths, cfg, opts);
  const genMap = readGenResults(paths.activeGen);
  const censoredMap = readCensoredMap(paths.activeCensoredMap);
  const hostedMap = readHostedMap(paths.activeHostedMap);
  const reviewRows = readReviewCsv(paths.activeReview);
  const approved = reviewRows.filter(r => isApprovedFlag(r.approve)).length;
  const draftFiles = existsSync(paths.activeDrafts)
    ? readdirSync(paths.activeDrafts).filter(f =>
        !f.startsWith('.') && f.endsWith('.json') && !f.endsWith('.link-template.json') && !f.endsWith('.link.json')
      ).length
    : 0;
  const imageSummary = summarizeCensorCounts(products, genMap, censoredMap, hostedMap, cfg);
  return {
    ok: true, action: 'status', batch: opts.batch, mock, sale_mode: saleMode,
    counts: summarizeCounts(products, genMap),
    censor_counts: imageSummary.censorCounts,
    hosted_mirrored_items: imageSummary.hostedMirrored,
    unsafe_image_host_items: imageSummary.unsafeImageHostItems,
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
        'node cli.mjs fetch          --batch <name> (--project <id> | --source-ids <spec> | --fixture <json>) [--mode spot|preorder] [--limit <n>] [--skip-enrich]',
        'node cli.mjs check          --input <copy.json | -> [--mode spot|preorder]',
        'node cli.mjs censor-prepare --batch <name> [--source-ids <spec>] [--all] [--mock]',
        'node cli.mjs censor-upload  --batch <name> [--source-ids <spec>] --reviewed [--host r2|auto|imgbb] [--mock]',
        'node cli.mjs censor-skip    --batch <name> --source-id <sid> [--reason <text>] [--mock]',
        'node cli.mjs mirror-images  --batch <name> [--source-ids <spec>] [--host r2|auto|imgbb] [--all] [--mock]',
        'node cli.mjs export         --batch <name> [--mode spot|preorder] [--overwrite] [--mock]',
        'node cli.mjs drafts         --batch <name> [--mode spot|preorder] [--strict-image-host] [--mock]',
        'node cli.mjs link-payload   --batch <name> --source-id <sid> --goofish-product-id <gid> [--mode spot|preorder] [--strict-image-host] [--mock]',
        'node cli.mjs status         --batch <name> [--mode spot|preorder] [--mock]',
      ],
    }, null, 2) + '\n');
    return;
  }
  const cfg = loadConfig();
  const handlers = {
    fetch: cmdFetch,
    check: cmdCheck,
    'censor-prepare': cmdCensorPrepare,
    'censor-upload': cmdCensorUpload,
    'censor-skip': cmdCensorSkip,
    'mirror-images': cmdMirrorImages,
    export: cmdExport,
    drafts: cmdDrafts,
    'link-payload': cmdLinkPayload,
    status: cmdStatus,
  };
  if (!handlers[cmd]) throw new Error(`未知子命令：${cmd}`);
  const result = await handlers[cmd](cfg, opts);
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}

main().catch(err => {
  process.stdout.write(JSON.stringify({ ok: false, error: err.message }, null, 2) + '\n');
  process.exitCode = 1;
});
