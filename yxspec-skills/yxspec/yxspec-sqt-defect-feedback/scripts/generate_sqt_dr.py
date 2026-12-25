#!/usr/bin/env python3
"""Generate streamlined sqt-dr from defect-report def-ctx.json."""
from __future__ import annotations

import argparse
import json
import os as _os
import re
import sys as _sys
from collections import Counter
from datetime import datetime
from pathlib import Path
from typing import Any

# Import shared counting functions from lifecycle module (single authority)
# v5 迁移改造：旧包 scripts/ 同目录互 import → 跨 cell 场景下 lifecycle ops 目录经
# --lifecycle-ops 显式注入（config 传 generate-dr 策略 cell 的 config，值 = lifecycle cell
# scripts/ops 的 repo 相对路径）；缺省兜底 = 本目录（同 cell 部署时零参数可用）。
_scripts_dir = Path(__file__).resolve().parent
if str(_scripts_dir) not in _sys.path:
    _sys.path.insert(0, str(_scripts_dir))


def _bind_lifecycle_ops(lifecycle_ops_dir: str | None) -> None:
    """把 lifecycle ops 目录加入 sys.path 并绑定四个共享函数（幂等，可在 main 前调用）。"""
    if lifecycle_ops_dir:
        p = Path(lifecycle_ops_dir)
        if not p.is_absolute():
            p = (Path.cwd() / p)
        if str(p) not in _sys.path:
            _sys.path.insert(0, str(p))
    import sqt_defect_lifecycle as _lc
    globals()["_build_index_yaml"] = _lc._build_index_yaml
    globals()["_count_ci_statuses_in_dr"] = _lc._count_ci_statuses_in_dr
    globals()["_count_def_statuses_in_dr"] = _lc._count_def_statuses_in_dr
    globals()["_rebuild_index_body"] = _lc._rebuild_index_body

# ── 缺陷优先级排序权重（P1-Immediate > P2-High > P3-Medium > P4-Low，对齐 sqt-strategy §0.12.2 defect_priority） ──
# 注：def_priority 是缺陷优先级（§0.12.2），与 tc_priority（§0.12.1，P0~P3）是独立 P 体系，禁止混用排序权重
_def_priority_rank = lambda v: {"P1-Immediate": 4, "P2-High": 3, "P3-Medium": 2, "P4-Low": 1}.get(v, 0)

VALID_ROOT = {"协议/字段问题", "业务逻辑问题", "测试环境问题", "需求/协议歧义"}
VALID_IMPACT = {"none", "stale", "review_required"}
VALID_RESP = {"测试用例", "测试脚本", "测试环境", "编码修复", "待确定", "UF阻塞"}

SQT_DR_TEMPLATE_SECTIONS = [
    "## 1. 批次概览",
    "## 2. 开发定位视图（fix group）",
    "## 3. 缺陷密度分析",
    "## 4. 需求影响状态表",
    "## 5. 追溯矩阵",
    "## 6. ci 回归计划",
    "## 7. kpi 汇总",
    "## 8. 下一步推荐修复命令",
]
SQT_DR_NEXT_STEP_SUBSECTIONS = [
    "### 8.1 上游反馈候选命令",
    "### 8.2 app-coding 推荐入口",
    "### 8.3 缺陷生命周期状态更新命令",
    "### 8.4 测试复测与关闭命令",
    "### 8.5 闭环执行顺序",
]

REPORT_SECTION_ALIASES = {
    "summary": ("§1 缺陷摘要", "缺陷摘要", "q1"),
    "env_version": ("§2 环境与版本", "§3 环境与版本", "环境与版本", "版本"),
    "repro": ("§3 复现步骤", "§4 复现步骤", "复现步骤", "q3", "q4"),
    "evidence": ("§4 证据摘要", "§6 证据摘要", "§6 日志与报文证据", "证据摘要", "日志与报文证据", "q4", "q6"),
    "initial_location": ("§5 初步定位", "§9 初步定位", "初步定位", "修复建议", "q5", "q9"),
    "trace_feedback": ("追溯与反馈字段", "trace feedback", "反馈字段"),
}


def txt(v: Any, default: str = "tbd — 待人工确认") -> str:
    if v is None:
        return default
    if isinstance(v, list):
        return ", ".join(str(x) for x in v) if v else default
    if isinstance(v, dict):
        return json.dumps(v, ensure_ascii=False)
    s = str(v).strip()
    return s if s else default



def lower_preserve_hex(v: Any) -> str:
    text = txt(v, "")
    if not text:
        return text
    parts: list[str] = []
    last = 0
    for m in re.finditer(r"0x[0-9A-Fa-f]+", text):
        parts.append(text[last:m.start()].lower())
        h = m.group(0)
        parts.append("0x" + h[2:].upper())
        last = m.end()
    parts.append(text[last:].lower())
    return "".join(parts)


def disp(v: Any, default: str = "tbd — 待人工确认") -> str:
    if v is None:
        return default
    if isinstance(v, list):
        return ", ".join(lower_preserve_hex(x) for x in v) if v else default
    if isinstance(v, dict):
        return json.dumps(v, ensure_ascii=False).lower()
    s = str(v).strip()
    return lower_preserve_hex(s) if s else default

def workspace_root(start: Path) -> Path | None:
    # v5 迁移改造：workspace 标记从旧仓（project/ + yxspec/ 双标记，或目录名特判）收敛为
    # 「含 project/ + core/ 的最近祖先」——v5 声明式架构仓业务路径全部 repo 相对（project/...），
    # 策略 cell config 显式传参；本函数仅作缺省兜底（cwd=repo root 时直接命中仓库根）。
    current = start if start.is_dir() else start.parent
    for path in (current, *current.parents):
        if (path / "project").exists() and (path / "core").exists():
            return path
    return None


def repo_relative_path(path: Path, root_hint: Path | None = None) -> str:
    root = workspace_root(root_hint or path) or workspace_root(Path.cwd())
    try:
        resolved = path.resolve()
    except OSError:
        resolved = path
    if root:
        try:
            return resolved.relative_to(root.resolve()).as_posix()
        except ValueError:
            pass
    return str(path).replace("\\", "/")


def pct(n: int, d: int) -> str:
    return "0.0%" if d == 0 else f"{n * 100.0 / d:.1f}%"


def density_value(n: int, d: int) -> str:
    return "n/a" if d == 0 else f"{n / d:.3f}"


def density_100(n: int, d: int) -> str:
    return "n/a" if d == 0 else f"{n * 100.0 / d:.1f}"


def req_category(item: dict) -> str:
    tc = lower_preserve_hex(tc_id(item)).upper()
    if "-TC-FUNC-" in tc:
        return "FUNC"
    if "-TC-IF-" in tc:
        return "IF"
    if "-TC-PERF-" in tc:
        return "PERF"
    if "-TC-SAFE-" in tc or "-TC-SAF-" in tc:
        return "SAFE"
    if "-TC-ENV-" in tc:
        return "ENV"
    if "-TC-REG-" in tc:
        return "REG"
    return "unknown"


# ── Domain-keyword module preference ──────────────────────────────────
# When multiple real (non-mod-unknown) module candidates exist, prefer the
# one whose name/path matches the TC-ID domain.  MOD-001 (tsp) is a catch-all
# that scores high for every DEF because MQTT is the common uplink path;
# domain-specific modules (bt_app for BLE, alarm for ALM, tsp_mqtt for MQTT
# interface tests) are more precise for traceability.
DOMAIN_KEYWORDS = {
    "BLE": ["bt_app", "ble"],
    "ALM": ["alarm"],
    "SIF": ["sif"],
    "GNSS": ["gnss"],
    "MQTT": ["tsp_mqtt", "mqtt"],
    "TSP": ["tsp_mqtt", "mqtt"],
    "CTL": ["ctl"],
    "SEC": ["sec"],
    "LED": ["led"],
    "PWR": ["pwr"],
    "OTA": ["ota"],
    "SYS": ["sys"],
    "NET": ["net"],
}

TC_ID_DOMAIN_RE = re.compile(r"TC-(?:FUNC|IF)-([A-Z0-9]+)-", re.IGNORECASE)


def _extract_tc_domain(tc: str) -> str | None:
    m = TC_ID_DOMAIN_RE.search(tc)
    return m.group(1).upper() if m else None


def _domain_preferred_module(item: dict, real_mods: list[dict]) -> dict | None:
    """Return the best domain-matching module from real_mods, or None."""
    tc = tc_id(item)
    domain = _extract_tc_domain(tc)
    if not domain:
        return None
    keywords = DOMAIN_KEYWORDS.get(domain, [])
    if not keywords:
        return None
    # Score each real module by keyword match in module_name + module_path
    best = None
    best_score = -1
    for mod in real_mods:
        name = str(mod.get("module_name", "") or "").lower()
        path = str(mod.get("module_path", "") or "").lower()
        mid = str(mod.get("module_id", "") or "").lower()
        score = 0
        for kw in keywords:
            if kw in name:
                score += 3
            if kw in path:
                score += 2
            if kw in mid:
                score += 1
        if score > best_score:
            best_score = score
            best = mod
    return best if best_score > 0 else None


def module(item: dict) -> dict:
    mods = item.get("candidate_modules") or []
    if mods:
        # Separate real modules from mod-unknown
        real_mods = [m for m in mods if str(m.get("module_id") or "").strip().lower() != "mod-unknown"]
        # 1. Try domain-keyword match first
        if real_mods:
            preferred = _domain_preferred_module(item, real_mods)
            if preferred is not None:
                mod = dict(preferred)
                mod.setdefault("module_path", item.get("module_path") or "tbd — 待人工确认")
                return mod
        # 2. Fall back to highest-scored real module
        if real_mods:
            mod = dict(real_mods[0])
            mod.setdefault("module_path", item.get("module_path") or "tbd — 待人工确认")
            return mod
        # 3. Only mod-unknown available — use first (best-scored mod-unknown)
        mod = dict(mods[0])
        mod.setdefault("module_path", item.get("module_path") or "tbd — 待人工确认")
        return mod
    return {"module_id": "mod-unknown", "module_name": txt(None), "module_path": item.get("module_path") or "tbd — 待人工确认"}


def tc_id(item: dict) -> str:
    return (item.get("tc_ids") or [item.get("tc_id") or txt(None)])[0]


def reqs(item: dict) -> list[str]:
    chain = item.get("trace_chain") or {}
    ids: list[str] = []
    # TRC-01 方案a：SQT链锚定PRD，优先读 prd_id (REQ-F)；sys_req_ids/swr_ids 作历史兼容保留
    for key in ("prd_id", "sys_req_ids", "swr_ids", "derived_requirements"):
        if key == "prd_id":
            prd = chain.get(key) or item.get(key)
            if prd and prd not in ids:
                ids.append(prd)
        else:
            for rid in chain.get(key) or item.get(key) or []:
                if rid and rid not in ids:
                    ids.append(rid)
    return ids


def legacy(target: str) -> str:
    return {"业务逻辑问题": "code", "协议/字段问题": "code", "测试环境问题": "environment", "需求/协议歧义": "requirement"}.get(target, "code")


def req_summary(item: dict, limit: int = 3) -> str:
    ids = reqs(item)
    if not ids:
        return "未定位到需求锚点（PRD/SYS-REQ/SWR）"
    return ", ".join(ids[:limit])


def impact_action(item: dict) -> str:
    trace = item.get("trace_status") or "missing"
    gap = str(item.get("trace_gap_reason") or "").strip()
    target = item.get("target_root_cause") or "业务逻辑问题"
    resp = responsibility(item)
    action = ((item.get("requirement_impact") or {}).get("action") or "none")
    if trace in {"partial", "missing"} or gap not in {"", "n/a"}:
        return "review_required"
    if target == "需求/协议歧义":
        return "review_required"
    if resp == "测试用例":
        return "review_required"
    return action if action in VALID_IMPACT else "none"


def impact_reason(item: dict, action: str) -> str:
    impact = item.get("requirement_impact") or {}
    raw_reason = str(impact.get("reason") or "").strip()
    trace = item.get("trace_status") or "missing"
    gap = str(item.get("trace_gap_reason") or "").strip()
    target = item.get("target_root_cause") or "业务逻辑问题"
    resp = responsibility(item)
    req_text = req_summary(item)
    if action == "stale":
        return raw_reason if raw_reason and "未识别" not in raw_reason else f"已追溯到 {req_text}，但证据提示需求/协议/测试期望存在版本漂移或冲突，需上游裁定。"
    if action == "review_required":
        if trace in {"partial", "missing"} or gap not in {"", "n/a"}:
            return f"需求追溯未完整闭合（trace_status={trace}，gap={gap or 'n/a'}），需补齐需求锚点（PRD/TR）后再判定责任。"
        if target == "需求/协议歧义":
            return f"已追溯到 {req_text}，但 target_root_cause=需求/协议歧义，需求/协议/验收口径存在歧义，需上游评审。"
        if resp == "测试用例":
            return f"已追溯到 {req_text}，但责任分类为 测试用例，需复核 TC 期望、前置条件或验收口径是否与需求一致。"
        return raw_reason if raw_reason and "未识别" not in raw_reason else f"已追溯到 {req_text}，但证据需要进一步需求/测试口径评审。"
    return f"关联需求锚点：{req_text}；trace_status={trace}。当前失败归类为 {target}/{resp}，证据指向实现、测试环境或脚本闭环，未触发需求缺失、过期、冲突或验收口径歧义。"


