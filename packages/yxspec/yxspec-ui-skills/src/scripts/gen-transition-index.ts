/**
 * Mechanically rebuild the UE transition index and state-machine reconciliation
 * from the section-six transition tables in the UE markdown tree.
 * Converted from `gen_transition_index.py`.
 * @module @deepseek-ai/dsh-yxspec-ui-skills/src/scripts/gen-transition-index
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import type { Dirent } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  isRecord,
  pyRepr,
  pyText,
  writeTextFile,
} from './uiue-verify.ts'
import type { JsonRecord } from './uiue-verify.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** Index schema identifier. */
export const SCHEMA = 'uiue-transition-index/v2'
/** Fixed note recorded in the generated JSON. */
export const NOTE = '由 §六 结构化四列表机械生成，无推断成分'

/** HMI mode vocabulary (format authority). */
export const HMI_MODES = [
  'BOOT_ANI', 'PASSWORD', 'MOTION_ALARM', 'ENTRY_ANIM', 'SELF_CHECK', 'NORMAL',
  'D_GEAR', 'P_D_TRANSITION', 'CHARGE', 'BURN_IN', 'SHUTDOWN', 'CAST',
  'TEST_BG1', 'TEST_BG2', 'UPGRADE', 'TEST_BMP',
] as const

/** Menu-state vocabulary (used for validation and classification only). */
export const MENU_STATES = [
  'P_GEAR', 'PREVIEW', 'DRIVING_INFO', 'NAVI', 'MUSIC', 'PHONE', 'PHONE_INCOMING',
  'PHONE_DIALING', 'PHONE_IN_CALL', 'SETTINGS', 'SETTINGS_VEHICLE', 'SETTINGS_DRIVE',
  'SETTINGS_CONNECT', 'SETTINGS_PHONE', 'SETTINGS_WIFI', 'SETTINGS_SYSTEM',
  'SETTINGS_CUSTOM_SWITCH', 'SETTINGS_BRIGHTNESS', 'SETTINGS_VOLUME',
  'SETTINGS_SYSTEM_INFO', 'SETTINGS_FAULT_CONTENT', 'FACTORY_RESET_DIALOG',
  'CLEAR_PHONE_DIALOG', 'INTERNAL_VERSION_DIALOG', 'TEST_WORKWEAR',
] as const

