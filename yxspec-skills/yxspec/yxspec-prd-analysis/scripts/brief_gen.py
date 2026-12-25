"""brief_gen.py — Extract Worker Brief 模板化生成(V2.0 锚点线)。

为每个 batch 生成结构化 brief 文件,供 yxspec-prd-extract-worker 消费。
brief 内容:
  S0 manifest — batch_id / spec_id / output_path
  S1 文件上下文 — file_path / line_range / prev_batch 去重列表
  S2 锚点类别摘要 — 该文件涉及的锚点类别（category）
  S3 输出约束 — 条目格式 / 自检清单引用
  S4 agent 文件引用
  S5 协议命令清单(V1.1 新增)— 源文档中所有 hex 命令/消息章节确定性清单,Worker 逐条打勾

对齐 swe-analysis-pipeline brief_gen.py 的模板化生成模式。
"""

from __future__ import annotations
import json
import os
from pathlib import Path
from typing import Any, Dict, List, Optional

import yaml

import anchor_index
import partial_io


def gen_brief_for_batch(
    batch: Dict[str, Any],
    spec_id: str,
    anchor_idx: anchor_index.AnchorIndex,
    kw_index: anchor_index.KeywordIndex,
    output_dir: str,
    prev_extracted: Optional[List[Dict[str, str]]] = None,
    disabled_domains: Optional[List[str]] = None,
    mandatory_hint_extra: str = "",
    l1_deterministic: bool = False,
    worker_params: Optional[Dict[str, Any]] = None,
    s2_3_max_items: int = 100,
    unmatched_req_cap: int = 500,
) -> str:
    """为单个 batch 生成 brief markdown 文件。

    Args:
        batch: batch-plan.yaml 中的 batch 条目
        spec_id: 项目 spec_id
        anchor_idx: 锚点扁平索引（anchor_index.load_anchor_templates）
        kw_index: 关键词反向索引
        output_dir: brief 输出目录
        prev_extracted: 同文件前序 batch 的已提取 anchor_id 列表
        l1_deterministic: A1(2026-08-20) L1 确定性引擎开关——开启时预跑句子级
            匹配，hit-map 渲染进 S2.2 并落盘 l1-hitmap-{bid}.json（供 C-G5-7
            对账消费）。worker 从「自己跑 L1」改为「消费任务清单」。
        s2_3_max_items: S2.3 无锚点需求句提示渲染条数上限（content-first 提升自
            原硬编码 30；0=全量。全量时脚注指 worker 读 l1-hitmap-{bid}.json）。

    Returns:
        brief 文件路径
    """
    bid = batch["batch_id"]
    file_path = batch["file_path"]
    line_range = batch.get("line_range")

    # L1 关键词匹配 → 候选 anchor_id
    candidate_anchors = anchor_index.match_file_to_anchors(file_path, anchor_idx, kw_index)

    # P0 G1（2026-08-11）：过滤项目禁用类别（yxspec.json disabled_anchor_domains，
    # 值如 ["F:01"] = type:类别id）。设计原则：锚点模板保留通用全集，项目启用由
    # yxspec.json 判定；brief 阶段按项目 scope 过滤，不提取 disabled 类别。
    if disabled_domains:
        candidate_anchors = [aid for aid in candidate_anchors
                             if anchor_idx.get(aid, {}).get("domain") not in disabled_domains]

    # FB-PRD-MAND-001：G8（mandatory F 锚点强制注入）已移除——mandatory 消费清零。
    # 可见性改由 §S2.1 功能域全景承接（全类别清单 + 命中标记，零注入噪声）。

    # 按 category（类别 id）分组
    domain_anchors: Dict[str, List[Dict]] = {}
    for aid in candidate_anchors:
        entry = anchor_idx.get(aid)
        if not entry:
            continue
        key = f"{entry['type_code']}:{entry['domain']} — {entry['domain_name']}"
        domain_anchors.setdefault(key, []).append({
            "anchor_id": aid,
            "name": entry["name"],
            "type_code": entry["type_code"],
        })

    # FB-PRD-MAND-001：全类别可见性数据（证据驱动，替代 G8 注入）——
    # 从锚点索引聚合全量类别（形态裁剪后），标记 L1 命中数
    _all_doms: Dict[str, Dict[str, Any]] = {}
    for _aid, _e in anchor_idx.items():
        _k = f"{_e.get('type_code')}:{_e.get('domain')}"
        _d = _all_doms.setdefault(_k, {
            "type_code": _e.get("type_code", ""), "domain": str(_e.get("domain", "")),
            "name": _e.get("domain_name", ""), "anchors": 0, "hit": 0})
        _d["anchors"] += 1
    for _aid in candidate_anchors:
        _e = anchor_idx.get(_aid, {})
        _k = f"{_e.get('type_code')}:{_e.get('domain')}"
        if _k in _all_doms:
            _all_doms[_k]["hit"] += 1

    # 组装 brief
    filename = os.path.basename(file_path)
    line_info = f" (行范围: {line_range})" if line_range else " (全文)"

    # FB-PRD-MASTER-001/K-03（红线①）：Worker 可调参数一律编排器注入，禁止脚本/agent 内写死。
    # 例：mode_b_max_items（原 extract-worker「缺省上限 3」硬编码）。
    wp = worker_params or {}
    wp_block = ""
    if wp:
        _wp_lines = "\n".join(f"- **{k}**: {v}" for k, v in sorted(wp.items()))
        wp_block = f"\n### S0.1 Worker 参数（编排器注入，源自 prd-pipeline-config.yaml extract.worker_params）\n\n{_wp_lines}\n"

    brief = f"""# PRD Extract Brief — Batch {bid}

## S0 Manifest

- **batch_id**: {bid}
- **spec_id**: {spec_id}
- **file_path**: {file_path}
- **line_range**: {line_range or "全文"}
- **output_dir**: {os.path.join(os.path.dirname(os.path.abspath(output_dir)), "partial").replace(os.sep, "/")}/
- **output_file**: partial-extract-{bid}-{_safe_filename(filename)}.md
{wp_block}
---

## S1 文件上下文

- **文件名**: {filename}{line_info}
- **文件大小**: {batch.get('size_kb', '?')} KB
- **行数**: {batch.get('total_lines', '?')}
- **来源类型**: {batch.get('source_type', 'unknown')}
- **权威等级**: {batch.get('value_authority', 'UNKNOWN')}
- **提取模式**: {batch.get('extraction_mode', 'spec_full')}
- **文档版本**: {batch.get('doc_version', '')}
- **文档日期**: {batch.get('doc_date', '')}
"""

    if batch.get("prev_batch"):
        brief += f"- **前序 batch**: {batch['prev_batch']}(同文件,注意去重)\n"

    if prev_extracted:
        brief += f"\n### 前序 batch 已提取锚点(去重参考)\n\n"
        brief += f"以下 {len(prev_extracted)} 个 anchor_id 已在前序 batch 中提取,本 batch 如遇相同锚点应标记为补充条目(非新增):\n\n"
        for pe in prev_extracted[:30]:
            brief += f"- {pe.get('anchor_id', '?')}: {pe.get('title', '?')}\n"
        if len(prev_extracted) > 30:
            brief += f"- ...(共 {len(prev_extracted)} 条)\n"

    brief += f"""
---

## S2 锚点类别摘要

本文件经 L1 关键词匹配,涉及以下锚点类别(category):

| Type | Category | 锚点数 |
|------|----------|--------|
"""

    for key, aids in sorted(domain_anchors.items()):
        brief += f"| {key} | {len(aids)} |\n"

    if not domain_anchors:
        brief += "| — | (无 L1 匹配) | 0 |\n"

    # FB-PRD-MAND-001：§S2.1 功能域全景（全类别清单 + 命中标记，证据驱动可见性，
    # 替代原 G8 mandatory 注入）——数据源 anchor_idx 全量聚合，零硬编码
    _f_rows = "\n".join(
        f"| {d['type_code']}:{d['domain']} | {d['name'][:30]} | {d['anchors']} | "
        f"{'✅ ' + str(d['hit']) if d['hit'] else '— 未命中'} |"
        for d in sorted(_all_doms.values(), key=lambda x: (x["type_code"] != "F", x["domain"]))
        if d["type_code"] == "F")
    _nfr_unhit = "、".join(
        f"{d['type_code']}:{d['domain']} {d['name'][:16]}"
        for d in sorted(_all_doms.values(), key=lambda x: (x["type_code"], x["domain"]))
        if d["type_code"] != "F" and not d["hit"])
    brief += f"""
## S2.1 功能域全景（含未命中类别）

⚠ **提取要求（产品无关通用）**：下表为功能模板全量类别。**未命中类别若源文出现语义对应内容，仍须提取**并标注对应 anchor_id；源文确实不含的类别不得臆造。协议原文层/规格条款必须全量提取（本产品**解析/采集/转发侧** in_scope；对端设备/物理层实现侧 out_of_scope，以 yxspec.json 的 product_scope 描述性字段为准）。**CAN/通讯矩阵类文档先执行「节点收发归属过滤」**：仅本产品节点列标记 Rx/Tx 的报文收录；本产品节点不在收发节点列的工作表（他节点私有矩阵）整表不提取并登记 table_row_skips——详见 extract-worker.md §2。

| Type:Category | 类别名称 | 锚点数 | L1 命中 |
|---|---|---|---|
{_f_rows}
"""
    if _nfr_unhit:
        brief += f"""
> **未命中 NFR 类别**（语义对应内容出现时同样须提取）：{_nfr_unhit}

"""
    if mandatory_hint_extra:
        brief += f"""
> **项目补充提取要求**（yxspec.json extract.mandatory_hint_extra，项目自维护）：{mandatory_hint_extra}

"""

    brief += f"""
<details>
<summary>候选锚点明细(共 {len(candidate_anchors)} 个 — R10② 全量不截断)</summary>

| Anchor ID | Name | Type | Keywords |
|-----------|------|------|----------|
"""
    # R10②(2026-08-17)：候选明细全量渲染，废除 [:50] 截断——实测 4/13 个 worker 因
    # "brief候选明细表被<details>截断(仅展示50/180行)" 触发 Phase 1c 全量回退
    # （~28K tokens/文件）。brief 候选 = worker 唯一锚点来源（单态），截断即漏锚。
    for aid in candidate_anchors:
        entry = anchor_idx.get(aid, {})
        kws = entry.get('keywords', [])
        # 截断关键词列表，防止表格过宽
        kw_str = ', '.join(str(k) for k in kws[:8])
        if len(kws) > 8:
            kw_str += f' ...(+{len(kws)-8})'
        brief += f"| {aid} | {entry.get('name', '?')} | {entry.get('type_code', '?')} | {kw_str} |\n"

    # ── P0-1(2026-09-16)：内联锚点契约，消除「每 worker 读 523 KB anchor_index.json」─────
    # 实测（batch-10 计时实验）：worker 的 12 次工具往返中 **8 次** 是分块读取
    # anchor_index.json(523 KB / 15,924 行 ÷ Read 默认 2000 行)，占单批耗时 **55%**（249s/455s）。
    # 而 Step1 §1.6 让 worker 读它的目的只有三个字段：value_anchors / disambiguation /
    # scope_boundary（keywords 上表已有）。故此处按【本文件候选锚点】投影这三项 ——
    # 体积随候选数线性增长（典型 15~25 锚点 ≈ 10 KB），相对 523 KB 降约 50 倍，
    # 且把「8 次往返」压到「0 次」（已在本文件内）。
    _va_lines = []
    for aid in candidate_anchors:
        entry = anchor_idx.get(aid, {})
        _va = entry.get("value_anchors") or []
        _dis = str(entry.get("disambiguation") or "").strip()
        _sb = entry.get("scope_boundary") or {}
        if not (_va or _dis or _sb):
            continue
        _va_lines.append(f"### {aid} {entry.get('name', '?')}")
        if _va:
            for p in _va[:8]:
                if not isinstance(p, dict):
                    continue
                _pn = str(p.get("param", ""))[:40]
                _pv = str(p.get("value", ""))[:60]
                _ps = str(p.get("source", ""))[:30]
                _ss = f" (源:{_ps})" if _ps else ""
                _va_lines.append(f"- VA: {_pn} = {_pv}{_ss}")
        if _dis:
            _va_lines.append(f"- DIS: {_dis[:160]}")
        if isinstance(_sb, dict):
            _inc = [str(x)[:40] for x in (_sb.get("includes") or [])][:5]
            _exc = [str(x)[:40] for x in (_sb.get("excludes") or [])][:5]
            if _inc:
                _va_lines.append(f"- SCOPE-IN: {'; '.join(_inc)}")
            if _exc:
                _va_lines.append(f"- SCOPE-OUT: {'; '.join(_exc)}")
    if _va_lines:
        brief += """
### 锚点契约（P0-1 内联 — 参数 / 消歧 / 边界）

> 下列为**本文件候选锚点**的契约字段，已内联，**无需再读 `anchor_index.json`**。
> `VA` = value_anchors（步骤 6 参数填充的取值契约）；`DIS` = disambiguation（步骤 4 L2 消歧）；
> `SCOPE-IN/OUT` = scope_boundary（步骤 4 范围判定）。

"""
        brief += "\n".join(_va_lines) + "\n"

    # ── P0-1b(2026-09-16)：零/低候选兜底锚点表 ────────────────────────────
    # 实测：batch-10 的 L1 候选为 **0 个** ⇒ brief 里没有任何锚点信息，worker 只能去翻
    # 523 KB 的 anchor_index.json（8 次往返、249s，占该批 55%）才找到 M-06-003。
    # 故当候选 < 5 时，内联【全量锚点的紧凑表】（仅 id / name / type:domain，无 keywords），
    # 使 worker 在零命中场景下仍有可检索的锚点全集，不必读索引。
    if len(candidate_anchors) < 5:
        _all_rows = "\n".join(
            f"| {a} | {anchor_idx[a].get('name', '?')[:34]} | "
            f"{anchor_idx[a].get('type_code', '?')}:{anchor_idx[a].get('domain', '?')} |"
            for a in sorted(anchor_idx)
            if anchor_idx[a].get("type_code")
            and not anchor_idx[a].get("form_excluded")
        )
        brief += f"""
### 兜底锚点表（P0-1b — 本文件 L1 候选仅 {len(candidate_anchors)} 个）

> ⚠ 本文件 L1 关键词匹配命中极少。上表候选不足时，**以下为全量锚点紧凑表**
> （仅 id / 名称 / 类型:域，无关键词），供你判断源文内容归属；**无需再读 `anchor_index.json`**。
> 若命中某锚点，其 `value_anchors` / `disambiguation` 请按锚点名称与类型自行判定，
> 或将该锚点记入 `_meta.usage.phase_seconds.note` 供编排器复核。

| Anchor ID | Name | Type:Domain |
|---|---|---|
{_all_rows}
"""

    brief += f"""
</details>
"""

    # ── A1(2026-08-20): S2.2 L1 确定性 hit-map（任务清单模式）─────────────
    # L1 从 worker prompt 心算下沉为 gen-briefs 端代码预跑（治「brief 给了 mandatory
    # 锚点 + 关键词，worker 仍漏提字段行」的 GSM 类静默丢失）。hit-map 同时落盘
    # l1-hitmap-{bid}.json，供 extract-file 的 C-G5-7 对账硬门消费。
    l1_result = None
    if l1_deterministic:
        l1_result = anchor_index.match_sentences_to_anchors(
            file_path, anchor_idx, kw_index,
            scope_anchors=candidate_anchors, line_range=batch.get("line_range"),
            unmatched_req_cap=unmatched_req_cap)
        _l1s = l1_result["stats"]
        # 落盘 JSON（C-G5-7 数据源；与 brief 同目录）
        _hitmap_path = Path(output_dir) / f"l1-hitmap-{bid}.json"
        _hitmap_path.parent.mkdir(parents=True, exist_ok=True)
        _hitmap_path.write_text(json.dumps(l1_result, ensure_ascii=False, indent=1),
                                encoding="utf-8")
        # 强命中优先排序渲染（FB-PRD-MAND-001 证据驱动；方案2 Req 特征降权泛词命中）
        _sorted_hits = sorted(
            l1_result["hits"].items(),
            key=lambda kv: (not any(h.get("strong") and h.get("req", True) for h in kv[1]),
                            -len(kv[1])))
        _strong_hit = sum(1 for _, hl in _sorted_hits
                          if any(h.get("strong") and h.get("req", True) for h in hl))
        _hit_rate_pct = _l1s['hit_rate'] * 100

        # ── R3(2026-09-17)：暴露「锚点可达上限」─────────────────────────────
        # 依据：2026-09-17 受控实验（project/changes/plan-20260916-yxspec-prd-framework-defects.md
        #   「P0-1 受控实验验证与整改」）实测 —— batch-01 brief 候选 27 个，而 worker 实际需要
        #   34 个（用全量索引实测）⇒ **即使完美发挥也缺 7 个**；batch-04 候选 9 / 基线用到 21。
        # 该天花板此前在 brief / 产物 / 报告中【全不可见】，锚点覆盖劣化因此无人察觉。
        # 此处把它显式写进 brief，供 worker 自判与编排器/审查者复核。
        # 在用锚点数（排除 form_excluded —— 与 P0-1b 兜底表 / R1a 紧凑表同口径，避免口径三源）
        _total_a = sum(1 for _e in anchor_idx.values()
                       if _e.get("type_code") and not _e.get("form_excluded"))
        _n_excl = len(anchor_idx) - _total_a
        _has_fb = len(candidate_anchors) < 5   # 与 P0-1b 兜底表同条件
        if _total_a <= 0:
            _ceiling_block = ""
        else:
            _ceil = _total_a if _has_fb else len(candidate_anchors)
            _ceil_note = (
                f"本批已内联**全量兜底锚点表**（P0-1b）⇒ 可达上限 = 在用锚点 **{_total_a}** 个"
                f"（注意兜底表**无 keywords**，语义匹配只能靠名称与类型）"
                if _has_fb else
                f"本批**未**内联兜底表 ⇒ 可达上限 = 候选集 **{len(candidate_anchors)}** 个"
            )
            _ceiling_block = (
                f"> ⛔ **锚点可达上限（R3，2026-09-17）**：P0-1 下 worker **禁止读 "
                f"`anchor_index.json`**，锚点信息只能来自本 brief。{_ceil_note}。\n"
                f"> ⇒ **本批 worker 可挂载的锚点上限 = {_ceil} 个**"
                f"（**在用锚点共 {_total_a} 个**；另有 {_n_excl} 个 `form_excluded` 本产品形态不适用）。\n"
                f"> ✅ **上限不足时的唯一补锚点路径（R1a）**：Read "
                f"`{Path(output_dir).as_posix()}/anchor_reference_compact.md`"
                f"（**1 次 Read**，**在用锚点 {_total_a} 个**，含 keywords / VA / DIS / SCOPE-OUT；"
                f"约 {_total_a} 行，远低于 Read 2000 行上限）。\n"
                f"> ⛔ 仍**禁止**读 `anchor_index.json`（523 KB / 15,924 行 / 8 次往返）——改用上述紧凑表。\n"
                f"> ⚠ 这是**硬上限，不是覆盖率** —— 多数锚点与本文件无关；但反过来说，"
                f"**源文真正需要的锚点若不在集合内，就永远挂不上**。\n"
                f"> 实测（2026-09-17 受控实验）：batch-01 上限 25，而用全量索引实测需要 **34**，"
                f"即**结构性缺口 9 个** ⇒ 天花板过低应扩候选（见整改 §R1a/R2）。\n"
                f"> 源文内容若属于集合之外的锚点，**只能落 `UNMATCHED`**；且该状态**不可由 "
                f"domain-judge 还原为锚点**（domain-judge 只补『域』不补『锚点』）。"
            )

        brief += f"""
---

## S2.2 L1 确定性 hit-map（锚点归类建议 — A1 模式，代码预跑非 AI 判定）

> **统计**（配套-1 命中率监控）: 候选锚点 {_l1s.get('candidate_anchor_count', '?')} / 命中锚点 {_l1s['anchor_hit_count']}
> (命中率 {_hit_rate_pct:.1f}%) / 有效强命中锚点 {_strong_hit} / 命中句 {_l1s['hit_sentences']}/{_l1s['total_sentences']}
> / 行分类: 正文 {_l1s['body_lines']} + 表格 {_l1s['table_lines']} + 元数据 {_l1s['meta_lines']}

{_ceiling_block}

> **content-first（2026-09-01）锚点是归类建议，非提取准入**：锚点关键词仅建议功能域/类别标签，
> **不控制行是否被提取**。所有含需求信号的行（锚点命中或无锚点，见 S2.4）都必须提取/登记/
> 结构化 skip 三选一。锚点未命中的真需求 → UNMATCHED 捕获（anchor_id 可 PENDING），由
> domain-judge 归类。锚点关键词缺失不成为"不提取"理由——宁可 UNMATCHED 也不丢需求。

**任务规则（消费本清单，替代自行跑 L1 关键词匹配）**：

1. 下表每个 `Strong=✓ 且 Req=✓` 的 anchor_id 是**硬任务**：必须产出 ≥1 条 entry，
   或在 `_meta.l1_task_skips` 写结构化 skip（`{{anchor, hit_line_no, reason_class, reason}}`，
   reason_class ∈ `out_of_scope / non_function / duplicate_covered / weak_signal`）——
   C-G5-7 对账门会逐条核销，无 entry 且无 skip → **FAIL 打回**。
2. `Strong=✓ 但 Req=—`（泛词命中、句子无需求句特征）自动降为 L2 消歧参考——结合上下文
   判断；确属需求时正常产出条目，否则不强制。
3. `Strong=—` 的命中行 = L2 消歧参考（不强制出条目）。
4. **hit-map 是任务清单非内容替代**：参数提取/value_anchors 取值必须 Read 源文件对应行号段的完整上下文。
5. 未出现在 hit-map 但源文有功能语义的内容仍走 UNMATCHED 捕获兜底（anchor_id="UNMATCHED" + unmatched_category，不可省略）；
   §S2.3 无锚点命中的需求句清单是本项的重点线索（已具备需求句特征但零锚点命中）。
6. **参数契约优先（FB-PRD-PARAMKEY-20260903-001 WP2）**：「参数契约」列非空的锚点，params 键名
   **必须逐字沿用契约 param 名**（禁近义变体）；契约未覆盖的参数才允许按源文原词中文新键
   （协议字面量保留英文原样）；禁生造英文 snake_case 键（C-G5-3b 门禁拦截）。

| Anchor ID | Name | 参数契约 | Strong | Req | 命中 | 命中行号 | 代表句 |
|-----------|------|----------|:------:|:---:|:----:|----------|--------|
"""
        for aid, hitlist in _sorted_hits:
            e = anchor_idx.get(aid, {})
            _strong = "✓" if any(h.get("strong") for h in hitlist) else "—"
            _req = "✓" if any(h.get("req", True) for h in hitlist) else "—"
            _lnos = ", ".join(f"L{h['line_no']}" for h in hitlist[:8])
            if len(hitlist) > 8:
                _lnos += f" ...(+{len(hitlist)-8})"
            _rep = (hitlist[0]["sentence"] or "").replace("|", "\\|")[:46]
            # FB-PRD-PARAMKEY-20260903-001 WP2: 参数契约列（value_anchors param 名，
            # 供 worker 键名沿用；空契约显示 —，Mode B 兜底走源文原词中文）
            _va = e.get("value_anchors") or []
            _contract = "/".join(
                str(_v.get("param")) for _v in _va
                if isinstance(_v, dict) and _v.get("param")) or "—"
            _contract = _contract.replace("|", "\\|")[:60]
            brief += (f"| {aid} | {e.get('name', '?')} | {_contract} | {_strong} | {_req} "
                      f"| {len(hitlist)} | {_lnos} | {_rep} |\n")
        brief += "\n"

        # ── 方案2：S2.3 无锚点命中的需求句提示（治漏提取——Step 8 捕获重点线索）──
        # content-first（2026-09-01）：s2_3_max_items 配置化渲染条数（原硬编码 [:30]），
        # 0=全量；非全量时脚注提示 worker 可读 l1-hitmap-{bid}.json 获取完整清单。
        _all_unmatched = l1_result.get("unmatched_req") or []
        _unmatched_req = _all_unmatched if s2_3_max_items <= 0 else _all_unmatched[:s2_3_max_items]
        if _unmatched_req:
            _total_note = f"（共 {len(_all_unmatched)} 条）" if len(_all_unmatched) > len(_unmatched_req) else ""
            _read_note = ("  \n> **完整清单见 `l1-hitmap-{bid}.json`**（本表仅渲染前"
                          f" {len(_unmatched_req)} 条；行数超限的其余需求句须读 hit-map 全量，禁止跳过）"
                          if s2_3_max_items > 0 and len(_all_unmatched) > len(_unmatched_req) else "")
            brief += f"""
## S2.3 无锚点命中的需求句提示（{len(_unmatched_req)} 条{_total_note} — Step 8 捕获重点）

> 以下句子具备需求句特征（指令码/模态动词/数值单位/行为动词/协议字段定义）但**零锚点关键词命中**
> ——优先 Read 这些行号的完整上下文，语义可锚定则提取为对应类别条目（无法锚定的按
> UNMATCHED 兜底登记），禁止直接忽略。{_read_note}

| 行号 | 类型 | 句子（截断） |
|------|------|--------------|
"""
            for _u in _unmatched_req:
                _ut = _u["sentence"].replace("|", "\\|")
                brief += f"| L{_u['line_no']} | {_u['kind']} | {_ut} |\n"
            brief += "\n"

        # ── content-first（2026-09-01）S2.4 全量行登记（治 worker 选择性提取 + 漏提）──
        # 渲染 line_register 中 strong/req_score>=admit 的候选（聚焦 worker 注意力；
        # 全量在 l1-hitmap-{bid}.json line_register，供对账）。每条登记行 worker 必须三选一：
        # ①产出条目 ②unmatched_capture 登记 ③table_row_skips 结构化 skip——禁止静默忽略。
        _lr = l1_result.get("line_register") or []
        # 渲染"零锚点命中 + 需求信号"的子集（worker 看不到才需提示；锚点命中的候选
        # 已由 hit-map 任务清单覆盖，其处置由 C-G5-7 硬门对账——L3.2 line_register 对账）。
        _lr_cands = [r for r in _lr
                     if r.get("disposition") == "unmatched_candidate"
                     and not r.get("anchors")
                     and (r.get("strong") or (r.get("req_score") or 0) >= 1)]
        if _lr_cands:
            brief += f"""
## S2.4 无锚点命中但具需求信号的行（{len(_lr_cands)} 条 — Step 8 强制三选一）

> **content-first 硬任务**：以下行**零锚点命中**但具独立需求信号（需求句特征/协议字段定义/
> 表格行为描述列）——逐条三选一：①产出条目（anchor_id 可 UNMATCHED 走 domain-judge）
> ②`unmatched_capture` 登记 ③`_meta.table_row_skips` 结构化 skip（含行号+理由）。
> 三条通道都不走 = C-G5-8 FAIL。全量登记（含锚点命中行，供 C-G5-7 对账）见
> `l1-hitmap-{bid}.json` → `line_register`。

| 行号 | strong | score | 锚点命中 | 句子（截断） |
|------|:------:|:-----:|:--------:|--------------|
"""
            for _r in _lr_cands[:100]:
                _rs = _r.get("sentence", "").replace("|", "\\|")
                _ra = ",".join(_r.get("anchors") or [])[:18] or "-"
                _rt = "S" if _r.get("strong") else "·"
                brief += (f"| L{_r['line_no']} | {_rt} | {_r.get('req_score', 0)} "
                          f"| {_ra} | {_rs} |\n")
            if len(_lr_cands) > 100:
                brief += (f"| … | | | | 其余 {len(_lr_cands) - 100} 条见 hitmap line_register |\n")
            brief += "\n"

    brief += f"""
---

## S3 输出约束

1. 输出格式:YAML frontmatter(`_meta` + `entries[]`)
2. 每条目必须含字段:anchor_id / temp_id / name / description / priority / acceptance_criteria / source / params / tags / derived_from / confidence
3. 临时编号格式:`TMP-{bid}-{spec_id}-{{SEQ:3}}`
4. 执行 Agent 质量规则(EQ/WQ 规则，Step 11)+ G5 六项确定性自检(Step 12，`pipeline.py extract-file`)
5. UNMATCHED 条目(anchor_id="UNMATCHED" + unmatched_category,无法匹配锚点模板)保留不丢弃,merge 后进 A.2 开放问题表人工裁决
"""

    # S5 协议命令清单(确定性 section inventory)
    proto_sections = _extract_protocol_sections(file_path)
    _ap = str(Path(__file__).resolve().parent.parent / "prompts" / "extract-worker.md")
    brief += f"""
---

## S4 Agent 文件引用

执行前 Read: `{_ap}`

输入参数:
- batch_id: {bid}
- file_path: {file_path}
- line_range: {line_range or 'null'}
- output_dir: {os.path.join(os.path.dirname(os.path.abspath(output_dir)), "partial").replace(os.sep, "/")}/
- spec_id: {spec_id}
"""
    if proto_sections:
        section_count = len(proto_sections)
        brief += "\n---\n\n"
        brief += "## S5 协议命令清单(确定性覆盖检查)\n\n"
        brief += "> **强制规则**: 以下是从源文档中确定性提取的全部 " + str(section_count) + " 个协议命令/消息章节(0xNN 指令码)。\n"
        brief += "> Worker **必须**逐条处理 -- 每条命令三选一: ①匹配到 anchor_id 生成条目; ②标记为 UNMATCHED(unmatched_category); ③主体命中 product_scope.out_of_scope 时按范围外处置(out_of_scope skip, 计入 _meta.l1_task_skips, 不算漏提)。\n"
        brief += "> **禁止跳过**任何一条(①/②/③ 任一处置均视为已处理)。此清单是确定性扫描结果,不依赖 AI 注意力。\n\n"
        brief += "| # | 命令码 | 章节 | 处理状态 |\n"
        brief += "|---|--------|------|:------:|\n"
        for i, sec in enumerate(proto_sections, 1):
            brief += "| " + str(i) + " | `" + sec['cmd_code'] + "` | " + sec['heading'][:50] + " | [ ] 待处理 |\n"
        brief += "\n"
        brief += "> Worker 完成后,必须在 _meta.protocol_section_coverage 中逐条记录处理结果。\n"
        brief += "> 任一条未在 entries、unmatched_capture 或 out_of_scope skip 中出现 -> self_check.passed = false,打回重做。\n"

    # ── V1.1 S6: CLQ 澄清决议注入（clarify → extract 集成，堵 CLQ 断链）────────
    # 数据驱动：读 project/inputs/clarify/clq_index.json，过滤与本 batch 源文件相关的
    # answered 决议（含 blocking），注入 brief §3 供 extract worker 消费。
    clqs = _load_related_clqs(file_path)
    if clqs:
        brief += "\n---\n\n"
        brief += "## S6 澄清决议（CLQ — V1.1 集成，强制消费）\n\n"
        brief += "> **强制规则**: 以下 CLQ 决议为已澄清结论，覆盖源文表述。Extract 必须按 EQ-10 消费：\n"
        brief += "> 1. CLQ 决议值覆盖源原值（如系统电压 44/55/66V 覆盖源表述）；\n"
        brief += "> 2. CLQ-only 修订（源中无该值）→ 必须有注入值才产出，无注入值标 [CLQ-MISSING] 登记 OI；\n"
        brief += "> 3. 禁止按源原值静默产出与决议冲突的条目。\n\n"
        brief += "| CLQ-ID | 严重度 | 状态 | 决议值 | 说明 |\n"
        brief += "|--------|:------:|:----:|--------|------|\n"
        for c in clqs:
            brief += ("| " + c["clq_id"] + " | " + c.get("severity", "?") + " | "
                      + c.get("status", "?") + " | " + (c.get("answer", "") or "").replace("|", "\\|")[:80]
                      + " | " + (c.get("description", "") or "").replace("|", "\\|")[:60] + " |\n")
        brief += "\n> Worker 完成后必须在 _meta.clq_applied 中记录每条 CLQ 的应用状态。\n"

    # 写入
    out_dir = Path(output_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    brief_path = out_dir / f"brief-batch-{bid}.md"
    brief_path.write_text(brief, encoding="utf-8")

    return str(brief_path)


def _load_related_clqs(file_path: str) -> List[Dict[str, Any]]:
    """从 clq_index.json 加载与本 batch 源文件相关的 answered CLQ 决议。

    clq_index.json 位于 project/inputs/clarify/，由 clarify-pipeline 生成。
    source_path 为相对 parsed/ 的路径；与本 batch 源文件匹配规则：batch 文件路径
    以 clq.source_path 结尾（或 clq.source_path 为空则跳过——未关联源不注入）。
    仅注入 status=answered（已决议）的条目；blocking 优先展示。
    """
    clq_path = Path("project/inputs/clarify/clq_index.json")
    if not clq_path.exists():
        return []
    try:
        data = json.loads(clq_path.read_text(encoding="utf-8"))
        items = data if isinstance(data, list) else data.get("items", data.get("clqs", []))
    except Exception:
        return []
    batch_norm = str(file_path).replace("\\", "/")
    related = []
    for c in items:
        if not isinstance(c, dict):
            continue
        if c.get("status") not in ("answered", "resolved"):
            continue
        sp = str(c.get("source_path", "") or "").replace("\\", "/")
        if not sp:
            continue
        # 匹配：batch 源文件路径以 clq 的 parsed 相对路径结尾
        if batch_norm.endswith("/" + sp) or batch_norm.endswith(sp):
            related.append(c)
    # blocking 优先排序
    related.sort(key=lambda c: 0 if "blocking" in str(c.get("severity", "")).lower() else 1)
    return related


def _safe_filename(name: str) -> str:
    """文件名安全化(去除特殊字符)."""
    name = os.path.basename(name)
    name = name.replace(".md", "")
    name = "".join(c if c.isalnum() or c in "._- " else "_" for c in name)
    return name.strip()[:60]


def _extract_protocol_sections(file_path: str) -> List[Dict[str, str]]:
    """Extract all protocol command/message sections from source doc.

    Returns [{section, cmd_code, heading, line_num}] list,
    used for brief S5 deterministic inventory to prevent AI Worker
    from skipping protocol commands.

    Only processes development_agreement / protocol type documents.
    """
    import re as _re
    path = Path(file_path)
    if not path.exists():
        return []

    try:
        text = path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError):
        return []

    sections = []
    # Match protocol command sections with 0xNN codes
    # Format 1: ### Heading（0xNN） (fullwidth parens, RS485 doc)
    # Format 2: #### 0xNN Heading (MQTT doc, code before heading text)
    for m in _re.finditer(
        r'^(#{2,4})\s+(?:.*?[（(])?(0x[0-9A-Fa-f]{2,4})(?:[）)])?\s*(.*)$',
        text, _re.MULTILINE
    ):
        level = len(m.group(1))
        cmd_code = m.group(2).upper()
        heading = m.group(3).strip() if m.group(3) else m.group(0).strip()[:60]
        if not heading:
            heading = m.group(0).strip()[:60]
        line_num = text[:m.start()].count('\n') + 1
        sections.append({
            "section": f"{'#' * level} {heading}({cmd_code})",
            "cmd_code": cmd_code,
            "heading": heading,
            "line_num": line_num,
        })

    return sections


