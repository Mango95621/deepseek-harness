/**
 * UIUE business mount audit: map UI elements to widgets, subjects, business
 * entries, IPC interfaces, and publishing processes; sync the signal binding table.
 * Converted from `uiue_mount_audit.py`.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/arch-if/uiue-mount-audit
 */

import { spawnSync } from 'node:child_process'
import {
  appendFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
  type Dirent,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Action verbs identifying interactive elements. */
const ACTION_WORDS = ['点击', '单击', '点按', '滑动', '拖动', '长按', '左右滑', '上下滑']

/** Descriptive prefixes excluded unless they mention click actions. */
const NON_DYNAMIC_PREFIX = ['示意/背景元素', '静态装饰', '静态标题', '静态文案']

/** System time source detector. */
const SYSTEM_SOURCE = /\b(time|localtime|localtime_r|gettimeofday|clock_gettime|lv_tick_get)\s*\(/

/** Touch binding calls. */
const TOUCH_BIND = new Set([
  'lv_obj_add_event_cb', 'lv_obj_add_subject_set_int_event', 'lv_obj_add_subject_toggle_event',
  'lv_obj_add_subject_increment_event',
])

/** View/value binding calls. */
const VIEW_BIND = new Set([
  'lv_obj_bind_flag_if_eq', 'lv_obj_bind_flag_if_not_eq', 'lv_label_bind_text', 'lv_slider_bind_value',
  'lv_bar_bind_value', 'lv_obj_bind_style', 'lv_subject_add_observer_obj', 'lv_obj_bind_state_if_eq',
  'lv_obj_bind_state_if_not_eq', 'lv_image_bind_src', 'lv_arc_bind_value',
])

/** Shared component generated files. */
const SHARED_COMPONENTS = [
  'title_bar_gen.c', 'dock_bar_gen.c', 'home_panel_gen.c', 'pull_panel_gen.c', 'vol_popup_gen.c',
  'disclaimer_gen.c',
]

/** Signal binding specification fields required on bound down rows. */
const SPEC_FIELDS = ['source', 'decode', 'value_map', 'acquire']

/** Signal binding schema identifier. */
const BINDING_SCHEMA = 'uiue-signal-binding/v1'

/** Signal binding note text. */
const BINDING_NOTE = 'UIUE 信号绑定表（唯一权威，取代 uiue-trigger-map.json）。每行一条链：下行 down = 信号源 source → 解析 decode → '
  + '值域变换 value_map → 发布方采集 acquire → IPC 接口 → 桥接 API bridge_api → 界面入口 ui_entry → subject → 控件；'
  + '上行 up = 界面动作 ui_action → 命令 command → 业务处理 handler → 下行协议 downlink → 回读 readback。'
  + '顶层字段由人或 arch-if worker 填写并裁定；code 字段由 uiue_mount_audit.py --sync-binding 从代码重算（勿手改）。'
  + 'status：bound 已定 / open SRS 无判据（UF）/ todo 待补（含 vibe-coding 新增入口）/ waive 豁免（须 reason + decided_by）。'
  + '契约：project/specs/sw-arch/mpu/sw-uiue-mount-contract.md。'

/** A JSON object record. */
type JsonRecord = Record<string, unknown>

/** Whether an unknown value is a JSON object record. */
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Message text from an unknown thrown value. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Python-style `str` conversion. */
function pyStr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  return String(value)
}

/** Lexicographic string comparison. */
function compareStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/** Escape a literal string for use inside a regular expression. */
function regexEscape(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Return all regex matches (cloning into a global regex). */
function findAll(pattern: RegExp, text: string): RegExpExecArray[] {
  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`
  return [...text.matchAll(new RegExp(pattern.source, flags))]
}

/** Format the current local time as `YYYY-MM-DD HH:mm:ss`. */
function nowStr(): string {
  const now = new Date()
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} `
    + `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`
}

/** Whether a path is an existing regular file. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (_error) {
    // Missing or inaccessible paths are not files.
    return false
  }
}

/** Whether a path is an existing directory. */
function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch (_error) {
    // Missing or inaccessible paths are not directories.
    return false
  }
}

/** Read UTF-8 text with replacement decoding. */
function readText(path: string): string {
  return readFileSync(path, 'utf8')
}

/* ---------------------------------------------------------------- UE side */

/** One dynamic/interactive UE element row. */
interface UeRow {
  ue_id: string
  domain: string
  screen: string
  screen_doc: string
  name: string
  type: string
  x: number
  y: number
  w: number
  h: number
  slice: string
  desc: string
  kind: string
}

// oxlint-disable-next-line @stylistic/max-len
const UE_ROW = /^\|\s*`(UE_P(\d\d)_(\d\d)_e\d+)`\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*\((-?\d+),\s*(-?\d+)\)\s*\|\s*(\d+)x(\d+)\s*\|\s*([^|]*?)\s*\|\s*(.*?)\s*\|\s*$/

/** Load UE dynamic and interactive element rows. */
function loadUe(ueRoot: string): UeRow[] {
  const rows: UeRow[] = []
  if (!isDir(ueRoot)) throw new Error(`UE root missing: ${ueRoot}`)
  const domains = readdirSync(ueRoot).sort(compareStr)
  for (const dom of domains) {
    const ddir = join(ueRoot, dom)
    if (!isDir(ddir)) continue
    for (const file of readdirSync(ddir).sort(compareStr)) {
      if (!file.endsWith('.md')) continue
      for (const line of readFileSync(join(ddir, file), 'utf8').split(/\r?\n/)) {
        const match = UE_ROW.exec(line.replace(/\r$/, ''))
        if (!match) continue
        const desc = match[11] ?? ''
        const dyn = desc.startsWith('动态')
        let act = ACTION_WORDS.some(word => desc.includes(word))
        if (NON_DYNAMIC_PREFIX.some(prefix => desc.startsWith(prefix))
          && !['点击', '点按', '单击'].some(word => desc.includes(word))) {
          act = false
        }
        if (!(dyn || act)) continue
        if (desc.includes('不可点击') || desc.includes('无交互')) {
          act = false
          if (!dyn) continue
        }
        const kind = act ? 'action' : ((desc.includes('数值') || desc.includes('刷新')) ? 'value' : 'state')
        rows.push({
          ue_id: match[1] ?? '',
          domain: dom.replaceAll('qa_', ''),
          screen: `${match[2] ?? ''}_${match[3] ?? ''}`,
          screen_doc: file.slice(0, -3),
          name: (match[4] ?? '').trim(),
          type: (match[5] ?? '').trim(),
          x: Number.parseInt(match[6] ?? '0', 10),
          y: Number.parseInt(match[7] ?? '0', 10),
          w: Number.parseInt(match[8] ?? '0', 10),
          h: Number.parseInt(match[9] ?? '0', 10),
          slice: (match[10] ?? '').trim(),
          desc,
          kind,
        })
      }
    }
  }
  return rows
}

/* ---------------------------------------------------------------- generated pages */

interface GenObj {
  name: string
  cls: string
  parent: string
  x: number
  y: number
  w: number | null
  h: number | null
  src: string | null
  text: string | null
  tag: string | null
  touch: string[]
  view: string[]
  file: string
  ax: number
  ay: number
}

const CREATE = /lv_obj_t\s*\*\s*(\w+)\s*=\s*(lv_\w+?)_create\((\w+)\)\s*;/

/** Parse integer strings like Python `int`, defaulting to 0 on failure. */
function intValue(value: string | undefined): number {
  const text = (value ?? '').trim()
  if (!/^[+-]?\d+$/.test(text)) return 0
  return Number.parseInt(text, 10)
}

/** Determine the symbol bound by a generated call's arguments. */
function symOf(args: string): string {
  const rawFirst = args.split(',')[0] ?? ''
  const first = rawFirst.trim()
  let match = /&?(\w+)/.exec(first !== '' && first !== 'NULL' ? rawFirst : args)
  match = /&(\w+)/.exec(args) ?? /(\w+_cb)\b/.exec(args) ?? match
  return match ? (match[1] ?? '') : first
}

/** Parse one generated component C file into objects. */
function parseGen(path: string): GenObj[] {
  const text = readText(path)
  const objs = new Map<string, GenObj>()
  const order: string[] = []
  for (const match of findAll(CREATE, text)) {
    const name = match[1] ?? ''
    objs.set(name, {
      name,
      cls: match[2] ?? '',
      parent: match[3] ?? '',
      x: 0,
      y: 0,
      w: null,
      h: null,
      src: null,
      text: null,
      tag: null,
      touch: [],
      view: [],
      file: path,
      ax: 0,
      ay: 0,
    })
    order.push(name)
  }
  const call = /(lv_\w+)\(\s*(\w+)\s*,\s*([^;]*)\)\s*;/
  for (const match of findAll(call, text)) {
    const fn = match[1] ?? ''
    const objName = match[2] ?? ''
    const args = match[3] ?? ''
    const obj = objs.get(objName)
    if (!obj) continue
    const firstArg = (args.split(',')[0] ?? '').trim()
    if (fn === 'lv_obj_set_x') obj.x = intValue(firstArg)
    else if (fn === 'lv_obj_set_y') obj.y = intValue(firstArg)
    else if (fn === 'lv_obj_set_pos') {
      const parts = args.split(',').map(item => item.trim())
      obj.x = intValue(parts[0])
      obj.y = parts.length > 1 ? intValue(parts[1]) : 0
    } else if (fn === 'lv_obj_set_width') obj.w = intValue(firstArg)
    else if (fn === 'lv_obj_set_height') obj.h = intValue(firstArg)
    else if (fn === 'lv_obj_set_size') {
      const parts = args.split(',').map(item => item.trim())
      obj.w = intValue(parts[0])
      obj.h = parts.length > 1 ? intValue(parts[1]) : null
    } else if (fn === 'lv_image_set_src') obj.src = firstArg
    else if (fn === 'lv_label_set_text') obj.text = firstArg.replace(/^"+|"+$/g, '')
    else if (fn === 'lv_obj_set_user_data') {
      const tag = /"([^"]+)"/.exec(args)
      obj.tag = tag ? tag[1] ?? null : null
    } else if (TOUCH_BIND.has(fn)) obj.touch.push(`${fn}:${symOf(args)}`)
    else if (VIEW_BIND.has(fn)) obj.view.push(`${fn}:${symOf(args)}`)
  }
  for (const name of order) {
    const obj = objs.get(name)
    if (!obj) continue
    let ax = obj.x || 0
    let ay = obj.y || 0
    let parent = objs.get(obj.parent)
    let guard = 0
    while (parent && guard < 20) {
      ax += parent.x || 0
      ay += parent.y || 0
      parent = objs.get(parent.parent)
      guard += 1
    }
    obj.ax = ax
    obj.ay = ay
  }
  return order.map(name => objs.get(name)).filter((item): item is GenObj => item !== undefined)
}

