import test from 'node:test';
import assert from 'node:assert/strict';
import { ROOT, loadConfig } from '../src/config.mjs';
import { weightedLength, loadWordLists, findBanned, findContacts, checkCopy, checkListing } from '../src/nodes/rules.mjs';
import { loadCommonTemplate, assembleContent, buildDraft, buildLinkPayload } from '../src/nodes/assemble.mjs';

const cfg = loadConfig();
const lists = loadWordLists(ROOT);

function sampleCopy(overrides = {}) {
  return {
    facts: {
      brand_or_ip: '碧蓝档案',
      official_name: '早濑优香 亚克力立牌 第一弹',
      spec: '约 15cm 含底座',
      official_price: '1650日元',
      event: 'C105 会场限定',
    },
    category: { suggestion: '模玩动漫 / 周边 / 立牌', attributes: ['IP: 碧蓝档案', '材质: 亚克力'] },
    cover_stickers: ['C105会场限定', '日版正版现货'],
    titles: [
      { intent: 'precise', text: '碧蓝档案早濑优香亚克力立牌第一弹 全新日版官周谷子' },
      { intent: 'scarcity', text: '碧蓝档案C105会场限定早濑优香立牌 全新未拆日谷周边' },
      { intent: 'scene', text: '碧蓝档案优香桌面摆件亚克力立牌 全新正版收藏痛包谷' },
    ],
    body: [
      'C105会场购入多出一件，日版正版早濑优香立牌转给同好。',
      '规格：约15cm含底座，第一弹立绘款，成色[待填：如 全新未拆]。',
      '支持拍细节图核对版标，感兴趣请点右下角“我想要”私聊确认余量。',
    ].join('\n\n'),
    hashtags: ['碧蓝档案', '#早濑优香', '蔚蓝档案周边', '#日谷'],
    keywords: {
      core: ['碧蓝档案', '蔚蓝档案', '早濑优香', '亚克力立牌'],
      slang: ['BA周边', '优香谷子', '日版官谷', 'C105场贩'],
      longtail: ['早濑优香立牌', '碧蓝档案会场限定', '全新未拆日谷', '桌面立牌摆件'],
    },
    uncertain_points: [],
    risk_flags: [],
    ...overrides,
  };
}

test('标题加权长度与表情符号边界', () => {
  assert.equal(weightedLength('汉'.repeat(30)), 60);
  assert.equal(weightedLength('A'.repeat(60)), 60);

  const ok30 = checkCopy(sampleCopy({
    titles: [
      { intent: 'precise', text: '碧蓝档案' + '汉'.repeat(26) },
      { intent: 'scarcity', text: '碧蓝档案' + 'A'.repeat(52) },
      { intent: 'scene', text: '碧蓝档案早濑优香亚克力立牌 全新未拆日版周边' },
    ],
  }), cfg, lists);
  assert.equal(ok30.violations.length, 0);

  const tooLong = checkCopy(sampleCopy({
    titles: [
      { intent: 'precise', text: '碧蓝档案' + '汉'.repeat(27) },
      { intent: 'scarcity', text: '碧蓝档案' + 'A'.repeat(53) },
      { intent: 'scene', text: '碧蓝档案优香立牌🔥' },
    ],
  }), cfg, lists);
  const codes = tooLong.violations.map(v => `${v.field}:${v.code}`);
  assert.ok(codes.includes('titles[0]:TITLE_TOO_LONG'));
  assert.ok(codes.includes('titles[1]:TITLE_TOO_LONG'));
  assert.ok(codes.includes('titles[2]:TITLE_EMOJI'));
});

test('违禁词白名单放行与四类敏感词、联系方式拦截', () => {
  assert.equal(findBanned('第一弹特典 第一时间安排寄出', lists).length, 0);
  const hits = findBanned('全网最低价 加vx看图 原单复刻 1元拍问价', lists).map(h => h.word);
  for (const w of ['全网最低', 'vx', '原单', '复刻', '1元拍', '问价']) assert.ok(hits.includes(w), `应拦截 ${w}`);

  assert.deepEqual(findContacts('2026.01.31 场贩购入'), []);
  assert.ok(findContacts('联系 13812345678').includes('手机号'));
  assert.ok(findContacts('看详情 https://example.com').includes('站外链接'));
  assert.ok(findContacts('企鹅号 87654321').includes('疑似 QQ/账号数字串'));
});

test('checkCopy 规范化、占位警告与 risk_flags 强制复核', () => {
  const res = checkCopy(sampleCopy(), cfg, lists);
  assert.equal(res.status, 'ok');
  assert.equal(res.violations.length, 0);
  assert.deepEqual(res.copy.hashtags, ['#碧蓝档案', '#早濑优香', '#蔚蓝档案周边', '#日谷']);
  assert.ok(res.warnings.some(w => w.code === 'PLACEHOLDER_LEFT'));

  const risky = checkCopy(sampleCopy({ risk_flags: ['疑似超长预售商品'] }), cfg, lists);
  assert.equal(risky.violations.length, 0);
  assert.equal(risky.status, 'needs_review');
});

test('buildDraft 校验批次归属、图片归属、残留占位与绑定模板转换', () => {
  const common = loadCommonTemplate(ROOT);
  assert.equal(findBanned(common, lists).length, 0);
  assert.equal(findContacts(common).length, 0);

  const normalized = checkCopy(sampleCopy(), cfg, lists).copy;
  const rawContent = assembleContent(normalized.body, common, normalized.hashtags);
  const product = {
    source_id: '101',
    project_id: '7',
    image_urls: ['https://img.example.com/1.jpg', 'https://img.example.com/2.jpg'],
  };

  // 货源已移出批次（product=null）必须拒绝
  const missingProd = buildDraft({ source_id: '101', project_id: '7' }, null, cfg, lists);
  assert.ok(missingProd.errors[0].includes('不在当前批次'));

  // 未清除 [待填] 且未填售价时必须被拦截
  const blocked = buildDraft({
    source_id: '101', project_id: '7', title_1: normalized.titles[0].text, content: rawContent,
    images: 'https://img.example.com/1.jpg', user_name: 'shop_a', channel_cat_id: 'cat_1',
    price_yuan: '', express_fee_yuan: '0', stock: '2',
  }, product, cfg, lists);
  assert.ok(blocked.errors.some(e => e.includes('售价')));
  assert.ok(blocked.errors.some(e => e.includes('PLACEHOLDER_LEFT')));

  // 人工补齐占位与售价后通过，并产出带 _template 标记的绑定模板
  const cleanContent = rawContent.replace('[待填：如 全新未拆]', '全新未拆');
  assert.equal(checkListing(normalized.titles[0].text, cleanContent, cfg, lists).length, 0);
  const ok = buildDraft({
    source_id: '101', project_id: '7', chosen_title: normalized.titles[1].text, content: cleanContent,
    images: 'https://img.example.com/2.jpg|https://img.example.com/1.jpg',
    user_name: 'shop_a', channel_cat_id: 'cat_1', price_yuan: '89.5', express_fee_yuan: '0', stock: '2',
  }, product, cfg, lists);
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.draft.price_yuan, 89.5);
  assert.equal(ok.linkTemplate._template, true);
  assert.equal(ok.linkTemplate.goofish_product_id, null);

  assert.throws(() => buildLinkPayload(ok.linkTemplate, ''), /无效 goofish_product_id/);
  assert.deepEqual(buildLinkPayload(ok.linkTemplate, '99887766'), {
    project_id: '7',
    goofish_product_id: '99887766',
    source_ids: ['101'],
  });
});
