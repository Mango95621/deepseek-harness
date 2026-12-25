#!/usr/bin/env python3
# strategies/quantify/tr-metrics/run.py
"""tr-metrics 策略运行件 —— TR 文档机械量化计数（旧 Step 4 质量诊断机械子集，正则计数不靠 AI 数数）。

只做计数与留痕，不做阈值判定（阈值对照归 diag 语义半与 coverage-gate）；D6/D8 只登记各文件
贡献值——项目级 rollup 判定唯一执行点是 rollup-d6-d8 步。

按 --category（FUNC|NFR|IF|ALL）与可选 --domain 路由扫描 --tr-dir 下 TR 文件：
  --mode 全量计数：TR 条目（TR-ID 正则）/ TR-STATUS 分布（testable/non-testable/pending 字面量）/
    量化覆盖率分子（数字+单位模式）/ D2·D3 词表命中 / NFR 8 子类章节齐全度 /
    IF cmd_id 完备性（§3.4 清单行 vs §4 表 cmd_id）·协议引用完整率 / D6·D8 贡献值。
rc 语义：0 = 计数落盘；1 = 路由类别无任何 TR 文件（--review 模式 Gate R 未过 / 生成产物缺失）。

输出协议：stdout JSON（{"ok": bool, "rc": int, "stats": {...}, "issues": [...]}），
留痕写 --out（tr-metrics.json，post 可检产物）。自包含仅 stdlib；参数 required=True 零 DEFAULT。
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


def _csv(s: str) -> list[str]:
    return [x.strip() for x in s.split(",") if x.strip()]


def _kw(s: str) -> list[str]:
    return [x.strip() for x in s.split(",") if x.strip()]


def _route_files(tr_dir: str, category: str, domain: str,
                 func_glob: str, nfr_glob: str, if_glob: str) -> list[str]:
    """按类别/域路由文件清单（旧 --top/--domain 语义）。"""
    pats: list[str] = []
    if category in ("FUNC", "ALL"):
        pats.append(f"sqt-tr-func-{domain}-*.md" if domain else os.path.basename(func_glob))
    if category in ("NFR", "ALL"):
        pats.append(os.path.basename(nfr_glob))
    if category in ("IF", "ALL"):
        pats.append(os.path.basename(if_glob))
    hits: list[str] = []
    for pat in pats:
        hits.extend(glob.glob(os.path.join(tr_dir, pat)))
    return sorted(set(_posix(h) for h in hits))


def _count_file(path: str, cfg: dict) -> dict:
    text = _read(path)
    m: dict = {"file": path}
    low = text.lower()

    # TR 条目与 TR-STATUS 分布（分母口径 = testable）
    # TR-STATUS 只在 TR 表行内计数（行首锚定 TR-ID 后同行找状态字面量）——
    # 全文 findall 会把 §3.5 枚举表/§7 门控表头/图例的 testable 字样一并计入，分母失真
    ids: set[str] = set()
    for pat in cfg["tr_id_patterns"]:
        ids.update(re.findall(pat, text))
    m["tr_total"] = len(ids)
    _row_status = {"testable": 0, "non-testable": 0, "pending": 0}
    for _line in text.splitlines():
        # 只认 §4 TR 表行：列数 ≥13（FUNC 主表形态）且末二列为「优先级…| 状态 |备注」——
        # §6 追溯矩阵行（| TR-ID | 摘要 | TC | pending | 4 列）同为 TR-ID 打头但属"TC 回填状态"，
        # 不代表 TR-STATUS，不得计入（否则 pending 被矩阵行灌满）
        if not re.match(r"\s*\|\s*(TR-FUNC|TR-NFR|TR-IF)-[A-Z0-9]+(-[A-Z0-9]+)?-\d{3}\s*\|", _line):
            continue
        _cells = [c for c in _line.split("|")]
        if len(_cells) < 12:   # §4 主表 ≥13 列（含首尾空段）；矩阵行仅 6 段左右
            continue
        for _st in _row_status:
            if re.search(rf"(?<!-)\b{_st}\b(?!-)", _line):
                _row_status[_st] += 1
                break
    m["testable"] = _row_status["testable"]
    m["non_testable"] = _row_status["non-testable"]
    m["pending"] = _row_status["pending"]

    # 量化覆盖率分子（数字+单位）——只在 §4 TR 表行内计数（与分母 testable 同口径；
    # 全文 findall 会把 §4 之外原文引用/门控表数值一并计入，分子虚高 >TR 总数）
    # worker 语义豁免（备注列 non-quantized-by-design:<TYPE>）：TYPE ∈
    #   {state-transition, enum-consistency, spec-conformance, domain-inherent}——
    # worker 语义识别合法非量化条目挂标签；机器资格校验（挂标签却含数值形态 = 逃逸门控）+ 率域约束。
    _TYPE_RE = re.compile(r"non-quantized-by-design:(state-transition|enum-consistency|spec-conformance|domain-inherent)")
    _quantified = 0
    m["exempt_tagged"] = 0
    m["exempt_invalid"] = 0            # 挂标签但含数值形态（逃逸）——语义半/coverage-gate 据此 rc=1
    _exempt_by_type: dict = {}
    for _line in text.splitlines():
        if not re.match(r"\s*\|\s*(TR-FUNC|TR-NFR|TR-IF)-[A-Z0-9]+(-[A-Z0-9]+)?-\d{3}\s*\|", _line):
            continue
        if len(_line.split("|")) < 12:
            continue
        _has_num = bool(re.search(cfg["numeric_pattern"], _line))
        _tag = _TYPE_RE.search(_line)
        _is_testable = bool(re.search(r"(?<!-)\btestable\b(?!-)", _line))
        if _tag:
            m["exempt_tagged"] += 1
            _exempt_by_type[_tag.group(1)] = _exempt_by_type.get(_tag.group(1), 0) + 1
            if _has_num:
                m["exempt_invalid"] += 1
            continue          # 豁免条目不进分子（无论其是否含数值——含数值属逃逸，另行计入 exempt_invalid）
        # D1 分子只数 testable 行（§0.19 D 度量口径：non-testable/pending 不计入分子分母）
        if _is_testable and _has_num:
            _quantified += 1
    m["quantified"] = _quantified
    m["exempt_by_type"] = _exempt_by_type
    m["exempt_ratio"] = (round(m["exempt_tagged"] / m["testable"], 4)
                         if m["testable"] else 0.0)

    # D2/D3 词表命中（计数非判定；结构性不适用由语义半标 N/A）
    m["d2_bva"] = sum(low.count(k.lower()) for k in cfg["d2_bva_kw"])
    m["d2_invalid"] = sum(low.count(k.lower()) for k in cfg["d2_invalid_kw"])
    m["d3_timeout"] = sum(low.count(k.lower()) for k in cfg["d3_timeout_kw"])
    m["d3_invalid"] = sum(low.count(k.lower()) for k in cfg["d3_invalid_kw"])
    m["d3_state"] = sum(low.count(k.lower()) for k in cfg["d3_state_kw"])

    # D6/D8 贡献值（只登记不判定——rollup 判定唯一执行点是 rollup-d6-d8 步）
    m["d6_offline"] = sum(low.count(k.lower()) for k in cfg["d6_offline_kw"])
    m["d8_lifecycle"] = sum(low.count(k.lower()) for k in cfg["d8_lifecycle_kw"])

    # NFR 8 子类章节齐全度（### 4.x 标题锚）
    if "nfr" in os.path.basename(path):
        sections = [s for s in cfg["nfr_subsections"]
                    if re.search(rf"^###\s+{re.escape(s)}\s", text, re.M)]
        m["nfr_subsections_present"] = len(sections)

    # IF 完备性：§3.4 清单行数（分母）vs §4 表 cmd_id 命中（分子）
    if os.path.basename(path).startswith("sqt-tr-if"):
        body_34 = ""
        m34 = re.search(r"^###\s+3\.4[\s\S]*?(?=^###\s|\Z)", text, re.M)
        if m34:
            body_34 = m34.group(0)
        baseline_ids = set(re.findall(r"0x[0-9A-Fa-f]{2,8}", body_34))
        covered_ids = set(re.findall(r"0x[0-9A-Fa-f]{2,8}", text))
        m["cmd_id_total"] = len(baseline_ids)
        m["cmd_id_covered"] = len(baseline_ids & covered_ids)
        ref_cells = re.findall(r"\|\s*协议文档引用\s*\|", text)
        m["ref_missing"] = text.count("|  |") + text.count("| <!-- AI_FILL: 协议名")
        m["ref_total"] = max(len(ref_cells), 1)
    return m


def run(tr_dir: str, category: str, domain: str, func_glob: str, nfr_glob: str,
        if_glob: str, tr_id_patterns: list[str], numeric_pattern: str,
        kw: dict, nfr_subsections: list[str], out: str,
        numeric_pattern_struct: str = "", numeric_pattern_units: str = "") -> dict:
    issues: list[str] = []
    files = _route_files(tr_dir, category, domain, func_glob, nfr_glob, if_glob)
    if not files:
        issues.append(f"路由类别 {category}（domain={domain or '-'}）在 {tr_dir} 无任何 TR 文件可计数"
                      "（--review 模式：目标类别 TR 文档不存在，请先执行生成模式）")
        return {"ok": False, "rc": 1, "stats": {"files": []}, "issues": issues,
                "warnings": [], "category": category, "domain": domain,
                "checked_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S")}

    # 量化分子口径两层合成：struct（普适结构：关系断言/hex/区间）+ units（领域单位，项目可覆盖）。
    # 传 --numeric-pattern-struct/--numeric-pattern-units 时按层拼接（领域单位可经 yxspec.json
    # overrides 单独覆盖）；只传旧 --numeric-pattern 单键时原样使用（向后兼容）。三键至少其一。
    if numeric_pattern_struct or numeric_pattern_units:
        numeric_pattern = "|".join(p for p in (numeric_pattern_struct, numeric_pattern_units) if p)
    if not numeric_pattern:
        return {"ok": False, "rc": 1, "stats": {"files": []},
                "issues": ["量化分子口径缺失：--numeric-pattern 单键与 --numeric-pattern-struct/units 双键至少传一种"],
                "warnings": [], "category": category, "domain": domain,
                "checked_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S")}
    cfg = {"tr_id_patterns": [re.compile(p) for p in tr_id_patterns],
           "numeric_pattern": numeric_pattern,
           "d2_bva_kw": kw["d2_bva"], "d2_invalid_kw": kw["d2_invalid"],
           "d3_timeout_kw": kw["d3_timeout"], "d3_invalid_kw": kw["d3_invalid"],
           "d3_state_kw": kw["d3_state"],
           "d6_offline_kw": kw["d6_offline"], "d8_lifecycle_kw": kw["d8_lifecycle"],
           "nfr_subsections": nfr_subsections}
    per_file = [_count_file(f, cfg) for f in files]

    def _sum(key: str) -> int:
        return sum(int(f.get(key, 0)) for f in per_file)

    totals = {
        "files": files,
        "file_count": len(files),
        "tr_total": _sum("tr_total"),
        "testable": _sum("testable"),
        "non_testable": _sum("non_testable"),
        "pending": _sum("pending"),
        "quantified": _sum("quantified"),
        "exempt_tagged": _sum("exempt_tagged"),
        "exempt_invalid": _sum("exempt_invalid"),
        "d2_bva": _sum("d2_bva"),
        "d2_invalid": _sum("d2_invalid"),
        "d3_timeout": _sum("d3_timeout"),
        "d3_invalid": _sum("d3_invalid"),
        "d3_state": _sum("d3_state"),
        "d6_offline": _sum("d6_offline"),
        "d8_lifecycle": _sum("d8_lifecycle"),
        "nfr_subsections_present": _sum("nfr_subsections_present"),
        "cmd_id_total": _sum("cmd_id_total"),
        "cmd_id_covered": _sum("cmd_id_covered"),
    }
    totals["quantify_rate"] = (round(totals["quantified"] / totals["testable"], 4)
                               if totals["testable"] else 0.0)
    # 豁免调整后口径（coverage-gate 判定主口径）：D1 分母 = testable − 合规豁免标签条目
    _exempt_ok = totals["exempt_tagged"] - totals["exempt_invalid"]
    totals["exempt_ratio"] = (round(totals["exempt_tagged"] / totals["testable"], 4)
                              if totals["testable"] else 0.0)
    totals["d1_denominator"] = totals["testable"] - _exempt_ok
    totals["quantify_rate_adjusted"] = (round(totals["quantified"] / totals["d1_denominator"], 4)
                                        if totals["d1_denominator"] else 0.0)
    # 豁免率域约束：豁免占比 >30% → WARN（worker 语义识别受监控，防"全标豁免凑达标"）
    warnings = []
    if totals["testable"] and totals["exempt_ratio"] > 0.30:
        warnings.append(f"豁免占比 {totals['exempt_ratio']:.0%} >30%——worker 豁免提名超监控阈值，"
                        "请 review 核查标签理由（防语义豁免滥用）")
    if totals["exempt_invalid"]:
        warnings.append(f"豁免资格逃逸 {totals['exempt_invalid']} 条：挂 non-quantized-by-design 标签"
                        "但含数值断言形态——coverage-gate 将 rc=1 阻塞")
    totals["completeness"] = (round(totals["cmd_id_covered"] / totals["cmd_id_total"], 4)
                              if totals["cmd_id_total"] else 0.0)
    return {"ok": True, "rc": 0, "stats": {"totals": totals, "per_file": per_file},
            "issues": issues, "warnings": warnings, "category": category, "domain": domain,
            "checked_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S")}


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="sqt-tr-analysis tr-metrics")
    p.add_argument("--tr-dir", required=True, help="SQT-TR 产物目录")
    p.add_argument("--category", required=True, choices=["FUNC", "NFR", "IF", "ALL"],
                   help="路由类别（--top 语义；--review 模式同参）")
    p.add_argument("--domain", required=False, default="", help="限定功能域短码（--domain 语义；空=全部）")
    p.add_argument("--func-glob", required=True, help="FUNC 文件 glob（文件名口径）")
    p.add_argument("--nfr-glob", required=True, help="NFR 文件 glob（文件名口径）")
    p.add_argument("--if-glob", required=True, help="IF 文件 glob（文件名口径）")
    p.add_argument("--tr-id-patterns", required=True, help="TR-ID 条目正则（逗号分隔，编号格式 §0.6）")
    p.add_argument("--numeric-pattern", default="", help="量化覆盖分子正则（单键完整式；与 struct/units 双键二选一）")
    p.add_argument("--numeric-pattern-struct", default="", help="普适结构层正则（关系断言/hex/区间；与 units 拼接，跨领域不变）")
    p.add_argument("--numeric-pattern-units", default="", help="领域单位层正则（数值+单位；项目可经 yxspec.json overrides 覆盖）")
    p.add_argument("--d2-bva-kw", required=True, help="D2 边界值词表（逗号分隔）")
    p.add_argument("--d2-invalid-kw", required=True, help="D2 异常/无效值词表（逗号分隔）")
    p.add_argument("--d3-timeout-kw", required=True, help="D3 超时/重试词表（逗号分隔）")
    p.add_argument("--d3-invalid-kw", required=True, help="D3 无效值输入词表（逗号分隔）")
    p.add_argument("--d3-state-kw", required=True, help="D3 状态转换词表（逗号分隔）")
    p.add_argument("--d6-offline-kw", required=True, help="D6 离线缓存词表（逗号分隔）")
    p.add_argument("--d8-lifecycle-kw", required=True, help="D8 生命周期词表（逗号分隔）")
    p.add_argument("--nfr-subsections", required=True, help="NFR 8 子类章节锚（逗号分隔 4.1~4.8）")
    p.add_argument("--out", required=True, help="计数留痕 JSON 输出路径（tr-metrics.json）")
    p.add_argument("--json", action="store_true", help="stdout JSON 计数")
    return p


def main(argv=None) -> int:
    a = build_parser().parse_args(argv)
    result = run(a.tr_dir, a.category, a.domain or "", a.func_glob, a.nfr_glob, a.if_glob,
                 _csv(a.tr_id_patterns), a.numeric_pattern,
                 {"d2_bva": _kw(a.d2_bva_kw), "d2_invalid": _kw(a.d2_invalid_kw),
                  "d3_timeout": _kw(a.d3_timeout_kw), "d3_invalid": _kw(a.d3_invalid_kw),
                  "d3_state": _kw(a.d3_state_kw),
                  "d6_offline": _kw(a.d6_offline_kw), "d8_lifecycle": _kw(a.d8_lifecycle_kw)},
                 _csv(a.nfr_subsections), a.out,
                 a.numeric_pattern_struct, a.numeric_pattern_units)
    out_path = Path(a.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
