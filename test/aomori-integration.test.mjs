import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { loadConfig } from '../src/config.mjs';
import { previewGoofishDraft, previewGoofishLink } from '../src/sources/aomori.mjs';

const realAomoriRepo = process.env.REAL_AOMORI_REPO || join(homedir(), 'aomori-International');
const hasRealAomori = existsSync(join(realAomoriRepo, 'scripts', 'aomori-ops.mjs'));

test('真实青森国贸 CLI 离线预检兼容性（宿主机存在仓库时执行）', { skip: !hasRealAomori }, async () => {
  const cfg = loadConfig({ AOMORI_REPO: realAomoriRepo });
  const draft = await previewGoofishDraft(cfg, {
    user_name: 'compat_check_shop',
    title: '碧蓝档案早濑优香C105亚克力立牌 闲置转手 蔚蓝档案BA谷子',
    content: 'C105带回的早濑优香正版立牌，全新未拆。\n\n回国时间：1月底之前回国\n默认发极兔\n\n#碧蓝档案 #早濑优香 #日谷',
    images: ['https://img.example.com/101.jpg'],
    channel_cat_id: '50023914',
    price_yuan: 79.9,
    express_fee_yuan: 0,
    stock: 1,
  });
  assert.equal(draft.price_yuan, 79.9);

  const link = await previewGoofishLink(cfg, {
    project_id: '48',
    goofish_product_id: '8800123456',
    source_ids: ['599'],
  });
  assert.deepEqual(link, { project_id: '48', goofish_product_id: '8800123456', source_ids: ['599'] });
});
