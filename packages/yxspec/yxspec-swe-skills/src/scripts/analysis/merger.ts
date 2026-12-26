/**
 * Deterministic SWR merger: load partials, assign formal ids, normalize and
 * cross-link bodies, assemble the SW-SRS document, and emit the TBD workbench.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/analysis/merger
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import {
  DEFAULT_PRD_ID_PATTERN,
  aliasMatch,
  loadAllPartials,
  splitSwrForProto,
  stripCategoryDividers,
  type SwrBlock,
} from './verify-swr-audit-partial-io.ts'
import {
  asRecord,
  existsAt,
  isRecord,
  normalizePath,
  pyName,
  pySplitLines,
  pyTruthy,
  readTextAt,
  type JsonRecord,
} from './swr-io.ts'

/** SWR record mutated during merge. */
export type MergeSwr = SwrBlock

/** Summary returned by {@link merge}. */
export interface MergeSummary {
  /** Output SW-SRS path. */
  output: string
  /** Written id-map path. */
  id_map: string
  /** Written TBD workbench path. */
  tbd_output: string
  /** Number of TBD rows. */
  tbd_count: number
  /** Total merged SWRs. */
  swr_total: number
  /** Normal SWR count. */
  swr_normal: number
  /** SWRs marked not-implemented. */
  swr_not_implemented: number
  /** Category distribution. */
  by_cat: Record<string, number>
  /** Normal category distribution. */
  by_cat_normal: Record<string, number>
  /** Remaining temporary ids in output. */
  residual_temp_ids: number
  /** Output line count. */
  lines: number
  /** Output character count. */
  chars: number
  /** PRD-ID pattern used. */
  prd_id_pattern: string
  /** Number of legacy categories reclassified to FUN. */
  reclassified_res_to_fun: number
  /** Protocol anchor links injected. */
  protocol_anchor_links_injected: number
  /** Cross-SWR references auto-inlined. */
  cross_refs_auto_inlined: number
  /** Optional not-implemented document path. */
  not_impl_output?: string
  /** Index signature for JSON serialization compatibility. */
  [key: string]: unknown
}

const CATS = ['FUN', 'IF'] as const
const CAT_TITLE: Record<string, string> = { FUN: '功能需求', IF: '接口需求' }
const CAT_CHAPTER: Record<string, number> = { FUN: 4, IF: 5 }
const LEGACY_CATS = new Set(['RES', 'PERF', 'SAF'])
const NOT_IMPL_MARKERS = ['无需实现]']

const MERGE_SWR_HEADER_RE = /^#{2,4} ((?:[Dd][0-9A-Za-z]+-SWR)-(?:FUN|PERF|SAF|IF|RES)-T\d{1,4})\s*[：:]\s*(.+?)\s*$/m
const TITLE_LINE_RE = /^#{1,6}\s+.*$/gm
const TBD_PLACEHOLDER_RE = /\[TBD-UNRESOLVED(?:\s*[—–-][^\]]*)?\]/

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

function stripCharsRight(value: string, chars: string): string {
  let end = value.length
  while (end > 0 && chars.includes(value[end - 1] ?? '')) end -= 1
  return value.slice(0, end)
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function projectUp(depth: number): string {
  return '../'.repeat(depth)
}

function padSql(value: number, width: number): string {
  return String(value).padStart(width, '0')
}

function formatLocalDate(date: Date): string {
  return `${date.getFullYear()}-${padSql(date.getMonth() + 1, 2)}-${padSql(date.getDate(), 2)}`
}

function formatLocalDateTime(date: Date): string {
  return `${formatLocalDate(date)} ${padSql(date.getHours(), 2)}:${padSql(date.getMinutes(), 2)}:${padSql(date.getSeconds(), 2)}`
}

/**
 * Lowercased, `sw-srs-`-stripped spec id used for sibling artifact filenames.
 * @param specId - full spec id.
 * @returns bare stem.
 */
export function siblingStem(specId: string): string {
  return (specId || '').toLowerCase().replace(/^sw-srs-/, '')
}

/**
 * Apply link-fix rules L1~L7 to SWR body text.
 * @param text - body text.
 * @param depth - output directory depth below project/.
 * @returns normalized text.
 */
export function normalizeLinks(text: string, depth = 2): string {
  const up = projectUp(depth)
  let out = text.replace(/swe-swr-brief-[a-z]+-[0-9a-z]+\.md/gi, '')
  out = out.replace(/\]\(((?:\.\.\/)+)inputs\/(parsed|raw|baselines)\//g,
    (_all, _dots: string, kind: string) => `](${up}inputs/${kind}/`)
  out = out.replace(/\]\(<((?:\.\.\/)+)inputs\/(parsed|raw|baselines)\//g,
    (_all, _dots: string, kind: string) => `](<${up}inputs/${kind}/`)
  out = out.replace(/\]\(((?:\.\.\/)+)(parsed|raw|baselines)\//g,
    (_all, _dots: string, kind: string) => `](${up}inputs/${kind}/`)
  out = out.replace(/\]\(<((?:\.\.\/)+)(parsed|raw|baselines)\//g,
    (_all, _dots: string, kind: string) => `](<${up}inputs/${kind}/`)
  out = out.replace(/\]\(((?:\.\.\/)+(?:inputs\/)?parsed_ui_ue\/)/g,
    () => `](${up}specs/parsed_ui_ue/`)
  out = out.replace(/\]\(<((?:\.\.\/)+(?:inputs\/)?parsed_ui_ue\/)/g,
    () => `](<${up}specs/parsed_ui_ue/`)
  out = out.replace(/\]\(((?:\.\.\/)+)specs\/(PRD|prd)\//g,
    (_all, _dots: string, kind: string) => `](${up}specs/${kind}/`)
  out = out.replace(/\]\(([^<][^)]* [^)]*)\)/g, '](<$1>)')
  return out
}

/**
 * Wrap a URL in angle brackets when it contains markdown-breaking characters.
 * @param path - URL path.
 * @returns formatted URL.
 */
export function formatUrl(path: string): string {
  if (!path) return path
  if (path.startsWith('<') && path.endsWith('>')) return path
  if (path.includes(' ') || path.includes('(') || path.includes(')')) return `<${path}>`
  return path
}

/**
 * Convert a repo-relative path to an SW-SRS-relative URL.
 * @param repoPath - repo-relative path.
 * @param depth - output directory depth below project/.
 * @returns relative URL.
 */
export function toSwsrsUrl(repoPath: string, depth = 2): string {
  let path = repoPath
  if (path.startsWith('project/')) path = path.slice('project/'.length)
  return projectUp(depth) + path
}

/**
 * Reject partials containing short-form `IF-T{seq}` references.
 * @param partialDir - partial directory.
 * @param shardOrder - shard ids in config order.
 * @param cwd - workspace root.
 */
export function validateNoShortForm(
  partialDir: string,
  shardOrder: readonly string[],
  cwd: string,
): void {
  const fieldRe = /^- \*\*(?:接口依赖|关联需求)\*\*\s*[:：]\s*(.+)$/
  const shortFormRe = /(?<!SWR-)IF-T\d+/
  const bad: string[] = []
  for (const shardId of shardOrder) {
    const display = normalizePath(join(partialDir, `swe-swr-partial-${shardId}.md`))
    if (!existsAt(cwd, display)) continue
    const text = readTextAt(cwd, display)
    for (const [index, line] of pySplitLines(text).entries()) {
      const match = fieldRe.exec(line)
      if (!match) continue
      const value = match[1] ?? ''
      if (shortFormRe.test(value)) {
        bad.push(`${pyName(display)}:${index + 1}  ${charSlice(value, 0, 100)}`)
      }
    }
  }
  if (bad.length > 0) {
    throw new Error(
      'V2.5 short-form IF reference detected (forbidden — different '
      + 'domains share the same IF-T{seq} space). '
      + 'Worker MUST use full form `d{n}-SWR-IF-T{seq}` in 接口依赖. '
      + 'Offending lines:\n  ' + bad.slice(0, 20).join('\n  ')
      + (bad.length > 20 ? `\n  ...(${bad.length - 20} more)` : ''),
    )
  }
}

