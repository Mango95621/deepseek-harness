#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""run.py — toolchain（uiue-parse A1 环境/工具链前置门禁）

源：SKILL.md §2 A1「gate-check：脚本齐全、$UIUE_OUT 可写、Node ≥18 + CDP 9333 可达；确认工作区无
历史产物残留混入本轮」+ node-flow §三 A1；故障行见 SKILL §5（mg 未定义 / CDP 未开 / 多标签选页）。

由主 agent 在 gate-check 步调用（非全局 Hook）：

    python3 run.py --work-root <dir> --product-root <dir> --state-dir <dir> \
        --node-min-major 18 --cdp-port 9333 --snapshot <gate.json> \
        --inventory <toolchain-inventory.json> --json

rc=0 → 五项硬门齐备，放行进入 acquire-credentials；
rc=2 → 缺件（脚本/目录不可写）；
rc=3 → CDP 不可达或无 /file/ 页（未开调试端口 / 未登录 / 未选中文件页）；
rc=4 → Node 版本不合 / 探测不可执行。

只探查不修复：本脚本不安装 Node、不启动浏览器、不删除历史产物（删了会掩盖「输入面不干净」）。
`--inventory` 提供两张数据表：expect_scripts（现役脚本齐全判定）+ legacy_probes（历史残留探针）；
路径相对 **stage 目录**，stage 根由本文件位置推导（不依赖 cwd，也不写死仓库相对路径）。
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import urllib.error
import urllib.request
from datetime import datetime
from pathlib import Path

EXIT_OK = 0
EXIT_MISSING = 2
EXIT_CDP = 3
EXIT_ENV = 4

PAGE_URL_RE = re.compile(r"/file/")   # 源 §0.9：只认 URL 命中 /file/ 的页面，否则 mg 未定义


def _now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def stage_dir() -> Path:
    """stage 根（含 step-flow.yaml 的目录）——由 __file__ 上溯，包/仓两种布局都成立。"""
    cur = Path(__file__).resolve()
    for anc in cur.parents:
        if (anc / "step-flow.yaml").is_file():
            return anc
    return Path.cwd()


def node_major() -> tuple[int | None, str]:
    """(主版本, 说明)。探测不可执行 → (None, 原因)。"""
    try:
        r = subprocess.run(["node", "-v"], capture_output=True, text=True, timeout=20)
    except (OSError, subprocess.SubprocessError) as e:
        return None, f"node 不可探测（{type(e).__name__}: {e}）"
    out = (r.stdout or r.stderr or "").strip()
    m = re.search(r"v?(\d+)\.", out)
    if r.returncode != 0 or not m:
        return None, f"node -v 异常 rc={r.returncode} out={out[:80]!r}"
    return int(m.group(1)), out


def cdp_pages(port: int) -> tuple[list[dict], str]:
    """读 CDP /json/list → (pages, 说明)。"""
    url = f"http://127.0.0.1:{port}/json/list"
    try:
        with urllib.request.urlopen(url, timeout=5) as resp:
            data = json.loads(resp.read().decode("utf-8", "replace"))
    except (urllib.error.URLError, OSError, ValueError) as e:
        return [], f"{url} 不可达（{type(e).__name__}: {e}）"
    pages = [p for p in (data if isinstance(data, list) else []) if p.get("type") == "page"]
    return pages, f"{url} 可读，page 标签 {len(pages)} 个"


def cdp_browser(port: int) -> str:
    """读 CDP /json/version 的 User-Agent：区分 MasterGo 桌面客户端（master-desktop）与浏览器。"""
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/json/version", timeout=5) as resp:
            v = json.loads(resp.read().decode("utf-8", "replace"))
        return str(v.get("User-Agent") or v.get("Browser") or "")
    except (urllib.error.URLError, OSError, ValueError):
        return ""


# 导出产物最深一级：<work-root>/export/<屏 nodeId>/图片/<图层名>.png（图层名实测可达 40+ 字符，留足余量）
DEEPEST_TAIL = 1 + len("export") + 1 + 24 + 1 + len("图片") + 1 + 64


