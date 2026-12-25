#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""uiue-link-merge 策略（uiue-link 步 ④，确定性脚本）— 挂接结果机检 + 挂接矩阵渲染。

机检（任一不过 → 该任务列入 redispatch，rc=1）：
  M1 brief 中每个 UXU 恰好出现一次；disposition ∈ link/duplicate/prd_gap/visual_only
  M2 link：prd ≥1 且全部存在于本轨 prd_index；chains ≥1；链段 trigger/local/peer_effect/feedback 非空
  M3 通道 token：channel + feedback_tokens 中协议总线 token 可在 protocols 索引解析；
     本地通道（LOCAL/NAV/UI/TIMER）形态合法；`TBD:` 项计入待定不判错
  M4 duplicate：duplicate_of 指向存在的 UXU（不得自指 / 成环）
  M5 prd_gap / visual_only：note 非空
归属域（owner_domain）= 主 REQ（prd[0]）所在功能域；无 REQ → 派工主归属域；duplicate 随被并入单元。

产物：
  --out-json  挂接矩阵 JSON（brief_gen §2.4 与 verifier V43~V45 消费）
  --out-md    挂接矩阵 Markdown（**人工过目**：按域分表 + PRD 缺口 / TBD / 纯视觉 / PRD 反向未挂清单）