def has_app_src_module_path(item: dict) -> bool:
    candidates = [item.get("module_path"), (item.get("trace_chain") or {}).get("module_path")]
    candidates.extend(m.get("module_path") for m in (item.get("candidate_modules") or []))
    candidates.append(module_path(item))
    return any(str(p or "").startswith("project/source/app_src/") for p in candidates)


def responsibility(item: dict) -> str:
    value = item.get("responsibility_class") or "待确定"
    value = value if value in VALID_RESP else "待确定"
    if value == "待确定":
        if has_app_src_module_path(item) and not has_retest_blocking_evidence_gap(item) and not is_platform_state_inconsistent(item):
            return "编码修复"
    return value


def module_path(item: dict) -> str:
    # Return the primary module path. Priority:
    # 1) Domain-aware module() result (most precise)
    # 2) item-level module_path from def-ctx (may be generic but real)
    # 3) trace_chain path
    # 4) TBD
    def real(p: Any) -> str | None:
        v = str(p or "").strip()
        return v if v.startswith("project/source/app_src/") else None

    # 1) Domain-aware module() gives the best domain-specific match
    best_mod = module(item)
    mpath = real(best_mod.get("module_path"))
    if mpath:
        return mpath
    # 2) Fall back to item-level
    mpath = real(item.get("module_path"))
    if mpath:
        return mpath
    # 3) Fall back to trace_chain
    mpath = real((item.get("trace_chain") or {}).get("module_path"))
    if mpath:
        return mpath
    return "tbd — 待人工确认"


def display_path(value: Any) -> str:
    raw = txt(value)
    if raw == "tbd — 待人工确认":
        return raw
    return repo_relative_path(Path(raw), Path.cwd())


def load_config_spec_id(config_path: Path) -> str:
    if not config_path.is_file():
        raise SystemExit(f"yxspec config missing: {config_path} — 请先执行 /yxspec:init 初始化项目配置（spec_id）")
    data = json.loads(config_path.read_text(encoding="utf-8"))
    spec_id = str(data.get("spec_id") or "").strip()
    if not spec_id:
        raise SystemExit(f"spec_id missing in yxspec config: {config_path}")
    return spec_id


def validate_spec_id(config_spec_id: str, cli_spec_id: str | None, allow_override: bool) -> str:
    if not cli_spec_id:
        return config_spec_id
    cli_spec_id = cli_spec_id.strip()
    if cli_spec_id != config_spec_id and not allow_override:
        raise SystemExit(
            f"--spec-id ({cli_spec_id}) differs from project config spec_id ({config_spec_id}); "
            "use --allow-spec-id-override only for reviewed legacy SQT-DR numbering"
        )
    return cli_spec_id


def default_config_path(out_path: Path) -> Path:
    root = workspace_root(out_path) or workspace_root(Path.cwd()) or Path.cwd()
    return root / "project" / "config" / "yxspec.json"


def default_doc_glob(out_path: Path, subdir: str, pattern: str) -> list[Path]:
    root = workspace_root(out_path) or workspace_root(Path.cwd()) or Path.cwd()
    return sorted((root / "project" / "specs" / subdir).glob(pattern))


def split_cli_paths(values: list[str] | None) -> list[Path]:
    paths: list[Path] = []
    for value in values or []:
        for part in re.split(r"[,;]", value):
            part = part.strip()
            if not part:
                continue
            expanded = sorted(Path().glob(part)) if any(ch in part for ch in "*?[") else []
            paths.extend(expanded or [Path(part)])
    return paths


def validate_input_docs(out_path: Path, sqt_tc_docs: list[Path], sqt_tp_docs: list[Path], sys_req_docs: list[Path], strict: bool) -> dict[str, Any]:
    docs = {
        "sqt_tc": sqt_tc_docs or default_doc_glob(out_path, "sqt-tc", "sqt-tc-*.md"),
        "sqt_tp": sqt_tp_docs or default_doc_glob(out_path, "sqt-tp", "sqt-tp-*.md"),
        "sys_req": sys_req_docs or default_doc_glob(out_path, "sys", "sys-req-*.md"),
    }
    summary: dict[str, Any] = {}
    for key, paths in docs.items():
        existing = [path for path in paths if path.is_file()]
        summary[key] = [repo_relative_path(path, out_path) for path in existing]
        if strict and not existing:
            raise SystemExit(f"required {key} docs missing for sqt-dr generation")
    return summary


def enhance_items_from_input_docs(items: list[dict], input_docs: dict[str, Any]) -> None:
    sqt_tc_count = len(input_docs.get("sqt_tc") or [])
    sqt_tp_count = len(input_docs.get("sqt_tp") or [])
    sys_req_count = len(input_docs.get("sys_req") or [])
    for item in items:
        item.setdefault("sqt_dr_input_docs", input_docs)
        if sys_req_count == 0 and item.get("trace_status") == "complete":
            item["trace_status"] = "partial"
            item["trace_gap_reason"] = "SYS-REQ 文档未提供（TRC-01 注：SQT 链锚定 PRD，SYS-REQ 为历史兼容检查；现役追溯链 = TC→TR.prd_id）"
        if sqt_tc_count == 0:
            item.setdefault("requirement_impact", {})["action"] = "review_required"
            item["requirement_impact"]["reason"] = "SQT-TC 文档未提供，无法复核失败 TC 的预期/实际/验收口径"
        if sqt_tp_count == 0 and item.get("responsibility_class") == "测试环境":
            item.setdefault("requirement_impact", {})["action"] = "review_required"
            item["requirement_impact"]["upstream_stage"] = "sqt_strategy"
            item["requirement_impact"]["reason"] = "SQT-TP 文档未提供，无法复核测试策略、退出准则和环境前置条件"


# ── Fix #3: UF阻塞联动 ──────────────────────────────────────────────────
# 扫描 feedback-index.json 中 open 且 blocked_stages 包含 swe_coding 的 UF，
# 若 DEF 的 TC-ID 或 DEF-ID 命中 UF 覆盖范围（从 origin.anchors 提取），
# 自动将 responsibility_class 改为 blocked_by_uf，使其不进 app-coding fix group。

# TC-ID 形态多样：TC-IF-MQTT-026 / TC-FUNC-DAQ-003 / SQT-TC-2026-001-TC-IF-MQTT-028
# 核心匹配后缀 "TC-<CAT>-<MOD>-<SEQ>"（3位数字）
TC_ID_SUFFIX = re.compile(r"TC-([A-Z]+)-([A-Z0-9]+)-(\d{3})", re.IGNORECASE)
DEF_ID_PATTERN = re.compile(r"def-\d{4}-\d{4}", re.IGNORECASE)


def _normalize_tc_id(tc: str) -> str:
    """Normalize any TC-ID variant to compact form: TC-IF-MQTT-026."""
    m = TC_ID_SUFFIX.search(tc)
    if not m:
        return tc.upper()
    return f"TC-{m.group(1)}-{m.group(2)}-{m.group(3)}".upper()


# Range pattern for TC-ID suffixes: TC-IF-MQTT-026~029, DEF-2026-0036~0047
TC_RANGE_RE = re.compile(
    r"TC-([A-Z]+)-([A-Z0-9]+)-(\d{3})\s*~\s*(\d{3})", re.IGNORECASE
)
DEF_RANGE_RE = re.compile(r"def-\d{4}-(\d{4})\s*~\s*(\d{4})", re.IGNORECASE)


def _extract_tc_ids_from_text(text: str) -> set[str]:
    """Extract TC-IDs from free-text, expanding ranges (e.g. TC-IF-MQTT-026~029 → 026,027,028,029).
    Handles: TC-IF-MQTT-026, SQT-TC-2026-001-TC-IF-MQTT-028, tlc25-2026-TC-FUNC-DAQ-003, etc.
    """
    ids: set[str] = set()
    # Expand ranges first
    for m in TC_RANGE_RE.finditer(text):
        cat, mod, start_str, end_str = m.group(1), m.group(2), m.group(3), m.group(4)
        for seq in range(int(start_str), int(end_str) + 1):
            ids.add(f"TC-{cat}-{mod}-{seq:03d}".upper())
    # Single TC-IDs
    for m in TC_ID_SUFFIX.finditer(text):
        compact = f"TC-{m.group(1)}-{m.group(2)}-{m.group(3)}".upper()
        ids.add(compact)
    return ids


def _extract_def_ids_from_text(text: str) -> set[str]:
    """Extract DEF-IDs from free-text, expanding ranges (e.g. def-2026-0036~0047)."""
    ids: set[str] = set()
    for m in DEF_RANGE_RE.finditer(text):
        for seq in range(int(m.group(1)), int(m.group(2)) + 1):
            ids.add(f"def-2026-{seq:04d}")
    for m in DEF_ID_PATTERN.finditer(text):
        ids.add(m.group(0).lower())
    return ids


def apply_uf_blocks(items: list[dict], project_root: Path | None = None) -> int:
    """Scan open UFs blocking swe_coding, mark covered DEFs as blocked_by_uf.

    Returns number of DEFs whose responsibility_class was changed.
    Reads feedback-index.json first; falls back to individual UF-*.md files
    if index entries have missing id/anchors/evidence.
    """
    root = project_root or workspace_root(Path.cwd()) or Path.cwd()
    fb_dir = root / "project" / "feedback"

    open_ufs: list[dict] = []

    # Read UF index to find open UFs blocking swe_coding
    fb_index = fb_dir / "feedback-index.json"
    if not fb_index.is_file():
        return 0

    try:
        fb = json.loads(fb_index.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, OSError):
        return 0

    # Index uses "feedback_id" (not "id") and has flat structure (no origin.anchors).
    # For TC-ID/DEF-ID extraction, read the linked UF-*.md file for anchors.
    blocked_uf_files: list[Path] = []
    for uf in fb.get("items", []):
        if uf.get("status") not in ("open", "fixed", "verify_failed"):
            continue
        if "swe_coding" not in (uf.get("blocked_stages") or []):
            continue
        uf_id = uf.get("feedback_id", "")
        uf_file = uf.get("file", "")
        if uf_file:
            uf_path = root / uf_file
        else:
            uf_path = fb_dir / f"{uf_id}.md"
        if uf_path.is_file():
            blocked_uf_files.append(uf_path)
        print(f"UF block source: {uf_id} ({uf.get('status')})")

    if not blocked_uf_files:
        return 0

    # Collect covered TC-IDs and DEF-IDs from UF file content (anchors + evidence)
    covered_tc_ids: set[str] = set()
    covered_def_ids: set[str] = set()
    uf_map: dict[str, str] = {}  # tc_id or def_id → UF-ID

    for uf_path in blocked_uf_files:
        try:
            text = uf_path.read_text(encoding="utf-8-sig")
        except (UnicodeDecodeError, OSError):
            continue
        uf_id = uf_path.stem
        for tc in _extract_tc_ids_from_text(text):
            covered_tc_ids.add(tc)
            uf_map[tc] = uf_id
        for did in _extract_def_ids_from_text(text):
            covered_def_ids.add(did)
            uf_map[did] = uf_id

    changed = 0
    for item in items:
        tc = tc_id(item)
        tc_compact = _normalize_tc_id(tc)
        did = lower_preserve_hex(item.get("def_id", ""))
        uf_hit = None
        if tc_compact in covered_tc_ids:
            uf_hit = uf_map[tc_compact]
        elif tc.upper() in covered_tc_ids:
            uf_hit = uf_map[tc.upper()]
        elif did in covered_def_ids:
            uf_hit = uf_map[did]
        if uf_hit and item.get("responsibility_class") == "编码修复":
            old = item["responsibility_class"]
            item["responsibility_class"] = "UF阻塞"
            item["responsibility_confidence"] = "high"
            item["responsibility_reason"] = (
                f"被 {uf_hit} 阻塞: UF 未关闭前该 DEF 的修复缺少上游需求/协议/接口权威依据，"
                f"先关闭 UF 再进入 app-coding。原分类={old}"
            )
            changed += 1

    if changed:
        print(f"UF block: {changed} DEF(s) marked blocked_by_uf ({len(blocked_uf_files)} blocking UFs)")
    return changed


def def_report_path(item: dict, ctx_dir: Path) -> str:
    for key in ("def_report_path", "report_path", "report_file"):
        value = item.get(key)
        if value:
            path = Path(value)
            if path.exists():
                return repo_relative_path(path, ctx_dir)
    def_dir = item.get("def_dir") or item.get("defect_dir")
    if def_dir:
        path = Path(def_dir) / "report.md"
        if path.exists():
            return repo_relative_path(path, ctx_dir)
    did = lower_preserve_hex(item.get("def_id"))
    if did:
        matches = sorted(ctx_dir.glob(f"{did}_*/report.md")) or sorted(ctx_dir.glob(f"**/{did}_*/report.md"))
        if matches:
            return repo_relative_path(matches[0], ctx_dir)
    return "MISSING_REPORT_PATH"


def resolve_report_path(value: str, ctx_dir: Path) -> Path | None:
    if not value or value == "MISSING_REPORT_PATH":
        return None
    path = Path(value)
    if path.is_file():
        return path
    workspace = workspace_root(ctx_dir) or workspace_root(Path.cwd())
    if workspace:
        candidate = workspace / value
        if candidate.is_file():
            return candidate
    candidate = ctx_dir / value
    return candidate if candidate.is_file() else None


