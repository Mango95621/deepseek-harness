#!/usr/bin/env python3
"""SQT DEF lifecycle helper for /yxspec:sqt-defect-feedback.

Consumes repair/regression evidence and updates sqt-dr Markdown.
CI regression state is sourced from sqt-dr section "## 6. ci 回归计划".
Lifecycle next-step recommendations are refreshed in sqt-dr section "## 8. 下一步推荐修复命令".
No third-party dependencies.
"""

from __future__ import annotations

import argparse
import datetime as _dt
import json
import os
import re
import sys
import tempfile
from pathlib import Path
from typing import Any, Dict, List, Tuple

# v5 迁移改造：PyYAML try/except 退役 → fm_yaml（stdlib 极简 YAML 子集读写器，随包同目录，
# review 策略 cell 先例副本）。_YamlShim 兼容 PyYAML 调用面（safe_load / dump 的
# allow_unicode/default_flow_style/sort_keys/width 形参），全部 _yaml.* 调用点零改动；
# fm_yaml.dump 恒块风格（default_flow_style 等价 False 语义），width 参数接受即弃。
from fm_yaml import safe_load as _fm_safe_load, dump as _fm_dump  # noqa: E402


class _YamlShim:
    @staticmethod
    def safe_load(text):
        return _fm_safe_load(text)

    @staticmethod
    def dump(obj, allow_unicode: bool = True, default_flow_style: bool = False,
             sort_keys: bool = False, width: int = 200):
        return _fm_dump(obj, sort_keys=sort_keys)


_yaml = _YamlShim()
_HAS_YAML = True

VALID_DEF_STATUSES = {"open", "assigned", "fixing", "fixed", "verified", "closed", "reopened"}
VALID_DEF_EVENTS = {
    "fix_start",
    "fix_pass",
    "fix_fail",
    "triage_pass",
    "regression_pass",
    "regression_fail",
    "close_confirm",
    "backfill_evidence",
}
VALID_CI_STATUSES = {"planned", "active", "verified", "enforced", "reopened", "retired", "skipped"}
COLUMN_ALIASES = {
    "缺陷id": ("缺陷ID", "def-id", "DEF-ID", "DEF列表", "def列表"),
    "def-id": ("缺陷id", "缺陷ID", "DEF-ID"),
    "来源def": ("来源 DEF", "来源 DEF-ID", "来源def-id", "来源 def", "source_def_id"),
    "def列表": ("DEF列表", "缺陷id", "缺陷ID", "def-id", "DEF-ID"),
    "def报告位置": ("DEF报告位置", "报告位置", "report_path"),
    "修复组": ("FIX-GRP", "fix-grp", "fix group", "fix_group"),
    "tc-id": ("TC-ID", "tc id", "TC ID", "回归用例", "发现用例"),
    "缺陷优先级": ("优先级", "缺陷优先级", "def_priority", "DEF优先级"),  # 新表头 缺陷优先级；旧产物用 优先级，双向兼容
    "ci 状态": ("CI 状态", "CI状态", "ci状态", "状态"),
    "ci 要求": ("CI 要求", "CI要求", "ci要求"),
    "kpi": ("KPI",),
    "ci": ("CI",),
}
ALLOWED_DEF_TRANSITIONS = {
    ("open", "fixing"),
    ("assigned", "fixing"),
    ("reopened", "fixing"),
    ("assigned", "fixed"),
    ("fixing", "fixed"),
    ("reopened", "fixed"),
    ("fixing", "assigned"),
    ("fixed", "verified"),
    ("fixed", "reopened"),
    ("verified", "reopened"),
    ("closed", "reopened"),
    ("verified", "closed"),
    ("open", "verified"),       # triage_pass：裸复测探真假，open 直判 verified（环境假失败，零改码）
}


def now() -> str:
    return _dt.datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def repo_root_from_cwd() -> Path:
    return Path.cwd()


def read_text(path: Path) -> str:
    return path.read_text(encoding="utf-8")


def write_text(path: Path, text: str) -> None:
    """原子写（tmp + os.replace）：防 DR 并发读侧读到半截文件。

    P0-3 关联：sync_index_from_domain_drs 读各 per-domain DR 时，若某 DR worker 正写到一半
    （非原子覆盖），index 会读到撕裂内容算错计数。原子替换保证读者只见旧版或新版，永不见半截。
    """
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix=f".{path.name}.", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(text)
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.remove(tmp)


class _FileLock:
    """flock 守护的跨进程互斥临界区（DR 并发安全，P0-2/P0-3）。

    锁文件独立于被保护文件（被保护文件经 write_text 原子替换，锁文件不能随之移动）。
    用法：
        with _FileLock(lock_path):
            ... 临界区：read-改-write 共享账本 ...
    """

    def __init__(self, lock_path: Path):
        self.lock_path = lock_path
        self._fd = None

    def __enter__(self):
        # v5 迁移改造：fcntl → 跨平台排他锁（POSIX flock / Windows msvcrt.locking，语义等价
        # review 策略 cell helpers/file_lock.py 先例；阻塞式加锁，退出解锁+关句柄）。
        import sys as _sys
        self.lock_path.parent.mkdir(parents=True, exist_ok=True)
        self._fd = os.open(str(self.lock_path), os.O_CREAT | os.O_RDWR, 0o644)
        if _sys.platform == "win32":
            import msvcrt
            msvcrt.locking(self._fd, msvcrt.LK_LOCK, 1)
        else:
            import fcntl
            fcntl.flock(self._fd, fcntl.LOCK_EX)
        return self

    def __exit__(self, *exc):
        import sys as _sys
        try:
            if self._fd is not None:
                try:
                    if _sys.platform == "win32":
                        import msvcrt
                        msvcrt.locking(self._fd, msvcrt.LK_UNLCK, 1)
                    else:
                        import fcntl
                        fcntl.flock(self._fd, fcntl.LOCK_UN)
                except OSError:
                    pass
        finally:
            if self._fd is not None:
                os.close(self._fd)
                self._fd = None
        return False


def resolve_path(path_text: str | None, default: Path | None = None) -> Path:
    if path_text:
        path = Path(path_text)
        return path if path.is_absolute() else repo_root_from_cwd() / path
    if default is None:
        raise ValueError("path is required")
    return default


def default_sqt_dr_index_path() -> Path | None:
    """Return the latest SQT-DR index file, or None if no index exists."""
    files = sorted((repo_root_from_cwd() / "project" / "specs" / "sqt-dr").glob("sqt-dr-index-*.md"))
    if not files:
        return None
    return max(files, key=lambda p: p.stat().st_mtime)


def default_sqt_dr_path() -> Path:
    """Return the default SQT-DR path (per-domain or legacy merged DR, NOT the index).

    Index files (sqt-dr-index-*.md) have different structure and are excluded.
    Use default_sqt_dr_index_path() to get the index.

    Searches recursively for per-domain DRs in subdirectories
    (e.g. {imei}_{ts}/sqt-dr-{spec_id}-{domain}.md).
    """
    sqt_dr_dir = repo_root_from_cwd() / "project" / "specs" / "sqt-dr"
    files = sorted(sqt_dr_dir.glob("**/sqt-dr-*.md"))
    per_domain = [f for f in files if "index-" not in str(f.name)]
    if not per_domain:
        raise ValueError("no sqt-dr found under project/specs/sqt-dr (excluding index)")
    return max(per_domain, key=lambda p: p.stat().st_mtime)


def resolve_domain_drs_from_index(index_path: Path) -> list[dict]:
    """Parse index YAML frontmatter, return list of batch dicts with dr_path resolved.

    Each batch dict contains: domain, imei, run_id, dr_path (absolute), task_path,
    def_total, def_open, def_assigned, def_fixing, def_fixed, def_verified, def_closed,
    def_reopened, ci_status, ci_required, ci_active, ci_verified, ci_enforced, ci_skipped,
    review_status.

    Backward compatible: reads old 5-state format (def_open as aggregate) if present.
    """
    text = read_text(index_path)
    m = re.match(r"^---\s*\n(.*?)\n---", text, re.DOTALL)
    if not m:
        return []
    yaml_text = m.group(1)
    if _HAS_YAML:
        try:
            data = _yaml.safe_load(yaml_text)
            batches_raw = data.get("batches", []) if isinstance(data, dict) else []
            batches: list[dict] = []
            root = repo_root_from_cwd()
            for b in batches_raw:
                if not isinstance(b, dict):
                    continue
                # Normalize: ensure all known keys exist with defaults
                entry = {
                    "imei": str(b.get("imei", "")),
                    "run_id": str(b.get("run_id", "")),
                    "domain": str(b.get("domain", "unknown")),
                    "dr_path": str(b.get("dr_path", "")),
                    "task_path": str(b.get("task_path", "")),
                    "def_total": int(b.get("def_total", 0)),
                    "def_open": int(b.get("def_open", 0)),
                    "def_assigned": int(b.get("def_assigned", 0)),
                    "def_fixing": int(b.get("def_fixing", 0)),
                    "def_fixed": int(b.get("def_fixed", 0)),
                    "def_verified": int(b.get("def_verified", 0)),
                    "def_closed": int(b.get("def_closed", 0)),
                    "def_reopened": int(b.get("def_reopened", 0)),
                    "ci_status": str(b.get("ci_status", "planned")),
                    "ci_required": int(b.get("ci_required", 0)),
                    "ci_active": int(b.get("ci_active", 0)),
                    "ci_verified": int(b.get("ci_verified", 0)),
                    "ci_enforced": int(b.get("ci_enforced", 0)),
                    "ci_skipped": int(b.get("ci_skipped", 0)),
                    "review_status": str(b.get("review_status", "pending")),
                }
                # Resolve dr_path to absolute
                dr_path = entry.get("dr_path", "")
                if dr_path and not dr_path.startswith("/"):
                    abs_path = root / dr_path
                    if abs_path.is_file():
                        entry["_abs_dr_path"] = abs_path
                batches.append(entry)
            return batches
        except Exception:
            pass  # Fall through to legacy line-by-line parser

    # Legacy line-by-line parser (no yaml available or parse error)
    batches: list[dict] = []
    current_batch: dict | None = None
    in_fix_groups = False
    for line in yaml_text.splitlines():
        bm = re.match(r"^\s+-\s+imei:", line)
        if bm:
            if current_batch:
                batches.append(current_batch)
            current_batch = {}
            in_fix_groups = False
            imei_m = re.search(r'imei:\s*"([^"]*)"', line)
            if imei_m:
                current_batch["imei"] = imei_m.group(1)
            continue
        if current_batch is None:
            continue
        if line.strip().startswith("fix_groups:"):
            in_fix_groups = True
            continue
        if in_fix_groups:
            continue
        for key in ("domain", "run_id", "dr_path", "task_path", "ci_status", "review_status"):
            km = re.search(rf'{key}:\s*(.+)', line)
            if km:
                current_batch[key] = km.group(1).strip().strip('"')
                break
        for key in ("def_total", "def_open", "def_assigned", "def_fixing", "def_fixed",
                     "def_verified", "def_closed", "def_reopened",
                     "ci_required", "ci_active", "ci_verified", "ci_enforced", "ci_skipped"):
            km = re.search(rf'{key}:\s*(\d+)', line)
            if km:
                current_batch[key] = int(km.group(1))
                break
    if current_batch:
        batches.append(current_batch)

    root = repo_root_from_cwd()
    for b in batches:
        dr_path = b.get("dr_path", "")
        if dr_path and not dr_path.startswith("/"):
            abs_path = root / dr_path
            if abs_path.is_file():
                b["_abs_dr_path"] = abs_path
    return batches


def _build_index_yaml(batches: list[dict], spec_id: str, filter_str: str, now: str) -> str:
    """Build complete YAML frontmatter string from batch dicts (pure derived, no hardcodes)."""
    total_defs = sum(b.get("def_total", 0) for b in batches)
    entries: list[dict] = []
    for b in batches:
        entry: dict = {
            "imei": b.get("imei", ""),
            "run_id": b.get("run_id", ""),
            "domain": b.get("domain", "unknown"),
            "dr_path": b.get("dr_path", ""),
            "task_path": b.get("task_path", ""),
            "def_total": b.get("def_total", 0),
            "def_open": b.get("def_open", 0),
            "def_assigned": b.get("def_assigned", 0),
            "def_fixing": b.get("def_fixing", 0),
            "def_fixed": b.get("def_fixed", 0),
            "def_verified": b.get("def_verified", 0),
            "def_closed": b.get("def_closed", 0),
            "def_reopened": b.get("def_reopened", 0),
            "ci_status": b.get("ci_status", "planned"),
            "ci_required": b.get("ci_required", 0),
            "ci_active": b.get("ci_active", 0),
            "ci_verified": b.get("ci_verified", 0),
            "ci_enforced": b.get("ci_enforced", 0),
            "ci_skipped": b.get("ci_skipped", 0),
            "review_status": b.get("review_status", "pending"),
        }
        # Preserve fix_groups if present (static after initial generation)
        if b.get("fix_groups"):
            entry["fix_groups"] = b["fix_groups"]
        entries.append(entry)

    top = {
        "schema": "sqt-dr-index/v1",
        "spec_id": spec_id,
        "generated_at": now,
        "filter": filter_str or "(all)",
        "batch_count": len(batches),
        "total_defs": total_defs,
        "batches": entries,
    }
    return "---\n" + _yaml.dump(top, allow_unicode=True, default_flow_style=False,
                                sort_keys=False, width=200).rstrip() + "\n---"