/** Screen-id pattern (`12-03拨号`). */
const SCREEN_ID_RE = /^\d{2}-\d{2}/
/** Identifier prefixes. */
const IDENT_PREFIXES = ['浮层:', '同屏:', '外部:']
/** Literal target tokens. */
const LITERALS = ['out_of_scope', '?']
/** Section-six heading matcher. */
const SEC6_RE = /^##\s*六\s*[、,.．]?\s*界面跳转\s*$/m
/** Any level-two heading matcher. */
const H2_RE = /^##\s/m
/** Bare mode name pattern. */
const BARE_MODE_RE = /^[A-Z][A-Z0-9_]*$/
/** Leading backtick identifier pattern. */
const IDENT_HEAD_RE = /^`[^`]+`/
/** Screen-name to HMI-mode rules in match order. */
const SCREEN_MODE_RULES: readonly (readonly [string, string | null])[] = [
  ['^00-05', 'D_GEAR'],
  ['^00-', 'NORMAL'],
  ['^01-02', 'SELF_CHECK'],
  ['^01-04', 'PASSWORD'],
  ['^01-05密码错误', 'PASSWORD'],
  ['^01-05开机密码输入错误', 'PASSWORD'],
  ['^01-05车主已收到异动报警通知', 'MOTION_ALARM'],
  ['^01-06', 'SHUTDOWN'],
  ['^02-', 'SHUTDOWN'],
  ['^03-', 'CHARGE'],
  ['^06-', 'D_GEAR'],
  ['^07-01', 'NORMAL'],
  ['^07-', 'NORMAL'],
  ['^1[123]-', 'NORMAL'],
  ['^10-0[45]', 'CAST'],
  ['^10-', 'NORMAL'],
  ['^14-', null],
  ['^15-', 'P_D_BY_NAME'],
  ['^16-', 'UPGRADE'],
  ['^17-', 'NORMAL'],
  ['^08-', 'NORMAL'],
  ['^09-', 'NORMAL'],
]

/** Non-mode source sentinel. */
const NON_STATE_LABEL = '<非状态触发>'

/** One parsed section-six row tuple: from, trigger, to_raw, target, type. */
export type Sec6Row = [string, string, string, string, string]

/** One UE transition record serialized to JSON. */
export interface UeTransition extends JsonRecord {
  from: string
  trigger: string
  to_raw: string
  target: string
  type: string
}

/** One discovered UE markdown file. */
export interface UeFile {
  domain: string
  screen: string
  path: string
}

/** Build output for one root tree. */
export interface BuildResult {
  files: UeFile[]
  shape: Map<string, number>
  perScreen: Map<string, Sec6Row[]>
  screenModes: Map<string, string | null>
  ueTransitions: UeTransition[]
}

/** Reconciliation result across groups A through E. */
export interface ReconcileResult {
  code_edges: [string, string][]
  ue_edges: [string, string][]
  junk: [string, string, unknown][]
  A: [string, string][]
  B: [string, string][]
  C: [string, string][]
  D: string[]
  E: [string, string][]
  modes_with_screen: string[]
}

/** Compare two strings by code point order. */
function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

/** Compare two string tuples lexicographically. */
function comparePairs(left: readonly [string, string], right: readonly [string, string]): number {
  return compareStrings(left[0], right[0]) || compareStrings(left[1], right[1])
}

/** Recursively compare JSON-like values with object key-order insensitivity. */
function deepEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
    return left.every((item, index) => deepEqual(item, right[index]))
  }
  if (isRecord(left) || isRecord(right)) {
    if (!isRecord(left) || !isRecord(right)) return false
    const leftKeys = Object.keys(left)
    const rightKeys = Object.keys(right)
    if (leftKeys.length !== rightKeys.length) return false
    return leftKeys.every(key => Object.hasOwn(right, key) && deepEqual(left[key], right[key]))
  }
  return false
}

/**
 * Map a screen name to its HMI mode, or null for stateless overlay screens.
 * @param screen - markdown filename without extension.
 * @returns HMI mode name or null.
 */
export function screenMode(screen: string): string | null {
  for (const [pattern, mode] of SCREEN_MODE_RULES) {
    if (new RegExp(pattern).test(screen)) {
      if (mode === 'P_D_BY_NAME') {
        if (/(—P|\sP$|P档)/.test(screen)) return 'NORMAL'
        if (/(- D|\sD$|D档)/.test(screen)) return 'D_GEAR'
        return null
      }
      return mode
    }
  }
  return null
}

/**
 * Normalize a code-side `src_mode` value to a bare mode or the non-state sentinel.
 * @param srcMode - raw source mode string.
 * @returns normalized source mode.
 */
export function normSrc(srcMode: string): string {
  const value = (srcMode || '').trim()
  if (value.startsWith('HMI_MODE_')) return value.slice('HMI_MODE_'.length)
  if (BARE_MODE_RE.test(value)) return value
  return NON_STATE_LABEL
}

/**
 * Normalize a code-side target; only `HMI_MODE_XXX` is a state-transition target.
 * @param rawTarget - raw target string.
 * @returns bare mode name or null.
 */
export function normTarget(rawTarget: string): string | null {
  const value = (rawTarget || '').trim()
  if (value.startsWith('HMI_MODE_')) return value.slice('HMI_MODE_'.length)
  return null
}

/** Recursively collect markdown files under a directory. */
function walkMarkdown(dir: string, out: string[]): void {
  let entries: Dirent[]
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch (_error) {
    // Missing directories yield no markdown files.
    return
  }
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walkMarkdown(full, out)
    else if (entry.isFile() && entry.name.endsWith('.md')) out.push(full)
  }
}

/**
 * List UE markdown files sorted by domain and screen name.
 * @param root - parsed_ui_ue library root.
 * @param excludeDomains - domains to skip.
 * @returns sorted file entries.
 */
export function iterUeFiles(root: string, excludeDomains: ReadonlySet<string>): UeFile[] {
  const ueRoot = join(root, 'ue')
  const fullPaths: string[] = []
  walkMarkdown(ueRoot, fullPaths)
  const out: UeFile[] = []
  for (const full of fullPaths) {
    const rel = full.slice(ueRoot.length + 1)
    const domain = rel.split(sep)[0] ?? ''
    if (excludeDomains.has(domain)) continue
    const base = rel.split(sep).at(-1) ?? ''
    out.push({ domain, screen: base.slice(0, -3), path: full })
  }
  out.sort((left, right) => compareStrings(left.domain, right.domain)
    || compareStrings(left.screen, right.screen))
  return out
}

/**
 * Extract the body of the section-six transition section.
 * @param text - markdown text.
 * @returns section body or null when absent.
 */
export function extractSec6(text: string): string | null {
  const match = SEC6_RE.exec(text)
  if (match === null) return null
  const rest = text.slice(match.index + match[0].length)
  const next = H2_RE.exec(rest)
  return next === null ? rest : rest.slice(0, next.index)
}

/** Python `str.strip(chars)` emulation. */
function stripChars(value: string, chars: string): string {
  const set = new Set(chars)
  let start = 0
  let end = value.length
  while (start < end && set.has(value[start] ?? '')) start += 1
  while (end > start && set.has(value[end - 1] ?? '')) end -= 1
  return value.slice(start, end)
}

/**
 * Parse four-column data rows from a section-six body.
 * @param body - section text.
 * @param screen - screen name used when the source cell is `-` or `—`.
 * @returns parsed row tuples.
 */
export function parseSec6Rows(body: string, screen: string): Sec6Row[] {
  const rows: Sec6Row[] = []
  for (const line of body.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('|')) continue
    if (/^\|[\s\-:|]+\|$/.test(trimmed)) continue
    const cells = stripChars(trimmed, '|').split('|').map(cell => cell.trim())
    if (cells.length !== 4 || cells.some(cell => cell === '')) continue
    if (cells[0] === '来源') continue
    const toRaw = cells[2] ?? ''
    const match = /^`([^`]+)`/.exec(toRaw)
    const target = match?.[1] ?? '?'
    const source = cells[0] !== '-' && cells[0] !== '—' ? (cells[0] ?? '') : screen
    rows.push([source, cells[1] ?? '', toRaw, target, cells[3] ?? ''])
  }
  return rows
}

