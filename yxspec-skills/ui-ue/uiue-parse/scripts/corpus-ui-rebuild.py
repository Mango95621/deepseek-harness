#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""run.py — ui-rebuild（uiue-parse A6 落 ui 语料 + A7 骨架）

源：SKILL.md §2 A6「落 ui 语料」、§1 A6 行（`uiue_rebuild.py`：md+manifest 直读 elements.json
idx→file；无 `_meta/_work`；共用元素去重）、§3 产物树、output-contract「结构/填充/链接纪律」、
§5 故障行（配图错位 → 按当前 idx 重建 `图片/.export.json`；Windows 目录名非法 → 清洗）；
脚本自述的**覆盖铁律**：写 `ue/` 与 `澄清/` 骨架时不比对旧内容直接覆盖 → A7/A8 后禁止重跑。

    python3 run.py --export <export 根> --anno <anno_map.json> --names <full_frames.json> \
        --out <parsed_ui_ue> --json [--force]

① 覆盖铁律闸：扫 `澄清/` 里是否已有回填留痕（`答：` 后有内容 / 命中 --answer-marker）——
   命中且无 `--force` → rc=4 拒绝（源 §五闭环留痕硬规则：重跑 = 清空留痕）；
② 跑同 cell 的 `uiue_rebuild.py`（源件逐字节搬运，唯一机械生产方）；
③ 统计 ui/ue/澄清 三面落盘数，供台账计数。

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

ANSWER_RE = re.compile(r"答\s*[:：]\s*\S")


def _now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def find_answers(clarify_dir: Path, markers: list[str]) -> list[str]:
    """已回填留痕探针：`答：<非空>` 或命中标记文本。返回命中文件（相对 clarify_dir）。"""
    hits: list[str] = []
    if not clarify_dir.is_dir():
        return hits
    for p in sorted(clarify_dir.rglob("*.md")):
        try:
            txt = p.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        if ANSWER_RE.search(txt) or any(m and m in txt for m in markers):
            hits.append(p.relative_to(clarify_dir).as_posix())
    return hits


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="uiue-parse A6 语料重建（带覆盖铁律闸）")
    ap.add_argument("--export", required=True, help="导出根")
    ap.add_argument("--anno", required=True, help="anno_map.json")
    ap.add_argument("--names", required=True, help="full_frames.json")
    ap.add_argument("--out", required=True, help="产物唯一根 parsed_ui_ue")
    ap.add_argument("--clarify-dir", required=False, default="", help="澄清目录（覆盖铁律探针）")
    ap.add_argument("--answer-marker", action="append", default=[], help="回填标记（可重复）")
    ap.add_argument("--force", action="store_true", help="已回填时仍强制重建（须先备份）")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args(argv)

    for p in (Path(a.export), Path(a.anno), Path(a.names)):
        if not p.exists():
            print(f"[corpus] 输入缺件: {p}", file=sys.stderr)
            return EXIT_INPUT

    clarify = Path(a.clarify_dir) if a.clarify_dir else (Path(a.out) / "澄清")
    answers = find_answers(clarify, list(a.answer_marker))
    if answers and not a.force:
        payload = {"ok": False, "rc": EXIT_GUARD, "answered_files": answers[:20],
                   "counts": {"answered": len(answers)},
                   "hint": "澄清已有回填留痕：重跑本步会清空回填（源覆盖铁律）——先备份 澄清/ 与 ue/，"
                           "确需重建再显式 --force"}
        print(json.dumps(payload, ensure_ascii=False, indent=1) if a.json else payload)
        print(f"[corpus] 拒绝重跑：{len(answers)} 份澄清已回填（{answers[:3]}…）", file=sys.stderr)
        return EXIT_GUARD

    tool = Path(__file__).resolve().parent / "uiue_rebuild.py"
    if not tool.is_file():
        print(f"[corpus] 缺件 {tool}", file=sys.stderr)
        return EXIT_INPUT
    cmd = [sys.executable, str(tool), "--export", a.export, "--anno", a.anno, "--names", a.names,
           "--out", a.out, "--scripts-dir", str(tool.parent)]
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=3600)
    except (OSError, subprocess.SubprocessError) as e:
        print(f"[corpus] 工具执行失败: {type(e).__name__}: {e}", file=sys.stderr)
        return EXIT_INPUT
    sys.stdout.write(r.stdout or "")
    sys.stderr.write(r.stderr or "")
    if r.returncode != 0:
        print(f"[corpus] uiue_rebuild rc={r.returncode}", file=sys.stderr)
        return EXIT_INPUT

    out = Path(a.out)
    screens = [p for p in (out / "ui").rglob("manifest.json")] if (out / "ui").is_dir() else []
    ue_docs = [p for p in (out / "ue").rglob("*.md") if not p.name.startswith("_")] \
        if (out / "ue").is_dir() else []
    cl_files = [p for p in (out / "澄清").rglob("*.md")] if (out / "澄清").is_dir() else []
    common = (out / "ui" / "_common").is_dir()
    payload = {
        "ok": True, "rc": EXIT_OK,
        "counts": {"screens": len(screens), "ue_skeletons": len(ue_docs), "clarify_skeletons": len(cl_files),
                   "ui_common_present": int(common)},
        "legacy_note": "ui/_common/ 若为 true = 源脚本保守去重分支触发；源 §3 产物规格已取消该机制"
                       "（源内漂移，见迁移报告 §5）" if common else "",
        "checked_at": _now(),
    }
    if a.json:
        print(json.dumps(payload, ensure_ascii=False, indent=1))
    else:
        print(f"[corpus] ui 屏 {len(screens)} / ue 骨架 {len(ue_docs)} / 澄清骨架 {len(cl_files)} / "
              f"_common={common}")
    return EXIT_OK


if __name__ == "__main__":
    sys.exit(main())
