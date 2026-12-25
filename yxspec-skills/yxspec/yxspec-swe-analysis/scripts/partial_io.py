"""partial_io.py — Shared partial-file parsing utilities.

Used by merger.py / verifier.py / pipeline.py to load
swe-swr-partial-domain-N.md files
from Workers and extract individual SWR blocks.

Schema of returned SWR block:
{
  "shard_id":  "domain-1",
  "temp_id":   "d1-SWR-FUN-T001",
  "cat":       "FUN",
  "seq":       1,
  "title":     "4G通信模组初始化与网络注册",
  "body":      "- **功能描述**: ...\n- **输入信息**: ...\n",
  "header_line": 23,
}
"""

from __future__ import annotations
import re
from pathlib import Path
from typing import Iterable

# Strip §SUMMARY (and anything after) — Worker summary lives in *-summary.md.
SUMMARY_SPLIT_RE = re.compile(r"\n#{1,3}\s+§\s*SUMMARY", flags=re.MULTILINE)

# SWR block header matches `### {temp_id}：{title}` or `### {temp_id}:{title}`.
# V2.4+ canonical categories are FUN/IF only. PERF/SAF/RES are accepted here
# for backward compatibility with legacy partials; merger auto-reclassifies them
# to FUN with a warning. Workers MUST NOT produce SAF/PERF/RES (C21 self-check).
# SWR block header — workers may emit `### {temp_id}：{title}` (canonical)
# or `#### {temp_id}：{title}` (V2.4 HTML-anchor style, see d3/d4/d8 反例).
# The (?:[Dd][0-9A-Za-z]+-SWR)-...-T\d+ pattern is specific enough that a
# `### ` / `#### ` 章节标题 never collides with an SWR header.
SWR_HEADER_RE = re.compile(
    r"^#{2,4} ((?:[Dd][0-9A-Za-z]+-SWR)-(?:FUN|PERF|SAF|IF|RES)-T\d{1,4})\s*[：:]\s*(.+?)\s*$",
    re.MULTILINE,
)

# Partial-internal category dividers (must be stripped from body during merge).
# V2.4+: FUN/IF are the only canonical chapters; 性能/安全/资源 dividers are
# legacy and must be stripped (V17 enforces zero stray dividers).
CAT_DIVIDER_RE = re.compile(
    r"^##\s+(?:\d+[\.、]\s*)?(?:功能|性能|安全|接口|资源)需求(?:（[A-Z]+）)?\s*$",
    re.MULTILINE,
)

# 任意 markdown 标题行（SWR 头之外的分节/域标题，如 `# 第4章：功能需求（FUN）`、
# `## 4.x 域标题`、`# 第5章（部分）：接口需求（IF）`）。这些行位于 SWR 头之间时会被
# 误带进上一 SWR 的 body（V12 章-类匹配因此报 238 mismatched）。SWR 头已被
# extract_swrs 切走作为分隔，body 内不再含 `-SWR-` 头，故剥所有 # 开头的标题行是安全的。
_TITLE_LINE_RE = re.compile(r"^#{1,6}\s+.*$", re.MULTILINE)


def load_partial_text(path: Path) -> str:
    """Read a partial file; cut everything from §SUMMARY onward."""
    text = path.read_text(encoding="utf-8")
    text = SUMMARY_SPLIT_RE.split(text, maxsplit=1)[0]
    return text.rstrip() + "\n"


def extract_swrs(shard_id: str, text: str) -> list[dict]:
    """Extract SWR blocks from a partial's text."""
    headers = list(SWR_HEADER_RE.finditer(text))
    swrs: list[dict] = []
    for i, h in enumerate(headers):
        start = h.end()
        end = headers[i + 1].start() if i + 1 < len(headers) else len(text)
        body = text[start:end].rstrip() + "\n"
        temp_id = h.group(1)
        title = h.group(2).strip()
        cat_m = re.search(r"-SWR-(FUN|PERF|SAF|IF|RES)-T", temp_id)
        if not cat_m:
            continue
        seq_m = re.search(r"-T(\d+)$", temp_id)
        swrs.append({
            "shard_id": shard_id,
            "temp_id": temp_id,
            "cat": cat_m.group(1),
            "seq": int(seq_m.group(1)) if seq_m else 0,
            "title": title,
            "body": body,
        })
    return swrs


