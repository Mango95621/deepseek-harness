/**
 * UIUE interaction-fact single source: fact extraction, UXU clustering, as-built
 * evidence, channel tokens, interaction-chain blocks, and the protocol signal index.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/analysis/uiue-link
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import type { Dirent } from 'node:fs'
import { relative, resolve } from 'node:path'
import {
  asArray,
  asRecord,
  isRecord,
  pySplitLines,
  pyStem,
  pyStrValue,
  pyTruthy,
  sliceChars,
} from './partial-io.ts'
import type { JsonRecord } from './partial-io.ts'
import { resolveToken } from './signal-index.ts'
import type { SignalIndex } from './signal-index.ts'

/** Fact kinds with display labels and id segments. */
export const KINDS: Record<string, { code: string; label: string }> = {
  op: { code: 'OP', label: '用户操作' },
  event: { code: 'EV', label: '事件（非用户主动触发）' },
  elem: { code: 'EL', label: '可交互元素' },
  cond: { code: 'DC', label: '显示条件' },
  jump: { code: 'JP', label: '界面跳转' },
  gap: { code: 'GP', label: '设计稿未覆盖的界面与逻辑' },
  note: { code: 'NT', label: '大仓级备注' },
}

const SECTION_KIND: Record<string, string> = {
  可见元素: 'elem',
  显示条件: 'cond',
  用户操作: 'op',
  界面跳转: 'jump',
  设计稿未覆盖的界面与逻辑: 'gap',
}

const SUB_KIND: Record<string, string> = {
  '事件（非用户主动触发）': 'event',
}

const HEADER_FIRST_CELLS = new Set([
  '元素', '前置', '事件', '去向', '元素/状态', '分区', '区域', '名称',
  '小仓', '#', '公共件', '状态',
])

// oxlint-disable-next-line @stylistic/max-len
const INTERACTIVE_NAME = /btn|button|switch|slider|tab|key|list|item|toggle|check|knob|input|edit|search|radio|select|drop|progress_thumb|thumb/i
const INTERACTIVE_DESC = /按钮|按键|开关|滑动条|滑条|滑块|可点击|单击|点击|长按|拖动|列表项|输入框|页签|标签页|下拉|勾选|单选|键盘/

/** Pattern matching pending-confirmation annotations. */
export const PENDING_RE = /〔待确认[^〕]*〕/

const ANNOT_RE = /〔[^〕]*〕/g
const LINK_RE = /\[([^\]]*)\]\([^)]*\)/g
const VARIANT_SUFFIX_RE = /_(?:n|s|d|p|h|on|off|sel|nor|dis|press|disable)$/i

/** Pattern matching UXU identifiers. */
export const UXU_RE = /UXU-\d{4}/g

/** Pattern matching an interaction-chain block heading. */
export const CHAIN_HEAD_RE = /【交互链\s*((?:UXU-\d{4}[、,，/\s]*)+)】/g

/** Ordered segment markers of an interaction chain. */
export const CHAIN_SEGMENTS = ['①', '②', '③', '④', '⑤'] as const

/** Segment names corresponding to {@link CHAIN_SEGMENTS}. */
export const CHAIN_SEGMENT_NAMES = ['触发', '本侧处理', '通道', '对端效果', '界面反馈'] as const

/** Local (non-protocol) channel bus categories. */
export const LOCAL_BUSES: Record<string, string> = {
  LOCAL: 'MPU 本地子系统（播放器/文件系统/WiFi/蓝牙协议栈外的本机服务/音频通道/持久化等）',
  NAV: '界面路由（页面/弹窗/返回栈）',
  UI: '纯界面内本地状态（控件态切换、无业务副作用）',
  TIMER: '定时器/超时（写明时长与到期动作）',
}

const TOKEN_RE = /`?([A-Z]{2,6}\/[^\s`，,；;。]+)`?/g

/** One extracted UIUE interaction fact. */
export interface InteractionFact {
  id: string
  kind: string
  frame: string
  section: string
  cells: string[]
  elements: string[]
  pending: string[]
  source: string
  unit?: string
}

/** One clustered interaction unit. */
export interface InteractionUnit {
  id: string
  kind: string
  title: string
  frames: string[]
  facts: string[]
  elements: string[]
  domains: string[]
  pending: string[]
  sample: string[]
  source: string
}

/** One table row from a UE markdown document. */
export interface TableRow {
  sec: string | null
  sub: string | null
  cells: string[]
}

/** One parsed interaction-chain block. */
export interface ChainBlock {
  units: string[]
  segments: Record<string, string>
}

/** One as-built frame summary. */
export interface AsbuiltFrame {
  page_ids: unknown[]
  edges: string[]
  controls: string[]
}

/**
 * Strip markdown links, annotations, emphasis, and redundant whitespace.
 * @param value - raw cell text.
 * @returns cleaned cell text.
 */
export function cleanCell(value: string): string {
  let text = (value || '').replace(LINK_RE, '$1')
  text = text.replace(ANNOT_RE, '')
  text = text.replaceAll('**', '').replaceAll('`', '')
  return text.replace(/\s+/g, ' ').replace(/^[ ；;。]+|[ ；;。]+$/g, '')
}

