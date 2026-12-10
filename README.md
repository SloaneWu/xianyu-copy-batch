# xianyu-copy-batch

基于青森国贸（`aomori-International`）已有货源数据与 Antigravity `run_workflow` 只读子代理的**闲鱼商品 SEO 标题/详情批量生成工具**。

- **零第三方依赖**：确定性管线基于 Node.js 22.16+ 原生模块（`node:util`、`node:test`、`node:dns`、`fetch`）。
- **与青森国贸仓库解耦**：只通过子进程只读调用 `aomori-ops.mjs sources.list` 及本地离线预检 `goofish.create` / `goofish.link`（不传 `--apply`，不在青森仓库写任何文件）。
- **跨轮次强一致保障**：
  - `review-state.json` 独立持久化人工编辑（含未批准行的手改正文、售价、选定标题）与批准快照；`--limit` 缩批导出再恢复不会丢失历史复核记录。
  - 上游换图或重生成默认标题/正文后，`export` 自动清空过期的 `approve=Y` 要求重审；`drafts/` 每轮通过临时目录**整目录原子替换**，撤批或移出批次的旧草稿绝不残留。
  - `mock=True` / `--mock` 产物全链路物理隔离在 `mock_gen/`、`mock_review.csv`、`mock_review-state.json` 与 `mock_drafts/`，绝不污染正式审核状态与草稿；正式 `gen/` 额外校验商品图文+提示词+规则联合指纹 `input_fingerprint` 与结果结构后才断点跳过。
  - 素材抓取校验每次重定向并固定绑定已解析的公网 IP（防 SSRF 与 DNS 重绑定），图片与网页均按流式解压字节上限读取并按 URL 哈希缓存。

## 目录结构

```text
xianyu-copy-batch/
├── .env.example              # 全部配置项及默认值模板（本地覆盖请复制为 .env）
├── cli.mjs                   # 确定性管线入口：fetch | check | export | drafts | link-payload | status
├── schema/
│   └── seo_copy.schema.json  # 子代理 finish 工具强校验 JSON Schema
├── src/
│   ├── config.mjs            # 配置解析 + 单段标识符与目录越界防护
│   ├── contracts.mjs         # 数据契约校验、规范化与输入指纹计算
│   ├── store.mjs             # 原子写文件、整目录替换、review-state.json 与多行 RFC4180 CSV
│   ├── sources/aomori.mjs    # 青森国贸 CLI 子进程封装（只读取数 + create/link 本地离线预检）
│   └── nodes/
│       ├── enrich.mjs        # 公网安全抓取 + 流式字节上限 + URL 哈希缓存 + Shift_JIS/UTF-8 摘要
│       ├── rules.mjs         # 标题加权长度、违禁词/白名单、导流联系方式、标签与词数校验
│       └── assemble.mjs      # AI 正文 + templates/common.md + #话题标签拼接、草稿与绑定构造
├── workflows/
│   └── generate.py           # Antigravity run_workflow 分块并发 + 规则驱动有限修正闭环
├── prompts/                  # seo_agent.md | batch_adapter.md | repair.md
├── templates/                # common.md（回国现货）| preorder.md（提前预定/预售）
├── rules/                    # banned_words.txt | allow_words.txt
└── test/                     # 默认完全离线的回归测试 + 青森宿主机可选集成测试
```

## 快速开始

### 1. 前置准备（首次一次）

在青森国贸仓库登录业务 CLI（本工具不接触账号密码）：

```bash
cd ~/aomori-International
node scripts/aomori-ops.mjs login
```

### 2. 批处理全流程