/** Whether two rectangles overlap. */
function overlaps(obj: GenObj, x: number, y: number, w: number, h: number): boolean {
  if (obj.w === null || obj.h === null) return false
  return obj.ax < x + w && x < obj.ax + obj.w && obj.ay < y + h && y < obj.ay + obj.h
}

/* ---------------------------------------------------------------- code index */

/** Read source files under a directory into a path-to-text map. */
function readDir(
  root: string,
  exts: readonly string[] = ['.c', '.cpp', '.h'],
  skip: readonly string[] = [],
  maxSize = 1500000,
): Map<string, string> {
  const out = new Map<string, string>()
  const walk = (dir: string): void => {
    const normalized = dir.replaceAll('\\', '/')
    if (skip.some(marker => normalized.includes(marker))) return
    let entries: Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch (_error) {
      // Unreadable directories contribute no files.
      return
    }
    for (const entry of entries.sort((a, b) => compareStr(a.name, b.name))) {
      if (entry.isDirectory()) {
        walk(join(dir, entry.name))
        continue
      }
      if (!entry.isFile()) continue
      if (!exts.some(ext => entry.name.endsWith(ext))) continue
      const path = join(dir, entry.name)
      try {
        if (statSync(path).size > maxSize) continue
        out.set(path, readFileSync(path, 'utf8'))
      } catch (_error) {
        // Unreadable or vanished files are skipped.
        continue
      }
    }
  }
  walk(root)
  return out
}

