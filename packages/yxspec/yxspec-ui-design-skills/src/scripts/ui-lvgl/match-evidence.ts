/**
 * Score trigger-map entries against upstream v1 mapping tables, dynamic
 * element registries, and the parsed UI tree, apply filled clarification-card
 * answers, and optionally write results back. Converted from `match-evidence.py`.
 * @module @deepseek-ai/dsh-yxspec-ui-design-skills/src/scripts/ui-lvgl/match-evidence
 */

import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import type { Dirent } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import { conceptNames, concepts, norm } from './synonyms.ts'

const EXIT_OK = 0
const EXIT_INPUT = 1

const TRIGGER_MAP_NAME = 'ui-trigger-map-{spec}.json'

/** Kind-to-binding-class compatibility table. */
const KIND_COMPAT: Readonly<Record<string, ReadonlySet<string>>> = {
  value_refresh: new Set(['value_refresh']),
  state_light: new Set(['state_light']),
  page_switch: new Set(['page_switch']),
  unknown: new Set(),
}

const CARD_HEAD_RE = /^#{3,4}\s+SWR\s+(\S+)/
const ANSWER_RE = /^\s*[-*]?\s*[選选]\s*[:：]\s*(.*)$/
const ROW_RE = /^\|\s*(\d+)\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*([^|]*?)\s*\|\s*([^|]*?)\s*\|\s*([^|]*?)\s*\|\s*$/
const LITERAL_TOKEN_RE = /[一-龥]{2,}|[a-z]{3,}/g
const COORD_RE_SOURCE = '([\\w一-龥]+)[^\\n]*?\\bx\\s*[=:]\\s*(\\d+)[^\\n]*?\\by\\s*[=:]\\s*(\\d+)'

type JsonRecord = Record<string, unknown>

/** One parsed v1 mapping-table row. */
interface MappingRow {
  z: number
  component: string
  asset: string
  xy: readonly [number, number] | null
  wh: string
  desc: string
}

/** One scored control candidate. */
interface Candidate {
  component: string
  asset: string
  xy: readonly [number, number] | null
  widget_type: 'image'
  score: number
  grade: string
  evidence: string[]
}

/** Effective matching configuration. */
interface MatchConfig {
  threshold: 'auto' | 'auto_low'
  scoreSemantic: number
  scoreCoord: number
  scoreDynamic: number
  autoScore: number
  autoLowScore: number
  coordTolerance: number
  keep: number
}

/** Model-facing description of control-evidence matching. */
export const description = 'Score trigger-map entries against v1 mapping tables, dynamic element registries, '
  + 'and parsed UI coordinates, apply clarification-card answers, and optionally write results back.'