def writable_probe(d: Path) -> str:
    """可创建可写探测：建目录 + 写删哨兵文件。返回 '' 表示通过。"""
    try:
        d.mkdir(parents=True, exist_ok=True)
        probe = d / ".write-probe"
        probe.write_text("ok", encoding="utf-8")
        probe.unlink()
        return ""
    except OSError as e:
        return f"{d} 不可写（{type(e).__name__}: {e}）"


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="uiue-parse A1 环境/工具链门禁")
    ap.add_argument("--work-root", required=True, help="本命令运行态唯一根（project/ 内）")
    ap.add_argument("--product-root", required=True, help="产物唯一根（parsed_ui_ue）")
    ap.add_argument("--state-dir", required=True, help="状态卡目录（extracted/uiue）")
    ap.add_argument("--node-min-major", required=True, type=int, help="Node 主版本下限（源口径 18）")
    ap.add_argument("--cdp-port", required=True, type=int, help="CDP 调试端口（源口径 9333）")
    ap.add_argument("--snapshot", required=True, help="门控快照输出（gate.json）")
    ap.add_argument("--inventory", required=True, help="探针数据表（expect_scripts / legacy_probes）")
    ap.add_argument("--json", action="store_true", help="stdout 输出 JSON 结论")
    a = ap.parse_args(argv)

    sd = stage_dir()
    inv_p = Path(a.inventory)
    if not inv_p.is_file():
        print(f"[gate] 探针数据表缺失: {inv_p}", file=sys.stderr)
        return EXIT_ENV
    try:
        inv = json.loads(inv_p.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as e:
        print(f"[gate] 探针数据表不可解析: {e}", file=sys.stderr)
        return EXIT_ENV
    expect = list(inv.get("expect_scripts") or [])
    probes = list(inv.get("legacy_probes") or [])

    root = Path.cwd()
    detail: dict = {"stage_dir": str(sd), "checked_at": _now()}

    # ① 现役脚本齐全（expect 路径为打包布局 steps/<步>/strategies/<策略>/scripts/x；
    #    平铺源码布局脚本在 <包根>/scripts/ 下——sd 为包根或 cwd（无 step-flow.yaml 时）
    #    都按 basename 在本脚本同级 scripts/ 回退，防布局漂移误报缺件）
    _flat = Path(__file__).resolve().parent
    missing = [rel for rel in expect
               if not ((sd / rel).is_file() or (sd / "scripts" / Path(rel).name).is_file()
                       or (_flat / Path(rel).name).is_file())]
    detail["scripts"] = {"expect": len(expect), "missing": missing}

    # ② 目录可写（三口）
    w_errs = {}
    for key, rel in (("product_root", a.product_root), ("work_root", a.work_root),
                     ("state_dir", a.state_dir)):
        err = writable_probe(root / rel)
        if err:
            w_errs[key] = err
    detail["writable"] = {"ok": not w_errs, "errors": w_errs}

    # ③ Node 版本
    major, note = node_major()
    node_ok = major is not None and major >= a.node_min_major
    detail["node"] = {"major": major, "min": a.node_min_major, "ok": node_ok, "note": note}

    # ④ CDP 可达 + /file/ 页
    pages, cinfo = cdp_pages(a.cdp_port)
    file_pages = [p for p in pages if PAGE_URL_RE.search(str(p.get("url") or ""))]
    cdp_ok = bool(file_pages)
    detail["cdp"] = {"port": a.cdp_port, "ok": cdp_ok, "note": cinfo,
                     "file_pages": [str(p.get("url"))[:120] for p in file_pages],
                     "other_pages": [str(p.get("url"))[:80] for p in pages if p not in file_pages]}

    # 软告警（不阻断）：CDP 来源 + 工作区路径深度
    warns = []
    ua = cdp_browser(a.cdp_port) if cdp_ok else ""
    detail["cdp"]["user_agent"] = ua[:160]
    warns.append("导出前须保证 MasterGo 窗口在前台、可见（document.visibilityState=visible）：hidden 时渲染停摆，exportAsync 永不返回，表现为切片超时与整屏效果图缺失（mg_exportapi.js 会自动 bringToFront 并做导出探针）")
    deep = len(str((root / a.work_root).resolve())) + DEEPEST_TAIL
    detail["path_depth"] = {"estimated_max": deep, "limit": 260}
    if os.name == "nt" and deep > 250:
        warns.append(f"工作区路径过深：导出切片全路径估计可达 {deep} 字符（Windows 上限 260）。"
                     "Python 侧已走长路径前缀，但资源管理器/其它工具可能打不开，建议把工作区放到更浅的目录")
    detail["warnings"] = warns

    # ⑤ 历史残留
    hits = [rel for rel in probes if (root / rel).exists()]
    detail["legacy_residue"] = {"probes": len(probes), "hits": hits}

    fails = []
    if missing:
        fails.append(("scripts", EXIT_MISSING))
    if w_errs:
        fails.append(("writable", EXIT_MISSING))
    if not cdp_ok:
        fails.append(("cdp", EXIT_CDP))
    if not node_ok:
        fails.append(("node", EXIT_ENV))
    if hits:
        fails.append(("legacy_residue", EXIT_MISSING))
    rc = fails[0][1] if fails else EXIT_OK
    payload = {"ok": not fails, "rc": rc, "failed": [k for k, _ in fails],
               "counts": {"checks": 5, "passed": 5 - len(fails), "missing_scripts": len(missing),
                          "legacy_hits": len(hits), "file_pages": len(file_pages)},
               "detail": detail}

    snap = root / a.snapshot
    try:
        snap.parent.mkdir(parents=True, exist_ok=True)
        snap.write_text(json.dumps(payload, ensure_ascii=False, indent=1), encoding="utf-8")
    except OSError as e:
        print(f"[gate] 快照落盘失败 {snap}: {e}", file=sys.stderr)

    if a.json:
        print(json.dumps(payload, ensure_ascii=False, indent=1))
    else:
        for k, v in detail.items():
            print(f"[gate] {k}: {v}")
    for w in warns:
        print(f"[gate] ⚠ {w}", file=sys.stderr)
    if fails:
        msg = {"scripts": f"缺 {len(missing)} 个现役脚本: {missing[:3]}",
               "writable": f"目录不可写: {list(w_errs)}",
               "cdp": f"CDP {a.cdp_port} 无 /file/ 页（{cinfo}）——请开启调试端口并打开/登录文件页",
               "node": f"Node 主版本 {major} < {a.node_min_major}（{note}）",
               "legacy_residue": f"检出历史产物残留: {hits}"}[fails[0][0]]
        print(f"[gate] 停步：{msg}", file=sys.stderr)
    return rc


if __name__ == "__main__":
    sys.exit(main())
