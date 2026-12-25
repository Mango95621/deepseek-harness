#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""brief-gen 前置校验 + PRD 功能域贪心分批（旧 scan_sys.py gate/binding-check stdlib 逻辑迁移）。

检查项（确定性，机械判定；与 sys-arch 共用的 gate/binding-check，主会话统一归位 core/scripts/ops）：
  1. spec_id 读取：project/config/yxspec.json 的 spec_id；缺失按 unknown 继续（旧 scan_sys 行为原样保留，
     后续 PRD 检查处失败）
  2. PRD 存在性：project/specs/prd/prd-{spec_id}.md；缺失时 glob prd-*.md 取首个非 .bak 兜底（旧脚本行为）
  3. CLQ 矩阵：glob project/inputs/clarify/clq_sys/clq-sys-matrix-*.md；「矩阵存在 → 必须 0 blocking」
     （blocking 计数读 clq_sys 侧 clq_index.json，缺失视作 0）；矩阵不存在 → 仅统计 not_found，不阻塞
  4. binding 存在性：缺失 → issue 警告（advisory，非阻塞）
  5. binding 时效：parsed/sys/index.yaml mtime 晚于 binding → 过期 WARN（advisory，非阻塞；
     旧 binding-check rc=1 本身不触发停止）
  6. review 产物：glob review_dir 下四种规范命名（review-sys_elicitation-* /
     review-prd_analysis-* / review-prd-analysis-* / review-report-prd-*，剔 .bak），
     仅统计 review_found / review_files，不阻塞（旧 ISS-012：审查产物与目标规格同目录、
     stage token 用下划线并兼容历史连字符命名——单 glob 会恒不命中致门控统计失真）

阻塞项 = ①PRD 缺失 ②clq_sys 矩阵存在且有 blocking 未关闭（旧 gate rc=1 等价语义）；
advisory 项（binding 缺失/过期、review/clq 统计）只进 issues 不改 rc。

分批（briefing pack 构造）：
  - 按 PRD 功能分类贪心分批：REQ-F-XXnnnn 前缀域聚类为主（REQ-F 前缀即 FC 域编号，
    与 §3.2 小节/A.1 统计一致），FC-XX 锚点位置法为兜底（前缀退化时）；每 batch 1~3 个分类，
    批内条目数 max/min 比 ≤ 1.3（超限拆批）。
  - 分批完整性机械断言（旧 SI-16）：各批 FC 去重并集 == PRD §3.1 功能清单分类全集，
    且无分类落两批；不满足 → rc=2 停步重新分片（禁止带病派发）。
  - 产物 sys-briefing.yaml：frontmatter（spec_id/batch_total/generated_at）+ batches[]（batch_id/
    assigned_categories/prd_file/binding_file 四参数 + entry_count）。