def section_key(title: str) -> str | None:
    title_l = title.lower()
    for key, aliases in REPORT_SECTION_ALIASES.items():
        if any(alias.lower() in title_l for alias in aliases):
            return key
    return None


def read_def_report_sections(path: Path | None) -> dict:
    if not path or not path.is_file():
        return {"available": False, "path": "MISSING_REPORT_PATH"}
    try:
        text = path.read_text(encoding="utf-8", errors="ignore")
    except OSError:
        return {"available": False, "path": str(path).replace("\\", "/"), "reason": "report.md 读取失败"}
    sections = {key: "" for key in REPORT_SECTION_ALIASES}
    current: str | None = None
    buf: list[str] = []
    for line in text.splitlines():
        if line.startswith("##"):
            if current and buf:
                sections[current] = "\n".join(buf).strip()
            current = section_key(line)
            buf = []
            continue
        if current:
            buf.append(line)
    if current and buf:
        sections[current] = "\n".join(buf).strip()
    relevant = "\n".join(sections.values()) or text
    text_l = relevant.lower()
    sections.update({
        "available": True,
        "path": str(path).replace("\\", "/"),
        "classification_hints": {
            "mentions_app_code": any(k in text_l for k in ("app_code", "app_src", "应用侧", "app 侧", "命令分发", "业务响应触发", "mqtt 上报", "上报组包", "未触发上报", "n_set_getinfo 上报", "目标 msg_type 上报")),
            "mentions_test_env": any(k in text_l for k in ("test_env", "http 400", "http 500", "设备未连接", "设备离线", "offline", "平台状态不一致", "下行未发出", "连接态异常")),
            "mentions_device_online": any(k in text_l for k in ("设备在线", "device_info", "online", "前置条件")),
            "mentions_downlink_sent": any(k in text_l for k in ("downlink_sent", "downlink_result", "下行已发送", "下行已发出", "平台已下发", "mcp 已下发", "param_query", "n_set_get 已下发", "发送下行指令")),
            "mentions_no_target_upload": any(k in text_l for k in ("未收到目标上报", "等待设备上报", "timeout", "超时", "no valid", "reply_msg_type", "reply_raw_hex", "n_set_getinfo", "目标响应", "目标日志为空")),
        },
    })
    return sections


def md_code(value: Any) -> str:
    return f"`{txt(value)}`"


def join_br(values: list[str], limit: int | None = None) -> str:
    filtered = [v for v in values if v]
    if limit is not None:
        filtered = filtered[:limit]
    return "<br>".join(filtered) if filtered else "-"


def classify_route_rule(item: dict) -> tuple[str, str]:
    if item.get("expected_failure"):
        return "R0_KNOWN_FAIL", "@known-fail 预期失败，关联已知缺陷，不进编码/脚本/环境修复"
    if item.get("responsibility_class") == "UF阻塞":
        return "R0_UF_BLOCKED", "该 DEF 被开放 UF 阻塞，上游需求/接口未冻结，不得进入编码修复"
    if is_platform_state_inconsistent(item):
        return "R0_PLATFORM_STATE_INCONSISTENT", "平台在线态/连接态自相矛盾，先按测试环境复测"
    if has_retest_blocking_evidence_gap(item):
        return "R1_DOWNLINK_OR_EVIDENCE_BLOCKED", "DEF 级 API/断言缺失或证明下行未发出/设备未连接"
    if responsibility(item) in {"测试脚本", "测试用例", "测试环境"}:
        return "R2_NON_APP_BLOCKING_ROUTE", "已有明确测试脚本/用例/环境责任分类，禁止因 app_src 模块路径默认进入编码修复"
    if has_app_src_module_path(item) and not has_retest_blocking_evidence_gap(item) and not is_platform_state_inconsistent(item):
        return "R3_APP_SRC_DEFAULT_ROUTE", "存在 app_src 模块且无环境/脚本/用例/需求阻断，进入编码修复"
    if has_app_code_no_upload_evidence(item):
        return "R3_NO_TARGET_UPLOAD_APP_CODE", "设备在线且下行成功但未产生目标上报，进入编码修复"
    if has_timeout_without_payload(item):
        return "R4_TIMEOUT_NEEDS_EVIDENCE", "无 payload timeout 且缺少 app_src 最小输入，阻断性补证据"
    return "R5_FALLBACK_BY_RESPONSIBILITY", "按 def-ctx responsibility_class 和 target_root_cause 路由"


def route(item: dict, spec_path: Path) -> tuple[str, str, str, str, str]:
    resp = responsibility(item)
    rule_id, rule_reason = classify_route_rule(item)
    if item.get("expected_failure"):
        _did = lower_preserve_hex(item.get("def_id")) or "DEF-UNKNOWN"
        return (
            "已知失败挂起",
            f"/yxspec:sqt-defect-feedback backfill --def {_did}  # @known-fail 预期失败，关联已知缺陷，待缺陷修复复测或 @known-fail 移除后重新判定",
            "R0_KNOWN_FAIL: @known-fail 预期失败，不进阻塞修复",
            "expected_failure",
            "关联的已知缺陷修复并复测通过，或 @known-fail 标签移除后重新跑 sqt-defect-feedback 判定"
        )
    if resp == "UF阻塞":
        rule_id = f"R0_UF_BLOCKED: {rule_reason}" if rule_reason else "R0_UF_BLOCKED"
        return (
            "UF阻塞挂起",
            f"/yxspec:feedback fix UF-<UF-ID>  # 先关闭阻塞该 DEF 的 UF，再重新生成 SQT-DR 分流",
            rule_id,
            "UF阻塞",
            "UF 关闭后重新跑 sqt-defect-feedback 生成新 SQT-DR，届时再判定修复路径"
        )
    tc = tc_id(item)
    did = lower_preserve_hex(item.get("def_id")) or "DEF-UNKNOWN"
    mod = module(item)
    mpath = module_path(item)
    desc = txt(item.get("title"), "自动化测试失败")
    if resp == "测试环境":
        return ("环境修复后复测", f"修复测试环境/平台在线态/broker 连接态后执行 /yxspec:sqt-auto-test --retest-tc={tc}", f"{rule_id}: {rule_reason}", "env_unavailable", "环境修复证据闭合且关联 TC 复测通过；若复测后下行成功但目标不上报，则转入 app_code")
    if resp == "测试用例":
        return ("测试用例评审", f"/yxspec:feedback create --from sqt_defect_feedback --to sqt_case_design --severity major --issue-type contract_gap --title \"{did} 测试用例口径问题\" --origin-command /yxspec:sqt-defect-feedback --origin-artifact {spec_path.as_posix()} --evidence \"def={did}; tc={tc}\"", f"{rule_id}: {rule_reason}", "test_case_pending", "TC 更新并重新生成/同步测试脚本后复测通过")
    if resp == "测试脚本":
        return ("测试脚本修复", f"/yxspec:feedback create --from sqt_defect_feedback --to sqt_script_gen --severity major --issue-type other --title \"{did} 测试脚本字段解析/断言问题\" --origin-command /yxspec:sqt-defect-feedback --origin-artifact {spec_path.as_posix()} --evidence \"def={did}; tc={tc}; action=sqt_script_gen/test_script_fix\"", f"{rule_id}: {rule_reason}", "test_script_pending", "测试脚本更新后原 DEF 不再复现")
    if resp == "编码修复":
        cmd = (f"/app-coding 基于 {spec_path.as_posix()}，修复 {did}。责任分类：编码问题。"
               f"关联用例：{tc}。责任模块：{lower_preserve_hex(mod.get('module_id'))} {mod.get('module_name')}。模块路径：{mpath}。"
               f"现象：{desc}。请定位协议/逻辑解析、换算、状态和上报链路，完成最小代码修复，并编译验证。")
        return ("本地编码修复", cmd, f"{rule_id}: {rule_reason}", "none", "修复提交存在，编译通过，关联 TC 回归通过")
    return ("阻断性补证据确认", f"/yxspec:sqt-defect-feedback backfill --def {did} --evidence-file <补充证据>", f"{rule_id}: {rule_reason}", "evidence_missing", "补齐日志/报文/脚本/环境证据并重新分类")


def why_fields(item: dict) -> tuple[str, str, str, str, str]:
    ev = item.get("evidence") or {}
    fail = txt(item.get("error") or ev.get("failing_step_name"), "自动化断言失败")
    mod = module(item).get("module_id")
    resp = responsibility(item)
    return (
        f"用例断言失败：{fail}",
        f"初步责任分类为 {resp}，候选模块/资产为 {mod}",
        f"target_root_cause={item.get('target_root_cause') or 'logic'}，需按分类路径闭合证据",
        "阶段评审需确认责任分类是否准确，避免误路由修复",
        "将该 DEF 纳入 ci 回归/闭环证据，防止同类问题重复引入",
    )


def failure_text(item: dict) -> str:
    ev = item.get("evidence") or {}
    report = item.get("def_report_sections") or ev.get("def_report_sections") or {}
    parts = [
        item.get("title"),
        item.get("error"),
        item.get("error_signature"),
        ev.get("failing_step_name"),
        txt(ev.get("protocol_check"), ""),
        report.get("summary"),
        report.get("repro"),
        report.get("evidence"),
        report.get("initial_location"),
        report.get("fix_suggestion"),
        report.get("trace_feedback"),
    ]
    return "\n".join(str(p) for p in parts if p)


def has_timeout_without_payload(item: dict) -> bool:
    text = failure_text(item).lower()
    ev = item.get("evidence") or {}
    signals = item.get("root_cause_signals") or {}
    if signals.get("downlink_only_no_reply") is True or signals.get("param_query_no_reply") is True:
        return True
    if signals.get("target_payload_received") is True:
        return False
    reply_msg = ev.get("reply_msg_type") or item.get("reply_msg_type")
    reply_raw = ev.get("reply_raw_hex") or item.get("reply_raw_hex")
    data_null_reason = str(ev.get("data_null_reason") or item.get("data_null_reason") or "").lower()
    timeout_text = any(k in text for k in ("timeout", "no valid", "等待设备上报", "timeout_no_msg", "未收到"))
    no_reply = (
        str(reply_msg).lower() in {"", "none", "null"}
        and str(reply_raw).lower() in {"", "none", "null"}
    ) or data_null_reason == "timeout"
    no_logs = signals.get("wait_msg_expectation_observed") is True
    return timeout_text and (no_reply or no_logs)


def has_retest_blocking_evidence_gap(item: dict) -> bool:
    signals = item.get("root_cause_signals") or {}
    if signals.get("evidence_gap_requires_retest") is True:
        return True
    if signals.get("target_payload_received") is True or signals.get("device_side_receive_proven") is True:
        return False
    ev = item.get("evidence") or {}
    api_calls = ev.get("api_calls") or []
    if not api_calls:
        return True
    for c in api_calls:
        path = str(c.get("path") or "").lower()
        req = c.get("req") or {}
        if not ("/cmd" in path or "param_query" in path or req.get("cmd_hex") or req.get("expected_msg_type")):
            continue
        data = c.get("resp_data") if isinstance(c.get("resp_data"), dict) else {}
        downlink_result = data.get("downlink_result") if isinstance(data.get("downlink_result"), dict) else {}
        if downlink_result.get("success") is True or data.get("downlink_sent") is True:
            continue
        msg = json.dumps({"message": c.get("resp_message"), "data": data, "success": c.get("resp_success")}, ensure_ascii=False).lower()
        if isinstance(c.get("http_status"), int) and c.get("http_status") >= 400:
            return True
        if c.get("resp_success") is False and any(term in msg for term in ("设备未连接", "device not connected", "device offline", "not online", "connect failed", "下行发送失败")):
            return True
    return False


def is_platform_state_inconsistent(item: dict) -> bool:
    text = failure_text(item).lower()
    signals = item.get("root_cause_signals") or {}
    return signals.get("device_info_disconnect_inconsistent") is True or any(k in text for k in ("设备未连接", "not connected", "http 400", "强制断开"))


def has_http_error(item: dict) -> bool:
    for call in ((item.get("evidence") or {}).get("api_calls") or []):
        if isinstance(call.get("http_status"), int) and call.get("http_status") >= 400:
            return True
    return False


def has_successful_downlink(item: dict) -> bool:
    ev = item.get("evidence") or {}
    for call in ev.get("api_calls") or []:
        path = str(call.get("path") or "").lower()
        req = call.get("req") or {}
        if not ("/cmd" in path or "param_query" in path or req.get("cmd_hex") or req.get("expected_msg_type")):
            continue
        data = call.get("resp_data") if isinstance(call.get("resp_data"), dict) else {}
        downlink_result = data.get("downlink_result") if isinstance(data.get("downlink_result"), dict) else {}
        if data.get("downlink_sent") is True or downlink_result.get("success") is True:
            return True
        if "param_query" in path and call.get("resp_success") is True:
            return True
    return False


