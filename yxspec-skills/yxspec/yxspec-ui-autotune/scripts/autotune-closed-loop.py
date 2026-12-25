#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""run.py — closed-loop（ui-autotune 渲染检测偏差 + 门控修复闭环，autotune）

源内容权威：`scripts/engine/` 内 4 个引擎脚本（源 scripts/autotune-engine/ 逐字节副本）+
`references/autotune-engine.md`（流水线 / spec schema / 适配器契约 / 已知限制）。
本脚本 = 源 `ui_pos_loop.sh`（bash 闭环编排器）的**逐逻辑搬运**（本仓运行环境无 bash；两套编排器并存
会造成「谁是真单源」漂移），另加源 Worker Step 1/4/5 的预检、改动审计与摘要落盘。

## 源 ui_pos_loop.sh 语义对账（逐段）

| 源 loop.sh 段 | 本脚本 |
|---|---|
| 参数解析（screen/--spec/--detect/--fix/--apply/--iters/--tol/--adapter/--root/--report） | argparse 同名参数（路径值由 strategy.md 经 config 传入） |
| `--spec` 必填且存在否则 exit 2 | 预检 rc=2（硬阻塞） |
| 适配器加载 + `declare -F autotune_snapshot/dump` 预检 + 缺则 exit 2 | `_shell_probe()`（bash 源适配器后列函数）；缺失 rc=2，**不静默降级** |
| `--detect auto` → 有 dump 用 lvgl，否则 pixel；`lvgl` 无 dump 则 exit 2 | 同语义（预检段） |
| fix-map 路径 = spec.fixmap 相对 root 归一 | 同语义 |
| 迭代循环 1..iters：dump/shot → detect → diff → 计数 → 收敛判定 | 同序（`--iters` 剥魔法值：必须 ≥1，0/负 = rc=2 而非静默空跑） |
| `shifted == 0` 即停迭代（MISMATCH/DUP/MISSING 非坐标问题，停迭代待人工核） | 同语义 |
| `FIX != 1` → 仅报告即停 | 同语义 |
| `--apply`：fix --apply → 有 `^## .*dx=` 才 `autotune_build`，否则停迭代（防空转重编译） | 同语义（`_patch_edits()`） |
| 无 `--apply`：dry-run 出补丁即停 | 同语义 |
| 循环后若 `FIX_APPLIED=1` → 终编译 | 同语义 |
| 逐元素实时判定清单（OK→SHIFTED→MISSING→ID_MISMATCH→ID_DUP 排序，带 Δ） | `_per_element_lines()`：终端打印 + 写进报告「逐元素判定」节 |
| 终报告（时间/通道/容差/迭代/模式/各迭代行/末次偏差全文/结论） | 报告落 `--report`（源工程根 `<root>/ui-autotune-report.md` → 运行态三分区 `project/inputs/ui-autotune/`） |
| `exit 0` 收敛（四计数全 0）/ `exit 1` 未收敛 | rc `0` 收敛 / `1` 未收敛（**非停步**，报告已落盘待人工核）|

另加（源 Worker role prompt 的落位，非引擎逻辑）：Gate Check 第 5 项（apply 前 `git diff --stat` 基线）、
Step 4 收敛核对与改动审计（`git diff --name-only` vs 补丁登记文件）、Step 5 报告与结构化摘要
（`run-summary.json`，源「返回摘要」契约）。

CLI::

    python3 run.py --root <dir> --spec-file <spec.json> --out-dir <dir> --runtime-dir <dir> \\
        --report <report.md> --summary <summary.json> --screen <key> --adapter <file.sh> \\
        --adapter-shell bash --detect auto --iters 3 --tol 8 [--fix] [--apply] \\
        --coding-guide <SKILL.md> [--json]

退出码：
  0  收敛（或本轮为规格通道调用 → 自跳）
  1  完成但未收敛（报告 / 偏差 / 补丁已落盘——**非停步**，按结论人工核；源 loop.sh exit 1 同语义）
  2  硬阻塞停步（spec 缺失 / 适配器缺失或能力不足 / iters 非法 / 适配器加载器不可用）
  3  引擎或适配器执行失败（渲染 / 检测 / 偏差 / 修复 / 重编译非零退出）→ 停步上报
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from datetime import datetime
from pathlib import Path

EXIT_OK = 0
EXIT_UNCONVERGED = 1
EXIT_BLOCK = 2
EXIT_ENGINE = 3