/**
 * Classify a target identifier.
 * @param target - target token.
 * @returns target category.
 */
export function targetKind(target: string): string {
  if (LITERALS.includes(target)) return target
  if (target.startsWith('HMI_MODE_')) return 'HMI_MODE_*'
  if (target.startsWith('MENU_STATE_')) return 'MENU_STATE_*'
  for (const prefix of IDENT_PREFIXES) {
    if (target.startsWith(prefix)) return `${prefix}*`
  }
  if (SCREEN_ID_RE.test(target)) return '屏号'
  return 'OTHER'
}

/**
 * Remove the leading backtick identifier and wrapping full-width parentheses.
 * @param toRaw - raw destination cell text.
 * @returns plain display text.
 */
export function plainText(toRaw: string): string {
  const withoutIdent = toRaw.replace(IDENT_HEAD_RE, '')
  return stripChars(stripChars(withoutIdent, '（'), '）')
}

/**
 * Build the transition index from all UE markdown files.
 * @param root - parsed_ui_ue library root.
 * @param excludeDomains - domains to skip.
 * @returns built file list, shape counts, per-screen rows, modes, and transitions.
 */
export function build(root: string, excludeDomains: ReadonlySet<string>): BuildResult {
  const files = iterUeFiles(root, excludeDomains)
  const ueTransitions: UeTransition[] = []
  const shape = new Map<string, number>()
  const perScreen = new Map<string, Sec6Row[]>()
  const screenModes = new Map<string, string | null>()
  const bump = (key: string): void => {
    shape.set(key, (shape.get(key) ?? 0) + 1)
  }
  for (const file of files) {
    const text = readFileSync(file.path, 'utf8')
    const body = extractSec6(text)
    if (body === null) {
      bump('无§六（alias 桩）')
      continue
    }
    bump('已结构化')
    screenModes.set(file.screen, screenMode(file.screen))
    const rows = parseSec6Rows(body, file.screen)
    perScreen.set(file.screen, rows)
    for (const [source, trigger, toRaw, target, type] of rows) {
      ueTransitions.push({ from: source, trigger, to_raw: toRaw, target, type })
    }
  }
  return { files, shape, perScreen, screenModes, ueTransitions }
}

