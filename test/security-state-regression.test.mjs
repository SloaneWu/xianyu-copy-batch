import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, symlinkSync, existsSync, readdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { ROOT, loadConfig, safeChildPath } from '../src/config.mjs';
import {
  computeSpecDigest, computeInputFingerprint, normalizeSeoCopy, toProductInput, parseJsonSafeInts,
} from '../src/contracts.mjs';
import {
  isForbiddenIp, assertSafeUrl, resolveSafeTarget, safeFetchBytes, extractHtmlExcerpt, enrichProduct,
} from '../src/nodes/enrich.mjs';
import { loadWordLists, findBanned, findContacts, checkTitle, checkCopy, checkListing } from '../src/nodes/rules.mjs';
import { parseMoney, buildDraft, buildLinkPayload } from '../src/nodes/assemble.mjs';
import { runAomoriCli } from '../src/sources/aomori.mjs';
import {
  parseCsv, writeReviewCsv, readReviewCsv, writeGenResult, sanitizeFormulaCell, unsanitizeFormulaCell,
} from '../src/store.mjs';

const FAKE_AOMORI = join(ROOT, 'test', 'fixtures', 'fake-aomori-repo');

function runCli(args, env = {}, input = undefined) {
  const res = spawnSync(process.execPath, [join(ROOT, 'cli.mjs'), ...args], {
    cwd: ROOT,
    env: { ...process.env, AOMORI_REPO: FAKE_AOMORI, ...env },
    input,
    encoding: 'utf8',
  });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, json: res.stdout ? JSON.parse(res.stdout) : null };
}

