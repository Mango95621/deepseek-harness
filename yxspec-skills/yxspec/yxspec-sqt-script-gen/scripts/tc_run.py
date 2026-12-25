#!/usr/bin/env python3
# strategies/sync-tc/feature-sync/scripts/tc_run.py
"""feature-sync 策略运行件 —— gen_code.sync_tc 调用包装 + 报告/Tier 计数抽取 + C1~C4 自检留痕。

  --mode sync   在 auto_test 子模块内以 `python3 -m <module> <pass-through>` 执行同步（透传参数
                原样转发不翻译），捕获 rc/stdout/stderr；随后机械抽取自检计数：
                  C1  报告 rewritten/created/unmatched 计数（正则抓取，抓不到置 null）
                  C2  翻译率 >= pass_rate_min（报告 NNN% 或 NN.N% 行）
                  C3  tier_{a,b,c,d}.txt 存在且行数落留痕
                  C4  报告 protected/skipped（hand-fixed 保护）计数
  自检失败（C2/C3）→ ok=false 退出码 1（停步，不得带病提交）；业务脚本 rc≠0 → 同样停步。

输出协议：stdout JSON，留痕写 --out（sync_tc_status.json）。自包含仅 stdlib。
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
from datetime import datetime
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")


def _posix(p) -> str:
    return str(p).replace("\\", "/")


def _run_module(auto_root: str, module: str, extra: list[str], timeout: int) -> dict:
    try:
        proc = subprocess.run([sys.executable, "-m", module, *extra], cwd=auto_root,
                              capture_output=True, text=True, encoding="utf-8",
                              errors="replace", timeout=timeout)
        return {"rc": proc.returncode, "stdout": proc.stdout or "", "stderr": proc.stderr or ""}
    except FileNotFoundError:
        return {"rc": 127, "stdout": "", "stderr": f"业务脚本缺失（禁止替代实现）: {module}"}
    except subprocess.TimeoutExpired:
        return {"rc": 124, "stdout": "", "stderr": f"业务脚本超时（>{timeout}s）: {module}"}


def _grab(pattern: str, text: str):
    m = re.search(pattern, text, re.I)
    return m.group(1) if m else None


def run(args) -> int:
    stats: dict = {}
    issues: list[str] = []
    extra = [x for x in args.pass_through.split() if x] if args.pass_through else []
    stats["pass_through"] = extra

    res = _run_module(args.auto_test_root, args.module, extra, args.timeout)
    stats["sync_rc"] = res["rc"]
    stats["stdout_head"] = "\n".join(res["stdout"].splitlines()[:50])
    if res["rc"] != 0:
        issues.append(f"sync_tc rc={res['rc']}: {(res['stderr'] or res['stdout'])[:300]}")

    report_text = ""
    if os.path.isfile(args.report):
        report_text = Path(args.report).read_text(encoding="utf-8", errors="replace")
        stats["report"] = _posix(args.report)
    else:
        issues.append(f"同步报告缺失: {_posix(args.report)}")

    # C1 覆盖完整性机械计数
    for name, pat in (("rewritten", r"rewritten[:\s]+(\d+)"),
                      ("created", r"created[:\s]+(\d+)"),
                      ("unmatched", r"unmatched[:\s]+(\d+)")):
        v = _grab(pat, report_text) or _grab(pat, res["stdout"])
        stats[f"c1_{name}"] = int(v) if v else None

    # C2 翻译率
    rate = _grab(r"(\d+(?:\.\d+)?)\s*%", report_text) or _grab(r"(\d+(?:\.\d+)?)\s*%", res["stdout"])
    if rate is not None:
        stats["c2_pass_rate"] = float(rate)
        if float(rate) < args.pass_rate_min:
            issues.append(f"C2 翻译率 {rate}% < {args.pass_rate_min}%：不视为完成，Tier 回流处置")
    else:
        stats["c2_pass_rate"] = None

    # C3 Tier 队列一致（存在性 + 行数）
    tiers = {}
    queues_dir = Path(args.queues_dir)
    for tf in [x.strip() for x in args.tier_files.split(",") if x.strip()]:
        p = queues_dir / tf
        if p.is_file():
            tiers[tf] = len([ln for ln in p.read_text(encoding="utf-8", errors="replace").splitlines() if ln.strip()])
        else:
            tiers[tf] = None
            issues.append(f"C3 Tier 队列缺失: {_posix(p)}")
    stats["c3_tier_lines"] = tiers

    # C4 hand-fixed 保护计数
    prot = _grab(r"(?:protected|hand-?fixed)[:\s]+(\d+)", report_text) or _grab(
        r"(?:protected|hand-?fixed)[:\s]+(\d+)", res["stdout"])
    stats["c4_protected"] = int(prot) if prot else 0

    payload = {
        "step": "sync-tc", "module": args.module, "stats": stats, "issues": issues,
        "ok": not issues, "rc": 1 if issues else 0,
        "checked_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
    }
    Path(args.out).parent.mkdir(parents=True, exist_ok=True)
    Path(args.out).write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return 0 if not issues else 1


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="sqt-script-gen feature-sync")
    p.add_argument("--mode", required=True, choices=["sync"])
    p.add_argument("--auto-test-root", required=True, help="auto_test 子模块根（cwd）")
    p.add_argument("--module", required=True, help="业务同步模块（python3 -m 名）")
    p.add_argument("--pass-through", default="", help="透传参数串（原样转发）")
    p.add_argument("--timeout", required=True, type=int, help="业务脚本超时秒")
    p.add_argument("--tc-dir", required=True, help="SQT-TC 源目录（留痕登记）")
    p.add_argument("--report", required=True, help="同步报告路径（C1/C2/C4 抽取源）")
    p.add_argument("--queues-dir", required=True, help="Tier 队列目录（C3）")
    p.add_argument("--tier-files", required=True, help="Tier 队列文件名（逗号分隔）")
    p.add_argument("--pass-rate-min", required=True, type=float, help="C2 翻译率下限（%%）")
    p.add_argument("--out", required=True, help="自检留痕 JSON 输出路径")
    p.add_argument("--json", action="store_true", help="stdout JSON 计数")
    return p


def main(argv=None) -> int:
    a = build_parser().parse_args(argv)
    return run(a)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