输出协议：stdout JSON（{"ok", "stats", "issues", "batches"}）；
退出码 0 = PASS / 1 = FAIL（PRD 缺失 / blocking CLQ，停步）/ 2 = 分批完整性断言失败（停步重分片）。
幂等：sys-briefing.yaml 已存在且 spec_id 一致 → 摘要复述后直接跳过（rc=0）。
"""
from __future__ import annotations

import argparse
import glob
import json
import yaml
import os
import re
import sys
from datetime import datetime

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

CLOSED_STATUSES = ("answered", "closed", "resolved", "dismissed")
FC_RE = re.compile(r"\bFC-(\d{2})\b")
FC_ID_RE = re.compile(r"\bFC-\d{2}\b")
# PRD §3.1 功能清单段（章节号权威源 = 最终 PRD 实文；`prd-merged.md` 的章节号不作派发依据）
SEC31_RE = re.compile(r"(?ms)^##\s*3\.1\b.*?(?=^##\s|\Z)")
REQ_F_RE = re.compile(r"\bREQ-F-([0-9A-Za-z]+?)(?=\b|[^0-9A-Za-z]|$)")
REQ_F_DOMAIN_RE = re.compile(r"^REQ-F-(\d{2})")
# NFR 五类（P/H/M/T/R）——与 FC 功能域并列进批次方案：G2 门要求各类覆盖（任一类别 = 0% → RED），
# 只聚类 REQ-F 会让 NFR 永不进 batch（4a coverage.by_class 全 0 → 4d 判 RED）。
NFR_CLASSES = ("P", "H", "M", "T", "R")
# 仅收标准条目 ID（数字后缀 ≥4 位）：排除 PRD 正文里的前缀/模板占位（如 source_prefixes 的
# "REQ-H-01"/"REQ-H-02"/"REQ-H-01xxx"）——它们不是条目，进 batch 会让 worker 分解不存在的 ID。
REQ_NFR_RE = re.compile(r"\bREQ-([PHMTR])-(\d{4,})\b")


def load_spec_id(config_file: str) -> str:
    try:
        with open(config_file, "r", encoding="utf-8") as f:
            return str(json.load(f).get("spec_id", "unknown"))
    except (FileNotFoundError, json.JSONDecodeError, KeyError, OSError):
        return "unknown"


def find_prd(prd_dir: str, spec_id: str) -> str:
    exact = os.path.join(prd_dir, f"prd-{spec_id}.md")
    if os.path.exists(exact):
        return exact
    candidates = [p for p in glob.glob(os.path.join(prd_dir, "prd-*.md")) if ".bak" not in p]
    return candidates[0] if candidates else ""


def clq_blocking(clq_root: str, stats: dict, issues: list) -> int:
    """clq_sys 矩阵存在性 + blocking 未关闭计数（索引缺席视作 0 blocking）。"""
    matrices = glob.glob(os.path.join(clq_root, "clq_sys", "clq-sys-matrix-*.md"))
    stats["clq_matrix"] = "found" if matrices else "not_found"
    if not matrices:
        return 0
    index_files = glob.glob(os.path.join(clq_root, "**", "clq_index.json"), recursive=True)
    if not index_files:
        return 0
    try:
        with open(index_files[0], "r", encoding="utf-8") as f:
            items = yaml.safe_load(f).get("items", [])
    except (json.JSONDecodeError, OSError) as e:
        # 索引解析失败不阻塞（可能是格式问题），仅记录警告（anchor-plan 先例同语义）
        issues.append(f"CLQ 索引解析异常（警告，不阻塞）: {e}")
        return 0
    stats["clq_blocking_total"] = sum(1 for it in items if it.get("severity") == "blocking")
    return sum(1 for it in items
               if it.get("severity") == "blocking"
               and it.get("status") not in CLOSED_STATUSES)


def parse_prd_entries(prd_file: str, stats: dict) -> tuple[dict, dict, list[str]]:
    """读 PRD：统计条目数/功能分类 + FC→entries 映射（REQ-F 前缀域聚类优先，位置法兜底）
    + NFR 五类（P/H/M/T/R）→ NFR-{CLASS} 映射（G2 各类覆盖必需，与 FC 分组并列随批交付）
    + FC 分类 ID 全集（§3.1 功能清单优先，SI-16 分批完整性断言的基准）。"""
    with open(prd_file, "r", encoding="utf-8") as f:
        text = f.read()
    req_ids = re.findall(r"\bREQ-[FPMHTR]-[0-9A-Za-z]+(?:-[0-9A-Za-z]+)*\b", text)
    stats["req_entry_count"] = len(req_ids)
    f_entries: list[str] = []
    for m in re.finditer(r"\b(REQ-F-[0-9A-Za-z]+(?:-[0-9A-Za-z]+)*)\b", text):
        rid = m.group(1)
        if rid not in f_entries:
            f_entries.append(rid)
    stats["f_entry_count"] = len(f_entries)
    fc_hits = FC_RE.findall(text)
    fcs = sorted(set(fc_hits))
    stats["category_count"] = len(fcs)
    # FC 分类 ID 全集：§3.1 功能清单段优先（旧 SI-16 断言口径）；§3.1 缺席时回退全篇 FC-XX 与
    # REQ-F-XX 域前缀的并集（无 §3.1 的 PRD 也应能机械判完整性）
    sec31_ids = sorted(set(FC_ID_RE.findall(SEC31_RE.search(text).group(0)))) \
        if SEC31_RE.search(text) else []
    stats["fc_ids_source"] = "prd-3.1" if sec31_ids else "fallback-fc-and-req-domain"
    fc_ids = sorted(set(sec31_ids) | {f"FC-{m.group(1)}" for m in
                                      (REQ_F_DOMAIN_RE.match(r) for r in f_entries) if m})
    stats["fc_ids"] = fc_ids
    groups = _group_by_req_domain(f_entries)
    # 前缀域聚类退化（全部无 2 位域前缀 / 全落同域）时回退 FC 锚点位置法；仍退化则按分类数均分
    if len(groups) < 2 and len(f_entries) > 1:
        if fcs:
            segs = [(int(m.group(1)), m.start()) for m in FC_RE.finditer(text)]
            segs.sort(key=lambda x: x[1])
            groups = {}
            for rid in f_entries:
                pos = text.find(rid)
                fc_num = segs[0][0]
                for fc, spos in segs:
                    if spos <= pos:
                        fc_num = fc
                    else:
                        break
                groups.setdefault(f"FC-{fc_num:02d}", []).append(rid)
        if len(groups) < 2:
            groups = _even_split(f_entries, fcs or [f"{i:02d}" for i in range(1, min(6, max(1, len(f_entries))) + 1)])
    nfr_groups = _group_nfr(text)
    stats["nfr_entry_count"] = sum(len(v) for v in nfr_groups.values())
    stats["nfr_category_count"] = len(nfr_groups)
    stats["nfr_counts"] = {k: len(v) for k, v in nfr_groups.items()}
    return groups, nfr_groups, fc_ids


def _group_nfr(text: str) -> dict[str, list[str]]:
    """REQ-{P|H|M|T|R}-xxxx → NFR-{CLASS} 聚类（保序去重；无该类的项目返回空）。"""
    groups: dict[str, list[str]] = {}
    for m in REQ_NFR_RE.finditer(text):
        cls, rid = m.group(1), m.group(0)
        bucket = groups.setdefault(f"NFR-{cls}", [])
        if rid not in bucket:
            bucket.append(rid)
    return {k: groups[k] for k in (f"NFR-{c}" for c in NFR_CLASSES) if k in groups}


def _group_by_req_domain(entries: list[str]) -> dict[str, list[str]]:
    """REQ-F-XXnnnn → FC-XX 功能域聚类（REQ-F 前缀即 FC 域编号，与 PRD §3.2 小节/A.1 统计一致）。"""
    groups: dict[str, list[str]] = {}
    for rid in entries:
        m = REQ_F_DOMAIN_RE.match(rid)
        if m:
            groups.setdefault(f"FC-{m.group(1)}", []).append(rid)
    return groups


def _even_split(entries: list[str], fcs: list[str]) -> dict:
    """FC 锚点不可靠时按分类数均分条目（保序），保证 max/min 比 ≤1.3 的可分性起点。"""
    groups: dict[str, list[str]] = {}
    n = len(fcs) or 1
    for i, rid in enumerate(entries):
        groups.setdefault(f"FC-{fcs[i % n]}", []).append(rid)
    return groups


def greedy_batches(groups: dict, categories_max: int, ratio_max: float) -> list[dict]:
    """功能分类贪心装批：先大后小装入当前批，条目数比超限或分类数达上限即封批。"""
    items = sorted(((k, v) for k, v in groups.items() if v),
                   key=lambda kv: len(kv[1]), reverse=True)
    batches: list[dict] = []
    cur: list[tuple[str, list[str]]] = []
    cur_total = 0

    def close_batch():
        nonlocal cur, cur_total
        if not cur:
            return
        batches.append({
            "batch_id": len(batches) + 1,
            "assigned_categories": [k for k, _ in cur],
            "entry_ids": [rid for _, v in cur for rid in v],
            "entry_count": cur_total,
        })
        cur, cur_total = [], 0

    for k, v in items:
        place = None
        if cur and len(cur) < categories_max:
            new_min = min([cur_total, len(v)] + [len(x) for _, x in cur])
            new_max = max([cur_total, len(v)] + [len(x) for _, x in cur])
            if cur_total == 0 or (new_max / max(1, new_min)) <= ratio_max:
                place = cur
        if place is None:
            close_batch()
            cur = [(k, v)]
            cur_total = len(v)
        else:
            place.append((k, v))
            cur_total += len(v)
    close_batch()
    return batches


def assert_batch_integrity(batches: list[dict], fc_ids: list[str]) -> tuple[bool, list[str], dict]:
    """分批完整性机械断言（旧 SI-16，进入 worker 派发前强制）：
    (a) 各批 assigned_categories 的 FC-XX 去重并集 == PRD 分类全集；(b) 任一 FC 不同时落两批。
    不满足 → 停步重新分片（旧实测：13 批漏 FC-05，Phase 1 全部完成后 4a 合并才暴露，被迫补批 + 就地重排）。
    """
    assigned: list[str] = []
    per_batch: dict[str, list[int]] = {}
    for b in batches:
        for cat in b.get("assigned_categories", []):
            if FC_ID_RE.fullmatch(cat):
                assigned.append(cat)
                per_batch.setdefault(cat, []).append(b["batch_id"])
    union = set(assigned)
    need = set(fc_ids)
    missing = sorted(need - union)
    overlap = {c: sorted(set(ids)) for c, ids in per_batch.items() if len(set(ids)) > 1}
    issues = []
    if missing:
        issues.append("分批缺分类: %s" % missing)
    if overlap:
        issues.append("分类重复落入两批: %s" % overlap)
    return (not issues), issues, {
        "fc_need": sorted(need), "fc_assigned": sorted(union),
        "fc_missing": missing, "fc_overlap": overlap,
    }


def main() -> int:
    ap = argparse.ArgumentParser(description="sys-analysis brief-gen 前置校验 + 功能域分批（旧 scan_sys gate）")
    ap.add_argument("--spec-config", required=True, help="yxspec.json 路径（spec_id 来源）")
    ap.add_argument("--prd-dir", required=True, help="PRD 目录（prd-{spec_id}.md）")
    ap.add_argument("--clq-root", required=True, help="clarify 产物根（clq_sys/ 探测）")
    ap.add_argument("--binding-file", required=True, help="sys-baseline-binding.md 路径（advisory）")
    ap.add_argument("--parsed-index", required=True, help="parsed/sys/index.yaml（binding 时效对比基准）")
    ap.add_argument("--review-dir", required=True, help="上游审查产物探测目录（仅统计）")
    ap.add_argument("--out", required=True, help="sys-briefing.yaml 输出路径")
    ap.add_argument("--categories-max", required=True, type=int, help="每 batch 最多分类数")
    ap.add_argument("--ratio-max", required=True, type=float, help="批内条目数 max/min 比上限")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args()

    stats: dict = {}
    issues: list[str] = []

    spec_id = load_spec_id(args.spec_config)
    stats["spec_id"] = spec_id

    prd_file = find_prd(args.prd_dir, spec_id)
    if not prd_file:
        issues.append("prd-{spec_id}.md 不存在，请先执行 yxspec-prd-analysis（SYS.1 PRD 生成）")
        result = {"ok": False, "stats": stats, "issues": issues, "batches": []}
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 1
    stats["prd_file"] = os.path.basename(prd_file)

    blocking = clq_blocking(args.clq_root, stats, issues)
    if blocking:
        issues.append(f"存在 {blocking} 条 blocking CLQ 未关闭（clq_sys），请先走需求澄清")

    if os.path.exists(args.binding_file):
        stats["binding"] = "ok"
        if os.path.exists(args.parsed_index) and \
                os.path.getmtime(args.parsed_index) > os.path.getmtime(args.binding_file):
            stats["binding_stale"] = True
            issues.append("parsed/sys/index.yaml 比 sys-baseline-binding.md 更新，binding 可能过期"
                          "（advisory WARN，不阻塞；建议重执行澄清 GEN-BINDING）")
    else:
        stats["binding"] = "missing"
        issues.append("sys-baseline-binding.md 不存在，建议执行系统澄清 GEN-BINDING（advisory，不阻塞）")

    review_files = []
    for _pat in ("review-sys_elicitation-*.md",
                 "review-prd_analysis-*.md",
                 "review-prd-analysis-*.md",
                 "review-report-prd-*.md"):
        review_files += [f for f in glob.glob(os.path.join(args.review_dir, _pat))
                         if ".bak" not in f]
    stats["review_found"] = len(review_files) > 0
    stats["review_files"] = sorted(os.path.basename(f) for f in review_files)

    ok = not any("blocking CLQ" in i for i in issues)
    if not ok:
        result = {"ok": False, "stats": stats, "issues": issues, "batches": []}
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 1

    out_path = os.path.abspath(args.out)
    if os.path.exists(out_path):
        try:
            with open(out_path, "r", encoding="utf-8") as f:
                head = f.read(4096)
            if f"spec_id: {spec_id}" in head or f'spec_id: "{spec_id}"' in head:
                stats["briefing"] = "existing（幂等跳过）"
                result = {"ok": True, "stats": stats, "issues": issues, "batches": []}
                print(json.dumps(result, ensure_ascii=False, indent=2))
                return 0
        except OSError:
            pass

    groups, nfr_groups, fc_ids = parse_prd_entries(prd_file, stats)
    batches = greedy_batches(groups, args.categories_max, args.ratio_max)
    # NFR 五类独立装批（不与 FC 域混批），续编于 FC 批次之后——F 先 NFR 后与 finalizer 排序口径一致
    for b in greedy_batches(nfr_groups, args.categories_max, args.ratio_max):
        b["batch_id"] = len(batches) + 1
        batches.append(b)
    # SI-16 分批完整性机械断言（进入下一阶段前强制；不满足即停步重新分片，不得带病派发）
    integrity_ok, integrity_issues, integrity_stats = assert_batch_integrity(batches, fc_ids)
    stats["batch_integrity"] = integrity_stats
    if not integrity_ok:
        issues.extend(integrity_issues)
        print(json.dumps({"ok": False, "stats": stats, "issues": issues, "batches": batches},
                         ensure_ascii=False, indent=2), file=sys.stderr)
        return 2
    os.makedirs(os.path.dirname(out_path) or ".", exist_ok=True)
    now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    lines = [
        "---",
        f"spec_id: {spec_id}",
        f"prd_file: {os.path.relpath(prd_file).replace(os.sep, '/')}",
        f"binding_file: {os.path.relpath(args.binding_file).replace(os.sep, '/') if os.path.exists(args.binding_file) else ''}",
        f"batch_total: {len(batches)}",
        f"generated_at: {now}",
        "---",
        "",
        "# SYS.2 worker 批次方案（briefing pack）",
        "",
        "| batch_id | assigned_categories | entry_count |",
        "|---|---|---|",
    ]
    for b in batches:
        lines.append(f"| {b['batch_id']} | {', '.join(b['assigned_categories'])} | {b['entry_count']} |")
    lines += ["", "```yaml", "batches:"]
    for b in batches:
        lines.append(f"  - batch_id: {b['batch_id']}")
        lines.append(f"    assigned_categories: [{', '.join(b['assigned_categories'])}]")
        lines.append(f"    entry_ids: [{', '.join(b['entry_ids'])}]")
        lines.append(f"    entry_count: {b['entry_count']}")
    lines.append("```")
    with open(out_path, "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")

    stats["batch_total"] = len(batches)
    stats["briefing"] = out_path
    result = {"ok": True, "stats": stats, "issues": issues, "batches": batches}
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
