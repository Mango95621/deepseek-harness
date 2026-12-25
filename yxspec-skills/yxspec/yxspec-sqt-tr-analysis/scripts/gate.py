#!/usr/bin/env python3
# strategies/coverage/gate-rc/scripts/gate.py
"""gate-rc 策略运行件 —— 覆盖率量化门控（旧 Step 5 收编，确定性 rc 语义）。

只做阈值判定与缺口清单（语义级问题清单已在 quality-diag §7）：
  ① FUNC/NFR 量化覆盖率 ≥ --coverage-min（tr-metrics quantified/testable）
  ② PRD 准则覆盖对账：gate_status.req_id_total 均有 TR prd_id（G4 无跳过，正则扫描 TR 文件）
  ③ IF cmd_id 完备性 = --completeness-min 且协议引用完整率 = 100%（基线 = 合法 cmd_id 总数）
  ④ NFR 8 子类章节齐全度 = --nfr-subsections-required
  ⑤ 五要素语义完整率 ≥ --sem-rate-min（WARN 级不阻塞，阶段状态最高 completed_with_warnings）

rc 语义：0 = 达标（或仅 WARN）；1 = 不达标（对应类别 blocked，issues 即缺口清单）。
输出协议：stdout JSON（{"ok": bool, "rc": int, "stats": {...}, "issues": [...], "warnings": [...]}），
留痕写 --out（coverage-gate.json）。自包含仅 stdlib；参数 required=True 零 DEFAULT。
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


# D2/D3 指标线（与源质量诊断表 + 三件模板 §7.1 门控阈值列逐字同源：BVA ≥10% / 异常 ≥10% /
# 超时 ≥5% / 无效值 ≥10% / 状态转换 ≥10%）。**非门控**——源未把 D2/D3 列为阻塞门控项，
# 故只产 WARN；口径一致故内联为常量（若将来各产品要差异化，再上移进 strategy.yaml config）。
D2_BVA_MIN = 0.10
D2_INVALID_MIN = 0.10
D3_TIMEOUT_MIN = 0.05
D3_INVALID_MIN = 0.10
D3_STATE_MIN = 0.10


def _read(p) -> str:
    with open(p, "r", encoding="utf-8", errors="replace") as f:
        return f.read()


def _route(tr_dir: str, category: str, func_glob: str, nfr_glob: str, if_glob: str,
           ue_glob: str = "") -> dict:
    out = {"FUNC": [], "NFR": [], "IF": []}
    if category in ("FUNC", "ALL"):
        out["FUNC"] = sorted(_posix(p) for p in glob.glob(os.path.join(tr_dir, os.path.basename(func_glob))))
    if category in ("NFR", "ALL"):
        out["NFR"] = sorted(_posix(p) for p in glob.glob(os.path.join(tr_dir, os.path.basename(nfr_glob))))
    if category in ("IF", "ALL"):
        out["IF"] = sorted(_posix(p) for p in glob.glob(os.path.join(tr_dir, os.path.basename(if_glob))))
    if category in ("UE", "ALL") and ue_glob:
        out["UE"] = sorted(_posix(p) for p in glob.glob(os.path.join(tr_dir, os.path.basename(ue_glob))))
    return out


def run(metrics_path: str, gate_status_path: str, category: str, tr_dir: str,
        func_glob: str, nfr_glob: str, if_glob: str, coverage_min: float,
        completeness_min: float, sem_rate_min: float, nfr_required: int, out: str,
        ue_glob: str = "", ue_index: str = "") -> dict:
    issues: list[str] = []
    warnings: list[str] = []
    stats: dict = {"category": category}

    metrics = {}
    if os.path.isfile(metrics_path):
        try:
            metrics = (json.loads(_read(metrics_path)) or {}).get("stats", {}).get("totals", {})
        except (OSError, ValueError):
            issues.append(f"metrics 留痕不可解析: {metrics_path}")
    else:
        issues.append(f"metrics 留痕缺失: {metrics_path}（先执行 quality-diag 的量化计数）")

    files = _route(tr_dir, category, func_glob, nfr_glob, if_glob, ue_glob)
    stats["files"] = {k: len(v) for k, v in files.items()}

    # ── ① FUNC/NFR 量化覆盖率（D1 分母 = testable − 合规豁免标签条目；worker 语义识别 + 机器资格校验）
    testable = int(metrics.get("testable", 0))
    quantified = int(metrics.get("quantified", 0))
    exempt_tagged = int(metrics.get("exempt_tagged", 0))
    exempt_invalid = int(metrics.get("exempt_invalid", 0))
    d1_denominator = testable - (exempt_tagged - exempt_invalid)
    rate = (quantified / d1_denominator) if d1_denominator else 0.0
    stats["quantify_rate"] = round(rate, 4)
    stats["d1_denominator"] = d1_denominator
    stats["exempt_tagged"] = exempt_tagged
    if category in ("FUNC", "NFR", "ALL"):
        if d1_denominator <= 0:
            issues.append("量化覆盖率: 无有效 D1 分母可计（产物缺失/全 non-testable/豁免吞没全部分母）")
        else:
            # 豁免资格逃逸 = 挂 non-quantized-by-design 标签但含数值断言形态——阻塞（防语义豁免逃逸门控）
            if exempt_invalid:
                issues.append(f"豁免资格逃逸 {exempt_invalid} 条：标签 non-quantized-by-design 与数值断言形态并存"
                              "——修正标签或补量化阈值后重跑（D1 阻塞）")
            if exempt_tagged and testable and (exempt_tagged / testable) > 0.30:
                issues.append(f"豁免占比 {exempt_tagged / testable:.0%} >30%——语义豁免超监控阈值，"
                              "经 review 核查标签理由后方可放行（D1 阻塞）")
            if rate < coverage_min:
                issues.append(f"量化覆盖率 {rate:.2%} < {coverage_min:.0%}（D1，分母=testable−合规豁免）"
                              "——对应类别阶段状态强制 blocked")

    # ── ② PRD 准则覆盖对账（G4 无跳过）
    req_total = 0
    if os.path.isfile(gate_status_path):
        try:
            req_total = int((json.loads(_read(gate_status_path)) or {})
                            .get("stats", {}).get("req_id_total", 0))
        except (OSError, ValueError):
            pass
    stats["req_id_total"] = req_total
    if req_total and category in ("FUNC", "NFR", "ALL"):
        # G4 对账只认「TR 表行的 PRD-ID 列」真实追溯——全文扫会把 NFR §3 释义/备注列
        # 提及的 REQ-F 也计入 FUNC 覆盖（口径失真：备注提及 ≠ 该准则已拆解为 TR）
        # IF 组纳入对账（2026-10-09）：三分法路由下协议帧语义准则（如 130013/130014 07H/42H）
        # 合法承载于 TR-IF 表行——IF 文件 TR 行的 PRD-ID 列同为真实拆解追溯，排除会误报缺口
        covered: set[str] = set()
        for group in ("FUNC", "NFR", "IF"):
            for f in files[group]:
                for line in _read(f).splitlines():
                    if not re.match(r"\s*\|\s*(TR-FUNC|TR-NFR|TR-IF)-[A-Z0-9]+(-[A-Z0-9]+)?-\d{3}\s*\|", line):
                        continue
                    covered.update(re.findall(r"REQ-F-\d{6}", line))
        stats["prd_ids_covered"] = len(covered)
        if len(covered) < req_total:
            issues.append(f"PRD 验收准则覆盖缺口（G4）: 上游准则 {req_total} 条，TR 追溯到 {len(covered)} 条"
                          "——列出未拆解准则并补齐后重跑")

    # ── ③ IF cmd_id 完备性 + 协议引用完整率
    if category in ("IF", "ALL"):
        total = int(metrics.get("cmd_id_total", 0))
        covered_ids = int(metrics.get("cmd_id_covered", 0))
        comp = (covered_ids / total) if total else 0.0
        stats["cmd_id_total"] = total
        stats["cmd_id_covered"] = covered_ids
        stats["completeness"] = round(comp, 4)
        if total == 0:
            warnings.append("IF 完备性基线为空（协议源缺失或 IF 类 blocked）——不判 FAIL，随警告携带")
        elif comp < completeness_min:
            issues.append(f"IF cmd_id 完备性 {comp:.2%} < 100%（基线 = 协议合法 cmd_id 总数，口径 §0.26）"
                          "——IF 类别阶段状态强制 blocked")
        if files["IF"]:
            # 「协议文档引用」是 §4 TR 表的**第 4 列（表内第 3 列）**——按列定位逐 TR 行判空/判链接，
            # 不用行尾 ^\s*\|\s*$ 形态（那会把中间列误判、把行尾合法空列误报）：
            # 行首锚 TR-IF-ID → 拆单元 → 第 4 单元 = 协议文档引用，须非空且为 markdown 链接
            for f in files["IF"]:
                text = _read(f)
                empty_refs: list[str] = []
                for line in text.splitlines():
                    mm = re.match(r"\s*\|\s*(TR-IF-[A-Z0-9]+-\d{3})\s*\|", line)
                    if not mm:
                        continue
                    cells = line.split("|")
                    if len(cells) < 12:
                        continue
                    ref = cells[4].strip()
                    if not ref or ref.startswith("<!--") or "](" not in ref:
                        empty_refs.append(mm.group(1))
                if empty_refs:
                    issues.append(f"{os.path.basename(f)}: 协议文档引用缺失/非链接 {len(empty_refs)} 条"
                                  f"（{', '.join(empty_refs[:5])}{'…' if len(empty_refs) > 5 else ''}）"
                                  "——引用完整率须 100%")

    # ── ④ NFR 8 子类齐全度
    if category in ("NFR", "ALL"):
        present = int(metrics.get("nfr_subsections_present", 0))
        stats["nfr_subsections_present"] = present
        if files["NFR"] and present < nfr_required:
            issues.append(f"NFR 8 子类章节齐全度 {present}/{nfr_required}（§0.2 清单，OTHER 兜底保留）"
                          "——补齐缺失子类节后重跑")

    # ── ④b UE 屏覆盖门（§0.28⑦；源 = tr_ue_index.json，阈值 = 100%）
    if category in ("UE", "ALL"):
        ue_idx = {}
        if ue_index and os.path.isfile(ue_index):
            try:
                ue_idx = json.load(open(ue_index, encoding="utf-8"))
            except (OSError, ValueError):
                issues.append(f"UE 索引不可解析: {ue_index}")
        elif ue_index:
            issues.append(f"UE 索引缺失: {ue_index}（先执行 UE 分支机器生成）")
        if ue_idx:
            entries = [e for e in (ue_idx.get("entries") or []) if isinstance(e, dict)]
            # 生成器口径（§0.28④）：屏覆盖 = ready 条目覆盖的屏集 / 全部条目的屏集
            # （blocked 屏不产 TC 但仍在索引中 → 分母含 blocked，ready 不足即覆盖缺口）
            all_screens = {e.get("screen") or e.get("屏") or e.get("ue_id") for e in entries}
            all_screens.discard(None)
            ready_screens = {e.get("screen") or e.get("屏") or e.get("ue_id")
                             for e in entries if (e.get("status") or e.get("状态")) == "ready"}
            ready_screens.discard(None)
            stats["ue_screens_covered"] = len(ready_screens)
            stats["ue_screens_total"] = len(all_screens)
            if all_screens and ready_screens < all_screens:
                issues.append(f"UE 屏覆盖 {len(ready_screens)}/{len(all_screens)} < 100%（§0.28⑦，"
                              "源 = tr_ue_index.json）——blocked 屏销账后重跑生成器")
            elif not all_screens:
                warnings.append("UE 索引 entries 为空——屏覆盖不可判，阈值判定降级 WARN")

    # ── ⑤ 五要素语义完整率（WARN 级；逐文件扫，取本轮路由类别内的最小登记值）
    sem_rate = 0.0
    sem_probed = False
    for f in files["FUNC"] + files["NFR"] + files["IF"]:
        mm = re.search(r"语义完整率[^\d]{0,40}(\d+(?:\.\d+)?)\s*%", _read(f))
        if mm:
            sem_probed = True
            val = float(mm.group(1)) / 100.0
            sem_rate = val if sem_rate == 0.0 else min(sem_rate, val)
    stats["sem_rate"] = round(sem_rate, 4)
    if not sem_probed:
        warnings.append("五要素语义完整率未在产物 §7 登记（D1 子项 / CHK-SQTR-021）——"
                        "请由 quality-diag 的 diag 语义半按自检 checklist 逐条识别后回填")
    elif sem_rate < sem_rate_min:
        warnings.append(f"五要素语义完整率 {sem_rate:.2%} < {sem_rate_min:.0%}（D1 子项 / CHK-SQTR-021，WARN 级）"
                        "——阶段状态最高 completed_with_warnings")

    # ── ⑥ D2/D3 占比指标（源质量诊断表列出的指标线：BVA ≥10% / 异常 ≥10% / 超时 ≥5% / 状态转换 ≥10%）。
    # 源未把 D2/D3 列为门控项（FUNC 五维中 D2/D3 是"分析维度"），故此处**只报 WARN 不阻塞**；
    # 结构性不适用子项由 quality-diag 的 diag 语义半标 N/A 并写理由，脚本不做适用性推断。
    if metrics:
        testable_n = int(metrics.get("testable", 0))
        if testable_n and category in ("FUNC", "NFR", "ALL"):
            indicators = (
                ("D2 BVA TR 占比", "d2_bva", D2_BVA_MIN),
                ("D2 异常/无效值 TR 占比", "d2_invalid", D2_INVALID_MIN),
                ("D3 超时/重试 TR 占比", "d3_timeout", D3_TIMEOUT_MIN),
                ("D3 无效值输入 TR 占比", "d3_invalid", D3_INVALID_MIN),
                ("D3 状态转换 TR 占比", "d3_state", D3_STATE_MIN),
            )
            stats["d2_d3_indicators"] = {}
            for label, key, floor in indicators:
                got = int(metrics.get(key, 0))
                ratio = round(got / testable_n, 4)
                stats["d2_d3_indicators"][key] = ratio
                if ratio < floor:
                    warnings.append(f"{label} {ratio:.2%} < {floor:.0%}（§0.19 质量诊断指标线，WARN 级不阻塞）"
                                    "——补齐对应维度 TR 或由语义半标 N/A(结构性不适用) 并写理由")

    rc = 1 if issues else 0
    result = {"ok": rc == 0, "rc": rc, "stats": stats, "issues": issues, "warnings": warnings,
              "thresholds": {"coverage_min": coverage_min, "completeness_min": completeness_min,
                             "sem_rate_min": sem_rate_min, "nfr_required": nfr_required},
              "checked_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S")}
    out_path = Path(out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return rc


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="sqt-tr-analysis coverage-gate")
    p.add_argument("--metrics", required=True, help="tr-metrics 计数留痕 JSON")
    p.add_argument("--gate-status", required=True, help="gate-check 判定留痕 JSON（PRD 准则计数）")
    p.add_argument("--category", required=True, choices=["FUNC", "NFR", "IF", "UE", "ALL"])
    p.add_argument("--tr-dir", required=True, help="SQT-TR 产物目录")
    p.add_argument("--func-glob", required=True)
    p.add_argument("--nfr-glob", required=True)
    p.add_argument("--if-glob", required=True)
    p.add_argument("--ue-glob", default="", help="SQT-TR UE 分册 glob（category 含 UE 时必传）")
    p.add_argument("--ue-index", default="", help="tr_ue_index.json（§0.28⑦ 屏覆盖门数据源）")
    p.add_argument("--coverage-min", required=True, type=float, help="量化覆盖率门控下限（§0.19 D1）")
    p.add_argument("--completeness-min", required=True, type=float, help="IF cmd_id 完备性门控（=1.0 阻塞）")
    p.add_argument("--sem-rate-min", required=True, type=float, help="五要素语义完整率 WARN 阈值")
    p.add_argument("--nfr-subsections-required", required=True, type=int, help="NFR 8 子类齐全度要求")
    p.add_argument("--out", required=True, help="门控留痕 JSON 输出路径（coverage-gate.json）")
    p.add_argument("--json", action="store_true")
    return p


def main(argv=None) -> int:
    a = build_parser().parse_args(argv)
    return run(a.metrics, a.gate_status, a.category, a.tr_dir, a.func_glob, a.nfr_glob,
               a.if_glob, a.coverage_min, a.completeness_min, a.sem_rate_min,
               a.nfr_subsections_required, a.out, ue_glob=a.ue_glob, ue_index=a.ue_index)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
