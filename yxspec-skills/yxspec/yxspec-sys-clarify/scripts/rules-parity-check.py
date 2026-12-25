#!/usr/bin/env python3
"""rules-parity-check —— CLQ 规则三轴对齐的机械闸。

sys-clarify 的类型名散落在四处，靠人肉保持一致的代价已经付过两次：
  ① rules/sys-clarify-rules.yaml §1 `phase_boundary_filter`（include / exclude 的 blank_type）
  ② rules/sys-clarify-rules.yaml §2 `phase_label_assignment`（sub_type → phase_label）
  ③ rules/sys-clarify-rules.yaml §3 `priority_sorting`（clq_type → default_label）
  ④ prompts/sys-clarify-worker.md 的三张「YAML 不可用时降级使用」内置表

本脚本把四处做集合比对，任何一处名字漂移即报出。**不改任何文件，纯只读核查。**

轴定义（一条空白项从产生到定级要过的三道门）：
  A  §1 include 的每个 blank_type 必须在 §2 有**逐字同名**的 sub_type
     —— 否则该空白拿不到标签，会静默落到默认 `[SYS.2-P2]` + `[LABEL-REVIEW]`。
     真阻塞项（如 SYS.2-P0）会因此被降级。
  B  （**仅供人工裁决，不计入失败**）§2 的 sub_type 若既不在 §1 include 也不在 §1 exclude，
     在当前门控下走不到。注意：§1 是「是否属于 SYS.2 CLQ」的门，§2 是**全阶段标签字典**，
     两者范围本可不同（SYS.3 / IFACE 视图的条目未必经 §1），故 B 不作失败判定，只列出待判清单。
  C  §1 include 的每个 blank_type 必须在 §3 有**逐字同名**的 clq_type
     —— 否则该空白没有默认优先级规则。
  D  prompt Step 1a 内置表的 ✅/❌ 集合 == YAML §1 的 include/exclude 集合
  E  prompt Step 1b 内置表 == YAML §2（键与标签值都逐字相同）
  F  prompt Step 4 内置表 == YAML §3（键与标签值都逐字相同）
  G  prompt 输出结构 frontmatter 无重复键
  H  §2 与 §3 对同名条目给出的标签必须一致（两表都在定标签，不可互相矛盾）

rc: 0=对齐；2=输入缺失/不可解析；3=有差异（列出明细）。
"""
from __future__ import annotations

import argparse
import io
import json
import re
import sys
from pathlib import Path

_HERE = Path(__file__).resolve().parent
_DEFAULT_RULES = _HERE.parent / "rules" / "sys-clarify-rules.yaml"
_DEFAULT_PROMPT = _HERE.parent / "prompts" / "sys-clarify-worker.md"


def _norm(s) -> str:
    """去粗体/反引号/空格，便于逐字比对（不改变汉字与斜杠）。"""
    return re.sub(r"[*`\s]", "", str(s))


def _md_rows(text: str, ncol: int) -> list[list[str]]:
    out = []
    for line in text.splitlines():
        s = line.strip()
        if not s.startswith("|") or re.fullmatch(r"\|[\s:|-]+\|", s):
            continue
        cells = [c.strip() for c in s.strip("|").split("|")]
        if len(cells) == ncol:
            out.append(cells)
    return out


def _section(text: str, start: str, end: str) -> str:
    i = text.find(start)
    if i < 0:
        return ""
    j = text.find(end, i + len(start))
    return text[i:] if j < 0 else text[i:j]


def _strip_label(cell: str) -> str:
    return _norm(cell).strip("[]")


