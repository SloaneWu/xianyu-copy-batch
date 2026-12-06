import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { ROOT, loadConfig, assertSafeId, safeChildPath } from '../src/config.mjs';
import { computeSpecDigest, computeInputFingerprint } from '../src/contracts.mjs';
import { extractHtmlExcerpt, isForbiddenIp, assertSafeUrl, safeFetchBytes, enrichProduct } from '../src/nodes/enrich.mjs';
import { toCsv, parseCsv, writeGenResult, readReviewCsv, writeReviewCsv } from '../src/store.mjs';

const FAKE_AOMORI = join(ROOT, 'test', 'fixtures', 'fake-aomori-repo');

function runCli(args, env = {}) {
  const out = execFileSync(process.execPath, [join(ROOT, 'cli.mjs'), ...args], {
    cwd: ROOT,
    env: { ...process.env, AOMORI_REPO: FAKE_AOMORI, ...env },
    encoding: 'utf8',
  });
  return JSON.parse(out);
}

function makeCopy(role, extra = {}) {
  return {
    facts: { brand_or_ip: '碧蓝档案', official_name: `${role} 亚克力立牌`, spec: '约15cm', official_price: '1650日元', event: 'C105' },
    category: { suggestion: '模玩动漫/周边/立牌', attributes: ['IP:碧蓝档案'] },
    cover_stickers: ['C105场贩', '日版正版'],
    titles: [
      { intent: 'precise', text: `碧蓝档案${role}亚克力立牌 全新未拆日版官谷周边` },
      { intent: 'scarcity', text: `碧蓝档案C105限定${role}立牌 全新未拆场贩谷子` },
      { intent: 'scene', text: `碧蓝档案${role}桌面摆件立牌 全新正版收藏周边` },
    ],
    body: `C105带回的${role}正版立牌，成色[待填：全新未拆]。\n\n支持拍细节图，需要请点右下角“我想要”私聊确认。`,
    hashtags: ['#碧蓝档案', '#日谷', '#亚克力立牌'],
    keywords: {
      core: ['碧蓝档案', '蔚蓝档案', `${role}立牌`, '亚克力立牌'],
      slang: ['BA谷子', '日版官周', '场贩周边'],
      longtail: ['C105会场限定', '全新未拆立牌', '桌面摆件周边'],
    },
    uncertain_points: [],
    risk_flags: [],
    ...extra,
  };
}

test('extractHtmlExcerpt 与 RFC4180 CSV 多行往返', () => {
  const html = `<!doctype html><html><head><title>C105 新刊セット - サークルA</title>
    <meta name="description" content="会場限定アクリルスタンド付き"><script>var secret=12345678;</script></head>
    <body><nav>menu</nav><main><p>B5 36P フルカラーイラスト本 &amp; 特典ポストカード</p></main></body></html>`;
  const excerpt = extractHtmlExcerpt(new TextEncoder().encode(html), 'text/html; charset=utf-8', 500);
  assert.ok(excerpt.includes('标题: C105 新刊セット - サークルA'));
  assert.ok(!excerpt.includes('secret'));

  const headers = ['id', 'content', 'note'];
  const rows = [{ id: '1', content: '第一行\n第二行, 含逗号与"双引号"', note: 'ok' }];
  assert.deepEqual(parseCsv(toCsv(headers, rows)), rows);
});

