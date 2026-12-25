#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""aq_verify —— SYS.3 质量门确定性子集独立复核（arch-verify 策略 assets，run.py 同目录 import）。

与 Worker 自检（AQ-00~29 全量）同源不同口径：本模块只做 stdlib 可机械判定的子集
（规则单源 = SYS-AQ-rules.yaml，本仓 steps/commands/design/sys-arch/references/rules/）：

  AQ-00  数据源前置门：Binding 缺失 → WARN（提示补 binding/baselines，非阻塞）
  AQ-05/18  SR 分配覆盖率：sys-req 的 SR 总数 vs §7 分配表行数（机械近似口径）
  AQ-21  章节结构完整性：sys-arch.md.tpl 定义的 §1~§8 章节头全部在位、无 ADR 残留
  AQ-22  成本零出现：全文无成本/单价关键词
  AQ-23  TBD 标注完整性：CLQ Matrix 存在未回答项 → 文档须含 [TBD-HUMAN-REVIEW] 标注
  AQ-28  禁止 (估计) 标注：全文计数 = 0

语义级检查（溯源/一致性/引脚核对等）仍归 Worker 自检，不在此复刻。
输出：checks 列表（[{id, severity, pass, detail}]），severity ∈ {blocking, advisory}。
"""
from __future__ import annotations

import glob
import os
import re

# 成本零出现关键词（SYS-AQ-22；芯片原厂名称允许出现在来源引用中，此处只拦通用成本词）
COST_WORDS = ("¥", "$", "成本", "单价", "报价", "供应商")
# 声明/否定式语境豁免（模板 §1 强制「成本声明」行本身含成本词；纪律声明行同豁免）
COST_DECL_MARKERS = ("成本声明", "不含", "不写", "不列出", "不出现", "零出现", "禁止", "不落", "AQ-22")
# 上游 SR 溯源行（`| SYS-x-nnnn | ... |`）：原文逐字抄录，含供应商等词也不得改，豁免
COST_TRACE_ROW_RE = re.compile(r"^\|\s*SYS-[A-Z]{1,3}-\d{4,6}\s*\|")
# 真实金额形态（命中即违例，不受声明豁免保护）
COST_FIGURE_RE = re.compile(r"[¥$]\s*\d|\d+(?:\.\d+)?\s*(?:元|万元|块|RMB|USD)")
# SR 编号形态：`SYS-{CLASS}-{NNNN}`（CLASS 1~3 字母，排除文档号 SYS-ARCH-xxxx）
SR_ID_RE = r"SYS-[A-Z]{1,3}-\d{4,6}\b"
# 旧模板 §1~§8 章节头锚（sys-arch.md.tpl 结构；AQ-21 机械单源）
REQUIRED_SECTIONS = ("1. 文档目的与范围", "2. 硬件原理框图", "3. 子系统划分",
                     "4. 硬件架构", "5. 系统接口设计", "6. 运行模式与状态机",
                     "7. 需求分配矩阵", "8. 变更历史")
# ADR 残留检测词（AQ-21：旧版章节已删除，出现即违例）
ADR_WORDS = ("ADR", "架构决策记录")


def _read(p: str) -> str:
    with open(p, "r", encoding="utf-8", errors="replace") as f:
        return f.read()


def _sr_total(sys_req_dir: str) -> int | None:
    hits = [f for f in sorted(glob.glob(os.path.join(sys_req_dir, "sys-req-*.md")))
            if ".bak" not in f]
    if not hits:
        return None
    text = _read(hits[-1])
    # SR 记录为 `#### SYS-{CLASS}-{NNNN}` 标题式（与 brief-gen _sr_stats 同口径）；兜底表行式
    n = len(re.findall(rf"(?m)^####\s*{SR_ID_RE}", text))
    if not n:
        n = len(re.findall(rf"(?m)^\|\s*{SR_ID_RE}", text))
    return n or None


def _cost_hits(arch_text: str) -> list[str]:
    """AQ-22 命中行：只拦真实成本信息（金额/报价/供应商名）；
    豁免模板强制「成本声明」行与否定式声明（不含/不写/不列出/零出现/AQ-22 自检行）。"""
    hits: list[str] = []
    for i, line in enumerate(arch_text.splitlines(), 1):
        if not any(w in line for w in COST_WORDS):
            continue
        if COST_FIGURE_RE.search(line):
            hits.append(f"L{i}(金额)")
            continue
        if any(m in line for m in COST_DECL_MARKERS):
            continue
        if COST_TRACE_ROW_RE.match(line):
            continue
        hits.append(f"L{i}")
    return hits


def run_checks(arch_doc: str, arch_text: str, aq_rules: str = "", binding: str = "",
               sys_req_dir: str = "", clq_dir: str = "") -> list[dict]:
    checks: list[dict] = []

    # AQ-00 数据源前置门（Binding 缺失 → WARN，advisory；与旧 worker 口径一致非阻塞）
    binding_ok = bool(binding) and os.path.exists(binding)
    checks.append({"id": "AQ-00", "severity": "advisory",
                   "pass": binding_ok,
                   "detail": "BASELINE-BINDING 存在" if binding_ok
                             else "Binding 缺失 [BINDING-MISSING]——建议补 binding 或 baselines/ 协议文档"})

    # AQ-21 章节结构完整性（blocking）
    heads = {m.group(1).strip() for m in re.finditer(r"(?m)^#{1,3}\s*([^\n]+)", arch_text)}
    missing_secs = [s for s in REQUIRED_SECTIONS if not any(s in h for h in heads)]
    adr_hits = [w for w in ADR_WORDS if re.search(rf"(?m)^#+\s*.*{re.escape(w)}", arch_text)]
    ok21 = not missing_secs and not adr_hits
    detail21 = "§1~§8 章节齐备，无 ADR 残留" if ok21 else \
        f"缺章节 {missing_secs}" + (f"；ADR 残留 {adr_hits}" if adr_hits else "")
    checks.append({"id": "AQ-21", "severity": "blocking", "pass": ok21, "detail": detail21})

    # AQ-22 成本零出现（blocking）——语境感知：豁免模板强制「成本声明」行与否定式声明
    cost_hits = _cost_hits(arch_text)
    checks.append({"id": "AQ-22", "severity": "blocking", "pass": not cost_hits,
                   "detail": "无成本/单价关键词（豁免成本声明行/否定式声明）" if not cost_hits
                   else f"命中成本词: {cost_hits}"})

    # AQ-28 禁止 (估计) 标注（blocking）
    est = len(re.findall(r"（估计）|\(估计\)", arch_text))
    checks.append({"id": "AQ-28", "severity": "blocking", "pass": est == 0,
                   "detail": f"(估计) 计数 = {est}（要求 0；无源数值应标 [TBD]）"})

    # AQ-23 TBD 标注完整性（advisory：CLQ 未回答项应触发 [TBD-HUMAN-REVIEW]）
    tbd_n = len(re.findall(r"\[TBD-HUMAN-REVIEW\]", arch_text))
    clq_unanswered = None
    if clq_dir:
        files = [f for f in sorted(glob.glob(os.path.join(clq_dir, "clq-sys-matrix-*.md")))
                 if ".bak" not in f]
        answered = [f for f in files if "-answered" in os.path.basename(f).lower()]
        picked = (answered or files or [""])[-1]
        if picked:
            text = _read(picked)
            total = len(re.findall(r"(?m)^###\s*CLQ-", text))
            # 已回答数取 frontmatter 权威值，回退到逐条 `**回答：**` 标记。
            # 旧式 (?mi)status…(?m) 跨行匹配只会命中 frontmatter 的 `answer_status:` → `answered: N`，
            # 恒得 1（同 brief-gen run.py 的同型缺陷），使 clq_unanswered 假性为 total-1。
            _m = re.search(r"(?m)^answer_status:\s*\n\s*answered\s*[:：]\s*(\d+)", text)
            ans = int(_m.group(1)) if _m else len(re.findall(r"(?mi)^\s*\**回答\**\s*[:：]", text))
            clq_unanswered = max(total - ans, 0)
    ok23 = True
    detail23 = f"[TBD-HUMAN-REVIEW] 标注 {tbd_n} 处"
    if clq_unanswered:
        ok23 = tbd_n > 0 or clq_unanswered == 0
        detail23 += f"；CLQ 未回答 {clq_unanswered} 项（>0 时文档须有 TBD 标注）"
    checks.append({"id": "AQ-23", "severity": "advisory", "pass": ok23, "detail": detail23})

    # AQ-05/18 SR 分配覆盖率（blocking：分配表行数应 ≥ sys-req SR 总数的机械近似）
    sr_total = _sr_total(sys_req_dir) if sys_req_dir else None
    detail18 = "sys-req 缺失，跳过覆盖率比对（上游门禁应已拦截）"
    ok18 = True
    if sr_total:
        # §7.2 逐条分配明细行机械近似：SR-ID 形态表格行计数（SYS-{CLASS}-{NNNN}）
        alloc = len(re.findall(rf"(?m)^\|\s*{SR_ID_RE}\s*\|", arch_text))
        ok18 = alloc >= sr_total
        detail18 = f"sys-req SR={sr_total}，分配明细行={alloc}" + ("" if ok18 else "（覆盖率 <100%，AQ-18 blocking）")
    checks.append({"id": "AQ-18", "severity": "blocking", "pass": ok18, "detail": detail18})

    return checks
