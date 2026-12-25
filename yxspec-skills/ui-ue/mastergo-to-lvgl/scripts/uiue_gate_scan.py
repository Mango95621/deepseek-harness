#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""uiue_gate_scan.py — 全库门控体检（mastergo-to-lvgl skill §8.25 附）

把 `uiue_gate.py`（单屏门控）铺到整个 UIUE 库上，产出一份**体检表**：
哪些屏过、哪些屏挂、挂在哪一项、数值多少。用于批量作业前摸底与交付前总检。

**产物一律写到独立目录（`--out`），不碰各屏自己的 `_verify/`** ——
后者其中一部分是已跟踪文件，批量重写会污染并发会话的工作树（本库确实有多会话并发）。

用法：
    python3 uiue_gate_scan.py [<ui根>] --out <扫描产物根> \
        [-j 4] [--skip-geometry] [--only 01,03] [--exclude 00] [--quiet]

产物：<扫描产物根>/体检表.md + 体检表.json + <域>/<屏>/{gate.json,report.md,...}

退出码：0 = 全部硬门通过；1 = 存在失败屏（可直接挂 CI / 交付前置）。
"""
import argparse
import glob
import json
import os
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime

HERE = os.path.dirname(os.path.abspath(__file__))
GATE = os.path.join(HERE, "uiue_gate.py")


def scan_one(page, ui_root, out_root, dom, screen, args):
    """跑单屏门控；返回 (dom, screen, result_dict)。任何异常都收成一个 FAIL 记录，不中断全库扫描。"""
    out_dir = os.path.join(out_root, dom, screen)
    os.makedirs(out_dir, exist_ok=True)
    json_path = os.path.join(out_dir, "gate.json")
    cmd = [sys.executable, GATE, page, "--ui-root", ui_root,
           "--out", out_dir, "--json", json_path, "--quiet"]
    if args.skip_geometry:
        cmd.append("--skip-geometry")
    rec = {"dom": dom, "screen": screen, "page": page}
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=args.timeout)
        rec["exit"] = p.returncode
        if p.stderr.strip():
            rec["stderr"] = p.stderr.strip()[-300:]
    except subprocess.TimeoutExpired:
        rec["exit"] = 124
        rec["stderr"] = f"超时（>{args.timeout}s）"
    if os.path.exists(json_path):
        try:
            g = json.load(open(json_path, encoding="utf-8"))
            rec["verdict"] = g.get("verdict")
            rec["checks"] = g.get("checks", [])
            m = g.get("metrics", {})
            st = m.get("stats") or {}
            rec["mean_all"] = m.get("mean_all")
            rec["mean_struct"] = st.get("mean_struct")
            rec["health"] = len(m.get("health_issues") or [])
            rec["missing"] = len(m.get("missing") or [])
            rec["sv"] = (m.get("state_visibility") or {}).get("status")
            rec["selfcert"] = len(((m.get("selfcert") or {}).get("full_screen")) or [])
            rec["redundancy"] = m.get("redundancy_pairs")
            rec["waiver"] = (g.get("lines") or {}).get("waiver")
            rec["fail"] = [c["name"] for c in rec["checks"] if c["result"] == "FAIL"]
            rec["warn"] = [c["name"] for c in rec["checks"] if c["result"] == "WARN"]
        except Exception as ex:
            rec.setdefault("verdict", "ERROR")
            rec["stderr"] = f"gate.json 解析失败：{ex}"
    else:
        rec.setdefault("verdict", "ERROR")
    return rec


def _repo_root(path):
    """从 path 向上找 .git（目录或文件均可），返回仓根；不在仓内返回 None。"""
    p = os.path.abspath(path)
    while True:
        if os.path.exists(os.path.join(p, ".git")):
            return p
        parent = os.path.dirname(p)
        if parent == p:
            return None
        p = parent


def staged_screens(ui_root):
    """把 `git diff --cached` 的变更路径映射成 {(域, 屏)}，供 --staged（提交前置）用。

    两类来源：
      - `ui/<域>/<屏>/**`  → (域, 屏)
      - `ue/<域>/<屏>.md`  → 屏名取 .md 词干（`_2` 等变体天然对得上）
    只保留 ui 根下确实存在 `manifest.json` 的屏；返回 None 表示不在 git 仓内。
    """
    root = _repo_root(ui_root)
    if root is None:
        return None
    p = subprocess.run(["git", "-C", root, "diff", "--cached", "--name-only",
                        "--diff-filter=ACMR", "-z"], capture_output=True, text=True)
    if p.returncode != 0:
        return set()
    ui_root = os.path.abspath(ui_root)
    ue_root = os.path.join(os.path.dirname(ui_root), "ue")
    want = set()
    for rel in filter(None, (p.stdout or "").split("\0")):
        ap = os.path.abspath(os.path.join(root, rel))
        for base, is_ue in ((ui_root, False), (ue_root, True)):
            r = os.path.relpath(ap, base)
            if r.startswith(".."):
                continue
            parts = r.split(os.sep)
            if len(parts) < 2:
                continue
            dom = parts[0]
            stem = os.path.splitext(parts[-1])[0] if is_ue else parts[1]
            if os.path.exists(os.path.join(ui_root, dom, stem, "manifest.json")):
                want.add((dom, stem))
    return want


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("ui_root", help="ui 根目录（含 <域>/<屏>/manifest.json，必填）")
    ap.add_argument("--out", required=True, help="扫描产物根目录（务必独立于各屏 _verify/）")
    ap.add_argument("-j", "--jobs", type=int, default=4, help="并行进程数（默认 4）")
    ap.add_argument("--skip-geometry", action="store_true", help="跳过 §8.19 逐元素坐标（快很多）")
    ap.add_argument("--only", default=None, help="只扫这些域（逗号分隔，如 01,03）")
    ap.add_argument("--exclude", default=None, help="排除这些域（逗号分隔）")
    ap.add_argument("--staged", action="store_true",
                    help="**提交前置模式**：只门控本次 `git diff --cached` 涉及的屏（由 pre-commit 钩子调用）。"
                         "变更集为空时直接通过（退出码 0）")
    ap.add_argument("--timeout", type=int, default=600, help="单屏超时秒数")
    ap.add_argument("--quiet", action="store_true")
    a = ap.parse_args()

    ui_root = os.path.abspath(a.ui_root)
    if not os.path.isdir(ui_root):
        sys.exit(f"[ERR] ui 根目录不存在：{ui_root}")
    out_root = os.path.abspath(a.out)
    os.makedirs(out_root, exist_ok=True)

    only = set((a.only or "").split(",")) - {""}
    excl = set((a.exclude or "").split(",")) - {""}
    pages = []
    for mp in sorted(glob.glob(os.path.join(ui_root, "*", "*", "manifest.json"))):
        page = os.path.dirname(mp)
        dom, screen = os.path.basename(os.path.dirname(page)), os.path.basename(page)
        if only and dom not in only:
            continue
        if dom in excl:
            continue
        pages.append((page, dom, screen))

    staged_note = ""
    if a.staged:
        want = staged_screens(ui_root)
        if want is None:
            sys.exit("[ERR] --staged 需要 git 仓（在 ui 根目录或其子目录内运行）")
        before = len(pages)
        pages = [p for p in pages if (p[1], p[2]) in want]
        staged_note = f"　·　--staged 命中 {len(want)} 屏（库内 {before} → 本次 {len(pages)}）"
        if not pages:
            print(f"[staged] 本次提交未涉及 UIUE 屏（git diff --cached 无 ui/ 或 ue/ 变更）—— 门控无事可做")
            sys.exit(0)

    print(f"库根 {ui_root}\n屏数 {len(pages)}　并行 {a.jobs}　跳过几何 {a.skip_geometry}{staged_note}")
    recs = []
    with ThreadPoolExecutor(max_workers=max(1, a.jobs)) as ex:
        futs = [ex.submit(scan_one, p, ui_root, out_root, d, s, a) for p, d, s in pages]
        for i, f in enumerate(futs, 1):
            r = f.result()
            recs.append(r)
            if not a.quiet:
                v = r.get("verdict", "ERROR")
                mark = {"PASS": "✅", "FAIL": "❌"}.get(v, "‼ ")
                print(f"[{i:3d}/{len(futs)}] {mark} {r['dom']}/{r['screen']}"
                      + (f"  ← {'；'.join(r['fail'])}" if r.get("fail") else ""))

    recs.sort(key=lambda r: (r["dom"], r["screen"]))
    fails = [r for r in recs if r.get("verdict") == "FAIL"]
    errs = [r for r in recs if r.get("verdict") not in ("PASS", "FAIL")]
    warns = [r for r in recs if r.get("warn")]

    # ---- 体检表.md
    L = [f"# UIUE 全库门控体检表", "",
         f"- 库根：`{ui_root}`",
         f"- 生成：{datetime.now().strftime('%Y-%m-%d %H:%M:%S')}"
         f"　·　门控：`uiue_gate.py`（§8.25）　·　几何校验：{'跳过' if a.skip_geometry else '已跑'}",
         f"- **共 {len(recs)} 屏　✅ 通过 {len(recs) - len(fails) - len(errs)}　"
         f"❌ 失败 {len(fails)}　‼ 异常 {len(errs)}**", ""]
    if warns:
        L += [f"> ⚠ {len(warns)} 屏带提示项（不判负，需人判）："
              + "、".join(f"{r['dom']}/{r['screen']}" for r in warns[:12])
              + ("…" if len(warns) > 12 else ""), ""]

    L += ["## 一、逐屏结果", "",
          "| 域 | 屏 | 门控 | 结构区 | 全图 | 健康 | 缺失 | 白名单 | 自证 | 冗余对 | 失败项 |",
          "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |"]
    def f2(x):
        return "—" if x is None else f"{x:.3f}"
    for r in recs:
        v = r.get("verdict", "ERROR")
        mark = {"PASS": "✅", "FAIL": "❌"}.get(v, "‼ " + v)
        L.append(f"| {r['dom']} | {r['screen']} | {mark} | {f2(r.get('mean_struct'))} | "
                 f"{f2(r.get('mean_all'))} | {r.get('health', '—')} | {r.get('missing', '—')} | "
                 f"{r.get('sv') or '—'} | {r.get('selfcert', '—')} | {r.get('redundancy', '—')} | "
                 f"{'；'.join(r.get('fail') or []) or '—'} |")
    L += [""]

    if fails:
        L += ["## 二、失败明细（硬门）", ""]
        for r in fails:
            L.append(f"### {r['dom']}/{r['screen']}")
            for c in r.get("checks", []):
                if c["result"] == "FAIL":
                    L.append(f"- **{c['name']}** — {c['detail']}")
            L.append("")
    if errs:
        L += ["## 三、异常屏（脚本未产出结论）", ""]
        for r in errs:
            L.append(f"- {r['dom']}/{r['screen']}：{r.get('stderr') or r.get('exit')}")
        L += [""]

    md = os.path.join(out_root, "体检表.md")
    with open(md, "w", encoding="utf-8") as f:
        f.write("\n".join(L))
    with open(os.path.join(out_root, "体检表.json"), "w", encoding="utf-8") as f:
        json.dump({"ui_root": ui_root, "generated": datetime.now().isoformat(timespec="seconds"),
                   "skip_geometry": a.skip_geometry, "records": recs}, f, ensure_ascii=False, indent=1)

    print(f"\n{'❌ 存在失败屏' if (fails or errs) else '✅ 全库硬门通过'}"
          f"　失败 {len(fails)}　异常 {len(errs)}　共 {len(recs)}")
    print(f"体检表 → {md}")
    sys.exit(1 if (fails or errs) else 0)


if __name__ == "__main__":
    main()
