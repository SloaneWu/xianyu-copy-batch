import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { ROOT, loadConfig } from '../src/config.mjs';
import { computeSpecDigest, computeInputFingerprint } from '../src/contracts.mjs';
import { parseSourceIdsSpec } from '../src/sources/aomori.mjs';
import { loadWordLists, checkCopy } from '../src/nodes/rules.mjs';
import { writeGenResult, readReviewCsv, writeReviewCsv } from '../src/store.mjs';

const FAKE_AOMORI = join(ROOT, 'test', 'fixtures', 'fake-aomori-repo');
const SAMPLE_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);

function runCli(args, env = {}, expectFail = false) {
  try {
    const out = execFileSync(process.execPath, [join(ROOT, 'cli.mjs'), ...args], {
      cwd: ROOT,
      env: { ...process.env, AOMORI_REPO: FAKE_AOMORI, ...env },
      encoding: 'utf8',
    });
    if (expectFail) assert.fail(`预期命令失败却成功了: cli.mjs ${args.join(' ')}`);
    return JSON.parse(out);
  } catch (err) {
    if (!expectFail) throw err;
    const raw = (err.stdout || '').toString('utf8').trim();
    return raw ? JSON.parse(raw) : { ok: false, error: err.message };
  }
}

function makeCopy(role, extra = {}) {
  return {
    facts: { brand_or_ip: '山本ともみつ', official_name: `${role} 彼氏亚克力立牌`, spec: '140x200mm', official_price: '2750日元', event: '个展通贩' },
    category: { suggestion: '模玩动漫/周边/立牌', attributes: ['IP:山本ともみつ'] },
    cover_stickers: ['个展限定款', '双插槽立牌'],
    titles: [
      { intent: 'precise', text: `山本ともみつ ${role} 彼氏亚克力立牌 官方通贩日谷` },
      { intent: 'scarcity', text: `山本ともみつ个展 ${role} 彼氏立牌 期间限定通贩` },
      { intent: 'scene', text: `山本ともみつ ${role} 场景立牌 140x200大立牌收藏` },
    ],
    body: `日本官方渠道提前预定，${role}彼氏亚克力立牌多订转出。\n\n规格：140x200mm 亚克力立牌，官价2750日元，全新未拆带原包装。\n\n需要请点右下角“我想要”私聊确认排期与余量。`,
    hashtags: ['#山本ともみつ', '#日谷周边', '#亚克力立牌'],
    keywords: {
      core: ['山本ともみつ', `${role}立牌`, '彼氏亚克力立牌', '日版官谷'],
      slang: ['山本智光', '日谷预定', '个展谷子'],
      longtail: ['期间限定通贩立牌', '全新未拆亚克力立牌', '场景立牌收藏'],
    },
    uncertain_points: [],
    risk_flags: [],
    needs_censor: false,
    censor_reason: '',
    ...extra,
  };
}

