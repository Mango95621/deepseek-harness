/**
 * Prompt generation for extract, generate, review, domain-judge, and
 * supplement workers.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/prd-analysis/worker-prompt
 */

import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import {
  asArray,
  asRecord,
  isRecord,
  jsonDumps,
  posixBasename,
  pyStr,
  pyTruthy,
  readUtf8,
  toFloat,
  toInt,
  type JsonRecord,
} from './py-compat.ts'
import { loadYaml } from './yaml-io.ts'
import { PKG_ROOT } from './config.ts'
import { loadPrdMerged } from './partial-io.ts'
import { F_DOMAIN_DESC, F_DOMAIN_NAMES, F_DOMAIN_ORDER, sortFDomains } from './domains.ts'
import { extractUnanchoredFromMerged, extractUnanchoredFromPartials } from './auto-anchor.ts'

const AGENT_EXTRACT = join(PKG_ROOT, 'prompts', 'extract-worker.md')
const AGENT_GENERATE = join(PKG_ROOT, 'prompts', 'generate-worker.md')
const AGENT_REVIEW = join(PKG_ROOT, 'prompts', 'review-worker.md')
const AGENT_MERGE_JUDGE = join(PKG_ROOT, 'prompts', 'merge-judge-worker.md')
const PKG_RESOURCE_TABLE = '## 包资源表（绝对路径）\n'
  + `- 本包根: ${PKG_ROOT}\n`
  + `- 角色提示词目录: ${join(PKG_ROOT, 'prompts')}\n`
  + `- 规则目录: ${join(PKG_ROOT, 'rules')}\n`
  + `- 锚点模板目录: ${join(PKG_ROOT, 'templates', 'anchor-templates')}\n`
  + `- PRD 文档模板: ${join(PKG_ROOT, 'templates', 'prd.md.tpl')}\n`
  + `- 流水线入口: ${join(PKG_ROOT, 'scripts', 'pipeline.py')}\n`

const JUDGE_ROLE = `## 角色契约（domain-judge，judge_only=true，内联）
你是域归类判定执行者：逐条对下方待判条目做语义归域——严格从域白名单选域并给出置信度；不提取条目、不改写正文、不做锚点增补（那是 supplement 通道职责）。
输出：Write JSON 到 output_path：{"entries":[{"entry_id","suggested_domain","domain_confidence","reason"}],"_meta":{"batch_id","judged_count","low_confidence_count"}}
规则：① suggested_domain 必须 ∈ 域白名单，禁止臆造新域码（编排器 valid_domains 过滤 + 低置信回退启发式兜底）；② domain_confidence ∈[0,1]，≥ confidence_threshold 编排器直接采纳，低于如实给低值（回退/留押 A.2 不阻塞），禁止为过阈硬凑；③ 确实无法判定 → "UNKNOWN" + 低置信 + reason 说明证据不足；④ reason 非空中文、禁英文引号。
自检（Write 后强制）：域码 ∈ 白名单 / confidence ∈[0,1] / reason 非空无英文引号 / judged_count == entry_count。
回报（瘦回报）：仅 {"batch_id","judged_count","low_confidence_count","output_file","status"}，不回传条目内容。
`

const INLINE_RULES_BASE = `## 硬约束（违反即判定 FAIL）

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
`
const INLINE_RULES = `${INLINE_RULES_BASE}\n${PKG_RESOURCE_TABLE}`

function jsonStringArray(values: readonly string[]): string {
  return `[${values.map(v => JSON.stringify(v)).join(', ')}]`
}

function field(obj: JsonRecord, key: string, fallback: string): string {
  return Object.hasOwn(obj, key) ? pyStr(obj[key]) : fallback
}

function truthyOr(value: unknown, fallback: unknown): unknown {
  return pyTruthy(value) ? value : fallback
}

function writeJsonOut(outPath: string, data: unknown, cwd: string): void {
  const abs = resolve(cwd, outPath)
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, jsonDumps(data, 2), 'utf8')
}

/**
 * Generate Extract Worker prompts for every batch.
 * @param config - loaded pipeline config.
 * @param batchPlanPath - batch-plan.yaml path.
 * @param outPath - output prompt JSON path.
 * @param cwd - workspace root.
 * @returns prompt records.
 */
