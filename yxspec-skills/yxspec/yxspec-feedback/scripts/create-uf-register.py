#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""uf-register 策略（provides: create）—— UF 正式登记（旧单体 Step 2 create + Step 1 gate 的机械项）。

流程：① 参数/分层判据机械校验 → ② next-id 编号 → ③ 模板渲染落盘 UF-{YYYYMMDD}-{NNN}.md
（status=open）→ ④ 生成物自校验（validate_uf_data）→ ⑤ feedback-index.json 确定性重建。

`--payload`（旧 create 参数表末行）：`feedback_candidate` payload JSON 文件由上游问题归属能力产出后，
在此展开为本步参数（**显式 CLI 参数优先，payload 只补缺**）；payload 本身不落盘、不作产物。
`--check-template`（旧 scan_feedback 的 validate-template 子命令）：只校验模板契约（schema/必备
frontmatter 键/§1~§9 节/NEXT-ACTION 标记）后退出，供模板改动后定点自查。

占位符契约逐字保持（原型 templates/upstream-feedback.md.tpl）：枚举式占位符（{{SEVERITY:...}} 等）
按枚举径替换为传入值；{{DATETIME:YYYY-MM-DD HH:mm:ss}} 替换为当前时间；其余占位符替换为对应入参
（无值置空串）；frontmatter 列表（anchors/artifacts/item_ids/tooling_targets/blocked_*）由入参填充。
状态机/编号/索引全部裁决自 ops/feedback_ops.py（scan_feedback.py 收编）。

rc 语义：0=已登记；2=参数/证据缺失或分层判据不满足；4=模板契约或生成物校验失败。
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

_CELL = Path(__file__).resolve().parent
sys.path.insert(0, str(_CELL / "ops"))        # 仓内/打包同构：ops/ 与 run.py 同级

import feedback_ops as F  # noqa: E402  （scan_feedback.py 收编件——命令级共享单源，模板同在策略 templates/）

# payload 字段 → 本步 CLI 目标（dest，是否 append 累积）；旧 create 参数表逐字段对齐
_PAYLOAD_FIELDS = {
    "from": ("from_stage", False),
    "to": ("to_stage", False),
    "severity": ("severity", False),
    "issue_type": ("issue_type", False),
    "root_cause_layer": ("root_cause_layer", False),
    "title": ("title", False),
    "origin_command": ("origin_command", False),
    "origin_artifact": ("origin_artifact", False),
    "origin_anchor": ("origin_anchor", True),
    "upstream_command": ("upstream_command", False),
    "upstream_artifact": ("upstream_artifact", True),
    "upstream_id": ("upstream_id", True),
    "tooling_target": ("tooling_target", True),
    "blocked_stage": ("blocked_stage", True),
    "blocked_artifact": ("blocked_artifact", True),
    "evidence": ("evidence", True),
    "why_not_local_fix": ("why_not_local_fix", False),
    "validation_command": ("validation_command", False),
}


def _apply_payload(args) -> int | None:
    """`--payload` 展开：payload 只补缺（显式 CLI 参数优先）；不可读/不可解析 → rc=2。

    返回非 None 即调用方直接返回该 rc（拦截）。
    """
    raw = getattr(args, "payload", "") or ""
    if not raw:
        return None
    p = Path(raw)
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        print(json.dumps({"stop": "payload_unreadable", "error": str(exc), "payload": str(p)},
                         ensure_ascii=False, indent=2))
        return 2
    if not isinstance(data, dict):
        print(json.dumps({"stop": "payload_not_object", "payload": str(p)}, ensure_ascii=False, indent=2))
        return 2
    unknown = sorted(set(data) - set(_PAYLOAD_FIELDS))
    for key, (dest, is_list) in _PAYLOAD_FIELDS.items():
        if key not in data:
            continue
        val = data[key]
        if val in (None, "", []):
            continue
        cur = getattr(args, dest, None)
        if is_list:
            merged = list(cur or [])
            merged += [str(v) for v in (val if isinstance(val, list) else [val])]
            setattr(args, dest, merged)
        elif not cur:
            setattr(args, dest, str(val))
    if unknown:   # 未识别字段如实回报，不静默吞（payload 契约漂移要可见）
        print(json.dumps({"stop": "payload_unknown_fields", "unknown": unknown}, ensure_ascii=False, indent=2),
              file=sys.stderr)
    return None


def _fail(payload: dict, as_json: bool, rc: int) -> int:
    payload["ok"] = False
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return rc


