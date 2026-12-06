import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { ROOT } from '../src/config.mjs';
import { extractHtmlExcerpt } from '../src/nodes/enrich.mjs';
import { toCsv, parseCsv, writeGenResult, readReviewCsv, writeReviewCsv } from '../src/store.mjs';

function runCli(args, env = {}) {
  const out = execFileSync(process.execPath, [join(ROOT, 'cli.mjs'), ...args], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    encoding: 'utf8',
  });
  return JSON.parse(out);
}

test('extractHtmlExcerpt 提取标题、描述与正文并过滤脚本', () => {
  const html = `<!doctype html><html><head><title>C105 新刊セット - サークルA</title>
    <meta name="description" content="会場限定アクリルスタンド付き"><script>var secret=12345678;</script></head>
    <body><nav>menu</nav><main><p>B5 36P フルカラーイラスト本 &amp; 特典ポストカード</p></main></body></html>`;
  const excerpt = extractHtmlExcerpt(new TextEncoder().encode(html), 'text/html; charset=utf-8', 500);
  assert.ok(excerpt.includes('标题: C105 新刊セット - サークルA'));
  assert.ok(excerpt.includes('简介: 会場限定アクリルスタンド付き'));
  assert.ok(excerpt.includes('B5 36P フルカラーイラスト本 & 特典ポストカード'));
  assert.ok(!excerpt.includes('secret'));
});

test('RFC4180 CSV 多行引号与 BOM 往返无损', () => {
  const headers = ['id', 'content', 'note'];
  const rows = [{ id: '1', content: '第一行\n第二行, 含逗号与"双引号"', note: 'ok' }];
  const parsed = parseCsv(toCsv(headers, rows));
  assert.deepEqual(parsed, rows);
});

test('100 条货源离线批处理：fetch → export（保留人工列）→ drafts 通过青森 CLI 本地预检', () => {
  const tempData = mkdtempSync(join(tmpdir(), 'xianyu-batch-test-'));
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

    // 写入 3 条不同状态的生成结果，其余 97 条保持 pending（验证断点统计）
    const genDir = join(tempData, 'b100', 'gen');
    const makeCopy = (role, extra = {}) => ({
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
    });

    writeGenResult(genDir, {
      source_id: '1', status: 'ok', copy: makeCopy('优香'),
      check: { violations: [], warnings: [] }, rounds: 1, duration_ms: 120, generator: 'mock', error: null, created_at: new Date().toISOString(),
    });
    writeGenResult(genDir, {
      source_id: '2', status: 'needs_review', copy: makeCopy('诺亚', { risk_flags: ['需核实是否为预售'] }),
      check: { violations: [], warnings: [] }, rounds: 1, duration_ms: 140, generator: 'mock', error: null, created_at: new Date().toISOString(),
    });
    writeGenResult(genDir, {
      source_id: '3', status: 'failed', copy: null,
      check: null, rounds: 1, duration_ms: 50, generator: 'mock', error: '模拟子代理超时', created_at: new Date().toISOString(),
    });

    const exp1 = runCli(['export', '--batch', 'b100'], env);
    assert.equal(exp1.ok, true);
    assert.equal(exp1.counts.total, 100);
    assert.equal(exp1.counts.ok, 1);
    assert.equal(exp1.counts.needs_review, 1);
    assert.equal(exp1.counts.failed, 1);
    assert.equal(exp1.counts.pending, 97);

    // 模拟人工编辑 review.csv：1 号填完整并清掉占位；2 号故意不填价格但标 approve=Y
    const csvPath = join(tempData, 'b100', 'review.csv');
    const rows = readReviewCsv(csvPath);
    rows[0].content = rows[0].content.replace('[待填：全新未拆]', '全新未拆');
    rows[0].chosen_title = rows[0].title_2;
    rows[0].user_name = 'demo_shop';
    rows[0].channel_cat_id = '50023914';
    rows[0].price_yuan = '79.9';
    rows[0].express_fee_yuan = '0';
    rows[0].stock = '2';
    rows[0].approve = 'Y';

    rows[1].content = rows[1].content.replace('[待填：全新未拆]', '全新未拆');
    rows[1].user_name = 'demo_shop';
    rows[1].channel_cat_id = '50023914';
    rows[1].approve = 'Y'; // 缺 price_yuan，应被拦截
    writeReviewCsv(csvPath, rows);

    // 再次 export 不应冲掉已填写的人工列与已批准行的 content
    runCli(['export', '--batch', 'b100'], env);
    const reloaded = readReviewCsv(csvPath);
    assert.equal(reloaded[0].price_yuan, '79.9');
    assert.equal(reloaded[0].chosen_title, rows[0].title_2);
    assert.ok(!reloaded[0].content.includes('[待填'));

    // drafts：1 号应通过青森国贸 CLI 本地 preview 并落盘，2 号因缺售价被拒绝（退出码 1）
    let draftsRes;
    try {
      draftsRes = runCli(['drafts', '--batch', 'b100'], env);
      assert.fail('存在被拒行时应返回非 0 退出码');
    } catch (err) {
      draftsRes = JSON.parse(err.stdout);
    }
    assert.equal(draftsRes.approved_count, 2);
    assert.equal(draftsRes.passed_count, 1);
    assert.equal(draftsRes.rejected_count, 1);
    assert.ok(draftsRes.rejected[0].errors.some(e => e.includes('售价')));

    const savedDraft = JSON.parse(readFileSync(join(tempData, 'b100', 'drafts', '1.json'), 'utf8'));
    const savedLink = JSON.parse(readFileSync(join(tempData, 'b100', 'drafts', '1.link.json'), 'utf8'));
    assert.equal(savedDraft.price_yuan, 79.9);
    assert.equal(savedDraft.stock, 2);
    assert.deepEqual(savedLink, { project_id: '9', source_ids: ['1'] });
    assert.equal(existsSync(join(tempData, 'b100', 'drafts', '2.json')), false);
  } finally {
    rmSync(tempData, { recursive: true, force: true });
  }
});
