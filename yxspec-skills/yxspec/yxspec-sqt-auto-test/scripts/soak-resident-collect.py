#!/usr/bin/env python3
# strategies/soak/resident-collect/scripts/run.py
"""resident-collect 策略运行件 —— soak 执行端探测 + 四段调用包装 + 常驻启动 + 首窗存活（半停止）。

  --phase probe     执行端探测：soak_config 现存 / soak_monitor·soak_scenario·soak_bench_check
                    任一缺失且 tools/_archive_soak/ 存在 → rc=2 + archived=1（UD-2 注记：
                    报告归档事实并暂停，等执行端重建后再续——不得把归档脚本当活契约运行）
  --phase validate  python3 -m tools.soak_config --run-config config/soak.yaml --validate
                    （台架↔场景↔IMEI 映射合法性；失败即中止，不固化不采集）
  --phase check     python3 -m tools.soak_bench_check --config config/soak.yaml
                    （只读核对：场景符合性/SOC 一致性/硬编码位 GAP 差距表；非阻断）
  --phase fix       python3 -m tools.soak_scenario --config config/soak.yaml [--bench ...]
                    （BLE 鉴权 + SIF 注入 + send_vehicle_status + 起心跳；--no-fix/--smoke-soak 跳过段）
  --phase monitor   启动采集：冒烟 = 前台跑一个采集窗口即退出（--smoke）；常驻 = Popen
                    start_new_session 后台跑（nohup 语义）+ PID 写 .pid 文件
  --phase alive     首窗存活验证（常驻模式）：等 collect_window_min*60 + 30s → kill -0 PID 判活
                    （活 = 半停止收尾：回显 run_id/PID/监控方式；死 = rc=1 打印 monitor.log 尾部）

输出协议：stdout JSON（{"ok","rc","stats","issues","warnings"}），留痕写 --out（soak-status.json）。
退出码：0 = PASS / 2 = 归档暂停（pending）或带警告 / 1 = 硬阻塞。自包含仅 stdlib（勿 import yaml——
collect_window_min 用行式提取）。半停止语义：monitor+alive 段成功即本步完成，不等待采集结束。
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import re
import signal
import subprocess
import sys
import time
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


def _run_ts() -> str:
    return datetime.now().strftime("%Y%m%d-%H%M%S")


def _window_minutes(soak_yaml_path: str, key_path: str, default_min: int) -> int:
    """soak.yaml 的 run.collect_window_min 行式提取（勿 import yaml；取不到用默认）。"""
    try:
        text = _read(soak_yaml_path)
    except OSError:
        return default_min
    parts = key_path.split(".")
    depth = 0
    for raw in text.splitlines():
        if not raw.strip() or raw.strip().startswith("#"):
            continue
        indent = (len(raw) - len(raw.lstrip(" "))) // 2
        m = re.match(r"^([A-Za-z0-9_-]+):\s*(.*)$", raw.strip())
        if not m:
            continue
        if indent == depth and m.group(1) == parts[depth]:
            if depth == len(parts) - 1:
                v = m.group(2).strip()
                try:
                    return int(float(v))
                except ValueError:
                    return default_min
            depth += 1
        elif indent < depth:
            depth = indent
    return default_min


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="sqt-auto-test resident-collect")
    ap.add_argument("--phase", required=True,
                    choices=["probe", "validate", "check", "fix", "monitor", "alive"])
    ap.add_argument("--auto-test-root", required=True, help="auto_test 子模块根（cwd）")
    ap.add_argument("--soak-run-config", required=True, help="config/soak.yaml 相对路径")
    ap.add_argument("--archive-dir", required=True, help="执行端归档目录（相对子模块根）")
    ap.add_argument("--archived-scripts", required=True, help="归档脚本清单（逗号分隔）")
    ap.add_argument("--config-module", required=True)
    ap.add_argument("--check-module", required=True)
    ap.add_argument("--scenario-module", required=True)
    ap.add_argument("--monitor-module", required=True)
    ap.add_argument("--validate-flag", required=True)
    ap.add_argument("--monitor-log-suffix", required=True, help="监控日志后缀（.monitor.log）")
    ap.add_argument("--pid-suffix", required=True, help="PID 文件后缀（.pid）")
    ap.add_argument("--soak-logs", required=True, help="logs/soak 证据根（相对子模块根）")
    ap.add_argument("--collect-window-key", required=True, help="窗口分钟键路径")
    ap.add_argument("--default-duration-h", required=True, type=int)
    ap.add_argument("--wait-grace-s", required=True, type=int)
    ap.add_argument("--duration-h", default="", help="--duration-h 覆盖（小时；空=用 soak.yaml 默认）")
    ap.add_argument("--bench", default="", help="--bench 子集（逗号分隔；空=全部）")
    ap.add_argument("--smoke", action="store_true", help="冒烟模式（单窗口前台即退出）")
    ap.add_argument("--no-fix", action="store_true", help="跳过场景固化（fix 段由主 agent 判定后不调）")
    ap.add_argument("--report", action="store_true", help="报告渲染重入（monitor 段不启动采集）")
    ap.add_argument("--timeout", required=True, type=int)
    ap.add_argument("--out", required=True, help="留痕 JSON（soak-status.json）")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args(argv)

    payload = _load_out(a.out)
    stats = payload.setdefault("stats", {})
    issues: list[str] = []
    warnings: list[str] = []
    root = a.auto_test_root
    cfg = a.soak_run_config

    def _argv(module: str, *extra: str) -> list[str]:
        return [sys.executable, "-m", module, "--config", cfg, *extra]

    def _run(module: str, extra: list[str]) -> tuple[int, str, str]:
        try:
            proc = subprocess.run(_argv(module, *extra), cwd=root, capture_output=True,
                                  text=True, encoding="utf-8", errors="replace", timeout=a.timeout)
            return proc.returncode, proc.stdout or "", proc.stderr or ""
        except FileNotFoundError:
            return 127, "", f"业务脚本缺失（禁止替代实现）: {module}"
        except subprocess.TimeoutExpired:
            return 124, "", f"业务脚本超时（>{a.timeout}s）: {module}"

    if a.phase == "probe":
        # 直接按 tools/<name> 探测（模块名与文件名同源）
        missing = [s for s in a.archived_scripts.split(",") if s.strip()
                   and not (Path(root) / "tools" / s.strip()).is_file()]
        archive = Path(root) / a.archive_dir
        stats["tools_root"] = _posix(Path(root) / "tools")
        stats["missing_scripts"] = missing
        stats["archive_dir_present"] = archive.is_dir()
        cfg_ok = (Path(root) / cfg).is_file()
        config_py_ok = (Path(root) / "tools" / "soak_config.py").is_file()
        stats["config_yaml_present"] = cfg_ok
        stats["soak_config_py_present"] = config_py_ok
        if not cfg_ok:
            issues.append("config/soak.yaml 不存在 → 中止（长稳运行配置：台架↔场景↔IMEI 映射）")
        if missing and archive.is_dir():
            stats["archived"] = True
            warnings.append("UD-2 执行端归档豁免：以下脚本在业务仓现 HEAD 已归档 " + a.archive_dir +
                            "/：" + ", ".join(missing) + "（仅 tools/soak_config.py + config/soak.yaml 可用）"
                            "→ 报告归档事实并暂停，等执行端重建后再续；不得把归档脚本当活契约运行。"
                            "SOAK 运行时状态记 pending")
            payload["rc"] = 2
            payload["pending"] = True
        elif missing:
            issues.append("soak 执行端脚本缺失（且未见归档目录）: " + ", ".join(missing) +
                          " → 中止（禁止替代实现）")
        else:
            stats["archived"] = False
            warnings.append("执行端齐备：validate → bench_check → scenario（--no-fix/--smoke-soak 跳过）→ monitor 常驻")

    elif a.phase == "validate":
        rc, out, err = _run(a.config_module, [a.validate_flag])
        stats.update({"phase_rc": rc, "stdout_head": "\n".join(out.splitlines()[:20]),
                      "stderr_head": err[:200]})
        if rc not in (0, 127, 124):
            pass
        if rc == 0:
            warnings.append("配置校验通过（台架↔场景↔IMEI 映射合法）")
        else:
            issues.append(f"soak_config --validate rc={rc}（台架数≠场景数 / IMEI 非法 / mcp_base 缺）→ "
                          "中止：不固化不采集。" + (err or out)[:200])
        if rc in (127, 124):
            issues.append(f"soak_config 调用异常 rc={rc}: {(err or out)[:200]}")

    elif a.phase == "check":
        rc, out, err = _run(a.check_module, [])
        stats.update({"phase_rc": rc, "stdout_head": "\n".join(out.splitlines()[:30])})
        if rc in (127, 124):
            issues.append(f"soak_bench_check 调用异常 rc={rc}: {err[:200]}")
        elif rc != 0:
            warnings.append(f"固化前核对 rc={rc}（只读核对：场景符合性/SOC 一致性/硬编码位 GAP——非阻断，"
                            "差距表见 stdout；--no-fix 可跳过固化）")

    elif a.phase == "fix":
        extra = []
        if a.bench:
            extra += ["--bench", a.bench]
        rc, out, err = _run(a.scenario_module, extra)
        stats.update({"phase_rc": rc, "stdout_head": "\n".join(out.splitlines()[:30]), "stderr_head": err[:200]})
        if rc in (127, 124):
            issues.append(f"soak_scenario 调用异常 rc={rc}: {err[:200]}")
        elif rc != 0:
            # 逐字：某台架固化 FAIL（BLE 鉴权失败等）→ 其余台架照常，FAIL 台架采集时由 COLLECT_API/R6 体现
            warnings.append(f"场景固化 rc={rc}：某台架 FAIL（BLE 鉴权失败等）→ 其余台架照常，"
                            "FAIL 台架采集时由 COLLECT_API / R6 体现；重固化异常单轮跳过下轮重试")

    elif a.phase == "monitor":
        ts = _run_ts()
        stats["run_ts"] = ts
        mon_log = Path(root) / a.soak_logs / f"soak-{ts}{a.monitor_log_suffix}"
        mon_log.parent.mkdir(parents=True, exist_ok=True)
        stats["monitor_log"] = _posix(mon_log)
        extra: list[str] = []
        if a.duration_h:
            extra += ["--duration-min", str(int(float(a.duration_h) * 60))]
        if a.bench:
            extra += ["--bench", a.bench]
        if a.smoke:
            extra.append("--smoke")
        if a.report:
            warnings.append("--report 重入：不启动新采集（据 " + a.report_template.replace("docs/", "docs/")
                            if False else a.report_template + " + events-*.jsonl 渲染报告；报告器未落地前由 AI 填充）")
            payload["rc"] = 0
        elif a.smoke:
            rc, out, err = _run(a.monitor_module, extra)
            stats.update({"mode": "smoke", "phase_rc": rc,
                          "stdout_head": "\n".join(out.splitlines()[:30]), "stderr_head": err[:200]})
            if rc != 0:
                issues.append(f"冒烟采集 rc={rc}: {(err or out)[:200]}（单窗口验证链路：不固化不常驻）")
        else:
            argv_ = _argv(a.monitor_module, *extra)
            try:
                proc = subprocess.Popen(argv_, cwd=root, stdout=open(mon_log, "ab"),
                                        stderr=subprocess.STDOUT,
                                        start_new_session=True)   # nohup 语义：脱离进程组
                pid = proc.pid
                pid_file = Path(root) / a.soak_logs / f"soak-{ts}{a.pid_suffix}"
                pid_file.write_text(str(pid), encoding="utf-8")
                stats.update({"mode": "resident", "pid": pid, "pid_file": _posix(pid_file)})
            except OSError as e:
                issues.append(f"常驻采集启动失败: {e}")

    elif a.phase == "alive":
        pid_file_hint = stats.get("pid_file", "")
        pid = stats.get("pid")
        if not pid:
            # 从最新 .pid 文件恢复（重入续接口径）
            pids = sorted(glob.glob(str(Path(root) / a.soak_logs / ("*" + a.pid_suffix))), key=os.path.getmtime)
            if not pids:
                issues.append("无 .pid 文件（常驻采集未启动或已清理）")
            else:
                pid = int(_read(pids[-1]).strip())
                stats["pid_file"] = _posix(pids[-1])
                stats["pid"] = pid
        if pid:
            window_min = _window_minutes(Path(root) / cfg, a.collect_window_key,
                                         default_min=int(a.default_duration_h))
            wait_s = window_min * 60 + a.wait_grace_s
            stats["window_min"] = window_min
            stats["wait_s"] = wait_s
            if os.environ.get("SOAK_ALIVE_SKIP_WAIT") != "1":
                time.sleep(wait_s)
            else:
                warnings.append("SOAK_ALIVE_SKIP_WAIT=1：跳过首窗等待（仅联调用）")
            try:
                os.kill(pid, 0)   # kill -0 判活
                alive = True
            except OSError:
                alive = False
            stats["alive"] = alive
            mon_log = stats.get("monitor_log") or ""
            if alive:
                warnings.append(f"采集进程存活 PID={pid}（首窗 {window_min}min + {a.wait_grace_s}s 已过）——"
                                "半停止收尾：启动 ≠ 完成")
            else:
                issues.append(f"[fatal] 采集进程已退出（PID={pid}），查 {mon_log} 尾部："
                              + (_read(mon_log)[-400:] if mon_log and os.path.isfile(mon_log) else "monitor.log 不可读"))

    rc = 1 if issues else 0
    # rc 裁决：issues → 1 覆盖一切；否则保留早期 special rc（probe 的 2=pending / monitor --report 的 0），
    # 无 special 时用本段 rc（0/1）；alive 段活 → 2（带警告过：半停止语义）
    if issues:
        payload["rc"] = 1
    elif "rc" not in payload:
        payload["rc"] = rc
    if a.phase == "alive" and not issues and stats.get("alive"):
        payload["rc"] = 2
    payload.update({"step": "soak-run", "phase": a.phase, "ok": not issues,
                    "issues": issues, "warnings": warnings,
                    "updated_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S")})
    if rc == 0 and payload.get("pending"):
        payload["rc"] = 2   # 归档暂停：pending 语义（非失败）
    out = Path(a.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return payload["rc"]


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
