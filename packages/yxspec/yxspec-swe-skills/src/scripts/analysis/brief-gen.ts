/**
 * Deterministic per-domain worker brief generator.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/analysis/brief-gen
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import {
  ANSWERED_DECISIONS_PATH,
  DEFAULT_PRD_ID_PATTERN,
  PRE_CLARIFY_PATH,
  asRecord,
  isRecord,
  normalizePath,
  posixPath,
  pyName,
  pySplitLines,
  pyStem,
  pyTruthy,
  readTextAt,
  type JsonRecord,
} from './swr-io.ts'

/** ASIL-A safety keywords. */
export const SAFE_KW = ['安全', '加密', '鉴权', '互认', '授权', '证书', '密钥',
  '防篡改', '防重放', '锁车', '失效', '降级']

/** ASIL-A legal keywords. */
export const LEGAL_KW = ['GB', '法规', '强制']

/** Header inserted before the shared project constraints. */
export const SHARED_CONSTRAINT_HDR = `**【本项目特殊约束 — 由项目配置文件 \`constraint_focus\` 字段注入】**

以下为针对本域裁剪的具体约束文本，Worker 在分解 SWR 时必须全文遵守：`

/** Worker execution-rules pointer and self-check summary. */
export const V18_RULES = `### Worker 执行规则

**权威规则**：Agent 系统 prompt（swe-analysis-worker.md V2.13.2）的 26 条第一原则；本 brief 只承载**本域实例化参数**（编号前缀、PRD 清单、constraint_focus），不重述通用规则正文。

**自检清单**：Agent Step 5 C1~C25（与 Agent「失败策略」分级一致）：
- **硬 fail**（必须全 PASS 才能返回）：C1 字段完整 / C1b 无私有字段 / C2 上层追溯 / C3 ASIL / C4 编号格式 / C7 需求来源字段 / C8 orphan / C12 FUN 字段矩阵 / C15 PRD 覆盖 / C16 IF 功能描述 / C20 接口依赖短形式 / C21 废弃类别
- **warn**（修正后重检，不强制阻断返回）：C5 空描述 / C6 体量 / C9 brief 残留 / C10 来源链接 / C11 派生覆盖 / C13 反臆造 / C14 参数证据 / C17 章节白名单 / C18 数值一致性 / C19 body 自包含 / C22 pre-clarify 标注
`

function strVal(value: unknown): string {
  return typeof value === 'string' ? value : value === null || value === undefined ? '' : String(value)
}

function pyStrValue(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  return String(value)
}

function charLen(value: string): number {
  return Array.from(value).length
}

