#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""scoped-subagent run.py（implement: fix-dispatch，uf-fix 执行档）—— 机械段 + 门控。

旧单体 Step 4 fix 执行档的确定性部分：读 UF → 状态门控 → 根因分层分流 →
① artifact 层：查派发表路由修复能力 → 拼装派发 brief 落盘 → 算 sha256（供主 agent 盲派发）；
② tooling 层：生成修改计划骨架落盘 → 强制 HALT（批准前不改任何工具文件）；
③ record-only 记账档：同样先过 `--check` 门控，再由 record 槽记账。

本脚本**不派发、不编辑任何目标文件**——派发是主 agent 的宿主 subagent 原语动作（行为指令见 strategy.md），
状态流转/半停决策/审核门独占归主 agent。

rc 语义：0=机械段完成（--json 吐 mode/路径/sha256/计数，主 agent 据此派发或 HALT）；
2=门控不过（UF 不存在 / status 不在 {open,verify_failed} / artifact 层缺 item_ids / tooling 层缺 targets）。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

_CELL = Path(__file__).resolve().parent
_CELL_ROOT = _CELL.parent          # 策略 cell 根（scripts/ 的上一级）——assets/ 在此
sys.path.insert(0, str(_CELL / "ops"))

import feedback_ops as F  # noqa: E402  （scan_feedback.py 收编件副本，与命令级单源逐字同源）

FIXABLE_STATUSES = ("open", "verify_failed")


def _fail(stop: str, issues: list[str], as_json: bool, rc: int = 2) -> int:
    payload = {"ok": False, "stop": stop, "issues": issues}
    if as_json:
        print(json.dumps(payload, ensure_ascii=False, indent=2))
    else:
        print(f"[STOP] {stop}")
        for i in issues:
            print(f"  - {i}")
    return rc


def _norm_list(v) -> list[str]:
    return F.normalize_list(v)


def _render_tpl(text: str, values: dict) -> str:
    out = text
    for k, v in values.items():
        out = out.replace("{{" + k + "}}", str(v))
    return out


