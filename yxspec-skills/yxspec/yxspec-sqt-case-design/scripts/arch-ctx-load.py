#!/usr/bin/env python3
# strategies/arch/ctx-load/run.py
"""ctx-load 策略运行件 —— TR 机械提取 + 架构/策略/能力上下文盘点（旧 Step 2 机械半 + Step 3/4 盘点半）。

语义半（SQT-TP 章节语义摘录 / 架构上下文补充 / TR→方法+层级+Step 域+优先级联合索引）由主 agent 在
strategy.md 侧完成；本脚本只做机械可判的提取与计数，落盘点摘要 context-inventory.json。

盘点项（brief-pack 组装的数据面唯一来源）：
  func_domains[]     功能域清单（唯一来源 = tr_func_glob 命中集；fd/name/tr_anchor/tr_id_range/行指针）
  nfr_subtotal       NFR 八子类分组计数与行指针（§0.2 顺序固定，OTHER 兜底保留空锚点）
  if_baseline        TR-IF 条目数 + 源登记（取自上游 gate-status，不重扫）+ if_blocked 透传（Gate 6 软门
                     结论进数据面，master-index/coverage-gate 据此跳过 IF 预期/剔除分母）+ cmd_id 口径登记（§0.26）
  non_testable[]     TR-STATUS=non-testable 行预收集（TR-ID / 替代验证方式）
  tp/sys 命中        章节命中行数；step_capability 域清单；stimulus_observation_map 行数

输出协议：stdout JSON（{"ok": bool, "rc": int, "stats": {...}, "issues": [...]}），
并把摘要写 --out（context-inventory.json，post 可检产物）。自包含仅 stdlib；行式/正则扫描，不 import yaml。
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import re
import sys
from datetime import datetime
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")


def _posix(p) -> str:
    return str(p).replace("\\", "/")


def _read(p) -> str:
    with open(p, "r", encoding="utf-8", errors="replace") as f:
        return f.read()


def _fd_of(filename: str, prefix: str) -> str:
    """sqt-tr-func-<fd>-<spec>.md / sqt-tr-nfr-<sub>-<fd>-<spec>.md / sqt-tr-if-<fd>-<spec>.md → fd 段。

    spec_id 自身可含连字符（如 demo-2026-001），故 fd 取 prefix 后第一个非类别段
    （NFR 形态 prefix 后首段是子类、次段才是 fd——由调用方按需处理）。"""
    base = os.path.splitext(os.path.basename(filename))[0]
    rest = base[len(prefix):].lstrip("-")
    parts = [p for p in rest.split("-") if p]
    return parts[0] if parts else rest


def _table_rows(text: str, section_pat: str) -> int:
    """命中章节标题后的 markdown 表格数据行粗计数（| 开头且非表头/分隔行）。"""
    rows = 0
    in_sec = False
    for ln in text.splitlines():
        if re.match(section_pat, ln.strip()):
            in_sec = True
            continue
        if in_sec and ln.strip().startswith("|"):
            cell = ln.strip().strip("|")
            if cell and not re.match(r"^[\s:\-|]+$", cell.replace("|", "").strip() + "|"):
                body = [c.strip() for c in cell.split("|")]
                if any(body) and not set("".join(body)) <= set("-: "):
                    rows += 1
        elif in_sec and ln.strip().startswith("#"):
            in_sec = False
    return rows


def scan(tr_dir: str, sys_dir: str, tp_dir: str, tr_func_glob: str, tr_nfr_glob: str,
         tr_if_glob: str, nfr_subtypes: list[str], sys_arch_glob: str, tp_glob: str,
         step_cap: str, stim_map: str, tr_id_pattern: str, cmd_id_pattern: str,
         sys_sections: list[str], tp_sections: list[str], gate_status: str, out: str) -> dict:
    issues: list[str] = []
    stats: dict = {}
    tr_re = re.compile(tr_id_pattern)
    cmd_re = re.compile(cmd_id_pattern)

    # ── FUNC 功能域清单（唯一来源 = tr_func_glob 命中集）
    func_domains: list[dict] = []
    for p in sorted(glob.glob(os.path.join(tr_dir, tr_func_glob))):
        text = _read(p)
        ids = sorted(set(m.group(0) for m in tr_re.finditer(text)))
        m = re.search(r"(?m)^#{1,3}\s+(?!.*测试需求条目)(.+)$", text)
        name = (m.group(1).strip() if m else _fd_of(p, "sqt-tr-func"))
        func_domains.append({
            "fd_code": _fd_of(p, "sqt-tr-func"),
            "name": name[:40],
            "tr_anchor": "§4 测试需求条目表",
            "tr_id_range": f"{ids[0]}~{ids[-1]}" if ids else "",
            "tr_count": len(ids),
            "file": _posix(p),
        })
    stats["func_domains"] = func_domains
    stats["func_domain_count"] = len(func_domains)
    if not func_domains:
        issues.append("FUNC 功能域清单为空（tr_func_glob 无命中）——功能域清单唯一来源铁律："
                      "无 func_domains 不派 FUNC worker")

    # ── NFR 八子类分组（生产契约 = 单文件合订 sqt-tr-nfr-<spec>.md：按 TR-ID 前缀 TR-NFR-<SUB>- 分组计数；
    #    兼容一子类一文件旧形态：前缀全不命中且文件名含子类时按整文件计）
    nfr_subtotal: dict[str, int] = {s: 0 for s in nfr_subtypes}
    nfr_files = sorted(glob.glob(os.path.join(tr_dir, tr_nfr_glob)))
    for p in nfr_files:
        ids = set(m.group(0) for m in tr_re.finditer(_read(p)))
        prefixed = False
        for sub in nfr_subtypes:
            n = sum(1 for i in ids if i.startswith(f"TR-NFR-{sub}-"))
            nfr_subtotal[sub] += n
            prefixed = prefixed or n > 0
        if not prefixed:
            for sub in nfr_subtypes:
                if sub.lower() in os.path.basename(p).lower():
                    nfr_subtotal[sub] += len(ids)
                    break
    stats["nfr_subtotal"] = nfr_subtotal
    stats["nfr_files"] = [_posix(p) for p in nfr_files]

    # ── IF 基线（仅追溯计数 + cmd_id 口径登记；源登记取自上游 gate-status）
    if_files = sorted(glob.glob(os.path.join(tr_dir, tr_if_glob)))
    if_ids: set = set()
    for p in if_files:
        if_ids |= set(m.group(0) for m in tr_re.finditer(_read(p)))
    stats["if_tr_count"] = len(if_ids)
    stats["if_files"] = [_posix(p) for p in if_files]
    stats["cmd_id_baseline_note"] = ("覆盖基线 = references cmd_id 全集（§0.26 计数口径：只计已定义指令行，"
                                     "预留/管理帧/非 cmd_id 下行通道不计）；精计在 brief §4 落表时完成")

    # ── Gate 6 软门结论透传（if_files 反映 TR 层存在性、Gate 6 查源档可用性，两条链独立——
    #    blocked 时 brief 不拆 IF 包、无 IF 产物为合法态；缺 gate-status 不阻塞盘点，视为未阻塞）
    if_blocked = False
    if gate_status and os.path.exists(gate_status):
        try:
            if_blocked = bool(json.loads(_read(gate_status)).get("stats", {}).get("if_blocked"))
        except (OSError, ValueError):
            pass
    stats["if_blocked"] = if_blocked

    # ── TR 总量 + non-testable 预收集
    tr_total = sum(d["tr_count"] for d in func_domains) + sum(nfr_subtotal.values()) + len(if_ids)
    stats["tr_total"] = tr_total
    non_testable: list[dict] = []
    for p in sorted(glob.glob(os.path.join(tr_dir, "sqt-tr-*.md"))):
        for ln in _read(p).splitlines():
            if "non-testable" in ln.lower() and "|" in ln:
                cells = [c.strip() for c in ln.strip().strip("|").split("|")]
                non_testable.append({"file": _posix(p), "row": cells[:3]})
    stats["non_testable"] = non_testable[:50]
    stats["non_testable_count"] = len(non_testable)

    # ── SQT-TP 主文件 + 重点章节命中
    tp_hits = sorted(glob.glob(tp_glob))
    stats["tp_file"] = _posix(tp_hits[-1]) if tp_hits else ""
    tp_sections_hit: dict[str, int] = {}
    if tp_hits:
        text = _read(tp_hits[-1])
        for sec in tp_sections:
            pat = rf"(?m)^#{{1,4}}\s*{re.escape(sec)}(?![.\d])"
            tp_sections_hit[sec] = len(re.findall(pat, text))
    stats["tp_sections_hit"] = tp_sections_hit

    # ── SYS-ARCH 章节命中（可缺——Gate 3 WARNING 走 SQT-TR 推导）
    sys_hits = sorted(glob.glob(os.path.join(sys_dir, os.path.basename(sys_arch_glob)))
                      if not os.path.isabs(sys_arch_glob) and not any(c in sys_arch_glob for c in "/*")
                      else glob.glob(sys_arch_glob))
    sys_sections_hit: dict[str, int] = {}
    for name in sys_sections:
        n = 0
        for p in sys_hits:
            n += len(re.findall(re.escape(name), _read(p)))
        sys_sections_hit[name] = n
    stats["sys_sections_hit"] = sys_sections_hit

    # ── step_capability 域清单 + stim_map 行数
    step_domains: list[str] = []
    if os.path.exists(step_cap):
        text = _read(step_cap)
        step_domains = sorted(set(re.findall(r"(?m)^#{2,4}\s*([0-9A-Za-z][^\n#]{0,60})", text)))[:40]
    stats["step_domains"] = step_domains
    stats["step_cap_present"] = os.path.exists(step_cap)
    stim_rows = _table_rows(_read(stim_map), r"^#{1,4}\s") if os.path.exists(stim_map) else 0
    stats["stim_map_present"] = os.path.exists(stim_map)
    stats["stim_rows"] = stim_rows
    if not os.path.exists(step_cap):
        issues.append(f"Gherkin step 唯一合法来源缺失: {step_cap}（G1 契约——无 step_capability 不生成用例）")

    rc = 1 if issues else 0
    result = {"ok": rc == 0, "rc": rc, "stats": stats, "issues": issues,
              "mode": "inventory", "checked_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S")}
    os.makedirs(os.path.dirname(os.path.abspath(out)) or ".", exist_ok=True)
    with open(out, "w", encoding="utf-8") as f:
        json.dump(result, f, ensure_ascii=False, indent=2)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if rc == 0 else 1


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="sqt-case-design ctx-load")
    p.add_argument("--tr-dir", required=True, help="SQT-TR 分文件目录")
    p.add_argument("--sys-dir", required=True, help="SYS-ARCH 目录（可缺）")
    p.add_argument("--tp-dir", required=True, help="SQT-TP 产物目录")
    p.add_argument("--tr-func-glob", required=True, help="FUNC 分文件 glob（功能域清单唯一来源）")
    p.add_argument("--tr-nfr-glob", required=True, help="NFR 分文件 glob")
    p.add_argument("--tr-if-glob", required=True, help="IF 分文件 glob")
    p.add_argument("--nfr-subtypes", required=True, help="NFR 八子类（逗号分隔，§0.2 顺序）")
    p.add_argument("--sys-arch-glob", required=True, help="SYS-ARCH glob（可缺）")
    p.add_argument("--tp-glob", required=True, help="SQT-TP 主文件 glob")
    p.add_argument("--step-cap", required=True, help="step_capability.md 路径（Gherkin step 唯一合法来源）")
    p.add_argument("--stim-map", required=True, help="stimulus_observation_map.md 路径")
    p.add_argument("--tr-id-pattern", required=True, help="TR-ID 识别正则（§0.6 格式）")
    p.add_argument("--cmd-id-pattern", required=True, help="cmd_id 粗计数正则（§0.26 口径）")
    p.add_argument("--sys-sections", required=True, help="SYS-ARCH 章节命中词表（逗号分隔）")
    p.add_argument("--tp-sections", required=True, help="SQT-TP 重点消费章节号（逗号分隔）")
    p.add_argument("--gate-status", default="", help="上游 Gate 6 判定留痕 JSON（if_blocked 透传源；缺省视为未阻塞）")
    p.add_argument("--out", required=True, help="盘点摘要 JSON 输出路径")
    p.add_argument("--json", action="store_true", help="stdout JSON 计数")
    return p


def main(argv=None) -> int:
    a = build_parser().parse_args(argv)
    return scan(tr_dir=a.tr_dir, sys_dir=a.sys_dir, tp_dir=a.tp_dir,
                tr_func_glob=a.tr_func_glob, tr_nfr_glob=a.tr_nfr_glob, tr_if_glob=a.tr_if_glob,
                nfr_subtypes=[x.strip() for x in a.nfr_subtypes.split(",") if x.strip()],
                sys_arch_glob=a.sys_arch_glob, tp_glob=a.tp_glob,
                step_cap=a.step_cap, stim_map=a.stim_map,
                tr_id_pattern=a.tr_id_pattern, cmd_id_pattern=a.cmd_id_pattern,
                 sys_sections=[x.strip() for x in a.sys_sections.split(",") if x.strip()],
                 tp_sections=[x.strip() for x in a.tp_sections.split(",") if x.strip()],
                 gate_status=a.gate_status, out=a.out)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