export function genExtractPrompts(
  config: JsonRecord,
  batchPlanPath: string,
  outPath: string,
  cwd = '.',
): JsonRecord[] {
  const plan = asRecord(loadYaml(readUtf8(resolve(cwd, batchPlanPath))))
  const specId = pyStr(config._spec_id ?? '')
  const briefDir = join(pyStr(config.extracted_dir ?? ''), 'briefs')
  const partialDir = join(pyStr(config.extracted_dir ?? ''), 'partial')
  const prompts: JsonRecord[] = []
  for (const batchRaw of asArray(plan.batches)) {
    const batch = asRecord(batchRaw)
    const bid = pyStr(batch.batch_id ?? '')
    const filePath = pyStr(batch.file_path ?? '')
    const lineRange = field(batch, 'line_range', '全文')
    const sr = asArray(batch.skip_ranges).map(pyStr)
    const skipRangesSection = sr.length > 0
      ? `- skip_ranges: ${sr.join(', ')}  # 纯数据表已前置剔除（R10④），这些行范围跳过不读\n`
      : ''
    const briefPath = join(briefDir, `brief-batch-${bid}.md`)
    const safeName = posixBasename(filePath).replaceAll('.md', '').slice(0, 50)
    const outputPath = join(partialDir, `partial-extract-${bid}-${safeName}.md`)
    const prompt = `${INLINE_RULES}

## Agent 定义文件（必须先 Read）
Read: ${AGENT_EXTRACT}

## Brief 文件（必须 Read）
Read: ${briefPath}

## 实例参数

- batch_id: ${bid}
- spec_id: ${specId}
- file_path: ${filePath}
- line_range: ${lineRange}
${skipRangesSection}- output_path: ${outputPath}
- partial_dir: ${partialDir}

## 执行要求

按 Agent 文件执行全部步骤（15 步，关键节点）：
1. Step 1: Read brief 文件（加载 S0~S5 上下文，构建候选切片索引）
2. Step 2: Read 原始文档相关章节（file_path + line_range；skip_ranges 跳读）
3. Step 3: L1 关键词粗筛（brief 含 §S2.2 hit-map 时直接消费任务清单，禁止自跑匹配）
4. Step 4~7: L2 语义消歧 + params 参数填充 + 后置校验链（TYPE/DOMAIN/守门）
5. Step 8: UNMATCHED 捕获（重点线索 = brief §S2.3 无锚点命中需求句清单）
6. Step 9~13: 条目结构化 + EQ/WQ 质量规则 + 同批次去重
7. Step 12: G5 六项确定性自检（\`pipeline.py extract-file\`，Write 后强制，rc=1 修复重跑）
8. Step 14: Write partial-extract 文件（YAML frontmatter 格式）+ 返回摘要 JSON

## 计时自报（P2 度量 · 2026-09-16，**强制**）

F-12 修复前 \`TaskOutput\` 不可用，编排器取不到逐 worker 耗时/token。
**故由你自报**，写入产物 \`_meta.usage\`：

**实测依据（2026-09-16 受控探针）**：耗时与文件**字节数无关**，而与**工具往返次数**强相关 ——
单次 Read 往返 ≈ 7 秒；\`anchor_index.json\`(523 KB / 15,924 行) 因 Read 默认 2000 行/次
需 8 次往返 = 61 秒，而 215 KB 的源文档(1,099 行) 仅 1 次 = 6 秒。
**故本次测量重点是「你在哪些步骤上花了多少次往返」。**

### 分步计时（强制）

在每个关键步骤**开始时**与**结束时**追加一行到临时文件 \`_tmp_usage.txt\`：

\`\`\`bash
printf '%s\\t%s\\n' "<StepN-名>" "$(python3 -c 'import time;print(int(time.time()))')" >> _tmp_usage.txt
\`\`\`

覆盖这些步骤：\`START\` / \`STEP1-brief\` / \`STEP2-源文\` / \`STEP3-L1\` /
\`STEP4-L2\` / \`STEP6-params\` / \`STEP8-UNMATCHED\` / \`STEP9-结构化\` /
\`STEP11-EQ-WQ\` / \`STEP12-g5\` / \`STEP14-write\` / \`END\`

并在**每次工具调用后**追加一行 \`TOOLCALL\\t<unix秒>\`（用于统计往返次数与间隔）。

### 落盘（强制）

把上述记录整理进产物 \`_meta.usage\`：

\`\`\`yaml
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
\`\`\`

> 目的：让「单 worker 耗时由什么驱动」可被测量。**必须真实**；估算请标注（此字段不参与任何质量门控）。
> 完成后删除 \`_tmp_usage.txt\`（它是过程文件，不入库、不进产物）。

## 返回格式

完成后返回结构化 JSON：
{
  "batch_id": "${bid}",
  "extracted_count": <N>,
  "unmatched_count": <N>,
  "output_file": "${outputPath}",
  "self_check": {"passed": true/false, "checks": {...}},
  "status": "completed" | "failed_self_check" | "failed_doc_missing"
}
`
    prompts.push({
      batch_id: bid,
      file_path: filePath,
      line_range: lineRange,
      brief_path: briefPath,
      output_path: outputPath,
      prev_batch: batch.prev_batch ?? null,
      prompt,
    })
  }
  writeJsonOut(outPath, prompts, cwd)
  return prompts
}