/** Operation parameters mirroring the original `match-evidence.py` CLI flags. */
export const parameters = {
  specConfig: {
    type: 'string',
    required: true,
    description: 'Product config path (top-level spec_id source).',
  },
  uiDir: {
    type: 'string',
    required: true,
    description: 'Directory holding ui-trigger-map-<spec>.json.',
  },
  pagesDir: {
    type: 'string',
    required: true,
    description: 'Upstream restore artifact root (pages/*).',
  },
  parsedUiUe: {
    type: 'string',
    required: true,
    description: 'parsed_ui_ue root for the coordinate evidence path.',
  },
  answersDir: {
    type: 'string',
    required: true,
    description: 'Directory of filled clarification cards.',
  },
  page: {
    type: 'string',
    description: 'Process only this target page.',
  },
  triggerMap: {
    type: 'string',
    description: 'Trigger-map path override.',
  },
  threshold: {
    type: 'string',
    enum: ['auto', 'auto_low'],
    default: 'auto_low',
    description: 'Grading threshold: auto or auto_low.',
  },
  scoreSemantic: {
    type: 'integer',
    default: 2,
    description: 'Semantic evidence weight.',
  },
  scoreCoord: {
    type: 'integer',
    default: 1,
    description: 'Coordinate evidence weight.',
  },
  scoreDynamic: {
    type: 'integer',
    default: 1,
    description: 'Dynamic-registry evidence weight.',
  },
  autoScore: {
    type: 'integer',
    default: 3,
    description: 'Minimum score for auto grade.',
  },
  autoLowScore: {
    type: 'integer',
    default: 2,
    description: 'Minimum score for auto_low grade.',
  },
  coordTolerance: {
    type: 'integer',
    default: 4,
    description: 'Coordinate tolerance in pixels.',
  },
  keep: {
    type: 'integer',
    default: 5,
    description: 'Maximum candidates written per entry.',
  },
  mappingV1Name: {
    type: 'string',
    default: 'ui-ue-mapping-v1.md',
    description: 'v1 mapping table filename inside each page directory.',
  },
  dynamicElementsName: {
    type: 'string',
    default: 'dynamic-elements.json',
    description: 'Dynamic element registry filename inside each page directory.',
  },
  write: {
    type: 'boolean',
    description: 'Write processed entries back to the trigger map.',
  },
  root: {
    type: 'string',
    default: '.',
    description: 'Workspace root resolved against the caller working directory.',
  },
  specId: {
    type: 'string',
    description: 'Explicit spec id; overrides spec-config.',
  },
  json: {
    type: 'boolean',
    description: 'Print the payload as JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/* jscpd:ignore-start -- Python-compat scalar helpers intentionally mirror the other converted script modules. */
/** Whether a value is a plain JSON object. */
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Whether a value counts as truthy in the Python sense. */
function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false || value === 0 || value === '') return false
  if (Array.isArray(value)) return value.length > 0
  if (isRecord(value)) return Object.keys(value).length > 0
  return true
}

/** Python-style stringification for interpolated values. */
function pyStr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  return pythonRepr(value)
}

/** Python-style repr for scalars and containers. */
function pythonRepr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'string') {
    const quote = value.includes("'") && !value.includes('"') ? '"' : "'"
    const escaped = value.replaceAll('\\', '\\\\').replaceAll(quote, `\\${quote}`)
      .replaceAll('\n', '\\n').replaceAll('\r', '\\r').replaceAll('\t', '\\t')
    return `${quote}${escaped}${quote}`
  }
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (Array.isArray(value)) return `[${value.map(pythonRepr).join(', ')}]`
  if (isRecord(value)) {
    return `{${Object.entries(value).map(([key, item]) => `${pythonRepr(key)}: ${pythonRepr(item)}`).join(', ')}}`
  }
  return typeof value === 'symbol' ? value.toString() : ''
}

/** Python list repr for arbitrary values. */
function pyListRepr(values: readonly unknown[]): string {
  return `[${values.map(pythonRepr).join(', ')}]`
}

/** Python tuple repr for coordinate pairs. */
function pyTuple(pair: readonly [number, number]): string {
  return `(${pair[0]}, ${pair[1]})`
}

/** Return a field value, or null when absent, preserving explicit null. */
function getOrNull(record: JsonRecord, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : null
}

/** Text view that treats falsy values as empty, matching Python `value or ""`. */
function textOrEmpty(value: unknown): string {
  if (typeof value === 'string') return value
  return pyTruthy(value) ? pyStr(value) : ''
}
/* jscpd:ignore-end */

/** Whether a path names an existing regular file. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (_error) {
    // Missing or unreadable paths are not files.
    return false
  }
}

/** Whether a path names an existing directory. */
function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch (_error) {
    // Missing or unreadable paths are not directories.
    return false
  }
}

/** Message text from an unknown thrown value. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Format a local timestamp as `YYYY-MM-DD HH:MM:SS`. */
function nowText(): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  const date = new Date()
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/** Format JSON for stdout and files. */
function jsonText(value: unknown): string {
  return JSON.stringify(value, null, 2)
}

