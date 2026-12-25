/**
 * Drive the corpus rebuild: apply the overwrite guard over filled UE
 * documents, run the corpus rebuild, join design notes, and count what landed.
 * @module @deepseek-ai/dsh-yxspec-uiue-parse/src/scripts/corpus-ui-rebuild
 */

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from './types.ts'
import { run as runRebuild } from './uiue-rebuild.ts'

const EXIT_OK = 0
const EXIT_INPUT = 2
const EXIT_GUARD = 4
const LEGEND_PAT = /【[^】]*】|注释\s*\d+|注\s*\d+/

/** Current local timestamp in `YYYY-MM-DD HH:mm:ss`. */
function now(): string {
  const d = new Date()
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} `
    + `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

/** Whether a value is a plain JSON object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Return an array field, treating absent or non-array values as empty. */
function arrayOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

/** Python-style string conversion. */
function pyStr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  return String(value)
}

/** Python-style repr for a JSON value. */
function pyRepr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (typeof value === 'string') {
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
  if (Array.isArray(value)) return `[${value.map(pyRepr).join(', ')}]`
  if (isRecord(value)) {
    return `{${Object.entries(value).map(([key, item]) => `${pyRepr(key)}: ${pyRepr(item)}`).join(', ')}}`
  }
  return String(value)
}

/** Clean a Windows directory name; illegal characters become `_`. */
function clean(value: unknown): string {
  return pyStr(value ? value : '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim()
}

/** Whether a path names an existing directory. */
function isDirectory(target: string): boolean {
  try {
    return statSync(target).isDirectory()
  } catch (_error) {
    // Missing or unreadable paths count as absent.
    return false
  }
}

/** Whether a path names an existing file. */
function isFile(target: string): boolean {
  try {
    return statSync(target).isFile()
  } catch (_error) {
    // Missing or unreadable paths count as absent.
    return false
  }
}

/**
 * Walk a directory recursively and return every matching file path.
 * @param root - directory to walk.
 * @param predicate - file matcher.
 * @returns matching file paths in sorted order.
 */
function walk(root: string, predicate: (name: string) => boolean): string[] {
  const out: string[] = []
  const visit = (dir: string): void => {
    let entries: import('node:fs').Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) visit(full)
      else if (entry.isFile() && predicate(entry.name)) out.push(full)
    }
  }
  visit(root)
  return out.sort()
}

/**
 * Find UE documents that no longer contain the skeleton placeholder.
 * @param ueDir - UE document root.
 * @returns workspace-relative POSIX paths of documents considered filled.
 */
function findFilledUe(ueDir: string): string[] {
  if (!isDirectory(ueDir)) return []
  const hits: string[] = []
  for (const file of walk(ueDir, name => name.endsWith('.md'))) {
    let text: string
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      continue
    }
    if (!text.includes('🟨')) {
      hits.push(relative(ueDir, file).split(sep).join('/'))
    }
  }
  return hits
}

/** Center point of a box. */
function center(box: { x: number; y: number; w: number; h: number }): [number, number] {
  return [box.x + box.w / 2, box.y + box.h / 2]
}

/** Whether two boxes intersect, matching the Python strict-inequality test. */
function intersects(left: { x: number; y: number; w: number; h: number }, right: { x: number; y: number; w: number; h: number }): boolean {
  return !(left.x + left.w < right.x || right.x + right.w < left.x
    || left.y + left.h < right.y || right.y + right.h < left.y)
}

/** Distance between two box centers. */
function distCenters(left: { x: number; y: number; w: number; h: number }, right: { x: number; y: number; w: number; h: number }): number {
  const [ax, ay] = center(left)
  const [bx, by] = center(right)
  return Math.sqrt((ax - bx) ** 2 + (ay - by) ** 2)
}

/** Split a string on the first separator, matching Python's `split(sep, 1)`. */
function splitOnce(value: string, separator: string): string[] {
  const index = value.indexOf(separator)
  if (index < 0) return [value]
  return [value.slice(0, index), value.slice(index + separator.length)]
}

/** Extract the last path segment of a node id. */
function lastSegment(value: unknown): string {
  const parts = splitOnce(pyStr(value), '/')
  if (parts.length === 1) return parts[0] ?? ''
  return parts[1]?.split('/').pop() ?? ''
}

