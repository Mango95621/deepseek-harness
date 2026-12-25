#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""gate-check 五门前置检查（旧单体 swe-integration-verify Step 1 收编）。

G1 sw-arch 存在 / G2 sw-if 存在 / G3 review swe_coding 软门 / G4 集成测试框架三件套 / G5 al/linux 就绪。
软门语义（旧文逐字）：G3 verdict=rejected 仅警告不阻塞；文件不存在仅提示建议（review swe_coding 可选）。

输出协议：stdout JSON（{"ok": bool, "stats": {...}, "gates": [...], "issues": [...], "warnings": [...]}，UTF-8）；
退出码：0 = 硬门全过（软门 warn 不影响）；1 = 任一硬门不过（issues 即停步原因）。
"""
from __future__ import annotations

import argparse
import glob as _glob
import json
import re
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

_VERDICT_RE = re.compile(r"(?m)^\s*(?:final_verdict|verdict)\s*[:：=]\s*([A-Za-z_-]+)")
_VERDICT_TABLE_RE = re.compile(r"(?m)^\|\s*\**(?:AI\s*)?审查结论\**\s*\|\s*\**([A-Za-z]+)\**")


def _latest(paths: list[str]) -> str | None:
    """多份签署并存取字典序最新（评审文件名含日期序，旧文「取最新」同语义）。"""
    return sorted(paths)[-1] if paths else None


def _read_verdict(path: str) -> str | None:
    try:
        text = Path(path).read_text(encoding="utf-8")
    except OSError:
        return None
    m = _VERDICT_RE.search(text) or _VERDICT_TABLE_RE.search(text)
    return m.group(1).strip().lower() if m else None


def main() -> int:
    ap = argparse.ArgumentParser(description="swe-integration-verify 五门前置检查（旧 Step 1）")
    ap.add_argument("--sw-arch-glob", required=True, help="G1 判据 glob")
    ap.add_argument("--sw-if-globs", required=True, help="G2 判据 glob 族，逗号分隔（任一命中即过）")
    ap.add_argument("--review-glob", required=True, help="G3 判据 glob（软门）")
    ap.add_argument("--review-pass-verdicts", required=True, help="G3 合格 verdict 白名单，逗号分隔")
    ap.add_argument("--review-rejected-verdict", required=True, help="G3 rejected 判定词（警告不阻塞）")
    ap.add_argument("--g4-required", required=True, help="G4 三件套路径，逗号分隔")
    ap.add_argument("--al-linux-dir", required=True, help="G5 判据目录")
    ap.add_argument("--snapshot", required=True, help="门控快照输出路径")
    ap.add_argument("--json", action="store_true", help="兼容占位：输出恒为 JSON")
    args = ap.parse_args()

    gates: list[dict] = []
    issues: list[str] = []
    warnings: list[str] = []

    # G1 SW-ARCH
    g1 = _glob.glob(args.sw_arch_glob)
    ok1 = bool(g1)
    gates.append({"gate": "G1", "name": "sw-arch 存在", "pass": ok1,
                  "hint": "" if ok1 else "架构设计未完成，请先执行 /yxspec:swe-arch"})
    if not ok1:
        issues.append("G1: 架构设计未完成，请先执行 /yxspec:swe-arch")

    # G2 SW-IF（任一 glob 命中即过）
    g2: list[str] = []
    for pat in [p for p in args.sw_if_globs.split(",") if p.strip()]:
        g2.extend(_glob.glob(pat.strip()))
    ok2 = bool(g2)
    gates.append({"gate": "G2", "name": "sw-if 接口规范存在", "pass": ok2,
                  "hint": "" if ok2 else "接口规范未完成，请先执行 /yxspec:swe-arch-if"})
    if not ok2:
        issues.append("G2: 接口规范未完成，请先执行 /yxspec:swe-arch-if")

    # G3 review swe_coding（软门：rejected 仅警告；缺位仅建议）
    g3_files = _glob.glob(args.review_glob)
    pass_verdicts = {v.strip().lower() for v in args.review_pass_verdicts.split(",") if v.strip()}
    if g3_files:
        latest = _latest(g3_files)
        verdict = _read_verdict(latest) if latest else None
        if verdict in pass_verdicts:
            gates.append({"gate": "G3", "name": "review swe_coding（软门）", "pass": True,
                          "detail": f"verdict={verdict}", "file": latest, "level": "ok"})
        elif verdict == args.review_rejected_verdict.strip().lower():
            warnings.append("G3: 编码审查未通过（verdict=rejected）——不阻塞，建议先修正后重审")
            gates.append({"gate": "G3", "name": "review swe_coding（软门）", "pass": True,
                          "detail": "verdict=rejected（警告不阻塞）", "file": latest, "level": "warn"})
        else:
            warnings.append(f"G3: 评审 verdict 不可读（{verdict!r}）——不阻塞，请人工确认 review-swe_coding 结论")
            gates.append({"gate": "G3", "name": "review swe_coding（软门）", "pass": True,
                          "detail": f"verdict 不可读: {verdict!r}", "file": latest, "level": "warn"})
    else:
        warnings.append("G3: 未执行 review swe_coding——建议执行 /yxspec:review swe_coding 做实现符合性复核（可选）")
        gates.append({"gate": "G3", "name": "review swe_coding（软门）", "pass": True,
                      "detail": "未执行（可选）", "file": None, "level": "warn"})

    # G4 集成测试框架三件套
    g4_missing = [p for p in [x.strip() for x in args.g4_required.split(",") if x.strip()]
                  if not Path(p).exists()]
    ok4 = not g4_missing
    gates.append({"gate": "G4", "name": "集成测试框架就绪", "pass": ok4,
                  "missing": g4_missing,
                  "hint": "" if ok4 else "集成测试框架未初始化，请先搭建 project/tests/integration/ 基础设施"})
    if not ok4:
        issues.append(f"G4: 集成测试框架未初始化，缺 {g4_missing}")

    # G5 al/linux/
    ok5 = Path(args.al_linux_dir).is_dir()
    gates.append({"gate": "G5", "name": "al/linux/ 就绪", "pass": ok5,
                  "hint": "" if ok5 else
                  "Linux AL 层未就绪，请执行: cd project/source/app_src && "
                  "git checkout origin/develop/platform/linux -- al/linux/ Makefile config/build.mk"})
    if not ok5:
        issues.append("G5: Linux AL 层未就绪（al/linux/ 不存在）")

    result = {"ok": not issues, "stats": {"hard_failed": len(issues), "warnings": len(warnings)},
              "gates": gates, "issues": issues, "warnings": warnings}

    snap = Path(args.snapshot)
    snap.parent.mkdir(parents=True, exist_ok=True)
    snap.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    result["stats"]["snapshot"] = str(snap)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if not issues else 1


if __name__ == "__main__":
    sys.exit(main())