/** Read and parse the product spec id. */
function readSpecId(specConfig: string): string {
  let text: string
  try {
    text = readFileSync(specConfig, 'utf8')
  } catch (_error) {
    return ''
  }
  const match = /"spec_id"\s*:\s*"([^"]+)"/.exec(text)
  return match?.[1]?.trim() ?? ''
}

/** Scan clarification cards into an swr_id-to-answer map. */
function parseAnswers(answersDir: string): Map<string, string> {
  const out = new Map<string, string>()
  if (!isDirectory(answersDir)) return out
  let names: string[]
  try {
    names = readdirSync(answersDir).filter(name => name.endsWith('.md')).sort()
  } catch (_error) {
    // Unreadable answer directories yield no answers.
    return out
  }
  for (const name of names) {
    let text: string
    try {
      text = readFileSync(join(answersDir, name), 'utf8')
    } catch (_error) {
      // Unreadable answer cards are skipped.
      continue
    }
    let current: string | null = null
    for (const line of text.split(/\r\n|\r|\n/)) {
      const headMatch = CARD_HEAD_RE.exec(line.trim())
      if (headMatch !== null) {
        current = headMatch[1] ?? ''
        continue
      }
      const answerMatch = ANSWER_RE.exec(line)
      if (answerMatch !== null && current !== null) {
        const value = (answerMatch[1] ?? '').trim().replace(/^`+|`+$/g, '').trim()
        out.set(current, value)
      }
    }
  }
  return out
}

/** Semantic evidence: concept overlap first, then literal inclusion. */
function semanticScore(
  presentation: string,
  compName: string,
  compDesc: string,
): readonly [number, string] {
  const pConcepts = concepts(presentation)
  const cConcepts = concepts(`${pyStr(compName)} ${pyStr(compDesc)}`)
  const shared = new Set<number>()
  for (const value of pConcepts) {
    if (cConcepts.has(value)) shared.add(value)
  }
  if (shared.size > 0) {
    const names = conceptNames(shared)
    return [1, `语义命中概念 ${pyListRepr(names)}`]
  }
  const normalized = norm(presentation)
  const pTokens = [...normalized.matchAll(LITERAL_TOKEN_RE)]
    .map(match => match[0])
    .filter(token => token.length >= 2)
  const cText = norm(`${pyStr(compName)} ${pyStr(compDesc)}`)
  const hits = pTokens.filter(token => cText.includes(token))
  if (hits.length > 0) return [1, `语义字面命中 ${pyListRepr(hits.slice(0, 3))}`]
  return [0, '语义未命中']
}

/** Coordinate evidence relative to the parsed UI tree. */
function coordScore(
  compXy: readonly [number, number] | null,
  uiXy: readonly [number, number] | null,
  tolerance: number,
): readonly [number, string] {
  if (compXy === null) return [0, '坐标不可用（v1 对照表坐标缺失）']
  if (uiXy === null) {
    return [0, '坐标佐证不可用（parsed_ui_ue ui 树缺失/不可解析，该路不计分）']
  }
  if (Math.abs(compXy[0] - uiXy[0]) <= tolerance && Math.abs(compXy[1] - uiXy[1]) <= tolerance) {
    return [1, `坐标吻合 ${pyTuple(compXy)}≈${pyTuple(uiXy)}（±${tolerance}px）`]
  }
  return [0, `坐标不符 组件${pyTuple(compXy)} vs ui树${pyTuple(uiXy)}`]
}

/** Dynamic registration evidence, scored only when kinds are compatible. */
function dynamicScore(
  compName: string,
  bindingClass: string,
  dynIndex: ReadonlyMap<string, JsonRecord>,
): readonly [number, string] {
  const rec = dynIndex.get(compName)
  if (rec === undefined || !pyTruthy(rec)) return [0, '无动态登记']
  if (!pyTruthy(rec.dynamic)) return [0, '登记为静态元素']
  const kindRaw = rec.kind
  const kind = pyTruthy(kindRaw) ? pyStr(kindRaw) : 'unknown'
  const compatible = KIND_COMPAT[kind]
  if (compatible !== undefined && compatible.has(bindingClass)) {
    return [1, `动态登记 kind=${kind} 与 ${bindingClass} 相容`]
  }
  return [0, `动态登记 kind=${kind} 与 ${bindingClass} 不相容`]
}