def strip_category_dividers(body: str) -> str:
    """Remove partial-internal `## XXX需求(（X）)?` lines from a SWR body.

    Mandatory before assembling final SW-SRS — see SWE.1 swe-analysis 编排约定
    §0 原则 14 + Step 7 第 4 步 + Step 8 V17.
    """
    body = CAT_DIVIDER_RE.sub("", body)
    body = _TITLE_LINE_RE.sub("", body)
    body = re.sub(r"\n{3,}", "\n\n", body)  # collapse runs of blanks
    return body.rstrip() + "\n"


def load_all_partials(partial_dir: Path, shard_ids: Iterable[str]) -> list[dict]:
    """Load + extract SWRs from every swe-swr-partial-{shard_id}.md."""
    all_swrs: list[dict] = []
    for sid in shard_ids:
        p = partial_dir / f"swe-swr-partial-{sid}.md"
        if not p.exists():
            raise FileNotFoundError(f"Partial not found: {p}")
        text = load_partial_text(p)
        all_swrs.extend(extract_swrs(sid, text))
    return all_swrs


# ─────────────────────────────────────────────────────────────────────────
# Shared utilities (extracted to remove duplicates from merger / verifier).
# ─────────────────────────────────────────────────────────────────────────

# Default project path for sw_srs_pre_clarify.md — single source of truth.
# Override via config["paths"]["pre_clarify"] (planned but not yet wired).
PRE_CLARIFY_PATH = Path("project/inputs/clarify/sw_srs/sw_srs_pre_clarify.md")

# Canonical "数字+单位" unit alternation — single source of truth for every
# numeric-unit regex in the pipeline (verifier V21/V28, and the Worker
# self-checks C14/C18 documented in swe-analysis-worker.md must stay in lock-
# step with this list). Adding a new unit here is the only place to edit.
# Order matters: longer/multi-char units (kHz, Mbps...) must precede their
# shorter prefixes (Hz, s...) so the alternation doesn't short-circuit.
NUMERIC_UNIT_ALTS = (
    r"ms|毫秒|秒|分钟|min|小时|hour|s|"
    r"kHz|MHz|GHz|Hz|"
    r"km/h|m/s|cm|mm|"
    r"Mb/s|B/s|KB|MB|GB|TB|"
    r"mAh|mA|mV|A|V|"
    r"°C|℃|dB|"
    r"条/分|条/秒|帧/秒|fps|"
    r"%"
)

# Fallback PRD-ID pattern — single source of truth. Used only when prd_index.json
# lacks `prd_id_pattern` (parse-prd always sets it; this is defensive). Picked broad
# enough to cover common schemes (F-010001, REQ-1234); project-specific multi-segment
# IDs like REQ-F-010001 rely on the detected pattern, not this fallback.
# brief_gen / pipeline(gen-worker-prompts,verify) / merger MUST all use this constant
# so the口径 never drifts (previously brief_gen/pipeline used F-\d{6} while
# merger/verify used [A-Z]{1,5}-\d{4,6}).
# 修订依据 ISS-015②：该常量同时被 Python re 与 worker 自检的 gawk 消费
# （worker role prompt PRD_PATTERN → C8 自检正则）。gawk 不支持
# `\d`（POSIX ERE 无该转义，实测 gawk 5.4.0 报 "not a known regexp operator"
# 并退化为字面量 d → F-000123 匹配失败、误报 FAIL_C8）。故用 [0-9] 保持两处
# 语义一致且 POSIX 可移植。
DEFAULT_PRD_ID_PATTERN = r"[A-Z]{1,5}-[0-9]{4,6}"

# Canonical SWR field names — single source of truth for the 16-field (Worker)
# and 17-field (merger/verifier, +merger-injected 关联需求) schemas. Agent
# swe-analysis-worker.md 原则7 / C1 self-check / verifier.FIELDS must stay in
# lock-step with these.
SWR_FIELDS = [
    "功能描述", "输入信息", "前置条件", "处理规则", "预期输出", "流程逻辑",
    "异常处理", "安全要求", "接口依赖", "约束条件", "性能要求",
    "优先级", "ASIL等级", "上层追溯", "需求来源",
    # V2.17（闭环 1）：触发源 —— 结构化 token `BUS/MSG[/SIGNAL]`，可在
    # project/specs/protocols/*.json 中解析（V38 正向校验、V39 反向覆盖）。
    # 非信号驱动的 FUN 与 IF 填 N/A。刻意置于末位：merger 的「关联需求」按
    # 接口依赖(index 9) 定位插入，追加末位字段不扰动该定位逻辑。
    "触发源",
]
SWR_FIELDS_WITH_RELATED = SWR_FIELDS[:8] + ["接口依赖", "关联需求"] + SWR_FIELDS[9:]
# Sanity: 17 = 16 Worker 字段 + 关联需求（merger 注入，插在接口依赖之后）。


