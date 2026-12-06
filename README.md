# xianyu-copy-batch

基于青森国贸（`aomori-International`）已有货源数据与 Antigravity `run_workflow` 只读子代理的**闲鱼商品 SEO 标题/详情批量生成工具**。

- **零第三方依赖**：确定性管线基于 Node.js 22.16+ 原生模块（`node:util`、`node:test`、`fetch`）。
- **与青森国贸仓库解耦**：只通过子进程只读调用 `aomori-ops.mjs sources.list` 及本地离线预检 `goofish.create`（不传 `--apply`，不在青森仓库写任何文件）。
- **确定性代码优先**：AI 只负责识图、检索圈内俗称并按 Schema 输出结构化文案；字数（加权 ≤60 且总长 ≤60）、违禁词、站外导流、通用发货模板拼接、断点续跑与上架字段校验全部由确定性代码完成。

## 目录结构

```text
xianyu-copy-batch/
├── .env.example              # 全部配置项及默认值模板（本地覆盖请复制为 .env）
├── cli.mjs                   # 确定性管线入口：fetch | check | export | drafts | status
├── schema/
│   └── seo_copy.schema.json  # 子代理 finish 工具强校验 JSON Schema
├── src/
│   ├── config.mjs            # .env.example + .env + 环境变量解析
│   ├── contracts.mjs         # 数据契约校验与规范化（ProductInput / SeoCopy / GenResult）
│   ├── store.mjs             # JSONL、gen 断点文件与多行 RFC4180 CSV（保留人工编辑列）
│   ├── sources/aomori.mjs    # 青森国贸 CLI 子进程封装（只读取数 + 本地离线预检）
│   └── nodes/
│       ├── enrich.mjs        # 商品图缓存下载 + 官网页面摘要提取（兼容 UTF-8 / Shift_JIS）
│       ├── rules.mjs         # 标题加权长度、违禁词/白名单、导流联系方式、标签与词数校验
│       └── assemble.mjs      # AI 正文 + templates/common.md + #话题标签拼接与草稿构造
├── workflows/
│   └── generate.py           # Antigravity run_workflow 分块并发 + 规则驱动有限修正闭环
├── prompts/
│   ├── seo_agent.md          # 闲鱼 SEO 文案优化 Agent 核心规则
│   ├── batch_adapter.md      # 无人值守批处理覆盖规则
│   └── repair.md             # 规则校验不通过时的定向修正提示词
├── templates/
│   └── common.md             # 固定追加到每条商品详情末尾的回国与快递包装说明
├── rules/
│   ├── banned_words.txt      # 极限词 / 站外导流 / 假货敏感词 / 低价诱导词
│   └── allow_words.txt       # 合法组合白名单（如“第一弹”“第一时间”）
└── test/                     # node:test 自动化测试与样例 fixture
```

## 快速开始

### 1. 前置准备（首次一次）

在青森国贸仓库登录业务 CLI（本工具不读取、不接触你的账号密码）：

```bash
cd ~/aomori-International
node scripts/aomori-ops.mjs login
```

按需在当前项目根目录创建 `.env`（覆盖 `.env.example` 中的默认值，如默认发布店铺 `DEFAULT_USER_NAME`、默认运费 `DEFAULT_EXPRESS_FEE_YUAN`）。

### 2. 四步批量工作流

```bash
# 阶段 A：拉取指定项目的货源并缓存商品图与官网摘要（离线调试可用 --fixture test/fixtures/sample_sources.json --skip-enrich）
node cli.mjs fetch --batch project-12 --project 12

# 阶段 B：在 Antigravity 对话中调用 run_workflow 执行 workflows/generate.py
# 参数示例：Args={"batch": "project-12"}（已生成为 ok 的商品会自动跳过，支持随时中断续跑）

# 阶段 C：合成通用发货模板，导出带 UTF-8 BOM 的人工复核表 data/project-12/review.csv
node cli.mjs export --batch project-12
```

用 Excel / Numbers 打开 `data/project-12/review.csv`：
- 从 `title_1..3` 中挑一条填入 `chosen_title`（留空则默认取 `title_1`），或直接修改；
- 将 `content` 中的 `[待填：...]` / `[待核实]` 替换为真实信息；
- 填入必填项 `price_yuan`（售价，严禁 AI 估价）、`channel_cat_id`（闲鱼类目 ID）、`user_name`（发布店铺，若已在 `.env` 配默认值可留空）；
- 核对无误的行将 `approve` 填为 `Y` 并保存（再次运行 `export` 不会覆盖已填写的人工列）。

```bash
# 阶段 D：为 approve=Y 的行生成草稿并调用青森 CLI 本地预检（不联网、不上架）
node cli.mjs drafts --batch project-12
```

预检通过后，`data/project-12/drafts/<source_id>.json`（`goofish.create` 输入）与 `<source_id>.link.json`（`goofish.link` 货源绑定输入）即准备就绪，待回国发货前按批次授权上架。

## 本地测试

```bash
node --test test/*.test.mjs
```

## 扩展切入点

- **修改固定发货/快递说明**：直接编辑 `templates/common.md`，重新执行 `export` 即可刷新未批准商品。
- **增删违禁词或放行词**：编辑 `rules/banned_words.txt` 或 `rules/allow_words.txt`（如二次元官方再贩需放开“复刻”，从 `banned_words.txt` 移除该行即可）。
- **未来切换外部大模型 API**：`data/<batch>/gen/<source_id>.json` 是生成层与下游的唯一契约（定义见 `src/contracts.mjs` 的 `validateGenResult`）。新增任意模型脚本只需产出同结构 JSON，`check / export / drafts` 无需改动。