/**
 * Fold UE-declared screen edges into `(sourceMode, targetMode)` pairs.
 * @param buildResult - result from {@link build}.
 * @returns deduplicated mode-edge pairs in first-seen order.
 */
export function foldUeEdges(buildResult: BuildResult): [string, string][] {
  const modes = buildResult.screenModes
  const edges: [string, string][] = []
  const seen = new Set<string>()
  for (const row of buildResult.ueTransitions) {
    const sourceMode = modes.get(row.from)
    if (!sourceMode) continue
    let targetMode: string | null
    if (row.target.startsWith('HMI_MODE_')) {
      targetMode = row.target.slice('HMI_MODE_'.length)
    } else if (row.target.startsWith('MENU_STATE_')) {
      targetMode = 'NORMAL'
    } else if (SCREEN_ID_RE.test(row.target)) {
      targetMode = modes.get(row.target) ?? null
      if (!targetMode) continue
    } else {
      continue
    }
    const key = `${sourceMode}\u0000${targetMode}`
    if (!seen.has(key)) {
      seen.add(key)
      edges.push([sourceMode, targetMode])
    }
  }
  return edges
}

/**
 * Extract valid and junk code-side mode edges from inherited calls.
 * @param calls - inherited `code_mode_switch_calls` records.
 * @returns deduplicated valid edges and discarded non-state targets.
 */
export function codeEdges(calls: readonly JsonRecord[]): {
  edges: [string, string][]
  junk: [string, string, unknown][]
} {
  const edges: [string, string][] = []
  const seen = new Set<string>()
  const junk: [string, string, unknown][] = []
  const junkSeen = new Set<string>()
  for (const call of calls) {
    const rawSource = call.src_mode
    const source = normSrc(typeof rawSource === 'string' ? rawSource : (rawSource == null ? '' : String(rawSource)))
    const rawTargetValue = call.target
    const rawTarget = (typeof rawTargetValue === 'string' ? rawTargetValue : (rawTargetValue == null ? '' : String(rawTargetValue))).trim()
    const target = normTarget(rawTarget)
    if (target === null) {
      const key = `${source}\u0000${rawTarget}`
      if (!junkSeen.has(key)) {
        junkSeen.add(key)
        const file = Object.hasOwn(call, 'file') ? call.file : ''
        junk.push([source, rawTarget, file])
      }
      continue
    }
    const key = `${source}\u0000${target}`
    if (!seen.has(key)) {
      seen.add(key)
      edges.push([source, target])
    }
  }
  return { edges, junk }
}

/**
 * Reconcile code edges against UE-declared edges into groups A through E.
 * @param buildResult - result from {@link build}.
 * @param calls - inherited code-side call records.
 * @returns reconciliation groups.
 */
export function reconcile(buildResult: BuildResult, calls: readonly JsonRecord[]): ReconcileResult {
  const code = codeEdges(calls)
  const ueEdges = foldUeEdges(buildResult)
  const ueSet = new Set(ueEdges.map(([left, right]) => `${left}\u0000${right}`))
  const codeSet = new Set(code.edges.map(([left, right]) => `${left}\u0000${right}`))
  const modesWithScreen = new Set<string>()
  for (const mode of buildResult.screenModes.values()) {
    if (mode) modesWithScreen.add(mode)
  }
  const known = new Set<string>(HMI_MODES)
  const hasUe = (edge: readonly [string, string]): boolean => ueSet.has(`${edge[0]}\u0000${edge[1]}`)
  const hasCode = (edge: readonly [string, string]): boolean => codeSet.has(`${edge[0]}\u0000${edge[1]}`)
  const C = code.edges.filter(edge => modesWithScreen.has(edge[0]) && hasUe(edge)).sort(comparePairs)
  const A = code.edges.filter(edge => modesWithScreen.has(edge[0]) && !hasUe(edge)).sort(comparePairs)
  const E = code.edges.filter(edge => !modesWithScreen.has(edge[0])).sort(comparePairs)
  const B = ueEdges.filter(edge => !hasCode(edge)).sort(comparePairs)
  const D = [...new Set(buildResult.ueTransitions
    .filter(row => row.target.startsWith('MENU_STATE_'))
    .map(row => row.target))].sort(compareStrings)
  return {
    code_edges: code.edges,
    ue_edges: ueEdges,
    junk: code.junk,
    A,
    B,
    C,
    D,
    E,
    modes_with_screen: [...modesWithScreen].filter(mode => known.has(mode)).sort(compareStrings),
  }
}

