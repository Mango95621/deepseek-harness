"""worker_prompt.py — PRD Worker Prompt 模板化生成（V2.0 锚点线）。

为三种 Worker 类型生成结构化 prompt JSON，供编排器 spawn Agent 时使用。
对齐 swe-analysis-pipeline worker_prompt.py 的模板化模式：
  - Prompt 包含实例参数 + 文件引用路径
  - 不内联完整规则（规则由 Agent 定义文件承载）
  - Extract Worker prompt 引用 brief 文件 + agent 文件
  - Generate Worker prompt 引用 prd-merged.md + agent 文件
  - Review Worker prompt 引用 prd/merged 文件 + agent 文件

锚点线 V2.0（2026-08-30）：域判定白名单数据源从 fp_index.json 切换为
anchor_index.json（build-anchor-index 产物）。

输出格式: [{batch_id/block_id/mode, prompt}, ...]
"""

from __future__ import annotations
import json
import os
from pathlib import Path
from typing import Any, Dict, List, Optional

import yaml

import config as cfg_mod
import partial_io
import domains
import auto_anchor  # 复用 _extract_unanchored_from_partials/_from_merged（无循环：auto_anchor 不 import worker_prompt）


# ── 包根与包内资源解析（LD-033：角色/模板路径运行期由包内解析，勿写死安装位）──
_PKG_ROOT = Path(__file__).resolve().parent.parent
AGENT_EXTRACT = str(_PKG_ROOT / "prompts" / "extract-worker.md")
AGENT_GENERATE = str(_PKG_ROOT / "prompts" / "generate-worker.md")
AGENT_REVIEW = str(_PKG_ROOT / "prompts" / "review-worker.md")
AGENT_MERGE_JUDGE = str(_PKG_ROOT / "prompts" / "merge-judge-worker.md")
# V1.4：domain-judge 功能并入 anchor-worker（judge_only=true 模式），不再独立 agent
PKG_RESOURCE_TABLE = (
    "## 包资源表（绝对路径）\n"
    f"- 本包根: {_PKG_ROOT}\n"
    f"- 角色提示词目录: {_PKG_ROOT / 'prompts'}\n"
    f"- 规则目录: {_PKG_ROOT / 'rules'}\n"
    f"- 锚点模板目录: {_PKG_ROOT / 'templates' / 'anchor-templates'}\n"
    f"- PRD 文档模板: {_PKG_ROOT / 'templates' / 'prd.md.tpl'}\n"
    f"- 流水线入口: {_PKG_ROOT / 'scripts' / 'pipeline.py'}\n"
)

# D-5 重构（源 agent 文件缺失，见迁移审计源缺陷#1）：domain-judge 角色契约内联于生成 prompt
JUDGE_ROLE = """## 角色契约（domain-judge，judge_only=true，内联）
你是域归类判定执行者：逐条对下方待判条目做语义归域——严格从域白名单选域并给出置信度；不提取条目、不改写正文、不做锚点增补（那是 supplement 通道职责）。
输出：Write JSON 到 output_path：{"entries":[{"entry_id","suggested_domain","domain_confidence","reason"}],"_meta":{"batch_id","judged_count","low_confidence_count"}}
规则：① suggested_domain 必须 ∈ 域白名单，禁止臆造新域码（编排器 valid_domains 过滤 + 低置信回退启发式兜底）；② domain_confidence ∈[0,1]，≥ confidence_threshold 编排器直接采纳，低于如实给低值（回退/留押 A.2 不阻塞），禁止为过阈硬凑；③ 确实无法判定 → "UNKNOWN" + 低置信 + reason 说明证据不足；④ reason 非空中文、禁英文引号。
自检（Write 后强制）：域码 ∈ 白名单 / confidence ∈[0,1] / reason 非空无英文引号 / judged_count == entry_count。
回报（瘦回报）：仅 {"batch_id","judged_count","low_confidence_count","output_file","status"}，不回传条目内容。
"""

# ── 内联规则摘要（6 条宪法 + 禁止词 + 来源格式） ────────────────────────
# 精简到只包含 Worker 必须知道的硬约束，完整规则在 Agent 文件中。
INLINE_RULES = """## 硬约束（违反即判定 FAIL）

1. 门控先行 — 逐项检查前置条件
2. 追溯完整 — 每条条目 derived_from 必须含 file_name + source_path + section
3. 禁止臆造 — 不可基于行业经验补充 SOR 中不存在的内容
4. 原子任务 — 复合句必须拆分为独立条目（1主语+1动作+1量化指标）
5. 编号连续 — REQ-ID 不跳号
6. 低置信标注 — confidence < 0.90 标注 [NEEDS CLARIFICATION]

## 模糊词禁止（验收准则零容忍）
正常/符合/合格/良好/足够/适当/尽快/必要时/及时/大量/视情况/约
→ 替换为 PASS/FAIL 判据或具体量化值

## 来源超链接格式
[文件全名 §章节号](../../inputs/parsed|raw/子目录/文件名.md)

## 枚举提取三规则（T2，2026-08-18——治 cell 内/简行枚举盲区）
R1. 表格单元格内嵌多枚举值（报警码表等，<br>/分号/顿号分隔的 0x 码清单）时，
    必须逐值拆分为独立候选条目，与报警/指令域锚点逐码匹配——禁止整 cell 一条粗提取。
R2. 功能表简行（如「AGPS 定位 | 支持」）信息量再低也必须提取为候选；
    禁止以「语义已被参数表条目覆盖」为由跳过——F 功能视角与 P 属性视角独立计数。
R3. 同一源文本可锚 F 类或 P/R 类锚点时：描述设备主动行为/功能（支持/上报/管理/获取/透传）
    优先锚 F 类锚点；P 类仅承接纯指标属性（精度/功耗/时间/容量）。源文标注
    「暂不需要做/预留」的功能仍要提取，并在描述中保留该标注原文（供决议引用，禁止因此弃提）。
"""