function sigText(value: string): string {
  let text = cleanCell(value)
  text = text.replace(/【[^】]*】/g, '')
  text = text.replace(/\d{2}-\d{2}/g, '')
  text = text.replace(/本帧[^；;，,。]*/g, '')
  text = text.replace(/（本屏）|本屏/g, '')
  return text.replace(/[\s，,；;。：:（）()]+/g, '')
}

/**
 * Strip variant suffixes from an element name for cross-screen clustering.
 * @param name - element name.
 * @returns base element name.
 */
export function elementBase(name: string): string {
  let current = (name || '').trim().replace(/\s+/g, ' ')
  let previous: string | null = null
  while (previous !== current) {
    previous = current
    current = current.replace(VARIANT_SUFFIX_RE, '')
  }
  return current
}

function qtNames(text: string): string[] {
  const re = /qt_[A-Za-z0-9_ ]+?(?=[\s）)，,；;|]|$)/g
  const names = new Set<string>()
  for (const match of (text || '').matchAll(re)) names.add(match[0].trim())
  return [...names].sort()
}

/**
 * Compute the screen key `<directory>/<screen>` for a UE markdown file.
 * @param path - UE markdown path.
 * @param ueTreeRoot - parsed UIUE `ue` root directory.
 * @returns screen key.
 */
export function frameKeyOf(path: string, ueTreeRoot: string): string {
  const rel = relative(ueTreeRoot, path).replaceAll('\\', '/')
  const parts = rel.split('/')
  if (parts.length < 2) return `(root)/${pyStem(path)}`
  return `${parts[0] ?? ''}/${pyStem(path)}`
}

/**
 * Derive the frame code segment of fact ids.
 * @param frameKey - screen key.
 * @returns code such as `10-00` or `PUB-<slug>`.
 */
export function frameCode(frameKey: string): string {
  const slash = frameKey.indexOf('/')
  const tail = slash >= 0 ? frameKey.slice(slash + 1) : frameKey
  const match = /^(\d{2}-\d{2})/.exec(tail)
  if (match) return match[1] ?? ''
  return `PUB-${tail.replace(/[^0-9A-Za-z一-鿿]+/g, '').slice(0, 12)}`
}

/**
 * Iterate table rows in a UE markdown document with their section headings.
 * @param mdText - UE markdown text.
 * @returns table rows in document order.
 */
export function iterTableRows(mdText: string): TableRow[] {
  const rows: TableRow[] = []
  let sec: string | null = null
  let sub: string | null = null
  for (const line of pySplitLines(mdText)) {
    let match = /^##\s+[一二三四五六七八九十]+、(.+?)\s*$/.exec(line)
    if (match) {
      sec = (match[1] ?? '').trim()
      sub = null
      continue
    }
    match = /^##\s+(.+?)\s*$/.exec(line)
    if (match && !line.startsWith('###')) {
      sec = (match[1] ?? '').trim()
      sub = null
      continue
    }
    match = /^###\s+(.+?)\s*$/.exec(line)
    if (match) {
      sub = (match[1] ?? '').trim()
      continue
    }
    if (!line.replace(/^\s+/, '').startsWith('|') || /^\|\s*:?-{2,}/.test(line.trim())) continue
    const cells = line.trim().replace(/^\|+|\|+$/g, '').split('|').map(cell => cell.trim())
    if (cells.length === 0 || HEADER_FIRST_CELLS.has(cells[0] ?? '')) continue
    if (cells.every(cell => cell === '')) continue
    rows.push({ sec, sub, cells })
  }
  return rows
}

function kindOf(sec: string | null, sub: string | null, frameKey: string): string | null {
  if (sub !== null && Object.hasOwn(SUB_KIND, sub)) return SUB_KIND[sub] ?? null
  if (sec && sec.startsWith('大仓级备注')) return 'note'
  for (const [key, value] of Object.entries(SECTION_KIND)) {
    if (sec && sec.startsWith(key)) return value
  }
  if (frameKey.startsWith('_公共/') && sec && sec.includes('公共件')) return 'elem'
  return null
}

