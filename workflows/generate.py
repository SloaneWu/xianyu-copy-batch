# Antigravity run_workflow 入口脚本：分块并发调度只读 research 子代理生成闲鱼 SEO 文案，支持 mock_gen 物理隔离、输入指纹校验与原子写断点。
import hashlib
import json
import os
import re
import subprocess
import time
from datetime import datetime, timezone
from pathlib import Path

SAFE_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$")
SPEC_FILES = (
    "schema/seo_copy.schema.json",
    "prompts/seo_agent.md",
    "prompts/batch_adapter.md",
    "prompts/repair.md",
    "rules/banned_words.txt",
    "rules/allow_words.txt",
)


def assert_safe_id(value, label="标识符"):
    s = str(value if value is not None else "").strip()
    if not SAFE_ID_RE.match(s):
        raise ValueError(f'{label} "{value}" 非法：仅允许字母数字开头，由字母、数字、下划线或短横线组成（1–64 字符）')
    return s


def safe_child_path(base_dir, leaf_name, label="文件名"):
    leaf = str(leaf_name if leaf_name is not None else "").strip()
    if not leaf or leaf.startswith(".") or "/" in leaf or "\\" in leaf or "\0" in leaf:
        raise ValueError(f'{label} "{leaf_name}" 含非法路径字符')
    parent = Path(base_dir).resolve()
    full = (parent / leaf).resolve()
    if full.parent != parent:
        raise ValueError(f'{label} "{leaf_name}" 越出目标目录边界')
    return full


def atomic_write_json(target_path, obj):
    target = Path(target_path)
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.parent / f".tmp-{os.getpid()}-{time.time_ns()}"
    try:
        tmp.write_text(json.dumps(obj, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        os.replace(tmp, target)
    except Exception:
        if tmp.exists():
            try:
                tmp.unlink()
            except OSError:
                pass
        raise


def parse_env_file(path):
    data = {}
    if not path.exists():
        return data
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        v = v.strip()
        if len(v) >= 2 and v[0] == v[-1] and v[0] in ("'", '"'):
            v = v[1:-1]
        data[k.strip()] = v
    return data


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
    data_dir_raw = wf_args.get("data_dir") or cfg["DATA_DIR"]
    data_dir = Path(data_dir_raw).expanduser()
    if not data_dir.is_absolute():
        data_dir = (root / data_dir).resolve()
    return {
        "data_dir": data_dir,
        "agent_type": wf_args.get("agent_type") or cfg["AGENT_TYPE"],
        "agent_model": wf_args.get("agent_model") or cfg["AGENT_MODEL"],
        "chunk": max(1, int(wf_args.get("chunk") or cfg["CHUNK"])),
        "max_repair": max(0, int(wf_args.get("max_repair") if "max_repair" in wf_args else cfg["MAX_REPAIR"])),
        "search_max": int(cfg["SEARCH_MAX"]),
        "title_max_weighted": int(cfg["TITLE_MAX_WEIGHTED"]),
        "title_max_length": int(cfg["TITLE_MAX_LENGTH"]),
        "title_front_chars": int(cfg["TITLE_FRONT_CHARS"]),
        "title_count": int(cfg["TITLE_COUNT"]),
        "sticker_count": int(cfg["STICKER_COUNT"]),
        "sticker_max_chars": int(cfg["STICKER_MAX_CHARS"]),
        "hashtag_min": int(cfg["HASHTAG_MIN"]),
        "hashtag_max": int(cfg["HASHTAG_MAX"]),
        "keyword_min": int(cfg["KEYWORD_MIN"]),
        "keyword_max": int(cfg["KEYWORD_MAX"]),
    }


def compute_spec_digest(root, cfg):
    h = hashlib.sha256()
    for rel in SPEC_FILES:
        h.update((rel + "\0").encode("utf-8"))
        content = (root / rel).read_text(encoding="utf-8").replace("\r\n", "\n")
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
        )
    )
    h.update(f"limits:{limits}".encode("utf-8"))
    return h.hexdigest()


def compute_input_fingerprint(product, spec_digest):
    local_hashes = []
    for p_str in product.get("local_images") or []:
        p = Path(p_str)
        if p.exists() and p.is_file():
            local_hashes.append(hashlib.sha256(p.read_bytes()).hexdigest())
        else:
            local_hashes.append(f"missing:{p_str}")
    payload = {
        "image_urls": product.get("image_urls") or [],
        "local_image_sha256s": local_hashes,
        "name": product.get("name") or "",
        "official_excerpt": product.get("official_excerpt") or "",
        "product_url": product.get("product_url") or "",
        "spec_digest": spec_digest,
    }
    canonical = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def run_node_check(root, copy_obj, data_dir):
    env = dict(os.environ)
    env["DATA_DIR"] = str(data_dir)
    proc = subprocess.run(
        ["node", str(root / "cli.mjs"), "check", "--input", "-"],
        input=json.dumps(copy_obj, ensure_ascii=False),
        text=True,
        capture_output=True,
        cwd=str(root),
        env=env,
        timeout=30,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"cli.mjs check 执行异常: {proc.stderr or proc.stdout}")
    return json.loads(proc.stdout)