/** Extract the first path segment of a node id. */
function firstSegment(value: unknown): string {
  return pyStr(value).split('/')[0] ?? ''
}

/** Join design notes onto each screen's manifest, writing note_join.json files. */
function runNoteJoin(treePath: string, uiRoot: string, nameMapPath: string): Record<string, unknown> {
  const tree: unknown = JSON.parse(readFileSync(treePath, 'utf8'))
  const nameMap: unknown = JSON.parse(readFileSync(nameMapPath, 'utf8'))
  if (!isRecord(tree)) throw new TypeError('expected prefix_tree object')
  if (!isRecord(nameMap)) throw new TypeError('expected name_map object')
  const ann = arrayOf(tree.annotations).filter(isRecord)

  const domainNotes = ann.filter(item => item.hostLevel === 'domain')
  const byScreen = new Map<string, Record<string, unknown>[]>()
  const byHost = new Map<string, Record<string, unknown>[]>()
  const legendPool: Record<string, unknown>[] = []
  for (const item of ann) {
    const hostLevel = item.hostLevel
    const hostId = typeof item.hostNodeId === 'string' ? item.hostNodeId : ''
    if (hostLevel === 'element') {
      const key = lastSegment(hostId)
      const bucket = byHost.get(key)
      if (bucket) bucket.push(item)
      else byHost.set(key, [item])
    } else if (hostLevel === 'screen') {
      const bucket = byScreen.get(hostId)
      if (bucket) bucket.push(item)
      else byScreen.set(hostId, [item])
    }
    if (LEGEND_PAT.test(pyStr(item.text ?? '')) || LEGEND_PAT.test(pyStr(item.name ?? ''))) {
      legendPool.push(item)
    }
  }

  const stats: Record<string, unknown> = {
    screens: 0,
    element_notes_joined: 0,
    screen_notes: 0,
    legend_geos: 0,
    unmatched: 0,
    screens_without_notes: 0,
  }
  for (const rawScreen of arrayOf(nameMap.screens)) {
    if (!isRecord(rawScreen)) continue
    const screen = rawScreen
    const snid = pyStr(screen.screen_node_id)
    const domainName = pyStr(screen.domain_name)
    const label = screen.domain_label ? pyStr(screen.domain_label) : domainName.replace('qa_', '')
    const domainCode = pyStr(screen.domain_code)
    const screenCode = pyStr(screen.screen_code)
    const screenName = pyStr(screen.screen_name)
    const candidates: string[] = []
    for (const variant of [screenName, clean(screenName)]) {
      candidates.push(
        join(uiRoot, domainName, `${domainCode}-${screenCode}${variant}`),
        join(uiRoot, domainCode, `${domainCode}-${screenCode}${variant}`),
        join(uiRoot, label, `${label}-${screenCode}${variant}`),
      )
    }
    const sdir = candidates.find(candidate => isFile(join(candidate, 'manifest.json')))
    if (sdir === undefined) {
      stats.screens_dir_missing = Number(stats.screens_dir_missing ?? 0) + 1
      continue
    }
    const manifest: unknown = JSON.parse(readFileSync(join(sdir, 'manifest.json'), 'utf8'))
    const els = isRecord(manifest) ? arrayOf(manifest.elements).filter(isRecord) : []

    const joined: Record<string, unknown> = {
      screen: screen.deliverable,
      screen_node_id: snid,
      element_notes: {},
      screen_notes: [],
      legend_hits: {},
      unmatched: [],
    }
    const elementNotes: Record<string, unknown> = {}
    joined.element_notes = elementNotes
    const legendHits: Record<string, unknown> = {}
    joined.legend_hits = legendHits
    const unmatched: Record<string, unknown>[] = []
    joined.unmatched = unmatched
    const seenHost = new Set<unknown>()
    for (const element of els) {
      const nid = typeof element.nodeId === 'string' ? element.nodeId : ''
      const hits = [...(byHost.get(lastSegment(nid)) ?? []), ...(byHost.get(nid) ?? [])]
      if (hits.length === 0) continue
      const seenTexts = new Set<unknown>()
      const unique: unknown[] = []
      for (const hit of hits) {
        const text = hit.text
        if (text && !seenTexts.has(text)) {
          seenTexts.add(text)
          unique.push(text)
        }
      }
      elementNotes[nid] = unique.map(text => ({
        text,
        legend: LEGEND_PAT.test(pyStr(text ?? '')),
      }))
      for (const hit of hits) seenHost.add(hit.nodeId)
      stats.element_notes_joined = Number(stats.element_notes_joined ?? 0) + unique.length
    }
    const screenNotes = (byScreen.get(snid) ?? []).map(item => item.text)
    joined.screen_notes = screenNotes
    stats.screen_notes = Number(stats.screen_notes ?? 0) + screenNotes.length

    const screenLegends = legendPool.filter(item => firstSegment(item.nodeId) === snid)
    for (const legend of screenLegends) {
      const box = {
        x: Number(itemValue(legend, 'x', 0)),
        y: Number(itemValue(legend, 'y', 0)),
        w: Number(itemValue(legend, 'w', 0)),
        h: Number(itemValue(legend, 'h', 0)),
      }
      let best: unknown = null
      let bestDistance: number | null = null
      for (const element of els) {
        if (element.x === undefined || element.x === null) continue
        const eb = {
          x: Number(element.x),
          y: Number(element.y),
          w: Number(itemValue(element, 'w', 0)),
          h: Number(itemValue(element, 'h', 0)),
        }
        if (intersects(box, eb)) {
          const distance = distCenters(box, eb)
          if (bestDistance === null || distance < bestDistance) {
            best = element.nodeId ?? null
            bestDistance = distance
          }
        }
      }
      if (best !== null && bestDistance !== null && bestDistance <= 200) {
        const key = String(best)
        const existingHits = legendHits[key]
        const bucket: unknown[] = Array.isArray(existingHits) ? existingHits : []
        bucket.push({ text: legend.text ?? null, legend_ref: legend.name ?? null })
        legendHits[key] = bucket
        stats.legend_geos = Number(stats.legend_geos ?? 0) + 1
      }
    }

    const screenAnnotations = ann.filter(item => (
      item.hostLevel === 'element' && firstSegment(item.hostNodeId) === snid
    ))
    for (const item of screenAnnotations) {
      if (!seenHost.has(item.nodeId)) {
        unmatched.push({
          host: item.host ?? null,
          hostNodeId: item.hostNodeId ?? null,
          text: item.text ?? null,
        })
      }
    }
    stats.unmatched = Number(stats.unmatched ?? 0) + unmatched.length
    if (Object.keys(elementNotes).length === 0 && screenNotes.length === 0 && unmatched.length === 0) {
      stats.screens_without_notes = Number(stats.screens_without_notes ?? 0) + 1
    }
    writeFileSync(join(sdir, 'note_join.json'), JSON.stringify(joined, null, 1), 'utf8')
    stats.screens = Number(stats.screens ?? 0) + 1
  }
  stats.domain_notes = domainNotes.length
  return stats
}