/** Python dict repr for shape counts. */
function dictRepr(entries: ReadonlyMap<string, number>): string {
  return `{${[...entries].map(([key, value]) => `${pyRepr(key)}: ${value}`).join(', ')}}`
}

/**
 * Render the transition index markdown.
 * @param buildResult - built index data.
 * @param rec - reconciliation groups.
 * @param dateStr - fixed generated date.
 * @param _root - library root (unused; retained for signature parity).
 * @returns markdown ending with one newline.
 */
export function renderMd(buildResult: BuildResult, rec: ReconcileResult, _dateStr: string, _root: string): string {
  const lines: string[] = []
  const { A, B, C, D, E } = rec
  const ue = buildResult.ueTransitions
  lines.push('# UE 跳转索引与状态机对账（§六 结构化后**机械生成**）')
  lines.push('')
  lines.push('> **本文件由 `ue/*/*.md` 的 §六 四列表直接生成**'
    + '（格式规范见 [transition-format-spec.md](./transition-format-spec.md)）。')
  lines.push('> 生成脚本：`mastergo-to-lvgl/scripts/gen_transition_index.py`'
    + '（`--check` 可复现校验）。上一版是「正则猜散文」产物，已废 —— 本版无推断成分。')
  lines.push('> 关联：[state-screen-map.md](./state-screen-map.md)（状态 ↔ 屏 映射表）。')
  lines.push('')
  lines.push('## 1. 总览')
  lines.push('')
  lines.push(`- §六 形态：${dictRepr(buildResult.shape)}`)
  lines.push(`- 跳转条目 **${ue.length}** 条`)
  lines.push('')
  const kinds = new Map<string, number>()
  for (const row of ue) {
    const kind = targetKind(row.target)
    kinds.set(kind, (kinds.get(kind) ?? 0) + 1)
  }
  const kindRows = [...kinds.entries()].sort((left, right) => right[1] - left[1])
  lines.push('| 去向标识类别 | 条数 | 占比 |')
  lines.push('| --- | --- | --- |')
  for (const [kind, count] of kindRows) {
    const pct = ue.length > 0 ? Math.trunc(pyRoundInt(100.0 * count / ue.length)) : 0
    lines.push(`| \`${kind}\` | ${count} | ${pct}% |`)
  }
  lines.push('')
  const nq = kinds.get('?') ?? 0
  const ok = ue.length - nq
  const rate = ue.length > 0 ? Math.trunc(pyRoundInt(100.0 * ok / ue.length)) : 0
  lines.push(`> **可对账率**：上表中除 \`?\` 外全部为结构化标识 → **${rate}%**`
    + `（\`?\` = ${nq} 处，原文已留档待人工确认）`)
  lines.push('')
  lines.push('## 2. 与基线状态机对账（散文已消除，本次为**机械比对**）')
  lines.push('')
  lines.push('```')
  lines.push(`UE 声明边 ${rec.ue_edges.length}   代码边 ${rec.code_edges.length}`)
  if (rec.junk.length > 0) {
    lines.push(`（另有 ${rec.junk.length} 条非状态目标边 = 代码快照里的正则残渣（\`target\`/\`next\`/\`mode\`），`
      + '非状态转移，未计入 A~E；详见脚本 stdout 诊断）')
  }
  lines.push('')
  lines.push(`## A. 代码有、UE 未声明 —— 源态有屏（真缺口 ${A.length} 条）`)
  for (const [source, target] of A) lines.push(`  - ${source} → ${target}`)
  lines.push('')
  lines.push(`## B. UE 声明、代码无对应边（${B.length} 条）`)
  for (const [source, target] of B) lines.push(`  - ${source} → ${target}`)
  lines.push('')
  lines.push(`## C. 双方一致（${C.length} 条）`)
  lines.push(`  ${C.map(([source, target]) => `${source}→${target}`).join('、')}`)
  lines.push('')
  lines.push(`## D. UE 声明的菜单态去向（机器 B，共 ${D.length} 种）`)
  lines.push(`  ${D.map(item => `:${item}`).join('、')}`)
  lines.push('')
  lines.push(`## E. 源态无屏的代码边（动画/产线/外部触发，${E.length} 条，属预期）`)
  lines.push(`  ${E.map(([source, target]) => `${source}→${target}`).join('、')}`)
  lines.push('```')
  lines.push('')
  lines.push('## 3. 逐屏索引')
  lines.push('')
  for (const [screen, rows] of buildResult.perScreen) {
    lines.push(`### ${screen}`)
    lines.push('')
    lines.push('| 触发 | 去向标识 | 类型 | 原文 |')
    lines.push('| --- | --- | --- | --- |')
    for (const [, trigger, toRaw, target, type] of rows) {
      const display = target !== '?' ? target : '?'
      lines.push(`| ${trigger} | \`${display}\` | ${type} | ${plainText(toRaw)} |`)
    }
    lines.push('')
  }
  return `${lines.join('\n').replace(/\n+$/, '')}\n`
}

