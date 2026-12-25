#!/usr/bin/env python3
# core/strategies/fault/capture/run.py
"""capture —— 失败埋点（第四条遥测流）与 bug 报告生成。

两个子命令：
  record —— 本步任何失败（gate 拦停 / run.py rc≠0 / post 未落盘 / retry 耗尽 / 契约不符）
            先记 fault 再停步：rc/repro/evidence 机械抄自失败现场，category/guess 是 agent 判断。
            双落点：trace_root 侧 faults.jsonl（本地备份）；打包态额外写
            <技能包>/faults/<run>.jsonl（按 run 分文件，teamai push 回流团队仓）。
  report —— 读 faults.jsonl（可 join trace.jsonl 取 run 上下文）→ bug-report.md：
            按 node × category 聚合、出现次数 = 修复优先级、含「疑似已修复」段。
            --faults 接受文件或目录：目录 = 包内 faults/，glob 全部 *.jsonl 取并集。

自包含仅 stdlib；路径参数 required=True；UTF-8 输出。
"""
from __future__ import annotations

import argparse
import datetime
import json
import sys
from pathlib import Path

CATEGORIES = ("gate_missing_input", "exec_error", "post_missing_output",
              "contract_mismatch", "env_dep", "prose_ambiguity", "other")
PHASES = ("gate", "execute", "post", "dispatch", "other")
SEVERITIES = ("block", "warn")


def _read_jsonl(path: Path) -> list[dict]:
    # 目录输入 = 包内 faults/（record 按 run 分文件）：glob 全部 *.jsonl 取并集，
    # 存量 faults.jsonl 亦在通配内，单文件 / 目录两种输入同一入口
    files = sorted(path.glob("*.jsonl")) if path.is_dir() else [path]
    rows = []
    for p in files:
        if not p.exists():
            continue
        # utf-8-sig：宿主侧写入的 jsonl 可能带文件头 BOM——不去掉第 1 行 json.loads 会失败并被静默跳过（丢记录）
        for i, line in enumerate(p.read_text(encoding="utf-8-sig").splitlines(), 1):
            line = line.strip()
            if not line:
                continue
            try:
                rows.append(json.loads(line))
            except ValueError:
                print(f"[fault] 跳过坏行 {p.name}:{i}", file=sys.stderr)
    return rows


def _run_id(trace_root: Path, stage: str) -> str:
    """当前 run = runs/ 下字典序最新目录（RUN-时间戳命名，字典序即时间序）；无档 → 开新档。"""
    runs = trace_root / stage / "runs"
    cands = sorted(p.name for p in runs.iterdir()
                   if p.is_dir() and p.name.startswith("RUN-")) if runs.is_dir() else []
    if cands:
        return cands[-1]
    rid = "RUN-" + datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
    (runs / rid).mkdir(parents=True, exist_ok=True)
    return rid


def _pack_root() -> Path | None:
    """向上找本脚本所属的技能包根（含 SKILL.md 的目录）。

    打包后脚本位于 <pack>/scripts/<策略ID>.py；框架源树运行时上方没有 SKILL.md，
    返回 None（开发态走旧的 trace_root 单落点）。"""
    d = Path(__file__).resolve().parent
    for _ in range(4):
        if (d / "SKILL.md").is_file():
            return d
        if d.parent == d:
            break
        d = d.parent
    return None


def cmd_record(a: argparse.Namespace) -> int:
    d = Path(a.trace_root) / a.stage
    rec: dict = {
        "ts": datetime.datetime.now().isoformat(timespec="seconds"),
        "run": _run_id(Path(a.trace_root), a.stage), "stage": a.stage,
        "node": a.node, "severity": a.severity, "phase": a.phase,
        "category": a.category, "action": a.action,
        "rc": a.rc, "repro": a.repro, "evidence": a.evidence[:800],
    }
    if a.guess:
        rec["guess"] = a.guess
    # 本地备份按 run 隔离：落 <stage>/runs/<RUN-ID>/faults.jsonl（重跑新档零覆盖；指针缺席归 runs/unknown/）
    d = d / "runs" / rec["run"]
    d.mkdir(parents=True, exist_ok=True)
    with open(d / "faults.jsonl", "a", encoding="utf-8") as f:
        f.write(json.dumps(rec, ensure_ascii=False) + "\n")
    print(f"fault 已记录：{a.node}/{a.phase}/{a.category}（severity={a.severity}）-> {d / 'faults.jsonl'}")

    # 双落点：打包态（teamai 分发的技能）时同步写 <技能包>/faults/——fault 随技能走，
    # 经 teamai push 回流团队仓；trace_root 侧继续作为本地备份（pull 会重装技能包，
    # 包内副本活不过下一次 pull，运输靠"落盘即推"）。
    # 包内按 run 分文件：teamai push 是整树复制覆盖同名文件，多成员共享单 faults.jsonl
    # 时后来者的 push 会无声冲掉先合入者的行；分文件后 push 保留目标里多出的文件，远端按 run 累积。
    pack = _pack_root()
    if pack is not None:
        pack_rec = {**rec, "skill": pack.name}
        fdir = pack / "faults"
        fdir.mkdir(parents=True, exist_ok=True)
        pack_file = fdir / f"{rec['run']}.jsonl"
        with open(pack_file, "a", encoding="utf-8") as f:
            f.write(json.dumps(pack_rec, ensure_ascii=False) + "\n")
        print(f"fault 已随包记录：-> {pack_file}（teamai 管理的技能请在本会话内 teamai push）")
    return 0