```bash
# 阶段 A：按项目或按货源 ID 区间拉取，并指定售卖模式（spot 回国现货 / preorder 提前预定）
node cli.mjs fetch --batch project-48 --project 48 --mode spot
# 或按 ID 区间拉取预售商品：
node cli.mjs fetch --batch ids-766-768 --source-ids 766-768 --mode preorder

# 阶段 B：在 Antigravity 对话中调用 run_workflow 执行 workflows/generate.py
# 参数示例：Args={"batch": "ids-766-768"}（自动读取 batch-meta.json 中的 sale_mode）

# 阶段 B.5（图片打码与 R2 图床转存；默认 UPLOAD_HOST=r2 直传 file.aomori-inc.com，避免闲管家国内拉取 i.ibb.co/日站失败）
# 1) 标记 needs_censor=true 的商品走打码复查闭环：
node cli.mjs censor-prepare --batch ids-766-768
# 使用 image-censor 技能对 data/ids-766-768/censor_input 打码输出到 censored/，并逐张打开 censored_review/ 红网格复查补框确认无漏遮后：
node cli.mjs censor-upload --batch ids-766-768 --reviewed --host r2
# （若某件商品系 AI 误报需打码，可执行：node cli.mjs censor-skip --batch ids-766-768 --source-id <sid>）

# 2) 无需打码但原图位于 i.ibb.co / booth.pximg.net 等海外/日站的商品，一键去重转存至 R2：
node cli.mjs mirror-images --batch ids-766-768 --host r2

# 阶段 C：合成对应售卖模式模板，导出带 UTF-8 BOM 的人工复核表 data/<batch>/review.csv
node cli.mjs export --batch ids-766-768
# 阶段 D：可在 drafts 时加 --strict-image-host（或 .env 配 REQUIRE_SAFE_IMAGE_HOST=true）硬拦截非白名单域名图片
```

用 Excel / Numbers 打开 `data/project-48/review.csv`：
- 从 `title_1..3` 中挑一条填入 `chosen_title`（留空则采用当前 `title_1`），或直接改写；
- 将 `content` 中的 `[待填：...]` / `[待核实]` 替换为真实信息（即使暂未标 `approve=Y`，再次 `export` 也会保留你的手改正文；清空单元格可恢复生成正文）；
- 填写必填项 `price_yuan`（售价）、`channel_cat_id`（闲鱼类目 ID）、`user_name`（发布店铺，可在 `.env` 配 `DEFAULT_USER_NAME`）及 `express_fee_yuan`（运费，默认 `0`，可在 `.env` 配 `DEFAULT_EXPRESS_FEE_YUAN`）；
- 核对无误的行将 `approve` 填为 `Y` 并保存。

```bash
# 阶段 D：原子重建 data/project-48/drafts/ 并调用青森 goofish.create 本地离线预检
node cli.mjs drafts --batch project-48
```

通过预检的商品会生成：
- `drafts/<source_id>.json`：可直接传给青森 `goofish.create` 的草稿。
- `drafts/<source_id>.link-template.json`：待补全闲鱼商品 ID 的货源绑定模板。

回国正式创建闲鱼商品拿到返回的 `product_id` 后，可生成并通过青森 `goofish.link` 本地预检的正式绑定输入：

```bash
node cli.mjs link-payload --batch project-48 --source-id 599 --goofish-product-id 8800123456
# 产出已通过预检的 data/project-48/drafts/599.link.json
```

## 测试命令

```bash
# 默认全量测试（使用内置青森 CLI 替身，不依赖宿主机外部仓库与网络）
npm test
```

## 扩展切入点

- **修改固定发货/快递说明**：编辑 `templates/common.md`（现货）或 `templates/preorder.md`（预售）后执行 `export`（此前依赖默认正文的已批准行会自动标记重审）。
- **增删违禁词或放行词**：编辑 `rules/banned_words.txt` 或 `rules/allow_words.txt`（规则变更会自动触发 `input_fingerprint` 更新）。
- **切换外部大模型 API**：按 `src/contracts.mjs` 的 `validateGenResult` 契约原子写入 `data/<batch>/gen/<source_id>.json` 即可无缝复用下游全部命令。
