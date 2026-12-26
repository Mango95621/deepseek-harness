/**
 * swe-analysis dispatch strategy: deterministically render per-domain worker
 * prompts into worker_prompts.json (the dispatch action itself stays agent-side).
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/analysis/dispatch-domain-parallel
 */

import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import {
  ANSWERED_DECISIONS_PATH,
  DEFAULT_PRD_ID_PATTERN,
  PRE_CLARIFY_PATH,
  asArray,
  asRecord,
  autoAttachPreClarify,
  deriveSpecId,
  errorMessage,
  existsAt,
  isRecord,
  jsonPretty,
  loadConfig,
  normalizePath,
  pyName,
  pySplitLines,
  pyTruthy,
  readTextAt,
  resolvePrdPath,
  type JsonRecord,
} from './swr-io.ts'

/** Model-facing description of the worker prompt generator. */
export const description = 'swe-analysis worker prompts（旧 gen-worker-prompts）'

/** Operation parameters mirroring the original CLI flags. */
export const parameters = {
  config: {
    type: 'string',
    required: true,
    description: 'swe-swr-config.yaml 路径（= 本步 io.inputs.config）',
  },
  prdIndex: {
    type: 'string',
    required: true,
    description: 'prd_index.json 路径（= 本步 io.inputs.prd_index）',
  },
  out: {
    type: 'string',
    required: true,
    description: 'worker_prompts.json 输出路径（= io.outputs.worker_prompts）',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

function strVal(value: unknown): string {
  return typeof value === 'string' ? value : value === null || value === undefined ? '' : String(value)
}

function resolveTemplatePath(cwd: string): string {
  const moduleFile = fileURLToPath(import.meta.url)
  const p0 = dirname(moduleFile)
  const p1 = dirname(p0)
  const p2 = dirname(p1)
  const p3 = dirname(p2)
  const candidates = [
    resolve(cwd, '.agents/skills/yxspec-swe-analysis/templates/sw-srs.md.tpl'),
    resolve(cwd, 'project/traceability/mounts/templates/sw-srs.md.tpl'),
    resolve(cwd, 'yxspec-skills/yxspec/yxspec-swe-analysis/templates/sw-srs.md.tpl'),
    join(p1, 'templates', 'sw-srs.md.tpl'),
    join(p2, 'templates', 'sw-srs.md.tpl'),
    join(p3, 'templates', basename(p1), 'sw-srs.md.tpl'),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return normalizePath(candidate)
  }
  return normalizePath(join(p1, 'templates', 'sw-srs.md.tpl'))
}

function preClarifySection(cwd: string): string {
  const sources: string[] = []
  if (existsAt(cwd, ANSWERED_DECISIONS_PATH)) {
    sources.push(`  - \`${normalizePath(ANSWERED_DECISIONS_PATH)}\`（澄清答案，机读可信）`)
  }
  if (existsAt(cwd, PRE_CLARIFY_PATH)) {
    sources.push(`  - \`${normalizePath(PRE_CLARIFY_PATH)}\`（项目手写架构级约束）`)
  }
  if (sources.length === 0) return ''
  return `\n\n【V2.7/B3 最高优先级约束】
- **约束源（存在即必读，缺失跳过）**：
${sources.join('\n')}
- **优先级**：约束源 > PRD > 原始文档
- **冲突处置**：PRD与约束源矛盾时，保留SWR但标题追加 \` [PRD描述与实际需求不符，无需实现]\`；
  answered-decisions.md 的"决策"为澄清后权威结论，对应 CLQ-id 须标注到受影响 SWR
- **详细规则**：见 Agent 第一原则2(冲突仲裁) + 第一原则24(标注格式)
- **brief §1.A 仅含路径引用和规则说明**，Worker **必须**直接 Read 上述现存文件获取完整约束内容
`
}

function swrRoot(projectCfg: JsonRecord): string {
  const root = 'project/inputs/extracted/swe-swr'
  const track = (pyTruthy(projectCfg.track) ? String(projectCfg.track) : '').trim()
  return track ? `${root}/${track}` : root
}

function buildPrompt(
  domainDef: JsonRecord,
  projectCfg: JsonRecord,
  prdIdPattern: string,
  cwd: string,
  briefDirArg?: string,
): string {
  const briefDir = briefDirArg ?? swrRoot(projectCfg)
  const shardId = strVal(domainDef.id)
  const hyphen = shardId.indexOf('-')
  const n = hyphen >= 0 ? shardId.slice(hyphen + 1) : shardId
  const safeN = Array.from(n).filter(ch => /[\p{L}\p{N}]/u.test(ch)).join('')
  const prdFile = strVal(projectCfg.prd_file)
  const prdFilename = pyName(prdFile)
  const constraintFocus = 'constraint_focus' in domainDef
    ? (domainDef.constraint_focus === null || domainDef.constraint_focus === undefined
      ? 'None'
      : String(domainDef.constraint_focus))
    : '（本域无项目特殊约束）'
  const constraintFocusIndented = pySplitLines(constraintFocus)
    .map(line => `   ${line}`)
    .join('\n')
  const prdIds = asArray(domainDef.prd_ids).map(strVal)
  const specId = pyTruthy(projectCfg.spec_id)
    ? strVal(projectCfg.spec_id)
    : deriveSpecId(cwd)
  const briefPath = `${briefDir}/swe-swr-brief-${shardId}.md`
  const outputPath = `${briefDir}/swe-swr-partial-${shardId}.md`
  const summaryPath = `${briefDir}/swe-swr-partial-${shardId}-summary.md`
  const prdIdList = prdIds.join(', ')
  const prdCount = prdIds.length
  const templatePath = resolveTemplatePath(cwd)
  const preClarify = preClarifySection(cwd)
  const domainName = strVal(domainDef.name)

  return `你是 SWE.1 软件需求分析 Worker（PRD直达版 V2.13），处理 ${shardId} ${domainName}。

【运行参数】
- shard_id: ${shardId}
- domain_name: ${domainName}
- target_spec_id: ${specId}
- brief_path: ${briefPath}
- output_path: ${outputPath}
- summary_path: ${summaryPath}
- template_path: ${templatePath}（仅供参考字段名清单；严禁参考字段顺序，产出格式以 Agent Step 4 为准）
- temp_id_prefix: d${safeN}-SWR（其中 ${safeN} = shard_id 去除 "domain-" 前缀的纯字母数字，如 domain-1→1, domain-10a→10a）
- prd_filename: ${prdFilename}
- prd_id_pattern: ${prdIdPattern}
- prd_id_list: ${prdIdList}（共 ${prdCount} 条，必须 1:1 覆盖）
${preClarify}
【本域特殊约束 — 来自项目配置 \`constraint_focus\` 字段】
${constraintFocusIndented}

【执行指令 — Agent system prompt (swe-analysis-worker.md V2.13) 中的**全部第一原则（含 12a~12e 子规则）具有同等约束力**，无额外优先级或免除项。以下为执行流程要点，详细原文以 Agent 第一原则为准。】

1. **必读 brief**：${briefPath}（brief §1.A 含 pre-clarify 注入段，brief §2 含原始文档路径索引 + 锚点速查表）

2. **完整执行流程**：严格遵守 Agent 定义的 Step 1~6（输入加载 → 原始文档读取 → 需求分解 → 产出生成 → 自检 C1~C28 → 返回摘要）

3. **产出文件**：
   - ${outputPath}（含元信息 + FUN/IF 两章）
   - ${summaryPath}（仅 §SUMMARY 抽出，独立文件）

4. **【V2.8 强制】Body 字段自包含 — 禁止跨 SWR 跳转**：
   以下 body 字段**绝对禁止**写入跨 SWR 引用（如"见 FUN-xxxx"/"参见 SW-SRS-xxx"/"[SW-SRS-xxx](#...)"）：
   - 功能描述 / 输入信息 / 前置条件 / 处理规则 / 预期输出
   - 流程逻辑 / 异常处理 / 安全要求 / 约束条件 / 性能要求
   仅以下 4 个豁免字段允许跨 SWR 引用：
   - 接口依赖 / 关联需求 / 上层追溯 / 需求来源
   **处理方式**：如需引用其他 SWR 的行为，必须将关键行为+证据**内联**到本字段，
   不得仅写"见 XXX"。如 FUN-A 的异常处理依赖 FUN-B 的检测结果，
   应在 FUN-A 异常处理中简述检测逻辑+证据，而非写"见 FUN-B"。

5. **【V2.9 强制】文档全名强制（规则 12a）**：
   - **所有 body 字段**（功能描述/输入信息/前置条件/处理规则/预期输出/流程逻辑/
     异常处理/安全要求/约束条件/性能要求）以及**需求来源**字段中引用文档时，
     **必须使用 brief §2 文档索引表中的完整文件名**（去除 .md 后缀）
   - **严禁**自行缩写、简化、或使用俗称
   - brief §2 文档索引表中的 \`name\` 列即为每个文档的完整文件名
   - 例：brief §2 给出 \`<产品>_<型号>智能中控产品规格书_V1.0\` →
     ✅ \`<产品>_<型号>智能中控产品规格书_V1.0 §3\`
     ❌ \`产品规格书 §3\` / \`规格书 §3\`

6. **【V2.13 A 方案：UI+UE 界面双树事实源】—— 若 brief §2 文档索引表含 parsed_ui_ue 下的文档（\`purpose\` 含"UE 界面行为事实源"或"UI 界面外观权威源"），执行：**
   - **识别**：\`purpose\` 含"UE 界面行为事实源"的文档（\`…/parsed_ui_ue/**/ue/*.md\`）承载
     界面**行为**（显示条件/用户操作/界面跳转/形态切换）；\`purpose\` 含"UI 界面外观权威源"
     的文档（\`…/parsed_ui_ue/**/ui/*.md\`）是界面**外观的唯一权威引用**（布局/元素/切图对应）。
     挂载本域即代表该功能的界面呈现需要 UI/UE 细节，**必须 Read**（仅当你确定本域纯协议/无界面时可跳过，否则必读）。
   - **提取映射**：UE 篇是行为事实源（非需求主源），供补充可验证语句：
     · 显示条件 → SWR 的 when 子句（当…显示/隐藏）
     · 用户操作 → SWR 的 触发→结果（如 按键短按+ → 左侧滑出菜单）
     · 界面跳转/形态切换 → SWR 状态迁移需求
     UI 篇提供外观验收依据（元素构成/切图名），坐标/切图以 UI 篇原文为准，禁止臆造界面数值。
   - **追溯**：SWR \`derived_from\` 主链仍指向 PRD 条目（权威），UI/UE 篇追加为界面事实来源。
   - 逐个核对：纯协议交互（报文收发/信号解析/校验）与纯配置字使能位（不涉界面呈现）的 FUN、以及 IF 接口条目，不强制挂 UI/UE（保留协议文档来源即可）。若某挂载 UI/UE 文档与本域 SWR 语义确实无关，在 §SUMMARY 的 \`raw_docs_read\` 登记并注明 \`uiue_not_cited: [文档名] + 理由\`，禁止静默遗漏。
   - **GAP**：UE 篇【待确认】节内容、或正文行内 \`〔待确认…〕\` 原位标记（uiue-parse 新口径）→ 引用到该事实的
     SWR 标注 \`[UE-GAP]\` 并写 \`[TBD-UNRESOLVED — UE〔待确认〕<屏名> §章节: <摘要>]\`，**禁止用推断补全正文**。
   - **冲突**：PRD 是需求权威，UI/UE 是界面事实；二者冲突以 PRD 为准，UI/UE 差异标 \`[UE-GAP]\`。

7. **【B 方案：音频资源清单】—— 若 brief §2 文档索引表含 \`audio-index.md\`（purpose 含"音频资源清单"），执行：**
   - **识别**：本域为音频相关域，声音报警/提示音播放类 SWR 按各自音频文件名称播放。
   - **引用**：此类 SWR 的「需求来源」/「约束条件」必须引用 \`audio-index.md\` 清单 + \`project/inputs/raw/05_audio/*.mp3/wav\` 实际音频文件（**以 raw 文件为权威**，写法 \`[fault.mp3 故障提示](<../../inputs/raw/05_audio/fault.mp3>)\`——文件名以 audio-index.md 实际登记为准，此处仅为格式示例）。
   - **映射**：场景 ↔ 音频文件映射见 audio-index.md（以清单实际登记为准，禁止臆造文件名）。
   - **反例**：纯协议交互（如蜂鸣器按 freq/count 驱动的报警接口，不播放具体音频文件）的 SWR 不强制引用音频文件。
   - **幂等/缺失**：\`parsed/05_audio/audio-index.md\` 不存在时跳过本段（不影响纯 PRD/协议流程）。

8. **【V2.13 强制】UI+UE+协议 三源挂钩（规则 12e / 自检 C24 / 校验 V36）**：
   - **界面显示类判定（满足其一即判）**：FUN 标题含 显示/表/灯/图标/进度条/面板/菜单/界面/
     提示/弹窗/状态栏/顶栏/底栏/指示灯/电量表/车速表/胎压/里程/倒计时；
     或正文涉及 界面坐标/显示条件/用户操作/界面跳转/图标可见性/界面状态切换。
   - **每条界面显示类 FUN 的「需求来源」必须三链并列**：
     ① UE 链接（\`…/parsed_ui_ue/**/ue/*.md\`，界面行为事实）
     ② UI 链接（\`…/parsed_ui_ue/**/ui/…\`，界面外观唯一权威引用）
     ③ 协议来源链接（brief §2 中非 UIUE 的协议/接口文档 + §章节号，触发信号事实）
   - **「处理规则」必须写明触发链**：协议信号（信号名/报文字段/取值，§协议章节）→
     UE 行为（显示条件成立/界面切换，§UE 章节）→ UI 呈现状态。
     例：\`CAN 扩展帧 0x18FF35A6 Byte3 bit1=1（协议矩阵 §表A.5）→ 充电插枪显示条件成立
    （充电界面 UE 篇 §三）→ 充电图标可见（充电界面 UI 篇 §2）\`。
   - **[UI-LOCAL 逃生口]**：确属纯本地行为、无协议触发的界面（如开机动画帧播放），
     在「约束条件」注明 \`[UI-LOCAL — 无协议触发]\` + 简述本地逻辑，**并将该 SWR 临时编号
     登记进 §SUMMARY 的 \`ui_local: [...]\` 清单**。该清单进入 verify 报告，由
     review 的 CHK-UI-LOCAL 人工逐条终审——Worker 只能标注，不能自我豁免。
   - **反例**：纯协议 FUN（报文收发/校验，不涉界面呈现）与 IF 条目不强制三源。

开始执行。

【V2.17 闭环 1：触发源必须结构化（硬 fail）】
- 每条 SWR 新增第 16 个字段 \`**触发源**\`，放**可机检 token**：\`BUS/MSG/SIGNAL\` 或 \`BUS/MSG\`
  （BUS 取协议 JSON 文件名前缀，如 CAN/BLE/UART/TPMS；MSG/SIGNAL 用 \`project/specs/protocols/*.json\` 里的原文名）
- 界面显示类 FUN 与任何外部信号驱动的 FUN **必须**填；纯本地行为填 \`N/A\` 并在「约束条件」标 \`[UI-LOCAL — 无协议触发]\`
- token 记不准就去 Read 协议原文取原名，**禁止拼一个像的**——V38 会逐个解析，解析不到即 fail
- 「处理规则」照旧写人读的触发链散文；「触发源」放机读 token，两者并存
- 详细规则见 Agent 第一原则 26

【V2.18 端到端信号链路五段（硬 fail — C26）】
- 凡跨处理器数据流（MCU↔MPU）或外部输入信号（CAN/按键/AD/传感器/电源）的 FUN，「处理规则」必须五段齐全：
  ①输入源（MCU 侧引脚逻辑名查 MCU-IO 表 / CAN 报文 ID；MPU 侧业务事件）→
  ②传输通道与协议（**命令类型码 0x..+方向+§章节锚**，如「上行 0x55 GPIO 输入信号上报（协议 §6.3.1）」；物理层 §3）→
  ③本侧接收/采集机制（MPU：UART 收帧→校验→按命令类型分发，§4 工作流程；MCU：中断/轮询采集→组帧→发送重发）→
  ④处理逻辑 → ⑤输出去向（MPU 界面锚 UE/UI 屏元素链接；MCU 锚 GPIO 执行/回执）
- **禁止**只写"通过串口发给对方"这类无命令码的含糊链路——C26 自检逐条扫命令码+§锚+去向锚，缺段即 FAIL_C26
- 同一信号两轨命令码必须一致（跨轨追溯接口点）
- 详细规则与示例见 Agent 第一原则 27

【V2.20 UIUE 交互单元闭环（硬 fail — C28 / V43~V45）—— brief §2.4 存在才适用】
- §2.4 列出本域必承接的交互单元 UXU；每个 UXU 的主 REQ、完整交互链（①触发 ②本侧处理 ③通道 token ④对端效果
  ⑤界面反馈 ⚠异常）、事实原文与 UE 出处在 §2.4 引言给出的 \`uiue_link_matrix.json\` 的 \`units[<UXU>]\`——**逐条 Read 后承接**
- 每个 UXU 被 ≥1 条 SWR 承接，承接的 SWR 同时满足：
  ① 「需求来源」含 \`[UXU-xxxx]\` + 该 UXU 的 UE 出处链接；
  ② 「处理规则」含交互链块 \`【交互链 UXU-xxxx、UXU-yyyy】 ①触发：… ②本侧处理：… ③通道：<token> ④对端效果：… ⑤界面反馈：…\`，
     以矩阵 chains 为准细化（补取值依据/时序/边界/失败处理），不得弱化、改通道、删分支；矩阵 \`TBD:\` 转写为 \`[TBD-UNRESOLVED — …]\`；
  ③ 「上层追溯」含该 UXU 的矩阵主 REQ（prd[0]）；④ 入站信号驱动的「触发源」写协议 token
- 写需求时要让人读出「点哪个按钮 → 发什么报文/命令/字段=值 → 谁产生什么效果 → 界面怎么回显、失败怎么办」
- 不承接的 UXU 必须在 §SUMMARY 写 \`uxu_not_carried: [UXU-xxxx: 理由]\`；prd_gap 单元见 Agent 第一原则 12g
- ③ token 自检：\`python3 project/traceability/mounts/scripts/uiue-link-merge.py --resolve "<token>"\`
- 详细规则见 Agent 第一原则 12g
`
}

/**
 * Build prompts for all domains.
 * @param projectCfg - loaded config.
 * @param prdIdPattern - PRD-ID pattern.
 * @param cwd - workspace root.
 * @returns `{shard_id, domain_name, prompt}` records.
 */
export function buildAllPrompts(
  projectCfg: JsonRecord,
  prdIdPattern: string,
  cwd: string,
): Array<{ shard_id: string; domain_name: string; prompt: string }> {
  const domains = asArray(projectCfg.domains).map(asRecord)
  return domains.map(dom => ({
    shard_id: strVal(dom.id),
    domain_name: strVal(dom.name),
    prompt: buildPrompt(dom, projectCfg, prdIdPattern, cwd),
  }))
}

/**
 * Render worker prompts for every domain into worker_prompts.json.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed JSON, and the result payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const cwd = ctx.cwd
  const result: { ok: boolean; stats: Record<string, unknown>; issues: string[] } = {
    ok: false,
    stats: {},
    issues: [],
  }
  const finish = (exitCode: number): ScriptResult => ({
    exitCode,
    output: jsonPretty(result),
    data: result,
  })
  let cfg: JsonRecord
  try {
    cfg = loadConfig(args.config, cwd)
  } catch (error) {
    result.issues.push(`config 装载失败: ${errorMessage(error)}`)
    return finish(1)
  }
  let prdIndex: JsonRecord
  try {
    const parsed: unknown = JSON.parse(readTextAt(cwd, args.prdIndex))
    if (!isRecord(parsed)) throw new TypeError('prd_index root is not an object')
    prdIndex = parsed
  } catch (error) {
    result.issues.push(`prd_index 装载失败: ${errorMessage(error)}（先跑 parse-prd 步）`)
    return finish(1)
  }
  if (asArray(cfg.domains).length === 0) {
    result.issues.push('config 无 domains——无 worker prompt 可生成')
    return finish(1)
  }

  autoAttachPreClarify(cfg, cwd)
  cfg.prd_file = resolvePrdPath(cfg, cwd)
  const pattern = pyTruthy(prdIndex.prd_id_pattern)
    ? String(prdIndex.prd_id_pattern)
    : DEFAULT_PRD_ID_PATTERN
  const prompts = buildAllPrompts(cfg, pattern, cwd)

  const outDisplay = normalizePath(args.out)
  mkdirSync(resolve(cwd, dirname(outDisplay)), { recursive: true })
  writeFileSync(resolve(cwd, outDisplay), JSON.stringify(prompts, null, 2), 'utf8')
  result.ok = true
  result.stats = {
    out: outDisplay,
    prompts: prompts.length,
    shard_ids: prompts.map(item => item.shard_id),
    pre_clarify_attached: Boolean(cfg._pre_clarify_present),
    template: resolveTemplatePath(cwd),
  }
  return finish(0)
}
