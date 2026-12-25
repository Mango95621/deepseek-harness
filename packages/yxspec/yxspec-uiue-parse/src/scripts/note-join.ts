/**
 * Merge element-level notes, screen-level notes, and legend annotations into each screen's note_join.json.
 * @module @deepseek-ai/dsh-yxspec-uiue-parse/src/scripts/note-join
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from './types.ts'

const DEFAULT_NEAR_PX = 200
const DEFAULT_OUT_NAME = 'note_join.json'
const LEGEND_PAT = /【[^】]*】|注释\s*\d+|注\s*\d+/

/** A bounding box in screen coordinates. */
interface Box {
  x: number
  y: number
  w: number
  h: number
}

/** Whether a value is a plain JSON object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Whether a value counts as truthy in the Python sense. */
function truthy(value: unknown): boolean {
  if (value === undefined || value === null || value === false || value === 0) return false
  if (typeof value === 'string' || Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/** Convert a truthy value to its Python `str` form, or the empty string. */
function orEmpty(value: unknown): string {
  return truthy(value) ? pyStr(value) : ''
}

/** Python-style repr for a string. */
function pyStringRepr(value: string): string {
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'"
  let out = quote
  for (const character of value) {
    if (character === '\\') out += '\\\\'
    else if (character === quote) out += `\\${quote}`
    else if (character === '\n') out += '\\n'
    else if (character === '\r') out += '\\r'
    else if (character === '\t') out += '\\t'
    else out += character
  }
  return out + quote
}

/** Python-style `str` for JSON values. */
function pyStr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'string') return value
  if (Array.isArray(value) || isRecord(value)) return pyRepr(value)
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  return ''
}

/** Python-style repr for JSON values. */
function pyRepr(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(pyRepr).join(', ')}]`
  if (isRecord(value)) {
    return `{${Object.entries(value).map(([key, item]) => `${pyStringRepr(key)}: ${pyRepr(item)}`).join(', ')}}`
  }
  if (typeof value === 'string') return pyStringRepr(value)
  return pyStr(value)
}

/** Python-style repr for a tuple. */
function pyTupleRepr(values: readonly unknown[]): string {
  return `(${values.map(pyRepr).join(', ')})`
}

/** Python-style `json.dumps` for a JSON value using default separators. */
function pyJson(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      if (Number.isNaN(value)) return 'NaN'
      return value > 0 ? 'Infinity' : '-Infinity'
    }
    return String(value)
  }
  if (typeof value === 'string') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(pyJson).join(', ')}]`
  if (isRecord(value)) {
    return `{${Object.entries(value).map(([key, item]) => `${JSON.stringify(key)}: ${pyJson(item)}`).join(', ')}}`
  }
  return JSON.stringify(value)
}

/** Convert a JSON scalar to the key string Python's `json.dumps` uses. */
function jsonKey(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  return 'null'
}

/** Read a record field, returning the fallback only when the key is absent. */
function getDefault(record: Record<string, unknown>, key: string, fallback: unknown): unknown {
  return Object.hasOwn(record, key) ? record[key] : fallback
}