def write_compact_anchor_reference(anchor_idx, output_dir) -> str:
    """R1a（2026-09-17）：生成【紧凑锚点参考表】—— 一锚点一行，全量锚点。

    存在理由（2026-09-17 受控实验实测，project/changes/plan-20260916-yxspec-prd-framework-defects.md）：
      · worker 挂载能力被 brief 候选集**硬限制**（batch-01 上限 25，实际需 34；batch-04 上限 9，基线用到 21）
      · 读全量 `anchor_index.json`（523 KB / 15,924 行 → Read 8 次往返）可恢复召回（34 锚点 / 0 UNMATCHED），
        但要付 **523 KB 常驻 context** 的代价（Arm B 1030 s vs Arm A 325 s，+217%）
    本表给出**中间态**：全量锚点 + keywords + VA/DIS/SCOPE，按**一行一锚点**排版
      ⇒ 行数 = 锚点数（424，远低于 Read 2000 行/次上限）⇒ **1 次 Read**
      ⇒ 体积约为原索引的 1/3~1/4 ⇒ context 税大幅下降
    与 P0-1b 兜底表的区别：兜底表**无 keywords / VA / DIS / SCOPE**（只能靠名称猜），本表字段齐全。
    """
    out_dir = Path(output_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    ref_path = out_dir / "anchor_reference_compact.md"

    def _esc(s) -> str:
        return str(s).replace("|", "\\|").replace("\n", " ").strip()

    _n_excluded = sum(1 for _e in anchor_idx.values() if _e.get("form_excluded"))
    lines = [
        f"# 紧凑锚点参考表（R1a，2026-09-17）— 本产品形态【在用的全部】锚点，一行一锚点",
        "",
        "> **用途**：当 brief 的候选锚点不足以覆盖源文（见 brief §S2.2「锚点可达上限」块）时，",
        "> **Read 本文件 1 次**即可获得全部在用锚点及其 keywords / VA / DIS / SCOPE-OUT，",
        "> 用于 Step 4 L2 语义消歧 —— **无需再读 `anchor_index.json`**（523 KB / 15,924 行 / 8 次往返）。",
        ">",
        f"> **收录范围**：`anchor_index.json` 共 {len(anchor_idx)} 个锚点，其中 **{_n_excluded} 个 `form_excluded`**",
        f"> （本产品形态不适用）已排除，**本表收录其余在用锚点**。",
        "> 注意：与 `anchor_index.json` 的原始全量相比，本表**刻意不含 form_excluded 锚点** ——",
        "> 这是**正确性保证**而非遗漏（实测 Arm B 读原始索引时误用了 `R-10-001`，该锚点 `form_excluded: true`）。",
        ">",
        "> 字段：`KW`=keywords（L1 匹配词）｜`VA`=value_anchors（参数取值契约）",
        "> ｜`DIS`=disambiguation（消歧边界）｜`OUT`=scope_boundary.out（排除项）",
        "",
        "| Anchor ID | 名称 | 类型:域 | KW | VA | DIS | OUT |",
        "|---|---|---|---|---|---|---|",
    ]
    n = 0
    for a in sorted(anchor_idx):
        e = anchor_idx[a]
        if e.get("form_excluded"):
            continue
        if not e.get("type_code"):
            continue
        kws = e.get("keywords") or []
        kw_s = ", ".join(_esc(k) for k in kws[:14])
        if len(kws) > 14:
            kw_s += f" …(+{len(kws) - 14})"
        va_parts = []
        for v in (e.get("value_anchors") or [])[:6]:
            if isinstance(v, dict):
                pn = v.get("param") or v.get("name") or "?"
                pv = v.get("value", "")
                va_parts.append(f"{_esc(pn)}={_esc(pv)}")
            else:
                va_parts.append(_esc(v))
        va_s = "; ".join(va_parts)
        dis_s = _esc(e.get("disambiguation") or "")
        sb = e.get("scope_boundary") or {}
        out_v = sb.get("out") if isinstance(sb, dict) else None
        out_s = "; ".join(_esc(x) for x in out_v) if isinstance(out_v, list) else _esc(out_v or "")
        lines.append(
            f"| {a} | {_esc(e.get('name', '?'))} | {_esc(e.get('type_code'))}:{_esc(e.get('domain'))} "
            f"| {kw_s} | {va_s} | {dis_s} | {out_s} |"
        )
        n += 1

    ref_path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    _kb = ref_path.stat().st_size / 1024
    print(f"  [R1a] 紧凑锚点参考表: {ref_path.name} — {n} 锚点 / {len(lines)} 行 / {_kb:.1f} KB "
          f"(1 次 Read 可读完；原 anchor_index.json 为 15,924 行需 8 次)")
    return str(ref_path)


def gen_all_briefs(
    batch_plan_path: str,
    anchor_templates_dir: str,
    product_type: str,
    spec_id: str,
    output_dir: str,
    disabled_domains: Optional[List[str]] = None,
    mandatory_hint_extra: str = "",
    l1_deterministic: bool = False,
    worker_params: Optional[Dict[str, Any]] = None,
    s2_3_max_items: int = 100,
    unmatched_req_cap: int = 500,
) -> List[str]:
    """为 batch-plan.yaml 中所有 batch 生成 brief 文件。

    anchor_templates_dir + product_type: 锚点模板目录与产品形态族
    （anchor_index.load_anchor_templates 加载；模板只读，无项目级追加/覆盖路径）。

    l1_deterministic: A1(2026-08-20) L1 确定性引擎开关（config extract.l1_deterministic）。
    s2_3_max_items: S2.3 渲染条数上限（content-first；0=全量）。
    unmatched_req_cap: 无锚点需求句收集上限（content-first；原硬编码 200）。

    Returns:
        brief 文件路径列表
    """
    plan = yaml.safe_load(Path(batch_plan_path).read_text(encoding="utf-8"))

    anchor_idx, kw_index, _doms, _meta = anchor_index.load_anchor_templates(
        anchor_templates_dir, product_type)

    # FB-PRD-MASTER-001/K-11（源 R-04）：锚点↔源文件预匹配（恢复旧 Plan 供给通道）——
    # 对批次全集逐文件跑确定性关键词命中，产出 anchor-file-hints.yaml：
    #   ① 每个 anchor 命中的文件清单（供 supplement-plan / coverage-check 反查补批）；
    #   ② 多文件命中锚点（跨源锚点）与仅单文件命中锚点分账。
    # 红线①：纯关键词匹配，无产品专名。
    from collections import defaultdict as _dd
    all_files = sorted({b["file_path"] for b in plan["batches"]})
    anchor_files: Dict[str, List[str]] = {}
    for _fp in all_files:
        try:
            _hits = anchor_index.match_file_to_anchors(_fp, anchor_idx, kw_index)
        except Exception:
            _hits = []
        for _aid in _hits:
            anchor_files.setdefault(_aid, []).append(_fp)
    _hints_path = Path(output_dir) / "anchor-file-hints.yaml"
    _hints_path.parent.mkdir(parents=True, exist_ok=True)
    _multi = {a: fs for a, fs in anchor_files.items() if len(fs) >= 2}
    _single = {a: fs for a, fs in anchor_files.items() if len(fs) == 1}
    _hints_path.write_text(yaml.dump({
        "generated_by": "brief_gen.gen_all_briefs (K-11/R-04 anchor-file pre-matching)",
        "total_files": len(all_files),
        "anchors_with_hits": len(anchor_files),
        "multi_file_anchors": {a: [os.path.basename(f) for f in fs]
                               for a, fs in sorted(_multi.items())},
        "single_file_anchors": {a: [os.path.basename(f) for f in fs]
                                for a, fs in sorted(_single.items())},
    }, allow_unicode=True, sort_keys=False), encoding="utf-8")
    print(f"  [K-11] anchor-file-hints.yaml: 命中锚点 {len(anchor_files)}｜"
          f"多文件 {len(_multi)}｜单文件 {len(_single)}")

    # R1a（2026-09-17）: 生成紧凑锚点参考表（全量锚点 / 一行一锚点 / 1 次 Read 读完）
    # 供 worker 在 brief 候选集（锚点可达上限）不足时替代读 523 KB anchor_index.json。
    try:
        write_compact_anchor_reference(anchor_idx, output_dir)
    except Exception as _r1a_e:
        print(f"  [R1a][WARN] 紧凑锚点参考表生成失败（不阻塞，worker 将退回 brief 候选集）: {_r1a_e}")

    brief_paths = []
    prev_cache: Dict[str, List[Dict]] = {}  # file_path → 已提取 anchor_id 列表

    for batch in plan["batches"]:
        file_path = batch["file_path"]
        prev = prev_cache.get(file_path, [])
        bp = gen_brief_for_batch(batch, spec_id, anchor_idx, kw_index, output_dir, prev,
                                 disabled_domains, mandatory_hint_extra,
                                 l1_deterministic=l1_deterministic,
                                 worker_params=worker_params,
                                 s2_3_max_items=s2_3_max_items,
                                 unmatched_req_cap=unmatched_req_cap)
        brief_paths.append(bp)
        # 更新 prev_cache(实际运行时由 extract worker 返回后填充,此处为初始生成,为空)

    return brief_paths