/** Python round() to integer (half-even). */
function pyRoundInt(value: number): number {
  const lower = Math.floor(value)
  const diff = value - lower
  if (Math.abs(diff - 0.5) < 1e-9) return lower % 2 === 0 ? lower : lower + 1
  return Math.round(value)
}

/**
 * Render the transition index JSON document.
 * @param buildResult - built index data.
 * @param _rec - reconciliation groups (retained for signature parity).
 * @param dateStr - generated date.
 * @param calls - inherited code-side snapshot preserved verbatim.
 * @returns JSON-serializable document.
 */
export function renderJson(
  buildResult: BuildResult,
  _rec: ReconcileResult,
  dateStr: string,
  calls: unknown,
): JsonRecord {
  return {
    schema: SCHEMA,
    generated: dateStr,
    note: NOTE,
    ue_transitions: buildResult.ueTransitions,
    code_mode_switch_calls: calls,
  }
}

/**
 * Diff old and new transition lists as multisets.
 * @param oldRows - existing transition records.
 * @param newRows - rebuilt transition records.
 * @returns added and removed 5-tuples.
 */
export function diffUe(
  oldRows: readonly JsonRecord[],
  newRows: readonly UeTransition[],
): [unknown[], unknown[]] {
  type Entry = { tuple: [unknown, unknown, unknown, unknown, unknown]; count: number }
  const keyOf = (row: JsonRecord): string => JSON.stringify([
    Object.hasOwn(row, 'from') ? row.from : null,
    Object.hasOwn(row, 'trigger') ? row.trigger : null,
    Object.hasOwn(row, 'to_raw') ? row.to_raw : null,
    Object.hasOwn(row, 'target') ? row.target : null,
    Object.hasOwn(row, 'type') ? row.type : null,
  ])
  const tupleOf = (row: JsonRecord): [unknown, unknown, unknown, unknown, unknown] => [
    Object.hasOwn(row, 'from') ? row.from : null,
    Object.hasOwn(row, 'trigger') ? row.trigger : null,
    Object.hasOwn(row, 'to_raw') ? row.to_raw : null,
    Object.hasOwn(row, 'target') ? row.target : null,
    Object.hasOwn(row, 'type') ? row.type : null,
  ]
  const oldMap = new Map<string, Entry>()
  for (const row of oldRows) {
    if (!isRecord(row)) continue
    const key = keyOf(row)
    const existing = oldMap.get(key)
    if (existing === undefined) oldMap.set(key, { tuple: tupleOf(row), count: 1 })
    else existing.count += 1
  }
  const newMap = new Map<string, Entry>()
  for (const row of newRows) {
    const key = keyOf(row)
    const existing = newMap.get(key)
    if (existing === undefined) newMap.set(key, { tuple: tupleOf(row), count: 1 })
    else existing.count += 1
  }
  const added: unknown[] = []
  for (const [key, entry] of newMap) {
    const delta = entry.count - (oldMap.get(key)?.count ?? 0)
    for (let index = 0; index < delta; index += 1) added.push(entry.tuple)
  }
  const removed: unknown[] = []
  for (const [key, entry] of oldMap) {
    const delta = entry.count - (newMap.get(key)?.count ?? 0)
    for (let index = 0; index < delta; index += 1) removed.push(entry.tuple)
  }
  return [added, removed]
}

