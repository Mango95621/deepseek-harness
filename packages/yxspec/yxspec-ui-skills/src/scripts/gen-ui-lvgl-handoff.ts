/**
 * Generate the upstream UI-LVGL handoff artifacts: the v1 mapping table and the
 * dynamic-element registry. Converted from `gen_ui_lvgl_handoff.py`.
 * @module @deepseek-ai/dsh-yxspec-ui-skills/src/scripts/gen-ui-lvgl-handoff
 */

import { globSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import type { Dirent } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  formatTimestamp,
  isDir,
  isRecord,
  pyRepr,
  pyText,
  pyTruthy,
} from './uiue-verify.ts'
import type { JsonRecord } from './uiue-verify.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** Process-style exit codes. */
const EXIT_FAIL = 1
const EXIT_INPUT = 2

/** Mapping table six-column row pattern. */
const ROW_RE = /^\|\s*(\d+)\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*([^|]*?)\s*\|\s*([^|]*?)\s*\|\s*([^|]*?)\s*\|\s*$/
/** Dynamic-kind keyword patterns. */
const KIND_PAGE = /换页|切页|页面切换|页面跳转|切换页面|切表盘页|切车速表盘页|挡位|档位/
const KIND_VALUE = /数值刷新|刷新|读数|伸缩|百分比|里程|速度|时间|SOC|电量|填充/
const KIND_LIGHT = /点亮|闪烁|状态|显隐|显示|出现|消失|条件满足/

/** One parsed mapping-table row. */
export interface MappingRow {
  z: number
  component: string
  asset: string
  xy: string
  wh: string
  desc: string
}

/** One generated dynamic-element entry before underscore stripping. */
export interface DynamicRow extends JsonRecord {
  component: string
  asset: string
  dynamic: boolean
  kind: string
  note: string
  _z: unknown
  _source: string
}

/** Index over a v4 manifest's elements. */
export interface V4Index {
  byName: Map<string, JsonRecord>
  byAscii: Map<string, JsonRecord>
  byBox: Array<[number, number, number, number, JsonRecord]>
}

/** Compare two strings by code point order. */
function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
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

/** Cell-safe text: collapse newlines, replace pipes, trim, and limit length. */
function cellValue(value: unknown, limit = 300): string {
  const text = pyTruthy(value) ? pyText(value) : ''
  const safe = text.replace(/[\r\n]+/g, ' ').replaceAll('|', '/').trim()
  return safe.length > limit ? safe.slice(0, limit) : safe
}

/**
 * Classify dynamic text into `(kind, dynamic)` or null when no keyword matches.
 * @param text - candidate description text.
 * @returns `[kind, dynamic]` or null.
 */
export function classify(text: unknown): [string, boolean] | null {
  const value = pyTruthy(text) ? pyText(text).trim() : ''
  if (!value) return null
  if (value.includes('静态')) return ['unknown', false]
  if (KIND_PAGE.test(value)) return ['page_switch', true]
  if (KIND_VALUE.test(value)) return ['value_refresh', true]
  if (KIND_LIGHT.test(value)) return ['state_light', true]
  if (value.includes('动态')) return ['unknown', true]
  return null
}

/**
 * Parse the first six-column table in a resource naming mapping table.
 * @param path - markdown file path.
 * @returns rows sorted by z.
 */
export function parseMappingTable(path: string): MappingRow[] {
  const rows: MappingRow[] = []
  for (const line of readFileSync(path, 'utf8').split(/\r\n|\r|\n/)) {
    const trimmed = line.trim()
    const match = ROW_RE.exec(trimmed)
    if (match === null) continue
    const z = (match[1] ?? '').trim()
    const component = (match[2] ?? '').trim()
    const asset = (match[3] ?? '').trim()
    const xy = (match[4] ?? '').trim()
    const wh = (match[5] ?? '').trim()
    const desc = (match[6] ?? '').trim()
    if (component === '组件名' || [...component].every(char => char === '-')) continue
    rows.push({ z: Number.parseInt(z, 10), component, asset, xy, wh, desc })
  }
  rows.sort((left, right) => left.z - right.z)
  return rows
}