/** Convert a value to a finite number or the fallback. */
function toNum(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (value === null || value === undefined || value === false || value === '' || value === 0) return fallback
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

/** Clean a Windows directory name; illegal characters become `_`. */
function clean(name: unknown): string {
  return pyStr(truthy(name) ? name : '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim()
}

/** The first path segment of a slash-separated node id. */
function firstSegment(value: string): string {
  return value.split('/')[0] ?? ''
}

/** The last path segment of a slash-separated node id. */
function lastSegment(value: string): string {
  return value.split('/').at(-1) ?? ''
}

/** The center point of a box. */
function center(box: Box): [number, number] {
  return [box.x + box.w / 2, box.y + box.h / 2]
}

/** Whether two boxes intersect or touch. */
function intersects(left: Box, right: Box): boolean {
  return !(
    left.x + left.w < right.x
    || right.x + right.w < left.x
    || left.y + left.h < right.y
    || right.y + right.h < left.y
  )
}

/** Euclidean distance between two box centers. */
function distCenters(left: Box, right: Box): number {
  const [leftX, leftY] = center(left)
  const [rightX, rightY] = center(right)
  return Math.hypot(leftX - rightX, leftY - rightY)
}

/** Model-facing description of the note-join operation. */
export const description = 'Merge element-level notes, screen-level notes, and geometrically matched legend '
  + 'annotations into each screen note_join.json, reporting unmatched notes without dropping them.'

/** Operation parameters mirroring the original `note_join.py` CLI flags. */
export const parameters = {
  tree: {
    type: 'string',
    required: true,
    description: 'Path to prefix_tree.json.',
  },
  uiRoot: {
    type: 'string',
    required: true,
    description: 'Path to the parsed_ui_ue/ui root.',
  },
  nameMap: {
    type: 'string',
    required: true,
    description: 'Path to name_map.json.',
  },
  nearPx: {
    type: 'integer',
    description: `Maximum center distance for legend geometric matching (default: ${DEFAULT_NEAR_PX}).`,
  },
  outName: {
    type: 'string',
    description: `Output file name inside each screen directory (default: ${DEFAULT_OUT_NAME}).`,
  },
  json: {
    type: 'boolean',
    description: 'Return the JSON payload instead of the human-readable summary.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the note-join merge.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, log lines, and the structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const lines: string[] = []
  try {
    const treePath = resolve(ctx.cwd, args.tree)
    const nameMapPath = resolve(ctx.cwd, args.nameMap)
    const uiRoot = resolve(ctx.cwd, args.uiRoot)
    const nearPx = args.nearPx ?? DEFAULT_NEAR_PX
    const outName = args.outName ?? DEFAULT_OUT_NAME

    const treeRaw: unknown = JSON.parse(readFileSync(treePath, 'utf8'))
    if (!isRecord(treeRaw)) throw new TypeError('prefix tree must be a JSON object')
    const nameMapRaw: unknown = JSON.parse(readFileSync(nameMapPath, 'utf8'))
    if (!isRecord(nameMapRaw)) throw new TypeError('name map must be a JSON object')
    const annotationsRaw = treeRaw.annotations
    const annotations: unknown[] = Array.isArray(annotationsRaw) ? annotationsRaw : []
    const ann = annotations.filter(isRecord)
    const screensRaw = nameMapRaw.screens
    if (!Array.isArray(screensRaw)) throw new TypeError('name map screens must be an array')
    const screens = screensRaw.filter(isRecord)

    const domainNotes = ann.filter(annotation => annotation.hostLevel === 'domain')
    const byScreen = new Map<string, Record<string, unknown>[]>()
    const byHost = new Map<string, Record<string, unknown>[]>()
    const legendPool: Record<string, unknown>[] = []
    for (const annotation of ann) {
      const hostLevel = annotation.hostLevel
      const hostId = orEmpty(annotation.hostNodeId)
      if (hostLevel === 'element') {
        const key = lastSegment(hostId)
        const bucket = byHost.get(key)
        if (bucket === undefined) byHost.set(key, [annotation])
        else bucket.push(annotation)
      } else if (hostLevel === 'screen') {
        const bucket = byScreen.get(hostId)
        if (bucket === undefined) byScreen.set(hostId, [annotation])
        else bucket.push(annotation)
      }
      if (LEGEND_PAT.test(orEmpty(annotation.text)) || LEGEND_PAT.test(orEmpty(annotation.name))) {
        legendPool.push(annotation)
      }
    }

    const stats: Record<string, number> = {
      screens: 0,
      element_notes_joined: 0,
      screen_notes: 0,
      legend_geos: 0,
      unmatched: 0,
      screens_without_notes: 0,
    }
    const detail: Array<[unknown, number, number, number, number]> = []

    for (const screen of screens) {
      const screenNodeId = screen.screen_nodeId
      const label = orEmpty(screen.domain_label) || pyStr(screen.domain_name).replace('qa_', '')
      const domainName = pyStr(screen.domain_name)
      const domainCode = pyStr(screen.domain_code)
      const screenCode = pyStr(screen.screen_code)
      const nameCandidates = [pyStr(screen.screen_name), clean(screen.screen_name)]
      const candidates: string[] = []
      for (const nameText of nameCandidates) {
        candidates.push(join(uiRoot, domainName, `${domainCode}-${screenCode}${nameText}`))
        candidates.push(join(uiRoot, domainCode, `${domainCode}-${screenCode}${nameText}`))
        candidates.push(join(uiRoot, label, `${label}-${screenCode}${nameText}`))
      }
      let screenDir: string | undefined
      for (const candidate of candidates) {
        if (existsSync(join(candidate, 'manifest.json'))) {
          screenDir = candidate
          break
        }
      }
      if (screenDir === undefined) {
        stats.screens_dir_missing = (stats.screens_dir_missing ?? 0) + 1
        continue
      }

      const manifestPath = join(screenDir, 'manifest.json')
      const manifestRaw: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'))
      if (!isRecord(manifestRaw)) throw new TypeError(`manifest is not a JSON object: ${manifestPath}`)
      const elementsRaw = manifestRaw.elements
      const elements: Record<string, unknown>[] = Array.isArray(elementsRaw)
        ? elementsRaw.filter(isRecord)
        : []

      const joined = {
        screen: screen.deliverable ?? null,
        screen_nodeId: screenNodeId ?? null,
        element_notes: {} as Record<string, Array<{ text: unknown; legend: boolean }>>,
        screen_notes: [] as unknown[],
        legend_hits: {} as Record<string, Array<{ text: unknown; legend_ref: unknown }>>,
        unmatched: [] as Array<{ host: unknown; hostNodeId: unknown; text: unknown }>,
      }

      const seenHost = new Set<unknown>()
      for (const element of elements) {
        const nodeId = orEmpty(element.nodeId)
        const hits = [
          ...(byHost.get(lastSegment(nodeId)) ?? []),
          ...(byHost.get(nodeId) ?? []),
        ]
        if (hits.length === 0) continue
        const unique: unknown[] = []
        const seenText = new Set<unknown>()
        for (const hit of hits) {
          const text = hit.text
          if (!truthy(text)) continue
          if (seenText.has(text)) continue
          seenText.add(text)
          unique.push(text)
        }
        joined.element_notes[nodeId] = unique.map(text => ({
          text,
          legend: LEGEND_PAT.test(pyStr(text)),
        }))
        for (const hit of hits) seenHost.add(hit.nodeId ?? null)
        stats.element_notes_joined = (stats.element_notes_joined ?? 0) + unique.length
      }

      const screenBucket = typeof screenNodeId === 'string' ? byScreen.get(screenNodeId) : undefined
      joined.screen_notes = (screenBucket ?? []).map(annotation => annotation.text ?? null)
      stats.screen_notes = (stats.screen_notes ?? 0) + joined.screen_notes.length

      const screenLegends = legendPool.filter(annotation => firstSegment(orEmpty(annotation.nodeId)) === screenNodeId)
      for (const legend of screenLegends) {
        const box: Box = {
          x: toNum(getDefault(legend, 'x', 0), 0),
          y: toNum(getDefault(legend, 'y', 0), 0),
          w: toNum(getDefault(legend, 'w', 0), 0),
          h: toNum(getDefault(legend, 'h', 0), 0),
        }
        let best: unknown = null
        let bestDistance: number | null = null
        for (const element of elements) {
          const elementX = element.x
          if (elementX === null || elementX === undefined) continue
          const elementBox: Box = {
            x: toNum(elementX, 0),
            y: toNum(element.y, 0),
            w: toNum(getDefault(element, 'w', 0), 0),
            h: toNum(getDefault(element, 'h', 0), 0),
          }
          if (!intersects(box, elementBox)) continue
          const distance = distCenters(box, elementBox)
          if (bestDistance === null || distance < bestDistance) {
            best = element.nodeId ?? null
            bestDistance = distance
          }
        }
        if (best !== null && bestDistance !== null && bestDistance <= nearPx) {
          const key = jsonKey(best)
          const entry = { text: legend.text ?? null, legend_ref: legend.name ?? null }
          const bucket = joined.legend_hits[key]
          if (bucket === undefined) joined.legend_hits[key] = [entry]
          else bucket.push(entry)
          stats.legend_geos = (stats.legend_geos ?? 0) + 1
        }
      }

      const screenAnnotations = ann.filter(annotation =>
        annotation.hostLevel === 'element' && firstSegment(orEmpty(annotation.hostNodeId)) === screenNodeId)
      for (const annotation of screenAnnotations) {
        if (seenHost.has(annotation.nodeId ?? null)) continue
        joined.unmatched.push({
          host: annotation.host ?? null,
          hostNodeId: annotation.hostNodeId ?? null,
          text: annotation.text ?? null,
        })
      }
      stats.unmatched = (stats.unmatched ?? 0) + joined.unmatched.length
      if (
        Object.keys(joined.element_notes).length === 0
        && joined.screen_notes.length === 0
        && joined.unmatched.length === 0
      ) {
        stats.screens_without_notes = (stats.screens_without_notes ?? 0) + 1
      }

      const outPath = isAbsolute(outName) ? outName : join(screenDir, outName)
      writeFileSync(outPath, JSON.stringify(joined, null, 1), 'utf8')
      stats.screens = (stats.screens ?? 0) + 1
      detail.push([
        screen.deliverable ?? null,
        Object.keys(joined.element_notes).length,
        joined.screen_notes.length,
        Object.keys(joined.legend_hits).length,
        joined.unmatched.length,
      ])
    }

    stats.domain_notes = domainNotes.length
    const payload = { stats, detail: detail.slice(0, 12) }
    if (args.json === true) {
      lines.push(JSON.stringify(payload, null, 1))
    } else {
      lines.push(`融合完成: ${pyJson(stats)}`)
      for (const entry of detail.slice(0, 8)) {
        lines.push(['  ', pyTupleRepr(entry)].join(' '))
      }
    }
    return { exitCode: 0, output: lines.join('\n'), data: payload }
  } catch (error) {
    lines.push(error instanceof Error ? error.message : String(error))
    return { exitCode: 1, output: lines.join('\n') }
  }
}