def _rebuild_index_body(batches: list[dict]) -> str:
    """Rebuild §§1-4 markdown body tables from batch dicts (pure derived, zero hardcodes).

    Returns the complete body string (from '# SQT-DR 索引报告' through end of §4).
    The 'spec_id' and 'filter' placeholders must be replaced by the caller or kept as-is.
    """
    lines: list[str] = []

    # ── Header ──
    lines.append("")
    lines.append("# SQT-DR 索引报告 — {{SPEC_ID}}")
    lines.append("")
    lines.append(f"> 生成时间：{{DATETIME}}　|　筛选条件：`{{FILTER}}`　|　批次总数：{len(batches)}　|　DEF 总数：{sum(b.get('def_total', 0) for b in batches)}")
    lines.append("> 本报告为批量模式自动生成的跨域索引。每个域独立 SQT-DR 位于对应子目录中。")
    lines.append("> 当某域所有 DEF 均已关闭，该域在 ## 1 批次总览中标记为 `closed`。")
    lines.append("> **注意**：本文件所有数据由 `sync-index` 从 per-domain DR 派生，无独立状态。")
    lines.append("> DEF 状态（open/assigned/fixing/fixed/verified/closed/reopened）与 ci 状态取值域权威见 `_sqt-constants.md §0.22 / §0.23`；状态机与生命周期操作速查见 sqt-defect-feedback 命令「缺陷生命周期状态机与操作参考」节。")
    lines.append("")
    lines.append("---")
    lines.append("")

    # ── §1 批次总览 ──
    lines.append("## 1. 批次总览")
    lines.append("")
    lines.append("| 域 | 设备IMEI | Run ID | DEF总数 | 未修复 | 已修复 | 已验证 | 已关闭 | CI状态 | Review |")
    lines.append("|---|---------|--------|---------|--------|--------|--------|--------|--------|--------|")
    for b in batches:
        open_count = b.get("def_open", b.get("def_total", 0) - b.get("def_fixed", 0) - b.get("def_verified", 0) - b.get("def_closed", 0))
        lines.append(
            f"| {b.get('domain', '?')} | {b.get('imei', '?')} | {b.get('run_id', '?')} | {b.get('def_total', 0)} | "
            f"{open_count} | {b.get('def_fixed', 0)} | {b.get('def_verified', 0)} | {b.get('def_closed', 0)} | "
            f"{b.get('ci_status', 'planned')} | {b.get('review_status', 'pending')} |"
        )
    lines.append("")
    lines.append("---")
    lines.append("")

    # ── §2 各域 Fix Group 汇总 ──
    lines.append("## 2. 各域 Fix Group 汇总")
    lines.append("")
    for b in batches:
        lines.append(f"### {b.get('domain', '?')} 域")
        lines.append("")
        lines.append(f"- **设备**: {b.get('imei', '?')}　|　**Run**: {b.get('run_id', '?')}　|　"
                     f"**DEF**: {b.get('def_total', 0)} (已修复 {b.get('def_fixed', 0)} / "
                     f"已验证 {b.get('def_verified', 0)} / 已关闭 {b.get('def_closed', 0)})")
        dr_path = b.get("dr_path", "")
        lines.append(f"- **报告**: [{dr_path}]({dr_path})")
        lines.append("")
        fix_groups = b.get("fix_groups")
        if fix_groups and isinstance(fix_groups, list):
            lines.append("| Fix Group | 责任分类 | DEF数 | 缺陷优先级 |")
            lines.append("|-----------|----------|-------|--------|")
            for fg in fix_groups:
                if isinstance(fg, dict):
                    lines.append(f"| {fg.get('id', '?')} | {fg.get('responsibility', '?')} | "
                                 f"{fg.get('def_count', 0)} | {fg.get('priority', '?')} |")
        else:
            lines.append("无 Fix Group")
        lines.append("")
    lines.append("---")
    lines.append("")

    # ── §3 跨域 CI 回归总览 ──
    lines.append("## 3. 跨域 CI 回归总览")
    lines.append("")
    lines.append("| 域 | DEF数 | CI需要 | CI已激活 | CI已验证 | CI已强制执行 | CI跳过 |")
    lines.append("|----|-------|--------|---------|---------|-------------|--------|")
    for b in batches:
        lines.append(
            f"| {b.get('domain', '?')} | {b.get('def_total', 0)} | {b.get('ci_required', 0)} | "
            f"{b.get('ci_active', 0)} | {b.get('ci_verified', 0)} | "
            f"{b.get('ci_enforced', 0)} | {b.get('ci_skipped', 0)} |"
        )
    lines.append("")
    lines.append("---")
    lines.append("")

    # ── §4 闭环进度看板 ──
    def _pct(part, total):
        return f"{part / total * 100:.1f}%" if total else "N/A"

    lines.append("## 4. 闭环进度看板")
    lines.append("")
    lines.append("| 域 | open | assigned | fixing | fixed | verified | closed | reopened | 闭环率 |")
    lines.append("|----|------|----------|--------|-------|----------|--------|----------|--------|")
    for b in batches:
        total = b.get("def_total", 0)
        rate = _pct(b.get("def_closed", 0), total) if total else "N/A"
        lines.append(
            f"| {b.get('domain', '?')} | {b.get('def_open', 0)} | {b.get('def_assigned', 0)} | "
            f"{b.get('def_fixing', 0)} | {b.get('def_fixed', 0)} | {b.get('def_verified', 0)} | "
            f"{b.get('def_closed', 0)} | {b.get('def_reopened', 0)} | {rate} |"
        )
    lines.append("")
    lines.append("> 闭环率 = closed / def_total × 100%。所有域闭环率达到 100% 后方可关闭本批次。")
    lines.append("")

    return "\n".join(lines)


def sync_index_from_domain_drs(index_path: Path, dry_run: bool = False) -> int:
    """Scan all per-domain SQT-DR files referenced in index, update YAML frontmatter and body tables.

    Pure derived view: reads per-domain DRs → rebuilds YAML + body from scratch.
    Returns number of batches updated.

    P0-3：整个 read-改-write 持同一 index 锁。多域 worker 并发 update 各触发 _auto_sync_index_for_dr
    → 若不串行，各 worker 读旧 index → 各自重算 → 后写覆盖先写 → 计数丢更新（cmd_plan 依 def_open
    判可推进性 → 误判重复派发/漏判）。锁内串行保证每次 sync 见最新 index + 最新 per-domain DR。
    """
    with _FileLock(Path(str(index_path) + ".lock")):
        return _sync_index_impl(index_path, dry_run)


def _sync_index_impl(index_path: Path, dry_run: bool = False) -> int:
    batches = resolve_domain_drs_from_index(index_path)
    if not batches:
        print(f"no domain DRs found in index: {index_path}")
        return 0

    now = _dt.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    text = read_text(index_path)
    updated = 0

    for b in batches:
        dr_path = b.get("_abs_dr_path")
        if not dr_path:
            continue
        try:
            dr_text = read_text(dr_path)
        except OSError:
            continue

        # Count DEF statuses (7-state) from §2 detail tables
        def_counts = _count_def_statuses_in_dr(dr_text)
        # Count CI statuses from §6 ci 回归计划 table
        ci_counts = _count_ci_statuses_in_dr(dr_text)

        def_total_new = def_counts.get("total", 0)
        def_open_new = def_counts.get("open", 0)
        def_assigned_new = def_counts.get("assigned", 0)
        def_fixing_new = def_counts.get("fixing", 0)
        def_fixed_new = def_counts.get("fixed", 0)
        def_verified_new = def_counts.get("verified", 0)
        def_closed_new = def_counts.get("closed", 0)
        def_reopened_new = def_counts.get("reopened", 0)

        # Compare all numeric fields to detect any change
        changed = (
            b.get("def_total") != def_total_new
            or b.get("def_open") != def_open_new
            or b.get("def_assigned") != def_assigned_new
            or b.get("def_fixing") != def_fixing_new
            or b.get("def_fixed") != def_fixed_new
            or b.get("def_verified") != def_verified_new
            or b.get("def_closed") != def_closed_new
            or b.get("def_reopened") != def_reopened_new
            or b.get("ci_required") != ci_counts.get("required", 0)
            or b.get("ci_active") != ci_counts.get("active", 0)
            or b.get("ci_verified") != ci_counts.get("verified", 0)
            or b.get("ci_enforced") != ci_counts.get("enforced", 0)
            or b.get("ci_skipped") != ci_counts.get("skipped", 0)
        )
        if not changed:
            continue

        # Update batch dict in-place
        b["def_total"] = def_total_new
        b["def_open"] = def_open_new
        b["def_assigned"] = def_assigned_new
        b["def_fixing"] = def_fixing_new
        b["def_fixed"] = def_fixed_new
        b["def_verified"] = def_verified_new
        b["def_closed"] = def_closed_new
        b["def_reopened"] = def_reopened_new
        b["ci_required"] = ci_counts.get("required", 0)
        b["ci_active"] = ci_counts.get("active", 0)
        b["ci_verified"] = ci_counts.get("verified", 0)
        b["ci_enforced"] = ci_counts.get("enforced", 0)
        b["ci_skipped"] = ci_counts.get("skipped", 0)
        # ci_status: highest/most-advanced status across all DEFs in this domain
        # (individual DEF ci statuses are in per-domain DR §6; this is the aggregate)
        _enforced = ci_counts.get("enforced", 0)
        _verified = ci_counts.get("verified", 0)
        _active = ci_counts.get("active", 0)
        if _enforced >= b["def_total"]:
            b["ci_status"] = "enforced"
        elif _enforced > 0:
            b["ci_status"] = "enforced"  # partial: some DEFs enforced
        elif _verified > 0:
            b["ci_status"] = "verified"
        elif _active > 0:
            b["ci_status"] = "active"
        else:
            b["ci_status"] = "planned"
        updated += 1

        domain = b.get("domain", "unknown")
        print(f"SYNC-INDEX [{domain}]: total={def_total_new} open={def_open_new} "
              f"assigned={def_assigned_new} fixing={def_fixing_new} fixed={def_fixed_new} "
              f"verified={def_verified_new} closed={def_closed_new} reopened={def_reopened_new} "
              f"ci={b['ci_status']}")

    if not updated:
        print("index up-to-date (no changes detected)")
        return 0

    # Extract spec_id and filter from existing index for rebuild
    spec_id = "unknown"
    filter_str = ""
    m = re.match(r"^---\s*\n(.*?)\n---", text, re.DOTALL)
    if m and _HAS_YAML:
        try:
            top = _yaml.safe_load(m.group(1))
            if isinstance(top, dict):
                spec_id = str(top.get("spec_id", "unknown"))
                filter_str = str(top.get("filter", ""))
        except Exception:
            pass

    # Rebuild YAML frontmatter + body and replace in text
    new_yaml = _build_index_yaml(batches, spec_id, filter_str, now)
    new_body = _rebuild_index_body(batches)
    # Replace placeholders in body
    new_body = new_body.replace("{{SPEC_ID}}", spec_id)
    new_body = new_body.replace("{{DATETIME}}", now)
    new_body = new_body.replace("{{FILTER}}", filter_str or "(all)")

    # Replace old YAML + body with new
    # Find end of YAML frontmatter
    yaml_end = text.find("---", 3) + 3  # second '---'
    if yaml_end > 3:
        text = new_yaml + new_body + "\n"

    if not dry_run:
        write_text(index_path, text)
        print(f"index synced: {updated} domain(s) updated in {rel_ref(index_path)}")
    else:
        print(f"[dry-run] index would sync {updated} domain(s)")
    return updated