/**
 * Convert a layer name to an ASCII-safe identifier matching bulk_v4.
 * @param name - original layer name.
 * @returns ASCII-safe name, falling back to `el`.
 */
export function asciiSafe(name: unknown): string {
  const source = pyTruthy(name) ? pyText(name) : 'el'
  const safe = source.replace(/[^0-9A-Za-z_]/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '')
  return safe || 'el'
}

/** Recursively collect manifest.json files below a directory. */
function walkManifests(dir: string, out: string[]): void {
  let entries: Dirent[]
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch (_error) {
    // Missing or unreadable directories yield no manifests.
    return
  }
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walkManifests(full, out)
    else if (entry.isFile() && entry.name === 'manifest.json') out.push(full)
  }
}

/**
 * Find v4 manifest files whose parent directory name equals the page name.
 * @param uiDir - v4 corpus root.
 * @param page - page directory name.
 * @returns first hit (or null) and all hits.
 */
export function findV4Manifest(uiDir: string, page: string): [string | null, string[]] {
  if (!uiDir || !isDir(uiDir)) return [null, []]
  const found: string[] = []
  walkManifests(uiDir, found)
  const hits = found
    .filter(path => basename(dirname(path)) === page)
    .sort(compareStrings)
  if (hits.length === 0) return [null, []]
  return [hits[0] ?? null, hits]
}

/** Python `int()` for scalar manifest values; throws when not convertible. */
function toInt(value: unknown): number {
  if (typeof value === 'number') return Math.trunc(value)
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (/^[+-]?\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10)
  }
  throw new Error(`invalid int: ${pyRepr(value)}`)
}

/**
 * Build name, ASCII-name, and coordinate indexes over a v4 manifest.
 * @param manifestPath - v4 manifest path or null.
 * @returns element lookup indexes.
 */
export function loadV4Index(manifestPath: string | null): V4Index {
  const empty: V4Index = { byName: new Map(), byAscii: new Map(), byBox: [] }
  if (!manifestPath || !isFile(manifestPath)) return empty
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch (_error) {
    // Malformed manifests degrade to an empty index.
    return empty
  }
  if (!isRecord(parsed)) return empty
  const elements = Array.isArray(parsed.elements) ? parsed.elements : []
  for (const item of elements) {
    if (!isRecord(item)) continue
    const rawName = item.name
    const name = pyTruthy(rawName) ? pyText(rawName) : ''
    if (name) {
      if (!empty.byName.has(name)) empty.byName.set(name, item)
      const ascii = asciiSafe(name)
      if (!empty.byAscii.has(ascii)) empty.byAscii.set(ascii, item)
    }
    try {
      const x = toInt(Object.hasOwn(item, 'x') ? item.x : 0)
      const y = toInt(Object.hasOwn(item, 'y') ? item.y : 0)
      const w = toInt(Object.hasOwn(item, 'w') ? item.w : 0)
      const h = toInt(Object.hasOwn(item, 'h') ? item.h : 0)
      empty.byBox.push([x, y, w, h, item])
    } catch (_error) {
      // Non-numeric coordinates are skipped from coordinate matching.
      continue
    }
  }
  return empty
}

/**
 * Match a mapping row against v4 elements by name, ASCII name, then coordinates.
 * @param component - mapping row component name.
 * @param layer - layer name with `img_` removed.
 * @param index - v4 element index.
 * @param xy - coordinate cell text.
 * @param wh - size cell text.
 * @returns matched element (or null) and the match tier.
 */