test('目录边界校验与 Node/Python 输入指纹算法完全一致', () => {
  for (const bad of ['', '.', '..', '../etc', 'a/b', 'a\\b', '.hidden']) {
    assert.throws(() => assertSafeId(bad, 'batch'));
    assert.throws(() => safeChildPath('/tmp', bad));
  }
  assert.equal(assertSafeId('project-48_v2'), 'project-48_v2');

  const cfg = loadConfig({ AOMORI_REPO: FAKE_AOMORI });
  const specDigest = computeSpecDigest(ROOT, cfg);
  const sampleProd = {
    source_id: '101',
    project_id: '12',
    name: 'C105 碧蓝档案 早濑优香 亚克力立牌',
    product_url: 'https://booth.example.com/items/101',
    image_urls: ['https://img.example.com/101.jpg'],
    local_images: [],
    official_excerpt: '标题: 優香アクリルスタンド\n正文: 15cm',
  };
  const nodeFp = computeInputFingerprint(sampleProd, specDigest);

  const pyCode = `
import json, pathlib
ns = {"__file__": str(pathlib.Path("workflows/generate.py").resolve())}
src = pathlib.Path("workflows/generate.py").read_text(encoding="utf-8")
prefix = src.split("wf_args = args")[0]
exec(prefix, ns)
for bad in ["", ".", "..", "../etc", "a/b"]:
    try:
        ns["assert_safe_id"](bad)
        raise AssertionError("should fail: " + bad)
    except ValueError:
        pass
root = pathlib.Path(".").resolve()
cfg = ns["load_settings"](root, {})
sd = ns["compute_spec_digest"](root, cfg)
fp = ns["compute_input_fingerprint"](${JSON.stringify(sampleProd)}, sd)
print(json.dumps({"sd": sd, "fp": fp}))
`;
  const pyOut = JSON.parse(execFileSync('python3', ['-c', pyCode], { cwd: ROOT, encoding: 'utf8' }));
  assert.equal(pyOut.sd, specDigest);
  assert.equal(pyOut.fp, nodeFp);
});

test('SSRF 公网校验、重定向拦截、流式字节上限与换链接缓存自动更新', async () => {
  assert.equal(isForbiddenIp('127.0.0.1'), true);
  assert.equal(isForbiddenIp('169.254.169.254'), true);
  assert.equal(isForbiddenIp('192.168.1.5'), true);
  assert.equal(isForbiddenIp('::1'), true);
  assert.equal(isForbiddenIp('::ffff:127.0.0.1'), true);
  assert.equal(isForbiddenIp('93.184.216.34'), false);

  const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
  await assert.rejects(() => assertSafeUrl('http://localhost:8080/a', publicLookup), /本地或内网/);
  await assert.rejects(() => assertSafeUrl('http://169.254.169.254/latest/meta-data', publicLookup), /内网或保留 IP/);
  await assert.rejects(
    () => assertSafeUrl('https://evil.example.com/a', async () => [{ address: '10.0.0.8', family: 4 }]),
    /受限地址/
  );

  // 公网 URL 跳转到环回地址必须被拦截
  const redirectToLocalFetch = async url => new Response(null, {
    status: 302,
    headers: { location: url.includes('step1') ? 'http://127.0.0.1:9000/secret' : '' },
  });
  await assert.rejects(
    () => safeFetchBytes('https://shop.example.com/step1', { maxBytes: 1024, timeoutMs: 3000, fetchFn: redirectToLocalFetch, lookupFn: publicLookup }),
    /内网或保留 IP/
  );

  // 无 Content-Length 的超限图片流读取到上限立即中断报错；网页流则截断返回前 N 字节
  const makeBigStream = chunks => new ReadableStream({
    pull(ctrl) {
      if (!chunks.length) return ctrl.close();
      ctrl.enqueue(chunks.shift());
    },
  });
  await assert.rejects(
    () => safeFetchBytes('https://img.example.com/huge.jpg', {
      maxBytes: 10, timeoutMs: 3000, truncate: false, lookupFn: publicLookup,
      fetchFn: async () => new Response(makeBigStream([Buffer.alloc(8, 1), Buffer.alloc(8, 2)]), { status: 200 }),
    }),
    /超过字节上限/
  );
  const htmlTrunc = await safeFetchBytes('https://shop.example.com/page', {
    maxBytes: 12, timeoutMs: 3000, truncate: true, lookupFn: publicLookup,
    fetchFn: async () => new Response(makeBigStream([Buffer.from('<html><title>ABCDEFG'), Buffer.from('HIJKLMN</title>')]), { status: 200 }),
  });
  assert.equal(htmlTrunc.buffer.length, 12);

  // 更换图片与官网链接后必须抓取新缓存并清理旧缓存文件
  const tempCache = mkdtempSync(join(tmpdir(), 'xianyu-cache-test-'));
  try {
    const cfg = loadConfig({ AOMORI_REPO: FAKE_AOMORI });
    let fetchCalls = 0;
    const fakeFetch = async url => {
      fetchCalls++;
      if (url.endsWith('.png')) return new Response(Buffer.from(`PNG:${url}`), { status: 200, headers: { 'content-type': 'image/png' } });
      return new Response(`<html><title>Page ${url}</title><body>Spec ${url}</body></html>`, { status: 200, headers: { 'content-type': 'text/html' } });
    };
    const netOpts = { fetchFn: fakeFetch, lookupFn: publicLookup };

    const p1 = await enrichProduct({
      source_id: '55', project_id: '1', name: '商品A', price_jpy: 1000,
      product_url: 'https://shop.example.com/v1', image_urls: ['https://img.example.com/v1.png'],
    }, tempCache, cfg, netOpts);
    assert.equal(fetchCalls, 2);
    assert.ok(p1.official_excerpt.includes('v1'));
    assert.equal(readFileSync(p1.local_images[0], 'utf8'), 'PNG:https://img.example.com/v1.png');

    // URL 未变时直接命中缓存（0 次网络请求）
    await enrichProduct({
      source_id: '55', project_id: '1', name: '商品A', price_jpy: 1000,
      product_url: 'https://shop.example.com/v1', image_urls: ['https://img.example.com/v1.png'],
    }, tempCache, cfg, netOpts);
    assert.equal(fetchCalls, 2);

    // 换图+换链接后必须重新请求，且旧缓存文件被自动清理
    const p2 = await enrichProduct({
      source_id: '55', project_id: '1', name: '商品A', price_jpy: 1000,
      product_url: 'https://shop.example.com/v2', image_urls: ['https://img.example.com/v2.png'],
    }, tempCache, cfg, netOpts);
    assert.equal(fetchCalls, 4);
    assert.ok(p2.official_excerpt.includes('v2'));
    assert.equal(readFileSync(p2.local_images[0], 'utf8'), 'PNG:https://img.example.com/v2.png');
    assert.equal(readdirSync(join(tempCache, '55')).length, 2);
  } finally {
    rmSync(tempCache, { recursive: true, force: true });
  }
});

