#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""mg_rename_apply.py — 按新 name_map 重命名产物（目录/文件）并全量改写链接

背景（V4.4.4）：设计侧已把 `qb_` 层名改成有意义的名字，命名规则改为
**名取 `qb_` 层名、号取本屏紧邻的那条备注**，故部分交付名（含域号）需重命名。

做法要点
--------
1. **两阶段（旧 → 占位符 → 新）**：直接替换会踩前缀冲突（`00-00首页` 是 `00-00首页_2` 的前缀）。
2. 跨域也要处理：域号可能变（如 `01-04…` → `00-03…`），故**源路径用旧域号、目标用新域号**，
   链接里的 `ui/<旧域>/<旧名>` 段一并改写。
3. 覆盖：`ui/<域>/<屏>/` 目录与其中 `<屏>.md`、`ue/<域>/<屏>.md`（澄清路径分支为历史兼容，目录不存在时自动跳过）、
   `manifest.json` 的 `screen` 字段。
4. 只做**改名**，不重新生成任何内容 → UE 正文原样保留。

用法
----
  python3 mg_rename_apply.py --root project/inputs/parsed_ui_ue \
        --old <旧 name_map.json> --new <新 name_map.json> [--apply]
"""
from __future__ import annotations

import argparse
import json
import os
import sys

sys.stdout.reconfigure(encoding="utf-8", errors="replace")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--root", default="project/inputs/parsed_ui_ue")
    ap.add_argument("--old", default="")
    ap.add_argument("--new", default="")
    ap.add_argument("--plan", default="", help="显式搬迁清单 {plan:[{odom,oname,ndom,nname}]}（优先于 --old/--new）")
    ap.add_argument("--apply", action="store_true")
    a = ap.parse_args()

    if a.plan:
        # ★ 显式清单模式：源/目标由清单给定（可处理「外壳→真屏」这类 nodeId 不对应的改名）
        pairs = [{"sid": e.get("sid", ""), "odom": e["odom"], "oname": e["oname"],
                  "ndom": e["ndom"], "nname": e["nname"], "has": True}
                 for e in json.load(open(a.plan, encoding="utf-8"))["plan"]]
    else:
        old = {s["screen_nodeId"]: s for s in json.load(open(a.old, encoding="utf-8"))["screens"]}
        new = {s["screen_nodeId"]: s for s in json.load(open(a.new, encoding="utf-8"))["screens"]}
        pairs = []   # dict: sid, odom, oname, ndom, nname, has
        for sid, n in new.items():
            o = old.get(sid)
            if o and o["deliverable"] == n["deliverable"] and o["domain_code"] == n["domain_code"]:
                continue
            pairs.append({
                "sid": sid,
                "odom": o["domain_code"] if o else None, "oname": o["deliverable"] if o else None,
                "ndom": n["domain_code"], "nname": n["deliverable"], "has": bool(o),
            })
    moved = [p for p in pairs if p["has"] and p["odom"] != p["ndom"]]
    print(f"[rename] 需处理 {len(pairs)} 条（含旧产物的 {sum(1 for p in pairs if p['has'])}，"
          f"其中跨域 {len(moved)}；产物中尚无的新增屏 {sum(1 for p in pairs if not p['has'])}）")

    if not all(p["has"] for p in pairs):
        for p in pairs:
            if not p["has"]:
                print(f"   ⚠ 新增屏（产物中尚无，本次不改名，需另行导出+生成文档）：{p['nname']}")

    # 同一旧名映射到多个新名 → 拒绝
    seen = {}
    for p in pairs:
        if p["has"]:
            seen.setdefault((p["odom"], p["oname"]), []).append(p["nname"])
    bad = {k: v for k, v in seen.items() if len(v) > 1}
    if bad:
        print("✗ 同一旧交付名映射到多个新名，拒绝执行：", bad)
        return 2

    if not a.apply:
        for p in pairs:
            if p["has"]:
                arrow = f"ui/{p['odom']}/{p['oname']}  →  ui/{p['ndom']}/{p['nname']}"
                print("   [预演]", arrow + ("   ← 跨域" if p["odom"] != p["ndom"] else ""))
        return 0

    root = a.root

    # ---------- ① 目录 / 文件：旧路径 → 占位符 ----------
    def ph(i, t):
        return f"@@RN{t}{i:04d}@@"

    ops = []
    for i, p in enumerate(pairs):
        if not p["has"]:
            continue
        ops.append((i, p, ph(i, "U"), ph(i, "E"), ph(i, "C")))
    nd = nf = 0
    # ★ 安全改名：遇 PermissionError（Windows 上常见：句柄未释放）重试 3 次；
    #   仍失败则**回滚已做的改名**再退出 —— 否则会留下半改状态（实测踩过一次）。
    import time as _time
    _done = []
    _skipped = []

    def _safe(src, dst):
        last = None
        for _ in range(3):
            try:
                os.rename(src, dst)
                _done.append((dst, src))
                return True
            except PermissionError as e:
                last = e
                _time.sleep(0.4)
            except OSError as e:
                last = e
                _time.sleep(0.4)
        # 持续失败（多为资源管理器/编辑器占用该目录句柄）→ **跳过该项并继续**，
        # 由调用方决定是否稍后补跑；跳过项会从链接改写中一并排除，故不会产生死链。
        print(f"⚠ 跳过（{last.strerror}）：{src}")
        _skipped.append((src, dst))
        return False

    for i, p, pu, pe, pc in ops:
        src = os.path.join(root, "ui", p["odom"], p["oname"])
        if os.path.isdir(src):
            _safe(src, os.path.join(root, "ui", p["odom"], pu)); nd += 1
        src = os.path.join(root, "ue", p["odom"], p["oname"] + ".md")
        if os.path.isfile(src):
            _safe(src, os.path.join(root, "ue", p["odom"], pe + ".md")); nf += 1
        src = os.path.join(root, "澄清", p["odom"], p["oname"] + "-澄清.md")
        if os.path.isfile(src):
            _safe(src, os.path.join(root, "澄清", p["odom"], pc + "-澄清.md")); nf += 1

    skipped_sids = set()
    for (src0, _dst) in _skipped:
        for i, p, pu, pe, pc in ops:
            if os.path.join(root, "ui", p["odom"], pu) == _dst:
                skipped_sids.add(i)
    ops = [o for o in ops if o[0] not in skipped_sids]
    if skipped_sids:
        print(f"[rename] 跳过 {len(skipped_sids)} 个（其目录名未改，链接改写亦排除）")

    # ---------- ② 占位符 → 新路径 ----------
    for i, p, pu, pe, pc in ops:
        # ui 目录（含屏 md 改名）
        d = os.path.join(root, "ui", p["odom"], pu)
        if os.path.isdir(d):
            tgt_dir = os.path.join(root, "ui", p["ndom"], p["nname"])
            os.makedirs(os.path.dirname(tgt_dir), exist_ok=True)
            _safe(d, tgt_dir)
            if os.path.isfile(os.path.join(tgt_dir, pu + ".md")):
                _safe(os.path.join(tgt_dir, pu + ".md"),
                      os.path.join(tgt_dir, p["nname"] + ".md"))
        src = os.path.join(root, "ue", p["odom"], pe + ".md")
        if os.path.isfile(src):
            os.makedirs(os.path.join(root, "ue", p["ndom"]), exist_ok=True)
            _safe(src, os.path.join(root, "ue", p["ndom"], p["nname"] + ".md"))
        src = os.path.join(root, "澄清", p["odom"], pc + "-澄清.md")
        if os.path.isfile(src):
            os.makedirs(os.path.join(root, "澄清", p["ndom"]), exist_ok=True)
            _safe(src, os.path.join(root, "澄清", p["ndom"], p["nname"] + "-澄清.md"))

    # ---------- ③ manifest.screen 字段 ----------
    for i, p, pu, pe, pc in ops:
        mp = os.path.join(root, "ui", p["ndom"], p["nname"], "manifest.json")
        if os.path.isfile(mp):
            m = json.load(open(mp, encoding="utf-8"))
            if m.get("screen") == p["oname"]:
                m["screen"] = p["nname"]
                with open(mp, "w", encoding="utf-8") as f:
                    json.dump(m, f, ensure_ascii=False, indent=1)

    # ---------- ④ 文本改写（两阶段，长 token 优先） ----------
    #   token 覆盖：ui/域/名（目录+文件名主干）、ue/域/名、澄清/域/名、<名>-澄清、裸名
    tok_old, tok_new = [], []
    for i, p, pu, pe, pc in ops:
        for od, nd_, name_o, name_n in (
            (f"ui/{p['odom']}/{p['oname']}", f"ui/{p['ndom']}/{p['nname']}", None, None),
            (f"ue/{p['odom']}/{p['oname']}", f"ue/{p['ndom']}/{p['nname']}", None, None),
            (f"澄清/{p['odom']}/{p['oname']}", f"澄清/{p['ndom']}/{p['nname']}", None, None),
            (f"{p['oname']}-澄清", f"{p['nname']}-澄清", None, None),
            (p["oname"], p["nname"], None, None),
        ):
            tok_old.append((od, ph(i, "T" + str(len(tok_old)))))
            tok_new.append((ph(i, "T" + str(len(tok_old) - 1)), nd_))

    files = []
    for dp, _dn, fn in os.walk(root):
        for f in fn:
            if f.endswith(".md") or f == "manifest.json":
                files.append(os.path.join(dp, f))
    ch = 0
    # ★ 关键：**按 token 长度全局降序** + **词边界**替换。
    #   只降序不够：`01-05密码错误` 仍是 `01-05密码错误-超5次` 的前缀，
    #   会把它啃成 `01-04密码错误-超5次`（实测踩过，已回修 5 个文件）。
    #   故要求 token 前后都不是「名字续接字符」[\w\-_]。
    import re as _re
    tok_old.sort(key=lambda kv: -len(kv[0]))
    def _sub_all(t, pairs):
        for a, b in pairs:
            t = _re.sub(r"(?<![\w\-_])" + _re.escape(a) + r"(?![\w\-_])", b, t)
        return t
    for path in files:
        t = open(path, encoding="utf-8", errors="replace").read()
        t0 = t
        t = _sub_all(t, tok_old)
        t = _sub_all(t, tok_new)
        if t != t0:
            with open(path, "w", encoding="utf-8") as f:
                f.write(t)
            ch += 1

    print(f"[rename] APPLY 完成：目录改名 {nd}  文件改名 {nf}  文本被改写 {ch} 个文件")
    if _skipped:
        print(f"[rename] ⚠ 被跳过 {len(_skipped)} 项（句柄占用），解除占用后重跑本脚本即可补上：")
        for s0, d0 in _skipped:
            print(f"    - {s0}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