function collectFDomains(config: JsonRecord, mergedPath: string, plan: JsonRecord, cwd = '.'): string[] {
  void config
  let fDomains: string[] = []
  if (mergedPath && existsSync(resolve(cwd, mergedPath))) {
    try {
      const md = loadPrdMerged(resolve(cwd, mergedPath))
      for (const eRaw of asArray(md.entries).filter(isRecord)) {
        const e = eRaw
        if (e._type_code !== 'F') continue
        const dm = pyStr(e._domain ?? '')
        if (dm && dm !== 'UNANCHORED' && dm !== 'UNKNOWN') {
          if (!fDomains.includes(dm)) fDomains.push(dm)
        }
      }
    } catch (_error) {
      fDomains = []
    }
  }
  if (fDomains.length === 0) {
    for (const key of Object.keys(asRecord(asRecord(plan.numbering).F))) {
      fDomains.push(key.split('(')[0] ?? '')
    }
  }
  return sortFDomains(fDomains)
}

interface GenerateBlock {
  block_id: string
  description: string
  assigned_f_domains: string[]
  assigned_nfr_types: string[]
}

/**
 * Generate Generate Worker prompts for the configured blocks.
 * @param config - loaded pipeline config.
 * @param batchPlanPath - batch-plan.yaml path.
 * @param mergedPath - prd-merged.md path.
 * @param outPath - output prompt JSON path.
 * @param cwd - workspace root.
 * @returns prompt records.
 */