INLINE_RULES = INLINE_RULES + "\n" + PKG_RESOURCE_TABLE


def gen_extract_prompts(
    config: Dict[str, Any],
    batch_plan_path: str,
    out_path: str,
) -> List[Dict[str, str]]:
    """为 Extract Worker 批量生成 prompt JSON。

    输入: batch-plan.yaml + briefs/ 目录
    输出: [{batch_id, file_path, line_range, prompt}, ...]

    每个 prompt 结构:
      1. 内联规则摘要
      2. Agent 文件引用（Read）
      3. Brief 文件引用（Read）
      4. 实例参数
      5. 返回格式约束
    """
    plan = yaml.safe_load(Path(batch_plan_path).read_text(encoding="utf-8"))
    spec_id = config["_spec_id"]
    brief_dir = os.path.join(config["extracted_dir"], "briefs")
    partial_dir = os.path.join(config["extracted_dir"], "partial")

    prompts = []
    for batch in plan.get("batches", []):
        bid = batch["batch_id"]
        file_path = batch["file_path"]
        line_range = batch.get("line_range", "全文")
        # R10④：纯数据表剔除段（batch-plan skip_ranges，试点开关控制；worker 跳读）
        _sr = batch.get("skip_ranges") or []
        skip_ranges_section = (
            f"- skip_ranges: {', '.join(_sr)}  # 纯数据表已前置剔除（R10④），这些行范围跳过不读\n"
            if _sr else "")

        # Brief 文件路径
        brief_path = os.path.join(brief_dir, f"brief-batch-{bid}.md")

        # 输出路径
        safe_name = os.path.basename(file_path).replace(".md", "")[:50]
        output_path = os.path.join(partial_dir, f"partial-extract-{bid}-{safe_name}.md")

        prompt = f"""{INLINE_RULES}

## Agent 定义文件（必须先 Read）
Read: {AGENT_EXTRACT}

## Brief 文件（必须 Read）
Read: {brief_path}

## 实例参数

- batch_id: {bid}
- spec_id: {spec_id}
- file_path: {file_path}
- line_range: {line_range}
{skip_ranges_section}- output_path: {output_path}
- partial_dir: {partial_dir}

## 执行要求

按 Agent 文件执行全部步骤（15 步，关键节点）：
1. Step 1: Read brief 文件（加载 S0~S5 上下文，构建候选切片索引）
2. Step 2: Read 原始文档相关章节（file_path + line_range；skip_ranges 跳读）
3. Step 3: L1 关键词粗筛（brief 含 §S2.2 hit-map 时直接消费任务清单，禁止自跑匹配）
4. Step 4~7: L2 语义消歧 + params 参数填充 + 后置校验链（TYPE/DOMAIN/守门）
5. Step 8: UNMATCHED 捕获（重点线索 = brief §S2.3 无锚点命中需求句清单）
6. Step 9~13: 条目结构化 + EQ/WQ 质量规则 + 同批次去重
7. Step 12: G5 六项确定性自检（`pipeline.py extract-file`，Write 后强制，rc=1 修复重跑）
8. Step 14: Write partial-extract 文件（YAML frontmatter 格式）+ 返回摘要 JSON

## 计时自报（P2 度量 · 2026-09-16，**强制**）

F-12 修复前 `TaskOutput` 不可用，编排器取不到逐 worker 耗时/token。
**故由你自报**，写入产物 `_meta.usage`：

**实测依据（2026-09-16 受控探针）**：耗时与文件**字节数无关**，而与**工具往返次数**强相关 ——
单次 Read 往返 ≈ 7 秒；`anchor_index.json`(523 KB / 15,924 行) 因 Read 默认 2000 行/次
需 8 次往返 = 61 秒，而 215 KB 的源文档(1,099 行) 仅 1 次 = 6 秒。
**故本次测量重点是「你在哪些步骤上花了多少次往返」。**

### 分步计时（强制）

在每个关键步骤**开始时**与**结束时**追加一行到临时文件 `_tmp_usage.txt`：

```bash
printf '%s\t%s\n' "<StepN-名>" "$(python3 -c 'import time;print(int(time.time()))')" >> _tmp_usage.txt
```

覆盖这些步骤：`START` / `STEP1-brief` / `STEP2-源文` / `STEP3-L1` /
`STEP4-L2` / `STEP6-params` / `STEP8-UNMATCHED` / `STEP9-结构化` /
`STEP11-EQ-WQ` / `STEP12-g5` / `STEP14-write` / `END`

并在**每次工具调用后**追加一行 `TOOLCALL\t<unix秒>`（用于统计往返次数与间隔）。

### 落盘（强制）

把上述记录整理进产物 `_meta.usage`：

```yaml
_meta:
  usage:
    duration_seconds: <START 到 END 的秒数>
    g5_retries: <N>          # Step12 G5 自检 rc=1 触发的修复重跑次数
    tool_calls: <N>          # _tmp_usage.txt 中 TOOLCALL 行数
    phase_seconds:           # 各步骤耗时（由分步计时算出）
      brief: <N>
      源文: <N>
      L1: <N>
      L2: <N>
      params: <N>
      UNMATCHED: <N>
      结构化: <N>
      EQ-WQ: <N>
      g5: <N>
      write: <N>
```

> 目的：让「单 worker 耗时由什么驱动」可被测量。**必须真实**；估算请标注（此字段不参与任何质量门控）。
> 完成后删除 `_tmp_usage.txt`（它是过程文件，不入库、不进产物）。

## 返回格式

完成后返回结构化 JSON：
{{
  "batch_id": "{bid}",
  "extracted_count": <N>,
  "unmatched_count": <N>,
  "output_file": "{output_path}",
  "self_check": {{"passed": true/false, "checks": {{...}}}},
  "status": "completed" | "failed_self_check" | "failed_doc_missing"
}}
"""

        prompts.append({
            "batch_id": bid,
            "file_path": file_path,
            "line_range": line_range,
            "brief_path": brief_path,
            "output_path": output_path,
            # 同文件前序 batch ID（null=独立 batch）。
            # F-7(2026-09-16)：该字段仅作审计信息保留 —— 原 prompt 模板中的
            # {prev_extracted_section} 占位符已删除（见下方说明），不再驱动 prompt 文本。
            "prev_batch": batch.get("prev_batch"),
            "prompt": prompt,
        })

    # 写入 JSON
    out_file = Path(out_path)
    out_file.parent.mkdir(parents=True, exist_ok=True)
    out_file.write_text(
        json.dumps(prompts, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )

    return prompts


def _collect_f_domains(config: Dict[str, Any], merged_path: str,
                       plan: Dict[str, Any]) -> List[str]:
    """收集 F-type domain 列表（N22 修复：merged 实际条目优先，batch-plan 兜底）。

    锚点线 V2.0：merged 条目 _type_code/_domain 由 merger 按锚点索引直接写入
    （功能模板 13 FC 类别）；batch-plan numbering.F 兜底。

    Returns:
        规范序 F 域列表；merged 缺失/为空时退回 numbering.F。
    """
    f_domains: List[str] = []
    # 1) merged 实际条目（_domain 由 merger 从 fingerprint 第一段前缀派生）
    if merged_path and os.path.exists(merged_path):
        try:
            md = partial_io.load_prd_merged(merged_path)
            for e in md.get("entries", []):
                if e.get("_type_code") != "F":
                    continue
                dm = e.get("_domain", "")
                if dm and dm not in ("UNANCHORED", "UNKNOWN"):
                    if dm not in f_domains:
                        f_domains.append(dm)
        except Exception:
            f_domains = []
    # 2) fallback: numbering.F（旧行为，merged 缺失/解析失败时）
    if not f_domains:
        for key in plan.get("numbering", {}).get("F", {}):
            # key 格式: "TSP(fc=01)" → domain_code=TSP
            f_domains.append(key.split("(")[0])
    # 3) 规范序（未知域保持原序追加）
    return domains.sort_f_domains(f_domains)


def gen_generate_prompts(
    config: Dict[str, Any],
    batch_plan_path: str,
    merged_path: str,
    out_path: str,
) -> List[Dict[str, str]]:
    """为 Generate Worker 生成 3 个 Block prompt JSON。

    输入: batch-plan.yaml + prd-merged.md
    输出: [{block_id, assigned_f_domains, assigned_nfr_types, prompt}, ...]

    Block 分配（从锚点索引/merged 动态派生，禁止硬编码）：
      Block A: 封面 + §1~§2 + 附录A（全局摘要/统计/OI/A.6 锚点映射）
      Block B: F-type 前半段（按类别 id 升序中位拆分）
      Block C: F-type 后半段
      Block D: §4~§8（P/H/M/T/R 全量非功能需求，独立渲染）
    """
    plan = yaml.safe_load(Path(batch_plan_path).read_text(encoding="utf-8"))
    spec_id = config["_spec_id"]
    partial_dir = os.path.join(config["extracted_dir"], "partial")
    template_path = str(_PKG_ROOT / "templates" / "prd.md.tpl")

    # N22 修复：merged 实际 F 域优先（14 域），numbering 兜底（8 域）
    f_domains = _collect_f_domains(config, merged_path, plan)

    # ── V1.2: domain_filter 域过滤 ──────────────────────────────────
    domain_filter = config.get("domain_filter", {})
    exclude_domains = domain_filter.get("exclude", [])
    include_domains = domain_filter.get("include", [])
    if exclude_domains:
        f_domains = [d for d in f_domains if d not in exclude_domains]
    if include_domains:
        f_domains = [d for d in f_domains if d in include_domains]
    # ────────────────────────────────────────────────────────────────

    # 按 fc 升序排序（已在 numbering 中按序排列）
    mid = (len(f_domains) + 1) // 2
    f_first_half = f_domains[:mid]
    f_second_half = f_domains[mid:]

    nfr_types = ["P", "H", "M", "T", "R"]

    # N15: block_count 配置生效（config.generate.block_count），禁止硬编码 4 块无视配置。
    # 默认 4: A/B/C/D（NFR 独立 Block D，splice 支持 D 可选）。
    # 3: A/B/C（NFR 并入 Block C 渲染，splice 跳过缺失的 D）。
    block_count = int(config.get("generate", {}).get("block_count", 4) or 4)
    # 方案 B：render_mode=scripted 时表格段交 pipeline render_blocks 渲染，
    # Worker 收窄为单 Block N（叙事段 + sentinel 占位）；worker=legacy 4-Block A/B/C/D。
    render_mode = (config.get("generate", {}) or {}).get("render_mode", "worker")

    if render_mode == "scripted":
        blocks = [
            {
                "block_id": "N",
                "description": ("方案B 叙事段：封面+变更履历+§1.1/§1.2/§1.3+§2.1/§2.2/§2.3+§3.1占位"
                                "+A.2 OI+A.4 ADL；§3.2/§4~§8 表格段以 sentinel 占位交 pipeline 脚本渲染"),
                "assigned_f_domains": [],
                "assigned_nfr_types": [],
            },
        ]
    else:
        blocks = [
            {
                "block_id": "A",
                "description": "封面 + §1~§2 + §3.1 功能索引 + 附录A（全局摘要/统计/OI/ADL/A.6 锚点映射）",
                "assigned_f_domains": [],
                "assigned_nfr_types": [],
            },
            {
                "block_id": "B",
                "description": f"§3.2 F-type 功能详解 前半（{', '.join(f_first_half)}）",
                "assigned_f_domains": f_first_half,
                "assigned_nfr_types": [],
            },
            {
                "block_id": "C",
                "description": f"§3.2 F-type 功能详解 后半（{', '.join(f_second_half)}）",
                "assigned_f_domains": f_second_half,
                "assigned_nfr_types": [],
            },
        ]
        if block_count >= 4:
            blocks.append({
                "block_id": "D",
                "description": "§4~§8 非功能需求（P/H/M/T/R 全量）",
                "assigned_f_domains": [],
                "assigned_nfr_types": nfr_types,
            })
        else:
            blocks[2]["assigned_nfr_types"] = nfr_types
            blocks[2]["description"] += f" + §4~§8 非功能需求（block_count={block_count}，NFR 并入本 Block）"

    prompts = []
    for block in blocks:
        bid = block["block_id"]

        if bid == "N":
            # 方案 B · Block N 叙事段 prompt：只渲染叙事段 + sentinel 占位，禁止渲染 §3.2/§4~§8 表格
            prompt = f"""{INLINE_RULES}

## Agent 定义文件（必须先 Read）
Read: {AGENT_GENERATE}

## 数据源文件（必须 Read）
Read: {merged_path}          ← prd-merged.md（_meta 统计 + entries 来源信息）
Read: {template_path}        ← PRD 模板（章节结构参考）

## 实例参数

- assigned_block: N
- render_mode: scripted（表格段由 pipeline render_blocks 渲染，本 Worker 只产叙事段 + sentinel 占位）
- description: {block['description']}
- spec_id: {spec_id}
- merged_data_path: {merged_path}
- template_path: {template_path}
- output_dir: {partial_dir}
- batch_id: N

## 执行要求（方案 B · Block N 叙事段）

按 Agent 文件执行。本 Worker **只渲染下列叙事段**，§3.2 与 §4~§8 表格段由 pipeline 脚本确定性渲染（**禁止** Worker 渲染 REQ/NFR 表格行）：

1. 封面 + 变更履历（从 config / batch-plan project_meta）
2. §1.1 目的与范围 / §1.2 引用文件（derived_from 超链接）/ §1.3 术语和定义（定义列文案）
3. §2.1 产品定位 / §2.2 目标市场与用户 / §2.3 产品组成
4. §3.1 功能清单总览：仅输出 `## 3.1 功能清单总览` 标题 + 注释占位 `<!-- §3.1 by pipeline FIX B-2 -->`（pipeline 确定性生成覆盖）
5. **sentinel 占位（强制，pipeline 据此插入脚本渲染的表格段）**——在 §3.1 之后、附录之前，依次独占一行插入：
   `<!-- SCRIPTED: §3.2 -->`
   `<!-- SCRIPTED: §4-8 -->`
6. 附录 A.2 开放问题（OI，含 *-PENDING 路由）/ A.4 架构决策日志；A.1/A.3/A.6 仅输出章节标题占位（pipeline 确定性回填/重生）
7. Write partial-prd-block-N.md 到 {partial_dir}/

**禁止**：渲染 §3.2 / §4~§8 的 REQ/NFR 表格行（由 pipeline render_blocks 负责）。

## 返回格式

完成后返回结构化 JSON：
{{
  "block_id": "N",
  "output_file": "{partial_dir}/partial-prd-block-N.md",
  "rendered_entries": <叙事章节数>,
  "sections": ["<章节列表>"],
  "self_check": {{"passed": true/false}},
  "status": "completed" | "failed"
}}
"""
        else:
            prompt = f"""{INLINE_RULES}

## Agent 定义文件（必须先 Read）
Read: {AGENT_GENERATE}

## 数据源文件（必须 Read）
Read: {merged_path}          ← prd-merged.md（条目全量数据）
Read: {template_path}        ← PRD 模板（章节结构参考）

## 实例参数

- assigned_block: {bid}
- description: {block['description']}
- assigned_f_domains: {json.dumps(block['assigned_f_domains'])}
- assigned_nfr_types: {json.dumps(block['assigned_nfr_types'])}
- spec_id: {spec_id}
- merged_data_path: {merged_path}
- template_path: {template_path}
- output_dir: {partial_dir}
- batch_id: {bid}

## 执行要求

按 Agent 文件执行，仅渲染本 Block 分配的章节：
1. Read prd-merged.md → 筛选本 Block 负责的条目（F-type 按 _domain 匹配 assigned_f_domains；NFR 按 _type_code 匹配 assigned_nfr_types）
2. Read PRD 模板 → 获取章节结构
3. 渲染本 Block 章节为 Markdown（表格格式：| REQ-<TYPE>-<fc><seq> | 名称 | 描述 | 优先级 | 验收准则 | 来源 | 知识库ID |）
4. Write partial-prd-block-{bid}.md 到 {partial_dir}/

**注意**：本 Worker 仅负责渲染自己 Block 的章节片段。最终拼接（Block A+B+C+附录）由 pipeline.py 确定性执行，Worker 不需要做拼接。

## 返回格式

完成后返回结构化 JSON：
{{
  "block_id": "{bid}",
  "output_file": "{partial_dir}/partial-prd-block-{bid}.md",
  "rendered_entries": <N>,
  "sections": ["<章节列表>"],
  "self_check": {{"passed": true/false}},
  "status": "completed" | "failed"
}}
"""

        prompts.append({
            "block_id": bid,
            "assigned_f_domains": block["assigned_f_domains"],
            "assigned_nfr_types": block["assigned_nfr_types"],
            "prompt": prompt,
        })

    # 写入 JSON
    out_file = Path(out_path)
    out_file.parent.mkdir(parents=True, exist_ok=True)
    out_file.write_text(
        json.dumps(prompts, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )

    return prompts


def gen_review_prompts(
    config: Dict[str, Any],
    prd_path: str,
    merged_path: str,
    out_path: str,
) -> List[Dict[str, str]]:
    """为 Review Worker 生成 pre + post prompt JSON。

    输出: [{mode, prompt}, ...]
      - pre: 基于 prd-merged.md 执行 RQ-2/3/4（与 Generate 并行）
      - post: 基于完整 PRD 执行 RQ-1/5/6/7 + RQ-8(反臆造)/RQ-9(一致性增强)
              + RQ-11(三通道处置复核)（Generate 完成后）
              F-21(2026-09-16): 原实现漏列 RQ-11，而 prd-analysis.md Step 9b 要求
              post 必须执行三通道（skips/ + clq/ 总账）人工复核，未复核完不得给 PASS。
    """
    spec_id = config["_spec_id"]
    specs_dir = config["specs_dir"]

    pre_report = os.path.join(specs_dir, f"pre-review-report-{spec_id}.md")
    post_report = os.path.join(specs_dir, f"review-report-{spec_id}.md")

    reviews = [
        {
            "mode": "pre",
            "description": "RQ-2(正确性) / RQ-3(一致性) / RQ-4(合规) — 与 Generate 并行",
            "prd_file": "",
            "merged_file": merged_path,
            "output_file": pre_report,
        },
        {
            "mode": "post",
            "description": "RQ-1(完整性) / RQ-5(OI审查) / RQ-6(格式) / RQ-7(OI完整性) / RQ-8(反臆造鉴伪·D2) / RQ-9(一致性增强·D4) / RQ-11(三通道处置复核) — Generate 完成后",
            "prd_file": prd_path,
            "merged_file": merged_path,
            "output_file": post_report,
        },
    ]

    prompts = []
    for rev in reviews:
        prompt = f"""{INLINE_RULES}

## Agent 定义文件（必须先 Read）
Read: {AGENT_REVIEW}

## 数据源文件（必须 Read）
Read: {rev['merged_file']}          ← prd-merged.md（需求条目全量数据）
{f"Read: {rev['prd_file']}          ← PRD 文件（完整规格书）" if rev['prd_file'] else ""}

## 实例参数

- mode: {rev['mode']}
- prd_file: {rev['prd_file'] or '（pre 模式不依赖 PRD）'}
- merged_file: {rev['merged_file']}
- output_file: {rev['output_file']}
- spec_id: {spec_id}

## 执行要求

按 Agent 文件 {rev['mode']} 模式执行：
{rev['description']}

对每个 finding 分析根因归属阶段，标注 [REVIEW-ESCALATED]。

## 返回格式

完成后返回结构化 JSON：
{{
  "mode": "{rev['mode']}",
  "output_file": "{rev['output_file']}",
  "rq_results": {{}},
  "findings_count": <N>,
  "auto_fixable_count": <N>,
  "escalated_count": <N>,
  "final_verdict": "passed" | "completed_with_warnings" | "escalated"
}}
"""

        prompts.append({
            "mode": rev["mode"],
            "prompt": prompt,
        })

    # 写入 JSON
    out_file = Path(out_path)
    out_file.parent.mkdir(parents=True, exist_ok=True)
    out_file.write_text(
        json.dumps(prompts, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )

    return prompts


# ── LLM 语义域判定点（2026-08-08；锚点线 V2.0 数据源切换）────────────────
# gen-worker-prompts --mode domain-judge：批量对 UNANCHORED 条目生成
# 域判定 prompt（供 yxspec-prd-anchor-worker judge_only 模式消费）。域白名单双源：
#   F 域 = 锚点功能模板类别（domains.py 单源派生，13 FC）；NFR 域 = anchor_index.json
#   domains 的 P/H/T/R。


def _build_domain_whitelist(config: Dict[str, Any], anchor_index_path: str) -> List[Dict[str, str]]:
    """构建 LLM 域判定白名单：F 域(domains.py 权威，13 FC) + NFR 域(anchor_index.domains) + overlay。

    Args:
        config: 项目配置（读 domain_judge.whitelist_overlay）
        anchor_index_path: anchor_index.json 路径（供 NFR 域）

    Returns:
        [{type_code, domain_code, domain_name, description}, ...]
    """
    whitelist: List[Dict[str, str]] = []
    # 1) F 域权威（锚点功能模板类别，经 domains.py 单源派生）
    for code in domains.F_DOMAIN_ORDER:
        whitelist.append({
            "type_code": "F", "domain_code": code,
            "domain_name": domains.F_DOMAIN_NAMES.get(code, code),
            "description": domains.F_DOMAIN_DESC.get(code, ""),
        })
    # 2) NFR 域（anchor_index.json domains P/H/T/R）
    if anchor_index_path and os.path.exists(anchor_index_path):
        try:
            anchor_index = json.loads(Path(anchor_index_path).read_text(encoding="utf-8"))
        except Exception:
            anchor_index = {}
        seen = set()
        for dom in anchor_index.get("domains", []):
            tc, code = dom.get("type_code", ""), dom.get("domain_code", "")
            if tc not in ("P", "H", "M", "T", "R") or not code:
                continue
            key = f"{tc}:{code}"
            if key in seen:
                continue
            seen.add(key)
            whitelist.append({
                "type_code": tc, "domain_code": code,
                "domain_name": dom.get("domain_name", code),
                "description": dom.get("description", ""),
            })
    # 3) 项目 overlay 追加
    for ov in config.get("domain_judge", {}).get("whitelist_overlay", []):
        whitelist.append(ov)
    # U-01（FB-PRD-REGR-CONS-001/RC1 第二层防线）：白名单封闭性硬校验——
    # F 域为空说明调用方未 init_from_anchor_index（锚点模板未加载），此前静默
    # 产出 F=0 残缺白名单 → 功能类条目误判 UNKNOWN/自创域码。此处 fail-fast，
    # 禁止残缺白名单流入 LLM prompt。
    if not any(w["type_code"] == "F" for w in whitelist):
        raise RuntimeError(
            "[U-01] domain-judge 白名单缺 F 域——init_from_anchor_index 未生效"
            "（检查 config.anchor_templates 与 product_type），拒绝生成残缺白名单 prompt")
    return whitelist


def _entry_id(e: Dict[str, Any]) -> str:
    """条目标识：temp_id 优先，回退 req_id/name。"""
    return str(e.get("temp_id") or e.get("req_id") or e.get("name", ""))


def _render_domain_whitelist(whitelist: List[Dict[str, str]]) -> str:
    """渲染域白名单为紧凑表格（供 LLM 严格从中选域）。"""
    lines = ["| type | domain_code | domain_name | description |", "|---|---|---|---|"]
    for w in whitelist:
        lines.append(f"| {w['type_code']} | {w['domain_code']} | "
                     f"{w['domain_name']} | {w['description']} |")
    return "\n".join(lines)


def _render_judge_entries(entries: List[Dict[str, Any]]) -> str:
    """渲染待判条目为紧凑块（source_text 截断 ~300 字控上下文）。"""
    blocks = []
    for e in entries:
        title = str(e.get("name") or e.get("title") or "")
        desc = str(e.get("description") or "")
        src = str(e.get("source_text") or "")[:300]
        blocks.append(
            f"### [{_entry_id(e)}]\n"
            f"- title: {title}\n"
            f"- description: {desc[:200]}\n"
            f"- source_text: {src}"
        )
    return "\n\n".join(blocks)


def gen_domain_judge_prompts(
    config: Dict[str, Any],
    merged_path: str = "",
    partial_dir: str = "",
    anchor_index_path: str = "",
    out_path: str = "",
) -> List[Dict[str, Any]]:
    """为 Domain-Judge Worker 批量生成 prompt JSON。

    Args:
        config: 项目配置（_spec_id/extracted_dir/domain_judge）
        merged_path: prd-merged.md 路径（post-merge 模式）
        partial_dir: partial-extract 目录（pre-merge 模式）
        anchor_index_path: anchor_index.json 路径（build-anchor-index 产物）
        out_path: 输出 prompt JSON 路径

    Returns:
        [{batch_id, entry_ids, output_path, prompt}, ...]
    """
    # 1) 收集 UNANCHORED（复用 auto_anchor 提取器）
    entries: List[Dict[str, Any]] = []
    if partial_dir and os.path.isdir(partial_dir):
        entries = auto_anchor._extract_unanchored_from_partials(partial_dir)
    elif merged_path and os.path.exists(merged_path):
        entries = auto_anchor._extract_unanchored_from_merged(
            Path(merged_path).read_text(encoding="utf-8"))
    # 按 entry_id 去重
    seen_ids: Dict[str, Any] = {}
    for e in entries:
        seen_ids.setdefault(_entry_id(e), e)
    entries = list(seen_ids.values())

    # 2) 白名单
    if not anchor_index_path:
        anchor_index_path = os.path.join(config["extracted_dir"], "anchor_index.json")
    whitelist = _build_domain_whitelist(config, anchor_index_path)

    # 3) 配置 + 分批
    dj = config.get("domain_judge", {})
    batch_size = int(dj.get("batch_size", 20) or 20)
    threshold = float(dj.get("confidence_threshold", 0.70) or 0.70)
    results_dir = (dj.get("results_dir")
                   or os.path.join(config["extracted_dir"], "domain_judge_results"))
    batches = [entries[i:i + batch_size] for i in range(0, len(entries), batch_size)]

    # 4) 每批一个 prompt
    prompts: List[Dict[str, Any]] = []
    for i, batch in enumerate(batches, 1):
        bid = f"{i:02d}"
        output_path = os.path.join(results_dir, f"domain_judge_{bid}.json")
        entry_ids = [_entry_id(e) for e in batch]
        prompt = f"""{INLINE_RULES}

{JUDGE_ROLE}

## 域白名单（必须严格从中选域，禁止臆造新域）
{_render_domain_whitelist(whitelist)}

## 待判条目（{len(batch)} 条）
{_render_judge_entries(batch)}

## 实例参数
- batch_id: {bid}
- spec_id: {config['_spec_id']}
- entry_count: {len(batch)}
- confidence_threshold: {threshold}
- output_path: {output_path}
- judge_only: true

## 执行要求
按 Agent 文件 Step 4.2b「批量归域 judge 模式」执行（judge_only=true）：逐条语义归域（严格从域白名单选域）→ Write 结果 JSON 到 output_path → 自检（每条域码在白名单内/confidence 0~1/reason 非空，reason 禁英文引号）→ 返回元数据 JSON。

## 返回格式
{{"batch_id": "{bid}", "judged_count": <N>, "low_confidence_count": <N>, "output_file": "{output_path}", "status": "completed"}}"""
        prompts.append({"batch_id": bid, "entry_ids": entry_ids,
                        "output_path": output_path, "prompt": prompt})

    if out_path:
        out_file = Path(out_path)
        out_file.parent.mkdir(parents=True, exist_ok=True)
        out_file.write_text(json.dumps(prompts, ensure_ascii=False, indent=2),
                            encoding="utf-8")
    return prompts


def gen_supplement_prompts(
    config: Dict[str, Any],
    plan_path: str,
    out_path: str = "",
    shard_size: int = 5,
) -> List[Dict[str, Any]]:
    """Step 6d: 补提取 Worker prompts（UNIF-05 三重基准闭环）。

    F-14(2026-09-16)：原框架无 `--mode supplement` —— Step 6d 要求"滑窗 spawn 补提取
    worker"，却无 prompt 生成器；`supplement-plan` 的 `backfill_directive` 又只是【通用指令】
    （"skip 必须给有效 covered_by"，不含逐锚点的源文回查目标），编排器只能手写 prompt
    （不可复现、不可回归）。此处固化。

    输入 = supplement_plan.json 的 missing[]（verdict=force_backfill 的强命中未覆盖锚点），
    按 shard_size 分片。每个 prompt 内联：锚点清单（含 domain/type/keywords/source_hints）
    + backfill_directive + 对抗性复核要求（A 出条目 / B 给【有效】covered_by）。
    """
    plan = json.loads(Path(plan_path).read_text(encoding="utf-8"))
    missing = plan.get("missing") or []
    spec_id = config.get("_spec_id", "")
    partial_dir = os.path.join(config["extracted_dir"], "partial")

    shards = [missing[i:i + shard_size] for i in range(0, len(missing), shard_size)]
    prompts: List[Dict[str, Any]] = []
    for _i, _shard in enumerate(shards, 1):
        bid = f"supplement-{_i:02d}"
        output_path = os.path.join(partial_dir, f"partial-extract-{bid}.md")
        _rows = []
        for _a in _shard:
            _hints = _a.get("source_hints") or []
            _hint_s = "; ".join(_hints[:4]) if _hints else "（未提供，需按 keywords 自行检索 parsed/）"
            _rows.append(
                f"| {_a.get('anchor_id','')} | {_a.get('type_code','')}:{_a.get('domain','')} "
                f"| {_a.get('name','')} | {', '.join(_a.get('keywords') or [])} | {_hint_s} |")
        _table = "\n".join(_rows)
        _dir_ = (plan.get("basis") and "" or "")
        _directive = (missing[0].get("backfill_directive") or "") if missing else ""

        prompt = f"""{INLINE_RULES}

## 任务性质（Step 6d 对抗性补提取 · UNIF-05 三重基准闭环）

`supplement-plan` 判定下列锚点**强命中但未覆盖**，且首轮 Skip 用的是
`weak_signal` / `non_function` 且 **`covered_by` 为空**（= 无效 skip，视同漏提）。

你的职责是**回源对抗性复核**，逐锚点**三选一**：

- **(A) 确实有需求** → 提取为正式条目（带 anchor_id + derived_from 溯源）
- **(B) 确实被别的条目覆盖** → 写**有效**结构化 skip：`reason_class: duplicate_covered`，
  `covered_by` 必须指向**一个真实存在且已产出条目**的 anchor_id（会被二次核验）
- **(C) 本产品形态不适用**（源文对**该锚点专有关键词零命中**；命中的词全是泛词或异域误配，
  即该锚点描述的东西本产品**根本不存在**）→ 写结构化 skip：
  `reason_class: not_applicable`，**必须携 `evidence`**（≥20 字，写明"源文何处无此内容 /
  命中词实际属于什么语境"）。
  ⚠️ **(C) 与 (B) 的区别**：(B) 是"内容存在、已被别处承载"；(C) 是"内容根本不存在"。
  ⚠️ **不许用 (C) 逃避提取** —— (C) 会被单列成 `waived_not_applicable` 账目并纳入 RQ-11 抽检。

> ⚠️ 仍**禁止**用 `weak_signal` / `out_of_scope` 搪塞 —— 这正是被判 force_backfill 的原因。
> 若结论确为"形态不适用"，请走 **(C)** 并给出证据，而不是弱化标签。

**通用指令（来自 supplement-plan）**：{_directive}

## Agent 定义文件（必须先 Read）
Read: {AGENT_EXTRACT}

## 待补提锚点（{len(_shard)} 个）

| anchor_id | 域 | 名称 | 源文关键词 | 源文线索 |
|---|---|---|---|---|
{_table}

## 实例参数

- batch_id: {bid}
- spec_id: {spec_id}
- output_path: {output_path}
- partial_dir: {partial_dir}

## 执行要求

1. Read: `{os.path.join(config.get("extracted_dir", ""), "anchor_index.json")}`
   —— 取上表各 anchor_id 的条目（`value_anchors` 用于校验、`_domain`/`_type_code` 用于类型判定）
2. 回源检索：在 `{config.get("parsed_dir", "project/inputs/parsed")}` 下按上表关键词逐锚点找证据
   （优先源文线索列；无线索时自行 grep）
3. 逐锚点裁决（A 出条目 / B 有效 covered_by / C 形态不适用携证据豁免），产出上述 output_path（YAML frontmatter 格式）
4. **G5 自检（强制）**：
   `python3 {_PKG_ROOT}/scripts/pipeline.py extract-file
    --config {config.get("_config_path", "project/inputs/clarify/prd/prd-pipeline-config.yaml")}
    --partial {output_path}`
   要求 rc=0；rc=1 则按报告修复后重跑。
   （F-15 起 supplement 文件已豁免 hitmap 守卫）

## 返回格式

完成后返回结构化 JSON：
{{
  "batch_id": "{bid}",
  "anchors": {json.dumps([a.get('anchor_id','') for a in _shard], ensure_ascii=False)},
  "entries_created": <N>,
  "valid_skips": <N>,
  "waived_not_applicable": <N>,
  "per_anchor": [{{"anchor_id": "...", "verdict": "entry|duplicate_covered|not_applicable", "covered_by": "<anchor_id or empty>", "evidence": "<走 C 出口时必填：源文何处无此内容 / 命中词实际属于什么>", "reason": "<一句话>"}}],
  "self_check": {{"passed": true/false}},
  "status": "completed" | "failed_self_check"
}}"""
        prompts.append({"batch_id": bid,
                        "anchors": [a.get("anchor_id", "") for a in _shard],
                        "output_path": output_path,
                        "prompt": prompt})

    if out_path:
        out_file = Path(out_path)
        out_file.parent.mkdir(parents=True, exist_ok=True)
        out_file.write_text(json.dumps(prompts, ensure_ascii=False, indent=2),
                            encoding="utf-8")
    return prompts
