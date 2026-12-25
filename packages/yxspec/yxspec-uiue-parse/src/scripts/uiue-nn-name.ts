/**
 * Derive domain and screen codes from a prefix tree and write name_map.json.
 * @module @deepseek-ai/dsh-yxspec-uiue-parse/src/scripts/uiue-nn-name
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from './types.ts'

const ANNO_RE = /^\s*【\s*(\d{1,2})\s*[-－]\s*(\d{1,2})\s*】\s*([^\n]*)(?:\n)?$/
const TOLERATED_SCREEN_PREFIXES = ['qb_', 'wb_']
const NEAR_PX_DEFAULT = 200
const NEAR_PX_PLACEHOLDER = '__DSH_UIUE_NEAR_PX__'
const USAGE = 'usage: uiue_nn_name.py [-h] --tree TREE --out OUT [--near-px NEAR_PX]\n                       [--compare COMPARE] [--dry-run]'

/** Model-facing description of the naming operation. */
export const description = 'Derive domain and screen codes from a prefix tree and write name_map.json.'

/** Operation parameters mirroring the original CLI flags. */
export const parameters = {
  tree: {
    type: 'string',
    required: true,
    description: 'Path to the prefix_tree.json produced by the enum-prefix-tree step.',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Corpus root where _meta/name_map.json is written.',
  },
  nearPx: {
    type: 'number',
    description: `Maximum pixel gap for a nearby annotation to supply screen codes (default: ${NEAR_PX_DEFAULT}).`,
  },
  compare: {
    type: 'string',
    description: 'Path to an existing name_map.json to compare against and report reproduction rates.',
  },
  dryRun: {
    type: 'boolean',
    description: 'When true, compute the mapping without writing name_map.json.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** A rectangular region used for geometric proximity checks. */
interface Rect {
  x: number
  y: number
  w: number
  h: number
}

/** An annotation with its parsed screen reference and geometry. */
interface Annotation extends Rect {
  text: string
  nodeId: unknown
  hostNodeId: unknown
  hostLevel: unknown
  host: unknown
  parsed: [string, string, string] | null
}

/** A domain entry from the prefix tree. */
interface DomainEntry {
  name: unknown
  nodeId: unknown
  screens: Record<string, unknown>[]
}

/** One screen entry written to name_map.json. */
interface ScreenOutput {
  domain_name: unknown
  domain_nodeId: unknown
  domain_code: string
  domain_code_src: string
  domain_label: string
  screen_name: unknown
  screen_nodeId: unknown
  screen_code: string
  screen_code_src: string
  elem_count: number
  deliverable: string
  synthetic: boolean
  synthetic_note: string
  tolerated: boolean
  anno: string
}

/** Whether a JSON value is a plain object record. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Collect the object records from an array-valued field. */
function recordsField(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return []
  const records: Record<string, unknown>[] = []
  for (const item of value) {
    if (isRecord(item)) records.push(item)
  }
  return records
}

/** Python truthiness for JSON values. */
function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false || value === 0 || value === '') return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/** Python's str() for JSON values. */
function pyStr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (value === true) return 'True'
  if (value === false) return 'False'
  return String(value)
}

/** Python's str(value or ""). */
function pyStrOrEmpty(value: unknown): string {
  return pyTruthy(value) ? pyStr(value) : ''
}

/** Python's repr for a string, used in comparison report lines. */
function pyReprString(value: string): string {
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'"
  let output = quote
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0
    if (character === '\\') output += '\\\\'
    else if (character === quote) output += `\\${quote}`
    else if (character === '\n') output += '\\n'
    else if (character === '\r') output += '\\r'
    else if (character === '\t') output += '\\t'
    else if (code < 0x20 || code === 0x7f) output += `\\x${code.toString(16).padStart(2, '0')}`
    else output += character
  }
  return output + quote
}

/** Read a numeric field with a zero default. */
function numberField(record: Record<string, unknown>, key: string): number {
  const value = record[key]
  return typeof value === 'number' ? value : 0
}

/** Format an integer with two zero-padded digits. */
function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

/** Sanitize text for use as a file or directory name. */
function clean(value: unknown): string {
  return pyStrOrEmpty(value).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim()
}

/** Remove a leading qa_ domain prefix. */
function stripQaPrefix(value: unknown): string {
  const text = pyStrOrEmpty(value)
  return text.startsWith('qa_') ? text.slice(3) : text
}

/** Remove a leading qb_ or tolerated wb_ screen prefix. */
function stripScreenPrefix(value: unknown): string {
  const text = pyStrOrEmpty(value)
  for (const prefix of TOLERATED_SCREEN_PREFIXES) {
    if (text.startsWith(prefix)) return text.slice(prefix.length)
  }
  return text
}

/** Read a screen's name, preserving Python's None for a missing field. */
function screenName(screen: Record<string, unknown>): unknown {
  return screen.name === undefined ? null : screen.name
}

