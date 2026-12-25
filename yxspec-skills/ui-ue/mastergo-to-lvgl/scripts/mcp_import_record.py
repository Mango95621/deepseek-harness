#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""mcp_import_record.py —— Designer 素材入库的「环境预检 + 契约 + 结果台账」

源 §2.1~2.6（前置配置与连通性自检）、§3 步骤 3（素材导入）、§8.21（素材名禁中文 / 已建名回填）、
§8.31（MCP 静默坑，全部靠 createdCount 判）的**机械可判部分**收编成一个 CLI：

  --check-env : 跨平台体检（Designer 安装目录 / bridge 端口 39001 / Python+Pillow / resize 脚本探测），
                快照落盘。**只探测不代启动**：Designer 没跑就 rc=3 提示用户，不盲试。
  --schema    : 打印公开 MCP 工具集与**入库操作契约**（create_image_asset 参数、createdCount 期望值），
                供主 agent 据此发起 MCP 调用（本脚本不、也不能自己调 MCP）。
  --record    : 把主 agent 记录的 MCP 调用结果与 import_list 对账，产 asset-import-log.json：
                素材名 ASCII 合法性 / target 尺寸与暂存 PNG 完全一致 / createdCount 期望值 /
                去重层（dup_of 非空）指向被复用素材 —— 任一不合即 rc=1。
  --extract-dir : 从活工程里捞一个可读可写的桥接临时目录（§8.31：WSL 的 /tmp 不行，要 Windows 侧可访问），
                供 create_image_asset 的 imagePath 用。

参数（端口/路径/期望 createdCount）全部经命令行传入，config 显式默认；本脚本零业务路径默认值。
依赖：仅标准库（Pillow 为可选体检项，缺失只报 warn 不崩）。
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import os
import re
import socket
import sys
from datetime import datetime
from pathlib import Path

EXIT_OK, EXIT_ISSUES, EXIT_INPUT, EXIT_NO_BRIDGE = 0, 1, 2, 3

NAME_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")          # Designer 资产/组件名：字母或下划线起首
# §8.31：图片 createdCount 应为 4（add + width + height + img_path）；为 3 就是丢了 img_path（静默 ok:true）
IMG_CREATED_COUNT = 4

PUBLIC_TOOLS = ["get_editor_state", "batch_get", "batch_update", "update_component",
                "add_component_tree", "get_current_page_screenshot", "create_image_asset"]


def _now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def _emit(payload: dict, as_json: bool) -> None:
    if as_json:
        print(json.dumps(payload, ensure_ascii=False, indent=1))


def _probe_designer_home(explicit: str) -> tuple[str, list[str]]:
    """探测 Designer 安装目录：显式 → LVGL_DESIGNER_HOME → 常见盘位/目录名组合。"""
    cands: list[str] = []
    if explicit:
        cands.append(explicit)
    env = os.environ.get("LVGL_DESIGNER_HOME")
    if env:
        cands.append(env)
    if os.name == "nt":
        roots = [f"{d}:\\" for d in "CDEFGH"]
        for r in roots:
            for sub in ("lvgl_designer", "lvgl_ui_designer"):
                cands.append(os.path.join(r, sub))
    else:
        for r in ("/mnt/c", "/mnt/d", "/mnt/e", "/mnt/f", "/mnt/g", "/mnt/h"):
            for sub in ("lvgl_designer", "lvgl_ui_designer"):
                cands.append(os.path.join(r, sub))
    for c in cands:
        p = Path(c)
        if not p.is_dir():
            continue
        # 直接是版本目录
        if (p / "LVGL-UI-Designer.exe").is_file() or (p / "resources" / "mcp").is_dir():
            return str(p), cands
        # 一层版本子目录
        try:
            subs = sorted([d for d in p.iterdir() if d.is_dir()], reverse=True)
        except OSError:
            continue
        for s in subs:
            if (s / "resources" / "mcp").is_dir() or (s / "LVGL-UI-Designer.exe").is_file():
                return str(s), cands
    return "", cands


def _probe_bridge(port: int, timeout: float) -> tuple[bool, str]:
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=timeout):
            return True, ""
    except OSError as e:
        return False, f"{type(e).__name__}: {e}"


def _probe_pillow() -> tuple[bool, str]:
    try:
        import PIL  # noqa: F401
        return True, getattr(PIL, "__version__", "unknown")
    except Exception as e:  # noqa: BLE001
        return False, f"{type(e).__name__}: {e}"