export function genGeneratePrompts(
  config: JsonRecord,
  batchPlanPath: string,
  mergedPath: string,
  outPath: string,
  cwd = '.',
): JsonRecord[] {
  const plan = asRecord(loadYaml(readUtf8(resolve(cwd, batchPlanPath))))
  const specId = pyStr(config._spec_id ?? '')
  const partialDir = join(pyStr(config.extracted_dir ?? ''), 'partial')
  const templatePath = join(PKG_ROOT, 'templates', 'prd.md.tpl')
  let fDomains = collectFDomains(config, mergedPath, plan, cwd)
  const domainFilter = asRecord(config.domain_filter)
  const excludeDomains = asArray(domainFilter.exclude).map(pyStr)
  const includeDomains = asArray(domainFilter.include).map(pyStr)
  if (excludeDomains.length > 0) fDomains = fDomains.filter(d => !excludeDomains.includes(d))
  if (includeDomains.length > 0) fDomains = fDomains.filter(d => includeDomains.includes(d))
  const mid = Math.floor((fDomains.length + 1) / 2)
  const fFirstHalf = fDomains.slice(0, mid)
  const fSecondHalf = fDomains.slice(mid)
  const nfrTypes = ['P', 'H', 'M', 'T', 'R']
  const generateCfg = asRecord(config.generate)
  const blockCount = toInt(pyTruthy(generateCfg.block_count) ? generateCfg.block_count : 4, 4)
  const renderMode = pyStr(truthyOr(generateCfg.render_mode, 'worker'))
  let blocks: GenerateBlock[]
  if (renderMode === 'scripted') {
    blocks = [{
      block_id: 'N',
      description: '方案B 叙事段：封面+变更履历+§1.1/§1.2/§1.3+§2.1/§2.2/§2.3+§3.1占位'
        + '+A.2 OI+A.4 ADL；§3.2/§4~§8 表格段以 sentinel 占位交 pipeline 脚本渲染',
      assigned_f_domains: [],
      assigned_nfr_types: [],
    }]
  } else {
    blocks = [
      {
        block_id: 'A',
        description: '封面 + §1~§2 + §3.1 功能索引 + 附录A（全局摘要/统计/OI/ADL/A.6 锚点映射）',
        assigned_f_domains: [],
        assigned_nfr_types: [],
      },
      {
        block_id: 'B',
        description: `§3.2 F-type 功能详解 前半（${fFirstHalf.join(', ')}）`,
        assigned_f_domains: fFirstHalf,
        assigned_nfr_types: [],
      },
      {
        block_id: 'C',
        description: `§3.2 F-type 功能详解 后半（${fSecondHalf.join(', ')}）`,
        assigned_f_domains: fSecondHalf,
        assigned_nfr_types: [],
      },
    ]
    if (blockCount >= 4) {
      blocks.push({
        block_id: 'D',
        description: '§4~§8 非功能需求（P/H/M/T/R 全量）',
        assigned_f_domains: [],
        assigned_nfr_types: nfrTypes,
      })
    } else {
      const third = blocks[2]
      if (third !== undefined) {
        third.assigned_nfr_types = nfrTypes
        third.description += ` + §4~§8 非功能需求（block_count=${blockCount}，NFR 并入本 Block）`
      }
    }
  }
  const prompts: JsonRecord[] = []
  for (const block of blocks) {
    const bid = block.block_id
    let prompt: string
    if (bid === 'N') {
      prompt = `${INLINE_RULES}

## Agent 定义文件（必须先 Read）
Read: ${AGENT_GENERATE}

## 数据源文件（必须 Read）
Read: ${mergedPath}          ← prd-merged.md（_meta 统计 + entries 来源信息）
Read: ${templatePath}        ← PRD 模板（章节结构参考）

## 实例参数

- assigned_block: N
- render_mode: scripted（表格段由 pipeline render_blocks 渲染，本 Worker 只产叙事段 + sentinel 占位）
- description: ${block.description}
- spec_id: ${specId}
- merged_data_path: ${mergedPath}
- template_path: ${templatePath}
- output_dir: ${partialDir}
- batch_id: N

## 执行要求（方案 B · Block N 叙事段）

按 Agent 文件执行。本 Worker **只渲染下列叙事段**，§3.2 与 §4~§8 表格段由 pipeline 脚本确定性渲染（**禁止** Worker 渲染 REQ/NFR 表格行）：

1. 封面 + 变更履历（从 config / batch-plan project_meta）
2. §1.1 目的与范围 / §1.2 引用文件（derived_from 超链接）/ §1.3 术语和定义（定义列文案）
3. §2.1 产品定位 / §2.2 目标市场与用户 / §2.3 产品组成
4. §3.1 功能清单总览：仅输出 \`## 3.1 功能清单总览\` 标题 + 注释占位 \`<!-- §3.1 by pipeline FIX B-2 -->\`（pipeline 确定性生成覆盖）
5. **sentinel 占位（强制，pipeline 据此插入脚本渲染的表格段）**——在 §3.1 之后、附录之前，依次独占一行插入：
   \`<!-- SCRIPTED: §3.2 -->\`
   \`<!-- SCRIPTED: §4-8 -->\`
6. 附录 A.2 开放问题（OI，含 *-PENDING 路由）/ A.4 架构决策日志；A.1/A.3/A.6 仅输出章节标题占位（pipeline 确定性回填/重生）
7. Write partial-prd-block-N.md 到 ${partialDir}/

**禁止**：渲染 §3.2 / §4~§8 的 REQ/NFR 表格行（由 pipeline render_blocks 负责）。

## 返回格式

完成后返回结构化 JSON：
{
  "block_id": "N",
  "output_file": "${partialDir}/partial-prd-block-N.md",
  "rendered_entries": <叙事章节数>,
  "sections": ["<章节列表>"],
  "self_check": {"passed": true/false},
  "status": "completed" | "failed"
}
`
    } else {
      prompt = `${INLINE_RULES}

## Agent 定义文件（必须先 Read）
Read: ${AGENT_GENERATE}

## 数据源文件（必须 Read）
Read: ${mergedPath}          ← prd-merged.md（条目全量数据）
Read: ${templatePath}        ← PRD 模板（章节结构参考）

## 实例参数

- assigned_block: ${bid}
- description: ${block.description}
- assigned_f_domains: ${jsonStringArray(block.assigned_f_domains)}
- assigned_nfr_types: ${jsonStringArray(block.assigned_nfr_types)}
- spec_id: ${specId}
- merged_data_path: ${mergedPath}
- template_path: ${templatePath}
- output_dir: ${partialDir}
- batch_id: ${bid}

## 执行要求

按 Agent 文件执行，仅渲染本 Block 分配的章节：
1. Read prd-merged.md → 筛选本 Block 负责的条目（F-type 按 _domain 匹配 assigned_f_domains；NFR 按 _type_code 匹配 assigned_nfr_types）
2. Read PRD 模板 → 获取章节结构
3. 渲染本 Block 章节为 Markdown（表格格式：| REQ-<TYPE>-<fc><seq> | 名称 | 描述 | 优先级 | 验收准则 | 来源 | 知识库ID |）
4. Write partial-prd-block-${bid}.md 到 ${partialDir}/

**注意**：本 Worker 仅负责渲染自己 Block 的章节片段。最终拼接（Block A+B+C+附录）由 pipeline.py 确定性执行，Worker 不需要做拼接。

## 返回格式

完成后返回结构化 JSON：
{
  "block_id": "${bid}",
  "output_file": "${partialDir}/partial-prd-block-${bid}.md",
  "rendered_entries": <N>,
  "sections": ["<章节列表>"],
  "self_check": {"passed": true/false},
  "status": "completed" | "failed"
}
`
    }
    prompts.push({
      block_id: bid,
      assigned_f_domains: block.assigned_f_domains,
      assigned_nfr_types: block.assigned_nfr_types,
      prompt,
    })
  }
  writeJsonOut(outPath, prompts, cwd)
  return prompts
}

