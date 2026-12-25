#!/usr/bin/env python3
"""gate_coding_verify.py — swe-coding-verify / swe-coding-verify-pc 编排命令前置门禁 CLI

由两个编排命令在各阶段 skill 调用前调用（非全局 Hook）：
  python3 gate_coding_verify.py --flow verify|verify-pc --gate plan|run|report
  rc=0 → 前置产物齐备，放行进入该阶段；
  rc=2 → 前置产物缺失，stderr 给原因，编排命令据此停止。

嵌入式 verify 与 PC verify-pc 是同一验证流程的双平台变体，共用本脚本，
以 --flow 选产物路径前缀，避免双份重复实现。

门禁表（纯存在性检查；语义门槛 done>0 / 审查通过由 plan skill 内委托的
共享 gate_check.py --command verify 承担，两层不重复）：
  flow=verify（产物根 project/tasks/coding-verify/）
    plan  : coding-plan-index.md 存在
    run   : coding-verify-plan.md 存在（plan 阶段产物）
    report: coding-verify/.spawn/run_state.json 存在（run 阶段产物）
  flow=verify-pc（产物根 project/tasks/coding-verify-pc/）
    plan  : coding-plan-index.md 存在
    run   : coding-verify-pc/g1_keywords.txt 存在（plan 阶段产物）
    report: coding-verify-pc/.spawn/run_state.json 存在（run 阶段产物）

确定性门禁，触发点在编排命令内部；各 skill description 前置产物约束为软兜底。
"""
import os
import argparse
import sys
from pathlib import Path

def _bdir() -> str:
    """F' §4.3 当前批次目录（coding-{seq}/）；无批次返回空串。coding_batch.py 与本脚本同目录（v1 包 scripts/ 承载）。"""
    try:
        import subprocess
        cb = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'coding_batch.py')
        r = subprocess.run(
            [sys.executable, cb, 'current-batch', '--root', '.'],
            capture_output=True, text=True, encoding='utf-8')
        b = r.stdout.strip()
        return f'project/tasks/coding-{b}' if b else ''
    except Exception:
        return ''


def _resolve(batch_rel: str, legacy: str) -> str:
    """F' §4.3 批次为权威：批次目录存在时返回批次路径（存在性由调用方判，不回退
    legacy 避免陈旧残留误判）；无批次目录回退 legacy（首次兼容）。"""
    b = _bdir()
    if b:
        return f'{b}/{batch_rel}'
    return legacy


FLOWS = {
    "verify": {
        "name": "嵌入式编码验证",
        "run_input": ("verify/coding-verify-plan.md", "project/tasks/coding-verify/coding-verify-plan.md"),
        "run_state": ("verify/.spawn/run_state.json", "project/tasks/coding-verify/.spawn/run_state.json"),
        "plan_missing_hint": "先完成 swe-coding-verify-plan 生成验证计划矩阵",
        "run_missing_hint": "先完成 swe-coding-verify-run 设备级验证",
    },
    "verify-pc": {
        "name": "PC 编码验证",
        "run_input": ("verify-pc/g1_keywords.txt", "project/tasks/coding-verify-pc/g1_keywords.txt"),
        "run_state": ("verify-pc/.spawn/run_state.json", "project/tasks/coding-verify-pc/.spawn/run_state.json"),
        "plan_missing_hint": "先完成 swe-coding-verify-pc-plan 生成 G1 启动组关键词",
        "run_missing_hint": "先完成 swe-coding-verify-pc-run PC 运行时验证",
    },
}


def g_plan(flow: str) -> tuple:
    """plan 阶段入口：编码计划总索引存在（done 模块/审查由 skill 内 gate_check.py 查）。"""
    idx = _resolve('coding-plan-index.md', 'project/tasks/coding-plan/coding-plan-index.md')
    if not Path(idx).is_file():
        return False, f"前置产物缺失：无 {idx}（先执行  旧斜杠入口 swe-coding-do）"
    return True, ""


def g_run(flow: str) -> tuple:
    """run 阶段入口：plan 阶段产物（验证计划/G1 关键词）存在。"""
    f = FLOWS[flow]
    ri = _resolve(*f["run_input"])
    if not Path(ri).is_file():
        return False, f"前置产物缺失：无 {ri}（{f['plan_missing_hint']}）"
    return True, ""


def g_report(flow: str) -> tuple:
    """report 阶段入口：run 阶段产物 run_state.json 存在（run 首步 init-run-state 必产）。"""
    f = FLOWS[flow]
    rs = _resolve(*f["run_state"])
    if not Path(rs).is_file():
        return False, f"前置产物缺失：无 {rs}（{f['run_missing_hint']}）"
    return True, ""


GATES = {
    "plan": g_plan,
    "run": g_run,
    "report": g_report,
}


def main() -> int:
    ap = argparse.ArgumentParser(
        description="swe-coding-verify / verify-pc 编排命令前置门禁 CLI"
    )
    ap.add_argument("--flow", required=True, choices=["verify", "verify-pc"],
                    help="验证流程：verify=嵌入式目标板，verify-pc=PC Twins")
    ap.add_argument("--gate", required=True, choices=["plan", "run", "report"],
                    help="检查对应阶段的入口前置产物")
    args = ap.parse_args()
    ok, reason = GATES[args.gate](args.flow)
    if ok:
        return 0
    print(
        f"[gate_coding_verify] BLOCK flow={args.flow} 阶段「{args.gate}」"
        f"前置门禁失败：{reason}",
        file=sys.stderr,
    )
    return 2  # rc=2 → 编排命令据此停止


if __name__ == "__main__":
    sys.exit(main())