ENGINE_DIR = Path(__file__).resolve().parent / "engine"

# bash 源适配器后列已实现函数（源 loop.sh `declare -F` 同判据）
PROBE_SCRIPT = '. "$1" || exit 9\nfor f in autotune_snapshot autotune_dump autotune_build; do\n  declare -F "$f" >/dev/null 2>&1 && echo "$f"\ndone'
# bash 源适配器后调用 <func> <args...>
CALL_SCRIPT = '. "$1" || exit 9\nf="$2"; shift 2; "$f" "$@"'

VERDICT_ORDER = {"OK": 0, "SHIFTED": 1, "MISSING": 2, "IDENTITY_MISMATCH": 3, "IDENTITY_DUP": 4}
VERDICT_TAG = ("OK", "SHIFTED", "MISSING", "ID_MISMATCH", "ID_DUP")


def _emit(payload: dict, as_json: bool) -> None:
    if as_json:
        print(json.dumps(payload, ensure_ascii=False, indent=2))


def _now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def _engine(script: str, eargs: list[str]) -> tuple[int, str, str]:
    path = ENGINE_DIR / script
    if not path.is_file():
        return EXIT_ENGINE, "", f"引擎脚本缺失: {path}（本 cell scripts/engine/，随 cell 自包含）"
    proc = subprocess.run([sys.executable, str(path), *eargs],
                          capture_output=True, text=True, encoding="utf-8", errors="replace")
    return proc.returncode, proc.stdout or "", proc.stderr or ""


def _shell(shell: str, script: str, argv: list[str]) -> tuple[int, str, str]:
    """`<shell> -c <script> ui-autotune <argv...>`（适配器为 bash 函数库——源契约）。"""
    try:
        proc = subprocess.run([shell, "-c", script, "ui-autotune", *argv],
                              capture_output=True, text=True, encoding="utf-8", errors="replace")
    except FileNotFoundError:
        return EXIT_BLOCK, "", (f"适配器加载器不可用: {shell}（--adapter-shell；"
                                "适配器是 bash 函数库，Windows 下需 git-bash / wsl 且其 bash 在 PATH）")
    return proc.returncode, proc.stdout or "", proc.stderr or ""


def _adapter_funcs(shell: str, adapter: str) -> tuple[int, set[str], str]:
    rc, out, err = _shell(shell, PROBE_SCRIPT, [adapter])
    if rc != 0:
        return rc, set(), err or out
    return 0, {ln.strip() for ln in out.splitlines() if ln.strip()}, ""


def _adapter_call(shell: str, adapter: str, func: str, *cargs: str) -> tuple[int, str]:
    rc, out, err = _shell(shell, CALL_SCRIPT, [adapter, func, *cargs])
    return rc, (err or out).strip()


def _git(root: str, *gargs: str) -> tuple[int, str]:
    try:
        proc = subprocess.run(["git", "-C", root, *gargs], capture_output=True,
                              text=True, encoding="utf-8", errors="replace")
    except FileNotFoundError:
        return 127, "git 不可用"
    return proc.returncode, (proc.stdout or proc.stderr or "").strip()


def _per_element_lines(dev: dict) -> list[str]:
    """逐元素判定清单（源 loop.sh 内联 python 段同口径：OK→SHIFTED→MISSING→ID_* 排序）。"""
    lines: list[str] = []
    for v in sorted(dev.get("deviations") or [], key=lambda x: VERDICT_ORDER.get(x.get("verdict"), 9)):
        vid = v.get("verdict", "?")
        tag = VERDICT_TAG[VERDICT_ORDER[vid]] if vid in VERDICT_ORDER else vid

        def pt(a: dict | None) -> str:
            return "(%g,%g)" % (a["x"], a["y"]) if a else "—"

        exp, act = pt(v.get("expected_anchor")), pt(v.get("actual_anchor"))
        reason = (v.get("reason") or "").strip()
        if vid == "SHIFTED":
            lines.append("      · %-24s %-10s exp%s act%s  Δ=(%+g,%+g)" %
                         (v.get("id"), tag, exp, act, v.get("dx", 0), v.get("dy", 0)))
        elif vid == "OK":
            lines.append("      · %-24s %-10s %s" % (v.get("id"), tag, act))
        else:
            lines.append("      · %-24s %-10s %s%s" %
                         (v.get("id"), tag, act if v.get("found") else exp,
                          ("  " + reason[:80]) if reason else ""))
    return lines


