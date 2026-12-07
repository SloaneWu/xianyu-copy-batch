上一轮提交的文案未通过确定性规则校验，存在以下违规项：

{violations}

请保持已查实的商品事实不变，仅针对上述违规项修正，并再次调用 `finish` 提交完整的 JSON 对象：
- `TITLE_TOO_LONG` / `TITLE_EMOJI`：精简后半段修饰词、去掉表情符号，保留前排【品牌/IP + 核心词 + 属性】，确保加权长度 ≤ {title_max_weighted}（ASCII 算 1，汉字/假名/全角符号算 2）且总字符数 ≤ {title_max_length}，不截断成半个词。
- `BANNED_WORD` / `CONTACT_INFO`：删除或替换为合规平实表达；严禁极限词、站外导流词及谐音、假货词、低价诱导词、网址与连续 6–11 位数字串（日期请写为 `YYYY.MM.DD` 或 `YYYY年M月D日`）。
- `TITLE_COUNT` / `TITLE_INTENT` / `TITLE_FORMAT` / `STICKER_COUNT` / `STICKER_TOO_LONG` / `TAG_COUNT` / `TAG_FORMAT` / `KEYWORD_COUNT` / `CONTENT_LENGTH` / `EMPTY_FIELD`：严格调整至规定条数与字数范围（合成详情总长度须在 {content_min}–{content_max} 字之间），确保关键词跨分类不重复。