/** Read a screen's node id, preserving Python's None for a missing field. */
function screenNodeId(screen: Record<string, unknown>): unknown {
  return screen.nodeId === undefined ? null : screen.nodeId
}

/** Count the elements owned by a screen. */
function screenElementCount(screen: Record<string, unknown>): number {
  return Array.isArray(screen.elements) ? screen.elements.length : 0
}

/** Read a screen's bounding rectangle. */
function screenRect(screen: Record<string, unknown>): Rect {
  return {
    x: numberField(screen, 'x'),
    y: numberField(screen, 'y'),
    w: numberField(screen, 'w'),
    h: numberField(screen, 'h'),
  }
}

/** Euclidean gap between two rectangles; overlapping rectangles have zero gap. */
function gapPx(left: Rect, right: Rect): number {
  const dx = Math.max(0, Math.max(right.x - (left.x + left.w), left.x - (right.x + right.w)))
  const dy = Math.max(0, Math.max(right.y - (left.y + left.h), left.y - (right.y + right.h)))
  return Math.sqrt(dx * dx + dy * dy)
}

/** Select the annotation with the smallest geometric gap to a screen. */
function nearestAnnotation(items: readonly Annotation[], screen: Rect): Annotation | undefined {
  let best: Annotation | undefined
  let bestGap = Number.POSITIVE_INFINITY
  for (const item of items) {
    const gap = gapPx(item, screen)
    if (best === undefined || gap < bestGap) {
      best = item
      bestGap = gap
    }
  }
  return best
}

/** Format a float the way Python's json.dumps does. */
function formatPyFloat(value: number): string {
  if (!Number.isFinite(value)) {
    if (Number.isNaN(value)) return 'NaN'
    return value > 0 ? 'Infinity' : '-Infinity'
  }
  const text = String(value)
  if (Number.isInteger(value) && !text.includes('e') && !text.includes('E')) return `${text}.0`
  return text
}

/** Read a required string field from a comparison record. */
function requireString(record: Record<string, unknown>, key: string): string {
  const value = record[key]
  if (typeof value !== 'string') throw new Error(`Expected string field: ${key}`)
  return value
}