def _patch_edits(patch_path: Path) -> tuple[list[str], int]:
    """补丁「实际编辑」登记（源 loop.sh：`grep -q '^## .*dx='` 才重编译）+ 跳过项计数。"""
    if not patch_path.is_file():
        return [], 0
    edits, skipped, in_skip = [], 0, False
    for ln in patch_path.read_text(encoding="utf-8").splitlines():
        if ln.startswith("## 跳过"):
            in_skip = True
            continue
        if in_skip and ln.startswith("- "):
            skipped += 1
            continue
        m = re.match(r"^##\s+(\S+)\s+\((.+)\)\s+dx=", ln)
        if m:
            edits.append(m.group(2))
    return edits, skipped


def _own_rels(root: str, dirs: list[str]) -> set[str]:
    """本步自身产物落点相对工程根的 posix 路径（夹带检查须排除自身留痕/产物）。"""
    out: set[str] = set()
    for d in dirs:
        try:
            out.add(Path(d).resolve().relative_to(Path(root).resolve()).as_posix())
        except ValueError:
            pass
    return out


def _under(p: str, rel: str) -> bool:
    pp = p.replace("\\", "/").lstrip("./")
    return pp == rel or pp.startswith(rel + "/")


def main() -> int:
    ap = argparse.ArgumentParser(description="ui-autotune 闭环（autotune）")
    ap.add_argument("--root", required=True, help="工程根（spec/fix-map 相对路径基准）")
    ap.add_argument("--spec-file", required=True, help="位置规格 spec.json")
    ap.add_argument("--fixmap-file", required=True,
                    help="fix-map 落点（spec 未声明 fixmap 时的回落路径——源 loop.sh 无此回落，见 strategy.md）")
    ap.add_argument("--out-dir", required=True, help="流程产物落点（报告 / 摘要）")
    ap.add_argument("--runtime-dir", required=True, help="留痕落点（检测/偏差/补丁/基线）")
    ap.add_argument("--report", required=True, help="终报告输出路径")
    ap.add_argument("--summary", required=True, help="结构化摘要输出路径")
    ap.add_argument("--screen", default="", help="目标屏 key（空 = 本轮非闭环调用，本步自跳）")
    ap.add_argument("--adapter", required=True, help="适配器脚本（默认 <root>/scripts/ui_autotune_adapter.sh）")
    ap.add_argument("--adapter-shell", required=True, help="适配器加载器（源契约 = bash）")
    ap.add_argument("--detect", default="auto", choices=["auto", "pixel", "lvgl"], help="检测通道")
    ap.add_argument("--fix", action="store_true", help="开启修复段（否则只出偏差报告）")
    ap.add_argument("--apply", action="store_true", help="门控：真正改码 + 重编译（须与 --fix 同用）")
    ap.add_argument("--iters", type=int, required=True, help="最大迭代（源默认 3；必须 ≥1）")
    ap.add_argument("--tol", type=float, required=True, help="判定 SHIFTED 的质心容差 px（源默认 8）")
    ap.add_argument("--coding-guide", default="", help="apply 改 .c 时的工程编码规则（宿主技能库按名加载）")
    ap.add_argument("--json", action="store_true", help="以 JSON 打印计数（台账数据源）")
    args = ap.parse_args()

    if sys.stdout.encoding and sys.stdout.encoding.lower() != "utf-8":
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")

    out_dir, runtime_dir = Path(args.out_dir), Path(args.runtime_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    runtime_dir.mkdir(parents=True, exist_ok=True)
    report_path = Path(args.report)
    spec_path = Path(args.spec_file)
    engine_missing = [s for s in ("ui_pos_detect.py", "ui_pos_diff.py", "ui_pos_fix.py")
                      if not (ENGINE_DIR / s).is_file()]

    # ── 本轮 mode（读 spec-prep 登记；缺失自足：按自身调用参数判定）──────────────────
    prep_reg, channel = {}, ""
    reg_path = runtime_dir / "spec-prep.json"
    if reg_path.is_file():
        try:
            prep_reg = json.loads(reg_path.read_text(encoding="utf-8"))
            channel = str(prep_reg.get("channel") or "")
        except (OSError, ValueError):
            prep_reg, channel = {}, ""
    if args.screen:
        channel = "loop"      # 本轮闭环调用：不采信上一次 run 的通道登记（跨 run 不可复用）
    elif channel in ("", "loop"):
        channel = "spec-only"  # 无 <screen>：规格/位置通道调用（登记通道仅作留痕）

    def write_summary(status: str, result: dict, extra: dict) -> None:
        payload = {"stage": "ui-autotune", "step": "autotune-loop", "mode": channel,
                   "status": status, "screen": args.screen, "detect": args.detect,
                   "fix": bool(args.fix), "apply": bool(args.apply),
                   "iters": args.iters, "tol": args.tol, "report": str(report_path),
                   "spec": str(spec_path), "result": result}
        payload.update(extra)
        Path(args.summary).write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n",
                                      encoding="utf-8")

    # ── 自跳（源「范围外步幂等自跳」，sqt-script-gen mode-scope 先例）──────────────
    if not args.screen:
        body = (f"# ui-autotune 报告 — 本轮未执行闭环\n\n"
                f"- 时间: {_now()}\n- 本轮 mode: `{channel}`（规格/位置通道调用，无 `<screen>`）\n"
                f"- 位置规格: `{spec_path}`\n- 规格通道产物登记: "
                f"`{(prep_reg.get('products') or {})}`\n\n"
                f"## 结论\n\n本轮为规格通道调用，闭环（渲染 → 检测 → 偏差 → 修复）不适用；"
                f"本步自跳，规格产物见 `{args.out_dir}`。\n")
        report_path.write_text(body, encoding="utf-8")
        write_summary("skipped", {"ok": True, "skipped": True, "reason": "本轮非闭环调用"},
                      {"message": "规格通道调用：闭环自跳"})
        _emit({"ok": True, "mode": channel, "status": "skipped", "report": str(report_path)}, args.json)
        print(f"[autotune] 本轮 mode={channel}：闭环自跳（无 <screen>）")
        return EXIT_OK

    def block(msg: str) -> int:
        sys.stderr.write(f"[autotune] {msg}\n")
        report_path.write_text(f"# ui-autotune 报告 — screen={args.screen}\n\n- 时间: {_now()}\n"
                               f"- 状态: **停步（前提不满足）**\n- 原因: {msg}\n", encoding="utf-8")
        write_summary("blocked", {"ok": False}, {"error": msg})
        _emit({"ok": False, "mode": channel, "status": "blocked", "error": msg}, args.json)
        return EXIT_BLOCK

    # ── 预检（源 Gate Check 1/3/4 + loop.sh 入参校验）──────────────────────────────
    if engine_missing:
        return block(f"引擎脚本缺失: {', '.join(engine_missing)}（{ENGINE_DIR}）")
    if not spec_path.is_file():
        return block(f"spec 不存在: {spec_path}（源 loop.sh：--spec 必填）")
    if args.iters < 1:
        return block(f"--iters={args.iters} 非法（旧 0=不迭代的魔法值已剥除：请给 ≥1 的上限）")
    if args.apply and not args.fix:
        sys.stderr.write("[autotune] 提示: --apply 需与 --fix 同用（源 loop.sh 同语义：未开 --fix 时 "
                         "只出偏差报告，--apply 不生效）\n")
    # 源 Worker「必读前置 2」：--apply 将改 .c 源码 → 必读工程编码规则（禁止凭记忆改码）
    if args.apply and not Path(args.coding_rules or "").is_file():
        return block(f"--apply 改 .c 前必读工程编码规则源缺失: {args.coding_rules or '（未声明）'}"
                     "（宿主技能库按名加载，缺失即 BLOCK 上报，禁止凭记忆改码）")
    adapter = args.adapter or str(Path(args.root) / "scripts" / "ui_autotune_adapter.sh")
    if not Path(adapter).is_file():
        return block(f"适配器不存在: {adapter}（源：--adapter 或 <root>/scripts/ui_autotune_adapter.sh；"
                     "契约见 references/autotune-engine.md「适配器契约」——实现 autotune_snapshot"
                     "（+ 可选 autotune_dump / autotune_build））")
    rc, funcs, err = _adapter_funcs(args.adapter_shell, adapter)
    if rc != 0:
        return block(f"适配器加载失败（{args.adapter_shell}，rc={rc}）: {err}")
    if not ({"autotune_snapshot", "autotune_dump"} & funcs):
        return block(f"适配器未实现 autotune_snapshot/autotune_dump: {adapter}（源：不静默降级，直接报错退出）")
    detect = args.detect
    if detect == "auto":
        detect = "lvgl" if "autotune_dump" in funcs else "pixel"
    if detect == "lvgl" and "autotune_dump" not in funcs:
        return block(f"--detect lvgl 需适配器实现 autotune_dump: {adapter}")
    if args.apply and "autotune_build" not in funcs:
        sys.stderr.write("[autotune] 警告: --apply 已开但适配器未实现 autotune_build——"
                         "改码后无法重编译重验证（源：该通道降级/跳过，如实记入报告）\n")

    # ── 改动前基线（源 Worker Step 1.5：apply=1 先记 git diff --stat，供回溯改了什么）──
    baseline = ""
    if args.apply:
        git_rc, git_out = _git(args.root, "diff", "--stat")
        baseline = git_out if git_rc == 0 else (
            "（不在 git 仓）" if "not a git repository" in (git_out or "").lower()
            else f"（无基线：{(git_out or '').splitlines()[0][:120] if git_out else 'git 不可用'}）")
        (runtime_dir / "git-baseline.txt").write_text(
            f"# ui-autotune 改动前基线（git diff --stat）{_now()}\n{baseline}\n", encoding="utf-8")

    # ── fix-map 路径（源 loop.sh：spec.fixmap 相对 root 归一；★ 源 loop.sh 只认 spec.fixmap，
    #    而源 Worker Step 2 要求用户「确认映射后补 fixmap.yaml」——两处不自洽。本仓裁决：spec.fixmap
    #    优先，缺省回落 cell config 的 fixmap_file（显式默认），并在报告/摘要标注实际取用来源。）──────
    fixmap, fixmap_source = "", ""
    try:
        spec = json.loads(spec_path.read_text(encoding="utf-8"))
        if spec.get("fixmap"):
            fm = spec["fixmap"]
            fixmap = str(Path(fm)) if Path(fm).is_absolute() else str(Path(args.root, fm))
            fixmap_source = "spec.fixmap"
        else:
            fixmap = str(Path(args.fixmap_file))
            fixmap_source = "config.fixmap_file（spec 未声明 fixmap）"
    except (OSError, ValueError) as e:
        return block(f"spec 不可读: {spec_path}（{e}）")

    print(f"=== ui-autotune 闭环：screen={args.screen} detect={detect} fix={int(args.fix)} "
          f"apply={int(args.apply)} iters={args.iters} tol={args.tol}")
    print(f"    spec={spec_path} root={args.root} fixmap={fixmap}（来源: {fixmap_source}） adapter={adapter}")

    iter_lines: list[str] = []
    per_element: list[str] = []
    shifted = missing = mismatch = dup = 0
    last_dev_md = None
    patch_edits: list[str] = []
    patch_skipped = 0
    patch_path = None
    fix_applied = False
    last_iter = 0

    for it in range(1, args.iters + 1):
        last_iter = it
        print(f"\n──── 迭代 {it}/{args.iters} ────")
        det_json = runtime_dir / f"detected_{it}.json"
        dev_json = runtime_dir / f"deviations_{it}.json"
        dev_md = runtime_dir / f"deviations_{it}.md"
        if detect == "lvgl":
            dump = runtime_dir / f"dump_{it}.log"
            rc, err = _adapter_call(args.adapter_shell, adapter, "autotune_dump", args.screen, str(dump))
            if rc != 0:
                return block(f"autotune_dump 失败（rc={rc}）: {err}")
            rc, out, err = _engine("ui_pos_detect.py", ["--spec", str(spec_path), "--dump", str(dump),
                                                        "--out", str(det_json)])
        else:
            shot = runtime_dir / f"shot_{it}.ppm"
            rc, err = _adapter_call(args.adapter_shell, adapter, "autotune_snapshot", args.screen, str(shot))
            if rc != 0:
                return block(f"autotune_snapshot 失败（rc={rc}）: {err}")
            rc, out, err = _engine("ui_pos_detect.py", ["--shot", str(shot), "--spec", str(spec_path),
                                                        "--out", str(det_json)])
        if rc != 0:
            return block(f"检测失败（rc={rc}）: {(err or out).strip()}")

        rc, out, err = _engine("ui_pos_diff.py", ["--spec", str(spec_path), "--detected", str(det_json),
                                                  "--tol", str(args.tol), "--out", str(dev_json),
                                                  "--md", str(dev_md)])
        if rc != 0:
            return block(f"偏差分析失败（rc={rc}）: {(err or out).strip()}")
        dev = json.loads(dev_json.read_text(encoding="utf-8"))
        summ = dev.get("summary") or {}
        shifted = int(summ.get("shifted_count", 0) or 0)
        mismatch = int(summ.get("mismatch_count", 0) or 0)
        dup = int(summ.get("dup_count", 0) or 0)
        # 仅计非 optional 的 MISSING（optional 缺失不阻断收敛——源 loop.sh 同口径）
        missing = sum(1 for v in (dev.get("deviations") or [])
                      if v.get("verdict") == "MISSING" and not v.get("optional"))
        line = f"    偏差: SHIFTED={shifted} MISSING={missing} MISMATCH={mismatch} DUP={dup}（详见 {dev_md}）"
        print(line)
        iter_lines.append(f"### 迭代 {it}：SHIFTED={shifted} MISSING={missing} MISMATCH={mismatch} DUP={dup}")
        per_element = _per_element_lines(dev)
        for ln in per_element:
            print(ln)
        last_dev_md = dev_md

        if shifted == 0:
            if mismatch == 0 and dup == 0 and missing == 0:
                print("    ✓ 已收敛（无 SHIFTED / MISSING / 身份问题）")
            else:
                print(f"    → 无 SHIFTED，但 MISMATCH={mismatch} DUP={dup} MISSING={missing}"
                      "（非坐标问题，停迭代待人工核）")
            break
        if not args.fix:
            print("    （未开 --fix，仅报告）")
            break

        patch_path = runtime_dir / f"patch_{it}.md"
        fix_args = ["--spec", str(spec_path), "--deviations", str(dev_json), "--fixmap", fixmap,
                    "--root", args.root, "--out", str(patch_path)]
        if args.apply:
            fix_args.insert(-2, "--apply")
            rc, out, err = _engine("ui_pos_fix.py", fix_args)
            if rc != 0:
                return block(f"修复失败（rc={rc}）: {(err or out).strip()}")
            patch_edits, patch_skipped = _patch_edits(patch_path)
            if patch_edits:
                nfiles = len(set(patch_edits))
                print(f"    → 已应用修复（{len(patch_edits)} 处编辑 / {nfiles} 个文件），重编译…")
                fix_applied = True
                if "autotune_build" in funcs:
                    rc, err = _adapter_call(args.adapter_shell, adapter, "autotune_build")
                    if rc != 0:
                        return block(f"autotune_build 失败（rc={rc}）: {err}")
            else:
                print("    → 无实际修复编辑（可能 fix-map 缺失），停迭代")
                break
        else:
            rc, out, err = _engine("ui_pos_fix.py", fix_args)
            if rc != 0:
                return block(f"修复分析失败（rc={rc}）: {(err or out).strip()}")
            patch_edits, patch_skipped = _patch_edits(patch_path)
            print(f"    → 补丁已出（dry-run，未改码）：{patch_path}")
            break

    # ── 终编译（源 loop.sh：循环内改过源码则补一次，保证固件 == 最终源码）────────────
    if fix_applied and "autotune_build" in funcs:
        print("\n→ 修复循环结束，终编译新固件…")
        rc, err = _adapter_call(args.adapter_shell, adapter, "autotune_build")
        if rc != 0:
            return block(f"终编译 autotune_build 失败（rc={rc}）: {err}")

    # ── 改动审计（源 Worker Step 4 / 验证规约 2：git diff 只含 fix-map 登记文件的坐标行）──
    audit_lines, stray = [], []
    if fix_applied:
        rc, changed = _git(args.root, "diff", "--name-only")
        registered = {p for p in patch_edits}
        if rc == 0:
            changed_list = [ln.strip() for ln in changed.splitlines() if ln.strip()]
            own = _own_rels(args.root, [args.out_dir, args.runtime_dir])
            stray = [p for p in changed_list
                     if not any(r.replace("\\", "/").endswith(p) or p.endswith(Path(r).name)
                                for r in registered)
                     and not any(_under(p, o) for o in own)]
            audit_lines = [f"- 改动前基线（git diff --stat）见 `{runtime_dir / 'git-baseline.txt'}`",
                           f"- 补丁登记编辑文件: {sorted(registered) or '（无）'}",
                           f"- `git diff --name-only`: {changed_list}",
                           ("- 夹带检查: **无夹带**（改动全在补丁登记文件内）" if not stray else
                            f"- 夹带检查: ⚠ 发现 {len(stray)} 个非登记文件改动 {stray}——按 stop-and-report 上报")]
        else:
            first = (changed or "").splitlines()[0] if changed else ""
            note = "（不在 git 仓）" if "not a git repository" in (changed or "").lower() else f"（{first[:120]}）"
            audit_lines = [f"- 改动审计不可用：git rc={rc}{note}——按源纪律如实标注，不假装已审计"]
    elif args.apply:
        audit_lines = ["- 本轮 `--apply` 未产生实际编辑（补丁无 `dx=` 编辑项），无改动可审计"]
    else:
        audit_lines = [f"- 本轮未开 `--apply`（dry-run / 仅报告），未改任何文件"
                       + (f"；补丁: `{patch_path}`" if patch_path else "")]
    if stray:
        sys.stderr.write(f"[autotune] ⚠ 夹带检查：git diff 含 {len(stray)} 个非补丁登记文件改动 "
                         f"{stray}——按 stop-and-report 上报（不得自报完成）\n")

    converged = (shifted == 0 and missing == 0 and mismatch == 0 and dup == 0)
    conclusion = ("**全部元素就位且身份核证通过，UI 位置符合规格 ✓**" if converged else
                  f"**SHIFTED={shifted} MISSING={missing} MISMATCH={mismatch} DUP={dup} — 未完全收敛**\n\n"
                  "（SHIFTED 可由 fix-map 自动修（`--fix` / `--apply`）；MISSING 需接线；"
                  "MISMATCH/DUP 为身份/资源问题，坐标修不了，需人工核。未收敛归因："
                  "fix-map 缺失 / 宏非数字 / align 模式非唯一匹配 / 根因非坐标（translate 等）——"
                  "先核对 fix-map 候选与实际坐标宏的对应关系）")

    report = [f"# ui-autotune 报告 — screen={args.screen}", "",
              f"- 时间: {_now()}",
              f"- 检测通道: {detect}（源 --detect={args.detect}）；容差: ±{args.tol}px；迭代: {last_iter}/{args.iters}",
              f"- 模式: fix={int(args.fix)} apply={int(args.apply)}",
              f"- spec: `{spec_path}`；适配器: `{adapter}`",
              f"- fix-map: `{fixmap}`（来源: {fixmap_source}）",
              "- 留痕: `" + str(runtime_dir) + "`（detected_* / deviations_* / patch_* / 基线）", "",
              "## 迭代记录", ""]
    report += iter_lines or ["（无迭代记录）"]
    report += ["", "## 逐元素判定（末次迭代）", ""]
    report += per_element or ["（无）"]
    report += ["", "## 末次偏差", ""]
    if last_dev_md and last_dev_md.is_file():
        report.append(last_dev_md.read_text(encoding="utf-8"))
    else:
        report.append("（无）")
    report += ["", "## 改动与审计", ""] + audit_lines
    if patch_skipped:
        report += [f"- 补丁跳过项: {patch_skipped} 条（fix-map 缺失 / 宏非数字 / align 非唯一匹配——见补丁 `## 跳过` 段）"]
    report += ["", "## 结论", "", conclusion, ""]
    report_path.write_text("\n".join(report), encoding="utf-8")
    print(f"\n报告: {report_path}")

    applied = sorted(set(patch_edits)) if fix_applied else []
    write_summary("done" if converged else "unconverged",
                  {"ok": converged, "shifted": shifted, "missing": missing,
                   "mismatch": mismatch, "dup": dup},
                  {"detect_resolved": detect, "converged": converged, "applied": applied,
                   "pending_fix_skipped": patch_skipped, "stray_changes": stray,
                   "fixmap": fixmap, "fixmap_source": fixmap_source,
                   "patch": str(patch_path) if patch_path else "",
                   "deviations_md": str(last_dev_md) if last_dev_md else ""})
    _emit({"ok": converged, "mode": channel, "status": "done" if converged else "unconverged",
           "detect": detect, "iters": last_iter,
           "counts": {"shifted": shifted, "missing": missing, "mismatch": mismatch, "dup": dup},
           "applied": applied, "stray": stray, "report": str(report_path)}, args.json)
    return EXIT_OK if converged else EXIT_UNCONVERGED


if __name__ == "__main__":
    sys.exit(main())