def has_app_code_no_upload_evidence(item: dict) -> bool:
    signals = item.get("root_cause_signals") or {}
    hints = (item.get("def_report_sections") or {}).get("classification_hints") or {}
    device_online = signals.get("device_online_confirmed") is True or hints.get("mentions_device_online") is True
    downlink_sent = signals.get("downlink_command_observed") is True or has_successful_downlink(item) or hints.get("mentions_downlink_sent") is True
    no_target_upload = has_timeout_without_payload(item) or hints.get("mentions_no_target_upload") is True
    platform_ok = not (
        signals.get("failed_downlink_api") is True
        or signals.get("transport_failure_observed") is True
        or has_http_error(item)
        or is_platform_state_inconsistent(item)
        or hints.get("mentions_test_env") is True
    )
    return device_online and downlink_sent and no_target_upload and platform_ok and hints.get("mentions_app_code") is True


def normalize_item_classification(item: dict) -> None:
    text = failure_text(item).lower()
    signals = item.get("root_cause_signals") or {}
    device_online = signals.get("device_online_confirmed") is True
    protocol_ready = signals.get("downlink_command_observed") is True or signals.get("wait_msg_expectation_observed") is True or signals.get("cmd_hex_present") is True
    transport_failed = signals.get("transport_failure_observed") is True
    payload_assertion = signals.get("value_assertion_observed") is True or any(
        k in text for k in ("缺少字段", "missing field", "actual fields", "实际字段", "不在 [", "expected=", "regex", "正则")
    )

    if is_platform_state_inconsistent(item):
        item["target_root_cause"] = "测试环境问题"
        item["responsibility_class"] = "测试环境"
        item["responsibility_confidence"] = "high"
        item["responsibility_reason"] = "feature 未执行到重连后下行和目标上报验证；device_info 与 disconnect_device/broker 连接状态存在不一致，先按测试环境/平台状态问题复测"
        item["recommended_next_action"] = "环境复测：校准平台设备目录在线状态、broker client_id、last_seen/new message 时间差"
        return

    if has_retest_blocking_evidence_gap(item):
        item["target_root_cause"] = "测试环境问题"
        item["responsibility_class"] = "测试环境"
        item["responsibility_confidence"] = "high" if signals.get("failed_downlink_api") is True else "medium"
        item["responsibility_reason"] = "def 级 api_calls/assertions 缺失，或 API 证据证明下行未发出/设备未连接；当前只能判为测试环境/证据链问题，需补本 def 证据后复测"
        item["recommended_next_action"] = "环境复测：补齐本 def 的 api_calls.jsonl、assertions.json 和下行失败原因；全量 device_asr/console/protocol_check 仅作辅助定位"
        return

    payload_received = signals.get("target_payload_received") is True or item.get("payload_status") == "received"
    device_proven = signals.get("device_side_receive_proven") is True or signals.get("platform_observed_device_output") is True or item.get("device_proof_status") in {"device_receive_proven", "platform_output_observed"}

    if signals.get("test_script_field_alias_mismatch") is True:
        item["target_root_cause"] = "协议/字段问题"
        item["responsibility_class"] = "测试脚本"
        item["responsibility_confidence"] = "high"
        item["responsibility_reason"] = "已收到目标 payload，但 BDD 断言字段与 TL_MQTT/协议解析字段命中业务别名不一致；按测试脚本字段映射修复，不进入 app-coding"
        item["recommended_next_action"] = "创建 sqt_script_gen 上游反馈或修复测试脚本字段别名，随后原 TC 复测"
        return

    if has_app_code_no_upload_evidence(item):
        item["target_root_cause"] = "协议/字段问题"
        item["responsibility_class"] = "编码修复"
        item["responsibility_confidence"] = "high" if "app_src" in text else "medium"
        item["responsibility_reason"] = "设备在线且 MCP/平台下行已发出或成功，但目标 msg_type/N_SET_GETINFO 未上报；def report §5/trace feedback 指向 app 侧命令处理或上报链路，进入编码修复"
        item["recommended_next_action"] = "进入 app-coding：检查 MQTT 下行解析、命令分发、业务响应触发和目标 msg_type/N_SET_GETINFO 上报组包"
        item["classification_basis"] = txt(item.get("classification_basis"), "") + "；def report §5/trace feedback 指向 app 侧命令处理或上报链路未产生目标输出"
        return

    if has_timeout_without_payload(item):
        item["target_root_cause"] = "协议/字段问题"
        if has_app_src_module_path(item) and not has_retest_blocking_evidence_gap(item) and not is_platform_state_inconsistent(item):
            item["responsibility_class"] = "编码修复"
            item["responsibility_confidence"] = "medium"
            item["responsibility_reason"] = "已有 app_src module_path，且无环境/需求/脚本阻断；按 sqt-defect-feedback 默认路由进入 app-coding，由编码阶段继续确认设备收包、命令分发和目标上报链路"
            item["recommended_next_action"] = "进入 app-coding：扫描代码、需求、协议与 DEF report，定位 MQTT 下行解析、命令分发、业务响应触发和目标上报链路"
        else:
            item["responsibility_class"] = "待确定"
            item["responsibility_confidence"] = "medium"
            item["responsibility_reason"] = "平台已下发或已进入等待目标 msg_type，但缺少 app_src module_path 或存在阻断性证据缺口，需补证后再分流"
            item["recommended_next_action"] = "补证据：设备侧 MQTT 收包、命令分发、业务处理和目标 msg_type 上报日志"
        return

    if device_online and protocol_ready and payload_assertion and not transport_failed and payload_received and device_proven:
        item["target_root_cause"] = "协议/字段问题"
        item["responsibility_class"] = "编码修复"
        item["responsibility_confidence"] = "high"
        item["responsibility_reason"] = "已收到目标 payload 或设备侧证据，且字段存在性、枚举范围、单位换算或数值范围断言失败，进入 app 代码定位"
        item["recommended_next_action"] = "进入 app-coding：检查协议字段映射、业务数据模型和 MQTT 上报组包"


# _test_prio_rank = lambda ... defined at top of file


def group_key(item: dict) -> str:
    resp = responsibility(item)
    text = failure_text(item).lower()
    if resp == "UF阻塞":
        return "UF阻塞"
    if resp == "测试脚本":
        if any(k in text for k in ("keepalive", "心跳", "mqtt_config", "正则", "pattern")):
            return "test_script_log_extract"
        return "test_script_assert_parse"
    if resp == "测试环境":
        if any(k in text for k in ("设备未连接", "not connected", "offline", "http 400", "强制断开")):
            return "test_env_device_link"
        return "test_env_retest"
    if resp == "测试用例":
        return "test_case_review"
    if resp == "编码修复":
        if "guarded" in text or "设防" in text or "撤防" in text:
            return "app_guard_state"
        if "设置参数" in text or "配置参数" in text or "param_set" in text:
            return "app_config_set_get"
        if any(k in text for k in ("soc", "voltage", "bms", "batt_code", "bms_serialinfo", "0.5%", "低总压", "0x01", "0x3c")):
            return "app_bms_sif_value_convert"
        if any(k in text for k in ("no valid", "iot_ability", "set_getinfo", "tpms", "direct_cmd", "0x0a")):
            return "app_downlink_response"
        return "app_protocol_logic"
    if resp == "待确定":
        if has_timeout_without_payload(item):
            if "bms" in text:
                return "uncertain_bms_timeout"
            if any(k in text for k in ("domain_name", "port", "n_set_getinfo", "参数查询响应不包含", "param_query", "set_getinfo")):
                return "uncertain_param_query_timeout"
            return "uncertain_downlink_timeout"
        return "uncertain_triage"
    return "uncertain_triage"


def group_profile(key: str) -> tuple[str, str, str, str]:
    profiles = {
        "UF阻塞": (
            "被开放 UF 阻塞，暂不进入编码修复",
            "该 DEF 关联的功能/接口/协议被一条或多条 open UF 阻塞，上游需求或接口未冻结前修复无效",
            "UF → upstream stage → 需求/架构/接口权威产物",
            "先关闭阻塞 UF，重新生成 SQT-DR 后再分流到 app-coding / test_case / test_script",
        ),
        "test_script_log_extract": (
            "日志/字段提取脚本未匹配到期望证据",
            "ASR/console 日志匹配超时、正则 pattern 未命中、提取值为空",
            "auto_test step/regex/parser → 日志时间窗 → 断言字段映射",
            "修复测试脚本提取规则或日志窗口；先不修改 app 代码",
        ),
        "test_script_assert_parse": (
            "测试脚本断言或解析口径异常",
            "字段提取、等待 msg_type 或断言口径与实际日志不一致",
            "auto_test parser/assertion → feature step → 期望字段",
            "修复脚本解析/断言后复测原 TC",
        ),
        "test_env_device_link": (
            "平台在线状态与 broker 连接状态不一致",
            "各 def 的 api_calls/assertions 显示：前置 device_info/在线断言通过，但 disconnect_device 返回设备未连接或 HTTP 400；失败停在强制断开步骤，后续重连等待、下行指令和目标上报断言未执行",
            "平台设备目录状态 → broker client_id 连接状态 → MQTT 连接/断开接口 → 设备在线日志",
            "先修复平台在线状态、broker client_id、last_seen/new message 时间差、设备目录一致性后复测；复测后若证明设备在线且下行成功但目标不上报，则转 app_code",
        ),
        "test_env_retest": (
            "测试环境/DEF证据链不完整，需复测",
            "本 def 的 api_calls.jsonl/assertions.json 缺失，或 API 证据证明下行未发出/设备未连接；全量 device_asr/console/protocol_check 仅作辅助定位",
            "def 级 api_calls/assertions → 平台下行接口 → broker/client_id → 设备侧收包证据",
            "先补齐本 def 证据或修复平台下行前置后复测；若复测证明设备在线且下行成功但目标不上报，则按 report §5/trace feedback 转 app_code",
        ),
        "app_bms_sif_value_convert": (
            "BMS/SIF 数据解析或换算异常",
            "已收到 BMS/SIF 目标 payload 且字段值、枚举、单位换算或字段存在性断言失败",
            "SIF/BMS 原始报文解析 → 内部 BMS 数据模型 → MQTT STATUS/BMS/BMS_SERIALINFO payload 组包",
            "优先检查 BMS 原始字段换算、字段命名映射、默认值覆盖、缓存刷新和 MQTT 组包字段来源",
        ),
        "app_downlink_response": (
            "下行查询/控制后未产生目标上报",
            "设备在线且平台/MCP 下行已发出或成功，但未收到目标 msg_type/N_SET_GETINFO 上报；def report §5/trace feedback 指向 app 侧处理或上报链路",
            "MQTT 下行命令解析 → 命令分发 → 业务响应触发 → MQTT 上行组包",
            "检查 0x0Axx/参数查询命令路由、响应 msg_type/N_SET_GETINFO、触发条件和 MQTT 上报组包",
        ),
        "app_guard_state": (
            "设防/撤防状态上报不一致",
            "guarded expected/actual 不一致，状态缓存或上报字段可能未同步",
            "下行设防撤防命令 → 车辆/安防状态更新 → STATUS 上报字段",
            "检查 guarded 状态更新、缓存刷新和 STATUS payload 字段来源",
        ),
        "app_config_set_get": (
            "配置设置后未形成预期回读/上报",
            "设置参数已下发但未匹配到 N_SET_GETINFO 或回读确认",
            "参数下发解析 → 配置存储/生效 → SET_GETINFO 回读/上报",
            "检查参数设置响应、持久化和回读触发链路",
        ),
        "app_protocol_logic": (
            "协议/业务逻辑异常",
            "输入和期望相对明确，但输出字段、状态或时序不符合预期",
            "协议解析 → 业务状态 → MQTT 上报组包",
            "按 DEF 证据定位最小业务链路并修复",
        ),
        "test_case_review": (
            "测试用例期望或前置条件需复核",
            "责任分类为 test_case，需确认 TC 期望是否与需求/协议一致",
            "SQT-TC 期望 → PRD(REQ-F) → 协议/策略口径",
            "反馈 sqt_case_design 修订 TC 后同步脚本并复测",
        ),
        "uncertain_bms_timeout": (
            "BMS 目标上报未产生/未观测到",
            "等待 BMS 超时，reply_msg_type/reply_raw_hex 为空，未形成可做字段断言的 payload",
            "MQTT 下行业务指令 → 设备侧收包证据 → BMS 响应触发 → MQTT BMS 上行组包",
            "先补设备侧 MQTT 收包、命令分发、BMS 上报触发日志；确认收到下行后仍不上报再转 app_code",
        ),
        "uncertain_downlink_timeout": (
            "下行查询/控制后未收到目标上报",
            "平台已下发或已进入等待目标 msg_type，但未观测到 reply_msg_type/reply_raw_hex/目标日志，目标 payload 未形成",
            "MQTT 下行命令 → 设备侧收包日志 → 命令分发 → 业务响应触发 → MQTT 上行观测",
            "补齐设备侧 MQTT 收包/命令分发/目标上报证据；若确认设备收到下行但未触发上报，再升级为 app_code 定位",
        ),
        "uncertain_param_query_timeout": (
            "参数查询后未收到 N_SET_GETINFO/目标响应",
            "平台已下发参数查询，但未观测到 reply_msg_type/reply_raw_hex/N_SET_GETINFO 目标日志；当前不是字段缺失或字段映射错误",
            "param_query 下行 → 设备侧参数查询处理 → N_SET_GETINFO/参数响应上行 → 字段断言",
            "与普通下行 timeout 使用同一 no-payload 口径，先补设备侧收包和参数处理证据，不直接进入 app-coding",
        ),
        "uncertain_triage": (
            "证据不足，需人工 triage",
            "当前证据不足以稳定区分测试资产、环境或 app 代码问题",
            "补充日志/报文/API 调用 → 重新责任分类",
            "先补证据，不直接进入 app-coding",
        ),
    }
    return profiles.get(key, profiles["uncertain_triage"])