function isInteractive(cells: string[]): boolean {
  const name = cells[0] ?? ''
  const desc = sliceChars(cleanCell(cells.length > 1 ? cells[1] ?? '' : ''), 60)
  return INTERACTIVE_NAME.test(name) || INTERACTIVE_DESC.test(desc)
}

function walkMarkdownFiles(root: string): string[] {
  const files: string[] = []
  const visit = (dir: string): void => {
    let entries: Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true, encoding: 'utf8' })
    } catch (_error) {
      // Unreadable directories contribute no files.
      return
    }
    for (const entry of entries) {
      const full = resolve(dir, entry.name)
      if (entry.isDirectory()) visit(full)
      else if (entry.isFile() && entry.name.endsWith('.md')) files.push(full)
    }
  }
  visit(root)
  return files.sort((a, b) => a.replaceAll('\\', '/').localeCompare(b.replaceAll('\\', '/')))
}

/**
 * Scan `parsed_ui_ue/ue/**.md` and extract every interaction fact deterministically.
 * @param parsedRoot - parsed UIUE root directory (filesystem path).
 * @returns extracted facts in file/line order.
 */
export function extractFacts(parsedRoot: string): InteractionFact[] {
  const ueRoot = resolve(parsedRoot, 'ue')
  const facts: InteractionFact[] = []
  let isDir = false
  try {
    isDir = statSync(ueRoot).isDirectory()
  } catch (_error) {
    // Missing UE trees yield no facts.
  }
  if (!isDir) return facts
  for (const file of walkMarkdownFiles(ueRoot)) {
    if (pyStem(file).endsWith('-澄清')) continue
    const fk = frameKeyOf(file, ueRoot)
    const fcode = frameCode(fk)
    const sequence = new Map<string, number>()
    const rel = relative(parsedRoot, file).replaceAll('\\', '/')
    const text = readFileSync(file, 'utf8')
    for (const row of iterTableRows(text)) {
      const kind = kindOf(row.sec, row.sub, fk)
      if (kind === null) continue
      if (kind === 'elem' && !isInteractive(row.cells)) continue
      const seq = (sequence.get(kind) ?? 0) + 1
      sequence.set(kind, seq)
      const raw = row.cells.join(' | ')
      const pending = [...raw.matchAll(new RegExp(PENDING_RE.source, 'g'))].map(match => match[0])
      const qt = qtNames(raw)
      facts.push({
        id: `UXF-${fcode}-${KINDS[kind]?.code ?? ''}${String(seq).padStart(3, '0')}`,
        kind,
        frame: fk,
        section: `${pyStrValue(row.sec)}${row.sub ? ` / ${row.sub}` : ''}`,
        cells: row.cells.map(cleanCell),
        elements: qt.length > 0 ? qt : (kind === 'elem' ? [(row.cells[0] ?? '').trim()] : []),
        pending,
        source: rel,
      })
    }
  }
  return facts
}

function signature(fact: InteractionFact): string {
  const kind = fact.kind
  const cells = fact.cells
  if (kind === 'elem') return `elem|${elementBase(cells[0] ?? '')}`
  if (kind === 'op') return `op|${cells.slice(0, 3).map(cell => sigText(cell)).join('|')}`
  if (kind === 'event') return `event|${cells.slice(0, 3).map(cell => sigText(cell)).join('|')}`
  if (kind === 'jump') return `jump|${cells.slice(0, 2).map(cell => sigText(cell)).join('|')}`
  if (kind === 'cond') return `cond|${cells.slice(0, 2).map(cell => sigText(cell)).join('|')}`
  return `${kind}|${cells.slice(0, 3).map(cell => sigText(cell)).join('|')}`
}

/**
 * Derive a display title for an interaction unit.
 * @param kind - fact kind.
 * @param cells - source cells.
 * @returns unit title.
 */
export function unitTitle(kind: string, cells: string[]): string {
  const c = [...cells, '', '', '']
  if (kind === 'elem') return `${elementBase(c[0] ?? '')}：${sliceChars(c[1] ?? '', 60)}`
  if (kind === 'op') return `[${sliceChars(c[0] ?? '', 30)}] ${sliceChars(c[1] ?? '', 40)} → ${sliceChars(c[2] ?? '', 60)}`
  if (kind === 'event') return `${sliceChars(c[0] ?? '', 40)}（${sliceChars(c[1] ?? '', 30)}）→ ${sliceChars(c[2] ?? '', 60)}`
  if (kind === 'jump') return `→ ${sliceChars(c[0] ?? '', 40)}：${sliceChars(c[1] ?? '', 60)}`
  if (kind === 'cond') return `${sliceChars(c[0] ?? '', 40)}：${sliceChars(c[1] ?? '', 60)}`
  return cells.slice(0, 3).map(cell => sliceChars(cell, 40)).join(' | ')
}