/** Read a record field with a default when absent. */
function itemValue(record: Record<string, unknown>, key: string, fallback: unknown): unknown {
  const value = record[key]
  return value === undefined ? fallback : value
}

/** Model-facing description of the corpus rebuild. */
export const description = 'Rebuild the UI/UE corpus tree and its UE skeletons from the export root, '
  + 'refusing to overwrite a tree whose UE documents are already filled.'

/** Operation parameters mirroring the original `corpus-ui-rebuild.py` CLI flags. */
export const parameters = {
  export: {
    type: 'string',
    required: true,
    description: 'Path to the export root.',
  },
  anno: {
    type: 'string',
    required: true,
    description: 'Path to anno_map.json.',
  },
  names: {
    type: 'string',
    required: true,
    description: 'Path to full_frames.json.',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Destination parsed_ui_ue product root.',
  },
  clarifyDir: {
    type: 'string',
    description: 'Deprecated compatibility flag retained after the clarification subsystem was removed.',
  },
  answerMarker: {
    type: 'array',
    items: { type: 'string' },
    description: 'Deprecated compatibility flag retained after the clarification subsystem was removed.',
  },
  force: {
    type: 'boolean',
    description: 'Rebuild even when UE documents are already filled (back them up first).',
  },
  nameMap: {
    type: 'string',
    description: 'Path to the naming-step name_map.json forwarded to the rebuild as the sole naming source.',
  },
  legacyCommon: {
    type: 'boolean',
    description: 'Enable legacy shared-element deduplication into ui/_common/.',
  },
  tree: {
    type: 'string',
    description: 'Path to prefix_tree.json; with nameMap, join design notes after the rebuild.',
  },
  json: {
    type: 'boolean',
    description: 'Return the JSON payload instead of the human-readable summary line.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the corpus rebuild driver.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, log lines, and the structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const lines: string[] = []
  for (const candidate of [args.export, args.anno, args.names]) {
    if (!existsSync(resolve(ctx.cwd, candidate))) {
      lines.push(`[corpus] 输入缺件: ${candidate}`)
      return { exitCode: EXIT_INPUT, output: lines.join('\n') }
    }
  }

  const out = resolve(ctx.cwd, args.out)
  const filled = findFilledUe(join(out, 'ue'))
  if (filled.length > 0 && args.force !== true) {
    const payload = {
      ok: false,
      rc: EXIT_GUARD,
      filled_ue_files: filled.slice(0, 20),
      counts: { filled: filled.length },
      hint: 'ue/ 已有填充正文：重跑本步会清空填充（覆盖铁律）——先备份 ue/，'
        + '确需重建再显式 --force',
    }
    lines.push(args.json === true ? JSON.stringify(payload, null, 1) : pyRepr(payload))
    lines.push(`[corpus] 拒绝重跑：${filled.length} 份 ue 已填充（${pyRepr(filled.slice(0, 3))}…）`)
    return { exitCode: EXIT_GUARD, output: lines.join('\n'), data: payload }
  }

  const rebuild = await runRebuild({
    export: args.export,
    anno: args.anno,
    names: args.names,
    out: args.out,
    ...(args.nameMap !== undefined ? { nameMap: args.nameMap } : {}),
    ...(args.legacyCommon !== undefined ? { legacyCommon: args.legacyCommon } : {}),
  }, ctx)
  lines.push(...rebuild.output.split('\n').filter(line => line.length > 0))
  if (rebuild.exitCode !== 0) {
    lines.push(`[corpus] uiue_rebuild rc=${rebuild.exitCode}`)
    return { exitCode: EXIT_INPUT, output: lines.join('\n') }
  }

  const uiDir = join(out, 'ui')
  const ueDir = join(out, 'ue')
  const nameMapArg = args.nameMap ?? ''
  const treeArg = args.tree ?? ''
  let notes: Record<string, unknown> = {}
  if (nameMapArg && treeArg) {
    try {
      notes = runNoteJoin(
        resolve(ctx.cwd, treeArg),
        uiDir,
        resolve(ctx.cwd, nameMapArg),
      )
    } catch (error) {
      lines.push(error instanceof Error ? error.message : String(error))
      lines.push('[corpus] note_join rc=1')
      return { exitCode: EXIT_INPUT, output: lines.join('\n') }
    }
  }
  const screens = walk(uiDir, name => name === 'manifest.json')
  const ueDocs = walk(ueDir, name => name.endsWith('.md') && !name.startsWith('_'))
  const common = isDirectory(join(uiDir, '_common'))
  const payload = {
    ok: true,
    rc: EXIT_OK,
    counts: {
      screens: screens.length,
      ue_skeletons: ueDocs.length,
      ui_common_present: Number(common),
    },
    note_join: Object.keys(notes).length > 0 ? notes : '未运行（缺 --name-map / --tree）',
    legacy_note: common
      ? 'ui/_common/ 若为 true = 源脚本保守去重分支触发；源 §3 产物规格已取消该机制'
        + '（源内漂移，见迁移报告 §5）'
      : '',
    checked_at: now(),
  }
  if (args.json === true) {
    lines.push(JSON.stringify(payload, null, 1))
  } else {
    lines.push(`[corpus] ui 屏 ${screens.length} / ue 骨架 ${ueDocs.length} / `
      + `_common=${common ? 'True' : 'False'} / 批注 ${pyRepr(notes)}`)
  }
  return { exitCode: EXIT_OK, output: lines.join('\n'), data: payload }
}