def cmd_check_env(a) -> int:
    home, cands = _probe_designer_home(a.designer_home)
    bridge_ok, bridge_err = _probe_bridge(a.bridge_port, a.bridge_timeout)
    pillow_ok, pillow_v = _probe_pillow()
    resize = a.resize_script
    if not resize and home:
        for rel in ("resources/ai-skill/beken-lvgl-ui-designer/scripts/resize-image.py",):
            p = Path(home) / rel
            if p.is_file():
                resize = str(p)
                break
    snapshot = {
        "generated": _now(),
        "platform": sys.platform,
        "is_wsl": bool(os.environ.get("WSL_DISTRO_NAME") or os.environ.get("WSL_INTEROP")),
        "designer_home": home,
        "designer_home_probed": cands[:12],
        "bridge_port": a.bridge_port,
        "bridge_listening": bridge_ok,
        "bridge_error": bridge_err,
        "python": sys.version.split()[0],
        "pillow": pillow_ok,
        "pillow_version": pillow_v,
        "resize_script": resize,
        "bridge_env": {"WSLENV": os.environ.get("WSLENV", ""),
                       "ELECTRON_RUN_AS_NODE": os.environ.get("ELECTRON_RUN_AS_NODE", ""),
                       "LVGL_DESIGNER_BRIDGE": os.environ.get("LVGL_DESIGNER_BRIDGE", "")},
        "public_tools": PUBLIC_TOOLS,
    }
    rc = EXIT_OK
    hints = []
    if not bridge_ok:
        rc = EXIT_NO_BRIDGE
        hints.append(f"Designer 未启动或 bridge 不可达（127.0.0.1:{a.bridge_port}）——"
                     f"先启动 Designer 并确认端口 LISTENING，再重跑本步；**不要盲试 MCP**")
        if snapshot["is_wsl"]:
            hints.append("WSL 场景：env 不会自动穿透到 Windows 进程，必须按 references/mcp-setup.md "
                         "把 WSLENV=ELECTRON_RUN_AS_NODE:LVGL_DESIGNER_BRIDGE 一并声明（否则 Electron 以 GUI 模式启动）")
    if not pillow_ok:
        rc = EXIT_ISSUES
        hints.append("缺 Pillow（暂存/验收/拼装脚本依赖）——`pip install Pillow` 后重试")
    if not resize:
        hints.append("未探测到官方 resize-image.py——@2x 入库前无法缩到 1x，"
                     "用 --resize-script 指定或用 LVGL_RESIZE_SCRIPT/LVGL_DESIGNER_HOME 指路")
    snapshot["hints"] = hints
    snapshot["ok"] = rc == EXIT_OK
    if a.snapshot:
        p = Path(a.snapshot)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(json.dumps(snapshot, ensure_ascii=False, indent=1), encoding="utf-8")
    if not a.json:
        for k in ("designer_home", "bridge_listening", "pillow", "resize_script"):
            print(f"  {k:22s}: {snapshot[k]}")
        for h in hints:
            print(f"  [HINT] {h}")
    _emit(snapshot, a.json)
    return rc


def cmd_schema(a) -> int:
    schema = {
        "public_tools": PUBLIC_TOOLS,
        "note": "其余读写全部通过 batch_get / batch_update 的操作类型完成；MCP 工具不可用时停止并请用户重启客户端",
        "import_contract": {
            "tool": "create_image_asset",
            "args": {"name": "<ASCII 素材名，不含 .png>", "imagePath": "<Windows 侧可访问的绝对路径>",
                     "targetWidth": "<必须与最终 PNG 尺寸完全一致>", "targetHeight": "<同上>",
                     "aiWorkspacePath": "<Designer 打开的 .ai-workspace 的 Windows 形态路径>"},
            "returns_assetName": "形如 xxx.png；后续组件 img_path 一律用返回的 assetName",
            "created_count_expected": IMG_CREATED_COUNT,
            "created_count_note": "图片 createdCount 应为 4（add + width + height + img_path）；"
                                  "为 3 就是 img_path 丢到了 tree 层而非 properties —— 返回 ok:true 但静默失败",
            "same_name_no_overwrite": "同名不覆盖，自动加 _copy 后缀；已成功的那批名字与后续计划不一致时，"
                                      "以已成功的名字为准回写台账",
        },
        "error_codes": {
            "DESIGNER_BRIDGE_UNAVAILABLE": "bridge 不可达：Designer 没启动 / 端口不对 / WSL 侧 env 没穿透",
            "NO_PROJECT_OPEN": "Designer 未打开工程/未进工作台",
            "AI_WORKSPACE_PATH_REQUIRED": "未传 aiWorkspacePath",
            "NOT_IN_WORKSPACE": "路径形态与 Designer 打开时的不一致（/mnt/... vs UNC）",
            "AI_WORKSPACE_MISMATCH": "路径与 Designer 当前打开的工程不一致",
            "IMAGE_SIZE_MISMATCH": "入库 PNG 实际尺寸 ≠ target（用官方 resize-image.py 缩放后重试）",
            "INVALID_PNG": "JPEG 内容起了 .png 名，先真转 PNG",
            "INVALID_ASSET_NAME": "素材名含中文或非 ASCII",
        },
        "stop_rule": "遇 NO_PROJECT_OPEN / NOT_IN_WORKSPACE / AI_WORKSPACE_PATH_REQUIRED / "
                     "AI_WORKSPACE_MISMATCH 立即停下告知用户，不盲试",
    }
    _emit(schema, a.json)
    if not a.json:
        print(json.dumps(schema, ensure_ascii=False, indent=1))
    return EXIT_OK


