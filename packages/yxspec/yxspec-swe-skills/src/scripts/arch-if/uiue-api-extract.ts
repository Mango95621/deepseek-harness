/**
 * Extract UIUE interface facts from a generated LVGL project plus digests,
 * contracts, bindings, drift checks, and plan validation.
 * Converted from `uiue_api_extract.py`.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/arch-if/uiue-api-extract
 */

import { createHash } from 'node:crypto'
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Facts output schema. */
const SCHEMA = 'uiue-api-facts/v1'

/** Default binding overlay path. */
const DEFAULT_OVERLAY = 'project/config/uiue-bindings-overlay.json'

/** Digest schema. */
const DIGEST_SCHEMA = 'uiue-api-digest/v1'

/** Config schema. */
const CONFIG_SCHEMA = 'uiue-api-source/v1'

/** Default role for an unmapped file. */
const ROLE_DEFAULT = 'HMI-Model'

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

/** Count newline characters in a slice. */
function countNewlines(text: string, start = 0, end = text.length): number {
  let count = 0
  for (let i = start; i < end; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1
  }
  return count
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

/** Read a UTF-8 text file with replacement decoding. */
function readText(path: string): string {
  return readFileSync(path, 'utf8')
}

/** SHA-256 hex digest of a file. */
function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

/** SHA-256 hex digest of UTF-8 text. */
function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** Relative POSIX path from root. */
function rel(path: string, root: string): string {
  return relative(root, path).replaceAll('\\', '/')
}

/** Join a base and a path, letting an absolute path override the base. */
function pyJoin(base: string, path: string): string {
  return isAbsolute(path) ? path : join(base, path)
}

/** Basic `fnmatch.fnmatch` translation (`*`, `?`, character classes). */
function fnmatch(name: string, pattern: string): boolean {
  let regex = '^'
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i] ?? ''
    if (ch === '*') regex += '.*'
    else if (ch === '?') regex += '.'
    else if (ch === '[') {
      const close = pattern.indexOf(']', i + 1)
      if (close > i) {
        const body = pattern.slice(i + 1, close).replace(/^!/, '^')
        regex += `[${body}]`
        i = close
      } else {
        regex += '\\['
      }
    } else regex += regexEscape(ch)
  }
  regex += '$'
  return new RegExp(regex).test(name)
}

/** Resolve a file role from the first matching glob. */
function roleOf(pathRel: string, roleMap: [string, string][]): string {
  for (const [pattern, role] of roleMap) {
    if (fnmatch(pathRel, pattern)) return role
  }
  return ROLE_DEFAULT
}

/** Strip C comments while preserving line numbers; also collect doc comments. */
function stripComments(src: string): { clean: string; comments: [number, number, string][] } {
  const comments: [number, number, string][] = []
  const token = /\/\/[^\n]*|\/\*.*?\*\/|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/gs
  const clean = src.replace(token, (match: string, offset: number) => {
    const tok = match
    if (tok.startsWith('//') || tok.startsWith('/*')) {
      const startLine = countNewlines(src, 0, offset) + 1
      const endLine = startLine + countNewlines(tok)
      let body = tok.replace(/^\/\*+/, '').replace(/\*+\/$/, '').replace(/^\/\//, '')
      body = body.split('\n')
        .map(line => line.trim().replace(/^\*+/, '').trim())
        .join(' ')
        .trim()
      comments.push([startLine, endLine, body])
      return tok.replace(/[^\n]/g, ' ')
    }
    return tok
  })
  return { clean, comments }
}

/** Find the doc comment immediately before a declaration line (within 3 lines). */
function docFor(comments: [number, number, string][], startLine: number): string {
  let best: [number, number, string] | null = null
  for (const comment of comments) {
    const [start, end, text] = comment
    if (end < startLine && end >= startLine - 3 && text) {
      if (best === null || end > best[1]) best = [start, end, text]
    }
  }
  return best ? best[2] : ''
}

/** Collapse whitespace to single spaces. */
function normWs(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/** Python `json.dumps` default-separator rendering for compact JSON diagnostics. */
function pyJsonCompact(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) return `[${value.map(item => pyJsonCompact(item)).join(', ')}]`
  if (isRecord(value)) {
    return `{${Object.entries(value)
      .map(([key, item]) => `${JSON.stringify(key)}: ${pyJsonCompact(item)}`)
      .join(', ')}}`
  }
  return JSON.stringify(value)
}

/** Single-line truncated text for Markdown tables. */
function shortText(text: string | undefined, n = 120): string {
  const normalized = normWs(text || '').replaceAll('|', '\\|')
  return normalized.length <= n ? normalized : `${normalized.slice(0, n)}…`
}

/* ---------------------------------------------------------------- fact types */

interface FactItem {
  id?: string
  symbol?: string
  name?: string
  kind?: string
  role?: string
  visibility?: string
  doc?: string
  line?: number
  [key: string]: unknown
}

interface ApiFact extends FactItem {
  symbol: string
  signature: string
  header: string
  line: number
  visibility: string
  role: string
  return?: string
  params?: string
  defined_in?: string
  defined_line?: number
}

interface RawFunction {
  symbol: string
  kind: string
  return: string
  params: string
  signature: string
  line: number
  doc: string
}

interface RawType extends FactItem {
  symbol: string
  kind: string
  line: number
  doc: string
  members?: string[]
  signature?: string
}

interface RawMacro extends FactItem {
  symbol: string
  kind: string
  value: string
  line: number
  doc: string
  params?: string
}

interface RawData extends FactItem {
  symbol: string
  kind: string
  declaration: string
  line: number
  doc: string
}

interface PageFact extends FactItem {
  name: string
  nav: number
  dlg: number
  home_page: number
  title: string
  title_show: number
  dock_show: number
  bg_kind: number
  audio_src: number
  walk: number
  row_index: number
  line: number
  page_id: string | null
  dialog_id: string | null
  kind: string
}

interface SubjectWriters {
  c: string[]
  c_indirect: string[]
  xml: string[]
  business_entry: string[]
  ui: string[]
}

interface SubjectReaders {
  c: string[]
  c_indirect: string[]
  xml: string[]
}

interface SubjectFact extends FactItem {
  name: string
  type: string
  default: string
  note: string
  line: number
  writers?: SubjectWriters
  readers?: SubjectReaders
  direction?: string
  product_source?: string
  role?: string
}

interface CallbackFact extends FactItem {
  symbol: string
  xml_refs: string[]
  gen_c_refs: string[]
  defined_in?: string | null
  defined_line?: number
  static?: boolean
  role?: string
}

interface NavRegistration {
  fn: string
  args: string
  line: number
}

interface ModuleFact extends FactItem {
  domain: string
  init: string
  key: string | null
  source: string
  line: number
  key_visibility: string
  nav_registrations: NavRegistration[]
  role: string
}

interface CoverageFact {
  pages_total: number
  dialog_rows: number
  modules_total: number
  modules: string[]
  ue_checklist_groups: string[]
  ue_done_groups: string[]
  ue_done_missing_groups: string[]
  generated_component_headers: number
}

interface ValidationFact {
  status: string
  errors: JsonRecord[]
  warnings: JsonRecord[]
  counts: Record<string, number>
}

interface DigestFact {
  tree_sha256: string
  file_count: number
  digest_file: string
}

interface DigestFull {
  schema: string
  root: string
  file_count: number
  tree_sha256: string
  files: Record<string, string>
}

interface RoleBinding {
  arch_module: string
  fact_ids: string[]
}

interface BindingsFact {
  'HMI-View': RoleBinding
  'HMI-Control': RoleBinding
  'HMI-Model': RoleBinding
  excluded: {
    simulator_only: string[]
    xml_callbacks_internal: string[]
    internal_generated: string[]
  }
}

interface Facts {
  schema: string
  trigger_map: JsonRecord
  track: string
  spec_id: string
  source: { label: string; lvgl_project_root: string; tools_root: string; vcs: string }
  extracted_at: string
  extractor: string
  public_headers: string[]
  api: ApiFact[]
  types: FactItem[]
  macros: FactItem[]
  data: FactItem[]
  internal_generated_symbols: FactItem[]
  pages: PageFact[]
  subjects: SubjectFact[]
  callbacks: CallbackFact[]
  modules: ModuleFact[]
  coverage: CoverageFact
  validation?: ValidationFact
  digest?: DigestFact
  bindings?: BindingsFact
  overlay?: { file: string; moves: number }
  srs_alignment?: unknown
}

/* ---------------------------------------------------------------- header parsing */

interface ParsedHeader {
  functions: RawFunction[]
  types: RawType[]
  macros: RawMacro[]
  data: RawData[]
}

/** Parse public header declarations into functions, types, macros, and data. */
function parseHeader(path: string): ParsedHeader {
  const raw = readText(path)
  const { clean, comments } = stripComments(raw)
  const lines = clean.split('\n')

  const stmts: { kind_hint: string; text: string; line: number; end?: number }[] = []
  let depth = 0
  let buf: string[] = []
  let start: number | null = null
  let i = 0
  while (i < lines.length) {
    const ln = i + 1
    const s = (lines[i] ?? '').trim()
    if (depth === 0 && buf.length === 0) {
      if (!s || s.startsWith('extern "C"') || (s.startsWith('}') && !s.includes(';'))) {
        i += 1
        continue
      }
      if (s.startsWith('#')) {
        let text = s
        let end = ln
        while (text.endsWith('\\') && i + 1 < lines.length) {
          i += 1
          end = i + 1
          text = `${text.slice(0, -1)} ${(lines[i] ?? '').trim()}`
        }
        stmts.push({ kind_hint: 'pp', text: normWs(text), line: ln, end })
        i += 1
        continue
      }
    }
    if (start === null) start = ln
    buf.push(lines[i] ?? '')
    const current = lines[i] ?? ''
    depth += (current.match(/\{/g) ?? []).length - (current.match(/\}/g) ?? []).length
    if (depth < 0) depth = 0
    if (depth === 0 && s.endsWith(';')) {
      const text = normWs(buf.join(' '))
      stmts.push({ kind_hint: 'decl', text, line: start, end: ln })
      buf = []
      start = null
    }
    i += 1
  }

  const functions: RawFunction[] = []
  const types: RawType[] = []
  const macros: RawMacro[] = []
  const data: RawData[] = []
  for (const stmt of stmts) {
    const t = stmt.text
    const line = stmt.line
    const doc = docFor(comments, line)
    if (stmt.kind_hint === 'pp') {
      const match = /^#\s*define\s+(\w+)(\([^)]*\))?\s*(.*)$/.exec(t)
      if (!match) continue
      const name = match[1] ?? ''
      const params = match[2]
      const value = (match[3] ?? '').trim()
      if (params) {
        macros.push({
          symbol: name,
          kind: 'macro',
          params: params.replace(/^\(/, '').replace(/\)$/, '').replaceAll(' ', ''),
          value,
          line,
          doc,
        })
      } else {
        const constKind = /^\(?\s*-?\d+\s*\)?$|^0x[0-9A-Fa-f]+$/.test(value)
        macros.push({
          symbol: name,
          kind: constKind ? 'const' : 'define',
          value,
          line,
          doc,
        })
      }
      continue
    }
    if (t.startsWith('typedef')) {
      if (/^typedef\s+(struct|enum|union)\b/.test(t)) {
        const nm = /\}\s*(\w+)\s*;$/.exec(t)
        const open = t.indexOf('{')
        const close = t.lastIndexOf('}')
        const body = open >= 0 ? t.slice(open + 1, close) : ''
        const members: string[] = []
        for (const rawMember of body.split(';')) {
          const member = normWs(rawMember)
          if (member && !member.startsWith('/')) members.push(member)
        }
        types.push({
          symbol: nm ? nm[1] ?? '?' : '?',
          kind: t.split(' ')[1] ?? '',
          members,
          line,
          doc,
        })
      } else if (t.includes('(*')) {
        const nm = /\(\s*\*\s*(\w+)\s*\)/.exec(t)
        types.push({
          symbol: nm ? nm[1] ?? '?' : '?',
          kind: 'fn_typedef',
          signature: t.slice('typedef'.length).replace(/;+$/, '').trim(),
          line,
          doc,
        })
      } else {
        const nm = /(\w+)\s*;$/.exec(t)
        types.push({
          symbol: nm ? nm[1] ?? '?' : '?',
          kind: 'typedef',
          signature: t.slice('typedef'.length).replace(/;+$/, '').trim(),
          line,
          doc,
        })
      }
      continue
    }
    if (t.startsWith('extern') && !t.includes('(')) {
      const nm = /(\w+)\s*(\[[^\]]*\])?\s*;$/.exec(t)
      data.push({
        symbol: nm ? nm[1] ?? '?' : '?',
        kind: 'extern_data',
        declaration: t.replace(/;+$/, '').trim(),
        line,
        doc,
      })
      continue
    }
    const match = /^(?:extern\s+)?(?<ret>[^()=]*?[\w*])\s*\b(?<name>\w+)\s*\((?<args>[^()]*)\)\s*;$/.exec(t)
    const ret = match?.groups?.ret ?? ''
    const name = match?.groups?.name ?? ''
    const args = match?.groups?.args ?? ''
    if (match && ret.trim() && !t.includes('=')) {
      functions.push({
        symbol: name,
        kind: 'function',
        return: normWs(ret).replaceAll(' *', ' *').trim(),
        params: normWs(args),
        signature: normWs(t.replace(/;+$/, '')),
        line,
        doc,
      })
    }
  }
  return { functions, types, macros, data }
}