test('100 条货源独立全量流程 + 单件损坏隔离 + link-payload 预检', () => {
  const tempData = mkdtempSync(join(tmpdir(), 'xianyu-100-test-'));
  try {
    const fixtureFile = join(tempData, 'sources-100.json');
    const items = Array.from({ length: 100 }, (_, idx) => ({
      id: idx + 1,
      project_id: 9,
      name: `C105 碧蓝档案 角色${idx + 1} 亚克力立牌`,
      price_jpy: 1650,
      product_url: `https://booth.example.com/items/${idx + 1}`,
      image_urls: [`https://img.example.com/${idx + 1}_a.jpg`, `https://img.example.com/${idx + 1}_b.jpg`],
    }));
    writeFileSync(fixtureFile, JSON.stringify(items), 'utf8');

    const env = { DATA_DIR: tempData };
    const fetched = runCli(['fetch', '--batch', 'b100', '--fixture', fixtureFile, '--skip-enrich'], env);
    assert.equal(fetched.count, 100);

    const genDir = join(tempData, 'b100', 'gen');
    for (let i = 1; i <= 99; i++) {
      writeGenResult(genDir, {
        source_id: String(i),
        status: i === 99 ? 'needs_review' : 'ok',
        input_fingerprint: 'a'.repeat(64),
        copy: makeCopy(`角色${i}`, i === 99 ? { risk_flags: ['需核实预售'] } : {}),
        check: { violations: [], warnings: [] },
        rounds: 1, duration_ms: 20, generator: 'test-gen', error: null, created_at: new Date().toISOString(),
      });
    }
    // 第 100 条故意写入损坏缺字段 JSON，验证不会阻断整批 export
    writeFileSync(join(genDir, '100.json'), '{"source_id":"100","status":"needs_review","copy":{"broken":1}}', 'utf8');

    const exp = runCli(['export', '--batch', 'b100'], env);
    assert.equal(exp.counts.total, 100);
    assert.equal(exp.counts.ok, 98);
    assert.equal(exp.counts.needs_review, 1);
    assert.equal(exp.counts.failed, 1);

    const csvPath = join(tempData, 'b100', 'review.csv');
    const rows = readReviewCsv(csvPath);
    assert.equal(rows.length, 100);
    assert.equal(rows[99].status, 'failed');
    assert.ok(rows[99].risk_flags.includes('生成结果损坏已隔离'));

    rows[0].content = rows[0].content.replace('[待填：全新未拆]', '全新未拆');
    rows[0].user_name = 'demo_shop';
    rows[0].channel_cat_id = '50023914';
    rows[0].price_yuan = '79.9';
    rows[0].express_fee_yuan = '0';
    rows[0].stock = '2';
    rows[0].approve = 'Y';
    writeReviewCsv(csvPath, rows);

    const dr = runCli(['drafts', '--batch', 'b100'], env);
    assert.equal(dr.passed_count, 1);
    assert.equal(existsSync(join(tempData, 'b100', 'drafts', '1.link-template.json')), true);
    assert.equal(existsSync(join(tempData, 'b100', 'drafts', '1.link.json')), false);

    // 填入闲鱼创建返回的 product_id 后产出正式绑定文件并通过 goofish.link 预检
    const lp = runCli(['link-payload', '--batch', 'b100', '--source-id', '1', '--goofish-product-id', '77889900'], env);
    assert.equal(lp.ok, true);
    assert.deepEqual(lp.payload, { project_id: '9', goofish_product_id: '77889900', source_ids: ['1'] });
  } finally {
    rmSync(tempData, { recursive: true, force: true });
  }
});

