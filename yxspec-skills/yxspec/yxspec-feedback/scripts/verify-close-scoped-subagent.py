#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""scoped-subagent run.py（implement: verify-close，uf-verify 执行档）—— 机械段 + 门控。

旧单体 Step 5 verify 执行档的确定性部分：读 UF → 状态门控（status=fixed）→ 按 origin.stage 与
root_cause_layer 选定验收路径（A 重跑 / B 产物判定 / 半停）→ 拼装核定 brief 落盘 + 算 sha256
（供主 agent 盲派发），或直接吐 `halt`（路径选择有歧义 / 两者都不可得 → 保持 fixed 不流转）。

本脚本**不重跑、不改状态**——真实核定是主 agent 的宿主 subagent 原语动作或主 agent 直跑的确定性命令；
`pass→closed` / `fail→verify_failed` 归 record 槽。

rc 语义：0=机械段完成（--json 吐 path/路径判据/prompt_file+prompt_sha256 或 halt）；
2=门控不过（UF 不存在 / status≠fixed）。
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

# 旧单体【verify 派发表】origin.stage → 验收方式（逐行迁入；数据驱动，魔法值零内嵌）
VERIFY_PATHS = {
    "sqt_auto_test": ("A", "重跑 downstream.validation_command（如对应行为标签的 behave 自动化测试），新 TEST_REPORT 作 evidence"),
    "sqt_script_gen": ("A", "重新 sync_tc + behave，sync_report + TEST_REPORT 作 evidence"),
    "swe_unit_verify": ("A", "重跑对应验证能力，报告作 evidence"),
    "swe_integration_verify": ("A", "重跑对应验证能力，报告作 evidence"),
    "swe_arch": ("B", "重跑该阶段 review/gate，或对 fix.fixed_artifacts 做产出物核对（路径 B）"),
    "swe_analysis": ("B", "重跑该阶段 review/gate，或对 fix.fixed_artifacts 做产出物核对（路径 B）"),
    "swe_arch_if": ("B", "重跑该阶段 review/gate，或对 fix.fixed_artifacts 做产出物核对（路径 B）"),
    "swe_coding_plan": ("B", "重跑该阶段 review/gate，或对 fix.fixed_artifacts 做产物核对（路径 B）"),
}
TOOLING_PATH = ("A", "重跑受影响的生成器命令产一份新样本，确认 §2.3 缺陷不再复现（路径 A）；"
                     "无法重跑时核对被改 command/skill/agent 文件是否已落实计划修正（路径 B）")


def _fail(stop: str, issues: list[str], rc: int = 2) -> int:
    print(json.dumps({"ok": False, "stop": stop, "issues": issues}, ensure_ascii=False, indent=2))
    return rc