def build_density_tables(ctx: dict, items: list[dict]) -> tuple[str, str, str]:
    run = ctx.get("run") or {}
    executed_total = int(run.get("total") or 0)
    failed_total = int((run.get("failed") or 0) + (run.get("errored") or 0))
    overall_row = f"| {executed_total} | {failed_total} | {pct(failed_total, executed_total)} |"

    # Build module_key → module_path from items (domain-aware mapping)
    item_module_paths: dict[str, str] = {}
    for item in items:
        mid = txt(module(item).get("module_id"), "unknown")
        mpath = module_path(item)
        if mpath.startswith("project/source/app_src/"):
            item_module_paths[mid] = mpath

    module_total: dict[str, int] = {}
    module_failed: dict[str, int] = {}

    cases = ctx.get("executed_cases") or ctx.get("tested_cases") or []
    if not cases:
        ctx_path = ctx.get("_ctx_path")
        run_json = Path(ctx_path).parents[2] / "auto_test" / "logs" / "run.json" if ctx_path else Path("project/tests/auto_test/logs/run.json")
        if run_json.exists():
            try:
                cases = json.loads(run_json.read_text(encoding="utf-8")).get("cases") or []
            except json.JSONDecodeError:
                cases = []

    for case in cases:
        case_tc = str(case.get("tc_id") or case.get("id") or case.get("case_id") or "")
        if not case_tc:
            continue
        module_key = str(case.get("module_id") or case.get("module") or "").strip()
        if not module_key:
            match = re.search(r"-TC-[A-Z]+-([A-Z0-9]+)-", case_tc)
            module_key = match.group(1) if match else "unknown"
        module_total[module_key] = module_total.get(module_key, 0) + 1
        status = str(case.get("status") or case.get("result") or "").lower()
        if status in {"failed", "fail", "error", "errored"}:
            module_failed[module_key] = module_failed.get(module_key, 0) + 1

    if not module_total:
        for item in items:
            mid = txt(module(item).get("module_id"), "unknown")
            module_total[mid] = module_total.get(mid, 0) + 1
            module_failed[mid] = module_failed.get(mid, 0) + 1
            if mid not in item_module_paths:
                mpath = module_path(item)
                if mpath.startswith("project/source/app_src/"):
                    item_module_paths[mid] = mpath

    module_rows: list[str] = []
    for module_key in sorted(module_total):
        total_count = module_total[module_key]
        failed_count = module_failed.get(module_key, 0)
        mod_path = item_module_paths.get(module_key, "tbd — 待人工确认")
        module_rows.append(
            f"| {module_key} | {mod_path} | {total_count} | {failed_count} | {pct(failed_count, total_count)} |"
        )

    tested_module_count = len(module_total)
    failed_module_count = sum(1 for key in module_total if module_failed.get(key, 0) > 0)
    project_module_count = len(ctx.get("candidate_modules") or []) or tested_module_count
    module_rate_row = f"| {project_module_count} | {tested_module_count} | {failed_module_count} | {pct(failed_module_count, project_module_count)} |"

    return (
        overall_row,
        "\n".join(module_rows) if module_rows else "| 无 | - | 0 | 0 | 0.0% |",
        module_rate_row,
    )

def load_items(ctx: dict, ctx_dir: Path | None = None) -> list[dict]:
    ctx_dir = ctx_dir or Path.cwd()
    by_def = {f.get("def_id"): f for f in ctx.get("failures", [])}
    raw = ctx.get("defects") or ctx.get("failures") or []
    items = []
    for d in raw:
        item = dict(by_def.get(d.get("def_id"), {}))
        item.update(d)
        if not item.get("tc_ids") and item.get("tc_id"):
            item["tc_ids"] = [item["tc_id"]]
        item["def_report_path"] = def_report_path(item, ctx_dir)
        item["def_report_sections"] = read_def_report_sections(resolve_report_path(item["def_report_path"], ctx_dir))
        item.setdefault("evidence", {})["def_report_sections"] = item["def_report_sections"]
        normalize_item_classification(item)
        item.setdefault("responsibility_class", "待确定")
        item.setdefault("responsibility_confidence", "low")
        item.setdefault("responsibility_reason", "旧上下文缺少责任分类，默认需补证据")
        item.setdefault("expected_failure", False)
        item.setdefault("manual_excluded", False)
        # Override module_path (don't use setdefault — the def-ctx value is
        # often "tbd — 待人工确认" from build_def_context.py and would shadow
        # the domain-aware resolution in module_path()).
        item["module_path"] = module_path(item)
        # ── 追溯状态自愈 ──────────────────────────────────────────
        # 当 domain-aware module() 解析出真实 app_src 模块路径后，
        # 将 trace_status 从 partial 升级为 complete（原因为"未定位到
        # SW-ARCH 标准模块"但现已通过候选模块列表完成映射）。
        mpath_resolved = item.get("module_path", "")
        if (mpath_resolved.startswith("project/source/app_src/")
                and item.get("trace_status") == "partial"
                and "未定位到" in str(item.get("trace_gap_reason") or "")):
            item["trace_status"] = "complete"
            item["trace_gap_reason"] = "n/a"
        # requirement_impact 必须在 trace_status 自愈之后计算，
        # 避免 §4 用旧 partial 状态生成 review_required 而 §5 已升级为 complete 的矛盾
        item.setdefault("requirement_impact", {})
        item["requirement_impact"]["action"] = impact_action(item)
        item["requirement_impact"]["reason"] = impact_reason(item, item["requirement_impact"]["action"])
        items.append(item)

    # ── AI增强回写（内置，默认生效）──────────────────────────────
    # 读取每个 DEF 的 report.md §1 增强锚点的"判定:"行，
    # 若 AI 增强判定与机判冲突且 confidence≥medium，自动覆盖。
    _apply_enhanced_classifications(items, ctx_dir)

    return items


# ── AI增强回写辅助 ──────────────────────────────────────────────────
# 匹配"判定: test_case"/"判定: 责任归 app_code"等变体
_ENHANCED_CLASS_RE = re.compile(
    r"判定:\s*.*?(app_code|test_case|test_script|test_env|uncertain|blocked_by_uf)"
)
# 中文增强文本用"置信度 medium"或"confidence=medium"
_ENHANCED_CONF_RE = re.compile(r"(?:confidence\s*=\s*|置信度\s*)(high|medium|low)", re.IGNORECASE)
_ENHANCED_ANCHOR_RE = re.compile(
    r"<!--\s*enhance:begin\s+id=def\.summary\.responsibility\b[^>]*-->"
    r"(.*?)"
    r"<!--\s*enhance:end\s+id=def\.summary\.responsibility\s*-->",
    re.DOTALL,
)


def _apply_enhanced_classifications(items: list[dict], ctx_dir: Path) -> int:
    """Read enhanced report.md for each DEF, apply AI classification overrides."""
    changed = 0
    for item in items:
        report_path = resolve_report_path(item.get("def_report_path", ""), ctx_dir)
        if not report_path:
            continue
        try:
            text = report_path.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue
        m = _ENHANCED_ANCHOR_RE.search(text)
        if not m:
            continue
        block = m.group(1)
        cls_m = _ENHANCED_CLASS_RE.search(block)
        conf_m = _ENHANCED_CONF_RE.search(block)
        if not cls_m:
            continue
        enhanced_cls = cls_m.group(1)
        enhanced_conf = conf_m.group(1).lower() if conf_m else "medium"
        original_cls = item.get("responsibility_class", "待确定")
        if enhanced_cls == original_cls:
            continue
        # AI 写不同判定即默认至少 medium（没写置信度≠低置信度）
        if enhanced_conf == "low":
            continue
        old_conf = item.get("responsibility_confidence", "low")
        item["responsibility_class"] = enhanced_cls
        item["responsibility_confidence"] = enhanced_conf
        item["responsibility_reason"] = (
            f"AI增强覆盖: 机判={original_cls}({old_conf}) → 增强={enhanced_cls}({enhanced_conf})"
        )
        changed += 1
    if changed:
        print(f"AI enhance: {changed} DEF(s) classification overridden by report.md enhancement")
    return changed


def validate(ctx: dict, items: list[dict], strict: bool) -> None:
    run = ctx.get("run") or {}
    expected = (run.get("failed") or 0) + (run.get("errored") or 0)
    if expected != len(items):
        raise SystemExit(f"DEF count contract failed: expected={expected}, actual={len(items)}")
    if not strict:
        return
    for i in items:
        missing = [k for k in ("def_id", "title", "target_root_cause", "trace_status", "responsibility_class", "module_path") if not i.get(k)]
        if missing:
            raise SystemExit(f"{lower_preserve_hex(i.get('def_id'))}: missing required fields {missing}")
        if i.get("target_root_cause") not in VALID_ROOT:
            raise SystemExit(f"{lower_preserve_hex(i.get('def_id'))}: invalid target_root_cause={i.get('target_root_cause')}")
        if responsibility(i) not in VALID_RESP:
            raise SystemExit(f"{lower_preserve_hex(i.get('def_id'))}: invalid responsibility_class={i.get('responsibility_class')}")



def extract_domain_from_run_id(run_id: str) -> str:
    """Extract domain suffix from run_id like '2026-06-29_134014_ble' → 'ble'."""
    parts = re.split(r"[_\-]", run_id)
    for part in reversed(parts):
        if part.isalpha() and len(part) <= 10:
            return part.lower()
    for part in reversed(parts):
        alpha_only = re.sub(r"[^a-zA-Z]", "", part)
        if alpha_only and len(alpha_only) <= 10:
            return alpha_only.lower()
    return "unknown"


def normalize_for_match(s: str) -> str:
    """Normalize string for run_id prefix matching: strip hyphens and underscores."""
    return s.replace("-", "").replace("_", "")


def _slug_imei_timestamp(imei: str, run_id: str) -> str:
    """Derive batch directory name: {imei}_{sanitized_run_id}.

    Mirrors generate_defect_reports.py convention so sqt-dr output structure
    aligns with defect-reports/{imei}_{sanitized_run_id}/.
    """
    safe_imei = re.sub(r"[^0-9A-Za-z_]+", "", str(imei or "unknown_imei"))
    safe_ts = re.sub(r"[^0-9A-Za-z_]+", "", run_id.replace("-", "").replace(":", ""))
    return f"{safe_imei}_{safe_ts}"