/** Model-facing description of the transition index generator. */
export const description = 'Rebuild transition-index.json and transition-index.md mechanically from the '
  + 'section-six transition tables in ue/**/*.md, reconciling UE edges with the inherited code snapshot.'

/** Operation parameters mirroring the original `gen_transition_index.py` CLI flags. */
export const parameters = {
  root: {
    type: 'string',
    description: 'parsed_ui_ue library root; falls back to MG_TRANSITION_ROOT.',
  },
  outJson: {
    type: 'string',
    description: 'Output JSON path; defaults to <root>/transition-index.json.',
  },
  outMd: {
    type: 'string',
    description: 'Output markdown path; defaults to <root>/transition-index.md.',
  },
  inheritFrom: {
    type: 'string',
    description: 'Existing JSON providing code_mode_switch_calls; defaults to <root>/transition-index.json.',
  },
  date: {
    type: 'string',
    description: 'Fixed generated date (YYYY-MM-DD) for idempotence.',
  },
  excludeDomain: {
    type: 'array',
    items: { type: 'string' },
    description: 'Domains to skip (repeatable).',
  },
  check: {
    type: 'boolean',
    description: 'Compare without writing; returns exit code 1 on differences.',
  },
  quiet: {
    type: 'boolean',
    description: 'Suppress stdout diagnostics.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Format a local date as YYYY-MM-DD. */
function localDate(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** Read JSON file assuming it exists. */
function readJson(path: string): unknown {
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
  return parsed
}

/** Whether a path exists as a regular file. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (_error) {
    // Missing or unreadable paths are not files.
    return false
  }
}

/**
 * Run the transition index rebuild.
 * @param args - validated parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code (0 success, 1 check mismatch, 2 missing root/snapshot), output, and paths.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const rootArg = args.root ?? process.env.MG_TRANSITION_ROOT ?? ''
  if (!rootArg) {
    return {
      exitCode: 2,
      output: '--root 未提供（基线不内置机器路径；请传 --root 或设 MG_TRANSITION_ROOT）',
    }
  }
  const root = resolve(ctx.cwd, rootArg)
  const outJson = args.outJson ? resolve(ctx.cwd, args.outJson) : join(root, 'transition-index.json')
  const outMd = args.outMd ? resolve(ctx.cwd, args.outMd) : join(root, 'transition-index.md')
  const inherit = args.inheritFrom ? resolve(ctx.cwd, args.inheritFrom) : join(root, 'transition-index.json')
  const dateStr = args.date || localDate(new Date())
  if (!isFile(inherit)) {
    return {
      exitCode: 2,
      output: `ERROR: 找不到代码侧快照 ${inherit}\n`
        + '       本脚本不重算代码侧；请用 --inherit-from 指定既有 transition-index.json。',
    }
  }
  const oldDoc = readJson(inherit)
  const callsValue: unknown = isRecord(oldDoc) && Object.hasOwn(oldDoc, 'code_mode_switch_calls')
    ? oldDoc.code_mode_switch_calls
    : []
  const calls: JsonRecord[] = Array.isArray(callsValue) ? callsValue.filter(isRecord) : []
  const buildResult = build(root, new Set(args.excludeDomain ?? []))
  const rec = reconcile(buildResult, calls)
  const newDoc = renderJson(buildResult, rec, dateStr, callsValue)
  const newMd = renderMd(buildResult, rec, dateStr, root)

  let baseUe: JsonRecord[] = []
  if (isFile(outJson)) {
    try {
      const baseDoc = readJson(outJson)
      if (isRecord(baseDoc) && Array.isArray(baseDoc.ue_transitions)) {
        baseUe = baseDoc.ue_transitions.filter(isRecord)
      }
    } catch (_error) {
      // Unparseable existing output is treated as having no prior transitions.
      baseUe = []
    }
  }
  const [added, removed] = diffUe(baseUe, buildResult.ueTransitions)
  const lines: string[] = []
  if (!args.quiet) {
    lines.push('== 重建结果 ==')
    lines.push(`  root: ${root}`)
    lines.push(`  §六 形态: ${dictRepr(buildResult.shape)}`)
    lines.push(`  ue_transitions: 既有产物 ${baseUe.length} → 重建 ${buildResult.ueTransitions.length}`)
    lines.push(`  新增 ${added.length} 条 / 消失 ${removed.length} 条`)
    for (const row of added.slice(0, 40) as [unknown, unknown, unknown, unknown, unknown][]) {
      lines.push(`    + ${pyText(row[0])} | ${pyText(row[1])} | ${pyText(row[3])}`)
    }
    for (const row of removed.slice(0, 40) as [unknown, unknown, unknown, unknown, unknown][]) {
      lines.push(`    - ${pyText(row[0])} | ${pyText(row[1])} | ${pyText(row[3])}`)
    }
    if (added.length > 40 || removed.length > 40) {
      lines.push('    （差异超过 40 条，仅列前 40）')
    }
    if (resolve(inherit) !== resolve(outJson)) {
      lines.push(`  注：代码侧快照继承自 ${inherit}，与产物路径不同`)
    }
    lines.push('== 对账 A~E（本脚本 / 上一版 md 手记）==')
    lines.push(`  UE 声明边 ${rec.ue_edges.length}   代码边(有效) ${rec.code_edges.length}   `
      + `非状态目标边(残渣,丢弃) ${rec.junk.length}  原始去重代码边 ${rec.code_edges.length + rec.junk.length}`)
    lines.push(`  A=${rec.A.length} (旧 7)  B=${rec.B.length} (旧 12)  C=${rec.C.length} (旧 10)  `
      + `D=${rec.D.length} (旧 19)  E=${rec.E.length} (旧 22)`)
    lines.push(`  有屏 mode: ${rec.modes_with_screen.join(', ')}`)
    if (rec.junk.length > 0) {
      lines.push('  丢弃的非状态目标边（正则残渣，如 target/next/mode）:')
      for (const [source, target, file] of rec.junk) {
        lines.push(`    - ${pyText(source)} → ${pyRepr(target)}  (${pyText(file)})`)
      }
    }
  }

  if (args.check) {
    const problems: string[] = []
    if (isFile(outJson)) {
      const current = readJson(outJson)
      const currentCalls = isRecord(current) && Object.hasOwn(current, 'code_mode_switch_calls')
        ? current.code_mode_switch_calls
        : undefined
      if (!deepEqual(currentCalls, callsValue)) {
        problems.push('代码侧快照与 --inherit-from 不一致')
      }
      const currentTransitions = isRecord(current) && Object.hasOwn(current, 'ue_transitions')
        ? current.ue_transitions
        : undefined
      if (!deepEqual(currentTransitions, buildResult.ueTransitions)) {
        problems.push(`json.ue_transitions 与重建结果不一致（新增 ${added.length} / 消失 ${removed.length}）`)
      }
    } else {
      problems.push(`缺少 ${outJson}`)
    }
    if (isFile(outMd)) {
      const currentMd = readFileSync(outMd, 'utf8')
      if (currentMd !== newMd) problems.push('transition-index.md 与重建结果不一致')
    } else {
      problems.push(`缺少 ${outMd}`)
    }
    if (problems.length > 0) {
      lines.push('CHECK FAILED:', ...problems.map(problem => `  - ${problem}`))
      return { exitCode: 1, output: lines.join('\n'), data: { problems } }
    }
    lines.push('CHECK OK: 产物可从当前 ue/**/*.md 逐字节复现')
    return { exitCode: 0, output: lines.join('\n'), data: { outJson, outMd } }
  }

  writeTextFile(outJson, `${JSON.stringify(newDoc, null, 2)}\n`)
  writeTextFile(outMd, newMd)
  if (!args.quiet) lines.push(`已写出:\n  ${outJson}\n  ${outMd}`)
  return {
    exitCode: 0,
    output: lines.join('\n'),
    data: { outJson, outMd, added: added.length, removed: removed.length },
  }
}