/**
 * Generate pre and post Review Worker prompts.
 * @param config - loaded pipeline config.
 * @param prdPath - generated PRD path.
 * @param mergedPath - prd-merged.md path.
 * @param outPath - output prompt JSON path.
 * @param cwd - workspace root.
 * @returns prompt records.
 */
export function genReviewPrompts(
  config: JsonRecord,
  prdPath: string,
  mergedPath: string,
  outPath: string,
  cwd = '.',
): JsonRecord[] {
  const specId = pyStr(config._spec_id ?? '')
  const specsDir = pyStr(config.specs_dir ?? '')
  const preReport = join(specsDir, `pre-review-report-${specId}.md`)
  const postReport = join(specsDir, `review-report-${specId}.md`)
  const reviews: Array<{ mode: string; description: string; prd_file: string; merged_file: string; output_file: string }> = [
    {
      mode: 'pre',
      description: 'RQ-2(正确性) / RQ-3(一致性) / RQ-4(合规) — 与 Generate 并行',
      prd_file: '',
      merged_file: mergedPath,
      output_file: preReport,
    },
    {
      mode: 'post',
      description: 'RQ-1(完整性) / RQ-5(OI审查) / RQ-6(格式) / RQ-7(OI完整性) / RQ-8(反臆造鉴伪·D2) / RQ-9(一致性增强·D4) / RQ-11(三通道处置复核) — Generate 完成后',
      prd_file: prdPath,
      merged_file: mergedPath,
      output_file: postReport,
    },
  ]
  const prompts: JsonRecord[] = []
  for (const rev of reviews) {
    const prompt = `${INLINE_RULES}

## Agent 定义文件（必须先 Read）
Read: ${AGENT_REVIEW}

## 数据源文件（必须 Read）
Read: ${rev.merged_file}          ← prd-merged.md（需求条目全量数据）
${rev.prd_file ? `Read: ${rev.prd_file}          ← PRD 文件（完整规格书）` : ''}

## 实例参数

- mode: ${rev.mode}
- prd_file: ${rev.prd_file || '（pre 模式不依赖 PRD）'}
- merged_file: ${rev.merged_file}
- output_file: ${rev.output_file}
- spec_id: ${specId}

## 执行要求

按 Agent 文件 ${rev.mode} 模式执行：
${rev.description}

对每个 finding 分析根因归属阶段，标注 [REVIEW-ESCALATED]。

## 返回格式

完成后返回结构化 JSON：
{
  "mode": "${rev.mode}",
  "output_file": "${rev.output_file}",
  "rq_results": {},
  "findings_count": <N>,
  "auto_fixable_count": <N>,
  "escalated_count": <N>,
  "final_verdict": "passed" | "completed_with_warnings" | "escalated"
}
`
    prompts.push({ mode: rev.mode, prompt })
  }
  writeJsonOut(outPath, prompts, cwd)
  return prompts
}