function charSlice(value: string, start: number, end: number): string {
  return Array.from(value).slice(start, end).join('')
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Infer an ASIL hint from entry keywords.
 * @param entry - PRD entry record.
 * @returns ASIL-A or QM.
 */
export function asilHint(entry: JsonRecord): string {
  const desc = `${strVal(entry.description)} ${strVal(entry.title)} ${strVal(entry.name)}`
  if (LEGAL_KW.some(keyword => desc.includes(keyword))) return 'ASIL-A'
  if (SAFE_KW.some(keyword => desc.includes(keyword))) return 'ASIL-A'
  return 'QM'
}

/**
 * Load the pre-clarify constraint file content when present.
 * @param cwd - workspace root.
 * @returns trimmed content, or null.
 */
export function loadPreClarifyContent(cwd: string): string | null {
  try {
    const content = readTextAt(cwd, PRE_CLARIFY_PATH)
    return content.trim()
  } catch (_error) {
    // Missing or unreadable pre-clarify files are treated as absent.
    return null
  }
}

function constraintSources(cwd: string): Array<[string, number, string]> {
  const sources: Array<[string, number, string]> = []
  try {
    const text = readTextAt(cwd, ANSWERED_DECISIONS_PATH)
    sources.push([
      normalizePath(ANSWERED_DECISIONS_PATH),
      pySplitLines(text).length,
      '澄清答案（clarify 自动导出，机读可信）',
    ])
  } catch (_error) {
    // Missing or unreadable answered-decisions files are skipped.
    void _error
  }
  try {
    const text = readTextAt(cwd, PRE_CLARIFY_PATH)
    sources.push([
      normalizePath(PRE_CLARIFY_PATH),
      pySplitLines(text).length,
      '项目手写架构级最高约束（可选）',
    ])
  } catch (_error) {
    // Missing or unreadable pre-clarify files are skipped.
    void _error
  }
  return sources
}

/**
 * Render the §1.A highest-priority constraints section.
 * @param cwd - workspace root.
 * @returns markdown section, or empty string when no source exists.
 */
export function preClarifyBlock(cwd: string): string {
  const sources = constraintSources(cwd)
  if (sources.length === 0) return ''
  const srcLines = sources
    .map(([path, lineCount, desc]) => `> - \`${path}\`（约${lineCount}行，${desc}）`)
    .join('\n')
  return `
## §1.A 项目最高优先级约束（V2.6/B3 强制读入）

> **约束源（存在即必读，缺失跳过）**：
${srcLines}
> **优先级**：约束源 > PRD > 原始文档（冲突时一律以约束源为准）
> **冲突处置**：PRD矛盾时保留SWR但标题追加 \` [PRD描述与实际需求不符，无需实现]\`
> **Worker义务**：必须 Read 上述现存文件全文，逐条对照本域 PRD-ID；
>   answered-decisions.md 中"决策"为澄清后的权威结论，对应 CLQ-id 须标注到受影响 SWR。

详细规则见 Agent 第一原则2 + 第一原则24。

---
`
}

/**
 * Render the per-domain PRD requirement table.
 * @param entries - PRD entries from prd_index.json.
 * @param fIds - PRD ids assigned to this domain.
 * @returns markdown table.
 */
export function prdTable(entries: readonly JsonRecord[], fIds: readonly string[]): string {
  const rows = ['| PRD 编号 | 标题 | PRD 锚点 | 描述摘要 | 关联来源 |',
    '|----------|------|---------|---------|----------|']
  const lookup = new Map<string, JsonRecord>()
  for (const entry of entries) lookup.set(strVal(entry.prd_id), entry)
  for (const fid of fIds) {
    const entry = lookup.get(fid)
    if (entry === undefined) {
      rows.push(`| ${fid} | （PRD索引未找到） | — | — | — |`)
      continue
    }
    const desc = strVal(entry.description).replaceAll('\n', ' ').replaceAll('|', '/')
    const descSummary = charSlice(desc, 0, 100) + (charLen(desc) > 100 ? '…' : '')
    const anchor = pyTruthy(entry.anchor) ? strVal(entry.anchor) : ''
    const src = strVal(entry.source)
    const srcShort = [...src.matchAll(/\[([^\]]+)\]/g)].map(match => match[1] ?? '')
    const srcSummary = srcShort.length > 0
      ? charSlice(srcShort[0] ?? '', 0, 60)
      : (src ? charSlice(src, 0, 60) : '—')
    const title = (pyTruthy(entry.title) ? strVal(entry.title) : strVal(entry.name)).replaceAll('|', '/')
    rows.push(`| ${fid} | ${title} | \`#${anchor}\` | ${descSummary} | ${srcSummary} |`)
  }
  return rows.join('\n')
}

/**
 * Render the domain document index table.
 * @param docs - domain docs records.
 * @returns markdown table or placeholder line.
 */
export function docIndexTable(docs: readonly JsonRecord[]): string {
  if (docs.length === 0) return '- （本域无关联文档，请在项目配置中补充）'
  const rows = ['| 文档名 | 用途 | parsed 路径 | raw 路径 | 关联 PRD 条目 | 相关章节 |',
    '|--------|------|-------------|----------|---------------|----------|']
  for (const d of docs) {
    rows.push(
      `| ${strVal(d.name)} | ${strVal(d.purpose)} | `
      + `\`${strVal(d.parsed_path)}\` | `
      + `\`${pyTruthy(d.raw_path) ? strVal(d.raw_path) : '（与 parsed 路径相同或无）'}\` | `
      + `${pyTruthy(d.linked_prd_ids) ? strVal(d.linked_prd_ids) : '全域'} | `
      + `${pyTruthy(d.linked_sections) ? strVal(d.linked_sections) : '（Worker 应逐章节扫描 §2.1 锚点表，至少覆盖核心段落）'} |`,
    )
  }
  return rows.join('\n')
}