# Strip trailing version marker: _V1.0 / V1.0.18 / _A1.4.01（V 与 A 两种版本前缀，
# 下划线可选）。单一源 — config_gen._derive_project_meta 等消费方须复用本正则。
_VERSION_STRIP_RE = re.compile(r"_?[VA]\d+(?:\.\d+)*")


def split_doc_name(name: str) -> tuple[str, str]:
    """Split doc name into (base, version). Strips trailing .md.

    Examples:
      '蓝牙协议V1.0.18.md' → ('蓝牙协议', 'V1.0.18')
      '产品规格书_V1.0.md' → ('产品规格书', 'V1.0')
      '一线通_A1.4.01.md' → ('一线通', 'A1.4.01')
      '协议.md' → ('协议', '')
    """
    name = name.strip()
    if name.endswith(".md"):
        name = name[:-3]
    m = _VERSION_STRIP_RE.search(name)
    if m:
        return name[:m.start()].rstrip("_- "), m.group(0).lstrip("_-")
    return name, ""


# Backward-compat alias (internal previous name).
_split_doc_name = split_doc_name


def resolve_doc_path(parsed: str) -> Path | None:
    """把 config 中相对路径（``../inputs/parsed/...``）解析到实际存在的文件。

    约定解析方式（与 doc_mapper / verifier V27 一致）：先按原值（相对 cwd）查；
    不存在则剥一个 ``../`` 前缀拼 ``project/`` 再查。返回存在的 Path，否则 None。

    单一源 — 抽自 pipeline._gen_config_selfcheck / cmd_validate_config 的重复实现，
    doc_mapper / verifier 可后续改为复用本函数。
    """
    if not parsed:
        return None
    real = Path(parsed.lstrip("./").lstrip("../"))
    if real.exists():
        return real
    alt = Path("project") / Path(parsed.lstrip("./").replace("../", "", 1))
    return alt if alt.exists() else None


def alias_match(alias: str, src: str) -> bool:
    """Doc-name matching with version compatibility.

    Strategy:
      1. Strip .md and split each name into (base, version)
      2. For every markdown link text `[...](...)` in src, take the first
         whitespace-separated token as the candidate doc name
      3. Match when bases equal AND versions compatible
         (compatible = both equal OR either side missing)

    Fixes two bugs caught in second-round review:
      - 短名包含长名误判：'协议.md' vs '[通讯协议.md ...](path)' → bases differ → False
      - 同名不同版本误判：V1.0.18 vs V2.0.0 → versions differ, both non-empty → False
      - 但保留剥版本号能力：'产品规格书_V1.0.md' matches '[产品规格书 §3](path)'

    Used by merger.inject_protocol_anchors and verifier V34 to dedup citations.
    """
    a_base, a_ver = split_doc_name(alias)
    if not a_base:
        return False
    link_texts = re.findall(r"\[([^\]]+)\]\([^)]*\)", src)
    for lt in link_texts:
        first_token = lt.split(maxsplit=1)[0] if lt.split() else lt
        c_base, c_ver = split_doc_name(first_token)
        if c_base != a_base:
            continue
        # Version compatibility: both equal OR either missing
        if a_ver and c_ver and a_ver != c_ver:
            continue
        return True
    return False


# SWR body field regex — captures field name + value up to next field/anchor/heading.
_SWR_FIELD_RE = re.compile(
    r"-\s*\*\*([^*]+?)\*\*\s*[:：]\s*(.+?)"
    r"(?=\n- \*\*|\n<a |\n## |\n---|\Z)",
    re.DOTALL,
)


def extract_swr_fields(body: str) -> dict[str, str]:
    """Extract all `- **字段名**: value` fields from a SWR body to a dict.

    Returns {field_name_stripped: value_stripped}. Used to inspect 需求来源 /
    上层追溯 / 接口依赖 / 关联需求 etc. without writing one regex per call site.
    """
    return {
        m.group(1).strip(): m.group(2).strip()
        for m in _SWR_FIELD_RE.finditer(body)
    }


def split_swr_for_proto(body: str) -> tuple[str, str]:
    """Return (需求来源 value, body-text-without-traceability-fields).

    Used by inject_protocol_anchors (merger) and V34 (verifier) to scan
    body content for protocol codes/terms WHILE excluding the citation fields
    themselves (avoids self-match against existing citations).
    """
    fields = extract_swr_fields(body)
    src = fields.get("需求来源", "")
    rest = "\n".join(
        v for k, v in fields.items()
        if k not in ("需求来源", "上层追溯")
    )
    return src, rest
