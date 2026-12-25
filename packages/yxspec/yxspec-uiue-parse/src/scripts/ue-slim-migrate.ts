/**
 * Migrate per-screen UE documents from the eight-section layout to the five-section layout.
 * @module @deepseek-ai/dsh-yxspec-uiue-parse/src/scripts/ue-slim-migrate
 */

import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { EOL } from 'node:os'
import path from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from './types.ts'

const DEF_ROOT = 'project/inputs/parsed_ui_ue'
const DEF_TREE = 'project/traceability/uiue-parse/corpus/prefix_tree.json'
const DEF_NAMES = 'project/traceability/uiue-parse/corpus/_meta/name_map.json'
const DEF_IMPL = 'project/inputs/parsed_ui_ue/回填/impl-pages.json'
const DEF_OUT = 'project/traceability/uiue-parse/ue-slim'
const DEF_TRACE = 'project/traceability/uiue-parse'

const STATUS_KINDS: Array<[string, string, string]> = [
  ['home', '主页键', 'home'],
  ['return', '返回键', 'return|back'],
  ['virtual', '虚拟开关', 'virtual'],
  ['usb', 'USB', 'usb'],
  ['bt', '蓝牙', 'bt|bluetooth'],
  ['wifi', 'WiFi', 'wifi'],
  ['4g', '4G', '(?:signal_)?inter4g|(?:signal_)?4g|signal'],
]
const KIND_LABEL: Record<string, string> = {}
for (const [kind, label] of STATUS_KINDS) KIND_LABEL[kind] = label
KIND_LABEL.time = '时间'
const STATUS_RES: Array<[string, RegExp]> = STATUS_KINDS.map(([kind, , pattern]) =>
  [kind, new RegExp(`^qt_(?:icon_)?i?status_(?:ic_)?(?:${pattern})$`, 'i')])
const TIME_RE = /^qt_(?:\d{1,2}:\d{2}|(?:i?status_)?time)$/i
const COMMON_DOC = '_公共/状态栏.md'
const COMMON_CLARIFY = '_公共/状态栏-澄清.md'

const NOISE_RES: RegExp[] = [
  /[；;，,]?\s*本帧(?:为|均为|是)?默认态(?:（[^）]*）)?/,
  /[；;，,]?\s*当前为默认态（未按下）/,
]
const TBD_RES: RegExp[] = [
  /（留澄清）/,
  /待澄清(?:确认)?(?:（D\d+）)?/,
  /(?<!命名)待确认(?:（留澄清）)?/,
  /[，,]?\s*留澄清/,
]
const LABEL_ONLY_RE = /^\*{0,2}动态（[^）]*）\*{0,2}$/
const STATUS_COND_RE = /^(?:状态栏\s*)?(?:USB|蓝牙|WiFi|4G)(?:\s*\/\s*(?:USB|蓝牙|WiFi|4G))*\s*(?:设备)?(?:连接)?(?:网络)?(?:状态)?图标$|^(?:状态栏)?(?:系统)?时间$/
const STATUS_EVT_RESP_RE = /^(?:状态栏\s*)?(?:USB|蓝牙|WiFi|4G|系统)?\s*(?:状态)?(?:图标|时间)|^状态栏/
const STATUS_EVT_RE = /USB|蓝牙|WiFi|4G|时间|时钟|走时/
const STATUS_TODO_RE = /状态栏|qt_i?(?:con_)?status|qt_\d{1,2}:\d{2}|顶部开关形态控件/
const FRAG_BOILER: RegExp[] = [
  /^一句话界面说明：/,
  /，?为宿主界面的组件切片屏（manifest 元素数 0）。?/,
  /本屏 manifest 未收录任何元素单元.*$/,
]

type JsonObject = Record<string, unknown>
type ScreenTuple = [string, string]
type ScreenKey = string

interface ParsedDoc {
  title: string
  head: string[]
  secs: Record<string, string[]>
  order: string[]
  uep: string
  dom_code: string
  n_el: number
  similar: string[]
  desc: string
}

type Block =
  | { kind: 'table'; header: string[]; rows: string[][] }
  | { kind: 'code'; lines: string[] }
  | { kind: 'h3'; title: string }
  | { kind: 'text'; line: string }

interface TodoItem {
  object: string
  need: string
  who: string
  source: string
}

/** Model-facing description. */
export const description = 'Migrate per-screen UE documents from the eight-section layout to the five-section layout, folding status-bar parts and classifying fragment and alias screens.'

/** Operation parameters. */
export const parameters = {
  root: { type: 'string', description: 'Path to the parsed_ui_ue directory. Defaults to project/inputs/parsed_ui_ue.' },
  tree: { type: 'string', description: 'Path to prefix_tree.json. Defaults to project/traceability/uiue-parse/corpus/prefix_tree.json.' },
  nameMap: { type: 'string', description: 'Path to name_map.json. Defaults to project/traceability/uiue-parse/corpus/_meta/name_map.json.' },
  implPages: { type: 'string', description: 'Path to impl-pages.json. Defaults to project/inputs/parsed_ui_ue/回填/impl-pages.json.' },
  out: { type: 'string', description: 'Dry-run preview and report directory. Defaults to project/traceability/uiue-parse/ue-slim.' },
  traceDir: { type: 'string', description: 'Directory for ue-fragments.json and ue-aliases.json. Defaults to project/traceability/uiue-parse.' },
  apply: { type: 'boolean', description: 'Write migrated documents back to --root instead of only writing the dry-run preview.' },
  classifyOnly: { type: 'boolean', description: 'Only classify fragment and alias screens and write the registries; do not convert documents.' },
} as const satisfies ParameterSchemaSpec

/** Validated operation arguments. */
export type Args = InferArgs<typeof parameters>

function isRecord(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asObject(value: unknown): JsonObject {
  return isRecord(value) ? value : {}
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function truthy(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0
  if (isRecord(value)) return Object.keys(value).length > 0
  return Boolean(value)
}

function asText(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === null || value === undefined) return ''
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value)
  return JSON.stringify(value)
}

function fieldOrNull(record: JsonObject, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : null
}

function screenKey(screen: ScreenTuple): ScreenKey {
  return `${screen[0]}\u0000${screen[1]}`
}

function platformText(text: string): string {
  return EOL === '\n' ? text : text.replace(/\n/g, EOL)
}

function displayJoin(base: string, name: string): string {
  if (!base) return name
  return base.endsWith('/') || base.endsWith('\\') ? `${base}${name}` : `${base}${path.sep}${name}`
}

function domOfKey(key: ScreenKey): string {
  const index = key.indexOf('\u0000')
  return index < 0 ? key : key.slice(0, index)
}

function nameOfKey(key: ScreenKey): string {
  const index = key.indexOf('\u0000')
  return index < 0 ? '' : key.slice(index + 1)
}

function stripChars(value: string, chars: string): string {
  let start = 0
  let end = value.length
  while (start < end && chars.includes(value[start] ?? '')) start += 1
  while (end > start && chars.includes(value[end - 1] ?? '')) end -= 1
  return value.slice(start, end)
}

function statusKind(name: string): string | null {
  if (TIME_RE.test(name)) return 'time'
  for (const [kind, rx] of STATUS_RES) {
    if (rx.test(name)) return kind
  }
  return null
}

function isStatusStd(name: string): boolean {
  const kind = statusKind(name)
  return kind !== null && kind !== 'time'
}

function statusLabel(name: string): string {
  const kind = statusKind(name) ?? name
  return KIND_LABEL[kind] ?? name
}

class Stat {
  private readonly counts = new Map<string, number>()

  get(key: string): number {
    return this.counts.get(key) ?? 0
  }

  add(key: string, amount = 1): void {
    this.counts.set(key, this.get(key) + amount)
  }

  entries(): Array<[string, number]> {
    return [...this.counts.entries()]
  }
}

function isDir(target: string): boolean {
  try {
    return statSync(target).isDirectory()
  } catch (error) {
    // Missing paths are not directories.
    void error
    return false
  }
}

function readFileText(filePath: string): [string, string] {
  const raw = readFileSync(filePath, 'utf8')
  return [raw.replace(/\r\n/g, '\n'), raw.includes('\r\n') ? '\r\n' : '\n']
}

function writeFileText(filePath: string, text: string, eol = '\r\n'): void {
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, text.replace(/\n/g, eol), 'utf8')
}

function lp(filePath: string): string {
  if (process.platform !== 'win32') return filePath
  const normalized = path.resolve(filePath).replace(/\//g, '\\')
  return normalized.startsWith('\\\\?\\') ? normalized : `\\\\?\\${normalized}`
}

function md5File(filePath: string): string | null {
  try {
    return createHash('md5').update(readFileSync(lp(filePath))).digest('hex')
  } catch (error) {
    // Missing files have no digest.
    void error
    return null
  }
}

function pixelKey(uiDir: string): [string | null, string | null] {
  const effective = md5File(path.join(uiDir, '效果图.png'))
  if (effective) return [effective, '效果图']
  const imageDir = path.join(uiDir, '图片')
  let files: string[]
  try {
    files = readdirSync(lp(imageDir)).filter(name => name.endsWith('.png')).sort()
  } catch (error) {
    // Missing image directories have no slice hash.
    void error
    return [null, null]
  }
  if (files.length === 0) return [null, null]
  const hash = createHash('md5')
  for (const file of files) {
    hash.update(Buffer.from(file, 'utf8'))
    hash.update(Buffer.from(md5File(path.join(imageDir, file)) ?? '', 'utf8'))
  }
  return [`slices:${hash.digest('hex')}`, '切片哈希']
}

function jloadRecord(filePath: string): JsonObject {
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'))
    return isRecord(parsed) ? parsed : {}
  } catch (error) {
    // Unreadable or malformed JSON contributes no data.
    void error
    return {}
  }
}

// ───────────────────────── markdown 解析 ─────────────────────────

function splitCells(line: string): string[] {
  let s = line.trim()
  if (s.startsWith('|')) s = s.slice(1)
  if (s.endsWith('|')) s = s.slice(0, -1)
  return s.split(/(?<!\\)\|/).map(cellText => cellText.trim())
}

function isSep(line: string): boolean {
  const s = line.trim()
  return s.startsWith('|') && /^[|:\- ]+$/.test(s) && s.includes('-')
}

