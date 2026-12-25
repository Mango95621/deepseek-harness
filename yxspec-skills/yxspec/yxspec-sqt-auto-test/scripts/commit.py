#!/usr/bin/env python3
# strategies/commit/scope-commit/scripts/commit.py
"""scope-commit 策略运行件 —— --no-commit 跳过判定 + 范围提交 + 汇总数据装配（旧 Step 3 + 4 机械半）。

  --phase check   skip 判定：--no-commit 给定 → skip=1（零提交只记台账）
  --phase commit  范围提交：git add <add_paths 展开后的两条路径> → git commit（消息按 run.json
                  真实计数拼装：全 PASS 式 / 有 FAIL 式；<选择器> 前缀取 run-status；
                  <profile> 尾缀取 run_parameters.device）；commit 无变更 → 兜底为提示非失败
                  （幂等重跑正常态）；成功回填提交哈希
  --phase summary 汇总块数据装配：从 run-status/defect-status/commit-status 聚合 stats（零落盘——
                  汇总文本由主 agent 复述输出，本 phase 仅核对三留痕齐备）

输出协议：stdout JSON（{"ok","rc","stats","issues"}），留痕写 --out（commit-status.json）。
退出码：0 = PASS / 1 = 硬阻塞。自包含仅 stdlib；git 用 subprocess（cwd=repo root）。
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
from datetime import datetime
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")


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


def _git(args: list[str], cwd: str) -> tuple[int, str, str]:
    try:
        proc = subprocess.run(["git", *args], cwd=cwd, capture_output=True,
                              text=True, encoding="utf-8", errors="replace", timeout=120)
        return proc.returncode, (proc.stdout or "").strip(), (proc.stderr or "").strip()
    except FileNotFoundError:
        return 127, "", "git 不可执行"


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="sqt-auto-test scope-commit")
    ap.add_argument("--phase", required=True, choices=["check", "commit", "summary"])
    ap.add_argument("--run-status", required=True)
    ap.add_argument("--defect-status", required=True)
    ap.add_argument("--commit-status", required=True, help="留痕 JSON（commit-status.json）")
    ap.add_argument("--add-paths", required=True, help="提交范围（逗号分隔两路径，<RUN_ID> 占位）")
    ap.add_argument("--msg-all-pass", required=True, help="全 PASS 提交消息模板")
    ap.add_argument("--msg-with-fail", required=True, help="有 FAIL 提交消息模板")
    ap.add_argument("--no-commit", required=True, help="--no-commit 参数值（空=未给）")
    ap.add_argument("--cwd", required=True, help="git 仓库根（主仓）")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args(argv)

    payload = _load_out(a.commit_status)
    stats = payload.setdefault("stats", {})
    issues: list[str] = []
    try:
        run_s = json.loads(_read(a.run_status)).get("stats", {})
        def_s = json.loads(_read(a.defect_status)).get("stats", {})
    except (OSError, ValueError) as e:
        issues.append(f"上游留痕不可读: {e}")
        run_s, def_s = {}, {}

    if a.phase == "check":
        stats["skip"] = bool(a.no_commit)
        stats["skip_reason"] = "--no-commit" if a.no_commit else ""
        if not run_s.get("run_id") and not issues:
            issues.append("run-status 缺 run_id（run-behave 未完成）")

    elif a.phase == "commit":
        if stats.get("skip"):
            print(json.dumps(payload, ensure_ascii=False, indent=2))
            return 0
        run_id = run_s.get("run_id", "")
        selector = run_s.get("selector", "unknown")
        counts = run_s.get("counts") or {}
        total, passed, failed = counts.get("total"), counts.get("passed"), counts.get("failed")
        if total is None or passed is None or failed is None:
            issues.append("run.json 计数缺失（total/passed/failed），提交消息禁止手编计数 → 中止")
        else:
            if failed == 0:
                msg = (a.msg_all_pass.replace("<选择器>", selector)
                       .replace("<TOTAL>", str(total)).replace("<RUN_ID>", str(run_id)))
            else:
                msg = (a.msg_with_fail.replace("<选择器>", selector)
                       .replace("<PASS>", str(passed)).replace("<TOTAL>", str(total))
                       .replace("<FAIL>", str(failed)).replace("<RUN_ID>", str(run_id)))
            device = (run_s.get("device_profile") or "").strip()
            if device:
                msg += f" ({device})"
            stats["message"] = msg
            paths = [p.strip().replace("<RUN_ID>", run_id) for p in a.add_paths.split(",") if p.strip()]
            stats["added"] = paths
            rc_add, _, err_add = _git(["add", "--"] + paths, a.cwd)
            if rc_add not in (0, 1):   # 1 = 路径均无变更（logs/ 在子模块 gitignore 时主仓常态）
                issues.append(f"git add rc={rc_add}: {err_add[:200]}")
            else:
                if rc_add == 1 or err_add:
                    stats["add_note"] = "无路径变更或路径不可加（logs/ 在子模块 .gitignore 内——主仓只提交 defect-reports/ 与 submodule 指针）"
                rc_c, out_c, err_c = _git(["commit", "-m", msg], a.cwd)
                if rc_c == 0:
                    _, hash_out, _ = _git(["rev-parse", "--short", "HEAD"], a.cwd)
                    stats["commit_hash"] = hash_out
                    stats["committed"] = True
                elif "nothing to commit" in (out_c + err_c) or "no changes added" in (out_c + err_c):
                    stats["committed"] = False
                    stats["commit_note"] = "产物无变更，提交跳过（幂等重跑正常态）"
                else:
                    issues.append(f"git commit rc={rc_c}: {(err_c or out_c)[:200]}")

    else:   # summary
        stats["summary"] = {
            "selector": run_s.get("selector"),
            "device": run_s.get("device_profile"),
            "imei": run_s.get("env", {}).get("TEST_IMEI"),
            "run_id": run_s.get("run_id"),
            "counts": run_s.get("counts"),
            "asr_warning": run_s.get("asr_available") is False,
            "defect_batch": def_s.get("batch_dir"),
            "defect_skip": def_s.get("skip"),
            "committed": stats.get("committed", stats.get("skip", False)),
        }
        # 必填核心 = selector/run_id/counts（imei/device 可空：无 profile/behave.ini 回退场景）
        missing = [k for k in ("selector", "run_id", "counts")
                   if stats["summary"].get(k) in (None, "", {},)]
        if missing:
            issues.append("汇总数据缺失字段: " + ", ".join(missing) + "（上游留痕不齐，不得出汇总块）")

    rc = 1 if issues else 0
    payload.update({"step": "commit-run", "phase": a.phase, "rc": rc, "ok": not issues,
                    "issues": issues, "updated_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S")})
    out = Path(a.commit_status)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return rc


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