def run_batch_mode(ctx_dir: str, ctx_filter: str, out_dir: str, task_file: str,
                   config_path: Path, spec_id: str, args) -> int:
    """Process multiple def-ctx.json files, generating per-domain SQT-DR outputs.

    Output structure mirrors defect-reports convention:
      {out_dir}/{imei}_{sanitized_run_id}/sqt-dr-{spec_id}.md
    """
    import sys as _sys

    ctx_dir_path = Path(ctx_dir)
    if not ctx_dir_path.is_dir():
        raise SystemExit(f"ctx-dir not found: {ctx_dir}")

    ctx_files = sorted(ctx_dir_path.glob("**/def-ctx.json"))
    if not ctx_files:
        raise SystemExit(f"no def-ctx.json files found under {ctx_dir}")

    filter_key = normalize_for_match(ctx_filter) if ctx_filter else ""
    matched: list[tuple[Path, dict]] = []
    for path in ctx_files:
        try:
            d = json.loads(path.read_text(encoding="utf-8"))
        except Exception as e:
            print(f"SKIP {path}: {e}", file=_sys.stderr)
            continue
        if filter_key:
            run_id = d.get("run", {}).get("run_id", "")
            if not normalize_for_match(run_id).startswith(filter_key):
                continue
        matched.append((path, d))
        print(f"MATCH: {path}  run_id={d.get('run', {}).get('run_id', '?')}")

    if not matched:
        print(f"no def-ctx.json matched filter '{ctx_filter}'. Available run_ids:")
        for path in ctx_files:
            try:
                d = json.loads(path.read_text(encoding="utf-8"))
                print(f"  {d['run'].get('run_id','?')}  <- {path}")
            except Exception:
                pass
        return 1

    out_dir_path = Path(out_dir)

    results: list[tuple[str, Path]] = []
    task_rows: list[dict] = []  # Collect task rows for consolidated task file
    for ctx_path, ctx in matched:
        ctx["_ctx_path"] = str(ctx_path)
        run = ctx.get("run") or {}
        run_id = run.get("run_id", "unknown")
        imei = str(run.get("imei", "unknown_imei"))
        domain = extract_domain_from_run_id(run_id)

        # Derive batch subdirectory matching defect-reports convention
        batch_dir_name = _slug_imei_timestamp(imei, run_id)
        batch_out_dir = out_dir_path / batch_dir_name
        domain_out = batch_out_dir / f"sqt-dr-{spec_id}-{domain}.md"
        domain_task = None  # No per-domain task file — rows go to consolidated task

        if domain_out.exists() and not args.overwrite and not args.dry_run:
            print(f"SKIP [{domain}]: output exists {domain_out} (use --overwrite)")
            continue

        input_docs = validate_input_docs(domain_out,
                                         split_cli_paths(args.sqt_tc),
                                         split_cli_paths(args.sqt_tp),
                                         split_cli_paths(args.sys_req),
                                         args.strict)
        items = load_items(ctx, ctx_path.parent)
        apply_summary_priorities(items)
        enhance_items_from_input_docs(items, input_docs)
        apply_uf_blocks(items)
        validate(ctx, items, args.strict)
        now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        md = render(ctx, items, spec_id, domain_out, now, input_docs)

        print(f"[{domain}] defects={len(items)} "
              f"trace_complete={sum(1 for i in items if i.get('trace_status') == 'complete')} "
              f"responsibility_classified={sum(1 for i in items if responsibility(i) in VALID_RESP)}")

        if not args.dry_run:
            batch_out_dir.mkdir(parents=True, exist_ok=True)
            domain_out.write_text(md, encoding="utf-8")

        # Collect task rows for consolidated task file
        task_rows.append({
            "domain": domain,
            "defects": len(items),
            "dr_path": domain_out.as_posix(),
            "now": now,
        })
        results.append((domain, domain_out))

    # Write consolidated task file
    if task_rows and not args.dry_run:
        _write_consolidated_task(task_rows, Path(task_file), ctx_filter or "")

    print(f"\nBatch mode: {len(results)} domain(s) processed")
    for domain, out_p in results:
        print(f"  [{domain}] {out_p}")

    # Generate index report
    if results and not args.dry_run:
        batches_meta = []
        for domain, domain_out in results:
            batch_dir = domain_out.parent
            batch_name = batch_dir.name
            # Re-read per-domain SQT-DR to extract structured data
            try:
                dr_text = domain_out.read_text(encoding="utf-8")
            except OSError:
                continue
            # Extract fix groups from §2
            fix_groups = _extract_fix_groups_from_dr(dr_text)
            # Count DEF statuses
            def_counts = _count_def_statuses_in_dr(dr_text)
            # Count CI statuses
            ci_counts = _count_ci_statuses_in_dr(dr_text)
            # Find matching ctx for run info
            run_info = {}
            for _cp, _c in matched:
                d = extract_domain_from_run_id(_c.get("run", {}).get("run_id", ""))
                if d == domain:
                    run_info = _c.get("run", {})
                    break

            batches_meta.append({
                "domain": domain,
                "imei": str(run_info.get("imei", "unknown")),
                "run_id": run_info.get("run_id", "unknown"),
                "dr_path": f"project/specs/sqt-dr/{batch_name}/sqt-dr-{spec_id}-{domain}.md",
                "task_path": "",
                "def_total": def_counts.get("total", 0),
                "def_open": def_counts.get("open", 0),
                "def_assigned": def_counts.get("assigned", 0),
                "def_fixing": def_counts.get("fixing", 0),
                "def_fixed": def_counts.get("fixed", 0),
                "def_verified": def_counts.get("verified", 0),
                "def_closed": def_counts.get("closed", 0),
                "def_reopened": def_counts.get("reopened", 0),
                "ci_required": ci_counts.get("required", 0),
                "ci_active": ci_counts.get("active", 0),
                "ci_verified": ci_counts.get("verified", 0),
                "ci_enforced": ci_counts.get("enforced", 0),
                "ci_skipped": ci_counts.get("skipped", 0),
                "fix_groups": fix_groups,
            })

        index_out = out_dir_path / f"sqt-dr-index-{spec_id}.md"
        index_task = Path(task_file)
        generate_index(batches_meta, index_out, index_task, spec_id, ctx_filter or "")

    return 0


def _write_consolidated_task(task_rows: list[dict], task_path: Path, filter_str: str) -> None:
    """Write all domain task rows into a single consolidated task_sqt_defect_feedback.md."""
    now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    total_defs = sum(r.get("defects", 0) for r in task_rows)

    lines = [
        "# task_sqt_defect_feedback",
        "",
        "## 元数据",
        "",
        "| key | value |",
        "|-----|-------|",
        f"| stage_status | completed_with_warnings |",
        f"| generated_at | {now} |",
        f"| filter | {filter_str or '(all)'} |",
        f"| batch_count | {len(task_rows)} |",
        f"| total_defs | {total_defs} |",
        f"| sqt_dr_index | specs/sqt-dr/sqt-dr-index-tlc25-2026.md |",
        "",
        "## 域概览",
        "",
        "| 域 | DEF数 | SQT-DR |",
        "|----|-------|--------|",
    ]
    for r in task_rows:
        lines.append(f"| {r['domain']} | {r['defects']} | {r['dr_path']} |")

    lines.extend([
        "",
        "## 任务清单",
        "",
        "| id | name | type | module | action | verify | done | started_at | finished_at | duration |",
        "|----|------|------|--------|--------|--------|------|------------|-------------|----------|",
    ])
    seq = 1
    for r in task_rows:
        domain = r["domain"]
        lines.append(
            f"| SQT-DF-{seq:03d} | Gate Check [{domain}] | analyse | sqt_defect_feedback | "
            f"检查 defect-reports / sqt-tc / sqt-tp / sys-req 输入 [{domain}] | 输入完整可读 | "
            f"true | {r['now']} | {r['now']} | 0s |"
        )
        seq += 1
    for r in task_rows:
        domain = r["domain"]
        lines.append(
            f"| SQT-DF-{seq:03d} | 缺陷闭环分析 [{domain}] | analyse | sqt_defect_feedback | "
            f"生成 {domain} 域 SQT-DR（{r['defects']} DEF） | "
            f"{r['dr_path']} 已生成 | true | {r['now']} | {r['now']} | 0s |"
        )
        seq += 1

    task_path.parent.mkdir(parents=True, exist_ok=True)
    task_path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    print(f"Task:  {task_path}")


def _extract_fix_groups_from_dr(dr_text: str) -> list[dict]:
    """Parse §2 fix group overview table from per-domain SQT-DR."""
    groups: list[dict] = []
    in_section = False
    in_table = False
    headers: list[str] = []
    for line in dr_text.splitlines():
        if line.startswith("## 2. 开发定位视图"):
            in_section = True
            continue
        if in_section and line.startswith("## "):
            break
        if not in_section:
            continue
        stripped = line.strip()
        if stripped.startswith("|") and "修复组" in stripped and "def列表" in stripped:
            headers = [c.strip() for c in stripped.strip("|").split("|")]
            in_table = True
            continue
        if in_table and stripped.startswith("|---"):
            continue
        if in_table and stripped.startswith("|") and stripped.startswith("| fix-grp-"):
            cells = [c.strip() for c in stripped.strip("|").split("|")]
            if len(cells) >= 5:
                groups.append({
                    "id": cells[0],
                    "responsibility": cells[2],
                    "def_count": len(cells[1].split(",")) if cells[1].strip() != "-" else 0,
                    "priority": cells[3] if len(cells) > 3 else "P3-Medium",
                })
        if in_table and stripped == "":
            in_table = False
    return groups


def generate_index(batches_meta: list[dict], index_out: Path, index_task: Path,
                   spec_id: str, filter_str: str) -> None:
    """Generate sqt-dr-index-{spec_id}.md from per-domain batch metadata.

    Pure derived view: all YAML fields and body tables derived from per-domain DR data.
    Delegates YAML and body rendering to shared functions in sqt_defect_lifecycle.
    """
    now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")

    # Ensure all batch dicts have full 7-state + CI fields with defaults
    for b in batches_meta:
        b.setdefault("def_open", b.get("def_total", 0) - b.get("def_fixed", 0)
                     - b.get("def_verified", 0) - b.get("def_closed", 0))
        b.setdefault("def_assigned", 0)
        b.setdefault("def_fixing", 0)
        b.setdefault("def_reopened", 0)
        b.setdefault("ci_status", "planned")
        b.setdefault("review_status", "pending")

    yaml_str = _build_index_yaml(batches_meta, spec_id, filter_str, now)
    body_str = _rebuild_index_body(batches_meta)
    body_str = body_str.replace("{{SPEC_ID}}", spec_id)
    body_str = body_str.replace("{{DATETIME}}", now)
    body_str = body_str.replace("{{FILTER}}", filter_str or "(all)")

    index_out.parent.mkdir(parents=True, exist_ok=True)
    index_out.write_text(yaml_str + body_str + "\n", encoding="utf-8")
    print(f"\nIndex: {index_out}")


def template_path_from(out_path: Path) -> Path:
    # 打包后模板在 <技能根>/templates/<cap>-<impl>/ 类型根；源码树直跑回退 <cell>/templates/。
    here = Path(__file__).resolve()   # .../<cell>/scripts/ops/ ↔ .../scripts/<cap>-<impl>/ops/
    packaged = here.parents[3] / "templates" / here.parents[1].name / "sqt-dr.md.tpl"
    if packaged.is_file():
        return packaged
    return here.parents[2] / "templates" / "sqt-dr.md.tpl"


def read_sqt_dr_template(out_path: Path) -> str:
    path = template_path_from(out_path)
    if not path.is_file():
        raise SystemExit(f"SQT-DR template missing: {path}")
    template = path.read_text(encoding="utf-8")
    missing = [section for section in SQT_DR_TEMPLATE_SECTIONS + SQT_DR_NEXT_STEP_SUBSECTIONS if section not in template]
    if missing:
        raise SystemExit("SQT-DR template missing required sections: " + ", ".join(missing))
    return template


def replace_section(template: str, heading: str, next_heading: str, content: str) -> str:
    start = template.index(heading)
    end = template.index(next_heading, start)
    return template[:start] + content.rstrip() + "\n\n" + template[end:]


def def_seq(def_id: Any, fallback: int) -> int:
    match = re.search(r"DEF-\d{4}-(\d{4})", str(def_id or ""), re.IGNORECASE)
    return int(match.group(1)) if match else fallback


def sqt_def_id(spec_id: str, item: dict, fallback: int) -> str:
    return f"{lower_preserve_hex(spec_id)}-def-{def_seq(item.get('def_id'), fallback):04d}"


def primary_module(item: dict) -> dict:
    mpath = module_path(item)
    for mod in item.get("candidate_modules") or []:
        if mod.get("module_path") == mpath:
            return mod
    mod = module(item)
    if mpath.startswith("project/source/app_src/"):
        mod = dict(mod)
        mod["module_path"] = mpath
    return mod


def priority_value(item: dict) -> str:
    """缺陷优先级读取链：sqt_dr_priority → def_priority → 默认 P3-Medium。

    sqt_dr_priority: 由 apply_summary_priorities() 设置
    def_priority: 缺陷优先级（§0.12.2，P1-Immediate~P4-Low），由 build_def_context.py 从 severity 推导
    """
    return item.get("sqt_dr_priority") or item.get("def_priority") or "P3-Medium"


def row_priority(item: dict) -> str:
    return lower_preserve_hex(priority_value(item))


def best_priority(items: list[dict]) -> str:
    values = [priority_value(item) for item in items]
    return lower_preserve_hex(max(values, key=_def_priority_rank, default="P3-Medium"))


def apply_summary_priorities(items: list[dict]) -> None:
    """设置 sqt_dr_priority，直接从 def-ctx.json 的 defects[].def_priority 读取。

    def_priority 是缺陷优先级（§0.12.2，P1-Immediate~P4-Low），由 build_def_context.py 据 severity 推导。
    """
    for item in items:
        item["sqt_dr_priority"] = item.get("def_priority") or "P3-Medium"



def build_fix_groups(items: list[dict]) -> list[dict]:
    # @known-fail 预期失败不进阻塞修复组（走 known_fail_hold 单独分流，见 route/classify_route_rule）
    blocking_items = [it for it in items if not it.get("expected_failure")]
    buckets: dict[str, list[dict]] = {}
    for item in blocking_items:
        buckets.setdefault(group_key(item), []).append(item)
    ordered = sorted(buckets.items(), key=lambda kv: (0 if kv[0].startswith("app_") else 1, kv[0]))
    groups: list[dict] = []
    for idx, (key, members) in enumerate(ordered, 1):
        mode, _evidence, chain, handling = group_profile(key)
        resp_set = sorted({responsibility(m) for m in members})
        primary_resp = resp_set[0] if len(resp_set) == 1 else "待确定"
        reg_tcs = sorted({tc for m in members for tc in (m.get("regression_tcs") or [tc_id(m)]) if tc})
        groups.append({
            "id": f"fix-grp-{idx:03d}",
            "key": key,
            "source_defs": [lower_preserve_hex(m.get("def_id")) for m in members if m.get("def_id")],
            "responsibility": primary_resp,
            "priority": best_priority(members),
            "mode": mode,
            "chain": chain,
            "handling": handling,
            "regression_tcs": reg_tcs,
            "done": "同组 DEF 对应 TC 全部复测通过，CI 回归计划状态更新为 active/verified。",
            "members": members,
        })
    return groups


def fix_group_overview_rows(groups: list[dict]) -> str:
    if not groups:
        return "| 无 | - | - | - | - | - | - | - | - |"
    rows = []
    for group in groups:
        rows.append(
            f"| {group['id']} | {', '.join(group['source_defs'])} | {group['responsibility']} | "
            f"{group['priority']} | {group['mode']} | {group['chain']} | {group['handling']} | "
            f"{', '.join(group['regression_tcs'][:10])} | {group['done']} |"
        )
    return "\n".join(rows)


