# Antigravity run_workflow 入口脚本：分块并发调度只读 research 子代理生成闲鱼 SEO 文案，支持 mock_gen 物理隔离、输入指纹校验与原子写断点。
import hashlib
import json
import math
import os
import re
import subprocess
import time
from datetime import datetime, timezone
from pathlib import Path

SAFE_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$")
SURROGATE_RE = re.compile(r"[\ud800-\udfff]")
OS_ROOT_SYMLINKS = {"/tmp", "/var", "/etc"}
SALE_MODES = ("spot", "preorder")
MODE_INSTRUCTIONS = {
    "spot": (
        "本批次属于【回国现货 / 随身带回】业务：按现货或 1 月底回国发出场景撰写；"
        "若识别出商品明显属于超长周期无现货预售，则写入 risk_flags 提醒人工核实。"
    ),
    "preorder": (
        "本批次属于【日本官方渠道提前预定 / 预售】业务：允许商品处于官方通贩预约期或未来数月发货周期，"
        "不要仅因预售、未到货或等待官方发货周期而写入 risk_flags（若官方页面标注的发货年份或时间存在笔误疑点，"
        "写入 uncertain_points 并在正文如实说明预计发期或标注 [待核实] 即可）。"
        "首行钩子与正文请使用自然真诚的“日本官方渠道提前预定 / 个人拼单多订转出”口吻，不要写“国内现货秒发”或“1月底带回”。"
    ),
}
TITLE_INTENTS = ("precise", "scarcity", "scene")
FACT_KEYS = ("brand_or_ip", "official_name", "spec", "official_price", "event")
VALID_MOCK_MODES = {"ok", "agent_error", "bad_schema", "risk_flag", "needs_censor", "exhaust_repair", "repair_then_ok"}
SPEC_FILES = (
    "schema/seo_copy.schema.json",
    "prompts/seo_agent.md",
    "prompts/batch_adapter.md",
    "prompts/repair.md",
    "rules/banned_words.txt",
    "rules/allow_words.txt",
)


def escape_lone_surrogates(s):
    return SURROGATE_RE.sub(lambda m: f"\\u{ord(m.group(0)):04x}", s)


def sanitize_utf8_text(s):
    return SURROGATE_RE.sub("\ufffd", str(s if s is not None else ""))


def assert_safe_id(value, label="标识符"):
    s = str(value if value is not None else "").strip()
    if not SAFE_ID_RE.match(s):
        raise ValueError(f'{label} "{value}" 非法：仅允许字母数字开头，由字母、数字、下划线或短横线组成（1–64 字符）')
    return s


def safe_child_path(base_dir, leaf_name, label="文件名"):
    leaf = str(leaf_name if leaf_name is not None else "").strip()
    if not leaf or leaf.startswith(".") or "/" in leaf or "\\" in leaf or "\0" in leaf:
        raise ValueError(f'{label} "{leaf_name}" 含非法路径字符')
    raw_parent = Path(os.path.abspath(str(base_dir)))
    if raw_parent.is_symlink() and str(raw_parent) not in OS_ROOT_SYMLINKS:
        raise ValueError(f'{label}父目录 "{base_dir}" 不允许为符号链接')
    if raw_parent.exists() and not raw_parent.is_dir():
        raise ValueError(f'{label}父路径 "{base_dir}" 不是有效目录')

    raw_full = raw_parent / leaf
    if raw_full.parent != raw_parent:
        raise ValueError(f'{label} "{leaf_name}" 越出目标目录边界')
    if raw_full.is_symlink():
        raise ValueError(f'{label} "{leaf_name}" 不允许为符号链接')

    if raw_parent.exists() and raw_full.exists():
        real_parent = raw_parent.resolve()
        real_full = raw_full.resolve()
        if real_full.parent != real_parent:
            raise ValueError(f'{label} "{leaf_name}" 真实路径越出目标目录边界')
    return raw_full


def atomic_write_json(target_path, obj):
    target = Path(os.path.abspath(str(target_path)))
    if target.is_symlink():
        raise ValueError(f"目标文件不允许为符号链接: {target_path}")
    if target.parent.is_symlink() and str(target.parent) not in OS_ROOT_SYMLINKS:
        raise ValueError(f"目标父目录不允许为符号链接: {target.parent}")
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.parent / f".tmp-{os.getpid()}-{time.time_ns()}-{os.urandom(4).hex()}"
    try:
        serialized = escape_lone_surrogates(json.dumps(obj, ensure_ascii=False, indent=2)) + "\n"
        tmp.write_text(serialized, encoding="utf-8")
        os.replace(tmp, target)
    except Exception:
        if tmp.exists():
            try:
                tmp.unlink()
            except OSError:
                pass
        raise


