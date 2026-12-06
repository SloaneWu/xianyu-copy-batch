// 确定性规则校验：纯函数，生成阶段的修正循环与草稿阶段共用同一套规则。
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { validateSeoCopy, normalizeSeoCopy } from '../contracts.mjs';

const PLACEHOLDER_RE = /\[(待填|待核实)[^\]]*\]/;
const EMOJI_RE = /\p{Extended_Pictographic}/u;
const CONTACT_PATTERNS = [
  { re: /(?<!\d)1[3-9]\d{9}(?!\d)/, what: '手机号' },
  { re: /https?:\/\/|www\./i, what: '站外链接' },
  { re: /(?<!\d)\d{6,11}(?!\d)/, what: '疑似 QQ/账号数字串' },
];

/** 加权长度：ASCII 记 1，其余（汉字、假名、全角符号）记 2 */
export function weightedLength(s) {
  let n = 0;
  for (const ch of s) n += ch.codePointAt(0) <= 0x7f ? 1 : 2;
  return n;
}

const charCount = s => [...s].length;

/** 读取词表：banned 带分组，allow 为白名单 */
export function loadWordLists(root) {
  const lines = file => readFileSync(join(root, 'rules', file), 'utf8').split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#'));
  const banned = [];
  let group = '未分组';
  for (const line of lines('banned_words.txt')) {
    const m = line.match(/^\[(.+)\]$/);
    if (m) group = m[1]; else banned.push({ word: line.toLowerCase(), group });
  }
  return { banned, allow: lines('allow_words.txt').map(w => w.toLowerCase()) };
}

/** 返回文本命中的违禁词（先剔除白名单组合） */
export function findBanned(text, lists) {
  let t = text.toLowerCase();
  for (const a of lists.allow) t = t.split(a).join(' ');
  return lists.banned.filter(b => t.includes(b.word));
}

export function findContacts(text) {
  return CONTACT_PATTERNS.filter(p => p.re.test(text)).map(p => p.what);
}

function scanText(field, text, lists, violations) {
  for (const b of findBanned(text, lists))
    violations.push({ code: 'BANNED_WORD', field, detail: `含违禁词「${b.word}」（${b.group}）` });
  for (const what of findContacts(text))
    violations.push({ code: 'CONTACT_INFO', field, detail: `含${what}` });
}

/** 单条标题的长度与格式校验 */
export function checkTitle(field, text, cfg, violations) {
  if (!text) { violations.push({ code: 'EMPTY_FIELD', field, detail: '标题为空' }); return; }
  const w = weightedLength(text);
  if (w > cfg.titleMaxWeighted || text.length > cfg.titleMaxLength)
    violations.push({ code: 'TITLE_TOO_LONG', field, detail: `加权长度 ${w}/${cfg.titleMaxWeighted}，字符数 ${text.length}/${cfg.titleMaxLength}` });
  if (EMOJI_RE.test(text)) violations.push({ code: 'TITLE_EMOJI', field, detail: '标题不能含表情符号' });
}

/**
 * 校验子代理交付的 SeoCopy。
 * @returns {{copy:any, violations:import('../contracts.mjs').Issue[], warnings:import('../contracts.mjs').Issue[], status:'ok'|'needs_review'}}
 */
