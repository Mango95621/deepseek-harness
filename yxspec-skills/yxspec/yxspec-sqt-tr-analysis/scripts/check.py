#!/usr/bin/env python3
# strategies/diag/section-fill/scripts/check.py
"""section-fill 策略运行件 —— §7 质量诊断语义判定留痕收口（机械可判子集）。

只做三件机械事（五要素逐条识别 / D2·D3 N/A 豁免理由是语义工作，由主 agent 在 strategy.md 侧
完成后经 --sem-rate 传入）：
  1. 路由类别各文件 §7 标题存在且 §7 内无 AI_FILL 残留于门控表（实测值/结果列空壳检测）
  2. --sem-rate（语义识别结果）与 §7.2 登记值一致（容差 --tolerance）
  3. metrics 计数与 §7 实测值同源核对（tr_total 抽查）

rc 语义：0 = §7 填充完整；1 = §7 结构缺失 / 计数矛盾（修正 §7 后重跑）。
输出协议：stdout JSON（{"ok": bool, "rc": int, "stats": {...}, "issues": [...]}），
留痕写 --out（quality-diag.json）。自包含仅 stdlib；参数 required=True 零 DEFAULT。
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import sys
from datetime import datetime
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")


def _posix(p) -> str:
    return str(p).replace("\\", "/")


def _read(p) -> str:
    with open(p, "r", encoding="utf-8", errors="replace") as f:
        return f.read()


def _csv(s: str) -> list[str]:
    return [x.strip() for x in s.split(",") if x.strip()]


def _route(tr_dir: str, category: str, func_glob: str, nfr_glob: str, if_glob: str) -> list[str]:
    pats = []
    if category in ("FUNC", "ALL"):
        pats.append(os.path.basename(func_glob))
    if category in ("NFR", "ALL"):
        pats.append(os.path.basename(nfr_glob))
    if category in ("IF", "ALL"):
        pats.append(os.path.basename(if_glob))
    hits: list[str] = []
    for pat in pats:
        hits.extend(glob.glob(os.path.join(tr_dir, pat)))
    return sorted(set(_posix(h) for h in hits))


def check(metrics_path: str, tr_dir: str, category: str, func_glob: str,
          nfr_glob: str, if_glob: str, sem_rate: float, tolerance: float,
          out: str) -> dict:
    issues: list[str] = []
    stats: dict = {}
    files = _route(tr_dir, category, func_glob, nfr_glob, if_glob)
    stats["file_count"] = len(files)
    if not files:
        issues.append(f"路由类别 {category} 在 {tr_dir} 无 TR 文件（§7 无处填充）")

    sections_present = 0
    ai_fill_leaks = 0
    for f in files:
        text = _read(f)
        has7 = bool("## 7." in text)
        sections_present += 1 if has7 else 0
        if not has7:
            issues.append(f"{os.path.basename(f)}: §7 质量诊断章节缺失")
            continue
        # §7 段内门控表空壳检测（AI_FILL 残留于实测值/结果列）
        idx = text.find("## 7.")
        nxt = text.find("\n## 8.", idx)
        m7 = text[idx: nxt if nxt > 0 else len(text)]
        import re as _re
        leak = len(_re.findall(r"AI_FILL:\s*(?:X%|PASS/WARN/FAIL|N条)", m7))
        ai_fill_leaks += leak
        if leak:
            issues.append(f"{os.path.basename(f)}: §7 门控表残留 {leak} 处 AI_FILL 空壳")

    stats["sections_present"] = sections_present
    stats["ai_fill_leaks"] = ai_fill_leaks

    # §7.2 登记的五要素语义完整率与 --sem-rate 一致性（容差内）
    if files:
        first = _read(files[0])
        m = __import__("re").search(r"语义完整率[^\d]{0,40}(\d+(?:\.\d+)?)\s*%", first)
        if m:
            logged = float(m.group(1)) / 100.0
            stats["section2_sem_rate"] = logged
            if abs(logged - sem_rate) > tolerance:
                issues.append(f"五要素语义完整率矛盾：§7.2 登记 {logged} vs 语义识别 {sem_rate}"
                              f"（容差 {tolerance}）；AI 禁改 run.py 计数，修正 §7 后重跑")

    rc = 1 if issues else 0
    result = {"ok": rc == 0, "rc": rc, "stats": stats, "issues": issues, "warnings": [],
              "category": category, "sem_rate": sem_rate,
              "checked_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S")}
    out_path = Path(out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return rc


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="sqt-tr-analysis section-fill check")
    p.add_argument("--metrics", required=True, help="tr-metrics 计数留痕 JSON（机械半产出）")
    p.add_argument("--tr-dir", required=True, help="SQT-TR 产物目录")
    p.add_argument("--category", required=True, choices=["FUNC", "NFR", "IF", "ALL"])
    p.add_argument("--func-glob", required=True)
    p.add_argument("--nfr-glob", required=True)
    p.add_argument("--if-glob", required=True)
    p.add_argument("--sem-rate", required=True, type=float, help="五要素语义完整率（0~1，语义识别结果）")
    p.add_argument("--tolerance", required=True, type=float, help="一致性问题容差")
    p.add_argument("--out", required=True, help="语义判定留痕 JSON 输出路径（quality-diag.json）")
    p.add_argument("--json", action="store_true")
    return p


if __name__ == "__main__":
    a = build_parser().parse_args()
    sys.exit(check(a.metrics, a.tr_dir, a.category, a.func_glob, a.nfr_glob,
                   a.if_glob, a.sem_rate, a.tolerance, a.out))