/**
 * Render the ASIL derivation table.
 * @param entries - PRD entries.
 * @param fIds - PRD ids assigned to this domain.
 * @returns markdown table.
 */
export function asilTable(entries: readonly JsonRecord[], fIds: readonly string[]): string {
  const lookup = new Map<string, JsonRecord>()
  for (const entry of entries) lookup.set(strVal(entry.prd_id), entry)
  const rows = ['| PRD-ID | 名称 | 推导 ASIL | 依据 |',
    '|--------|------|----------|------|']
  for (const fid of fIds) {
    const entry = lookup.get(fid)
    if (entry === undefined) {
      rows.push(`| ${fid} | （未找到） | QM | — |`)
      continue
    }
    const hint = asilHint(entry)
    const reason = hint !== 'QM' ? '含安全/法规关键词' : '无安全/法规关键词'
    const title = pyTruthy(entry.title) ? strVal(entry.title) : strVal(entry.name)
    rows.push(`| ${fid} | ${title} | ${hint} | ${reason} |`)
  }
  return rows.join('\n')
}

function safeDomainNumber(domainId: string): string {
  const index = domainId.indexOf('-')
  const n = index >= 0 ? domainId.slice(index + 1) : domainId
  const safe = Array.from(n).filter(ch => /[\p{L}\p{N}]/u.test(ch)).join('')
  return safe || 'X'
}

/**
 * Render the §6 output constraints section.
 * @param domainId - domain shard id.
 * @param fIds - PRD ids assigned to this domain.
 * @param constraintFocus - per-domain constraint text.
 * @returns markdown section.
 */
export function outputConstraints(
  domainId: string,
  fIds: readonly string[],
  constraintFocus: string,
): string {
  const safeN = safeDomainNumber(domainId)
  return `## §6 输出约束（本域实例化参数）

> 通用规则（字段定义/类别/追溯格式/反臆造等）以 Agent 25 条第一原则为权威，此处只列**本域实例值**。

- **临时编号前缀**：\`d${safeN}-SWR-{CAT}-T{SEQ:3}\`（{CAT} ∈ FUN/IF；本域编号示例 \`d${safeN}-SWR-FUN-T001\`）
- **PRD 追溯路径前缀**：取本 brief §0 manifest 的 \`prd_link_prefix\` 值（已按 SW-SRS 产出目录计算好，勿臆造）；锚点用 §1 表「PRD 锚点」列的实际值
- **§SUMMARY**：另存到 \`swe-swr-partial-${domainId}-summary.md\`（不追加进 partial 正文）

### 本域特殊约束（来自 project config）

${constraintFocus}

${V18_RULES}

### 本域 PRD 编号清单（产出必须 1:1 覆盖）

${fIds.join(', ')}
`
}

/**
 * Render neighboring-domain summaries.
 * @param domains - all domains from config.
 * @param index - current domain index.
 * @returns markdown list.
 */
export function neighborsBlock(domains: readonly JsonRecord[], index: number): string {
  const parts: string[] = []
  if (index > 0) {
    const prev = domains[index - 1] ?? {}
    parts.push(`- 前域 ${strVal(prev.id)} ${strVal(prev.name)}：${(Array.isArray(prev.prd_ids) ? prev.prd_ids.length : 0)} 条 PRD 需求`)
  }
  if (index < domains.length - 1) {
    const next = domains[index + 1] ?? {}
    parts.push(`- 后域 ${strVal(next.id)} ${strVal(next.name)}：${(Array.isArray(next.prd_ids) ? next.prd_ids.length : 0)} 条 PRD 需求`)
  }
  return parts.length > 0 ? parts.join('\n') : '- 无相邻域'
}

