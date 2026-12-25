#!/usr/bin/env python3
# strategies/parallel/sliding-window/scripts/run.py
"""sliding-window 策略运行件 —— alloc 预估包装 + results 聚合判定 + parallel-summary 渲染（机械半）。

  --phase alloc    校验 servers.yaml 存在（--tag 非域 key 判定依据）→ 业务仓
                   tools/alloc_def_seqplan.py（只读不连设备；透传 --servers/--domains）→
                   JSON {max_seq, servers[{name,device_profile,env}], domains[], domain_durations}
  --phase record   Workflow 完成后的聚合判定：主 agent 把 results[] 写入临时 JSON 文件传入，
                   runner 按 status 五态（ok/no-defects/runner-error/def-error/agent-error）
                   机判计数 → 渲染 parallel-summary.md（每域一行 + 总计 + 异常域红字 + DEF 清单）
                   落子模块内 logs/<BATCH_ID>/（管辖豁免）→ 留痕回写
宿主 Workflow 工具本身不可用 → --phase alloc 报 tool_unavailable 检查提示（声明依赖不搬）。
输出协议：stdout JSON（{"ok","rc","stats","issues","warnings"}），留痕写 --out（parallel-status.json）。
退出码：0 = PASS / 1 = 硬阻塞。自包含仅 stdlib；alloc 用 subprocess（cwd=auto_test_root）。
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

VALID_STATUS = ("ok", "no-defects", "runner-error", "def-error", "agent-error")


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


def _yaml_keys(text: str) -> list[str]:
    """servers.yaml 域 key 粗提取：顶层 `key:` 无缩进行（手写行式，勿 import yaml）。"""
    keys: list[str] = []
    for raw in text.splitlines():
        if not raw.strip() or raw.strip().startswith("#"):
            continue
        if re.match(r"^[A-Za-z0-9_-]+:\s*$", raw):
            keys.append(raw.split(":", 1)[0].strip())
    return keys


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="sqt-auto-test sliding-window")
    ap.add_argument("--phase", required=True, choices=["alloc", "record"])
    ap.add_argument("--auto-test-root", required=True, help="auto_test 子模块根（cwd）")
    ap.add_argument("--alloc-module", required=True, help="业务仓预估模块（python3 -m 名）")
    ap.add_argument("--alloc-args-servers", required=True, help="servers 子集透传旗标（值经 --arg 主 agent 组装）")
    ap.add_argument("--alloc-args-domains", required=True, help="domains 子集透传旗标（值经 --arg 主 agent 组装）")
    ap.add_argument("--alloc-out", required=True, help="alloc JSON 交接件落点（运行态三分区 project/traceability/<stage>/；源契约是脚本 stdout，runner 解析后落此处）")
    ap.add_argument("--alloc-servers", default=None, help="alloc 段：--servers 子集值（逗号分隔，主 agent 经 --arg 组装）")
    ap.add_argument("--alloc-domains", default=None, help="alloc 段：--domains 子集值（逗号分隔，主 agent 经 --arg 组装）")
    ap.add_argument("--servers-yaml", required=True, help="台架注册表（域 key 权威源）")
    ap.add_argument("--summary-path", required=True, help="parallel-summary.md 落点（<BATCH_ID> 占位）")
    ap.add_argument("--results-file", default=None, help="record 段：主 agent 写入的 results[] JSON 文件")
    ap.add_argument("--batch", default=None, help="record 段：batch_id")
    ap.add_argument("--tag", default=None, help="本轮 --tag 值（域 key 校验）")
    ap.add_argument("--timeout", required=True, type=int)
    ap.add_argument("--out", required=True, help="留痕 JSON（parallel-status.json）")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args(argv)

    payload = _load_out(a.out)
    stats = payload.setdefault("stats", {})
    issues: list[str] = []
    warnings: list[str] = []

    if a.phase == "alloc":
        if not os.path.isfile(a.servers_yaml):
            issues.append("servers.yaml（台架注册表）缺失 → 中止：提示先写 servers.yaml（扩容 = 加一段 server，worker 数自动 = 台架数）")
        else:
            keys = _yaml_keys(_read(a.servers_yaml))
            stats["domain_keys"] = keys
            if a.tag and keys and a.tag not in keys and a.tag not in ("mqtt_full", "smoke"):
                issues.append(f"--tag={a.tag} 非 servers.yaml 域 key（mqtt_full/smoke 亦非域 key）→ "
                              "中止：并行按域 work-stealing，提示用户改用 --domains 或退回单进程")
            elif a.tag in ("mqtt_full", "smoke"):
                issues.append(f"--tag={a.tag} 并行不适用（非域 key）→ 中止：提示改用 --domains 或退回单进程")
            argv_ = [sys.executable, "-m", a.alloc_module]
            # 子集透传（源参数 `[--servers ...] [--domains ...]`，可选；值由主 agent 经 --arg 组装）
            if a.alloc_servers:
                argv_ += [a.alloc_args_servers, a.alloc_servers]
            if a.alloc_domains:
                argv_ += [a.alloc_args_domains, a.alloc_domains]
            if a.tag:
                pass   # tag→domains 等价映射由主 agent 换算后经 --alloc-domains 透传
            try:
                proc = subprocess.run(argv_, cwd=a.auto_test_root, capture_output=True,
                                      text=True, encoding="utf-8", errors="replace", timeout=a.timeout)
                stats["alloc_rc"] = proc.returncode
                if proc.returncode != 0:
                    issues.append(f"alloc rc={proc.returncode}: {(proc.stderr or proc.stdout)[:200]}")
                else:
                    # 源契约：脚本把 JSON 打到 stdout；此处解析后**落 alloc_out**（运行态三分区）
                    # 作为主 agent 调 Workflow 的交接件（不假设业务脚本写盘路径——跨包无契约）。
                    alloc = None
                    raw = (proc.stdout or "").strip()
                    if raw:
                        try:
                            alloc = json.loads(raw)
                        except ValueError:
                            alloc = None
                    if alloc is None and os.path.isfile(a.alloc_out):
                        alloc = json.loads(_read(a.alloc_out))   # 业务脚本自落盘的兼容口径
                    if alloc is None:
                        issues.append("alloc JSON 不可解析：脚本 stdout 非 JSON 且 alloc_out 无文件"
                                      f"（已执行：{' '.join(argv_)}）")
                    else:
                        payload["alloc"] = alloc
                        stats["servers_count"] = len(alloc.get("servers", []))
                        stats["domains_count"] = len(alloc.get("domains", []))
                        op = Path(a.alloc_out)
                        op.parent.mkdir(parents=True, exist_ok=True)
                        op.write_text(json.dumps(alloc, ensure_ascii=False, indent=2), encoding="utf-8")
                        stats["alloc_out"] = _posix(op)
                        warnings.append("宿主 Workflow 工具检查：调 Workflow 前确认宿主已提供 "
                                        "Workflow 工具（不可用时停步提示——声明依赖不搬实现）")
            except FileNotFoundError:
                issues.append(f"业务仓预估脚本缺失（禁止替代实现）: {a.alloc_module}")
            except subprocess.TimeoutExpired:
                issues.append(f"alloc 超时（>{a.timeout}s）")
            except (OSError, ValueError) as e:
                issues.append(f"alloc JSON 不可解析: {e}")

    else:   # record
        if not a.results_file or not os.path.isfile(a.results_file):
            issues.append("record 段需 --results-file（主 agent 把 Workflow 返回的 results[] 写入 JSON）")
        elif not a.batch:
            issues.append("record 段需 --batch（batch_id）")
        else:
            results = json.loads(_read(a.results_file))
            if not isinstance(results, list):
                issues.append("results[] 非列表（Workflow 返回契约破坏）")
            else:
                by_status: dict = {s: [] for s in VALID_STATUS}
                total_pass = total_fail = 0
                for r in results:
                    st = r.get("status", "agent-error")
                    if st not in by_status:
                        st = "agent-error"
                        warnings.append(f"results 域 {r.get('domain')} 未知 status {r.get('status')!r} → 按 agent-error 计")
                    by_status[st].append(r)
                    total_pass += int(r.get("pass") or 0)
                    total_fail += int(r.get("fail") or 0)
                stats.update({
                    "batch": a.batch,
                    "domains": len(results),
                    "pass": total_pass, "fail": total_fail,
                    "ok": len(by_status["ok"]),
                    "no_defects": len(by_status["no-defects"]),
                    "runner_error": len(by_status["runner-error"]),
                    "def_error": len(by_status["def-error"]),
                    "agent_error": len(by_status["agent-error"]),
                })
                # ── parallel-summary.md 渲染（子模块内 logs/<BATCH_ID>/，管辖豁免）
                summary_rel = a.summary_path.replace("<BATCH_ID>", a.batch)
                summary_abs = Path(a.auto_test_root) / summary_rel
                lines = [
                    f"# parallel-summary — {a.batch}", "",
                    f"> 台架滑动窗口 work-stealing：{stats['domains']} 域 / "
                    f"{stats['pass']} pass / {stats['fail']} fail", "",
                    "| domain | server | run_id | pass | fail | total | def_count | def_ids | enhanced | status |",
                    "|---|---|---|---|---|---|---|---|---|---|",
                ]
                for r in results:
                    mark = " **⚠ RED**" if str(r.get("status", "")).endswith("error") else ""
                    lines.append(
                        f"| {r.get('domain')} | {r.get('server')} | {r.get('run_id')} | "
                        f"{r.get('pass')} | {r.get('fail')} | {r.get('total')} | {r.get('def_count')} | "
                        f"{', '.join(r.get('def_ids') or []) or '-'} | {r.get('enhanced')} | "
                        f"{r.get('status')}{mark} |")
                errs = by_status["runner-error"] + by_status["def-error"] + by_status["agent-error"]
                if errs:
                    lines += ["", "## 异常域（红字标出，供人工排查；不进 DEF，不影响其它域）", ""]
                    for r in errs:
                        lines.append(f"- **{r.get('domain')}** status={r.get('status')} server={r.get('server')} "
                                     f"→ 排查 logs/{r.get('run_id')}/；可手动跑下游命令 "
                                     f"/yxspec-defect-report --run-id={r.get('run_id')} --batch")
                summary_abs.parent.mkdir(parents=True, exist_ok=True)
                summary_abs.write_text("\n".join(lines) + "\n", encoding="utf-8")
                stats["summary"] = _posix(summary_abs)
                if errs:
                    warnings.append(f"{len(errs)} 个异常域（runner-error/def-error/agent-error）不进 DEF，"
                                    "summary 红字标出——禁止为异常域合成成功")
                payload["results"] = results

    rc = 1 if issues else 0
    payload.update({"step": "parallel-run", "phase": a.phase, "rc": rc, "ok": not issues,
                    "issues": issues, "warnings": warnings,
                    "updated_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S")})
    out = Path(a.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return rc


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
