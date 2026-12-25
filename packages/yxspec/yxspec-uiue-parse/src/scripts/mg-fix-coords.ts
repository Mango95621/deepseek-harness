/**
 * Backfill UI/UE document and manifest coordinates from live MasterGo values and the prefix tree.
 * @module @deepseek-ai/dsh-yxspec-uiue-parse/src/scripts/mg-fix-coords
 */

import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, join, relative, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from './types.ts'

const COORD_RE = /^\(\s*(-?\d+)\s*,\s*(-?\d+)\s*\)$/

type Coordinate = readonly [number, number]

/** Model-facing description of the coordinate backfill operation. */
export const description = 'Backfill UI/UE document and manifest coordinates from live MasterGo values and the prefix tree.'

/** Operation parameters mirroring the original CLI flags. */
export const parameters = {
  live: {
    type: 'string',
    required: true,
    description: 'Path of the live all-elements JSON exported from MasterGo.',
  },
  tree: {
    type: 'string',
    required: true,
    description: 'Path of the prefix tree JSON used when live values are missing.',
  },
  root: {
    type: 'string',
    required: true,
    description: 'UIUE artifact root directory.',
  },
  apply: {
    type: 'boolean',
    description: 'When true, write corrected coordinates; when false, report only.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Read a UTF-8 file with Python-style universal newline translation. */
function readText(path: string): string {
  return readFileSync(path, 'utf8').replace(/\r\n?/g, '\n')
}

/** Whether a path names an existing directory. */
function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch (_error) {
    // Missing or unreadable paths count as absent, matching Python's os.path.isdir.
    return false
  }
}

/** Whether a path names an existing file. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (_error) {
    // Missing or unreadable paths count as absent, matching Python's os.path.isfile.
    return false
  }
}

/** Whether a value is a plain JSON object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Return a JSON object, throwing when the value is not one. */
function asRecord(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new TypeError('expected JSON object')
  return value
}

/** Return an array field, treating absent or non-array values as empty. */
function arrayOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

/** Load and parse a JSON file. */
function loadJson(path: string): unknown {
  const parsed: unknown = JSON.parse(readText(path))
  return parsed
}

/** Return a regex capture group, defaulting to an empty string when unmatched. */
function group(match: RegExpExecArray, index: number): string {
  return match[index] ?? ''
}

/** Format a value the way Python's f-string formatting does. */
function pyText(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (value === true) return 'True'
  if (value === false) return 'False'
  return String(value)
}

/** Compare two strings by code point, matching Python sorting. */
function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

/** Whether a required argument is absent. */
function isMissing(value: unknown): boolean {
  return value === undefined || value === null
}

/** Yield each directory with its file names in depth-first order, matching Python's os.walk. */
function* walkFiles(root: string): Generator<{ dir: string; files: string[] }> {
  if (!isDirectory(root)) return
  const entries = readdirSync(root, { withFileTypes: true })
  yield { dir: root, files: entries.filter(entry => entry.isFile()).map(entry => entry.name) }
  for (const entry of entries) {
    if (entry.isDirectory()) yield* walkFiles(join(root, entry.name))
  }
}

/** Build the live node coordinate map from the live export. */
function buildLive(live: unknown): Map<string, Coordinate> {
  const result = new Map<string, Coordinate>()
  if (!isRecord(live)) return result
  for (const screenRaw of arrayOf(live.screens)) {
    if (!isRecord(screenRaw)) continue
    for (const elementRaw of arrayOf(screenRaw.elements)) {
      if (!isRecord(elementRaw)) continue
      result.set(pyText(elementRaw.nodeId), [
        Math.trunc(Number(elementRaw.x)),
        Math.trunc(Number(elementRaw.y)),
      ])
    }
  }
  return result
}

/** Build the prefix-tree node coordinate map relative to each screen origin. */
function buildTree(tree: unknown): Map<string, Coordinate> {
  const result = new Map<string, Coordinate>()
  if (!isRecord(tree)) return result
  for (const domainRaw of arrayOf(tree.domains)) {
    if (!isRecord(domainRaw)) continue
    for (const screenRaw of arrayOf(domainRaw.screens)) {
      if (!isRecord(screenRaw)) continue
      const sx = screenRaw.x || 0
      const sy = screenRaw.y || 0
      for (const elementRaw of arrayOf(screenRaw.elements)) {
        if (!isRecord(elementRaw)) continue
        result.set(pyText(elementRaw.nodeId), [
          Math.trunc(Number(elementRaw.x)) - Number(sx),
          Math.trunc(Number(elementRaw.y)) - Number(sy),
        ])
      }
    }
  }
  return result
}

/** Replace coordinate cells in one markdown table following the manifest row order. */
function fixMd(
  path: string,
  ordered: readonly (readonly [string, string])[],
  truth: ReadonlyMap<string, Coordinate>,
  stats: Record<string, number>,
  tag: string,
  apply: boolean,
): void {
  if (!isFile(path)) return
  const lines = readText(path).split('\n')
  let rowIndex = 0
  let changed = 0
  const out: string[] = []
  for (const line of lines) {
    if (!line.startsWith('|') || line.startsWith('| ---') || line.startsWith('| 元素')
      || line.startsWith('| 名称') || line.startsWith('| 分区') || line.startsWith('| 状态')) {
      out.push(line)
      continue
    }
    const cells = line.split('|')
    let coordIndex: number | undefined
    for (let i = 0; i < cells.length; i += 1) {
      if (COORD_RE.test((cells[i] ?? '').trim())) {
        coordIndex = i
        break
      }
    }
    if (coordIndex === undefined || rowIndex >= ordered.length) {
      out.push(line)
      continue
    }
    const entry = ordered[rowIndex]
    if (entry === undefined) {
      out.push(line)
      continue
    }
    const [name, nodeId] = entry
    const rowText = cells.join('|')
    if (name && !rowText.includes(name)) {
      out.push(line)
      continue
    }
    rowIndex += 1
    const target = truth.get(nodeId)
    if (target === undefined) {
      out.push(line)
      continue
    }
    const old = COORD_RE.exec((cells[coordIndex] ?? '').trim())
    if (old === null) {
      out.push(line)
      continue
    }
    if (Math.trunc(Number(group(old, 1))) === target[0] && Math.trunc(Number(group(old, 2))) === target[1]) {
      out.push(line)
      continue
    }
    cells[coordIndex] = ` (${pyText(target[0])},${pyText(target[1])}) `
    out.push(cells.join('|'))
    changed += 1
  }
  if (changed > 0 && apply) writeFileSync(path, out.join('\n'), 'utf8')
  stats[tag] = (stats[tag] ?? 0) + changed
}

/**
 * Run the coordinate backfill operation.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and log lines.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const missing: string[] = []
  if (isMissing(args.live)) missing.push('--live')
  if (isMissing(args.tree)) missing.push('--tree')
  if (isMissing(args.root)) missing.push('--root')
  if (missing.length > 0) {
    return {
      exitCode: 2,
      output: [
        'usage: mg_fix_coords.py [-h] --live LIVE --tree TREE --root ROOT [--apply]',
        `mg_fix_coords.py: error: the following arguments are required: ${missing.join(', ')}`,
      ].join('\n'),
    }
  }
  const lines: string[] = []
  try {
    const livePath = resolve(ctx.cwd, args.live)
    const treePath = resolve(ctx.cwd, args.tree)
    const root = resolve(ctx.cwd, args.root)
    const apply = args.apply ?? false
    const liveMap = buildLive(loadJson(livePath))
    const treeMap = buildTree(loadJson(treePath))
    const truth = new Map(treeMap)
    for (const [key, value] of liveMap) truth.set(key, value)

    const stats: Record<string, number> = {}
    let flat = 0
    let mismatched = 0
    const uiRoot = join(root, 'ui')
    for (const { dir, files } of walkFiles(uiRoot)) {
      if (!files.includes('manifest.json')) continue
      const manifestPath = join(dir, 'manifest.json')
      const manifest = asRecord(loadJson(manifestPath))
      const elements = arrayOf(manifest.elements)
      if (elements.length === 0) continue
      const rel = relative(root, dir).replaceAll('\\', '/')
      const ordered: [string, string][] = []
      let dirty = false
      for (const raw of elements) {
        const element = asRecord(raw)
        const nodeId = pyText(element.nodeId)
        const target = truth.get(nodeId)
        if (target !== undefined) {
          ordered.push([element.name ? pyText(element.name) : '', nodeId])
          const currentX = Math.trunc(Number(element.x || 0))
          const currentY = Math.trunc(Number(element.y || 0))
          if (currentX !== target[0] || currentY !== target[1]) {
            if (apply) {
              element.x = target[0]
              element.y = target[1]
            }
            dirty = true
            flat += 1
          }
        } else {
          ordered.push([element.name ? pyText(element.name) : '', nodeId])
          mismatched += 1
        }
      }
      if (apply && dirty) {
        writeFileSync(manifestPath, JSON.stringify(manifest, null, 1), 'utf8')
      }
      const screenMd = join(dir, `${basename(dir)}.md`)
      fixMd(screenMd, ordered, truth, stats, 'ui_md', apply)
      const parts = rel.split('/')
      const dom = parts.length > 1 ? parts[1] ?? '' : ''
      const ueMd = join(root, 'ue', dom, `${basename(dir)}.md`)
      fixMd(ueMd, ordered, truth, stats, 'ue_md', apply)
    }

    lines.push(`[mg_fix_coords] mode=${apply ? 'APPLY' : 'DRY-RUN'}`)
    lines.push(`[mg_fix_coords] manifest 坐标待修条数 = ${flat}`)
    lines.push(`[mg_fix_coords] 真值缺失（无 live 也无 tree）元素 = ${mismatched}`)
    for (const [key, value] of Object.entries(stats).sort(([left], [right]) => compareText(left, right))) {
      lines.push(`[mg_fix_coords] ${key} 坐标单元修正 = ${value}`)
    }
    return { exitCode: 0, output: lines.join('\n') }
  } catch (error) {
    lines.push(error instanceof Error ? error.message : String(error))
    return { exitCode: 1, output: lines.join('\n') }
  }
}