/**
 * Run the naming operation.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, log lines, and no structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const lines: string[] = []
  const log = (line: string): void => {
    lines.push(line)
  }

  const missing: string[] = []
  const treeValue: unknown = args.tree
  const outValue: unknown = args.out
  if (treeValue === undefined || treeValue === null) missing.push('--tree')
  if (outValue === undefined || outValue === null) missing.push('--out')
  if (missing.length > 0) {
    return {
      exitCode: 2,
      output: `${USAGE}\nuiue_nn_name.py: error: the following arguments are required: ${missing.join(', ')}`,
    }
  }

  try {
    const nearPx = args.nearPx ?? NEAR_PX_DEFAULT
    const comparePath = args.compare ?? ''
    const dryRun = args.dryRun ?? false

    const treeParsed: unknown = JSON.parse(readFileSync(resolve(ctx.cwd, args.tree), 'utf8'))
    if (!isRecord(treeParsed)) throw new Error('Invalid prefix tree file')

    const annotations: Annotation[] = []
    for (const item of recordsField(treeParsed.annotations)) {
      const text = pyStrOrEmpty(item.text)
      const match = ANNO_RE.exec(text)
      const parsed: [string, string, string] | null = match
        ? [pad2(Number(match[1] ?? 0)), pad2(Number(match[2] ?? 0)), clean(match[3] ?? '')]
        : null
      annotations.push({
        text,
        nodeId: item.nodeId === undefined ? null : item.nodeId,
        hostNodeId: item.hostNodeId === undefined ? null : item.hostNodeId,
        hostLevel: item.hostLevel === undefined ? null : item.hostLevel,
        host: item.host === undefined ? null : item.host,
        x: numberField(item, 'x'),
        y: numberField(item, 'y'),
        w: numberField(item, 'w'),
        h: numberField(item, 'h'),
        parsed,
      })
    }

    const domains: DomainEntry[] = recordsField(treeParsed.domains).map(domain => ({
      name: domain.name,
      nodeId: domain.nodeId === undefined ? null : domain.nodeId,
      screens: recordsField(domain.screens),
    }))

    const screensOut: ScreenOutput[] = []
    let domainOrder = 0
    for (const domain of domains) {
      const scrList = domain.screens
      if (scrList.length === 0) continue

      const scrNames = new Set<unknown>()
      for (const screen of scrList) scrNames.add(screenName(screen))
      const pool = annotations.filter(annotation =>
        annotation.hostNodeId === domain.nodeId
        || (annotation.hostLevel === 'screen' && scrNames.has(annotation.host)),
      )

      const used = new Set<unknown>()
      let orderInDomain = 0
      for (const screen of scrList) {
        const rect = screenRect(screen)
        const candidatesAll = pool.filter(annotation => !used.has(annotation.nodeId))
        const candidates = candidatesAll.filter(annotation => gapPx(annotation, rect) <= nearPx)
        const nearestAny = nearestAnnotation(candidates, rect)
        let annoText = nearestAny ? nearestAny.text : ''
        const usable = nearestAnnotation(candidates.filter(annotation => annotation.parsed !== null), rect)
        const tail = stripScreenPrefix(screenName(screen))

        let domainCode: string
        let domainSource: string
        let screenCode: string
        let screenSource: string
        if (usable !== undefined && usable.parsed !== null) {
          domainCode = usable.parsed[0]
          screenCode = usable.parsed[1]
          domainSource = 'screen-annotation'
          screenSource = 'screen-annotation'
          used.add(usable.nodeId)
          annoText = usable.text
        } else {
          const firstWithCode = pool.find(annotation => annotation.parsed !== null)
          if (firstWithCode !== undefined && firstWithCode.parsed !== null) {
            domainCode = firstWithCode.parsed[0]
            domainSource = 'domain-annotation'
          } else {
            domainCode = pad2(domainOrder)
            domainSource = 'domain-order'
          }
          screenCode = pad2(orderInDomain)
          screenSource = 'order'
        }

        screensOut.push({
          domain_name: domain.name === undefined ? null : domain.name,
          domain_nodeId: domain.nodeId,
          domain_code: domainCode,
          domain_code_src: domainSource,
          domain_label: stripQaPrefix(domain.name),
          screen_name: screenName(screen),
          screen_nodeId: screenNodeId(screen),
          screen_code: screenCode,
          screen_code_src: screenSource,
          elem_count: screenElementCount(screen),
          deliverable: tail,
          synthetic: false,
          synthetic_note: '',
          tolerated: false,
          anno: annoText,
        })
        orderInDomain += 1
      }
      domainOrder += 1
    }

    // Deduplicate deliverables within each domain with _2/_3 suffixes.
    const seen = new Map<string, number>()
    for (const row of screensOut) {
      const key = JSON.stringify([row.domain_label, row.deliverable])
      const count = seen.get(key)
      if (count !== undefined) {
        seen.set(key, count + 1)
        row.deliverable = `${row.deliverable}_${count + 1}`
      } else {
        seen.set(key, 1)
      }
    }

    if (comparePath) {
      const compareParsed: unknown = JSON.parse(readFileSync(resolve(ctx.cwd, comparePath), 'utf8'))
      const oldScreens = new Map<unknown, Record<string, unknown>>()
      if (isRecord(compareParsed)) {
        for (const item of recordsField(compareParsed.screens)) {
          oldScreens.set(item.screen_nodeId === undefined ? null : item.screen_nodeId, item)
        }
      }
      let total = 0
      let matched = 0
      const mismatched: [ScreenOutput, Record<string, unknown>][] = []
      for (const row of screensOut) {
        const old = oldScreens.get(row.screen_nodeId)
        if (old === undefined) continue
        total += 1
        const same = row.deliverable === old.deliverable
          && row.domain_code === old.domain_code
          && row.screen_code === old.screen_code
        if (same) matched += 1
        else mismatched.push([row, old])
      }
      log(`[nn_name] 复现率 ${matched}/${total} = ${(matched / Math.max(total, 1) * 100).toFixed(1)}%`)
      for (const [row, old] of mismatched.slice(0, 15)) {
        log(`   ${pyStr(row.domain_name)}/${pyStr(row.screen_name)} 新 ${pyReprString(row.deliverable)} (d=${row.domain_code}/${row.domain_code_src}, s=${row.screen_code}/${row.screen_code_src})  旧 ${pyReprString(requireString(old, 'deliverable'))} (d=${requireString(old, 'domain_code')}/${requireString(old, 'domain_code_src')}, s=${requireString(old, 'screen_code')}/${requireString(old, 'screen_code_src')})`)
      }
    }

    if (!dryRun) {
      const outRoot = resolve(ctx.cwd, args.out)
      mkdirSync(join(outRoot, '_meta'), { recursive: true })
      const serialized = JSON.stringify({
        rule: 'contract 一·A · V4.4.0 前缀驱动',
        prefixes: { domain: 'qa_', screen: 'qb_', element: 'qt_' },
        near_px: NEAR_PX_PLACEHOLDER,
        skipped_unprefixed: [],
        screens: screensOut,
      }, null, 1).replace(`"${NEAR_PX_PLACEHOLDER}"`, formatPyFloat(nearPx))
      writeFileSync(join(outRoot, '_meta', 'name_map.json'), serialized, 'utf8')
      log(`[nn_name] 域 ${domainOrder} / 屏 ${screensOut.length} → ${join(args.out, '_meta', 'name_map.json')}`)
    }
    return { exitCode: 0, output: lines.join('\n') }
  } catch (error) {
    lines.push(error instanceof Error ? error.message : String(error))
    return { exitCode: 1, output: lines.join('\n') }
  }
}
