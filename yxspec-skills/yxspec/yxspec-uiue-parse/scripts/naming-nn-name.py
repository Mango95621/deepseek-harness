#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""run.py — nn-name（uiue-parse A3 交付名 + A3.5 节点数基准 + 下游三件胶水）

源：SKILL.md §2 A3（「交付名取自屏旁备注【NN-NN】屏名；缺/重复 → fallback + 复述用户人工确认」）、
A3.5（「记每屏 MCP/元素树节点数，作 A4 复核的应有清单 | 基准落账」）、§1 A3 行（`uiue_nn_name.py`）、
node-flow §四.1（交付名 = `qb_` 去前缀 / 重名 `_2` / 域号屏号不进文件名）、§8（near_px 200px 规约）；
故障行 SKILL §5「交付名塌陷/重复 → 走 fallback + 人工确认定名，禁直接交付」「Windows 目录名非法 → 清洗」。

本脚本 = 定名工具（同 cell `uiue_nn_name.py`，逐字节搬运）的驱动 + 三件胶水的确定性派生：

    python3 run.py --tree <prefix_tree.json> --corpus <corpus 根> --near-px 200 \
        --glue-dir <运行态根> --json

胶水（源包内无生产方 = 源侧调用链缺口，本步补齐，见迁移报告 §2.4）：
    screens.json     {"screens":[{id,name,domain}]}                      → mg_exportapi.js --screens
    full_frames.json {"frames":[{id,name}]}                              → uiue_rebuild.py --names
    anno_map.json    [{screenId,screenName,annoText,board}]               → uiue_rebuild.py --anno

rc=0 → 定名与基准落盘；rc=2 → 枚举产物缺失/不可解析，或定名工具失败（禁手写顶替）。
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

EXIT_OK = 0
EXIT_BAD = 2

ILLEGAL = re.compile(r'[\\/:*?"<>|]')


def _now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def clean(name: str) -> str:
    """Windows 目录名清洗（源 §5：非法字符 → `_`）。"""
    return ILLEGAL.sub("_", str(name or "")).strip() or "unnamed"