test('跨轮次一致性回归：撤批清旧草稿、换图/新标题清批准、缩批移出拦截与恢复保留人工成果', () => {
  const tempData = mkdtempSync(join(tmpdir(), 'xianyu-rounds-test-'));
  try {
    const env = { DATA_DIR: tempData };
    const fixtureFile = join(tempData, 'sources.json');
    const baseSources = () => [
      { id: 1, project_id: 9, name: '优香立牌', price_jpy: 1500, image_urls: ['https://img.example.com/1_v1.jpg'] },
      { id: 2, project_id: 9, name: '诺亚立牌', price_jpy: 1500, image_urls: ['https://img.example.com/2_v1.jpg'] },
      { id: 3, project_id: 9, name: '小雪立牌', price_jpy: 1500, image_urls: ['https://img.example.com/3_v1.jpg'] },
    ];
    writeFileSync(fixtureFile, JSON.stringify(baseSources()), 'utf8');
    runCli(['fetch', '--batch', 'rounds', '--fixture', fixtureFile, '--skip-enrich'], env);

    const genDir = join(tempData, 'rounds', 'gen');
    for (const [sid, role] of [['1', '优香'], ['2', '诺亚'], ['3', '小雪']]) {
      writeGenResult(genDir, {
        source_id: sid, status: 'ok', input_fingerprint: 'b'.repeat(64), copy: makeCopy(role),
        check: { violations: [], warnings: [] }, rounds: 1, duration_ms: 10, generator: 'real-agent', error: null, created_at: new Date().toISOString(),
      });
    }
    runCli(['export', '--batch', 'rounds'], env);

    // 1. 批准 #1 与 #3；#2 手改正文与价格但暂不批准
    const csvPath = join(tempData, 'rounds', 'review.csv');
    let rows = readReviewCsv(csvPath);
    for (const idx of [0, 2]) {
      rows[idx].content = rows[idx].content.replace('[待填：全新未拆]', '全新未拆');
      rows[idx].user_name = 'shop_a';
      rows[idx].channel_cat_id = '50023914';
      rows[idx].price_yuan = '88';
      rows[idx].express_fee_yuan = '0';
      rows[idx].stock = '1';
      rows[idx].approve = 'Y';
    }
    rows[1].content = '这是人工手改但尚未打钩批准的正文，无待填占位';
    rows[1].price_yuan = '66';
    writeReviewCsv(csvPath, rows);

    assert.equal(runCli(['drafts', '--batch', 'rounds'], env).passed_count, 2);
    assert.equal(runCli(['status', '--batch', 'rounds'], env).draft_files, 2);

    // 2. 用 --limit 1 缩小批次（#2、#3 移出当前批次）：若直接用旧 CSV 跑 drafts，已移出的 #3 必须被拒且清掉旧草稿
    runCli(['fetch', '--batch', 'rounds', '--fixture', fixtureFile, '--limit', '1', '--skip-enrich'], env);
    let shrinkDrafts;
    try { runCli(['drafts', '--batch', 'rounds'], env); assert.fail('移出货源应报错'); }
    catch (e) { shrinkDrafts = JSON.parse(e.stdout); }
    assert.equal(shrinkDrafts.passed_count, 1);
    assert.equal(shrinkDrafts.rejected_count, 1);
    assert.ok(shrinkDrafts.rejected[0].errors[0].includes('不在当前批次'));
    assert.equal(existsSync(join(tempData, 'rounds', 'drafts', '3.json')), false);

    // 缩批状态下运行 export（CSV 只剩 #1），随后恢复全量 3 条再 export：#2 的未批准手改正文与 #3 的批准记录必须完整找回
    runCli(['export', '--batch', 'rounds'], env);
    assert.equal(readReviewCsv(csvPath).length, 1);

    runCli(['fetch', '--batch', 'rounds', '--fixture', fixtureFile, '--skip-enrich'], env);
    runCli(['export', '--batch', 'rounds'], env);
    rows = readReviewCsv(csvPath);
    assert.equal(rows.length, 3);
    assert.equal(rows[1].content, '这是人工手改但尚未打钩批准的正文，无待填占位');
    assert.equal(rows[1].price_yuan, '66');
    assert.equal(rows[2].approve, 'Y');
    assert.equal(rows[2].price_yuan, '88');

    // 3. 货源 #1 更换图片后重新 fetch：未 export 直接跑 drafts 必须被拒；跑 export 必须自动清空 #1 的 approve=Y
    const updatedSources = baseSources();
    updatedSources[0].image_urls = ['https://img.example.com/1_v2_new.jpg'];
    writeFileSync(fixtureFile, JSON.stringify(updatedSources), 'utf8');
    runCli(['fetch', '--batch', 'rounds', '--fixture', fixtureFile, '--skip-enrich'], env);

    let staleImgDrafts;
    try { runCli(['drafts', '--batch', 'rounds'], env); assert.fail('换图未重审应被拦截'); }
    catch (e) { staleImgDrafts = JSON.parse(e.stdout); }
    assert.equal(staleImgDrafts.rejected_count, 1);
    assert.equal(existsSync(join(tempData, 'rounds', 'drafts', '1.json')), false);

    const expAfterImg = runCli(['export', '--batch', 'rounds'], env);
    assert.equal(expAfterImg.invalidated_approvals, 1);
    rows = readReviewCsv(csvPath);
    assert.equal(rows[0].approve, '');
    assert.equal(rows[0].status, 'needs_review');
    assert.equal(rows[0].price_yuan, '88'); // 价格保留不白填

    // 4. #3 留空 chosen_title 时若重新生成改变了 title_1，export 必须自动清空 #3 的旧批准
    const newCopy3 = makeCopy('小雪限定版');
    writeGenResult(genDir, {
      source_id: '3', status: 'ok', input_fingerprint: 'c'.repeat(64), copy: newCopy3,
      check: { violations: [], warnings: [] }, rounds: 1, duration_ms: 10, generator: 'real-agent', error: null, created_at: new Date().toISOString(),
    });
    const expAfterTitle = runCli(['export', '--batch', 'rounds'], env);
    assert.equal(expAfterTitle.invalidated_approvals, 1);
    rows = readReviewCsv(csvPath);
    assert.equal(rows[2].approve, '');

    // 5. 全部撤批（0 条 approve=Y）重跑 drafts：drafts/ 目录必须被清空为 0 个文件
    const zeroDrafts = runCli(['drafts', '--batch', 'rounds'], env);
    assert.equal(zeroDrafts.passed_count, 0);
    assert.equal(runCli(['status', '--batch', 'rounds'], env).draft_files, 0);
    assert.deepEqual(readdirSync(join(tempData, 'rounds', 'drafts')), []);
  } finally {
    rmSync(tempData, { recursive: true, force: true });
  }
});