/**
 * Cluster facts into UXUs by signature with deterministic numbering.
 * @param facts - extracted facts (mutated with `unit`).
 * @param screenMap - domain to screen mapping.
 * @param frameDomainsFn - screen-key to domain resolver.
 * @returns clustered units.
 */
export function clusterUnits(
  facts: InteractionFact[],
  screenMap: Record<string, string[]>,
  frameDomainsFn: (screenMap: Record<string, string[]>, frameKey: string) => string[],
): InteractionUnit[] {
  const groups = new Map<string, InteractionFact[]>()
  for (const fact of facts) {
    const key = signature(fact)
    const group = groups.get(key)
    if (group) group.push(fact)
    else groups.set(key, [fact])
  }
  const units: InteractionUnit[] = []
  let number = 0
  for (const [, group] of groups) {
    number += 1
    const uid = `UXU-${String(number).padStart(4, '0')}`
    const frames = [...new Set(group.map(fact => fact.frame))]
    const domains: string[] = []
    for (const frame of frames) {
      for (const domain of frameDomainsFn(screenMap, frame)) {
        if (!domains.includes(domain)) domains.push(domain)
      }
    }
    for (const fact of group) fact.unit = uid
    const first = group[0]
    if (first === undefined) continue
    units.push({
      id: uid,
      kind: first.kind,
      title: unitTitle(first.kind, first.cells),
      frames,
      facts: group.map(fact => fact.id),
      elements: [...new Set(group.flatMap(fact => fact.elements))].sort(),
      domains,
      pending: [...new Set(group.flatMap(fact => fact.pending))].sort(),
      sample: first.cells,
      source: first.source,
    })
  }
  return units
}

/**
 * Load as-built evidence from `uiue-tree.json` grouped by design frame.
 * @param treePath - path to uiue-tree.json.
 * @returns design-frame code to summary.
 */
export function loadAsbuilt(treePath: string): Record<string, AsbuiltFrame> {
  if (!treePath || !existsSync(treePath)) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(treePath, 'utf8'))
  } catch (_error) {
    // Unreadable or invalid trees contribute no evidence.
    return {}
  }
  if (!isRecord(parsed)) return {}
  const pageFrame = new Map<unknown, string>()
  for (const page of asArray(parsed.pages)) {
    if (!isRecord(page)) continue
    const frame = page.design_frame
    if (pyTruthy(frame)) pageFrame.set(page.page_id, pyStrValue(frame))
  }
  const out: Record<string, AsbuiltFrame> = {}
  for (const [pid, fr] of pageFrame) {
    if (!fr) continue
    const entry = out[fr] ?? { page_ids: [], edges: [], controls: [] }
    out[fr] = entry
    entry.page_ids.push(pid)
  }
  for (const control of asArray(parsed.controls)) {
    if (!isRecord(control)) continue
    const fr = pageFrame.get(control.page_id)
    if (!fr) continue
    const type = control.type
    if (type === null || type === undefined || type === 'label' || type === 'image' || type === 'img') continue
    const entry = out[fr] ?? { page_ids: [], edges: [], controls: [] }
    out[fr] = entry
    entry.controls.push(
      `${pyStrValue(control.control_id)}[${pyStrValue(type)}]`
      + (pyTruthy(control.binds) ? ` binds=${pyStrValue(control.binds)}` : ''),
    )
  }
  for (const edge of asArray(parsed.edges)) {
    if (!isRecord(edge)) continue
    const src = asRecord(edge.src)
    const fr = pageFrame.get(src.page_id)
    if (!fr) continue
    const guard = asRecord(edge.guard)
    const g = pyTruthy(guard.subject)
      ? ` guard ${pyStrValue(guard.subject)}=${pyStrValue(guard.eq)}`
      : ''
    const evidence = asArray(edge.evidence).map(item => pyStrValue(item))
    const cb = evidence
      .filter(item => item.startsWith('static:') && item.includes('_cb'))
      .map(item => item.split(':').slice(-1)[0] ?? '')
      .at(0) ?? ''
    const trigger = asRecord(edge.trigger)
    const target = asRecord(edge.target)
    const gesture = pyTruthy(trigger.gesture) ? pyStrValue(trigger.gesture) : ''
    const effectValue = pyTruthy(edge.effect) ? edge.effect : []
    const entry = out[fr] ?? { page_ids: [], edges: [], controls: [] }
    out[fr] = entry
    entry.edges.push(
      `${pyStrValue(edge.edge_id)}: ${pyStrValue(src.id)} ${gesture}${g}`
      + ` → ${pyStrValue(target.type)}:${pyStrValue(target.id)}`
      + ` effect=${pyStrValue(effectValue)}`
      + (cb ? ` cb=${cb}` : ''),
    )
  }
  return out
}

