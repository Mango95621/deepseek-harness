#!/usr/bin/env python3
"""scan_changes — YXSpec SUP.10 变更请求（CR）扫描与索引。


> core/scripts/ops 单源（M55 归位）：10 命令共用（changes-index.json schema 供 next 消费，逐字不可漂移）
：本文件是 10 命令共用件的**完整副本**，随 change 的 index 策略
> assets 自包含交付（「原型，主会话统一归位 core/scripts/ops」）。schema/子命令/stdlib 逻辑
> 逐字保持旧仓版本（changes-index.json schema 供 next 与下游命令消费，逐字不可漂移）；
> 主会话归位后本副本应改为指向 core/scripts/ops 单源。

对称 scan_feedback.py：扫 ``project/changes/cr-*/cr-*.md`` frontmatter 与各
``project/specs/{stage}/cr-*/cr-*-impact.md`` stub 状态，输出：

  index     生成/刷新 ``project/changes/cr_index.md``（人读）+ ``changes-index.json``（机读）
  snapshot  打印 ``change_requests[]`` JSON（供 ``next_decision.py`` 消费）
  list      列出全部 CR 及 pending stub 计数
  validate  校验 CR frontmatter 合法性

No third-party dependencies. Operates on ``project/changes/`` + ``project/specs/``。

CR 与 stub 的目录契约（见 change-next-refactor-plan.md §3）::

    project/changes/cr-20260723-001/cr-20260723-001.md        ← CR 文档（frontmatter: cr_id/title/status/change_type/date/affected_stages）
    project/specs/{stage}/cr-20260723-001/cr-20260723-001-impact.md   ← stub（frontmatter: cr_id/stage/status）

``status`` 语义：CR ``open/in_progress`` = 未关闭；stub ``pending`` = 未消化，``done`` = 已回填。
"""

import argparse
import json
import os
import re
import sys
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, List, Tuple

INDEX_SCHEMA = "yxspec.change-index/v1"
VALID_CR_STATUSES = ("open", "in_progress", "closed")
VALID_STUB_STATUSES = ("pending", "done")
# specs-owning stage 目录（kebab-case）；非 specs 阶段（编码/UT/IT）不建 stub
STAGE_DIRS = ("prd", "sys", "sw-srs", "sw-arch", "sqt-tr", "sqt-tc", "sqt-tp")
CR_DIR_RE = re.compile(r"^cr-\d{8}-\d{3}$")


# =============================================================================
# 路径与时间
# =============================================================================
def now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def repo_root_from_cwd() -> Path:
    """从 cwd 向上找同时含 project/ 与 yxspec 的目录；找不到回退 cwd。"""
    cur = Path.cwd().resolve()
    for d in [cur, *cur.parents]:
        if (d / "project").is_dir() and (d / "yxspec").exists():
            return d
    return cur


def default_changes_dir() -> Path:
    return repo_root_from_cwd() / "project" / "changes"


def default_specs_dir() -> Path:
    return repo_root_from_cwd() / "project" / "specs"


def read_text(path: Path) -> str:
    with open(path, encoding="utf-8", errors="ignore") as f:
        return f.read()


