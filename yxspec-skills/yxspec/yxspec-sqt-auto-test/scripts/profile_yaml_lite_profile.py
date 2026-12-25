#!/usr/bin/env python3
# strategies/profile/yaml-lite/scripts/profile.py
"""profile 策略运行件 —— 设备 profile 解析 + env 注入 + 本轮模式归一（旧 Step 0）。

  --arg <k>=<v>   本轮调用参数（至少 mode=single|parallel|soak；原样透传登记，不翻译）。

解析优先级（旧文逐字）：
  1  --device=NAME 给定 → devices.yaml 加载 NAME（找不到 → 中止并列可用 profile）
  2  profile 字段被 --imei / --mcp-base / --relay-host 单字段覆盖
  3  --device 与 --imei 均未给：
     a  只有一条 profile → 静默采用
     b  多条 → needs_user_choice=1（主 agent 据 JSON AskUserQuestion 列出让用户选，回填 --arg device）
     c  devices.yaml 不存在 → 回退 behave.ini userdata（imei/mcp_base/relay_host 平铺键）
  4  env 映射导出：imei→TEST_IMEI / product_key→TEST_PRODUCT_KEY / relay_host→RELAY_HOST /
     mcp_base+mcp_ports.<name>→MCP_<NAME>=http://<base>:<port>

模式归一：single/parallel/soak 三模式互斥校验——
  --parallel + --retest-tc → 中止（复测是单 DUT 原子动作，不进并行）
  --soak + tag/released/retest_tc/parallel 任一 → 中止
  --parallel + 非 servers.yaml 域 key 的 --tag → 中止（提示改用 --domains 或退单进程）
  single 全空选择器 → 默认 released（default_applied=1 登记，不再报必填）

devices.yaml 解析：手写行式解析（仅 stdlib，勿 import yaml）——顶层键 + 缩进两层平铺口径
（profile 键 / imei / product_key / relay_host / mcp_base / mcp_ports: 下 2 空格缩进 <name>: <port>）；
解析不了的行原样报错，不猜。

输出协议：stdout JSON（{"ok","rc","stats","issues","warnings"}），留痕写 --out（run-scope.json）。
退出码：0 = PASS（needs_user_choice=1 时 rc 仍 0，等用户回填后重跑本步）/ 1 = 硬阻塞。仅 stdlib。
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
from datetime import datetime
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

MODES = ("single", "parallel", "soak")


def _posix(p) -> str:
    return str(p).replace("\\", "/")


def _read(p) -> str:
    with open(p, "r", encoding="utf-8-sig", errors="replace") as f:
        return f.read()


def parse_devices_yaml(text: str) -> tuple[dict, list[str]]:
    """手写行式解析 devices.yaml：{profile_name: {imei, product_key, relay_host, mcp_base, mcp_ports:{...}}}。

    支持口径：顶层 `key:`（无缩进）开新 profile；2 空格缩进 `field: value` 平铺字段；
    `mcp_ports:` 下的 4 空格缩进 `<name>: <port>` 收进 ports 子表。注释行/# 与空行跳过；
    其余形态（列表/锚点/更深嵌套）原样报错不猜。
    """
    profiles: dict = {}
    errors: list[str] = []
    cur: str | None = None
    in_ports = False
    for ln, raw in enumerate(text.splitlines(), 1):
        line = raw.rstrip()
        if not line.strip() or line.strip().startswith("#"):
            continue
        indent = len(line) - len(line.lstrip(" "))
        m = re.match(r"^([A-Za-z0-9_.-]+):\s*(.*)$", line.strip())
        if not m:
            errors.append(f"devices.yaml:{ln} 无法解析的行: {line.strip()!r}")
            continue
        key, val = m.group(1), m.group(2).strip()
        if indent == 0:
            cur = key
            profiles[cur] = {}
            in_ports = False
        elif indent == 2 and cur:
            if key == "mcp_ports" and not val:
                profiles[cur]["mcp_ports"] = {}
                in_ports = True
            else:
                profiles[cur][key] = val
                in_ports = False
        elif indent == 4 and cur and in_ports:
            profiles[cur]["mcp_ports"][key] = val
        else:
            errors.append(f"devices.yaml:{ln} 不支持的缩进层级（{indent} 空格）: {line.strip()!r}")
    return profiles, errors


def parse_behave_ini(text: str) -> dict:
    """behave.ini [behave.userdata] 平铺键提取（imei/mcp_base/relay_host 等回退默认值）。"""
    vals: dict = {}
    in_ud = False
    for raw in text.splitlines():
        s = raw.strip()
        if s.startswith("[") and s.endswith("]"):
            in_ud = s.lower() in ("[behave.userdata]", "[behave.userdata]")
            continue
        if not in_ud or not s or s.startswith("#") or ";" not in s and "=" not in s:
            continue
        if "=" in s:
            k, _, v = s.partition("=")
            vals[k.strip()] = v.strip()
    return vals


def run(args) -> dict:
    issues: list[str] = []
    warnings: list[str] = []
    stats: dict = {}

    # ── 入参归一
    params: dict[str, str] = {}
    for pair in args.arg or []:
        if "=" not in pair:
            issues.append(f"入参格式非法（须 键=值）: {pair!r}")
            continue
        k, v = pair.split("=", 1)
        params[k.strip()] = v.strip()
    mode = (params.get(args.mode_key, "") or "single").strip().lower()
    if mode not in MODES:
        issues.append(f"入参 {args.mode_key} 非法: {mode!r}（允许 {'/'.join(MODES)}；缺省语义 = single）")
        mode = "single"
    stats["mode"] = mode
    stats["run_parameters"] = params

    root = args.auto_test_root
    root_ok = os.path.isdir(root)
    stats["auto_test_root"] = _posix(root) if root_ok else None
    if not root_ok:
        issues.append("Gate: project/tests/auto_test 工程不存在（独立 git 子模块，冷启动依赖）")

    # ── 模式互斥校验（旧文逐字）
    selectors = {k: params.get(k, "") for k in args.selector_keys if k.strip()}
    stats["selectors"] = selectors
    active = [k for k, v in selectors.items() if v]
    stats["selectors_given"] = active
    if mode == "parallel":
        if params.get(args.retest_tc_key):
            issues.append("模式互斥：--parallel 与 --retest-tc 互斥（复测是单 DUT 原子动作，不进并行）——中止")
        if len(active) > 1:
            issues.append("模式互斥：--tag/--released/--retest-tc 三选择器互斥，同时传 ≥2 个 → run_test.sh 亦会中止")
        if selectors.get("tag") and not selectors.get("released"):
            stats["tag_as_domain"] = selectors["tag"]   # 是否域 key 由 parallel-run 步对照 servers.yaml 复核
    if mode == "soak":
        conflicts = active + (["parallel"] if mode == "parallel" else [])
        if conflicts:
            issues.append("模式互斥：--soak 与 --tag/--released/--retest-tc/--parallel 互斥——中止（给定: " + ", ".join(conflicts) + "）")
    if mode == "single" and not active:
        stats["default_applied"] = True
        warnings.append("三个选择器都未传 → 默认 --released：跑最新发布快照（冻结版回归）")

    # ── devices.yaml 解析
    devices: dict = {}
    yaml_path = args.devices_yaml
    stats["devices_yaml"] = _posix(yaml_path)
    if os.path.isfile(yaml_path):
        profiles, errs = parse_devices_yaml(_read(yaml_path))
        devices = profiles
        issues.extend(errs)
        stats["profile_names"] = sorted(profiles)
        stats["profile_count"] = len(profiles)
    else:
        stats["profile_count"] = 0

    # ── profile 选择（三分支）
    env: dict = {}
    device_name = params.get(args.device_key, "")
    imei_arg = params.get(args.imei_key, "")
    stats["device_requested"] = device_name or None
    if device_name:
        if device_name not in devices:
            issues.append(f"--device={device_name} 在 devices.yaml 中找不到；可用 profile: "
                          + ", ".join(sorted(devices)))
        else:
            env = dict(devices[device_name])
            stats["device_profile"] = device_name
    elif not imei_arg and devices:
        if len(devices) == 1:
            stats["device_profile"] = next(iter(devices))
            env = dict(devices[stats["device_profile"]])
            warnings.append(f"单 profile + 未给 --device → 静默采用 {stats['device_profile']}")
        else:
            stats["needs_user_choice"] = True
            warnings.append("多 profile 且 --device/--imei 均未给 → AskUserQuestion 列出让用户选（禁止替用户选台架）")
    if not env and not imei_arg and not devices and root_ok:
        # 3c: devices.yaml 不存在/空 → 回退 behave.ini userdata
        ini = args.behave_ini
        if os.path.isfile(ini):
            ud = parse_behave_ini(_read(ini))
            env = {k: ud.get(k, "") for k in ("imei", "product_key", "relay_host", "mcp_base")}
            env.setdefault("mcp_ports", "")
            stats["fallback"] = "behave.ini userdata"
            warnings.append("devices.yaml 不存在 → 回退 behave.ini userdata 默认值" +
                            ("（含 imei）" if env.get("imei") else "（userdata 亦无 imei——设备未配置，跑测将在设备侧失败）"))
        else:
            warnings.append("devices.yaml 与 behave.ini 均不存在——环境变量留空，由 run_test.sh 侧默认值兜底")

    # ── 单字段覆盖
    if imei_arg:
        env["imei"] = imei_arg
        stats["override_fields"] = stats.get("override_fields", []) + ["imei"]
    if params.get(args.mcp_base_key):
        env["mcp_base"] = params[args.mcp_base_key]
        stats["override_fields"] = stats.get("override_fields", []) + ["mcp_base"]
    if params.get(args.relay_key):
        env["relay_host"] = params[args.relay_key]
        stats["override_fields"] = stats.get("override_fields", []) + ["relay_host"]

    # ── env 映射导出（旧文表格逐字）
    exported: dict = {}
    for pair in args.env_map:
        field, var = pair.split(":", 1)
        v = str(env.get(field.strip(), "") or "")
        if v:
            exported[var.strip()] = v
    base = str(env.get("mcp_base", "") or "")
    ports = env.get("mcp_ports") or {}
    if isinstance(ports, dict):
        for name, port in ports.items():
            if base and str(port):
                exported[f"{args.mcp_env_prefix}{name.upper()}"] = f"http://{base}:{port}"
    elif base:
        warnings.append("profile 未给 mcp_ports——MCP_* 环境变量未导出（run_test.sh/environment.py 侧默认兜底）")
    stats["env"] = exported
    stats["env_count"] = len(exported)
    if mode == "single" and not exported.get("TEST_IMEI"):
        warnings.append("TEST_IMEI 未解析（profile/behave.ini/入参三源皆空）——设备侧链路将失败，请确认台架配置")

    # ── 模式专属前置
    if mode == "parallel":
        if not os.path.isfile(args.servers_yaml):
            issues.append("parallel 前置缺失：servers.yaml（台架注册表）不存在 → 中止，提示先写 servers.yaml（扩容 = 加一段 server，worker 数自动 = 台架数）")
        else:
            stats["servers_yaml"] = _posix(args.servers_yaml)
    if mode == "soak":
        if not os.path.isfile(args.soak_config):
            issues.append("soak 前置缺失：config/soak.yaml 不存在 → 中止（长稳运行配置：台架↔场景↔IMEI 映射）")
        else:
            stats["soak_config"] = _posix(args.soak_config)

    # modes_active 归一：每轮仅激活本轮模式的步集
    modes_active = {
        "single": ["run-behave", "gen-defect-reports", "commit-run"],
        "parallel": ["parallel-run"],
        "soak": ["soak-run"],
    }[mode]
    if mode == "single" and params.get(args.no_defect_report_key):
        warnings.append("--no-defect-report：gen-defect-reports 步将幂等自跳（仅跑测试不生成 DEF）")
    if params.get(args.no_commit_key):
        warnings.append("--no-commit：commit-run 步将幂等跳过提交（只记台账）")
    stats["modes_active"] = modes_active

    rc = 1 if issues else 0
    return {"ok": rc == 0, "rc": rc, "stats": stats, "issues": issues, "warnings": warnings,
            "checked_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S")}


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="sqt-auto-test profile")
    p.add_argument("--auto-test-root", required=True, help="auto_test 工程根（独立 git 子模块）")
    p.add_argument("--devices-yaml", required=True, help="设备 profile 注册表路径")
    p.add_argument("--behave-ini", required=True, help="behave.ini（userdata 回退默认值源）")
    p.add_argument("--servers-yaml", required=True, help="parallel 模式台架注册表（存在性判定）")
    p.add_argument("--soak-config", required=True, help="soak 模式长稳配置（存在性判定）")
    p.add_argument("--env-map", required=True, help="env 映射表（field:VAR 逗号分隔）")
    p.add_argument("--mcp-env-prefix", required=True, help="MCP 服务 env 前缀")
    p.add_argument("--selector-keys", required=True, help="互斥选择器键名清单（逗号分隔）")
    p.add_argument("--mode-key", default="mode", help="入参键名：本轮模式（默认 mode）")
    p.add_argument("--device-key", default="device", help="入参键名：--device（默认 device）")
    p.add_argument("--imei-key", default="imei", help="入参键名：--imei（默认 imei）")
    p.add_argument("--mcp-base-key", default="mcp_base", help="入参键名：--mcp-base（默认 mcp_base）")
    p.add_argument("--relay-key", default="relay_host", help="入参键名：--relay-host（默认 relay_host）")
    p.add_argument("--retest-tc-key", default="retest_tc", help="入参键名：--retest-tc（默认 retest_tc）")
    p.add_argument("--no-defect-report-key", default="no_defect_report", help="入参键名：--no-defect-report")
    p.add_argument("--no-commit-key", default="no_commit", help="入参键名：--no-commit")
    p.add_argument("--arg", action="append", default=[], metavar="K=V", help="本轮调用参数（可重复）")
    p.add_argument("--out", required=True, help="留痕 JSON 输出路径（run-scope.json）")
    p.add_argument("--json", action="store_true", help="stdout JSON 计数")
    return p


def main(argv=None) -> int:
    a = build_parser().parse_args(argv)
    a.env_map = [x.strip() for x in a.env_map.split(",") if x.strip()]
    a.selector_keys = [x.strip() for x in a.selector_keys.split(",") if x.strip()]
    result = run(a)
    out = Path(a.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return result["rc"]


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