/** Parse the first mapping table's six-column rows with numeric coordinates. */
function parseMappingV1(path: string): MappingRow[] {
  const rows: MappingRow[] = []
  if (!isFile(path)) return rows
  const text = readFileSync(path, 'utf8')
  for (const rawLine of text.split(/\r\n|\r|\n/)) {
    const match = ROW_RE.exec(rawLine.trim())
    if (match === null) continue
    const z = (match[1] ?? '').trim()
    const component = (match[2] ?? '').trim()
    const asset = (match[3] ?? '').trim()
    const xy = (match[4] ?? '').trim()
    const wh = (match[5] ?? '').trim()
    const desc = (match[6] ?? '').trim()
    if (component === '组件名' || /^-*$/.test(component)) continue
    const numbers = [...xy.matchAll(/\d+/g)].map(item => Number.parseInt(item[0], 10))
    const x = numbers[0]
    const y = numbers[1]
    const compXy: readonly [number, number] | null = x !== undefined && y !== undefined ? [x, y] : null
    rows.push({
      z: Number.parseInt(z, 10),
      component,
      asset,
      xy: compXy,
      wh,
      desc,
    })
  }
  return rows
}

/** Load `dynamic-elements.json` into a component-to-record map. */
function loadDynamicIndex(path: string): Map<string, JsonRecord> {
  const out = new Map<string, JsonRecord>()
  if (!isFile(path)) return out
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch (_error) {
    // Missing or malformed dynamic registries degrade to an empty index.
    return out
  }
  if (!isRecord(parsed)) return out
  const elements = Array.isArray(parsed.elements) ? parsed.elements : []
  for (const element of elements) {
    if (!isRecord(element)) continue
    const rawComponent = Object.hasOwn(element, 'component') ? element.component : ''
    if (typeof rawComponent !== 'string') continue
    out.set(rawComponent, element)
  }
  return out
}

/** Collect markdown files directly inside any directory named `ui`. */
function collectUiMarkdownFiles(uiRoot: string): string[] {
  const files: string[] = []
  const walk = (dir: string, isRoot: boolean): void => {
    let entries: Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch (_error) {
      // Unreadable directories yield no files.
      return
    }
    if (!isRoot && basename(dir) === 'ui') {
      for (const entry of entries) {
        if (entry.isFile() && entry.name.endsWith('.md')) files.push(join(dir, entry.name))
      }
    }
    for (const entry of entries) {
      if (entry.isDirectory()) walk(join(dir, entry.name), false)
    }
  }
  walk(uiRoot, true)
  files.sort()
  return files
}

/** Load element coordinates from `ui/*.md` files under the parsed UI root. */
function loadUiCoords(root: string, parsedUiUeRel: string): Map<string, readonly [number, number]> {
  const coords = new Map<string, readonly [number, number]>()
  const uiRoot = resolve(root, parsedUiUeRel)
  if (!isDirectory(uiRoot)) return coords
  for (const file of collectUiMarkdownFiles(uiRoot)) {
    let text: string
    try {
      text = readFileSync(file, 'utf8')
    } catch (_error) {
      // Unreadable ui tree files are skipped.
      continue
    }
    const pattern = new RegExp(COORD_RE_SOURCE, 'gi')
    for (const match of text.matchAll(pattern)) {
      const name = match[1] ?? ''
      const x = Number.parseInt(match[2] ?? '0', 10)
      const y = Number.parseInt(match[3] ?? '0', 10)
      if (!coords.has(name)) coords.set(name, [x, y])
    }
  }
  return coords
}