def write_text(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def rel(path: Path) -> str:
    try:
        return str(path.relative_to(repo_root_from_cwd()))
    except ValueError:
        return str(path)


# =============================================================================
# 轻量 frontmatter 解析（容错，仅取标量 + 单层 list；无第三方依赖）
# =============================================================================
def split_frontmatter(text: str) -> Tuple[Dict[str, Any], str]:
    if not text.startswith("---"):
        return {}, text
    end = text.find("\n---", 3)
    if end < 0:
        return {}, text
    fm = text[3:end].strip("\n")
    body = text[end + 4:].lstrip("\n")
    return parse_frontmatter(fm), body


def _scalar(val: str) -> Any:
    v = val.strip()
    if len(v) >= 2 and v[0] in "\"'" and v[-1] == v[0]:
        v = v[1:-1]
    low = v.lower()
    if low in ("true", "false"):
        return low == "true"
    if low in ("null", "~", "none"):
        return ""
    return v


def parse_frontmatter(fm: str) -> Dict[str, Any]:
    """解析 flat 标量 + 块列表（``key:`` 后跟若干 ``- item``）；inline ``[a, b]`` 由 normalize_list 拆。"""
    data: Dict[str, Any] = {}
    cur_key: Any = None
    for line in fm.splitlines():
        if not line.strip() or line.strip().startswith("#"):
            continue
        m = re.match(r"^([A-Za-z_][\w\-]*)\s*:\s*(.*)$", line)
        if m:
            key, val = m.group(1), m.group(2)
            cur_key = key
            data[key] = [] if val.strip() == "" else _scalar(val)
            continue
        ml = re.match(r"^\s*-\s+(.*)$", line)
        if ml and cur_key is not None:
            if not isinstance(data.get(cur_key), list):
                data[cur_key] = []
            data[cur_key].append(_scalar(ml.group(1)))
    return data


def normalize_list(value: Any) -> List[str]:
    if not value:
        return []
    if isinstance(value, list):
        return [str(x).strip() for x in value if str(x).strip()]
    s = str(value).strip()
    if s.startswith("[") and s.endswith("]"):
        s = s[1:-1]
    return [x.strip() for x in re.split(r"[,;]", s) if x.strip()]


# =============================================================================
# 扫描
# =============================================================================
def all_cr_dirs(changes_dir: Path) -> List[Path]:
    if not changes_dir.exists():
        return []
    return sorted(d for d in changes_dir.iterdir() if d.is_dir() and CR_DIR_RE.match(d.name))


def cr_doc_path(cr_dir: Path) -> Path:
    return cr_dir / f"{cr_dir.name}.md"


def scan_stubs(folder: str, specs_dir: Path) -> List[Dict[str, Any]]:
    """扫 project/specs/{stage}/{folder}/{folder}-impact.md 的 stub status。"""
    stubs: List[Dict[str, Any]] = []
    if not specs_dir.exists():
        return stubs
    for stage_dir in sorted(specs_dir.iterdir()):
        if not stage_dir.is_dir() or stage_dir.name not in STAGE_DIRS:
            continue
        stub_file = stage_dir / folder / f"{folder}-impact.md"
        if not stub_file.exists():
            continue
        try:
            fm, _ = split_frontmatter(read_text(stub_file))
            status = str(fm.get("status") or "pending").strip() or "pending"
        except Exception:
            status = "pending"
        stubs.append({
            "stage": stage_dir.name,
            "path": rel(stub_file),
            "status": status,
        })
    return stubs


def item_from_cr(cr_dir: Path, specs_dir: Path) -> Dict[str, Any]:
    doc = cr_doc_path(cr_dir)
    fm: Dict[str, Any] = {}
    if doc.exists():
        try:
            fm, _ = split_frontmatter(read_text(doc))
        except Exception:
            pass
    folder = cr_dir.name
    cr_id = str(fm.get("cr_id") or folder).strip()
    status = str(fm.get("status") or "open").strip() or "open"
    stubs = scan_stubs(folder, specs_dir)
    affected = normalize_list(fm.get("affected_stages"))
    if not affected:
        affected = [s["stage"] for s in stubs]
    return {
        "cr_id": cr_id,
        "folder": folder,
        "title": str(fm.get("title") or "").strip(),
        "status": status,
        "change_type": str(fm.get("change_type") or "").strip(),
        "affected_stages": affected,
        "stubs": stubs,
        "pending_stubs": [{"stage": s["stage"], "path": s["path"]} for s in stubs if s["status"] != "done"],
        "created_date": str(fm.get("date") or fm.get("created_at") or "").strip(),
        "cr_doc": rel(doc) if doc.exists() else "",
    }


def build_index(changes_dir: Path, specs_dir: Path) -> Dict[str, Any]:
    items: List[Dict[str, Any]] = []
    for d in all_cr_dirs(changes_dir):
        try:
            items.append(item_from_cr(d, specs_dir))
        except Exception as exc:  # 单个 CR 异常不拖垮全域索引
            items.append({
                "cr_id": d.name, "folder": d.name, "status": "invalid",
                "title": "", "change_type": "", "affected_stages": [],
                "stubs": [], "pending_stubs": [], "created_date": "",
                "cr_doc": "", "error": str(exc),
            })
    return {"schema": INDEX_SCHEMA, "generated_at": now(), "items": items}


def validate_item(it: Dict[str, Any]) -> List[str]:
    errs: List[str] = []
    cr_id = str(it.get("cr_id", ""))
    if not re.match(r"^CR-\d{8}-\d{3}$", cr_id) and not CR_DIR_RE.match(cr_id):
        errs.append(f"cr_id 不合规（期望 CR-YYYYMMDD-NNN 或 cr-yyyymmdd-nnn）：{cr_id}")
    if it.get("status") and it["status"] not in VALID_CR_STATUSES:
        errs.append(f"status 非法（{VALID_CR_STATUSES}）：{it['status']}")
    for s in it.get("stubs", []):
        if s.get("status") and s["status"] not in VALID_STUB_STATUSES:
            errs.append(f"stub status 非法（{VALID_STUB_STATUSES}）：{s.get('stage')}={s['status']}")
    return errs


# =============================================================================
# 渲染
# =============================================================================
def render_cr_index_md(index: Dict[str, Any]) -> str:
    lines = [
        "# 变更请求总索引（CR Index）",
        "",
        "> 由变更管理流程经 ``scan_changes.py index`` 自动维护，每行一个 CR。请勿手动编辑本表。",
        "> 重建：``python3 <本包 scripts 目录>/scan_changes.py index``（以实际安装位置为准）",
        "",
        "| CR-ID | 标题/概述 | 类型 | 状态 | 影响阶段 | pending stub | 创建日期 | CR 文档 |",
        "|-------|----------|------|------|----------|-------------|----------|---------|",
    ]
    for it in index["items"]:
        if it.get("status") == "invalid":
            lines.append(f"| {it.get('folder', '')} | _（解析失败）_ | — | invalid | — | — | — | {it.get('error', '')} |")
            continue
        pend = "; ".join(f"{s['stage']}({s['path']})" for s in it.get("pending_stubs", [])) or "—"
        stages = ";".join(it.get("affected_stages", [])) or "—"
        folder = it.get("folder", "")
        link = f"[{it.get('cr_id', '')}](./{folder}/{folder}.md)" if folder else it.get("cr_id", "")
        lines.append(
            f"| {it.get('cr_id', '')} | {it.get('title', '') or '—'} | "
            f"{it.get('change_type', '') or '—'} | {it.get('status', '')} | "
            f"{stages} | {pend} | {it.get('created_date', '') or '—'} | {link} |"
        )
    return "\n".join(lines) + "\n"


def build_snapshot(index: Dict[str, Any]) -> List[Dict[str, Any]]:
    """机读 change_requests[]（供 next_decision.py decide() 消费）。"""
    out: List[Dict[str, Any]] = []
    for it in index["items"]:
        if it.get("status") == "invalid":
            continue
        out.append({k: it.get(k) for k in (
            "cr_id", "title", "status", "change_type",
            "affected_stages", "pending_stubs", "created_date", "cr_doc",
        )})
    return out


def write_index(changes_dir: Path, specs_dir: Path) -> Dict[str, Any]:
    index = build_index(changes_dir, specs_dir)
    write_text(changes_dir / "changes-index.json",
               json.dumps(index, ensure_ascii=False, indent=2) + "\n")
    write_text(changes_dir / "cr_index.md", render_cr_index_md(index))
    return index


# =============================================================================
# CLI
# =============================================================================
def add_common_dirs(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--changes-dir", default=str(default_changes_dir()),
                        help="changes 目录（默认 project/changes）")
    parser.add_argument("--specs-dir", default=str(default_specs_dir()),
                        help="specs 目录（默认 project/specs）")


def cmd_index(args: argparse.Namespace) -> int:
    idx = write_index(Path(args.changes_dir), Path(args.specs_dir))
    print(f"indexed {len(idx['items'])} CR(s) → {Path(args.changes_dir) / 'cr_index.md'}"
          f" + changes-index.json")
    return 0


def cmd_snapshot(args: argparse.Namespace) -> int:
    idx = build_index(Path(args.changes_dir), Path(args.specs_dir))
    print(json.dumps(build_snapshot(idx), ensure_ascii=False, indent=2))
    return 0


def cmd_list(args: argparse.Namespace) -> int:
    idx = build_index(Path(args.changes_dir), Path(args.specs_dir))
    if not idx["items"]:
        print("(no CR)")
        return 0
    for it in idx["items"]:
        pend = len(it.get("pending_stubs", []))
        stages = ",".join(it.get("affected_stages", []))
        print(f"{it.get('cr_id', ''):20} {it.get('status', ''):12} "
              f"pend={pend:<2} [{stages}]  {it.get('title', '')}")
    return 0


def cmd_validate(args: argparse.Namespace) -> int:
    idx = build_index(Path(args.changes_dir), Path(args.specs_dir))
    n_err = 0
    for it in idx["items"]:
        errs = validate_item(it)
        for e in errs:
            print(f"{it.get('cr_id', it.get('folder', '?'))}: {e}", file=sys.stderr)
            n_err += 1
    if n_err == 0:
        print(f"OK: {len(idx['items'])} CR(s) valid")
    return 0 if n_err == 0 else 1


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Scan YXSpec change requests (CR) — SUP.10")
    sub = parser.add_subparsers(dest="command", required=True)

    p = sub.add_parser("index", help="重建 cr_index.md + changes-index.json")
    add_common_dirs(p)
    p.set_defaults(func=cmd_index)

    p = sub.add_parser("snapshot", help="打印 change_requests[] JSON（供 next_decision 消费）")
    add_common_dirs(p)
    p.set_defaults(func=cmd_snapshot)

    p = sub.add_parser("list", help="列出全部 CR")
    add_common_dirs(p)
    p.set_defaults(func=cmd_list)

    p = sub.add_parser("validate", help="校验 CR / stub frontmatter")
    add_common_dirs(p)
    p.set_defaults(func=cmd_validate)
    return parser


def main(argv: List[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