def _count_def_statuses_in_dr(dr_text: str) -> dict:
    """Count DEF statuses from §2 fix group detail tables in per-domain DR.

    Returns all 7 DEF states (open/assigned/fixing/fixed/verified/closed/reopened)
    plus total. Used by both sync-index (lifecycle) and generate_sqt_dr (batch mode).
    """
    counts = {"total": 0, "open": 0, "assigned": 0, "fixing": 0,
              "fixed": 0, "verified": 0, "closed": 0, "reopened": 0}
    in_detail = False
    for line in dr_text.splitlines():
        if line.startswith("### 2.") and "分类统计" not in line:
            in_detail = True
            continue
        if line.startswith("### 2.") and "分类统计" in line:
            in_detail = False
            continue
        if not in_detail:
            continue
        stripped = line.strip()
        if not stripped.startswith("| def-"):
            continue
        cells = [c.strip() for c in stripped.strip("|").split("|")]
        if len(cells) >= 6:
            status = cells[5].lower()
            counts["total"] += 1
            if status in counts:
                counts[status] += 1
    return counts


def _count_ci_statuses_in_dr(dr_text: str) -> dict:
    """Count CI statuses from §6 ci 回归计划 table in per-domain DR."""
    counts: dict[str, int] = {}
    in_section = False
    for line in dr_text.splitlines():
        if line.startswith("## 6. ci 回归计划") or line.startswith("## 6. CI 回归计划"):
            in_section = True
            continue
        if in_section and line.startswith("## "):
            break
        if not in_section:
            continue
        stripped = line.strip()
        if not stripped.startswith("| ") or "缺陷id" in stripped:
            continue
        cells = [c.strip() for c in stripped.strip("|").split("|")]
        if len(cells) >= 3:
            st = cells[2].lower()
            counts[st] = counts.get(st, 0) + 1
    return counts


def default_ci_regression_path() -> Path:
    return default_sqt_dr_path()


def source_def_from_any(def_id: str) -> str:
    sqt_match = re.search(r"sqt-dr-(\d{4})-\d{3}-def-(\d{4})$", def_id or "", re.IGNORECASE)
    if sqt_match:
        return f"def-{sqt_match.group(1)}-{sqt_match.group(2)}"
    match = re.search(r"(def-\d{4}-\d{4})$", def_id or "", re.IGNORECASE)
    return match.group(1).lower() if match else def_id


def normalize_def_key(def_id: str) -> str:
    """归一化 def id 到 def-YYYY-XXXX 形式用于匹配(等价 source_def_from_any)。

    find_responsibility_for_def / count_def_closure 按 def 列匹配时归一化源 def id
    与 sqt-dr def id 到同一形式。历史上引用此名但未定义, 此处补齐。"""
    return source_def_from_any(def_id)


# =============================================================================
# LOOP-014: 实机 retest PASS 通过门槛（run.json 中目标 TC 全 passed 才算数）
# =============================================================================
_TC_ID_PREFIX_PATTERNS = [
    re.compile(r"^sqt-tc-\d{4}-\d{3}-", re.IGNORECASE),   # SQT-TC-2026-001-
    re.compile(r"^tlc25-\d{4}-", re.IGNORECASE),          # tlc25-2026-
]


def normalize_tc_id(tc_id: str) -> str:
    """归一化 TC-ID：剥前缀 SQT-TC-YYYY-NNN- / tlc25-YYYY-，返裸尾段（如 TC-FUNC-SIF-009）。

    处理 run.json(`tlc25-2026-TC-FUNC-SIF-009`) 与 SQT-DR §2.1(`SQT-TC-2026-001-TC-IF-SIF-001`)
    命名差异；同来源的不同写法（带/不带前缀）也归一为同 key 便于匹配。
    返回小写形式以便大小写不敏感比较。空串返空串。"""
    if not tc_id:
        return ""
    s = tc_id.strip()
    for pat in _TC_ID_PREFIX_PATTERNS:
        s = pat.sub("", s)
    return s.lower()


def all_target_tc_passed(run_json_path: str, tc_ids: List[str]) -> Tuple[bool, Dict[str, Any]]:
    """读 run.json，校验 tc_ids 对应的所有 cases 是否 status=passed。

    LOOP-014 通过门槛核心：retest 真通过 = 目标 TC 在 run.json 中**所有** case
    （含 @1.1/@1.2 多参数化实例）status=passed。

    返回 (passed, detail):
      passed=True: 所有 tc_ids 在 run.json 都找到且全 passed
      passed=False: run.json 不存在/解析失败/tc_id 未匹配/有非 passed case
      detail={matched: {tc_id: [case_status...]}, unmatched: [...], run_json, error?}
    """
    import json as _json
    detail: Dict[str, Any] = {
        "matched": {},
        "unmatched": [],
        "run_json": run_json_path,
    }
    if not run_json_path:
        detail["error"] = "run_json path empty"
        return False, detail
    rj = Path(run_json_path)
    if not rj.is_file():
        detail["error"] = f"run.json not found: {run_json_path}"
        return False, detail
    try:
        data = _json.loads(rj.read_text(encoding="utf-8"))
    except Exception as e:
        detail["error"] = f"run.json parse failed: {e}"
        return False, detail
    cases = data.get("cases") or []
    if not isinstance(cases, list):
        detail["error"] = "run.json has no cases[]"
        return False, detail
    # 建 normalize key → cases 列表
    norm_map: Dict[str, List[Dict[str, Any]]] = {}
    for c in cases:
        ctc = c.get("tc_id") or c.get("case_id") or ""
        nkey = normalize_tc_id(str(ctc))
        if nkey:
            norm_map.setdefault(nkey, []).append(c)
    all_pass = True
    for tc in tc_ids:
        nkey = normalize_tc_id(str(tc))
        if not nkey:
            detail["unmatched"].append(tc)
            all_pass = False
            continue
        matched_cases = norm_map.get(nkey)
        if not matched_cases:
            detail["unmatched"].append(tc)
            all_pass = False
            continue
        statuses = [str(c.get("status", "")).lower() for c in matched_cases]
        detail["matched"][tc] = statuses
        if any(s != "passed" for s in statuses):
            all_pass = False
    return all_pass, detail


def column_names(name: str) -> Tuple[str, ...]:
    aliases = COLUMN_ALIASES.get(name, ())
    return (name, *aliases)


def build_colmap(header: List[str]) -> Dict[str, int]:
    colmap = {name: pos for pos, name in enumerate(header)}
    for pos, name in enumerate(header):
        colmap.setdefault(name.lower(), pos)
        for canonical, aliases in COLUMN_ALIASES.items():
            names = (canonical, *aliases)
            if name in names or name.lower() in {item.lower() for item in names}:
                for alias in names:
                    colmap.setdefault(alias, pos)
                    colmap.setdefault(alias.lower(), pos)
    return colmap


def row_key_equal(left: str, right: str, key_column: str) -> bool:
    left = (left or "").strip()
    right = (right or "").strip()
    insensitive = {"缺陷id", "缺陷ID", "def-id", "DEF-ID", "来源def", "来源 DEF", "def列表", "DEF列表", "修复组", "FIX-GRP", "fix-grp"}
    if key_column in insensitive or key_column.lower() in {item.lower() for item in insensitive}:
        return left.lower() == right.lower()
    return left == right


def rel_ref(path: Path) -> str:
    try:
        return str(path.relative_to(repo_root_from_cwd())).replace("\\", "/")
    except ValueError:
        return str(path).replace("\\", "/")


def split_md_row(line: str) -> List[str]:
    return [cell.strip() for cell in line.strip().strip("|").split("|")]


def join_md_row(cells: List[str]) -> str:
    return "| " + " | ".join(cells) + " |"


def find_section_end(lines: List[str], start: int) -> int:
    for idx in range(start + 1, len(lines)):
        if lines[idx].startswith("## "):
            return idx
    return len(lines)


def find_table(lines: List[str], section_title: str, required_column: str,
               prefer_columns: List[str] = None) -> Tuple[int, int, List[str], Dict[str, int]]:
    section_start = -1
    for idx, line in enumerate(lines):
        # 章节标题大小写不敏感匹配（容忍 DR 中「Fix Group」/「fix group」等大小写差异）
        if line.strip() == section_title or line.strip().lower() == section_title.lower():
            section_start = idx
            break
    if section_start < 0:
        raise ValueError(f"section not found: {section_title}")
    section_end = find_section_end(lines, section_start)
    candidate_tables: List[Tuple[int, List[str], Dict[str, int]]] = []
    for idx in range(section_start + 1, section_end):
        if not lines[idx].lstrip().startswith("|"):
            continue
        header = split_md_row(lines[idx])
        colmap = build_colmap(header)
        candidate_tables.append((idx, header, colmap))
    has_col = lambda cm, c: c in cm or c.lower() in {k.lower() for k in cm}
    # 优先有 prefer_columns 的表（且含 required_column）—— §2 概览/明细区分：明细有"状态"列
    if prefer_columns:
        for idx, header, colmap in candidate_tables:
            if has_col(colmap, required_column) and all(has_col(colmap, p) for p in prefer_columns):
                return idx, section_end, header, colmap
    # 否则第一个有 required_column 的（原逻辑）
    for idx, header, colmap in candidate_tables:
        if has_col(colmap, required_column):
            return idx, section_end, header, colmap
    required_names = column_names(required_column)
    for idx, header, colmap in candidate_tables:
        if any(name in colmap for name in required_names):
            return idx, section_end, header, colmap
    raise ValueError(f"table with column {required_column} not found in {section_title}")


def align_md_cells(header: List[str], cells: List[str]) -> List[str]:
    if len(cells) == len(header):
        return cells
    if len(cells) < len(header):
        return cells + [""] * (len(header) - len(cells))
    merged = " / ".join(cells[: len(cells) - len(header) + 1])
    return [merged] + cells[len(cells) - len(header) + 1 :]


def table_body_end(lines: List[str], header_idx: int, section_end: int) -> int:
    idx = header_idx + 2
    while idx < section_end and lines[idx].lstrip().startswith("|"):
        idx += 1
    return idx


def is_placeholder_row(cells: List[str]) -> bool:
    text = " | ".join(cells)
    return "<!-- AI_FILL" in text or "{{" in text or "}}" in text


def update_table_row(
    lines: List[str],
    section_title: str,
    key_column: str,
    key_value: str,
    updates: Dict[str, str],
    prefer_columns: List[str] = None,
) -> bool:
    header_idx, section_end, header, colmap = find_table(lines, section_title, key_column, prefer_columns=prefer_columns)
    key_idx = colmap[key_column]
    row_indices: List[int] = []
    for idx in range(header_idx + 2, section_end):
        line = lines[idx]
        if not line.lstrip().startswith("|"):
            continue
        cells = align_md_cells(header, split_md_row(line))
        if len(cells) != len(header):
            continue
        if row_key_equal(cells[key_idx], key_value, key_column):
            row_indices.append(idx)
    if len(row_indices) != 1:
        raise ValueError(f"expected one row for {key_value} in {section_title}, found {len(row_indices)}")
    cells = align_md_cells(header, split_md_row(lines[row_indices[0]]))
    for column, value in updates.items():
        if column not in colmap:
            raise ValueError(f"column not found in {section_title}: {column}")
        cells[colmap[column]] = value
    lines[row_indices[0]] = join_md_row(cells)
    return True


def get_table_row(lines: List[str], section_title: str, key_column: str, key_value: str,
                  prefer_columns: List[str] = None) -> Dict[str, str]:
    header_idx, section_end, header, colmap = find_table(lines, section_title, key_column, prefer_columns=prefer_columns)
    key_idx = colmap[key_column]
    found: List[Dict[str, str]] = []
    for idx in range(header_idx + 2, section_end):
        if not lines[idx].lstrip().startswith("|"):
            continue
        cells = align_md_cells(header, split_md_row(lines[idx]))
        if len(cells) != len(header):
            continue
        if row_key_equal(cells[key_idx], key_value, key_column):
            found.append({header[pos]: cells[pos] for pos in range(len(header))})
    if len(found) != 1:
        raise ValueError(f"expected one row for {key_value} in {section_title}, found {len(found)}")
    return found[0]


def update_table_row_existing(
    lines: List[str],
    section_title: str,
    key_column: str,
    key_value: str,
    updates: Dict[str, str],
    prefer_columns: List[str] = None,
) -> bool:
    """Update only columns that exist in the target table."""
    header_idx, _section_end, header, colmap = find_table(lines, section_title, key_column, prefer_columns=prefer_columns)
    filtered = {k: v for k, v in updates.items() if k in colmap}
    if not filtered:
        return False
    return update_table_row(lines, section_title, key_column, key_value, filtered, prefer_columns=prefer_columns)