function makeValidCopy(role = '优香', extra = {}) {
  return {
    facts: { brand_or_ip: '碧蓝档案', official_name: `${role} 亚克力立牌`, spec: '约15cm', official_price: '1650日元', event: 'C105' },
    category: { suggestion: '模玩动漫/周边/立牌', attributes: ['IP:碧蓝档案'] },
    cover_stickers: ['C105场贩', '日版正版'],
    titles: [
      { intent: 'precise', text: `碧蓝档案${role}亚克力立牌 全新未拆日版官谷周边` },
      { intent: 'scarcity', text: `碧蓝档案C105限定${role}立牌 全新未拆场贩谷子` },
      { intent: 'scene', text: `碧蓝档案${role}桌面摆件立牌 全新正版收藏周边` },
    ],
    body: `C105带回的${role}正版立牌，成色全新未拆。\n\n支持拍细节图，需要请点右下角“我想要”私聊确认。`,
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

test('SSRF IPv6 全格式规范化、FQDN 尾点拦截与 DNS 重绑定单次解析固定', async () => {
  const forbiddenIps = [
    '0.0.0.0', '10.0.0.1', '100.64.0.1', '127.0.0.1', '169.254.169.254', '192.88.99.1',
    '::', '::1', '0:0:0:0:0:0:0:1', '0:0:0:0:0:0:0:0', '0:0:0:0:0:ffff:127.0.0.1',
    '::127.0.0.1', '::7f00:1', '::ffff:0:127.0.0.1',
    '64:ff9b::127.0.0.1', '64:ff9b::169.254.169.254', '64:ff9b:1::1',
    '2002:7f00:1::1', '2002:a9fe:a9fe::1',
    '2001:0000:4136:e378:8000:63bf:3fff:fdd2', '2001:2::1', '2001:db8::1', '2001:0db8:0:0:0:0:0:1',
    '100::1', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'fec0::1', 'ff02::1',
    '2606:2800:220:1:248:1893:25c8:1946%en0',
  ];
  for (const ip of forbiddenIps) {
    assert.equal(isForbiddenIp(ip), true, `应当拦截受限 IP: ${ip}`);
  }
  for (const pub of ['93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946', '64:ff9b::93.184.216.34', '2002:5db8:d822::1']) {
    assert.equal(isForbiddenIp(pub), false, `应当放行公网 IP: ${pub}`);
  }

  const pubLookup = async () => [{ address: '93.184.216.34', family: 4 }];
  for (const badUrl of [
    'http://localhost.:8080/a',
    'http://sub.localhost./a',
    'http://api.local./a',
    'http://svc.internal./a',
    'http://127.0.0.1./a',
    'https://user:pass@shop.example.com/a',
    'file:///etc/passwd',
  ]) {
    await assert.rejects(() => assertSafeUrl(badUrl, pubLookup));
  }

  // 验证防 DNS 重绑定：默认请求路径仅调用一次 lookupFn，不会二次解析到 127.0.0.1
  let lookupCalls = 0;
  const rebindingLookup = async () => {
    lookupCalls++;
    return lookupCalls === 1
      ? [{ address: '93.184.216.34', family: 4 }]
      : [{ address: '127.0.0.1', family: 4 }];
  };
  const resolved = await resolveSafeTarget('http://rebind.example.com/item', rebindingLookup);
  assert.equal(lookupCalls, 1);
  assert.deepEqual(resolved.records, [{ address: '93.184.216.34', family: 4 }]);

  lookupCalls = 0;
  await assert.rejects(
    () => safeFetchBytes('http://rebind.example.com:81/item', { maxBytes: 1024, timeoutMs: 150, lookupFn: rebindingLookup }),
    err => {
      // 无论因离线网络禁止还是连接超时失败，lookupFn 只允许执行 1 次，绝不触发第二次 DNS 解析
      assert.equal(lookupCalls, 1);
      assert.notEqual(err?.address, '127.0.0.1');
      return true;
    }
  );
});

test('符号链接越界阻断、悬空软链自愈、非图片 MIME 拦截与 HTML 摘要孤立代理项防护', async () => {
  const rootTmp = mkdtempSync(join(tmpdir(), 'xianyu-symlink-test-'));
  try {
    const outsideDir = join(rootTmp, 'outside');
    const cacheDir = join(rootTmp, 'cache');
    mkdirSync(outsideDir, { recursive: true });
    mkdirSync(cacheDir, { recursive: true });
    const victimFile = join(outsideDir, 'victim.txt');
    writeFileSync(victimFile, 'DO_NOT_DELETE_OR_READ', 'utf8');

    // 1. cache/<sid> 指向外部目录的符号链接必须被拒绝，且外部文件完好无损
    symlinkSync(outsideDir, join(cacheDir, '55'));
    const cfg = loadConfig({ AOMORI_REPO: FAKE_AOMORI, DATA_DIR: join(rootTmp, 'data') });
    const pubLookup = async () => [{ address: '93.184.216.34', family: 4 }];
    await assert.rejects(
      () => enrichProduct({
        source_id: '55', project_id: '1', name: '商品', price_jpy: 100,
        product_url: null, image_urls: ['https://img.example.com/1.png'],
      }, cacheDir, cfg, {
        lookupFn: pubLookup,
        fetchFn: async () => new Response(Buffer.from('PNGDATA'), { status: 200, headers: { 'content-type': 'image/png' } }),
      }),
      /符号链接/
    );
    assert.equal(existsSync(victimFile), true);
    assert.equal(readFileSync(victimFile, 'utf8'), 'DO_NOT_DELETE_OR_READ');

    // 2. 真实目录内的悬空软链不触发 ENOENT 崩溃，且非图片 MIME (text/html, image/svg+xml) 被拦截
    const item66 = join(cacheDir, '66');
    mkdirSync(item66, { recursive: true });
    symlinkSync(join(rootTmp, 'nonexistent-target'), join(item66, 'img_0_deadbeefdeadbeef.png'));

    const htmlImgRes = await enrichProduct({
      source_id: '66', project_id: '1', name: '商品66', price_jpy: 100,
      product_url: null, image_urls: ['https://img.example.com/not-img.jpg', 'https://img.example.com/bad.svg'],
    }, cacheDir, cfg, {
      lookupFn: pubLookup,
      fetchFn: async url => url.endsWith('.svg')
        ? new Response('<svg></svg>', { status: 200, headers: { 'content-type': 'image/svg+xml' } })
        : new Response('<html>404</html>', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }),
    });
    assert.equal(htmlImgRes.local_images.length, 0);
    assert.equal(htmlImgRes.enrich_errors.length, 2);
    assert.equal(readdirSync(item66).length, 0); // 悬空软链已被安全清理

    // 3. extractHtmlExcerpt：引号 charset、SVG title 干扰、单双引号嵌套、数字实体与 Emoji 截断无孤立代理项
    const trickyHtml = `<!doctype html><html><head>
      <meta http-equiv="Content-Type" content='text/html; charset="utf-8"'>
      <!-- <title>Commented Title</title> -->
      <meta name="description" content="优香's 限定セット &#12304;特典&#12305; &apos;OK&apos;">
      <title>真正的商品标题</title>
    </head><body><svg><title>SVG Icon</title></svg><p>正文🎉🎉🎉🎉🎉</p></body></html>`;
    const ex = extractHtmlExcerpt(new TextEncoder().encode(trickyHtml), '', 49);
    assert.ok(ex.startsWith('标题: 真正的商品标题\n简介: 优香\'s 限定セット 【特典】 \'OK\''));
    assert.equal(ex.isWellFormed(), true);

    // 4. Node 与 Python 对含孤立代理项、目录路径、外部路径的 local_images 计算出完全一致的指纹
    const specDigest = computeSpecDigest(ROOT, cfg);
    const weirdProd = {
      source_id: '77',
      project_id: '1',
      name: '测试\uD83C品名',
      product_url: 'https://shop.example.com/77',
      image_urls: [],
      local_images: [outsideDir, victimFile, join(cacheDir, '55', 'victim.txt')],
      official_excerpt: '截断代理项\uD83C测试',
    };
    const nodeFp = computeInputFingerprint(weirdProd, specDigest, cacheDir);
    const pyCheck = `
import json, pathlib
ns = {"__file__": str(pathlib.Path("workflows/generate.py").resolve())}
src = pathlib.Path("workflows/generate.py").read_text(encoding="utf-8")
exec(src.split("wf_args = args")[0], ns)
root = pathlib.Path(".").resolve()
cfg = ns["load_settings"](root, {})
sd = ns["compute_spec_digest"](root, cfg)
prod = json.loads(${JSON.stringify(JSON.stringify(weirdProd))})
fp = ns["compute_input_fingerprint"](prod, sd, ${JSON.stringify(cacheDir)})
brief = ns["build_product_brief"](prod, ${JSON.stringify(cacheDir)})
print(json.dumps({"sd": sd, "fp": fp, "leaked": "victim.txt" in brief}))
`;
    const pyOut = JSON.parse(execFileSync('python3', ['-c', pyCheck], { cwd: ROOT, encoding: 'utf8' }));
    assert.equal(pyOut.sd, specDigest);
    assert.equal(pyOut.fp, nodeFp);
    assert.equal(pyOut.leaked, false);
  } finally {
    rmSync(rootTmp, { recursive: true, force: true });
  }
});

test('CSV 公式注入无损双向防护、表头损坏保护、Excel 全逗号空行跳过与错位双引号拦截', () => {
  for (const sample of ['=1+1', '+SUM(A1:A2)', '- 规格：15cm', '@cmd', '\t=evil', '\r=evil', "'=literal", "''-double", '普通文本', "'普通单引号"]) {
    const escaped = sanitizeFormulaCell(sample);
    assert.equal(/^[=+\-@]|^[\t\r]/.test(escaped), false, `写盘单元格不得以公式触发符开头: ${escaped}`);
    assert.equal(unsanitizeFormulaCell(escaped), sample, `往返必须无损还原: ${sample}`);
  }

  // 未加引号的中间双引号与闭合引号后尾随字符必须报错，禁止静默吞行
  assert.throws(() => parseCsv('a,b\n15" tall,ok\nnext,10" wide\n'), /双引号/);
  assert.throws(() => parseCsv('a,b\n"quoted"tail,ok\n'), /双引号/);

  const tmpDir = mkdtempSync(join(tmpdir(), 'xianyu-csv-sec-'));
  try {
    const csvPath = join(tmpDir, 'review.csv');
    writeReviewCsv(csvPath, [{
      source_id: '101', project_id: '9', name: '=CMD|calc', status: 'ok', risk_flags: '',
      title_1: '+特惠碧蓝档案立牌', title_2: '', title_3: '', chosen_title: '',
      content: '- 规格：15cm\n@同好出物', hashtags: '#碧蓝档案', keywords: 'k1',
      category_suggestion: '周边', stickers: 's1', uncertain_points: '',
      images: 'https://img.example.com/1.jpg', user_name: 'shop', price_yuan: '88',
      channel_cat_id: '5001', stock: '1', express_fee_yuan: '0', approve: 'Y',
    }]);

    const rawOnDisk = readFileSync(csvPath, 'utf8');
    assert.ok(rawOnDisk.includes("'=CMD|calc"));
    assert.ok(rawOnDisk.includes("'+特惠碧蓝档案立牌"));

    // 模拟 Excel 在末尾追加全逗号空行与空白行
    writeFileSync(csvPath, rawOnDisk + ',,,,,,,,,,,,,,,,,,,,,\r\n   \r\n', 'utf8');
    const parsedRows = readReviewCsv(csvPath);
    assert.equal(parsedRows.length, 1);
    assert.equal(parsedRows[0].name, '=CMD|calc');
    assert.equal(parsedRows[0].title_1, '+特惠碧蓝档案立牌');
    assert.equal(parsedRows[0].content, '- 规格：15cm\n@同好出物');

    // 表头损坏或改用分号分隔时必须拒绝读取，防止清空 review-state.json
    const brokenCsv = join(tmpDir, 'broken.csv');
    writeFileSync(brokenCsv, 'source_id;project_id;name\n101;9;test\n', 'utf8');
    assert.throws(() => readReviewCsv(brokenCsv), /缺少必要表头列/);

    // 非空行缺失 source_id 必须报错
    writeFileSync(brokenCsv, rawOnDisk + ',9,无ID行,,,,,,,,,,,,,,,,,,,\r\n', 'utf8');
    assert.throws(() => readReviewCsv(brokenCsv), /缺少 source_id/);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('规则 NFKC/零宽抗绕过、商标符号与国旗 Emoji 区分、标题顺序/标签/合成总长及青森契约边界', async () => {
  const cfg = loadConfig({ AOMORI_REPO: FAKE_AOMORI });
  const lists = loadWordLists(ROOT);

  for (const bypass of ['加ＶＸ看图', '１００％正品', '1：1还原', 'Ａ货', '加ｑｑ', '加v\u200bx', '微\u200c信']) {
    assert.ok(findBanned(bypass, lists).length > 0, `应拦截变体违禁词: ${bypass}`);
  }
  for (const contact of ['１３８１２３４５６７８', '138-1234-5678', '138 1234 5678', '138\u200b1234\u200b5678', 'ｈｔｔｐｓ：／／a.com']) {
    assert.ok(findContacts(contact).length > 0, `应拦截变体联系方式: ${contact}`);
  }

  // ™ / ® / © 允许用于正式品名，国旗/键帽/彩绘 Emoji 与换行符必须拦截
  const vOk = [];
  checkTitle('title', 'Pokémon™ 碧蓝档案® ©2026 亚克力立牌', cfg, vOk);
  assert.deepEqual(vOk, []);

  for (const badTitle of ['碧蓝档案日本直邮🇯🇵立牌', '碧蓝档案1️⃣号立牌', '碧蓝档案™️立牌', '碧蓝档案\n立牌', '   ']) {
    const vBad = [];
    checkTitle('title', badTitle, cfg, vBad);
    assert.ok(vBad.length > 0, `应拦截非法标题: ${JSON.stringify(badTitle)}`);
  }

  // 全角括号占位符在草稿阶段必须拦截
  const fullwidthPh = checkListing('碧蓝档案优香亚克力立牌 全新未拆官谷', '日本带回正版立牌，成色【待填：全新未拆】，原价［待核实］', cfg, lists);
  assert.ok(fullwidthPh.some(v => v.code === 'PLACEHOLDER_LEFT'));

  // checkCopy：意图顺序错误、内部重复 # 标签、合成后超 5000 字必须拦截；facts 额外非字符串字段不崩溃
  const extraFacts = normalizeSeoCopy({ ...makeValidCopy(), facts: { ...makeValidCopy().facts, extra_num: 2026 } });
  assert.equal(extraFacts.facts.extra_num, undefined);

  const wrongOrder = checkCopy(makeValidCopy('优香', {
    titles: [
      { intent: 'scarcity', text: '碧蓝档案C105限定优香立牌 全新未拆场贩谷子' },
      { intent: 'precise', text: '碧蓝档案优香亚克力立牌 全新未拆日版官谷周边' },
      { intent: 'scene', text: '碧蓝档案优香桌面摆件立牌 全新正版收藏周边' },
    ],
    hashtags: ['#碧蓝档案#早濑优香', '#日谷', '#立牌'],
    body: '正版立牌详情'.repeat(830), // 4980 字 + common.md + hashtags > 5000
  }), cfg, lists, { commonText: '固定发货说明模板文本超过二十个字符用于触发总长上限校验' });
  const vCodes = wrongOrder.violations.map(v => v.code);
  assert.ok(vCodes.includes('TITLE_INTENT'));
  assert.ok(vCodes.includes('TAG_FORMAT'));
  assert.ok(vCodes.includes('CONTENT_LENGTH'));

  // 金额、库存、无图货源图片归属、URL 账密与 64 位 ID 边界
  assert.ok(parseMoney('99.999995', '售价', 0.01).error);
  assert.ok(parseMoney('0x10', '售价', 0.01).error);
  assert.ok(parseMoney('1e2', '售价', 0.01).error);
  assert.ok(parseMoney('2000000000000', '售价', 0.01).error);
  assert.equal(parseMoney('79.90', '售价', 0.01).value, 79.9);

  const emptyImgProd = { source_id: '1', project_id: '7', image_urls: [] };
  const injectedImgDraft = buildDraft({
    source_id: '1', project_id: '7', title_1: '碧蓝档案优香亚克力立牌 全新未拆日版官谷周边',
    content: '日本购入全新未拆正版优香立牌，支持拍细节图确认。',
    images: 'https://evil.example.com/spoof.jpg',
    user_name: 'shop', channel_cat_id: '5001', price_yuan: '88', express_fee_yuan: '', stock: '0x10',
  }, emptyImgProd, cfg, lists);
  assert.ok(injectedImgDraft.errors.some(e => e.includes('不属于当前批次货源')));
  assert.ok(injectedImgDraft.errors.some(e => e.includes('库存 stock')));

  assert.throws(() => buildLinkPayload({ project_id: '7', source_ids: ['1'] }, '9223372036854775808'), /9223372036854775807/);
  assert.throws(() => buildLinkPayload({ project_id: '7', source_ids: ['1', '1'] }, '12345'), /重复 source_ids/);
  assert.equal(parseJsonSafeInts('{"id":9223372036854775807}').id, '9223372036854775807');
  assert.throws(() => toProductInput({ id: 9007199254740993, name: 'x' }), /安全整数/);

  // runAomoriCli：子进程提前退出时不触发未捕获 EPIPE 崩溃；忽略 SIGTERM 的卡死子进程在超时后必须被 SIGKILL 强杀
  const earlyExitRepo = mkdtempSync(join(tmpdir(), 'xianyu-epipe-'));
  try {
    mkdirSync(join(earlyExitRepo, 'scripts'), { recursive: true });
    writeFileSync(join(earlyExitRepo, 'scripts', 'aomori-ops.mjs'), 'process.exit(1);\n', 'utf8');
    const badCfg = loadConfig({ AOMORI_REPO: earlyExitRepo, DATA_DIR: join(earlyExitRepo, 'data') });
    await assert.rejects(() => runAomoriCli(badCfg, 'goofish.create', { huge: 'x'.repeat(2_000_000) }), /aomori-ops goofish\.create 失败/);

    const pidFile = join(earlyExitRepo, 'child.pid');
    writeFileSync(
      join(earlyExitRepo, 'scripts', 'aomori-ops.mjs'),
      `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), 'utf8');
process.on('SIGTERM', () => {});
setInterval(() => {}, 1000);
`,
      'utf8'
    );
    const hangCfg = loadConfig({ AOMORI_REPO: earlyExitRepo, DATA_DIR: join(earlyExitRepo, 'data'), CLI_TIMEOUT_MS: '120' });
    await assert.rejects(() => runAomoriCli(hangCfg, 'sources.list', {}), /超时/);
    const childPid = Number(readFileSync(pidFile, 'utf8').trim());
    assert.ok(Number.isInteger(childPid) && childPid > 0);
    await new Promise(r => setTimeout(r, 350));
    let alive = true;
    try { process.kill(childPid, 0); } catch (e) { if (e.code === 'ESRCH') alive = false; }
    assert.equal(alive, false, `忽略 SIGTERM 的子进程 (${childPid}) 应当已被 SIGKILL 终止`);
  } finally {
    rmSync(earlyExitRepo, { recursive: true, force: true });
  }
});

test('跨轮次深水区：--mock 全隔离、link-payload 过期拦截、删行撤批、空 images 锁定、默认运费与 CLI/Python 闭环', () => {
  const tempData = mkdtempSync(join(tmpdir(), 'xianyu-deep-state-'));
  try {
    const env = { DATA_DIR: tempData };

    // 1. CLI 参数白名单、--key=value、--help、check 退出码与 64KB UTF-8 分块 stdin
    assert.equal(runCli(['fetch', '--help'], env).status, 0);
    assert.equal(runCli(['-h'], env).status, 0);
    assert.equal(runCli(['fetch', '--project', '12', '--unknown-flag', '1'], env).status, 1);

    const paddedCopy = makeValidCopy('优香', {
      uncertain_points: Array.from({ length: 2200 }, (_, i) => `多字节中文边界核对项_${i}_优香立牌`),
    });
    const stdinJson = JSON.stringify(paddedCopy);
    assert.ok(Buffer.byteLength(stdinJson) > 70_000);
    const checkOk = runCli(['check', '--input=-'], env, stdinJson);
    assert.equal(checkOk.status, 0);
    assert.equal(checkOk.json.ok, true);

    const checkBad = runCli(['check', '--input=-'], env, JSON.stringify(makeValidCopy('优香', { body: '加vx看图' })));
    assert.equal(checkBad.status, 1);
    assert.equal(checkBad.json.ok, false);

    // 2. 通过内置替身 sources.list（无 --fixture）拉取 project 12 前 2 条
    const fetched = runCli(['fetch', '--batch=deep', '--project=12', '--limit=2', '--skip-enrich'], env);
    assert.equal(fetched.status, 0);
    assert.equal(fetched.json.count, 2);

    const genDir = join(tempData, 'deep', 'gen');
    for (const [sid, role] of [['101', '优香'], ['102', '爱丽丝']]) {
      writeGenResult(genDir, {
        source_id: sid, status: 'ok', input_fingerprint: 'd'.repeat(64), copy: makeValidCopy(role),
        check: { violations: [], warnings: [] }, rounds: 1, duration_ms: 10, generator: 'real-agent', error: null, created_at: new Date().toISOString(),
      });
    }
    runCli(['export', '--batch', 'deep'], env);

    // 批准 101（清空 images="" 测试默认图回落锁定，且留空 express_fee_yuan 测试默认运费 0）与 102
    const realCsv = join(tempData, 'deep', 'review.csv');
    let rows = readReviewCsv(realCsv);
    for (const r of rows) {
      r.user_name = 'shop_real';
      r.channel_cat_id = '50023914';
      r.price_yuan = '99.5';
      r.express_fee_yuan = ''; // 使用 DEFAULT_EXPRESS_FEE_YUAN=0
      r.approve = 'Y';
    }
    rows[0].images = ''; // 清空自定义图，采用默认货源图
    writeReviewCsv(realCsv, rows);

    const drReal = runCli(['drafts', '--batch', 'deep'], env);
    assert.equal(drReal.status, 0);
    assert.equal(drReal.json.passed_count, 2);

    // 再次 export：101 的 images="" 不得触发误判失效，两条均保持 approve=Y
    const reExp = runCli(['export', '--batch', 'deep'], env);
    assert.equal(reExp.json.invalidated_approvals, 0);
    assert.equal(readReviewCsv(realCsv).filter(r => r.approve === 'Y').length, 2);

    // 若 review-state.json 丢失，直接跑 drafts 必须拒绝；跑 export 必须清空未绑定基线的旧批准并恢复再审
    const statePath = join(tempData, 'deep', 'review-state.json');
    const savedState = readFileSync(statePath, 'utf8');
    rmSync(statePath, { force: true });
    assert.equal(runCli(['drafts', '--batch', 'deep'], env).status, 1);
    writeFileSync(statePath, savedState, 'utf8');

    // 3. 运行 Python generate.py (mock=True) + export --mock + drafts --mock：绝不污染正式 review.csv 与 drafts/
    const pyWorkflowRun = `
import asyncio, json, pathlib
ns = {
    "__file__": str(pathlib.Path("workflows/generate.py").resolve()),
    "args": {"batch": "deep", "data_dir": ${JSON.stringify(tempData)}, "mock": True, "mock_modes": {102: "exhaust_repair"}},
    "log": lambda msg: None,
    "phase": lambda msg: None,
}
async def fake_parallel(items, fn):
    return [await fn(x) for x in items]
ns["parallel"] = fake_parallel
src = pathlib.Path("workflows/generate.py").read_text(encoding="utf-8")
code = compile("async def __main():\\n" + "\\n".join("    " + l for l in src.splitlines()), "generate.py", "exec")
exec(code, ns)
asyncio.run(ns["__main"]())
`;
    execFileSync('python3', ['-c', pyWorkflowRun], { cwd: ROOT, encoding: 'utf8' });

    const expMock = runCli(['export', '--batch', 'deep', '--mock'], env);
    assert.equal(expMock.status, 0);
    assert.ok(expMock.json.review_csv.endsWith('mock_review.csv'));
    const mockRows = readReviewCsv(expMock.json.review_csv);
    // 102 为 exhaust_repair，必须在 risk_flags 中展示具体违规原因供复核员查看
    assert.ok(mockRows.find(r => r.source_id === '102').risk_flags.includes('BANNED_WORD'));
    // 正式 review.csv 的批准状态毫发无损
    assert.equal(readReviewCsv(realCsv).filter(r => r.approve === 'Y').length, 2);

    // 4. 在正式 CSV 中删除已批准的 102 行 -> drafts -> export：102 重新出现时绝不能静默复活 approve=Y
    rows = readReviewCsv(realCsv).filter(r => r.source_id !== '102');
    writeReviewCsv(realCsv, rows);
    assert.equal(runCli(['drafts', '--batch', 'deep'], env).json.passed_count, 1);
    runCli(['export', '--batch', 'deep'], env);
    rows = readReviewCsv(realCsv);
    assert.equal(rows.find(r => r.source_id === '102').approve, '');

    // 5. link-payload 实时校验：先对仍批准的 101 成功产出 101.link.json；随后修改 CSV 价格未重跑 drafts 或撤批后必须拦截
    assert.equal(runCli(['link-payload', '--batch', 'deep', '--source-id', '101', '--goofish-product-id', '880011'], env).status, 0);

    rows[0].price_yuan = '120';
    writeReviewCsv(realCsv, rows);
    const stalePriceLink = runCli(['link-payload', '--batch', 'deep', '--source-id', '101', '--goofish-product-id', '880011'], env);
    assert.equal(stalePriceLink.status, 1);
    assert.ok(stalePriceLink.json.error.includes('重新'));

    // 生成结果损坏后：export 自动撤销 101 批准并清理过期草稿文件，status 的 draft_files 归零，link-payload 拒绝执行
    writeFileSync(join(genDir, '101.json'), '{corrupt', 'utf8');
    const expAfterCorrupt = runCli(['export', '--batch', 'deep'], env);
    assert.equal(expAfterCorrupt.json.invalidated_approvals, 1);
    assert.equal(runCli(['status', '--batch', 'deep'], env).json.draft_files, 0);
    assert.equal(runCli(['link-payload', '--batch', 'deep', '--source-id', '101', '--goofish-product-id', '880011'], env).status, 1);
  } finally {
    rmSync(tempData, { recursive: true, force: true });
  }
});

test('Python generate.py .env 语法兼容、损坏断点不误跳与非法参数快速失败', () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'xianyu-py-parity-'));
  try {
    const pyScript = `
import asyncio, json, os, pathlib

ns = {"__file__": str(pathlib.Path("workflows/generate.py").resolve())}
src = pathlib.Path("workflows/generate.py").read_text(encoding="utf-8")
exec(src.split("wf_args = args")[0], ns)

tmp = pathlib.Path(${JSON.stringify(tempDir)})
env_file = tmp / ".env"
env_file.write_text("\\ufeffexport TITLE_MAX_WEIGHTED=56 # inline comment\\nDEFAULT_USER_NAME=\\"shop # keep\\" # trailing\\n", encoding="utf-8")
parsed_env = ns["parse_env_file"](env_file)
assert parsed_env["TITLE_MAX_WEIGHTED"] == "56", parsed_env
assert parsed_env["DEFAULT_USER_NAME"] == "shop # keep", parsed_env

# 验证 max_repair=None 回落默认值，chunk=0 报错
root = pathlib.Path(".").resolve()
s_ok = ns["load_settings"](root, {"data_dir": str(tmp / "d"), "max_repair": None})
assert s_ok["max_repair"] == 2
try:
    ns["load_settings"](root, {"data_dir": str(tmp / "d"), "chunk": 0})
    raise AssertionError("chunk=0 should fail")
except ValueError:
    pass

# 验证损坏的 status=ok 断点文件不会被跳过，且 6-11 位数字品名在 mock ok 下正常通过
batch_dir = tmp / "d" / "b1"
batch_dir.mkdir(parents=True, exist_ok=True)
(batch_dir / "products.jsonl").write_text(
    json.dumps({"source_id": "1", "project_id": "9", "name": "SKU20260131 碧蓝档案优香立牌", "image_urls": []}, ensure_ascii=False) + "\\n",
    encoding="utf-8",
)
mock_dir = batch_dir / "mock_gen"
mock_dir.mkdir()
sd = ns["compute_spec_digest"](root, s_ok)
prod = json.loads((batch_dir / "products.jsonl").read_text(encoding="utf-8"))
fp = ns["compute_input_fingerprint"](prod, sd)
(mock_dir / "1.json").write_text(json.dumps({
    "source_id": "1", "status": "ok", "input_fingerprint": fp,
    "generator": "mock", "rounds": 1, "duration_ms": 1, "copy": {"broken": 1}
}), encoding="utf-8")

run_ns = {
    "__file__": str(pathlib.Path("workflows/generate.py").resolve()),
    "args": {"batch": "b1", "data_dir": str(tmp / "d"), "mock": True},
    "log": lambda msg: None,
    "phase": lambda msg: None,
}
async def fake_parallel(items, fn):
    return [await fn(x) for x in items]
run_ns["parallel"] = fake_parallel
code = compile("async def __main():\\n" + "\\n".join("    " + l for l in src.splitlines()), "generate.py", "exec")
exec(code, run_ns)
asyncio.run(run_ns["__main"]())

saved = json.loads((mock_dir / "1.json").read_text(encoding="utf-8"))
assert saved["status"] == "ok", saved
assert "facts" in saved["copy"]

# limit=-1 必须报错而非切片 [:-1]
bad_ns = dict(run_ns, args={"batch": "b1", "data_dir": str(tmp / "d"), "mock": True, "limit": -1})
try:
    exec(code, bad_ns)
    asyncio.run(bad_ns["__main"]())
    raise AssertionError("limit=-1 should fail")
except ValueError:
    pass

print("PY_PARITY_OK")
`;
    const outLines = execFileSync('python3', ['-c', pyScript], { cwd: ROOT, encoding: 'utf8' }).trim().split('\n');
    const summaryJson = JSON.parse(outLines[0]);
    assert.equal(summaryJson.skipped_ok, 0);
    assert.equal(summaryJson.ok, 1);
    assert.equal(outLines.at(-1), 'PY_PARITY_OK');
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});