def _parse_double_quoted(val):
    out = []
    i = 1
    while i < len(val):
        ch = val[i]
        if ch == "\\" and i + 1 < len(val):
            nxt = val[i + 1]
            if nxt == "n":
                out.append("\n")
            elif nxt == "r":
                out.append("\r")
            elif nxt == "t":
                out.append("\t")
            elif nxt in ('"', "\\"):
                out.append(nxt)
            else:
                out.append("\\" + nxt)
            i += 2
            continue
        if ch == '"':
            return "".join(out)
        out.append(ch)
        i += 1
    return val


def parse_env_file(path):
    data = {}
    if not path.exists():
        return data
    text = path.read_text(encoding="utf-8").lstrip("\ufeff")
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export ") or line.startswith("export\t"):
            line = line[6:].strip()
        if "=" not in line:
            continue
        k, v = line.split("=", 1)
        key = k.strip()
        if not key:
            continue
        v = v.strip()
        if len(v) >= 2 and v.startswith('"'):
            parsed_val = _parse_double_quoted(v)
        elif len(v) >= 2 and v.startswith("'") and "'" in v[1:]:
            parsed_val = v[1 : v.index("'", 1)]
        else:
            parsed_val = v.split("#", 1)[0].strip()
        data[key] = parsed_val
    return data


def _parse_int_opt(raw_val, name, min_val=0):
    if isinstance(raw_val, bool):
        raise ValueError(f"{name} 必须是整数，不能是布尔值")
    s = str(raw_val).strip()
    if not re.match(r"^-?\d+$", s):
        raise ValueError(f'{name} 必须是整数，当前为 "{raw_val}"')
    val = int(s)
    if val < min_val:
        raise ValueError(f"{name} 必须 >= {min_val}，当前为 {val}")
    return val


def resolve_root(wf_args):
    if wf_args.get("repo_root"):
        return Path(wf_args["repo_root"]).expanduser().resolve()
    cwd = Path(os.getcwd()).resolve()
    if (cwd / "cli.mjs").exists():
        return cwd
    if "__file__" in globals():
        cand = Path(__file__).resolve().parent.parent
        if (cand / "cli.mjs").exists():
            return cand
    raise RuntimeError(f"无法定位项目根目录（cli.mjs 不在 {cwd}），请在 Cwd 或 Args.repo_root 指定")