/* ---------------------------------------------------------------- C source analysis */

/** Split top-level definitions and declarations from comment-free source. */
function topLevelItems(clean: string): [string, string, number | null][] {
  const items: [string, string, number | null][] = []
  let depth = 0
  let buf = ''
  let bufStart: number | null = null
  let line = 1
  for (const ch of clean) {
    if (ch === '\n') line += 1
    if (depth === 0) {
      if (ch === ';' || ch === '{' || ch === '}') {
        const text = buf.trim()
        if (text && !text.startsWith('#')) {
          const kept = text.split('\n')
            .filter(part => !part.trim().startsWith('#'))
            .join('\n')
            .trim()
          if (kept) items.push([ch === '{' ? 'def' : 'decl', kept, bufStart])
        }
        buf = ''
        bufStart = null
        if (ch === '{') depth = 1
        continue
      }
      if (bufStart === null && !/\s/.test(ch)) bufStart = line
      buf += ch
    } else if (ch === '{') {
      depth += 1
    } else if (ch === '}') {
      depth -= 1
    }
  }
  return items
}

/** Expand macro-generated function definitions. */
// oxlint-disable-next-line @stylistic/max-len
function macroGeneratedDefs(raw: string): Map<string, { line: number; static: boolean; return: string; params: string; via_macro: string }> {
  const out = new Map<string, { line: number; static: boolean; return: string; params: string; via_macro: string }>()
  const defineFn = /#\s*define\s+(\w+)\((\w+)\)((?:[^\n]*\\\n)*[^\n]*)/g
  for (const match of raw.matchAll(defineFn)) {
    const name = match[1] ?? ''
    const param = match[2] ?? ''
    const body = (match[3] ?? '').replaceAll('\\\n', ' ')
    const pasteRe = new RegExp(`(\\w*)\\s*##\\s*${regexEscape(param)}\\s*##\\s*(\\w*)`, 'g')
    const pastes = [...body.matchAll(pasteRe)].map(item => [item[1] ?? '', item[2] ?? ''] as [string, string])
    const head = body.split('{')[0] ?? ''
    if (pastes.length === 0 || !head.includes('(')) continue
    const isStatic = head.split(/\s+/).includes('static')
    const toks = (head.split('(')[0] ?? '').split(/\s+/).filter(tok => tok && tok !== 'static' && tok !== 'inline')
    const ret = toks.slice(0, -1).join(' ') || 'void'
    const invokeRe = new RegExp(`\\b${regexEscape(name)}\\s*\\(\\s*(\\w+)\\s*\\)`, 'g')
    for (const inv of raw.matchAll(invokeRe)) {
      const lineStart = raw.lastIndexOf('\n', inv.index) + 1
      if (raw.slice(lineStart, inv.index).trimStart().startsWith('#')) continue
      const line = countNewlines(raw, 0, inv.index) + 1
      for (const [pre, suf] of pastes) {
        const gen = `${pre}${inv[1] ?? ''}${suf}`
        if (!out.has(gen)) {
          out.set(gen, {
            line,
            static: isStatic,
            return: ret,
            params: normWs(head.slice(head.indexOf('(') + 1, head.lastIndexOf(')'))),
            via_macro: name,
          })
        }
      }
    }
  }
  return out
}

interface CDef {
  line: number
  static: boolean
  return: string
  params: string
  via_macro?: string
}

/** Extract top-level function definitions (including macro-generated ones). */
function cDefinitions(path: string): Map<string, CDef> {
  const raw = readText(path)
  const { clean: stripped } = stripComments(raw)
  let clean = stripped.split('\n')
    .map(line => (line.trimStart().startsWith('#') ? '' : line))
    .join('\n')
  clean = clean.replace(/^(\s*APP_MODULE\s*\(.*\))\s*$/gm, '$1;')
  const defs = new Map<string, CDef>()
  for (const [name, info] of macroGeneratedDefs(raw)) defs.set(name, info)
  for (const [kind, text, start] of topLevelItems(clean)) {
    if (kind !== 'def' || !text.includes('(') || text.includes('=')) continue
    const head = normWs(text)
    if (/^(typedef|struct|enum|union)\b/.test(head)) continue
    const match = /^(?<pre>.*?[\w*])\s*\b(?<name>\w+)\s*\((?<args>[^()]*)\)$/.exec(head)
    if (!match) continue
    let pre = (match.groups?.pre ?? '').trim()
    if (!pre || ['else', 'return', 'if', 'while', 'for', 'switch'].includes(pre)) continue
    const isStatic = pre.split(/\s+/)[0] === 'static'
    if (isStatic) pre = pre.split(/\s+/).slice(1).join(' ')
    const name = match.groups?.name ?? ''
    if (!defs.has(name)) {
      defs.set(name, {
        line: start ?? 0,
        static: isStatic,
        return: pre,
        params: normWs(match.groups?.args ?? ''),
      })
    }
  }
  return defs
}

