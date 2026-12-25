#!/usr/bin/env python3
"""check_structure.py — code-to-arch 文档结构校验（项目无关，byte-faithful 分发件）。

用法：
  python3 check_structure.py --plan <chapter-plan.md> --doc <生成的架构文档.md> [--tpl <剪裁后模板>]
  python3 check_structure.py --plan <chapter-plan.md> --tpl <剪裁后模板>

校验项（全部机械可判）：
  1. plan 一致性：chapter-plan 中标记「保留」的章节标题必须在 doc/tpl 中存在；
     标记「删除」的章节不得出现在 doc 中（其 N/A 留痕须在附录B）。
  2. grep 门（doc）：'{{' = 0 且 '<!-- ' = 0（占位符与挖掘提示清零）。
  3. grep 门（tpl）：'VARIANT(' = 0（剪裁彻底，无残留条件块）。
  4. 机器段配对：MACHINE:xxx BEGIN/END 围栏成对（doc 与 tpl 均查）。

rc：0=全部通过；1=结构不一致；2=grep 门未过；3=围栏配对错误；4=参数/文件错误。
"""
import argparse
import re
import sys


def parse_plan(path):
    """从 chapter-plan.md 抽取章节裁定：返回 [(章节标题关键词, 状态)]，状态 ∈ keep|fold|drop。
    约定 plan 表行格式：| <章节id或标题> | 保留|降级|删除 | ... （宽松匹配单元格前两列）"""
    entries = []
    try:
        with open(path, encoding="utf-8") as f:
            lines = f.readlines()
    except OSError as e:
        print(f"[plan] 无法读取: {e}")
        sys.exit(4)
    for ln in lines:
        m = re.match(r"^\s*\|([^|]+)\|([^|]+)\|", ln)
        if not m:
            continue
        name, verdict = m.group(1).strip(), m.group(2).strip()
        if verdict.startswith("保留") or verdict.startswith("keep"):
            entries.append((name, "keep"))
        elif verdict.startswith("降级") or verdict.startswith("fold"):
            entries.append((name, "fold"))
        elif verdict.startswith("删除") or verdict.startswith("drop") or verdict.startswith("N/A"):
            entries.append((name, "drop"))
    if not entries:
        print("[plan] 未解析到任何章节裁定行（检查表格格式：| 章节 | 保留/降级/删除 | ...）")
        sys.exit(4)
    return entries


def load(path):
    try:
        with open(path, encoding="utf-8") as f:
            return f.read()
    except OSError as e:
        print(f"[file] 无法读取 {path}: {e}")
        sys.exit(4)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--plan", required=True)
    ap.add_argument("--doc")
    ap.add_argument("--tpl")
    args = ap.parse_args()
    if not args.doc and not args.tpl:
        print("--doc 与 --tpl 至少给一个")
        sys.exit(4)

    rc = 0
    plan = parse_plan(args.plan)
    doc = load(args.doc) if args.doc else ""
    tpl = load(args.tpl) if args.tpl else ""
    target = doc or tpl

    # 1. plan 一致性（仅对 doc 校验；tpl 只查剪裁彻底性）
    if args.doc:
        missing, leaked = [], []
        for name, verdict in plan:
            key = name.split()[0] if name.split() else name  # 章节id（如 §9 / assembly）
            probe = key.lstrip("#§").strip()
            hit = probe and probe in doc
            if verdict == "keep" and not hit:
                missing.append(name)
            if verdict == "drop" and hit:
                leaked.append(name)
        if missing:
            print(f"[结构] plan 标记保留但文档缺失章节: {missing}")
            rc = max(rc, 1)
        if leaked:
            print(f"[结构] plan 标记删除但文档仍含章节关键词: {leaked}")
            rc = max(rc, 1)

    # 2. grep 门
    if args.doc:
        for pat, label in (("{{", "占位符 {{"), ("<!--", "注释标记 <!--")):
            n = doc.count(pat)
            if n:
                print(f"[grep] doc 中 {label} 残留 {n} 处")
                rc = max(rc, 2)
    if args.tpl:
        n = tpl.count("VARIANT(")
        if n:
            print(f"[grep] tpl 中 VARIANT( 残留 {n} 处（剪裁不彻底）")
            rc = max(rc, 2)

    # 3. 机器段围栏配对
    for label, text in (("doc", doc), ("tpl", tpl)):
        if not text:
            continue
        begins = re.findall(r"<!--\s*MACHINE:[\w-]+[:\s]BEGIN\s*-->", text)
        ends = re.findall(r"<!--\s*MACHINE:[\w-]+[:\s]END\s*-->", text)
        if len(begins) != len(ends):
            print(f"[围栏] {label} MACHINE BEGIN({len(begins)})/END({len(ends)}) 不配对")
            rc = max(rc, 3)

    # 4. mermaid 门（doc）：stateDiagram 状态/迁移标签内禁第二个半角冒号与半角括号/方括号/分号/花括号
    #    （mermaid 解析器遇内嵌冒号/括号即断行报错；文件:行号 证据应放状态表或图外 caption，不进图）
    if args.doc:
        bad, in_blk, is_sd = [], False, False
        for ln in target.splitlines():
            s = ln.strip()
            if s.startswith("```mermaid"):
                in_blk, is_sd = True, False
                continue
            if in_blk and s.startswith("```"):
                in_blk = False
                continue
            if not in_blk:
                continue
            if s.startswith("stateDiagram"):
                is_sd = True
                continue
            if not is_sd or not s:
                continue
            core = s.split("-->", 1)[-1] if "-->" in s else s
            label = core.split(":", 1)[-1] if ":" in core else ""
            if core.count(":") > 1 or re.search(r"[();{}\[\]]", label):
                bad.append(s)
        if bad:
            for x in bad[:3]:
                print(f"[mermaid] stateDiagram 标签违规（证据应放图外）: {x[:60]}")
            if len(bad) > 3:
                print(f"[mermaid] ...共 {len(bad)} 处")
            rc = max(rc, 1)

    if rc == 0:
        print("[OK] 结构校验全部通过")
    sys.exit(rc)


if __name__ == "__main__":
    main()