function buildDomainWhitelist(config: JsonRecord, anchorIndexPath: string, cwd = '.'): JsonRecord[] {
  const whitelist: JsonRecord[] = []
  for (const code of F_DOMAIN_ORDER) {
    whitelist.push({
      type_code: 'F',
      domain_code: code,
      domain_name: Object.hasOwn(F_DOMAIN_NAMES, code) ? F_DOMAIN_NAMES[code] : code,
      description: Object.hasOwn(F_DOMAIN_DESC, code) ? F_DOMAIN_DESC[code] : '',
    })
  }
  if (anchorIndexPath && existsSync(resolve(cwd, anchorIndexPath))) {
    let anchorIndexDoc: JsonRecord
    try {
      anchorIndexDoc = asRecord(JSON.parse(readUtf8(resolve(cwd, anchorIndexPath))))
    } catch (_error) {
      anchorIndexDoc = {}
    }
    const seen = new Set<string>()
    for (const domRaw of asArray(anchorIndexDoc.domains)) {
      const dom = asRecord(domRaw)
      const tc = pyStr(dom.type_code ?? '')
      const code = pyStr(dom.domain_code ?? '')
      if (!['P', 'H', 'M', 'T', 'R'].includes(tc) || !code) continue
      const key = `${tc}:${code}`
      if (seen.has(key)) continue
      seen.add(key)
      whitelist.push({
        type_code: tc,
        domain_code: code,
        domain_name: Object.hasOwn(dom, 'domain_name') ? dom.domain_name : code,
        description: Object.hasOwn(dom, 'description') ? dom.description : '',
      })
    }
  }
  for (const ov of asArray(asRecord(config.domain_judge).whitelist_overlay)) {
    whitelist.push(ov as JsonRecord)
  }
  if (!whitelist.some(w => w.type_code === 'F')) {
    throw new Error(
      '[U-01] domain-judge 白名单缺 F 域——init_from_anchor_index 未生效'
      + '（检查 config.anchor_templates 与 product_type），拒绝生成残缺白名单 prompt',
    )
  }
  return whitelist
}

function entryId(e: JsonRecord): string {
  return pyStr(e.temp_id || e.req_id || field(e, 'name', ''))
}

function renderDomainWhitelist(whitelist: readonly JsonRecord[]): string {
  const lines = ['| type | domain_code | domain_name | description |', '|---|---|---|---|']
  for (const w of whitelist) {
    lines.push(`| ${pyStr(w.type_code)} | ${pyStr(w.domain_code)} | `
      + `${pyStr(w.domain_name)} | ${pyStr(w.description)} |`)
  }
  return lines.join('\n')
}

function renderJudgeEntries(entries: readonly JsonRecord[]): string {
  const blocks: string[] = []
  for (const e of entries) {
    const title = pyStr(e.name || e.title || '')
    const desc = pyStr(e.description || '')
    const src = pyStr(e.source_text || '').slice(0, 300)
    blocks.push(
      `### [${entryId(e)}]\n`
      + `- title: ${title}\n`
      + `- description: ${desc.slice(0, 200)}\n`
      + `- source_text: ${src}`,
    )
  }
  return blocks.join('\n\n')
}

/**
 * Generate Domain-Judge worker prompts for unanchored entries.
 * @param config - loaded pipeline config.
 * @param mergedPath - prd-merged.md path for post-merge mode.
 * @param partialDir - partial-extract directory for pre-merge mode.
 * @param anchorIndexPath - anchor_index.json path.
 * @param outPath - output prompt JSON path.
 * @param cwd - workspace root.
 * @returns prompt records.
 */