def load_json(p: Path):
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as e:
        print(f"[nn-name] 不可解析 {p}: {e}", file=sys.stderr)
        return None


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="uiue-parse A3 交付名 + 基准 + 下游胶水")
    ap.add_argument("--tree", required=True, help="prefix_tree.json（枚举产物）")
    ap.add_argument("--corpus", required=True, help="语料/工作区根（name_map.json 落 <corpus>/_meta/）")
    ap.add_argument("--near-px", required=True, type=float, help="紧邻备注阈值（源 §8：200）")
    ap.add_argument("--glue-dir", required=True, help="三件胶水落点（运行态根）")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args(argv)

    tree = Path(a.tree)
    if not tree.is_file() or load_json(tree) is None:
        print(f"[nn-name] 枚举产物缺失/不可解析: {tree}", file=sys.stderr)
        return EXIT_BAD

    tool = Path(__file__).resolve().parent / "uiue_nn_name.py"
    if not tool.is_file():
        print(f"[nn-name] 定名工具缺失: {tool}", file=sys.stderr)
        return EXIT_BAD
    corpus = Path(a.corpus)
    cmd = [sys.executable, str(tool), "--tree", str(tree), "--out", str(corpus),
           "--near-px", str(a.near_px)]
    # 子进程输出含中文：Windows 缺省按 GBK 解码会在读线程抛 UnicodeDecodeError（输出被吞），统一 UTF-8
    r = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace",
                       env={**os.environ, "PYTHONUTF8": "1"})
    sys.stdout.write(r.stdout or "")
    sys.stderr.write(r.stderr or "")
    if r.returncode != 0:
        print(f"[nn-name] 定名工具 rc={r.returncode}", file=sys.stderr)
        return EXIT_BAD

    nm_path = corpus / "_meta" / "name_map.json"
    nm = load_json(nm_path)
    if not nm or not isinstance(nm.get("screens"), list):
        print(f"[nn-name] name_map 缺失或无 screens: {nm_path}", file=sys.stderr)
        return EXIT_BAD
    screens = nm["screens"]

    # 三件胶水（确定性派生；不引入 name_map 之外的事实）
    glue = Path(a.glue_dir)
    glue.mkdir(parents=True, exist_ok=True)
    out_screens = [{"id": s.get("screen_nodeId", ""), "name": clean(s.get("deliverable", "")),
                    "domain": clean(s.get("domain_label", ""))} for s in screens]
    out_frames = [{"id": s.get("screen_nodeId", ""), "name": clean(s.get("deliverable", ""))}
                  for s in screens]
    out_anno = [{"screenId": s.get("screen_nodeId", ""), "screenName": s.get("screen_name", ""),
                 "annoText": s.get("anno", ""), "board": clean(s.get("domain_label", ""))}
                for s in screens]
    (glue / "screens.json").write_text(
        json.dumps({"screens": out_screens}, ensure_ascii=False, indent=1), encoding="utf-8")
    (glue / "full_frames.json").write_text(
        json.dumps({"frames": out_frames}, ensure_ascii=False, indent=1), encoding="utf-8")
    (glue / "anno_map.json").write_text(
        json.dumps(out_anno, ensure_ascii=False, indent=1), encoding="utf-8")

    # 基准（A3.5）：每屏元素树节点数（A4 复核的「应有清单」）+ 需澄清清单
    baseline = {clean(s.get("deliverable", "")): int(s.get("elem_count") or 0) for s in screens}
    # 按屏 nodeId 记账：交付名会因同名屏（home / home_2…）与 qb_ 原名对不上，差集比对以 nodeId 为准
    baseline_by_id = {str(s.get("screen_nodeId", "")): int(s.get("elem_count") or 0)
                      for s in screens if s.get("screen_nodeId")}
    needs_clarify = []
    for s in screens:
        dsrc, ssrc = s.get("domain_code_src", ""), s.get("screen_code_src", "")
        dl = clean(s.get("deliverable", ""))
        if dsrc != "screen-annotation" or ssrc != "screen-annotation":
            needs_clarify.append({"deliverable": dl, "orig": s.get("screen_name", ""),
                                  "anno": s.get("anno", ""),
                                  "domain_code_src": dsrc, "screen_code_src": ssrc})
        if re.search(r"_\d+$", dl):
            needs_clarify.append({"deliverable": dl, "orig": s.get("screen_name", ""),
                                  "anno": s.get("anno", ""), "reason": "name_collision_suffix"})
    domains = []
    for s in screens:
        dl = clean(s.get("domain_label", ""))
        if dl not in domains:
            domains.append(dl)
    report = {
        "checked_at": _now(),
        "counts": {"domains": len(domains), "screens": len(screens),
                   "elements": sum(baseline.values()), "needs_clarify": len(needs_clarify)},
        "domains": domains,
        "baseline": baseline,          # A3.5 节点数基准（按交付名，仅供阅读；同名屏会合并）
        "baseline_by_id": baseline_by_id,  # A3.5 节点数基准（按屏 nodeId，差集机检以此为准）
        "needs_clarify": needs_clarify,
        "glue": {"screens": str(glue / "screens.json"), "full_frames": str(glue / "full_frames.json"),
                 "anno_map": str(glue / "anno_map.json")},
    }
    (corpus / "name_report.json").write_text(
        json.dumps(report, ensure_ascii=False, indent=1), encoding="utf-8")

    payload = {"ok": True, "rc": EXIT_OK, "counts": report["counts"],
               "artifacts": {"name_map": str(nm_path), "name_report": str(corpus / "name_report.json"),
                             **report["glue"]}}
    if a.json:
        print(json.dumps(payload, ensure_ascii=False, indent=1))
    else:
        print(f"[nn-name] 域 {report['counts']['domains']} / 屏 {report['counts']['screens']} / "
              f"元素 {report['counts']['elements']} / 需澄清 {report['counts']['needs_clarify']}")
    if needs_clarify:
        print(f"[nn-name] 提示：{len(needs_clarify)} 屏按 fallback/重名定名 → 必须向用户复述并由人工确认定名"
              f"（原始帧名与备注已记入 name_report.json）", file=sys.stderr)
    return EXIT_OK


if __name__ == "__main__":
    sys.exit(main())
