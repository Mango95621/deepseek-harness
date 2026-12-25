"""verifier.py — Step 8 V1~V39 quality checks.

Reads:
  - SW-SRS output (markdown)
  - PRD file (for V7 coverage + V14 anchor reality)
  - prd_index.json (for `prd_id_pattern` — DOES NOT hardcode any project-
    specific regex; all PRD-ID matching uses the pattern detected by
    prd_parser at parse time)

Returns: dict with per-check pass/fail + summary; also writes a Markdown
verification report next to the SW-SRS.
"""

from __future__ import annotations
import json
import re
import urllib.parse
from pathlib import Path

from verify_swr_audit_partial_io import (alias_match, extract_swr_fields, NUMERIC_UNIT_ALTS,
                        DEFAULT_PRD_ID_PATTERN, SWR_FIELDS_WITH_RELATED)
# vendored（YAML→stdlib 改造）：文档相对路径解析收敛到随 cell 的 swr_io（= 旧 partial_io.resolve_doc_path）。
from swr_io import resolve_doc_path as _resolve_doc_path  # noqa: F401
import signal_index  # V2.17 触发源闭环（V38/V39）：协议信号索引单源模块（随包同目录）
import uiue_link  # V2.20 UIUE 交互单元闭环（V43~V45）：挂接矩阵 / 交互链解析单源模块（随包同目录）

CATS = ["FUN", "IF"]  # V2.4: SAF merged into FUN's 安全要求; PERF merged into FUN's 性能要求
FIELDS = SWR_FIELDS_WITH_RELATED  # 16 fields incl. merger-injected 关联需求; see partial_io
# V15 anti-fabrication keywords (V2.1 — strict speculation markers only).
# Note: "推算" / "估算" are legitimate engineering verbs ("由 len 推算 n"),
# NOT speculation; they are NOT in this list. Similarly "参考值" alone is OK
# (it can cite a PRD-defined default), only "参考值（推断）" is fabrication.
NAIVE_KW = [
    "业界惯例", "经验值", "典型值",
    "参考值（推断）", "参考值(推断)",
    "建议默认", "按经验",
    "推测",            # clear speculation
    "默认参考",        # clear speculation
    "应当合理",        # vague hedging without evidence
]


def slug(t: str) -> str:
    """GitHub-flavored anchor slug (matches `### N.N title` style)."""
    t = t.strip().lower()
    t = re.sub(r"[(){}（）\[\],，.]", "", t)
    t = re.sub(r"[~～]", "", t)
    t = re.sub(r"\s+", "-", t)
    return t


# ─────────────────────────────────────────────────────────────────────────
# Extracted V-check compute helpers (Step 3 refactor).
# Each returns (fail_count, examples) so verify() just wires the chk() call.
# Keeps verify() readable; can be unit-tested independently when pytest lands.
# ─────────────────────────────────────────────────────────────────────────

_V21_NUM_UNIT_RE = re.compile(
    r"(?<![\w./])(\d+(?:\.\d+)?\s*"
    r"(?:" + NUMERIC_UNIT_ALTS + r"))"
    r"(?![\w])"
)
_V21_BODY_FIELDS = ["功能描述", "处理规则", "预期输出", "异常处理",
                    "约束条件", "性能要求", "安全要求"]


def compute_v18(swr_blocks: list[str], spec_id: str,
                output_dir: Path) -> tuple[int, list[str]]:
    """V18 — every SWR's 需求来源 must contain a markdown link to a file that
    exists on disk under project/inputs/parsed, project/inputs/raw, or
    project/inputs/baselines."""
    import urllib.parse as _up
    fails, examples = 0, []
    for blk in swr_blocks:
        blk = re.split(r"\n#### ", blk, maxsplit=1)[0]
        hid_m = re.match(rf"#### ({spec_id}-SWR-[A-Z]+-\d{{4}})", blk)
        fid = hid_m.group(1) if hid_m else "?"
        src_m = re.search(r"\*\*需求来源\*\*\s*[:：]\s*(.+?)(?=\n- \*\*|\n#### |\n### |\Z)", blk, re.S)
        if not src_m or not src_m.group(1).strip():
            fails += 1
            if len(examples) < 3:
                examples.append(f"{fid}: missing 需求来源")
            continue
        links = re.findall(
            # V18 链接提取：兼容 `<.../>` 尖括号包裹且路径含 `)` 的文件名
            # （如「智能BMS一线通协议说明A1.3.3（正式).md」）。用 [^>\s] 排除 `>` 与空格
            # 而非 `[^)]`，使 `)` 可出现在路径内（如不配对括号），同时不失配链接文本。
            # 双轨产物落 specs/sw-srs/<track>/（3 级上行），单轨 2 级——前缀任意级兼容。
            r"\]\(<?((?:\.\./)+(?:inputs/(?:parsed|parsed_ui_ue|raw|baselines)|specs/parsed_ui_ue|baselines)/[^>]+?\.md)>?\)",
            src_m.group(1))
        if not links:
            fails += 1
            if len(examples) < 3:
                examples.append(f"{fid}: no inputs/parsed|parsed_ui_ue|raw|baselines link in 需求来源")
            continue
        any_exists = any(
            (output_dir / _up.unquote(link)).resolve().exists()
            for link in links
        )
        if not any_exists:
            fails += 1
            if len(examples) < 3:
                examples.append(
                    f"{fid}: 需求来源 link(s) {links[0][:60]}... not found on disk")
    return fails, examples


def compute_v21(swr_blocks_full: list[str],
                spec_id: str) -> tuple[int, list[str]]:
    """V21 — any '数字+单位' in critical body fields must have §/TBD/link citation."""
    fails, examples = 0, []
    for blk in swr_blocks_full:
        blk = re.split(r"\n#### ", blk, maxsplit=1)[0]
        hid_m = re.match(rf"#### ({spec_id}-SWR-[A-Z]+-\d{{4}})", blk)
        fid = hid_m.group(1) if hid_m else "?"
        for field in _V21_BODY_FIELDS:
            fpat = re.compile(
                rf"^- \*\*{field}\*\*\s*[:：]\s*(.+?)(?=^- \*\*|\Z)",
                re.MULTILINE | re.DOTALL)
            fm = fpat.search(blk)
            if not fm:
                continue
            val = fm.group(1)
            if val.strip().startswith("N/A"):
                continue
            nums = _V21_NUM_UNIT_RE.findall(val)
            if not nums:
                continue
            has_cite = (
                bool(re.search(r"§\S+", val))
                or "TBD-UNRESOLVED" in val
                or bool(re.search(r"\]\([^)]+\)", val))
            )
            if not has_cite:
                # V2.8 — fallback: check same SWR's 需求来源 field for a
                # § citation that could justify the numeric value.
                # Many Workers write the § reference once in 需求来源
                # and don't repeat it in every body field — the evidence
                # exists in the same SWR, just not the same field.
                src_m = re.search(
                    r"\*\*需求来源\*\*\s*[:：]\s*(.+?)(?=\n- \*\*|\Z)",
                    blk, re.DOTALL)
                src_has_cite = False
                if src_m:
                    src_val = src_m.group(1)
                    src_has_cite = bool(re.search(r"§\S+", src_val))
                if not src_has_cite:
                    fails += 1
                    if len(examples) < 3:
                        examples.append(f"{fid} [{field}]: {nums[0]} without citation")
    return fails, examples