/**
 * Split a channel token into its target and optional assigned value.
 * @param tok - raw token text.
 * @returns base token and value.
 */
export function splitTokenValue(tok: string): [string, string] {
  let text = tok.trim().replace(/^`+|`+$/g, '').replace(/[。；;，,]+$/g, '')
  if (text.includes('=')) {
    const index = text.indexOf('=')
    const base = text.slice(0, index).trim()
    const value = text.slice(index + 1).trim()
    return [base, value]
  }
  text = text.trim()
  return [text, '']
}

/**
 * Validate a channel token against local buses or the protocol signal index.
 * @param tok - channel token.
 * @param sigIdx - loaded signal index (empty skips protocol validation).
 * @returns ok flag and reason.
 */
export function resolveChannel(tok: string, sigIdx: SignalIndex): [boolean, string] {
  const [base] = splitTokenValue(tok)
  const parts = base.split('/').filter(part => part.trim() !== '')
  if (parts.length < 2) {
    return [false, `格式应为 BUS/对象[/字段][=值]，实际 '${tok}'`]
  }
  const bus = (parts[0] ?? '').toUpperCase()
  if (Object.hasOwn(LOCAL_BUSES, bus)) return [true, 'ok']
  if (!sigIdx || Object.keys(sigIdx).length === 0) return [true, 'skipped(no protocols index)']
  return resolveToken(base, sigIdx)
}

/**
 * Extract channel tokens (`BUS/...`) from text.
 * @param text - text to scan.
 * @returns tokens in occurrence order.
 */
export function tokensIn(text: string): string[] {
  const out: string[] = []
  for (const match of (text || '').matchAll(TOKEN_RE)) {
    const token = match[1] ?? ''
    const bus = token.split('/', 1)[0]
    if (bus === 'N' || bus === 'NA' || bus === 'TBD') continue
    out.push(token)
  }
  return out
}

/**
 * Parse `【交互链 UXU-xxxx】` blocks into units and numbered segments.
 * @param text - SWR body text (or a single field value).
 * @returns parsed chain blocks.
 */
export function parseChainBlocks(text: string): ChainBlock[] {
  const blocks: ChainBlock[] = []
  const heads = [...(text || '').matchAll(CHAIN_HEAD_RE)]
  for (let index = 0; index < heads.length; index += 1) {
    const head = heads[index]
    if (head === undefined) continue
    const start = (head.index ?? 0) + head[0].length
    const next = heads[index + 1]
    const end = next === undefined ? (text || '').length : (next.index ?? (text || '').length)
    let body = (text || '').slice(start, end)
    const stop = /\n\s*-\s*\*\*|\n#{2,6}\s/.exec(body)
    if (stop) body = body.slice(0, stop.index)
    const segments: Record<string, string> = {}
    const markRe = new RegExp(CHAIN_SEGMENTS.join('|'), 'g')
    const marks = [...body.matchAll(markRe)].map(match => ({
      pos: match.index ?? 0,
      mark: match[0],
    }))
    for (let j = 0; j < marks.length; j += 1) {
      const current = marks[j]
      if (current === undefined) continue
      const following = marks[j + 1]
      const segEnd = following === undefined ? body.length : following.pos
      segments[current.mark] = body
        .slice(current.pos + 1, segEnd)
        .replace(/^[ ：:\n]+|[ ：:\n]+$/g, '')
    }
    blocks.push({
      units: [...(head[1] ?? '').matchAll(UXU_RE)].map(match => match[0]),
      segments,
    })
  }
  return blocks
}

/**
 * Load a UIUE link matrix JSON file.
 * @param path - matrix file path.
 * @returns parsed matrix, or null when missing/invalid.
 */
export function loadMatrix(path: string): JsonRecord | null {
  if (!path || !existsSync(path)) return null
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return isRecord(parsed) ? parsed : null
  } catch (_error) {
    // Unreadable or invalid matrices are treated as absent.
    return null
  }
}