/**
 * Normalize the 接口依赖 field to strict ID-only link format.
 * @param swrs - SWR list (bodies mutated).
 * @param specId - spec id.
 * @returns count of rewritten fields.
 */
export function normalizeInterfaceDepField(swrs: MergeSwr[], specId: string): number {
  const fieldRe = new RegExp('^(- \\*\\*接口依赖\\*\\*\\s*[:：]\\s*)(.+)$', 'gm')
  const idRe = new RegExp(`${escapeRegExp(specId)}-SWR-(?:FUN|IF)-\\d{4}`, 'g')
  let rewritten = 0
  for (const swr of swrs) {
    swr.body = swr.body.replace(fieldRe, (full: string, prefix: string, rawValue: string) => {
      const value = rawValue.trim()
      if (['N/A', 'n/a', 'None', 'none', '-'].includes(value)) return `${prefix}N/A`
      if (/^[Nn]\/[Aa](?:[。．.]|（[^）]*）[。．.]?|（[^）]*）)\s*$/.test(value)) {
        rewritten += 1
        return `${prefix}N/A`
      }
      const ids = value.match(idRe) ?? []
      if (ids.length === 0) return full
      const seen = new Set<string>()
      const ordered: string[] = []
      for (const id of ids) {
        if (!seen.has(id)) {
          seen.add(id)
          ordered.push(id)
        }
      }
      rewritten += 1
      return `${prefix}${ordered.map(id => `[${id}](#${id})`).join('; ')}`
    })
  }
  return rewritten
}

/**
 * Assign formal ids by (category, shard order, temp sequence).
 * @param swrs - SWR list (ids mutated).
 * @param specId - spec id.
 * @param shardOrder - shard ids in config order.
 * @returns temporary-to-formal id map.
 */
export function assignFormalIds(
  swrs: MergeSwr[],
  specId: string,
  shardOrder: readonly string[],
): Record<string, string> {
  const shardIndex = new Map<string, number>()
  for (const [index, sid] of shardOrder.entries()) shardIndex.set(sid, index)
  const idMap: Record<string, string> = {}
  for (const cat of CATS) {
    const catSwrs = swrs.filter(s => s.cat === cat)
    catSwrs.sort((a, b) => {
      const ai = shardIndex.get(a.shard_id) ?? 0
      const bi = shardIndex.get(b.shard_id) ?? 0
      return ai !== bi ? ai - bi : a.seq - b.seq
    })
    for (const [index, swr] of catSwrs.entries()) {
      const formal = `${specId}-SWR-${cat}-${padSql(index + 1, 4)}`
      swr.formal_id = formal
      idMap[swr.temp_id] = formal
    }
  }
  return idMap
}

/**
 * Replace temporary ids with formal ids, longest keys first.
 * @param text - text to rewrite.
 * @param idMap - temporary-to-formal map.
 * @returns rewritten text.
 */
export function rewriteTempIds(text: string, idMap: Record<string, string>): string {
  let out = text
  for (const key of Object.keys(idMap).sort((a, b) => b.length - a.length)) {
    out = out.replaceAll(key, idMap[key] ?? '')
  }
  return out
}

function getConfigValue(config: JsonRecord, key: string, fallback: string): string {
  return key in config ? pyStrValue(config[key]) : fallback
}

/**
 * Render the §1~§3 preamble of the SW-SRS document.
 * @param specId - spec id.
 * @param _prdIndexPath - unused PRD index path kept for source parity.
 * @param config - loaded config.
 * @param today - date string.
 * @param _swrs - unused SWR list kept for source parity.
 * @param _prdIndex - unused parsed PRD kept for source parity.
 * @param depth - output directory depth below project/.
 * @returns preamble markdown.
 */
export function buildPreamble(
  specId: string,
  _prdIndexPath: string,
  config: JsonRecord,
  today: string,
  _swrs?: MergeSwr[],
  _prdIndex?: JsonRecord,
  depth = 2,
): string {
  const domains = (Array.isArray(config.domains) ? config.domains : []).map(asRecord)
  const domainLines: string[] = []
  for (const [index, dom] of domains.entries()) {
    domainLines.push(`| ${index + 1} | ${pyStrValue(dom.name)} |`)
  }
  const domainTable = domainLines.join('\n')

  const constraintFilesList = Array.isArray(config.constraint_files) ? config.constraint_files : []
  const constraintFiles = constraintFilesList
    .map(file => `- [${pyName(String(file))}](${formatUrl(toSwsrsUrl(String(file), depth))})`)
    .join('\n') || '- （无）'

  const seenPaths = new Set<string>()
  const refRows: string[] = []
  for (const dom of domains) {
    const docs = Array.isArray(dom.docs) ? dom.docs : []
    for (const docItem of docs) {
      const doc = asRecord(docItem)
      const p = pyTruthy(doc.parsed_path)
        ? pyStrValue(doc.parsed_path)
        : pyTruthy(doc.raw_path) ? pyStrValue(doc.raw_path) : ''
      const key = pyName(p)
      if (seenPaths.has(key) || !p) continue
      seenPaths.add(key)
      const docUrl = `../../${p.replaceAll('../', '')}`
      const docName = 'name' in doc ? pyStrValue(doc.name) : key
      const purpose = 'purpose' in doc ? pyStrValue(doc.purpose) : '—'
      refRows.push(`| ${refRows.length + 1} | [${docName}](${formatUrl(docUrl)}) | ${purpose} |`)
    }
  }
  const refTable = refRows.length > 0
    ? `| 序号 | 文档 | 用途 |\n|---|---|---|\n${refRows.join('\n')}`
    : '（无项目原始文档清单）'

  const constraintBlocks: string[] = []
  for (const [index, dom] of domains.entries()) {
    const focus = String(dom.constraint_focus ?? '').trim()
    if (!focus) continue
    constraintBlocks.push(`### 3.2.${index + 1} ${pyStrValue(dom.name)}\n\n${focus}\n`)
  }
  const constraintSection = constraintBlocks.length > 0
    ? constraintBlocks.join('\n')
    : '_（项目配置未声明任何 constraint_focus）_'

  const changelogDefault = '| 序号 | 日期 | 版本 | 变更内容 |\n'
    + '|---|---|---|---|\n'
    + `| 1 | ${today} | V2.4 | 由 merge 步策略确定性合并生成`
    + '（2 类：FUN/IF；SAF/PERF 合并入 FUN 安全要求/性能要求字段）|'
  const changelogMd = getConfigValue(config, 'changelog_md', changelogDefault)

  const version = getConfigValue(config, 'version', 'V2.4')
  const projectName = getConfigValue(config, 'project_name', '—')
  const productModel = getConfigValue(config, 'product_model', '—')
  const prdFile = pyStrValue(config.prd_file)
  const prdName = pyName(prdFile)
  const prdUrl = formatUrl(toSwsrsUrl(prdFile, depth))

  return `# ${specId} — 软件需求规格说明书（SW-SRS）

<!-- MANDATORY -->
> **文档编号**：${specId} | **版本**：${version} | **日期**：${today} | **ASPICE**：SWE.1 | **状态**：Draft

## 封面

| 项目 | 内容 |
|------|------|
| **项目名称** | ${projectName} |
| **产品型号** | ${productModel} |
| **文档版本** | ${version} |
| **编制日期** | ${today} |
| **父文档** | [${prdName}](${prdUrl}) |
| **生成方式** | PRD 直达路径（跳过 SYS-REQ）— SWE.1 软件需求分析 V2.4 |

## 变更履历

${changelogMd}

---

# 第1章：文档信息

## 1.1 目的与范围

| 项目 | 说明 |
|------|------|
| **文档目的** | 基于 PRD-* + 原始协议文档，按 V2.4 规则生成软件需求规格（FUN/IF 两类；安全约束内嵌 FUN 安全要求字段，性能指标内嵌 FUN 性能要求字段） |
| **适用范围** | 覆盖 PRD §3 全部功能需求条目；每条 SWR 强制带 PRD 追溯 + 原始文档来源 |
| **特殊约束** | 详见以下约束文档： |

${constraintFiles}

## 1.2 引用文件

### 1.2.1 PRD（上游父文档）

详见 [${prdName} §1.2 引用文件](${formatUrl(toSwsrsUrl(prdFile, depth) + '#12-引用文件')})。

### 1.2.2 项目原始文档（按 brief §2 索引）

${refTable}

## 1.3 缩略语与约定

- **SWR**：Software Requirement（软件需求）
- **PRD**：Product Requirement Document（上游产品需求文档）
- **临时编号**：Worker 阶段 \`d{n}-SWR-{CAT}-T{SEQ}\`，merge 后正式 \`${specId}-SWR-{CAT}-{SEQ:4}\`
- **TBD-UNRESOLVED**：当前阶段无法确定的数值/参数/流程

---

# 第2章：需求概述

## 2.1 需求分类（V2.4：2 类）

- **FUN（功能需求）**：业务功能与行为；**性能指标**（量化数值+单位）直接写入 FUN「性能要求」字段；**安全约束**（鉴权/加密/授权/防篡改/防重放/失效降级）直接写入 FUN「安全要求」字段；含资源/容量/功耗约束作为约束条件
- **IF（接口需求）**：对外接口规约

> V2.4 说明：取消独立 SAF 类（与 V2.3 取消 PERF、V2.1 取消 RES 同理）。安全约束作为 FUN 的内嵌字段存在；同一约束被多个 FUN 引用时各自重复写实际值，保证 FUN 自包含。ASIL 等级仍按 ISO 26262 保留在每条 SWR 上。

## 2.2 章节组织

§4~§5 两章按功能域细分为二级子节，且两章共享同一全局功能域编号：

| 子节号 | 功能域 |
|--------|--------|
${domainTable}

---

# 第3章：需求假设、依赖与约束

## 3.1 项目级约束（来自 constraint_files）

${constraintFiles}

## 3.2 各功能域特殊约束（来自 swe-swr-config.yaml）

${constraintSection}

---

`
}

/**
 * Render one requirement chapter (§4 FUN or §5 IF).
 * @param cat - category.
 * @param swrs - merged SWRs.
 * @param shardOrder - shard ids in config order.
 * @param config - loaded config.
 * @returns chapter markdown.
 */
export function buildChapter(
  cat: string,
  swrs: readonly MergeSwr[],
  shardOrder: readonly string[],
  config: JsonRecord,
): string {
  const chapter = CAT_CHAPTER[cat] ?? 0
  const title = CAT_TITLE[cat] ?? cat
  const lines = [`# 第${chapter}章：${title}（${cat}）`, '']
  const bySub = new Map<number, MergeSwr[]>()
  const shardIndex = new Map<string, number>()
  for (const [index, sid] of shardOrder.entries()) shardIndex.set(sid, index + 1)
  for (const swr of swrs) {
    if (swr.cat !== cat) continue
    const sub = shardIndex.get(swr.shard_id) ?? 0
    const list = bySub.get(sub)
    if (list === undefined) bySub.set(sub, [swr])
    else list.push(swr)
  }
  const domains = (Array.isArray(config.domains) ? config.domains : []).map(asRecord)
  for (const [index, dom] of domains.entries()) {
    const subNum = index + 1
    lines.push(`## ${chapter}.${subNum} ${pyStrValue(dom.name)}`)
    lines.push('')
    const items = bySub.get(subNum) ?? []
    if (items.length === 0) {
      lines.push('（本类别本域无条目）')
      lines.push('')
      continue
    }
    items.sort((a, b) => {
      const ai = Number.parseInt((a.formal_id ?? '').split('-').at(-1) ?? '0', 10)
      const bi = Number.parseInt((b.formal_id ?? '').split('-').at(-1) ?? '0', 10)
      return ai - bi
    })
    for (const swr of items) {
      const formalId = swr.formal_id ?? ''
      lines.push(`<a id="${formalId}"></a>`)
      lines.push(`#### ${formalId}：${swr.title}`)
      lines.push('')
      lines.push(swr.body.replace(/\s+$/, ''))
      lines.push('')
    }
  }
  return `${lines.join('\n').replace(/\s+$/, '')}\n`
}

/**
 * Render the §6 requirements traceability matrix.
 * @param swrs - merged SWRs.
 * @param prdIdPattern - PRD-ID pattern.
 * @returns RTM markdown.
 */
export function buildRtm(swrs: readonly MergeSwr[], prdIdPattern: string): string {
  const rows = [
    '# 第6章：需求追溯矩阵（RTM）',
    '',
    '每条 SWR 的上层追溯（PRD 编号）+ 需求来源文档构成三层追溯链：',
    '**SWR → PRD 需求编号 → 原始协议/规格文档**',
    '',
    '| SWR-ID | 上层追溯 PRD 编号 | 需求来源文档（章节） |',
    '|--------|-------------------|----------------------|',
  ]
  for (const cat of CATS) {
    const catSwrs = swrs
      .filter(s => s.cat === cat)
      .slice()
      .sort((a, b) => {
        const ai = Number.parseInt((a.formal_id ?? '').split('-').at(-1) ?? '0', 10)
        const bi = Number.parseInt((b.formal_id ?? '').split('-').at(-1) ?? '0', 10)
        return ai - bi
      })
    for (const swr of catSwrs) {
      const formalId = swr.formal_id ?? ''
      const tm = new RegExp('\\*\\*上层追溯\\*\\*\\s*[:：]\\s*(.+?)$', 'm').exec(swr.body)
      const sm = new RegExp('\\*\\*需求来源\\*\\*\\s*[:：]\\s*(.+?)$', 'm').exec(swr.body)
      let trace = '—'
      if (tm) {
        const value = tm[1] ?? ''
        const ids: string[] = []
        const pidRe = new RegExp(prdIdPattern, 'g')
        for (const match of value.matchAll(pidRe)) ids.push(match[0])
        if (ids.length > 0) trace = [...new Set(ids)].sort().join(', ')
        else trace = charSlice(value, 0, 80)
      }
      let source = '—'
      if (sm) {
        source = (sm[1] ?? '').trim().replaceAll('|', '/')
      }
      rows.push(`| [${formalId}](#${formalId}) | ${trace} | ${source} |`)
    }
  }
  rows.push('')
  rows.push('---')
  rows.push('')
  return rows.join('\n')
}

/** One TBD occurrence collected from SWR bodies. */
export interface TbdRow {
  /** Formal SWR id. */
  swr_id: string
  /** Field containing the TBD marker. */
  field: string
  /** Full field line. */
  original_line: string
  /** Inner TBD description. */
  tbd_desc: string
}

/**
 * Extract all TBD-UNRESOLVED occurrences from SWR bodies.
 * @param swrs - merged SWRs.
 * @returns one row per occurrence.
 */
export function collectTbdRows(swrs: readonly MergeSwr[]): TbdRow[] {
  const rows: TbdRow[] = []
  for (const swr of swrs) {
    const body = swr.body ?? ''
    if (!body.includes('TBD-UNRESOLVED')) continue
    let curField = '?'
    for (const line of pySplitLines(body)) {
      const fm = /^- \*\*([^*]+)\*\*\s*[:：]/.exec(line)
      if (fm) curField = (fm[1] ?? '').trim()
      if (line.includes('TBD-UNRESOLVED')) {
        const pm = TBD_PLACEHOLDER_RE.exec(line)
        let tbdDesc = ''
        if (pm) {
          const inner = pm[0].slice(1, -1)
          tbdDesc = inner.replace(/^TBD-UNRESOLVED\s*[—–-]\s*/, '').trim()
        }
        rows.push({
          swr_id: swr.formal_id ?? '?',
          field: curField,
          original_line: stripCharsRight(line, ' \t\r\n'),
          tbd_desc: tbdDesc,
        })
      }
    }
  }
  return rows
}

/**
 * Generate a rule-based clarification hint from TBD description and field name.
 * @param tbdDesc - TBD description text.
 * @param field - field name.
 * @returns suggestion text.
 */
export function generateSuggestion(tbdDesc: string, field: string): string {
  const d = tbdDesc || ''
  let source: string
  if (d.includes('PRD 未明确') || d.includes('PRD 未给出') || d.includes('PRD 描述不完整')) {
    source = '需对齐 PRD 描述（建议与产品经理 / 系统工程师确认）'
  } else if (d.includes('原始文档未明确') || d.includes('原始文档')) {
    source = '需确认原始协议 / 规格文档对应章节'
  } else if (d.includes('待后续阶段') || d.includes('下游阶段细化')) {
    source = '由下游阶段填入具体参数'
  } else {
    source = '需澄清'
  }
  const fieldHintMap: Record<string, string> = {
    性能要求: '具体数值 + 单位 + § 引用',
    安全要求: '具体安全策略 / 鉴权机制 / 失效降级路径',
    异常处理: '具体异常路径 + 重试 / 降级策略 + 上报机制',
    约束条件: '具体取值范围 + 章节引用',
    处理规则: '具体步骤 / 阈值 / 时序',
    预期输出: '具体输出格式 + 字段定义',
    输入信息: '具体输入字段 + Topic / 协议定义',
  }
  const fieldHint = fieldHintMap[field] ?? '具体内容'
  const topicMatch = /(防抖窗口|消抖时长|空闲超时|低电压关机|跌落阈值|唤醒源|重连参数|重试参数|HTTP 接口契约|围栏判定|签名校验)/.exec(d)
  const topic = topicMatch ? `，重点澄清：${topicMatch[1] ?? ''}` : ''
  return `${source}。建议补充${fieldHint}${topic}。`
}

/**
 * Render the standalone TBD clarification workbench markdown.
 * @param specId - spec id.
 * @param swrs - merged SWRs.
 * @param sourceFilename - SW-SRS filename.
 * @returns workbench markdown.
 */
export function renderTbdFile(
  specId: string,
  swrs: readonly MergeSwr[],
  sourceFilename: string,
): string {
  const rows = collectTbdRows(swrs)
  const today = formatLocalDateTime(new Date())
  const header = [
    `# TBD 澄清工作面 — ${specId}`,
    '',
    `- **来源文件**：[${sourceFilename}](./${sourceFilename})`,
    `- **提取时间**：${today}`,
    `- **总条目**：${rows.length}`,
    `- **状态汇总**：待澄清 ${rows.length} | 已澄清 0 | 不澄清 0`,
    '',
    '---',
    '',
    '## 使用说明',
    '',
    '1. 阅读「当前内容」列了解 TBD 上下文，参考「澄清建议」列填写「最终字段内容」',
    '2.「最终字段内容」应是完整字段行（含 `- **字段名**: 内容`），用于整行替换原 SWR 字段',
    '3. 完成后把「状态」改为 `resolved`；不予澄清的改为 `wontfix`',
    `4. 运行 \`python3 <merge 步策略 run.py> --mode apply-tbd --tbd tbd-${siblingStem(specId)}.md --output ${sourceFilename}\` 回写`,
    '5. `apply-tbd` 只回写 `status=resolved` 行；其余保持原 TBD 占位符',
    '',
    '**注意**：表格中含 `|` 字符的文本被规范化为 `/`。回写时不还原（请在「最终字段内容」列直接写完整目标字符串）。',
    '',
    '---',
    '',
    '## TBD 列表',
    '',
    '| # | SWR-ID | 字段 | 当前内容（含 TBD 占位符） | 澄清建议 | 最终字段内容 | 状态 |',
    '|---|--------|------|----------------------|---------|------------|-----|',
  ]
  if (rows.length === 0) {
    return [...header.slice(0, 8), '', '_（本文档无 TBD-UNRESOLVED 标记，无需澄清。）_', ''].join('\n')
  }
  const out = [...header]
  for (const [index, row] of rows.entries()) {
    const suggestion = generateSuggestion(row.tbd_desc, row.field)
    const cur = row.original_line.replaceAll('|', '/')
    const sug = suggestion.replaceAll('|', '/')
    out.push(
      `| ${index + 1} | [${row.swr_id}](./${sourceFilename}#${row.swr_id}) | `
      + `${row.field} | ${cur} | ${sug} | _（待填）_ | pending |`,
    )
  }
  out.push('')
  return `${out.join('\n')}\n`
}

/**
 * Render §7 TBD pointer and §8 statistics.
 * @param swrs - merged SWRs.
 * @param config - loaded config.
 * @returns markdown chapters.
 */
export function buildStats(swrs: readonly MergeSwr[], config: JsonRecord): string {
  const total = swrs.length
  const catCounts: Record<string, number> = {}
  for (const cat of CATS) catCounts[cat] = swrs.filter(s => s.cat === cat).length
  const asilCounts = new Map<string, number>()
  for (const swr of swrs) {
    const match = /\*\*ASIL等级\*\*\s*[:：]\s*([A-Za-z0-9\-]+)/.exec(swr.body)
    const value = match ? (match[1] ?? '').trim() : 'QM'
    asilCounts.set(value, (asilCounts.get(value) ?? 0) + 1)
  }
  const tbdRows = collectTbdRows(swrs)
  const markerTotal = swrs.reduce((sum, swr) => {
    const re = new RegExp(TBD_PLACEHOLDER_RE.source, 'g')
    return sum + ((swr.body ?? '').match(re)?.length ?? 0)
  }, 0)
  const specId = 'spec_id' in config ? pyStrValue(config.spec_id) : 'SW-SRS-XXXX-NNN'
  const tbdFilename = `tbd-${siblingStem(specId)}.md`
  const tbdSection = tbdRows.length > 0
    ? `本文档共 **${tbdRows.length} 条待澄清条目**`
      + `（${markerTotal} 个 \`[TBD-UNRESOLVED]\` 标记，`
      + '含同字段多标记条目），'
      + `详见独立澄清工作面：[\`${tbdFilename}\`](./${tbdFilename})。\n\n`
      + '> 工作流：人工在 tbd 文件「最终字段内容」列填入澄清结果，'
      + '将「状态」改为 `resolved`，然后运行 '
      + `\`python3 <merge 步策略 run.py> --mode apply-tbd --tbd ${tbdFilename} --output <SW-SRS 主文档文件名>\` `
      + '将澄清结果回写到 SWR 对应字段位置。'
    : '_（本文档无 TBD-UNRESOLVED 标记）_'

  const out = [
    '# 第7章：开放问题（TBD-UNRESOLVED）',
    '',
    tbdSection,
    '',
    '---',
    '',
    '# 第8章：需求统计',
    '',
    '## 8.1 类别分布',
    '',
    '| 类别 | 条数 | 占比 |',
    '|------|------|------|',
  ]
  for (const cat of CATS) {
    const n = catCounts[cat] ?? 0
    const pct = total === 0 ? '0.0' : ((n * 100) / total).toFixed(1)
    out.push(`| ${cat} ${CAT_TITLE[cat] ?? cat} | ${n} | ${pct}% |`)
  }
  out.push(`| **总计** | **${total}** | 100.0% |`)
  out.push('')
  out.push('## 8.2 功能域分布')
  out.push('')
  out.push('| 功能域 | SWR 总数 | FUN | IF |')
  out.push('|--------|---------|-----|-----|')
  const domains = (Array.isArray(config.domains) ? config.domains : []).map(asRecord)
  for (const [index, dom] of domains.entries()) {
    const sid = pyStrValue(dom.id)
    const counts: Record<string, number> = {}
    for (const cat of CATS) {
      counts[cat] = swrs.filter(s => s.shard_id === sid && s.cat === cat).length
    }
    const sum = Object.values(counts).reduce((acc, value) => acc + value, 0)
    out.push(`| §${index + 1} ${pyStrValue(dom.name)} | ${sum} | `
      + `${counts.FUN ?? 0} | ${counts.IF ?? 0} |`)
  }
  out.push('')
  out.push('## 8.3 ASIL 分布')
  out.push('')
  out.push('| ASIL | 条数 |')
  out.push('|------|------|')
  for (const key of [...asilCounts.keys()].sort()) {
    out.push(`| ${key} | ${asilCounts.get(key) ?? 0} |`)
  }
  out.push('')
  out.push('---')
  return out.join('\n')
}

/**
 * Wrap bare SWR-ID occurrences in body field lines as markdown links.
 * @param swrs - SWR list (bodies mutated).
 * @param specId - spec id.
 * @returns count of linkified occurrences.
 */
export function linkifySwrRefs(swrs: MergeSwr[], specId: string): number {
  const idSource = `${escapeRegExp(specId)}-SWR-(?:FUN|IF|SAF|PERF|RES)-\\d{4}`
  const fieldLineRe = /^- \*\*([^*]+)\*\*\s*[:：]/
  const skipFields = new Set(['接口依赖', '关联需求'])
  let total = 0
  for (const swr of swrs) {
    const outLines: string[] = []
    for (const line of pySplitLines(swr.body)) {
      const fm = fieldLineRe.exec(line)
      let outLine = line
      if (fm && !skipFields.has((fm[1] ?? '').trim())) {
        const idRe = new RegExp(idSource, 'g')
        outLine = line.replace(idRe, (full: string, offset: number, whole: string) => {
          const before = offset > 0 ? whole[offset - 1] ?? '' : ''
          const after = offset + full.length < whole.length ? whole[offset + full.length] ?? '' : ''
          if ('[('.includes(before) || '])'.includes(after)) return full
          total += 1
          return `[${full}](#${full})`
        })
      }
      outLines.push(outLine)
    }
    swr.body = outLines.join('\n')
    if (!swr.body.endsWith('\n')) swr.body += '\n'
  }
  return total
}

const REL_SIG_FIELDS = ['处理规则', '预期输出', '输入信息', '约束条件', '异常处理', '接口依赖']
const REL_SIG_SOURCE = '0x[0-9A-Fa-f]{8}-([A-Za-z_][A-Za-z0-9_]*)'
  + '|\\b(IC|BCM|TBOX|MPU|MCU)_[A-Za-z][A-Za-z0-9_]*\\b'
const REL_SRC_LINK_SOURCE = '\\[([^\\]]*§\\s*[^]]+)\\]\\(<?([^)>]+\\.md)>?\\)'

function fieldValue(body: string, fieldName: string): string {
  const re = new RegExp(
    `^- \\*\\*${escapeRegExp(fieldName)}\\*\\*\\s*[:：]\\s*(.+?)(?=\\n- \\*\\*|(?![\\s\\S]))`,
    'ms',
  )
  const match = re.exec(body)
  return match ? (match[1] ?? '').trim() : ''
}

function collectProtoDocsecs(swrs: readonly MergeSwr[]): Map<string, Set<string>> {
  const docsecToSwrs = new Map<string, Set<string>>()
  for (const swr of swrs) {
    const fid = swr.formal_id ?? ''
    const src = fieldValue(swr.body, '需求来源')
    const linkRe = new RegExp(REL_SRC_LINK_SOURCE, 'g')
    for (const match of src.matchAll(linkRe)) {
      const label = match[1] ?? ''
      const url = match[2] ?? ''
      const secMatch = /§\s*([0-9.]+)/.exec(label)
      if (!secMatch) continue
      const doc = (url.split('/').at(-1) ?? '').replace(/\.md$/, '')
      const key = `${doc}\u0000${secMatch[1] ?? ''}`
      let set = docsecToSwrs.get(key)
      if (set === undefined) {
        set = new Set()
        docsecToSwrs.set(key, set)
      }
      set.add(fid)
    }
  }
  return docsecToSwrs
}

function collectSharedSignals(swrs: readonly MergeSwr[]): Map<string, Set<string>> {
  const sigToSwrs = new Map<string, Set<string>>()
  for (const swr of swrs) {
    const fid = swr.formal_id ?? ''
    const sigs = new Set<string>()
    for (const field of REL_SIG_FIELDS) {
      const value = fieldValue(swr.body, field)
      const sigRe = new RegExp(REL_SIG_SOURCE, 'g')
      for (const match of value.matchAll(sigRe)) {
        sigs.add(match[1] ? match[1] : match[0])
      }
    }
    for (const sig of sigs) {
      let set = sigToSwrs.get(sig)
      if (set === undefined) {
        set = new Set()
        sigToSwrs.set(sig, set)
      }
      set.add(fid)
    }
  }
  return sigToSwrs
}

/**
 * Inject the 关联需求 field derived from structural and semantic relations.
 * @param swrs - SWR list (bodies mutated).
 * @param specId - spec id.
 * @param prdIdPattern - PRD-ID pattern.
 * @returns count of injected blocks.
 */
export function injectRelatedField(
  swrs: MergeSwr[],
  specId: string,
  prdIdPattern: string,
): number {
  const relDocsecCap = 15
  const relSigCap = 10
  const relMaxLinks = 5
  const formalIdSource = `${escapeRegExp(specId)}-SWR-(?:FUN|IF|SAF|PERF|RES)-\\d{4}`
  const upstreamFieldRe = /^- \*\*上层追溯\*\*\s*[:：]\s*(.+)$/m
  const ifDepFieldRe = /^- \*\*接口依赖\*\*\s*[:：]\s*(.+)$/m
  const relatedExistingRe = /^- \*\*关联需求\*\*\s*[:：].+?(?=\n- \*\*|(?![\s\S]))/ms

  const prdToSwrs = new Map<string, Set<string>>()
  const ifToCallers = new Map<string, Set<string>>()
  const swrToPrds = new Map<string, Set<string>>()
  const swrToIfDeps = new Map<string, Set<string>>()
  const docsecToSwrs = collectProtoDocsecs(swrs)
  const sigToSwrs = collectSharedSignals(swrs)

  const addTo = (map: Map<string, Set<string>>, key: string, value: string): void => {
    let set = map.get(key)
    if (set === undefined) {
      set = new Set()
      map.set(key, set)
    }
    set.add(value)
  }

  for (const swr of swrs) {
    const fid = swr.formal_id ?? ''
    const upstream = upstreamFieldRe.exec(swr.body)
    const prds = new Set<string>()
    if (upstream) {
      const prdRe = new RegExp(prdIdPattern, 'g')
      for (const match of (upstream[1] ?? '').matchAll(prdRe)) prds.add(match[0])
    }
    swrToPrds.set(fid, prds)
    for (const prd of prds) addTo(prdToSwrs, prd, fid)
    const ifDep = ifDepFieldRe.exec(swr.body)
    const ifs = new Set<string>()
    if (ifDep) {
      const idRe = new RegExp(formalIdSource, 'g')
      for (const match of (ifDep[1] ?? '').matchAll(idRe)) ifs.add(match[0])
    }
    swrToIfDeps.set(fid, ifs)
    if (swr.cat === 'FUN') {
      for (const ifId of ifs) addTo(ifToCallers, ifId, fid)
    }
  }

  let injected = 0
  for (const swr of swrs) {
    const fid = swr.formal_id ?? ''
    let body = swr.body.replace(new RegExp(relatedExistingRe.source, `${relatedExistingRe.flags}g`), '')
    const related = new Set<string>()
    for (const prd of swrToPrds.get(fid) ?? []) {
      for (const member of prdToSwrs.get(prd) ?? []) related.add(member)
    }
    if (swr.cat === 'IF') {
      for (const member of ifToCallers.get(fid) ?? []) related.add(member)
    }
    const src = fieldValue(body, '需求来源')
    const linkRe = new RegExp(REL_SRC_LINK_SOURCE, 'g')
    for (const match of src.matchAll(linkRe)) {
      const label = match[1] ?? ''
      const url = match[2] ?? ''
      const secMatch = /§\s*([0-9.]+)/.exec(label)
      if (!secMatch) continue
      const doc = (url.split('/').at(-1) ?? '').replace(/\.md$/, '')
      const members = docsecToSwrs.get(`${doc}\u0000${secMatch[1] ?? ''}`) ?? new Set<string>()
      if (members.size > 1 && members.size <= relDocsecCap) {
        for (const member of members) related.add(member)
      }
    }
    for (const field of REL_SIG_FIELDS) {
      const value = fieldValue(body, field)
      const sigRe = new RegExp(REL_SIG_SOURCE, 'g')
      for (const match of value.matchAll(sigRe)) {
        const sig = match[1] ? match[1] : match[0]
        const members = sigToSwrs.get(sig) ?? new Set<string>()
        if (members.size > 1 && members.size <= relSigCap) {
          for (const member of members) related.add(member)
        }
      }
    }
    related.delete(fid)
    for (const dep of swrToIfDeps.get(fid) ?? []) related.delete(dep)
    const relatedStr = related.size > 0
      ? [...related].sort().slice(0, relMaxLinks).map(id => `[${id}](#${id})`).join('; ')
      : 'N/A'
    const newLine = `- **关联需求**: ${relatedStr}`
    const ifDepMatch = /^- \*\*接口依赖\*\*\s*[:：].+?$/m.exec(body)
    if (ifDepMatch && ifDepMatch.index !== undefined) {
      const insertPos = ifDepMatch.index + ifDepMatch[0].length
      body = `${body.slice(0, insertPos)}\n${newLine}${body.slice(insertPos)}`
    } else {
      body = `${body.replace(/\s+$/, '')}\n${newLine}\n`
    }
    swr.body = body
    injected += 1
  }
  return injected
}

function buildDocPathIndex(config: JsonRecord): Map<string, string> {
  const idx = new Map<string, string>()
  const domains = Array.isArray(config.domains) ? config.domains : []
  for (const domItem of domains) {
    const dom = asRecord(domItem)
    for (const docItem of Array.isArray(dom.docs) ? dom.docs : []) {
      const doc = asRecord(docItem)
      const name = strVal(doc.name).trim()
      if (!name || idx.has(name)) continue
      const path = strVal(doc.parsed_path) || strVal(doc.raw_path) || ''
      if (path) idx.set(name, path)
    }
  }
  return idx
}

/**
 * Inject protocol anchor citations into 需求来源 fields.
 * @param swrs - SWR list (bodies mutated).
 * @param config - loaded config.
 * @param depth - output directory depth below project/.
 * @returns injected link count.
 */
export function injectProtocolAnchors(
  swrs: MergeSwr[],
  config: JsonRecord,
  depth = 2,
): number {
  const pa = isRecord(config.protocol_anchors) ? config.protocol_anchors : {}
  const codesMap = isRecord(pa.codes) ? pa.codes : {}
  const termsMap = isRecord(pa.terms) ? pa.terms : {}
  if (Object.keys(codesMap).length === 0 && Object.keys(termsMap).length === 0) return 0
  const docPath = buildDocPathIndex(config)
  const srcFieldRe = /^(\s*-\s*\*\*需求来源\*\*\s*[:：]\s*)(.+?)(\n)/ms
  let injected = 0
  for (const swr of swrs) {
    const body = swr.body
    const [src, rest] = splitSwrForProto(body)
    const picks = new Map<string, Array<{ sec: string; label: string; key: string }>>()
    const addPick = (doc: string, info: JsonRecord): void => {
      const sec = 'section' in info ? pyStrValue(info.section) : ''
      const label = 'label' in info ? pyStrValue(info.label) : ''
      const key = `${sec}\u0000${label}`
      let list = picks.get(doc)
      if (list === undefined) {
        list = []
        picks.set(doc, list)
      }
      if (!list.some(item => item.key === key)) list.push({ sec, label, key })
    }
    for (const [code, infoItem] of Object.entries(codesMap)) {
      const info = asRecord(infoItem)
      const doc = strVal(info.doc)
      if (!doc || !docPath.has(doc)) continue
      if (aliasMatch(doc, src)) continue
      if (new RegExp(`\\b${escapeRegExp(code)}\\b`, 'i').test(rest)) addPick(doc, info)
    }
    for (const [term, infoItem] of Object.entries(termsMap)) {
      const info = asRecord(infoItem)
      const doc = strVal(info.doc)
      if (!doc || !docPath.has(doc)) continue
      if (picks.has(doc)) continue
      if (aliasMatch(doc, src)) continue
      if (new RegExp(escapeRegExp(term), 'i').test(rest)) addPick(doc, info)
    }
    if (picks.size === 0) continue
    const match = srcFieldRe.exec(body)
    if (!match || match.index === undefined) {
      const docsStr = [...picks.keys()].sort().join(', ')
      process.stderr.write(
        '[inject_protocol_anchors] WARN: SWR missing 需求来源 '
        + `field; would have injected: ${docsStr}\n`,
      )
      continue
    }
    const additions: string[] = []
    for (const [doc, secs] of picks) {
      let path = docPath.get(doc) ?? ''
      const relMatch = /^(?:\.\.\/)+((?:inputs|specs)\/.+)$/.exec(path)
      if (relMatch) path = projectUp(depth) + (relMatch[1] ?? '')
      const docText = doc.endsWith('.md') ? doc : `${doc}.md`
      const ordered = secs.slice().sort((a, b) => {
        if (a.sec !== b.sec) return a.sec < b.sec ? -1 : 1
        if (a.label !== b.label) return a.label < b.label ? -1 : 1
        return 0
      })
      for (const { sec, label } of ordered) {
        const text = `${docText} ${sec} ${label}`.trim()
        additions.push(`[${text}](${formatUrl(path)})`)
      }
    }
    const prefix = match[1] ?? ''
    const current = match[2] ?? ''
    const tail = match[3] ?? ''
    const newLine = `${stripCharsRight(current, ' \t\r\n')}；${additions.join('；')}`
    swr.body = body.slice(0, match.index) + prefix + newLine + tail + body.slice(match.index + match[0].length)
    injected += additions.length
  }
  return injected
}

function longestMatch(a: readonly string[], b: readonly string[]): [number, number, number] {
  let bestI = 0
  let bestJ = 0
  let bestSize = 0
  const dp: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0))
  for (let i = a.length - 1; i >= 0; i -= 1) {
    const row = dp[i]
    const next = dp[i + 1]
    if (row === undefined || next === undefined) continue
    for (let j = b.length - 1; j >= 0; j -= 1) {
      if (a[i] === b[j]) {
        const size = 1 + (next[j + 1] ?? 0)
        row[j] = size
        if (size > bestSize) {
          bestSize = size
          bestI = i
          bestJ = j
        }
      }
    }
  }
  return [bestI, bestJ, bestSize]
}

