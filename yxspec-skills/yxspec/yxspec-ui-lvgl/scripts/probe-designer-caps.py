#!/usr/bin/env python3
"""run.py — designer-caps（Designer 能力探测的环境预检与结果落盘，源 scripts/probe_designer_caps.py 逻辑迁移）

**本脚本不调用 MCP，也不应该尝试调用。** 原因是实测结论（源脚本头注）：

  1. Designer 的 bridge 只监听 **Windows** 的 127.0.0.1:39001，跨环境直连不通；
  2. MCP server 是 stdio 进程，MCP 协议握手由 **agent（主 agent）** 侧的 MCP 客户端完成，
     不是 shell 脚本能代劳的。

因此职责切分为：

  - **脚本**（本文件）：① 环境/bridge 可达性预检（真实探测，含跨环境两侧）；② 校验并落盘主 agent
    经 MCP `batch_get` 得到的**能力探测结果**。
  - **主 agent**：用已注册的 `mcp__beken_lvgl_ui_designer__*` 工具执行 `batch_get`，读出组件
    properties，回答"Designer 是否支持 visible/hidden 类属性"。

CLI::

    # ① 环境预检（不依赖 Designer 是否已打开工程）
    python3 run.py --check-env --port 39001 --snapshot <json> --json

    # ② 打印待探测项与结果 schema（主 agent 据此发起 batch_get）
    python3 run.py --schema --json

    # ③ 落盘主 agent 的探测结果
    python3 run.py --record <probe-result.json> --spec-config <yxspec.json> --ui-dir <dir> --json

退出码：
  0  成功
  1  输入缺失/损坏
  3  环境预检未通过（Designer 未运行 / bridge 不通）——由主 agent 据此提示用户
"""

from __future__ import annotations

import argparse
import json
import re
import shutil
import subprocess
import sys
from datetime import datetime
from pathlib import Path

EXIT_OK = 0
EXIT_INPUT = 1
EXIT_ENV = 3

CAPS_NAME = "designer-caps-{spec}.json"

# 主 agent 经 MCP batch_get 应回答的问题（探测项清单，源 PROBE_ITEMS 逐字）
PROBE_ITEMS = [
    {"key": "component_visible_property",
     "question": "组件是否支持 visible / hidden 类属性（用于 state_light 的亮灭切换）？",
     "mcp_hint": "batch_get 读取一个 image 组件的 properties，检查是否存在 visible/hidden 键",
     "values": ["supported", "unsupported", "unknown"]},
    {"key": "component_property_names",
     "question": "该组件 properties 中与显隐相关的键名原文（无则空数组）",
     "mcp_hint": "batch_get 返回的 properties 键清单，如 [\"visible\"] 或 [\"hidden\"]",
     "values": "string[]"},
    {"key": "widget_types_available",
     "question": "可创建的控件类型（确认 label / digitalclock 可用）",
     "mcp_hint": "参考已装 skill beken-lvgl-ui-designer 的组件类型清单",
     "values": "string[]"},
    {"key": "font_available",
     "question": "montserrat 字体可用？（alibaba_puhuiti 字符集不全，实测禁用）",
     "mcp_hint": "batch_get 读取文本组件字体属性",
     "values": ["available", "unavailable", "unknown"]},
]

SCHEMA = {
    "schema": "yxspec.ui-designer-caps/v1",
    "spec_id": "<spec>",
    "probed_at": "YYYY-MM-DD HH:mm:ss",
    "designer_reachable": True,
    "ai_workspace_path": "<绝对路径>",
    "caps": {item["key"]: None for item in PROBE_ITEMS},
    "notes": [],
}


def _now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def _emit(payload: dict, as_json: bool) -> None:
    if as_json:
        print(json.dumps(payload, ensure_ascii=False, indent=2))


def read_spec_id(spec_config: Path) -> str:
    """spec_id 唯一来源 = 产品配置（project/config/yxspec.json 顶层 spec_id）。"""
    try:
        text = spec_config.read_text(encoding="utf-8")
    except OSError:
        return ""
    m = re.search(r'"spec_id"\s*:\s*"([^"]+)"', text)
    return m.group(1).strip() if m else ""