export function genDomainJudgePrompts(
  config: JsonRecord,
  mergedPath = '',
  partialDir = '',
  anchorIndexPath = '',
  outPath = '',
  cwd = '.',
): JsonRecord[] {
  let entries: JsonRecord[] = []
  if (partialDir && existsSync(resolve(cwd, partialDir)) && statSync(resolve(cwd, partialDir)).isDirectory()) {
    entries = extractUnanchoredFromPartials(resolve(cwd, partialDir), cwd)
  } else if (mergedPath && existsSync(resolve(cwd, mergedPath))) {
    entries = extractUnanchoredFromMerged(readUtf8(resolve(cwd, mergedPath)))
  }
  const seenIds = new Map<string, JsonRecord>()
  for (const e of entries) {
    const id = entryId(e)
    if (!seenIds.has(id)) seenIds.set(id, e)
  }
  entries = [...seenIds.values()]
  let aidxPath = anchorIndexPath
  if (!aidxPath) aidxPath = join(pyStr(config.extracted_dir ?? ''), 'anchor_index.json')
  const whitelist = buildDomainWhitelist(config, aidxPath, cwd)
  const dj = asRecord(config.domain_judge)
  const batchSize = toInt(truthyOr(dj.batch_size, 20), 20)
  const threshold = toFloat(truthyOr(dj.confidence_threshold, 0.70), 0.70)
  const resultsDir = pyTruthy(dj.results_dir)
    ? pyStr(dj.results_dir)
    : join(pyStr(config.extracted_dir ?? ''), 'domain_judge_results')
  const prompts: JsonRecord[] = []
  for (let start = 0, i = 1; start < entries.length; start += batchSize, i += 1) {
    const batch = entries.slice(start, start + batchSize)
    const bid = String(i).padStart(2, '0')
    const outputPath = join(resultsDir, `domain_judge_${bid}.json`)
    const entryIds = batch.map(entryId)
    const prompt = `${INLINE_RULES}

${JUDGE_ROLE}

## 域白名单（必须严格从中选域，禁止臆造新域）
${renderDomainWhitelist(whitelist)}

## 待判条目（${batch.length} 条）
${renderJudgeEntries(batch)}

## 实例参数
- batch_id: ${bid}
- spec_id: ${pyStr(config._spec_id ?? '')}
- entry_count: ${batch.length}
- confidence_threshold: ${pyStr(threshold)}
- output_path: ${outputPath}
- judge_only: true

## 执行要求
按 Agent 文件 Step 4.2b「批量归域 judge 模式」执行（judge_only=true）：逐条语义归域（严格从域白名单选域）→ Write 结果 JSON 到 output_path → 自检（每条域码在白名单内/confidence 0~1/reason 非空，reason 禁英文引号）→ 返回元数据 JSON。

## 返回格式
{"batch_id": "${bid}", "judged_count": <N>, "low_confidence_count": <N>, "output_file": "${outputPath}", "status": "completed"}`
    prompts.push({ batch_id: bid, entry_ids: entryIds, output_path: outputPath, prompt })
  }
  if (outPath) writeJsonOut(outPath, prompts, cwd)
  return prompts
}

/**
 * Generate adversarial supplemental extraction prompts from a supplement plan.
 * @param config - loaded pipeline config.
 * @param planPath - supplement_plan.json path.
 * @param outPath - output prompt JSON path.
 * @param shardSize - anchors per prompt shard.
 * @param cwd - workspace root.
 * @returns prompt records.
 */