function matchingSize(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 || b.length === 0) return 0
  const [i, j, size] = longestMatch(a, b)
  if (size === 0) return 0
  return size
    + matchingSize(a.slice(0, i), b.slice(0, j))
    + matchingSize(a.slice(i + size), b.slice(j + size))
}

function sequenceRatio(left: string, right: string): number {
  const a = Array.from(left)
  const b = Array.from(right)
  const total = a.length + b.length
  if (total === 0) return 1
  return (2 * matchingSize(a, b)) / total
}

/**
 * Wrap `《doc_name》` references in the §7 TBD chapter as markdown links.
 * @param text - full SW-SRS text.
 * @param config - loaded config.
 * @returns linkified count and updated text.
 */
export function linkifyDocNamesInTbd(text: string, config: JsonRecord): [number, string] {
  const lookup: Array<[string, string]> = []
  const domains = Array.isArray(config.domains) ? config.domains : []
  for (const domItem of domains) {
    const dom = asRecord(domItem)
    for (const docItem of Array.isArray(dom.docs) ? dom.docs : []) {
      const doc = asRecord(docItem)
      const name = strVal(doc.name)
      const path = strVal(doc.parsed_path) || strVal(doc.raw_path) || ''
      if (!name || !path) continue
      const key = stripCharsRight(name, ' \t\r\n')
      const keys = new Set<string>([key])
      if (key.endsWith('.md')) keys.add(key.slice(0, -3))
      const base = key.replace(/_V\d+(\.\d+)*(_\d+)?$/, '')
      if (base !== key) keys.add(base)
      for (const k of keys) {
        if (k) lookup.push([k, path])
      }
    }
  }
  const seen = new Set<string>()
  const uniq: Array<[string, string]> = []
  for (const [key, path] of lookup.slice().sort((a, b) => charLen(b[0]) - charLen(a[0]))) {
    if (seen.has(key)) continue
    seen.add(key)
    uniq.push([key, path])
  }

  const secRe = /(^# 第\d+章：开放问题（TBD-UNRESOLVED）[\s\S]*?)(?=^# 第\d+章：|(?![\s\S]))/m
  const secMatch = secRe.exec(text)
  if (!secMatch || secMatch.index === undefined) return [0, text]
  const secText = secMatch[1] ?? ''
  const bracketRe = /《([^》《]+?)》/g
  let count = 0
  const replace = (full: string, innerRaw: string): string => {
    const inner = innerRaw.trim()
    const candidates = [inner]
    const secSplit = /^(.+?)\s*§\s*(.+)$/.exec(inner)
    if (secSplit) candidates.push((secSplit[1] ?? '').trim())
    for (const candidate of [...candidates]) {
      const base = candidate.replace(/\s*V\d+(\.\d+)*(\s+\d+)?$/, '')
      if (base !== candidate) candidates.push(base)
    }
    for (const candidate of candidates) {
      for (const [key, path] of uniq) {
        if (candidate === key || candidate.startsWith(key) || key.startsWith(candidate)) {
          const normPath = path.startsWith('../inputs/') && !path.startsWith('../../')
            ? `../${path}`
            : path
          count += 1
          return `[《${innerRaw}》](<${normPath}>)`
        }
      }
    }
    for (const candidate of candidates) {
      for (const [key, path] of uniq) {
        if (sequenceRatio(candidate, key) >= 0.85) {
          const normPath = path.startsWith('../inputs/') && !path.startsWith('../../')
            ? `../${path}`
            : path
          count += 1
          return `[《${innerRaw}》](<${normPath}>)`
        }
      }
    }
    return full
  }
  const newSec = secText.replace(bracketRe, replace)
  const newText = text.slice(0, secMatch.index) + newSec + text.slice(secMatch.index + secMatch[0].length)
  return [count, newText]
}

function autoInlineCrossRefs(swrs: MergeSwr[], specId: string): number {
  const funcDescRe = /^- \*\*功能描述\*\*\s*[:：]\s*(.+?)(?=[。]|\.[\s（(]|$)/m
  const truncateSafe = (desc: string, limit = 120): string => {
    const chars = Array.from(desc)
    if (chars.length <= limit) return stripCharsRight(desc, '，,；; ')
    let cut = chars.slice(0, limit).join('')
    if ((cut.match(/\[/g)?.length ?? 0) > (cut.match(/\]/g)?.length ?? 0)) {
      const lastClose = cut.lastIndexOf(']')
      if (lastClose > 0) cut = cut.slice(0, lastClose + 1)
    }
    if ((cut.match(/（/g)?.length ?? 0) > (cut.match(/）/g)?.length ?? 0)) {
      const lastOpen = cut.lastIndexOf('（')
      if (lastOpen > 0) cut = cut.slice(0, lastOpen)
    }
    return stripCharsRight(cut, '，,；; ')
  }
  const descMap = new Map<string, string>()
  for (const swr of swrs) {
    const match = funcDescRe.exec(swr.body)
    if (match) {
      const desc = (match[1] ?? '').trim()
      descMap.set(swr.formal_id ?? '', truncateSafe(desc))
    }
  }
  if (descMap.size === 0) return 0
  const exemptFields = new Set(['接口依赖', '关联需求', '上层追溯', '需求来源'])
  const fieldLineRe = /^- \*\*([^*]+)\*\*\s*[:：]/
  const xrefLinkSource = `(?:(?:参见|详见|参考|见)\\s*)?\\[(${escapeRegExp(specId)}-SWR-[A-Z]+-\\d{4})\\]\\(#[^)]+\\)`
  const xrefBareSource = `(?:参见|详见|参考|见)\\s*(${escapeRegExp(specId)}-SWR-[A-Z]+-\\d{4})(?!\\s*(?:\\{|（).*?(?:\\}|）))`
  let total = 0
  for (const swr of swrs) {
    const outLines: string[] = []
    for (const line of pySplitLines(swr.body)) {
      const fm = fieldLineRe.exec(line)
      if (fm && exemptFields.has((fm[1] ?? '').trim())) {
        outLines.push(line)
        continue
      }
      let outLine = line.replace(
        new RegExp(xrefLinkSource, 'g'),
        (full: string, targetId: string) => {
          if (!descMap.has(targetId) || targetId === swr.formal_id) return full
          total += 1
          return `（即 ${descMap.get(targetId) ?? ''}）`
        },
      )
      outLine = outLine.replace(
        new RegExp(xrefBareSource, 'g'),
        (full: string, targetId: string) => {
          if (!descMap.has(targetId) || targetId === swr.formal_id) return full
          total += 1
          return `（即 ${descMap.get(targetId) ?? ''}）`
        },
      )
      outLines.push(outLine)
    }
    swr.body = outLines.join('\n')
    if (!swr.body.endsWith('\n')) swr.body += '\n'
  }
  return total
}

function stripMergeDividers(body: string): string {
  let out = stripCategoryDividers(body)
  out = out.replace(TITLE_LINE_RE, '')
  out = out.replace(/\n{3,}/g, '\n\n')
  return `${out.replace(/\s+$/, '')}\n`
}

function countChars(text: string): number {
  return Array.from(text).length
}

function countNewlines(text: string): number {
  let count = 0
  for (const ch of text) {
    if (ch === '\n') count += 1
  }
  return count
}

function pathPartsCount(path: string): number {
  return normalizePath(path)
    .split(/[\\/]+/)
    .filter(part => part !== '' && part !== '.')
    .length
}

function outputDepth(outputPath: string, cwd: string): number {
  let parent = dirname(normalizePath(outputPath))
  if (isAbsolute(outputPath)) {
    const rel = relative(cwd, normalizePath(outputPath))
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
      parent = dirname(rel)
    } else {
      const parts = normalizePath(parent).split(/[\\/]+/).filter(part => part !== '')
      parent = parts.slice(-4).join('/')
    }
  }
  return Math.max(pathPartsCount(parent) - 1, 1)
}

/**
 * End-to-end merge: load partials, assign ids, normalize/cross-link bodies,
 * and assemble the SW-SRS, id-map, TBD, and not-implemented documents.
 * @param specId - full spec id.
 * @param partialDir - partial directory.
 * @param config - loaded config.
 * @param prdIndexPath - prd_index.json path.
 * @param outputPath - SW-SRS output path.
 * @param cwd - workspace root.
 * @returns merge summary.
 */
export function merge(
  specId: string,
  partialDir: string,
  config: JsonRecord,
  prdIndexPath: string,
  outputPath: string,
  cwd: string,
): MergeSummary {
  const depth = outputDepth(outputPath, cwd)
  const parsedIndex: unknown = JSON.parse(readTextAt(cwd, prdIndexPath))
  const prdIndex = isRecord(parsedIndex) ? parsedIndex : {}
  const prdIdPattern = 'prd_id_pattern' in prdIndex
    ? pyStrValue(prdIndex.prd_id_pattern)
    : DEFAULT_PRD_ID_PATTERN
  const domains = (Array.isArray(config.domains) ? config.domains : []).map(asRecord)
  const shardOrder = domains.map(dom => strVal(dom.id))

  validateNoShortForm(partialDir, shardOrder, cwd)
  const swrs = loadAllPartials(partialDir, shardOrder, cwd, MERGE_SWR_HEADER_RE)

  let reclassifiedRes = 0
  for (const swr of swrs) {
    if (LEGACY_CATS.has(swr.cat)) {
      swr.cat = 'FUN'
      reclassifiedRes += 1
    }
  }
  for (const swr of swrs) swr.body = stripMergeDividers(swr.body)

  const idMap = assignFormalIds(swrs, specId, shardOrder)
  for (const swr of swrs) {
    swr.body = rewriteTempIds(swr.body, idMap)
    swr.title = rewriteTempIds(swr.title, idMap)
    swr.body = normalizeLinks(swr.body, depth)
  }
  normalizeInterfaceDepField(swrs, specId)
  injectRelatedField(swrs, specId, prdIdPattern)
  const protoLinksInjected = injectProtocolAnchors(swrs, config, depth)
  linkifySwrRefs(swrs, specId)

  const swrsNotImpl = swrs.filter(swr => NOT_IMPL_MARKERS.some(marker => swr.title.includes(marker)))
  const autoInlined = autoInlineCrossRefs(swrs, specId)
  const today = formatLocalDate(new Date())

  const pre = buildPreamble(specId, prdIndexPath, config, today, undefined, undefined, depth)
  const chapters = CATS.map(cat => buildChapter(cat, swrs, shardOrder, config))
  const rtm = buildRtm(swrs, prdIdPattern)
  const stats = buildStats(swrs, config)
  let final = `${pre}${chapters.join('\n\n---\n\n')}\n${rtm}${stats}\n`
  const [, linkedFinal] = linkifyDocNamesInTbd(final, config)
  final = linkedFinal

  const outAbs = resolve(cwd, outputPath)
  mkdirSync(dirname(outAbs), { recursive: true })
  writeFileSync(outAbs, final, 'utf8')

  let notImplPath: string | null = null
  let notImplCount = 0
  if (swrsNotImpl.length > 0) {
    notImplCount = swrsNotImpl.length
    notImplPath = normalizePath(join(dirname(outputPath), `not-implemented-${siblingStem(specId)}.md`))
    let notImplPre = pre.replace(`# ${specId} 软件需求规格`, `# ${specId} 无需实现需求清单`)
    const notImplIntro = `

> **文档说明**：本文档列出因 PRD 描述与实际需求不符而标注为"无需实现"的需求。
> 这些需求已从主 SW-SRS 文档中分离，保留在此作为追溯记录。

`
    const splitAt = notImplPre.indexOf('\n\n')
    if (splitAt >= 0) {
      notImplPre = `${notImplPre.slice(0, splitAt)}${notImplIntro}${notImplPre.slice(splitAt + 2)}`
    }
    const notImplChapters = CATS.map(cat => buildChapter(cat, swrsNotImpl, shardOrder, config))
    const notImplRtm = buildRtm(swrsNotImpl, prdIdPattern)
    const notImplStats = buildStats(swrsNotImpl, config)
    const notImplFinal = `${notImplPre}${notImplChapters.join('\n\n---\n\n')}\n${notImplRtm}${notImplStats}\n`
    writeFileSync(resolve(cwd, notImplPath), notImplFinal, 'utf8')
  }

  const mapPath = normalizePath(join(dirname(outputPath), `id-map-${siblingStem(specId)}.json`))
  writeFileSync(resolve(cwd, mapPath), JSON.stringify(idMap, null, 2), 'utf8')

  const tbdPath = normalizePath(join(dirname(outputPath), `tbd-${siblingStem(specId)}.md`))
  writeFileSync(
    resolve(cwd, tbdPath),
    renderTbdFile(specId, swrs, pyName(outputPath)),
    'utf8',
  )
  const tbdCount = collectTbdRows(swrs).length

  const residual = final.match(/[Dd]\d+[A-Za-z]?-SWR-(?:FUN|IF|SAF|PERF|RES)-T\d+/g) ?? []
  const byCat: Record<string, number> = {}
  for (const cat of CATS) byCat[cat] = swrs.filter(swr => swr.cat === cat).length
  const result: MergeSummary = {
    output: normalizePath(outputPath),
    id_map: mapPath,
    tbd_output: tbdPath,
    tbd_count: tbdCount,
    swr_total: swrs.length,
    swr_normal: swrs.length,
    swr_not_implemented: notImplCount,
    by_cat: { ...byCat },
    by_cat_normal: { ...byCat },
    residual_temp_ids: residual.length,
    lines: countNewlines(final),
    chars: countChars(final),
    prd_id_pattern: prdIdPattern,
    reclassified_res_to_fun: reclassifiedRes,
    protocol_anchor_links_injected: protoLinksInjected,
    cross_refs_auto_inlined: autoInlined,
  }
  if (notImplPath) result.not_impl_output = notImplPath
  return result
}
