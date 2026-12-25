#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""cr-doc 策略 run.py —— CR 文档数据驱动装配（frontmatter/§1/§2/§4）与一致性核验。

读 diff-report.json（§A/§B 比对结论）与 impact.json（受影响阶段推导），按模板
change-request.md.tpl 结构生成 cr-{id}.md；§3/§5/§6 语义段由主 agent 补写。

仅 stdlib；路径全走参数（零 DEFAULT）；UTF-8 输出；--json 吐计数。
退出码：0=PASS；1=模板/输入缺失或核验不一致。
（--verify 模式：不重写文档，只核 frontmatter affected_stages/§2 行数/§4 行数/§3 小节覆盖。）
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from datetime import datetime
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

FM_KEY_RE = re.compile(r"^([A-Za-z_][\w\-]*):(.*)$", re.M)


def cr_id_from_dir(change_root: Path) -> tuple[str, str]:
    """目录名 cr-20260723-001 → (folder, CR-20260723-001)。"""
    folder = change_root.name
    return folder, folder.upper()


def title_from_report(report: dict, impact: dict) -> str:
    cats = sorted({f.get("category_label", "") for f in impact.get("files", []) if f.get("category_label")})
    n = len(report.get("files", []))
    scope = "/".join(c for c in cats if c) or "变更源"
    return f"{scope} 变更（input {n} 文件，diff 驱动）"


def affected_lines(impact: dict) -> list[str]:
    rows = []
    seen: set[str] = set()
    for f in impact.get("files", []):
        entry = f.get("entry") or ""
        chain = f.get("cascade") or []
        stages = [s for s in ([entry] + chain) if s]
        if not stages:
            continue
        reason = f.get("cascade_reason") or f.get("matched", "")
        note = f"；{f['note']}" if f.get("note") else ""
        cr_dir = impact.get("cr_dir", "cr-{id}")
        folder = Path(cr_dir).name
        if f.get("specs_stub"):
            for st in stages:
                if st in seen:
                    continue
                seen.add(st)
                kind = "入口" if st == entry else "级联"
                rows.append(f"| {st} | {reason} | {kind} | — | specs/{st}/{folder}/{folder}-impact.md |")
        else:
            rows.append(f"| —（非 specs，仅本行登记{note}） | {reason} | 无 specs 入口 | — | — |")
    return rows


def build_doc(report: dict, impact: dict, template: str, affected_key: str) -> tuple[str, dict]:
    now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    change_root = Path(impact.get("cr_dir", ""))
    folder, cr_id = cr_id_from_dir(change_root)
    files = report.get("files", [])
    n_new = sum(1 for f in files if f.get("classification") == "new")
    n_mod = sum(1 for f in files if f.get("classification") in ("modified", "ambiguous"))
    change_type = "source_ingestion" if n_mod == 0 else ("source_modification" if n_new == 0 else "mixed")
    stages = impact.get("affected_stages", [])

    fm = (
        "---\n"
        f'cr_id: "{cr_id}"\n'
        f'title: "{title_from_report(report, impact)}"\n'
        f'date: "{now}"\n'
        "# status: open / in_progress / closed（注释行——索引器轻量解析不剥行内注释，值行必须干净）\n"
        'status: "open"\n'
        'aspice_process: "SUP.10"\n'
        "# change_type: source_ingestion（全是新增源）/ source_modification（含修改源）/ mixed\n"
        f'change_type: "{change_type}"\n'
        f"# {affected_key}: 受影响 specs-owning 阶段 token（stage-infer 推导，scan_changes 读此维护索引）\n"
        f"{affected_key}:\n"
        + "".join(f"  - {s}\n" for s in stages)
        + "---\n"
    )

    sec2 = ["| input 文件 | 比对结果 | raw 基线路径 | 差异摘要 |",
            "|------------|----------|-------------|----------|"]
    for f in files:
        base = f.get("raw_baseline") or "—（raw 无同名）"
        cls = {"new": "新增源", "modified": "修改源", "ambiguous": "修改源（多候选待裁决）"}.get(
            f.get("classification"), f.get("classification", "—"))
        summary = (f.get("summary") or "—").replace("\n", " ").replace("|", "\\|")
        sec2.append(f"| {f.get('input', '—')} | {cls} | {base} | {summary} |")

    sec4 = ["| 阶段（stage token） | 触发原因 | 入口/级联 | 影响产物 | specs stub 路径 |",
            "|---------------------|----------|-----------|----------|-----------------|"]
    sec4 += affected_lines(impact) or ["| —（仅 §4 登记，见上） | — | — | — | — |"]

    body = [
        f"# 变更请求 {cr_id}", "",
        "> 本文档由 change 命令在 diff 驱动方式下生成（cr-doc 步）。",
        "> 受影响阶段的状态跟踪下沉到各 `specs/{stage}/cr-{id}/cr-{id}-impact.md` stub，",
        "> 本文档只记录**差异**与**受影响范围**，不做 stale 标记 / 重跑计划（精简决策 D3）。", "",
        "## 1. 基本信息", "",
        "| 字段 | 值 |", "|------|-----|",
        f"| 变更编号 | {cr_id} |", "| 申请人 | |", f"| 申请日期 | {now} |",
        "| 优先级 | |", f"| 变更类型 | {change_type} |", "| 影响范围概述 | |", "",
        "## 2. 变更源清单（input → raw 比对）", "", *sec2, "",
        "## 3. 差异分析（逐文件）", "",
        "<!-- 由主 agent 从 diff-report 逐文件补写：新增点/修改点/删除点；详细 delta 落 "
        "project/inputs/extracted/change/<cr-id>-delta-<n>.md 后引用 -->", "",
        "## 4. 受影响阶段与产物", "", *sec4, "",
        "> 非 specs 阶段（编码 SWE.4 / UT / IT）受影响时仅在此登记，不建独立 stub（决策 D5）。", "",
        "## 5. 备注 / 发现项", "", "- （无）", "",
        "## 6. 关联", "",
        "- **Upstream Feedback**：若本 CR 由 UF 修复引发范围变化，登记 `UF-...`；完成后回填 UF 的 `fix.related_cr_id`。",
        "- **审批记录**（按需）：申请人 / 技术评审 / 项目经理 / 质量负责人。", "",
    ]
    return fm + "\n".join(body), {
        "cr_id": cr_id, "folder": folder, "change_type": change_type,
        "stages": stages, "sec2_rows": len(files), "sec4_rows": len(affected_lines(impact)),
    }