def load_settings(root, wf_args):
    cfg = parse_env_file(root / ".env.example")
    cfg.update(parse_env_file(root / ".env"))
    for k in list(cfg.keys()):
        if k in os.environ:
            cfg[k] = os.environ[k]
    data_dir_raw = str(wf_args["data_dir"] if wf_args.get("data_dir") is not None else cfg["DATA_DIR"]).strip()
    if not data_dir_raw:
        raise ValueError("配置 DATA_DIR 不能为空")
    data_dir = Path(data_dir_raw).expanduser()
    if not data_dir.is_absolute():
        data_dir = (root / data_dir).resolve()
    else:
        data_dir = data_dir.resolve()
    if data_dir == root.resolve():
        raise ValueError("配置 DATA_DIR 不能指向仓库根目录")

    raw_chunk = wf_args["chunk"] if wf_args.get("chunk") is not None else cfg["CHUNK"]
    raw_repair = wf_args["max_repair"] if wf_args.get("max_repair") is not None else cfg["MAX_REPAIR"]

    default_sale_mode = str(cfg.get("DEFAULT_SALE_MODE") or "spot").strip().lower()
    if default_sale_mode not in SALE_MODES:
        raise ValueError(f'配置 DEFAULT_SALE_MODE 只能是 {" / ".join(SALE_MODES)}，当前为 "{default_sale_mode}"')

    return {
        "data_dir": data_dir,
        "default_sale_mode": default_sale_mode,
        "agent_type": str(wf_args.get("agent_type") or cfg["AGENT_TYPE"]).strip(),
        "agent_model": str(wf_args.get("agent_model") or cfg["AGENT_MODEL"]).strip(),
        "chunk": _parse_int_opt(raw_chunk, "chunk", 1),
        "max_repair": _parse_int_opt(raw_repair, "max_repair", 0),
        "search_max": _parse_int_opt(cfg["SEARCH_MAX"], "SEARCH_MAX", 0),
        "max_images": _parse_int_opt(cfg["MAX_IMAGES"], "MAX_IMAGES", 0),
        "title_max_weighted": _parse_int_opt(cfg["TITLE_MAX_WEIGHTED"], "TITLE_MAX_WEIGHTED", 1),
        "title_max_length": _parse_int_opt(cfg["TITLE_MAX_LENGTH"], "TITLE_MAX_LENGTH", 1),
        "title_front_chars": _parse_int_opt(cfg["TITLE_FRONT_CHARS"], "TITLE_FRONT_CHARS", 1),
        "title_count": _parse_int_opt(cfg["TITLE_COUNT"], "TITLE_COUNT", 1),
        "sticker_count": _parse_int_opt(cfg["STICKER_COUNT"], "STICKER_COUNT", 1),
        "sticker_max_chars": _parse_int_opt(cfg["STICKER_MAX_CHARS"], "STICKER_MAX_CHARS", 1),
        "hashtag_min": _parse_int_opt(cfg["HASHTAG_MIN"], "HASHTAG_MIN", 1),
        "hashtag_max": _parse_int_opt(cfg["HASHTAG_MAX"], "HASHTAG_MAX", 1),
        "keyword_min": _parse_int_opt(cfg["KEYWORD_MIN"], "KEYWORD_MIN", 1),
        "keyword_max": _parse_int_opt(cfg["KEYWORD_MAX"], "KEYWORD_MAX", 1),
        "content_min": _parse_int_opt(cfg["CONTENT_MIN"], "CONTENT_MIN", 5),
        "content_max": _parse_int_opt(cfg["CONTENT_MAX"], "CONTENT_MAX", 5),
    }


def compute_spec_digest(root, cfg):
    h = hashlib.sha256()
    for rel in SPEC_FILES:
        h.update((rel + "\0").encode("utf-8"))
        raw_bytes = (root / rel).read_bytes()
        content = re.sub(r"\r\n?", "\n", raw_bytes.decode("utf-8"))
        h.update((content + "\0").encode("utf-8"))
    limits = ",".join(
        str(cfg[k])
        for k in (
            "title_max_weighted",
            "title_max_length",
            "title_front_chars",
            "title_count",
            "sticker_count",
            "sticker_max_chars",
            "hashtag_min",
            "hashtag_max",
            "keyword_min",
            "keyword_max",
            "search_max",
            "max_images",
            "content_min",
            "content_max",
        )
    )
    h.update(f"limits:{limits}".encode("utf-8"))
    return h.hexdigest()


def is_safe_local_image(file_path, cache_dir=None):
    if not isinstance(file_path, str) or not file_path.strip() or "\0" in file_path:
        return False
    try:
        raw_p = Path(os.path.abspath(file_path))
        if raw_p.is_symlink() or not raw_p.exists() or not raw_p.is_file():
            return False
        if raw_p.parent.is_symlink() or not raw_p.parent.is_dir():
            return False
        if cache_dir is not None:
            raw_cache = Path(os.path.abspath(str(cache_dir)))
            if not raw_cache.exists() or raw_cache.is_symlink() or not raw_cache.is_dir():
                return False
            real_cache = str(raw_cache.resolve())
            real_file = str(raw_p.resolve())
            if not real_file.startswith(real_cache + os.sep):
                return False
        return True
    except OSError:
        return False


def resolve_sale_mode(batch_dir, cfg, wf_args):
    raw = wf_args.get("sale_mode")
    if raw is None:
        meta_path = safe_child_path(batch_dir, "batch-meta.json", "批次元数据文件")
        if meta_path.exists():
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
            if isinstance(meta, dict) and meta.get("sale_mode"):
                raw = meta["sale_mode"]
    mode = str(raw if raw is not None else cfg["default_sale_mode"]).strip().lower()
    if mode not in SALE_MODES:
        raise ValueError(f'售卖模式 sale_mode 只能是 {" / ".join(SALE_MODES)}，当前为 "{mode}"')
    return mode


def _normalize_price_jpy(raw_val):
    if isinstance(raw_val, bool) or not isinstance(raw_val, (int, float)):
        return None
    if not math.isfinite(raw_val):
        return None
    if isinstance(raw_val, float) and raw_val.is_integer():
        return int(raw_val)
    return raw_val