另有 `--resolve TOKEN` 单 token 预检模式（worker 自检用）。
输出协议：stdout JSON；rc 0 = 全部通过并产出；1 = 有任务未通过（见 redispatch）；2 = 输入缺失。
"""
from __future__ import annotations

import argparse
import json
import sys
from collections import Counter, OrderedDict
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
_HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(_HERE))

import signal_index  # noqa: E402
import uiue_link  # noqa: E402

DISPOSITIONS = ("link", "duplicate", "prd_gap", "visual_only")
SEGMENTS = ("trigger", "local", "peer_effect", "feedback")


def _check_tokens(tokens, sig_idx, where, issues, tbd):
    for t in tokens or []:
        t = str(t).strip()
        if not t:
            continue
        if t.upper().startswith("TBD"):
            tbd.append(f"{where}: {t}")
            continue
        ok, why = uiue_link.resolve_channel(t, sig_idx)
        if not ok:
            issues.append(f"{where}: token `{t}` 不可解析 — {why}")


def main() -> int:
    ap = argparse.ArgumentParser(description="挂接结果机检 + 挂接矩阵渲染（uiue-link 步 ④）")
    ap.add_argument("--resolve", default=None, help="单 token 预检模式（worker 自检）")
    ap.add_argument("--facts")
    ap.add_argument("--tasks", help="uiue-link/tasks.json")
    ap.add_argument("--prd-index")
    ap.add_argument("--out-json")
    ap.add_argument("--out-md")
    ap.add_argument("--title", default="", help="矩阵标题后缀（如 spec_id + track）")
    ap.add_argument("--config", default=None,
                    help="本轨 swe-swr-config.yaml（owner_domain 按其 prd_ids 判定，含注入的 REQ-U）")
    a = ap.parse_args()
    sig_idx = signal_index.load_index()

    if a.resolve:
        ok, why = uiue_link.resolve_channel(a.resolve, sig_idx)
        print(json.dumps({"token": a.resolve, "ok": ok, "why": why}, ensure_ascii=False))
        return 0 if ok else 1
    if not all([a.facts, a.tasks, a.prd_index, a.out_json, a.out_md]):
        ap.error("非 --resolve 模式需 --facts --tasks --prd-index --out-json --out-md")
    try:
        facts = json.loads(Path(a.facts).read_text(encoding="utf-8"))
        tasks = json.loads(Path(a.tasks).read_text(encoding="utf-8"))["tasks"]
        prd = json.loads(Path(a.prd_index).read_text(encoding="utf-8"))
    except (OSError, ValueError, KeyError, json.JSONDecodeError) as e:
        print(json.dumps({"ok": False, "error": str(e)}, ensure_ascii=False))
        return 2

    prd_by_id = {e["prd_id"]: e for e in prd.get("entries") or []}
    unit_by_id = {u["id"]: u for u in facts["units"]}
    rows: "OrderedDict[str, dict]" = OrderedDict()
    redispatch, task_issues = [], {}
    tbd_all: list[str] = []

    for t in tasks:
        issues: list[str] = []
        out = Path(t["output"])
        if not out.exists():
            redispatch.append(t["task"])
            task_issues[t["task"]] = ["输出文件不存在（未派发或 worker 未写盘）"]
            continue
        try:
            got = json.loads(out.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as e:
            redispatch.append(t["task"])
            task_issues[t["task"]] = [f"输出不是合法 JSON: {e}"]
            continue
        seen = Counter(str(r.get("unit")) for r in got.get("units") or [])
        for uid in t["units"]:
            if seen[uid] != 1:
                issues.append(f"{uid}: 出现 {seen[uid]} 次（须恰好 1 次）")
        for extra in set(seen) - set(t["units"]):
            issues.append(f"{extra}: 不属于本任务")
        for r in got.get("units") or []:
            uid = str(r.get("unit"))
            if uid not in t["units"]:
                continue
            disp = r.get("disposition")
            where = f"{uid}"
            if disp not in DISPOSITIONS:
                issues.append(f"{where}: disposition `{disp}` 非法")
                continue
            tbd = [f"{uid}: {x}" for x in r.get("tbd") or []]
            if disp in ("link", "prd_gap"):
                for p in r.get("prd") or []:
                    if p not in prd_by_id:
                        issues.append(f"{where}: PRD `{p}` 不在本轨 prd_index")
            if disp == "link":
                if not r.get("prd"):
                    issues.append(f"{where}: link 须挂 ≥1 条 PRD")
                if not r.get("chains"):
                    issues.append(f"{where}: link 须写 ≥1 条交互链")
            for ci, c in enumerate(r.get("chains") or [], start=1):
                for seg in SEGMENTS:
                    if not str(c.get(seg) or "").strip():
                        issues.append(f"{where} 链{ci}: `{seg}` 为空")
                if disp == "link" and not (c.get("channel") or []):
                    issues.append(f"{where} 链{ci}: channel 至少 1 个 token（无协议写 LOCAL/NAV/UI/TIMER 或 TBD:）")
                _check_tokens(c.get("channel"), sig_idx, f"{where} 链{ci} channel", issues, tbd)
                _check_tokens(c.get("feedback_tokens"), sig_idx, f"{where} 链{ci} feedback", issues, tbd)
            if disp == "duplicate":
                tgt = r.get("duplicate_of")
                if tgt not in unit_by_id or tgt == uid:
                    issues.append(f"{where}: duplicate_of `{tgt}` 无效")
            if disp in ("prd_gap", "visual_only", "duplicate") and not str(r.get("note") or "").strip():
                issues.append(f"{where}: {disp} 须写 note")
            tbd_all += tbd
            u = unit_by_id[uid]
            rows[uid] = {
                "kind": u["kind"], "title": u["title"], "frames": u["frames"], "facts": u["facts"],
                "elements": u["elements"], "pending": u["pending"], "source": u["source"],
                "task": t["task"], "task_domain": t["domain"],
                "disposition": disp, "prd": list(r.get("prd") or []),
                "chains": r.get("chains") or [], "tbd": list(r.get("tbd") or []),
                "duplicate_of": r.get("duplicate_of"), "evidence": r.get("evidence") or "",
                "note": r.get("note") or "",
            }
        if issues:
            redispatch.append(t["task"])
            task_issues[t["task"]] = issues

    # duplicate 链解析（防环）+ 归属域
    def canonical(uid: str) -> str:
        hops, cur = 0, uid
        while cur in rows and rows[cur]["disposition"] == "duplicate" and hops < 10:
            cur, hops = rows[cur]["duplicate_of"], hops + 1
        return cur
    for uid, r in rows.items():
        if r["disposition"] == "duplicate":
            c = canonical(uid)
            if c == uid or rows.get(c, {}).get("disposition") == "duplicate":
                redispatch.append(r["task"])
                task_issues.setdefault(r["task"], []).append(f"{uid}: duplicate 成环或终点仍是 duplicate")
            r["canonical"] = c
    # 归属域：本轨 config 域的 prd_ids 为准（含 inject-ue 注入的 §9 界面需求 REQ-U，它们在 prd_index
    # 无 domain_name）→ prd_index domain_name → 派工主归属域
    cfg_dom: dict = {}
    if a.config:
        import swr_io
        for d in swr_io.load_yaml_subset(Path(a.config)).get("domains") or []:
            for p in d.get("prd_ids") or []:
                cfg_dom.setdefault(p, d.get("name"))

    def _owner(src: dict) -> str:
        for p in src.get("prd") or []:
            dom = cfg_dom.get(p) or (prd_by_id.get(p) or {}).get("domain_name")
            if dom:
                return dom
        return src["task_domain"]
    for uid, r in rows.items():
        r["owner_domain"] = _owner(rows.get(r.get("canonical") or uid, r))
    for uid, r in rows.items():
        if r["disposition"] == "duplicate" and r.get("canonical") in rows:
            rows[r["canonical"]].setdefault("aliases", []).append(uid)

    stats = {
        "units": len(unit_by_id), "merged": len(rows),
        "by_disposition": dict(Counter(r["disposition"] for r in rows.values())),
        "by_owner_domain": dict(Counter(r["owner_domain"] for r in rows.values()
                                        if r["disposition"] in ("link", "prd_gap"))),
        "tbd": len(tbd_all), "redispatch": sorted(set(redispatch)),
    }
    linked_prd = {p for r in rows.values() for p in r["prd"]}
    unlinked_prd = [e for e in prd.get("entries") or [] if e["prd_id"] not in linked_prd]
    matrix = {"schema": "uiue-link-matrix/v1", "facts": a.facts, "stats": stats,
              "units": rows, "prd_unlinked": [e["prd_id"] for e in unlinked_prd]}
    Path(a.out_json).parent.mkdir(parents=True, exist_ok=True)
    Path(a.out_json).write_text(json.dumps(matrix, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    _render_md(Path(a.out_md), a.title, rows, stats, unlinked_prd, prd_by_id, task_issues)

    ok = not redispatch
    print(json.dumps({"ok": ok, **stats, "matrix_json": a.out_json, "matrix_md": a.out_md,
                      "issues_sample": {k: v[:5] for k, v in list(task_issues.items())[:8]}},
                     ensure_ascii=False, indent=2))
    return 0 if ok else 1


def _cell(s: str, n: int = 160) -> str:
    s = str(s or "").replace("|", "／").replace("\n", " ")
    return s if len(s) <= n else s[:n] + "…"


def _chain_txt(c: dict) -> str:
    return (f"①{_cell(c.get('trigger'), 80)} ②{_cell(c.get('local'), 100)} "
            f"③{'、'.join('`' + str(x) + '`' for x in c.get('channel') or [])} "
            f"④{_cell(c.get('peer_effect'), 80)} ⑤{_cell(c.get('feedback'), 100)}"
            + (f" ⚠{_cell(c.get('exception'), 80)}" if c.get("exception") else ""))


def _render_md(path: Path, title: str, rows: dict, stats: dict, unlinked_prd: list,
               prd_by_id: dict, task_issues: dict) -> None:
    by_dom: "OrderedDict[str, list]" = OrderedDict()
    for uid, r in rows.items():
        if r["disposition"] in ("link", "prd_gap"):
            by_dom.setdefault(r["owner_domain"], []).append((uid, r))
    L = [f"# UIUE 需求挂接矩阵{(' — ' + title) if title else ''}", "",
         "> **人工过目用**。每行 = 一个交互单元（UXU：跨屏同一交互已合并），挂到 PRD 真实需求，并给出实际通道链路"
         "（①触发 ②本侧处理 ③通道 token ④对端效果 ⑤界面反馈 ⚠异常）。SWR Worker 按本矩阵逐条承接，verify V43~V45 机检闭环。",
         "> 过目重点：① PRD 挂得对不对 ② 通道/字段/取值是不是真的 ③ PRD 缺口与 TBD 是否需要上游澄清 ④ 纯视觉判定是否误杀。", "",
         "## 总览", "",
         f"- 交互单元 {stats['units']}，已合并 {stats['merged']}；处置分布 {stats['by_disposition']}",
         f"- 归属域分布（link + prd_gap）：{stats['by_owner_domain']}",
         f"- TBD 链段 {stats['tbd']}；PRD 条目未被任何 UXU 挂接 {len(unlinked_prd)} 条（见文末，供判断是否有界面遗漏）",
         f"- 待重派任务：{stats['redispatch'] or '无'}", ""]
    if task_issues:
        L += ["## 机检未通过（须重派后重跑 merge）", ""]
        for t, iss in task_issues.items():
            L.append(f"- **{t}**：" + "；".join(_cell(x, 200) for x in iss[:6])
                     + (f" …共 {len(iss)} 项" if len(iss) > 6 else ""))
        L.append("")
    for dom, items in by_dom.items():
        L += [f"## {dom}（{len(items)}）", "",
              "| UXU | 类型 | 交互 | 屏 | PRD | 交互链 | 处置/备注 |", "| --- | --- | --- | --- | --- | --- | --- |"]
        for uid, r in items:
            prd_txt = "<br>".join(f"{p} {_cell(prd_by_id.get(p, {}).get('title', ''), 30)}" for p in r["prd"]) or "—"
            chains = "<br>".join(_chain_txt(c) for c in r["chains"]) or "—"
            fr = f"{r['frames'][0].split('/', 1)[-1]}" + (f" 等{len(r['frames'])}帧" if len(r["frames"]) > 1 else "")
            alias = f"（并入 {'、'.join(r.get('aliases', []))}）" if r.get("aliases") else ""
            memo = r["disposition"] + alias + (f"；TBD：{_cell('；'.join(r['tbd']), 120)}" if r["tbd"] else "") \
                + (f"；{_cell(r['note'], 120)}" if r["note"] else "") + ("；〔待确认〕" if r["pending"] else "")
            L.append(f"| {uid} | {uiue_link.KINDS[r['kind']]['label']} | {_cell(r['title'], 90)} | {fr} | "
                     f"{prd_txt} | {chains} | {memo} |")
        L.append("")
    gaps = [(u, r) for u, r in rows.items() if r["disposition"] == "prd_gap"]
    L += ["## PRD 缺口（界面有、PRD 无 → 上游反馈候选）", "", "| UXU | 交互 | 说明 |", "| --- | --- | --- |"]
    L += [f"| {u} | {_cell(r['title'], 100)} | {_cell(r['note'], 160)} |" for u, r in gaps] or ["| — | 无 | — |"]
    tb = [(u, r) for u, r in rows.items() if r["tbd"]]
    L += ["", "## TBD 清单（协议/取值/UE 待确认缺口）", "", "| UXU | TBD |", "| --- | --- |"]
    L += [f"| {u} | {_cell('；'.join(r['tbd']), 240)} |" for u, r in tb] or ["| — | 无 |"]
    vo = [(u, r) for u, r in rows.items() if r["disposition"] == "visual_only"]
    L += ["", "## 纯视觉判定（请抽查是否误杀）", "", "| UXU | 交互 | 理由 |", "| --- | --- | --- |"]
    L += [f"| {u} | {_cell(r['title'], 100)} | {_cell(r['note'], 120)} |" for u, r in vo] or ["| — | 无 | — |"]
    dup = [(u, r) for u, r in rows.items() if r["disposition"] == "duplicate"]
    L += ["", f"## 重复合并（{len(dup)}）", "", "| UXU | 并入 | 理由 |", "| --- | --- | --- |"]
    L += [f"| {u} | {r.get('canonical') or r['duplicate_of']} | {_cell(r['note'], 120)} |" for u, r in dup] or ["| — | — | — |"]
    L += ["", "## PRD 条目未被任何 UXU 挂接（非错误：纯协议/后台需求正常；界面类需求出现在此处请复核是否漏挂）", "",
          "| REQ-ID | 域 | 名称 |", "| --- | --- | --- |"]
    L += [f"| {e['prd_id']} | {e.get('domain_name', '')} | {_cell(e.get('title', ''), 60)} |" for e in unlinked_prd] \
        or ["| — | — | — |"]
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("\n".join(L) + "\n", encoding="utf-8")


if __name__ == "__main__":
    sys.exit(main())