def run(args) -> int:
    feedback_dir = Path(args.feedback_dir)
    dispatch_root = Path(args.dispatch_root)
    uf_path = feedback_dir / f"{args.uf}.md"

    if not uf_path.exists():
        return _fail("uf_not_found", [f"{uf_path} 不存在"])

    data, _body = F.load_uf(uf_path)
    status = str(data.get("status") or "")
    if status != "fixed":
        return _fail("status_not_verifiable", [f"status={status!r}≠fixed（verify 只允许 fixed 起手）"])

    origin = data.get("origin") if isinstance(data.get("origin"), dict) else {}
    upstream = data.get("upstream") if isinstance(data.get("upstream"), dict) else {}
    downstream = data.get("downstream") if isinstance(data.get("downstream"), dict) else {}
    fix = data.get("fix") if isinstance(data.get("fix"), dict) else {}
    origin_stage = str(origin.get("stage") or "")
    layer = str(upstream.get("root_cause_layer") or "artifact")
    fixed_artifacts = F.normalize_list(fix.get("fixed_artifacts"))
    validation_command = str(args.validation_command or downstream.get("validation_command") or "")

    # 路径选择：tooling 层优先专用方式；否则查派发表；最后回退路径 B；两者都不可得 → 半停
    if layer == "tooling":
        path, how = TOOLING_PATH
    elif origin_stage in VERIFY_PATHS:
        path, how = VERIFY_PATHS[origin_stage]
    elif fixed_artifacts:
        path, how = "B", "无可重跑命令但产物可判定：核对 fix.fixed_artifacts 是否满足 §2.3 期望（路径 B）"
    else:
        print(json.dumps({"ok": True, "halt": True, "halt_reason": "no_verifiable_path",
                          "uf": args.uf, "status_kept": "fixed",
                          "verify_path": "none", "detail": "既无可重跑命令、也无 fixed_artifacts 可判定",
                          "note": "半停询问，不落状态：按 HALF-STOP 格式回报用户（保持 fixed 不流转）"},
                         ensure_ascii=False, indent=2))
        return 0

    if path == "A" and not validation_command:
        print(json.dumps({"ok": True, "halt": True, "halt_reason": "missing_validation_command",
                          "uf": args.uf, "status_kept": "fixed", "verify_path": "A",
                          "detail": "路径 A 需要重跑命令，但 UF 未声明 downstream.validation_command / origin.command",
                          "note": "半停询问验收方式，不落状态（保持 fixed）；或提供 --validation-command 后重跑本步"},
                         ensure_ascii=False, indent=2))
        return 0

    tpl_path = _CELL_ROOT / "assets" / "verify-close-scoped-subagent" / "uf-verify-brief.md.tpl"
    try:
        tpl = tpl_path.read_text(encoding="utf-8")
    except OSError as exc:
        return _fail("brief_template_unreadable", [str(exc), str(tpl_path)])

    def _render(t: str, values: dict) -> str:
        out = t
        for k, v in values.items():
            out = out.replace("{{" + k + "}}", str(v))
        return out

    brief = _render(tpl, {
        "UF_ID": args.uf,
        "STATUS": status,
        "ORIGIN_STAGE": origin_stage,
        "UPSTREAM_STAGE": str(upstream.get("stage") or ""),
        "LAYER": layer,
        "VERIFY_PATH": f"路径 {path} —— {how}",
        "FIXED_ARTIFACTS": ", ".join(fixed_artifacts) or "（空）",
        "VALIDATION_COMMAND": validation_command or "（未声明；路径 A 不可用，请走路径 B 或半停）",
        "UF_PATH": str(uf_path),
        "DISPATCH_DIR": str(dispatch_root),
    })
    dispatch_root.mkdir(parents=True, exist_ok=True)
    brief_path = dispatch_root / f"uf-verify-{args.uf}.md"
    brief_path.write_text(brief, encoding="utf-8")
    sha = hashlib.sha256(brief.encode("utf-8")).hexdigest()

    print(json.dumps({
        "ok": True, "mode": "verify", "uf": args.uf, "status": status,
        "origin_stage": origin_stage, "layer": layer, "verify_path": path, "how": how,
        "fixed_artifacts": fixed_artifacts, "validation_command": validation_command,
        "prompt_file": str(brief_path.resolve()), "prompt_sha256": sha, "prompt_bytes": len(brief.encode("utf-8")),
        "next": "同一条 assistant 消息内派发 subagent（或路径 A 直跑重跑命令）；拿到真实证据后调 record 槽记账",
    }, ensure_ascii=False, indent=2))
    return 0


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="uf-verify-scoped-subagent",
                                description="UF verify 执行档机械段：门控 + 验收路径选择 + 核定 brief 落盘")
    p.add_argument("--uf", required=True, help="UF-ID（如 UF-20260529-001）")
    p.add_argument("--feedback-dir", required=True)
    p.add_argument("--repo-root", required=True)
    p.add_argument("--dispatch-root", required=True, help="核定 brief 落点（project/traceability/dispatch）")
    p.add_argument("--validation-command", default="", help="覆盖/补充 UF 的 downstream.validation_command")
    p.add_argument("--fixed-artifact", action="append", default=[], help="覆盖 UF 的 fix.fixed_artifacts（可选）")
    p.add_argument("--json", action="store_true", help="JSON 输出（默认亦为 JSON）")
    return p


def main(argv=None) -> int:
    return run(build_parser().parse_args(argv))


if __name__ == "__main__":
    sys.exit(main())
