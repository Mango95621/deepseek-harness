#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""uiue-link-brief 策略（uiue-link 步 ②，确定性脚本）— UXU → 挂接 worker 派工 brief。

每个 UXU 按「主归属域」（所含帧被命中最多的域；并列时非框架域优先）分组，组内按 UXU 序
切成 ≤ --chunk 个单元的任务；每任务一份 brief（候选 PRD 条目 + UXU 清单 + 事实原文 +
as-built 证据），全任务共享一份通道目录（protocols/*.json 渲染）。

产物（同输入同字节）：
  <out-dir>/channel-catalog.md        通道目录（CAN/IPC/BLE 报文与字段 + 本地通道类别）
  <out-dir>/brief-<task>.md           任务 brief（task = fdNN-MM，小写英文）
  <out-dir>/tasks.json                任务清单（task / domain / units / brief / output）
输出协议：stdout JSON；rc 0 = 产出；2 = 输入缺失。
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
import uiue_screen_map  # noqa: E402

FRAMEWORK_DOMAIN_HINT = ("HMI", "界面框架")


def primary_domain(unit: dict, screen_map: dict) -> str:
    hits = Counter()
    for fr in unit["frames"]:
        for d in uiue_screen_map.frame_domains(screen_map, fr):
            if d in unit["domains"]:
                hits[d] += 1
    ranked = sorted(unit["domains"], key=lambda d: (
        -hits[d], any(h in d for h in FRAMEWORK_DOMAIN_HINT), unit["domains"].index(d)))
    return ranked[0]


def render_catalog(out: Path) -> int:
    idx_files = sorted(signal_index.DEFAULT_PROTOCOLS_DIR.glob("*.json"))
    lines = ["# 通道目录（挂接矩阵 / 交互链 token 权威清单）", "",
             "> token 写法：`BUS/报文名或ID[/字段][=取值]`；BUS 由协议文件名前缀派生。"
             "协议总线 token 必须能在下表解析（merge 步机检）。本地通道不查表，但必须写明子系统与动作。",
             "", "## 本地通道类别", "", "| BUS | 用途 | 写法示例 |", "| --- | --- | --- |"]
    ex = {"LOCAL": "`LOCAL/MediaPlayer/play_next`", "NAV": "`NAV/qb_空调-吹头吹脚`",
          "UI": "`UI/qt_ac_btn_mode_face=_s`", "TIMER": "`TIMER/popup_autoclose=3s`"}
    for b, desc in uiue_link.LOCAL_BUSES.items():
        lines.append(f"| {b} | {desc} | {ex[b]} |")
    n = 0
    for f in idx_files:
        try:
            data = json.loads(f.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        msgs = data.get("messages") or []
        bus = signal_index._bus_of(f)
        lines += ["", f"## {bus}（{f.name}，{len(msgs)} 条）", "",
                  "| 报文/命令 ID | 名称 | 方向 | 字段/信号 | 出处 |", "| --- | --- | --- | --- | --- |"]
        for m in msgs:
            sigs = [str(c.get("name")) for c in (m.get("signals") or m.get("fields") or [])
                    if isinstance(c, dict) and c.get("name")]
            lines.append(f"| `{m.get('id', '')}` | {m.get('name', '')} | {m.get('direction', '')} | "
                         f"{'、'.join(sigs) if sigs else '—'} | {m.get('spec_ref') or m.get('section') or ''} |")
            n += 1
    out.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return n


def main() -> int:
    ap = argparse.ArgumentParser(description="UXU → 挂接 worker 派工 brief（uiue-link 步 ②）")
    ap.add_argument("--facts", required=True, help="uiue_facts.json（步 ① 产物）")
    ap.add_argument("--prd-index", required=True, help="本轨 prd_index.json")
    ap.add_argument("--out-dir", required=True, help="派工目录（如 ${SWR}/uiue-link）")
    ap.add_argument("--chunk", type=int, default=40, help="每任务 UXU 上限（默认 40）")
    a = ap.parse_args()

    try:
        facts = json.loads(Path(a.facts).read_text(encoding="utf-8"))
        prd = json.loads(Path(a.prd_index).read_text(encoding="utf-8"))
        screen_map, _ = uiue_screen_map.load_domains()
    except (OSError, ValueError, json.JSONDecodeError) as e:
        print(json.dumps({"ok": False, "error": str(e)}, ensure_ascii=False))
        return 2
    out_dir = Path(a.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    n_msgs = render_catalog(out_dir / "channel-catalog.md")

    entries = prd.get("entries") or []
    dom_id = OrderedDict()
    for e in entries:
        dom_id.setdefault(e.get("domain_name"), (e.get("domain_id") or "fd00").lower())
    prd_by_dom: dict = {}
    for e in entries:
        prd_by_dom.setdefault(e.get("domain_name"), []).append(e)
    fact_by_id = {f["id"]: f for f in facts["facts"]}
    asbuilt = facts.get("asbuilt") or {}

    P = ["# PRD 目录（挂接矩阵 PRD 权威清单，本轨全部 REQ）", ""]
    for d, es in prd_by_dom.items():
        P += [f"## {d}（{dom_id.get(d, '')}，{len(es)} 条）", "", "| REQ-ID | 名称 | 摘要 |", "| --- | --- | --- |"]
        for e in es:
            s = (e.get("description_summary") or e.get("description") or "").replace("|", "／")
            P.append(f"| {e.get('prd_id')} | {e.get('title', '')} | {s[:220]} |")
        P.append("")
    (out_dir / "prd-catalog.md").write_text("\n".join(P) + "\n", encoding="utf-8")
    A = ["# as-built 证据目录（uiue-tree.json 代码走查快照，按设计帧号分节；非需求权威）", ""]
    for code in sorted(asbuilt):
        ab = asbuilt[code]
        A += [f"## 帧 {code}（{'、'.join(ab['page_ids'])}）", "", "### 跳转/动作边"]
        A += [f"- {e}" for e in ab["edges"]] or ["- 无"]
        A += ["", "### 交互控件"]
        A += [f"- {c}" for c in ab["controls"]] or ["- 无"]
        A.append("")
    (out_dir / "asbuilt-catalog.md").write_text("\n".join(A) + "\n", encoding="utf-8")

    groups: "OrderedDict[str, list]" = OrderedDict()
    for u in facts["units"]:
        if not u["domains"]:
            continue
        groups.setdefault(primary_domain(u, screen_map), []).append(u)

    tasks = []
    for dom, units in groups.items():
        did = dom_id.get(dom, "fd00")
        for ci in range(0, len(units), a.chunk):
            chunk = units[ci:ci + a.chunk]
            tid = f"{did}-{ci // a.chunk + 1:02d}"
            brief = out_dir / f"brief-{tid}.md"
            output = out_dir / f"link-{tid}.json"
            cand_doms = list(OrderedDict.fromkeys([dom] + [d for u in chunk for d in u["domains"]]))
            L = [f"# 挂接任务 {tid}（主归属域：{dom}）", "",
                 "## §0 manifest", "",
                 f"- task: `{tid}`", f"- output: `{output.as_posix()}`",
                 f"- units: {len(chunk)}（{chunk[0]['id']} ~ {chunk[-1]['id']}）",
                 f"- 通道目录: `{(out_dir / 'channel-catalog.md').as_posix()}`（{n_msgs} 条报文/命令）",
                 f"- PRD 目录: `{(out_dir / 'prd-catalog.md').as_posix()}`（本轨全部 REQ，按域分节）",
                 f"- as-built 证据: `{(out_dir / 'asbuilt-catalog.md').as_posix()}`（按帧号分节，见 §3 帧清单）",
                 f"- 协议原文: `project/specs/protocols/*.json`（字段取值/周期/方向以此为准）",
                 f"- PRD: `{prd.get('prd_file', '')}`（需求权威）", "",
                 f"## §1 主归属域 PRD 条目：{dom}", "",
                 "| REQ-ID | 名称 | 摘要 |", "| --- | --- | --- |"]
            for e in prd_by_dom.get(dom) or []:
                s = (e.get("description_summary") or e.get("description") or "").replace("|", "／")
                L.append(f"| {e.get('prd_id')} | {e.get('title', '')} | {s[:220]} |")
            others = [d for d in cand_doms if d != dom]
            L += ["", f"> 其他候选域（单元跨域时在 PRD 目录对应分节检索）：{'、'.join(others) or '无'}。"
                  "PRD 挂接以语义为准，不受候选域限制——确属其他域的 REQ 照挂。", ""]
            L += ["## §2 交互单元清单（逐条挂接，禁止遗漏）", ""]
            frames_used: list[str] = []
            for u in chunk:
                fr_show = "、".join(u["frames"][:6]) + (f" 等 {len(u['frames'])} 帧" if len(u["frames"]) > 6 else "")
                f0 = fact_by_id[u["facts"][0]]
                L += [f"### {u['id']} · {uiue_link.KINDS[u['kind']]['label']}",
                      f"- 交互: {u['title']}",
                      f"- 所在屏: {fr_show}",
                      f"- 候选域: {'、'.join(u['domains'])}",
                      f"- 元素: {'、'.join(u['elements'][:8]) or '—'}",
                      f"- 事实原文（{f0['id']}，{f0['section']}）: " + " ‖ ".join(c[:300] for c in f0["cells"]),
                      f"- UE 出处: `project/inputs/parsed_ui_ue/{u['source']}`"]
                if u["pending"]:
                    L.append(f"- 〔待确认〕: {'；'.join(p[:120] for p in u['pending'][:3])}")
                L.append("")
                for fr in u["frames"]:
                    code = uiue_link.frame_code(fr)
                    if code in asbuilt and code not in frames_used:
                        frames_used.append(code)
            L += ["## §3 as-built 证据帧清单（uiue-tree.json 代码走查快照；非需求权威，冲突以 PRD+UE 为准）", "",
                  "按需在 as-built 目录检索 `## 帧 <帧号>` 分节（控件 / 跳转边 / guard / effect / 回调名）："
                  + ("、".join(frames_used) or "本任务无 as-built 帧"), ""]
            brief.write_text("\n".join(L) + "\n", encoding="utf-8")
            tasks.append({"task": tid, "domain": dom, "units": [u["id"] for u in chunk],
                          "brief": brief.as_posix(), "output": output.as_posix()})
    (out_dir / "tasks.json").write_text(
        json.dumps({"schema": "uiue-link-tasks/v1", "facts": a.facts, "tasks": tasks},
                   ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    print(json.dumps({"ok": True, "tasks": len(tasks),
                      "units": sum(len(t["units"]) for t in tasks),
                      "by_domain": dict(Counter(t["domain"] for t in tasks)),
                      "catalog_messages": n_msgs, "tasks_file": (out_dir / "tasks.json").as_posix()},
                     ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