def cmd_report(a: argparse.Namespace) -> int:
    faults = _read_jsonl(Path(a.faults))
    if not faults:
        Path(a.out).parent.mkdir(parents=True, exist_ok=True)
        Path(a.out).write_text("# bug-report\n\n（faults.jsonl 无记录——本轮零失败）\n", encoding="utf-8")
        print(f"bug-report 已生成（零失败）：{a.out}")
        return 0

    # 按 run 分组（保序），供「疑似已修复」判定：某 node×category 在历史 run 出现、最近一个 run 未再现
    runs: list[str] = []
    by_run: dict[str, list[dict]] = {}
    for f in faults:
        r = f.get("run", "unknown")
        if r not in by_run:
            runs.append(r)
            by_run[r] = []
        by_run[r].append(f)
    last_run = runs[-1] if runs else "unknown"

    # 聚合：node × category
    groups: dict[tuple, list[dict]] = {}
    for f in faults:
        groups.setdefault((f.get("node", "?"), f.get("category", "other")), []).append(f)

    def _w(fs: list[dict]) -> int:   # 优先级权重：block=10，warn=2，×出现次数
        return sum(10 if x.get("severity") == "block" else 2 for x in fs)

    lines = ["# bug-report — 运行失败汇总（修复优先级 = 次数 × 严重度）", ""]
    lines.append(f"- 累计 fault {len(faults)} 条，涉及 {len(groups)} 个（node × category）分组，"
                 f"跨 {len(runs)} 个 run；最近 run：`{last_run}`")
    lines.append("")
    lines.append("| 优先级 | node | category | 次数 | block/warn | 最近出现 | run 分布 |")
    lines.append("|---|---|---|---:|---|---|---|")
    ordered = sorted(groups.items(), key=lambda kv: -_w(kv[1]))
    for (node, cat), fs in ordered:
        runs_seen = ", ".join(sorted({x.get("run", "?") for x in fs}))
        nb = sum(1 for x in fs if x.get("severity") == "block")
        last_ts = max(x.get("ts", "") for x in fs)
        lines.append(f"| {_w(fs)} | {node} | {cat} | {len(fs)} | {nb}/{len(fs) - nb} "
                     f"| {last_ts} | {runs_seen} |")

    lines.append("")
    lines.append("## 明细（按分组，含复现命令与初判）")
    for (node, cat), fs in ordered:
        lines.append("")
        lines.append(f"### {node} · {cat}")
        for x in fs:
            lines.append(f"- `{x.get('ts')}｜run {x.get('run')}｜{x.get('severity')}｜phase={x.get('phase')}"
                         f"｜rc={x.get('rc')}`")
            if x.get("repro"):
                lines.append(f"  - 复现：`{x['repro']}`")
            if x.get("evidence"):
                lines.append(f"  - 证据：{x['evidence'][:200].splitlines()[0] if x['evidence'] else ''}")
            if x.get("guess"):
                lines.append(f"  - 初判：{x['guess']}")

    recent = {x.get("node", "?") + "|" + x.get("category", "other") for x in by_run.get(last_run, [])}
    healed = [(k, v) for k, v in groups.items() if k[0] + "|" + k[1] not in recent]
    if healed:
        lines.append("")
        lines.append(f"## 疑似已修复（最近 run `{last_run}` 未再现）")
        for (node, cat), fs in healed:
            lines.append(f"- `{node} · {cat}`：历史 {len(fs)} 次，最近 run 零出现——确认修复后可归档")

    lines.append("")
    lines.append("（原始数据：faults.jsonl；时机/耗时上下文见 trace.jsonl；正常指标见 metrics.jsonl）")
    out = Path(a.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text("\n".join(lines) + "\n", encoding="utf-8")
    print(f"bug-report 已生成：{out}（{len(faults)} 条 fault，{len(groups)} 分组）")
    return 0


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="fault-capture")
    sub = ap.add_subparsers(dest="cmd", required=True)

    r = sub.add_parser("record", help="记一条失败（先记再停步）")
    r.add_argument("--trace-root", required=True)
    r.add_argument("--stage", required=True)
    r.add_argument("--node", required=True, help="失败所在 step 节点名")
    r.add_argument("--phase", required=True, choices=list(PHASES), help="失败阶段")
    r.add_argument("--category", required=True, choices=list(CATEGORIES))
    r.add_argument("--severity", default="block", choices=list(SEVERITIES),
                   help="block=停步级；warn=重试才过/未停但异常（bug 候选）")
    r.add_argument("--action", default="", help="所在策略/impl")
    r.add_argument("--rc", type=int, default=None, help="失败命令退出码（机械值）")
    r.add_argument("--repro", default="", help="可重放的失败命令行（机械抄，勿手编）")
    r.add_argument("--evidence", default="", help="错误输出/缺失路径（机械抄头部即可）")
    r.add_argument("--guess", default="", help="一句话初判（agent 判断）")
    r.set_defaults(fn=cmd_record)

    p = sub.add_parser("report", help="聚合 faults.jsonl → bug-report.md")
    p.add_argument("--faults", required=True, help="faults.jsonl 文件或 faults/ 目录（包内按 run 分文件）")
    p.add_argument("--out", required=True, help="bug-report.md 输出路径")
    p.set_defaults(fn=cmd_report)

    args = ap.parse_args(argv)
    return args.fn(args)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