function docAnchorSubsection(domainDef: JsonRecord, docAnchorIndex: JsonRecord | null): string {
  if (docAnchorIndex === null || Object.keys(docAnchorIndex).length === 0) return ''
  const docs = Array.isArray(domainDef.docs) ? domainDef.docs.map(asRecord) : []
  if (docs.length === 0) return ''
  const parts: string[] = ['\n## §2.1 文档章节锚点速查（V2.4 — Worker 必读，防漏章节）\n']
  parts.push(
    '> 本表由 `pipeline build-doc-anchor-index` 预扫产出。'
    + 'Worker 应**逐章节扫描**列出的需求型 H1~H4 章节；'
    + '**不在表内的章节号禁止在「需求来源」字段中引用**'
    + '（如表中只有 §4 而没有 §4.1，请引用 §4 而非自行推断 §4.1）。'
    + '非需求章节（目录/前言/术语等）已自动过滤。\n',
  )
  const documents = isRecord(docAnchorIndex.documents) ? docAnchorIndex.documents : {}
  let foundAny = false
  for (const d of docs) {
    const p = strVal(d.parsed_path) || strVal(d.raw_path) || ''
    const name = pyName(p)
    const infoItem = documents[name]
    if (!isRecord(infoItem) || Object.keys(infoItem).length === 0) continue
    foundAny = true
    const criticalTag = pyTruthy(infoItem.critical) ? ' **[CRITICAL]**' : ''
    parts.push(`\n### ${name}${criticalTag}\n`)
    parts.push('| 章节号 | 标题 | 行号 | level |')
    parts.push('|---|---|---|---|')
    for (const anchorItem of Array.isArray(infoItem.anchors) ? infoItem.anchors : []) {
      const anchor = asRecord(anchorItem)
      const sec = pyTruthy(anchor.section) ? strVal(anchor.section) : '—'
      const title = strVal(anchor.title).replaceAll('|', '/')
      const lineLabel = 'line' in anchor ? pyStrValue(anchor.line) : '?'
      const levelLabel = 'level' in anchor ? pyStrValue(anchor.level) : '?'
      parts.push(`| ${sec} | ${charSlice(title, 0, 60)} | L${lineLabel} | H${levelLabel} |`)
    }
  }
  if (!foundAny) return ''
  return `${parts.join('\n')}\n`
}

function protocolAnchorSubsection(projectCfg: JsonRecord): string {
  const pa = isRecord(projectCfg.protocol_anchors) ? projectCfg.protocol_anchors : {}
  const codes = isRecord(pa.codes) ? pa.codes : {}
  const terms = isRecord(pa.terms) ? pa.terms : {}
  if (Object.keys(codes).length === 0 && Object.keys(terms).length === 0) return ''
  const parts: string[] = ['\n## §2.2 跨域协议锚点速查表（B 阶段 — Worker 必读，防跨域漏引）\n']
  parts.push(
    '> 本表跨所有域共享。如本域 SWR body（功能描述/处理规则/预期输出 等字段）'
    + '出现表中协议码或术语，**必须**在「需求来源」字段引用对应文档章节。\n'
    + '> merger 阶段会自动补全遗漏；verifier V34 拦截剩余漏引。\n',
  )
  const infoField = (info: unknown, key: string): string => {
    const record = asRecord(info)
    return key in record ? pyStrValue(record[key]) : '—'
  }
  if (Object.keys(codes).length > 0) {
    parts.push('\n### 精确协议码（codes — 命中即必引）\n')
    parts.push('| 协议码 | 文档 | 章节 | 标题 |')
    parts.push('|---|---|---|---|')
    for (const [code, info] of Object.entries(codes)) {
      parts.push(`| \`${code}\` | ${infoField(info, 'doc')} | ${infoField(info, 'section')} | ${infoField(info, 'label')} |`)
    }
  }
  if (Object.keys(terms).length > 0) {
    parts.push('\n### 通用术语（terms — 仅当文档未通过 codes 引用时才补）\n')
    parts.push('| 术语 | 文档 | 章节 | 标题 |')
    parts.push('|---|---|---|---|')
    for (const [term, info] of Object.entries(terms)) {
      parts.push(`| \`${term}\` | ${infoField(info, 'doc')} | ${infoField(info, 'section')} | ${infoField(info, 'label')} |`)
    }
  }
  return `${parts.join('\n')}\n`
}