def cmd_record(a) -> int:
    calls_p, list_p = Path(a.calls), Path(a.import_list)
    if not calls_p.is_file():
        _emit({"ok": False, "error": f"calls_not_found: {calls_p}"}, a.json)
        return EXIT_INPUT
    if not list_p.is_file():
        _emit({"ok": False, "error": f"import_list_not_found: {list_p}"}, a.json)
        return EXIT_INPUT
    try:
        calls = json.loads(calls_p.read_text(encoding="utf-8"))
        layers = json.loads(list_p.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as e:
        _emit({"ok": False, "error": f"unreadable: {e}"}, a.json)
        return EXIT_INPUT
    if not isinstance(calls, list):
        calls = calls.get("calls") or calls.get("assets") or []
    if not isinstance(layers, list):
        layers = []

    staging = Path(a.staging) if a.staging else list_p.parent
    by_z = {}
    for l in layers:
        if isinstance(l, dict):
            by_z[l.get("z")] = l
    uniq = {l.get("asset"): l for l in layers if isinstance(l, dict) and not l.get("dup_of")}

    issues, assets = [], []
    seen: dict[str, dict] = {}
    for c in calls:
        if not isinstance(c, dict):
            continue
        name = str(c.get("name", ""))
        rec = {"name": name, "assetName": c.get("assetName"), "z": c.get("z"),
               "targetWidth": c.get("targetWidth"), "targetHeight": c.get("targetHeight"),
               "createdCount": c.get("createdCount"), "ok": c.get("ok", True)}
        if not NAME_RE.match(name):
            issues.append(f"素材名不合规（须字母/下划线起首、字母数字下划线）: {name!r}（§8.21 禁中文）")
            rec["illegal_name"] = True
        png = staging / f"{name}.png"
        if png.is_file():
            try:
                import PIL.Image as _I
                with _I.open(png) as im:
                    if (im.width, im.height) != (rec["targetWidth"], rec["targetHeight"]):
                        issues.append(f"target 尺寸与实际 PNG 不符: {name} "
                                      f"target={rec['targetWidth']}x{rec['targetHeight']} "
                                      f"实际={im.width}x{im.height}（会报 IMAGE_SIZE_MISMATCH）")
                        rec["size_mismatch"] = True
            except Exception as e:  # noqa: BLE001
                issues.append(f"PNG 不可读: {name}（{type(e).__name__}）")
        else:
            issues.append(f"暂存目录缺对应 PNG: {png}")
        cc = rec["createdCount"]
        if isinstance(cc, int) and cc != IMG_CREATED_COUNT:
            issues.append(f"createdCount={cc} ≠ {IMG_CREATED_COUNT}: {name} —— "
                          f"img_path 很可能丢到了 tree 层而非 properties（返回 ok:true 但静默失败，§8.31）")
            rec["created_count_suspect"] = True
        an = str(rec["assetName"] or "")
        if an and not an.endswith(".png"):
            issues.append(f"assetName 未以 .png 结尾: {an}（组件 img_path 必须用返回的 assetName）")
        seen[name] = rec
        assets.append(rec)

    missing = [l.get("asset") for l in uniq.values() if l.get("asset") not in seen]
    if missing:
        issues.append(f"以下唯一素材没有入库记录（{len(missing)} 张）: {missing[:10]}")

    dup_map = {}
    for z, l in sorted(by_z.items(), key=lambda kv: (kv[0] is None, kv[0])):
        if not isinstance(l, dict):
            continue
        if l.get("dup_of"):
            tgt = by_z.get(l["dup_of"]) or {}
            dup_map[str(z)] = {"layer_name": l.get("name"), "reuse_asset": tgt.get("asset"),
                               "assetName": (seen.get(tgt.get("asset")) or {}).get("assetName")}
        else:
            dup_map[str(z)] = {"layer_name": l.get("name"), "reuse_asset": l.get("asset"),
                               "assetName": (seen.get(l.get("asset")) or {}).get("assetName")}

    log = {
        "schema": "yxspec.mastergo-asset-import/1",
        "generated": _now(),
        "staging": str(staging),
        "import_list": str(list_p),
        "unique_count": len(uniq),
        "recorded_count": len(assets),
        "layer_count": len(by_z),
        "assets": assets,
        "z_to_asset": dup_map,
        "issues": issues,
        "note": "组件名取层名、img_path 取被复用素材的 assetName；同名不覆盖（Designer 自动加 _copy）",
    }
    if a.out:
        p = Path(a.out)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(json.dumps(log, ensure_ascii=False, indent=1), encoding="utf-8")
    if not a.json:
        if issues:
            for i in issues:
                print(f"  [ERR] {i}")
        else:
            print(f"  唯一素材 {len(uniq)} 张全部入库，记录 {len(assets)} 条，无问题")
    _emit({"ok": not issues, "rc": EXIT_OK if not issues else EXIT_ISSUES,
           "unique_count": len(uniq), "recorded_count": len(assets),
           "issue_count": len(issues), "issues": issues, "out": a.out or ""}, a.json)
    return EXIT_OK if not issues else EXIT_ISSUES


def cmd_extract_dir(a) -> int:
    """桥接临时目录：create_image_asset 需要 Windows 侧可访问的绝对路径（WSL 的 /tmp 不行）。"""
    cand = a.designer_home or os.environ.get("LVGL_DESIGNER_HOME", "")
    out = ""
    hint = ""
    if os.name == "nt":
        out = os.environ.get("TEMP") or r"C:\Windows\Temp"
        hint = "Windows 原生：直接用 %TEMP%（Designer 同机可访问）"
    else:
        # WSL：/tmp 在 Windows 侧不可达，改用 Windows 用户临时目录
        user = a.windows_user or os.environ.get("USER", "user")
        for drv in ("c", "d"):
            base = f"/mnt/{drv}/Users/{user}/AppData/Local/Temp"
            if os.path.isdir(base):
                out = base
                hint = f"WSL：用 Windows 侧临时目录 {base}（/tmp 不可达）"
                break
        if not out:
            hint = ("未找到 /mnt/<盘>/Users/<用户>/AppData/Local/Temp——请用 --windows-user 指定用户名，"
                    "或手工给出 Windows 侧可写目录")
    payload = {"ok": bool(out), "rc": EXIT_OK if out else EXIT_INPUT,
               "dir": out, "designer_home": cand, "hint": hint}
    if not a.json:
        print(f"  {hint}\n  {out}")
    _emit(payload, a.json)
    return payload["rc"]


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="mcp_import_record")
    sub = p.add_subparsers(dest="op", required=True)

    c = sub.add_parser("check-env", help="环境/bridge 体检（只探测，不代启动）")
    c.add_argument("--designer-home", default="")
    c.add_argument("--bridge-port", type=int, default=39001)
    c.add_argument("--bridge-timeout", type=float, default=2.0)
    c.add_argument("--resize-script", default="")
    c.add_argument("--snapshot", default="")
    c.add_argument("--json", action="store_true")
    c.set_defaults(func=cmd_check_env)

    s = sub.add_parser("schema", help="打印 MCP 工具集与入库操作契约（agent 据此调用 MCP）")
    s.add_argument("--json", action="store_true")
    s.set_defaults(func=cmd_schema)

    r = sub.add_parser("record", help="MCP 调用结果与 import_list 对账 → asset-import-log.json")
    r.add_argument("--calls", required=True, help="主 agent 记录的 MCP 调用结果 JSON（数组）")
    r.add_argument("--import-list", required=True, help="stage-assets 产出的 import_list.json")
    r.add_argument("--staging", default="", help="暂存目录（缺省 = import_list 所在目录）")
    r.add_argument("--out", required=True, help="asset-import-log.json 输出路径")
    r.add_argument("--json", action="store_true")
    r.set_defaults(func=cmd_record)

    e = sub.add_parser("extract-dir", help="给出 Windows 侧可访问的桥接临时目录")
    e.add_argument("--designer-home", default="")
    e.add_argument("--windows-user", default="")
    e.add_argument("--json", action="store_true")
    e.set_defaults(func=cmd_extract_dir)
    return p


def main(argv=None) -> int:
    a = build_parser().parse_args(argv)
    return a.func(a)


if __name__ == "__main__":
    sys.exit(main())
