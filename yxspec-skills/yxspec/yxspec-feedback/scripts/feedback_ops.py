#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""feedback_ops — 旧仓 scan_feedback.py 收编（stdlib 原样保留，feedback 命令专用 ops）。

（M56 迁移）。schema（yxspec.upstream-feedback/v1 / yxspec.upstream-feedback-index/v1）、
ALLOWED_TRANSITIONS 四态状态机、TOOLING_TARGET_PREFIXES 白名单、UF 文件 frontmatter 解析器
与全部子命令行为逐字保持——本文件是 feedback 状态机的唯一确定性裁决件。
"""
from __future__ import annotations

import argparse
import datetime as _dt
import json
import re
import sys
from pathlib import Path
from typing import Any, Dict, List, Tuple

SCHEMA = "yxspec.upstream-feedback/v1"
INDEX_SCHEMA = "yxspec.upstream-feedback-index/v1"
VALID_STATUSES = {"open", "fixed", "verify_failed", "closed"}
VALID_SEVERITIES = {"blocking", "major", "minor", "advisory"}
VALID_ISSUE_TYPES = {
    "missing",
    "ambiguous",
    "conflict",
    "trace_gap",
    "contract_gap",
    "stale_input",
    "wrong_level",
    "protocol_gap",
    "other",
}
VALID_ROOT_CAUSE_LAYERS = {"artifact", "tooling"}
# tooling 修复目标只允许指向框架资产（command/skill/agent 定义文件）所在根目录
TOOLING_TARGET_PREFIXES = (".claude/commands", ".claude/skills", ".claude/agents")
ALLOWED_TRANSITIONS = {
    ("open", "fixed"),
    ("fixed", "closed"),
    ("fixed", "verify_failed"),
    ("verify_failed", "fixed"),
}
BLOCKING_SEVERITIES = {"blocking", "major"}


def now() -> str:
    return _dt.datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def today_id() -> str:
    return _dt.datetime.now().strftime("%Y%m%d")


def uf_path(feedback_id: str, feedback_dir: Path) -> Path:
    return feedback_dir / f"{feedback_id}.md"


def read_text(path: Path) -> str:
    return path.read_text(encoding="utf-8")


def write_text(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def split_frontmatter(text: str) -> Tuple[str, str]:
    if not text.startswith("---\n"):
        raise ValueError("missing YAML frontmatter opening delimiter")
    end = text.find("\n---", 4)
    if end < 0:
        raise ValueError("missing YAML frontmatter closing delimiter")
    fm = text[4:end].strip("\n")
    body = text[end + len("\n---") :]
    if body.startswith("\n"):
        body = body[1:]
    return fm, body


def parse_scalar(raw: str) -> Any:
    raw = raw.strip()
    if raw in {"", "''", '""'}:
        return ""
    if raw == "[]":
        return []
    if raw.startswith("[") and raw.endswith("]"):
        inner = raw[1:-1].strip()
        if not inner:
            return []
        return [parse_scalar(part.strip()) for part in inner.split(",")]
    if (raw.startswith('"') and raw.endswith('"')) or (raw.startswith("'") and raw.endswith("'")):
        return raw[1:-1]
    if raw in {"true", "false"}:
        return raw == "true"
    return raw


def parse_frontmatter(fm: str) -> Dict[str, Any]:
    """Parse the limited YAML subset used by UF files."""
    root: Dict[str, Any] = {}
    current_key: str | None = None
    current_list_key: str | None = None
    for line in fm.splitlines():
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        indent = len(line) - len(line.lstrip(" "))
        stripped = line.strip()
        if indent == 0:
            current_list_key = None
            if ":" not in stripped:
                continue
            key, raw = stripped.split(":", 1)
            key = key.strip()
            raw = raw.strip()
            if raw == "":
                root[key] = {}
                current_key = key
            else:
                root[key] = parse_scalar(raw)
                current_key = None
        elif indent == 2 and current_key:
            if ":" not in stripped:
                continue
            key, raw = stripped.split(":", 1)
            key = key.strip()
            raw = raw.strip()
            if raw == "":
                root[current_key][key] = []
                current_list_key = key
            else:
                root[current_key][key] = parse_scalar(raw)
                current_list_key = key if isinstance(root[current_key][key], list) else None
        elif indent >= 4 and current_key and current_list_key and stripped.startswith("-"):
            value = stripped[1:].strip()
            root[current_key].setdefault(current_list_key, [])
            if not isinstance(root[current_key][current_list_key], list):
                root[current_key][current_list_key] = []
            root[current_key][current_list_key].append(parse_scalar(value))
    return root


def yaml_quote(value: Any) -> str:
    if isinstance(value, list):
        return "[]" if not value else ""
    text = "" if value is None else str(value)
    escaped = text.replace('"', '\\"')
    return f'"{escaped}"'


def dump_frontmatter(data: Dict[str, Any]) -> str:
    lines: List[str] = []
    top_order = [
        "schema",
        "feedback_id",
        "title",
        "status",
        "severity",
        "created_at",
        "updated_at",
        "origin",
        "upstream",
        "downstream",
        "fix",
        "verification",
    ]
    nested_order = {
        "origin": ["stage", "command", "artifact", "anchors", "evidence_summary"],
        "upstream": ["stage", "command", "artifacts", "item_ids", "issue_type", "root_cause_layer", "tooling_targets"],
        "downstream": ["blocked_stages", "blocked_artifacts", "validation_command"],
        "fix": ["fixed_at", "fixed_by_command", "fixed_artifacts", "summary", "related_cr_id", "plan_approved_at", "plan_summary"],
        "verification": ["verified_at", "verified_by_command", "evidence", "result"],
    }
    for key in top_order:
        if key not in data:
            continue
        value = data[key]
        if isinstance(value, dict):
            lines.append(f"{key}:")
            keys = nested_order.get(key, list(value.keys()))
            for child in keys:
                child_value = value.get(child, [] if child.endswith("s") or child in {"anchors", "evidence"} else "")
                if isinstance(child_value, list):
                    if not child_value:
                        lines.append(f"  {child}: []")
                    else:
                        lines.append(f"  {child}:")
                        for item in child_value:
                            lines.append(f"    - {yaml_quote(item)}")
                else:
                    lines.append(f"  {child}: {yaml_quote(child_value)}")
        elif isinstance(value, list):
            lines.append(f"{key}: []")
        else:
            lines.append(f"{key}: {yaml_quote(value)}")
    for key, value in data.items():
        if key not in top_order:
            lines.append(f"{key}: {yaml_quote(value)}")
    return "\n".join(lines) + "\n"


def load_uf(path: Path) -> Tuple[Dict[str, Any], str]:
    text = read_text(path)
    fm, body = split_frontmatter(text)
    return parse_frontmatter(fm), body


def save_uf(path: Path, data: Dict[str, Any], body: str) -> None:
    write_text(path, "---\n" + dump_frontmatter(data) + "---\n\n" + body.lstrip("\n"))


def normalize_list(value: Any) -> List[str]:
    if value is None or value == "":
        return []
    if isinstance(value, list):
        return [str(v) for v in value]
    return [str(value)]


def all_uf_files(feedback_dir: Path) -> List[Path]:
    return sorted(feedback_dir.glob("UF-*.md")) if feedback_dir.exists() else []


def validate_transition(old: str, new: str) -> None:
    if old not in VALID_STATUSES:
        raise ValueError(f"invalid current status: {old}")
    if new not in VALID_STATUSES:
        raise ValueError(f"invalid target status: {new}")
    if (old, new) not in ALLOWED_TRANSITIONS:
        raise ValueError(f"illegal status transition: {old} -> {new}")


def next_action(status: str, feedback_id: str) -> Tuple[str, str]:
    if status == "open":
        return "fix", f"/yxspec:feedback fix {feedback_id}"
    if status == "fixed":
        return "verify", f"/yxspec:feedback verify {feedback_id}"
    if status == "verify_failed":
        return "fix", f"/yxspec:feedback fix {feedback_id}"
    return "none", ""


def item_from_file(path: Path, feedback_dir: Path, repo_root: Path) -> Dict[str, Any]:
    data, _ = load_uf(path)
    feedback_id = str(data.get("feedback_id") or path.stem)
    status = str(data.get("status") or "")
    action, command = next_action(status, feedback_id)
    origin = data.get("origin") if isinstance(data.get("origin"), dict) else {}
    upstream = data.get("upstream") if isinstance(data.get("upstream"), dict) else {}
    downstream = data.get("downstream") if isinstance(data.get("downstream"), dict) else {}
    try:
        rel_file = str(path.relative_to(repo_root))
    except ValueError:
        rel_file = str(path)
    return {
        "feedback_id": feedback_id,
        "title": data.get("title", ""),
        "status": status,
        "severity": data.get("severity", ""),
        "origin_stage": origin.get("stage", ""),
        "upstream_stage": upstream.get("stage", ""),
        "root_cause_layer": upstream.get("root_cause_layer") or "artifact",
        "blocked_stages": normalize_list(downstream.get("blocked_stages", [])),
        "file": rel_file,
        "next_action": action,
        "recommended_command": command,
    }


def build_index(feedback_dir: Path, repo_root: Path) -> Dict[str, Any]:
    items = []
    for path in all_uf_files(feedback_dir):
        try:
            items.append(item_from_file(path, feedback_dir, repo_root))
        except Exception as exc:  # keep index usable while surfacing validation issue
            items.append({"feedback_id": path.stem, "file": str(path), "status": "invalid", "error": str(exc)})
    return {"schema": INDEX_SCHEMA, "generated_at": now(), "items": items}


def write_index(feedback_dir: Path, repo_root: Path) -> Dict[str, Any]:
    index = build_index(feedback_dir, repo_root)
    write_text(feedback_dir / "feedback-index.json", json.dumps(index, ensure_ascii=False, indent=2) + "\n")
    return index


def validate_uf_data(data: Dict[str, Any]) -> List[str]:
    errors: List[str] = []
    if data.get("schema") != SCHEMA:
        errors.append(f"schema must be {SCHEMA}")
    feedback_id = str(data.get("feedback_id", ""))
    if not re.match(r"^UF-\d{8}-\d{3}$", feedback_id):
        errors.append("feedback_id must match UF-YYYYMMDD-NNN")
    status = data.get("status")
    if status not in VALID_STATUSES:
        errors.append(f"status must be one of {sorted(VALID_STATUSES)}")
    for key in ["title", "severity", "created_at", "updated_at"]:
        if not data.get(key):
            errors.append(f"missing required field: {key}")
    severity = data.get("severity")
    if severity and severity not in VALID_SEVERITIES:
        errors.append(f"severity must be one of {sorted(VALID_SEVERITIES)}")
    for section in ["origin", "upstream", "downstream", "fix", "verification"]:
        if not isinstance(data.get(section), dict):
            errors.append(f"missing object section: {section}")
    origin = data.get("origin", {}) if isinstance(data.get("origin"), dict) else {}
    upstream = data.get("upstream", {}) if isinstance(data.get("upstream"), dict) else {}
    for key in ["stage", "command", "artifact", "evidence_summary"]:
        if not origin.get(key):
            errors.append(f"missing origin.{key}")
    for key in ["stage", "issue_type"]:
        if not upstream.get(key):
            errors.append(f"missing upstream.{key}")
    issue_type = upstream.get("issue_type")
    if issue_type and issue_type not in VALID_ISSUE_TYPES:
        errors.append(f"upstream.issue_type must be one of {sorted(VALID_ISSUE_TYPES)}")
    # root_cause_layer 缺省视为 artifact（向后兼容存量 UF）
    layer = upstream.get("root_cause_layer") or "artifact"
    if layer not in VALID_ROOT_CAUSE_LAYERS:
        errors.append(f"upstream.root_cause_layer must be one of {sorted(VALID_ROOT_CAUSE_LAYERS)}")
    if layer == "tooling":
        # 工具链层：根因是 command/skill/agent 定义本身，要求 tooling_targets 非空
        tooling_targets = normalize_list(upstream.get("tooling_targets"))
        if not tooling_targets:
            errors.append("missing upstream.tooling_targets (required when root_cause_layer=tooling)")
        for target in tooling_targets:
            if not any(target.replace("\\", "/").find(prefix) >= 0 for prefix in TOOLING_TARGET_PREFIXES):
                errors.append(
                    f"upstream.tooling_targets[{target}] must point under one of {list(TOOLING_TARGET_PREFIXES)}"
                )
        # tooling 层不强制要求数据产物条目（artifacts/item_ids 可空）
    else:
        if not normalize_list(upstream.get("artifacts")):
            errors.append("missing upstream.artifacts")
        if not normalize_list(upstream.get("item_ids")):
            errors.append("missing upstream.item_ids")
    return errors


def append_history(body: str, old: str, new: str, command: str, summary: str) -> str:
    line = f"| {now()} | {old} | {new} | {command} | {summary} |"
    marker = "## 8. 追溯链"
    if "## 7. 状态流转历史" in body and marker in body:
        before, after = body.split(marker, 1)
        return before.rstrip() + "\n" + line + "\n\n" + marker + after
    return body.rstrip() + "\n\n## 7. 状态流转历史\n\n| 时间 | from | to | 命令 | 说明 |\n|------|------|----|------|------|\n" + line + "\n"


def append_section_record(body: str, section_title: str, row: str) -> str:
    next_section_match = re.search(r"\n## \d+\. ", body[body.find(section_title) + len(section_title) :] if section_title in body else "")
    if section_title not in body:
        return body.rstrip() + f"\n\n{section_title}\n\n{row}\n"
    start = body.find(section_title)
    rest_start = start + len(section_title)
    rest = body[rest_start:]
    m = re.search(r"\n## \d+\. ", rest)
    if not m:
        return body.rstrip() + "\n" + row + "\n"
    insert_at = rest_start + m.start()
    return body[:insert_at].rstrip() + "\n" + row + "\n" + body[insert_at:]


NEXT_ACTION_BEGIN = "<!-- NEXT-ACTION:BEGIN -->"
NEXT_ACTION_END = "<!-- NEXT-ACTION:END -->"


def render_next_action(status: str, feedback_id: str, validation_command: str = "") -> str:
    """渲染 §9「当前下一步」块内容（不含 BEGIN/END 标记）。
    随状态机给出下一条应执行的 feedback 命令，复制即用。"""
    if status == "open":
        label = "上游修复完成后执行 —— 落 fixed"
        cmd = f"/yxspec:feedback fix {feedback_id}"
    elif status == "verify_failed":
        label = "上游二次修复完成后执行 —— 复落 fixed"
        cmd = f"/yxspec:feedback fix {feedback_id}"
    elif status == "fixed":
        hint = f"（执行档将重跑 `{validation_command}`）" if validation_command else ""
        label = f"修复已落，执行验证 —— 落 closed / verify_failed{hint}"
        cmd = f"/yxspec:feedback verify {feedback_id}"
    elif status == "closed":
        label = "已闭环（closed），无下一步"
        cmd = ""
    else:
        label = f"未知状态 {status}，先查状态"
        cmd = f"/yxspec:feedback status {feedback_id}"
    block = f"**▶ 当前下一步（status={status}）**：{label}\n"
    if cmd:
        block += f"\n```bash\n{cmd}\n```\n"
    return block


def update_next_action(body: str, status: str, feedback_id: str, validation_command: str = "") -> str:
    """用 status 刷新 §9 NEXT-ACTION 标记块；老 UF（无标记）静默跳过，保持兼容。"""
    if NEXT_ACTION_BEGIN not in body or NEXT_ACTION_END not in body:
        return body
    pre = body.split(NEXT_ACTION_BEGIN, 1)[0]
    post = body.split(NEXT_ACTION_END, 1)[1]
    new_block = (
        NEXT_ACTION_BEGIN + "\n"
        + render_next_action(status, feedback_id, validation_command)
        + NEXT_ACTION_END
    )
    return pre + new_block + post


# ── CLI（供独立直跑：查询/记账/校验均可在任意时刻不经 step 编排确定性执行）──────────


def next_id_text(feedback_dir: Path, date: str = "") -> str:
    """next-id 纯函数：当日 {NNN} 从 001 连续递增（禁手编重号）。"""
    prefix = f"UF-{date or today_id()}-"
    max_seq = 0
    for path in all_uf_files(feedback_dir):
        name = path.stem
        if name.startswith(prefix):
            try:
                max_seq = max(max_seq, int(name.rsplit("-", 1)[1]))
            except ValueError:
                pass
    return f"{prefix}{max_seq + 1:03d}"


def cmd_next_id(args: argparse.Namespace) -> int:
    print(next_id_text(Path(args.feedback_dir), args.date))
    return 0


def cmd_validate_template(args: argparse.Namespace) -> int:
    path = Path(args.template)
    errors: List[str] = []
    if not path.exists():
        errors.append(f"template not found: {path}")
    else:
        text = read_text(path)
        try:
            fm, body = split_frontmatter(text)
            data = parse_frontmatter(fm)
            if data.get("schema") != SCHEMA:
                errors.append(f"frontmatter schema must be {SCHEMA}")
            for key in ["feedback_id", "title", "status", "severity", "created_at", "updated_at"]:
                if key not in data:
                    errors.append(f"missing frontmatter field: {key}")
            for section in range(1, 10):
                if f"## {section}." not in body:
                    errors.append(f"missing body section ## {section}.")
            if NEXT_ACTION_BEGIN not in body or NEXT_ACTION_END not in body:
                errors.append("missing §9 NEXT-ACTION markers (<!-- NEXT-ACTION:BEGIN/END -->)")
        except Exception as exc:
            errors.append(str(exc))
    if errors:
        print("FAIL validate-template")
        for error in errors:
            print(f"- {error}")
        return 1
    print("OK validate-template")
    return 0


def cmd_index(args: argparse.Namespace) -> int:
    index = write_index(Path(args.feedback_dir), Path(args.repo_root))
    print(json.dumps(index, ensure_ascii=False, indent=2))
    return 0


def cmd_list(args: argparse.Namespace) -> int:
    feedback_dir = Path(args.feedback_dir)
    items = [item_from_file(path, feedback_dir, Path(args.repo_root)) for path in all_uf_files(feedback_dir)]
    if args.open:
        items = [i for i in items if i.get("status") in {"open", "fixed", "verify_failed"}]
    if args.blocking:
        items = [i for i in items if i.get("status") != "closed" and i.get("severity") in BLOCKING_SEVERITIES]
    if args.stage:
        stage = args.stage
        items = [
            i
            for i in items
            if i.get("origin_stage") == stage or i.get("upstream_stage") == stage or stage in i.get("blocked_stages", [])
        ]
    if args.json:
        print(json.dumps(items, ensure_ascii=False, indent=2))
    else:
        print("UF-ID | status | severity | origin | upstream | next")
        for i in items:
            print(
                f"{i.get('feedback_id')} | {i.get('status')} | {i.get('severity')} | "
                f"{i.get('origin_stage')} | {i.get('upstream_stage')} | {i.get('recommended_command')}"
            )
    return 0


def resolve_feedback_id(args: argparse.Namespace) -> str:
    feedback_id = getattr(args, "feedback_id", None) or getattr(args, "feedback_id_opt", None)
    if not feedback_id:
        raise ValueError("feedback_id is required; pass positional UF-ID or --id UF-ID")
    return feedback_id


def cmd_status(args: argparse.Namespace) -> int:
    feedback_id = resolve_feedback_id(args)
    feedback_dir = Path(args.feedback_dir)
    path = uf_path(feedback_id, feedback_dir)
    if not path.exists():
        print(f"not found: {path}", file=sys.stderr)
        return 2
    data, _ = load_uf(path)
    item = item_from_file(path, feedback_dir, Path(args.repo_root))
    print(json.dumps(item if args.json else data, ensure_ascii=False, indent=2))
    if not args.json:
        print(f"next_action: {item.get('next_action')}")
        print(f"recommended_command: {item.get('recommended_command')}")
    return 0


def cmd_validate(args: argparse.Namespace) -> int:
    feedback_dir = Path(args.feedback_dir)
    feedback_id = resolve_feedback_id(args) if (getattr(args, "feedback_id", None) or getattr(args, "feedback_id_opt", None)) else None
    paths = [uf_path(feedback_id, feedback_dir)] if feedback_id else all_uf_files(feedback_dir)
    errors: Dict[str, List[str]] = {}
    for path in paths:
        if not path.exists():
            errors[str(path)] = ["file not found"]
            continue
        try:
            data, _ = load_uf(path)
            file_errors = validate_uf_data(data)
            if file_errors:
                errors[str(path)] = file_errors
        except Exception as exc:
            errors[str(path)] = [str(exc)]
    if errors:
        print("FAIL validate")
        print(json.dumps(errors, ensure_ascii=False, indent=2))
        return 1
    print("OK validate")
    return 0


def cmd_set_status(args: argparse.Namespace) -> int:
    feedback_id = resolve_feedback_id(args)
    feedback_dir = Path(args.feedback_dir)
    path = uf_path(feedback_id, feedback_dir)
    if not path.exists():
        print(f"not found: {path}", file=sys.stderr)
        return 2
    data, body = load_uf(path)
    old = str(data.get("status"))
    new = args.status
    try:
        validate_transition(old, new)
    except ValueError as exc:
        print(str(exc), file=sys.stderr)
        return 1
    data["status"] = new
    data["updated_at"] = now()
    body = append_history(body, old, new, "scan_feedback.py set-status", args.summary or "状态流转")
    body = update_next_action(body, new, feedback_id, str((data.get("downstream") or {}).get("validation_command", "")))
    save_uf(path, data, body)
    index = write_index(feedback_dir, Path(args.repo_root))
    if getattr(args, "json", False):
        print(json.dumps({"ok": True, "feedback_id": feedback_id, "from": old, "to": new,
                          "next_action": next_action(new, feedback_id)[0],
                          "uf_count": len(index.get("items", []))}, ensure_ascii=False, indent=2))
    else:
        print(f"OK {feedback_id}: {old} -> {new}")
    return 0


def cmd_record_fix(args: argparse.Namespace) -> int:
    if not args.fixed_artifact:
        print("record-fix requires at least one --fixed-artifact", file=sys.stderr)
        return 2
    feedback_id = resolve_feedback_id(args)
    feedback_dir = Path(args.feedback_dir)
    path = uf_path(feedback_id, feedback_dir)
    if not path.exists():
        print(f"not found: {path}", file=sys.stderr)
        return 2
    data, body = load_uf(path)
    old = str(data.get("status"))
    try:
        validate_transition(old, "fixed")
    except ValueError as exc:
        print(str(exc), file=sys.stderr)
        return 1
    fix = data.setdefault("fix", {})
    fix["fixed_at"] = now()
    fix["fixed_by_command"] = args.fixed_by_command
    fix["fixed_artifacts"] = args.fixed_artifact or []
    fix["summary"] = args.summary
    fix["related_cr_id"] = args.related_cr_id or fix.get("related_cr_id", "")
    # tooling 层修复：记录人工批准的修改计划时间与要点
    if getattr(args, "plan_approved_at", None):
        fix["plan_approved_at"] = args.plan_approved_at
    elif getattr(args, "plan_summary", None):
        fix["plan_approved_at"] = now()
    else:
        fix["plan_approved_at"] = fix.get("plan_approved_at", "")
    if getattr(args, "plan_summary", None):
        fix["plan_summary"] = args.plan_summary
    else:
        fix["plan_summary"] = fix.get("plan_summary", "")
    data["status"] = "fixed"
    data["updated_at"] = now()
    row = (
        f"| {fix['fixed_at']} | {args.fixed_by_command} | {', '.join(args.fixed_artifact or [])} | "
        f"{fix['plan_approved_at']} | {fix['related_cr_id']} | {args.summary} |"
    )
    body = append_section_record(body, "## 5. 上游修复记录", row)
    body = append_history(body, old, "fixed", "/yxspec:feedback fix", args.summary)
    body = update_next_action(body, "fixed", feedback_id, str((data.get("downstream") or {}).get("validation_command", "")))
    save_uf(path, data, body)
    index = write_index(feedback_dir, Path(args.repo_root))
    if getattr(args, "json", False):
        print(json.dumps({"ok": True, "feedback_id": feedback_id, "from": old, "to": "fixed",
                          "fixed_artifacts": list(args.fixed_artifact or []),
                          "plan_approved_at": fix.get("plan_approved_at", ""),
                          "next_action": next_action("fixed", feedback_id)[0],
                          "uf_count": len(index.get("items", []))}, ensure_ascii=False, indent=2))
    else:
        print(f"OK {feedback_id}: {old} -> fixed")
    return 0


def cmd_record_verify(args: argparse.Namespace) -> int:
    if not args.evidence:
        print("record-verify requires at least one --evidence for both pass and fail results", file=sys.stderr)
        return 2
    feedback_id = resolve_feedback_id(args)
    feedback_dir = Path(args.feedback_dir)
    path = uf_path(feedback_id, feedback_dir)
    if not path.exists():
        print(f"not found: {path}", file=sys.stderr)
        return 2
    data, body = load_uf(path)
    old = str(data.get("status"))
    new = "closed" if args.result == "pass" else "verify_failed"
    try:
        validate_transition(old, new)
    except ValueError as exc:
        print(str(exc), file=sys.stderr)
        return 1
    verification = data.setdefault("verification", {})
    verification["verified_at"] = now()
    verification["verified_by_command"] = args.verified_by_command
    verification["evidence"] = args.evidence or []
    verification["result"] = args.result
    data["status"] = new
    data["updated_at"] = now()
    summary = args.summary or ("验证通过" if args.result == "pass" else "验证失败")
    row = (
        f"| {verification['verified_at']} | {args.verified_by_command} | {args.result} | "
        f"{', '.join(args.evidence or [])} | {summary} |"
    )
    body = append_section_record(body, "## 6. 下游验证记录", row)
    body = append_history(body, old, new, "/yxspec:feedback verify", summary)
    body = update_next_action(body, new, feedback_id, str((data.get("downstream") or {}).get("validation_command", "")))
    save_uf(path, data, body)
    index = write_index(feedback_dir, Path(args.repo_root))
    if getattr(args, "json", False):
        print(json.dumps({"ok": True, "feedback_id": feedback_id, "from": old, "to": new,
                          "result": args.result, "evidence": list(args.evidence or []),
                          "next_action": next_action(new, feedback_id)[0],
                          "uf_count": len(index.get("items", []))}, ensure_ascii=False, indent=2))
    else:
        print(f"OK {feedback_id}: {old} -> {new}")
    return 0


def add_common_feedback_dir(parser: argparse.ArgumentParser, required: bool = True) -> None:
    parser.add_argument("--feedback-dir", required=required, help="Feedback directory (project/feedback)")
    parser.add_argument("--repo-root", required=True, help="Workspace root (index file field derives from it)")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Scan and update YXSpec upstream feedback UF files")
    sub = parser.add_subparsers(dest="command", required=True)

    p = sub.add_parser("next-id", help="Print next UF ID")
    add_common_feedback_dir(p)
    p.add_argument("--date", help="YYYYMMDD date prefix; default today")
    p.set_defaults(func=cmd_next_id)

    p = sub.add_parser("validate-template", help="Validate upstream feedback markdown template")
    p.add_argument("--template", required=True, help="Template path")
    p.set_defaults(func=cmd_validate_template)

    p = sub.add_parser("index", help="Rebuild feedback-index.json")
    add_common_feedback_dir(p)
    p.set_defaults(func=cmd_index)

    p = sub.add_parser("list", help="List feedback items")
    add_common_feedback_dir(p)
    p.add_argument("--open", action="store_true", help="Show non-closed items")
    p.add_argument("--blocking", action="store_true", help="Show blocking/major non-closed items")
    p.add_argument("--stage", help="Filter by origin/upstream/blocked stage")
    p.add_argument("--json", action="store_true", help="Print JSON")
    p.set_defaults(func=cmd_list)

    p = sub.add_parser("status", help="Show one feedback item")
    add_common_feedback_dir(p)
    p.add_argument("feedback_id", nargs="?", help="UF ID (positional)")
    p.add_argument("--id", dest="feedback_id_opt", help="UF ID (alias of positional)")
    p.add_argument("--json", action="store_true", help="Print compact index item JSON")
    p.set_defaults(func=cmd_status)

    p = sub.add_parser("validate", help="Validate feedback files")
    add_common_feedback_dir(p)
    p.add_argument("feedback_id", nargs="?", help="Optional UF ID")
    p.add_argument("--id", dest="feedback_id_opt", help="UF ID (alias of positional)")
    p.set_defaults(func=cmd_validate)

    p = sub.add_parser("set-status", help="Set status with state-machine validation")
    add_common_feedback_dir(p)
    p.add_argument("feedback_id", nargs="?", help="UF ID (positional)")
    p.add_argument("--id", dest="feedback_id_opt", help="UF ID (alias of positional)")
    p.add_argument("status", choices=sorted(VALID_STATUSES))
    p.add_argument("--summary", default="")
    p.add_argument("--json", action="store_true", help="Print JSON counts (ok/from/to/next_action/uf_count)")
    p.set_defaults(func=cmd_set_status)

    p = sub.add_parser("record-fix", help="Record upstream fix and move to fixed")
    add_common_feedback_dir(p)
    p.add_argument("feedback_id", nargs="?", help="UF ID (positional)")
    p.add_argument("--id", dest="feedback_id_opt", help="UF ID (alias of positional)")
    p.add_argument("--fixed-by-command", required=True)
    p.add_argument("--fixed-artifact", action="append", required=True, help="Fixed artifact path; repeat for multiple artifacts")
    p.add_argument("--summary", required=True)
    p.add_argument("--related-cr-id", default="")
    p.add_argument("--plan-summary", default="", help="tooling 层修复：人工批准的修改计划要点")
    p.add_argument("--plan-approved-at", default="", help="tooling 层修复：计划批准时间 YYYY-MM-DD HH:mm:ss；省略则取当前时间")
    p.add_argument("--json", action="store_true", help="Print JSON counts (ok/from/to/fixed_artifacts/next_action/uf_count)")
    p.set_defaults(func=cmd_record_fix)

    p = sub.add_parser("record-verify", help="Record downstream verification")
    add_common_feedback_dir(p)
    p.add_argument("feedback_id", nargs="?", help="UF ID (positional)")
    p.add_argument("--id", dest="feedback_id_opt", help="UF ID (alias of positional)")
    p.add_argument("--result", choices=["pass", "fail"], required=True)
    p.add_argument("--verified-by-command", required=True)
    p.add_argument("--evidence", action="append", required=True, help="Verification evidence path or text; repeat for multiple evidence items")
    p.add_argument("--summary", default="")
    p.add_argument("--json", action="store_true", help="Print JSON counts (ok/from/to/result/evidence/next_action/uf_count)")
    p.set_defaults(func=cmd_record_verify)

    return parser


def main(argv: List[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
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