def verify(output_path: Path, prd_path: Path, spec_id: str,
           prd_id_pattern: str, config_obj: dict | None = None,
           signal_binding_path: Path | None = None,
           uiue_matrix_path: Path | None = None) -> dict:
    """Run V1~V39 checks.

    `prd_id_pattern` must be supplied by caller (from prd_index.json) so we
    never hardcode a project-specific PRD-ID format.

    `config_obj` is the loaded project YAML config — required for V22
    (raw-doc coverage check). If None, V22 is skipped (reported as N/A).

    `signal_binding_path` — V39 信号反向覆盖的分母载体
    （project/config/signal-binding.json，gen-signal-binding 策略产出）；
    缺失时 V38/V39 按协议索引可用性降级（warn skip，不阻断）。
    """
    text = output_path.read_text(encoding="utf-8")
    prd = prd_path.read_text(encoding="utf-8")
    prd_id_re = re.compile(prd_id_pattern)

    results: list[dict] = []

    def chk(name: str, ok: bool, msg: str = "", severity: str = "fail"):
        results.append({"name": name, "pass": ok, "msg": msg,
                        "severity": severity})

    # V1 — categories present. Count only SWR definition headers
    # (^#### SPEC_ID-SWR-CAT-NNNN), not markdown link references or anchors.
    # Closes B5: original `re.findall(r"SWR-FUN-\d{4}", text)` inflated count
    # by including all references in 关联需求 / RTM / 上层追溯 fields.
    for cat in CATS:
        n = len(re.findall(
            rf"^#### {re.escape(spec_id)}-SWR-{cat}-\d{{4}}",
            text, re.MULTILINE))
        chk(f"V1[{cat}]", n > 0, f"{n} SWR definitions")

    # V1b — chapter grouping (only `####` block headers count; V2.4: 2 cats)
    order: list[str] = []
    for m in re.finditer(rf"^#### {spec_id}-SWR-(FUN|IF|SAF|PERF|RES)-\d{{4}}",
                         text, re.MULTILINE):
        if not order or order[-1] != m.group(1):
            order.append(m.group(1))
    distinct: list[str] = []
    seen: set[str] = set()
    for c in order:
        if c not in seen:
            seen.add(c)
            distinct.append(c)
    chk("V1b chapter grouping", len(order) == len(distinct),
        f"transitions={len(order)} distinct={len(distinct)} order={order}")

    # V2 — numeric continuity within each category. Count only SWR definition
    # headers (same basis as V1), not references: cross-track references such as
    # an MPU SWR-FUN-0301 cited from the MCU SRS would otherwise be counted as
    # local IDs and break continuity (UP-F11, 2026-10-09).
    for cat in CATS:
        nums = sorted(set(int(m) for m in re.findall(
            rf"^#### {re.escape(spec_id)}-SWR-{cat}-(\d{{4}})",
            text, re.MULTILINE)))
        expected = list(range(1, len(nums) + 1))
        chk(f"V2[{cat}]", nums == expected,
            f"count={len(nums)} range=0001..{nums[-1]:04d}" if nums else "0")

    # V3 — ASIL distribution (sanity)
    asil_counts: dict[str, int] = {}
    for m in re.finditer(r"\*\*ASIL等级\*\*:\s*([A-Za-z0-9\-]+)", text):
        v = m.group(1).strip()
        asil_counts[v] = asil_counts.get(v, 0) + 1
    chk("V3 ASIL distribution", True, f"{asil_counts}")

    # V4 — every SWR has non-empty, non-N/A 上层追溯 value.
    # B4 fix: original only counted field-presence (`^- **上层追溯**`), so a
    # SWR with `上层追溯: N/A` was counted as 'has traceability'. V20 catches
    # the orphan case via PRD-ID regex, but V4 should align with V20's intent.
    swr_count = len(re.findall(rf"^#### {spec_id}-SWR-", text, re.MULTILINE))
    trace_count = len(re.findall(
        r"^- \*\*上层追溯\*\*\s*[:：]\s*(?!N/A|n/a|None|none|-)",
        text, re.MULTILINE))
    chk("V4 traceability (上层追溯 non-empty + non-N/A)",
        swr_count == trace_count,
        f"SWR={swr_count} non-empty-traces={trace_count}")

    # V5 — every standard field present once per SWR
    # V2.14.1: 触发源 为 V2.17 新增字段；worker(V2.13.2-) 未产 → 整体缺失时降级 warn
    #（避免版本错位导致全量误 fail；缺口由 V38/V39 触发源闭环在升级后兜底）
    for f in FIELDS:
        n = len(re.findall(rf"^- \*\*{f}\*\*", text, re.MULTILINE))
        if f == "触发源" and n == 0:
            chk(f"V5[{f}]", True,
                f"{n}/{swr_count}（触发源字段整体缺失：worker V2.13.2 未产 V2.17 字段，降级 warn）",
                severity="warn")
        else:
            chk(f"V5[{f}]", n == swr_count, f"{n}/{swr_count}")

    # V7 — PRD coverage (uses prd_id_pattern from prd_index)
    # If config.domains explicitly enumerates prd_ids, use that as the
    # expected baseline (config drives scope; out-of-domain PRD-IDs are
    # treated as deliberately excluded). Otherwise fall back to all PRD-IDs
    # extracted from the PRD file.
    config_prd_ids: set[str] = set()
    if config_obj:
        for _d in config_obj.get("domains", []):
            for _pid in _d.get("prd_ids", []) or []:
                config_prd_ids.add(_pid)
    if config_prd_ids:
        prd_ids = config_prd_ids
    else:
        prd_ids = set(prd_id_re.findall(prd))
    covered = {fid for fid in prd_ids if fid in text}
    missing = prd_ids - covered
    chk("V7 PRD coverage", len(missing) == 0,
        f"covered {len(covered)}/{len(prd_ids)}; "
        f"missing={sorted(missing)[:5]}")

    # V8a/b — source-link path prefix
    src_links = len(re.findall(r"inputs/(?:parsed|parsed_ui_ue|raw)", text))
    wrong = len(re.findall(r"\]\(\.\./inputs/", text))
    chk("V8a source links count", src_links > 0, f"{src_links}")
    chk("V8b path prefix", wrong == 0,
        f"{wrong} wrong-prefix instances")

    # V9 — PRD trace IDs present (uses prd_id_pattern)
    prd_trace = len(prd_id_re.findall(text))
    chk("V9 PRD trace IDs", prd_trace >= swr_count,
        f"{prd_trace} ID references")

    # V10 — TBD count (info, not fail)
    tbd_count = len(re.findall(r"TBD-UNRESOLVED|\bTBD\b", text))
    chk("V10 TBD-UNRESOLVED", True,
        f"{tbd_count} TBDs (to resolve in SWE.2)")

    # V12 — chapter-category match (V2.4: §4 FUN / §5 IF)
    cur, fails = None, 0
    for line in text.splitlines():
        if re.match(r"^# 第4章", line): cur = "FUN"; continue
        if re.match(r"^# 第5章", line): cur = "IF"; continue
        if re.match(r"^# 第\d+章", line): cur = None; continue
        m = re.match(rf"^#### {spec_id}-SWR-(FUN|IF)-\d{{4}}",
                     line)
        if m and cur and m.group(1) != cur:
            fails += 1
    chk("V12 chapter-category match", fails == 0, f"{fails} mismatched")

    # V13 — FUN 接口依赖 field whitelist (V2.5 updated to accept new
    # markdown-link form produced by merger.normalize_interface_dep_field):
    #   - N/A
    #   - 见 ... (Worker pre-merge form, should not survive merge)
    #   - [SW-SRS-...](#...) (post-merge canonical form)
    # V32 enforces stricter regex on the link form. V13 stays here as a
    # lightweight prefix check for backward compatibility.
    fun_blocks = re.split(rf"(?=^#### {spec_id}-SWR-FUN-)",
                          text, flags=re.MULTILINE)[1:]
    v13_fails = 0
    for blk in fun_blocks:
        blk = re.split(r"\n#### ", blk, maxsplit=1)[0]
        for field in ["接口依赖"]:
            m = re.search(rf"- \*\*{field}\*\*\s*[:：]\s*(.+)", blk)
            if not m:
                continue
            val = m.group(1).strip()
            if (val.startswith("N/A") or val.startswith("n/a")
                or val.startswith("见 ") or val.startswith("见SW")
                or val.startswith("见D") or val.startswith("None")
                or val.startswith("（") or val.startswith("[")):
                continue
            v13_fails += 1
    chk("V13 FUN field-fill matrix (接口依赖 must be N/A or 见 IF-... or [SW-SRS-...](#))",
        v13_fails == 0,
        f"{v13_fails} violations")

    # V14 — anchor reality (PRD anchors referenced from SWR must exist)
    prd_anchors: set[str] = set()
    for m in re.finditer(r"^#+\s+(.+?)\s*$", prd, re.MULTILINE):
        prd_anchors.add(slug(m.group(1)))
    # V2.12.1：表格内 <a id="REQ-..."></a> 锚点标签同样有效（PRD.md.tpl 渲染的 P/NFR 类条目）
    for m in re.finditer(r'<a id="([^"]+)"', prd):
        prd_anchors.add(m.group(1))
    refs = re.findall(r"specs/[Pp][Rr][Dd]/[^#)]+#([^)\s>]+)", text)
    bad = [r for r in set(refs) if r not in prd_anchors]
    chk("V14 PRD anchor reality", len(bad) == 0,
        f"{len(bad)} bad (sample: {bad[:3]})",
        severity="warn" if 0 < len(bad) <= 5 else "fail")

    # V15 — anti-fabrication
    naive_hits = sum(text.count(p) for p in NAIVE_KW)
    chk("V15 anti-fabrication", naive_hits == 0,
        f"{naive_hits} naive-keyword hits")

    # V16 — §4~§5 subsection alignment (V2.4: only 2 chapters)
    sec_subs: dict[int, dict[int, str]] = {}
    cur = None
    for line in text.splitlines():
        m1 = re.match(r"^# 第(\d+)章", line)
        if m1:
            cur = int(m1.group(1))
            if cur in (4, 5):
                sec_subs[cur] = {}
            continue
        if cur in (4, 5):
            m2 = re.match(rf"^## {cur}\.(\d+)\s+(.+?)\s*$", line)
            if m2:
                sec_subs[cur][int(m2.group(1))] = m2.group(2).strip()
    v16_fails = 0
    all_keys = set().union(*[set(sec_subs.get(c, {}).keys())
                             for c in (4, 5)])
    for k in sorted(all_keys):
        names = {c: sec_subs.get(c, {}).get(k, "—") for c in (4, 5)}
        unique = set(n for n in names.values() if n != "—")
        if len(unique) > 1:
            v16_fails += 1
    chk("V16 chapter alignment", v16_fails == 0,
        f"{v16_fails} mismatched sub-numbers")

    # V17 — stray category dividers inside §4~§5 (V2.4: scope shrunk; SAF/PERF
    # dividers also stray now since those chapters no longer exist)
    STRAY = re.compile(
        r"^##\s+(?:\d+[\.、]\s*)?(?:功能|性能|安全|接口|资源)需求(?:（[A-Z]+）)?\s*$"
    )
    cur, fails17, examples = None, 0, []
    for line in text.splitlines():
        m1 = re.match(r"^# 第(\d+)章", line)
        if m1:
            cur = int(m1.group(1))
            continue
        if cur in (4, 5) and STRAY.match(line):
            fails17 += 1
            if len(examples) < 3:
                examples.append(line.strip())
    chk("V17 stray dividers", fails17 == 0,
        f"{fails17} stray (examples: {examples})")

    # V18 — Evidence check (V2.1 NEW): every SWR's `需求来源` field must
    # contain at least one markdown link pointing to project/inputs/parsed
    # or project/inputs/raw, and that target file must exist on disk.
    # (Implementation moved to compute_v18; see top of file.)
    swr_blocks = re.split(rf"(?=^#### {spec_id}-SWR-)", text,
                          flags=re.MULTILINE)[1:]
    v18_fails, v18_examples = compute_v18(swr_blocks, spec_id, output_path.parent)
    chk("V18 evidence (需求来源 → existing source file)",
        v18_fails == 0,
        f"{v18_fails} SWRs lack valid source link "
        f"(examples: {v18_examples})")

    # ─────────────────────────────────────────────────────────────────
    # V19 — Forward PRD coverage: each PRD-ID must appear in at least one
    # SWR's 上层追溯 field (not just anywhere in document).
    # Closes G6.a gap: V7 only string-matches PRD-IDs in any text, V19
    # ensures each PRD-ID is *traced* by ≥1 SWR.
    # ─────────────────────────────────────────────────────────────────
    upstream_traces: dict[str, set[str]] = {pid: set() for pid in prd_ids}
    swr_blocks_full = re.split(rf"(?=^#### {spec_id}-SWR-)", text,
                               flags=re.MULTILINE)[1:]
    for blk in swr_blocks_full:
        blk = re.split(r"\n#### ", blk, maxsplit=1)[0]
        hid_m = re.match(rf"#### ({spec_id}-SWR-[A-Z]+-\d{{4}})", blk)
        fid = hid_m.group(1) if hid_m else "?"
        up_m = re.search(r"\*\*上层追溯\*\*\s*[:：]\s*(.+)", blk)
        if not up_m:
            continue
        for pid in prd_id_re.findall(up_m.group(1)):
            upstream_traces.setdefault(pid, set()).add(fid)
    uncovered_prd = [pid for pid in prd_ids if not upstream_traces.get(pid)]
    chk("V19 PRD forward coverage (each PRD-ID traced by ≥1 SWR)",
        len(uncovered_prd) == 0,
        f"{len(uncovered_prd)} PRD-IDs not traced "
        f"(sample: {sorted(uncovered_prd)[:5]})")

    # ─────────────────────────────────────────────────────────────────
    # V20 — Orphan SWR detection: every SWR's 上层追溯 field must contain
    # at least one PRD-ID matching prd_id_pattern.
    # Closes G5.b gap.
    # ─────────────────────────────────────────────────────────────────
    v20_orphans, v20_examples = 0, []
    for blk in swr_blocks_full:
        blk = re.split(r"\n#### ", blk, maxsplit=1)[0]
        hid_m = re.match(rf"#### ({spec_id}-SWR-[A-Z]+-\d{{4}})", blk)
        fid = hid_m.group(1) if hid_m else "?"
        up_m = re.search(r"\*\*上层追溯\*\*\s*[:：]\s*(.+)", blk)
        if not up_m or not prd_id_re.search(up_m.group(1)):
            v20_orphans += 1
            if len(v20_examples) < 3:
                v20_examples.append(fid)
    chk("V20 no orphan SWR (every SWR has valid PRD trace)",
        v20_orphans == 0,
        f"{v20_orphans} orphan SWRs (examples: {v20_examples})")

    # ─────────────────────────────────────────────────────────────────
    # V21 — Parameter citation: any "数字+单位" in critical body fields must
    # have § / TBD-UNRESOLVED / markdown link in the SAME field.
    # (Implementation moved to compute_v21; see top of file.)
    # ─────────────────────────────────────────────────────────────────
    v21_fails, v21_examples = compute_v21(swr_blocks_full, spec_id)
    chk("V21 parameter citation (数字+单位 must have § or TBD or link)",
        v21_fails == 0,
        f"{v21_fails} numeric values without citation "
        f"(examples: {v21_examples})")

    # ─────────────────────────────────────────────────────────────────
    # V22 — Raw doc coverage: every doc declared in config.domains[*].docs[*]
    # should be cited by ≥1 SWR's 需求来源. Warns (not fails) since a doc
    # might be reference-only.
    # Closes G6.b gap.
    # ─────────────────────────────────────────────────────────────────
    declared_doc_paths: set[str] = set()
    for d in config_obj.get("domains", []) if config_obj else []:
        for doc in d.get("docs", []) or []:
            for p in (doc.get("parsed_path"), doc.get("raw_path")):
                if p:
                    # Normalize path to basename for fuzzy citation match
                    declared_doc_paths.add(Path(p).name)
    # Collect cited basenames from text (any inputs/parsed|parsed_ui_ue|raw link)
    cited_basenames: set[str] = set()
    # V22 链接提取与 V18 同款边界：[^>\s] 允许路径内含 `)`（不配对括号文件名），.md 锚定文件尾；
    # 前缀任意级 `../`（双轨 <track>/ 产物 3 级 / 单轨 2 级）
    for link in re.findall(r"\]\(<?(?:\.\./)+(?:specs/)?(?:inputs/)?(?:parsed|parsed_ui_ue|raw)/([^>]+?\.md)>?\)",
                           text):
        decoded = urllib.parse.unquote(link)
        cited_basenames.add(Path(decoded).name)
    missing_docs = declared_doc_paths - cited_basenames
    chk("V22 raw doc coverage (each declared doc cited by ≥1 SWR)",
        len(missing_docs) == 0,
        f"{len(missing_docs)} docs not cited "
        f"(sample: {sorted(missing_docs)[:3]})",
        severity="warn")

    # ─────────────────────────────────────────────────────────────────
    # V23 — RTM completeness reverse check (V2.4 NEW).
    # The RTM table in the assembled SW-SRS document is generated by
    # merger.build_rtm() by extracting fields from each SWR body. If the
    # extraction regex fails (e.g. fullwidth vs halfwidth colon mismatch),
    # the cell renders "—" (em-dash placeholder) — silently corrupting
    # downstream consumption.
    #
    # V23 walks the RTM section and FAILs if any row's PRD-trace cell
    # or source-document cell equals "—". This catches the class of bug
    # where verifier sees field-presence (V4/V5 pass) but merger fails
    # at field-content extraction.
    # ─────────────────────────────────────────────────────────────────
    # Find the RTM section between "# 第N章：需求追溯矩阵（RTM）" and the
    # next top-level chapter; chapter number is not hard-coded.
    rtm_section_m = re.search(
        r"^# 第\d+章：需求追溯矩阵（RTM）\s*$([\s\S]*?)(?=^# 第\d+章：|^---\s*$)",
        text, re.MULTILINE)
    v23_bad: list[tuple[str, str]] = []
    if rtm_section_m:
        # Each data row: "| SW-SRS-...-SWR-{CAT}-{NNNN} | {trace} | {source} |"
        # V2.4: SWR-ID column may be linkified as `[ID](#ID)` — match both
        rtm_row_re = re.compile(
            rf"^\|\s*\[?({spec_id}-SWR-[A-Z]+-\d{{4}})(?:\]\(#[^)]+\))?\s*\|\s*(.+?)\s*\|\s*(.+?)\s*\|\s*$",
            re.MULTILINE)
        for m in rtm_row_re.finditer(rtm_section_m.group(1)):
            swr_id, trace, source = m.group(1), m.group(2), m.group(3)
            if trace.strip() == "—":
                v23_bad.append((swr_id, "上层追溯=—"))
            elif source.strip() == "—":
                v23_bad.append((swr_id, "需求来源=—"))
    chk("V23 RTM completeness (no placeholder dashes in RTM rows)",
        len(v23_bad) == 0,
        f"{len(v23_bad)} RTM rows have placeholder '—' "
        f"(sample: {[f'{s}: {r}' for s, r in v23_bad[:3]]})")

    # ─────────────────────────────────────────────────────────────────
    # V24 — RTM link integrity (V2.4 NEW).
    # Catches the class of bug where merger truncates the 需求来源 cell
    # mid-markdown-link, leaving incomplete `[text](<...` openers that
    # render as broken plain text instead of clickable links.
    # ─────────────────────────────────────────────────────────────────
    v24_bad: list[tuple[str, str]] = []
    if rtm_section_m:
        rtm_body = rtm_section_m.group(1)
        # V2.4: SWR-ID column may be linkified as `[ID](#ID)` — match both
        rtm_row_re = re.compile(
            rf"^\|\s*\[?({spec_id}-SWR-[A-Z]+-\d{{4}})(?:\]\(#[^)]+\))?\s*\|\s*(.+?)\s*\|\s*(.+?)\s*\|\s*$",
            re.MULTILINE)
        # Two truncation patterns to catch:
        #   - `](<...` without closing `>)`  ← angle-bracket form
        #   - `](...` without closing `)`    ← plain form
        for m in rtm_row_re.finditer(rtm_body):
            swr_id, _, source = m.group(1), m.group(2), m.group(3)
            opens_angle = source.count("](<")
            closes_angle = source.count(">)")
            if opens_angle != closes_angle:
                v24_bad.append((swr_id, f"angle link open={opens_angle} close={closes_angle}"))
                continue
            # Count plain `](path)` style — for each `](` that is NOT followed
            # by `<`, there must be a matching `)` after it. Quick heuristic:
            # if the cell ends with `(` or has more `](` than the sum of
            # closed forms, flag it.
            opens_plain = len(re.findall(r"\]\([^<]", source))
            closes_plain = len(re.findall(r"[^>]\)", source))
            if opens_plain > closes_plain:
                v24_bad.append((swr_id, f"plain link open={opens_plain} close={closes_plain}"))
    chk("V24 RTM link integrity (no truncated markdown links)",
        len(v24_bad) == 0,
        f"{len(v24_bad)} RTM rows have truncated markdown links "
        f"(sample: {[f'{s}: {r}' for s, r in v24_bad[:3]]})")

    # ─────────────────────────────────────────────────────────────────
    # V25 — 关联需求 field closure check (V2.4 NEW).
    # The 「关联需求」field is auto-injected by merger from forward refs
    # appearing in the SWR body (excluding refs inside 「接口依赖」). Every
    # SWR-ID listed in 「关联需求」MUST be a real SWR in this document,
    # otherwise the cross-reference graph has dangling pointers.
    # ─────────────────────────────────────────────────────────────────
    all_swr_ids = set(re.findall(
        rf"^#### ({spec_id}-SWR-[A-Z]+-\d{{4}})", text, re.MULTILINE))
    v25_bad: list[tuple[str, str]] = []
    for blk in swr_blocks_full:
        blk_body = re.split(r"\n#### ", blk, maxsplit=1)[0]
        hid_m = re.match(rf"#### ({spec_id}-SWR-[A-Z]+-\d{{4}})", blk_body)
        fid = hid_m.group(1) if hid_m else "?"
        rel_m = re.search(r"^- \*\*关联需求\*\*\s*[:：]\s*(.+)$",
                          blk_body, re.MULTILINE)
        if not rel_m:
            v25_bad.append((fid, "missing 关联需求 field"))
            continue
        rel_val = rel_m.group(1).strip()
        if rel_val.startswith("N/A"):
            continue
        # Each ID listed must exist as a defined SWR
        listed = re.findall(rf"{re.escape(spec_id)}-SWR-[A-Z]+-\d{{4}}",
                            rel_val)
        for lid in listed:
            if lid == fid:
                v25_bad.append((fid, f"self-reference {lid}"))
            elif lid not in all_swr_ids:
                v25_bad.append((fid, f"dangling ref to {lid}"))
    chk("V25 关联需求 closure (every listed ID exists in this document)",
        len(v25_bad) == 0,
        f"{len(v25_bad)} dangling/self-refs "
        f"(sample: {[f'{s}: {r}' for s, r in v25_bad[:3]]})")

    # ─────────────────────────────────────────────────────────────────
    # V26 — IF 功能描述 must not be N/A (V2.4 patch).
    # Per user requirement, every IF entry's 「功能描述」field must contain
    # actual textual description of the interface's purpose; N/A is rejected.
    # The other "IF doesn't carry behavior" rule still applies to
    # 输入信息/前置条件/流程逻辑 (those CAN be N/A).
    # ─────────────────────────────────────────────────────────────────
    v26_bad: list[str] = []
    for blk in swr_blocks_full:
        blk_body = re.split(r"\n#### ", blk, maxsplit=1)[0]
        hid_m = re.match(rf"#### ({spec_id}-SWR-(IF)-\d+)", blk_body)
        if not hid_m:
            continue
        fid = hid_m.group(1)
        func_m = re.search(r"^- \*\*功能描述\*\*\s*[:：]\s*(.+?)$",
                           blk_body, re.MULTILINE)
        if not func_m:
            v26_bad.append(f"{fid}: missing 功能描述")
            continue
        val = func_m.group(1).strip()
        if val.startswith("N/A") or val.startswith("n/a") or len(val) < 8:
            v26_bad.append(f"{fid}: 功能描述={val[:30]}")
    chk("V26 IF 功能描述 non-empty (no N/A in IF entries)",
        len(v26_bad) == 0,
        f"{len(v26_bad)} IF blocks have N/A or too-short 功能描述 "
        f"(sample: {v26_bad[:3]})")

    # ─────────────────────────────────────────────────────────────────
    # V27 — Raw doc section-level coverage (V2.4 P0, V2.8 pre-clarify aware).
    # For each doc declared in config.domains[*].docs[*].parsed_path:
    #   1. Extract all H1~H4 markdown headers with section numbers
    #   2. Filter out non-requirement chapters (TOC/preface/glossary/...)
    #   3. Filter out pre-clarify excluded sections (V2.8)
    #   4. Check each remaining section is referenced by ≥1 SWR via "§N.N"
    # Severity: warn (helps spot software requirements hidden in raw docs
    # but not extracted into SW-SRS — common cause of "PRD doesn't cover
    # everything in protocol doc").
    # ─────────────────────────────────────────────────────────────────
    NON_REQ_HEADERS = re.compile(
        r"(目录|前言|编写说明|编写规范|修订(历史|记录|说明)|变更(历史|记录)|"
        r"版本(历史|记录|履历|说明)|术语(表|定义)?|缩略(语|词)|"
        r"引用(文件|文献|文档)|参考(文件|文献|文档)|致谢|封面|"
        r"联系方式|联系人|审核|批准|发布说明|版权|"
        r"about this document|table of contents|preface|foreword|"
        r"revision history|change log|version history|"
        r"glossary|acronyms|abbreviations|"
        r"references|bibliography|acknowledgements?|"
        r"document conventions|copyright)",
        re.IGNORECASE
    )
    # Section number pattern: `2.1`, `3.16.3`, `表A.5` etc.
    SEC_NUM_RE = re.compile(r"^(\d+(?:\.\d+)+\.?|表[A-Z]\.\d+)")
    # Extract all §N.N references from SW-SRS
    swrs_sec_refs: set[str] = set()
    for m in re.finditer(r"§\s*(\d+(?:\.\d+)+|表[A-Z]\.\d+)\b", text):
        ref = m.group(1).rstrip(".")
        swrs_sec_refs.add(ref)

    # V2.8 — pre-clarify exclusion keywords for V27 section filtering.
    # Parse sw_srs_pre_clarify.md to detect excluded protocol categories,
    # then filter out doc sections whose titles match those categories.
    #
    # Generic extraction strategy (project-agnostic, no hardcoded keywords):
    #   1. Find exclusion-context lines (containing "不需要实现"/"不参与"/ etc.)
    #   2. From those lines, extract noun phrases appearing before/after
    #      Chinese delimiters （、，） — these are the excluded categories.
    #   3. Also extract 「」/『』/"…" quoted terms as supplement.
    _PRE_CLARIFY_PATH = Path("project/inputs/clarify/sw_srs/sw_srs_pre_clarify.md")
    _EXCLUDE_KEYWORDS: list[str] = []
    if _PRE_CLARIFY_PATH.exists():
        try:
            _pc_text = _PRE_CLARIFY_PATH.read_text(encoding="utf-8")
            _EXCL_CTX_RE = re.compile(
                r"不需?要?[实现参与发送请求应答]|不实现|不参与|不发送|不应答|"
                r"裁剪[掉]?|排除[在]?[外之]?|"
                r"not\s+(required|needed|implement|in.scope)|out.of.scope|excluded?",
                re.IGNORECASE)
            for line in _pc_text.splitlines():
                if not _EXCL_CTX_RE.search(line):
                    continue
                # Strategy A: extract 「」/『』/"…" quoted phrases
                _EXCLUDE_KEYWORDS.extend(
                    re.findall(r"[「『\"]([^」』\"]+?)[」』\"]", line))
                # Strategy B: extract 、/，/； delimited phrases (most common
                # in pre-clarify like "中控标配、C39 专用、测试使用")
                # Split on exclusion-context keywords first, then on 、/，
                for chunk in re.split(r'(?:不需要?实现|不实现|不参与|不发送|裁剪|排除)', line):
                    if not chunk.strip():
                        continue
                    # Extract 、-separated terms (Chinese enumeration)
                    for term in re.split(r'[、，；。\s]+', chunk.strip()):
                        term = term.strip()
                        # Keep substantive terms (2-10 chars, Chinese/English/alphanumeric)
                        if 2 <= len(term) <= 20 and re.search(r'[A-Za-z一-鿿]', term):
                            _EXCLUDE_KEYWORDS.append(term)
            _EXCLUDE_KEYWORDS = list(set(_EXCLUDE_KEYWORDS))
        except OSError:
            pass

    v27_uncovered: list[tuple[str, bool, int, int, list[str]]] = []
    for d in (config_obj.get("domains", []) if config_obj else []):
        for doc in d.get("docs", []) or []:
            parsed = doc.get("parsed_path") or doc.get("raw_path")
            if not parsed:
                continue
            critical = bool(doc.get("critical", False))
            # Resolve relative to project root (config typically rel to project/)
            # Path in config: "../inputs/parsed/..."  → strip leading "../"
            real_path = _resolve_doc_path(parsed)
            if real_path is None:
                continue
            try:
                doc_text = real_path.read_text(encoding="utf-8")
            except (OSError, UnicodeDecodeError):
                continue
            # Extract H1~H4 headers with section numbers
            req_sections: list[str] = []
            # V2.8 — two-pass exclusion: first collect all sections, then
            # apply keyword + parent-section exclusion.
            _all_sections: list[tuple[str, str]] = []  # (section, title)
            for hm in re.finditer(r"^(#{1,4})\s+(.+?)\s*$", doc_text, re.MULTILINE):
                title = hm.group(2).strip()
                if NON_REQ_HEADERS.search(title):
                    continue
                snm = SEC_NUM_RE.match(title)
                if not snm:
                    continue
                sec = snm.group(1).rstrip(".")
                _all_sections.append((sec, title))
            # Compute excluded section set (keyword + parent inheritance)
            excluded_secs: set[str] = set()
            if _EXCLUDE_KEYWORDS:
                for sec, title in _all_sections:
                    if any(kw in title for kw in _EXCLUDE_KEYWORDS):
                        excluded_secs.add(sec)
                # Parent inheritance: if §3.12 is excluded, §3.12.1 and
                # §3.12.2 are also excluded (sub-sections inherit exclusion)
                for sec, _title in _all_sections:
                    if sec in excluded_secs:
                        continue
                    parent = sec
                    while '.' in parent:
                        parent = parent.rsplit('.', 1)[0]
                        if parent in excluded_secs:
                            excluded_secs.add(sec)
                            break
            for sec, _title in _all_sections:
                if sec not in excluded_secs:
                    req_sections.append(sec)
            if not req_sections:
                continue
            total_sec = len(req_sections)
            sec_covered = sum(1 for s in req_sections if s in swrs_sec_refs)
            sec_missing = [s for s in req_sections if s not in swrs_sec_refs]
            if sec_covered < total_sec:
                v27_uncovered.append(
                    (real_path.name, critical, sec_covered, total_sec, sec_missing[:5]))
    # V27 严重度分级（V2.4 升级）：
    # - critical=true 且覆盖率 < 90% → fail（核心协议文档必须达 90%）
    # - 其余有缺口 → warn（附录/参考文档可接受）
    v27_core_fails = [
        (n, c, t, m) for n, crit, c, t, m in v27_uncovered
        if crit and (c / t if t else 1.0) < 0.90
    ]
    v27_advisory = [
        (n, c, t, m) for n, crit, c, t, m in v27_uncovered
        if not (crit and (c / t if t else 1.0) < 0.90)
    ]
    if v27_core_fails:
        msg = (f"FAIL {len(v27_core_fails)} core docs <90% (重 spawn 必要): "
               f"{[f'{n}: {c}/{t}, missing={m}' for n, c, t, m in v27_core_fails[:3]]}; "
               f"另 {len(v27_advisory)} advisory")
        chk("V27 raw doc section coverage "
            "(core docs 90% threshold; advisory: warn)",
            False, msg, severity="fail")
    else:
        msg_lines = [f"{n}: {c}/{t} covered, missing[0:5]={m}"
                     for n, c, t, m in v27_advisory[:3]]
        chk("V27 raw doc section coverage "
            "(core docs 90% threshold; advisory: warn)",
            len(v27_advisory) == 0,
            f"{len(v27_advisory)} docs have uncovered sections "
            f"(samples: {msg_lines})",
            severity="warn")

    # ─────────────────────────────────────────────────────────────────
    # V28 — Cross-SWR numeric consistency (V2.4 P0).
    # In V2.4, the same performance/safety value (e.g. MQTT heartbeat 120s)
    # is intentionally repeated across multiple FUNs (one-fact-per-FUN for
    # self-containment). This creates a maintenance risk: if Worker writes
    # "120s" in one FUN and "120 秒" or "120S" in another, they semantically
    # agree but lexically diverge. V28 groups numeric values by
    # (unit, citing-section) and FAILs if the same group has >1 distinct
    # numeric value.
    # ─────────────────────────────────────────────────────────────────
    # Token: <number><unit><...near §N.N> within the same 性能要求 field
    # We scan each SWR's 性能要求 field, extract (num, unit, section_ref)
    # triplets, then bucket by (norm_unit, section_ref).
    UNIT_NORM = {
        "秒": "s", "S": "s",
        "毫秒": "ms", "MS": "ms",
        "分钟": "min", "MIN": "min",
        "小时": "hour", "H": "hour",
        "Hz": "hz", "KHZ": "khz", "MHZ": "mhz",
        "KB": "kb", "MB": "mb", "GB": "gb",
        "MV": "mv", "V": "v",
        "MAH": "mah", "MA": "ma",
        "%": "%",
    }
    PERF_RE = re.compile(r"^- \*\*性能要求\*\*\s*[:：]\s*(.+?)$",
                         re.MULTILINE)
    NUM_UNIT_SEC_RE = re.compile(
        r"(?<![\w.])(\d+(?:\.\d+)?)\s*"
        r"(" + NUMERIC_UNIT_ALTS + r"|S|KHZ|MHZ|MV)"
        r"(?![\w])"
    )
    # Bucket: (norm_unit, section_ref, context_key) → set of (num, swr_id)
    # V2.4 fix: 引入 context_key（数字前 30 字符内最近的中文/英文关键词）
    # 区分同章节多语义数值，例 §2.1 同时有 KeepAlive=120s + 订阅重试=5s 时不会误判。
    import collections as _coll
    CONTEXT_KW_RE = re.compile(r"[一-鿿]{2,}|[A-Za-z][A-Za-z0-9_]{2,}")
    buckets: dict = _coll.defaultdict(set)
    for blk in swr_blocks_full:
        blk_body = re.split(r"\n#### ", blk, maxsplit=1)[0]
        hid_m = re.match(rf"#### ({spec_id}-SWR-[A-Z]+-\d+)", blk_body)
        fid = hid_m.group(1) if hid_m else "?"
        perf_m = PERF_RE.search(blk_body)
        if not perf_m:
            continue
        val = perf_m.group(1)
        # Find all (num, unit) in this 性能要求 line + the section ref nearby
        # Strategy: find the LAST §N.N in the line as the "primary citation"
        sec_refs = re.findall(r"§\s*(\d+(?:\.\d+)+|表[A-Z]\.\d+)", val)
        # Use first section_ref as bucket key (heuristic)
        sec = sec_refs[0].rstrip(".") if sec_refs else "?"
        for nm in NUM_UNIT_SEC_RE.finditer(val):
            num, unit = nm.group(1), nm.group(2)
            unit_norm = UNIT_NORM.get(unit.upper(), unit.lower())
            # 取数字前 30 字符内"最近的中文≥2字 / 英文≥3字"作为语义指纹
            start = nm.start()
            ctx_window = val[max(0, start - 30):start]
            kws = CONTEXT_KW_RE.findall(ctx_window)
            context_key = kws[-1] if kws else "_"
            buckets[(unit_norm, sec, context_key)].add((num, fid))
    v28_conflicts: list[str] = []
    for (unit, sec, ctx), values in buckets.items():
        if sec == "?":
            continue
        # values: set of (num, fid) tuples
        nums_count: dict = {}
        for n, fid in values:
            nums_count[n] = nums_count.get(n, 0) + 1
        if len(nums_count) <= 1:
            continue
        # Heuristic: only flag if total citations ≥ 3 AND minority value
        # has count ≥ 1 vs majority count ≥ 2 — this catches real drift,
        # not legit "same section, multiple distinct metrics".
        sorted_counts = sorted(nums_count.items(), key=lambda x: -x[1])
        if sorted_counts[0][1] < 2 or sum(nums_count.values()) < 3:
            continue
        majority_num, majority_cnt = sorted_counts[0]
        minority = [(n, c) for n, c in sorted_counts[1:] if c >= 1]
        if not minority:
            continue
        # Find FUN-IDs citing minority values
        bad_fids = sorted(fid for n, fid in values
                          if n != majority_num)
        v28_conflicts.append(
            f"{unit}@§{sec}「{ctx}」: majority={majority_num}×{majority_cnt}, "
            f"minority={dict(minority)} cited by {bad_fids[:3]}")
    chk("V28 cross-SWR numeric consistency "
        "(same unit + same §section: minority value vs majority value)",
        len(v28_conflicts) == 0,
        f"{len(v28_conflicts)} potential drift "
        f"(sample: {v28_conflicts[:3]})",
        severity="warn")

    # ─────────────────────────────────────────────────────────────────
    # V29 — Source section reality (V2.4 P0).
    # For each SWR 「需求来源」 field, extract `文档名 §x.y` style citations
    # and verify §x.y exists in the corresponding doc's anchor index.
    # Closes G3 gap: V18 only checks file existence; V14 only checks PRD
    # anchors. V29 covers raw-doc section citations (the most common form
    # in 需求来源 field — "[V1.0.63 §3.5 心跳保活](<...>)").
    # Soft-degrades when doc_anchor_index.json is absent (no doc-mapper
    # pre-scan run): emits info "V29 skipped (no anchor index)".
    # ─────────────────────────────────────────────────────────────────
    doc_anchor_index = None
    # 双轨：锚点索引按轨读取（extracted/swe-swr/<track>/doc_anchor_index.json）
    _track = str((config_obj or {}).get("track") or "").strip()
    anchor_index_path = Path(
        "project/inputs/extracted/swe-swr"
        + (f"/{_track}" if _track else "")
        + "/doc_anchor_index.json"
    )
    if anchor_index_path.exists():
        try:
            doc_anchor_index = json.loads(
                anchor_index_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            doc_anchor_index = None

    if doc_anchor_index is None:
        chk("V29 source-section reality (citations match doc anchors)",
            True,
            "skipped: doc_anchor_index.json not found "
            "(run `pipeline build-doc-anchor-index` to enable)",
            severity="warn")
    else:
        # Build {doc_basename → set(sections)} lookup
        doc_sections: dict[str, set[str]] = {}
        for name, info in (doc_anchor_index.get("documents") or {}).items():
            doc_sections[name] = {
                a.get("section", "").rstrip(".")
                for a in info.get("anchors", []) or []
                if a.get("section")
            }
        # Pattern: `[<text containing §x.y>](.../<basename>.md)` or with `<...>`
        # 与 V18 同款边界：[^>\s] 允许路径/目录名含 `)`，.md 锚定文件尾（防含括号文件名截断）
        src_link_re = re.compile(
            r"\[([^\]]*?§\s*[^]]+)\]"
            r"\(<?(?:\.\./)*inputs/(?:parsed|parsed_ui_ue|raw)/[^>\s]+/([^/>\s]+?\.md)>?\)"
        )
        v29_invalid: list[str] = []
        for blk in swr_blocks_full:
            blk_body = re.split(r"\n#### ", blk, maxsplit=1)[0]
            hid_m = re.match(rf"#### ({spec_id}-SWR-[A-Z]+-\d+)", blk_body)
            fid = hid_m.group(1) if hid_m else "?"
            src_m = re.search(r"\*\*需求来源\*\*\s*[:：]\s*(.+)", blk_body)
            if not src_m:
                continue
            for lm in src_link_re.finditer(src_m.group(1)):
                link_text, basename = lm.group(1), lm.group(2)
                sec_refs = re.findall(
                    r"§\s*(\d+(?:\.\d+)+|表[A-Z]\.\d+|附录[A-Z])", link_text)
                if not sec_refs:
                    continue
                if basename not in doc_sections:
                    continue  # Doc not in anchor index — V22 will warn
                for sec in sec_refs:
                    sec = sec.rstrip(".")
                    if sec not in doc_sections[basename]:
                        # V2.8 — fuzzy parent-section match: if §4.1 not
                        # found, check §4 (parent). Many source docs use
                        # flat heading numbering (e.g. "## 4. 产品功能说明")
                        # without explicit "### 4.1" sub-headings, so the
                        # anchor index can't record §4.1 even though the
                        # logical content exists under §4.
                        parent = sec
                        matched_parent = False
                        while '.' in parent:
                            parent = parent.rsplit('.', 1)[0]
                            if parent in doc_sections[basename]:
                                matched_parent = True
                                break
                        if not matched_parent:
                            v29_invalid.append(
                                f"{fid}: §{sec} not in {basename}")
                            if len(v29_invalid) >= 50:
                                break
                if len(v29_invalid) >= 50:
                    break
            if len(v29_invalid) >= 50:
                break
        chk("V29 source-section reality (citations match doc anchors)",
            len(v29_invalid) == 0,
            f"{len(v29_invalid)} citations point to non-existent sections "
            f"(sample: {v29_invalid[:3]})",
            severity="fail")

    # ─────────────────────────────────────────────────────────────────
    # V30 — Body-field self-containment (V2.5 NEW, V2.8 enforced via Worker prompt §4).
    # For each SWR, body fields other than 接口依赖/关联需求/上层追溯/需求来源
    # MUST NOT contain cross-SWR jumps:
    #   - "见 SW-SRS-2026-001-SWR-..." explicit ID
    #   - "见 d{n}-SWR-..."  (residual partial ID; should not survive merge)
    #   - "[SW-SRS-...](#anchor)" markdown anchor link (with or without
    #     prefix 参见/参考/详见)
    # Closes the V2.4 gap that only banned jumps in 安全要求/性能要求 fields.
    # Workers must inline the referenced behavior + evidence rather than jump.
    # V2.8: Worker prompt §4 now explicitly lists prohibited fields and provides
    # inline patterns; verifier remains as safety net.
    # ─────────────────────────────────────────────────────────────────
    design_jump_fields = {"接口依赖", "关联需求", "上层追溯", "需求来源"}
    v30_violations: list[str] = []
    swr_block_pattern = re.compile(
        r'<a id="(SW-SRS-[^"]+)"></a>(.*?)(?=<a id="SW-SRS-|## \d|\Z)',
        re.S,
    )
    field_line_re_v30 = re.compile(
        r'^\s*-\s*\*\*([^*]+)\*\*\s*[:：]\s*(.*)$', re.M)
    explicit_jump_re_v30 = re.compile(
        r'见\s+(?:SW-SRS-[A-Za-z0-9-]+-SWR-[A-Z]+-\d{4}|[Dd]\d+[A-Za-z]?-SWR-(?:FUN|IF)-T\d+)')
    anchor_jump_re_v30 = re.compile(
        r'\[SW-SRS-[A-Za-z0-9-]+-SWR-[A-Z]+-\d{4}\]\(#SW-SRS-')
    body_for_v30 = text
    rtm_idx_v30 = text.find("追溯矩阵")
    if rtm_idx_v30 != -1:
        body_for_v30 = text[:rtm_idx_v30]
    for m in swr_block_pattern.finditer(body_for_v30):
        swr_id, blk = m.group(1), m.group(2)
        for line_m in field_line_re_v30.finditer(blk):
            fname = line_m.group(1).strip()
            fval = line_m.group(2)
            if fname in design_jump_fields:
                continue
            if explicit_jump_re_v30.search(fval) or anchor_jump_re_v30.search(fval):
                v30_violations.append(f"{swr_id}「{fname}」")
                if len(v30_violations) >= 500:
                    break
        if len(v30_violations) >= 500:
            break
    chk("V30 body-field self-containment "
        "(no cross-SWR jumps outside 接口依赖/关联需求/上层追溯/需求来源)",
        len(v30_violations) == 0,
        f"{len(v30_violations)} body fields contain cross-SWR jumps "
        f"(sample: {v30_violations[:5]})",
        severity="fail")

    # ─────────────────────────────────────────────────────────────────
    # V31 — 关联需求 N/A coverage (V2.5 NEW, warn).
    # 关联需求 should auto-derive from PRD-ID siblings + IF reverse refs.
    # If too many SWRs end up with N/A, the auto-derivation is broken.
    # Threshold: warn if N/A rate > 30% (i.e., >70% should have relations).
    # ─────────────────────────────────────────────────────────────────
    related_line_re = re.compile(
        r"^- \*\*关联需求\*\*\s*[:：]\s*(.+)$", re.M)
    na_count = 0
    total_related = 0
    for line_m in related_line_re.finditer(text):
        total_related += 1
        if line_m.group(1).strip().upper() in ("N/A", "NONE", "-"):
            na_count += 1
    na_rate = (na_count / total_related * 100) if total_related else 0
    chk("V31 关联需求 N/A rate "
        "(structural derivation effectiveness, ≤30% N/A expected)",
        na_rate <= 30.0,
        f"{na_count}/{total_related} SWRs have N/A 关联需求 ({na_rate:.1f}%)",
        severity="warn")

    # ─────────────────────────────────────────────────────────────────
    # V32 — 接口依赖 strict ID-only link format (V2.5 NEW, fail).
    # After merger.normalize_interface_dep_field(), every 接口依赖 value
    # must match one of:
    #   - `N/A`
    #   - `[SW-SRS-XXX-SWR-IF-NNNN](#SW-SRS-XXX-SWR-IF-NNNN)`
    #     (multiple separated by `; `)
    # No titles, no prose, no descriptions.
    # ─────────────────────────────────────────────────────────────────
    if_dep_strict_re = re.compile(
        rf"^(?:N/A|\[{re.escape(spec_id)}-SWR-(?:FUN|IF)-\d{{4}}\]"
        rf"\(#{re.escape(spec_id)}-SWR-(?:FUN|IF)-\d{{4}}\)"
        rf"(?:;\s*\[{re.escape(spec_id)}-SWR-(?:FUN|IF)-\d{{4}}\]"
        rf"\(#{re.escape(spec_id)}-SWR-(?:FUN|IF)-\d{{4}}\))*)\s*$")
    if_dep_field_re_v32 = re.compile(
        r"^- \*\*接口依赖\*\*\s*[:：]\s*(.+)$", re.M)
    v32_violations: list[str] = []
    for m in swr_block_pattern.finditer(body_for_v30):
        swr_id = m.group(1)
        blk = m.group(2)
        ifd = if_dep_field_re_v32.search(blk)
        if not ifd:
            continue
        val = ifd.group(1).strip()
        if not if_dep_strict_re.match(val):
            v32_violations.append(f"{swr_id}: {val[:80]}")
            if len(v32_violations) >= 200:
                break
    chk("V32 接口依赖 strict ID-only link format "
        "(N/A or [SW-SRS-...](#); ... only)",
        len(v32_violations) == 0,
        f"{len(v32_violations)} 接口依赖 fields violate strict format "
        f"(sample: {v32_violations[:3]})",
        severity="fail")

    # ─────────────────────────────────────────────────────────────────
    # V33 — External URL must use angle-bracket wrap (V2.5 NEW, fail).
    # Markdown link URLs containing space or parens fail to render unless
    # wrapped in `<...>`. Catch any `](path with space.md)` form.
    # Applies to the full document including preamble tables.
    # ─────────────────────────────────────────────────────────────────
    bad_url_re = re.compile(r"\]\(([^<#][^)]*\s[^)]*)\)")
    v33_bad: list[str] = []
    for m in bad_url_re.finditer(text):
        v33_bad.append(m.group(1)[:80])
        if len(v33_bad) >= 50:
            break
    chk("V33 external URL angle-bracket wrap "
        "(URLs with spaces must be `[text](<url>)`)",
        len(v33_bad) == 0,
        f"{len(v33_bad)} URLs with space not wrapped "
        f"(sample: {v33_bad[:3]})",
        severity="fail")

    # ─────────────────────────────────────────────────────────────────
    # V34 — protocol_anchors residual missing-citation check (B 阶段 NEW, fail).
    # After merger.inject_protocol_anchors() has run, every SWR whose body
    # mentions a configured protocol code (codes) or generic term (terms)
    # must already cite the corresponding doc in 「需求来源」.
    # If V34 still finds residual misses, it means either:
    #   (a) inject_protocol_anchors didn't run (config missing during merge), or
    #   (b) the config doc-name does not match domains[*].docs[*].name (wiring bug)
    # Empty protocol_anchors config => skip (info only).
    # ─────────────────────────────────────────────────────────────────
    pa_config = (config_obj or {}).get("protocol_anchors") or {}
    pa_codes = pa_config.get("codes") or {}
    pa_terms = pa_config.get("terms") or {}

    if not pa_codes and not pa_terms:
        chk("V34 protocol_anchors residual misses (跨域协议引用补全)",
            True,
            "skipped: no protocol_anchors configured",
            severity="fail")
    else:
        v34_violations: list[str] = []
        swr_block_re_v34 = re.compile(
            r'<a id="(SW-SRS-[^"]+)"></a>(.*?)(?=<a id="SW-SRS-|## \d|\n# 第|\Z)',
            re.S,
        )
        body_for_v34 = text
        rtm_idx_v34 = text.find("追溯矩阵")
        if rtm_idx_v34 != -1:
            body_for_v34 = text[:rtm_idx_v34]
        for m in swr_block_re_v34.finditer(body_for_v34):
            swr_id, blk = m.group(1), m.group(2)
            fields = extract_swr_fields(blk)
            src = fields.get("需求来源", "")
            rest = "\n".join(
                v for nm, v in fields.items()
                if nm not in ("需求来源", "上层追溯")
            )
            picked_docs: set[str] = set()
            # codes
            for code, info in pa_codes.items():
                doc = (info or {}).get("doc")
                if not doc:
                    continue
                if alias_match(doc, src):
                    continue
                if re.search(r"\b" + re.escape(code) + r"\b", rest, re.IGNORECASE):
                    v34_violations.append(f"{swr_id}: code {code} → {doc}")
                    picked_docs.add(doc)
                    if len(v34_violations) >= 100:
                        break
            if len(v34_violations) >= 100:
                break
            # terms (skip if doc already flagged via codes)
            for term, info in pa_terms.items():
                doc = (info or {}).get("doc")
                if not doc or doc in picked_docs:
                    continue
                if alias_match(doc, src):
                    continue
                if re.search(re.escape(term), rest, re.IGNORECASE):
                    v34_violations.append(f"{swr_id}: term '{term}' → {doc}")
                    if len(v34_violations) >= 100:
                        break
            if len(v34_violations) >= 100:
                break
        chk("V34 protocol_anchors residual misses (跨域协议引用补全)",
            len(v34_violations) == 0,
            f"{len(v34_violations)} SWRs miss protocol citation "
            f"(sample: {v34_violations[:3]})",
            severity="fail")

    # ─────────────────────────────────────────────────────────────────
    # V35 — Body field document name completeness (V2.9 NEW, fail).
    # Rule 12a: body fields must use full document names from brief §2,
    # not abbreviated/shortened forms.
    # Strategy: extract all doc-name-before-§ references from body fields,
    # compare against the set of full doc names from config. A reference
    # that is a substring of a full name but not the full name is flagged
    # as a violation.
    # ─────────────────────────────────────────────────────────────────
    _full_doc_names: set[str] = set()
    _uiue_doc_names: set[str] = set()  # V2.14.1: parsed_ui_ue 屏文档（body 允许屏语义名）
    if config_obj:
        for d in config_obj.get("domains", []) or []:
            for doc in d.get("docs", []) or []:
                nm = (doc.get("name") or "").strip()
                if nm:
                    # Strip .md suffix if present
                    if nm.endswith(".md"):
                        nm = nm[:-3]
                    _full_doc_names.add(nm)
                    if "parsed_ui_ue" in (doc.get("parsed_path") or ""):
                        _uiue_doc_names.add(nm)

    _BODY_DOC_REF_RE = re.compile(
        r"(?:[（(]|\b|[\s,;，；])"
        r"([一-鿿][一-鿿\w\-.]{2,49}?)"
        r"\s*§\d",
    )
    _NON_DOC_WORDS: set[str] = {
        "协议", "文档", "标准", "规范", "需求", "规格", "产品",
        "见", "参见", "参考", "依据", "按照", "根据",
    }
    v35_violations: list[str] = []
    if _full_doc_names:
        for blk in swr_blocks_full:
            blk = re.split(r"\n#### ", blk, maxsplit=1)[0]
            hid_m = re.match(rf"#### ({spec_id}-SWR-[A-Z]+-\d{{4}})", blk)
            fid = hid_m.group(1) if hid_m else "?"
            # Only check body fields (exclude 需求来源/上层追溯/接口依赖/关联需求)
            body_text_parts: list[str] = []
            for field_name, field_value in extract_swr_fields(blk).items():
                if field_name in ("需求来源", "上层追溯", "接口依赖", "关联需求"):
                    continue
                body_text_parts.append(field_value)
            body_text = "\n".join(body_text_parts)
            for m in _BODY_DOC_REF_RE.finditer(body_text):
                ref_name = m.group(1).strip()
                if ref_name in _NON_DOC_WORDS:
                    continue
                if len(ref_name) < 4:
                    continue
                # Normalise: strip trailing .md suffix (same as full_doc_names)
                if ref_name.endswith(".md"):
                    ref_name = ref_name[:-3]
                # Deterministic two-pass match (independent of set iteration
                # order — set hash is randomised via PYTHONHASHSEED, so a
                # single-pass loop where exact-match and substring-match race
                # is non-reproducible across processes).
                # Pass 1: exact match → OK (short-circuit, no substring check)
                if ref_name in _full_doc_names:
                    continue
                # Pass 2: ref_name is a substring of some full name but not a
                # full name itself → abbreviated form
                for full_nm in _full_doc_names:
                    if ref_name in full_nm:
                        # False-positive guard: hyphenated full names create a
                        # `\b` at the `-`, so the non-greedy regex may capture
                        # only the TRAILING segment before `§`. If the
                        # authoritative full name is actually present in this
                        # SWR's body, this is a segment capture, not a real
                        # abbreviation → skip.
                        if full_nm in body_text:
                            break
                        # V2.14.1: UI/UE 屏文档名（parsed_ui_ue 路径）允许 body 用
                        # 屏语义名（如「小心左侧来车」）——屏名是界面语义标识而非文档名缩写。
                        if full_nm in _uiue_doc_names:
                            break
                        v35_violations.append(
                            f"{fid}: '{ref_name}' → use '{full_nm}'")
                        break
                if len(v35_violations) >= 50:
                    break
            if len(v35_violations) >= 50:
                break

    chk("V35 body-field doc name completeness "
        "(full names required per rule 12a)",
        len(v35_violations) == 0,
        f"{len(v35_violations)} abbreviated doc names in body fields "
        f"(sample: {v35_violations[:5]})",
        severity="fail")

    # ─────────────────────────────────────────────────────────────────
    # V36 — UI+UE+协议 三源挂钩终验（V2.13 NEW, fail）+ [UI-LOCAL] 清单收集。
    # 界面显示类 FUN（满足其一即判）：
    #   标题含 显示/表/灯/图标/进度条/面板/菜单/界面/提示/弹窗/状态栏/顶栏/底栏/
    #   指示灯/电量表/车速表/胎压/里程/倒计时；
    #   或正文涉及 界面坐标/显示条件/用户操作/界面跳转/图标可见性/界面状态切换。
    # 每条界面显示类 FUN 的「需求来源」必须并列三链：
    #   ① UE 链接（inputs/parsed_ui_ue/**/ue/*.md — 界面行为事实）
    #   ② UI 链接（inputs/parsed_ui_ue/**/ui/… — 界面外观权威引用）
    #   ③ 协议来源（inputs/parsed|raw|baselines 下非 parsed_ui_ue 链接 — 信号事实）
    # 且「处理规则」须含触发链语句（§引用 + 界面呈现动词）：
    #   协议信号（§章节）→ UE 行为（显示条件/切换）→ UI 呈现。
    # 确无协议触发的本地行为：约束条件标 [UI-LOCAL — 无协议触发] → 不计 fail，
    # 收集进 ui_local_entries 写入报告，供 review CHK-UI-LOCAL 人工终审。
    # ─────────────────────────────────────────────────────────────────
    _V36_TITLE_KW = ("显示|表|灯|图标|进度条|面板|菜单|界面|提示|弹窗|状态栏|顶栏|底栏"
                     "|指示灯|电量表|车速表|胎压|里程|倒计时")
    _V36_BODY_KW = "界面坐标|显示条件|用户操作|界面跳转|图标可见性|界面状态切换"
    _V36_CHAIN_KW = "显示|点亮|熄灭|亮起|切换|弹出|隐藏|跳转"
    # V2.13.1 布局兼容（合入 V2.14.1）：ue/ui 前的中间层（旧 <手册名>/）改为可选——
    # 新布局 parsed_ui_ue/ue/<域号>/（inputs/parsed_ui_ue/ 字面量已消费斜杠）与旧布局
    # parsed_ui_ue/<手册名>/ue/ 均可命中；固定 [/] 对新布局恒 False
    #（实跑修复：多域 Worker 独立复现过 V36 假 fail，根因即旧布局仅匹配）
    _v36_ue_re = re.compile(r"(?:inputs|specs)/parsed_ui_ue/(?:[^)>]*[/])?ue/[^)>]*\.md")
    _v36_ui_re = re.compile(r"(?:inputs|specs)/parsed_ui_ue/(?:[^)>]*[/])?ui/[^)>]*")
    _v36_proto_re = re.compile(r"inputs/(?:parsed|raw|baselines)/[^)>]*")

    def _v36_field(blk: str, field: str) -> str:
        fm = re.search(rf"\*\*{field}\*\*\s*[:：]\s*(.+?)(?=\n- \*\*|\Z)",
                       blk, re.DOTALL)
        return fm.group(1) if fm else ""

    v36_fails, v36_examples = 0, []
    ui_local_entries: list[str] = []
    # V2.14.1: 域无 parsed_ui_ue 挂载时豁免 V36（与 worker 判定一致——worker 按 brief
    # §2 是否挂载 UI/UE 决定三源挂钩）。共享屏全局去重使部分映射域未获挂载；纯协议域
    # SCREEN_MAP 空数组亦不挂载 → 均为设计豁免，非 worker 漏挂。
    _uiue_domains: set[str] = set()
    _domain_order: list[str] = []
    if config_obj:
        for _d in config_obj.get("domains", []) or []:
            _domain_order.append(_d.get("name") or "")
            if any("parsed_ui_ue" in (x.get("parsed_path") or "")
                   for x in (_d.get("docs") or [])):
                _uiue_domains.add(_d.get("name") or "")
    _cur_domain = _domain_order[0] if _domain_order else None
    _V36_DOM_SEC_RE = re.compile(r"^##\s*4\.\d+\s+(.+)$", re.MULTILINE)
    for blk in swr_blocks_full:
        # 域标题 `## 4.N` 出现在「上一域末 FUN 块」的块内（split 后块含其末尾的下一个
        # `## 4.N` 标题），标识的是下一块 FUN 的域。故当前 FUN 用进入块时的
        # effective_domain 判定豁免，块内发现的标题仅更新下一个块的 _cur_domain。
        effective_domain = _cur_domain
        dm = _V36_DOM_SEC_RE.search(blk)
        if dm:
            _cur_domain = dm.group(1).strip()
        head = blk.split("\n", 1)[0]
        fid_m = re.match(rf"#### ({re.escape(spec_id)}-SWR-FUN-\d{{4}})", head)
        if not fid_m:
            continue
        if effective_domain and effective_domain not in _uiue_domains:
            continue  # 域无 UI/UE 挂载 → 豁免三源挂钩（worker 判定一致）
        fid = fid_m.group(1)
        title = head[len(f"#### {fid}"):].lstrip("：: ")
        blk_main = re.split(r"\n#### ", blk, maxsplit=1)[0]
        if not (re.search(_V36_TITLE_KW, title)
                or re.search(_V36_BODY_KW, blk_main)):
            continue
        if "[UI-LOCAL" in _v36_field(blk_main, "约束条件"):
            ui_local_entries.append(fid)
            continue
        src_val = _v36_field(blk_main, "需求来源")
        # V36 补丁：规则 12c/12e 的"纯协议 FUN 不强制三源"反例豁免。
        # V36 只在"界面显示类 FUN"上强制三链，而判定界面显示类的前提是它真的呈现界面
        #（需求来源含 parsed_ui_ue 链接）。若一条 FUN 命中词表但需求来源**完全无**
        # parsed_ui_ue（如胎压学习/蓝牙绑定鉴权等纯报文收发/解析类），
        # 它就是被 12c 反例豁免的纯协议/纯配置字 FUN，V36 应跳过而非 fail
        #（此前对这类纯协议 FUN 强制要求三链 → 假 fail）。
        if not re.search(r"parsed_ui_ue", src_val):
            continue
        missing = []
        if not _v36_ue_re.search(src_val):
            missing.append("UE链")
        if not _v36_ui_re.search(src_val):
            missing.append("UI链")
        if not any("parsed_ui_ue" not in m.group(0)
                   for m in _v36_proto_re.finditer(src_val)):
            missing.append("协议链")
        rul_val = _v36_field(blk_main, "处理规则")
        if not (re.search(r"§\S+", rul_val)
                and re.search(_V36_CHAIN_KW, rul_val)):
            missing.append("触发链(处理规则)")
        if missing:
            v36_fails += 1
            if len(v36_examples) < 5:
                v36_examples.append(f"{fid}: 缺 {'+'.join(missing)}")
    chk("V36 UI+UE+协议 三源挂钩 (interface-display FUN triple-source linkage, "
        "rule 12e / V2.13)",
        v36_fails == 0,
        f"{v36_fails} interface-display FUNs lack required links/chain "
        f"(sample: {v36_examples}); [UI-LOCAL] entries: {len(ui_local_entries)} "
        "(listed at report tail for review CHK-UI-LOCAL)",
        severity="fail")

    # ─────────────────────────────────────────────────────────────────
    # V38/V39 — 触发源闭环（V2.17）。
    #
    # 背景：界面显示类需求写清了「显示什么」，却没有产物承载「谁触发它」。
    # V36 只检查处理规则里有没有那句触发链**散文**——散文进不了下游，SW-ARCH
    # 分不到模块、coding-plan 派不出调用关系，最终表现为「函数生成了但没人调用 /
    # 触发方式没做」。这里把触发源升级为可机检 token 并做双向闭环：
    #   V38 正向：每个「触发源」token 必须能在 specs/protocols/*.json 解析到
    #   V39 反向：本侧接收的每个信号，要么被 ≥1 条 SWR 消费，要么显式写不使用理由
    # ─────────────────────────────────────────────────────────────────
    sig_idx = signal_index.load_index()
    trig_tokens: list[tuple[str, str]] = []   # (swr_id, token)
    for blk in swr_blocks_full:
        blk_body = re.split(r"\n#### ", blk, maxsplit=1)[0]
        hid_m = re.match(rf"#### ({re.escape(spec_id)}-SWR-[A-Z]+-\d{{4}})", blk_body)
        fid = hid_m.group(1) if hid_m else "?"
        tm = re.search(r"^-\s*\*\*触发源\*\*\s*[:：]\s*(.+)$", blk_body, re.M)
        if not tm:
            continue
        val = tm.group(1).strip()
        if val.startswith("N/A") or val.startswith("n/a"):
            continue
        for tok in re.split(r"[；;、,]\s*", val):
            # V38 增强：剥 markdown 行内代码反引号（不限于首尾，
            # Worker 常写 `` `token` ``）与尾随中英文标点（`` `token`。 ``/`token`；`
            #），否则 resolve_token 把 '`、。' 当报文名/信号名一部分 → 假 fail。
            tok = tok.strip()
            tok = tok.replace("`", "").strip()
            tok = re.sub(r"[。；;，、.!?]+$", "", tok).strip()
            # V38 补丁：`` `N/A` ``（markdown 代码包裹）剥反引号后
            # 仍须识别为"无协议触发"，否则被 resolve_token 当作 bus='N' 假 fail
            #（Worker 为纯本地行为填 N/A 时常加反引号）。
            if tok.upper() in ("N/A", "NA", "NONE", "—", "-"):
                continue
            if tok:
                trig_tokens.append((fid, tok))

    if not sig_idx:
        chk("V38 触发源 token 可解析 (trigger-source resolvable)", True,
            "skipped: project/specs/protocols/*.json 不存在", severity="warn")
    else:
        v38_bad = []
        for fid, tok in trig_tokens:
            ok_tok, why = signal_index.resolve_token(tok, sig_idx)
            if not ok_tok:
                v38_bad.append(f"{fid}: {tok} — {why}")
        chk("V38 触发源 token 可解析 (trigger-source resolvable)",
            len(v38_bad) == 0,
            f"{len(v38_bad)} 个触发源无法在协议 JSON 中解析 "
            f"(sample: {v38_bad[:3]}); 共检 {len(trig_tokens)} 个 token",
            severity="fail")

    # V39 — 信号反向覆盖
    binding = None
    if signal_binding_path and Path(signal_binding_path).exists():
        try:
            binding = json.loads(Path(signal_binding_path).read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            binding = None
    if not binding:
        chk("V39 信号反向覆盖 (every rx signal consumed or justified)", True,
            "skipped: 无 signal-binding.json（先跑 gen-signal-binding 策略）",
            severity="warn")
        v39_uncovered = []
    else:
        # V39 补丁：触发源 token 允许报文级 BUS/MSG（规则 12e 触发源
        # 定义 BUS/MSG[/SIGNAL]）。报文级 token 表达"该报文被消费"，应认可其覆盖
        # 该报文下**所有**接收信号——此前 V39 只认信号级精确匹配，致 Worker 填报文级
        # token 时其下信号恒判未覆盖（粒度假 fail）。
        consumed = {signal_index.normalize_token(t) for _f, t in trig_tokens}
        consumed_msgs: set[str] = set()
        for _f, t in trig_tokens:
            parts = [p for p in t.split("/") if p.strip()]
            if len(parts) >= 2:
                consumed_msgs.add(parts[0].upper() + "/" + parts[1])
        sigs = binding.get("signals") or {}
        v39_uncovered = []
        for tok, meta in sigs.items():
            if signal_index.normalize_token(tok) in consumed:
                continue
            parts = tok.split("/")
            if len(parts) >= 2 and (parts[0].upper() + "/" + parts[1]) in consumed_msgs:
                continue
            if (meta or {}).get("unused_reason"):
                continue
            v39_uncovered.append(tok)
        covered_n = len(sigs) - len(v39_uncovered)
        chk("V39 信号反向覆盖 (every rx signal consumed or justified)",
            len(v39_uncovered) == 0,
            f"{len(v39_uncovered)}/{len(sigs)} 个接收侧信号既无 SWR 消费也无 "
            f"unused_reason（触发方式缺失的直接证据）"
            f"(sample: {sorted(v39_uncovered)[:5]}); 已闭合 {covered_n}",
            severity="fail")

    # ─────────────────────────────────────────────────────────────────
    # V42 — 产品级隐性需求条目覆盖（config-inject-implicit 注入链闭环）。
    #   产品级隐性软件需求（project/inputs/baselines/<track>-implicit-prd.md，
    #   定义 = 正向 SW-SRS 与逆向 SRS 比对产出的隐性软件需求）经
    #   config-inject-implicit 挂到本轨 config.domains[*].docs[]（parsed_path
    #   含 baselines/<track>-implicit-prd.md）。每域挂载的该文档，其需求型小节
    #   （§N.N...）须被本域 ≥1 条 SWR 的「需求来源」以「§小节号」引用，与 V27
    #   同口径（V27 因 cited_basenames 不含 baselines 而不覆盖本类文档）。
    #   未挂该文档（隐性需求未产出 / 未注入）→ 整体 skip（pass），零阻塞。
    # ─────────────────────────────────────────────────────────────────
    _impl_uncovered: list[tuple[str, str, int, int, list[str]]] = []
    for d in (config_obj.get("domains", []) if config_obj else []):
        for doc in d.get("docs", []) or []:
            parsed = doc.get("parsed_path") or doc.get("raw_path") or ""
            if "implicit-prd" not in parsed:
                continue
            real_path = _resolve_doc_path(parsed)
            if real_path is None:
                continue
            try:
                _impl_text = real_path.read_text(encoding="utf-8")
            except (OSError, UnicodeDecodeError):
                continue
            _impl_secs: list[str] = []
            for hm in re.finditer(r"^(#{1,4})\s+(.+?)\s*$", _impl_text, re.MULTILINE):
                title = hm.group(2).strip()
                if NON_REQ_HEADERS.search(title):
                    continue
                snm = SEC_NUM_RE.match(title)
                if snm:
                    _impl_secs.append(snm.group(1).rstrip("."))
            if not _impl_secs:
                continue
            covered_n = sum(1 for s in _impl_secs if s in swrs_sec_refs)
            missing_n = [s for s in _impl_secs if s not in swrs_sec_refs]
            _impl_uncovered.append((str(d.get("name", "?")), parsed,
                                    covered_n, len(_impl_secs), missing_n))
    if _impl_uncovered:
        _bad = [(nm, cov, tot, miss)
                for nm, _p, cov, tot, miss in _impl_uncovered if cov != tot]
        _lines = [f"{nm}: {cov}/{tot} 覆盖，缺 {miss[:5]}" for nm, cov, tot, miss in _bad]
        chk("V42 隐性需求条目覆盖 (已挂载 implicit-prd 的每条需求型小节被 ≥1 SWR 引用)",
            not _bad,
            ("隐性需求未覆盖 " + "；".join(_lines)) if _bad
            else f"隐性需求全条目覆盖（{len(_impl_uncovered)} 域挂载 implicit-prd）",
            severity="fail")
    else:
        chk("V42 隐性需求条目覆盖 (未挂载 implicit-prd → skip)",
            True, "未挂载产品级隐性需求文档（未产出/未注入），本检查跳过零阻塞",
            severity="fail")

    # ─────────────────────────────────────────────────────────────────
    # V43~V45 — UIUE 交互单元闭环（V2.20，挂接矩阵 uiue_link_matrix.json 存在才检）。
    #   分母 = 矩阵中 owner_domain ∈ 本轨 config 域、disposition ∈ {link, prd_gap} 的 UXU。
    #   V43 覆盖：UXU 被 ≥1 条 SWR 的需求来源 / 交互链块引用，或在 partial summary 登记 uxu_not_carried
    #   V44 交互链：link 类 UXU 至少一个承接 SWR 含其交互链块，①~⑤ 齐全，③ 协议 token 可解析
    #   V45 PRD 一致：link 类 UXU 至少一个承接 SWR 的上层追溯含矩阵 prd 之一
    # ─────────────────────────────────────────────────────────────────
    uxu_stats = {"uxu_total": 0, "uxu_carried": 0, "uxu_not_carried": 0, "chain_tbd": 0}
    carry_rows: list[str] = []
    matrix = uiue_link.load_matrix(uiue_matrix_path) if uiue_matrix_path else None
    if not matrix:
        for nm in ("V43 UXU 覆盖 (UIUE interaction-unit coverage)",
                   "V44 交互链完整 (interaction chain ①~⑤ + resolvable ③)",
                   "V45 PRD 挂接一致 (carrier SWR traces matrix REQ)"):
            chk(nm, True, "skipped: 无 uiue_link_matrix.json（未接入 UIUE 挂接链）", severity="warn")
    else:
        dom_names = {d.get("name") for d in (config_obj or {}).get("domains", [])}
        denom = {uid: u for uid, u in (matrix.get("units") or {}).items()
                 if u.get("owner_domain") in dom_names and u.get("disposition") in ("link", "prd_gap")}

        def _fld(blk: str, name: str) -> str:
            m = re.search(rf"^-\s*\*\*{name}\*\*\s*[:：]\s*(.*?)(?=^-\s*\*\*|\Z)", blk, re.M | re.S)
            return m.group(1) if m else ""

        cited: dict[str, list[str]] = {}
        chained: dict[str, list[tuple[str, dict]]] = {}
        traces: dict[str, str] = {}
        for blk in swr_blocks_full:
            body = re.split(r"\n#### ", blk, maxsplit=1)[0]
            hm = re.match(rf"#### ({re.escape(spec_id)}-SWR-[A-Z]+-\d{{4}})", body)
            sid = hm.group(1) if hm else "?"
            traces[sid] = _fld(body, "上层追溯")
            for uid in set(uiue_link.UXU_RE.findall(_fld(body, "需求来源"))):
                cited.setdefault(uid, []).append(sid)
            for cb in uiue_link.parse_chain_blocks(_fld(body, "处理规则")):
                for uid in cb["units"]:
                    cited.setdefault(uid, []).append(sid)
                    chained.setdefault(uid, []).append((sid, cb))
        not_carried: set[str] = set()
        mdir = Path(uiue_matrix_path).parent
        for sf in sorted(mdir.glob("swe-swr-partial-*-summary.md")):
            stxt = sf.read_text(encoding="utf-8")
            for m in re.finditer(r"uxu_not_carried\s*[:：](.*?)(?=^\s*[A-Za-z_]+\s*[:：]|\Z)", stxt, re.M | re.S):
                not_carried |= set(uiue_link.UXU_RE.findall(m.group(1)))
        v43_bad = [uid for uid in denom if uid not in cited and uid not in not_carried]
        v44_bad, v45_bad = [], []
        for uid, u in denom.items():
            if u.get("disposition") != "link" or uid in not_carried:
                continue
            blocks = chained.get(uid) or []
            good = False
            for sid, cb in blocks:
                segs = cb["segments"]
                if not all(str(segs.get(mk, "")).strip() for mk in uiue_link.CHAIN_SEGMENTS):
                    continue
                toks = uiue_link.tokens_in(segs.get("③", ""))
                uxu_stats["chain_tbd"] += len(re.findall(r"TBD", segs.get("③", "")))
                bad_tok = [t for t in toks if not uiue_link.resolve_channel(t, sig_idx)[0]]
                if (toks or "TBD" in segs.get("③", "")) and not bad_tok:
                    good = True
                    break
            if not good:
                v44_bad.append(uid)
            carriers = set(cited.get(uid) or [])
            if not any(p in traces.get(s, "") for s in carriers for p in u.get("prd") or []):
                v45_bad.append(uid)
            carry_rows.append(f"| {uid} | {'、'.join(sorted(carriers)) or '—'} | "
                              f"{(u.get('prd') or ['—'])[0]} | "
                              f"{'、'.join(t for c in u.get('chains') or [] for t in c.get('channel') or [])[:120]} |")
        uxu_stats.update(uxu_total=len(denom),
                         uxu_carried=sum(1 for uid in denom if uid in cited),
                         uxu_not_carried=sum(1 for uid in denom if uid in not_carried and uid not in cited))
        chk("V43 UXU 覆盖 (UIUE interaction-unit coverage)", not v43_bad,
            f"{len(v43_bad)}/{len(denom)} 个 UXU 既无 SWR 承接也未登记 uxu_not_carried (sample: {v43_bad[:8]})",
            severity="fail")
        chk("V44 交互链完整 (interaction chain ①~⑤ + resolvable ③)", not v44_bad,
            f"{len(v44_bad)} 个 link 类 UXU 缺五段齐全且 ③ token 可解析的交互链块 (sample: {v44_bad[:8]})",
            severity="fail")
        chk("V45 PRD 挂接一致 (carrier SWR traces matrix REQ)", not v45_bad,
            f"{len(v45_bad)} 个 link 类 UXU 的承接 SWR 上层追溯不含矩阵主 REQ (sample: {v45_bad[:8]})",
            severity="fail")

    summary = {
        "total_checks": len(results),
        "pass": sum(1 for r in results if r["pass"]),
        "fail": sum(1 for r in results if not r["pass"] and r["severity"] == "fail"),
        "warn": sum(1 for r in results if not r["pass"] and r["severity"] == "warn"),
        "swr_total": swr_count,
        "prd_coverage": f"{len(covered)}/{len(prd_ids)}",
        "prd_forward_coverage": f"{len(prd_ids) - len(uncovered_prd)}/{len(prd_ids)}",
        "orphan_swrs": v20_orphans,
        "tbd_count": tbd_count,
        "asil": asil_counts,
        "prd_id_pattern": prd_id_pattern,
        "ui_local_count": len(ui_local_entries),
        "trigger_tokens": len(trig_tokens),
        "signal_uncovered": len(v39_uncovered),
        **uxu_stats,
    }

    # Write a small markdown report next to output
    report_path = output_path.parent / f"verify-{output_path.stem}.md"
    report_lines = [f"# Verify Report — {output_path.name}",
                    f"- total: {summary['total_checks']}, "
                    f"pass: {summary['pass']}, "
                    f"fail: {summary['fail']}, "
                    f"warn: {summary['warn']}",
                    f"- SWR: {swr_count}, PRD coverage: {summary['prd_coverage']}",
                    f"- prd_id_pattern: `{prd_id_pattern}`",
                    "",
                    "| Check | Result | Detail |", "|---|---|---|"]
    for r in results:
        flag = "PASS" if r["pass"] else ("WARN" if r["severity"] == "warn" else "FAIL")
        report_lines.append(f"| {r['name']} | {flag} | {r['msg']} |")
    if ui_local_entries:
        report_lines += [
            "",
            "## UI-LOCAL 条目清单（无协议触发本地行为 — 供 review CHK-UI-LOCAL 人工终审）",
            "",
            f"共 **{len(ui_local_entries)}** 条。每条须人工确认「确无协议触发」判定正确；",
            "若实际由协议信号触发，应补 UI+UE+协议 三链来源后重跑 merge+verify。",
            "",
        ]
        report_lines += [f"- {e}" for e in ui_local_entries]
    if carry_rows:
        carry_hdr = ["| UXU | 承接 SWR | 主 REQ | ③ 通道 token |", "|---|---|---|---|"]
        report_lines += ["", "## UIUE 承接矩阵（V43~V45；全表见同目录 uiue-carry-*.md）", "",
                         f"UXU {uxu_stats['uxu_total']} 个：承接 {uxu_stats['uxu_carried']}、"
                         f"登记不承接 {uxu_stats['uxu_not_carried']}、交互链 TBD {uxu_stats['chain_tbd']}。", ""]
        report_lines += carry_hdr + carry_rows[:40]
        (output_path.parent / f"uiue-carry-{output_path.stem}.md").write_text(
            "\n".join([f"# UIUE 承接矩阵 — {output_path.name}", ""] + carry_hdr + carry_rows) + "\n",
            encoding="utf-8")
    report_path.write_text("\n".join(report_lines) + "\n", encoding="utf-8")

    return {"summary": summary, "results": results,
            "report": str(report_path)}