def compute_input_fingerprint(product, spec_digest, cache_dir=None, sale_mode="spot"):
    local_hashes = []
    for p_str in product.get("local_images") or []:
        if is_safe_local_image(p_str, cache_dir):
            local_hashes.append(hashlib.sha256(Path(p_str).read_bytes()).hexdigest())
        else:
            local_hashes.append(f"missing:{p_str}")
    norm_mode = str(sale_mode or "spot").strip().lower() or "spot"
    payload = {
        "image_urls": product.get("image_urls") or [],
        "local_image_sha256s": local_hashes,
        "name": product.get("name") or "",
        "official_excerpt": product.get("official_excerpt") or "",
        "price_jpy": _normalize_price_jpy(product.get("price_jpy")),
        "product_url": product.get("product_url") or "",
        "sale_mode": norm_mode,
        "spec_digest": spec_digest,
    }
    canonical = escape_lone_surrogates(json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False))
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def validate_seo_copy_shape(copy):
    if not isinstance(copy, dict):
        return False
    facts = copy.get("facts")
    if not isinstance(facts, dict) or not all(isinstance(facts.get(k), str) for k in FACT_KEYS):
        return False
    cat = copy.get("category")
    if not isinstance(cat, dict) or not isinstance(cat.get("suggestion"), str):
        return False
    if not isinstance(cat.get("attributes"), list) or not all(isinstance(x, str) for x in cat["attributes"]):
        return False
    for arr_key in ("cover_stickers", "hashtags", "uncertain_points", "risk_flags"):
        val = copy.get(arr_key)
        if not isinstance(val, list) or not all(isinstance(x, str) for x in val):
            return False
    titles = copy.get("titles")
    if not isinstance(titles, list) or not titles:
        return False
    for t in titles:
        if not isinstance(t, dict) or not isinstance(t.get("text"), str) or t.get("intent") not in TITLE_INTENTS:
            return False
    if not isinstance(copy.get("body"), str) or not copy["body"].strip():
        return False
    kw = copy.get("keywords")
    if not isinstance(kw, dict):
        return False
    for k in ("core", "slang", "longtail"):
        if not isinstance(kw.get(k), list) or not all(isinstance(x, str) for x in kw[k]):
            return False
    if "needs_censor" in copy and not isinstance(copy["needs_censor"], bool):
        return False
    if "censor_reason" in copy and not isinstance(copy["censor_reason"], str):
        return False
    return True


def run_node_check(root, copy_obj, data_dir, sale_mode="spot"):
    env = dict(os.environ)
    env["DATA_DIR"] = str(data_dir)
    stdin_payload = escape_lone_surrogates(json.dumps(copy_obj, ensure_ascii=False))
    proc = subprocess.run(
        ["node", str(root / "cli.mjs"), "check", "--mode", sale_mode, "--input", "-"],
        input=stdin_payload,
        text=True,
        capture_output=True,
        cwd=str(root),
        env=env,
        timeout=30,
    )
    stdout_str = (proc.stdout or "").strip()
    stderr_str = (proc.stderr or "").strip()
    if stdout_str:
        try:
            parsed = json.loads(stdout_str)
            if isinstance(parsed, dict) and isinstance(parsed.get("violations"), list):
                return parsed
        except Exception:
            pass
    details = " | ".join(part for part in (stderr_str, stdout_str) if part) or f"exit={proc.returncode}"
    raise RuntimeError(f"cli.mjs check 执行异常 (code={proc.returncode}): {details}")