def fix_group_detail_sections(groups: list[dict]) -> str:
    if not groups:
        return "### 2.1 无\n\n本批次未生成 fix group。"
    sections: list[str] = []
    for section_idx, group in enumerate(groups, 1):
        sections.append(f"### 2.{section_idx} {group['responsibility']} — {group['id']}\n")
        sections.append(f"#### {group['id']}：{group['mode']}\n")
        sections.append("\n| def列表 | tc-id | 缺陷id | 缺陷优先级 | 严重度 | 状态 | 现象摘要 | target_root_cause | def报告位置 | 下一步 | 闭环证据 |\n")
        sections.append("|---------|-------|--------|--------|--------|------|----------|-------------------|-------------|--------|----------|\n")
        for item in group["members"]:
            next_action, _cmd, _reason, _blocked, _done = route(item, Path("sqt-dr"))
            status = lower_preserve_hex(item.get("status") or "assigned")
            closure = txt((item.get("closure_evidence") or {}).get("summary"), "n/a")
            sections.append(
                f"| {lower_preserve_hex(item.get('def_id'))} | {tc_id(item)} | "
                f"{lower_preserve_hex(item.get('sqt_dr_id') or item.get('def_id'))} | {row_priority(item)} | "
                f"{lower_preserve_hex(item.get('severity', 'Minor'))} | {status} | {txt(item.get('title'), '自动化测试失败')} | "
                f"{item.get('target_root_cause') or 'logic'} | {md_code(lower_preserve_hex(item.get('def_report_path')))} | "
                f"{next_action} | {closure} |\n"
            )
        sections.append("\n")
    return "".join(sections).rstrip()


def class_rows(resp_counter: Counter, items: list[dict]) -> str:
    rows: list[str] = []
    handling = {
        "UF阻塞": "等待 UF 关闭后重新分流",
        "测试环境": "环境修复/复测",
        "待确定": "补证据/人工 triage",
        "测试用例": "反馈 SQT-TC / sqt_case_design",
        "测试脚本": "修复测试脚本 / sqt-script-gen",
        "编码修复": "app-coding 编码修复",
    }
    for key in ("UF阻塞", "测试环境", "待确定", "测试用例", "测试脚本", "编码修复"):
        reps = [lower_preserve_hex(i.get("def_id")) for i in items if responsibility(i) == key]
        rows.append(f"| {key} | {resp_counter.get(key, 0)} | {', '.join(reps[:12]) if reps else '-'} | {handling[key]} |")
    return "\n".join(rows)


def upstream_stage_for(group: dict, candidates: list[dict]) -> str:
    if group["responsibility"] == "测试用例":
        return "sqt_case_design"
    if group["responsibility"] == "测试脚本":
        return "sqt_script_gen"
    stage = ((candidates[0].get("requirement_impact") or {}).get("upstream_stage") or "swe_analysis")
    return "swe_analysis" if stage == "none" else stage


def issue_for_candidates(group: dict, candidates: list[dict]) -> tuple[str, str]:
    if group["responsibility"] == "测试用例":
        return "contract_gap", "major"
    if group["responsibility"] == "测试脚本":
        return "other", "major"
    if any(i.get("trace_status") in {"partial", "missing"} for i in candidates):
        return "trace_gap", "major"
    if any(((i.get("requirement_impact") or {}).get("action") == "stale") for i in candidates):
        return "stale_input", "major"
    if any((i.get("target_root_cause") == "需求/协议歧义") for i in candidates):
        return "ambiguous", "major"
    return "other", "minor"


_STAGE_CMD_OVERRIDES = {
    "sys_elicitation": "/yxspec:prd-analysis",  # PRD 生成流程名与 stage token 不同形
}


def _stage_command(stage: str) -> str:
    """stage token → 现行 slash 直调命令名（v5 冒号形式；下划线转连字符会得到不存在的入口，故留覆盖表）。"""
    if stage in _STAGE_CMD_OVERRIDES:
        return _STAGE_CMD_OVERRIDES[stage]
    return "/yxspec:" + stage.replace("_", "-")


def feedback_candidate_payload(group: dict, candidates: list[dict], out_path: Path, stage: str, issue_type: str, severity: str, title: str, evidence: str) -> dict[str, Any]:
    src = display_path(out_path)
    defs = [lower_preserve_hex(i.get("def_id")) for i in candidates]
    tcs = [tc_id(i) for i in candidates]
    return {
        "title": title,
        "severity": severity,
        "issue_type": issue_type,
        "root_cause_layer": "artifact",
        "origin": {
            "stage": "sqt_defect_feedback",
            "command": "/yxspec:sqt-defect-feedback",
            "artifact": src,
            "anchors": [f"§4 requirement_impact / §8.1 {group['id']}"],
            "evidence_summary": evidence,
        },
        "upstream": {
            "stage": stage,
            "command": _stage_command(stage),
            "artifacts": [],
            "item_ids": [],
            "tooling_targets": [],
        },
        "downstream": {
            "blocked_stages": ["sqt_defect_feedback"],
            "blocked_artifacts": [src],
            "validation_command": "/yxspec:sqt-defect-feedback update/close + /yxspec:sqt-auto-test",
        },
        "covered_defs": defs,
        "covered_tcs": tcs,
        "why_not_local_fix": "该问题涉及需求/协议/测试口径或追溯权威来源，本阶段只能登记候选，不能绕过上游产物直接修正。",
    }


def upstream_feedback_commands(groups: list[dict], out_path: Path) -> str:
    lines: list[str] = []
    src = display_path(out_path)
    for group in groups:
        if group["responsibility"] == "编码修复":
            continue
        candidates = []
        for item in group["members"]:
            impact = item.get("requirement_impact") or {}
            action = impact.get("action") or impact_action(item)
            if group["responsibility"] == "测试脚本" or action in {"stale", "review_required"} or (item.get("target_root_cause") == "需求/协议歧义") or item.get("trace_status") in {"partial", "missing"} or impact.get("upstream_stage") not in {None, "", "none"}:
                candidates.append(item)
        if not candidates:
            continue
        stage = upstream_stage_for(group, candidates)
        issue_type, severity = issue_for_candidates(group, candidates)
        defs = ", ".join(lower_preserve_hex(i.get("def_id")) for i in candidates)
        title = f"{group['id']} {group['mode']} 覆盖 DEF: {defs}"
        evidence = f"覆盖 DEF {defs}；sqt-dr={src}；完成条件：上游确认需求/协议/用例口径或补齐追溯锚点。"
        payload = feedback_candidate_payload(group, candidates, out_path, stage, issue_type, severity, title, evidence)
        payload_text = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
        lines.append(
            f"- `{group['id']}`: `/yxspec:feedback create --from sqt_defect_feedback --to {stage} --severity {severity} "
            f"--issue-type {issue_type} --title \"{title}\" --origin-command /yxspec:sqt-defect-feedback "
            f"--origin-artifact {src} --evidence \"{evidence}\"`；feedback_candidate: `{payload_text}`"
        )
    return "\n".join(lines) if lines else "- 无"


def fix_group_commands(groups: list[dict], out_path: Path) -> str:
    lines: list[str] = []
    src = display_path(out_path.resolve())
    for group in groups:
        defs = ", ".join(group["source_defs"])
        if group["responsibility"] == "编码修复":
            lines.append(
                f"- `{group['id']}`: `/app-coding 基于 {src}，优先修复 {group['id']}（{defs}）。"
                f"失败模式：{group['mode']}。建议定位链路：{group['chain']}。处理要求：{group['handling']}。"
                f"完成条件：{group['done']}`"
            )
        else:
            lines.append(
                f"- `{group['id']}`: 非 app-coding 入口，责任分类={group['responsibility']}。"
                f"失败模式：{group['mode']}。推荐处理：{group['handling']}。完成条件：{group['done']}"
            )
    return "\n".join(lines) if lines else "- 无 app-coding 修复组。"


def ci_requirement(item: dict) -> tuple[str, str]:
    status = item.get("status") or "assigned"
    resp = responsibility(item)
    reg_tcs = [tc for tc in (item.get("regression_tcs") or [tc_id(item)]) if tc]
    if not reg_tcs:
        return "skipped", "no_regression_tc"
    if resp in {"编码修复", "测试脚本", "测试用例"} and status in {"open", "assigned", "fixing", "fixed", "verified", "closed", "reopened"}:
        return "required", "n/a"
    if resp == "测试环境":
        return "skipped", "env_blocked"
    if resp == "待确定":
        return "skipped", "evidence_missing"
    return "skipped", "not_regression_worthy"