/** Convert a total score into a grade. */
function gradeOf(score: number, cfg: MatchConfig): string {
  if (score >= cfg.autoScore) return 'auto'
  if (score >= cfg.autoLowScore) return 'auto_low'
  return 'needs_clarify'
}

/** Stable string comparison for component names. */
function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

/** Match one page's entries and return graded and clarification lists. */
function matchPage(
  entries: readonly JsonRecord[],
  page: string,
  mappingRows: readonly MappingRow[],
  dynIndex: ReadonlyMap<string, JsonRecord>,
  uiCoords: ReadonlyMap<string, readonly [number, number]>,
  cfg: MatchConfig,
  answers: ReadonlyMap<string, string>,
): readonly [JsonRecord[], JsonRecord[]] {
  const graded: JsonRecord[] = []
  const clarify: JsonRecord[] = []
  for (const e of entries) {
    const targetPagesRaw = e.target_pages
    const targetPages = Array.isArray(targetPagesRaw) ? targetPagesRaw : []
    if (!targetPages.includes(page)) continue
    const bindingClass = typeof e.binding_class === 'string' ? e.binding_class : pyStr(e.binding_class)
    const presentation = textOrEmpty(e.ui_presentation)
    const candidates: Candidate[] = []
    for (const row of mappingRows) {
      const sem = semanticScore(presentation, row.component, row.desc)
      if (sem[0] === 0) continue
      const coord = coordScore(row.xy, uiCoords.get(row.component) ?? null, cfg.coordTolerance)
      const dyn = dynamicScore(row.component, bindingClass, dynIndex)
      const score = sem[0] * cfg.scoreSemantic + coord[0] * cfg.scoreCoord + dyn[0] * cfg.scoreDynamic
      candidates.push({
        component: row.component,
        asset: row.asset,
        xy: row.xy,
        widget_type: 'image',
        score,
        grade: gradeOf(score, cfg),
        evidence: [sem[1], coord[1], dyn[1]],
      })
    }
    candidates.sort((left, right) => (right.score - left.score) || compareStrings(left.component, right.component))
    const best = candidates[0]?.score ?? 0
    const top = candidates.length > 0
      ? candidates.filter(candidate => candidate.score === best)
      : []
    const item: JsonRecord = { ...e }
    item.candidate_elements = candidates.slice(0, cfg.keep)
    item.match_page = page

    const swrKeyRaw = Object.hasOwn(e, 'swr_id') ? e.swr_id : ''
    const swrId = typeof swrKeyRaw === 'string' ? swrKeyRaw : pyStr(swrKeyRaw)
    const answer = answers.get(swrId)
    if (answer !== undefined) {
      item.match_grade = 'manual'
      item.answer_raw = answer
      const low = answer.trim().toLowerCase()
      if (low === 'none') {
        item.status = 'ui_local'
        item.matched_component = ''
        item.match_note = '人工确认不绑定任何控件（選: none）'
        graded.push(item)
        continue
      }
      if (low === 'defer') {
        item.match_note = '人工推迟决策（選: defer）——下次仍出澄清卡'
        item.recommended = top.length === 1
          ? (top[0]?.component ?? '')
          : (candidates[0]?.component ?? '')
        clarify.push(item)
        graded.push(item)
        continue
      }
      if (!answer) {
        if (top.length === 1) {
          item.matched_component = top[0]?.component ?? ''
          item.status = 'matched'
          item.match_note = '接受推荐候选（選: 留空）'
        } else {
          item.match_note = '留空但无唯一推荐候选（同分多候选/无候选）——仍待澄清'
          item.recommended = candidates[0]?.component ?? ''
          clarify.push(item)
        }
        graded.push(item)
        continue
      }
      item.matched_component = answer
      item.status = 'matched'
      item.match_note = `人工指定控件（選: ${answer}）`
      graded.push(item)
      continue
    }

    if (candidates.length === 0) {
      item.match_note = '无候选控件（语义未命中任何 v1 对照表元素）'
      clarify.push(item)
      graded.push(item)
      continue
    }
    if (top.length > 1) {
      item.match_note = `同分多候选（${top.length} 个并列 ${best} 分）`
      item.recommended = top[0]?.component ?? ''
      clarify.push(item)
      graded.push(item)
      continue
    }
    const grade = gradeOf(best, cfg)
    item.match_grade = grade
    item.matched_component = top[0]?.component ?? ''
    if (grade === 'needs_clarify') {
      clarify.push(item)
    } else if (cfg.threshold === 'auto' && grade === 'auto_low') {
      item.match_note = '阈值 auto：auto_low 升级为澄清'
      clarify.push(item)
    } else {
      item.status = 'matched'
    }
    graded.push(item)
  }
  return [graded, clarify]
}

