#!/usr/bin/env python3
"""swr-srs-to-prd Phase 0：SRS 盘点（上游准入 + 分组备料）。

扫描 code-to-srs 产出的 SW-SRS 成品，统计各功能域（§4.x FUN / §5.x IF）条目数与标题抽样，
输出人读清单供 Phase 1 分组：

  scan_srs.py --srs-file doc/srs/sw-srs.md --out .spawn/srs_scan.md
      rc=0 正常（stdout 一行 JSON 摘要）
      rc=1 文件不存在 / 不可读
      rc=2 SRS 为骨架无条目（提示先完成 code-to-srs）

stdout 恒为一行 JSON（供 controller 机械消费）；人读明细落 --out 文件。
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

SEC_RE = re.compile(r"^## (4|5)\.(\d+) (.+)$", re.M)
ENT_RE = re.compile(r"^#### (\S+)-SWR-(FUN|IF)-(\d{4})：(.+)$", re.M)


def main() -> int:
    ap = argparse.ArgumentParser(description="swr-srs-to-prd SRS inventory scan")
    ap.add_argument("--srs-file", required=True, type=Path)
    ap.add_argument("--out", required=True, type=Path)
    args = ap.parse_args()

    if not args.srs_file.is_file():
        print(json.dumps({"ok": False, "error": "srs_file_not_found",
                          "path": str(args.srs_file)}))
        return 1
    try:
        text = args.srs_file.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as exc:
        print(json.dumps({"ok": False, "error": "srs_file_unreadable",
                          "detail": str(exc)}))
        return 1

    entries = [(m.start(), m.group(1), m.group(2), m.group(3),
                m.group(4).strip()) for m in ENT_RE.finditer(text)]
    if not entries:
        print(json.dumps({
            "ok": False, "error": "srs_skeleton_no_entries",
            "hint": "SRS 无 SWR 条目（骨架态）——先运行 code-to-srs（含 Phase 4 merge）再运行本 skill",
            "path": str(args.srs_file)}))
        return 2

    sections = list(SEC_RE.finditer(text))

    # 逐条归节（用条目位置而非标题前缀，兼容任意 SPEC_ID）
    by_sec: dict[str, dict[str, list[str]]] = {}
    for pos, _chap, cat, seq, title in entries:
        sec = None
        for m in sections:
            if m.start() <= pos:
                sec = f"{m.group(1)}.{m.group(2)}|{m.group(3).strip()}"
            else:
                break
        sec = sec or "?|（无子节）"
        by_sec.setdefault(sec, {"FUN": [], "IF": []})[cat].append(
            f"{seq} {title[:36]}")
    domains = {k: {"fun": len(v["FUN"]), "if": len(v["IF"]),
                   "sample": (v["FUN"] + v["IF"])[:3]}
               for k, v in by_sec.items()}

    fun_n = sum(1 for e in entries if e[2] == "FUN")
    if_n = len(entries) - fun_n

    lines = [
        "# SRS 盘点（swr-srs-to-prd Phase 0）", "",
        f"- 上游：`{args.srs_file}`（{len(text.splitlines())} 行）",
        f"- 条目总数：{len(entries)}（FUN {fun_n} / IF {if_n}）",
        f"- 功能域子节：{len(by_sec)} 个", "",
        "| SRS 子节 | FUN | IF | 标题抽样 |",
        "|---|---:|---:|---|",
    ]
    for sec in sorted(domains, key=lambda s: tuple(int(x) for x in s.split("|")[0].split("."))):
        num, name = sec.split("|", 1)
        d = domains[sec]
        sample = "；".join(d["sample"]) if d["sample"] else "—"
        lines.append(f"| §{num} {name} | {d['fun']} | {d['if']} | {sample} |")
    lines += ["", "> 分组依据 srs_domain_hints（references/prd-anchor-spec.yaml）；",
              "> 每组吸收条目 ≤60，超出按条目语义面拆组。"]
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text("\n".join(lines) + "\n", encoding="utf-8")

    print(json.dumps({"ok": True, "total": len(entries), "fun": fun_n,
                      "if": if_n, "sections": len(by_sec),
                      "out": str(args.out)}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