interface CrossHit {
  sec: string
  label: string
  tokens: Set<string>
  prds: Set<string>
}

function crossDocSubsection(
  domainDef: JsonRecord,
  prdIndex: JsonRecord,
  projectCfg: JsonRecord,
): string {
  const pa = isRecord(projectCfg.protocol_anchors) ? projectCfg.protocol_anchors : {}
  const codes = isRecord(pa.codes) ? pa.codes : {}
  const terms = isRecord(pa.terms) ? pa.terms : {}
  if (Object.keys(codes).length === 0 && Object.keys(terms).length === 0) return ''

  const ownDocs = new Set<string>()
  for (const docItem of Array.isArray(domainDef.docs) ? domainDef.docs : []) {
    ownDocs.add(strVal(asRecord(docItem).name).trim())
  }
  const prdIds = Array.isArray(domainDef.prd_ids) ? domainDef.prd_ids.map(strVal) : []
  const prdSet = new Set(prdIds)
  if (prdSet.size === 0) return ''

  const hits = new Map<string, Map<string, CrossHit>>()
  const addHit = (doc: string, info: unknown, keyKind: string, token: string, pid: string): void => {
    const infoRec = asRecord(info)
    const sec = pyTruthy(infoRec.section) ? strVal(infoRec.section) : (('section' in infoRec) ? pyStrValue(infoRec.section) : '—')
    const label = pyTruthy(infoRec.label) ? strVal(infoRec.label) : (('label' in infoRec) ? pyStrValue(infoRec.label) : '—')
    const key = `${sec}\u0000${label}`
    let docMap = hits.get(doc)
    if (docMap === undefined) {
      docMap = new Map()
      hits.set(doc, docMap)
    }
    let hit = docMap.get(key)
    if (hit === undefined) {
      hit = { sec, label, tokens: new Set(), prds: new Set() }
      docMap.set(key, hit)
    }
    hit.tokens.add(`${token}（${keyKind}）`)
    hit.prds.add(pid)
  }

  for (const entryItem of Array.isArray(prdIndex.entries) ? prdIndex.entries : []) {
    const entry = asRecord(entryItem)
    const pid = strVal(entry.prd_id)
    if (!prdSet.has(pid)) continue
    const desc = `${strVal(entry.description)} ${strVal(entry.title)}`
    for (const [code, info] of Object.entries(codes)) {
      const infoRec = asRecord(info)
      const doc = strVal(infoRec.doc)
      if (!doc || ownDocs.has(doc)) continue
      if (new RegExp(`\\b${escapeRegExp(code)}\\b`, 'i').test(desc)) {
        addHit(doc, info, 'code', code, pid)
      }
    }
    for (const [term, info] of Object.entries(terms)) {
      const infoRec = asRecord(info)
      const doc = strVal(infoRec.doc)
      if (!doc || ownDocs.has(doc)) continue
      if (new RegExp(escapeRegExp(term), 'i').test(desc)) {
        addHit(doc, info, 'term', term, pid)
      }
    }
  }

  if (hits.size === 0) return ''
  const parts: string[] = [
    '\n## §2.3 跨域必读文档（C 阶段 — 按本域 PRD 描述命中筛选，Worker 必读）\n',
    '> 本表由 brief 渲染时扫描 §1 PRD 描述对照 `protocol_anchors` 配置生成。\n'
    + '> Worker 在派生触发 PRD-ID 的 SWR 时，**必须** Read 列出的跨域文档章节，'
    + '并把协议字段/参数/流程**内联**到 SWR body 字段（不仅仅在「需求来源」加链接）。\n'
    + '> 漏读跨域文档会导致 SWR body 信息单薄；事后 merger 仅能补链接，'
    + '不能补内容。\n',
  ]
  for (const doc of [...hits.keys()].sort()) {
    parts.push(`\n### ${doc}\n`)
    parts.push('| 章节 | 标题 | 命中 | 触发 PRD-ID |')
    parts.push('|---|---|---|---|')
    const docMap = hits.get(doc)
    if (docMap === undefined) continue
    const ordered = [...docMap.values()].sort((a, b) => {
      if (a.sec !== b.sec) return a.sec < b.sec ? -1 : 1
      if (a.label !== b.label) return a.label < b.label ? -1 : 1
      return 0
    })
    for (const hit of ordered) {
      const tokens = [...hit.tokens].sort()
      const prds = [...hit.prds].sort()
      parts.push(`| ${hit.sec} | ${hit.label} | ${tokens.join(', ')} | ${prds.join(', ')} |`)
    }
  }
  return `${parts.join('\n')}\n`
}