export function matchV4(
  component: string,
  layer: string,
  index: V4Index,
  xy: string,
  wh: string,
): [JsonRecord | null, string] {
  void component
  if (layer && index.byName.has(layer)) return [index.byName.get(layer) ?? null, 'name']
  const key = asciiSafe(layer)
  if (index.byAscii.has(key)) return [index.byAscii.get(key) ?? null, 'ascii']
  const nums = (xy || '').match(/\d+/g)?.map(Number) ?? []
  if (nums.length >= 2) {
    const sizes = (wh || '').match(/\d+/g)?.map(Number) ?? []
    for (const [x, y, w, h, element] of index.byBox) {
      if (Math.abs(x - (nums[0] ?? 0)) <= 3 && Math.abs(y - (nums[1] ?? 0)) <= 3
        && (sizes.length < 2
          || (Math.abs(w - (sizes[0] ?? 0)) <= 2 && Math.abs(h - (sizes[1] ?? 0)) <= 2))) {
        return [element, 'coord']
      }
    }
  }
  return [null, 'none']
}

/**
 * Load and concatenate cutout annotation markdown files matching a glob.
 * @param cutoutSrc - cutout directory.
 * @param noteGlob - filename glob relative to the cutout directory.
 * @returns concatenated notes and matching file paths.
 */
export function loadCutoutNotes(cutoutSrc: string, noteGlob: string): [string, string[]] {
  if (!cutoutSrc || !isDir(cutoutSrc)) return ['', []]
  let matches: string[] = []
  try {
    matches = globSync(noteGlob, { cwd: cutoutSrc }).map(rel => join(cutoutSrc, rel))
  } catch (_error) {
    // Invalid glob patterns match no notes.
    matches = []
  }
  const files = matches.sort(compareStrings)
  const texts: string[] = []
  for (const file of files) {
    try {
      texts.push(readFileSync(file, 'utf8'))
    } catch (_error) {
      // Unreadable note files are skipped.
      continue
    }
  }
  return [texts.join('\n'), files]
}

/** Remove leading characters in a set. */
function lstripChars(value: string, chars: string): string {
  const set = new Set(chars)
  let index = 0
  while (index < value.length && set.has(value[index] ?? '')) index += 1
  return value.slice(index)
}

/**
 * Find the annotation text associated with an element name.
 * @param name - element name.
 * @param text - concatenated cutout notes.
 * @returns annotated line (plus continuation line when the name is alone on its line).
 */
export function noteFor(name: unknown, text: string): string {
  if (!pyTruthy(name) || !text) return ''
  const lines = text.split(/\r\n|\r|\n/)
  const lower = pyText(name).toLowerCase()
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    if (line.toLowerCase().includes(lower)) {
      const segment = [line.trim()]
      const bare = lstripChars(line.trim(), '-*# ').replace(/[：: ]+$/, '').trim().toLowerCase() === lower
      const next = lines[index + 1]
      if (bare && next !== undefined && next.trim()) segment.push(next.trim())
      return cellValue(segment.filter(item => item.length > 0).join(' '))
    }
  }
  return ''
}

/**
 * Merge description fragments in order, dropping empty values, dashes, and substring overlaps.
 * @param parts - candidate description fragments.
 * @returns merged description joined by `；`.
 */
export function mergeParts(...parts: unknown[]): string {
  const kept: string[] = []
  for (const part of parts) {
    const value = cellValue(part)
    if (!value || value === '—') continue
    if (kept.some(item => value.includes(item) || item.includes(value))) continue
    kept.push(value)
  }
  return kept.join('；')
}

/**
 * Combine mapping rows with v4 manifest and cutout note evidence.
 * @param mappingRows - parsed mapping rows.
 * @param index - v4 element index.
 * @param notesText - concatenated cutout notes.
 * @returns generated mapping rows, dynamic entries, and statistics.
 */