def render(ctx: dict, items: list[dict], spec_id: str, out_path: Path, now: str, input_docs: dict[str, Any]) -> str:
    template = read_sqt_dr_template(out_path)
    run = ctx.get("run") or {}
    overall_density_row, module_density_rows, module_failure_rate_row = build_density_tables(ctx, items)
    resp_counter = Counter(responsibility(i) for i in items)
    target_counter = Counter(i.get("target_root_cause") or "业务逻辑问题" for i in items)
    status_counter = Counter(i.get("status") or "assigned" for i in items)

    ci_rows: list[str] = []
    trace_rows: list[str] = []
    impact_rows: list[str] = []
    for idx, item in enumerate(items, 1):
        sid = sqt_def_id(spec_id, item, idx)
        item["sqt_dr_id"] = sid
        did = lower_preserve_hex(item.get("def_id"))
        tc = tc_id(item)
        mod = primary_module(item)
        mpath = module_path(item)
        target = item.get("target_root_cause") or "业务逻辑问题"
        reg_tcs = item.get("regression_tcs") or [tc]
        impact = item.get("requirement_impact") or {}
        impact_value = impact.get("action") or impact_action(item)
        impact_reason_text = impact_reason(item, impact_value)
        ci_req, ci_evidence = ci_requirement(item)
        ci_status = "planned" if ci_req == "required" else "skipped"
        item["ci_regression_required"] = ci_req
        ci_rows.append(f"| {sid} | {', '.join(str(x) for x in reg_tcs)} | {ci_status} | {ci_req} | {ci_evidence} |")
        impact_rows.append(f"| {sid} | {tc} | {impact_value} | {txt(impact_reason_text)} | {impact.get('upstream_stage') or 'none'} | {target} |")
        trace_rows.append(
            f"| {did} | {sid} | {tc} | {lower_preserve_hex(mod.get('module_id'))} | {mpath} | "
            f"{item.get('trace_status') or 'missing'} | {item.get('trace_gap_reason') or 'n/a'} |"
        )

    fix_groups = build_fix_groups(items)
    total = len(items)
    expected_failure_count = sum(1 for i in items if i.get("expected_failure"))
    complete = sum(1 for i in items if i.get("trace_status") == "complete")
    valid_target = sum(1 for i in items if (i.get("target_root_cause") or "业务逻辑问题") in VALID_ROOT)
    valid_resp = sum(1 for i in items if responsibility(i) in VALID_RESP)
    impact_marked = sum(1 for i in items if (i.get("requirement_impact") or {}).get("action") in VALID_IMPACT)
    closed = sum(1 for i in items if (i.get("status") or "assigned") in {"verified", "closed"})
    closed_count = status_counter.get("closed", 0)
    ci_required = sum(1 for i in items if i.get("ci_regression_required") == "required")

    doc_id = lower_preserve_hex(spec_id)
    md = template
    source_pattern = "project/tests/defect-reports/*/DEF-*/report.md"
    if ctx.get("_ctx_path"):
        source_pattern = display_path(Path(ctx["_ctx_path"]).parent / "DEF-*/report.md")
    for old, new in {
        "sqt-dr-{{YYYY}}-{{NNN}}": doc_id,
        "{{SPEC_ID}}": doc_id,
        "{{spec_id}}": doc_id,
        "{{VERSION}}": "1.0",
        "{{DATETIME:YYYY-MM-DD HH:mm:ss}}": now,
        "project/tests/defect-reports/*/DEF-*/report.md": source_pattern,
    }.items():
        md = md.replace(old, new)

    batch_overview = f"""## 1. 批次概览

| 指标 | 值 |
|------|-----|
| 文档编号 | {doc_id} |
| 生成时间 | {now} |
| run id | {disp(run.get('run_id'))} |
| imei | {disp(run.get('imei'))} |
| 总用例 / 通过 / 失败 / 错误 / 跳过 | {run.get('total')} / {run.get('passed')} / {run.get('failed')} / {run.get('errored')} / {run.get('skipped')} |
| def 总数 | {total} |
| 输入文档 | sqt_tc={len(input_docs.get('sqt_tc') or [])}；sqt_tp={len(input_docs.get('sqt_tp') or [])}；sys_req={len(input_docs.get('sys_req') or [])} |
| 已关闭 def | {closed_count} |
| 预期失败 def（@known-fail，不进阻塞修复） | {expected_failure_count} |
| 待修复/复测/补证据 def | {total - closed_count - expected_failure_count} |"""

    section2 = f"""## 2. 开发定位视图（fix group）

| 修复组 | def列表 | 责任分类 | 缺陷优先级 | 失败模式 | 建议定位链路 | 推荐处理 | 回归TC | 完成条件 |
|--------|---------|----------|--------|----------|--------------|----------|--------|----------|
{fix_group_overview_rows(fix_groups)}

{fix_group_detail_sections(fix_groups)}

### 2.{len(fix_groups) + 1 if fix_groups else 2} 分类统计与根因分布

| 责任分类 | 数量 | 代表 def | 处理路径 |
|----------|------|----------|----------|
{class_rows(resp_counter, items)}

| target_root_cause | 数量 | 占比 |
|-------------------|------|------|
| protocol | {target_counter.get('protocol', 0)} | {pct(target_counter.get('protocol', 0), total)} |
| logic | {target_counter.get('logic', 0)} | {pct(target_counter.get('logic', 0), total)} |
| environment | {target_counter.get('environment', 0)} | {pct(target_counter.get('environment', 0), total)} |
| requirement_ambiguous | {target_counter.get('requirement_ambiguous', 0)} | {pct(target_counter.get('requirement_ambiguous', 0), total)} |

<!-- 禁止：§2 中禁止生成 `### 2.x app-coding 推荐入口` 小节；所有 app-coding 推荐唯一合法位置为 §8.2 -->"""

    section3 = f"""## 3. 缺陷密度分析

### 3.1 总体 TC 失败率

| 总TC数 | 失败TC数 | 失败率 |
|--------|----------|--------|
{overall_density_row}

### 3.2 模块 TC 失败率

| 模块 | 模块路径 | 模块TC数 | 模块失败TC数 | 模块失败率 |
|------|----------|----------|--------------|------------|
{module_density_rows}

### 3.3 失败模块率

| 项目总模块数 | 本轮测试模块数 | 失败模块数 | 失败模块率 |
|--------------|----------------|------------|------------|
{module_failure_rate_row}"""

    section4 = f"""## 4. 需求影响状态表

| 缺陷id | tc-id | requirement_impact.action | 判定理由 | upstream_stage | target_root_cause |
|--------|-------|---------------------------|----------|----------------|-------------------|
{chr(10).join(impact_rows)}"""

    section5 = f"""## 5. 追溯矩阵

| 来源 def | 缺陷id | tc id | 责任模块 | 模块路径(app_src代码模块目录) | trace_status | trace_gap_reason |
|----------|--------|-------|----------|------------------------------|--------------|------------------|
{chr(10).join(trace_rows)}"""

    section6 = f"""## 6. ci 回归计划

| 缺陷id | tc-id | ci 状态 | ci 要求 | 证据状态 |
|--------|-------|---------|---------|----------|
{chr(10).join(ci_rows)}"""

    section7 = f"""## 7. kpi 汇总

| KPI | 当前值 | 目标值 | 状态 |
|-----|--------|--------|------|
| def追溯链完整率 | {pct(complete, total)} | 100% | {'pass' if complete == total else 'fail'} |
| 四类根因分类覆盖率 | {pct(valid_target, total)} | 100% | {'pass' if valid_target == total else 'fail'} |
| 责任分类覆盖率 | {pct(valid_resp, total)} | 100% | {'pass' if valid_resp == total else 'fail'} |
| 需求影响标记率 | {pct(impact_marked, total)} | 100% | {'pass' if impact_marked == total else 'fail'} |
| 缺陷闭环率 | {pct(closed, total)} | ≥95% | {'pass' if total and closed * 100.0 / total >= 95.0 else 'fail'} |
| ci回归沉淀率 | {pct(ci_required, total)} | 100% | {'pass' if ci_required == total else 'fail'} |"""

    section8 = f"""## 8. 下一步推荐修复命令

### 8.1 上游反馈候选命令

{upstream_feedback_commands(fix_groups, out_path)}

### 8.2 app-coding 推荐入口

{fix_group_commands(fix_groups, out_path)}

### 8.3 缺陷生命周期状态更新命令

开发完成 app-coding 修复后，按 DEF 或 fix group 更新缺陷生命周期状态：

- 修复开始：`/yxspec:sqt-defect-feedback update --def <DEF-ID> --event fix_start --sqt-dr {display_path(out_path)} --summary "开始修复 <fix-grp-ID>"`
- 修复完成：`/yxspec:sqt-defect-feedback update --def <DEF-ID> --event fix_pass --sqt-dr {display_path(out_path)} --commit <commit-id> --build-result pass --build-log <build-log> --run-json <retest run.json> --summary "<fix-grp-ID> 修复完成"`（LOOP-014：fix_pass 必须带 --run-json 且目标 TC 全 passed，或加 --assume 人工兜底）
- 修复失败：`/yxspec:sqt-defect-feedback update --def <DEF-ID> --event fix_fail --sqt-dr {display_path(out_path)} --build-result fail --build-log <build-log> --summary "修复失败原因"`
- 补证据：`/yxspec:sqt-defect-feedback backfill --def <DEF-ID> --sqt-dr {display_path(out_path)} --evidence-file <补充证据>`

### 8.4 测试复测与关闭命令

测试人员读取本章最新状态后执行复测：

- 修复状态为 `fixed` 且 ci 状态为 `active`：`/yxspec:sqt-auto-test --retest-tc=<TC-ID[,...]> --device=<profile>`（原子复测，仅跑受影响 TC，多个用逗号）
- 回归通过：`/yxspec:sqt-defect-feedback update --def <DEF-ID> --event regression_pass --sqt-dr {display_path(out_path)} --report <retest-batch-dir> --run-json <retest run.json> --summary "回归通过"`（LOOP-014：regression_pass 必须带 --run-json 且目标 TC 全 passed，或加 --assume）
- 回归失败：`/yxspec:sqt-defect-feedback update --def <DEF-ID> --event regression_fail --sqt-dr {display_path(out_path)} --report <retest-batch-dir> --failure-signature "<失败签名>" --summary "回归失败"`
- 关闭确认：`/yxspec:sqt-defect-feedback close --def <DEF-ID> --sqt-dr {display_path(out_path)} --evidence-file <关闭确认记录> --run-json <retest run.json> --summary "缺陷关闭"`（LOOP-014：close_confirm 必须带 --run-json，或加 --assume）

### 8.5 闭环执行顺序

1. 若 `8.1 上游反馈候选命令` 存在候选，负责人先执行对应 `/yxspec:feedback create`，明确上游需求/接口/用例口径后再闭环相关 DEF。
2. 开发按 `8.2 app-coding 推荐入口` 执行对应 fix-grp 修复。
3. 开发验证编译和基础证据后，按 `8.3` 将 DEF 状态更新为 `fixed`，同步刷新本章下一步推荐。
4. 测试读取最新 SQT-DR；若 DEF 已 fixed / CI active，按 `8.4` 执行 `/yxspec:sqt-auto-test` 回归。
5. 测试回归通过后更新为 `verified`，项目负责人确认后执行 close，ci 状态进入 `enforced`。
6. 若回归失败，状态更新为 `reopened`，回到 `8.2` 重新派发修复。"""

    md = replace_section(md, "## 1. 批次概览", "## 2. 开发定位视图", batch_overview)
    md = replace_section(md, "## 2. 开发定位视图", "## 3. 缺陷密度分析", section2)
    md = replace_section(md, "## 3. 缺陷密度分析", "## 4. 需求影响状态表", section3)
    md = replace_section(md, "## 4. 需求影响状态表", "## 5. 追溯矩阵", section4)
    md = replace_section(md, "## 5. 追溯矩阵", "## 6. ci 回归计划", section5)
    md = replace_section(md, "## 6. ci 回归计划", "## 7. kpi 汇总", section6)
    md = replace_section(md, "## 7. kpi 汇总", "## 8. 下一步推荐修复命令", section7)
    start = md.index("## 8. 下一步推荐修复命令")
    md = md[:start] + section8.rstrip() + "\n"
    return md


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    # Single mode (existing)
    ap.add_argument("--ctx", help="def-ctx.json path (single mode)")
    ap.add_argument("--out", help="sqt-dr output markdown path (single mode)")
    # Batch mode (new)
    ap.add_argument("--ctx-dir", help="directory containing per-batch def-ctx.json files (batch mode)")
    ap.add_argument("--ctx-filter", help="run_id prefix filter for batch mode (e.g. 20260629_134014)")
    ap.add_argument("--out-dir", help="output directory for per-domain SQT-DR files (batch mode)")
    # Common
    ap.add_argument("--ci-out", help="Deprecated; ci regression plan is embedded in sqt-dr §6")
    ap.add_argument("--task-file", required=True, help="task_sqt_defect_feedback.md output path (batch mode: base name, suffixed per domain)")
    ap.add_argument("--config", help="yxspec config path; default project/config/yxspec.json")
    ap.add_argument("--sqt-tc", action="append", help="SQT-TC markdown path or comma-separated paths; defaults to project/specs/sqt-tc/sqt-tc-*.md")
    ap.add_argument("--sqt-tp", action="append", help="SQT-TP markdown path or comma-separated paths; defaults to project/specs/sqt-tp/sqt-tp-*.md")
    ap.add_argument("--sys-req", action="append", help="SYS-REQ markdown path or comma-separated paths; defaults to project/specs/sys/sys-req-*.md")
    ap.add_argument("--summary", action="append", help="defect-summary markdown path or comma-separated paths; defaults to ctx directory defect-summary-*.md")
    ap.add_argument("--spec-id", help="Optional compatibility override; default reads project/config/yxspec.json spec_id")
    ap.add_argument("--allow-spec-id-override", action="store_true", help="Allow --spec-id to differ from project config after manual review")
    ap.add_argument("--overwrite", action="store_true")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--strict", action="store_true")
    ap.add_argument("--lifecycle-ops", default=None,
                    help="sqt_defect_lifecycle.py 所在目录（v5 跨 cell 注入；缺省=本目录兜底）")
    args = ap.parse_args()
    _bind_lifecycle_ops(args.lifecycle_ops)

    # Determine mode
    is_batch = bool(args.ctx_dir)
    if is_batch:
        if not args.out_dir:
            raise SystemExit("--out-dir is required in batch mode (--ctx-dir)")
        out_dir_path = Path(args.out_dir)
        config_path = Path(args.config) if args.config else default_config_path(out_dir_path)
        spec_id = validate_spec_id(load_config_spec_id(config_path), args.spec_id, args.allow_spec_id_override)
        return run_batch_mode(args.ctx_dir, args.ctx_filter or "", args.out_dir,
                              args.task_file, config_path, spec_id, args)

    # Single mode (existing behavior)
    if not args.ctx:
        raise SystemExit("--ctx is required in single mode (or use --ctx-dir for batch mode)")
    if not args.out:
        raise SystemExit("--out is required in single mode (or use --out-dir for batch mode)")

    ctx_path = Path(args.ctx).resolve()
    out_path = Path(args.out)
    task_path = Path(args.task_file)
    config_path = Path(args.config) if args.config else default_config_path(out_path)
    spec_id = validate_spec_id(load_config_spec_id(config_path), args.spec_id, args.allow_spec_id_override)
    if out_path.exists() and not args.overwrite and not args.dry_run:
        raise SystemExit(f"output exists: {out_path} (use --overwrite)")
    ctx = json.loads(ctx_path.read_text(encoding="utf-8"))
    ctx["_ctx_path"] = str(ctx_path)
    input_docs = validate_input_docs(out_path, split_cli_paths(args.sqt_tc), split_cli_paths(args.sqt_tp), split_cli_paths(args.sys_req), args.strict)
    items = load_items(ctx, ctx_path.parent)
    apply_summary_priorities(items)
    enhance_items_from_input_docs(items, input_docs)
    apply_uf_blocks(items)  # uses workspace_root() internally, no path param needed
    validate(ctx, items, args.strict)
    now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    md = render(ctx, items, spec_id, out_path, now, input_docs)
    task_md = f"""# task_sqt_defect_feedback

## 元数据

| key | value |
|-----|-------|
| stage_status | completed_with_warnings |
| sqt_dr_path | {out_path.as_posix()} |
| generated_at | {now} |
| sqt_tc_docs | {len(input_docs.get('sqt_tc') or [])} |
| sqt_tp_docs | {len(input_docs.get('sqt_tp') or [])} |
| sys_req_docs | {len(input_docs.get('sys_req') or [])} |

## 任务清单

| id | name | type | module | action | verify | done | started_at | finished_at | duration |
|----|------|------|--------|--------|--------|------|------------|-------------|----------|
| SQT-DF-001 | Gate Check | analyse | sqt_defect_feedback | 检查 defect-reports / sqt-tc / sqt-tp / sys-req 输入 | 输入完整可读；文档计数已写入元数据 | true | {now} | {now} | 0s |
| SQT-DF-002 | 缺陷闭环分析 | analyse | sqt_defect_feedback | 生成精简 sqt-dr、责任分类、路由、KPI、ci 回归计划 | {out_path.as_posix()} 已生成，ci 回归计划写入 §6 | true | {now} | {now} | 0s |
"""
    print(f"defects={len(items)} trace_complete={sum(1 for i in items if i.get('trace_status') == 'complete')} responsibility_classified={sum(1 for i in items if responsibility(i) in VALID_RESP)}")
    if args.dry_run:
        return 0
    out_path.parent.mkdir(parents=True, exist_ok=True)
    task_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(md, encoding="utf-8")
    task_path.write_text(task_md, encoding="utf-8")
    print(out_path)
    print(task_path)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