def find_def_row(lines: List[str], def_id: str, source_def_id: str) -> Tuple[str, str, Dict[str, str]]:
    candidates = [
        ("## 2. 开发定位视图（fix group）", "缺陷id", def_id),
        ("## 2. 开发定位视图（fix group）", "来源def", source_def_id),
        ("## 2. 开发定位视图（fix group）", "def列表", source_def_id),
        ("## 4. 需求影响状态表", "缺陷id", def_id),
        ("## 5. 追溯矩阵", "缺陷id", def_id),
        ("## 6. 缺陷清单", "缺陷id", def_id),
        ("## 6. 缺陷清单", "来源def", source_def_id),
    ]
    last_error: Exception | None = None
    for section, key_col, key_val in candidates:
        if not key_val:
            continue
        try:
            # §2 用 prefer_columns=["状态"] 定位明细表（概览无状态列，避免读到无状态的概览行）
            prefer = ["状态"] if section.startswith("## 2") else None
            return section, key_col, get_table_row(lines, section, key_col, key_val, prefer_columns=prefer)
        except ValueError as exc:
            last_error = exc
    raise ValueError(f"DEF not found in sqt-dr: {def_id or source_def_id}; last_error={last_error}")


def find_route_key(lines: List[str], sqt_dr_def_id: str) -> Tuple[str, str]:
    for key_col in ("def-id", "缺陷id"):
        try:
            get_table_row(lines, "## 4. 缺陷闭环路由表", key_col, sqt_dr_def_id)
            return "## 4. 缺陷闭环路由表", key_col
        except ValueError:
            pass
        try:
            get_table_row(lines, "## 17. 缺陷闭环路由表", key_col, sqt_dr_def_id)
            return "## 17. 缺陷闭环路由表", key_col
        except ValueError:
            pass
    # 新版 sqt-dr 不再展示缺陷闭环路由表，生命周期更新以 fix group 明细和 ci 回归计划为准。
    raise ValueError(f"route row not found: {sqt_dr_def_id}")


def find_ci_key(lines: List[str], sqt_dr_def_id: str) -> Tuple[str, str]:
    for section in ("## 6. ci 回归计划", "## 6. CI 回归计划", "## 7. ci 回归计划", "## 4. ci 回归计划", "## 5. ci 回归计划", "## 14. ci 回归集更新计划", "## 9. 回归测试追踪"):
        for key_col in ("def-id", "缺陷id"):
            try:
                get_table_row(lines, section, key_col, sqt_dr_def_id)
                return section, key_col
            except ValueError:
                pass
    raise ValueError(f"ci row not found: {sqt_dr_def_id}")


def get_row_value(row: Dict[str, str], *names: str, default: str = "") -> str:
    lowered = {key.lower(): value for key, value in row.items()}
    for name in names:
        for candidate in column_names(name):
            value = row.get(candidate) or lowered.get(candidate.lower())
            if value:
                return value
    return default


# 责任分类中文规范值（唯一权威）
_VALID_RESP_CN = {"测试环境", "待确定", "测试用例", "测试脚本", "编码修复", "UF阻塞"}

# 旧英文 token → 中文规范值（仅用于向后兼容读取历史数据）
_ENG_TO_CN_RESP = {
    "test_env": "测试环境", "environment": "测试环境",
    "uncertain": "待确定",
    "test_case": "测试用例",
    "test_script": "测试脚本",
    "app_code": "编码修复",
    "blocked_by_uf": "UF阻塞",
}


def normalize_responsibility_class(value: str) -> str:
    """归一化责任分类值为中文规范值；兼容旧英文 token。"""
    normalized = (value or "").strip()
    if normalized in _VALID_RESP_CN:
        return normalized
    return _ENG_TO_CN_RESP.get(normalized, _ENG_TO_CN_RESP.get(normalized.lower(), normalized.lower()))


def reclass_display_value(value: str) -> str:
    """把 --reclass 入参归一为合法中文规范值；非法值抛错。"""
    tok = normalize_responsibility_class(value)
    if tok not in _VALID_RESP_CN:
        raise ValueError(f"invalid --reclass value: {value!r} (allowed: "
                         f"{'/'.join(sorted(_VALID_RESP_CN))})")
    return tok


def find_responsibility_for_def(lines: List[str], sqt_dr_def_id: str, source_def_id: str) -> str:
    """Resolve responsibility_class from §2 fix group overview by membership.

    New SQT-DR keeps responsibility_class at fix-group level, while lifecycle
    updates operate on a single DEF row. Use the group def list to decide
    whether closing a DEF should clear requirement-impact stale markers.
    """
    try:
        header_idx, section_end, header, colmap = find_table(lines, "## 2. 开发定位视图（fix group）", "修复组")
    except ValueError:
        return ""
    def_idx = colmap.get("def列表") or colmap.get("DEF列表")
    resp_idx = colmap.get("责任分类") or colmap.get("responsibility_class")
    if def_idx is None or resp_idx is None:
        return ""
    source_key = normalize_def_key(source_def_id)
    sqt_key = normalize_def_key(sqt_dr_def_id)
    for idx in range(header_idx + 2, section_end):
        if not lines[idx].lstrip().startswith("|"):
            continue
        cells = align_md_cells(header, split_md_row(lines[idx]))
        if len(cells) != len(header) or is_placeholder_row(cells):
            continue
        defs_text = cells[def_idx]
        group_defs = {normalize_def_key(part) for part in re.split(r"[,，;；\s]+", defs_text) if part.strip()}
        if source_key in group_defs or sqt_key in group_defs:
            return normalize_responsibility_class(cells[resp_idx])
    return ""


def lifecycle_requirement_impact_update(
    lines: List[str],
    sqt_dr_def_id: str,
    source_def_id: str,
    target_status: str,
    event: str,
    evidence_ref: str,
) -> Dict[str, str]:
    """Return §4 updates for lifecycle events that prove no upstream requirement change is needed."""
    if target_status not in {"verified", "closed"} or event not in {"regression_pass", "close_confirm"}:
        return {}
    resp = find_responsibility_for_def(lines, sqt_dr_def_id, source_def_id)
    if resp not in {"测试脚本", "测试环境", "编码修复"}:
        return {}
    reason = (
        f"生命周期事件 {event} 已完成，DEF 状态={target_status}；"
        f"责任分类={resp}，闭环证据={evidence_ref or '已记录'}。"
        "未触发需求缺失、过期、冲突或验收口径歧义，无需上游需求变更。"
    )
    return {
        "requirement_impact.action": "none",
        "判定理由": reason,
        "upstream_stage": "none",
    }


def count_def_closure(lines: List[str]) -> Tuple[int, int, int]:
    for section, key_col in (("## 2. 开发定位视图（fix group）", "缺陷id"), ("## 6. 追溯矩阵", "缺陷id"), ("## 6. 缺陷清单", "缺陷id")):
        try:
            # §2 用 prefer_columns=["状态"] 定位明细表（概览无状态列；无 prefer 时别名命中概览致"状态 missing"）
            prefer = ["状态"] if section.startswith("## 2") else None
            header_idx, section_end, header, colmap = find_table(lines, section, key_col, prefer_columns=prefer)
            break
        except ValueError:
            continue
    else:
        raise ValueError("sqt-dr defect table not found")
    status_idx = colmap.get("状态")
    if status_idx is None:
        raise ValueError("状态 column missing in sqt-dr defect table")
    total = 0
    closed_or_verified = 0
    for idx in range(header_idx + 2, section_end):
        if not lines[idx].lstrip().startswith("|"):
            continue
        cells = align_md_cells(header, split_md_row(lines[idx]))
        if len(cells) != len(header):
            continue
        total += 1
        if cells[status_idx] in {"verified", "closed"}:
            closed_or_verified += 1
    return total, closed_or_verified, total - closed_or_verified


def replace_kpi_row(lines: List[str], kpi_name: str, current_value: str, status: str, data_source: str) -> bool:
    for idx, line in enumerate(lines):
        if line.startswith(f"| {kpi_name} |"):
            cells = split_md_row(line)
            if len(cells) >= 6:
                cells[2] = current_value
                cells[4] = status
                cells[5] = data_source
            elif len(cells) >= 4:
                cells[1] = current_value
                cells[3] = status
            else:
                return False
            lines[idx] = join_md_row(cells)
            return True
    return False


def ci_required_on_commit(value: str) -> bool:
    normalized = (value or "").strip().lower()
    return normalized in {"required", "true", "yes", "y", "1", "必跑", "需要", "required_on_commit"}


def split_tc_ids(value: str) -> List[str]:
    return [item.strip() for item in re.split(r"[,，;；\n]+", value or "") if item.strip()]


def load_ci_regression_plan_from_sqt_dr(lines: List[str], sqt_dr_path: Path) -> Dict[str, Any]:
    key_column = "缺陷id"
    section_candidates = ["## 6. ci 回归计划", "## 6. CI 回归计划", "## 7. ci 回归计划", "## 4. ci 回归计划", "## 5. ci 回归计划"]
    last_error: Exception | None = None
    for section in section_candidates:
        try:
            header_idx, section_end, header, colmap = find_table(lines, section, key_column)
            break
        except ValueError as exc:
            last_error = exc
    else:
        section = section_candidates[-1]
        key_column = "def-id"
        try:
            header_idx, section_end, header, colmap = find_table(lines, section, key_column)
        except ValueError:
            raise last_error or ValueError(f"sqt-dr ci 回归计划 section not found: {rel_ref(sqt_dr_path)}")

    tc_idx = colmap.get("tc-id") or colmap.get("tc id") or colmap.get("回归用例") or colmap.get("发现用例")
    if tc_idx is None:
        raise ValueError(f"sqt-dr {section} 缺少 tc-id/回归用例列: {rel_ref(sqt_dr_path)}")
    status_idx = colmap.get("ci 状态") or colmap.get("状态")
    required_idx = colmap.get("ci 要求")

    entries: List[Dict[str, Any]] = []
    for idx in range(header_idx + 2, section_end):
        line = lines[idx]
        if not line.lstrip().startswith("|"):
            continue
        cells = align_md_cells(header, split_md_row(line))
        if len(cells) != len(header):
            continue
        defect_id = cells[colmap[key_column]].strip()
        if not defect_id or set(defect_id) <= {"-"}:
            continue
        status = cells[status_idx].strip() if status_idx is not None else "planned"
        required = ci_required_on_commit(cells[required_idx]) if required_idx is not None else True
        for tc_id in split_tc_ids(cells[tc_idx]):
            entries.append({
                "defect_id": defect_id,
                "source_def_id": source_def_from_any(defect_id),
                "tc_id": tc_id,
                "status": status or "planned",
                "required_on_commit": required,
                "source": rel_ref(sqt_dr_path),
            })
    if not entries:
        raise ValueError(f"sqt-dr {section} 无可解析数据行: {rel_ref(sqt_dr_path)}")
    return {
        "schema_version": "markdown-sqt-dr-v1",
        "generated_from": rel_ref(sqt_dr_path),
        "section": section,
        "entries": entries,
        "updated_at": now(),
    }


def load_ci_regression_plan(path: Path) -> Dict[str, Any]:
    lines = read_text(path).splitlines()
    return load_ci_regression_plan_from_sqt_dr(lines, path)


def find_ci_entry(data: Dict[str, Any], def_id: str) -> Tuple[Dict[str, Any] | None, str]:
    source_def = source_def_from_any(def_id)
    for entry in data.get("entries", []):
        if entry.get("source_def_id") == source_def or entry.get("defect_id") == def_id:
            return entry, source_def
    return None, source_def


def load_def_ctx(batch_dir: Path) -> Dict[str, Any]:
    path = batch_dir / "def-ctx.json"
    if not path.exists():
        return {}
    return json.loads(read_text(path))


def find_def_in_ctx(ctx: Dict[str, Any], source_def_id: str | None = None, tc_id: str | None = None) -> List[Dict[str, Any]]:
    items: List[Dict[str, Any]] = []
    for key in ["defects", "failures"]:
        for item in ctx.get(key, []) or []:
            if source_def_id and item.get("def_id") == source_def_id:
                items.append(item)
            elif tc_id and item.get("tc_id") == tc_id:
                items.append(item)
            elif tc_id and tc_id in (item.get("tc_ids") or []):
                items.append(item)
    return items


def summarize_report_dir(batch_dir: Path) -> List[str]:
    evidence: List[str] = []
    if (batch_dir / "def-ctx.json").exists():
        evidence.append(rel_ref(batch_dir / "def-ctx.json"))
    for pattern in ["defect-summary-*.md", "DEFECT-SUMMARY-*.md", "def-*/report.md", "DEF-*/report.md", "def-*.md", "DEF-*.md"]:
        for path in sorted(batch_dir.glob(pattern)):
            evidence.append(rel_ref(path))
    return evidence[:20]