const C_SET_FIRST = /lv_subject_(?:set|increment|decrement|copy)\w*\s*\(([^,;]*)/
const C_GET_FIRST = /lv_subject_(?:get|add_observer)\w*\s*\(([^,;]*)/
const C_INIT = /lv_subject_init_\w+\s*\(\s*&\s*(\w+)/
const TABLE_BODY = /=\s*\{([^{};]*)\}/
const ADDR_OF = /&\s*(\w+)/
const INDIRECT_SET = /lv_subject_(?:set|increment|decrement|copy)\w*\s*\(\s*(?!&)[A-Za-z_]/
const INDIRECT_GET = /lv_subject_(?:get|add_observer)\w*\s*\(\s*(?!&)[A-Za-z_]/
const CALL_ADDR = /\b(\w+)\s*\([^;()]*?&\s*(\w+)/
const XML_TAG = /<([\w:]+)\b([^<>]*?)\/?>/s
const XML_ATTR = /([\w-]+)\s*=\s*"([^"]*)"/
const XML_SUBJECT_DECL = /<(int|string|color|float|pointer|subject)\s+name="(\w+)"([^>]*?)\/?>/s
const GEN_EVENT_CB = /lv_obj_add_event_cb\s*\(\s*[^,]+,\s*(\w+)\s*,/
const MODULE_RE = /APP_MODULE\s*\(\s*(\w+)\s*,\s*(\w+)\s*,\s*(\w+|NULL)\s*\)/
const NAV_RE = /\b(nav_(?:route_add|autoclose_add|back_target_add|dialog_close_add))\s*\(([^;]*?)\)\s*;/
const TABLE_DECL = /(\w+)\s*(?:\[[^\]]*\]\s*)*=\s*\{/
const CALLS = /\b(\w+)\s*\(/

/** Collect subject names referenced by pointer-table initializers. */
function tableAddrNames(clean: string, subNames: Set<string>): Set<string> {
  const names = new Set<string>()
  for (const match of findAll(TABLE_BODY, clean)) {
    for (const addr of findAll(ADDR_OF, match[1] ?? '')) {
      const name = addr[1] ?? ''
      if (subNames.has(name)) names.add(name)
    }
  }
  return names
}

/** Walk source files under the given subdirectories in os.walk order. */
function walkFiles(
  root: string,
  exts: Set<string>,
  skipDirs: Set<string>,
  under: string[],
): string[] {
  const out: string[] = []
  const walk = (dir: string): void => {
    let entries: import('node:fs').Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch (_error) {
      // Unreadable directories contribute no files.
      return
    }
    const dirs = entries.filter(entry => entry.isDirectory()).map(entry => entry.name).sort(compareStr)
    const files = entries.filter(entry => entry.isFile()).map(entry => entry.name).sort(compareStr)
    for (const file of files) {
      if (exts.has(extname(file))) out.push(join(dir, file))
    }
    for (const child of dirs) {
      if (skipDirs.has(child)) continue
      walk(join(dir, child))
    }
  }
  for (const base of under) {
    const top = join(root, base)
    if (!isDir(top)) continue
    walk(top)
  }
  return out
}

/** Build the source tree digest used for drift detection. */
function buildDigest(cfg: JsonRecord, rootRaw: string, cwd: string): DigestFull {
  const rootAbs = isAbsolute(rootRaw) ? rootRaw : resolve(cwd, rootRaw)
  const exts = new Set((Array.isArray(cfg.digest_exts) ? cfg.digest_exts : ['.c', '.h', '.xml', '.cmake']).map(String))
  const skip = new Set((Array.isArray(cfg.digest_skip_dirs)
    ? cfg.digest_skip_dirs
    : ['build', 'deps', 'images', 'images_2x_backup', 'fonts']).map(String))
  const roots = (Array.isArray(cfg.digest_roots) ? cfg.digest_roots : ['src', 'ui']).map(String)
  const files = walkFiles(rootAbs, exts, skip, roots)
  const perFile: Record<string, string> = {}
  for (const file of files) perFile[rel(file, rootAbs)] = sha256File(file)
  const keys = Object.keys(perFile).sort(compareStr)
  const tree = sha256Text(keys.map(key => `${perFile[key] ?? ''}  ${key}`).join('\n'))
  return {
    schema: DIGEST_SCHEMA,
    root: rootRaw,
    file_count: keys.length,
    tree_sha256: tree,
    files: perFile,
  }
}

/** Find the enclosing top-level function name for a 1-based line. */
function enclosingFn(spans: [number, string][], line: number): string {
  let name = '<file-scope>'
  for (const [start, fn] of spans) {
    if (start > line) break
    name = fn
  }
  return name
}

/** Find the matching closing brace index. */
function matchingBrace(text: string, index: number): number {
  let depth = 0
  for (let j = index; j < text.length; j += 1) {
    const ch = text[j]
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return j
    }
  }
  return text.length
}

interface WriterSets {
  c: Set<string>
  c_indirect: Set<string>
  xml: Set<string>
  fn: Set<string>
}

interface ReaderSets {
  c: Set<string>
  c_indirect: Set<string>
  xml: Set<string>
}

/** Attribute indirect subject writes at function granularity. */
function attributeIndirect(
  r: string,
  clean: string,
  spans: [number, string][],
  subNames: Set<string>,
  writers: Map<string, WriterSets>,
): void {
  const lineStarts = [0]
  for (let pos = clean.indexOf('\n'); pos >= 0; pos = clean.indexOf('\n', pos + 1)) lineStarts.push(pos + 1)
  const bodies = new Map<string, string>()
  const ranges: [number, number][] = []
  for (const [start, fname] of spans) {
    const lineStart = lineStarts[Math.min(start - 1, lineStarts.length - 1)] ?? 0
    const open = clean.indexOf('{', lineStart)
    if (open < 0) continue
    const close = matchingBrace(clean, open)
    ranges.push([start, countNewlines(clean, 0, close) + 1])
    if (!bodies.has(fname)) bodies.set(fname, clean.slice(open, close + 1))
  }
  const inFn = (line: number): boolean => ranges.some(([a, b]) => a <= line && line <= b)

  const fileTables = new Map<string, Set<string>>()
  for (const match of findAll(TABLE_DECL, clean)) {
    const line = countNewlines(clean, 0, match.index) + 1
    if (inFn(line)) continue
    const end = matchingBrace(clean, match.index + match[0].length - 1)
    const namesT = new Set<string>()
    for (const addr of findAll(ADDR_OF, clean.slice(match.index + match[0].length, end))) {
      const name = addr[1] ?? ''
      if (subNames.has(name)) namesT.add(name)
    }
    if (namesT.size > 0) fileTables.set(match[1] ?? '', namesT)
  }
  const helpers = new Set<string>()
  for (const [fname, body] of bodies) {
    if (INDIRECT_SET.test(body)) helpers.add(fname)
  }
  for (const fname of helpers) {
    const body = bodies.get(fname) ?? ''
    const cand = new Set<string>()
    for (const addr of findAll(ADDR_OF, body)) {
      const name = addr[1] ?? ''
      if (subNames.has(name)) cand.add(name)
    }
    for (const callee of new Set(findAll(CALLS, body).map(match => match[1] ?? ''))) {
      if (callee === fname || !bodies.has(callee)) continue
      for (const addr of findAll(ADDR_OF, bodies.get(callee) ?? '')) {
        const name = addr[1] ?? ''
        if (subNames.has(name)) cand.add(name)
      }
    }
    for (const [variable, namesT] of fileTables) {
      if (new RegExp(`\\b${regexEscape(variable)}\\b`).test(body)) {
        for (const name of namesT) cand.add(name)
      }
    }
    for (const name of cand) {
      const writer = writers.get(name)
      if (!writer) continue
      writer.c_indirect.add(r)
      writer.fn.add(`${r}\u0000${fname}`)
    }
  }
  for (const match of findAll(CALL_ADDR, clean)) {
    const callee = match[1] ?? ''
    const name = match[2] ?? ''
    if (callee.startsWith('lv_subject_') || !subNames.has(name) || !helpers.has(callee)) continue
    const writer = writers.get(name)
    if (!writer) continue
    writer.c_indirect.add(r)
    const line = countNewlines(clean, 0, match.index) + 1
    writer.fn.add(`${r}\u0000${enclosingFn(spans, line)}`)
  }
}

const TRIGGER_KINDS = new Set(['business-in', 'out-command'])

/** Validate the signal-binding table form. */
function checkSignalBinding(
  table: JsonRecord,
  names: Set<string>,
  allSymbols: Set<string>,
  srsText: string,
  errors: JsonRecord[],
  warnings: JsonRecord[],
): JsonRecord {
  const rows = Array.isArray(table.rows) ? table.rows.filter(isRecord) : []
  const covered = new Set<string>()
  for (const row of rows) {
    if (row.ui_entry) covered.add(String(row.ui_entry))
    const code = isRecord(row.code) ? row.code : {}
    const uiEntries = Array.isArray(code.ui_entries) ? code.ui_entries : []
    for (const entry of uiEntries) covered.add(String(entry))
  }
  for (const name of [...names].filter(name => !covered.has(name)).sort(compareStr)) {
    errors.push({ code: 'trigger_unmapped', api: name })
  }
  for (const row of rows) {
    const ue = row.ui_entry ? String(row.ui_entry) : ''
    if (ue && !allSymbols.has(ue)) {
      const withoutUe = new Set(covered)
      withoutUe.delete(ue)
      if (!withoutUe.has(ue)) {
        const code = isRecord(row.code) ? row.code : {}
        const issues = Array.isArray(code.issues) ? code.issues : []
        if (issues.includes('ui_entry_missing')) {
          errors.push({ code: 'trigger_orphan', api: ue, row: row.id })
        }
      }
    }
  }
  let openN = 0
  let todoN = 0
  for (const row of rows) {
    if (row.status === 'bound') {
      const srs = Array.isArray(row.srs) ? row.srs : []
      for (const sid of srs) {
        if (!srsText.includes(`${String(sid)}：`)) {
          errors.push({ code: 'trigger_srs_missing', api: row.id, srs: sid })
        }
      }
    } else if (row.status === 'open') {
      openN += 1
      warnings.push({ code: 'trigger_open', api: row.id, note: row.note ?? '' })
    } else if (row.status === 'todo') {
      todoN += 1
      warnings.push({
        code: 'binding_todo',
        api: row.id,
        name: row.ui_entry || row.bridge_api || row.command || '',
      })
    }
  }
  return { api: names.size, entries: rows.length, open: openN, todo: todoN }
}

/** Check business-input / out-command trigger bindings. */
function checkTriggerMap(
  cfg: JsonRecord,
  api: ApiFact[],
  errors: JsonRecord[],
  warnings: JsonRecord[],
): JsonRecord {
  const bizHeaders = new Set((Array.isArray(cfg.business_input_headers) ? cfg.business_input_headers : []).map(String))
  const names = new Set(api.filter(item => bizHeaders.has(item.header)).map(item => item.symbol))
  const ws = String(cfg._workspace || '.')
  const tpath = pyJoin(ws, String(cfg.trigger_map ?? ''))
  if (!isFile(tpath)) {
    errors.push({ code: 'trigger_map_missing', file: cfg.trigger_map ?? '' })
    return { api: names.size, entries: 0, open: 0 }
  }
  let tmap: JsonRecord
  try {
    const parsed: unknown = JSON.parse(readFileSync(tpath, 'utf8'))
    tmap = isRecord(parsed) ? parsed : {}
  } catch (error) {
    errors.push({ code: 'trigger_map_invalid', error: errorMessage(error) })
    return { api: names.size, entries: 0, open: 0 }
  }
  let srsText = ''
  const srsSources = isRecord(cfg.srs_sources) ? cfg.srs_sources : {}
  for (const key of ['formal', 'implicit']) {
    const spath = pyJoin(ws, String(srsSources[key] ?? ''))
    if (isFile(spath)) srsText += readText(spath)
  }
  if (tmap.schema === 'uiue-signal-binding/v1') {
    return checkSignalBinding(tmap, names, new Set(api.map(item => item.symbol)), srsText, errors, warnings)
  }
  const entries = Array.isArray(tmap.entries) ? tmap.entries.filter(isRecord) : []
  const mapped = new Map<string, JsonRecord[]>()
  for (const entry of entries) {
    const key = String(entry.api ?? '')
    const list = mapped.get(key) ?? []
    list.push(entry)
    mapped.set(key, list)
  }
  for (const name of [...names].filter(name => !mapped.has(name)).sort(compareStr)) {
    errors.push({ code: 'trigger_unmapped', api: name })
  }
  for (const name of [...mapped.keys()].filter(name => !names.has(name)).sort(compareStr)) {
    errors.push({ code: 'trigger_orphan', api: name })
  }
  for (const name of [...mapped.entries()].filter(([, list]) => list.length > 1).map(([key]) => key).sort(compareStr)) {
    errors.push({ code: 'trigger_duplicate', api: name })
  }
  let openN = 0
  for (const entry of entries) {
    if (typeof entry.kind !== 'string' || !TRIGGER_KINDS.has(entry.kind)) {
      errors.push({ code: 'trigger_kind_invalid', api: entry.api, kind: entry.kind })
    }
    const srs = Array.isArray(entry.srs) ? entry.srs : []
    for (const sid of srs) {
      if (!srsText.includes(`${String(sid)}：`)) {
        errors.push({ code: 'trigger_srs_missing', api: entry.api, srs: sid })
      }
    }
    if (entry.status === 'open') {
      openN += 1
      warnings.push({ code: 'trigger_open', api: entry.api, note: entry.note ?? '' })
    }
  }
  return { api: names.size, entries: entries.length, open: openN }
}

/* ---------------------------------------------------------------- extraction */

interface Extracted {
  out: Facts
  errors: JsonRecord[]
  warnings: JsonRecord[]
}

/** Extract all UIUE facts from the configured LVGL project. */
function extract(cfg: JsonRecord, specId: string, cwd: string, rootAbs: string, rootRaw: string): Extracted {
  const tools = String(cfg.tools_root ?? '')
  const rawRoleMap = Array.isArray(cfg.role_map) ? cfg.role_map : []
  const roleMap: [string, string][] = []
  for (const item of rawRoleMap) {
    if (Array.isArray(item) && item.length >= 2) roleMap.push([String(item[0]), String(item[1])])
  }
  const simOnly = new Set((Array.isArray(cfg.simulator_only_symbols) ? cfg.simulator_only_symbols : []).map(String))
  const errors: JsonRecord[] = []
  const warnings: JsonRecord[] = []

  const api: ApiFact[] = []
  const types: FactItem[] = []
  const macros: FactItem[] = []
  const data: FactItem[] = []
  const headers = (Array.isArray(cfg.public_headers) ? cfg.public_headers : []).map(String)
  for (const header of headers) {
    const hp = pyJoin(rootAbs, header)
    if (!isFile(hp)) {
      errors.push({ code: 'missing_public_header', file: header })
      continue
    }
    const { functions, types: tys, macros: mcs, data: dts } = parseHeader(hp)
    for (const fn of functions) {
      const role = roleOf(header, roleMap)
      const item: ApiFact = {
        ...fn,
        header,
        role,
        visibility: simOnly.has(fn.symbol) ? 'simulator-only' : 'public',
      }
      api.push(item)
    }
    for (const type of tys) {
      types.push({ ...type, header, role: roleOf(header, roleMap) })
    }
    for (const macro of mcs) {
      macros.push({ ...macro, header, role: roleOf(header, roleMap) })
    }
    for (const datum of dts) {
      data.push({ ...datum, header, role: roleOf(header, roleMap) })
    }
  }

  const declaredSymbols = new Set(api.map(item => item.symbol))
  const bizHeaders = new Set((Array.isArray(cfg.business_input_headers) ? cfg.business_input_headers : []).map(String))
  const bizApiNames = new Set(api.filter(item => bizHeaders.has(item.header)).map(item => item.symbol))

  const srcFiles = walkFiles(rootAbs, new Set(['.c']), new Set(['build', 'deps', 'images', 'images_2x_backup']), ['src', 'ui'])
  const cDefs = new Map<string, CDef & { file: string }>()
  const fnSpans = new Map<string, [number, string][]>()
  for (const path of srcFiles) {
    if (path.endsWith('_gen.c')) continue
    const r = rel(path, rootAbs)
    const defs = cDefinitions(path)
    const spans = [...defs.entries()]
      .map(([name, info]) => [info.line, name] as [number, string])
      .sort((a, b) => (a[0] - b[0]) || compareStr(a[1], b[1]))
    fnSpans.set(r, spans)
    for (const [name, info] of defs) {
      if (!cDefs.has(name)) cDefs.set(name, { ...info, file: r })
    }
  }

  for (const item of api) {
    const def = cDefs.get(item.symbol)
    if (def === undefined) {
      errors.push({ code: 'public_api_undefined', symbol: item.symbol, header: item.header })
    } else {
      item.defined_in = def.file
      item.defined_line = def.line
    }
    if (!item.doc) warnings.push({ code: 'api_without_doc', symbol: item.symbol })
  }
  for (const symbol of simOnly) {
    if (!cDefs.has(symbol) && !declaredSymbols.has(symbol)) {
      errors.push({ code: 'simulator_only_symbol_missing', symbol })
    }
  }

  const idsSrc = join(rootAbs, 'src', 'app_ids.h')
  const idMacros = new Map<string, { value: number; kind: string }>()
  if (isFile(idsSrc)) {
    for (const match of findAll(/#define\s+(PG|DLG)_(\w+)\s+(-?\d+)/, readText(idsSrc))) {
      idMacros.set(`${match[1] ?? ''}_${match[2] ?? ''}`, {
        value: Number.parseInt(match[3] ?? '0', 10),
        kind: match[1] ?? '',
      })
    }
  } else {
    errors.push({ code: 'missing_public_header', file: 'src/app_ids.h' })
  }
  const pages: PageFact[] = []
  const pagesSrc = join(rootAbs, 'src', 'app_pages.c')
  if (isFile(pagesSrc)) {
    const text = readText(pagesSrc)
    // oxlint-disable-next-line @stylistic/max-len
    const rowRe = /\{\s*"(p\d{2}_\d{2})"\s*,\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*"([^"]*)"\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(-?\d+)\s*,\s*(-?\d+)\s*\}/g
    let idx = 0
    for (const match of text.matchAll(rowRe)) {
      const name = match[1] ?? ''
      const nav = Number.parseInt(match[2] ?? '0', 10)
      const dlg = Number.parseInt(match[3] ?? '0', 10)
      const home = Number.parseInt(match[4] ?? '0', 10)
      const title = match[5] ?? ''
      const up = name.toUpperCase()
      const pg = idMacros.get(`PG_${up}`)
      const dg = idMacros.get(`DLG_${up}`)
      let kind: string
      if (nav === 0 && dlg === 0) kind = 'home-pager'
      else if (dlg !== 0) kind = 'dialog'
      else kind = 'page'
      if (pg && pg.value !== nav) {
        errors.push({ code: 'page_id_value_mismatch', row: name, macro: `PG_${up}`, macro_value: pg.value, row_nav: nav })
      }
      if (dg && dg.value !== dlg) {
        errors.push({ code: 'page_id_value_mismatch', row: name, macro: `DLG_${up}`, macro_value: dg.value, row_dlg: dlg })
      }
      if (kind !== 'home-pager' && !pg && !dg) {
        warnings.push({ code: 'page_row_without_id', row: name })
      }
      pages.push({
        name,
        nav,
        dlg,
        home_page: home,
        title,
        title_show: Number.parseInt(match[6] ?? '0', 10),
        dock_show: Number.parseInt(match[7] ?? '0', 10),
        bg_kind: Number.parseInt(match[8] ?? '0', 10),
        audio_src: Number.parseInt(match[9] ?? '0', 10),
        walk: Number.parseInt(match[10] ?? '0', 10),
        row_index: idx,
        line: countNewlines(text, 0, match.index) + 1,
        page_id: pg ? `PG_${up}` : null,
        dialog_id: dg ? `DLG_${up}` : null,
        kind,
      })
      idx += 1
    }
  } else {
    errors.push({ code: 'missing_public_header', file: 'src/app_pages.c' })
  }
  if (pages.length === 0) errors.push({ code: 'pages_empty' })

  const subjects: SubjectFact[] = []
  const glPath = join(rootAbs, 'ui', 'globals.xml')
  const uiGenPath = join(rootAbs, 'ui', 'ui_gen.c')
  if (isFile(glPath)) {
    const gl = readText(glPath)
    const block = /<subjects>([\s\S]*?)<\/subjects>/.exec(gl)
    let lastNote = ''
    if (block) {
      const body = block[1] ?? ''
      const bodyStart = block.index + (block[0].indexOf('>') + 1)
      const tokenRe = new RegExp(`<!--([\\s\\S]*?)-->|${XML_SUBJECT_DECL.source}`, 'gs')
      for (const match of body.matchAll(tokenRe)) {
        if (match[1] !== undefined) {
          lastNote = normWs(match[1])
          continue
        }
        const kind = match[2] ?? ''
        const name = match[3] ?? ''
        const attrs = match[4] ?? ''
        const value = /value="([^"]*)"/.exec(attrs)
        subjects.push({
          name,
          type: kind,
          default: value ? value[1] ?? '' : '',
          note: lastNote,
          line: countNewlines(gl, 0, bodyStart + match.index) + 1,
        })
        lastNote = ''
      }
    }
  } else if (isFile(uiGenPath)) {
    const gen = readText(uiGenPath)
    const initRe = /lv_subject_init_(int|string|color|float|pointer)\s*\(\s*&\s*(\w+)\s*(?:,\s*([^;]*))?\)\s*;/g
    for (const match of gen.matchAll(initRe)) {
      const kind = match[1] ?? ''
      const name = match[2] ?? ''
      const args = match[3] ?? ''
      const parts = args.split(',').map(part => part.trim())
      const lastPart = parts[parts.length - 1] ?? ''
      const defaultVal = parts.length > 0 && lastPart ? lastPart.replace(/^"+|"+$/g, '') : ''
      subjects.push({
        name,
        type: kind,
        default: defaultVal,
        note: 'ui_gen.c',
        line: countNewlines(gen, 0, match.index) + 1,
      })
    }
  }
  const subNames = new Set(subjects.map(item => item.name))

  const writers = new Map<string, WriterSets>()
  const readers = new Map<string, ReaderSets>()
  for (const name of subNames) {
    writers.set(name, { c: new Set(), c_indirect: new Set(), xml: new Set(), fn: new Set() })
    readers.set(name, { c: new Set(), c_indirect: new Set(), xml: new Set() })
  }
  const cbXmlRefs = new Map<string, Set<string>>()
  const genCbRefs = new Map<string, Set<string>>()
  const addMapSet = (map: Map<string, Set<string>>, key: string, value: string): void => {
    const set = map.get(key) ?? new Set<string>()
    set.add(value)
    map.set(key, set)
  }

  for (const path of srcFiles) {
    const r = rel(path, rootAbs)
    const { clean } = stripComments(readText(path))
    for (const match of findAll(C_SET_FIRST, clean)) {
      const fn = enclosingFn(fnSpans.get(r) ?? [], countNewlines(clean, 0, match.index) + 1)
      for (const addr of findAll(ADDR_OF, match[1] ?? '')) {
        const name = addr[1] ?? ''
        const writer = writers.get(name)
        if (!writer) continue
        writer.c.add(r)
        writer.fn.add(`${r}\u0000${fn}`)
      }
    }
    for (const match of findAll(C_GET_FIRST, clean)) {
      for (const addr of findAll(ADDR_OF, match[1] ?? '')) {
        const name = addr[1] ?? ''
        const reader = readers.get(name)
        if (reader) reader.c.add(r)
      }
    }
    let addrNames: Set<string>
    if (r.startsWith('ui/')) {
      addrNames = new Set()
    } else {
      const callAddr = new Set<string>()
      for (const match of findAll(CALL_ADDR, clean)) {
        const callee = match[1] ?? ''
        const name = match[2] ?? ''
        if (!callee.startsWith('lv_subject_') && subNames.has(name)) callAddr.add(name)
      }
      addrNames = new Set([...tableAddrNames(clean, subNames), ...callAddr])
    }
    if (!r.startsWith('ui/')) {
      attributeIndirect(r, clean, fnSpans.get(r) ?? [], subNames, writers)
    }
    if (addrNames.size > 0 && INDIRECT_GET.test(clean)) {
      for (const name of addrNames) {
        readers.get(name)?.c_indirect.add(r)
      }
    }
    if (path.endsWith('_gen.c')) {
      for (const match of findAll(GEN_EVENT_CB, clean)) {
        addMapSet(genCbRefs, match[1] ?? '', r)
      }
    }
  }

  const xmlFiles = walkFiles(rootAbs, new Set(['.xml']), new Set(['build', 'deps', 'images', 'images_2x_backup', 'fonts']), ['ui'])
  for (const path of xmlFiles) {
    const r = rel(path, rootAbs)
    const text = readText(path)
    for (const match of findAll(XML_TAG, text)) {
      const tag = match[1] ?? ''
      const attrs = new Map<string, string>()
      for (const attr of findAll(XML_ATTR, match[2] ?? '')) attrs.set(attr[1] ?? '', attr[2] ?? '')
      const callback = attrs.get('callback')
      if (callback !== undefined) addMapSet(cbXmlRefs, callback, r)
      for (const [attribute, value] of attrs) {
        if (attribute === 'subject' && subNames.has(value)) {
          if (tag.startsWith('subject_') && tag.endsWith('_event')) writers.get(value)?.xml.add(r)
          else readers.get(value)?.xml.add(r)
        } else if (attribute === 'bind_value' && subNames.has(value)) {
          writers.get(value)?.xml.add(r)
        } else if (attribute.startsWith('bind_') && attribute !== 'bind_value' && subNames.has(value)) {
          readers.get(value)?.xml.add(r)
        }
      }
    }
  }

  const initNames = new Set<string>()
  if (isFile(uiGenPath)) {
    for (const match of findAll(C_INIT, readText(uiGenPath))) initNames.add(match[1] ?? '')
  }
  for (const subject of subjects) {
    const n = subject.name
    const writer = writers.get(n)
    const reader = readers.get(n)
    if (!writer || !reader) continue
    const cw = [...writer.c].sort(compareStr)
    const cwi = [...writer.c_indirect].sort(compareStr)
    const cr = [...reader.c].sort(compareStr)
    const cri = [...reader.c_indirect].sort(compareStr)
    const xw = [...writer.xml].sort(compareStr)
    const xr = [...reader.xml].sort(compareStr)
    const fnPairs: [string, string][] = []
    for (const key of writer.fn) {
      const sep = key.indexOf('\u0000')
      fnPairs.push([key.slice(0, sep), key.slice(sep + 1)])
    }
    const bizW = [...new Set(fnPairs.filter(([, fn]) => bizApiNames.has(fn))
      .map(([file, fn]) => `${file}:${fn}`))].sort(compareStr)
    const uiW = [...new Set([
      ...fnPairs.filter(([, fn]) => !bizApiNames.has(fn)).map(([file, fn]) => `${file}:${fn}`),
      ...xw.map(file => `${file}:(xml)`),
    ])].sort(compareStr)
    subject.writers = { c: cw, c_indirect: cwi, xml: xw, business_entry: bizW, ui: uiW }
    subject.readers = { c: cr, c_indirect: cri, xml: xr }
    let direction: string
    let source: string
    if (uiW.length > 0) {
      direction = 'ui-written'
      source = `UI 树内写入（${uiW.slice(0, 4).join(', ')}）：交互态或仿真数据；产品来源须按 writer 判定`
      if (bizW.length > 0) {
        warnings.push({ code: 'subject_written_by_ui_and_business', subject: n, business: bizW, ui: uiW })
      }
    } else if (bizW.length > 0) {
      direction = 'business-in'
      source = `业务入口写入（${bizW.join(', ')}）`
    } else {
      direction = 'business-in'
      source = 'UI 树内无写入者：产品侧由 HMI-Model 从业务链路喂入'
    }
    subject.direction = direction
    subject.product_source = source
    if (direction === 'business-in') subject.role = 'HMI-Model'
    else subject.role = uiW.length > 0 ? roleOf((uiW[0] ?? '').split(':')[0] ?? '', roleMap) : 'HMI-View'
    if (!initNames.has(n)) warnings.push({ code: 'subject_without_c_init', subject: n })
    if (!(cr.length > 0 || cri.length > 0 || xr.length > 0)) warnings.push({ code: 'subject_unread', subject: n })
  }

  const cbNames = [...new Set([...cbXmlRefs.keys(), ...genCbRefs.keys()])].sort(compareStr)
  const callbacks: CallbackFact[] = []
  for (const name of cbNames) {
    const def = cDefs.get(name)
    const entry: CallbackFact = {
      symbol: name,
      xml_refs: [...(cbXmlRefs.get(name) ?? [])].sort(compareStr),
      gen_c_refs: [...(genCbRefs.get(name) ?? [])].sort(compareStr),
    }
    if (def === undefined) {
      entry.defined_in = null
      errors.push({
        code: 'xml_callback_undefined',
        symbol: name,
        refs: [...entry.xml_refs, ...entry.gen_c_refs.slice(0, 3)],
      })
    } else {
      entry.defined_in = def.file
      entry.defined_line = def.line
      entry.static = def.static
      entry.role = roleOf(def.file, roleMap)
      if (def.static) {
        errors.push({ code: 'xml_callback_static', symbol: name, defined_in: def.file })
      }
    }
    callbacks.push(entry)
  }

  const modules: ModuleFact[] = []
  for (const path of walkFiles(rootAbs, new Set(['.c']), new Set(['build', 'deps']), ['src'])) {
    const r = rel(path, rootAbs)
    const text = readText(path)
    const { clean } = stripComments(text)
    const navs: NavRegistration[] = []
    for (const match of findAll(NAV_RE, clean)) {
      navs.push({
        fn: match[1] ?? '',
        args: normWs(match[2] ?? ''),
        line: countNewlines(clean, 0, match.index) + 1,
      })
    }
    const seen = new Map<string, ModuleFact>()
    for (const match of findAll(MODULE_RE, clean)) {
      const domain = match[1] ?? ''
      const init = match[2] ?? ''
      const keyFn = match[3] ?? ''
      const previous = seen.get(domain)
      if (previous !== undefined) {
        if (previous.key === null && keyFn !== 'NULL') {
          previous.key = keyFn
          previous.key_visibility = 'simulator-only'
        }
        continue
      }
      const module: ModuleFact = {
        domain,
        init,
        key: keyFn === 'NULL' ? null : keyFn,
        source: r,
        line: countNewlines(clean, 0, match.index) + 1,
        key_visibility: keyFn !== 'NULL' ? 'simulator-only' : 'none',
        nav_registrations: navs,
        role: 'HMI-Control',
      }
      seen.set(domain, module)
      modules.push(module)
    }
  }
  if (modules.length === 0) errors.push({ code: 'no_module_registration' })

  const toolsBase = tools ? (isAbsolute(tools) ? tools : resolve(cwd, tools)) : cwd
  const listGroups = (dir: string): string[] => {
    if (!isDir(dir)) return []
    return readdirSync(dir)
      .filter(name => name.endsWith('.md'))
      .map(name => name.slice(0, -3))
      .sort(compareStr)
  }
  const clGroups = listGroups(join(toolsBase, 'ue_checklist'))
  const doneGroups = listGroups(join(toolsBase, 'ue_done'))
  const ueMissing = clGroups.filter(group => !doneGroups.includes(group))
  if (ueMissing.length > 0) warnings.push({ code: 'ue_done_missing_groups', groups: ueMissing })
  const coverage: CoverageFact = {
    pages_total: pages.length,
    dialog_rows: pages.filter(row => row.dlg !== 0).length,
    modules_total: modules.length,
    modules: modules.map(module => module.domain),
    ue_checklist_groups: clGroups,
    ue_done_groups: doneGroups,
    ue_done_missing_groups: ueMissing,
    generated_component_headers: walkFiles(rootAbs, new Set(['.h']), new Set(['build', 'deps']), ['ui'])
      .filter(path => path.endsWith('_gen.h')).length,
  }

  const internal: FactItem[] = []
  for (const path of walkFiles(rootAbs, new Set(['.h']), new Set(['build', 'deps']), ['ui'])) {
    if (!path.endsWith('_gen.h')) continue
    const text = readText(path)
    for (const match of findAll(/^(?:lv_obj_t\s*\*\s*|void\s+)(\w+_create)\s*\(/m, text)) {
      internal.push({ symbol: match[1] ?? '', header: rel(path, rootAbs), visibility: 'internal-generated' })
    }
  }

  const triggerStats = checkTriggerMap(cfg, api, errors, warnings)
  const out: Facts = {
    schema: SCHEMA,
    trigger_map: triggerStats,
    track: String(cfg.track ?? 'mpu'),
    spec_id: specId,
    source: {
      label: String(cfg.label ?? ''),
      lvgl_project_root: rootRaw,
      tools_root: tools,
      vcs: 'none（非 git 工程，以 digest 摘要为版本锚）',
    },
    extracted_at: nowStr(),
    extractor: 'uiue_api_extract.py',
    public_headers: headers,
    api,
    types,
    macros,
    data,
    internal_generated_symbols: internal,
    pages,
    subjects,
    callbacks,
    modules,
    coverage,
  }
  return { out, errors, warnings }
}

/** Assign stable IDs to extracted fact items. */
function assignIds(out: Facts): void {
  const seen = new Set<string>()
  const put = (prefix: string, items: FactItem[], key = 'symbol'): void => {
    for (const item of items) {
      const raw = key in item ? item[key] : item.name
      const base = `UIF-${prefix}-${pyStr(raw)}`
      if (seen.has(base)) throw new Error(`duplicate fact id ${base}`)
      seen.add(base)
      item.id = base
    }
  }
  put('API', out.api)
  put('TYPE', out.types)
  put('MAC', out.macros)
  put('DATA', out.data)
  put('PAGE', out.pages, 'name')
  put('SUB', out.subjects, 'name')
  put('CB', out.callbacks)
  put('MOD', out.modules, 'domain')
  put('GEN', out.internal_generated_symbols)
}

const FACT_KEYS = ['api', 'types', 'macros', 'data', 'pages', 'subjects', 'callbacks', 'modules', 'internal_generated_symbols']
const DERIVED_RE = /uiue-api-facts:(UIF-[A-Za-z]+-[A-Za-z0-9_.]+)/

/** Validate UIUE-sourced decisions in sw-if-plan.json. */
function checkPlan(facts: JsonRecord, plan: JsonRecord): JsonRecord {
  const byId = new Map<string, JsonRecord>()
  for (const key of FACT_KEYS) {
    const list = Array.isArray(facts[key]) ? facts[key] : []
    for (const rawItem of list) {
      if (!isRecord(rawItem)) continue
      if (typeof rawItem.id === 'string') byId.set(rawItem.id, rawItem)
    }
  }
  const errors: JsonRecord[] = []
  const warnings: JsonRecord[] = []
  let refs = 0
  const modules = Array.isArray(plan.modules) ? plan.modules : []
  for (const rawModule of modules) {
    const module = isRecord(rawModule) ? rawModule : {}
    const mname = String(module.module_name ?? '')
    const decisions = Array.isArray(module.public_api_decisions) ? module.public_api_decisions : []
    for (const rawDecision of decisions) {
      const decision = isRecord(rawDecision) ? rawDecision : {}
      let derivedFrom = decision.derived_from || ''
      if (Array.isArray(derivedFrom)) derivedFrom = derivedFrom.map(item => String(item)).join(' ')
      const match = DERIVED_RE.exec(String(derivedFrom))
      if (!match) continue
      refs += 1
      const fid = match[1] ?? ''
      const apiName = String(decision.api_name ?? '')
      const base: JsonRecord = { module: mname, api_name: apiName, fact_id: fid }
      const item = byId.get(fid)
      if (!item) {
        errors.push({ ...base, code: 'uiue_fact_unknown' })
        continue
      }
      const bindings = isRecord(facts.bindings) ? facts.bindings : {}
      const excluded = isRecord(bindings.excluded) ? bindings.excluded : {}
      const simExcluded = Array.isArray(excluded.simulator_only) ? excluded.simulator_only : []
      if (item.visibility === 'simulator-only' || simExcluded.includes(fid)) {
        errors.push({ ...base, code: 'uiue_fact_simulator_only' })
      }
      const sym = item.symbol || item.name
      if (apiName !== String(sym ?? '')) {
        errors.push({ ...base, code: 'uiue_api_name_mismatch', fact_symbol: sym ?? null })
      }
      if (!['retain', 'evolve', 'new'].includes(String(decision.decision))) {
        errors.push({ ...base, code: 'uiue_decision_invalid', decision: decision.decision ?? null })
      }
      for (const binding of Object.values(bindings)) {
        if (!isRecord(binding) || binding.arch_module !== mname) continue
        const ids = Array.isArray(binding.fact_ids) ? binding.fact_ids : []
        if (!ids.includes(fid)) warnings.push({ ...base, code: 'uiue_fact_outside_binding' })
      }
    }
  }
  const status = errors.length > 0 ? 'fail' : (refs > 0 ? 'pass' : 'no-uiue-refs')
  return { status, uiue_decision_refs: refs, errors, warnings }
}

/** Build the sidecar UIUE API contract document. */
function contractDoc(out: Facts, factsPath: string, specId: string): JsonRecord {
  if (!out.digest || !out.validation || !out.bindings) throw new Error('facts incomplete')
  return {
    schema: 'uiue-api-contract/v1',
    spec_id: specId,
    track: out.track,
    facts: factsPath,
    facts_schema: out.schema,
    facts_tree_sha256: out.digest.tree_sha256,
    facts_digest_file: out.digest.digest_file,
    extracted_at: out.extracted_at,
    validation: {
      status: out.validation.status,
      error_count: out.validation.errors.length,
      warning_count: out.validation.warnings.length,
    },
    bindings: out.bindings,
    consumer_rules: [
      '落码/规划只能引用 bindings 中的 fact_ids；excluded 内的符号不得进入产品代码',
      'facts_tree_sha256 与源工程不一致 → 先重跑 arch-if 的 if-plan 步提取，禁止沿用旧事实',
      'validation.status != pass → UIUE 模块停止规划（Gate block）',
    ],
  }
}

/** Build candidate fact bindings per architecture role. */
function buildBindings(out: Facts): BindingsFact {
  const pub = out.api.filter(item => item.visibility === 'public')
  const viewIds = sortedIds([
    ...pub.filter(item => item.role === 'HMI-View').map(item => item.id),
    ...out.types.filter(item => item.role === 'HMI-View').map(item => item.id),
    ...out.macros.filter(item => item.kind === 'const').map(item => item.id),
    ...out.pages.map(item => item.id),
    ...out.subjects.filter(item => item.role === 'HMI-View').map(item => item.id),
  ])
  const controlIds = sortedIds([
    ...pub.filter(item => item.role === 'HMI-Control').map(item => item.id),
    ...out.modules.map(item => item.id),
    ...out.subjects.filter(item => item.role === 'HMI-Control').map(item => item.id),
  ])
  const modelIds = sortedIds([
    ...out.subjects.filter(item => item.direction === 'business-in').map(item => item.id),
    ...pub.filter(item => item.role === 'HMI-Model').map(item => item.id),
    ...out.types.filter(item => item.role === 'HMI-Model').map(item => item.id),
  ])
  return {
    'HMI-View': { arch_module: 'HMI-View', fact_ids: viewIds },
    'HMI-Control': { arch_module: 'HMI-Control', fact_ids: controlIds },
    'HMI-Model': { arch_module: 'HMI-Model', fact_ids: modelIds },
    excluded: {
      simulator_only: sortedIds(out.api.filter(item => item.visibility === 'simulator-only').map(item => item.id)),
      xml_callbacks_internal: sortedIds(out.callbacks.map(item => item.id)),
      internal_generated: sortedIds(out.internal_generated_symbols.map(item => `UIF-GEN-${item.symbol ?? ''}`)),
    },
  }
}

/** Sort and deduplicate optional-ID lists. */
function sortedIds(values: (string | undefined)[]): string[] {
  return [...new Set(values.filter((value): value is string => typeof value === 'string'))].sort(compareStr)
}

/** Look up a writable role binding by name. */
function roleBinding(bindings: BindingsFact, key: unknown): { fact_ids: string[] } | undefined {
  if (key === 'HMI-View') return bindings['HMI-View']
  if (key === 'HMI-Control') return bindings['HMI-Control']
  if (key === 'HMI-Model') return bindings['HMI-Model']
  return undefined
}

/** Apply manual binding overlay moves and srs_alignment. */
function applyOverlay(out: Facts, overlay: JsonRecord): JsonRecord[] {
  if (!out.bindings) throw new Error('bindings missing')
  const errors: JsonRecord[] = []
  const moves = Array.isArray(overlay.moves) ? overlay.moves : []
  for (const rawMove of moves) {
    const move = isRecord(rawMove) ? rawMove : {}
    const src = roleBinding(out.bindings, move.from)
    const dst = roleBinding(out.bindings, move.to)
    if (!src || !dst) {
      errors.push({
        code: 'uiue_overlay_binding_unknown',
        from: move.from ?? null,
        to: move.to ?? null,
      })
      continue
    }
    const factIds = Array.isArray(move.fact_ids) ? move.fact_ids : []
    for (const rawId of factIds) {
      const fid = String(rawId)
      const index = src.fact_ids.indexOf(fid)
      if (index < 0) {
        errors.push({ code: 'uiue_overlay_stale', fact_id: fid, from: move.from ?? null })
        continue
      }
      src.fact_ids.splice(index, 1)
      dst.fact_ids = [...new Set([...dst.fact_ids, fid])].sort(compareStr)
    }
  }
  if (overlay.srs_alignment !== undefined && overlay.srs_alignment !== null) {
    out.srs_alignment = overlay.srs_alignment
  }
  return errors
}

/** Finalize validation and digest sections. */
function finalize(out: Facts, errors: JsonRecord[], warnings: JsonRecord[], digest: DigestFull): Facts {
  out.validation = {
    status: errors.length > 0 ? 'fail' : 'pass',
    errors,
    warnings,
    counts: {
      api: out.api.length,
      public_api: out.api.filter(item => item.visibility === 'public').length,
      simulator_only_api: out.api.filter(item => item.visibility === 'simulator-only').length,
      types: out.types.length,
      macros: out.macros.length,
      pages: out.pages.length,
      subjects: out.subjects.length,
      callbacks: out.callbacks.length,
      modules: out.modules.length,
    },
  }
  out.digest = {
    tree_sha256: digest.tree_sha256,
    file_count: digest.file_count,
    digest_file: 'uiue-api-digest.json',
  }
  return out
}

/* ---------------------------------------------------------------- markdown render */

/** Render the human-readable facts markdown. */
function renderMd(out: Facts): string {
  if (!out.validation || !out.digest || !out.bindings) throw new Error('facts incomplete')
  const v = out.validation
  const c = v.counts
  const digest = out.digest
  const bindings = out.bindings
  const lines: string[] = []
  lines.push(`# UIUE 接口事实包（${out.source.label || 'UIUE 工程'} · ${out.track}）`)
  lines.push('')
  lines.push(`> 机械生成，禁止手工编辑。提取器 \`uiue_api_extract.py\`；源摘要 tree_sha256=\`${digest.tree_sha256.slice(0, 16)}…\`（${digest.file_count} 文件）。`)
  lines.push(`> 生成时间：${out.extracted_at} · spec_id：${out.spec_id} · 校验：**${v.status}**（error ${v.errors.length} / warning ${v.warnings.length}）`)
  lines.push('')
  lines.push('## 一、摘要')
  lines.push('')
  lines.push('| 项 | 数量 | 说明 |')
  lines.push('|---|---|---|')
  lines.push(`| 公共 API（public） | ${c.public_api ?? 0} | 产品侧可调用的头文件函数（\`src/app_ctrl.h\` / \`nav_ctrl.h\` / \`status_ctrl.h\` / \`app_pages.h\` / \`ui.h\`） |`)
  lines.push(`| 模拟器专用 API | ${c.simulator_only_api ?? 0} | 测试钩子 / 模拟器按键，**不进产品接口** |`)
  lines.push(`| 类型 / 宏 / 数据 | ${c.types ?? 0} / ${c.macros ?? 0} / ${out.data.length} | typedef·struct / #define 常量与函数式宏 / extern 数据 |`)
  lines.push(`| 页表行 | ${c.pages ?? 0} | 其中弹窗行 ${out.coverage.dialog_rows}（dlg≠0） |`)
  lines.push(`| subject | ${c.subjects ?? 0} | 数据契约（读写者见第四节） |`)
  lines.push(`| XML 回调 | ${c.callbacks ?? 0} | 须全部有非 static 定义，见第五节 |`)
  lines.push(`| APP_MODULE 注册 | ${c.modules ?? 0} | 域控制器（HMI-Control 单元） |`)
  lines.push('')
  lines.push('## 二、公共 API（HMI 角色映射）')
  lines.push('')
  lines.push('| 稳定 ID | 符号 | 签名 | 头文件:行 | 定义位置 | 可见性 | 角色 | 说明 |')
  lines.push('|---|---|---|---|---|---|---|---|')
  for (const item of out.api) {
    lines.push(`| \`${item.id ?? ''}\` | \`${item.symbol}\` | \`${item.signature.replaceAll('|', '\\|')}\` | ${item.header}:${item.line} | ${item.defined_in ?? '未定义'}:${item.defined_line ?? ''} | ${item.visibility} | ${item.role} | ${shortText(item.doc)} |`)
  }
  lines.push('')
  lines.push('## 三、类型 / 页 ID / 页表')
  lines.push('')
  lines.push('### 类型')
  lines.push('')
  for (const item of out.types) {
    lines.push(`- \`${item.id ?? ''}\`（${String(item.kind ?? '')}，${String(item.header ?? '')}:${String(item.line ?? 0)}，${String(item.role ?? '')}）${shortText(item.doc)}`)
  }
  lines.push('')
  lines.push('### 页 ID 宏（PG_* nav 值 / DLG_* dlg 值）')
  lines.push('')
  const ids = out.macros.filter(item => item.kind === 'const')
  lines.push(ids.map(item => `\`${String(item.symbol ?? '')}\`=${String(item.value ?? '')}`).join(', '))
  lines.push('')
  lines.push('### 页表（pages）')
  lines.push('')
  lines.push('| 稳定 ID | 设计帧 | nav | dlg | 页 ID 宏 | 标题 | 框架态(标题/dock/背景) | walk |')
  lines.push('|---|---|---|---|---|---|---|---|')
  for (const page of out.pages) {
    lines.push(`| \`${page.id ?? ''}\` | ${page.name} | ${page.nav} | ${page.dlg} | ${page.page_id || page.dialog_id || '—'} | ${page.title || '—'} | ${page.title_show}/${page.dock_show}/${page.bg_kind} | ${page.walk} |`)
  }
  lines.push('')
  lines.push('## 四、subject 契约（读写者）')
  lines.push('')
  lines.push('| 稳定 ID | subject | 类型 | 默认 | 方向 | 角色 | C 写入者 | XML 写入者 | 读取者（C/XML 计数） | 产品侧来源 |')
  lines.push('|---|---|---|---|---|---|---|---|---|---|')
  for (const subject of out.subjects) {
    const writer = subject.writers ?? { c: [], c_indirect: [], xml: [], business_entry: [], ui: [] }
    const reader = subject.readers ?? { c: [], c_indirect: [], xml: [] }
    const wcParts = [...writer.c, ...writer.c_indirect.map(file => `${file}（间接）`)]
    const wc = wcParts.join(', ') || '—'
    lines.push(`| \`UIF-SUB-${subject.name}\` | \`${subject.name}\` | ${subject.type} | ${subject.default || '—'} | ${subject.direction ?? ''} | ${subject.role ?? ''} | ${wc} | ${writer.xml.length} | ${reader.c.length}+${reader.c_indirect.length} / ${reader.xml.length} | ${subject.product_source ?? ''} |`)
  }
  lines.push('')
  lines.push('## 五、XML 回调（链接期正确性）')
  lines.push('')
  lines.push('| 稳定 ID | 回调 | 定义位置 | static | XML 引用数 | 生成 C 引用 | 角色 |')
  lines.push('|---|---|---|---|---|---|---|')
  for (const cb of out.callbacks) {
    const position = cb.defined_in ? `${cb.defined_in}:${cb.defined_line ?? ''}` : '**未定义**'
    const staticText = cb.static === undefined ? '—' : pyStr(cb.static)
    lines.push(`| \`UIF-CB-${cb.symbol}\` | \`${cb.symbol}\` | ${position} | ${staticText} | ${cb.xml_refs.length} | ${cb.gen_c_refs.length} | ${cb.role ?? '—'} |`)
  }
  lines.push('')
  lines.push('## 六、域控制器注册（APP_MODULE）与路由')
  lines.push('')
  lines.push('| 稳定 ID | 域 | init | key（模拟器） | 源文件:行 | nav 注册 |')
  lines.push('|---|---|---|---|---|---|')
  for (const module of out.modules) {
    const navs = module.nav_registrations.map(nav => `${nav.fn}(${nav.args})`).join('; ') || '—'
    const keyText = module.key ? `\`${module.key}\`（simulator-only）` : '—'
    lines.push(`| \`UIF-MOD-${module.domain}\` | ${module.domain} | \`${module.init}\` | ${keyText} | ${module.source}:${module.line} | ${navs.replaceAll('|', '\\|')} |`)
  }
  lines.push('')
  lines.push('## 七、覆盖度与完成证据')
  lines.push('')
  const cv = out.coverage
  lines.push(`- ue_checklist 分组 ${cv.ue_checklist_groups.length}：${cv.ue_checklist_groups.join(', ')}`)
  lines.push(`- ue_done（完成证据）分组 ${cv.ue_done_groups.length}：${cv.ue_done_groups.join(', ')}`)
  lines.push(`- **缺 ue_done 证据的分组 ${cv.ue_done_missing_groups.length}**：${cv.ue_done_missing_groups.join(', ') || '无'}（完成度以 ue_checklist 逐行复核为准，未复核的域不得据此判定 done）`)
  lines.push(`- 生成件组件头（*_gen.h，内部，不进 IF）：${cv.generated_component_headers}`)
  lines.push('')
  lines.push('## 八、arch 角色绑定（规划 / IF-MOD / 落码的候选集合）')
  lines.push('')
  lines.push('| 绑定 | arch 模块 | 候选事实数 | 说明 |')
  lines.push('|---|---|---|---|')
  const notes: Record<string, string> = {
    'HMI-View': '公共 API（nav/app/ui 入口）+ 类型 + 页 ID 常量 + 页表 + View 角色 subject',
    'HMI-Control': '公共 API（status）+ APP_MODULE 域注册 + Control 角色 subject',
    'HMI-Model': '产品侧由业务喂入的 subject（数据契约，无 UI 树内写入者）',
  }
  for (const role of ['HMI-View', 'HMI-Control', 'HMI-Model'] as const) {
    const binding = bindings[role]
    lines.push(`| ${role} | ${binding.arch_module} | ${binding.fact_ids.length} | ${notes[role] ?? ''} |`)
  }
  const excluded = bindings.excluded
  lines.push('')
  lines.push(`不进绑定：模拟器专用 ${excluded.simulator_only.length}（${excluded.simulator_only.map(item => item.replace('UIF-API-', '')).join(', ')}）；XML 回调 ${excluded.xml_callbacks_internal.length}（UI 内部接线）；生成件组件工厂 ${excluded.internal_generated.length}（internal）。`)
  lines.push('')
  lines.push('## 九、校验')
  lines.push('')
  if (v.errors.length === 0 && v.warnings.length === 0) lines.push('- 无 error、无 warning')
  for (const error of v.errors) {
    const rest: JsonRecord = {}
    for (const [key, value] of Object.entries(error)) if (key !== 'code') rest[key] = value
    lines.push(`- ❌ \`${String(error.code ?? '')}\` ${pyJsonCompact(rest)}`)
  }
  for (const warning of v.warnings.slice(0, 60)) {
    const rest: JsonRecord = {}
    for (const [key, value] of Object.entries(warning)) if (key !== 'code') rest[key] = value
    lines.push(`- ⚠ \`${String(warning.code ?? '')}\` ${pyJsonCompact(rest)}`)
  }
  if (v.warnings.length > 60) lines.push(`- …（其余 ${v.warnings.length - 60} 条 warning 见 JSON）`)
  lines.push('')
  return lines.join('\n')
}

/* ---------------------------------------------------------------- entrypoints */

/** Load and validate the extraction config. */
function loadConfig(configPath: string): JsonRecord {
  const parsed: unknown = JSON.parse(readFileSync(configPath, 'utf8'))
  const cfg = isRecord(parsed) ? parsed : {}
  if (cfg.schema !== CONFIG_SCHEMA) {
    throw new Error(`config schema mismatch: ${String(cfg.schema)}`)
  }
  cfg._workspace = dirname(dirname(dirname(configPath)))
  return cfg
}

/** Compare the recorded source digest against the current tree. */
function checkDrift(cfg: JsonRecord, factsPath: string, cwd: string, rootRaw: string): ScriptResult {
  const factsRaw: unknown = JSON.parse(readFileSync(resolve(cwd, factsPath), 'utf8'))
  const facts = isRecord(factsRaw) ? factsRaw : {}
  const digestInfo = isRecord(facts.digest) ? facts.digest : {}
  const recordedTree = String(digestInfo.tree_sha256 ?? '')
  const digestFile = String(digestInfo.digest_file ?? 'uiue-api-digest.json')
  const digestPath = join(dirname(resolve(cwd, factsPath)), digestFile)
  let recorded: Record<string, string> | null = null
  if (isFile(digestPath)) {
    const recordedRaw: unknown = JSON.parse(readFileSync(digestPath, 'utf8'))
    if (isRecord(recordedRaw) && isRecord(recordedRaw.files)) {
      recorded = {}
      for (const [key, value] of Object.entries(recordedRaw.files)) recorded[key] = String(value)
    }
  }
  const current = buildDigest(cfg, rootRaw, cwd)
  const result: JsonRecord = {
    recorded_tree_sha256: recordedTree,
    current_tree_sha256: current.tree_sha256,
  }
  if (recordedTree === current.tree_sha256) {
    result.drift = false
    return { exitCode: 0, output: JSON.stringify(result, null, 2), data: result }
  }
  if (recorded !== null) {
    const currentFiles = current.files
    result.added = Object.keys(currentFiles).filter(key => !(key in recorded)).sort(compareStr)
    result.removed = Object.keys(recorded).filter(key => !(key in currentFiles)).sort(compareStr)
    result.changed = Object.keys(currentFiles)
      .filter(key => key in recorded && currentFiles[key] !== recorded[key])
      .sort(compareStr)
  }
  result.drift = true
  return { exitCode: 3, output: JSON.stringify(result, null, 2), data: result }
}

/** Model-facing description of the UIUE API extractor. */
export const description = 'Extract UIUE public API/type/macro/page/subject/callback/module facts from the LVGL '
  + 'project, write facts, digest, and sidecar contract outputs, check drift, or validate plan decisions.'

/** Operation parameters mirroring the original `uiue_api_extract.py` CLI flags. */
export const parameters = {
  config: {
    type: 'string',
    required: true,
    description: 'Path to uiue-api-source.json.',
  },
  spec: {
    type: 'string',
    description: 'Spec ID.',
  },
  out: {
    type: 'string',
    description: 'Facts JSON output path (required in extract mode).',
  },
  digest: {
    type: 'string',
    description: 'Digest JSON output path.',
  },
  md: {
    type: 'string',
    description: 'Markdown review view output path.',
  },
  check: {
    type: 'string',
    description: 'Drift check mode: facts JSON path.',
  },
  checkPlan: {
    type: 'string',
    description: 'Plan validation mode: sw-if-plan.json path.',
  },
  facts: {
    type: 'string',
    description: 'Facts JSON path used by --check-plan.',
  },
  contractOut: {
    type: 'string',
    description: 'Sidecar UIUE API contract JSON output path.',
  },
  overlay: {
    type: 'string',
    description: 'Manual binding overlay path.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run extraction, drift check, or plan validation.
 * @param args - validated parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, emitted text, and payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const cwd = ctx.cwd
  if (args.checkPlan) {
    if (!args.facts) return { exitCode: 2, output: '--check-plan 需要 --facts' }
    const factsRaw: unknown = JSON.parse(readFileSync(resolve(cwd, args.facts), 'utf8'))
    const planRaw: unknown = JSON.parse(readFileSync(resolve(cwd, args.checkPlan), 'utf8'))
    const facts = isRecord(factsRaw) ? factsRaw : {}
    const plan = isRecord(planRaw) ? planRaw : {}
    const res = checkPlan(facts, plan)
    return {
      exitCode: res.status === 'fail' ? 1 : 0,
      output: JSON.stringify(res, null, 2),
      data: res,
    }
  }

  const configPath = resolve(cwd, args.config)
  if (!isFile(configPath)) {
    return { exitCode: 2, output: `config missing: ${args.config}` }
  }
  let cfg: JsonRecord
  try {
    cfg = loadConfig(configPath)
  } catch (error) {
    return { exitCode: 1, output: errorMessage(error) }
  }
  const rootRaw = String(cfg.lvgl_project_root ?? '')
  const rootAbs = isAbsolute(rootRaw) ? rootRaw : resolve(cwd, rootRaw)
  if (!isDir(rootAbs)) {
    return { exitCode: 2, output: `UIUE 源工程缺失: ${rootRaw}` }
  }
  if (args.check) return checkDrift(cfg, args.check, cwd, rootRaw)
  if (!args.out) return { exitCode: 2, output: '--out 必填（提取模式）' }

  const digest = buildDigest(cfg, rootRaw, cwd)
  const { out, errors, warnings } = extract(cfg, args.spec ?? '', cwd, rootAbs, rootRaw)
  try {
    assignIds(out)
  } catch (error) {
    return { exitCode: 1, output: errorMessage(error) }
  }
  out.bindings = buildBindings(out)
  const overlayDisplay = args.overlay || DEFAULT_OVERLAY
  const overlayAbs = resolve(cwd, overlayDisplay)
  if (isFile(overlayAbs)) {
    let overlay: JsonRecord
    try {
      const parsed: unknown = JSON.parse(readFileSync(overlayAbs, 'utf8'))
      overlay = isRecord(parsed) ? parsed : {}
    } catch (error) {
      return { exitCode: 1, output: errorMessage(error) }
    }
    errors.push(...applyOverlay(out, overlay))
    out.overlay = {
      file: overlayDisplay,
      moves: Array.isArray(overlay.moves) ? overlay.moves.length : 0,
    }
  } else {
    warnings.push({ code: 'uiue_overlay_missing', path: overlayDisplay })
  }
  finalize(out, errors, warnings, digest)

  const outAbs = resolve(cwd, args.out)
  mkdirSync(dirname(outAbs), { recursive: true })
  writeFileSync(outAbs, `${JSON.stringify(out, null, 2)}\n`, 'utf8')
  const digestPath = resolve(cwd, args.digest || join(dirname(outAbs), 'uiue-api-digest.json'))
  writeFileSync(digestPath, `${JSON.stringify(digest, null, 2)}\n`, 'utf8')
  if (args.contractOut) {
    const contractAbs = resolve(cwd, args.contractOut)
    mkdirSync(dirname(contractAbs), { recursive: true })
    const doc = contractDoc(out, args.out, args.spec ?? '')
    if (out.srs_alignment !== undefined && out.srs_alignment !== null) doc.srs_alignment = out.srs_alignment
    writeFileSync(contractAbs, `${JSON.stringify(doc, null, 2)}\n`, 'utf8')
  }
  if (args.md) {
    const mdAbs = resolve(cwd, args.md)
    mkdirSync(dirname(mdAbs), { recursive: true })
    writeFileSync(mdAbs, renderMd(out), 'utf8')
  }

  const summary = {
    validation: out.validation?.status,
    counts: out.validation?.counts,
    errors: errors.length,
    warnings: warnings.length,
    out: args.out,
  }
  return {
    exitCode: errors.length > 0 ? 1 : 0,
    output: JSON.stringify(summary, null, 2),
    data: summary,
  }
}