def build_product_brief(product, cache_dir=None, sale_mode="spot"):
    mode_label = "preorder（日本官方渠道提前预定/预售）" if sale_mode == "preorder" else "spot（回国现货）"
    lines = [
        "## 待生成商品输入",
        f"- 货源 ID: {sanitize_utf8_text(product['source_id'])}",
        f"- 本批次售卖模式: {mode_label}",
        f"- 系统品名: {sanitize_utf8_text(product['name'])}",
    ]
    price_jpy = _normalize_price_jpy(product.get("price_jpy"))
    if price_jpy is not None and price_jpy > 0:
        lines.append(f"- 货源登记日元原价: {price_jpy} 日元（来自系统记录，可直接参考）")
    lines.append(f"- 官网/参考链接: {sanitize_utf8_text(product.get('product_url') or '无')}")
    safe_imgs = [p for p in (product.get("local_images") or []) if is_safe_local_image(p, cache_dir)]
    if safe_imgs:
        lines.append("- 已缓存本地商品图片（请先用 read_file 查看）：")
        for p in safe_imgs:
            lines.append(f"  - {sanitize_utf8_text(p)}")
    elif product.get("image_urls"):
        lines.append(f"- 远程图片数量: {len(product['image_urls'])}（本地缓存不可用，请基于品名与摘要检索）")
    else:
        lines.append("- 商品图片: 无")

    excerpt = sanitize_utf8_text(product.get("official_excerpt") or "").strip()
    lines.append(f"\n### 官网页面预抓取摘要\n{excerpt if excerpt else '（未抓取到正文，请按需调用 search_web 检索）'}")
    return "\n".join(lines)


def mock_turn(product, mode, round_idx):
    if mode not in VALID_MOCK_MODES:
        raise ValueError(f'未知 mock_mode "{mode}"，仅支持 {", ".join(sorted(VALID_MOCK_MODES))}')
    if mode == "agent_error":
        raise RuntimeError("模拟子代理超时或拒绝响应")
    if mode == "bad_schema":
        return {"broken": True}
    raw_name = sanitize_utf8_text(product["name"])
    safe_body_name = re.sub(r"\d{6,}", lambda m: ".".join(m.group(0)[i : i + 4] for i in range(0, len(m.group(0)), 4)), raw_name)
    base = {
        "facts": {
            "brand_or_ip": "碧蓝档案",
            "official_name": raw_name,
            "spec": "约 15cm 亚克力含底座",
            "official_price": "[待核实]",
            "event": "场贩限定",
        },
        "category": {"suggestion": "模玩动漫 / 周边 / 立牌", "attributes": ["IP: 碧蓝档案", "材质: 亚克力"]},
        "cover_stickers": ["日版正版周边", "细节实拍可验"],
        "titles": [
            {"intent": "precise", "text": "碧蓝档案日版正版亚克力立牌 全新未拆官谷周边"},
            {"intent": "scarcity", "text": "碧蓝档案场贩限定角色立牌 全新未拆日谷收藏"},
            {"intent": "scene", "text": "碧蓝档案桌面摆件亚克力立牌 全新正版痛包谷子"},
        ],
        "body": (
            f"日本购入多出一件，{safe_body_name}正版周边转给同好。\n\n"
            "规格：亚克力立牌含底座，成色[待填：如 全新未拆]，官方原价[待核实]。\n\n"
            "支持拍版标与细节图核对，需要请点右下角“我想要”私聊确认余量。"
        ),
        "hashtags": ["#碧蓝档案", "#日谷", "#亚克力立牌"],
        "keywords": {
            "core": ["碧蓝档案", "蔚蓝档案", "亚克力立牌", "日版官谷"],
            "slang": ["BA周边", "日谷现货", "官周立牌"],
            "longtail": ["场贩限定周边", "全新未拆立牌", "桌面立牌摆件"],
        },
        "uncertain_points": ["具体角色批次待核对实物封面"],
        "risk_flags": ["疑似超长预售无现货商品"] if mode == "risk_flag" else [],
        "needs_censor": mode == "needs_censor",
        "censor_reason": "主图角色上身裸露区域需打码" if mode == "needs_censor" else "",
    }
    if mode == "exhaust_repair" or (mode == "repair_then_ok" and round_idx == 0):
        base["titles"][0]["text"] = "碧蓝档案全网最低价" + ("超长修饰词" * 7)
        base["body"] += "\n加vx看大图"
    return base


wf_args = args if "args" in globals() and isinstance(args, dict) else {}
raw_batch = wf_args.get("batch")
if not raw_batch:
    raise ValueError("请在 Args 中传入 batch（例如 {'batch': 'project-1'}）")

batch = assert_safe_id(raw_batch, "批次名")
ROOT = resolve_root(wf_args)
CFG = load_settings(ROOT, wf_args)
SPEC_DIGEST = compute_spec_digest(ROOT, CFG)
BATCH_DIR = safe_child_path(CFG["data_dir"], batch, "批次名")
PRODUCTS_PATH = safe_child_path(BATCH_DIR, "products.jsonl", "商品列表文件")
CACHE_DIR = safe_child_path(BATCH_DIR, "cache", "缓存目录")
SALE_MODE = resolve_sale_mode(BATCH_DIR, CFG, wf_args)

