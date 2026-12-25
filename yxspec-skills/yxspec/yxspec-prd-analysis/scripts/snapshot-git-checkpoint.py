#!/usr/bin/env python3
# core/strategies/snapshot/git-checkpoint/run.py
"""git-checkpoint —— 步级快照（全局回溯点）。

每步 post 判定通过后：把**本步产物**（step.io.outputs 投影，渲染期注入 --outputs）单独
git 提交 + 打 run 级 tag，并在 <trace_root>/<stage>/snapshots.md 追加快照行。于是「执行完
第 N 步之后」的仓库状态有一个确定哈希，任何一步都可整仓回溯。

设计约束（与 core 其它策略同口径）：
  - **只 add 本步产物**（--outputs 清单），不碰其它步产物与源码——范围越界即失去步级语义；
  - **永不让 step 失败**：无产物/无变更/不在 git 仓/git 不可用一律记状态行并 rc=0（快照是记录者，
    不是门控；门控归 gate/post）。真异常只在 --strict 下 rc 非零；
  - **append-only**：重跑记新行，不删不改旧行（对齐 ledger 纪律）；
  - 自包含仅 stdlib；路径参数 required=True（零产品默认值）。

用法（step SKILL 由 {{snapshot}} 槽渲染出完整命令行）：
  python3 .../run.py --trace-root project/traceability --stage init --node scan-manifest \
    --outputs "project/inputs/manifest.json"
"""
from __future__ import annotations

import argparse
import datetime
import os
import re
import shlex
import subprocess
import sys
from pathlib import Path

TABLE = "snapshots.md"
_HEADER = ("# 步级快照表 — 全局回溯点\n"
           "| # | 步 | 时间 | 提交 | tag | 变更 | 说明 |\n"
           "|---|---|---|---|---|---|---|\n")
_ZERO = re.compile(r"^0+$")


def _git(repo: Path | None, args: list[str], cwd: Path | None = None) -> subprocess.CompletedProcess:
    """跑 git。repo 缺省时用 cwd 定位（`git -C <repo>` 只在 repo 给出时用）。"""
    base = repo if repo is not None else cwd
    cmd = ["git"] + (["-C", str(base)] if base is not None else []) + args
    try:
        return subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8",
                              errors="replace")
    except (OSError, subprocess.SubprocessError) as e:      # git 不可用（未装/被拦）
        return subprocess.CompletedProcess(cmd, 127, "", str(e))


def _err_tail(probe: subprocess.CompletedProcess) -> str:
    tail = (probe.stderr or probe.stdout).strip().splitlines()
    return tail[-1] if tail else "未知错误"


def locate_repo(explicit: str, cwd: Path) -> tuple[Path | None, str]:
    """定位产物所在的 git 仓。

    定位基准 = **本进程 cwd**（产物相对路径的解析基准，也是各 step CLI 的约定），
    `--repo` 给出时显式覆盖；两者都经 `git rev-parse --show-toplevel` 归一为仓根。
    （不能用 `git -C` 反查：`git -C <cwd> rev-parse` 结果与 cwd 无关，会把仓定位搞错。）
    返回 (仓根 or None, 诊断)。
    """
    probe = _git(None, ["rev-parse", "--show-toplevel"],
                 cwd=Path(explicit).resolve() if explicit else cwd)
    if probe.returncode != 0:
        # 诊断取全量 stderr 首行（非仅末行）：dubious ownership 等 git 拒绝原因就在首行，
        # 只报末行会让「为什么没快照」无从查起（本策略不擅自改 git 全局配置来"修好"它）。
        lines = [ln for ln in (probe.stderr or probe.stdout).strip().splitlines() if ln.strip()]
        return None, (lines[0] if lines else "git rev-parse 失败")
    top = probe.stdout.strip()
    return (Path(top) if top else cwd), ""


def _short(h: str) -> str:
    return "—" if (not h or _ZERO.match(h)) else h[:12]


def _compact_parent(repo: Path) -> str:
    """父提交短哈希（根提交 = 全 0 → 显示 —）。"""
    p = _git(repo, ["rev-parse", "HEAD^"])
    return _short(p.stdout.strip()) if p.returncode == 0 else "—"


def _branch(repo: Path) -> str:
    b = _git(repo, ["symbolic-ref", "--short", "-q", "HEAD"])
    return b.stdout.strip() if b.returncode == 0 and b.stdout.strip() else "(detached)"


def _changed(repo: Path, paths: list[str]) -> list[str]:
    """已暂存且相对 HEAD 有变更的路径（-z：NUL 分隔，文件名含空格/中文亦安全）。"""
    r = _git(repo, ["diff", "--cached", "--name-only", "-z", "--"] + paths)
    return [p for p in r.stdout.split("\0") if p]


