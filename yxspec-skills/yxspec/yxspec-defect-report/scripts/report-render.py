#!/usr/bin/env python3
"""defect-report-gen 步入口 —— 逐 DEF 报告与批次 summary 渲染（wrapper，自包含仅 stdlib）。

核心仍是源 scripts/generate_defect_reports.py（逐字同件，唯一改动是结构模板改从同 cell 的
templates/ 读——见该脚本 def_report_template_path()）；本 wrapper 只做三件机械事：

  ① 收敛参数（config 出厂默认经 {{%strategy.config.*}} 传入）；
  ② 归档/不归档两模式：默认归档 = 从 def-ctx.run.run_id 派生 `auto_test/logs/<run_id>/` 并透传
     `--logs-dir`（该目录缺失即 rc=1 停步——不要静默降级成「报告里指向不存在的归档」）；
     `--no-archive` 时不透传，脚本渲染源证据路径；
  ③ 从 def-ctx 复算批次目录回执：`{{%strategy.config.defect_reports_root}}/<imei>_<ts>/`
     （与脚本 derive_out_root 同口径），校验 `def-ctx.json` + ≥1 个 `def-*/report.md` 落盘，`--json` 吐计数。

rc：参数/输入问题 → 1；脚本内部校验失败（DEF 数下限契约、模板占位残留）→ 脚本原 rc 透传。
"""
from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent


def safe_slug(value: object, default: str = "unknown", max_len: int = 32) -> str:
    text = str(value or default).strip() or default
    text = re.sub(r"[^\w-]+", "_", text)
    text = re.sub(r"_+", "_", text).strip("_")
    return (text[:max_len] or default).lower()


def run_timestamp(value: object) -> str:
    """与 generate_defect_reports.run_timestamp 同口径（批次目录名派生）。"""
    import datetime as _dt
    raw = str(value or "").strip()
    if not raw:
        return _dt.datetime.now().strftime("%Y%m%d_%H%M%S")
    cleaned = re.sub(r"[^0-9A-Za-z_]+", "", raw.replace("-", "").replace(":", ""))
    return cleaned or _dt.datetime.now().strftime("%Y%m%d_%H%M%S")


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--ctx", required=True, help="def-ctx.json（defect-context 步产物）")
    ap.add_argument("--defect-reports-root", required=True, help="缺陷报告批次根（派生 <imei>_<ts>/）")
    ap.add_argument("--out-root", default=None, help="显式最终批次目录（可选；不给=按 imei/run_id 派生）")
    ap.add_argument("--logs-root", required=True, help="auto_test logs 根（归档源）")
    ap.add_argument("--no-archive", action="store_true", help="不归档 logs/，报告引用源证据路径")
    ap.add_argument("--no-strict", action="store_true", help="关闭严格字段校验（默认开启）")
    ap.add_argument("--json", action="store_true", help="stdout 吐计数 JSON")
    args, _unknown = ap.parse_known_args()

    ctx_path = Path(args.ctx)
    if not ctx_path.is_file():
        print(f"[ERR] def-ctx.json 不存在：{ctx_path}（先完成 defect-context 步）", file=sys.stderr)
        return 1
    ctx = json.loads(ctx_path.read_text(encoding="utf-8"))
    run = ctx.get("run") or {}
    defects = ctx.get("defects") or []
    failures = ctx.get("failures") or []

    if args.out_root:
        batch_dir = Path(args.out_root)
    else:
        batch_dir = (Path(args.defect_reports_root)
                     / f"{safe_slug(run.get('imei') or 'unknown_imei')}_{run_timestamp(run.get('run_id'))}")

    cmd = [
        sys.executable, str(SCRIPT_DIR / "generate_defect_reports.py"),
        "--ctx", str(ctx_path), "--overwrite",
    ]
    if args.no_archive:
        cmd.append("--no-archive")
    else:
        # 归档源 = def-ctx.logs_dir（上游 defect-context 把**实际解析到的** logs 目录记进 def-ctx 交接字段）；
        # 旧 def-ctx（无该字段）回退到 logs-root/<run_id 时间戳>。归档缺失即停步——不得生成
        # 指向不存在归档的报告（确需不归档请显式 --no-archive）。
        recorded = str(ctx.get("logs_dir") or "").strip()
        candidates = [Path(recorded)] if recorded else []
        candidates.append(Path(args.logs_root) / run_timestamp(run.get("run_id")))
        logs_dir = next((c for c in candidates if c.is_dir()), candidates[0])
        if not logs_dir.is_dir():
            print(f"[ERR] 归档源日志目录不存在：{logs_dir}"
                  f"（缺失即停步——不得生成指向不存在归档的报告；确需不归档请显式 --no-archive）",
                  file=sys.stderr)
            return 1
        cmd += ["--logs-dir", str(logs_dir)]
    if args.out_root:
        cmd += ["--out-root", str(batch_dir)]
    else:
        cmd += ["--report-root", str(Path(args.defect_reports_root))]
    if not args.no_strict:
        cmd.append("--strict")

    print("+ " + " ".join(cmd))
    proc = subprocess.run(cmd, cwd=".", text=True, encoding="utf-8", errors="replace")
    if proc.returncode != 0:
        print(f"[ERR] generate_defect_reports.py rc={proc.returncode}"
              f"（DEF 数下限契约或模板占位残留校验失败；停步回 defect-context 步重跑，禁止手改产物凑数）",
              file=sys.stderr)
        return proc.returncode

    if not (batch_dir / "def-ctx.json").is_file():
        print(f"[ERR] 批次 def-ctx.json 未落盘：{batch_dir / 'def-ctx.json'}", file=sys.stderr)
        return 1
    reports = sorted(batch_dir.glob("def-*/report.md")) + sorted(batch_dir.glob("DEF-*/report.md"))
    if not reports:
        print(f"[ERR] 批次下无 def-*/report.md：{batch_dir}", file=sys.stderr)
        return 1
    summaries = sorted(batch_dir.glob("defect-summary-*.md"))
    archived = (batch_dir / "logs").is_dir()

    payload = {
        "ok": True, "step": "defect-report-gen", "rc": 0,
        "batch_dir": str(batch_dir), "run_id": run.get("run_id"), "imei": run.get("imei"),
        "defects": len(defects), "failures": len(failures),
        "reports": len(reports), "summary": str(summaries[-1]) if summaries else "",
        "archive_logs": archived,
    }
    if args.json:
        print(json.dumps(payload, ensure_ascii=False, indent=2))
    else:
        print(f"batch_dir={batch_dir} reports={len(reports)} archive_logs={archived}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