def collect_file_refs(paths: List[str] | None, kind: str) -> Tuple[List[Dict[str, Any]], List[str]]:
    items: List[Dict[str, Any]] = []
    refs: List[str] = []
    for raw in paths or []:
        path = resolve_path(raw)
        item: Dict[str, Any] = {"path": raw, "exists": path.exists(), "kind": kind}
        if path.exists() and path.is_file():
            item["ref"] = rel_ref(path)
            refs.append(item["ref"])
            try:
                text = read_text(path)[:4096]
                item["has_failure_marker"] = bool(re.search(r"FAIL|FAILED|Traceback|Error|ASSERT|断言失败", text, re.I))
                item["has_pass_marker"] = bool(re.search(r"PASS|PASSED|通过|success", text, re.I))
            except UnicodeDecodeError:
                item["binary"] = True
        items.append(item)
    return items, refs


def collect_evidence_dirs(paths: List[str] | None) -> Tuple[List[Dict[str, Any]], List[str]]:
    items: List[Dict[str, Any]] = []
    refs: List[str] = []
    patterns = ["*.md", "*.json", "*.log", "*.txt", "defect-summary-*.md", "DEFECT-SUMMARY-*.md", "def-*/report.md", "DEF-*/report.md"]
    for raw in paths or []:
        root = resolve_path(raw)
        item: Dict[str, Any] = {"path": raw, "exists": root.exists(), "kind": "evidence_dir"}
        if root.exists() and root.is_dir():
            found: List[str] = []
            for pattern in patterns:
                for path in sorted(root.glob(pattern))[:20]:
                    if path.is_file():
                        ref = rel_ref(path)
                        found.append(ref)
                        refs.append(ref)
            item["refs"] = found[:50]
        items.append(item)
    return items, refs[:50]


def collect_retest_evidence(args: argparse.Namespace, source_def_id: str, tc_id: str) -> Dict[str, Any]:
    collected: Dict[str, Any] = {
        "reports": [],
        "matching_failures": [],
        "same_tc_failures": [],
        "evidence_refs": [],
        "logs": [],
        "evidence_files": [],
        "evidence_dirs": [],
        "tc_id": tc_id or "",
        "run_json_target_pass": None,   # LOOP-014: all_target_tc_passed 结果缓存
        "missing_inputs": [],
        "assumed": bool(getattr(args, "assume", False)),
    }
    for report_dir in args.report or []:
        batch_dir = resolve_path(report_dir)
        item: Dict[str, Any] = {"batch_dir": str(batch_dir), "exists": batch_dir.exists()}
        if not batch_dir.exists():
            collected["reports"].append(item)
            collected["missing_inputs"].append(report_dir)
            continue
        ctx = load_def_ctx(batch_dir)
        item["has_def_ctx"] = bool(ctx)
        item["run"] = ctx.get("run", {}) if ctx else {}
        matching = find_def_in_ctx(ctx, source_def_id=source_def_id) if ctx else []
        same_tc = find_def_in_ctx(ctx, tc_id=tc_id) if ctx and tc_id else []
        collected["matching_failures"].extend(matching)
        collected["same_tc_failures"].extend(same_tc)
        collected["evidence_refs"].extend(summarize_report_dir(batch_dir))
        collected["reports"].append(item)

    log_items, log_refs = collect_file_refs(getattr(args, "log", None), "log")
    file_items, file_refs = collect_file_refs(getattr(args, "evidence_file", None), "evidence_file")
    dir_items, dir_refs = collect_evidence_dirs(getattr(args, "evidence_dir", None))
    collected["logs"] = log_items
    collected["evidence_files"] = file_items
    collected["evidence_dirs"] = dir_items
    collected["evidence_refs"].extend(log_refs + file_refs + dir_refs)
    for item in log_items + file_items + dir_items:
        if not item.get("exists"):
            collected["missing_inputs"].append(str(item.get("path")))
    collected["has_real_evidence"] = bool(collected["evidence_refs"])
    return collected


def validate_def_transition(old: str, new: str, event: str) -> None:
    if old not in VALID_DEF_STATUSES:
        raise ValueError(f"invalid current DEF status: {old}")
    if new not in VALID_DEF_STATUSES:
        raise ValueError(f"invalid target DEF status: {new}")
    if event == "backfill_evidence" or old == new:
        return
    if (old, new) not in ALLOWED_DEF_TRANSITIONS:
        raise ValueError(f"illegal DEF status transition: {old} -> {new} for event {event}")
    # open→verified 仅 triage_pass 专属（裸复测探真假）；杜绝 regression_pass 等绕过修复链直判 verified
    if (old, new) == ("open", "verified") and event != "triage_pass":
        raise ValueError(f"transition open -> verified is only legal for triage_pass, not {event}")


def event_target_status(event: str, old: str) -> str:
    if event == "fix_start":
        return "fixing"
    if event == "fix_pass":
        return "fixed"
    if event == "fix_fail":
        return "reopened" if old in {"reopened", "fixed", "verified", "closed"} else "assigned"
    if event == "regression_pass":
        return "verified"
    if event == "triage_pass":
        return "verified"
    if event == "regression_fail":
        return "reopened"
    if event == "close_confirm":
        return "closed"
    if event == "backfill_evidence":
        return old
    raise ValueError(f"unsupported defect event: {event}")


def event_ci_status(event: str, target_def_status: str, current_ci_status: str | None = None) -> str:
    if event == "fix_start":
        return current_ci_status or "planned"
    if event == "fix_pass":
        return "active"
    if event == "fix_fail":
        return "active" if current_ci_status in {"active", "enforced", "verified"} else "planned"
    if event == "regression_pass":
        return "verified"
    if event == "triage_pass":
        return "verified"
    if event == "regression_fail":
        return "reopened"
    if event == "close_confirm":
        return "enforced"
    if event == "backfill_evidence":
        return current_ci_status or "planned"
    return current_ci_status or "planned"


def validate_event_evidence(event: str, args: argparse.Namespace, evidence: Dict[str, Any]) -> None:
    if evidence.get("missing_inputs") and not args.assume:
        raise ValueError("evidence input missing: " + ", ".join(evidence["missing_inputs"][:5]))
    if event == "fix_pass" and not any([args.commit, args.build_result, args.build_log, args.summary, args.assume]):
        raise ValueError("fix_pass requires commit/build-result/build-log/summary or --assume")
    if event == "regression_pass" and not args.assume:
        if not evidence.get("has_real_evidence"):
            raise ValueError("regression_pass requires --report/--log/--evidence-file/--evidence-dir or --assume")
        if evidence.get("matching_failures") or evidence.get("same_tc_failures"):
            raise ValueError("regression_pass evidence still contains matching DEF/TC failures")
    if event == "triage_pass" and not args.assume:
        # 裸复测探真假：与 regression_pass 同强度证据校验（真实 retest 证据 + 无匹配/同 TC 失败），
        # 防把间歇性/偶发 pass 当环境假失败误闭真缺陷（呼应记忆 sif-1wire-reflect-asr-proof）。
        if not evidence.get("has_real_evidence"):
            raise ValueError("triage_pass requires --report/--log/--evidence-file/--evidence-dir or --assume")
        if evidence.get("matching_failures") or evidence.get("same_tc_failures"):
            raise ValueError("triage_pass evidence still contains matching DEF/TC failures")
    if event == "regression_fail" and not args.assume:
        if not (evidence.get("matching_failures") or evidence.get("same_tc_failures") or args.failure_signature or args.summary):
            raise ValueError("regression_fail requires matching failure evidence, --failure-signature, --summary, or --assume")
    if event == "close_confirm" and not args.assume and not evidence.get("has_real_evidence") and not args.summary:
        raise ValueError("close_confirm requires closure evidence/summary or --assume")

    # ── LOOP-014: 实机 retest PASS 通过门槛 ─────────────────────────────────
    # fix_pass/regression_pass/triage_pass/close_confirm 必须带 --run-json 且目标 TC 全 passed。
    # 仅 --assume 可旁路（人工兜底）。防"编译 pass 就 fix_pass"与"单次偶发 PASS 就 close"。
    run_json_pass_events = ("fix_pass", "regression_pass", "triage_pass", "close_confirm")
    if event in run_json_pass_events and not getattr(args, "assume", False):
        run_json = getattr(args, "run_json", None)
        tc_id = evidence.get("tc_id") or ""
        # tc_id 可能是逗号分隔多 TC（DR §2.1 表"回归TC"列）
        tc_ids = [t.strip() for t in str(tc_id).replace("，", ",").split(",") if t.strip()]
        if not run_json:
            raise ValueError(
                f"{event} requires --run-json (LOOP-014 实机 PASS 门槛，或加 --assume 人工兜底)"
            )
        if tc_ids:
            passed, detail = all_target_tc_passed(run_json, tc_ids)
            evidence["run_json_target_pass"] = {"passed": passed, "detail": detail}
            if not passed:
                raise ValueError(
                    f"{event}: 目标 TC 在 run.json 未全 passed (LOOP-014): "
                    f"unmatched={detail.get('unmatched', [])}, matched={detail.get('matched', {})}, "
                    f"error={detail.get('error')}"
                )


def event_result_text(event: str, args: argparse.Namespace, evidence: Dict[str, Any]) -> str:
    basis = "assumed" if getattr(args, "assume", False) else "recorded"
    if event == "fix_start":
        return f"fixing — {args.summary or '修复已开始'}"
    if event == "fix_pass":
        build = args.build_result or "pass"
        return f"{build} — {args.summary or '修复完成'}"
    if event == "fix_fail":
        return f"fail — {args.summary or '修复或编译失败'}"
    if event == "regression_pass":
        return f"pass — {basis} regression pass；evidence={len(evidence.get('evidence_refs', []))} refs"
    if event == "triage_pass":
        return f"pass — {basis} triage 裸复测通过（环境假失败，反分类 test_env，零改码）；evidence={len(evidence.get('evidence_refs', []))} refs"
    if event == "regression_fail":
        return f"fail — {basis} regression fail；matching_failures={len(evidence.get('matching_failures', []))}"
    if event == "close_confirm":
        return f"pass — {basis} closure confirmed；{args.summary or '闭环确认'}"
    if event == "backfill_evidence":
        return f"backfill — {basis} evidence appended；evidence={len(evidence.get('evidence_refs', []))} refs"
    return args.summary or event


def route_for_status(row: Dict[str, str], status: str, event: str) -> Tuple[str, str, str, str, str]:
    resp = normalize_responsibility_class(get_row_value(row, "责任分类", "responsibility_class", default="待确定"))
    if status in {"fixed", "verified", "closed"}:
        if status == "fixed":
            return ("回归验证", "`/yxspec:sqt-auto-test --retest-tc <regression_tcs>`", "修复完成，等待回归验证", "none", "单 TC 回归通过")
        if status == "verified":
            return ("关闭确认", "`/yxspec:sqt-defect-feedback close --def <def-id>`", "回归已通过，等待关闭确认", "none", "closure_evidence 完整，CI regression set=enforced")
        return ("关闭确认", "`更新质量趋势与闭环状态`", "def 已闭环归档", "none", "closure_evidence 完整，CI regression set=enforced")
    if resp == "测试环境":
        return ("环境修复后复测", "`/yxspec:sqt-auto-test --retest-tc <tc-id>`", "责任分类为测试环境问题，需先恢复环境并复测", "env_unavailable", "环境证据闭合且关联 TC 复测通过")
    if resp == "测试用例":
        return ("测试用例评审", "`/yxspec:feedback create --from sqt_defect_feedback --to sqt_case_design --severity major --issue-type contract_gap --title \"<测试用例口径问题>\" --origin-command /yxspec:sqt-defect-feedback --origin-artifact <sqt-dr> --evidence \"<def-id / tc-id>\"`", "责任分类为测试用例问题，需修订 TC 期望/前置条件/验收口径", "test_case_pending", "TC 更新并重新生成/同步测试脚本后复测通过")
    if resp == "测试脚本":
        return ("测试脚本修复", "`/yxspec:sqt-script-gen --mode=sync-tc --fd=<FD>`", "责任分类为测试脚本问题，需修复提取、等待、断言或解析脚本", "test_script_pending", "测试脚本更新后原 DEF 不再复现")
    if resp == "编码修复":
        return ("本地编码修复", "`/app-coding 基于 <sqt-dr>，修复 <def-id>...`", "责任分类为编码问题，进入 app-coding", "none", "修复提交存在，编译通过，关联 TC 回归通过")
    return ("阻断性补证据确认", "`/yxspec:sqt-defect-feedback backfill --def <def-id> --evidence-file <补充证据>`", "责任分类为 待确定，证据不足，禁止直接推给 app-coding", "evidence_missing", "补齐证据并重新分类")