const UIUE_KIND_LABELS: Record<string, string> = {
  op: '操作',
  event: '事件',
  elem: '元素',
  cond: '显示条件',
  jump: '跳转',
  gap: '未覆盖逻辑',
  note: '备注',
}

function uiueLinkSubsection(domainDef: JsonRecord, uiueMatrix: JsonRecord | null): string {
  if (uiueMatrix === null || Object.keys(uiueMatrix).length === 0) return ''
  const units = isRecord(uiueMatrix.units) ? uiueMatrix.units : {}
  const domainName = strVal(domainDef.name)
  const mine: Array<[string, JsonRecord]> = []
  for (const [uid, unitItem] of Object.entries(units)) {
    const unit = asRecord(unitItem)
    if (strVal(unit.owner_domain) !== domainName) continue
    const disposition = strVal(unit.disposition)
    if (disposition !== 'link' && disposition !== 'prd_gap') continue
    mine.push([uid, unit])
  }
  if (mine.length === 0) return ''

  const clip = (value: unknown, n: number): string => {
    let text = pyTruthy(value) ? pyStrValue(value) : ''
    text = text.replaceAll('|', '／').replaceAll('\n', ' ')
    const chars = Array.from(text)
    return chars.length <= n ? text : `${chars.slice(0, n).join('')}…`
  }
  const rows = [
    '| UXU | 类型 | 交互 | 主 REQ | 通道 token（③） | 反馈 token（⑤） | 并入 | 屏数 |',
    '|-----|------|------|--------|----------------|----------------|------|------|',
  ]
  for (const [uid, unit] of mine) {
    const chains = Array.isArray(unit.chains) ? unit.chains : []
    const channel: string[] = []
    const feedback: string[] = []
    for (const chainItem of chains) {
      const chain = asRecord(chainItem)
      for (const token of Array.isArray(chain.channel) ? chain.channel : []) channel.push(strVal(token))
      for (const token of Array.isArray(chain.feedback_tokens) ? chain.feedback_tokens : []) feedback.push(strVal(token))
    }
    const kindRaw = strVal(unit.kind)
    const kind = kindRaw in UIUE_KIND_LABELS ? UIUE_KIND_LABELS[kindRaw] ?? kindRaw : kindRaw
    const unitPrd = Array.isArray(unit.prd) ? unit.prd.map(strVal) : []
    const prdTxt = strVal(unit.disposition) === 'link'
      ? (unitPrd.length > 0 ? unitPrd[0] ?? '（PRD 缺口）' : '（PRD 缺口）')
      : `PRD 缺口：${unitPrd.length > 0 ? unitPrd.join('、') : '无'}`
    const aliases = Array.isArray(unit.aliases) ? unit.aliases.map(strVal) : []
    const frames = Array.isArray(unit.frames) ? unit.frames : []
    const chText = clip([...new Set(channel)].join('、'), 120) || '—'
    const fbText = clip([...new Set(feedback)].join('、'), 90) || '—'
    rows.push(
      `| ${uid} | ${kind} | ${clip(unit.title, 70)} | ${prdTxt} | `
      + `${chText} | ${fbText} | `
      + `${aliases.length > 0 ? aliases.join('、') : '—'} | ${frames.length} |`,
    )
  }
  const src = '_path' in uiueMatrix ? pyStrValue(uiueMatrix._path) : 'uiue_link_matrix.json'
  return `\n## §2.4 UIUE 交互单元清单（V2.20 — 本域必承接 ${mine.length} 个 UXU，规则 12f）\n\n`
    + '> 完整交互链（①触发 ②本侧处理 ③通道 ④对端效果 ⑤界面反馈 ⚠异常）、事实原文与 UE 出处在 '
    + `\`${src}\` 的 \`units[<UXU>]\`（人工过目版 \`project/specs/sw-srs/<track>/uiue-link-matrix-*.md\`）`
    + '——**按 UXU 逐条 Read 后承接**。\n'
    + '> 每个 UXU 必须被 ≥1 条 SWR 承接：需求来源写 `[UXU-xxxx]`、处理规则写 `【交互链 UXU-xxxx】` ①~⑤ 块、'
    + '上层追溯含主 REQ；不承接须在 §SUMMARY `uxu_not_carried` 逐条写理由。\n\n'
    + `${rows.join('\n')}\n`
}