export function checkCopy(rawCopy, cfg, lists) {
  const shape = validateSeoCopy(rawCopy);
  if (shape.length) return {
    copy: rawCopy, warnings: [], status: 'needs_review',
    violations: shape.map(detail => ({ code: 'SCHEMA', field: 'copy', detail })),
  };
  const copy = normalizeSeoCopy(rawCopy);
  const violations = [];
  const warnings = [];

  if (copy.titles.length !== cfg.titleCount)
    violations.push({ code: 'TITLE_COUNT', field: 'titles', detail: `需要 ${cfg.titleCount} 条标题，实际 ${copy.titles.length}` });
  if (new Set(copy.titles.map(t => t.intent)).size !== copy.titles.length)
    violations.push({ code: 'TITLE_INTENT', field: 'titles', detail: '3 条标题须分别为 precise / scarcity / scene' });
  const coreTerms = [copy.facts.brand_or_ip, ...copy.keywords.core].filter(t => t && !PLACEHOLDER_RE.test(t)).map(t => t.toLowerCase());
  copy.titles.forEach((t, i) => {
    const field = `titles[${i}]`;
    checkTitle(field, t.text, cfg, violations);
    scanText(field, t.text, lists, violations);
    const front = [...t.text].slice(0, cfg.titleFrontChars).join('').toLowerCase();
    if (t.text && !coreTerms.some(term => front.includes(term)))
      warnings.push({ code: 'TITLE_FRONT_WEAK', field, detail: `前 ${cfg.titleFrontChars} 个字符未出现品牌/IP 或核心词` });
    if (PLACEHOLDER_RE.test(t.text)) warnings.push({ code: 'PLACEHOLDER_LEFT', field, detail: '标题含待填/待核实占位' });
  });

  if (copy.cover_stickers.length !== cfg.stickerCount)
    violations.push({ code: 'STICKER_COUNT', field: 'cover_stickers', detail: `需要 ${cfg.stickerCount} 条，实际 ${copy.cover_stickers.length}` });
  copy.cover_stickers.forEach((s, i) => {
    if (charCount(s) > cfg.stickerMaxChars)
      violations.push({ code: 'STICKER_TOO_LONG', field: `cover_stickers[${i}]`, detail: `${charCount(s)}/${cfg.stickerMaxChars} 字` });
    scanText(`cover_stickers[${i}]`, s, lists, violations);
  });

  if (!copy.body) violations.push({ code: 'EMPTY_FIELD', field: 'body', detail: '正文为空' });
  scanText('body', copy.body, lists, violations);
  if (PLACEHOLDER_RE.test(copy.body)) warnings.push({ code: 'PLACEHOLDER_LEFT', field: 'body', detail: '正文含待填/待核实占位，发布前须人工补齐' });

  if (copy.hashtags.length < cfg.hashtagMin || copy.hashtags.length > cfg.hashtagMax)
    violations.push({ code: 'TAG_COUNT', field: 'hashtags', detail: `需要 ${cfg.hashtagMin}–${cfg.hashtagMax} 个，实际 ${copy.hashtags.length}` });
  copy.hashtags.forEach((h, i) => {
    if (/\s/.test(h)) violations.push({ code: 'TAG_FORMAT', field: `hashtags[${i}]`, detail: '话题标签不能含空格' });
    scanText(`hashtags[${i}]`, h, lists, violations);
  });

  const allKeywords = [...copy.keywords.core, ...copy.keywords.slang, ...copy.keywords.longtail];
  if (allKeywords.length < cfg.keywordMin || allKeywords.length > cfg.keywordMax)
    violations.push({ code: 'KEYWORD_COUNT', field: 'keywords', detail: `需要 ${cfg.keywordMin}–${cfg.keywordMax} 个（去重后），实际 ${allKeywords.length}` });
  allKeywords.forEach(k => scanText('keywords', k, lists, violations));

  const status = violations.length || copy.risk_flags.length ? 'needs_review' : 'ok';
  return { copy, violations, warnings, status };
}

/** 草稿阶段：校验人工最终确定的标题与正文（含残留占位符拦截） */
export function checkListing(title, content, cfg, lists) {
  const violations = [];
  checkTitle('title', title, cfg, violations);
  scanText('title', title, lists, violations);
  scanText('content', content, lists, violations);
  if (content.length < cfg.contentMin || content.length > cfg.contentMax)
    violations.push({ code: 'CONTENT_LENGTH', field: 'content', detail: `${content.length} 字，需在 ${cfg.contentMin}–${cfg.contentMax} 之间` });
  for (const [field, text] of [['title', title], ['content', content]])
    if (PLACEHOLDER_RE.test(text)) violations.push({ code: 'PLACEHOLDER_LEFT', field, detail: `仍有 ${text.match(PLACEHOLDER_RE)[0]} 等占位未补齐` });
  return violations;
}