def update_ci_entry_for_event(
    data: Dict[str, Any],
    def_id: str,
    source_def_id: str,
    sqt_dr_def_id: str,
    tc_id: str,
    event: str,
    ci_status: str,
    args: argparse.Namespace,
    evidence: Dict[str, Any],
    timestamp: str,
    sqt_dr_path: Path,
) -> None:
    entry, _ = find_ci_entry(data, def_id)
    if entry is None:
        entry = {
            "defect_id": sqt_dr_def_id,
            "source_def_id": source_def_id,
            "tc_id": tc_id,
            "required_on_commit": True,
            "source": rel_ref(sqt_dr_path),
        }
        data.setdefault("entries", []).append(entry)
    entry["defect_id"] = sqt_dr_def_id
    entry["source_def_id"] = source_def_id
    entry["tc_id"] = tc_id
    entry["status"] = ci_status
    data["updated_at"] = timestamp


def append_defect_task_row(def_id: str, event: str, target_status: str, ci_status: str, timestamp: str, dry_run: bool) -> None:
    # v5 迁移改造：任务台账文件按 v5 运行态分区落 project/traceability/（gitignored 过程留痕；
    # 旧仓 project/tasks/ 不迁——任务文件归 master 台账，此文件仅脚本机械追加的审计行）。
    task_path = (repo_root_from_cwd() / "project" / "runtime" / "sqt-defect-feedback"
                 / "task_sqt_defect_feedback.md")
    header = (
        "# task_sqt_defect_feedback\n\n"
        "| id | name | type | module | action | verify | done | started_at | finished_at | duration |\n"
        "|----|------|------|--------|--------|--------|------|------------|-------------|----------|\n"
    )
    # P0-2：read-改-write 临界区全程持 flock。多域 worker 并发 update 若不持锁：
    # ① seq 从各自读快照算 → 撞重复行号；② new_text 整段覆盖 → 丢对方任务行。
    # 锁内重读 → 保证 seq 与 text 都是最新快照，行号单调、行不丢。
    with _FileLock(Path(str(task_path) + ".lock")):
        text = read_text(task_path) if task_path.exists() else header
        if text.startswith("# task_sqt_defect_feedback") and "## 元数据" not in text:
            text = text.replace(
                "# task_sqt_defect_feedback\n\n",
                "# task_sqt_defect_feedback\n\n## 元数据\n\n| key | value |\n|-----|-------|\n| stage_status | completed_with_warnings |\n\n## 任务清单\n\n",
                1,
            )
        seq = len(re.findall(r"\| SQT-DF-DEFECT-\d+ \|", text)) + 1
        row = (
            f"| SQT-DF-DEFECT-{seq:03d} | DEF状态同步 | analyse | sqt_defect_feedback | "
            f"/yxspec:sqt-defect-feedback {event} {def_id} | sqt-dr 状态={target_status}，CI状态={ci_status} | "
            f"true | {timestamp} | {timestamp} | 0s |"
        )
        new_text = text.rstrip() + "\n" + row + "\n"
        if not dry_run:
            write_text(task_path, new_text)


def issue_type_for_feedback(requirement_action: str, target_root_cause: str, trace_status: str, upstream_stage: str) -> str:
    if target_root_cause == "需求/协议歧义":
        return "ambiguous"
    if trace_status in {"partial", "missing"}:
        return "trace_gap"
    if requirement_action == "stale":
        return "stale_input"
    if upstream_stage == "sqt_case_design":
        return "contract_gap"
    return "other"


_STAGE_CMD_OVERRIDES = {
    "sys_elicitation": "/yxspec:prd-analysis",  # PRD 生成流程名与 stage token 不同形
}


def _stage_command(stage: str) -> str:
    """stage token → 现行 slash 直调命令名（v5 冒号形式；下划线转连字符会得到不存在的入口，故留覆盖表）。"""
    if stage in _STAGE_CMD_OVERRIDES:
        return _STAGE_CMD_OVERRIDES[stage]
    return "/yxspec:" + stage.replace("_", "-")


def collect_upstream_feedback_candidates(lines: List[str], sqt_dr_path: Path) -> List[str]:
    rel_sqt_dr = rel_ref(sqt_dr_path)
    trace_by_def: Dict[str, Dict[str, str]] = {}
    try:
        header_idx, section_end, header, _colmap = find_table(lines, "## 5. 追溯矩阵", "缺陷id")
        for idx in range(header_idx + 2, section_end):
            if not lines[idx].lstrip().startswith("|"):
                continue
            cells = align_md_cells(header, split_md_row(lines[idx]))
            if len(cells) != len(header) or is_placeholder_row(cells):
                continue
            row = {header[pos]: cells[pos] for pos in range(len(header))}
            defect_id = get_row_value(row, "缺陷id", "def-id")
            if defect_id:
                trace_by_def[defect_id] = row
    except ValueError:
        trace_by_def = {}

    app_code_def_ids: set[str] = set()
    try:
        header_idx, section_end, header, _colmap = find_table(lines, "## 2. 开发定位视图（fix group）", "缺陷id", prefer_columns=["状态"])
        for idx in range(header_idx + 2, section_end):
            if not lines[idx].lstrip().startswith("|"):
                continue
            cells = align_md_cells(header, split_md_row(lines[idx]))
            if len(cells) != len(header) or is_placeholder_row(cells):
                continue
            row = {header[pos]: cells[pos] for pos in range(len(header))}
            defect_id = get_row_value(row, "缺陷id", "def-id")
            next_action = get_row_value(row, "下一步", default="")
            if defect_id and next_action == "本地编码修复":
                app_code_def_ids.add(defect_id)
    except ValueError:
        app_code_def_ids = set()

    candidates: List[str] = []
    seen: set[str] = set()
    try:
        header_idx, section_end, header, _colmap = find_table(lines, "## 4. 需求影响状态表", "缺陷id")
        for idx in range(header_idx + 2, section_end):
            if not lines[idx].lstrip().startswith("|"):
                continue
            cells = align_md_cells(header, split_md_row(lines[idx]))
            if len(cells) != len(header) or is_placeholder_row(cells):
                continue
            row = {header[pos]: cells[pos] for pos in range(len(header))}
            defect_id = get_row_value(row, "缺陷id", "def-id")
            tc_id = get_row_value(row, "tc-id", "tc id", default="TC-TBD")
            requirement_action = get_row_value(row, "requirement_impact.action", "需求影响状态", default="none").strip()
            upstream_stage = get_row_value(row, "upstream_stage", default="none").strip()
            target_root_cause = get_row_value(row, "target_root_cause", default="").strip()
            trace_row = trace_by_def.get(defect_id, {})
            trace_status = get_row_value(trace_row, "trace_status", default="").strip()
            trace_gap_reason = get_row_value(trace_row, "trace_gap_reason", default="")
            if not defect_id or defect_id in app_code_def_ids:
                continue
            if not (
                requirement_action in {"stale", "review_required"}
                or target_root_cause == "需求/协议歧义"
                or trace_status in {"partial", "missing"}
                or upstream_stage not in {"", "none", "n/a", "N/A"}
            ):
                continue
            to_stage = upstream_stage if upstream_stage not in {"", "none", "n/a", "N/A"} else "swe_analysis"
            issue_type = issue_type_for_feedback(requirement_action, target_root_cause, trace_status, to_stage)
            title = f"{defect_id} {tc_id} 需求/追溯反馈"
            evidence = f"def={defect_id}; tc={tc_id}; requirement_impact={requirement_action}; target_root_cause={target_root_cause}; trace_status={trace_status}; trace_gap_reason={trace_gap_reason or 'N/A'}"
            command = (
                f"/yxspec:feedback create --from sqt_defect_feedback --to {to_stage} --severity major "
                f"--issue-type {issue_type} --title \"{title}\" --origin-command /yxspec:sqt-defect-feedback "
                f"--origin-artifact {rel_sqt_dr} --evidence \"{evidence}\""
            )
            payload = {
                "title": title,
                "severity": "major",
                "issue_type": issue_type,
                "root_cause_layer": "artifact",
                "origin": {
                    "stage": "sqt_defect_feedback",
                    "command": "/yxspec:sqt-defect-feedback",
                    "artifact": rel_sqt_dr,
                    "anchors": [f"§4 requirement_impact {defect_id}", "§8.1 上游反馈候选命令"],
                    "evidence_summary": evidence,
                },
                "upstream": {
                    "stage": to_stage,
                    "command": _stage_command(to_stage),
                    "artifacts": [],
                    "item_ids": [],
                    "tooling_targets": [],
                },
                "downstream": {
                    "blocked_stages": ["sqt_defect_feedback"],
                    "blocked_artifacts": [rel_sqt_dr],
                    "validation_command": "/yxspec:sqt-defect-feedback update/close + /yxspec:sqt-auto-test",
                },
                "covered_defs": [defect_id],
                "covered_tcs": [tc_id],
                "why_not_local_fix": "该问题涉及需求/协议/测试口径或追溯权威来源，本阶段只能登记候选，不能绕过上游产物直接修正。",
            }
            payload_text = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
            if command not in seen:
                seen.add(command)
                candidates.append(f"- `{defect_id}`: `{command}`；完成条件：上游口径确认后更新相关 DEF 的 requirement_impact / trace_status 并回归 {tc_id}。feedback_candidate: `{payload_text}`")
    except ValueError:
        return []
    return candidates


