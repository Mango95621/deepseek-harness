#!/usr/bin/env python3
# strategies/run/selector-route/scripts/run.py
"""selector-route 策略运行件 —— run_test.sh 三选择器路由 + run.json 校验 + post-health（旧 Step 1 + 1.5）。

  --phase run     组装三选择器路由（retest_tc > tag > released 默认；发布快照缺省=脚本自动取最新，
                  显式 --released=<tag> 透传该 tag）→ cwd=auto_test 子模块执行 run_test.sh
                  （透传 device/imei/mcp_base/relay_host + env 从 run-scope.json 带入）→
                  RUN_ID 抓取（logs/ 下最新 20* 目录）→ run.json 机械校验（缺失=rc=1 硬阻塞；
                  failed/passed/skipped 计数抽取）
  --phase health  post-run 健康检查：device_asr.log 存在且非空（缺失/空 → 警告，rc=2 不中止——
                  defect-report §5/§6 ASR 字段将退化 TBD，skill 内部已降级处理）

输出协议：stdout JSON（{"ok","rc","stats","issues","warnings"}），留痕写 --out（run-status.json）。
退出码：0 = PASS / 2 = 带警告过（健康检查） / 1 = 硬阻塞。自包含仅 stdlib；
run_test.sh 以 subprocess 调用（cwd=auto_test_root），env 从 run-scope.json 注入。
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


def _latest_run_id(logs_root: str, prefix: str) -> str | None:
    hits = sorted((h for h in glob.glob(os.path.join(logs_root, prefix + "*")) if os.path.isdir(h)),
                  key=os.path.getmtime, reverse=True)
    return os.path.basename(hits[0]) if hits else None


def _load_scope(path: str) -> dict:
    try:
        return json.loads(_read(path))
    except (OSError, ValueError):
        return {}


def phase_run(args, payload: dict) -> tuple[list[str], list[str]]:
    issues: list[str] = []
    warnings: list[str] = []
    stats = payload.setdefault("stats", {})

    scope = _load_scope(args.run_scope)
    params = scope.get("stats", {}).get("run_parameters", {})
    env_map = scope.get("stats", {}).get("env", {})
    stats["mode"] = scope.get("stats", {}).get("mode", "single")

    # ── 三选择器路由（retest_tc > tag > released 默认；旧文逐字）
    get = lambda k: params.get(k, "") or ""
    route: list[str] = []
    if get(args.retest_tc_key):
        route = [args.run_test_cmd, "--retest-tc", get(args.retest_tc_key)]
        stats["selector"] = f"retest:{get(args.retest_tc_key)}"
    elif get(args.tag_key):
        route = [args.run_test_cmd, get(args.tag_key)]
        stats["selector"] = f"live:{get(args.tag_key)}"
    elif get(args.released_key):
        route = [args.run_test_cmd, f"--released={get(args.released_key)}"]
        stats["selector"] = f"released:{get(args.released_key)}"
    else:
        route = [args.run_test_cmd, "--released"]
        stats["selector"] = "released:(latest)"
        warnings.append("三个选择器都未传 → 默认 --released：跑最新发布快照")
    # 设备单字段透传（run_test.sh 自行与 profile 合成；env 已由 profile 步导出）
    for key, flag in ((args.device_key, "--device"), (args.imei_key, "--imei"),
                      (args.mcp_base_key, "--mcp-base"), (args.relay_key, "--relay-host")):
        if get(key):
            route += [flag, get(key)]
    stats["argv"] = " ".join(route)

    if not os.path.isfile(os.path.join(args.auto_test_root, os.path.basename(args.run_test_cmd))):
        issues.append(f"业务仓跑测脚本缺失: {_posix(Path(args.auto_test_root) / args.run_test_cmd)}"
                      "（禁止替代实现，报错停止）")
        return issues, warnings

    env = dict(os.environ)
    env.update({k: str(v) for k, v in env_map.items()})
    # run_test.sh 是 bash 脚本（旧文口径 `./run_test.sh`）——Windows 无原生 bash exec，
    # 统一经 bash -c 执行（宿主 Git Bash；冷启动依赖：behave 环境 + auto_test 子模块）。
    shell_argv = ["bash", "-c", " ".join(route)]
    try:
        proc = subprocess.run(shell_argv, cwd=args.auto_test_root, capture_output=True,
                              text=True, encoding="utf-8", errors="replace",
                              timeout=args.timeout, env=env)
        rc = proc.returncode
        tail = "\n".join(((proc.stdout or "") + "\n" + (proc.stderr or "")).splitlines()[-30:])
    except FileNotFoundError:
        rc, tail = 127, "bash 不可执行（冷启动依赖：需 Git Bash/behave 环境 + auto_test 子模块）"
    except subprocess.TimeoutExpired:
        rc, tail = 124, f"run_test.sh 超时（>{args.timeout}s）"
    stats["run_test_rc"] = rc
    stats["tail"] = tail
    if rc == 127:
        issues.append(tail)
        return issues, warnings
    if rc == 124:
        issues.append(tail)
        return issues, warnings

    # ── RUN_ID 抓取（发布快照模式脚本把 released/<tag>/logs 软链回主 logs/，口径统一）
    run_id = _latest_run_id(args.logs_root, args.run_id_glob)
    stats["run_id"] = run_id
    if not run_id:
        issues.append("未抓到 RUN_ID（" + args.logs_root + " 下无 " + args.run_id_glob +
                      " 目录）——run_test.sh 未产出日志目录")
        return issues, warnings
    run_json = Path(args.logs_root) / run_id / args.run_json_name
    stats["run_json"] = _posix(run_json)

    # ── run.json 机械校验（判定基准：failed 字段；缺失=运行器异常硬阻塞）
    if not run_json.is_file():
        issues.append(f"logs/{run_id}/run.json 不存在 → 视为运行器异常，中止（behave 退出码 {rc} 不可单独作为成败依据）")
        return issues, warnings
    try:
        counts = json.loads(_read(run_json))
    except (OSError, ValueError) as e:
        issues.append(f"run.json 不可解析（{e}）→ 中止")
        return issues, warnings
    stats["counts"] = {k: counts.get(k) for k in ("total", "passed", "failed", "errored", "skipped")}
    if rc != 0:
        warnings.append(f"behave 整 run 退出码非 0（{rc}）但有 run.json → 按失败用例继续（失败正是缺陷报告输入）")
    stats["console_log"] = _posix(Path(args.logs_root) / run_id / args.console_log_name)
    stats["asr_log"] = _posix(Path(args.logs_root) / run_id / args.asr_log_name)
    return issues, warnings


def phase_health(args, payload: dict) -> tuple[list[str], list[str]]:
    issues: list[str] = []
    warnings: list[str] = []
    stats = payload.setdefault("stats", {})
    run_id = stats.get("run_id")
    if not run_id:
        issues.append("post-health 缺 RUN_ID（先跑 --phase run）")
        return issues, warnings
    asr = Path(args.logs_root) / run_id / args.asr_log_name
    if not asr.is_file() or asr.stat().st_size == 0:
        warnings.append(f"⚠ WARNING: {args.asr_log_name} 缺失或为空（{_posix(asr)}）→ "
                        f"defect-report §5/§6 ASR 字段将退化为 TBD；排查：{args.mcp_asr_hint}")
        stats["asr_available"] = False
    else:
        stats["asr_available"] = True
    return issues, warnings


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="sqt-auto-test selector-route")
    ap.add_argument("--phase", required=True, choices=["run", "health"])
    ap.add_argument("--auto-test-root", required=True, help="auto_test 子模块根（cwd）")
    ap.add_argument("--run-test-cmd", required=True, help="跑测入口（相对子模块根）")
    ap.add_argument("--logs-root", required=True, help="logs 根（子模块内，gitignored 管辖豁免）")
    ap.add_argument("--run-id-glob", required=True, help="RUN_ID 目录前缀 glob")
    ap.add_argument("--run-json-name", required=True, help="run.json 文件名")
    ap.add_argument("--asr-log-name", required=True, help="device_asr.log 文件名")
    ap.add_argument("--console-log-name", required=True, help="console.log 文件名（登记）")
    ap.add_argument("--run-scope", required=True, help="device-profile 步留痕 JSON（env/透传面）")
    ap.add_argument("--mcp-asr-hint", required=True, help="ASR 缺失排查提示（旧文逐字）")
    ap.add_argument("--selector-keys", required=True, help="路由优先级键序（retest_tc,tag,released）")
    ap.add_argument("--timeout", required=True, type=int, help="跑测超时秒")
    ap.add_argument("--retest-tc-key", default="retest_tc")
    ap.add_argument("--tag-key", default="tag")
    ap.add_argument("--released-key", default="released")
    ap.add_argument("--device-key", default="device")
    ap.add_argument("--imei-key", default="imei")
    ap.add_argument("--mcp-base-key", default="mcp_base")
    ap.add_argument("--relay-key", default="relay_host")
    ap.add_argument("--out", required=True, help="留痕 JSON（run-status.json）")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args(argv)
    a.selector_keys = [x.strip() for x in a.selector_keys.split(",") if x.strip()]
    if len(a.selector_keys) >= 3:
        a.retest_tc_key, a.tag_key, a.released_key = a.selector_keys[:3]

    payload = _load_out(a.out)
    if a.phase == "run":
        issues, warnings = phase_run(a, payload)
    else:
        issues, warnings = phase_health(a, payload)
    payload.update({"step": "run-behave", "phase": a.phase,
                    "issues": issues, "warnings": warnings,
                    "updated_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S")})
    # rc 语义：issues → 1（硬阻塞）；无 issues 有 warnings → 2（带警告过）；全净 → 0
    payload["rc"] = 1 if issues else (2 if warnings else 0)
    payload["ok"] = not issues
    out = Path(a.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return payload["rc"]


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