force = bool(wf_args.get("force", False))
mock = bool(wf_args.get("mock", False))
raw_mock_modes = wf_args.get("mock_modes") or {}
if not isinstance(raw_mock_modes, dict):
    raise ValueError("mock_modes 必须是字典")
mock_modes = {str(k).strip(): v for k, v in raw_mock_modes.items()}
for m_sid, m_val in mock_modes.items():
    if m_val not in VALID_MOCK_MODES:
        raise ValueError(f'mock_modes["{m_sid}"] 值 "{m_val}" 非法，仅支持 {", ".join(sorted(VALID_MOCK_MODES))}')

# mock 产物物理隔离到 mock_gen/，绝不污染正式 gen/
OUT_DIR = safe_child_path(BATCH_DIR, "mock_gen" if mock else "gen", "生成目录")
OUT_DIR.mkdir(parents=True, exist_ok=True)

if not PRODUCTS_PATH.exists():
    raise FileNotFoundError(f"未找到 {PRODUCTS_PATH}，请先运行 node cli.mjs fetch --batch {batch} ...")

COPY_SCHEMA = json.loads((ROOT / "schema" / "seo_copy.schema.json").read_text(encoding="utf-8"))
SEO_PROMPT = (ROOT / "prompts" / "seo_agent.md").read_text(encoding="utf-8").strip()
ADAPTER_PROMPT = (ROOT / "prompts" / "batch_adapter.md").read_text(encoding="utf-8").strip().format(
    mode_instructions=MODE_INSTRUCTIONS[SALE_MODE], **CFG
)
REPAIR_TEMPLATE = (ROOT / "prompts" / "repair.md").read_text(encoding="utf-8").strip()
STANDING_INSTRUCTIONS = f"{SEO_PROMPT}\n\n---\n\n{ADAPTER_PROMPT}"

all_products = [json.loads(line) for line in PRODUCTS_PATH.read_text(encoding="utf-8").lstrip("\ufeff").splitlines() if line.strip()]
seen_product_ids = set()
for prod in all_products:
    sid_check = assert_safe_id(prod.get("source_id"), "products.jsonl source_id")
    if sid_check in seen_product_ids:
        raise ValueError(f"products.jsonl 中存在重复 source_id: {sid_check}")
    seen_product_ids.add(sid_check)

limit = wf_args.get("limit")
if limit is not None:
    limit_int = _parse_int_opt(limit, "limit", 1)
    all_products = all_products[:limit_int]

todo = []
skipped_ok = 0
for prod in all_products:
    sid = assert_safe_id(prod.get("source_id"), "source_id")
    effective_mock_mode = (mock_modes.get(sid) or prod.get("mock_mode") or "ok") if mock else None
    if mock and effective_mock_mode not in VALID_MOCK_MODES:
        raise ValueError(f'商品 {sid} 的 mock_mode "{effective_mock_mode}" 非法')
    fp = compute_input_fingerprint(prod, SPEC_DIGEST, CACHE_DIR if CACHE_DIR.exists() else None, SALE_MODE)
    existing_file = safe_child_path(OUT_DIR, f"{sid}.json", "生成结果文件")
    can_skip_mock = (not mock) or (effective_mock_mode == "ok")
    if not force and can_skip_mock and existing_file.exists():
        try:
            existing = json.loads(existing_file.read_text(encoding="utf-8"))
            gen_str = str(existing.get("generator") or "")
            valid_gen = (gen_str == "mock") if mock else (bool(gen_str) and not gen_str.startswith("mock"))
            rounds_ok = isinstance(existing.get("rounds"), int) and not isinstance(existing.get("rounds"), bool) and existing["rounds"] >= 0
            dur_ok = isinstance(existing.get("duration_ms"), int) and not isinstance(existing.get("duration_ms"), bool) and existing["duration_ms"] >= 0
            if (
                str(existing.get("source_id") or "") == sid
                and existing.get("status") == "ok"
                and existing.get("input_fingerprint") == fp
                and valid_gen
                and rounds_ok
                and dur_ok
                and validate_seo_copy_shape(existing.get("copy"))
            ):
                skipped_ok += 1
                continue
        except Exception:
            pass
    todo.append((prod, fp))