def rebuild_next_step_section(lines: List[str], sqt_dr_path: Path) -> List[str]:
    """Refresh sqt-dr §8 as the single dev/test next-step entry."""
    section_title = "## 8. 下一步推荐修复命令"
    start = -1
    for idx, line in enumerate(lines):
        if line.strip() == section_title:
            start = idx
            break
    if start >= 0:
        end = find_section_end(lines, start)
        lines = lines[:start] + lines[end:]

    app_rows: List[Dict[str, str]] = []
    try:
        header_idx, section_end, header, colmap = find_table(lines, "## 2. 开发定位视图（fix group）", "修复组")
        for idx in range(header_idx + 2, section_end):
            if not lines[idx].lstrip().startswith("|"):
                continue
            cells = align_md_cells(header, split_md_row(lines[idx]))
            if len(cells) != len(header) or is_placeholder_row(cells):
                continue
            row = {header[pos]: cells[pos] for pos in range(len(header))}
            resp = normalize_responsibility_class(get_row_value(row, "责任分类", "responsibility_class"))
            if resp == "编码修复":
                app_rows.append(row)
    except ValueError:
        app_rows = []

    rel_sqt_dr = rel_ref(sqt_dr_path)
    upstream_candidates = collect_upstream_feedback_candidates(lines, sqt_dr_path)
    section: List[str] = [
        section_title,
        "",
        "### 8.1 上游反馈候选命令",
        "",
    ]
    if upstream_candidates:
        section.extend(upstream_candidates)
    else:
        section.append("- 无")

    section.extend([
        "",
        "### 8.2 app-coding 推荐入口",
        "",
        "执行约束：app-coding 必须按本节 def-id 列表逐项读取 §2 明细表中 def 报告路径列指向的 `report.md`，并结合同目录 `def-ctx.json`、`api_calls.jsonl`、`assertions.json`、设备日志自行提取单 DEF 的 cmd_hex/msg_type/字段/报文细节；SQT-DR 不重复展开单 DEF 证据字段。",
        "",
    ])
    if app_rows:
        for row in app_rows:
            group = get_row_value(row, "修复组", default="fix-grp-tbd")
            defs = get_row_value(row, "def列表", default="def-tbd")
            failure = get_row_value(row, "失败模式", default="tbd — 待缺陷分析阶段细化")
            chain = get_row_value(row, "建议定位链路", default="tbd — 待缺陷分析阶段细化")
            handling = get_row_value(row, "推荐处理", default="检查协议解析、业务逻辑、缓存刷新和上报组包链路")
            done = get_row_value(row, "完成条件", default="同组 DEF 对应 TC 全部复测通过，ci 回归集状态更新为 active/verified")
            section.append(
                f"- `{group}`: `/app-coding 基于 {rel_sqt_dr}，优先修复 {group}（{defs}）。"
                f"失败模式：{failure}。建议定位链路：{chain}。处理要求：{handling}。"
                f"完成条件：{done}。`"
            )
    else:
        section.append("- 无 app_code fix group；若后续复测证明为设备侧实现问题，先更新责任分类后再生成 app-coding 推荐。")

    section.extend([
        "",
        "### 8.3 缺陷生命周期状态更新命令",
        "",
        "开发完成 app-coding 修复后，按 def 或 fix group 更新缺陷生命周期状态：",
        "",
        f"- 修复开始：`/yxspec:sqt-defect-feedback update --def <def-id> --event fix_start --sqt-dr {rel_sqt_dr} --summary \"开始修复 <fix-grp-id>\"`",
        f"- 修复完成：`/yxspec:sqt-defect-feedback update --def <def-id> --event fix_pass --sqt-dr {rel_sqt_dr} --commit <commit-id> --build-result pass --build-log <build-log> --summary \"<fix-grp-id> 修复完成\"`",
        f"- 修复失败：`/yxspec:sqt-defect-feedback update --def <def-id> --event fix_fail --sqt-dr {rel_sqt_dr} --build-result fail --build-log <build-log> --summary \"修复失败原因\"`",
        f"- 补证据：`/yxspec:sqt-defect-feedback backfill --def <def-id> --sqt-dr {rel_sqt_dr} --evidence-file <补充证据>`",
        "",
        "### 8.4 测试复测与关闭命令",
        "",
        "测试人员读取本章最新状态后执行**原子复测**（仅复测受影响 TC，不整跑 feature）：",
        "",
    ])
    # 8.4 回归命令：按 app_code fix group 逐组生成 --retest-tc（取该组「回归TC」列的 TC-ID）
    retest_lines: List[str] = []
    for row in app_rows:
        group = get_row_value(row, "修复组", default="fix-grp-tbd")
        tcs_raw = get_row_value(row, "回归tc", "回归TC", "回归用例", "tc-id", default="")
        tcs = ",".join(split_tc_ids(tcs_raw)) if tcs_raw else "<regression_tcs>"
        retest_lines.append(
            f"- `{group}` 修复状态为 `fixed` 且 ci 状态为 `active`："
            f"`/yxspec:sqt-auto-test --retest-tc {tcs}`"
        )
    if not retest_lines:
        retest_lines.append("- 修复状态为 `fixed` 且 ci 状态为 `active`：`/yxspec:sqt-auto-test --retest-tc <regression_tcs>`")
    section.extend(retest_lines)
    section.extend([
        f"- 回归通过：`/yxspec:sqt-defect-feedback update --def <def-id> --event regression_pass --sqt-dr {rel_sqt_dr} --report <retest-batch-dir> --summary \"回归通过\"`",
        f"- 回归失败：`/yxspec:sqt-defect-feedback update --def <def-id> --event regression_fail --sqt-dr {rel_sqt_dr} --report <retest-batch-dir> --failure-signature \"<失败签名>\" --summary \"回归失败\"`",
        f"- 关闭确认：`/yxspec:sqt-defect-feedback close --def <def-id> --sqt-dr {rel_sqt_dr} --evidence-file <关闭确认记录> --summary \"缺陷关闭\"`",
        "",
        "### 8.5 闭环执行顺序",
        "",
        "1. 若 `8.1 上游反馈候选命令` 存在候选，负责人先执行对应 `/yxspec:feedback create`，明确上游需求/接口/用例口径后再闭环相关 DEF。",
        "2. 开发按 `8.2 app-coding 推荐入口` 执行对应 fix-grp 修复。",
        "3. 开发验证编译和基础证据后，按 `8.3` 将 def 状态更新为 `fixed`，同步刷新本章下一步推荐。",
        "4. 测试读取最新 sqt-dr；若 def 已 fixed / ci active，按 `8.4` 执行 `/yxspec:sqt-auto-test --retest-tc <该组回归TC>` 原子复测回归。",
        "5. 测试回归通过后更新为 `verified`，项目负责人确认后执行 close，ci 状态进入 `enforced`。",
        "6. 若回归失败，状态更新为 `reopened`，回到 `8.2` 重新派发修复。",
    ])
    return lines + ([""] if lines and lines[-1].strip() else []) + section


def validate_sqt_dr_structure(lines: List[str], sqt_dr_path: Path) -> List[str]:
    errors: List[str] = []
    required_sections = [
        "## 1. 批次概览",
        "## 2. 开发定位视图（fix group）",
        "## 3. 缺陷密度分析",
        "## 4. 需求影响状态表",
        "## 5. 追溯矩阵",
        "## 6. ci 回归计划",
        "## 7. kpi 汇总",
        "## 8. 下一步推荐修复命令",
    ]
    line_set = {line.strip() for line in lines}
    for section in required_sections:
        if section not in line_set:
            errors.append(f"missing section: {section}")
    for subsection in [
        "### 8.1 上游反馈候选命令",
        "### 8.2 app-coding 推荐入口",
        "### 8.3 缺陷生命周期状态更新命令",
        "### 8.4 测试复测与关闭命令",
        "### 8.5 闭环执行顺序",
    ]:
        if subsection not in line_set:
            errors.append(f"missing subsection: {subsection}")

    try:
        header_idx, section_end, header, colmap = find_table(lines, "## 2. 开发定位视图（fix group）", "修复组")
        section_end = table_body_end(lines, header_idx, section_end)
        expected = ["修复组", "def列表", "责任分类", "缺陷优先级", "失败模式", "建议定位链路", "推荐处理", "回归TC", "完成条件"]
        missing = [column for column in expected if column not in colmap]
        if missing:
            errors.append("fix group overview missing columns: " + ", ".join(missing))
        for idx in range(header_idx + 2, section_end):
            if not lines[idx].lstrip().startswith("|"):
                continue
            cells = align_md_cells(header, split_md_row(lines[idx]))
            if len(cells) != len(header) or is_placeholder_row(cells):
                continue
            row = {header[pos]: cells[pos] for pos in range(len(header))}
            resp_raw = get_row_value(row, "责任分类")
            resp = normalize_responsibility_class(resp_raw)
            if resp not in _VALID_RESP_CN:
                errors.append(f"invalid responsibility_class: {resp_raw}")
    except ValueError as exc:
        errors.append(str(exc))

    try:
        header_idx, section_end, header, colmap = find_table(lines, "## 2. 开发定位视图（fix group）", "缺陷id", prefer_columns=["状态"])
        section_end = table_body_end(lines, header_idx, section_end)
        expected = ["def列表", "tc-id", "缺陷id", "缺陷优先级", "严重度", "状态", "现象摘要", "target_root_cause", "def报告位置", "下一步", "闭环证据"]
        missing = [column for column in expected if column not in colmap]
        if missing:
            errors.append("fix group detail missing columns: " + ", ".join(missing))
        status_idx = colmap.get("状态")
        root_idx = colmap.get("target_root_cause")
        next_idx = colmap.get("下一步")
        for idx in range(header_idx + 2, section_end):
            if not lines[idx].lstrip().startswith("|"):
                continue
            cells = align_md_cells(header, split_md_row(lines[idx]))
            if len(cells) != len(header) or is_placeholder_row(cells):
                continue
            if status_idx is not None and cells[status_idx] not in VALID_DEF_STATUSES:
                errors.append(f"invalid DEF status: {cells[status_idx]}")
            if root_idx is not None and cells[root_idx] not in {"协议/字段问题", "业务逻辑问题", "测试环境问题", "需求/协议歧义"}:
                errors.append(f"invalid target_root_cause: {cells[root_idx]}")
            if next_idx is not None and cells[next_idx] in {"本地编码修复", "环境修复后复测", "测试脚本修复", "测试用例评审", "阻断性补证据确认", "回归验证", "关闭确认"}:
                pass  # valid Chinese next_action
    except ValueError as exc:
        errors.append(str(exc))

    try:
        header_idx, section_end, header, colmap = find_table(lines, "## 4. 需求影响状态表", "缺陷id")
        section_end = table_body_end(lines, header_idx, section_end)
        action_idx = colmap.get("requirement_impact.action")
        upstream_idx = colmap.get("upstream_stage")
        root_idx = colmap.get("target_root_cause")
        if action_idx is None:
            errors.append("requirement impact table missing requirement_impact.action")
        for idx in range(header_idx + 2, section_end):
            if not lines[idx].lstrip().startswith("|"):
                continue
            cells = align_md_cells(header, split_md_row(lines[idx]))
            if len(cells) != len(header) or is_placeholder_row(cells):
                continue
            if action_idx is not None and cells[action_idx] not in {"none", "stale", "review_required"}:
                errors.append(f"invalid requirement_impact.action: {cells[action_idx]}")
            if root_idx is not None and cells[root_idx] not in {"协议/字段问题", "业务逻辑问题", "测试环境问题", "需求/协议歧义"}:
                errors.append(f"invalid §4 target_root_cause: {cells[root_idx]}")
            if upstream_idx is not None and cells[upstream_idx] == "":
                errors.append("upstream_stage must be none or a stage name, not empty")
    except ValueError as exc:
        errors.append(str(exc))

    try:
        find_table(lines, "## 5. 追溯矩阵", "trace_status")
    except ValueError as exc:
        errors.append(str(exc))
    try:
        find_table(lines, "## 6. ci 回归计划", "ci 状态")
    except ValueError as exc:
        errors.append(str(exc))
    for kpi in ["def追溯链完整率", "四类根因分类覆盖率", "责任分类覆盖率", "需求影响标记率", "缺陷闭环率", "ci回归沉淀率"]:
        if not any(line.startswith(f"| {kpi} |") for line in lines):
            errors.append(f"missing KPI row: {kpi}")

    upstream_candidates = collect_upstream_feedback_candidates(lines, sqt_dr_path)
    section_text = "\n".join(lines)
    if "### 8.2 app-coding 推荐入口" in section_text:
        app_start = section_text.find("### 8.2 app-coding 推荐入口")
        app_end = section_text.find("### 8.3 缺陷生命周期状态更新命令", app_start)
        app_section = section_text[app_start: app_end if app_end >= 0 else len(section_text)]
        if "def报告位置" in app_section or "DEF报告位置" in app_section:
            errors.append("§8.2 must not repeat def报告位置; keep report paths only in §2 fix group detail")
    if upstream_candidates and "### 8.1 上游反馈候选命令" in section_text:
        section_start = section_text.find("### 8.1 上游反馈候选命令")
        section_end = section_text.find("### 8.2 app-coding 推荐入口", section_start)
        upstream_section = section_text[section_start: section_end if section_end >= 0 else len(section_text)]
        if "/yxspec:feedback create" not in upstream_section:
            errors.append("§8.1 missing /yxspec:feedback create candidate despite upstream trigger")
    return errors


def cmd_validate_sqt_dr(args: argparse.Namespace) -> int:
    sqt_dr_path = resolve_path(args.sqt_dr, default_sqt_dr_path() if not args.sqt_dr else None)
    lines = read_text(sqt_dr_path).splitlines()
    errors = validate_sqt_dr_structure(lines, sqt_dr_path)
    if errors:
        print("FAIL validate sqt-dr")
        print(json.dumps({"sqt_dr": rel_ref(sqt_dr_path), "errors": errors}, ensure_ascii=False, indent=2))
        return 1
    print(f"OK validate sqt-dr: {rel_ref(sqt_dr_path)}")
    return 0