/**
 * Render one full brief markdown for a domain.
 * @param domainDef - domain config record.
 * @param index - domain index in config order.
 * @param allDomains - all domain config records.
 * @param prdIndex - parsed PRD index payload.
 * @param projectCfg - loaded config.
 * @param prdMtime - PRD mtime timestamp.
 * @param docAnchorIndex - optional doc anchor index.
 * @param uiueMatrix - optional UIUE link matrix.
 * @param cwd - workspace root.
 * @returns brief markdown text.
 */
export function renderBrief(
  domainDef: JsonRecord,
  index: number,
  allDomains: readonly JsonRecord[],
  prdIndex: JsonRecord,
  projectCfg: JsonRecord,
  prdMtime: number,
  docAnchorIndex: JsonRecord | null,
  uiueMatrix: JsonRecord | null,
  cwd: string,
): string {
  const specId = strVal(projectCfg.spec_id)
  const prdFile = strVal(projectCfg.prd_file)
  const track = strVal(projectCfg.track).trim()
  const srsDepth = track ? 3 : 2
  let prdDir = posixPath(normalizePath(dirname(prdFile)))
  if (prdDir.startsWith('project/')) prdDir = prdDir.slice('project/'.length)
  const prdLinkPrefix = `${'../'.repeat(srsDepth)}${prdDir.replace(/\/+$/, '')}/`
  let swrRoot = 'project/inputs/extracted/swe-swr'
  if (track) swrRoot += `/${track}`
  const domainId = strVal(domainDef.id)
  const domainName = strVal(domainDef.name)
  const fIds = Array.isArray(domainDef.prd_ids) ? domainDef.prd_ids.map(strVal) : []
  const safeN = safeDomainNumber(domainId)
  const constraintFocus = 'constraint_focus' in domainDef
    ? pyStrValue(domainDef.constraint_focus)
    : '（本域无项目特殊约束）'
  const docs = Array.isArray(domainDef.docs) ? domainDef.docs.map(asRecord) : []
  const anchorSection = docAnchorSubsection(domainDef, docAnchorIndex)
  const protoAnchorSection = protocolAnchorSubsection(projectCfg)
  const crossDocSection = crossDocSubsection(domainDef, prdIndex, projectCfg)
  const uiueLinkSection = uiueLinkSubsection(domainDef, uiueMatrix)
  const entries = Array.isArray(prdIndex.entries) ? prdIndex.entries.map(asRecord) : []
  const prdIdPattern = 'prd_id_pattern' in prdIndex
    ? pyStrValue(prdIndex.prd_id_pattern)
    : DEFAULT_PRD_ID_PATTERN

  return `# Brief — ${domainId} ${domainName}

## §0 manifest

| key | value |
|-----|-------|
| shard_id | ${domainId} |
| domain | ${domainName} |
| output_path | \`${swrRoot}/swe-swr-partial-${domainId}.md\` |
| temp_id_prefix | \`d${safeN}-SWR\` |
| prd_filename | \`${pyName(prdFile)}\` |
| prd_link_prefix | \`${prdLinkPrefix}\` |
| prd_spec_id | \`${pyStem(prdFile)}\` |
| prd_id_pattern | \`${prdIdPattern}\` |
| prd_mtime | \`${prdMtime}\` |
| target_spec_id | \`${specId}\` |
| version | V2.13.2 |

## §1 本域 PRD 需求条目（共 ${fIds.length} 条）

${prdTable(entries, fIds)}

### 本域特殊约束（来自项目配置 \`constraint_focus\`）

${constraintFocus}

---
${preClarifyBlock(cwd)}
${SHARED_CONSTRAINT_HDR}

## §2 原始文档路径索引（Worker 按需 Read）

${docIndexTable(docs)}

> **使用规则**：Worker 应优先 Read \`parsed\` 路径（已转为 .md）；parsed 路径上下文不足时可回退 \`raw\` 路径。每读一份文档须在 §SUMMARY 中登记。
${anchorSection}${protoAnchorSection}${crossDocSection}${uiueLinkSection}
## §3 ASIL 推导表

${asilTable(entries, fIds)}

> 推导规则：含 \`GB/法规/强制\` → ASIL-A；含 \`安全/加密/鉴权/互认/授权/证书/密钥/防篡改/防重放/锁车/失效/降级\` → ASIL-A；其余 → QM。
> SWR 自身的 ASIL 等级 ≥ 此表推导值（编排器 V3 校验）。

## §4 邻域摘要

${neighborsBlock(allDomains, index)}

## §5 已有 SWR

（首次生成，无既有 SWR）

${outputConstraints(domainId, fIds, constraintFocus)}
`
}

