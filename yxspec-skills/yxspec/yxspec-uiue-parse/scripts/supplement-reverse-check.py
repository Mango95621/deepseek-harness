#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""supplement-reverse-check.py — uiue-parse「supplement-from-reverse」步红线机检。

校验①：本轮改动过的 parsed_ui_ue/ue 文档对应屏必须在 parsed_ui_ue 屏集内（越界 rc=2）。
校验②：输出补充统计（触及屏数/条数）。
口径：屏集 = parsed_ui_ue/ue/<大仓>/<小仓>.md 的既有集合 + ui/ 目录屏集；「改动」= git 变更探测交给调用方，
本脚本做静态边界核验：调用方传 --touched <逗号分隔的ue文档路径列表>（缺省=只统计不判越界）。
"""
import argparse, json, os, sys


def screens_of(parsed):
    s = set()
    ue = os.path.join(parsed, "ue")
    for dom in sorted(os.listdir(ue)) if os.path.isdir(ue) else []:
        d = os.path.join(ue, dom)
        if os.path.isdir(d):
            for f in os.listdir(d):
                if f.endswith(".md") and not f.startswith("_"):
                    s.add((dom, f[:-3]))
    return s


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--parsed", required=True)
    ap.add_argument("--reverse", required=True)
    ap.add_argument("--name-map", default="")
    ap.add_argument("--touched", default="")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args()
    known = screens_of(a.parsed)
    touched = [t for t in a.touched.split(",") if t.strip()]
    out = {"ok": True, "known_screens": len(known), "touched": 0, "violations": []}
    for t in touched:
        t = os.path.normpath(t)
        parts = t.split(os.sep)
        # .../ue/<大仓>/<小仓>.md
        if "ue" in parts:
            i = len(parts) - 1
            while i >= 0 and parts[i] != "ue":
                i -= 1
            if i >= 0 and len(parts) - i >= 3:
                dom, name = parts[i + 1], parts[i + 2][:-3] if parts[i + 2].endswith(".md") else parts[i + 2]
                if (dom, name) not in known:
                    out["violations"].append(f"{t}: 不在 parsed_ui_ue 屏集（红线：禁止新增设计稿外屏）")
                out["touched"] += 1
    out["ok"] = not out["violations"]
    if a.json:
        print(json.dumps(out, ensure_ascii=False, indent=1))
    else:
        print(f"已知屏 {out['known_screens']} / 触及 {out['touched']} / 越界 {len(out['violations'])}")
        for v in out["violations"]:
            print("VIOLATION:", v)
    sys.exit(0 if out["ok"] else 2)


if __name__ == "__main__":
    main()