export function buildRows(
  mappingRows: readonly MappingRow[],
  index: V4Index,
  notesText: string,
): { rows: MappingRow[]; dyn: DynamicRow[]; stat: Record<string, number> } {
  const outRows: MappingRow[] = []
  const outDyn: DynamicRow[] = []
  const stat: Record<string, number> = {
    note: 0, v4_dyn: 0, table_desc: 0, none: 0,
    match_name: 0, match_ascii: 0, match_coord: 0, v4_unmatched: 0,
  }
  for (const row of mappingRows) {
    const layer = (row.component || '').replace(/^img_/, '')
    const note = noteFor(layer, notesText) || noteFor(row.component, notesText)
    const [element, how] = matchV4(row.component, layer, index, row.xy, row.wh)
    const matchKey = `match_${how}`
    stat[matchKey] = (stat[matchKey] ?? 0) + 1
    if (element === null) stat.v4_unmatched = (stat.v4_unmatched ?? 0) + 1
    const v4Dyn = element !== null && pyTruthy(element.dyn) ? pyText(element.dyn) : ''
    const v4Sem = element !== null && pyTruthy(element.sem) ? pyText(element.sem) : ''
    const desc = mergeParts(note, v4Dyn, v4Sem, row.desc) || '—'
    let kind = 'unknown'
    let dynamic = false
    let sourceUsed = 'none'
    for (const [text, tag] of [[note, 'note'], [v4Dyn, 'v4_dyn'], [row.desc, 'table_desc']] as const) {
      const classified = classify(text)
      if (classified !== null) {
        kind = classified[0]
        dynamic = classified[1]
        sourceUsed = tag
        break
      }
    }
    stat[sourceUsed] = (stat[sourceUsed] ?? 0) + 1
    outRows.push({
      z: row.z,
      component: row.component,
      asset: row.asset,
      xy: row.xy,
      wh: row.wh,
      desc,
    })
    outDyn.push({
      component: row.component,
      asset: row.asset,
      dynamic: Boolean(dynamic),
      kind,
      note: cellValue(note) || cellValue(v4Dyn) || cellValue(row.desc) || '—',
      _z: row.z,
      _source: sourceUsed,
    })
  }
  return { rows: outRows, dyn: outDyn, stat }
}

/** Write the v1 mapping table markdown. */
function writeMappingV1(path: string, page: string, rows: readonly MappingRow[], schemaNote: string): void {
  const lines: string[] = [
    `# UI-UE 对照表 v1（${page}）`,
    '',
    '> 上游还原产物（`mastergo-to-lvgl` 的 mapping-table 步生成，**禁手写**）：下游 `ui-lvgl` 的',
    '> phase-2 候选控件来源。列定义（消费方解析口径）：`z | 组件名 | 素材名 | 坐标(x,y) | 尺寸(w×h) | 语义说明`。',
    '> 组件名/素材名与《资源命名对照表.md》逐行一致；语义说明取自切图注释 / v4 语料 manifest，缺失即如实标注。',
    '',
    '| z | 组件名 | 素材名 | 坐标(x,y) | 尺寸(w×h) | 语义说明 |',
    '| --- | --- | --- | --- | --- | --- |',
  ]
  for (const row of rows) {
    lines.push(`| ${row.z} | ${row.component} | ${row.asset} | ${row.xy} | ${row.wh} | ${row.desc} |`)
  }
  lines.push('', `共 ${rows.length} 层（按 z 序，低→高）。动态元素登记见同目录 \`${schemaNote}\`。`, '')
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, lines.join('\n'), 'utf8')
}