def _write_snapshot(path: Path, payload: dict) -> None:
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    except OSError as exc:
        print(f"[ui-lvgl/probe] 快照写入失败：{exc}", file=sys.stderr)


def find_mastergo_script() -> Path | None:
    """定位外部依赖 mastergo-to-lvgl 的 wsl-launch-mcp.sh（跨宿主取第一个存在的）。

    外部能力**只读、不编排**：找不到 → 降级为 bridge 单路探测，不阻断（源逻辑保留）。
    """
    here = Path(__file__).resolve()
    roots = [
        here.parent.parent.parent / "mastergo-to-lvgl/scripts/wsl-launch-mcp.sh",
        Path.home() / ".claude/skills/mastergo-to-lvgl/scripts/wsl-launch-mcp.sh",
        Path.home() / ".agents/skills/mastergo-to-lvgl/scripts/wsl-launch-mcp.sh",
    ]
    for r in roots:
        if r.is_file():
            return r
    return None


def probe_windows_bridge(port: int = 39001, timeout_s: int = 25) -> dict:
    """经 Windows interop 探测 bridge 可达性。

    bridge 只监听 Windows 回环，故必须借 Windows 侧进程发请求。
    输出刻意只用 ASCII token，规避 powershell 的 GBK 中文编码乱码问题。
    """
    if not shutil.which("powershell.exe"):
        return {"probed": False, "reason": "无 powershell.exe（非 WSL/Windows interop 环境）"}
    ps = (
        "$ErrorActionPreference='Stop';"
        "try{$r=Invoke-WebRequest -Uri 'http://127.0.0.1:%d/' -TimeoutSec 5 -UseBasicParsing;"
        "Write-Output ('BRIDGE_OK_' + $r.StatusCode)}"
        "catch{"
        "if($_.Exception.Response){Write-Output ('BRIDGE_OK_' + [int]$_.Exception.Response.StatusCode)}"
        "else{Write-Output 'BRIDGE_FAIL'}}"
    ) % port
    try:
        out = subprocess.run(["powershell.exe", "-NoProfile", "-Command", ps],
                             capture_output=True, text=True, timeout=timeout_s)
    except (OSError, subprocess.TimeoutExpired) as exc:
        return {"probed": False, "reason": f"powershell 调用失败：{exc}"}
    text = (out.stdout or "") + (out.stderr or "")
    if "BRIDGE_OK_" in text:
        code = text.split("BRIDGE_OK_", 1)[1].strip().split()[0]
        # 任何 HTTP 响应码（含 404）都证明端口在听、进程可达
        return {"probed": True, "listening": True, "http_status": code}
    return {"probed": True, "listening": False, "detail": text.strip()[:200]}


def check_env(port: int, timeout_s: int) -> dict:
    result: dict = {"port": port, "checked_at": _now()}
    script = find_mastergo_script()
    result["mastergo_script"] = str(script) if script else None
    if script:
        try:
            out = subprocess.run(["bash", str(script), "--check"],
                                 capture_output=True, text=True, timeout=60)
            result["check_rc"] = out.returncode
            result["check_output"] = (out.stdout or "") + (out.stderr or "")
        except (OSError, subprocess.TimeoutExpired) as exc:
            result["check_rc"] = -1
            result["check_output"] = f"调用失败：{exc}"
    else:
        result["check_rc"] = -1
        result["check_output"] = "未找到 mastergo-to-lvgl/scripts/wsl-launch-mcp.sh（外部依赖缺失，降级）"
    result["bridge"] = probe_windows_bridge(port, timeout_s)
    ok = (result.get("check_rc") == 0) or result["bridge"].get("listening")
    result["designer_reachable"] = bool(ok)
    return result


