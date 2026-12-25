#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""screen_dedup.py —— 屏去重（源 §8.12 内联片段机械化为脚本）

**判定用像素比对，不用文件名/md5**：同名副本的 PNG 编码可能不同（md5 异）但像素全等——
批量作业第一步必须全库跑一遍效果图两两比对，否则会在重复屏上白做工。

分档（阈值经命令行传入，config 显式默认；本脚本零业务路径默认值）：

  A 像素全等   组内 mean diff ≤ --same-max（默认 0.0）→ **只做 1 个代表屏**，其余屏复用 + 开头 alias 说明
  B 近似重复   组内 max mean < --near-max（默认 1.0）且差异局限局部 → 代表屏照做 + 「差异说明」小节
  C 状态变体   组内 max mean ≤ --variant-max（默认 15.0）且差异成片 → 各自独立做
  D 不同屏     mean > --variant-max → 独立做

用法:
  python3 screen_dedup.py --ui-dir <ui 树> [--same-max 0.0] [--near-max 1.0] [--variant-max 15.0]
                          [--only 01,03] [--exclude 00] [--json]

stdout：人读分组表 + 末行 JSON 摘要（run.py 抄计数进台账）。
rc=0 完成（分组是**信息不是判负**——A/B 档是否复用由本步策略正文的处置口径决定）；
rc=2 ui 根不可读 / 没有任何 <域>/<屏>/效果图.png。

⚠ A/B 档「复用代表屏内容」时，`file` 指向必须一起处理（源 §8.12 实测：只照抄 manifest、
素材目录没复制/改指 → 47 条断链 + 拼装残差 26.017/255）。处置口径见 strategy.md。

依赖：numpy + Pillow。
"""

from __future__ import annotations

import argparse
import glob
import itertools
import json
import os
import sys

import numpy as np
from PIL import Image

EXIT_OK, EXIT_INPUT = 0, 2


def _load(path: str):
    return np.asarray(Image.open(path).convert("RGB")).astype(int)


def _domains_filter(names: list[str], only: str, exclude: str) -> set[str] | None:
    sel = None
    if only:
        sel = {s.strip() for s in only.split(",") if s.strip()}
    if exclude:
        ex = {s.strip() for s in exclude.split(",") if s.strip()}
        sel = (sel or {n.split("/")[0] for n in names}) - ex
    return sel


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--ui-dir", required=True, help="ui 树根（含 <域>/<屏>/效果图.png）")
    ap.add_argument("--same-max", type=float, default=0.0, help="A 档上界（默认 0.0=像素全等）")
    ap.add_argument("--near-max", type=float, default=1.0, help="B 档上界（默认 1.0）")
    ap.add_argument("--variant-max", type=float, default=15.0, help="C 档上界（默认 15.0）")
    ap.add_argument("--only", default="", help="只扫这些域（逗号分隔）")
    ap.add_argument("--exclude", default="", help="排除这些域（逗号分隔）")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args()

    ui = os.path.abspath(a.ui_dir)
    if not os.path.isdir(ui):
        print(json.dumps({"ok": False, "error": f"ui_dir_not_found: {ui}"}, ensure_ascii=False))
        return EXIT_INPUT
    shots = sorted(glob.glob(os.path.join(ui, "*", "*", "效果图.png")))
    if not shots:
        print(json.dumps({"ok": False, "error": f"no_shot: {ui}/*/*/效果图.png"}, ensure_ascii=False))
        return EXIT_INPUT

    names = [f"{os.path.basename(os.path.dirname(os.path.dirname(p)))}/{os.path.basename(os.path.dirname(p))}"
             for p in shots]
    sel = _domains_filter(names, a.only, a.exclude)
    if sel is not None:
        keep = [(n, p) for n, p in zip(names, shots) if n.split("/")[0] in sel]
        names = [n for n, _ in keep]
        shots = [p for _, p in keep]

    imgs = {}
    for n, p in zip(names, shots):
        try:
            imgs[n] = _load(p)
        except Exception as ex:  # noqa: BLE001
            print(f"[WARN] 读图失败 {n}: {type(ex).__name__}: {ex}", file=sys.stderr)

    pairs = []
    for x, y in itertools.combinations(sorted(imgs), 2):
        d = np.abs(imgs[x] - imgs[y])
        mean = float(d.mean())
        if mean > a.variant_max:
            continue
        m = d.mean(axis=2) > 25
        pairs.append({"a": x, "b": y, "mean": round(mean, 4),
                      "local_frac": round(100.0 * float(m.mean()), 2)})

    # 传递闭包成组（A≡B、B≡C ⇒ 3 件簇；否则会报 3 对）
    parent: dict[str, str] = {n: n for n in imgs}

    def find(v: str) -> str:
        while parent[v] != v:
            parent[v] = parent[parent[v]]
            v = parent[v]
        return v

    for p in pairs:
        ra, rb = find(p["a"]), find(p["b"])
        if ra != rb:
            parent[rb] = ra

    buckets: dict[str, list[str]] = {}
    for n in imgs:
        buckets.setdefault(find(n), []).append(n)

    groups = []
    for members in buckets.values():
        members = sorted(members)
        ms = [p["mean"] for p in pairs if p["a"] in members and p["b"] in members]
        mx = max(ms) if ms else 0.0
        if len(members) == 1:
            bucket = "D"
        elif mx <= a.same_max:
            bucket = "A"
        elif mx < a.near_max:
            bucket = "B"
        else:
            bucket = "C"
        groups.append({"bucket": bucket, "size": len(members), "members": members,
                       "max_mean": round(mx, 4),
                       "representative": members[0],
                       "action": {"A": "只做代表屏；其余复用 + 开头 alias 说明（⚠ 素材 file 指向一起处理）",
                                  "B": "代表屏照做；副本屏复用 + 「差异说明」小节（差异区坐标+内容+原因）",
                                  "C": "各自独立做（不同挡位/模式/图标点亮组合/电量状态的设计帧）",
                                  "D": "独立做"}[bucket]})
    groups.sort(key=lambda g: (g["bucket"], g["members"]))

    if not a.json:
        print(f"扫描 {len(imgs)} 屏，{len(pairs)} 对 mean ≤ {a.variant_max}")
        for g in groups:
            if g["size"] > 1:
                print(f"[{g['bucket']}] max_mean={g['max_mean']:.3f}  " + " ≡ ".join(g["members"]))
    print(json.dumps({"ok": True, "scanned": len(imgs), "pair_count": len(pairs),
                      "near_pairs": pairs, "groups": groups,
                      "bucket_counts": {b: sum(1 for g in groups if g["bucket"] == b)
                                        for b in ("A", "B", "C", "D")}},
                     ensure_ascii=False))
    return EXIT_OK


if __name__ == "__main__":
    sys.exit(main())