def build_product_brief(product):
    lines = [
        "## 待生成商品输入",
        f"- 货源 ID: {product['source_id']}",
        f"- 系统品名: {product['name']}",
        f"- 官网/参考链接: {product.get('product_url') or '无'}",
    ]
    local_imgs = product.get("local_images") or []
    if local_imgs:
        lines.append("- 已缓存本地商品图片（请先用 read_file 查看）：")
        for p in local_imgs:
            lines.append(f"  - {p}")
    elif product.get("image_urls"):
        lines.append(f"- 远程图片数量: {len(product['image_urls'])}（本地缓存不可用，请基于品名与摘要检索）")
    else:
        lines.append("- 商品图片: 无")

    excerpt = (product.get("official_excerpt") or "").strip()
    lines.append(f"\n### 官网页面预抓取摘要\n{excerpt if excerpt else '（未抓取到正文，请按需调用 search_web 检索）'}")
    return "\n".join(lines)


def mock_turn(product, mode, round_idx):
    if mode == "agent_error":
        raise RuntimeError("模拟子代理超时或拒绝响应")
    if mode == "bad_schema":
        return {"broken": True}
    name = product["name"]
    base = {
        "facts": {
            "brand_or_ip": "碧蓝档案",
            "official_name": name,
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
            f"日本购入多出一件，{name}正版周边转给同好。\n\n"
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
PRODUCTS_PATH = BATCH_DIR / "products.jsonl"

force = bool(wf_args.get("force", False))
mock = bool(wf_args.get("mock", False))
mock_modes = wf_args.get("mock_modes") or {}

# mock 产物物理隔离到 mock_gen/，绝不污染正式 gen/
OUT_DIR = (BATCH_DIR / "mock_gen") if mock else (BATCH_DIR / "gen")
OUT_DIR.mkdir(parents=True, exist_ok=True)

if not PRODUCTS_PATH.exists():
    raise FileNotFoundError(f"未找到 {PRODUCTS_PATH}，请先运行 node cli.mjs fetch --batch {batch} ...")

COPY_SCHEMA = json.loads((ROOT / "schema" / "seo_copy.schema.json").read_text(encoding="utf-8"))
SEO_PROMPT = (ROOT / "prompts" / "seo_agent.md").read_text(encoding="utf-8").strip()
ADAPTER_PROMPT = (ROOT / "prompts" / "batch_adapter.md").read_text(encoding="utf-8").strip().format(**CFG)
REPAIR_TEMPLATE = (ROOT / "prompts" / "repair.md").read_text(encoding="utf-8").strip()
STANDING_INSTRUCTIONS = f"{SEO_PROMPT}\n\n---\n\n{ADAPTER_PROMPT}"

all_products = [json.loads(line) for line in PRODUCTS_PATH.read_text(encoding="utf-8").splitlines() if line.strip()]
limit = wf_args.get("limit")
if limit is not None:
    all_products = all_products[: int(limit)]

todo = []
skipped_ok = 0
for prod in all_products:
    sid = assert_safe_id(prod.get("source_id"), "source_id")
    fp = compute_input_fingerprint(prod, SPEC_DIGEST)
    existing_file = safe_child_path(OUT_DIR, f"{sid}.json", "生成结果文件")
    if not force and existing_file.exists():
        try:
            existing = json.loads(existing_file.read_text(encoding="utf-8"))
            gen_str = str(existing.get("generator") or "")
            valid_gen = mock or (gen_str and not gen_str.startswith("mock"))
            if (
                existing.get("status") == "ok"
                and existing.get("input_fingerprint") == fp
                and valid_gen
                and isinstance(existing.get("copy"), dict)
            ):
                skipped_ok += 1
                continue
        except Exception:
            pass
    todo.append((prod, fp))

log(f"批次 {batch}: 共 {len(all_products)} 件，跳过指纹匹配的已完成(ok) {skipped_ok} 件，本次待处理 {len(todo)} 件 (mock={mock})")


async def process_one(entry):
    product, fp = entry
    sid = assert_safe_id(product["source_id"], "source_id")
    started = time.monotonic()
    rounds = 0
    last_valid_copy = None
    last_check = None
    worker = None
    generator_tag = "mock" if mock else f"antigravity-workflow:{CFG['agent_type']}:{CFG['agent_model']}"
    try:
        if not mock:
            worker = agent(
                STANDING_INSTRUCTIONS,
                role=f"SEO #{sid} {product['name'][:18]}",
                type_name=CFG["agent_type"],
                model=CFG["agent_model"],
            )
        prompt = build_product_brief(product)
        status = "failed"
        error_msg = None
        for round_idx in range(CFG["max_repair"] + 1):
            rounds += 1
            if mock:
                mode = mock_modes.get(sid) or product.get("mock_mode") or "ok"
                raw_copy = mock_turn(product, mode, round_idx)
            else:
                raw_copy = await worker(prompt, schema=COPY_SCHEMA)

            checked = run_node_check(ROOT, raw_copy, CFG["data_dir"])
            has_schema_err = any(v.get("code") == "SCHEMA" for v in checked["violations"])
            if not has_schema_err:
                last_valid_copy = checked["copy"]
            last_check = {"violations": checked["violations"], "warnings": checked["warnings"]}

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
            "copy": last_valid_copy,
            "check": last_check,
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
            "copy": last_valid_copy,
            "check": last_check,
            "rounds": max(1, rounds),
            "duration_ms": int((time.monotonic() - started) * 1000),
            "generator": generator_tag,
            "error": str(exc),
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
