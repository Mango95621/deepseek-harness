#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""if_index_aggregate.py — IF-INDEX 机械聚合器（swe-arch-if-index-types §1）

从落盘的 IF-MOD md（单一事实源）+ sw-if-plan.json + sw-arch-if-contract.json +
api-id-allocation.json 确定性渲染 IF-INDEX 的 §1.1 基线引用统计 / §1.2 接口动作表 /
§2 模块接口索引。§1.3 接口拓扑留 <!-- AI:TOPOLOGY --> 占位由 AI 编写。

设计要点（消除「AI 重读全部 IF-MOD md 从零拼索引」的重算与漂移）：
- §1.2 表头用中文「接口名称（函数名）」，与 IF-MOD 一致 → 可被 scan_arch
  `_parse_api_table_rows` 解析，使 IF-INDEX ↔ IF-MOD 真正对账（消除现有 P1 warning）。
- derived_from 列格式 `APIxxx → SWR-YYYY[;SWR-YYYY...]`，过 if_index_check.py 追溯闸门
  （含 SWR- + → + →前非空 contract.api_id）。
- api_id（APIxxx）按模块在 api-id-allocation.json 的 id_range_start 顺序分配。
"""
import argparse
import json
import re
import sys
from pathlib import Path

# 层序/层名复用 scan_arch 单源常量（避免与 mapping-preview-render / gen_sw_arch 漂移）。
# v5 迁移：scan_arch.py 副本与本脚本同目录（scripts/ops/），改相对定位；
# 副本归位 core/scripts/ops/ 后此处随本文件一起更新（仍同目录，定位语义不变）。
sys.path.insert(0, str(Path(__file__).resolve().parent))
try:
    from scan_arch import ARCH_LAYER_ORDER as LAYER_ORDER, ARCH_LAYER_NAME as LAYER_NAME  # noqa: F401
except ImportError:
    # scan_arch 不可用时兜底（与单源常量保持同值）
    LAYER_ORDER = ["APP", "SRV", "HAL_DRV", "BSP", "HAL", "DRV"]
    LAYER_NAME = {"APP": "APP 应用层", "SRV": "SRV 服务层",
                  "HAL_DRV": "HAL/DRV 硬件抽象/驱动层", "BSP": "BSP 板级支持包",
                  "HAL": "HAL 硬件抽象层", "DRV": "DRV 驱动层"}


def _load_json(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def _api_num(start):
    """API001 -> 1"""
    m = re.search(r"(\d+)", str(start))
    return int(m.group(1)) if m else None


def _parse_if_mod_apis(text):
    """解析 IF-MOD md「## 接口列表」表，返回 [{api, desc, action, swrs}]。"""
    lines = text.splitlines()
    in_table = False
    rows = []
    for line in lines:
        s = line.strip()
        if s.startswith("## "):
            in_table = "接口列表" in s
            continue
        if not in_table or not s.startswith("|"):
            continue
        cells = [c.strip() for c in s.strip("|").split("|")]
        if len(cells) < 4:
            continue
        if all(re.fullmatch(r":?-{2,}:?", c.strip()) for c in cells):
            continue
        head = [c.lower() for c in cells]
        if any(h in ("接口名称（函数名）", "接口名称", "接口id", "api id", "api_id", "function") for h in head):
            continue  # 表头行
        api = cells[0].strip("`*").strip()  # 保留 ~（析构函数前缀，与构造函数区别），勿剥 ~
        if not re.fullmatch(r"~?[A-Za-z_][A-Za-z0-9_]*(?:::[~]?[A-Za-z_][A-Za-z0-9_]*)*", api or "") or api.endswith(("_t", "_e")):
            continue
        rows.append({"api": api, "desc": cells[1], "action": cells[2].strip(), "swrs": cells[3].strip()})
    return rows


def _module_from_filename(path, spec):
    """sw-if-{spec}-if-mod-004.md -> MOD-004"""
    m = re.search(r"mod-(\d{3})\.md$", path.name)
    return "MOD-%03d" % int(m.group(1)) if m else None