test('parseSourceIdsSpec 与 fetch --source-ids 区间筛选、缺失报错及 mode 持久化', () => {
  assert.deepEqual(parseSourceIdsSpec('766-768'), ['766', '767', '768']);
  assert.deepEqual(parseSourceIdsSpec('766, 768-769, 766'), ['766', '768', '769']);
  assert.throws(() => parseSourceIdsSpec(''), /不能为空/);
  assert.throws(() => parseSourceIdsSpec('768-766'), /起点不能大于终点/);
  assert.throws(() => parseSourceIdsSpec('1-600'), /上限/);
  assert.throws(() => parseSourceIdsSpec('abc'), /格式非法/);

  const tmp = mkdtempSync(join(tmpdir(), 'xianyu-srcids-'));
  try {
    const sourcesFile = join(tmp, 'sources.json');
    writeFileSync(sourcesFile, JSON.stringify([
      { id: 5, project_id: 1, name: '' }, // 历史无关脏数据行，不得拖垮 --source-ids 766-768
      { id: 766, project_id: 40, name: 'ともち 立牌', price_jpy: 2750, image_urls: ['https://img.test/a.jpg', 'https://img.test/shared.jpg'] },
      { id: 767, project_id: 40, name: '怜王 立牌', price_jpy: 2750, image_urls: ['https://img.test/b.jpg', 'https://img.test/shared.jpg'] },
      { id: 768, project_id: 40, name: '裕二朗 立牌', price_jpy: 2750, image_urls: ['https://img.test/c.jpg', 'https://img.test/shared.jpg'] },
      { id: 769, project_id: 40, name: '熊谷 立牌', price_jpy: 2750, image_urls: ['https://img.test/d.jpg'] },
    ]), 'utf8');

    const env = { DATA_DIR: join(tmp, 'data'), FAKE_AOMORI_SOURCES: sourcesFile };
    const fetched = runCli(['fetch', '--source-ids', '766-768', '--mode', 'preorder', '--skip-enrich'], env);
    assert.equal(fetched.ok, true);
    assert.equal(fetched.batch, 'ids-766-768');
    assert.equal(fetched.sale_mode, 'preorder');
    assert.equal(fetched.count, 3);

    const meta = JSON.parse(readFileSync(join(tmp, 'data', 'ids-766-768', 'batch-meta.json'), 'utf8'));
    assert.equal(meta.sale_mode, 'preorder');

    // 请求不存在的 ID 必须明确报错，不允许静默漏单
    const missingRes = runCli(['fetch', '--source-ids', '766,999', '--skip-enrich'], env, true);
    assert.equal(missingRes.ok, false);
    assert.match(missingRes.error, /999/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Node/Python 指纹含 price_jpy 与 sale_mode 字节级一致，且预售模板与 needs_censor 规则解耦', () => {
  const cfg = loadConfig({ AOMORI_REPO: FAKE_AOMORI });
  const lists = loadWordLists(ROOT);
  const specDigest = computeSpecDigest(ROOT, cfg);

  const prod = {
    source_id: '766',
    project_id: '40',
    name: 'ともち 立牌',
    price_jpy: 2750,
    product_url: 'https://wanimaga.booth.pm/items/9227082',
    image_urls: ['https://img.test/a.jpg'],
    local_images: [],
    official_excerpt: '标题: 彼氏アクリルジオラマ',
  };

  const nodeSpot = computeInputFingerprint(prod, specDigest, null, { saleMode: 'spot' });
  const nodePreorder = computeInputFingerprint(prod, specDigest, null, { saleMode: 'preorder' });
  const nodePriceChanged = computeInputFingerprint({ ...prod, price_jpy: 3000 }, specDigest, null, { saleMode: 'preorder' });
  assert.notEqual(nodeSpot, nodePreorder);
  assert.notEqual(nodePreorder, nodePriceChanged);

  const pyCode = `
import json, pathlib
ns = {"__file__": str(pathlib.Path("workflows/generate.py").resolve())}
src = pathlib.Path("workflows/generate.py").read_text(encoding="utf-8")
exec(src.split("wf_args = args")[0], ns)
root = pathlib.Path(".").resolve()
cfg = ns["load_settings"](root, {})
sd = ns["compute_spec_digest"](root, cfg)
prod = ${JSON.stringify(prod)}
prod_float = dict(prod, price_jpy=2750.0)
print(json.dumps({
    "sd": sd,
    "spot": ns["compute_input_fingerprint"](prod, sd, None, "spot"),
    "preorder": ns["compute_input_fingerprint"](prod_float, sd, None, "preorder"),
    "brief": ns["build_product_brief"](prod, None, "preorder"),
}))
`;
  const pyOut = JSON.parse(execFileSync('python3', ['-c', pyCode], { cwd: ROOT, encoding: 'utf8' }));
  assert.equal(pyOut.sd, specDigest);
  assert.equal(pyOut.spot, nodeSpot);
  assert.equal(pyOut.preorder, nodePreorder);
  assert.match(pyOut.brief, /2750 日元/);
  assert.match(pyOut.brief, /preorder/);

  // 仅标记 needs_censor=true 而无真正禁售 risk_flags 时，文案校验 status 为 ok
  const checked = checkCopy(makeCopy('ともち', { needs_censor: true, censor_reason: '主图角色上身区域需遮挡' }), cfg, lists, { saleMode: 'preorder' });
  assert.equal(checked.violations.length, 0);
  assert.equal(checked.status, 'ok');
  assert.equal(checked.copy.needs_censor, true);

  // censor_reason 含联系方式必须拦截
  const badReason = checkCopy(makeCopy('ともち', { needs_censor: true, censor_reason: '见 https://bad.example.com' }), cfg, lists, { saleMode: 'preorder' });
  assert.ok(badReason.violations.some(v => v.code === 'CONTACT_INFO' && v.field === 'censor_reason'));
});

test('needs_censor 全闭环：未打码硬拦截、去重上传登记、草稿防回退原图、换图失效、mock 隔离与 censor-skip', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'xianyu-censor-e2e-'));
  try {
    const dataDir = join(tmp, 'data');
    const uploadLog = join(tmp, 'uploads.jsonl');
    const env = { DATA_DIR: dataDir, DEFAULT_USER_NAME: 'shop_a', FAKE_UPLOAD_LOG: uploadLog };

    const fixturePath = join(tmp, 'fixture.json');
    const src766 = { id: 766, project_id: 40, name: 'ともち 立牌', price_jpy: 2750, image_urls: ['https://img.test/02.jpg', 'https://img.test/shared.jpg'] };
    const src767 = { id: 767, project_id: 40, name: '怜王 立牌', price_jpy: 2750, image_urls: ['https://img.test/03.jpg', 'https://img.test/shared.jpg'] };
    const src768 = { id: 768, project_id: 40, name: '裕二朗 立牌', price_jpy: 2750, image_urls: ['https://img.test/04.jpg'] };
    writeFileSync(fixturePath, JSON.stringify([src766, src767, src768]), 'utf8');

    runCli(['fetch', '--batch', 'b-pre', '--fixture', fixturePath, '--mode', 'preorder', '--skip-enrich'], env);

    // 预置缓存原图并回写 products.jsonl 的 local_images（纯离线模拟 fetch 缓存）
    const prodPath = join(dataDir, 'b-pre', 'products.jsonl');
    const sharedBytes = Buffer.concat([SAMPLE_JPEG, Buffer.from('SHARED_IMG_BYTES')]);
    const cacheDirs = {
      '766': [Buffer.concat([SAMPLE_JPEG, Buffer.from('IMG_766_0')]), sharedBytes],
      '767': [Buffer.concat([SAMPLE_JPEG, Buffer.from('IMG_767_0')]), sharedBytes],
      '768': [Buffer.concat([SAMPLE_JPEG, Buffer.from('IMG_768_0')])],
    };
    const prods = readFileSync(prodPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    for (const p of prods) {
      const dir = join(dataDir, 'b-pre', 'cache', p.source_id);
      mkdirSync(dir, { recursive: true });
      p.local_images = cacheDirs[p.source_id].map((buf, idx) => {
        const f = join(dir, `img_${idx}_deadbeef.jpg`);
        writeFileSync(f, buf);
        return f;
      });
    }
    writeFileSync(prodPath, prods.map(p => JSON.stringify(p)).join('\n') + '\n', 'utf8');

    // 写入生成结果：766/767 需打码，768 误报需打码（用于验证 censor-skip）
    const genDir = join(dataDir, 'b-pre', 'gen');
    writeGenResult(genDir, {
      source_id: '766', status: 'ok', input_fingerprint: 'a'.repeat(64),
      copy: makeCopy('ともち', { needs_censor: true, censor_reason: '主图上身区域需遮挡' }),
      check: { violations: [], warnings: [] }, rounds: 1, duration_ms: 10, generator: 'real', error: null, created_at: new Date().toISOString(),
    });
    writeGenResult(genDir, {
      source_id: '767', status: 'ok', input_fingerprint: 'b'.repeat(64),
      copy: makeCopy('怜王', { needs_censor: true, censor_reason: '主图胸腹区域需遮挡' }),
      check: { violations: [], warnings: [] }, rounds: 1, duration_ms: 10, generator: 'real', error: null, created_at: new Date().toISOString(),
    });
    writeGenResult(genDir, {
      source_id: '768', status: 'ok', input_fingerprint: 'c'.repeat(64),
      copy: makeCopy('裕二朗', { needs_censor: true, censor_reason: 'AI误报测试' }),
      check: { violations: [], warnings: [] }, rounds: 1, duration_ms: 10, generator: 'real', error: null, created_at: new Date().toISOString(),
    });

    // 1. 导出预售复核表：应拼接 preorder.md 模板，而非“1月底之前回国”，且 3 件均为 pending_censor
    const exp1 = runCli(['export', '--batch', 'b-pre'], env);
    assert.equal(exp1.sale_mode, 'preorder');
    assert.equal(exp1.censor_counts.pending_censor, 3);

    const csvPath = join(dataDir, 'b-pre', 'review.csv');
    let rows = readReviewCsv(csvPath);
    assert.match(rows[0].content, /日本官方渠道提前预定/);
    assert.doesNotMatch(rows[0].content, /1月底之前回国/);
    assert.equal(rows[0].censor_status, 'pending_censor');

    // 2. 未打码强行 approve=Y 跑 drafts：必须全部被硬拦截
    for (const r of rows) {
      r.price_yuan = '188';
      r.channel_cat_id = '5001';
      r.approve = 'Y';
    }
    writeReviewCsv(csvPath, rows);
    const blocked = runCli(['drafts', '--batch', 'b-pre'], env, true);
    assert.equal(blocked.ok, false);
    assert.equal(blocked.passed_count, 0);
    assert.equal(blocked.rejected_count, 3);
    assert.match(blocked.rejected[0].errors.join(' '), /需打码/);

    // 3. 对 768 执行 censor-skip 豁免误报；对 766/767 执行 censor-prepare
    const skipped = runCli(['censor-skip', '--batch', 'b-pre', '--source-id', '768', '--reason', '仅正常立牌'], env);
    assert.equal(skipped.ok, true);

    const prep = runCli(['censor-prepare', '--batch', 'b-pre'], env);
    assert.equal(prep.prepared_count, 2);
    assert.deepEqual(prep.items.map(i => i.source_id), ['766', '767']);

    // 模拟 image-censor 输出打码图到 censored/<sid>/（766/767 第 2 张字节相同，验证去重）
    const censoredShared = Buffer.concat([SAMPLE_JPEG, Buffer.from('CENSORED_SHARED_BYTES')]);
    for (const [sid, firstBytes] of [['766', Buffer.concat([SAMPLE_JPEG, Buffer.from('CENSORED_766')])], ['767', Buffer.concat([SAMPLE_JPEG, Buffer.from('CENSORED_767')])]]) {
      const outDir = join(dataDir, 'b-pre', 'censored', sid);
      mkdirSync(outDir, { recursive: true });
      writeFileSync(join(outDir, '00.jpg'), firstBytes);
      writeFileSync(join(outDir, '01.jpg'), censoredShared);
    }

    // 4. 缺少 --reviewed 必须拒绝上传
    const noRev = runCli(['censor-upload', '--batch', 'b-pre'], env, true);
    assert.equal(noRev.ok, false);
    assert.match(noRev.error, /--reviewed/);

    // 5. 带 --reviewed 上传：共 4 文件，去重后仅实际上传 3 次；默认走 r2 屏蔽父进程 IMGBB Key
    const up = runCli(['censor-upload', '--batch', 'b-pre', '--reviewed'], { ...env, VITE_IMGBB_API_KEY: 'fake-key' });
    assert.equal(up.ok, true);
    assert.equal(up.target_host, 'r2');
    assert.equal(up.total_files, 4);
    assert.equal(up.unique_uploaded, 3);
    assert.deepEqual(up.items[0].hosts, ['r2', 'r2']);
    assert.equal(up.items[0].uploaded_urls[1], up.items[1].uploaded_urls[1]);
    assert.ok(up.items[0].uploaded_urls.every(u => u.startsWith('https://file.aomori-inc.com/images/test/')));

    // 验证 --mock 的 censor-prepare 与 censor-skip 完全物理隔离，不覆盖正式 censor_input 与 censored-images.json
    const mockPrep = runCli(['censor-prepare', '--batch', 'b-pre', '--all', '--mock'], env);
    assert.equal(mockPrep.ok, true);
    assert.ok(mockPrep.censor_input.endsWith('mock_censor_input'));
    assert.ok(existsSync(join(dataDir, 'b-pre', 'mock_censor_input', '768', '00.jpg')));
    assert.equal(existsSync(join(dataDir, 'b-pre', 'censor_input', '768')), false);

    const mockSkip = runCli(['censor-skip', '--batch', 'b-pre', '--source-id', '766', '--mock'], env);
    assert.equal(mockSkip.ok, true);
    assert.ok(existsSync(join(dataDir, 'b-pre', 'mock_censored-images.json')));

    // 整批再次执行 censor-prepare（此时 766/767 已上传，768 已豁免）：应清空正式 censor_input 残留旧目录
    const prepClean = runCli(['censor-prepare', '--batch', 'b-pre'], env);
    assert.equal(prepClean.prepared_count, 0);
    assert.equal(existsSync(join(dataDir, 'b-pre', 'censor_input', '766')), false);

    // 验证不受 image-censor 支持的 .gif 提前报错拦截
    const gifFile = join(dataDir, 'b-pre', 'cache', '768', 'img_0_deadbeef.gif');
    writeFileSync(gifFile, Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;'));
    const prodsWithGif = readFileSync(prodPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    const p768OrigImgs = [...prodsWithGif[2].local_images];
    prodsWithGif[2].local_images = [gifFile];
    writeFileSync(prodPath, prodsWithGif.map(p => JSON.stringify(p)).join('\n') + '\n', 'utf8');
    const gifErr = runCli(['censor-prepare', '--batch', 'b-pre', '--source-ids', '768'], env, true);
    assert.equal(gifErr.ok, false);
    assert.match(gifErr.error, /不受 image-censor 支持/);
    prodsWithGif[2].local_images = p768OrigImgs;
    writeFileSync(prodPath, prodsWithGif.map(p => JSON.stringify(p)).join('\n') + '\n', 'utf8');

    // 6. 重新 export：766/767 变为 censored_uploaded 并自动替换打码图 URL，旧 approve=Y 自动作废要求重审；768 为 censor_skipped
    const exp2 = runCli(['export', '--batch', 'b-pre'], env);
    assert.equal(exp2.censor_counts.censored_uploaded, 2);
    assert.equal(exp2.censor_counts.censor_skipped, 1);

    rows = readReviewCsv(csvPath);
    const r766 = rows.find(r => r.source_id === '766');
    const r768 = rows.find(r => r.source_id === '768');
    assert.equal(r766.censor_status, 'censored_uploaded');
    assert.match(r766.images, /^https:\/\/file\.aomori-inc\.com\/images\/test\//);
    assert.equal(r766.approve, '');
    assert.equal(r768.censor_status, 'censor_skipped');

    // 7. 尝试手动把 766 的 images 改回未打码原图再 approve=Y 跑 drafts：必须拦截禁止回退未打码原图
    r766.images = 'https://img.test/02.jpg';
    r766.approve = 'Y';
    writeReviewCsv(csvPath, rows);
    const revertBlocked = runCli(['drafts', '--batch', 'b-pre'], env, true);
    assert.equal(revertBlocked.ok, false);
    assert.match(revertBlocked.rejected[0].errors.join(' '), /禁止回填未打码原图/);

    // 8. 恢复打码图 URL 并批准 766/767/768：drafts 全部通过预检
    runCli(['export', '--batch', 'b-pre'], env);
    rows = readReviewCsv(csvPath);
    for (const r of rows) r.approve = 'Y';
    writeReviewCsv(csvPath, rows);
    const okDrafts = runCli(['drafts', '--batch', 'b-pre'], env);
    assert.equal(okDrafts.ok, true);
    assert.equal(okDrafts.passed_count, 3);
    const d766 = JSON.parse(readFileSync(join(dataDir, 'b-pre', 'drafts', '766.json'), 'utf8'));
    assert.ok(d766.images.every(u => u.startsWith('https://file.aomori-inc.com/images/test/')));

    // 9. 上游货源 766 换图后重新 fetch：旧打码图立即失效回落 pending_censor，且 export 清空批准
    writeFileSync(fixturePath, JSON.stringify([
      { ...src766, image_urls: ['https://img.test/02_v2.jpg', 'https://img.test/shared.jpg'] },
      src767,
      src768,
    ]), 'utf8');
    runCli(['fetch', '--batch', 'b-pre', '--fixture', fixturePath, '--skip-enrich'], env);
    const exp3 = runCli(['export', '--batch', 'b-pre'], env);
    assert.equal(exp3.censor_counts.pending_censor, 1);
    assert.equal(exp3.invalidated_approvals, 1);
    const rows3 = readReviewCsv(csvPath);
    const r766After = rows3.find(r => r.source_id === '766');
    assert.equal(r766After.censor_status, 'pending_censor');
    assert.equal(r766After.approve, '');
    assert.match(r766After.uncertain_points, /旧打码图已失效/);

    // status 也应正确汇报 sale_mode 与 censor_counts
    const st = runCli(['status', '--batch', 'b-pre'], env);
    assert.equal(st.sale_mode, 'preorder');
    assert.equal(st.censor_counts.pending_censor, 1);
    assert.equal(st.censor_counts.censored_uploaded, 1);
    assert.equal(st.censor_counts.censor_skipped, 1);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('R2 默认图床、mirror-images 通用海外图转存、pending_censor 严禁绕过、换图失效与 --strict-image-host 门禁', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'xianyu-r2-mirror-'));
  try {
    const dataDir = join(tmp, 'data');
    const uploadLog = join(tmp, 'uploads.jsonl');
    const env = {
      DATA_DIR: dataDir,
      DEFAULT_USER_NAME: 'shop_a',
      FAKE_UPLOAD_LOG: uploadLog,
      VITE_IMGBB_API_KEY: 'should-be-masked-by-r2-default',
    };

    const fixturePath = join(tmp, 'fixture.json');
    const src801 = {
      id: 801, project_id: 40, name: '海外原图A 立牌', price_jpy: 2750,
      image_urls: ['https://i.ibb.co/aaa/01.jpg', 'https://booth.pximg.net/shared/02.jpg'],
    };
    const src802 = {
      id: 802, project_id: 40, name: '海外原图B 立牌', price_jpy: 2750,
      image_urls: ['https://booth.pximg.net/bbb/01.jpg', 'https://booth.pximg.net/shared/02.jpg'],
    };
    const src803 = {
      id: 803, project_id: 40, name: '待打码C 立牌', price_jpy: 2750,
      image_urls: ['https://i.ibb.co/ccc/01.jpg'],
    };
    const src804 = {
      id: 804, project_id: 40, name: '已在R2 D 立牌', price_jpy: 2750,
      image_urls: ['https://file.aomori-inc.com/images/2026/12/already-safe.jpg'],
    };
    writeFileSync(fixturePath, JSON.stringify([src801, src802, src803, src804]), 'utf8');
    runCli(['fetch', '--batch', 'b-r2', '--fixture', fixturePath, '--mode', 'preorder', '--skip-enrich'], env);

    // 预置缓存原图（801 与 802 第 2 张字节相同，用于验证去重）
    const prodPath = join(dataDir, 'b-r2', 'products.jsonl');
    const sharedBytes = Buffer.concat([SAMPLE_JPEG, Buffer.from('MIRROR_SHARED')]);
    const cacheMap = {
      '801': [Buffer.concat([SAMPLE_JPEG, Buffer.from('MIRROR_801')]), sharedBytes],
      '802': [Buffer.concat([SAMPLE_JPEG, Buffer.from('MIRROR_802')]), sharedBytes],
      '803': [Buffer.concat([SAMPLE_JPEG, Buffer.from('MIRROR_803_NSFW')])],
      '804': [Buffer.concat([SAMPLE_JPEG, Buffer.from('MIRROR_804_SAFE')])],
    };
    const prods = readFileSync(prodPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    for (const p of prods) {
      const dir = join(dataDir, 'b-r2', 'cache', p.source_id);
      mkdirSync(dir, { recursive: true });
      p.local_images = cacheMap[p.source_id].map((buf, idx) => {
        const f = join(dir, `img_${idx}_cafebabe.jpg`);
        writeFileSync(f, buf);
        return f;
      });
    }
    writeFileSync(prodPath, prods.map(p => JSON.stringify(p)).join('\n') + '\n', 'utf8');

    // 写入生成结果：801/802/804 无需打码，803 needs_censor=true（pending_censor）
    const genDir = join(dataDir, 'b-r2', 'gen');
    for (const [sid, role, extra] of [
      ['801', '角色A', { needs_censor: false }],
      ['802', '角色B', { needs_censor: false }],
      ['803', '角色C', { needs_censor: true, censor_reason: '局部裸露需打码' }],
      ['804', '角色D', { needs_censor: false }],
    ]) {
      writeGenResult(genDir, {
        source_id: sid, status: 'ok', input_fingerprint: sid.repeat(22).slice(0, 64),
        copy: makeCopy(role, extra),
        check: { violations: [], warnings: [] }, rounds: 1, duration_ms: 10, generator: 'real', error: null, created_at: new Date().toISOString(),
      });
    }

    // 1. 导出前检查：801/802/803 均为非白名单海外域名，export 报告 unsafe_image_host_items=3 并写入预警
    const expBefore = runCli(['export', '--batch', 'b-r2'], env);
    assert.equal(expBefore.ok, true);
    assert.equal(expBefore.unsafe_image_host_items, 3);
    assert.equal(expBefore.hosted_mirrored_items, 0);

    const csvPath = join(dataDir, 'b-r2', 'review.csv');
    let rows = readReviewCsv(csvPath);
    const r801Init = rows.find(r => r.source_id === '801');
    const r804Init = rows.find(r => r.source_id === '804');
    assert.match(r801Init.uncertain_points, /含非白名单域名/);
    assert.doesNotMatch(r804Init.uncertain_points, /含非白名单域名/);

    // 2. 批准 801 与 804，在 --strict-image-host 与 REQUIRE_SAFE_IMAGE_HOST=true 下：拦截 801（海外域名），放行 804（file.aomori-inc.com）
    for (const r of rows) {
      r.price_yuan = '165';
      r.channel_cat_id = '5001';
      if (r.source_id === '801' || r.source_id === '804') r.approve = 'Y';
    }
    writeReviewCsv(csvPath, rows);

    const strictCli = runCli(['drafts', '--batch', 'b-r2', '--strict-image-host'], env, true);
    assert.equal(strictCli.ok, false);
    assert.equal(strictCli.passed_count, 1);
    assert.equal(strictCli.passed[0].source_id, '804');
    assert.equal(strictCli.rejected_count, 1);
    assert.equal(strictCli.rejected[0].source_id, '801');
    assert.match(strictCli.rejected[0].errors.join(' '), /含非白名单海外\/日站域名/);

    const strictEnv = runCli(['drafts', '--batch', 'b-r2'], { ...env, REQUIRE_SAFE_IMAGE_HOST: 'true' }, true);
    assert.equal(strictEnv.ok, false);
    assert.equal(strictEnv.rejected_count, 1);
    assert.equal(strictEnv.rejected[0].source_id, '801');

    // 默认非严格模式放行 801 但返回 warnings
    const warnDrafts = runCli(['drafts', '--batch', 'b-r2'], env);
    assert.equal(warnDrafts.ok, true);
    assert.equal(warnDrafts.passed_count, 2);
    assert.equal(warnDrafts.warnings.length, 1);
    assert.equal(warnDrafts.warnings[0].source_id, '801');

    // 3. mirror-images 严禁绕过 pending_censor（显式点名 803 报错拒绝）
    const explicitPendingErr = runCli(['mirror-images', '--batch', 'b-r2', '--source-ids', '803'], env, true);
    assert.equal(explicitPendingErr.ok, false);
    assert.match(explicitPendingErr.error, /pending_censor/);

    // 4. 整批 mirror-images：自动跳过 803（pending_censor）和 804（已安全），仅转存 801/802 共 4 张（SHA-256 去重为 3 次上传）至 R2
    const mirrored = runCli(['mirror-images', '--batch', 'b-r2'], env);
    assert.equal(mirrored.ok, true);
    assert.equal(mirrored.target_host, 'r2');
    assert.equal(mirrored.mirrored_items, 2);
    assert.equal(mirrored.total_files, 4);
    assert.equal(mirrored.unique_uploaded, 3);
    assert.deepEqual(mirrored.skipped_pending_censor, ['803']);
    assert.deepEqual(mirrored.skipped_already_safe, ['804']);
    assert.equal(mirrored.items[0].uploaded_urls[1], mirrored.items[1].uploaded_urls[1]);
    assert.ok(mirrored.items.every(it => it.hosts.every(h => h === 'r2') && it.uploaded_urls.every(u => u.startsWith('https://file.aomori-inc.com/images/test/'))));

    // --mock 物理隔离：mirror-images --mock 读取 mock_gen 写入 mock_hosted-images.json，不影响正式 hosted-images.json
    const mockGenDir = join(dataDir, 'b-r2', 'mock_gen');
    writeGenResult(mockGenDir, {
      source_id: '801', status: 'ok', input_fingerprint: '8'.repeat(64),
      copy: makeCopy('角色A', { needs_censor: false }),
      check: { violations: [], warnings: [] }, rounds: 1, duration_ms: 10, generator: 'mock', error: null, created_at: new Date().toISOString(),
    });
    const mockMirrored = runCli(['mirror-images', '--batch', 'b-r2', '--source-ids', '801', '--host', 'imgbb', '--mock'], env);
    assert.equal(mockMirrored.ok, true);
    assert.equal(mockMirrored.target_host, 'imgbb');
    assert.ok(mockMirrored.hosted_map.endsWith('mock_hosted-images.json'));
    assert.ok(existsSync(join(dataDir, 'b-r2', 'mock_hosted-images.json')));
    assert.ok(mockMirrored.items[0].uploaded_urls.every(u => u.startsWith('https://imgbb.test/censored/')));

    // 验证显式 --host imgbb 在无 IMGBB Key 环境下触发 host 校验报错（绝不静默漂移）
    const imgbbMissingKey = runCli(['mirror-images', '--batch', 'b-r2', '--source-ids', '801', '--host', 'imgbb', '--mock'], {
      DATA_DIR: dataDir,
      DEFAULT_USER_NAME: 'shop_a',
      IMGBB_API_KEY: '',
      VITE_IMGBB_API_KEY: '',
    }, true);
    assert.equal(imgbbMissingKey.ok, false);
    assert.match(imgbbMissingKey.error, /imgbb/i);

    // 5. 重新 export：801/802 自动切换为 R2 链接（旧 approve=Y 因图片变更作废），仅剩 803 为 unsafe_image_host_items
    const expAfterMirror = runCli(['export', '--batch', 'b-r2'], env);
    assert.equal(expAfterMirror.ok, true);
    assert.equal(expAfterMirror.hosted_mirrored_items, 2);
    assert.equal(expAfterMirror.unsafe_image_host_items, 1);
    assert.equal(expAfterMirror.invalidated_approvals, 1);

    rows = readReviewCsv(csvPath);
    const r801Mirrored = rows.find(r => r.source_id === '801');
    const r802Mirrored = rows.find(r => r.source_id === '802');
    assert.match(r801Mirrored.images, /^https:\/\/file\.aomori-inc\.com\/images\/test\//);
    assert.match(r802Mirrored.images, /^https:\/\/file\.aomori-inc\.com\/images\/test\//);
    assert.equal(r801Mirrored.approve, '');

    // 重新批准 801/802/804 后 --strict-image-host 全部放行且 0 预警
    for (const r of rows) {
      if (r.source_id !== '803') r.approve = 'Y';
    }
    writeReviewCsv(csvPath, rows);
    const strictPass = runCli(['drafts', '--batch', 'b-r2', '--strict-image-host'], env);
    assert.equal(strictPass.ok, true);
    assert.equal(strictPass.passed_count, 3);
    assert.equal(strictPass.warnings.length, 0);
    const d801 = JSON.parse(readFileSync(join(dataDir, 'b-r2', 'drafts', '801.json'), 'utf8'));
    assert.ok(d801.images.every(u => u.startsWith('https://file.aomori-inc.com/images/test/')));

    // 6. 上游货源 801 换图后重新 fetch：hosted-images.json 旧映射自动失效并触发 export 清空批准
    writeFileSync(fixturePath, JSON.stringify([
      { ...src801, image_urls: ['https://i.ibb.co/aaa/01_v2.jpg', 'https://booth.pximg.net/shared/02.jpg'] },
      src802,
      src803,
      src804,
    ]), 'utf8');
    runCli(['fetch', '--batch', 'b-r2', '--fixture', fixturePath, '--skip-enrich'], env);
    const expStale = runCli(['export', '--batch', 'b-r2'], env);
    assert.equal(expStale.hosted_mirrored_items, 1);
    assert.equal(expStale.unsafe_image_host_items, 2);
    assert.equal(expStale.invalidated_approvals, 1);

    const rowsStale = readReviewCsv(csvPath);
    const r801Stale = rowsStale.find(r => r.source_id === '801');
    assert.equal(r801Stale.approve, '');
    assert.match(r801Stale.images, /^https:\/\/i\.ibb\.co\/aaa\/01_v2\.jpg/);
    assert.match(r801Stale.uncertain_points, /旧 R2 转存图已失效/);

    // 7. 显式 --host imgbb 对 censor-upload 同样有效（补回上一步 --skip-enrich 重置的本地离线缓存路径）
    const prodsAfterRefetch = readFileSync(prodPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    const p803 = prodsAfterRefetch.find(p => p.source_id === '803');
    p803.local_images = [join(dataDir, 'b-r2', 'cache', '803', 'img_0_cafebabe.jpg')];
    writeFileSync(prodPath, prodsAfterRefetch.map(p => JSON.stringify(p)).join('\n') + '\n', 'utf8');

    runCli(['censor-prepare', '--batch', 'b-r2'], env);
    const c803Dir = join(dataDir, 'b-r2', 'censored', '803');
    mkdirSync(c803Dir, { recursive: true });
    writeFileSync(join(c803Dir, '00.jpg'), Buffer.concat([SAMPLE_JPEG, Buffer.from('CENSORED_803')]));
    const upImgbb = runCli(['censor-upload', '--batch', 'b-r2', '--reviewed', '--host', 'imgbb'], env);
    assert.equal(upImgbb.ok, true);
    assert.equal(upImgbb.target_host, 'imgbb');
    assert.deepEqual(upImgbb.items[0].hosts, ['imgbb']);
    assert.ok(upImgbb.items[0].uploaded_urls[0].startsWith('https://imgbb.test/censored/'));

    // 8. 尚未运行 generate.py（gen 缺失）的货源不得被 mirror-images 误传公网 R2；REQUIRE_SAFE_IMAGE_HOST=true 且白名单为空时配置直接报错
    rmSync(join(genDir, '801.json'), { force: true });
    const unscreenedSkip = runCli(['mirror-images', '--batch', 'b-r2'], env);
    assert.equal(unscreenedSkip.ok, true);
    assert.deepEqual(unscreenedSkip.skipped_pending_gen, ['801']);
    const unscreenedErr = runCli(['mirror-images', '--batch', 'b-r2', '--source-ids', '801'], env, true);
    assert.equal(unscreenedErr.ok, false);
    assert.match(unscreenedErr.error, /尚未完成有效 AI 生成筛查/);

    assert.throws(
      () => loadConfig({ AOMORI_REPO: FAKE_AOMORI, REQUIRE_SAFE_IMAGE_HOST: 'true', SAFE_IMAGE_HOSTS: '' }),
      /SAFE_IMAGE_HOSTS 不能为空/
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