def append_row(table: Path, cells: list[str]) -> str:
    """追加一行（首建时写表头）；返回本行序号。"""
    table.parent.mkdir(parents=True, exist_ok=True)
    new = not table.exists()
    num = 0
    if not new:
        try:
            num = len(re.findall(r"^\| ", table.read_text(encoding="utf-8"), re.M)) - 1  # 减表头
        except OSError:
            num = 0
    with open(table, "a", encoding="utf-8") as f:
        if new:
            f.write(_HEADER)
        f.write("| " + " | ".join([str(num + 1)] + cells) + " |\n")
    return str(num + 1)


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="snapshot-git-checkpoint")
    p.add_argument("--trace-root", required=True, help="台账根（project/traceability）")
    p.add_argument("--stage", required=True)
    p.add_argument("--node", required=True, help="本步节点名")
    p.add_argument("--outputs", default="", help="本步产物路径清单（空格分隔，来自 step.io.outputs）")
    p.add_argument("--repo", default="", help="仓库定位覆盖（空 = 当前 cwd 所在 git 仓）")
    p.add_argument("--run-id", default="", help="run 标识覆盖（空 = runs/ 下字典序最新目录名）")
    p.add_argument("--tag", default="true", choices=["true", "false"], help="是否打 git tag")
    p.add_argument("--tag-prefix", default="yxspec", help="tag 前缀（<前缀>/<run_id>/<node>）")
    p.add_argument("--summary", default="", help="本步一句话（写进提交信息正文与表说明）")
    p.add_argument("--strict", action="store_true", help="无快照（no-change/no-repo/error）时 rc 非零")
    args = p.parse_args(argv)

    cwd = Path.cwd()
    trace_dir = Path(args.trace_root) / args.stage
    table = trace_dir / TABLE

    run = args.run_id.strip()
    if not run:
        # 当前 run = runs/ 下字典序最新目录（与 inject / ledger / fault 同一裁决规则，零指针文件）
        runs = trace_dir / "runs"
        cands = sorted(p.name for p in runs.iterdir()
                       if p.is_dir() and p.name.startswith("RUN-")) if runs.is_dir() else []
        run = cands[-1] if cands else ""
    run = run or "unknown"

    paths = shlex.split(args.outputs)
    now = datetime.datetime.now().strftime("%F %T")
    status, note, head, tag = "ok", "", "", ""
    changed: list[str] = []
    repo: Path | None = None

    if not paths:
        status, note = "no-change", "本步无 io.outputs 产物路径，无快照"
    else:
        repo, diag = locate_repo(args.repo, cwd)
        if repo is None:
            status, note = "no-repo", f"未定位到 git 仓（{diag}）——本步无快照"
        else:
            # cwd 与仓根可能不同（工作区是仓的子目录）→ 产物相对路径按 cwd 折算成仓根相对
            try:
                rel = [os.path.relpath((cwd / a).resolve(), repo.resolve()) for a in paths]
            except (OSError, ValueError):
                rel = list(paths)
            add = _git(repo, ["add", "-A", "--"] + rel)
            if add.returncode != 0:
                status, note = "error", f"git add 失败：{_err_tail(add)}"
            else:
                changed = _changed(repo, rel)
                if not changed:
                    status, note = "no-change", "重跑无变更（幂等），不产空提交"
                else:
                    msg = f"snapshot({args.stage}/{args.node}): run {run} — 本步产物 {len(changed)} 项"
                    if args.summary.strip():
                        msg += f"\n\n{args.summary.strip()}"
                    c = _git(repo, ["commit", "-m", msg])
                    if c.returncode != 0:
                        status, note = "error", f"git commit 失败：{_err_tail(c)}"
                    else:
                        head = _git(repo, ["rev-parse", "HEAD"]).stdout.strip()
                        if args.tag == "true":
                            tn = f"{args.tag_prefix}/{run}/{args.node}"
                            if _git(repo, ["tag", "-f", tn, head]).returncode == 0:
                                tag = tn
                            else:
                                note = "tag 打点失败（提交已入库，仅缺 tag）"

    if status != "ok":
        note = note or status
    elif not note:
        br = _branch(repo) if repo is not None else ""
        note = (f"分支 {br}；" if br else "") + "快照=执行完本步之后"
    if args.summary.strip():
        note = f"{args.summary.strip()}；{note}"

    num = append_row(table, [
        args.node, now,
        f"`{_short(head)}`（父 {_compact_parent(repo)}）" if (head and repo is not None) else "—",
        f"`{tag}`" if tag else "—",
        str(len(changed)) if status == "ok" else "—",
        note,
    ])

    if status == "ok":
        print(f"snapshot: {args.node} → {_short(head)}"
              + (f"（tag: {tag}）" if tag else "")
              + f"，本步产物 {len(changed)} 项 → {table}（第 {num} 行）")
    else:
        print(f"snapshot: {args.node} {status} — {note} → {table}（第 {num} 行）")
    return 1 if (args.strict and status != "ok") else 0


if __name__ == "__main__":
    sys.exit(main())