log(f"批次 {batch} (mode={SALE_MODE}): 共 {len(all_products)} 件，跳过指纹匹配的已完成(ok) {skipped_ok} 件，本次待处理 {len(todo)} 件 (mock={mock})")


async def process_one(entry):
    product, fp = entry
    sid = assert_safe_id(product["source_id"], "source_id")
    started = time.monotonic()
    rounds = 0
    last_valid_copy = None
    last_valid_check = None
    last_check = None
    worker = None
    generator_tag = "mock" if mock else f"antigravity-workflow:{CFG['agent_type']}:{CFG['agent_model']}"
    try:
        if not mock:
            worker = agent(
                STANDING_INSTRUCTIONS,
                role=f"SEO #{sid} {sanitize_utf8_text(product['name'])[:18]}",
                type_name=CFG["agent_type"],
                model=CFG["agent_model"],
            )
        prompt = build_product_brief(product, CACHE_DIR if CACHE_DIR.exists() else None, SALE_MODE)
        status = "failed"
        error_msg = None
        for round_idx in range(CFG["max_repair"] + 1):
            rounds += 1
            if mock:
                mode = mock_modes.get(sid) or product.get("mock_mode") or "ok"
                raw_copy = mock_turn(product, mode, round_idx)
            else:
                raw_copy = await worker(prompt, schema=COPY_SCHEMA)

            checked = run_node_check(ROOT, raw_copy, CFG["data_dir"], SALE_MODE)
            has_schema_err = any(v.get("code") == "SCHEMA" for v in checked["violations"])
            cur_check = {"violations": checked["violations"], "warnings": checked["warnings"]}
            last_check = cur_check
            if not has_schema_err:
                last_valid_copy = checked["copy"]
                last_valid_check = cur_check

            if not checked["violations"]:
                status = checked["status"]
                break
            if round_idx < CFG["max_repair"]:
                viol_lines = "\n".join(f"- [{v['code']}] {v['field']}: {v['detail']}" for v in checked["violations"])
                prompt = REPAIR_TEMPLATE.format(violations=viol_lines, **CFG)
            elif last_valid_copy is not None:
                status = "needs_review"
            else:
                status = "failed"
                error_msg = "生成结果未通过 Schema 校验: " + "；".join(v["detail"] for v in checked["violations"])

        result = {
            "source_id": sid,
            "status": status,
            "input_fingerprint": fp,
            "copy": last_valid_copy if status != "failed" else None,
            "check": last_valid_check if (status != "failed" and last_valid_check is not None) else last_check,
            "rounds": rounds,
            "duration_ms": int((time.monotonic() - started) * 1000),
            "generator": generator_tag,
            "error": error_msg,
            "created_at": datetime.now(timezone.utc).isoformat(),
        }
    except Exception as exc:
        result = {
            "source_id": sid,
            "status": "failed",
            "input_fingerprint": fp,
            "copy": None,
            "check": last_check,
            "rounds": max(1, rounds),
            "duration_ms": int((time.monotonic() - started) * 1000),
            "generator": generator_tag,
            "error": sanitize_utf8_text(exc),
            "created_at": datetime.now(timezone.utc).isoformat(),
        }
    finally:
        if worker is not None:
            del worker

    dest = safe_child_path(OUT_DIR, f"{sid}.json", "生成结果文件")
    atomic_write_json(dest, result)
    log(f"  [{result['status']}] #{sid} rounds={result['rounds']} ({result['duration_ms']}ms)" + (f" err={result['error']}" if result["error"] else ""))
    return {"source_id": sid, "status": result["status"], "rounds": result["rounds"]}


outcomes = []
for start_i in range(0, len(todo), CFG["chunk"]):
    chunk_items = todo[start_i : start_i + CFG["chunk"]]
    phase(f"生成分块 {start_i + 1}..{start_i + len(chunk_items)} / {len(todo)}")
    batch_res = await parallel(chunk_items, process_one)
    outcomes.extend(batch_res)

summary = {
    "batch": batch,
    "sale_mode": SALE_MODE,
    "mock": mock,
    "output_dir": str(OUT_DIR),
    "total": len(all_products),
    "skipped_ok": skipped_ok,
    "processed": len(outcomes),
    "ok": sum(1 for r in outcomes if r["status"] == "ok"),
    "needs_review": sum(1 for r in outcomes if r["status"] == "needs_review"),
    "failed": sum(1 for r in outcomes if r["status"] == "failed"),
}
print(json.dumps(summary, ensure_ascii=False))