def record(root: Path, spec: str, src: Path, ui_dir: str) -> int:
    if not src.is_file():
        _emit({"ok": False, "error": {"code": "PROBE_RESULT_NOT_FOUND",
                                      "message": f"探测结果文件不存在：{src}"}}, True)
        return EXIT_INPUT
    try:
        data = json.loads(src.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        _emit({"ok": False, "error": {"code": "PROBE_RESULT_INVALID",
                                      "message": f"解析失败：{exc}"}}, True)
        return EXIT_INPUT

    caps = data.get("caps") or {}
    missing = [i["key"] for i in PROBE_ITEMS if i["key"] not in caps]
    out = {
        "schema": "yxspec.ui-designer-caps/v1",
        "spec_id": spec,
        "probed_at": data.get("probed_at") or _now(),
        "designer_reachable": data.get("designer_reachable", True),
        "ai_workspace_path": data.get("ai_workspace_path", ""),
        "caps": caps,
        "notes": data.get("notes") or [],
        "probe_items_answered": len(PROBE_ITEMS) - len(missing),
        "probe_items_missing": missing,
    }
    out_path = root / ui_dir / CAPS_NAME.format(spec=spec)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(out, ensure_ascii=False, indent=2) + "\n",
                        encoding="utf-8")

    # state_light 承载决策：visible 支持 → Designer 内配置；否则双素材切换契约
    vis = caps.get("component_visible_property")
    decision = {
        "supported": "Designer 内配置显隐（state_light 走组件属性切换）",
        "unsupported": "Designer 不支持 → UE 侧按双素材切换契约实现（本命令只定契约）",
        "unknown": "未探测 → 禁止臆断，重新探测后再定",
    }.get(vis, "未探测 → 禁止臆断，重新探测后再定")

    _emit({"ok": not missing, "out": str(out_path),
           "probe_items_missing": missing,
           "state_light_decision": decision}, True)
    return EXIT_OK if not missing else EXIT_INPUT


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(
        description="Designer 能力探测：环境预检 + 结果落盘（不做 MCP 调用）")
    ap.add_argument("--check-env", action="store_true", help="环境/bridge 可达性预检")
    ap.add_argument("--schema", action="store_true", help="打印待探测项与结果 schema")
    ap.add_argument("--record", default=None, help="落盘主 agent 的 MCP 探测结果 JSON")
    ap.add_argument("--spec-config", default=None, help="产品配置（--record 时必填，spec_id 来源）")
    ap.add_argument("--ui-dir", default=None, help="designer-caps-<spec>.json 落点目录（--record 时必填）")
    ap.add_argument("--snapshot", default=None, help="--check-env 结果留痕路径（project/traceability/…）")
    ap.add_argument("--port", type=int, default=39001, help="Designer bridge 端口（源实测默认 39001）")
    ap.add_argument("--timeout", type=int, default=25, help="Windows 侧 bridge 探测超时（秒）")
    ap.add_argument("--root", default=".", help="工作区根（默认 cwd = 仓根）")
    ap.add_argument("--spec-id", default=None)
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args(argv)

    root = Path(args.root).resolve()

    if args.schema:
        _emit({"probe_items": PROBE_ITEMS, "result_schema": SCHEMA,
               "controller_action": "用 mcp__beken_lvgl_ui_designer__batch_get 执行上述探测项，"
                                    "把结果写成 schema 形态的 JSON 后交给 --record"},
              args.json or True)
        return EXIT_OK

    if args.check_env:
        res = check_env(args.port, args.timeout)
        if args.snapshot:
            _write_snapshot(root / args.snapshot, res)
        _emit(res, args.json or True)
        if not args.json and res.get("check_output"):
            print(res["check_output"])
        return EXIT_OK if res["designer_reachable"] else EXIT_ENV

    if args.record:
        if not args.spec_config or not args.ui_dir:
            print("[ui-lvgl/probe] --record 需要同时提供 --spec-config 与 --ui-dir", file=sys.stderr)
            return EXIT_INPUT
        spec = args.spec_id or read_spec_id(root / args.spec_config)
        if not spec:
            print(f"[ui-lvgl/probe] spec_id 不可得：{root / args.spec_config}", file=sys.stderr)
            return EXIT_INPUT
        return record(root, spec, Path(args.record), args.ui_dir)

    ap.print_help()
    return EXIT_INPUT


if __name__ == "__main__":
    sys.exit(main())
