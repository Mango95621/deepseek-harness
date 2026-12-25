#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""json2md 策略（provides: tc_review_reports / render_report_log）—— TC 结果 JSON → Markdown 机械渲染。

迁移自 skills/common/tc-review/render_tc.py（结构逐字保留：溯源块 / 检查清单表 / 10 维表 / 质量结论 / 汇总），
按新架构补齐：argparse 路径参数、权重列（源阶段 7 模板列结构，权重取 dimensions.json 机读单源）、
跨文件总汇总（源阶段 9）、处理完校验（源质量守则 12，rc 语义）、留痕写入。

渲染**不回算**：score / conclusion / test_value / risk_flags 一律按结果 JSON 原样带出。

rc 语义：0=全部渲染且自校验通过；2=自校验失败（缺结果文件 / 计数不符 / 汇总表不唯一 / 10 维不齐）；
         1=入参缺失（目录/维度文件不存在）。
自包含仅 stdlib；路径参数 required=True；UTF-8 输出；--json 吐计数（metrics 台账数据源）。
"""
from __future__ import annotations

import argparse
import json
import sys
from collections import Counter
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")

CHK = {"ref": "1 引用存在性", "domain": "2 值域合法", "pre": "3 前置完整",
       "reverse": "4 反向覆盖", "iface": "4' 接口完整(IF)", "dut": "5 DUT锚定",
       "value": "6 数值口径", "self": "7 注入-断言自洽", "tr": "8 TR 对照"}
_NORM = {"pass": "✅", "✅": "✅", "check": "⚠️", "⚠️": "⚠️", "fail": "❌", "❌": "❌",
         "n/a": "—", "N/A": "—", "不适用": "—", "na": "—"}


def load_dimensions(path: Path) -> dict:
    data = json.loads(path.read_text(encoding="utf-8"))
    dims = {str(d["id"]): d for d in data.get("dims", [])}
    return {"dims": dims, "order": sorted(dims, key=int),
            "grade_scores": data.get("grade_scores", {}),
            "conclusion_order": data.get("conclusion_order", [])}


def render_tc_block(tc: dict, dims: dict, order: list[str]) -> str:
    L: list[str] = []
    L.append(f"### {tc.get('tc_id', 'TC-?')}\n")
    tr = tc.get("trace")
    if tr:
        L.append("**原始溯源审查：**")
        L.append(f"**匹配来源**：{tr.get('source', '-')}")
        L.append(f"**原始文档片段**：> {tr.get('location', '-')}：`{tr.get('quote', '-')}`")
        L.append(f"**判定**：{tr.get('verdict', '-')}")
        L.append(f"**说明**：{tr.get('note', '-')}\n")
    L.append("**强制检查清单：**\n")
    L.append("| 检查项 | 结果 |")
    L.append("|---|---|")
    chk = tc.get("checklist", {}) or {}
    for k, n in CHK.items():
        L.append(f"| {n} | {_NORM.get(chk.get(k, 'n/a'), '?')} |")
    applicable = sum(1 for k in CHK if chk.get(k, "n/a") not in ("n/a", "N/A", "不适用", "na"))
    npass = sum(1 for k in CHK if chk.get(k, "n/a") in ("pass", "✅"))
    L.append(f"**检查结论**：{npass}/{applicable} 通过\n")
    L.append("**多维度合理性评判（10 维 + 量化评分）：**\n")
    L.append("| # | 维度 | 等级 | 维度得分 | 依据 | risk_flag |")
    L.append("|---|---|---|---|---|---|")
    for k in order:
        d = (tc.get("dims") or {}).get(k, {}) or {}
        L.append(f"| {k} | {dims[k]['name']} | {d.get('grade', '-')} | {d.get('score', '-')} | "
                 f"{d.get('evidence', '-')} | {d.get('flag') or '-'} |")
    score = tc.get("score", 0)
    L.append(f"\n**用例总评分** = {float(score):.2f} / 100")
    L.append(f"**质量结论**：{tc.get('conclusion', '-')}")
    flags = tc.get("risk_flags") or []
    L.append(f"**测试价值**：{tc.get('test_value', '-')} | **risk_flags**：{', '.join(flags) if flags else '-'}")
    if tc.get("issues"):
        L.append("**问题/缺口**：")
        for i in tc["issues"]:
            L.append(f"- {i.get('type', '')}：{i.get('evidence', '')} → {i.get('fix', '')}")
    return "\n".join(L) + "\n"


def aggregate(tcs: list[dict], dims: dict, order: list[str]) -> str:
    n = len(tcs)
    dim_sum = {k: 0.0 for k in order}
    for tc in tcs:
        for k in order:
            dim_sum[k] += float(((tc.get("dims") or {}).get(k) or {}).get("score", 0) or 0)
    total = sum(float(tc.get("score", 0) or 0) for tc in tcs) / n if n else 0.0
    dist = Counter(tc.get("conclusion", "-") for tc in tcs)
    L = [f"# 核定清单汇总（本文件 {n} 条 TC）\n",
         "| # | 维度 | 权重 wᵢ | 平均分 | 满分 |", "|---|---|---|---|---|"]
    for k in order:
        L.append(f"| {k} | {dims[k]['name']} | {dims[k]['weight']:.4f} | "
                 f"{dim_sum[k] / n:.1f} | 100 |")
    L.append(f"| 合计 | 总平均分 | 1.0000 | **{total:.2f}** | 100 |\n")
    L.append("**质量结论分布**：" + " · ".join(f"{c} {x}条" for c, x in dist.items()))
    return "\n".join(L) + "\n"


def dim_avg_mean(tcs: list[dict], order: list[str]) -> float:
    """该文件 10 维平均分的均值（供跨文件总汇总行内「平均分」）。"""
    if not tcs:
        return 0.0
    per_dim = [sum(float(((tc.get("dims") or {}).get(k) or {}).get("score", 0) or 0)
                   for tc in tcs) / len(tcs) for k in order]
    return sum(per_dim) / len(per_dim)


def rollup(rows: list[dict]) -> str:
    total_n = sum(r["tc_count"] for r in rows)
    order = rows[0]["conclusion_order"] if rows else []
    L = [f"# 全部用例质量评分总汇总（共 {len(rows)} 个文件，{total_n} 条 TC）\n",
         "| 文件 | TC 数 | 平均分 | 总平均分 | " + " | ".join(order) + " |",
         "|---|---|---|---|" + "---|" * len(order)]
    for r in rows:
        counts = " | ".join(str(r["dist"].get(c, 0)) for c in order)
        L.append(f"| {r['source_rel']} | {r['tc_count']} | {r['dim_avg_mean']:.1f} | "
                 f"{r['score_mean']:.2f} | {counts} |")
    g_score = (sum(r["score_mean"] * r["tc_count"] for r in rows) / total_n) if total_n else 0.0
    g_dim = (sum(r["dim_avg_mean"] for r in rows) / len(rows)) if rows else 0.0
    g_counts = " | ".join(str(sum(r["dist"].get(c, 0) for r in rows)) for c in order)
    L.append(f"| 合计 | {total_n} | {g_dim:.1f} | **{g_score:.2f}** | {g_counts} |")
    return "\n".join(L) + "\n"


def load_index(blocks_dir: Path) -> list[dict]:
    idx = blocks_dir / "index.json"
    if idx.exists():
        data = json.loads(idx.read_text(encoding="utf-8"))
        return data.get("files", [])
    out = []
    for p in sorted(blocks_dir.rglob("*_blocks.json")):
        rel = p.relative_to(blocks_dir).as_posix()
        out.append({"source_rel": rel[:-len("_blocks.json")] + ".md",
                    "blocks_file": p.as_posix()})
    return out


def render_all(blocks_dir: Path, results_dir: Path, out_dir: Path, dims: dict,
               rollup_name: str, rollup_min_files: int, self_check: bool) -> dict:
    order = dims["order"]
    files = load_index(blocks_dir)
    errors: list[str] = []
    written: list[dict] = []
    rows: list[dict] = []
    for entry in files:
        blocks_file = Path(entry["blocks_file"])
        source_rel = entry["source_rel"]
        rel_dir = str(Path(source_rel).parent)
        stem = Path(source_rel).stem
        if not blocks_file.exists():
            errors.append(f"块索引缺失: {blocks_file.as_posix()}")
            continue
        payload = json.loads(blocks_file.read_text(encoding="utf-8"))
        expect = int(payload.get("tc_count", len(payload.get("blocks", []))))
        res_file = results_dir / ("" if rel_dir == "." else rel_dir) / (stem + ".json")
        if not res_file.exists():
            errors.append(f"结果文件缺失: {res_file.as_posix()}（该文件 {expect} 条 TC 未判）")
            continue
        tcs = json.loads(res_file.read_text(encoding="utf-8"))
        if isinstance(tcs, dict):
            tcs = tcs.get("results", [])
        if len(tcs) != expect:
            errors.append(f"计数不符: {res_file.as_posix()} 有 {len(tcs)} 条 TC，块索引期望 {expect}")
        for tc in tcs:
            missing = [k for k in order if not ((tc.get("dims") or {}).get(k))]
            if missing:
                errors.append(f"{tc.get('tc_id', '?')}: 10 维不齐（缺 {missing}）")
        body = "\n".join(render_tc_block(tc, dims["dims"], order) for tc in tcs)
        text = body + "\n" + aggregate(tcs, dims["dims"], order)
        if self_check:
            n_trace = text.count("**原始溯源审查：**")
            n_agg = text.count("# 核定清单汇总（本文件 ")
            if n_trace != len(tcs):
                errors.append(f"{res_file.as_posix()}: 溯源审查块 {n_trace} 个 ≠ TC {len(tcs)} 条")
            if n_agg != 1:
                errors.append(f"{res_file.as_posix()}: 汇总多维评分表 {n_agg} 张 ≠ 1 张")
        dst = out_dir / ("" if rel_dir == "." else rel_dir) / (stem + "_rendered.md")
        dst.parent.mkdir(parents=True, exist_ok=True)
        dst.write_text(text, encoding="utf-8")
        written.append({"source_rel": source_rel, "rendered": dst.as_posix(),
                        "results": res_file.as_posix(), "tc_count": len(tcs)})
        rows.append({"source_rel": source_rel, "tc_count": len(tcs),
                     "dim_avg_mean": dim_avg_mean(tcs, order),
                     "score_mean": (sum(float(t.get("score", 0) or 0) for t in tcs) / len(tcs)) if tcs else 0.0,
                     "dist": dict(Counter(t.get("conclusion", "-") for t in tcs)),
                     "conclusion_order": dims["conclusion_order"]})
    rollup_file = ""
    if len(rows) >= max(2, rollup_min_files):
        p = out_dir / rollup_name
        p.write_text(rollup(rows), encoding="utf-8")
        rollup_file = p.as_posix()
    return {"file_count": len(files), "rendered_count": len(written),
            "tc_count": sum(w["tc_count"] for w in written), "files": written,
            "rollup": rollup_file, "mismatch_count": len(errors), "errors": errors}


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="tc-review-render")
    p.add_argument("--blocks-dir", required=True, help="块索引目录（index.json + <stem>_blocks.json）")
    p.add_argument("--results-dir", required=True, help="逐条判定结果目录（<stem>.json）")
    p.add_argument("--out-dir", required=True, help="渲染产物目录（<stem>_rendered.md [+ 总汇总]）")
    p.add_argument("--dimensions", required=True, help="维度/权重/G→分/结论带机读单源 JSON")
    p.add_argument("--rollup-name", default="tc-review-summary.md", help="跨文件总汇总文件名")
    p.add_argument("--rollup-min-files", type=int, default=2, help="少于本值不生成总汇总")
    p.add_argument("--self-check", type=int, default=1, help="1=渲染后按守则 12 自校验（rc=2 停步）")
    p.add_argument("--log-file", default="", help="留痕 JSON（render 段；checklist 策略 merge 其段）")
    p.add_argument("--json", action="store_true")
    return p


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    blocks_dir, results_dir, out_dir = Path(args.blocks_dir), Path(args.results_dir), Path(args.out_dir)
    dim_p = Path(args.dimensions)
    if not blocks_dir.is_dir():
        print(json.dumps({"ok": False, "error": f"blocks_dir not found: {args.blocks_dir}"}, ensure_ascii=False))
        return 1
    if not results_dir.is_dir():
        print(json.dumps({"ok": False, "error": f"results_dir not found: {args.results_dir}"}, ensure_ascii=False))
        return 1
    if not dim_p.exists():
        print(json.dumps({"ok": False, "error": f"dimensions not found: {args.dimensions}"}, ensure_ascii=False))
        return 1
    dims = load_dimensions(dim_p)
    out_dir.mkdir(parents=True, exist_ok=True)
    res = render_all(blocks_dir, results_dir, out_dir, dims, args.rollup_name,
                     args.rollup_min_files, bool(args.self_check))
    if args.log_file:
        log_p = Path(args.log_file)
        log_p.parent.mkdir(parents=True, exist_ok=True)
        try:
            log = json.loads(log_p.read_text(encoding="utf-8")) if log_p.exists() else {}
        except (ValueError, OSError):
            log = {}
        log["render"] = {"file_count": res["file_count"], "rendered_count": res["rendered_count"],
                         "tc_count": res["tc_count"], "rollup": res["rollup"],
                         "mismatch_count": res["mismatch_count"], "errors": res["errors"],
                         "files": res["files"]}
        log_p.write_text(json.dumps(log, ensure_ascii=False, indent=2), encoding="utf-8")
    payload = {"ok": res["mismatch_count"] == 0, "out_dir": out_dir.as_posix(),
               "file_count": res["file_count"], "rendered_count": res["rendered_count"],
               "tc_count": res["tc_count"], "rollup": res["rollup"],
               "mismatch_count": res["mismatch_count"]}
    if res["errors"]:
        payload["errors"] = res["errors"][:20]
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return 2 if res["mismatch_count"] else 0


if __name__ == "__main__":
    sys.exit(main())