function blocks(lines: string[]): Block[] {
  const out: Block[] = []
  let i = 0
  const n = lines.length
  while (i < n) {
    const ln = lines[i] ?? ''
    if (ln.trim().startsWith('```')) {
      let j = i + 1
      while (j < n && !(lines[j] ?? '').trim().startsWith('```')) j += 1
      out.push({ kind: 'code', lines: lines.slice(i, j + 1) })
      i = j + 1
      continue
    }
    if (ln.startsWith('### ')) {
      out.push({ kind: 'h3', title: ln.slice(4).trim() })
      i += 1
      continue
    }
    if (ln.trim().startsWith('|') && i + 1 < n && isSep(lines[i + 1] ?? '')) {
      const header = splitCells(ln)
      const rows: string[][] = []
      let j = i + 2
      while (j < n) {
        const cur = lines[j] ?? ''
        if (cur.trim().startsWith('|')) {
          if (j + 1 < n && isSep(lines[j + 1] ?? '')) break
          rows.push(splitCells(cur))
          j += 1
          continue
        }
        if (!cur.trim()) {
          let k = j
          while (k < n && !(lines[k] ?? '').trim()) k += 1
          if (k < n && (lines[k] ?? '').trim().startsWith('|') && !(k + 1 < n && isSep(lines[k + 1] ?? ''))) {
            j = k
            continue
          }
        }
        break
      }
      out.push({ kind: 'table', header, rows })
      i = j
      continue
    }
    out.push({ kind: 'text', line: ln })
    i += 1
  }
  return out
}