def cmd_lifecycle(args: argparse.Namespace) -> int:
    action = args.command
    sqt_dr_path = resolve_path(args.sqt_dr, default_sqt_dr_path() if not args.sqt_dr else None)
    lines = read_text(sqt_dr_path).splitlines()
    ci_data = load_ci_regression_plan_from_sqt_dr(lines, sqt_dr_path)
    input_def_id = args.def_id
    ci_entry, source_def_id = find_ci_entry(ci_data, input_def_id)
    sqt_dr_def_id = input_def_id if input_def_id.lower().startswith("sqt-dr-") else ""
    if not sqt_dr_def_id and ci_entry and ci_entry.get("defect_id"):
        sqt_dr_def_id = str(ci_entry["defect_id"])
    row_section, row_key_col, row = find_def_row(lines, sqt_dr_def_id, source_def_id)
    sqt_dr_def_id = get_row_value(row, "缺陷id", "def-id", default=sqt_dr_def_id)
    if not sqt_dr_def_id:
        raise ValueError(f"DEF ID missing in sqt-dr row: {input_def_id}")

    source_def_id = get_row_value(row, "来源def", default=source_def_id)
    tc_id = args.tc_id or (ci_entry or {}).get("tc_id") or get_row_value(row, "发现用例", "tc-id", "tc id", "回归用例")
    old_status = row.get("状态", "")

    if action == "status":
        out = {
            "source_def_id": source_def_id,
            "defect_id": sqt_dr_def_id,
            "tc_id": tc_id,
            "status": old_status,
            "ci_entry": ci_entry,
            "sqt_dr": rel_ref(sqt_dr_path),
            "ci_regression_plan": f"{rel_ref(sqt_dr_path)} §6 ci 回归计划",
        }
        print(json.dumps(out, ensure_ascii=False, indent=2))
        return 0

    event = "close_confirm" if action == "close" else ("backfill_evidence" if action == "backfill" else args.event)
    if event not in VALID_DEF_EVENTS:
        raise ValueError(f"unsupported defect event: {event}")
    evidence = collect_retest_evidence(args, source_def_id, tc_id or "")
    validate_event_evidence(event, args, evidence)
    target_status = event_target_status(event, old_status)
    validate_def_transition(old_status, target_status, event)
    ci_status = event_ci_status(event, target_status, (ci_entry or {}).get("status"))
    if ci_status not in VALID_CI_STATUSES:
        raise ValueError(f"invalid CI status: {ci_status}")

    timestamp = now()
    result_text = event_result_text(event, args, evidence)
    summary_parts = []
    if args.assume:
        summary_parts.append("assumed evidence")
    if args.summary:
        summary_parts.append(args.summary)
    if args.commit:
        summary_parts.append(f"commit: {args.commit}")
    if args.build_result:
        summary_parts.append(f"build: {args.build_result}")
    if args.build_log:
        summary_parts.append(f"build_log: {args.build_log}")
    if args.failure_signature:
        summary_parts.append(f"failure_signature: {args.failure_signature}")
    if evidence.get("evidence_refs"):
        summary_parts.append("evidence: " + ", ".join(evidence.get("evidence_refs", [])[:5]))
    basis = "；".join(summary_parts) or result_text
    closure = row.get("闭环证据", "")
    closure_suffix = f"；{event}@{timestamp}: {basis}"
    # 反分类（O3/#9）：显式 --reclass 优先；triage_pass 默认反分类 测试环境（仍可被 --reclass 覆盖）。
    reclass_display = None
    if getattr(args, "reclass", None):
        reclass_display = reclass_display_value(args.reclass)
    elif event == "triage_pass":
        reclass_display = "测试环境"
    if reclass_display:
        old_resp = get_row_value(row, "责任分类", "responsibility_class", default="")
        if normalize_responsibility_class(old_resp) != normalize_responsibility_class(reclass_display):
            closure_suffix += f"；reclass@{timestamp}: {old_resp or '?'} → {reclass_display}（实证反分类）"
    next_action_value, command, reason, blocked_by, done_condition = route_for_status(row, target_status, event)

    # §2 写回用 prefer_columns=["状态"] 定位明细表（与 find_def_row 读一致，避免写到无状态列的概览）
    row_prefer = ["状态"] if row_section.startswith("## 2") else None
    if action != "backfill":
        row_updates = {
            "验证结果": result_text,
            "状态": target_status,
            "闭环证据": (closure + closure_suffix) if closure else closure_suffix.lstrip("；"),
        }
        if reclass_display:
            # 反分类写中文显示值（满足 validate 对 责任分类 列的中文约束）；吃掉 #8 半条 + 折叠 #9 逐 DEF 反分类。
            row_updates["责任分类"] = reclass_display
        update_table_row_existing(
            lines,
            row_section,
            row_key_col,
            sqt_dr_def_id if row_key_col in {"缺陷id", "def-id"} else source_def_id,
            row_updates,
            prefer_columns=row_prefer,
        )
        if event in {"fix_pass", "fix_fail"}:
            update_table_row_existing(lines, row_section, row_key_col, sqt_dr_def_id if row_key_col in {"缺陷id", "def-id"} else source_def_id, {"修复日期": timestamp}, prefer_columns=row_prefer)
    else:
        backfill_updates = {"闭环证据": (closure + closure_suffix) if closure else closure_suffix.lstrip("；")}
        if reclass_display:
            backfill_updates["责任分类"] = reclass_display  # backfill 也支持纯反分类（不改状态）
        update_table_row_existing(
            lines,
            row_section,
            row_key_col,
            sqt_dr_def_id if row_key_col in {"缺陷id", "def-id"} else source_def_id,
            backfill_updates,
            prefer_columns=row_prefer,
        )

    evidence_path = ", ".join(evidence.get("evidence_refs", [])[:3]) or basis
    if tc_id:
        regression_result = "pass" if event in {"triage_pass", "regression_pass", "close_confirm"} else ("fail" if event == "regression_fail" else result_text)
        try:
            ci_section, ci_key = find_ci_key(lines, sqt_dr_def_id)
            update_table_row_existing(
                lines,
                ci_section,
                ci_key,
                sqt_dr_def_id,
                {"回归结果": regression_result, "验证日期": timestamp, "证据路径": evidence_path, "ci 状态": ci_status, "状态": ci_status, "证据状态": evidence_path},
            )
        except ValueError:
            pass
    impact_updates = lifecycle_requirement_impact_update(lines, sqt_dr_def_id, source_def_id, target_status, event, evidence_path)
    if impact_updates:
        update_table_row_existing(lines, "## 4. 需求影响状态表", "缺陷id", sqt_dr_def_id, impact_updates)
    try:
        route_section, route_key = find_route_key(lines, sqt_dr_def_id)
        update_table_row_existing(
            lines,
            route_section,
            route_key,
            sqt_dr_def_id,
            {
                "next_action": next_action_value,
                "recommended_command": command,
                "routing_reason": reason,
                "blocked_by": blocked_by,
                "done_condition": done_condition,
            },
        )
    except ValueError:
        pass

    total, closed_or_verified, _ = count_def_closure(lines)
    closed_rate = f"{closed_or_verified / total * 100:.1f}% ({closed_or_verified}/{total})" if total else "N/A"
    replace_kpi_row(lines, "缺陷闭环率", closed_rate, "pass" if total and closed_or_verified == total else "fail", "§6；由 /yxspec:sqt-defect-feedback 更新")
    verified_entries = [e for e in ci_data.get("entries", []) if e.get("status") in {"verified", "enforced"}]
    enforced_entries = [e for e in ci_data.get("entries", []) if e.get("status") == "enforced"]
    if verified_entries:
        ci_rate = f"{len(enforced_entries) / len(verified_entries) * 100:.1f}% ({len(enforced_entries)}/{len(verified_entries)})"
        ci_rate_status = "pass" if len(enforced_entries) == len(verified_entries) else "fail"
    else:
        ci_rate = "N/A"
        ci_rate_status = "N/A"
    replace_kpi_row(lines, "ci回归沉淀率", ci_rate, ci_rate_status, "§6 ci 回归计划；由 /yxspec:sqt-defect-feedback 更新")

    lines = rebuild_next_step_section(lines, sqt_dr_path)
    update_ci_entry_for_event(ci_data, input_def_id, source_def_id, sqt_dr_def_id, tc_id or "", event, ci_status, args, evidence, timestamp, sqt_dr_path)

    if args.dry_run:
        print(json.dumps({
            "dry_run": True,
            "source_def_id": source_def_id,
            "defect_id": sqt_dr_def_id,
            "tc_id": tc_id,
            "event": event,
            "old_status": old_status,
            "target_status": target_status,
            "ci_status": ci_status,
            "evidence": evidence,
        }, ensure_ascii=False, indent=2))
        return 0

    write_text(sqt_dr_path, "\n".join(lines) + "\n")
    append_defect_task_row(sqt_dr_def_id, event, target_status, ci_status, timestamp, False)
    # Auto-sync index if the target DR lives inside a per-domain subdirectory
    _auto_sync_index_for_dr(sqt_dr_path, dry_run=False)
    print(f"OK {sqt_dr_def_id}: {old_status} -> {target_status}; ci={ci_status}")
    return 0


def _auto_sync_index_for_dr(sqt_dr_path: Path, dry_run: bool = False) -> int:
    """If the SQT-DR is a per-domain file (inside {imei}_{ts}/), find and update its index."""
    parent = sqt_dr_path.parent
    grandparent = parent.parent
    # Per-domain DRs live in project/specs/sqt-dr/{imei}_{ts}/sqt-dr-*.md
    # Index is at project/specs/sqt-dr/sqt-dr-index-*.md
    if grandparent.name != "sqt-dr":
        return 0
    index_path = default_sqt_dr_index_path()
    if index_path is None:
        return 0
    return sync_index_from_domain_drs(index_path, dry_run=dry_run)


def cmd_sync_index(args: argparse.Namespace) -> int:
    idx_path = resolve_path(args.sqt_dr, default_sqt_dr_index_path() if not args.sqt_dr else None)
    if idx_path is None:
        raise SystemExit("no sqt-dr index found")
    return sync_index_from_domain_drs(idx_path, dry_run=args.dry_run)


def add_common(child: argparse.ArgumentParser) -> None:
    child.add_argument("--def", dest="def_id", required=True, help="Source def-id or sqt-dr def-id")
    child.add_argument("--sqt-dr", help="sqt-dr path; defaults to newest project/specs/sqt-dr/sqt-dr-*.md")
    child.add_argument("--ci-regression-set", help="Deprecated; CI regression plan is read from sqt-dr §6 ci 回归计划")
    child.add_argument("--tc-id", help="Override regression tc id")
    child.add_argument("--report", action="append", help="Retest defect-report batch dir; repeat for multiple batches")
    child.add_argument("--log", action="append", help="Log evidence path; repeat for multiple logs")
    child.add_argument("--evidence-file", action="append", help="Evidence file path; repeat for multiple files")
    child.add_argument("--evidence-dir", action="append", help="Evidence directory; bounded shallow scan")
    child.add_argument("--failure-signature", help="Failure signature override for evidence matching")
    child.add_argument("--commit", help="Fix commit ID")
    child.add_argument("--build-result", choices=["pass", "fail", "assumed_pass"], help="Build result for fix evidence")
    child.add_argument("--build-log", help="Build log path or assumed marker")
    child.add_argument("--summary", default="", help="Evidence summary")
    child.add_argument("--assume", action="store_true", help="Mark evidence as assumed rather than real")
    child.add_argument("--run-json", dest="run_json", default=None,
                       help="LOOP-014: 最近一次实机 retest 的 run.json 路径；fix_pass/regression_pass/"
                            "triage_pass/close_confirm 强校验目标 TC 全 passed（除非 --assume）")
    child.add_argument("--retest-stability", dest="retest_stability", type=int, default=2,
                       help="LOOP-014: triage_pass 要求连续 PASS 次数（默认 2，防设备偶发 PASS）")
    child.add_argument("--reclass", default=None,
                       help="反分类责任分类（O3/#9）：写中文显示值 测试环境/测试用例/测试脚本/编码修复/待确定，"
                            "或英文 token（环内归一为中文显示）。triage/复测揭示真实类别后逐 DEF 重订，带审计行。")
    child.add_argument("--dry-run", action="store_true", help="Print planned update without writing files")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Synchronize sqt-dr DEF status and CI regression evidence")
    sub = parser.add_subparsers(dest="command", required=True)

    child = sub.add_parser("status", help="Show one DEF lifecycle state")
    add_common(child)
    child.set_defaults(func=cmd_lifecycle)

    child = sub.add_parser("update", help="Apply one DEF lifecycle event")
    add_common(child)
    child.add_argument("--event", choices=sorted(VALID_DEF_EVENTS - {"backfill_evidence"}), required=True)
    child.set_defaults(func=cmd_lifecycle)

    child = sub.add_parser("close", help="Apply close_confirm event")
    add_common(child)
    child.set_defaults(func=cmd_lifecycle)

    child = sub.add_parser("backfill", help="Append real evidence without changing current DEF status")
    add_common(child)
    child.set_defaults(func=cmd_lifecycle)

    child = sub.add_parser("validate", help="Validate sqt-dr structure and controlled fields")
    child.add_argument("--sqt-dr", help="sqt-dr path; defaults to newest project/specs/sqt-dr/sqt-dr-*.md")
    child.set_defaults(func=cmd_validate_sqt_dr)

    child = sub.add_parser("sync-index", help="Scan per-domain DRs and sync status counts into index YAML frontmatter")
    child.add_argument("--sqt-dr", help="index path; defaults to newest project/specs/sqt-dr/sqt-dr-index-*.md")
    child.add_argument("--dry-run", action="store_true")
    child.set_defaults(func=cmd_sync_index)

    return parser


def main(argv: List[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return args.func(args)
    except KeyboardInterrupt:
        print("interrupted", file=sys.stderr)
        return 130
    except Exception as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