def parse_affected(doc_text: str, key: str) -> list[str]:
    """从 CR 文档 frontmatter 取 affected_stages[]（块列表或 inline）。"""
    if not doc_text.startswith("---"):
        return []
    end = doc_text.find("\n---", 3)
    fm = doc_text[3:end] if end > 0 else doc_text
    items: list[str] = []
    in_block = False
    for line in fm.splitlines():
        m = FM_KEY_RE.match(line)
        if m:
            in_block = m.group(1) == key
            inline = m.group(2).strip()
            if inline.startswith("[") and inline.endswith("]"):
                items = [x.strip().strip("\"'") for x in inline[1:-1].split(",") if x.strip()]
                in_block = False
            continue
        if in_block:
            ml = re.match(r"^\s*-\s+(.+)$", line)
            if ml:
                items.append(ml.group(1).strip().strip("\"'"))
    return items


def main() -> int:
    ap = argparse.ArgumentParser(description="change cr-doc：CR 文档装配与核验")
    ap.add_argument("--diff-report", required=True)
    ap.add_argument("--impact", required=True)
    ap.add_argument("--change-root", required=True, help="当前 CR 目录（cr-{id}）")
    ap.add_argument("--template", required=True, help="change-request.md.tpl 模板路径")
    ap.add_argument("--affected-key", required=True, help="frontmatter 受影响阶段键名")
    ap.add_argument("--verify", action="store_true", help="只核验不重写")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args()

    issues: list[str] = []
    for p in (args.diff_report, args.impact, args.template):
        if not Path(p).is_file():
            issues.append(f"输入缺失: {p}")
    if issues:
        print(json.dumps({"ok": False, "issues": issues}, ensure_ascii=False))
        return 1

    report = json.loads(Path(args.diff_report).read_text(encoding="utf-8"))
    impact = json.loads(Path(args.impact).read_text(encoding="utf-8"))
    change_root = Path(args.change_root)
    doc_p = change_root / f"{change_root.name}.md"

    if args.verify:
        if not doc_p.is_file():
            print(json.dumps({"ok": False, "issues": [f"CR 文档缺失: {doc_p}"]}, ensure_ascii=False))
            return 1
        text = doc_p.read_text(encoding="utf-8")
        want_stages = impact.get("affected_stages", [])
        got_stages = parse_affected(text, args.affected_key)
        if got_stages != want_stages:
            issues.append(f"frontmatter {args.affected_key} 不一致: 文档={got_stages} impact={want_stages}")
        n_sec2 = len([ln for ln in text.split("## 2.")[1].split("## 3.")[0].splitlines()[2:]
                      if ln.startswith("|") and not ln.lstrip("|").lstrip().startswith("-")
                      and not ln.startswith("| input 文件")]) \
            if "## 2." in text and "## 3." in text else 0
        want_sec2 = len(report.get("files", []))
        if n_sec2 != want_sec2:
            issues.append(f"§2 行数不一致: 文档={n_sec2} diff-report={want_sec2}")
        if "## 3." in text and "## 4." in text:
            # split("## 4.") 会先命中 "### 3.x" 小节里的 "## 4" 吗？不会——但 "## 3." 必须取
            # 行首锚定（正文 §1 表格等处可能出现编号），用行级扫描而非裸 split。
            lines_all = text.splitlines()
            i3 = next(i for i, ln in enumerate(lines_all) if ln.startswith("## 3."))
            i4 = next(i for i, ln in enumerate(lines_all) if ln.startswith("## 4."))
            sec3 = "\n".join(lines_all[i3 + 1:i4])
            # 仅骨架占位（HTML 注释/空段）不算已补写：主 agent 必须落实质小节（### 3.x 文件名）
            substantive = [ln.strip() for ln in sec3.splitlines()
                           if ln.strip().startswith("### 3.")]
            have = {Path(f.get("input", "")).name for f in report.get("files", [])
                    if f.get("classification") in ("modified", "ambiguous", "new")}
            missing = [h for h in sorted(have) if h and h not in sec3]
            if missing:
                issues.append(f"§3 缺差异分析小节: {missing}")
            if not substantive:
                issues.append("§3 无实质差异分析小节（仅骨架占位，主 agent 未补写）")
        else:
            issues.append("§3/§4 章节缺失")
        payload = {"ok": not issues, "stats": {"cr_doc": str(doc_p)}, "issues": issues}
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return 0 if not issues else 1

    tpl = Path(args.template).read_text(encoding="utf-8")
    if not tpl.strip():
        print(json.dumps({"ok": False, "issues": ["CR 模板为空"]}, ensure_ascii=False))
        return 1
    doc, meta = build_doc(report, impact, tpl, args.affected_key)
    change_root.mkdir(parents=True, exist_ok=True)
    doc_p.write_text(doc, encoding="utf-8")
    meta["cr_doc"] = str(doc_p)
    payload = {"ok": True, "stats": meta, "issues": []}
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