const FUNC = /^(?:static\s+|extern\s+"C"\s+)?[\w\s*:<>,&]+?\b(\w+)\s*\([^;{]*\)\s*(?:const\s*)?\{/m
const COMMENT = /\/\*.*?\*\/|\/\/[^\n]*/s

/** Blank out comments while preserving newlines and positions. */
function blankComments(text: string): string {
  return text.replace(COMMENT, match => match.replace(/[^\n]/g, ' '))
}

/** Extract top-level function bodies as `(name, start, end)` triples. */
function functionsOf(text: string): [string, number, number][] {
  const out: [string, number, number][] = []
  const blanked = blankComments(text)
  for (const match of findAll(FUNC, blanked)) {
    const name = match[1] ?? ''
    if (['if', 'for', 'while', 'switch', 'return', 'sizeof'].includes(name)) continue
    const start = match.index
    let j = match.index + match[0].length - 1
    let depth = 0
    while (j < blanked.length) {
      const ch = blanked[j]
      if (ch === '{') depth += 1
      else if (ch === '}') {
        depth -= 1
        if (depth === 0) break
      }
      j += 1
    }
    out.push([name, start, j])
  }
  return out
}

/** Find the innermost enclosing function name at a position. */
function enclosing(funcs: [string, number, number][], position: number): string | null {
  let best: [string, number, number] | null = null
  for (const func of funcs) {
    if (func[1] <= position && position <= func[2] && (best === null || func[1] > best[1])) best = func
  }
  return best ? best[0] : null
}

/* ---------------------------------------------------------------- audit */

interface Sink {
  sink: string
  file: string
  ui_calls: string[]
  writes_subject: boolean
  forwards: string[]
  reaches_ui?: boolean
}

interface ChainInfo {
  glue_files: string[]
  interfaces: string[]
  publishers: string[]
}

interface AuditResult extends UeRow {
  page_files: string[]
  l1?: string
  widget?: {
    file: string
    obj: string
    touch: string[]
    view: string[]
    press: string[][]
    ctrl_ref: boolean
  }
  subjects?: string[]
  writers?: Record<string, Record<string, string>>
  entries?: string[]
  l2?: string
  chain?: Record<string, ChainInfo>
}

interface AuditIndex {
  uiue_funcs: Set<string>
  entries: Set<string>
  sink_names: Set<string>
  cmd_value: Map<string, number>
  emitted_numbers: Set<number>
  sink_entries: Map<string, string[]>
  sink_reaches: Map<string, boolean>
  entry_ifaces: Map<string, Set<string>>
  sink_ifaces: Map<string, Set<string>>
  publishers: Map<string, Set<string>>
  entry_subjects: Map<string, string[]>
  reach: Set<string>
  ctrl_text: string
  glue: Record<string, string>
  proc_subs: Set<string>
  proc_pubs: Set<string>
}

interface AuditOutput {
  results: AuditResult[]
  entries: Set<string>
  sinks: Sink[]
  index: AuditIndex
}

/** Run the mount audit over the product HMI tree. */
function audit(cfg: { hmi_dir: string; ue_root: string }): AuditOutput {
  const hmi = cfg.hmi_dir
  const app = dirname(hmi)
  const ue = loadUe(cfg.ue_root)

  const genRoot = join(hmi, 'Uiue', 'ui', 'components')
  const genFiles = new Map<string, string>()
  if (isDir(genRoot)) {
    const walk = (dir: string): void => {
      let entries: Dirent[]
      try {
        entries = readdirSync(dir, { withFileTypes: true })
      } catch (_error) {
        // Unreadable component directories contribute no generated files.
        return
      }
      for (const entry of entries.sort((a, b) => compareStr(a.name, b.name))) {
        if (entry.isDirectory()) walk(join(dir, entry.name))
        else if (entry.isFile() && entry.name.endsWith('_gen.c')) genFiles.set(entry.name, join(dir, entry.name))
      }
    }
    walk(genRoot)
  }
  const genCache = new Map<string, GenObj[]>()
  const gen = (fname: string): GenObj[] => {
    if (!genCache.has(fname)) {
      genCache.set(fname, genFiles.has(fname) ? parseGen(genFiles.get(fname) ?? '') : [])
    }
    return genCache.get(fname) ?? []
  }

  const uiueSrc = readDir(join(hmi, 'Uiue', 'src'))
  const ctrlText = [...uiueSrc.values()].join('\n')
  const glue = readDir(hmi, ['.c', '.cpp', '.h'], ['/Uiue', '/GTest'])
  const procs = new Map<string, Map<string, string>>()
  if (!isDir(app)) throw new Error(`HMI parent directory missing: ${app}`)
  for (const name of readdirSync(app).sort(compareStr)) {
    const path = join(app, name)
    if (isDir(path) && name !== 'HMI') {
      procs.set(name, readDir(path, ['.c', '.cpp', '.h'], ['/GTest', '/lib', '/include/boost']))
    }
  }

  const uiueFuncs = new Map<string, [string, number, number][]>()
  for (const [path, text] of uiueSrc) {
    for (const func of functionsOf(text)) {
      const list = uiueFuncs.get(func[0]) ?? []
      list.push([path, func[1], func[2]])
      uiueFuncs.set(func[0], list)
    }
  }
  const glueAll = [...glue.values()].join('\n')
  const entries = new Set<string>()
  for (const name of uiueFuncs.keys()) {
    if (new RegExp(`\\b${regexEscape(name)}\\s*\\(`).test(glueAll)) entries.add(name)
  }
  const callees = new Map<string, Set<string>>()
  const ident = /\b([A-Za-z_]\w*)\s*\(/
  for (const [name, defs] of uiueFuncs) {
    const called = new Set<string>()
    for (const [path, start, end] of defs) {
      for (const match of findAll(ident, (uiueSrc.get(path) ?? '').slice(start, end))) {
        const callee = match[1] ?? ''
        if (uiueFuncs.has(callee) && callee !== name) called.add(callee)
      }
    }
    callees.set(name, called)
  }
  const observers = new Map<string, Set<string>>()
  for (const text of uiueSrc.values()) {
    for (const match of findAll(/lv_subject_add_observer(?:_obj|_with_target)?\(\s*&(\w+)\s*,\s*(\w+)/, text)) {
      const subject = match[1] ?? ''
      const set = observers.get(subject) ?? new Set<string>()
      set.add(match[2] ?? '')
      observers.set(subject, set)
    }
  }
  const writes = new Map<string, Set<string>>()
  for (const [name, defs] of uiueFuncs) {
    for (const [path, start, end] of defs) {
      const body = (uiueSrc.get(path) ?? '').slice(start, end)
      if (/lv_subject_(set_|copy_string|snprintf)|set_if_changed/.test(body)) {
        const set = writes.get(name) ?? new Set<string>()
        for (const match of findAll(/&(\w+)/, body)) set.add(match[1] ?? '')
        writes.set(name, set)
      }
    }
  }
  const reach = new Set<string>(entries)
  const todo = [...entries]
  while (todo.length > 0) {
    const name = todo.pop() ?? ''
    const nxt = new Set(callees.get(name) ?? [])
    for (const subject of writes.get(name) ?? []) {
      for (const observer of observers.get(subject) ?? []) {
        if (uiueFuncs.has(observer)) nxt.add(observer)
      }
    }
    for (const callee of nxt) {
      if (!reach.has(callee)) {
        reach.add(callee)
        todo.push(callee)
      }
    }
  }

  const writers = new Map<string, Map<string, string>>()
  const addr = /&(\w+)/
  const readOnly = /(bind|observer|_get_|subject_get|add_subject_|lv_subject_init|register_subject)/
  const rankCls: Record<string, number> = { business: 4, system: 3, ui: 2, sim: 1 }
  for (const text of uiueSrc.values()) {
    const funcs = functionsOf(text)
    const simSpans: [number, number][] = findAll(/#ifdef\s+UI_SIM_HOOKS/, text)
      .map(match => [match.index, text.indexOf('#endif', match.index)] as [number, number])
    for (const [name, start, end] of funcs) {
      const body = text.slice(start, end)
      if (!body.includes('lv_subject_set_') && !body.includes('lv_subject_copy_string')
        && !body.includes('set_if_changed') && !body.includes('lv_subject_snprintf')) {
        continue
      }
      for (const match of findAll(addr, body)) {
        const subj = match[1] ?? ''
        const parenPos = match.index > 0 ? body.lastIndexOf('(', match.index - 1) : -1
        const head = body.slice(Math.max(0, parenPos - 48), match.index)
        let callName = ''
        if (body.slice(0, match.index).includes('(')) {
          const p = body.lastIndexOf('(', match.index - 1)
          if (p >= 0) {
            const callMatch = /(\w+)\s*\($/.exec(body.slice(0, p + 1))
            callName = callMatch ? callMatch[1] ?? '' : ''
          }
        }
        if (callName && readOnly.test(callName)) continue
        const lastHeadLine = head.split('\n').pop() ?? ''
        if (readOnly.test(lastHeadLine)) continue
        const inSim = simSpans.some(([a, b]) => a <= start + match.index && start + match.index <= b)
        const cls = inSim ? 'sim' : (reach.has(name) ? 'business' : (SYSTEM_SOURCE.test(body) ? 'system' : 'ui'))
        const subjWriters = writers.get(subj) ?? new Map<string, string>()
        const prev = subjWriters.get(name)
        if (prev === undefined || (rankCls[cls] ?? 0) > (rankCls[prev] ?? 0)) {
          subjWriters.set(name, cls)
          writers.set(subj, subjWriters)
        }
      }
    }
  }

  const subsByFile = new Map<string, string[]>()
  for (const [path, text] of glue) {
    subsByFile.set(path, sortedUnique(findAll(/Subscribe<\s*([\w:]+)\s*>/, text).map(match => match[1] ?? '')))
  }
  const pubIndex = new Map<string, Set<string>>()
  for (const [pname, files] of procs) {
    for (const text of files.values()) {
      for (const match of findAll(/GetPublisherRef<\s*([\w:]+)\s*>/, text)) {
        const simple = (match[1] ?? '').split('::').pop() ?? ''
        const set = pubIndex.get(simple) ?? new Set<string>()
        set.add(pname)
        pubIndex.set(simple, set)
      }
    }
  }

  const entryChain = (fn: string): ChainInfo => {
    const re = new RegExp(`\\b${regexEscape(fn)}\\s*\\(`)
    const files = [...glue.entries()].filter(([, text]) => re.test(text)).map(([path]) => path)
    const ifaces = sortedUnique(files.flatMap(path => subsByFile.get(path) ?? []))
    const publishers = sortedUnique(ifaces.flatMap(iface => [...(pubIndex.get(iface.split('::').pop() ?? '') ?? [])]))
    return {
      glue_files: files.map(path => relative(app, path)).sort(compareStr),
      interfaces: ifaces,
      publishers,
    }
  }

  const sinks: Sink[] = []
  for (const [path, text] of glue) {
    if (!path.endsWith('.cpp')) continue
    for (const [name, start, end] of functionsOf(text)) {
      if (!(name.startsWith('biz_') || name.startsWith('Biz'))) continue
      const body = blankComments(text).slice(start, end)
      const calls = new Set(findAll(ident, body).map(match => match[1] ?? ''))
      const uiCalls = [...calls].filter(call => uiueFuncs.has(call)).sort(compareStr)
      const writesSubject = /lv_subject_(set_|copy_string)/.test(body)
      const forwards = [...calls].filter(call => (call.startsWith('Biz') || call.startsWith('biz_')) && call !== name)
        .sort(compareStr)
      sinks.push({
        sink: name,
        file: relative(app, path),
        ui_calls: uiCalls,
        writes_subject: writesSubject,
        forwards,
      })
    }
  }
  const sinkNames = new Set(sinks.map(sink => sink.sink))
  const reachesUi = (name: string, seen: Set<string>): boolean => {
    if (seen.has(name)) return false
    seen.add(name)
    for (const sink of sinks) {
      if (sink.sink !== name) continue
      if (sink.ui_calls.length > 0 || sink.writes_subject) return true
      for (const forward of sink.forwards) {
        if (sinkNames.has(forward) && reachesUi(forward, seen)) return true
      }
    }
    return false
  }
  for (const sink of sinks) sink.reaches_ui = reachesUi(sink.sink, new Set())

  const literals = new Set(findAll(/"([^"\\%\n]{4,})"/, ctrlText).map(match => match[1] ?? ''))
  const ctrlMentionsText = (label: string | null): boolean => {
    if (!label) return false
    for (const literal of literals) {
      if (literal.length >= 4 && label.includes(literal)) return true
    }
    return false
  }

  const results: AuditResult[] = []
  for (const row of ue) {
    const pageFiles = [`pg_p${row.screen}_gen.c`, `dlg_p${row.screen}_gen.c`].filter(name => genFiles.has(name))
    const sym = row.slice.endsWith('.png') ? row.slice.slice(0, -4) : null
    const text = row.name.startsWith('qt_') ? row.name.slice(3) : row.name
    let match: GenObj | null = null
    let where: string | null = null
    const search: [string, string][] = [
      ...pageFiles.map(name => [name, 'page'] as [string, string]),
      ...SHARED_COMPONENTS.filter(name => genFiles.has(name)).map(name => [name, 'shared'] as [string, string]),
    ]
    for (const [fname, scope] of search) {
      const objs = gen(fname)
      let cand = sym ? objs.filter(obj => obj.src === sym) : []
      if (cand.length === 0 && row.type === 'TEXT') {
        cand = objs.filter(obj => Boolean(obj.text && text && obj.text.includes(text)))
      }
      if (cand.length === 0 && scope === 'page') {
        cand = objs.filter(obj => Math.abs(obj.ax - row.x) <= 2 && Math.abs(obj.ay - row.y) <= 2
          && obj.cls !== 'lv_obj')
      }
      if (cand.length > 0) {
        cand.sort((a, b) =>
          (Math.abs(a.ax - row.x) + Math.abs(a.ay - row.y))
          - (Math.abs(b.ax - row.x) + Math.abs(b.ay - row.y)))
        match = cand[0] ?? null
        where = fname
        break
      }
    }
    const res: AuditResult = { ...row, page_files: pageFiles }
    if (pageFiles.length === 0) {
      res.l1 = 'variant'
    } else if (match === null && pageFiles.every(name => name.startsWith('dlg_'))) {
      res.l1 = 'variant'
    } else if (match === null) {
      res.l1 = 'missing'
    } else {
      const objs = gen(where ?? '')
      const press = objs.filter(obj => obj.touch.length > 0 && obj !== match
        && overlaps(obj, match.ax, match.ay, row.w, row.h))
      const ctrlRef = Boolean(
        (sym && new RegExp(`\\b${regexEscape(sym)}\\b`).test(ctrlText))
        || (match.tag && ctrlText.includes(`"${match.tag}"`))
        || ctrlMentionsText(match.text),
      )
      res.widget = {
        file: where ?? '',
        obj: match.name,
        touch: match.touch,
        view: match.view,
        press: press.map(item => item.touch),
        ctrl_ref: ctrlRef,
      }
      if (row.kind === 'action') {
        const ok = Boolean(match.touch.length > 0 || press.length > 0)
        res.l1 = ok ? 'bound' : (ctrlRef ? 'ctrl' : 'unbound')
      } else {
        const ok = Boolean(match.view.length > 0 || match.touch.length > 0)
        res.l1 = ok ? 'bound' : (ctrlRef ? 'ctrl' : 'static')
      }
      const bindings = [...match.view, ...match.touch, ...press.flatMap(item => item.touch)]
      const subjects = sortedUnique(bindings.filter(item => item.includes(':'))
        .map(item => item.slice(item.indexOf(':') + 1)))
      res.subjects = subjects
      const wsum: Record<string, Record<string, string>> = {}
      for (const subject of subjects) {
        const map = writers.get(subject)
        if (map) wsum[subject] = Object.fromEntries(map)
      }
      res.writers = wsum
      const bizFns = sortedUnique(subjects.flatMap(subject =>
        [...(writers.get(subject) ?? new Map<string, string>())]
          .filter(([, cls]) => cls === 'business').map(([fn]) => fn)))
      res.entries = bizFns
      const sysFns = subjects.flatMap(subject =>
        [...(writers.get(subject) ?? new Map<string, string>())]
          .filter(([, cls]) => cls === 'system').map(([fn]) => fn))
      res.l2 = bizFns.length > 0
        ? 'business'
        : (sysFns.length > 0
          ? 'system'
          : (subjects.some(subject => writers.has(subject))
            ? 'ui-only'
            : (subjects.length > 0 ? 'no-writer' : '-')))
      const chains: Record<string, ChainInfo> = {}
      for (const fn of bizFns) {
        if (entries.has(fn)) chains[fn] = entryChain(fn)
      }
      res.chain = chains
    }
    results.push(res)
  }

  const ifaceOfMethod = new Map<string, string>()
  const procGlue: [string, Map<string, string>][] = [
    ...[...procs.entries()],
    ['HMI', glue],
  ]
  for (const [, files] of procGlue) {
    for (const [path, text] of files) {
      if (!path.endsWith('.h')) continue
      for (const block of findAll(/INTERFACE_BEGIN\(\s*(\w+)[^)]*\)(.*?)INTERFACE_END/s, text)) {
        for (const method of findAll(/METHOD_V1\(\s*\w+\s*,\s*(\w+)/, block[2] ?? '')) {
          const methodName = method[1] ?? ''
          if (!ifaceOfMethod.has(methodName)) ifaceOfMethod.set(methodName, block[1] ?? '')
        }
      }
    }
  }
  const glueFuncs = new Map<string, string[]>()
  for (const text of glue.values()) {
    const blanked = blankComments(text)
    for (const [name, start, end] of functionsOf(text)) {
      const list = glueFuncs.get(name) ?? []
      list.push(blanked.slice(start, end))
      glueFuncs.set(name, list)
    }
  }
  const glueCallees = new Map<string, Set<string>>()
  for (const [name, bodies] of glueFuncs) {
    const set = new Set<string>()
    for (const body of bodies) {
      for (const match of findAll(ident, body)) {
        const callee = match[1] ?? ''
        if ((glueFuncs.has(callee) || uiueFuncs.has(callee)) && callee !== name) set.add(callee)
      }
    }
    glueCallees.set(name, set)
  }
  const fanin = new Map<string, number>()
  for (const calleesSet of glueCallees.values()) {
    for (const callee of calleesSet) fanin.set(callee, (fanin.get(callee) ?? 0) + 1)
  }
  const glueReach = (start: string, depth = 8): Set<string> => {
    const seen = new Set<string>([start])
    let frontier = [start]
    for (let step = 0; step < depth; step += 1) {
      const nxt: string[] = []
      for (const name of frontier) {
        if (name !== start && (fanin.get(name) ?? 0) > 6 && !sinkNames.has(name)) continue
        for (const callee of glueCallees.get(name) ?? []) {
          if (!seen.has(callee)) {
            seen.add(callee)
            nxt.push(callee)
          }
        }
      }
      frontier = nxt
    }
    return seen
  }
  const sinkByName = new Map<string, Sink[]>()
  for (const sink of sinks) {
    const list = sinkByName.get(sink.sink) ?? []
    list.push(sink)
    sinkByName.set(sink.sink, list)
  }
  const sinkUi = (name: string, seen: Set<string>): Set<string> => {
    if (seen.has(name)) return new Set()
    seen.add(name)
    const out = new Set<string>()
    for (const sink of sinkByName.get(name) ?? []) {
      for (const entry of sink.ui_calls) out.add(entry)
      for (const forward of sink.forwards) {
        for (const entry of sinkUi(forward, seen)) out.add(entry)
      }
    }
    return out
  }
  const sinkEntries = new Map<string, string[]>()
  for (const name of sinkByName.keys()) sinkEntries.set(name, [...sinkUi(name, new Set())].sort(compareStr))
  const sinkReaches = new Map<string, boolean>()
  for (const sink of sinks) sinkReaches.set(sink.sink, sink.reaches_ui === true)
  const entryIfaces = new Map<string, Set<string>>()
  const sinkIfaces = new Map<string, Set<string>>()
  const addIface = (map: Map<string, Set<string>>, key: string, iface: string): void => {
    const set = map.get(key) ?? new Set<string>()
    set.add(iface)
    map.set(key, set)
  }
  for (const [method, iface] of ifaceOfMethod) {
    if (!glueFuncs.has(method)) continue
    for (const name of glueReach(method)) {
      if (uiueFuncs.has(name)) addIface(entryIfaces, name, iface)
      if (sinkNames.has(name)) {
        addIface(sinkIfaces, name, iface)
        for (const entry of sinkEntries.get(name) ?? []) addIface(entryIfaces, entry, iface)
      }
    }
  }
  const publishers = new Map<string, Set<string>>()
  for (const [pname, files] of procs) {
    for (const text of files.values()) {
      const funcs = functionsOf(text)
      for (const match of findAll(/GetPublisherRef<\s*([\w:]+)\s*>\s*\(\s*\)\s*\.\s*(\w+)/, text)) {
        const fn = enclosing(funcs, match.index) ?? '?'
        const simple = (match[1] ?? '').split('::').pop() ?? ''
        const set = publishers.get(simple) ?? new Set<string>()
        set.add(`${pname}:${fn}`)
        publishers.set(simple, set)
      }
    }
  }
  const entrySubjects = new Map<string, string[]>()
  for (const name of uiueFuncs.keys()) {
    const owners = [name, ...[...(callees.get(name) ?? [])].sort(compareStr)]
    const set = new Set<string>()
    for (const fn of owners) {
      for (const subject of writes.get(fn) ?? []) {
        if (writers.has(subject)) set.add(subject)
      }
    }
    entrySubjects.set(name, [...set].sort(compareStr))
  }
  const cmdValue = new Map<string, number>()
  const headerSources = [...glue.entries(), ...uiueSrc.entries()]
    .filter(([path]) => path.endsWith('.h'))
    .map(([, text]) => text)
  for (const text of headerSources) {
    for (const block of findAll(/enum\s*\w*\s*\{([^}]*HMI_CMD_[^}]*)\}/, blankComments(text))) {
      let value = -1
      for (const item of (block[1] ?? '').split(',')) {
        const match = /^\s*(HMI_CMD_\w+)\s*(?:=\s*(\d+))?/.exec(item)
        if (!match) continue
        value = match[2] !== undefined ? Number.parseInt(match[2], 10) : value + 1
        const name = match[1] ?? ''
        if (!cmdValue.has(name)) cmdValue.set(name, value)
      }
    }
  }
  const emittedNumbers = new Set(
    findAll(/\(\s*hmi_cmd_t\s*\)\s*(\d+)/, ctrlText).map(match => Number.parseInt(match[1] ?? '0', 10)),
  )
  const procSubs = new Set<string>()
  const procPubs = new Set<string>()
  for (const files of procs.values()) {
    for (const text of files.values()) {
      for (const match of findAll(/Subscribe<\s*([\w:]+)\s*>/, text)) {
        procSubs.add((match[1] ?? '').split('::').pop() ?? '')
      }
      for (const match of findAll(/GetPublisherRef<\s*([\w:]+)\s*>/, text)) {
        procPubs.add((match[1] ?? '').split('::').pop() ?? '')
      }
    }
  }
  const index: AuditIndex = {
    uiue_funcs: new Set(uiueFuncs.keys()),
    entries,
    sink_names: sinkNames,
    cmd_value: cmdValue,
    emitted_numbers: emittedNumbers,
    sink_entries: sinkEntries,
    sink_reaches: sinkReaches,
    entry_ifaces: entryIfaces,
    sink_ifaces: sinkIfaces,
    publishers,
    entry_subjects: entrySubjects,
    reach,
    ctrl_text: ctrlText,
    glue: Object.fromEntries(glue),
    proc_subs: procSubs,
    proc_pubs: procPubs,
  }
  return { results, entries, sinks, index }
}

/** Sort and deduplicate strings. */
function sortedUnique(values: string[]): string[] {
  return [...new Set(values)].sort(compareStr)
}

/* ---------------------------------------------------------------- aggregation */

/** One aggregated matrix row before rendering. */
interface MatrixRow {
  id: string
  domain: string
  element: string
  kind: string
  desc: string
  screens: string[]
  ue_ids: string[]
  l1: string
  l2: string[]
  entries: string[]
  interfaces: string[]
  publishers: string[]
  subjects: string[]
  widgets: string[]
  gap: string
  ruling?: JsonRecord
}

interface RowAcc {
  id: string
  domain: string
  element: string
  kind: string
  desc: string
  screens: string[]
  ue_ids: string[]
  l1: string
  l2: Set<string>
  entries: Set<string>
  interfaces: Set<string>
  publishers: Set<string>
  subjects: Set<string>
  widgets: Set<string>
}

/** Gap classification for one aggregated row. */
function gapOf(row: { l1: string; kind: string; l2: string[] }): string {
  if (row.l1 === 'missing') return 'L1-missing'
  if (row.l1 === 'unbound') return 'L1-unbound'
  if (row.l1 === 'static' && row.kind === 'value') return 'L1-static'
  if (row.l2.length > 0 && !row.l2.some(item => item === 'business' || item === 'system') && row.kind !== 'action') {
    return 'L2-ui-only'
  }
  return ''
}

/** Aggregate element instances into per-(domain, element) rows. */
function aggregate(results: AuditResult[]): MatrixRow[] {
  const rows = new Map<string, RowAcc>()
  const rank: Record<string, number> = { missing: 5, unbound: 4, static: 3, ctrl: 2, bound: 1, variant: 0 }
  for (const result of results) {
    const key = `${result.domain}\u0000${result.name}`
    let row = rows.get(key)
    if (!row) {
      row = {
        id: `MNT-${result.domain}-${result.name}`,
        domain: result.domain,
        element: result.name,
        kind: result.kind,
        desc: result.desc,
        screens: [],
        ue_ids: [],
        l1: 'variant',
        l2: new Set(),
        entries: new Set(),
        interfaces: new Set(),
        publishers: new Set(),
        subjects: new Set(),
        widgets: new Set(),
      }
      rows.set(key, row)
    }
    row.screens.push(result.screen)
    row.ue_ids.push(result.ue_id)
    if (result.kind === 'action') row.kind = 'action'
    const l1 = result.l1 ?? 'variant'
    if ((rank[l1] ?? 0) > (rank[row.l1] ?? 0)) {
      row.l1 = l1
      row.desc = result.desc
    }
    if (result.l2 && result.l2 !== '-') row.l2.add(result.l2)
    for (const entry of result.entries ?? []) row.entries.add(entry)
    for (const subject of result.subjects ?? []) row.subjects.add(subject)
    if (result.widget) row.widgets.add(`${basename(result.widget.file)}:${result.widget.obj}`)
    for (const chain of Object.values(result.chain ?? {})) {
      for (const iface of chain.interfaces) row.interfaces.add(iface)
      for (const publisher of chain.publishers) row.publishers.add(publisher)
    }
  }
  const out: MatrixRow[] = []
  for (const key of [...rows.keys()].sort(compareStr)) {
    const row = rows.get(key)
    if (!row) continue
    const l2 = [...row.l2].sort(compareStr)
    const entries = [...row.entries].sort(compareStr)
    const interfaces = [...row.interfaces].sort(compareStr)
    const publishers = [...row.publishers].sort(compareStr)
    const subjects = [...row.subjects].sort(compareStr)
    const widgets = [...row.widgets].sort(compareStr)
    const screens = sortedUnique(row.screens)
    const ueIds = sortedUnique(row.ue_ids)
    const gap = gapOf({ l1: row.l1, kind: row.kind, l2 })
    out.push({
      id: row.id,
      domain: row.domain,
      element: row.element,
      kind: row.kind,
      desc: row.desc,
      screens,
      ue_ids: ueIds,
      l1: row.l1,
      l2,
      entries,
      interfaces,
      publishers,
      subjects,
      widgets,
      gap,
    })
  }
  return out
}

/** Format the overlay ruling cell text. */
function rulingText(row: MatrixRow): string {
  const ruling = row.ruling ?? {}
  if (ruling.waive) return `豁免：${pyStr(ruling.reason ?? '').slice(0, 30)}`
  if (ruling.proposal) return `建议${pyStr(ruling.proposal)}（待确认）`
  if (ruling.acquire) {
    const acquire = isRecord(ruling.acquire) ? ruling.acquire : {}
    return `采集：${pyStr(acquire.when ?? '').slice(0, 30)}`
  }
  return '-'
}

/** Write the Markdown gap report. */
function writeReport(
  path: string,
  rows: MatrixRow[],
  results: AuditResult[],
  meta: { generated_at: string },
  sinks: Sink[],
): void {
  const byDom = new Map<string, MatrixRow[]>()
  for (const row of rows) {
    const list = byDom.get(row.domain) ?? []
    list.push(row)
    byDom.set(row.domain, list)
  }
  const lines: string[] = [
    '# UIUE 业务挂载审计报告',
    '',
    `> 生成：${meta.generated_at} · 工具：\`uiue_mount_audit.py\` · UE 元素实例 ${results.length} 个 → (功能域, 元素) ${rows.length} 行`,
    '> 判定口径：L1 控件挂载（生成页控件或覆盖它的点击区有事件/绑定，或被控制代码引用）；L2 数据来源（绑定 subject 的写入者是业务入口还是界面本地）；'
      + 'L3 业务链路（入口所在胶水文件订阅的 IPC 接口及其发布进程）。屏为“variant”表示该设计屏是另一页面的状态帧，不单独核对。',
    '',
    '## 汇总',
    '',
    '| 缺口类型 | 行数 | 含义 |',
    '|---|---|---|',
  ]
  for (const [gap, meaning] of [
    ['L1-missing', '设计有、产品页里找不到对应控件'],
    ['L1-unbound', '可交互元素没有点击区 / 回调'],
    ['L1-static', '数值类元素是写死的设计样张，未绑定数据'],
    ['L2-ui-only', '显示状态只被界面本地 / 模拟器写入，没有业务入口'],
  ] as const) {
    lines.push(`| ${gap} | ${rows.filter(row => row.gap === gap).length} | ${meaning} |`)
  }
  lines.push('', '## 按功能域', '', '| 功能域 | 行数 | 缺口 | 已挂业务 |', '|---|---|---|---|')
  for (const dom of [...byDom.keys()].sort(compareStr)) {
    const rs = byDom.get(dom) ?? []
    lines.push(`| ${dom} | ${rs.length} | ${rs.filter(row => row.gap).length} | `
      + `${rs.filter(row => row.l2.includes('business')).length} |`)
  }
  lines.push('', '## 缺口明细', '')
  for (const dom of [...byDom.keys()].sort(compareStr)) {
    const rs = (byDom.get(dom) ?? []).filter(row => row.gap)
    if (rs.length === 0) continue
    lines.push(`### ${dom}`, '', '| 缺口 | 元素 | 类 | 屏 | 控件 | subject | 设计描述 | 裁定 |', '|---|---|---|---|---|---|---|---|')
    for (const row of rs) {
      let desc = row.desc.replaceAll('|', '/')
      desc = desc.length <= 60 ? desc : `${desc.slice(0, 60)}…`
      lines.push(`| ${row.gap} | \`${row.element}\` | ${row.kind} | ${row.screens.slice(0, 4).join(',')}`
        + `${row.screens.length > 4 ? '…' : ''} | ${row.widgets.slice(0, 2).join('<br>') || '-'} | `
        + `${row.subjects.slice(0, 3).join(',') || '-'} | ${desc} | ${rulingText(row)} |`)
    }
    lines.push('')
  }
  const half = sinks.filter(sink => !sink.reaches_ui)
  lines.push('## 半截接线：桥接层业务入口只存模型、不转发界面', '',
    `> 桥接层业务入口 ${sinks.length} 个，其中 ${half.length} 个的函数体（含转发链）既不调用 Uiue 函数也不写 subject：`
      + '业务值进了 C++ 模型，界面看不到。未被界面消费的模型字段若确属后端专用，在覆盖文件里按 `SINK-<名称>` 豁免并写明原因。', '',
    '| 入口 | 文件 | 转发 |', '|---|---|---|')
  for (const sink of half) {
    lines.push(`| \`${sink.sink}\` | ${sink.file} | ${sink.forwards.join(',') || '-'} |`)
  }
  lines.push('')
  lines.push('## 已挂业务的链路（抽样核对用）', '', '| 元素 | 业务入口 | IPC 接口 | 发布进程 |', '|---|---|---|---|')
  for (const row of rows) {
    if (!row.l2.includes('business')) continue
    const ifaces = row.interfaces.slice(0, 4).map(iface => iface.split('::').pop() ?? '').join(',')
      || '（胶水未订阅，入口由进程内调用）'
    lines.push(`| ${row.domain}/\`${row.element}\` | ${row.entries.slice(0, 3).join(',')} | `
      + `${ifaces} | ${row.publishers.join(',') || '-'} |`)
  }
  writeFileSync(path, `${lines.join('\n')}\n`, 'utf8')
}

/* ---------------------------------------------------------------- baseline parity */

/** Compare baseline HMI IPC publish/subscribe interfaces with the product HMI. */
function baselineIpcParity(
  cfgSrc: JsonRecord,
  glue: Record<string, string>,
  procSubs: Set<string>,
  procPubs: Set<string>,
): JsonRecord | null {
  const ref = isRecord(cfgSrc.baseline_ref) ? cfgSrc.baseline_ref : {}
  const repo = ref.repo
  const gitref = ref.ref
  const path = ref.hmi_path ?? 'project/src/app/HMI'
  if (!repo || !gitref) return null
  const result = spawnSync('git', [
    '-C', String(repo), 'grep', '-n', '-E',
    '(GetPublisherRef|Subscribe)<\\s*[A-Za-z_:]+\\s*>',
    String(gitref), '--', String(path),
  ], { encoding: 'utf8', timeout: 120000, maxBuffer: 64 * 1024 * 1024 })
  if (result.error || result.status === null) return null
  const out = result.stdout ?? ''
  const base = new Map<string, Set<string>>()
  for (const line of out.split(/\r?\n/)) {
    const parts = splitN(line, ':', 3)
    if (parts.length < 4) continue
    for (const match of findAll(/(GetPublisherRef|Subscribe)<\s*([A-Za-z_:]+)\s*>/, parts[3] ?? '')) {
      const kind = match[1] === 'GetPublisherRef' ? 'publish' : 'subscribe'
      const iface = (match[2] ?? '').split('::').pop() ?? ''
      const key = `${kind}\u0000${iface}`
      const files = base.get(key) ?? new Set<string>()
      files.add(`${basename(parts[1] ?? '')}:${parts[2] ?? ''}`)
      base.set(key, files)
    }
  }
  const prod = new Set<string>()
  for (const text of Object.values(glue)) {
    for (const match of findAll(/(GetPublisherRef|Subscribe)<\s*([A-Za-z_:]+)\s*>/, text)) {
      const kind = match[1] === 'GetPublisherRef' ? 'publish' : 'subscribe'
      const iface = (match[2] ?? '').split('::').pop() ?? ''
      prod.add(`${kind}\u0000${iface}`)
    }
  }
  const rows: JsonRecord[] = []
  const replaced: JsonRecord[] = []
  for (const key of [...base.keys()].sort(compareStr)) {
    if (prod.has(key)) continue
    const [kind = '', iface = ''] = key.split('\u0000')
    const files = base.get(key) ?? new Set<string>()
    const otherEnd = kind === 'publish' ? procSubs.has(iface) : procPubs.has(iface)
    const row: JsonRecord = {
      id: `BASE-${kind}-${iface}`,
      kind,
      interface: iface,
      baseline: [...files].sort(compareStr).slice(0, 4),
    }
    if (otherEnd) rows.push(row)
    else replaced.push(row)
  }
  return {
    ref: String(gitref),
    baseline_total: base.size,
    missing: rows,
    replaced: replaced.map(row => row.id),
  }
}

/** Split on a separator at most maxSplit times. */
function splitN(value: string, separator: string, maxSplit: number): string[] {
  const parts: string[] = []
  let start = 0
  for (let count = 0; count < maxSplit; count += 1) {
    const index = value.indexOf(separator, start)
    if (index < 0) break
    parts.push(value.slice(start, index))
    start = index + separator.length
  }
  parts.push(value.slice(start))
  return parts
}

/* ---------------------------------------------------------------- signal binding */

/** Read exported function names from biz_in.h. */
function bizInExports(hmiDir: string): string[] {
  const path = join(hmiDir, 'Uiue', 'src', 'biz_in.h')
  if (!isFile(path)) return []
  const text = blankComments(readText(path))
  const names = new Set<string>()
  for (const rawLine of text.split(';')) {
    const line = rawLine.split(/\s+/).filter(part => part.length > 0).join(' ')
    if (!line || line.startsWith('typedef') || line.includes('(*') || line.startsWith('#')) continue
    const last = line.split('\n').pop() ?? ''
    const match = /^(?:extern\s+)?(?:const\s+)?[A-Za-z_][\w\s*]*?\b([A-Za-z_]\w*)\s*\([^{}]*\)$/.exec(last.trim())
    if (match && !['void', 'int', 'bool', 'char', 'if', 'while', 'return'].includes(match[1] ?? '')) {
      names.add(match[1] ?? '')
    }
  }
  return [...names].sort(compareStr)
}

/** Migrate a legacy uiue-trigger-map into signal-binding rows. */
function migrateTriggerMap(trigger: JsonRecord, index: AuditIndex): JsonRecord[] {
  const rows: JsonRecord[] = []
  const entries = Array.isArray(trigger.entries) ? trigger.entries : []
  for (let offset = 0; offset < entries.length; offset += 1) {
    const entry = isRecord(entries[offset]) ? entries[offset] as JsonRecord : {}
    const api = String(entry.api ?? '')
    const kind = String(entry.kind ?? '')
    const legacy: JsonRecord = {}
    for (const key of ['api', 'kind', 'message', 'wiring', 'note', 'resolution']) {
      if (Object.hasOwn(entry, key)) legacy[key] = entry[key]
    }
    const row: JsonRecord = {
      id: `SB-${String(offset + 1).padStart(3, '0')}`,
      direction: 'down',
      srs: Object.hasOwn(entry, 'srs') ? entry.srs : [],
      status: Object.hasOwn(entry, 'status') ? entry.status : 'todo',
      ui_entry: '',
      bridge_api: '',
      source: '',
      decode: '',
      value_map: '',
      acquire: '',
      legacy,
    }
    if (kind === 'out-command' || api.startsWith('HMI_CMD_')) {
      Object.assign(row, {
        direction: 'up',
        command: api,
        ui_action: '',
        handler: '',
        downlink: '',
        readback: '',
      })
    } else if (kind === 'in-process-downlink') {
      row.direction = 'local'
      row.bridge_api = api
    } else if (index.uiue_funcs.has(api)) {
      row.ui_entry = api
    } else {
      row.bridge_api = api
      const ents = index.sink_entries.get(api) ?? []
      if (ents.length === 1) row.ui_entry = ents[0]
    }
    rows.push(row)
  }
  return rows
}

/** Recompute the code columns of the signal binding table. */
function syncBinding(
  table: JsonRecord,
  index: AuditIndex,
  matrixRows: MatrixRow[],
  exports: string[],
): JsonRecord {
  const existingRows = Array.isArray(table.rows) ? table.rows.filter(isRecord) : []
  const rows: JsonRecord[] = existingRows
  table.rows = rows
  const elemByEntry = new Map<string, Set<string>>()
  for (const row of matrixRows) {
    for (const entry of row.entries) {
      const set = elemByEntry.get(entry) ?? new Set<string>()
      set.add(row.id)
      elemByEntry.set(entry, set)
    }
  }
  const coveredEntries = new Set<string>()
  const coveredSinks = new Set<string>()
  for (const row of rows) {
    let code: JsonRecord = {}
    if (row.direction === 'down') {
      const ue = String(row.ui_entry ?? '')
      const ba = String(row.bridge_api ?? '')
      const bridge = ba.length > 0
        ? [ba]
        : [...index.sink_entries.entries()]
          .filter(([, ents]) => ue.length > 0 && ents.includes(ue))
          .map(([name]) => name)
          .sort(compareStr)
      const targets = ue.length > 0
        ? [ue]
        : sortedUnique(bridge.flatMap(b => index.sink_entries.get(b) ?? []))
      const ipc = sortedUnique([
        ...targets.flatMap(t => [...(index.entry_ifaces.get(t) ?? [])]),
        ...bridge.flatMap(b => [...(index.sink_ifaces.get(b) ?? [])]),
      ])
      const pubs = sortedUnique(ipc.flatMap(iface =>
        [...(index.publishers.get(iface.split('::').pop() ?? '') ?? [])]))
      const issues: string[] = []
      if (ue && !index.uiue_funcs.has(ue)) issues.push('ui_entry_missing')
      if (ba && !index.sink_names.has(ba)) issues.push('bridge_missing')
      if (ba && index.sink_names.has(ba) && !index.sink_reaches.get(ba)) issues.push('half_wired')
      if (ue && index.uiue_funcs.has(ue) && bridge.length === 0 && !index.entries.has(ue)) issues.push('not_fed')
      if ((ue || ba) && ipc.length === 0) issues.push('no_ipc')
      if (ipc.length > 0 && pubs.length === 0) issues.push('no_publisher')
      code = {
        bridge,
        ui_entries: targets,
        ipc,
        publishers: pubs,
        subjects: sortedUnique(targets.flatMap(t => index.entry_subjects.get(t) ?? [])),
        elements: sortedUnique(targets.flatMap(t => [...(elemByEntry.get(t) ?? [])])),
        issues,
      }
      for (const target of targets) coveredEntries.add(target)
      for (const item of bridge) coveredSinks.add(item)
    } else if (row.direction === 'up') {
      const cmd = String(row.command ?? '')
      const ue = String(row.ui_entry ?? '')
      const emitted = Boolean(cmd && new RegExp(`\\b${regexEscape(cmd)}\\b`).test(index.ctrl_text))
        || Boolean(ue)
        || index.emitted_numbers.has(index.cmd_value.get(cmd) ?? -2)
      code = { emitted_in_ui: emitted, issues: emitted ? [] : ['not_emitted'] }
      if (ue) coveredEntries.add(ue)
    } else {
      coveredSinks.add(String(row.bridge_api ?? ''))
    }
    if (row.status === 'bound') {
      const need = SPEC_FIELDS.filter(field =>
        row.direction === 'down' && field !== 'decode' && !row[field])
      if (need.length > 0) {
        const issues = Array.isArray(code.issues) ? code.issues as string[] : []
        issues.push(`spec_incomplete:${need.join('/')}`)
        code.issues = issues
      }
    }
    row.code = code
  }
  let next = 1
  for (const row of rows) {
    const id = typeof row.id === 'string' ? row.id : ''
    if (id.startsWith('SB-')) {
      const parsed = Number.parseInt(id.slice(3), 10)
      if (Number.isFinite(parsed) && parsed + 1 > next) next = parsed + 1
    }
  }
  for (const name of exports) {
    if (coveredEntries.has(name)) continue
    const up = name.startsWith('hmi_')
    const row: JsonRecord = {
      id: `SB-${String(next).padStart(3, '0')}`,
      direction: up ? 'up' : 'down',
      srs: [],
      status: 'todo',
      ui_entry: name,
      bridge_api: '',
      source: '',
      decode: '',
      value_map: '',
      acquire: '',
      note: 'biz_in.h 导出、未在触发表登记（vibe-coding 新增）：补 SRS 与链路',
    }
    if (up) {
      Object.assign(row, { command: '', ui_action: '', handler: '', downlink: '', readback: '' })
    }
    rows.push(row)
    next += 1
  }
  for (const sink of [...index.sink_names].filter(name => !coveredSinks.has(name)).sort(compareStr)) {
    rows.push({
      id: `SB-${String(next).padStart(3, '0')}`,
      direction: 'down',
      srs: [],
      status: 'todo',
      ui_entry: '',
      bridge_api: sink,
      source: '',
      decode: '',
      value_map: '',
      acquire: '',
      note: '桥接 sink 未在触发表登记：补 SRS、界面入口与链路，或裁定为后端专用（waive）',
    })
    next += 1
  }
  if (rows.some(row => !('code' in row))) {
    syncBinding(table, index, matrixRows, [])
  }
  table.schema = BINDING_SCHEMA
  table.note = BINDING_NOTE
  return table
}

/** Count rows, directions, statuses, and issues in the binding table. */
function bindingStats(table: JsonRecord): Record<string, number> {
  const stats: Record<string, number> = {}
  const inc = (key: string): void => {
    stats[key] = (stats[key] ?? 0) + 1
  }
  const rows = Array.isArray(table.rows) ? table.rows : []
  for (const rawRow of rows) {
    const row = isRecord(rawRow) ? rawRow : {}
    inc('rows')
    inc(String(row.direction ?? '?'))
    inc(`status_${String(row.status ?? '?')}`)
    const code = isRecord(row.code) ? row.code : {}
    const issues = Array.isArray(code.issues) ? code.issues : []
    for (const issue of issues) inc(`issue_${String(issue).split(':')[0]}`)
  }
  return stats
}

/** Bound rows whose code chain is broken. */
function bindingBlocking(table: JsonRecord): JsonRecord[] {
  const hard = new Set(['ui_entry_missing', 'bridge_missing', 'half_wired', 'not_fed', 'not_emitted'])
  const rows = Array.isArray(table.rows) ? table.rows : []
  return rows.filter((rawRow): rawRow is JsonRecord => {
    if (!isRecord(rawRow) || rawRow.status !== 'bound') return false
    const code = isRecord(rawRow.code) ? rawRow.code : {}
    const issues = Array.isArray(code.issues) ? code.issues : []
    return issues.some(issue => hard.has(String(issue).split(':')[0] ?? ''))
  })
}

/** Write the human-readable binding table markdown. */
function writeBindingMd(path: string, table: JsonRecord): void {
  const rows = Array.isArray(table.rows) ? table.rows.filter(isRecord) : []
  const st = bindingStats(table)
  const cell = (value: unknown, n = 40): string => {
    let text = value === null || value === undefined
      ? ''
      : (Array.isArray(value) ? value.join(',') : String(value))
    text = text.replaceAll('|', '/').replaceAll('\n', ' ')
    return text.length <= n ? text : `${text.slice(0, n)}…`
  }
  const lines: string[] = [
    '# UIUE 信号绑定表（人读视图）',
    '',
    '> 由 `uiue_mount_audit.py --sync-binding` 从 `project/config/uiue-signal-binding.json` 生成，勿手改本文件。'
      + ` 行 ${st.rows ?? 0}：下行 ${st.down ?? 0}、上行 ${st.up ?? 0}、进程内 ${st.local ?? 0}；`
      + `bound ${st.status_bound ?? 0}、open ${st.status_open ?? 0}、todo ${st.status_todo ?? 0}。`,
    '',
    '> 下行一行 = 信号源 → 解析 → 值域变换 → 采集时机 → IPC 接口 → 发布进程 → 桥接 API → 界面入口 → subject → 控件。'
      + '空列即待补；“问题”列为代码核对结果（half_wired 桥接只存模型、not_fed 界面入口无人调用、no_ipc 未找到 IPC 订阅、'
      + 'spec_incomplete 人工列未填）。',
    '',
    '## 下行（信号 → 界面）',
    '',
    '| id | 状态 | SRS | 信号源 | 解析 | 值域变换 | 采集时机 | IPC 接口 | 发布进程 | 桥接 API | 界面入口 | subject | 控件 | 问题 |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|',
  ]
  for (const row of rows) {
    if (row.direction !== 'down') continue
    const c = isRecord(row.code) ? row.code : {}
    const ipc = Array.isArray(c.ipc) ? c.ipc : []
    const publishers = Array.isArray(c.publishers) ? c.publishers : []
    lines.push('| ' + [
      pyStr(row.id), pyStr(row.status ?? ''), cell(row.srs, 30), cell(row.source),
      cell(row.decode), cell(row.value_map), cell(row.acquire),
      cell(ipc.map(item => String(item).split('::').pop() ?? ''), 40),
      cell(sortedUnique(publishers.map(item => String(item).split(':')[0] ?? '')), 30),
      cell(row.bridge_api || c.bridge, 40),
      cell(row.ui_entry || c.ui_entries, 40), cell(c.subjects, 40),
      cell(c.elements, 50), cell(c.issues, 50),
    ].join(' | ') + ' |')
  }
  lines.push('', '## 上行（界面动作 → 业务）', '', '| id | 状态 | SRS | 界面动作 | 命令 | 业务处理 | 下行协议 | 回读 | 界面入口 | 问题 |',
    '|---|---|---|---|---|---|---|---|---|---|')
  for (const row of rows) {
    if (row.direction !== 'up') continue
    const c = isRecord(row.code) ? row.code : {}
    lines.push('| ' + [
      pyStr(row.id), pyStr(row.status ?? ''), cell(row.srs, 30), cell(row.ui_action),
      cell(row.command), cell(row.handler), cell(row.downlink),
      cell(row.readback), cell(row.ui_entry), cell(c.issues),
    ].join(' | ') + ' |')
  }
  lines.push('', '## 进程内下行', '', '| id | 状态 | 桥接 API | 说明 |', '|---|---|---|---|')
  for (const row of rows) {
    if (row.direction === 'local') {
      const legacy = isRecord(row.legacy) ? row.legacy : {}
      lines.push(`| ${pyStr(row.id)} | ${pyStr(row.status ?? '')} | ${pyStr(row.bridge_api ?? '')} | `
        + `${cell(legacy.wiring ?? '', 80)} |`)
    }
  }
  writeFileSync(path, `${lines.join('\n')}\n`, 'utf8')
}

/* ---------------------------------------------------------------- entry */

/** Model-facing description of the UIUE mount audit. */
export const description = 'Audit UIUE element mount levels L1/L2/L3, emit the mount matrix and gap report, '
  + 'sync the signal binding table, and gate on open gaps, broken bindings, or IPC parity.'

/** Operation parameters mirroring the original `uiue_mount_audit.py` CLI flags. */
export const parameters = {
  config: {
    type: 'string',
    description: 'Path to uiue-api-source.json.',
  },
  ueRoot: {
    type: 'string',
    description: 'UE parsed element markdown root.',
  },
  matrix: {
    type: 'string',
    description: 'Mount matrix JSON output path.',
  },
  report: {
    type: 'string',
    description: 'Markdown gap report output path.',
  },
  overlay: {
    type: 'string',
    description: 'Manual rulings overlay JSON path.',
  },
  gate: {
    type: 'boolean',
    description: 'Return rc=2 when gaps, broken bindings, or parity gaps remain unwaived.',
  },
  hmiDir: {
    type: 'string',
    description: 'Alternate product HMI checkout directory.',
  },
  binding: {
    type: 'string',
    description: 'Signal binding table path.',
  },
  syncBinding: {
    type: 'boolean',
    description: 'Write recomputed code columns back into the binding table.',
  },
  bindingMd: {
    type: 'string',
    description: 'Human-readable binding table markdown output path.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the mount audit.
 * @param args - validated parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and summary JSON.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  try {
    const cwd = ctx.cwd
    const configPath = resolve(cwd, args.config || 'project/config/uiue-api-source.json')
    const srcRaw: unknown = JSON.parse(readFileSync(configPath, 'utf8'))
    const src = isRecord(srcRaw) ? srcRaw : {}
    const port = isRecord(src.port) ? src.port : {}
    const hmiRaw = args.hmiDir || String(port.hmi_dir ?? '')
    const hmiDir = isAbsolute(hmiRaw) ? hmiRaw : resolve(cwd, hmiRaw)
    const ueRoot = resolve(cwd, args.ueRoot || 'project/inputs/parsed_ui_ue/ue')
    const cfg = { hmi_dir: hmiDir, ue_root: ueRoot }
    const { results, entries, sinks, index } = audit(cfg)
    const rows = aggregate(results)

    let table: JsonRecord | null = null
    const bindingPath = args.binding || (typeof src.trigger_map === 'string' ? src.trigger_map : '')
    const bindingAbs = bindingPath ? resolve(cwd, bindingPath) : ''
    if (bindingPath && existsSync(bindingAbs)) {
      const loadedRaw: unknown = JSON.parse(readFileSync(bindingAbs, 'utf8'))
      const loaded = isRecord(loadedRaw) ? loadedRaw : {}
      if (loaded.schema === BINDING_SCHEMA) {
        table = loaded
      } else {
        table = { schema: BINDING_SCHEMA, migrated_from: bindingPath, rows: migrateTriggerMap(loaded, index) }
      }
      syncBinding(table, index, rows, bizInExports(cfg.hmi_dir))
      if (args.syncBinding) {
        let out = args.binding || bindingPath
        if (loaded.schema !== BINDING_SCHEMA) {
          out = join(dirname(bindingPath), 'uiue-signal-binding.json')
        }
        writeFileSync(resolve(cwd, out), `${JSON.stringify(table, null, 1)}\n`, 'utf8')
      }
      if (args.bindingMd) writeBindingMd(resolve(cwd, args.bindingMd), table)
    }

    const overlay = new Map<string, JsonRecord>()
    if (args.overlay) {
      const overlayAbs = resolve(cwd, args.overlay)
      if (existsSync(overlayAbs)) {
        const overlayRaw: unknown = JSON.parse(readFileSync(overlayAbs, 'utf8'))
        const overlayObj = isRecord(overlayRaw) ? overlayRaw : {}
        const overlayRows = Array.isArray(overlayObj.rows) ? overlayObj.rows : []
        for (const rawRow of overlayRows) {
          if (!isRecord(rawRow) || typeof rawRow.id !== 'string') continue
          overlay.set(rawRow.id, rawRow)
        }
      }
    }
    for (const row of rows) {
      const ruling = overlay.get(row.id)
      if (!ruling) continue
      const copy: JsonRecord = {}
      for (const [key, value] of Object.entries(ruling)) if (key !== 'id') copy[key] = value
      row.ruling = copy
    }

    const meta = { generated_at: nowStr() }
    if (args.report) writeReport(resolve(cwd, args.report), rows, results, meta, sinks)

    const openGaps = rows.filter(row => row.gap && !(row.ruling && row.ruling.waive))
    const openSinks = sinks.filter(sink => !sink.reaches_ui
      && !(overlay.get(`SINK-${sink.sink}`)?.waive))
    const summary: Record<string, number> = {}
    for (const row of rows) {
      const key = row.gap || 'ok'
      summary[key] = (summary[key] ?? 0) + 1
    }
    const blocking = table ? bindingBlocking(table) : []
    const parity = baselineIpcParity(src, index.glue, index.proc_subs, index.proc_pubs)
    const parityMissing = parity && Array.isArray(parity.missing) ? parity.missing.filter(isRecord) : []
    const openParity = parityMissing.filter(item => !overlay.get(String(item.id ?? ''))?.waive)

    if (args.matrix) {
      const matrixObj: JsonRecord = {
        schema: 'uiue-mount-matrix/v1',
        generated_at: meta.generated_at,
        note: '每行 = (功能域, UE 动态/可交互元素)。gap 非空即未挂到真实业务；ruling 来自覆盖文件（豁免/采集时机/SRS）。',
        business_entries: [...entries].sort(compareStr),
        bridge_sinks: sinks,
        rows,
        baseline_ipc_parity: parity,
      }
      writeFileSync(resolve(cwd, args.matrix), JSON.stringify(matrixObj, null, 1), 'utf8')
    }

    if (args.report && parity !== null) {
      const lines: string[] = [
        '',
        '## 基线 IPC 对照：基线 HMI 有、产品 HMI 没有的接口',
        '',
        `> 对照分支 \`${String(parity.ref ?? '')}\`，基线 HMI 发布 / 订阅接口 ${String(parity.baseline_total ?? 0)} 个；`
          + `产品 HMI 未接、但产品对端进程仍在使用的 ${Array.isArray(parity.missing) ? parity.missing.length : 0} 个（真缺口，列于下表）；`
          + `对端也已不用、视为通道已替换（如统一 IHmiCmd）的 ${Array.isArray(parity.replaced) ? parity.replaced.length : 0} 个（只列入矩阵 JSON，不阻断）。`
          + '设计稿无画面、代码无入口的基线行为（如手机互联投屏 IReqECVideo）只能靠这一节发现。确属产品不需要的，在覆盖文件按 `BASE-<publish|subscribe>-<接口>` 豁免并写原因。',
        '',
        '| id | 方向 | 接口 | 基线位置 | 裁定 |',
        '|---|---|---|---|---|',
      ]
      for (const item of parityMissing) {
        const ruling = overlay.get(String(item.id ?? '')) ?? {}
        const reason = isRecord(ruling) && ruling.waive
          ? `豁免：${pyStr(ruling.reason ?? '').slice(0, 30)}`
          : '-'
        const baseline = Array.isArray(item.baseline) ? item.baseline.slice(0, 2).map(String).join('<br>') : ''
        const direction = item.kind === 'publish' ? '发布' : '订阅'
        lines.push(`| ${String(item.id ?? '')} | HMI ${direction} | \`${String(item.interface ?? '')}\` | `
          + `${baseline} | ${reason} |`)
      }
      appendFileSync(resolve(cwd, args.report), `${lines.join('\n')}\n`, 'utf8')
    }

    const output = JSON.stringify({
      rows: rows.length,
      instances: results.length,
      summary,
      open_gaps: openGaps.length,
      bridge_sinks: sinks.length,
      half_wired_sinks: openSinks.length,
      binding: table ? bindingStats(table) : null,
      binding_blocking: blocking.map(row => row.id),
      baseline_ipc_missing: openParity.length,
    })
    if (args.gate && (openSinks.length > 0 || blocking.length > 0 || openParity.length > 0)) {
      return { exitCode: 2, output }
    }
    if (args.gate && openGaps.length > 0) return { exitCode: 2, output }
    return { exitCode: 0, output }
  } catch (error) {
    return { exitCode: 1, output: errorMessage(error) }
  }
}