def _check_layer(layer: str, upstream_artifacts: list[str], upstream_ids: list[str],
                 tooling_targets: list[str], prefixes: tuple[str, ...],
                 why_not_local_fix: str, issues: list[str]) -> None:
    """根因分层判据（旧 Gate Check create 的机械项；研判本身是语义动作，纪律在 principle）。"""
    if layer == "tooling":
        if not tooling_targets:
            issues.append("missing upstream.tooling_targets (required when root_cause_layer=tooling)")
        for t in tooling_targets:
            norm = t.replace("\\", "/")
            if not any(p in norm for p in prefixes):
                issues.append(f"upstream.tooling_targets[{t}] must point under one of {list(prefixes)}")
        if not why_not_local_fix:
            issues.append("missing why_not_local_fix (tooling 层须说明为何是生成器系统性缺陷)")
    else:
        if not upstream_artifacts:
            issues.append("missing upstream.artifacts (required when root_cause_layer=artifact)")
        if not upstream_ids:
            issues.append("missing upstream.item_ids (required when root_cause_layer=artifact)")


def run(args) -> int:
    feedback_dir = Path(args.feedback_dir)
    repo_root = Path(args.repo_root)
    tpl_path = Path(args.template)
    issues: list[str] = []

    # ⓪ payload 展开（只补缺；旧 create 参数表末行 --payload feedback_candidate）
    payload_rc = _apply_payload(args)
    if payload_rc is not None:
        return payload_rc

    # ① 参数/判据机械校验（旧 Gate Check create）
    simple_required = {
        "from": args.from_stage, "to": args.to_stage, "severity": args.severity,
        "issue_type": args.issue_type, "title": args.title,
        "origin_command": args.origin_command, "origin_artifact": args.origin_artifact,
        "evidence": list(args.evidence or []), "why_not_local_fix": args.why_not_local_fix,
    }
    for k, v in simple_required.items():
        if not v:
            issues.append(f"missing required param: --{k.replace('_', '-')}")
    layer = args.root_cause_layer
    if layer not in F.VALID_ROOT_CAUSE_LAYERS:
        issues.append(f"--root-cause-layer must be one of {sorted(F.VALID_ROOT_CAUSE_LAYERS)}")
    elif args.severity in F.VALID_SEVERITIES:
        _check_layer(layer, list(args.upstream_artifact or []), list(args.upstream_id or []),
                     list(args.tooling_target or []), tuple(args.tooling_target_prefixes or ()),
                     args.why_not_local_fix, issues)
    if args.severity in F.BLOCKING_SEVERITIES and not (args.blocked_stage or args.blocked_artifact):
        issues.append("severity=blocking|major requires --blocked-stage or --blocked-artifact")
    if issues:
        return _fail({"stop": "gate_failed", "issues": issues}, args.json, 2)

    # ② 编号（next-id：当日 NNN 连续递增，禁手编）
    feedback_id = F.next_id_text(feedback_dir, args.date)
    now = F.now()

    # ③ 模板渲染（占位符契约逐字保持）→ 落盘 UF-{id}.md（status=open）
    try:
        tpl = F.read_text(tpl_path)
    except OSError as exc:
        return _fail({"stop": "template_unreadable", "error": str(exc), "template": str(tpl_path)}, args.json, 4)
    values = {
        "feedback_id": feedback_id,
        "TITLE": args.title,
        "SEVERITY": args.severity,
        "ISSUE_TYPE": args.issue_type,
        "ROOT_CAUSE_LAYER": layer,
        "DATETIME": now,
        "ORIGIN_STAGE": args.from_stage,
        "ORIGIN_COMMAND": args.origin_command,
        "ORIGIN_ARTIFACT": args.origin_artifact,
        "ORIGIN_ANCHOR": " / ".join(args.origin_anchor or []),
        "EVIDENCE_SUMMARY": "；".join(args.evidence or []),
        "WHY_NOT_LOCAL_FIX": args.why_not_local_fix,
        "UPSTREAM_STAGE": args.to_stage,
        "UPSTREAM_COMMAND": args.upstream_command or "",
        "UPSTREAM_ARTIFACT": ", ".join(args.upstream_artifact or []),
        "UPSTREAM_ITEM_IDS": ", ".join(args.upstream_id or []),
        "TOOLING_TARGETS": ", ".join(args.tooling_target or []),
        "BLOCKED_STAGE": ", ".join(args.blocked_stage or []),
        "BLOCKED_ARTIFACT": ", ".join(args.blocked_artifact or []),
        "BLOCKING_REASON": args.title,
        "VALIDATION_COMMAND": args.validation_command or "",
    }
    try:
        rendered = _render(tpl, values)
        fm_text, body = F.split_frontmatter(rendered)
        data = F.parse_frontmatter(fm_text)
        # frontmatter 列表由入参填充（模板中为 [] 占位）
        data["feedback_id"] = feedback_id
        data["status"] = "open"
        data["created_at"] = now
        data["updated_at"] = now
        data.setdefault("origin", {})["anchors"] = list(args.origin_anchor or [])
        up = data.setdefault("upstream", {})
        up["artifacts"] = list(args.upstream_artifact or [])
        up["item_ids"] = list(args.upstream_id or [])
        up["tooling_targets"] = list(args.tooling_target or [])
        dn = data.setdefault("downstream", {})
        dn["blocked_stages"] = list(args.blocked_stage or [])
        dn["blocked_artifacts"] = list(args.blocked_artifact or [])
        uf_path = feedback_dir / f"{feedback_id}.md"
        F.save_uf(uf_path, data, body)
    except Exception as exc:  # noqa: BLE001 —— 模板/占位契约破坏 fail loud
        return _fail({"stop": "render_failed", "error": str(exc)}, args.json, 4)

    # ④ 生成物自校验（frontmatter schema + 分层判据，机械可判项）
    data2, _ = F.load_uf(uf_path)
    errs = F.validate_uf_data(data2)
    if errs:
        return _fail({"stop": "uf_validate_failed", "file": str(uf_path), "issues": errs}, args.json, 4)

    # ⑤ 索引确定性重建（禁手编；缺失/损坏同样由本命令重建）
    index = F.write_index(feedback_dir, repo_root)

    payload = {
        "ok": True,
        "feedback_id": feedback_id,
        "file": str(uf_path.relative_to(repo_root)) if uf_path.is_relative_to(repo_root) else str(uf_path),
        "status": "open",
        "root_cause_layer": layer,
        "next_action": "fix",
        "uf_count": len(index.get("items", [])),
    }
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return 0


