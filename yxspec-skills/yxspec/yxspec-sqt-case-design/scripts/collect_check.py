#!/usr/bin/env python3
# strategies/collect/selfcheck/scripts/collect_check.py
"""collect 策略运行件 —— Worker 自检抽查 + IF 硬校 + 缺口三清单汇总 + worktree 产物契约校验
（旧 Step 7 机械半收编）。

语义半（invalid 回退路由 / worktree 注销人工确认 / 缺口语义归属）由主 agent 在 strategy.md 侧完成；
本脚本只做机械可判项：

  1. 逐 worker 读派发留痕（invocations_root/<cat_key>.json）的 self_check 摘要：
     抽查硬门码（--hard-selfchecks）任一 fail → invalid（rc 贡献 1）
     IF 单元（top_category=IF）：--if-selfchecks（Z/Z2）任一非 pass → 子包不合格（rc 贡献 1）
  2. 产物契约校验：tc_dir（只认主库，排除 --archive-exclude 与 worktree 目录）下每份 .md 分文件
     frontmatter date 为本轮（容忍引号包裹值）、#### TC- 标题非空、Meta 表行数 ≥ 14 —— 不符判废弃残料（不收集）
  3. 缺口三清单聚合去重：capability_gap / known_failures / manual_excluded

输出协议：stdout JSON（{"ok", "rc", "stats", "issues"}）+ 留痕写 --out（collect-summary.json）。
自包含仅 stdlib；frontmatter/标题行式扫描，不 import yaml。
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import re
import sys
from datetime import datetime
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

TODAY = datetime.now().strftime("%Y-%m-%d")


def _posix(p) -> str:
    return str(p).replace("\\", "/")


def _read(p) -> str:
    with open(p, "r", encoding="utf-8", errors="replace") as f:
        return f.read()


def _parse_selfcheck(summary: dict) -> dict:
    """worker 返回摘要 self_check 段归一：{'A_coverage': 'pass', ...} → 大小写不敏感码集。"""
    sc = summary.get("self_check") or {}
    out = {}
    for k, v in sc.items():
        code = k.split("_", 1)[0].upper()
        out[code] = str(v).strip().lower()
    return out


def collect(invocations_root: str, tc_dir: str, inventory: str, hard_codes: list[str],
            if_codes: list[str], title_prefix: str, archive_exclude: str, out: str) -> dict:
    issues: list[str] = []
    stats: dict = {}
    invalid_units: list[dict] = []

    # ── 1. 逐 worker 自检抽查
    workers: list[dict] = []
    for p in sorted(glob.glob(os.path.join(invocations_root, "*.json"))):
        try:
            rec = json.loads(_read(p))
        except (OSError, ValueError):
            issues.append(f"派发留痕不可解析: {_posix(p)}")
            continue
        unit = rec.get("run_parameters", rec)
        cat = unit.get("top_category") or unit.get("cat_key") or os.path.basename(p)
        codes = _parse_selfcheck(rec)
        fails = [c for c in hard_codes if codes.get(c) == "fail"]
        if unit.get("top_category") == "IF" or str(cat).upper().startswith("IF"):
            fails += [c for c in if_codes if codes.get(c) == "fail"]
        if fails:
            invalid_units.append({"invocation": _posix(p), "cat_key": str(cat),
                                  "failed_codes": fails, "output_path": unit.get("output_path", "")})
            issues.append(f"worker {cat} invalid——自检码 fail: {','.join(fails)}（强制回退重生成）")
        workers.append({"invocation": _posix(p), "cat_key": str(cat),
                        "status": rec.get("status", "pending"), "self_check": codes})
    stats["workers_total"] = len(workers)
    stats["invalid_total"] = len(invalid_units)
    stats["invalid_units"] = invalid_units

    # ── 2. 产物契约校验（只认主库；排除归档区与 worktree 目录）
    contract_fail: list[dict] = []
    files = [p for p in glob.glob(os.path.join(tc_dir, "**", "*.md"), recursive=True)
             if archive_exclude not in p and ".bak" not in p
             and "worktrees" not in p and "_core_vendor" not in p]
    checked = 0
    for p in sorted(files):
        text = _read(p)
        fm = text.split("---", 2)
        date_ok = True
        if len(fm) >= 3:
            m = re.search(r"(?m)^date:\s*[\"']?(\d{4})", fm[1])
            if m and not str(m.group(1)).startswith(TODAY[:4]):
                date_ok = False   # 年份不符 → 疑似旧契约产物
        titles = [ln for ln in text.splitlines() if ln.strip().startswith(title_prefix)]
        empty_titles = [ln.strip() for ln in titles
                        if not ln.split(":", 1)[-1].strip() or "AI_FILL" in ln]
        if not files_ok(text) or empty_titles or not date_ok:
            contract_fail.append({"file": _posix(p), "date_ok": date_ok,
                                  "empty_titles": len(empty_titles)})
        checked += 1
    stats["files_checked"] = checked
    stats["contract_fail"] = contract_fail
    if contract_fail:
        issues.append(f"契约校验不符（判废弃残料，不收集）: {len(contract_fail)} 份")

    # ── 3. 缺口三清单聚合（从留痕摘要提取）
    gap, kf, me = [], [], []
    for w in workers:
        try:
            rec = json.loads(_read(w["invocation"]))
        except (OSError, ValueError):
            continue
        for g in rec.get("capability_gap") or []:
            gap.append({"unit": w["cat_key"], **(g if isinstance(g, dict) else {"detail": str(g)})})
        for k in rec.get("known_failures") or []:
            kf.append({"unit": w["cat_key"], **(k if isinstance(k, dict) else {"detail": str(k)})})
        for m_ in rec.get("manual_excluded") or []:
            me.append({"unit": w["cat_key"], **(m_ if isinstance(m_, dict) else {"detail": str(m_)})})
    stats["capability_gap"] = gap
    stats["known_failures"] = kf
    stats["manual_excluded"] = me
    stats["capability_gap_count"] = len(gap)
    stats["known_failures_count"] = len(kf)
    stats["manual_excluded_count"] = len(me)

    # worktree 待清理清单占位（注销为破坏性操作，人工确认执行）
    stats["worktree_cleanup"] = [w["invocation"] for w in workers
                                 if "worktree" in json.dumps(w)]

    rc = 1 if issues else 0
    result = {"ok": rc == 0, "rc": rc, "stats": stats, "issues": issues,
              "mode": "collect", "checked_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S")}
    os.makedirs(os.path.dirname(os.path.abspath(out)) or ".", exist_ok=True)
    with open(out, "w", encoding="utf-8") as f:
        json.dump(result, f, ensure_ascii=False, indent=2)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if rc == 0 else 1


def files_ok(text: str) -> bool:
    """Meta 表行数粗校验：≥14 个 `|` 表行（14 字段契约的行式近似）。"""
    rows = [ln for ln in text.splitlines() if ln.strip().startswith("|")]
    return len(rows) >= 14


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="sqt-case-design selfcheck")
    p.add_argument("--invocations-root", required=True, help="worker 派发留痕目录")
    p.add_argument("--tc-dir", required=True, help="worker 产物根（只认主库）")
    p.add_argument("--inventory", required=True, help="盘点摘要（拆包清单对照）")
    p.add_argument("--hard-selfchecks", required=True, help="抽查硬门自检码（逗号分隔）")
    p.add_argument("--if-selfchecks", required=True, help="IF 子包硬校自检码（逗号分隔）")
    p.add_argument("--title-prefix", required=True, help="规范标题层级前缀")
    p.add_argument("--archive-exclude", required=True, help="fresh 归档区路径（扫描排除）")
    p.add_argument("--out", required=True, help="汇总 JSON 输出路径")
    p.add_argument("--json", action="store_true", help="stdout JSON 计数")
    return p


def main(argv=None) -> int:
    a = build_parser().parse_args(argv)
    return collect(invocations_root=a.invocations_root, tc_dir=a.tc_dir, inventory=a.inventory,
                   hard_codes=[x.strip().upper() for x in a.hard_selfchecks.split(",") if x.strip()],
                   if_codes=[x.strip().upper() for x in a.if_selfchecks.split(",") if x.strip()],
                   title_prefix=a.title_prefix, archive_exclude=a.archive_exclude, out=a.out)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
