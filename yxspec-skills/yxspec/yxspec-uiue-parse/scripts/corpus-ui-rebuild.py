#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""run.py — ui-rebuild（uiue-parse A6 落 ui 语料 + A7 骨架）

源：SKILL.md §2 A6「落 ui 语料」、§1 A6 行（`uiue_rebuild.py`：md+manifest 直读 elements.json
idx→file；无 `_meta/_work`；共用元素去重）、§3 产物树、output-contract「结构/填充/链接纪律」、
§5 故障行（配图错位 → 按当前 idx 重建 `图片/.export.json`；Windows 目录名非法 → 清洗）；
脚本自述的**覆盖铁律**：写 `ue/` 骨架时不比对旧内容直接覆盖 → A7/A8 后禁止重跑。

    python3 run.py --export <export 根> --anno <anno_map.json> --names <full_frames.json> \
        --out <parsed_ui_ue> --json [--force]

① 覆盖铁律闸：扫 `ue/` 里是否已有填充痕迹（正文脱离骨架占位形态，如不含 🟨）——
   命中且无 `--force` → rc=4 拒绝（重跑 = 清空填充内容）；
② 跑同 cell 的 `uiue_rebuild.py`（源件逐字节搬运，唯一机械生产方）；
③ 统计 ui/ue 两面落盘数，供台账计数。

rc=0 → 语料树与骨架落盘；rc=2 → 输入缺件/工具失败；rc=4 → 覆盖铁律拒绝（需备份后 --force）。
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from datetime import datetime
from pathlib import Path

EXIT_OK = 0
EXIT_INPUT = 2
EXIT_GUARD = 4

ANSWER_RE = re.compile(r"答[ \t　]*[:：][ \t　]*(?!待答复)[^\s]", re.M)
# ↑ 只认同一行；`\s*` 会跨行把空骨架「答：」+ 下一行「> 状态」误判为已回填（实测骨架一生成即无法重跑）。
#   「待答复」是 UE 步登记的开放项占位，不算回填。


def _now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def find_filled_ue(ue_dir: Path) -> list[str]:
    """已填充探针（2026-10-23 起探 ue）：ue 正文脱离骨架占位形态（不含 🟨）即视为已填充。
    返回命中文件（相对 ue_dir）。"""
    hits: list[str] = []
    if not ue_dir.is_dir():
        return hits
    for p in sorted(ue_dir.rglob("*.md")):
        try:
            txt = p.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        if "🟨" not in txt:
            hits.append(p.relative_to(ue_dir).as_posix())
    return hits


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="uiue-parse A6 语料重建（带覆盖铁律闸）")
    ap.add_argument("--export", required=True, help="导出根")
    ap.add_argument("--anno", required=True, help="anno_map.json")
    ap.add_argument("--names", required=True, help="full_frames.json")
    ap.add_argument("--out", required=True, help="产物唯一根 parsed_ui_ue")
    ap.add_argument("--clarify-dir", required=False, default="", help="（已废弃）兼容保留：澄清子系统已撤销")
    ap.add_argument("--answer-marker", action="append", default=[], help="（已废弃）兼容保留")
    ap.add_argument("--force", action="store_true", help="已回填时仍强制重建（须先备份）")
    ap.add_argument("--name-map", default="", help="定名步 name_map.json（现役命名唯一来源，透传 uiue_rebuild）")
    ap.add_argument("--legacy-common", action="store_true", help="遗留：启用 ui/_common 共用元素去重（缺省关闭）")
    ap.add_argument("--tree", default="", help="prefix_tree.json；与 --name-map 同给时语料建完即跑 note_join 融合设计批注")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args(argv)

    for p in (Path(a.export), Path(a.anno), Path(a.names)):
        if not p.exists():
            print(f"[corpus] 输入缺件: {p}", file=sys.stderr)
            return EXIT_INPUT

    filled = find_filled_ue(Path(a.out) / "ue")
    if filled and not a.force:
        payload = {"ok": False, "rc": EXIT_GUARD, "filled_ue_files": filled[:20],
                   "counts": {"filled": len(filled)},
                   "hint": "ue/ 已有填充正文：重跑本步会清空填充（覆盖铁律）——先备份 ue/，"
                           "确需重建再显式 --force"}
        print(json.dumps(payload, ensure_ascii=False, indent=1) if a.json else payload)
        print(f"[corpus] 拒绝重跑：{len(filled)} 份 ue 已填充（{filled[:3]}…）", file=sys.stderr)
        return EXIT_GUARD

    tool = Path(__file__).resolve().parent / "uiue_rebuild.py"
    if not tool.is_file():
        print(f"[corpus] 缺件 {tool}", file=sys.stderr)
        return EXIT_INPUT
    cmd = [sys.executable, str(tool), "--export", a.export, "--anno", a.anno, "--names", a.names,
           "--out", a.out, "--scripts-dir", str(tool.parent)]
    if a.name_map:
        cmd += ["--name-map", a.name_map]
    if a.legacy_common:
        cmd.append("--legacy-common")
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=3600)
    except (OSError, subprocess.SubprocessError) as e:
        print(f"[corpus] 工具执行失败: {type(e).__name__}: {e}", file=sys.stderr)
        return EXIT_INPUT
    sys.stdout.write(r.stdout or "")
    sys.stderr.write(r.stderr or "")
    if r.returncode != 0:
        print(f"[corpus] uiue_rebuild rc={r.returncode}", file=sys.stderr)
        return EXIT_INPUT

    out = Path(a.out)
    # 设计批注融合（元素级/屏级 _note + 图例）→ 每屏 ui/<大仓>/<小仓>/note_join.json；UE 步据此保留〔设计注：原文〕
    notes = {}
    if a.name_map and a.tree:
        nj = Path(__file__).resolve().parent / "note_join.py"
        rn = subprocess.run([sys.executable, str(nj), "--tree", a.tree, "--ui-root", str(out / "ui"),
                             "--name-map", a.name_map, "--json"],
                            capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=600)
        if rn.returncode != 0:
            sys.stderr.write(rn.stderr or "")
            print(f"[corpus] note_join rc={rn.returncode}", file=sys.stderr)
            return EXIT_INPUT
        try:
            notes = json.loads(rn.stdout).get("stats", {})
        except ValueError:
            notes = {"raw": (rn.stdout or "")[-300:]}
    screens = [p for p in (out / "ui").rglob("manifest.json")] if (out / "ui").is_dir() else []
    ue_docs = [p for p in (out / "ue").rglob("*.md") if not p.name.startswith("_")] \
        if (out / "ue").is_dir() else []
    common = (out / "ui" / "_common").is_dir()
    payload = {
        "ok": True, "rc": EXIT_OK,
        "counts": {"screens": len(screens), "ue_skeletons": len(ue_docs),
                   "ui_common_present": int(common)},
        "note_join": notes or "未运行（缺 --name-map / --tree）",
        "legacy_note": "ui/_common/ 若为 true = 源脚本保守去重分支触发；源 §3 产物规格已取消该机制"
                       "（源内漂移，见迁移报告 §5）" if common else "",
        "checked_at": _now(),
    }
    if a.json:
        print(json.dumps(payload, ensure_ascii=False, indent=1))
    else:
        print(f"[corpus] ui 屏 {len(screens)} / ue 骨架 {len(ue_docs)} / "
              f"_common={common} / 批注 {notes}")
    return EXIT_OK


if __name__ == "__main__":
    sys.exit(main())