export function genSupplementPrompts(
  config: JsonRecord,
  planPath: string,
  outPath = '',
  shardSize = 5,
  cwd = '.',
): JsonRecord[] {
  const plan = asRecord(JSON.parse(readUtf8(resolve(cwd, planPath))))
  const missing = asArray(plan.missing).map(asRecord)
  const specId = pyStr(config._spec_id ?? '')
  const partialDir = join(pyStr(config.extracted_dir ?? ''), 'partial')
  const prompts: JsonRecord[] = []
  let shardIndex = 0
  for (let start = 0; start < missing.length; start += shardSize) {
    const shard = missing.slice(start, start + shardSize)
    shardIndex += 1
    const bid = `supplement-${String(shardIndex).padStart(2, '0')}`
    const outputPath = join(partialDir, `partial-extract-${bid}.md`)
    const rows: string[] = []
    for (const a of shard) {
      const hints = asArray(a.source_hints).map(pyStr)
      const hintS = hints.length > 0 ? hints.slice(0, 4).join('; ') : '（未提供，需按 keywords 自行检索 parsed/）'
      rows.push(
        `| ${pyStr(a.anchor_id || '')} | ${pyStr(a.type_code || '')}:${pyStr(a.domain || '')} `
        + `| ${pyStr(a.name || '')} | ${asArray(a.keywords).map(pyStr).join(', ')} | ${hintS} |`,
      )
    }
    const table = rows.join('\n')
    const directive = missing.length > 0 ? pyStr(missing[0]?.backfill_directive || '') : ''
    const anchorIds = shard.map(a => pyStr(a.anchor_id ?? ''))
    const prompt = `${INLINE_RULES}

## 任务性质（Step 6d 对抗性补提取 · UNIF-05 三重基准闭环）

\`supplement-plan\` 判定下列锚点**强命中但未覆盖**，且首轮 Skip 用的是
\`weak_signal\` / \`non_function\` 且 **\`covered_by\` 为空**（= 无效 skip，视同漏提）。

你的职责是**回源对抗性复核**，逐锚点**三选一**：

- **(A) 确实有需求** → 提取为正式条目（带 anchor_id + derived_from 溯源）
- **(B) 确实被别的条目覆盖** → 写**有效**结构化 skip：\`reason_class: duplicate_covered\`，
  \`covered_by\` 必须指向**一个真实存在且已产出条目**的 anchor_id（会被二次核验）
- **(C) 本产品形态不适用**（源文对**该锚点专有关键词零命中**；命中的词全是泛词或异域误配，
  即该锚点描述的东西本产品**根本不存在**）→ 写结构化 skip：
  \`reason_class: not_applicable\`，**必须携 \`evidence\`**（≥20 字，写明"源文何处无此内容 /
  命中词实际属于什么语境"）。
  ⚠️ **(C) 与 (B) 的区别**：(B) 是"内容存在、已被别处承载"；(C) 是"内容根本不存在"。
  ⚠️ **不许用 (C) 逃避提取** —— (C) 会被单列成 \`waived_not_applicable\` 账目并纳入 RQ-11 抽检。

> ⚠️ 仍**禁止**用 \`weak_signal\` / \`out_of_scope\` 搪塞 —— 这正是被判 force_backfill 的原因。
> 若结论确为"形态不适用"，请走 **(C)** 并给出证据，而不是弱化标签。

**通用指令（来自 supplement-plan）**：${directive}

## Agent 定义文件（必须先 Read）
Read: ${AGENT_EXTRACT}

## 待补提锚点（${shard.length} 个）

| anchor_id | 域 | 名称 | 源文关键词 | 源文线索 |
|---|---|---|---|---|
${table}

## 实例参数

- batch_id: ${bid}
- spec_id: ${specId}
- output_path: ${outputPath}
- partial_dir: ${partialDir}

## 执行要求

1. Read: \`${join(pyStr(config.extracted_dir ?? ''), 'anchor_index.json')}\`
   —— 取上表各 anchor_id 的条目（\`value_anchors\` 用于校验、\`_domain\`/\`_type_code\` 用于类型判定）
2. 回源检索：在 \`${field(config, 'parsed_dir', 'project/inputs/parsed')}\` 下按上表关键词逐锚点找证据
   （优先源文线索列；无线索时自行 grep）
3. 逐锚点裁决（A 出条目 / B 有效 covered_by / C 形态不适用携证据豁免），产出上述 output_path（YAML frontmatter 格式）
4. **G5 自检（强制）**：
   \`python3 ${PKG_ROOT}/scripts/pipeline.py extract-file
    --config ${field(config, '_config_path', 'project/inputs/clarify/prd/prd-pipeline-config.yaml')}
    --partial ${outputPath}\`
   要求 rc=0；rc=1 则按报告修复后重跑。
   （F-15 起 supplement 文件已豁免 hitmap 守卫）

## 返回格式

完成后返回结构化 JSON：
{
  "batch_id": "${bid}",
  "anchors": ${jsonStringArray(anchorIds)},
  "entries_created": <N>,
  "valid_skips": <N>,
  "waived_not_applicable": <N>,
  "per_anchor": [{"anchor_id": "...", "verdict": "entry|duplicate_covered|not_applicable", "covered_by": "<anchor_id or empty>", "evidence": "<走 C 出口时必填：源文何处无此内容 / 命中词实际属于什么>", "reason": "<一句话>"}],
  "self_check": {"passed": true/false},
  "status": "completed" | "failed_self_check"
}`
    prompts.push({
      batch_id: bid,
      anchors: anchorIds,
      output_path: outputPath,
      prompt,
    })
  }
  if (outPath) writeJsonOut(outPath, prompts, cwd)
  return prompts
}

/** Alias of {@link genExtractPrompts} using the original script name. */
export const gen_extract_prompts = genExtractPrompts

/** Alias of {@link genGeneratePrompts} using the original script name. */
export const gen_generate_prompts = genGeneratePrompts

/** Alias of {@link genReviewPrompts} using the original script name. */
export const gen_review_prompts = genReviewPrompts

/** Alias of {@link genDomainJudgePrompts} using the original script name. */
export const gen_domain_judge_prompts = genDomainJudgePrompts

/** Alias of {@link genSupplementPrompts} using the original script name. */
export const gen_supplement_prompts = genSupplementPrompts

/** Exported prompt templates/constants for focused tests. */
export const workerPromptConstants = {
  AGENT_EXTRACT,
  AGENT_GENERATE,
  AGENT_REVIEW,
  AGENT_MERGE_JUDGE,
  PKG_RESOURCE_TABLE,
  JUDGE_ROLE,
  INLINE_RULES,
}