function parseDoc(text: string): ParsedDoc {
  const lines = text.split('\n')
  const firstLine = lines[0] ?? ''
  const title = lines.length > 0 && firstLine.startsWith('# ') ? firstLine.slice(2).trim() : ''
  const first = lines.findIndex(line => line.startsWith('## '))
  const firstIndex = first < 0 ? lines.length : first
  const head = lines.slice(1, firstIndex)
  const secs: Record<string, string[]> = {}
  const order: string[] = []
  let cur: string | null = null
  for (const line of lines.slice(firstIndex)) {
    if (line.startsWith('## ')) {
      cur = line.slice(3).trim()
      secs[cur] = []
      order.push(cur)
    } else if (cur !== null) {
      secs[cur]?.push(line)
    }
  }
  const htxt = head.join('\n')
  const uepMatch = /`(UE_P[\w-]+)`/.exec(htxt)
  const domMatch = /域：`([^`]+)`/.exec(htxt)
  const nElMatch = /本屏 (\d+) 元素单元/.exec(htxt)
  const similar = head.filter(line => line.includes('相似屏'))
  const descLines = head.filter(line => line.trim() && !line.trimStart().startsWith('>')).map(line => line.trim())
  const desc = descLines.join(' ').replace(/^一句话界面说明：/, '').trim()
  return {
    title,
    head,
    secs,
    order,
    uep: uepMatch ? (uepMatch[1] ?? '') : '',
    dom_code: domMatch ? (domMatch[1] ?? '') : '',
    n_el: nElMatch ? parseInt(nElMatch[1] ?? '', 10) : -1,
    similar,
    desc,
  }
}

function sec(d: ParsedDoc, key: string): string[] {
  for (const name of d.order) {
    if (name.includes(key)) return d.secs[name] ?? []
  }
  return []
}

function subsec(lines: string[], key: string): string[] {
  const out: string[] = []
  let on = false
  for (const line of lines) {
    if (line.startsWith('### ')) {
      on = line.includes(key)
      continue
    }
    if (on) out.push(line)
  }
  return out
}

function row(cells: string[]): string {
  return `| ${cells.map(item => item.replace(/\n/g, ' ').replace(/\|/g, '／')).join(' | ')} |`
}

function table(header: string[], rows: string[][]): string[] {
  return [row(header), `| ${header.map(() => '---').join(' | ')} |`, ...rows.map(row)]
}

function col(header: string[], ...names: string[]): number | null {
  for (const name of names) {
    for (let index = 0; index < header.length; index += 1) {
      if ((header[index] ?? '').trim() === name) return index
    }
  }
  for (const name of names) {
    for (let index = 0; index < header.length; index += 1) {
      if ((header[index] ?? '').includes(name)) return index
    }
  }
  return null
}

function cell(r: string[], index: number | null): string {
  return index !== null && index < r.length ? (r[index] ?? '') : ''
}

function norm(s: string): string {
  const withoutLinks = s.replace(/\]\([^)]*\)/g, ']')
  return withoutLinks.replace(/[^\p{L}\p{N}]+/gu, '')
}

function shingles(s: string): Set<string> {
  const normalized = norm(s)
  const out = new Set<string>()
  for (let index = 0; index < normalized.length - 1; index += 1) {
    out.add(normalized.slice(index, index + 2))
  }
  return out
}

// ───────────────────────── 文本清洗 ─────────────────────────

function subn(regex: RegExp, replacement: string, input: string): [string, number] {
  const flags = regex.flags.includes('g') ? regex.flags : `${regex.flags}g`
  const global = new RegExp(regex.source, flags)
  let count = 0
  const out = input.replace(global, () => {
    count += 1
    return replacement
  })
  return [out, count]
}

function sub(regex: RegExp, replacement: string, input: string): string {
  return subn(regex, replacement, input)[0]
}

function tidy(s: string): string {
  let out = s.replace(/[。.]\s*([；;，,])/g, '$1')
  out = out.replace(/([；;，,])\s*([；;，,。])/g, '$2')
  out = out.replace(/[（(]\s*([；;，,])/g, '$1')
  out = out.replace(/^[；;，,。\s]+/, '')
  out = out.replace(/[；;，,\s]+$/, '')
  out = out.replace(/（）/g, '').replace(/\(\)/g, '')
  return out.trim()
}

function denoise(s: string, st: Stat): string {
  const parts = s.split(/([；;。])/)
  const keep: string[] = []
  for (let index = 0; index < parts.length; index += 2) {
    let seg = parts[index] ?? ''
    const sep = index + 1 < parts.length ? (parts[index + 1] ?? '') : ''
    if (NOISE_RES.some(rx => rx.test(seg))) {
      if (!seg.includes('〔设计注') && seg.trim().length <= 24) {
        st.add('noise_removed')
        continue
      }
      for (const rx of NOISE_RES) {
        const [replaced, count] = subn(rx, '', seg)
        seg = replaced
        st.add('noise_removed', count)
      }
    }
    keep.push(seg + sep)
  }
  const out = tidy(keep.join(''))
  if (!out || LABEL_ONLY_RE.test(out)) return s
  return out
}

function markTbd(
  s: string,
  st: Stat,
  cmap?: Map<string, [string, string]>,
  names: readonly string[] = [],
): string {
  let ref: [string, string] | undefined
  if (cmap !== undefined && cmap.size > 0) {
    for (const name of names) {
      const entry = cmap.get(name)
      if (entry !== undefined) {
        ref = entry
        break
      }
    }
  }
  let marker = '〔见澄清〕'
  let kind = 'generic'
  if (ref !== undefined) {
    const [cid, status] = ref
    marker = `〔澄清 ${cid}·${status === 'answered' ? '已答' : '开放'}〕`
    kind = status === 'answered' ? 'answered' : 'open'
  }
  let out = s
  for (const rx of TBD_RES) {
    const [replaced, count] = subn(rx, marker, out)
    out = replaced
    st.add(`tbd_${kind}`, count)
  }
  return out.replace(/(〔[^〕]*〕)(\1)+/g, '$1')
}

function clean(
  s: string,
  st: Stat,
  cmap?: Map<string, [string, string]>,
  names: readonly string[] = [],
): string {
  return markTbd(denoise(s, st), st, cmap, names)
}

function sweepTbd(text: string, st: Stat): string {
  const out: string[] = []
  for (const ln of text.split('\n')) {
    if (ln.startsWith('# ') || ln.startsWith('> **关联 UI**') || ln.startsWith('> 标识：') || ln.startsWith('> 本屏澄清：')) {
      out.push(ln)
      continue
    }
    const parts = ln.split(/(〔设计注：[^〕]*〕)/)
    out.push(parts.map(part => (part.startsWith('〔设计注：') ? part : markTbd(part, st))).join(''))
  }
  return out.join('\n')
}

function eidMap(d: ParsedDoc): Map<string, string> {
  const mapping = new Map<string, string>()
  for (const block of blocks(sec(d, '二、'))) {
    if (block.kind !== 'table') continue
    const idIndex = col(block.header, '元素id')
    const nameIndex = col(block.header, '名称')
    for (const r of block.rows) {
      const match = /_e(\d{3})/.exec(cell(r, idIndex))
      if (match && cell(r, nameIndex)) mapping.set(match[1] ?? '', cell(r, nameIndex))
    }
  }
  return mapping
}

function resolveEids(text: string, emap: Map<string, string>, st: Stat): string {
  if (emap.size === 0) return text
  const source = text
  let out = source.replace(/（e\d{3}(?:\s*[/、,，]\s*e\d{3})*）/g, (match: string, offset: number): string => {
    const ids = [...match.matchAll(/e(\d{3})/g)].map(item => item[1] ?? '')
    const names = ids.map(id => emap.get(id))
    if (!names.every((name): name is string => name !== undefined)) return match
    st.add('eid_resolved', ids.length)
    const before = source.slice(Math.max(0, offset - 60), offset)
    if (names.every(name => before.includes(name))) return ''
    return `（${names.join('/')}）`
  })
  out = out.replace(/`?UE_P\d+_\d+(?:_\d+)?_e(\d{3})`?/g, (match: string, id: string): string => {
    const name = emap.get(id)
    if (!name) return match
    st.add('eid_resolved')
    return `\`${name}\``
  })
  return out.replace(
    /(?<![\p{L}\p{N}_`])e(\d{3})(?![\p{L}\p{N}_])/gu,
    (match: string, id: string): string => emap.get(id) ?? match,
  )
}

// ───────────────────────── 澄清文件 ─────────────────────────

function clarifyMap(ctext: string): Map<string, [string, string]> {
  const cmap = new Map<string, [string, string]>()
  const lines = ctext.split('\n')
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^\*\*(C\d+)｜「([^」]+)」/.exec(lines[index] ?? '')
    if (!match) continue
    let status = 'unknown'
    for (const line of lines.slice(index + 1, index + 5)) {
      const statusMatch = /状态：\s*([\p{L}\p{N}_]+)/u.exec(line)
      if (statusMatch) {
        status = statusMatch[1] ?? 'unknown'
        break
      }
    }
    const key = match[2] ?? ''
    if (!cmap.has(key)) cmap.set(key, [match[1] ?? '', status])
  }
  return cmap
}

function clarifyAppend(
  ctext: string,
  items: readonly TodoItem[],
  today: string,
): [string, number, number] {
  const ys = [...ctext.matchAll(/\*\*Y(\d+)｜/g)].map(match => parseInt(match[1] ?? '0', 10))
  let next = (ys.length > 0 ? Math.max(...ys) : 0) + 1
  const add: string[] = []
  let skipped = 0
  const flat = norm(ctext)
  for (const item of items) {
    const key = norm(item.need).slice(0, 14)
    if (key && flat.includes(key)) {
      skipped += 1
      continue
    }
    const who = item.who.trim() || '设计'
    add.push(
      `**Y${next}｜[D18 · ue 正文迁入｜${who}]** **${item.object}**：${item.need}`,
      `　　答：待答复（原在 ue 正文「${item.source}」，${today} 精简迁移时迁入澄清）`,
      `　　> 状态：open ｜ 依据：ue 正文${item.source}（迁入前未在澄清登记） ｜ 负责人：${who}`,
      '',
    )
    next += 1
  }
  if (add.length === 0) return [ctext, 0, skipped]
  const lines = ctext.split('\n')
  let pos = lines.findIndex(line => line.startsWith('## B'))
  if (pos < 0) pos = lines.length
  while (pos > 0 && !(lines[pos - 1] ?? '').trim()) pos -= 1
  lines.splice(pos, 0, '', ...add.slice(0, -1))
  return [lines.join('\n'), add.length / 4, skipped]
}

function openCount(ctext: string): number {
  return [...ctext.matchAll(/^[\s>　]*状态：\s*open/gm)].length
}

// ───────────────────────── 屏级转换 ─────────────────────────

interface Links {
  ui: string
  eff: string
  cl: string
  ov: string
}

function links(dom: string, name: string): Links {
  return {
    ui: `../../ui/${dom}/${name}/${name}.md`,
    eff: `../../ui/${dom}/${name}/效果图.png`,
    cl: `../../澄清/${dom}/${name}-澄清.md`,
    ov: '../../总览.md',
  }
}

function header(d: ParsedDoc, dom: string, name: string, nEl: number, extra: readonly string[] = []): string[] {
  const lk = links(dom, name)
  const out = [
    `# ${name}`,
    '',
    `> **关联 UI**：[${name}](${lk.ui}) · [效果图](${lk.eff})　**澄清**：[${name}-澄清](${lk.cl})　`
      + `**总览**：[总览](${lk.ov})`,
    `> 标识：\`${d.uep}\` · 域：\`${d.dom_code}\` · 本屏 ${nEl} 元素单元`,
  ]
  out.push(...extra)
  out.push(...d.similar)
  if (d.desc) out.push('', d.desc)
  return out
}

function footer(dom: string, name: string, nOpen: number): string[] {
  const lk = links(dom, name)
  return ['', `> 本屏澄清：[${name}-澄清.md](${lk.cl})（开放 ${nOpen} 项）`]
}

function collectTodo(d: ParsedDoc): TodoItem[] {
  const items: TodoItem[] = []
  for (const block of blocks(sec(d, '待确认'))) {
    if (block.kind !== 'table') continue
    const objectIndex = col(block.header, '对象')
    const needIndex = col(block.header, '缺什么')
    const whoIndex = col(block.header, '给谁')
    for (const r of block.rows) {
      const object = cell(r, objectIndex)
      const need = cell(r, needIndex)
      if (!(object || need) || object === '—' || object === '-') continue
      items.push({
        object: object || need.slice(0, 20),
        need: need || object,
        who: cell(r, whoIndex),
        source: '待确认表',
      })
    }
  }
  for (const line of subsec(sec(d, '八、'), '8.3 待确认')) {
    const s = line.trim()
    if ((s.startsWith('-') || s.startsWith('*')) && s.length > 2) {
      const t = s.replace(/^[-* ]+/, '').trim()
      const object = t.includes('：') ? t.slice(0, t.indexOf('：')).slice(0, 30) : t.slice(0, 24)
      items.push({ object, need: t, who: '设计', source: '§八.3 待确认' })
    }
  }
  return items
}

function statusFoldRows(
  rows: string[][],
  iname: number | null,
  isem: number | null,
  st: Stat,
): [string[][], string[]] {
  const out: string[][] = []
  const folded: string[] = []
  const notes: string[] = []
  let pos: number | null = null
  for (const r of rows) {
    const name = cell(r, iname)
    if (isStatusStd(name) || TIME_RE.test(name)) {
      if (pos === null) {
        pos = out.length
        out.push([])
      }
      folded.push(name)
      for (const match of cell(r, isem).matchAll(/〔设计注：[^〕]*〕/g)) notes.push(match[0])
      continue
    }
    out.push(r)
  }
  if (pos !== null) {
    const labels = folded.map(statusLabel)
    const joinedNotes = [...new Set(notes)].join('')
    out[pos] = [
      `状态栏公共件：${folded.join('、')}${joinedNotes}`,
      `本屏含 ${labels.join('/')}；显示规则见 [公共·状态栏](../${COMMON_DOC})`,
    ]
    st.add('status_rows_folded', folded.length)
  }
  return [out, folded]
}

function convertFull(
  d: ParsedDoc,
  cmap: Map<string, [string, string]>,
  st: Stat,
  statusPool: Map<string, string[]>,
  fragRows: Map<string, string[][]> | null,
): { body: string[]; todo: TodoItem[]; names: Set<string> } {
  const nStd = blocks(sec(d, '二、')).reduce((total, block) => {
    if (block.kind !== 'table') return total
    return total + block.rows.filter(r => r.some(c => isStatusStd(c) || TIME_RE.test(c))).length
  }, 0)
  const fold = nStd >= 3
  const body: string[] = []

  // 一、界面分区
  body.push('', '## 一、界面分区', '')
  for (const block of blocks(sec(d, '一、'))) {
    if (block.kind === 'code') {
      st.add('ascii_dropped')
    } else if (block.kind === 'table') {
      const h = block.header
      const ip = col(h, '分区')
      const ie = col(h, '代表元素')
      const ic = col(h, '内容')
      const ik = col(h, '语义/动态性要点', '语义/动态性')
      const newRows: string[][] = []
      for (const r of block.rows) {
        const c = cell(r, ic)
        const k = cell(r, ik)
        const act = !k || norm(c).includes(norm(k)) ? c : `${c}；${k}`
        newRows.push([cell(r, ip), cell(r, ie), clean(act, st)])
      }
      body.push(...table(['分区', '包含元素', '作用'], newRows), '')
    } else if (block.kind === 'text') {
      const t = block.line.trim()
      if (t && !/无屏级备注|screen_notes 为空|屏级设计注：\s*无/.test(t)) {
        body.push(clean(t, st), '')
      }
    }
  }

  // 二、可见元素（并入 §八.1）
  const groups: Array<{ title: string; rows: string[][]; text: string[] }> = []
  const namesIn: string[] = []
  let cur: { title: string; rows: string[][]; text: string[] } | null = null
  for (const block of blocks(sec(d, '二、'))) {
    if (block.kind === 'h3') {
      cur = { title: block.title, rows: [], text: [] }
      groups.push(cur)
      continue
    }
    if (cur === null) {
      cur = { title: '', rows: [], text: [] }
      groups.push(cur)
    }
    if (block.kind === 'table') {
      const h = block.header
      const iname = col(h, '名称')
      const isem = col(h, '语义/动态性')
      let rows = block.rows
      if (fold) {
        const foldedResult = statusFoldRows(rows, iname, isem, st)
        rows = foldedResult[0]
        for (const r0 of block.rows) {
          const name = cell(r0, iname)
          if (isStatusStd(name) || TIME_RE.test(name)) {
            const key = TIME_RE.test(name) ? 'qt_time' : name
            const pool = statusPool.get(key)
            if (pool === undefined) statusPool.set(key, [cell(r0, isem)])
            else pool.push(cell(r0, isem))
          }
        }
      }
      for (const r of rows) {
        if (r.length === 2 && (r[0] ?? '').startsWith('状态栏公共件')) {
          cur.rows.push(r)
          for (const match of (r[0] ?? '').matchAll(/qt_[^、〔\s]+/g)) namesIn.push(match[0])
          continue
        }
        const name = cell(r, iname)
        namesIn.push(name)
        cur.rows.push([name, clean(cell(r, isem), st, cmap, [name])])
      }
    } else if (block.kind === 'text') {
      const t = block.line.trim()
      if (t && !/manifest 收录元素数为 0/.test(t)) cur.text.push(clean(t, st))
    }
  }
  // §八.1 并入
  const s81 = subsec(sec(d, '八、'), '8.1')
  const orphans: string[][] = []
  for (const block of blocks(s81)) {
    if (block.kind !== 'table') continue
    const h = block.header
    const ie = col(h, '元素')
    let fmt: (r: string[]) => string
    let mean: (r: string[]) => string
    const ib = col(h, '动态/状态行为（显示规则）', '动态/状态行为')
    if (ib !== null) {
      const im = col(h, '含义')
      fmt = r => cell(r, ib)
      mean = r => cell(r, im)
    } else {
      const icn = col(h, '条件')
      const iac = col(h, '动作')
      fmt = r => stripChars(`${cell(r, icn)} → ${cell(r, iac)}`, ' →')
      mean = () => ''
    }
    for (const r of block.rows) {
      const beh = fmt(r)
      const toks = [...cell(r, ie).matchAll(/qt_[^\s/、，,（(|~]+/g)].map(match => match[0])
      if (toks.length > 0 && toks.every(t => isStatusStd(t) || TIME_RE.test(t) || statusKind(t) !== null) && fold) {
        st.add('s81_status_skipped')
        continue
      }
      let target: string[] | null = null
      for (const t of toks) {
        for (const group of groups) {
          for (const rr of group.rows) {
            if (rr[0] === t || ((rr[0] ?? '').startsWith(t) && !(rr[0] ?? '').startsWith('状态栏'))) {
              target = rr
              break
            }
          }
          if (target !== null) break
        }
        if (target !== null) break
      }
      if (target === null) {
        orphans.push([
          cell(r, ie),
          clean([mean(r), beh].filter(item => item).join('；'), st, cmap, toks),
        ])
        st.add('s81_orphan')
        continue
      }
      const sh = shingles(beh)
      const targetText = target[1] ?? ''
      const targetShingles = shingles(targetText)
      let common = 0
      for (const item of sh) if (targetShingles.has(item)) common += 1
      if (sh.size > 0 && common / sh.size < 0.6) {
        target[1] = `${targetText}；${clean(beh, st, cmap, toks)}`
        st.add('s81_merged')
      } else {
        st.add('s81_dup')
      }
    }
  }
  if (orphans.length > 0) {
    groups.push({ title: '其他动态元素（自原动态一览并入）', rows: orphans, text: [] })
  }
  if (fragRows !== null) {
    for (const [title, rows] of fragRows) {
      groups.push({ title, rows, text: [] })
    }
  }
  body.push('', '## 二、可见元素', '')
  let groupIndex = 0
  for (const group of groups) {
    if (group.rows.length === 0 && group.text.length === 0) continue
    groupIndex += 1
    const title = group.title.replace(/^2\.\d+\s*/, '') || '元素'
    body.push(`### 2.${groupIndex} ${title}`, '')
    if (group.rows.length > 0) body.push(...table(['元素', '语义与显示规则'], group.rows), '')
    for (const text of group.text) body.push(text, '')
  }

  // 三、显示条件（并入 §五 / §八.2 / §八.3 说明）
  body.push('', '## 三、显示条件', '')
  let kept = 0
  for (const block of blocks(sec(d, '三、'))) {
    if (block.kind === 'table') {
      const h = block.header
      const i0 = col(h, '元素/状态')
      const i1 = col(h, '条件')
      const i2 = col(h, '来源')
      const newRows: string[][] = []
      for (const r of block.rows) {
        const condition = cell(r, i1).trim()
        if (/^常驻(?:显示)?[。]?$/.test(condition)) {
          st.add('cond_resident_dropped')
          continue
        }
        if (fold && STATUS_COND_RE.test(cell(r, i0).trim())) {
          st.add('cond_status_dropped')
          continue
        }
        newRows.push([cell(r, i0), clean(condition, st), clean(cell(r, i2), st)])
      }
      if (newRows.length > 0) {
        body.push(...table(['元素/状态', '条件', '来源'], newRows), '')
        kept += newRows.length
      }
    } else if (block.kind === 'text' && block.line.trim()) {
      body.push(clean(block.line.trim(), st), '')
    }
  }
  if (kept === 0) body.push('- 本屏无条件显隐项（元素均随本屏常驻显示）。', '')
  const seen = new Set<string>()
  const bullets = (lines: string[]): string[] => {
    const out: string[] = []
    for (const line of lines) {
      const t = line.trim()
      if (!t || t.startsWith('#')) continue
      const key = norm(t)
      if (seen.has(key)) {
        st.add('bullet_dup_dropped')
        continue
      }
      seen.add(key)
      out.push(clean(t, st))
    }
    return out
  }
  const form = bullets(sec(d, '五、'))
  const scene = bullets(subsec(sec(d, '八、'), '8.2'))
  const note = bullets(subsec(sec(d, '八、'), '8.3 说明'))
  const subSections: Array<[string, string[]]> = [
    ['界面形态', form],
    ['状态与场景', scene],
    ['说明', note],
  ]
  for (const [title, list] of subSections) {
    if (list.length > 0) body.push(`### ${title}`, '', ...list, '')
  }

  // 四、用户操作
  body.push('', '## 四、用户操作', '')
  const s4 = sec(d, '四、')
  let evMode = false
  for (const block of blocks(s4)) {
    if (block.kind === 'h3' || (block.kind === 'text' && block.line.includes('非用户主动触发'))) {
      evMode = true
      body.push('### 事件（非用户主动触发）', '')
      continue
    }
    if (block.kind === 'table') {
      const h = block.header
      if (col(h, '事件') !== null) {
        const ie = col(h, '事件')
        const isrc = col(h, '触发源')
        const ir = col(h, '本屏响应')
        const ib = col(h, '依据')
        const newRows: string[][] = []
        for (const r of block.rows) {
          if (fold && STATUS_EVT_RESP_RE.test(cell(r, ir).trim()) && STATUS_EVT_RE.test(cell(r, ie))) {
            st.add('evt_status_dropped')
            continue
          }
          newRows.push([cell(r, ie), cell(r, isrc), clean(cell(r, ir), st), clean(cell(r, ib), st)])
        }
        if (!evMode) body.push('### 事件（非用户主动触发）', '')
        if (newRows.length > 0) {
          body.push(...table(['事件', '触发源', '本屏响应', '依据'], newRows), '')
        } else {
          body.push('- 无（仅状态栏公共件事件，见公共·状态栏）。', '')
        }
      } else {
        body.push(...table(h, block.rows.map(r =>
          r.map(c => clean(c, st, cmap, [...c.matchAll(/qt_[\p{L}\p{N}_.:\-]+/gu)].map(match => match[0]))))), '')
      }
    } else if (block.kind === 'text' && block.line.trim()) {
      body.push(clean(block.line.trim(), st), '')
    }
  }

  // 五、界面跳转
  body.push('', '## 五、界面跳转', '')
  for (const block of blocks(sec(d, '六、'))) {
    if (block.kind === 'table') {
      body.push(...table(block.header, block.rows.map(r => r.map(c => clean(c, st)))), '')
    } else if (block.kind === 'text' && block.line.trim()) {
      body.push(clean(block.line.trim(), st), '')
    }
  }

  // 六、设计稿未覆盖（按需）
  const s84 = subsec(sec(d, '八、'), '8.4')
  const keptBlocks = blocks(s84).filter(block =>
    (block.kind === 'table' && block.rows.length > 0) || (block.kind === 'text' && block.line.trim() !== ''))
  if (keptBlocks.length > 0) {
    body.push('', '## 六、设计稿未覆盖的界面与逻辑', '')
    for (const block of keptBlocks) {
      if (block.kind === 'table') {
        body.push(...table(block.header, block.rows.map(r => r.map(c => clean(c, st)))), '')
      } else if (block.kind === 'text') {
        body.push(clean(block.line.trim(), st), '')
      }
    }
    st.add('s84_kept')
  }

  st.add('s7_dropped', sec(d, '七、').length > 0 ? 1 : 0)
  return {
    body,
    todo: collectTodo(d),
    names: new Set(namesIn.filter(name => name)),
  }
}

function opRows(d: ParsedDoc, key: string): Array<[string[], string[]]> {
  const out: Array<[string[], string[]]> = []
  for (const block of blocks(sec(d, key))) {
    if (block.kind === 'table' && col(block.header, '事件') === null) {
      for (const r of block.rows) out.push([block.header, r])
    }
  }
  return out
}

function convertAlias(
  d: ParsedDoc,
  canonD: ParsedDoc,
  canonName: string,
  dom: string,
  canonDom: string,
  st: Stat,
  fragRows: Map<string, string[][]> | null,
  ownNotes: string[],
  canonText: string,
): { body: string[]; extra: string[]; todo: TodoItem[] } {
  const tgt = canonDom === dom ? `./${canonName}.md` : `../${canonDom}/${canonName}.md`
  const extra = [
    `> **同构主屏**：[${canonName}](${tgt})（元素集合与效果图逐像素一致；界面事实以主屏为准，本文只记本屏特有内容）`,
  ]
  const body = ['', '## 本屏差异', '']
  const canonForm = new Set(sec(canonD, '五、').filter(line => line.trim()).map(norm))
  const diff = sec(d, '五、')
    .filter(line => line.trim() && !canonForm.has(norm(line)))
    .map(line => clean(line.trim(), st))
  const lostNotes = ownNotes.filter(note => !canonText.includes(`〔设计注：${note}〕`))
  if (lostNotes.length > 0) {
    diff.push(`本屏设计注（主屏未含）：${lostNotes.map(note => `〔设计注：${note}〕`).join('')}`)
  }
  body.push(...(diff.length > 0 ? diff : ['- 无（与主屏完全一致，仅设计稿重复绘制）。']))
  body.push('')
  if (fragRows !== null && fragRows.size > 0) {
    body.push('', '## 二、可见元素', '')
    let index = 1
    for (const [title, rows] of fragRows) {
      body.push(`### 2.${index} ${title}`, '', ...table(['元素', '语义与显示规则'], rows), '')
      index += 1
    }
  }
  const sections: Array<[string, string]> = [['四、', '四、用户操作'], ['六、', '五、界面跳转']]
  for (const [key, title] of sections) {
    const canonRows = new Set(opRows(canonD, key).map(([, r]) => norm(r.join(' '))))
    const mine = opRows(d, key).filter(([, r]) => !canonRows.has(norm(r.join(' '))))
    if (mine.length > 0) {
      body.push('', `## ${title}`, '', '> 仅列主屏未含的行；其余同主屏。', '')
      const first = mine[0]
      body.push(...table(first ? first[0] : [], mine.map(([, r]) => r.map(c => clean(c, st)))), '')
      st.add(`alias_${key}_kept`, mine.length)
    }
  }
  return { body, extra, todo: collectTodo(d) }
}

function patchIndex(
  root: string,
  fragHost: Map<ScreenKey, ScreenTuple>,
  aliasOf: Map<ScreenKey, ScreenTuple>,
  nFull: number,
  nAlias: number,
  now: string,
): void {
  const fh = new Map<string, ScreenTuple>()
  for (const [key, host] of fragHost) fh.set(nameOfKey(key), host)
  const al = new Map<string, ScreenTuple>()
  for (const [key, canonical] of aliasOf) al.set(nameOfKey(key), canonical)

  let p = path.join(root, '总览.md')
  if (existsSync(p)) {
    const [t, eol] = readFileText(p)
    const out: string[] = []
    for (let line of t.split('\n')) {
      if (line.startsWith('# ')) {
        line = line.replace(/（\d+ 屏 · (\d+) 域）/g, (_match, domainCount: string) =>
          `（${fh.size + nFull + nAlias} 帧 · UE ${nFull + nAlias} 份`
          + `（全文 ${nFull} / 同构别名 ${nAlias}）· ${domainCount} 域）`)
        out.push(
          line,
          `> 公共件：[状态栏](./ue/${COMMON_DOC})（逐屏 ue §二 只折叠一行）。`
          + `组件切片帧（0 元素）不单独出 ue，并入宿主屏 ue §二「叠加部件」（${now} 精简迁移）。`,
        )
        continue
      }
      const c = line.startsWith('| ') ? splitCells(line) : []
      if (c.length >= 5 && fh.has(c[0] ?? '')) {
        const h = fh.get(c[0] ?? '')
        if (h !== undefined) {
          c[3] = `部件→[${h[1]}](./ue/${h[0]}/${h[1]}.md)`
          c[4] = '组件切片（0 元素），并入宿主屏 ue §二'
          line = row(c)
        }
      } else if (c.length >= 5 && al.has(c[0] ?? '')) {
        const cn = al.get(c[0] ?? '')
        if (cn !== undefined) {
          const existing = c[4] ?? ''
          c[4] = `${existing ? `${existing}；` : ''}同构→[${cn[1]}](./ue/${cn[0]}/${cn[1]}.md)`
          line = row(c)
        }
      }
      out.push(line)
    }
    writeFileText(p, out.join('\n'), eol)
  }

  p = path.join(root, '澄清清单.md')
  if (existsSync(p)) {
    const [t, eol] = readFileText(p)
    const out: string[] = []
    for (let line of t.split('\n')) {
      const match = /^- \[([^\]]+)\]\(/.exec(line)
      if (match && fh.has(match[1] ?? '')) continue
      if (/^> 共 \d+ 屏/.test(line)) {
        line = line.replace(/共 \d+ 屏/g, `共 ${nFull + nAlias} 屏 + 公共·状态栏 1 份`)
        out.push(line, '', `- [公共·状态栏](./澄清/${COMMON_CLARIFY})`)
        continue
      }
      out.push(line)
    }
    writeFileText(p, out.join('\n'), eol)
  }

  p = path.join(root, 'README.md')
  if (existsSync(p)) {
    const [t, eol] = readFileText(p)
    const out: string[] = []
    for (let line of t.split('\n')) {
      if (/^- \d+ 域 \/ \d+ 屏/.test(line)) {
        line = line.replace(/(\d+) 域 \/ \d+ 屏/g, (_match, domainCount: string) =>
          `${domainCount} 域 / ${fh.size + nFull + nAlias} 帧（UE ${nFull + nAlias} 份：`
          + `全文 ${nFull} / 同构别名 ${nAlias}；${fh.size} 帧为组件切片，并入宿主屏 ue）`)
      } else if (line.startsWith('- 共用元素')) {
        line = `- 公共件: ue/${COMMON_DOC}（状态栏；逐屏只折叠一行）；ui 不设共用元素目录`
      } else if (line.startsWith('- ui/ = ')) {
        out.push(line)
        line = '- ue 结构: 一 界面分区 / 二 可见元素 / 三 显示条件 / 四 用户操作 / 五 界面跳转 / 六 设计稿未覆盖（按需）'
      }
      out.push(line)
    }
    writeFileText(p, out.join('\n'), eol)
  }
}

function pyJsonCompact(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') return String(value)
  if (typeof value === 'string') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(pyJsonCompact).join(', ')}]`
  if (isRecord(value)) {
    return `{${Object.entries(value).map(([key, item]) => `${JSON.stringify(key)}: ${pyJsonCompact(item)}`).join(', ')}}`
  }
  return JSON.stringify(value)
}

function compareTupleValues(left: unknown, right: unknown): number {
  if (left === right) return 0
  if (typeof left === 'number' && typeof right === 'number') return left - right
  if (typeof left === 'string' && typeof right === 'string') return left < right ? -1 : 1
  if (left === null || left === undefined) return -1
  if (right === null || right === undefined) return 1
  const l = typeof left === 'number' || typeof left === 'boolean' || typeof left === 'bigint'
    ? String(left)
    : (JSON.stringify(left))
  const r = typeof right === 'number' || typeof right === 'boolean' || typeof right === 'bigint'
    ? String(right)
    : (JSON.stringify(right))
  return l < r ? -1 : (l > r ? 1 : 0)
}

function compareTuples(left: unknown[], right: unknown[]): number {
  const length = Math.max(left.length, right.length)
  for (let index = 0; index < length; index += 1) {
    const diff = compareTupleValues(left[index], right[index])
    if (diff !== 0) return diff
  }
  return 0
}

function compareRanks(left: [number, number, number, string], right: [number, number, number, string]): number {
  for (let index = 0; index < left.length; index += 1) {
    const diff = compareTupleValues(left[index], right[index])
    if (diff !== 0) return diff
  }
  return 0
}

/**
 * Run the UE slim migration operation.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, log lines, optional structured data.
 */
// oxlint-disable-next-line typescript/require-await -- async is required by the script module contract.
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const rootArg = args.root ?? DEF_ROOT
  const treeArg = args.tree ?? DEF_TREE
  const nameMapArg = args.nameMap ?? DEF_NAMES
  const implPagesArg = args.implPages ?? DEF_IMPL
  const outArg = args.out ?? DEF_OUT
  const traceDirArg = args.traceDir ?? DEF_TRACE
  const apply = args.apply ?? false
  const classifyOnly = args.classifyOnly ?? false

  try {
    for (const input of [rootArg, treeArg, nameMapArg]) {
      if (!existsSync(path.resolve(ctx.cwd, input))) {
        return { exitCode: 2, output: `输入缺失：${input}` }
      }
    }
    const nowDate = new Date()
    const pad = (value: number): string => String(value).padStart(2, '0')
    const today = `${nowDate.getFullYear()}-${pad(nowDate.getMonth() + 1)}-${pad(nowDate.getDate())}`
    const now = `${today} ${pad(nowDate.getHours())}:${pad(nowDate.getMinutes())}:${pad(nowDate.getSeconds())}`

    const root = path.resolve(ctx.cwd, rootArg)
    const treePath = path.resolve(ctx.cwd, treeArg)
    const nameMapPath = path.resolve(ctx.cwd, nameMapArg)
    const implPagesPath = path.resolve(ctx.cwd, implPagesArg)
    const outDir = path.resolve(ctx.cwd, outArg)
    const traceDir = path.resolve(ctx.cwd, traceDirArg)
    const ueRoot = path.join(root, 'ue')
    const uiRoot = path.join(root, 'ui')
    const clRoot = path.join(root, '澄清')

    // 屏清单以 ui/ 为准（组件切片帧迁移后没有 ue，但仍须参与分类）
    const screens: ScreenTuple[] = []
    for (const dom of readdirSync(uiRoot).sort()) {
      const domPath = path.join(uiRoot, dom)
      if (isDir(domPath) && !dom.startsWith('_')) {
        for (const screen of readdirSync(domPath).sort()) {
          if (isDir(path.join(domPath, screen))) screens.push([dom, screen])
        }
      }
    }

    const docs = new Map<ScreenKey, ParsedDoc>()
    const eols = new Map<ScreenKey, string>()
    const texts = new Map<ScreenKey, string>()
    const ctexts = new Map<ScreenKey, string>()
    const mans = new Map<ScreenKey, JsonObject[]>()
    const notes = new Map<ScreenKey, string[]>()
    for (const screen of screens) {
      const [dom, name] = screen
      const key = screenKey(screen)
      const uePath = path.join(ueRoot, dom, `${name}.md`)
      if (existsSync(uePath)) {
        const [text, eol] = readFileText(uePath)
        texts.set(key, text)
        eols.set(key, eol)
        docs.set(key, parseDoc(text))
      }
      const clarifyPath = path.join(clRoot, dom, `${name}-澄清.md`)
      ctexts.set(key, existsSync(clarifyPath) ? readFileText(clarifyPath)[0] : '')
      const manifest = jloadRecord(path.join(uiRoot, dom, name, 'manifest.json'))
      mans.set(key, asArray(manifest.elements).map(asObject))
      const noteJoin = jloadRecord(path.join(uiRoot, dom, name, 'note_join.json'))
      const noteTexts = new Set<string>()
      for (const value of Object.values(asObject(noteJoin.element_notes))) {
        for (const rawItem of asArray(value)) {
          const item = asObject(rawItem)
          if (typeof item.text === 'string') noteTexts.add(item.text)
        }
      }
      notes.set(key, [...noteTexts].sort())
    }

    const oldFmt = [...texts.values()].filter(text => text.includes('## 八、元素动态与状态说明')).length
    if (!classifyOnly && oldFmt * 2 < texts.size) {
      return {
        exitCode: 2,
        output: `检测到 ue 已是精简后结构（旧八节文档仅 ${oldFmt}/${texts.size} 份），拒绝重复迁移；只需重算登记请加 --classify-only`,
      }
    }

    // 坐标（伪屏宿主判定）
    const nameMap = jloadRecord(nameMapPath)
    const onDisk = new Set(screens.map(screenKey))
    const node2k = new Map<unknown, ScreenTuple>()
    for (const rawScreen of asArray(nameMap.screens)) {
      if (!isRecord(rawScreen)) continue
      const domainName = asText(rawScreen.domain_name)
      const domainLabel = rawScreen.domain_label
      const label = truthy(domainLabel) ? asText(domainLabel) : domainName.replace('qa_', '')
      const screenCode = asText(rawScreen.screen_code)
      const screenName = asText(rawScreen.screen_name)
      const domainCode = asText(rawScreen.domain_code)
      const candidates: ScreenTuple[] = [
        [domainName, `${domainCode}-${screenCode}${screenName}`],
        [label, `${label}-${screenCode}${screenName}`],
      ]
      for (const cand of candidates) {
        if (onDisk.has(screenKey(cand))) {
          node2k.set(rawScreen.screen_nodeId, cand)
          break
        }
      }
    }
    const geo = new Map<ScreenKey, [number, number, number, number]>()
    const tree = jloadRecord(treePath)
    for (const rawDomain of asArray(tree.domains)) {
      if (!isRecord(rawDomain)) continue
      for (const rawScreen of asArray(rawDomain.screens)) {
        if (!isRecord(rawScreen)) continue
        const matched = node2k.get(rawScreen.nodeId)
        if (matched === undefined) continue
        geo.set(screenKey(matched), [
          Number(rawScreen.x),
          Number(rawScreen.y),
          Number(rawScreen.w),
          Number(rawScreen.h),
        ])
      }
    }

    const frags = screens.filter(screen => (mans.get(screenKey(screen)) ?? []).length === 0)
    const real = screens.filter(screen => (mans.get(screenKey(screen)) ?? []).length > 0)
    const fragKeys = new Set(frags.map(screenKey))
    const hostOf = new Map<ScreenKey, ScreenTuple>()
    const hostHow = new Map<ScreenKey, string>()
    const runOf = new Map<ScreenKey, string>()

    const containing = (dom: string, cx: number, cy: number): ScreenTuple | null => {
      for (const r of real) {
        if (r[0] !== dom) continue
        const box = geo.get(screenKey(r))
        if (box === undefined) continue
        const [rx, ry, rw, rh] = box
        if (rx <= cx && cx <= rx + rw && ry <= cy && cy <= ry + rh) return r
      }
      return null
    }
    const nearest = (dom: string, cx: number, cy: number): [number, ScreenTuple] | null => {
      let best: [number, ScreenTuple] | null = null
      for (const r of real) {
        if (r[0] !== dom) continue
        const box = geo.get(screenKey(r))
        if (box === undefined) continue
        const [rx, ry, rw, rh] = box
        const dist = Math.hypot(rx + rw / 2 - cx, ry + rh / 2 - cy)
        if (best === null || dist < best[0]) best = [dist, r]
      }
      return best
    }

    const loose: ScreenTuple[] = []
    for (const f of frags) {
      const box = geo.get(screenKey(f))
      if (box === undefined) continue
      const [x, y, w, h] = box
      const host = containing(f[0], x + w / 2, y + h / 2)
      if (host !== null) {
        hostOf.set(screenKey(f), host)
        hostHow.set(screenKey(f), '坐标包含')
      } else {
        loose.push(f)
      }
    }
    // 屏外碎片：同大仓内屏号连续的整组归属同一宿主（按整组外接框中心就近），整组一条归属待确认
    const runs: ScreenTuple[][] = []
    for (const f of loose) {
      const slice = f[1].slice(3, 5)
      const code = /^\d+$/.test(slice) ? parseInt(slice, 10) : -99
      const lastRun = runs[runs.length - 1]
      if (lastRun !== undefined) {
        const last = lastRun[lastRun.length - 1]
        if (last !== undefined && last[0] === f[0]) {
          const previousCode = parseInt(last[1].slice(3, 5), 10)
          if (previousCode === code - 1) {
            lastRun.push(f)
            continue
          }
        }
      }
      runs.push([f])
    }
    for (const run of runs) {
      const xs: number[] = []
      const ys: number[] = []
      for (const f of run) {
        const box = geo.get(screenKey(f))
        if (box === undefined) continue
        xs.push(box[0], box[0] + box[2])
        ys.push(box[1], box[1] + box[3])
      }
      const first = run[0]
      if (first === undefined) continue
      const best = nearest(first[0], (Math.min(...xs) + Math.max(...xs)) / 2, (Math.min(...ys) + Math.max(...ys)) / 2)
      if (best === null) continue
      const last = run[run.length - 1] ?? first
      const label = run.length > 1 ? `${first[1].slice(0, 5)}~${last[1].slice(0, 5)}` : first[1].slice(0, 5)
      for (const f of run) {
        hostOf.set(screenKey(f), best[1])
        runOf.set(screenKey(f), label)
        hostHow.set(screenKey(f), `屏外就近（整组 ${label}，中心距 ${Math.trunc(best[0])}px）`)
      }
    }

    // LVGL 页表引用的设计屏（同构组主屏优先取被引用者，避免实现侧依据落到别名文档）
    const impl = jloadRecord(implPagesPath)
    const implDirs = new Set<unknown>()
    for (const rawPage of asArray(impl.pages)) {
      if (!isRecord(rawPage)) continue
      if (truthy(rawPage.design_dir)) implDirs.add(rawPage.design_dir)
    }

    // 同构屏（manifest 元素集合 + 像素一致：效果图逐字节一致；效果图缺失时退回全部切片逐字节一致）
    const signatures = new Map<string, { eff: string | null; members: ScreenTuple[] }>()
    const aliasBasis = new Stat()
    for (const k of real) {
      const elements = (mans.get(screenKey(k)) ?? [])
        .map(element => [
          element.name,
          element.x,
          element.y,
          element.w,
          element.h,
          fieldOrNull(element, 'file'),
        ])
        .sort(compareTuples)
      const [eff, basis] = pixelKey(path.join(uiRoot, k[0], k[1]))
      if (basis !== null) aliasBasis.add(basis)
      const hash = createHash('md5').update(JSON.stringify(elements)).digest('hex')
      const sigKey = JSON.stringify([hash, eff])
      const group = signatures.get(sigKey)
      if (group === undefined) signatures.set(sigKey, { eff, members: [k] })
      else group.members.push(k)
    }
    const aliasOf = new Map<ScreenKey, ScreenTuple>()
    const aliasGroups: ScreenTuple[][] = []
    for (const group of signatures.values()) {
      if (group.members.length < 2 || group.eff === null) continue
      const rank = (k: ScreenTuple): [number, number, number, string] => {
        const label = k[0].startsWith('qa_') ? k[0].slice(3) : k[0]
        return [
          implDirs.has(k[1]) ? 0 : 1,
          label !== '' && k[1].includes(label) ? 0 : 1,
          k[0] === 'qa_主页' ? 0 : 1,
          k[1],
        ]
      }
      const sorted = [...group.members].sort((left, right) => compareRanks(rank(left), rank(right)))
      const canonical = sorted[0]
      if (canonical === undefined) continue
      aliasGroups.push(sorted)
      for (const member of sorted.slice(1)) aliasOf.set(screenKey(member), canonical)
    }

    const regFrag = frags.map((f) => {
      const key = screenKey(f)
      const host = hostOf.get(key)
      return {
        screen: `${f[0]}/${f[1]}`,
        host: host === undefined ? null : `${host[0]}/${host[1]}`,
        how: hostHow.get(key) ?? null,
        group: runOf.get(key) ?? null,
      }
    })
    const regAlias = aliasGroups.map((group) => {
      const canonical = group[0]
      return {
        canonical: canonical === undefined ? '' : `${canonical[0]}/${canonical[1]}`,
        members: group.slice(1).map(member => `${member[0]}/${member[1]}`),
      }
    })

    const writeRegistries = (): void => {
      mkdirSync(traceDir, { recursive: true })
      const entries: Array<[string, string, unknown]> = [
        ['ue-fragments.json', 'fragments', regFrag],
        ['ue-aliases.json', 'aliases', regAlias],
      ]
      for (const [fileName, key, value] of entries) {
        const payload = {
          generated_at: now,
          rule: 'ue_slim_migrate.py（伪屏=manifest 0 元素，按坐标归宿主；'
            + '同构=manifest 元素集合+效果图逐字节一致，效果图缺失时退回全部切片逐字节一致）',
          pixel_basis: Object.fromEntries(aliasBasis.entries()),
          [key]: value,
        }
        writeFileSync(path.join(traceDir, fileName), platformText(JSON.stringify(payload, null, 2)), 'utf8')
      }
    }

    if (classifyOnly) {
      writeRegistries()
      const summary = {
        mode: 'classify-only',
        fragments: frags.length,
        aliases: aliasOf.size,
        pixel_basis: Object.fromEntries(aliasBasis.entries()),
        out: [displayJoin(traceDirArg, 'ue-fragments.json'), displayJoin(traceDirArg, 'ue-aliases.json')],
      }
      return { exitCode: 0, output: pyJsonCompact(summary), data: summary }
    }

    // 伪屏 → 宿主「叠加部件」组（坐标包含一组；屏外每个连续组各一组）
    const fragRows = new Map<ScreenKey, Map<string, string[][]>>()
    const fragTodo = new Map<ScreenKey, TodoItem[]>()
    const st = new Stat()
    for (const f of frags) {
      const fKey = screenKey(f)
      const host = hostOf.get(fKey)
      if (host === undefined || !docs.has(fKey)) continue
      const d = docs.get(fKey)
      if (d === undefined) continue
      let txt = d.desc
      for (const line of sec(d, '二、')) {
        if (line.trim().startsWith('组件级语义/动态性：')) {
          const trimmed = line.trim()
          txt = trimmed.slice(trimmed.indexOf('：') + 1)
        }
      }
      for (const rx of FRAG_BOILER) txt = sub(rx, '', txt)
      const eff = path.join(uiRoot, f[0], f[1], '效果图.png')
      const tgt = `../../ui/${f[0]}/${f[1]}/` + (existsSync(eff) ? '效果图.png' : `${f[1]}.md`)
      const groupTitle = runOf.has(fKey)
        ? `屏外部件组 ${runOf.get(fKey)}（设计稿置于屏外，按就近归入本屏，归属待设计确认）`
        : '叠加部件（设计稿以独立 qb_ 切片绘制，已并入本屏）'
      const hostKey = screenKey(host)
      let hostGroups = fragRows.get(hostKey)
      if (hostGroups === undefined) {
        hostGroups = new Map()
        fragRows.set(hostKey, hostGroups)
      }
      let rows = hostGroups.get(groupTitle)
      if (rows === undefined) {
        rows = []
        hostGroups.set(groupTitle, rows)
      }
      rows.push([`[${f[1]}](${tgt})`, clean(tidy(txt), st)])
      let todoList = fragTodo.get(hostKey)
      if (todoList === undefined) {
        todoList = []
        fragTodo.set(hostKey, todoList)
      }
      for (const item of collectTodo(d)) {
        todoList.push({ ...item, object: `[部件 ${f[1]}] ${item.object}` })
      }
      const groupLabel = runOf.get(fKey)
      if (groupLabel !== undefined && f[1].slice(0, 5) === groupLabel.slice(0, 5)) {
        todoList.push({
          object: `[屏外部件组 ${groupLabel}] 归属`,
          need: `该组切片置于屏外，迁移时按${hostHow.get(fKey) ?? ''}归入本屏，请确认实际宿主界面与触发时机`,
          who: '设计',
          source: '精简迁移·伪屏归属',
        })
      }
    }

    // 原文已断的 ue 互链（旧命名 ue/<域号>/<旧屏号>…）：按 qb_ 屏名在全树唯一匹配时改正
    const qbIndex = new Map<string, ScreenTuple[]>()
    for (const k of real) {
      const match = /qb_.*$/.exec(k[1])
      if (match !== null) {
        const list = qbIndex.get(match[0])
        if (list === undefined) qbIndex.set(match[0], [k])
        else list.push(k)
      }
    }
    const fixedLinks: string[] = []
    const fixLinks = (text: string, dom: string): string => {
      const rep = (match: string, label: string, tgt: string): string => {
        if (!tgt.endsWith('.md') || tgt.endsWith(COMMON_DOC) || tgt.includes('/ui/')
          || tgt.includes('澄清') || tgt.includes('总览')) return match
        if (existsSync(path.normalize(path.join(ueRoot, dom, tgt)))) return match
        const mq = /qb_.*$/.exec(path.basename(tgt).slice(0, -3))
        const candidates = mq ? (qbIndex.get(mq[0]) ?? []) : []
        if (candidates.length !== 1) return match
        const cand = candidates[0]
        if (cand === undefined) return match
        const newTgt = cand[0] === dom ? `./${cand[1]}.md` : `../${cand[0]}/${cand[1]}.md`
        fixedLinks.push(`${dom}：${tgt} → ${newTgt}`)
        return `[${label}](${newTgt})`
      }
      return text.replace(/\[([^\]]*)\]\(([^)]+)\)/g, (match, label: string, tgt: string) => rep(match, label, tgt))
    }

    // 转换
    const statusTodo = new Map<string, Array<[TodoItem, string]>>()
    const statusPool = new Map<string, string[]>()
    const newUe = new Map<ScreenKey, string>()
    const newCl = new Map<ScreenKey, string>()
    const todoStat = new Stat()
    const selfcheck = new Map<string, string[]>()
    const pushSelf = (key: string, value: string): void => {
      const list = selfcheck.get(key)
      if (list === undefined) selfcheck.set(key, [value])
      else list.push(value)
    }
    const selfList = (key: string): string[] => selfcheck.get(key) ?? []

    for (const screen of screens) {
      const [dom, name] = screen
      const key = screenKey(screen)
      if (fragKeys.has(key) || !docs.has(key)) continue
      const d = docs.get(key)
      if (d === undefined) continue
      const cmap = clarifyMap(ctexts.get(key) ?? '')
      let body: string[]
      let extra: string[]
      let todo: TodoItem[]
      const canonical = aliasOf.get(key)
      if (canonical !== undefined) {
        const canonKey = screenKey(canonical)
        const canonDoc = docs.get(canonKey)
        if (canonDoc === undefined) throw new Error(`缺少同构主屏文档: ${canonical[0]}/${canonical[1]}`)
        const result = convertAlias(
          d,
          canonDoc,
          canonical[1],
          dom,
          canonical[0],
          st,
          fragRows.get(key) ?? null,
          notes.get(key) ?? [],
          texts.get(canonKey) ?? '',
        )
        st.add('alias_docs')
        body = result.body
        extra = result.extra
        todo = result.todo
      } else {
        const result = convertFull(d, cmap, st, statusPool, fragRows.get(key) ?? null)
        body = result.body
        extra = []
        todo = result.todo
        const namesIn = result.names
        const miss: string[] = []
        for (const element of mans.get(key) ?? []) {
          const elementName = element.name
          if (typeof elementName === 'string' && !namesIn.has(elementName)) miss.push(elementName)
        }
        if (miss.length > 0) {
          pushSelf('element_missing', `${dom}/${name}: ${[...new Set(miss)].sort().join('、')}`)
        }
      }
      const emap = eidMap(d)
      todo = todo.map(item => ({
        object: resolveEids(item.object, emap, st),
        need: resolveEids(item.need, emap, st),
        who: item.who,
        source: item.source,
      }))
      todo.push(...(fragTodo.get(key) ?? []))
      const mine: TodoItem[] = []
      for (const item of todo) {
        if (STATUS_TODO_RE.test(item.object) && !item.object.includes('标题')) {
          const groupKey = norm(item.need).slice(0, 20)
          const list = statusTodo.get(groupKey)
          if (list === undefined) statusTodo.set(groupKey, [[item, name.slice(0, 5)]])
          else list.push([item, name.slice(0, 5)])
        } else {
          mine.push(item)
        }
      }
      todo = mine
      let ctext = ctexts.get(key) ?? ''
      if (todo.length > 0) {
        const [newCtext, nAdd, nSkip] = clarifyAppend(ctext, todo, today)
        todoStat.add('added', nAdd)
        todoStat.add('skipped_dup', nSkip)
        if (nAdd > 0) newCl.set(key, newCtext)
        ctext = newCtext
      }
      const lines = [
        ...header(d, dom, name, (mans.get(key) ?? []).length, extra),
        ...body,
        ...footer(dom, name, openCount(ctext)),
      ]
      let out = `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`
      out = fixLinks(sweepTbd(resolveEids(out, emap, st), st), dom)
      const stripped = out.replace(/〔设计注：[^〕]*〕/g, '')
      let tbdCount = 0
      stripped.replace(/待澄清|(?<!命名)待确认/g, () => {
        tbdCount += 1
        return ''
      })
      for (let index = 0; index < tbdCount; index += 1) pushSelf('tbd_residue', `${dom}/${name}`)
      for (const match of out.matchAll(/（e\d{3}[^）]{0,20}）|_e\d{3}(?![\p{L}\p{N}_])/gu)) {
        pushSelf('eid_dangling', `${dom}/${name}: ${match[0]}`)
      }
      newUe.set(key, out)
      // 自检：设计注原文保留 / 动态仅标签 / 链接
      if (canonical === undefined) {
        for (const note of notes.get(key) ?? []) {
          if ((texts.get(key) ?? '').includes(`〔设计注：${note}〕`) && !out.includes(`〔设计注：${note}〕`)) {
            pushSelf('note_lost', `${dom}/${name}: ${note}`)
          }
        }
      }
      for (const line of out.split('\n')) {
        if (line.startsWith('|')) {
          for (const item of splitCells(line)) {
            if (LABEL_ONLY_RE.test(item)) pushSelf('label_only', `${dom}/${name}: ${item}`)
          }
        }
      }
      for (const match of out.matchAll(/\]\((\.{1,2}\/[^)]+)\)/g)) {
        const tgt = match[1] ?? ''
        if (tgt.endsWith(COMMON_DOC)) continue
        if (!existsSync(path.normalize(path.join(ueRoot, dom, tgt)))) {
          pushSelf('link_broken', `${dom}/${name} → ${tgt}`)
        }
      }
    }

    // 指向被删伪屏的 ue 链接
    const fragSet = new Set(frags.map(f => `${f[0]}/${f[1]}`))
    for (const [key, out] of newUe) {
      const dom = domOfKey(key)
      const name = nameOfKey(key)
      for (const match of out.matchAll(/\]\(([^)]+\.md)\)/g)) {
        const tgt = match[1] ?? ''
        const rel = path.relative(ueRoot, path.normalize(path.join(ueRoot, dom, tgt))).split(path.sep).join('/')
        if (rel.endsWith('.md') && fragSet.has(rel.slice(0, -3))) {
          pushSelf('link_to_fragment', `${dom}/${name} → ${tgt}`)
        }
      }
    }

    // 公共·状态栏
    const common: string[] = [
      '# 公共·状态栏',
      '',
      '> 全部屏幕顶部状态栏的公共件说明（逐屏 ue 文档 §二 只折叠为一行「状态栏公共件」并链到本文）。',
      `> 由 \`ue_slim_migrate.py\` 于 ${now} 汇总各屏原描述生成：每个元素取出现次数最多的写法，`
        + '其余写法计数列在「写法分歧」，以澄清为准。',
      '',
      '| 元素 | 说明 | 显示规则 | 原写法数 |',
      '| --- | --- | --- | --- |',
    ]
    const divergence: Array<[string, number, number, number]> = []
    const order = [...STATUS_KINDS.map(item => item[0]), 'time']
    const sortKey = (name: string): number => {
      if (name === 'qt_time') return order.length
      const kind = statusKind(name) ?? 'time'
      const index = order.indexOf(kind)
      return index >= 0 ? index : order.length
    }
    for (const name of [...statusPool.keys()].sort((left, right) => sortKey(left) - sortKey(right))) {
      const pool: string[] = []
      for (const rawText of statusPool.get(name) ?? []) {
        let text = rawText.replace(/〔设计注：[^〕]*〕/g, '')
        text = text.replace(/[（(]?(?:本帧|图示|当前为)[^；;。（）()]*[）)]?/g, '')
        text = stripChars(tidy(denoise(text, new Stat())), '；;。 ')
        if (text) pool.push(text)
      }
      if (pool.length === 0) continue
      const counts = new Map<string, number>()
      for (const text of pool) counts.set(text, (counts.get(text) ?? 0) + 1)
      const nMax = Math.max(...counts.values())
      let top = ''
      let topLength = -1
      for (const [text, count] of counts) {
        if (count * 2 >= nMax && text.length > topLength) {
          top = text
          topLength = text.length
        }
      }
      const nTop = counts.get(top) ?? 0
      const label = name === 'qt_time'
        ? (KIND_LABEL.time ?? '')
        : (KIND_LABEL[statusKind(name) ?? 'time'] ?? '')
      const display = name === 'qt_time' ? 'qt_<时:分>（如 qt_10:58）' : name
      common.push(row([display, label, markTbd(top, new Stat()), `${counts.size}（${pool.length} 屏）`]))
      divergence.push([label, counts.size, pool.length, nTop])
    }
    common.push(
      '',
      '## 写法分歧',
      '',
      '| 元素 | 不同写法数 | 出现屏数 | 采用写法覆盖屏数 |',
      '| --- | --- | --- | --- |',
    )
    for (const [label, variants, screensCount, coverage] of divergence) {
      common.push(row([label, String(variants), String(screensCount), String(coverage)]))
    }
    common.push(
      '',
      '> 各屏返回键的去向、虚拟开关的入口等随屏不同的行为，写在各屏「四、用户操作 / 五、界面跳转」。',
      `> 公共件待澄清项见 [状态栏-澄清.md](../../澄清/${COMMON_CLARIFY})（开放 ${statusTodo.size} 项）`,
    )
    const commonText = `${common.join('\n')}\n`

    // 公共·状态栏 澄清（各屏同问去重）
    const cc: string[] = [
      '# 公共·状态栏 · 澄清清单',
      '',
      '> 对象：[公共·状态栏](../../ue/_公共/状态栏.md)。汇总各屏 ue 正文「待确认」中关于状态栏公共件的问题，'
        + `按问题去重后逐条登记（${now} 精简迁移生成）。`,
      '',
      '## A. 公共件开放项',
      '',
    ]
    let clarifyIndex = 1
    for (const [, list] of statusTodo) {
      const first = list[0]
      if (first === undefined) continue
      const [item, code] = first
      void code
      const codes = [...new Set(list.map(([, screenCode]) => screenCode))].sort()
      const who = item.who.trim() || '设计'
      const shown = codes.slice(0, 8).join('、') + (codes.length > 8 ? ` 等 ${codes.length} 屏` : '')
      cc.push(
        `**Y${clarifyIndex}｜[D18 · ue 正文迁入｜${who}]** **${item.object}**：${item.need}（提出屏：${shown}）`,
        `　　答：待答复（原在各屏 ue 正文「${item.source}」，${today} 精简迁移时汇总）`,
        `　　> 状态：open ｜ 依据：ue 正文${item.source}（${codes.length} 屏同问） ｜ 负责人：${who}`,
        '',
      )
      clarifyIndex += 1
    }
    const commonClText = `${cc.join('\n').trimEnd()}\n`

    // 规模
    const sizeOf = (items: Iterable<string>): [number, number] => {
      let lineCount = 0
      let byteCount = 0
      for (const item of items) {
        lineCount += item.split('\n').length
        byteCount += Buffer.byteLength(item, 'utf8')
      }
      return [lineCount, byteCount]
    }
    const [beforeL, beforeB] = sizeOf(texts.values())
    const [afterL, afterB] = sizeOf([...newUe.values(), commonText])

    // LVGL 页表引用
    const implAlias = [...aliasOf.keys()]
      .filter(key => implDirs.has(nameOfKey(key)))
      .map(nameOfKey)
      .sort()
    const implFrag = frags.filter(screen => implDirs.has(screen[1])).map(screen => screen[1]).sort()

    const plan = {
      generated_at: now,
      mode: apply ? 'apply' : 'dry-run',
      fragments: regFrag,
      aliases: regAlias,
    }

    // 输出
    if (apply) {
      const base = root
      for (const [key, text] of newUe) {
        writeFileText(path.join(base, 'ue', domOfKey(key), `${nameOfKey(key)}.md`), text, eols.get(key) ?? '\n')
      }
      for (const [key, text] of newCl) {
        writeFileText(path.join(base, '澄清', domOfKey(key), `${nameOfKey(key)}-澄清.md`), text, '\r\n')
      }
      writeFileText(path.join(base, 'ue', COMMON_DOC), commonText)
      writeFileText(path.join(base, '澄清', COMMON_CLARIFY), commonClText)
      for (const f of frags) {
        if (!hostOf.has(screenKey(f))) continue
        for (const p of [path.join(ueRoot, f[0], `${f[1]}.md`), path.join(clRoot, f[0], `${f[1]}-澄清.md`)]) {
          if (existsSync(p)) rmSync(p)
        }
      }
      writeRegistries()
      patchIndex(root, hostOf, aliasOf, newUe.size - st.get('alias_docs'), st.get('alias_docs'), today)
    } else {
      const prev = path.join(outDir, 'preview')
      if (isDir(prev)) rmSync(prev, { recursive: true, force: true })
      for (const [key, text] of newUe) {
        writeFileText(path.join(prev, 'ue', domOfKey(key), `${nameOfKey(key)}.md`), text, eols.get(key) ?? '\n')
      }
      for (const [key, text] of newCl) {
        writeFileText(path.join(prev, '澄清', domOfKey(key), `${nameOfKey(key)}-澄清.md`), text, '\r\n')
      }
      writeFileText(path.join(prev, 'ue', COMMON_DOC), commonText)
      writeFileText(path.join(prev, '澄清', COMMON_CLARIFY), commonClText)
      mkdirSync(outDir, { recursive: true })
      writeFileSync(path.join(outDir, 'ue-slim-plan.json'), platformText(JSON.stringify(plan, null, 2)), 'utf8')
    }

    // 报告
    const scBad = [...selfcheck.values()].reduce((total, list) => total + list.length, 0)
    const report: string[] = [
      `# UE 精简迁移 ${apply ? '落盘' : 'dry-run'} 报告`,
      '',
      `> 生成：${now} · 脚本：\`.agents/skills/yxspec-uiue-parse/scripts/ue_slim_migrate.py\` · `
        + `模式：${apply ? 'apply（已写入产物）' : 'dry-run（产物未改动，预览见 preview/）'}`,
      '',
      '## 一、总量',
      '',
      '| 指标 | 迁移前 | 迁移后 | 变化 |',
      '| --- | --- | --- | --- |',
      row(['ue 文件数', String(texts.size), `${newUe.size} + 公共 1`, `-${frags.length} 伪屏`]),
      row(['总行数', String(beforeL), String(afterL), `${Math.floor((afterL - beforeL) * 100 / Math.max(beforeL, 1))}%`]),
      row(['总字节', `${Math.floor(beforeB / 1024)} KB`, `${Math.floor(afterB / 1024)} KB`, `${Math.floor((afterB - beforeB) * 100 / Math.max(beforeB, 1))}%`]),
      row(['全文档 / 别名文档', `${screens.length} / 0`, `${newUe.size - st.get('alias_docs')} / ${st.get('alias_docs')}`, '']),
      '',
      '## 二、伪屏（0 元素组件切片）并入宿主',
      '',
      `共 ${frags.length} 份；ue 与澄清文件删除，ui 切片目录保留并登记 \`ue-fragments.json\`。`,
      '',
      '| 伪屏 | 宿主屏 | 判定 |',
      '| --- | --- | --- |',
    ]
    for (const f of frags) {
      const key = screenKey(f)
      const host = hostOf.get(key)
      report.push(row([
        `${f[0]}/${f[1]}`,
        host === undefined ? '（无，未并入）' : host[1],
        hostHow.get(key) ?? '—',
      ]))
    }
    report.push(
      '',
      '## 三、同构屏改别名',
      '',
      `判定：manifest 元素集合一致 **且** 效果图逐字节一致。共 ${aliasGroups.length} 组，${aliasOf.size} 份改为别名。`
        + '元素集合一致但效果图不同（如蓝牙设置/WiFi设置/恢复出厂）属于不同界面，保留全文。',
      '',
      '| 主屏（保留全文） | 别名屏 |',
      '| --- | --- |',
    )
    for (const group of aliasGroups) {
      const canonical = group[0]
      if (canonical === undefined) continue
      report.push(row([
        `${canonical[0]}/${canonical[1]}`,
        group.slice(1).map(member => `${member[0]}/${member[1]}`).join('、'),
      ]))
    }
    report.push('', `别名文档保留本屏特有行：用户操作 ${st.get('alias_四、_kept')} 行、界面跳转 ${st.get('alias_六、_kept')} 行。`)
    report.push('', '## 四、逐项删改计数', '', '| 项 | 数量 |', '| --- | --- |')
    const items: Array<[string, string | number]> = [
      ['ASCII 布局图删除', st.get('ascii_dropped')],
      ['§七 溯源删除', st.get('s7_dropped')],
      ['状态栏公共件折叠（元素行）', st.get('status_rows_folded')],
      ['§三「常驻」行删除', st.get('cond_resident_dropped')],
      ['§三 状态栏图标行删除', st.get('cond_status_dropped')],
      ['§四 状态栏事件行删除', st.get('evt_status_dropped')],
      ['§八.1 并入 §二（补充了新信息）', st.get('s81_merged')],
      ['§八.1 与 §二 重复（直接去掉）', st.get('s81_dup')],
      ['§八.1 状态栏行（由公共件承载）', st.get('s81_status_skipped')],
      ['§八.1 在 §二 找不到元素（单列一组）', st.get('s81_orphan')],
      ['形态/场景/说明 重复条目去重', st.get('bullet_dup_dropped')],
      ['§八.4 → §六 设计稿未覆盖', st.get('s84_kept')],
      ['「本帧为默认态」类短语删除', st.get('noise_removed')],
      ['待澄清→〔澄清 C·已答〕', st.get('tbd_answered')],
      ['待澄清→〔澄清 C·开放〕', st.get('tbd_open')],
      ['待澄清→〔见澄清〕（无元素级条目可挂）', st.get('tbd_generic')],
      ['原文已断的 ue 互链按屏名改正', fixedLinks.length],
      ['元素 id 引用（e0NN）改写为元素名', st.get('eid_resolved')],
      ['「待确认」迁入各屏澄清（新增 open 条目）', todoStat.get('added')],
      ['「待确认」状态栏同问 → 公共澄清（原条数 → 去重后）',
        `${[...statusTodo.values()].reduce((total, list) => total + list.length, 0)} → ${statusTodo.size}`],
      ['「待确认」澄清已有同文（跳过）', todoStat.get('skipped_dup')],
    ]
    for (const [label, value] of items) report.push(row([label, String(value)]))
    report.push(
      '',
      '## 五、自检（保证不丢事实）',
      '',
      '| 检查 | 结果 |',
      '| --- | --- |',
      row(['manifest 每个元素名都在新 §二 出现（别名屏随主屏）',
        selfList('element_missing').length === 0 ? '通过' : `缺 ${selfList('element_missing').length} 屏`]),
      row(['原文已有的〔设计注：…〕全部保留',
        selfList('note_lost').length === 0 ? '通过' : `丢 ${selfList('note_lost').length} 条`]),
      row(['无「动态（…）」仅标签单元格',
        selfList('label_only').length === 0 ? '通过' : `${selfList('label_only').length} 处`]),
      row(['相对链接目标存在',
        selfList('link_broken').length === 0 ? '通过' : `${selfList('link_broken').length} 处断`]),
      row(['无链接指向被删伪屏 ue',
        selfList('link_to_fragment').length === 0 ? '通过' : `${selfList('link_to_fragment').length} 处`]),
      row(['无悬空元素 id 引用',
        selfList('eid_dangling').length === 0 ? '通过' : `${selfList('eid_dangling').length} 处`]),
      row(['正文无「待澄清/待确认」残留（设计注原文除外）',
        selfList('tbd_residue').length === 0 ? '通过' : `${selfList('tbd_residue').length} 处`]),
      row(['LVGL 页表（impl-pages）引用的设计屏', `别名 ${implAlias.length} 个 / 伪屏 ${implFrag.length} 个`]),
    )
    for (const [key, values] of selfcheck) {
      if (values.length > 0) {
        report.push(
          '',
          `### ${key}`,
          '',
          ...values.slice(0, 40).map(item => `- ${item}`),
          ...(values.length > 40 ? [`- …共 ${values.length} 条`] : []),
        )
      }
    }
    if (implAlias.length > 0) {
      report.push(
        '',
        '### LVGL 页表引用的别名屏',
        '',
        `- ${implAlias.join('、')}`,
        '- 处理：LVGL 还原技能 `ue_state_audit.py` 需跟随「同构主屏」链接读取主屏的操作/跳转（技能改造步骤一并修改）。',
      )
    }
    if (fixedLinks.length > 0) {
      report.push('', '### 原文已断、本次改正的互链', '', ...fixedLinks.map(item => `- ${item}`))
    }
    report.push(
      '',
      '## 六、落盘后需同步的技能 / 产物（不在本脚本内）',
      '',
      '- 总览.md / 澄清清单.md / README.md：去掉伪屏行，别名屏标注「同构→主屏」（build-index 步重建）。',
      '- 门禁：`mg_uiue_complete.py` 存在性检查豁免 `ue-fragments.json` 登记的 ui 切片目录、跳过 `ue/_公共/`；'
        + '`ue_wave_accept.py` 改为新五节 + 别名文档口径（元素行按名称覆盖校验，不再数 `UE_P…_e…` 行）。',
      '- 下游：LVGL 还原技能 `ue_state_audit.py` 节名去掉序号匹配（「六、界面跳转」→「界面跳转」）并跟随别名主屏。',
      '- 模板 / 契约 / steps/07：按新结构改写（含去除 steps/07 重复 3 遍的策略段）。',
      '',
      '## 七、预览',
      '',
      `- 预览树：\`${outArg}/preview/ue/\`、\`${outArg}/preview/澄清/\`（只含有变动的澄清文件）`,
      `- 公共状态栏：\`${outArg}/preview/ue/${COMMON_DOC}\`、\`${outArg}/preview/澄清/${COMMON_CLARIFY}\``,
      `- 机读计划：\`${outArg}/ue-slim-plan.json\``,
    )
    mkdirSync(outDir, { recursive: true })
    const reportName = apply ? 'ue-slim-apply-report.md' : 'ue-slim-dryrun-report.md'
    const reportPath = path.join(outDir, reportName)
    writeFileText(reportPath, `${report.join('\n')}\n`, '\n')
    const summary = {
      mode: plan.mode,
      screens: texts.size,
      fragments: frags.length,
      aliases: aliasOf.size,
      lines: [beforeL, afterL],
      kb: [Math.floor(beforeB / 1024), Math.floor(afterB / 1024)],
      clarify_added: todoStat.get('added'),
      selfcheck_bad: scBad,
      report: displayJoin(outArg, reportName),
    }
    return { exitCode: scBad > 0 ? 1 : 0, output: pyJsonCompact(summary), data: summary }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { exitCode: 1, output: message }
  }
}