/** Write the dynamic-elements JSON registry. */
function writeDynamic(path: string, page: string, schema: string, dyn: readonly DynamicRow[]): void {
  const elements = dyn.map((entry) => {
    const filtered: JsonRecord = {}
    for (const [key, value] of Object.entries(entry)) {
      if (!key.startsWith('_')) filtered[key] = value
    }
    return filtered
  })
  const payload = { schema, page, elements }
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify(payload, null, 1)}\n`, 'utf8')
}

/** Model-facing description of the UI-LVGL handoff generator. */
export const description = 'Generate the UI-LVGL handoff v1 mapping table and dynamic-elements registry from '
  + 'the naming mapping table, v4 manifest evidence, and cutout notes.'

/** Operation parameters mirroring the original `gen_ui_lvgl_handoff.py` CLI flags. */
export const parameters = {
  page: {
    type: 'string',
    required: true,
    description: 'Page directory name and JSON page field.',
  },
  mappingTable: {
    type: 'string',
    required: true,
    description: 'Resource naming mapping table markdown path.',
  },
  uiDir: {
    type: 'string',
    description: 'v4 corpus root (project/inputs/parsed_ui_ue/ui-v4).',
  },
  v4Manifest: {
    type: 'string',
    description: 'Explicit v4 manifest.json path for the page.',
  },
  cutoutSrc: {
    type: 'string',
    description: 'Cutout package directory containing annotation notes.',
  },
  noteGlob: {
    type: 'string',
    description: 'Cutout annotation filename glob (default 00-*_切图注释.md).',
  },
  pagesDir: {
    type: 'string',
    required: true,
    description: 'Downstream pages root (project/specs/ui-lvgl/pages).',
  },
  mappingV1Name: {
    type: 'string',
    description: 'Output v1 mapping table filename (default ui-ue-mapping-v1.md).',
  },
  dynamicName: {
    type: 'string',
    description: 'Output dynamic elements filename (default dynamic-elements.json).',
  },
  schema: {
    type: 'string',
    description: 'Dynamic elements schema name (default yxspec.ui-dynamic-elements/v1).',
  },
  report: {
    type: 'string',
    description: 'Optional report JSON output path.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Generate the UI-LVGL handoff artifacts.
 * @param args - validated parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code (1 when row/element counts differ, 2 for unreadable inputs), JSON summary, and report.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const page = args.page
  const emitJson = (payload: Record<string, unknown>, exitCode: number): ScriptResult => ({
    exitCode,
    output: JSON.stringify(payload),
    data: payload,
  })
  if (!page || page.includes('/') || page.includes('\\')) {
    return emitJson({ ok: false, error: `--page 非法（禁空/禁路径分隔符）: ${pyRepr(page)}` }, EXIT_INPUT)
  }
  const mappingTable = resolve(ctx.cwd, args.mappingTable)
  if (!isFile(mappingTable)) {
    return emitJson({ ok: false, error: `mapping_table_not_found: ${mappingTable}` }, EXIT_INPUT)
  }
  try {
    const mappingRows = parseMappingTable(mappingTable)
    if (mappingRows.length === 0) {
      return emitJson({
        ok: false,
        error: `mapping_table_has_no_layer_rows: ${mappingTable}（先跑本策略 table 子命令生成对照表）`,
      }, EXIT_INPUT)
    }
    const uiDir = args.uiDir ? resolve(ctx.cwd, args.uiDir) : ''
    const v4Manifest = args.v4Manifest ? resolve(ctx.cwd, args.v4Manifest) : ''
    const cutoutSrc = args.cutoutSrc ? resolve(ctx.cwd, args.cutoutSrc) : ''
    const pagesDir = resolve(ctx.cwd, args.pagesDir)
    const noteGlob = args.noteGlob ?? '00-*_切图注释.md'
    const mappingV1Name = args.mappingV1Name ?? 'ui-ue-mapping-v1.md'
    const dynamicName = args.dynamicName ?? 'dynamic-elements.json'
    const schema = args.schema ?? 'yxspec.ui-dynamic-elements/v1'
    const reportPath = args.report ? resolve(ctx.cwd, args.report) : ''

    let v4Path: string | null
    let v4Hits: string[]
    if (v4Manifest) {
      v4Path = isFile(v4Manifest) ? v4Manifest : null
      v4Hits = []
    } else {
      [v4Path, v4Hits] = findV4Manifest(uiDir, page)
    }
    const index = loadV4Index(v4Path)
    const nV4 = index.byBox.length
    const [notesText, noteFiles] = loadCutoutNotes(cutoutSrc, noteGlob)
    const { rows, dyn, stat } = buildRows(mappingRows, index, notesText)

    const pageDir = join(pagesDir, page)
    const v1Path = join(pageDir, mappingV1Name)
    const dynPath = join(pageDir, dynamicName)
    writeMappingV1(v1Path, page, rows, dynamicName)
    writeDynamic(dynPath, page, schema, dyn)

    let rc = 0
    const notes: string[] = []
    if (v4Path === null) {
      notes.push('v4 语料 manifest 未找到（ui_dir 未给/该页不在 v4 树）——语义/动态性仅取切图注释与对照表说明')
    }
    if (v4Hits.length > 1) {
      notes.push(`v4 树内同名屏 ${v4Hits.length} 处，取 ${v4Hits[0]}（用 --v4-manifest 可显式指定）`)
    }
    if (nV4 && rows.length !== nV4) {
      rc = EXIT_FAIL
      notes.push(`层数不符：对照表 ${rows.length} 行 vs 该页 v4 manifest ${nV4} 元素`
        + '（对照表按切图包生成、v4 按解析语料重建，两者不同批时必然不等——人工裁决，不静默）')
    }
    const kinds: Record<string, number> = {}
    for (const entry of dyn) {
      kinds[entry.kind] = (kinds[entry.kind] ?? 0) + 1
    }
    const matchCounts: Record<string, number> = {}
    for (const [key, value] of Object.entries(stat)) {
      if (key.startsWith('match_') || key === 'v4_unmatched') matchCounts[key] = value
    }
    const report = {
      schema: 'yxspec.mastergo-ui-lvgl-handoff/1',
      generated: formatTimestamp(new Date()),
      page,
      sources: {
        mapping_table: mappingTable,
        v4_manifest: v4Path ?? '',
        v4_manifest_hits: v4Hits,
        cutout_notes: noteFiles,
      },
      out: { mapping_v1: v1Path, dynamic_elements: dynPath },
      counts: {
        mapping_rows: rows.length,
        v4_manifest_elements: nV4,
        dynamic_true: dyn.filter(entry => entry.dynamic).length,
        kinds,
        match: matchCounts,
        dyn_source: {
          note: stat.note ?? 0,
          v4_dyn: stat.v4_dyn ?? 0,
          table_desc: stat.table_desc ?? 0,
          none: stat.none ?? 0,
        },
      },
      note: 'v1 对照表行集 = 《资源命名对照表.md》行集（命名权威）；动态性取切图注释 ＞ v4 manifest 的 dyn '
        + '＞ 对照表说明，判不出即 dynamic=false/kind=unknown（不编造）。',
      warnings: notes,
    }
    if (reportPath) {
      mkdirSync(dirname(reportPath), { recursive: true })
      writeFileSync(reportPath, `${JSON.stringify(report, null, 1)}\n`, 'utf8')
    }
    let v4Matched = 0
    for (const [key, value] of Object.entries(stat)) {
      if (key.startsWith('match_') && key !== 'match_none') v4Matched += value
    }
    return emitJson({
      ok: rc === 0,
      rc,
      page,
      mapping_v1: v1Path,
      dynamic_elements: dynPath,
      mapping_rows: rows.length,
      dynamic_true: report.counts.dynamic_true,
      kinds,
      v4_matched: v4Matched,
      v4_unmatched: stat.v4_unmatched ?? 0,
      warnings: notes,
    }, rc)
  } catch (error) {
    return emitJson({
      ok: false,
      error: `generation_failed: ${error instanceof Error ? error.name : 'Error'}: `
        + `${error instanceof Error ? error.message : String(error)}`,
    }, EXIT_FAIL)
  }
}