def run(rules_path: Path, prompt_path: Path) -> int:
    for p in (rules_path, prompt_path):
        if not p.exists():
            print(json.dumps({"ok": False, "error": f"missing: {p}"}, ensure_ascii=False))
            return 2

    import yaml  # 延迟导入：缺依赖时给出可读错误而非 ImportError 栈

    Y = yaml.safe_load(io.open(rules_path, encoding="utf-8"))
    P = io.open(prompt_path, encoding="utf-8").read()

    y_inc = [_norm(e["blank_type"]) for e in Y["phase_boundary_filter"]["include"]]
    y_exc = [_norm(e["blank_type"]) for e in Y["phase_boundary_filter"]["exclude"]]
    y2 = {_norm(r["sub_type"]): _norm(r["phase_label"]).strip("[]")
          for r in Y["phase_label_assignment"]["rules"]}
    y3 = {_norm(r["clq_type"]): _norm(r["default_label"]).strip("[]")
          for r in Y["priority_sorting"]["rules"]}

    sec1a = _section(P, "### Step 1a", "### Step 1b")
    sec1b = _section(P, "### Step 1b", "### Step 2")
    sec4 = _section(P, "### Step 4:", "### Step 4a")
    sec_fm = _section(P, "### 输出结构", "## CLQ 条目格式强制规范")

    p_inc, p_exc = set(), set()
    for c in _md_rows(sec1a, 3)[1:]:
        t = _norm(c[0])
        (p_inc if c[1].startswith("✅") else p_exc).add(t)
    p2 = {_norm(c[0]): _strip_label(c[1]) for c in _md_rows(sec1b, 3)[1:]}
    # Step 4 内置表的「所有 [SYS.3-*] / 所有 [IFACE-*]」是阶段上限（对应 YAML stage_priority_caps），
    # 不是 clq_type，不参与 F 轴比对。
    p3 = {_norm(c[0]): _strip_label(c[1]) for c in _md_rows(sec4, 3)[1:]
          if not _norm(c[0]).startswith("所有")}

    issues: list[str] = []
    needs_decision: list[str] = []

    # --- A ---
    for t in y_inc:
        if t not in y2:
            near = [s for s in y2 if t in s or s in t]
            issues.append(f"A §1include 的 {t!r} 在 §2 无逐字同名 sub_type"
                          + (f"（形近：{near}）" if near else "（§2 完全无对应）"))
    # --- B（不计入失败，见模块 docstring） ---
    known = set(y_inc) | set(y_exc)
    for t in y2:
        if t not in known:
            needs_decision.append(f"§2 的 {t!r}（{y2[t]}）不在 §1 门控集合内 —— 该视图的条目由何处产生？")
    # --- C ---
    for t in y_inc:
        if t not in y3:
            near = [s for s in y3 if t in s or s in t]
            issues.append(f"C §1include 的 {t!r} 在 §3 无逐字同名 clq_type"
                          + (f"（形近：{near}）" if near else "（§3 完全无对应）"))
    # --- D ---
    for t in sorted(set(y_inc) ^ p_inc):
        issues.append(f"D §1include 与 prompt Step1a ✅ 不一致：{t!r}")
    for t in sorted(set(y_exc) ^ p_exc):
        issues.append(f"D §1exclude 与 prompt Step1a ❌ 不一致：{t!r}")
    # --- E ---
    for t in sorted(set(y2) ^ set(p2)):
        issues.append(f"E §2 与 prompt Step1b 键不一致：{t!r}")
    for t in sorted(set(y2) & set(p2)):
        if y2[t] != p2[t]:
            issues.append(f"E §2 与 prompt Step1b 标签不一致：{t!r} yaml={y2[t]} prompt={p2[t]}")
    # --- F ---
    for t in sorted(set(y3) ^ set(p3)):
        issues.append(f"F §3 与 prompt Step4 键不一致：{t!r}")
    for t in sorted(set(y3) & set(p3)):
        if y3[t] != p3[t]:
            issues.append(f"F §3 与 prompt Step4 标签不一致：{t!r} yaml={y3[t]} prompt={p3[t]}")
    # --- G ---
    keys = [m.group(2) for m in
            (re.match(r"^(\s*)([a-z_]+):", l) for l in sec_fm.splitlines()) if m]
    dups = sorted({k for k in keys if keys.count(k) > 1})
    for k in dups:
        issues.append(f"G frontmatter 重复键：{k!r} 出现 {keys.count(k)} 次（脚本只读顶层那个）")
    # --- H ---
    for t in sorted(set(y2) & set(y3)):
        if y2[t] != y3[t]:
            issues.append(f"H §2 与 §3 标签矛盾：{t!r} §2={y2[t]} §3={y3[t]}")

    ok = not issues
    print(json.dumps({
        "ok": ok,
        "counts": {"A_include": len(y_inc), "A_exclude": len(y_exc),
                   "B_section2": len(y2), "C_section3": len(y3)},
        "issues": issues,
        "needs_decision": needs_decision,
    }, ensure_ascii=False, indent=2))
    return 0 if ok else 3


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="rules-parity-check")
    ap.add_argument("--rules", default=str(_DEFAULT_RULES))
    ap.add_argument("--prompt", default=str(_DEFAULT_PROMPT))
    a = ap.parse_args(argv)
    return run(Path(a.rules), Path(a.prompt))


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
