#!/usr/bin/env python3
# strategies/defect/host-skill/scripts/check.py
"""host-skill 策略运行件 —— 跳过判定 + 留痕 + 期望产物登记（旧 Step 2 机械半）。

契约口径（conflict-fix-defect-contract，2026-09）：缺陷报告**不再由本步生成**——本步不调宿主 skill、
不起子进程调命令；报告产出方 = 下游命令 `yxspec-defect-report`（命令间契约 = 编排图 + io 路径声明式引用）。
本运行件只做三件机械事：

  --phase check   skip 机械判定：--no-defect-report 给定 或 run.json.failed == 0 → skip=1
                  （幂等分支：零调用直接完成，留痕照落使 post 门控可检）；否则 skip=0（本步同样零调用，
                  缺陷报告待下游命令产出）。两种情形都登记期望产物声明（expect_*）。
  --phase record  期望产物登记：扫 defect-reports 根下最新 <imei>_<ts> 批次（def-ctx.json + def-*/report.md
                  计数）。批次缺失 → 默认 rc=1（旧调用面「skill 未产出不得自报完成」语义逐字保留）；
                  加 --allow-missing-batch（契约对齐后的本步口径）→ 降级为期望状态
                  （pending/incomplete/satisfied）+ warnings，rc=0 不停步。

输出协议：stdout JSON（{"ok","rc","stats","issues","warnings"}），留痕写 --out（defect-status.json）。
退出码：0 = PASS / 1 = 硬阻塞。自包含仅 stdlib。
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from datetime import datetime
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

# 期望产物产出方（命令语义；本步只声明引用，不调用、不判存在——见 --allow-missing-batch）
EXPECT_PRODUCER = "yxspec-defect-report"


def _posix(p) -> str:
    return str(p).replace("\\", "/")


def _read(p) -> str:
    with open(p, "r", encoding="utf-8-sig", errors="replace") as f:
        return f.read()


def _load_out(out: str) -> dict:
    p = Path(out)
    if p.is_file():
        try:
            return json.loads(p.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}
    return {}


def _latest_batch(root: str) -> Path | None:
    if not os.path.isdir(root):
        return None
    cands = [c for c in Path(root).iterdir() if c.is_dir()]
    if not cands:
        return None
    return max(cands, key=lambda c: c.stat().st_mtime)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="sqt-auto-test host-skill")
    ap.add_argument("--phase", required=True, choices=["check", "record"])
    ap.add_argument("--run-status", required=True, help="run-behave 步留痕（RUN_ID/failed 计数）")
    ap.add_argument("--defect-reports", required=True, help="defect-reports 根（skill 产出落点）")
    ap.add_argument("--no-defect-report", required=True, help="--no-defect-report 参数值（空=未给）")
    ap.add_argument("--out", required=True, help="留痕 JSON（defect-status.json）")
    ap.add_argument("--allow-missing-batch", action="store_true",
                    help="宽容登记（契约对齐后本步口径）：批次/def-ctx/report 缺失降级为期望状态 + warnings，rc=0 不停步")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args(argv)

    payload = _load_out(a.out)
    stats = payload.setdefault("stats", {})
    warnings = payload.setdefault("warnings", [])
    issues: list[str] = []

    # 期望产物声明（两种 phase 都记）：产出方 = 下游命令（命令语义），本步不调用、默认不判存在。
    stats["expect_producer"] = EXPECT_PRODUCER
    stats["expect_batch_root"] = _posix(a.defect_reports)
    stats["expect_batch_glob"] = "def-ctx.json"

    def _flag(msg: str) -> None:
        """批次侧异常登记：宽容模式降级为 warnings（不停步），否则照旧进 issues（rc=1）。"""
        if a.allow_missing_batch:
            note = msg + "（宽容登记：批次由下游命令产出，本步不停步）"
            if note not in warnings:      # 幂等：重跑同一状态不重复堆叠（留痕文件累积写入）
                warnings.append(note)
        else:
            issues.append(msg)

    if a.phase == "check":
        scope = {}
        try:
            scope = json.loads(_read(a.run_status)).get("stats", {})
        except (OSError, ValueError):
            issues.append("run-status.json 不可读（先跑 run-behave 步）")
        run_id = scope.get("run_id")
        counts = scope.get("counts") or {}
        failed = counts.get("failed")
        stats["run_id"] = run_id
        stats["failed"] = failed
        stats["no_defect_report_flag"] = bool(a.no_defect_report)
        if run_id is None and not issues:
            issues.append("run-status 缺 run_id（run-behave 未完成或硬阻塞）")
        if a.no_defect_report:
            stats["skip"] = True
            stats["skip_reason"] = "--no-defect-report"
        elif failed == 0:
            stats["skip"] = True
            stats["skip_reason"] = "run.json.failed == 0（全通过，无缺陷可报）"
        else:
            stats["skip"] = False
        # 期望产物状态（本步不产批次）：每轮 check 都重置为「待产出」，④ record 阶段依批次实况改写
        stats["expectation_state"] = "pending"
    else:
        batch = _latest_batch(a.defect_reports)
        stats["batch_dir"] = _posix(batch) if batch else None
        stats["expectation_state"] = "pending"     # 默认：期望产物尚未产出/尚未登记
        if batch is None:
            _flag("defect-reports 下无批次目录——skill 未产出，不得自报完成（" + _posix(a.defect_reports) + "）")
        else:
            ctx = batch / "def-ctx.json"
            # 存量 bug 修复（契约对齐期实测暴露）：① 原写法 `batch / "def-*" + "/report.md"` 是
            # WindowsPath + str，pathlib 不支持 `+` → 该分支一进入即 TypeError（此前从未被跑到）；
            # ② 两个 glob（def-* / DEF-*）在大小写不敏感文件系统上会重复计同一条目（实测 1 份报成 2），
            # 故以 os.path.normcase 去重后计数。
            hits = {os.path.normcase(str(p))
                    for pat in ("def-*", "DEF-*")
                    for p in batch.glob(pat + "/report.md")}
            reports = len(hits)
            stats["has_ctx"] = ctx.is_file()
            stats["report_count"] = reports
            stats["expectation_state"] = "satisfied" if (ctx.is_file() and reports > 0) else "incomplete"
            if not ctx.is_file():
                _flag("批次缺 def-ctx.json（skill 主证据缺失）: " + _posix(ctx))
            if reports == 0:
                _flag("批次缺 def-*/report.md（零缺陷报告与 failed>0 矛盾）")

    rc = 1 if issues else 0
    payload.update({"step": "gen-defect-reports", "phase": a.phase, "rc": rc, "ok": not issues,
                    "issues": issues, "updated_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S")})
    out = Path(a.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return rc


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
