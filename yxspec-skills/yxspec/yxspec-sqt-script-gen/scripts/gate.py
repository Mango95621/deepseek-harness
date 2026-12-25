#!/usr/bin/env python3
# strategies/preflight/mode-gate/scripts/gate.py
"""mode-gate 策略运行件 —— Gate 1~5 判定 + --mode scope 归一。

  --arg <k>=<v>   本轮调用参数（至少 mode=...；原样透传登记，不翻译）。
  Gate 1  auto_test 工程存在（含 .git）+ gen_code 必需脚本逐个存在 → 硬阻塞 rc=1。
  Gate 2  SQT-TC 三分目录各命中 sqt-tc-*.md（mode 含 sync-tc 时）→ rc=1。
  Gate 3  review-sqt_case_design-*.md verdict ∈ verdict_ok（mode 含 sync-tc 且非豁免）→ rc=1；
          --fd / --dry / --check-drift 任一命中 → 豁免放行 + warning。
  Gate 4  能力文档存在且非空（mode 含 sync-api 时）→ rc=1。
  Gate 5  git tag 在 auto_test 子模块 exact 命中（mode=release-freeze 时）→ rc=1（不代打，提示用户）。
  modes_active 归一：all → [sync-api, sync-capability, sync-tc, gen-steps]；单 mode → [该 mode]；
          release-freeze 恒独立激活。

输出协议：stdout JSON（{"ok","rc","stats","issues","warnings"}），留痕写 --out（gate-status.json）。
退出码：0 = PASS / 1 = 硬阻塞（WARN 不降 rc，主 agent 按 issues/warnings 处置）。
自包含仅 stdlib；auto_test 内 git 操作用 subprocess（cwd=auto_test_root）。
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import re
import subprocess
import sys
from datetime import datetime
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

# all 顺序链（旧文逐字）：sync-api → sync-capability → sync-tc → gen-steps
ALL_CHAIN = ["sync-api", "sync-capability", "sync-tc", "gen-steps"]
# 合法 mode 全集 = 链上四步 + release-freeze（独立 mode，非链上一环）+ all（_modes_active 展开成
# ALL_CHAIN 顺序链）。早期版本漏登记 "all"，导致 `--arg mode=all` 被判非法并硬阻塞 rc=1，而同一处
# 报错文案靠硬编码 "all/" 前缀把 all 列进允许集——判定与文案自相矛盾。此处把 all 纳入 MODES，
# 并去掉文案里硬编码的 "all/" 前缀（集合已含 all，前缀留着会打成 "all/all/..."）。
MODES = set(ALL_CHAIN) | {"release-freeze", "all"}
# 各 gate / 各步对应的 mode 成员
GATE2_MODES = {"sync-tc"}
GATE3_MODES = {"sync-tc"}
GATE4_MODES = {"sync-api"}
GATE5_MODES = {"release-freeze"}


def _posix(p) -> str:
    return str(p).replace("\\", "/")


def _read(p) -> str:
    with open(p, "r", encoding="utf-8", errors="replace") as f:
        return f.read()


def _modes_active(mode: str) -> list[str]:
    if mode == "all":
        return list(ALL_CHAIN)
    return [mode]


def _review_verdict(review_glob: str) -> tuple[str | None, str | None]:
    """glob 最新（字典序末位）review-sqt_case_design-*.md，提取 verdict 值——final_verdict 机器行
    （REPORT/SIGNOFF 头部）优先，旧版报告回落审查结论表格行；不可解析 = "missing"。"""
    hits = sorted(_posix(p) for p in glob.glob(review_glob))
    if not hits:
        return None, None
    text = _read(hits[-1])
    m = (re.search(r"(?m)^\s*(?:final_verdict|verdict)\s*[:：=]\s*([A-Za-z_-]+)", text)
         or re.search(r"(?m)^\|\s*\**(?:AI\s*)?审查结论\**\s*\|\s*\**([A-Za-z]+)\**", text))
    return (m.group(1).strip().lower() if m else "missing"), hits[-1]


def _tag_exists(auto_test_root: str, tag: str) -> bool:
    try:
        proc = subprocess.run(["git", "tag", "--list", tag], cwd=auto_test_root,
                              capture_output=True, text=True, encoding="utf-8", timeout=30)
        if proc.returncode != 0:
            return False
        return tag in [ln.strip() for ln in (proc.stdout or "").splitlines()]
    except (OSError, subprocess.TimeoutExpired):
        return False


def run_gate(args) -> dict:
    issues: list[str] = []
    warnings: list[str] = []
    stats: dict = {}

    # ── 入参归一
    params: dict[str, str] = {}
    for pair in args.arg or []:
        if "=" not in pair:
            issues.append(f"入参格式非法（须 键=值）: {pair!r}")
            continue
        k, v = pair.split("=", 1)
        params[k.strip()] = v.strip()
    mode = params.get(args.mode_key, "")
    stats["mode"] = mode or None
    stats["run_parameters"] = params
    if not mode:
        issues.append(f"入参 {args.mode_key} 必填（{'/'.join(sorted(MODES))}）")
        mode = ""
    elif mode not in MODES:
        issues.append(f"入参 {args.mode_key} 非法: {mode!r}（允许 {'/'.join(sorted(MODES))}）")

    active = _modes_active(mode) if mode in MODES else []
    stats["modes_active"] = active

    # ── Gate 1: auto_test 工程 + gen_code 必需脚本（恒查，硬阻塞）
    root = args.auto_test_root
    stats["auto_test_root"] = _posix(root) if os.path.isdir(root) else None
    if not os.path.isdir(root):
        issues.append("Gate 1: project/tests/auto_test 工程不存在（独立 git 子模块）")
    elif not os.path.isdir(os.path.join(root, ".git")) and not os.path.isfile(os.path.join(root, ".git")):
        warnings.append("Gate 1: auto_test 目录未见 .git（非独立 git 子模块？提交语义将无处落）")
    if os.path.isdir(root):
        missing = [s for s in args.required_scripts
                   if not os.path.isfile(os.path.join(args.gen_code_dir, s))]
        stats["required_scripts_missing"] = missing
        if missing:
            issues.append("Gate 1: gen_code 必需脚本缺失 → 禁止替代实现，报错停止: " + ", ".join(missing))
        else:
            stats["required_scripts_count"] = len(args.required_scripts)

    def _tc_files() -> list[str]:
        hits: list[str] = []
        for sub in args.tc_globs:
            hits.extend(sorted(_posix(p) for p in glob.glob(os.path.join(args.tc_dir, sub, "sqt-tc-*.md"))))
        return hits

    # ── Gate 2: SQT-TC 存在（mode 含 sync-tc）
    if set(active) & GATE2_MODES:
        tc_files = _tc_files()
        stats["tc_files_count"] = len(tc_files)
        if not tc_files:
            issues.append("Gate 2: SQT-TC 用例缺失（sqt-tc-{func,if,nfr}/*.md 无命中），sync-tc 无法执行")
    else:
        stats["tc_files_count"] = len(_tc_files())

    # ── Gate 3: review verdict 硬门（mode 含 sync-tc；--fd/--dry/--check-drift 豁免）
    if set(active) & GATE3_MODES:
        exempt = [k for k in args.exempt_when if params.get(k)]
        stats["gate3_exempt_by"] = exempt
        verdict, review_path = _review_verdict(args.review_glob)
        stats["review_report"] = review_path
        stats["review_verdict"] = verdict
        if exempt:
            warnings.append("Gate 3: 豁免路径（" + ", ".join(exempt) + "）跳过 verdict 硬门"
                            + ("" if verdict else "；review 报告缺失已登记"))
        else:
            vtok = (verdict or "").lower()
            ok = any(k in vtok for k in args.verdict_ok)
            if not ok:
                issues.append("Gate 3: review-sqt_case_design verdict 未通过（"
                              + str(verdict) + "，需 approved/conditional 且非豁免路径）——"
                              "上游审查未通过不得执行 sync-tc")
    else:
        stats["gate3_exempt_by"] = []

    # ── Gate 4: 能力文档存在（mode 含 sync-api）
    if set(active) & GATE4_MODES:
        ok = os.path.isfile(args.cap_api_doc) and os.path.getsize(args.cap_api_doc) > 0
        stats["cap_api_doc"] = _posix(args.cap_api_doc)
        if not ok:
            issues.append("Gate 4: 能力文档缺失（" + _posix(args.cap_api_doc) + "），sync-api 无法执行")
    else:
        stats["cap_api_doc"] = _posix(args.cap_api_doc)

    # ── Gate 5: git tag 存在（mode=release-freeze；tag 由用户打，不代打）
    if set(active) & GATE5_MODES:
        tag = params.get(args.tag_key, "")
        stats["freeze_tag"] = tag or None
        if not tag:
            issues.append("Gate 5: release-freeze 必填 --" + args.tag_key + "=<tag>（冻结源 = tag 指向的 commit）")
        elif not _tag_exists(root, tag):
            issues.append("Gate 5: tag " + tag + " 在 auto_test 子模块不存在 → 提示用户先 commit + 打 tag，"
                          "Claude 不代打 tag（tag 是用户对已测完的签字）")
        else:
            warnings.append("Gate 5: tag 已确认（" + tag + "）；冻结源 = tag 指向的 commit，不是工作区")

    rc = 1 if issues else 0
    return {"ok": rc == 0, "rc": rc, "stats": stats, "issues": issues, "warnings": warnings,
            "checked_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S")}


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="sqt-script-gen mode-gate")
    p.add_argument("--auto-test-root", required=True, help="auto_test 工程根（独立 git 子模块）")
    p.add_argument("--tc-dir", required=True, help="SQT-TC 用例目录（Gate 2）")
    p.add_argument("--tp-dir", required=True, help="能力文档目录（Gate 4 所在层）")
    p.add_argument("--cap-api-doc", required=True, help="能力文档 exact 判据（Gate 4）")
    p.add_argument("--gen-code-dir", required=True, help="AutoGenesis 引擎目录（Gate 1）")
    p.add_argument("--required-scripts", required=True, help="Gate 1 必需脚本清单（逗号分隔）")
    p.add_argument("--tc-globs", required=True, help="SQT-TC 三分目录（逗号分隔）")
    p.add_argument("--review-glob", required=True, help="review-sqt_case_design-*.md glob（Gate 3）")
    p.add_argument("--verdict-ok", required=True, help="Gate 3 放行 verdict（逗号分隔）")
    p.add_argument("--exempt-when", required=True, help="Gate 3 豁免参数键（逗号分隔）")
    p.add_argument("--mode-key", default="mode", help="入参键名：本轮 mode（默认 mode）")
    p.add_argument("--tag-key", default="tag", help="入参键名：release-freeze 的 tag（默认 tag）")
    p.add_argument("--arg", action="append", default=[], metavar="K=V", help="本轮调用参数（可重复）")
    p.add_argument("--out", required=True, help="判定留痕 JSON 输出路径（gate-status.json）")
    p.add_argument("--json", action="store_true", help="stdout JSON 计数")
    return p


def main(argv=None) -> int:
    a = build_parser().parse_args(argv)
    a.required_scripts = [x.strip() for x in a.required_scripts.split(",") if x.strip()]
    a.tc_globs = [x.strip() for x in a.tc_globs.split(",") if x.strip()]
    a.verdict_ok = [x.strip().lower() for x in a.verdict_ok.split(",") if x.strip()]
    a.exempt_when = [x.strip() for x in a.exempt_when.split(",") if x.strip()]
    result = run_gate(a)
    out_path = Path(a.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
