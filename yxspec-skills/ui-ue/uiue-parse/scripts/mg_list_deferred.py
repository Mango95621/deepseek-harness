#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""mg_list_deferred.py — 抽取澄清答案中「交需求/设计确认」类**范围提示**，单列成清单

背景：澄清按「问题」逐条作答，绝大多数答案是确定的；但部分答案在给出结论后**附带**一句
范围提示（如「若需按其它信号单独换图，属新增需求，交工业设计确认」「触屏/滑动及其余车把
实体件的对应关系仍以整机键位表为准」）。这类提示**不是未答项**，但下游（SWE.1 软件需求 /
工业设计 / 需求）需要单独看到，否则会被淹没在正文里。

本脚本只做**抽取**，不改任何澄清文件——与门禁规则 a（`open` 需登记 依据+负责人）互补：
  · 规则 a 管「真正的开放项」（如实标 open，登记后方可放行）
  · 本清单管「已答但带范围提示的项」（保持 answered，另册提示）

用法
----
  python3 mg_list_deferred.py --root project/inputs/parsed_ui_ue --out <out.md>
"""
import argparse
import os
import re
import sys

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

# 提示类别 → 关键词（命中即归入该类的清单）
CATS = [
    ("范围外/新增需求（交需求或工业设计确认）",
     ["属新增需求", "新增需求", "交需求", "交工业设计", "交设计"]),
    ("权威在别处（以整机键位表/整车定义为准）",
     ["以整机键位表为准", "以整车", "整车故障定义", "以整车故障列表为准"]),
    ("设计侧未给定（需工业设计补值）",
     ["需工业设计给定", "待工业设计", "需设计给定", "请工业设计确认", "设计稿未给"]),
]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--root", default="project/inputs/parsed_ui_ue")
    ap.add_argument("--out", required=True)
    a = ap.parse_args()

    base = os.path.join(a.root, "澄清")
    buckets = {name: [] for name, _ in CATS}
    for dom in sorted(os.listdir(base)):
        d = os.path.join(base, dom)
        if not os.path.isdir(d):
            continue
        for f in sorted(os.listdir(d)):
            p = os.path.join(d, f)
            txt = open(p, encoding="utf-8").read()
            screen = f[: -len("-澄清.md")]
            for m in re.finditer(r"\*\*(?P<id>[ABCY]\d+|C\d+)\｜(?P<rest>[^\n]*)\n(?P<body>.*?)(?=\n\*\*|\Z)",
                                 txt, re.S):
                body = m.group("body")
                am = re.search(r"答：\s*(.*?)(?=\n\s*(?:>|##|\Z))", body, re.S)
                if not am:
                    continue
                ans = am.group(1).strip().replace("\n", " ")
                for name, kws in CATS:
                    if any(k in ans for k in kws):
                        buckets[name].append((dom, screen, m.group("id"), ans))
                        break

    tot = sum(len(v) for v in buckets.values())
    L = ["# 澄清「范围提示」清单（已答，非未答项）", "",
         "> 由 `mg_list_deferred.py` 从 `澄清/**` 抽取。这些条目**均已作答**，",
         "> 只是在结论后附带了范围提示；单列供 SWE.1 / 工业设计 / 需求 对照。",
         f"> 合计 **{tot}** 条。", ""]
    for name, _ in CATS:
        rows = buckets[name]
        L.append(f"## {name}（{len(rows)}）")
        L.append("")
        if not rows:
            L.append("（无）")
            L.append("")
            continue
        L.append("| 域 | 屏 | 条目 | 答案摘录 |")
        L.append("|---|---|---|---|")
        for dom, screen, tid, ans in rows:
            L.append(f"| {dom} | {screen} | {tid} | {ans[:200].replace('|', '/')} |")
        L.append("")

    with open(a.out, "w", encoding="utf-8") as fh:
        fh.write("\n".join(L) + "\n")
    print(f"[mg_list_deferred] 合计 {tot} 条 → {a.out}")
    for name, _ in CATS:
        print(f"[mg_list_deferred]   {name} = {len(buckets[name])}")


if __name__ == "__main__":
    main()
