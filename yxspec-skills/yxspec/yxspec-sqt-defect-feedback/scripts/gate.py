#!/usr/bin/env python3
# strategies/load/gate-load/scripts/gate.py
"""gate-load 策略运行件 —— Gate 0~3 判定 + 缺陷批次清单登记（旧命令 Gate Check 机械半收编）。

四门（旧 Gate 0~3 逐字口径）：
  Gate 0  project/config/yxspec.json 可读且 spec_id 非空（禁硬编码/文件名 glob 反推）   → 硬
  Gate 1  defect-reports 目录存在且 ≥1 个 <imei>_<ts> 子目录                            → 硬
  Gate 2  选中批次下存在 def-*/report.md（兼容历史 DEF-*/report.md）                    → 硬
  Gate 3  sqt-tc-*.md 可读 → 硬；sqt-tp-*.md 缺失 → 仅 WARNING（test_env 判定降级 review_required
          的实际动作由 generate 侧 enhance 逻辑承载，gate 只登记警告 rc=2 继续）

同轮登记批次清单（<imei>_<ts> 批次目录 + 批内 def-ctx.json 存在性 + 最新批次 mtime 排序），
供 generate-dr 步 --mode single（取最新）/ --mode batch（按 run_id 前缀过滤）消费。

输出协议：stdout JSON（{"ok","rc","stats","issues","warnings"}），留痕写 --out（gate-status.json）。
退出码：0 = PASS / 2 = 带警告过 / 1 = 硬阻塞。自包含仅 stdlib。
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


def _posix(p) -> str:
    return str(p).replace("\\", "/")


def _read(p) -> str:
    with open(p, "r", encoding="utf-8-sig", errors="replace") as f:
        return f.read()


def _glob_first(patterns: list[str], base: Path) -> list[str]:
    """多口径 glob（逗号分隔），返回去重排序命中（相对 base 展示）。"""
    hits: list[str] = []
    for g in patterns:
        hits.extend(glob.glob(str(base / g.strip())))
    return sorted(set(_posix(h) for h in hits))


def run_gate(args) -> dict:
    issues: list[str] = []
    warnings: list[str] = []
    stats: dict = {}

    # ── Gate 0: spec_id 配置（硬）
    spec_id = None
    if os.path.isfile(args.spec_config):
        try:
            data = json.loads(_read(args.spec_config))
            sid = str((data or {}).get("spec_id") or "").strip()
            if sid:
                spec_id = sid
        except (OSError, ValueError, json.JSONDecodeError):
            pass
    stats["spec_config"] = _posix(args.spec_config)
    stats["spec_id"] = spec_id
    if not spec_id:
        issues.append("Gate 0: yxspec.json spec_id 不可得（配置缺失或字段空）——"
                      "请先执行 /yxspec:init 初始化项目配置（禁止硬编码字面量/文件名 glob 反推）")

    # ── Gate 1: defect-reports 批次（硬）
    batches: list[dict] = []
    root = Path(args.defect_reports)
    stats["defect_reports"] = _posix(root)
    if not root.is_dir():
        issues.append("Gate 1: 未发现 auto_test 缺陷批次目录（" + _posix(root) +
                      "），请先执行 /yxspec:sqt-auto-test")
    else:
        name_re = re.compile(args.batch_name_re)
        for child in sorted(root.iterdir()):
            if not child.is_dir() or not name_re.match(child.name):
                continue
            entry = {"batch": child.name, "path": _posix(child)}
            ctx = child / "def-ctx.json"
            entry["has_ctx"] = ctx.is_file()
            entry["reports"] = len(_glob_first(args.report_globs, child))
            entry["mtime"] = int(child.stat().st_mtime)
            batches.append(entry)
        batches.sort(key=lambda e: (-e["mtime"], e["batch"]))
        stats["batch_count"] = len(batches)
        stats["batches"] = batches[:50]
        if not batches:
            issues.append("Gate 1: defect-reports 下无 <imei>_<ts> 批次子目录，请先执行 /yxspec:sqt-auto-test")
        elif batches[0]["reports"] == 0 and batches[0]["has_ctx"]:
            warnings.append("Gate 1: 最新批次 " + batches[0]["batch"] + " 有 def-ctx.json 但无 def-*/report.md"
                            "（Gate 2 将在该批次上判阻塞）")

    # ── Gate 2: 选中批次 def-*/report.md（硬；默认对最新批次判，--batch 可指定）
    if batches:
        target = args.batch or (batches[0]["batch"] if batches else "")
        sel = next((b for b in batches if b["batch"] == target), None)
        stats["selected_batch"] = target or None
        if sel is None:
            issues.append("Gate 2: 指定批次不存在: " + target + "（可用批次见 batches 清单）")
        elif sel["reports"] == 0:
            issues.append("Gate 2: 批次 " + target + " 下不存在 def-*/report.md（兼容历史 DEF-*），"
                          "auto_test 批次未生成缺陷报告")
        else:
            stats["selected_report_count"] = sel["reports"]

    # ── Gate 3: 上游 specs 可读（tc 硬 / tp 软 / sys-req 登记）
    tc_hits = _glob_first([args.tc_glob], Path("."))
    stats["sqt_tc"] = tc_hits
    if not tc_hits:
        issues.append("Gate 3: SQT-TC 用例缺失（" + args.tc_glob + " 无命中）——追溯矩阵无锚点，"
                      "请先完成 sqt-case-design")
    tp_hits = _glob_first([args.tp_glob], Path("."))
    stats["sqt_tp"] = tp_hits
    if not tp_hits:
        warnings.append("Gate 3: SQT-TP 缺失——test_env 类责任判定降级 review_required"
                        "（生成侧自动降级，不阻塞）")
    sys_hits = _glob_first([args.sys_req_glob], Path("."))
    stats["sys_req"] = sys_hits
    if not sys_hits:
        warnings.append("Gate 3: SYS-REQ 缺失（历史兼容检查；trace_status=complete 将降级 partial——TRC-01 口径，不阻塞）")

    rc = 1 if issues else (2 if warnings else 0)
    return {"ok": rc != 1, "rc": rc, "stats": stats, "issues": issues, "warnings": warnings,
            "checked_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S")}


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="sqt-defect-feedback gate-load")
    p.add_argument("--spec-config", required=True, help="yxspec.json 路径（Gate 0 spec_id 唯一来源）")
    p.add_argument("--defect-reports", required=True, help="缺陷批次根目录（Gate 1）")
    p.add_argument("--tc-glob", required=True, help="SQT-TC glob（Gate 3 硬判据）")
    p.add_argument("--tp-glob", required=True, help="SQT-TP glob（Gate 3 软判据）")
    p.add_argument("--sys-req-glob", required=True, help="SYS-REQ glob（登记项）")
    p.add_argument("--batch-glob", required=True, help="批次目录 glob（登记）")
    p.add_argument("--report-globs", required=True, help="def report 双口径 glob（逗号分隔，Gate 2）")
    p.add_argument("--batch-name-re", required=True, help="批次目录名正则（<imei>_<ts>）")
    p.add_argument("--batch", default=None, help="指定批次名（缺省=最新批次）")
    p.add_argument("--out", required=True, help="判定留痕 JSON 输出路径（gate-status.json）")
    p.add_argument("--json", action="store_true", help="stdout JSON 计数")
    return p


def main(argv=None) -> int:
    a = build_parser().parse_args(argv)
    a.report_globs = [x for x in args_split(a.report_globs)]
    result = run_gate(a)
    from pathlib import Path as _P
    out = _P(a.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result["rc"] == 0 else (2 if result["rc"] == 2 else 1)


def args_split(s: str) -> list[str]:
    return [x for x in s.split(",") if x.strip()]


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