def aggregate(if_dir, plan_path, contract_path, allocation_path, spec):
    contract = _load_json(contract_path)
    cmods = {m["module_id"]: m for m in contract.get("modules", [])}
    plan = _load_json(plan_path) if plan_path else {}
    pmods = {m.get("module_id"): m for m in plan.get("modules", [])}

    allocation = _load_json(allocation_path) if allocation_path else {}
    ranges = {}
    for item in allocation.get("modules", []) or []:
        mid = item.get("module_id")
        start = _api_num(item.get("id_range_start"))
        if mid and start is not None:
            ranges[mid] = start

    # 收集 IF-MOD 文件
    if_dir = Path(if_dir)
    mod_files = sorted(if_dir.glob("sw-if-*-if-mod-*.md"))
    # ISSUE-13：文件名模式机械校验——<nnn> = 模块编号三位数字（MOD-004 → 004）；
    # 双 mod 段（if-mod-mod-003.md）等不规则名打 ⚠ 告警并以非零 rc 供编排拦截（聚合仍完成）
    name_irregular = [
        fp.name for fp in mod_files
        if not re.match(r'^sw-if-[a-z0-9_-]+-if-mod-\d{3}\.md$', fp.name)
    ]
    all_apis = []  # {module_id, layer, module_name, module_action, api, desc, action, swrs, api_id}
    mod_api_count = {}
    missing_range = []
    for fp in mod_files:
        mid = _module_from_filename(fp, spec)
        if not mid:
            continue
        text = fp.read_text(encoding="utf-8", errors="ignore")
        cmod = cmods.get(mid, {})
        start = ranges.get(mid)
        for idx, row in enumerate(_parse_if_mod_apis(text)):
            if start is not None:
                api_id = "API%03d" % (start + idx)
            else:
                api_id = ""
                missing_range.append((mid, row["api"]))
            all_apis.append({
                "module_id": mid,
                "layer": cmod.get("layer", "-"),
                "module_name": cmod.get("module_name", mid),
                "module_action": cmod.get("module_action", "-"),
                "api": row["api"], "desc": row["desc"], "action": row["action"],
                "swrs": row["swrs"], "api_id": api_id,
            })
        mod_api_count[mid] = mod_api_count.get(mid, 0) + len(_parse_if_mod_apis(text))

    # §1.1 统计
    action_count = {"retain": 0, "evolve": 0, "new": 0}
    for m in contract.get("modules", []):
        act = m.get("module_action", "-")
        action_count[act] = action_count.get(act, 0) + 1
    total_mods = sum(action_count.values())
    changed_apis = len(all_apis)

    out = []
    out.append("# %s-IF — 软件接口规范索引 (SW-IF INDEX)" % spec.upper())
    out.append("")
    out.append("> §1.1/§1.2/§2 由 `if_index_aggregate.py` 从 IF-MOD md（单一事实源）机械渲染；")
    out.append("> §1.3 接口拓扑由 AI 编写（占位标记 AI-TOPOLOGY）。聚合区禁止手改（消除双写漂移）。")
    out.append("")
    out.append("---")
    out.append("")
    out.append("## 1. 接口变更总览 / Interface Change Overview")
    out.append("")
    out.append("### 1.1 基线引用统计 / Baseline Reference Statistics")
    out.append("")
    out.append("> 基于 sw-arch-if-contract.modules 的 module_action 汇总。retain 模块接口以基线文档为准，本次不重复列出。")
    out.append("")
    out.append("| 统计项 | 数值 |")
    out.append("|--------|------|")
    out.append("| 总模块数 | %d |" % total_mods)
    out.append("| retain（不变）模块数 | %d |" % action_count.get("retain", 0))
    out.append("| evolve（演进）模块数 | %d |" % action_count.get("evolve", 0))
    out.append("| new（新增）模块数 | %d |" % action_count.get("new", 0))
    out.append("| 本次变更接口数 | %d |" % changed_apis)
    out.append("")
    out.append("### 1.2 接口动作表（接口级 interface_action）")
    out.append("")
    out.append("> derived_from 格式：`contract.api_id → SWR-XXXX`（api_id 取自 api-id-allocation 模块 range 内顺序分配）。")
    out.append("")
    out.append("| 接口名称（函数名） | 所属模块 | interface_action | derived_from |")
    out.append("|------------------|----------|------------------|--------------|")
    for a in all_apis:
        swrs = a["swrs"] or "-"
        df = "%s → %s" % (a["api_id"] or "<!-- no range -->", swrs) if a["api_id"] else "<!-- no range --> → %s" % swrs
        out.append("| %s | %s | %s | %s |" % (a["api"], a["module_id"], a["action"], df))
    out.append("")
    out.append("### 1.3 接口拓扑图 / Interface Topology")
    out.append("")
    out.append("<!-- AI:TOPOLOGY：基于 contract.cross_module_contract.dependencies 绘制模块间接口拓扑 Mermaid（节点标签 MOD-NNN_模块名，换行用 <br/>） -->")
    out.append("")
    out.append("---")
    out.append("")
    out.append("## 2. 模块接口索引 / Module Interface Index")
    out.append("")
    by_layer = {}
    for m in contract.get("modules", []):
        by_layer.setdefault(m.get("layer", "-"), []).append(m)
    for layer in LAYER_ORDER:
        mods = sorted(by_layer.get(layer, []), key=lambda x: x["module_id"])
        if not mods:
            continue
        out.append("### %s — %s（%d 个）" % (layer, LAYER_NAME.get(layer, layer), len(mods)))
        out.append("")
        out.append("| 模块ID | 模块名 | module_action | 接口索引 |")
        out.append("|--------|--------|---------------|----------|")
        for m in mods:
            mid, act = m["module_id"], m.get("module_action", "-")
            name = m.get("module_name", mid)
            if act == "retain":
                ref = "接口定义见基线（retain，本次不变；source_dir=%s）" % m.get("source_dir", "-")
            else:
                delta = (pmods.get(mid) or {}).get("public_api_delta", "none")
                if delta == "none":
                    ref = "无新接口（delta=none，接口见基线/源码 _if.h；source_dir=%s）" % m.get("source_dir", "-")
                else:
                    cnt = mod_api_count.get(mid, 0)
                    link = "sw-if-%s-if-mod-%s.md" % (spec, mid.split("-")[-1])
                    ref = "[%s](%s)（%d 接口）" % (link, link, cnt) if cnt else "[%s](%s)" % (link, link)
            out.append("| %s | %s | **%s** | %s |" % (mid, name, act, ref))
        out.append("")
    return "\n".join(out) + "\n", missing_range, name_irregular