def _render(text: str, values: dict) -> str:
    """占位符替换：{{NAME}} 与枚举式 {{NAME:a|b|c}} 均替换为值（契约见 templates）。"""
    out = text
    for name, val in values.items():
        out = out.replace("{{" + name + "}}", val)
        out = re.sub(r"\{\{" + re.escape(name) + r":[^{}]*\}\}", lambda m, v=val: v, out)
    return out


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="uf-register", description="登记上游反馈 UF（create 步策略）")
    p.add_argument("--feedback-dir", required=True)
    p.add_argument("--repo-root", required=True)
    p.add_argument("--template", required=True)
    p.add_argument("--tooling-target-prefixes", nargs="*", default=[],
                   help="tooling 修复目标白名单前缀（TOOLING_TARGET_PREFIXES）")
    # create 参数（与旧单体 create 参数表同名同义，连字符→下划线）
    p.add_argument("--from", dest="from_stage", required=True, help="发现问题的下游阶段")
    p.add_argument("--to", dest="to_stage", required=True, help="负责修复的上游阶段")
    p.add_argument("--severity", required=True, choices=sorted(F.VALID_SEVERITIES))
    p.add_argument("--issue-type", dest="issue_type", required=True, choices=sorted(F.VALID_ISSUE_TYPES))
    p.add_argument("--root-cause-layer", dest="root_cause_layer", default="artifact",
                   choices=sorted(F.VALID_ROOT_CAUSE_LAYERS))
    p.add_argument("--title", required=True)
    p.add_argument("--origin-command", dest="origin_command", required=True)
    p.add_argument("--origin-artifact", dest="origin_artifact", required=True)
    p.add_argument("--origin-anchor", dest="origin_anchor", action="append", default=[])
    p.add_argument("--upstream-command", dest="upstream_command", default="")
    p.add_argument("--upstream-artifact", dest="upstream_artifact", action="append", default=[])
    p.add_argument("--upstream-id", dest="upstream_id", action="append", default=[])
    p.add_argument("--tooling-target", dest="tooling_target", action="append", default=[])
    p.add_argument("--blocked-stage", dest="blocked_stage", action="append", default=[])
    p.add_argument("--blocked-artifact", dest="blocked_artifact", action="append", default=[])
    p.add_argument("--evidence", action="append", default=[])
    p.add_argument("--why-not-local-fix", dest="why_not_local_fix", required=True)
    p.add_argument("--validation-command", dest="validation_command", default="")
    p.add_argument("--payload", default="", help="feedback_candidate payload JSON 文件（只补缺；旧 create 参数表末行）")
    p.add_argument("--check-template", dest="check_template", action="store_true",
                   help="只校验模板契约（旧 scan_feedback validate-template 子命令）后退出")
    p.add_argument("--date", default="", help="YYYYMMDD 编号日期前缀（缺省今天；补录旧 UF 时用）")
    p.add_argument("--json", action="store_true")
    return p


def main(argv=None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    # 模板定点自查是独立子命令语义（旧 validate-template）：只吃模板块三参，不要求 create 参数齐备
    if "--check-template" in argv:
        cp = argparse.ArgumentParser(prog="uf-register --check-template",
                                     description="模板契约定点自查（旧 scan_feedback validate-template）")
        cp.add_argument("--template", required=True)
        cp.add_argument("--json", action="store_true")
        return F.cmd_validate_template(cp.parse_args(
            [a for a in argv if a != "--check-template"]))
    args = build_parser().parse_args(argv)
    return run(args)


if __name__ == "__main__":
    sys.exit(main())
