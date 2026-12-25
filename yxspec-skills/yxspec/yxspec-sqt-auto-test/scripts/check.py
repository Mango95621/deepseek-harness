#!/usr/bin/env python3
# strategies/fix/ota-loop/scripts/check.py
"""ota-loop 策略运行件 —— 授权门 + 编译 + 产物校验 + 轮次留痕（旧 Step 5 机械半）。

  --phase gate    授权门（破坏性动作红线）：--authorized != "1" → rc=1 停步请求授权；
                  同轮核对 defect-reports 存在程序类证据（def-ctx/summary 含 app_code/编码修复）
  --phase build   固件编译：cwd=app_src 执行 <build_cmd> → 校验 _build/<firmware_name> 存在且
                  非 <firmware_bad_ext>（.zip 禁入 DownloadShell——格式护栏在 ota_flash.py，此处
                  前置拦截）；app_src 缺失/编译 rc≠0 → rc=1
  --phase record  轮次留痕：登记刷写目标（宿主 skill 名/服务器/上传名/IMEI）与回归指令
                  （--retest-tc ... --device ... → --goto run-behave 执行），供主 agent 复述与台账

输出协议：stdout JSON（{"ok","rc","stats","issues","warnings"}），留痕写 --out（fix-status.json）。
退出码：0 = PASS / 1 = 硬阻塞。自包含仅 stdlib；build.py 用 subprocess（cwd=app_src）。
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

APP_CODE_HINTS = ("app_code", "编码修复", "responsibility_class")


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
    return max(cands, key=lambda c: c.stat().st_mtime) if cands else None


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="sqt-auto-test ota-loop")
    ap.add_argument("--phase", required=True, choices=["gate", "build", "record"])
    ap.add_argument("--defect-reports", required=True, help="DEF 批次根（程序类判定源）")
    ap.add_argument("--app-src", required=True, help="app_src 模块根（cwd 与编译对象）")
    ap.add_argument("--build-cmd", required=True, help="编译命令（旧文逐字）")
    ap.add_argument("--firmware-name", required=True, help="OTA 产物文件名")
    ap.add_argument("--firmware-bad-ext", required=True, help="禁用格式（.zip）")
    ap.add_argument("--authorized", required=True, help="授权参数值（必须为 1 才放行）")
    ap.add_argument("--flash-skill", required=True, help="宿主刷写 skill 名（登记）")
    ap.add_argument("--flash-server", required=True, help="远程工装服务器（仅登记；留空 = 由宿主 skill 自解析，本命令不写死 IP）")
    ap.add_argument("--retest-flag", required=True, help="回归指令模板（登记）")
    ap.add_argument("--timeout", required=True, type=int, help="编译超时秒")
    ap.add_argument("--out", required=True, help="留痕 JSON（fix-status.json）")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args(argv)

    payload = _load_out(a.out)
    stats = payload.setdefault("stats", {})
    issues: list[str] = []
    warnings: list[str] = []
    rounds = payload.get("rounds") if isinstance(payload.get("rounds"), list) else []

    if a.phase == "gate":
        if a.authorized != "1":
            issues.append("授权门未通过：远程刷写是破坏性动作，须用户显式授权后执行"
                          "（--arg authorized=1 显式通道）。当前未授权 → 停步请求授权，禁止刷写")
        batch = _latest_batch(a.defect_reports)
        stats["batch_dir"] = _posix(batch) if batch else None
        if batch is None:
            # 本仓一致性修正（与 strategy.md「缺失不停步」对齐）：defect-reports 是**下游命令
            # `/yxspec-defect-report` 的产出**（io 声明为 check:false），首次运行/清场后本目录天然为空，
            # 此时「无 DEF 可定位」= 无程序类缺陷可修，等价于闭环的 skip 态，不该拦停。
            warnings.append("defect-reports 无批次——无 DEF 可定位程序类问题，按 skip 处理；"
                            "如需生成缺陷报告先跑 /yxspec-defect-report（缺失不停步）")
        else:
            text = ""
            for pat in ("def-ctx.json", "defect-summary-*.md", "def-*/report.md", "DEF-*/report.md"):
                for h in glob.glob(str(batch / pat))[:20]:
                    try:
                        text += _read(h)
                    except OSError:
                        pass
            stats["app_code_evidence"] = any(h.lower() in text.lower() for h in APP_CODE_HINTS)
            if not stats["app_code_evidence"]:
                warnings.append("批次内未见程序类（app_code/编码修复）证据——终止条件 = 剩余失败全为"
                                "环境类/用例类（不靠刷固件修复），请确认是否真需刷写闭环")
        if not os.path.isdir(a.app_src):
            issues.append("app_src 模块不存在（" + _posix(a.app_src) + "）——修复闭环无编译对象")

    elif a.phase == "build":
        stats["build_cmd"] = a.build_cmd
        try:
            proc = subprocess.run(a.build_cmd.split(), cwd=a.app_src, capture_output=True,
                                  text=True, encoding="utf-8", errors="replace", timeout=a.timeout)
            stats["build_rc"] = proc.returncode
            stats["build_tail"] = "\n".join(((proc.stdout or "") + (proc.stderr or "")).splitlines()[-15:])
            if proc.returncode != 0:
                issues.append(f"编译 rc={proc.returncode}: {stats['build_tail'][:200]}")
        except FileNotFoundError:
            issues.append("build.py 不可执行（" + _posix(a.app_src) + "）")
        except subprocess.TimeoutExpired:
            issues.append(f"编译超时（>{a.timeout}s）")
        fw = Path(a.app_src) / "_build" / a.firmware_name
        stats["firmware"] = _posix(fw)
        if fw.is_file():
            stats["firmware_size_mb"] = round(fw.stat().st_size / 1024 / 1024, 1)
            if fw.suffix.lower() == a.firmware_bad_ext:
                issues.append(f"产物格式非法：{a.firmware_bad_ext} 是发布包路径，禁入 DownloadShell"
                              "（ota_flash.py 格式护栏亦会拒）")
        else:
            issues.append(f"编译产物缺失: {_posix(fw)}")

    else:   # record
        round_no = len(rounds) + 1
        rounds.append({
            "round": round_no,
            "flash_skill": a.flash_skill,
            "flash_server": a.flash_server,
            "retest_cmd": a.retest_flag,
            "at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        })
        stats["rounds_count"] = round_no
        warnings.append(f"第 {round_no} 轮刷写已登记；回归 = --goto run-behave 原子复测（{a.retest_flag}），"
                        "重复 1~4 直到 app_code 类失败清零")
    payload["rounds"] = rounds

    rc = 1 if issues else 0
    payload.update({"step": "fix-flash-retest", "phase": a.phase, "rc": rc, "ok": not issues,
                    "issues": issues, "warnings": warnings,
                    "updated_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S")})
    out = Path(a.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return rc


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