def run(args) -> int:
    feedback_dir = Path(args.feedback_dir)
    repo_root = Path(args.repo_root)
    dispatch_root = Path(args.dispatch_root)
    uf_path = feedback_dir / f"{args.uf}.md"

    if not uf_path.exists():
        return _fail("uf_not_found", [f"{uf_path} 不存在"], args.json)

    data, _body = F.load_uf(uf_path)
    status = str(data.get("status") or "")
    if status not in FIXABLE_STATUSES:
        return _fail("status_not_fixable",
                     [f"status={status!r} 不在 {list(FIXABLE_STATUSES)}（fix 只允许 open|verify_failed 起手）"],
                     args.json)

    origin = data.get("origin") if isinstance(data.get("origin"), dict) else {}
    upstream = data.get("upstream") if isinstance(data.get("upstream"), dict) else {}
    downstream = data.get("downstream") if isinstance(data.get("downstream"), dict) else {}
    layer = str(upstream.get("root_cause_layer") or "artifact")
    upstream_stage = str(upstream.get("stage") or "")
    item_ids = _norm_list(upstream.get("item_ids"))
    upstream_artifacts = _norm_list(upstream.get("artifacts"))
    tooling_targets = _norm_list(upstream.get("tooling_targets"))

    if args.mode == "record-only":
        # 记账档：门控同执行档（状态 + 真实改动文件由调用方传入），只回报可记账
        if not args.fixed_artifact:
            return _fail("missing_fixed_artifact", ["--fixed-artifact ≥1（记账档必填，真实改动文件）"], args.json)
        print(json.dumps({"ok": True, "mode": "record-only", "uf": args.uf, "status": status,
                          "layer": layer, "fixed_artifacts": list(args.fixed_artifact),
                          "next": "调 record 槽记账落 fixed"}, ensure_ascii=False, indent=2))
        return 0

    # ── 执行档 · 分支 B：tooling 层 → 计划-审核门（强制 HALT）─────────────────────────
    if layer == "tooling":
        if not tooling_targets:
            return _fail("missing_tooling_targets",
                         ["root_cause_layer=tooling 须有 upstream.tooling_targets（生成器定义文件）"], args.json)
        plan_dir = Path(args.plan_dir)
        plan_path = plan_dir / f"{args.uf}-fix-plan.md"
        if plan_path.exists() and not args.force:
            print(json.dumps({"ok": True, "mode": "tooling-plan", "halt": True, "halt_reason": "plan_exists",
                              "plan": str(plan_path), "status_kept": status,
                              "note": "计划已存在，保持 HALT：等人工批准；批准后人工编辑工具文件，再跑 record 槽记账"},
                             ensure_ascii=False, indent=2))
            return 0
        tpl_path = _CELL_ROOT / "assets" / "fix-dispatch-scoped-subagent" / "uf-tooling-plan.md.tpl"
        try:
            tpl = tpl_path.read_text(encoding="utf-8")
        except OSError as exc:
            return _fail("plan_template_unreadable", [str(exc), str(tpl_path)], args.json, rc=2)
        body = _render_tpl(tpl, {
            "UF_ID": args.uf,
            "STATUS": status,
            "ORIGIN_STAGE": str(origin.get("stage") or ""),
            "UPSTREAM_STAGE": upstream_stage,
            "UF_PATH": str(uf_path),
            "TOOLING_TARGETS": "\n".join(f"  - {t}" for t in tooling_targets) or "  - （无）",
        })
        plan_dir.mkdir(parents=True, exist_ok=True)
        plan_path.write_text(body, encoding="utf-8")
        target_hashes = {}
        for t in tooling_targets:
            tp = Path(t)
            target_hashes[t] = (hashlib.sha256(tp.read_bytes()).hexdigest()[:16] if tp.is_file() else "missing")
        print(json.dumps({"ok": True, "mode": "tooling-plan", "halt": True,
                          "halt_reason": "await_human_approval",
                          "plan": str(plan_path), "tooling_targets": tooling_targets,
                          "target_hashes": target_hashes, "status_kept": status,
                          "note": "强制人工审核门：批准前不触碰任何工具文件、状态不流转；"
                                  "批准后人工编辑 → 跑 uf-fix record 槽（--plan-summary/--plan-approved-at）落 fixed"},
                         ensure_ascii=False, indent=2))
        return 0

    # ── 执行档 · 分支 A：artifact 层 → 查派发表 + 拼装 brief（盲派发用）──────────────
    if not item_ids:
        return _fail("missing_item_ids", ["root_cause_layer=artifact 须有 upstream.item_ids（scoped 修复范围）"],
                     args.json)
    if args.scope:
        scope = args.scope
    else:
        scope = "item_ids = " + ", ".join(item_ids) + "（叠加 UF 正文 §2.3 期望修复结果）"

    try:
        table = json.loads(Path(args.dispatch_table).read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        return _fail("dispatch_table_unreadable", [str(exc), str(args.dispatch_table)], args.json, rc=2)
    entry = next((e for e in table.get("entries", []) if e.get("upstream_stage") == upstream_stage), None)
    if entry is None:
        print(json.dumps({"ok": False, "stop": "no_fix_command", "fallback": table.get("fallback", "record-only"),
                          "fallback_hint": table.get("fallback_hint", ""),
                          "issues": [f"upstream.stage={upstream_stage!r} 不在 fix 派发表 → 回退记账档，提示人工修复"]},
                         ensure_ascii=False, indent=2))
        return 2
    fix_command = str(entry.get("fix_command") or "")
    if entry.get("alt"):
        fix_command = " / ".join([fix_command, *[str(a) for a in entry["alt"]]])

    tpl_path = _CELL_ROOT / "assets" / "fix-dispatch-scoped-subagent" / "uf-fix-brief.md.tpl"
    try:
        tpl = tpl_path.read_text(encoding="utf-8")
    except OSError as exc:
        return _fail("brief_template_unreadable", [str(exc), str(tpl_path)], args.json, rc=2)
    brief = _render_tpl(tpl, {
        "UF_ID": args.uf,
        "STATUS": status,
        "ORIGIN_STAGE": str(origin.get("stage") or ""),
        "UPSTREAM_STAGE": upstream_stage,
        "FIX_COMMAND": fix_command,
        "SCOPE": scope,
        "UF_PATH": str(uf_path),
        "UPSTREAM_ARTIFACTS": ", ".join(upstream_artifacts) or "（空）",
        "UPSTREAM_ITEM_IDS": ", ".join(item_ids),
        "VALIDATION_COMMAND": str(downstream.get("validation_command") or "（未声明）"),
        "DISPATCH_DIR": str(dispatch_root),
    })
    dispatch_root.mkdir(parents=True, exist_ok=True)
    brief_path = dispatch_root / f"uf-fix-{args.uf}.md"
    brief_path.write_text(brief, encoding="utf-8")
    sha = hashlib.sha256(brief.encode("utf-8")).hexdigest()

    print(json.dumps({
        "ok": True, "mode": "artifact-scoped", "uf": args.uf, "status": status,
        "upstream_stage": upstream_stage, "fix_command": fix_command,
        "item_ids": item_ids, "scope": scope,
        "prompt_file": str(brief_path.resolve()), "prompt_sha256": sha, "prompt_bytes": len(brief.encode("utf-8")),
        "record_trace": f"{dispatch_root}/{args.uf}.invocation.json",
        "next": "同一条 assistant 消息内派发 subagent；回报 ok + 真实改动文件后调 record 槽记账落 fixed",
    }, ensure_ascii=False, indent=2))
    return 0


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="uf-fix-scoped-subagent",
                                description="UF fix 执行档机械段：门控 + 派发表路由 + brief/plan 落盘")
    p.add_argument("--uf", required=True, help="UF-ID（如 UF-20260529-001）")
    p.add_argument("--feedback-dir", required=True)
    p.add_argument("--repo-root", required=True)
    p.add_argument("--mode", default="execute", choices=["execute", "record-only"],
                   help="execute=执行档（默认，旧单体默认行为）；record-only=记账档门控")
    p.add_argument("--dispatch-table", required=True, help="fix 派发表 JSON（assets/fix-dispatch-table.json）")
    p.add_argument("--dispatch-root", required=True, help="派发 brief 落点（project/traceability/dispatch）")
    p.add_argument("--plan-dir", required=True, help="tooling 修改计划落点（project/feedback/plans）")
    p.add_argument("--scope", default="", help="覆盖默认 scope（默认取 upstream.item_ids + §2.3 期望）")
    p.add_argument("--fixed-artifact", action="append", default=[], help="记账档门控：真实改动文件（≥1）")
    p.add_argument("--force", action="store_true", help="已存在 plan 时重写（默认：存在即保持 HALT）")
    p.add_argument("--json", action="store_true", help="JSON 输出（默认亦为 JSON）")
    return p


def main(argv=None) -> int:
    return run(build_parser().parse_args(argv))


if __name__ == "__main__":
    sys.exit(main())