def main():
    ap = argparse.ArgumentParser(description="IF-INDEX 机械聚合器（§1.1/§1.2/§2 从 IF-MOD md 渲染）")
    ap.add_argument("--if-dir", required=True, help="IF-MOD md 目录")
    ap.add_argument("--plan", required=True, help="sw-if-plan.json")
    ap.add_argument("--contract", required=True, help="sw-arch-if-contract.json")
    ap.add_argument("--allocation", required=True, help="api-id-allocation.json")
    ap.add_argument("--spec", required=True, help="spec id，如 tlc25-2026")
    ap.add_argument("--out", required=True, help="输出 IF-INDEX md 路径")
    args = ap.parse_args()

    text, missing, irregular = aggregate(args.if_dir, args.plan, args.contract, args.allocation, args.spec)
    outp = Path(args.out)
    outp.parent.mkdir(parents=True, exist_ok=True)
    outp.write_text(text, encoding="utf-8")
    print("if_index_aggregate: %s 已生成（%d 字节）" % (args.out, len(text)))
    if irregular:
        # ISSUE-13：文件名 nnn=模块编号三位数字；双 mod 段等不规则名告警（聚合完成但 rc 非零供编排拦截）
        print("⚠ IF-MOD-NAME-IRREGULAR: %d 个文件名不匹配 sw-if-<spec>-if-mod-<nnn>.md（nnn=三位模块编号）：" % len(irregular), file=sys.stderr)
        for n in irregular[:10]:
            print("  %s" % n, file=sys.stderr)
        return 2
    if missing:
        print("⚠ %d 个 API 无 api-id range（模块未在 allocation 中）：" % len(missing), file=sys.stderr)
        for mid, api in missing[:10]:
            print("  %s %s" % (mid, api), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
