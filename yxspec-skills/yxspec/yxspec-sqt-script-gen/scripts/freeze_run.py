#!/usr/bin/env python3
# strategies/freeze/tag-freeze/scripts/freeze_run.py
"""tag-freeze 策略运行件 —— 漂移审计/冻结/冻结版 dry-run 三段调用包装 + 留痕。

  --phase drift   python3 -m tools.check_released_drift --all      （FROZEN-DRIFT 计数抽取）
  --phase freeze  python3 -m tools.freeze_release --tag <tag> [--feature ...] [--from-run ...]
  --phase dryrun  (cd released/<tag> && behave --dry-run) 抽 undefined 计数（期望 0）

每段 rc/stdout/stderr 截断追加进 --out（release_freeze_status.json 的 phases.<phase>）。
业务脚本缺失/超时 → rc=127/124 + ok=false（停步，禁止替代实现）；freeze 段 rc≠0、dryrun 段
undefined≠0 → 退出码 1（停步）。自包含仅 stdlib，业务脚本 subprocess（cwd=auto_test_root）。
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


def _load_out(out: str) -> dict:
    p = Path(out)
    if p.is_file():
        try:
            return json.loads(p.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}
    return {}


def _run(argv: list[str], cwd: str, timeout: int) -> dict:
    try:
        proc = subprocess.run(argv, cwd=cwd, capture_output=True, text=True,
                              encoding="utf-8", errors="replace", timeout=timeout)
        return {"rc": proc.returncode,
                "stdout": proc.stdout or "", "stderr": proc.stderr or ""}
    except FileNotFoundError:
        return {"rc": 127, "stdout": "", "stderr": f"可执行缺失（禁止替代实现）: {argv[0]}"}
    except subprocess.TimeoutExpired:
        return {"rc": 124, "stdout": "", "stderr": f"超时（>{timeout}s）: {' '.join(argv)}"}


def run(args) -> tuple[dict, list[str]]:
    payload = _load_out(args.out)
    phases = payload.get("phases") if isinstance(payload.get("phases"), dict) else {}
    issues: list[str] = []
    rec: dict = {}

    if args.phase == "drift":
        argv = [sys.executable, "-m", args.drift_module, *args.drift_args.split()]
        res = _run(argv, args.auto_test_root, args.timeout)
        text = res["stdout"] + res["stderr"]
        m = re.search(r"FROZEN-DRIFT[^\d]*(\d+)", text, re.I)
        rec = {"argv": " ".join(argv), "rc": res["rc"],
               "frozen_drift": int(m.group(1)) if m else None,
               "stdout_head": "\n".join(res["stdout"].splitlines()[:30]),
               "stderr_head": res["stderr"][:200]}
        if res["rc"] != 0:
            issues.append(f"drift 审计 rc={res['rc']}: {res['stderr'][:200]}")
        if m and int(m.group(1)) == 0:
            rec["note"] = "零漂移：源相对既有快照未变，重冻价值低（是否重冻由用户裁决）"

    elif args.phase == "freeze":
        argv = [sys.executable, "-m", args.freeze_module, "--tag", args.tag]
        if args.feature:
            argv += ["--feature", args.feature]
        if args.from_run:
            argv += ["--from-run", args.from_run]
        if args.force:
            # 显式传入才透传；默认拒绝（旧快照永不改动的红线在 strategy.md，此处只登记）
            argv.append("--force")
            rec["force_requested"] = True
        res = _run(argv, args.auto_test_root, args.timeout)
        rec = {"argv": " ".join(argv), "rc": res["rc"],
               "stdout_head": "\n".join(res["stdout"].splitlines()[:40]),
               "stderr_head": res["stderr"][:300]}
        snap = Path(args.auto_test_root) / args.released_dir_rel / args.tag
        manifest = snap / args.manifest_name
        rec["snapshot_dir"] = _posix(snap)
        rec["manifest_present"] = manifest.is_file()
        if res["rc"] != 0:
            issues.append(f"freeze rc={res['rc']}: {(res['stderr'] or res['stdout'])[:300]}")
        elif not manifest.is_file():
            issues.append(f"MANIFEST 缺失（冻结证据链不完整）: {_posix(manifest)}")
        payload["tag"] = args.tag

    elif args.phase == "dryrun":
        snap = Path(args.released_dir)
        if not snap.is_dir():
            issues.append(f"快照目录缺失: {_posix(snap)}")
        else:
            res = _run([*args.behave_cmd.split(), "--dry-run"], str(snap), args.timeout)
            text = res["stdout"] + res["stderr"]
            m = re.search(r"(\d+)\s+steps?\s+undefined|undefined[:\s]+(\d+)", text, re.I)
            count = int(m.group(1) or m.group(2)) if m else None
            low = text.lower()
            if count is None:
                count = 0 if ("0 steps undefined" in low or "0 undefined" in low) else None
            rec = {"cwd": _posix(snap), "rc": res["rc"], "undefined": count,
                   "tail": "\n".join(text.splitlines()[-15:])}
            if res["rc"] != 0:
                issues.append(f"冻结版 dry-run rc={res['rc']}")
            if count not in (0, None):
                issues.append(f"冻结版自包含自检失败：{count} undefined（期望 0）")
            if count is None:
                issues.append("冻结版 dry-run 输出未识别 undefined 计数，请人工复核")

    phases[args.phase] = rec
    payload.update({"step": "release-freeze", "phase": args.phase, "phases": phases,
                    "ok": not issues, "rc": 1 if issues else 0,
                    "updated_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S")})
    Path(args.out).parent.mkdir(parents=True, exist_ok=True)
    Path(args.out).write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return payload, issues


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="sqt-script-gen tag-freeze")
    p.add_argument("--phase", required=True, choices=["drift", "freeze", "dryrun"])
    p.add_argument("--auto-test-root", default=None, help="auto_test 子模块根（drift/freeze 段 cwd）")
    p.add_argument("--drift-module", default="tools.check_released_drift")
    p.add_argument("--drift-args", default="--all")
    p.add_argument("--freeze-module", default="tools.freeze_release")
    p.add_argument("--tag", default=None, help="冻结 tag（freeze/dryrun 段必填）")
    p.add_argument("--feature", default=None, help="--feature 透传（逗号分隔）")
    p.add_argument("--from-run", default=None, help="--from-run 透传（绿色 run 证据）")
    p.add_argument("--force", action="store_true", help="显式透传 --force（默认拒绝，红线见 strategy.md）")
    p.add_argument("--released-dir", default=None, help="快照目录绝对/相对路径（dryrun 段 cwd）")
    p.add_argument("--released-dir-rel", default="released", help="快照目录相对子模块根（freeze 段对账）")
    p.add_argument("--manifest-name", default="MANIFEST.yaml")
    p.add_argument("--behave-cmd", default="behave")
    p.add_argument("--timeout", required=True, type=int)
    p.add_argument("--out", required=True, help="留痕 JSON 输出路径")
    p.add_argument("--json", action="store_true")
    return p


def main(argv=None) -> int:
    a = build_parser().parse_args(argv)
    if a.phase in ("drift", "freeze") and not a.auto_test_root:
        print(json.dumps({"ok": False, "rc": 1, "issues": ["drift/freeze 段必须给 --auto-test-root"]},
                         ensure_ascii=False))
        return 1
    if a.phase in ("freeze", "dryrun") and not a.tag:
        print(json.dumps({"ok": False, "rc": 1, "issues": ["freeze/dryrun 段必须给 --tag"]},
                         ensure_ascii=False))
        return 1
    if a.phase == "dryrun" and not a.released_dir:
        print(json.dumps({"ok": False, "rc": 1, "issues": ["dryrun 段必须给 --released-dir"]},
                         ensure_ascii=False))
        return 1
    _, issues = run(a)
    return 0 if not issues else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