/** Build a stable key from a two-element Python-style tuple. */
function pairKey(left: unknown, right: unknown): string {
  return `${pythonRepr(left)}\u0000${pythonRepr(right)}`
}

/** Build an early input-error result. */
function inputError(payload: JsonRecord, asJson: boolean): ScriptResult {
  return {
    exitCode: EXIT_INPUT,
    output: asJson ? jsonText(payload) : '',
    data: payload,
  }
}

/**
 * Run control-evidence matching for the trigger map.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const root = resolve(ctx.cwd, args.root ?? '.')
  const asJson = Boolean(args.json)
  const specConfig = resolve(root, args.specConfig)
  const spec = args.specId || readSpecId(specConfig)
  if (!spec) {
    return inputError({
      ok: false,
      error: { code: 'SPEC_ID_UNAVAILABLE', message: `spec_id 不可得：${specConfig}` },
    }, asJson)
  }

  const tmPath = args.triggerMap
    ? resolve(ctx.cwd, args.triggerMap)
    : resolve(root, args.uiDir, TRIGGER_MAP_NAME.replace('{spec}', spec))
  if (!isFile(tmPath)) {
    return inputError({
      ok: false,
      error: {
        code: 'TRIGGER_MAP_NOT_FOUND',
        message: `trigger-map 不存在：${tmPath}（先执行 extract-triggers）`,
      },
    }, asJson)
  }

  try {
    const parsed: unknown = JSON.parse(readFileSync(tmPath, 'utf8'))
    if (!isRecord(parsed)) throw new Error('trigger-map root is not a JSON object')
    const tm = parsed
    const rawEntries = Array.isArray(tm.entries) ? tm.entries.filter(isRecord) : []
    const entries = rawEntries.filter(entry =>
      entry.binding_class !== 'ui_local' && entry.binding_class !== 'page_switch')
    const pagesDir = resolve(root, args.pagesDir)
    const pageSet = new Set<string>()
    for (const entry of entries) {
      const targetPagesRaw = entry.target_pages
      if (!Array.isArray(targetPagesRaw)) continue
      for (const page of targetPagesRaw) {
        pageSet.add(typeof page === 'string' ? page : pyStr(page))
      }
    }
    let allPages = [...pageSet].sort()
    if (args.page) allPages = pageSet.has(args.page) ? [args.page] : []
    if (allPages.length === 0) {
      return inputError({
        ok: false,
        error: {
          code: 'NO_TARGET_PAGES',
          message: 'trigger-map 中无 target_pages（SW-SRS 需求来源缺 parsed_ui_ue ui/ 链接）',
        },
      }, asJson)
    }

    const answers = parseAnswers(resolve(root, args.answersDir))
    const uiCoords = loadUiCoords(root, args.parsedUiUe)
    const threshold: 'auto' | 'auto_low' = args.threshold === 'auto' ? 'auto' : 'auto_low'
    const cfg: MatchConfig = {
      threshold,
      scoreSemantic: args.scoreSemantic ?? 2,
      scoreCoord: args.scoreCoord ?? 1,
      scoreDynamic: args.scoreDynamic ?? 1,
      autoScore: args.autoScore ?? 3,
      autoLowScore: args.autoLowScore ?? 2,
      coordTolerance: args.coordTolerance ?? 4,
      keep: args.keep ?? 5,
    }
    const mappingV1Name = args.mappingV1Name ?? 'ui-ue-mapping-v1.md'
    const dynamicElementsName = args.dynamicElementsName ?? 'dynamic-elements.json'

    const processed: JsonRecord[] = []
    const clarifyAll: JsonRecord[] = []
    const pageSummary: Record<string, JsonRecord> = {}
    for (const page of allPages) {
      const pdir = resolve(pagesDir, page)
      const rows = parseMappingV1(resolve(pdir, mappingV1Name))
      const dyn = loadDynamicIndex(resolve(pdir, dynamicElementsName))
      const [graded, clarify] = matchPage(entries, page, rows, dyn, uiCoords, cfg, answers)
      processed.push(...graded)
      clarifyAll.push(...clarify)
      pageSummary[page] = {
        v1_elements: rows.length,
        dynamic_elements: [...dyn.values()].filter(value => pyTruthy(value.dynamic)).length,
        graded: graded.length,
        needs_clarify: clarify.length,
        auto: graded.filter(item => item.match_grade === 'auto').length,
        auto_low: graded.filter(item => item.match_grade === 'auto_low').length,
        manual: graded.filter(item => item.match_grade === 'manual').length,
      }
    }

    const answersDir = resolve(root, args.answersDir)
    if (args.write) {
      const processedById = new Map<string, JsonRecord>()
      for (const item of processed) {
        processedById.set(pairKey(getOrNull(item, 'swr_id'), getOrNull(item, 'trigger')), item)
      }
      const newEntries: unknown[] = []
      for (const entry of rawEntries) {
        const key = pairKey(getOrNull(entry, 'swr_id'), getOrNull(entry, 'trigger'))
        newEntries.push(processedById.get(key) ?? entry)
      }
      tm.entries = newEntries
      tm.match_run = {
        generated_at: nowText(),
        threshold: cfg.threshold,
        pages: allPages,
        ui_coords_available: uiCoords.size > 0,
        answers_dir: answersDir,
        answers_applied: answers.size,
      }
      writeFileSync(tmPath, `${jsonText(tm)}\n`, 'utf8')
    }

    const clarifyItems = clarifyAll.map((item) => {
      const candidatesRaw = item.candidate_elements
      const candidateList = Array.isArray(candidatesRaw) ? candidatesRaw : []
      return {
        swr_id: getOrNull(item, 'swr_id'),
        trigger: getOrNull(item, 'trigger'),
        binding_class: getOrNull(item, 'binding_class'),
        page: getOrNull(item, 'match_page'),
        ui_presentation: getOrNull(item, 'ui_presentation'),
        match_note: getOrNull(item, 'match_note'),
        recommended: Object.hasOwn(item, 'recommended') ? item.recommended : '',
        candidates: candidateList.slice(0, cfg.keep).map(candidate =>
          isRecord(candidate)
            ? {
              component: getOrNull(candidate, 'component'),
              score: getOrNull(candidate, 'score'),
              evidence: Array.isArray(candidate.evidence) ? candidate.evidence : [],
            }
            : { component: null, score: null, evidence: [] }),
      }
    })

    const payload: JsonRecord = {
      ok: true,
      out: tmPath,
      wrote: Boolean(args.write),
      threshold: cfg.threshold,
      ui_coords_available: uiCoords.size > 0,
      answers_dir: answersDir,
      answers_applied: answers.size,
      page_summary: pageSummary,
      total_graded: processed.length,
      total_needs_clarify: clarifyAll.length,
      clarify_items: clarifyItems,
    }
    return {
      exitCode: EXIT_OK,
      output: asJson ? jsonText(payload) : '',
      data: payload,
    }
  } catch (error) {
    return { exitCode: EXIT_INPUT, output: errorMessage(error) }
  }
}