/** Metadata returned for each generated brief file. */
export interface WrittenBrief {
  /** Brief file path. */
  path: string
  /** Domain shard id. */
  shard_id: string
  /** PRD id count for the domain. */
  prd_count: number
  /** Brief character count. */
  chars: number
}

/**
 * Generate one brief per domain in `project_cfg['domains']`.
 * @param prdIndex - parsed PRD index payload.
 * @param projectCfg - loaded config.
 * @param outDir - output directory.
 * @param prdMtime - PRD mtime timestamp.
 * @param docAnchorIndex - optional doc anchor index.
 * @param uiueMatrix - optional UIUE link matrix.
 * @param cwd - workspace root.
 * @returns metadata for written briefs.
 */
export function genAllBriefs(
  prdIndex: JsonRecord,
  projectCfg: JsonRecord,
  outDir: string,
  prdMtime: number,
  docAnchorIndex: JsonRecord | null,
  uiueMatrix: JsonRecord | null,
  cwd: string,
): WrittenBrief[] {
  mkdirSync(resolve(cwd, outDir), { recursive: true })
  const written: WrittenBrief[] = []
  const domains = (Array.isArray(projectCfg.domains) ? projectCfg.domains : []).map(asRecord)
  for (const [index, dom] of domains.entries()) {
    const display = normalizePath(join(outDir, `swe-swr-brief-${strVal(dom.id)}.md`))
    const content = renderBrief(
      dom,
      index,
      domains,
      prdIndex,
      projectCfg,
      prdMtime,
      docAnchorIndex,
      uiueMatrix,
      cwd,
    )
    writeFileSync(resolve(cwd, display), content, 'utf8')
    const prdIds = Array.isArray(dom.prd_ids) ? dom.prd_ids : []
    written.push({
      path: display,
      shard_id: strVal(dom.id),
      prd_count: prdIds.length,
      chars: charLen(content),
    })
  }
  return written
}
