/**
 * Mapping-table step wrapper: generates the resource naming table and the
 * upstream v1 UI-LVGL handoff artifacts. Converted from `mapping-table-gen.py`.
 * @module @deepseek-ai/dsh-yxspec-ui-skills/src/scripts/mapping-table-gen
 */

import { readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  formatTimestamp,
  isRecord,
  pyText,
  writeTextFile,
} from './uiue-verify.ts'
import type { JsonRecord, Manifest } from './uiue-verify.ts'
import * as genMappingTable from './gen-mapping-table.ts'
import * as genUiLvglHandoff from './gen-ui-lvgl-handoff.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** Process-style exit codes. */
const EXIT_OK = 0
const EXIT_FAIL = 1
const EXIT_INPUT = 2

/** Whether a path exists as a regular file. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (_error) {
    // Missing or unreadable paths are not files.
    return false
  }
}

/** Read `mastergo_text_like` from a product config JSON, or return an empty list. */
function textLikeFromProduct(path: string): string[] {
  if (!path || !isFile(path)) return []
  let data: unknown
  try {
    data = JSON.parse(readFileSync(path, 'utf8'))
  } catch (_error) {
    // Missing or malformed product config does not block the step.
    return []
  }
  if (!isRecord(data)) return []
  const value = data.mastergo_text_like
  if (typeof value === 'string') {
    return value.split(',').map(item => item.trim()).filter(item => item.length > 0)
  }
  if (Array.isArray(value)) return value.map(item => pyText(item))
  return []
}

/** Emit one compact JSON summary line. */
function emitPayload(payload: Record<string, unknown>, exitCode: number, lines: string[]): ScriptResult {
  lines.push(JSON.stringify(payload))
  return { exitCode, output: lines.join('\n'), data: payload }
}

/** Run the `table` subcommand. */
async function opTable(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const src = args.src ?? ''
  const staging = args.staging ?? ''
  const outPath = args.out ?? ''
  if (!src || !staging || !outPath) {
    return emitPayload({ ok: false, rc: EXIT_INPUT, error: '缺 --src/--staging/--page/--out' }, EXIT_INPUT, [])
  }
  const manifestPath = join(src, 'manifest.json')
  const importPath = join(staging, 'import_list.json')
  for (const path of [manifestPath, importPath]) {
    if (!isFile(resolve(ctx.cwd, path))) {
      return emitPayload({ ok: false, rc: EXIT_INPUT, error: `input_not_found: ${path}` }, EXIT_INPUT, [])
    }
  }
  if (!args.page) {
    return emitPayload({ ok: false, rc: EXIT_INPUT, error: '缺 --page（表头页面名；模板不内置产品专名）' }, EXIT_INPUT, [])
  }
  let textLike = (args.textLike ?? '').trim()
  if (!textLike) {
    const productPath = args.productConfig ? resolve(ctx.cwd, args.productConfig) : ''
    const got = textLikeFromProduct(productPath)
    textLike = got.join(',')
  }
  const childArgs: genMappingTable.Args = {
    src,
    staging,
    page: args.page,
    out: outPath,
  }
  if (args.descMap) childArgs.descMap = args.descMap
  if (textLike) childArgs.textLike = textLike
  const child = await genMappingTable.run(childArgs, ctx)
  let rc = child.exitCode
  let out = child.output
  let nMan = -1
  let nLay = -1
  try {
    const manifestRaw: unknown = JSON.parse(readFileSync(resolve(ctx.cwd, manifestPath), 'utf8'))
    const layersRaw: unknown = JSON.parse(readFileSync(resolve(ctx.cwd, importPath), 'utf8'))
    if (isRecord(manifestRaw)) {
      const manifest = manifestRaw as Manifest
      nMan = Array.isArray(manifest.elements) ? manifest.elements.length : 0
    }
    nLay = Array.isArray(layersRaw) ? layersRaw.length : 0
  } catch (_error) {
    // Unreadable inputs leave the counts at -1 for the mismatch check.
    nMan = -1
    nLay = -1
  }
  if (rc === EXIT_OK && nMan >= 0 && nMan !== nLay) {
    rc = EXIT_FAIL
    out += `\n[ERR] 层数不符：manifest.elements=${nMan} vs import_list=${nLay}`
      + '（暂存与切图包不同批，或去重后未同步）\n'
  }
  if (!isFile(resolve(ctx.cwd, outPath)) && rc === EXIT_OK) {
    rc = EXIT_FAIL
    out += `\n[ERR] 未产出对照表: ${outPath}\n`
  }
  const lines: string[] = []
  if (out.trim() && (!args.json || rc !== EXIT_OK)) lines.push(out.replace(/\s+$/, ''))
  const textLikeCount = textLike.split(',').filter(item => item.trim().length > 0).length
  const report = {
    schema: 'yxspec.mastergo-mapping-table/1',
    generated: formatTimestamp(new Date()),
    page: args.page,
    cutout_src: src,
    staging,
    out: outPath,
    manifest_elements: nMan,
    import_list_layers: nLay,
    text_like_source: (args.textLike ?? '').trim()
      ? '--text-like'
      : (textLike ? (args.productConfig ?? '') : 'none'),
    text_like_count: textLikeCount,
    note: '组件名↔素材名↔坐标尺寸↔语义 全图层表 + 动态数据↔逻辑接口建议；'
      + '去重改过 img_path 的层按 asset-dedup-plan.json 回填素材名（组件名不跟着变）。',
  }
  if (args.report) writeTextFile(resolve(ctx.cwd, args.report), JSON.stringify(report, null, 1))
  return emitPayload({
    ok: rc === EXIT_OK,
    rc,
    op: 'table',
    page: args.page,
    out: outPath,
    manifest_elements: nMan,
    import_list_layers: nLay,
    text_like_count: textLikeCount,
    report: args.report || '',
  }, rc, lines)
}

/** Run the `handoff` subcommand. */
async function opHandoff(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  if (!args.page) {
    return emitPayload({ ok: false, rc: EXIT_INPUT, error: '缺 --page（页目录名；模板不内置产品专名）' }, EXIT_INPUT, [])
  }
  const mappingTable = args.mappingTable ?? ''
  const pagesDir = args.pagesDir ?? ''
  if (!mappingTable || !pagesDir) {
    return emitPayload({ ok: false, rc: EXIT_INPUT, error: '缺 --mapping-table/--pages-dir' }, EXIT_INPUT, [])
  }
  if (!isFile(resolve(ctx.cwd, mappingTable))) {
    return emitPayload({
      ok: false,
      rc: EXIT_INPUT,
      error: `mapping_table_not_found: ${mappingTable}（先跑本策略 table 子命令）`,
    }, EXIT_INPUT, [])
  }
  const mappingV1Name = args.mappingV1Name || 'ui-ue-mapping-v1.md'
  const dynamicName = args.dynamicName || 'dynamic-elements.json'
  const noteGlob = args.noteGlob || '00-*_切图注释.md'
  const dynamicSchema = args.dynamicSchema || 'yxspec.ui-dynamic-elements/v1'
  const childArgs: genUiLvglHandoff.Args = {
    page: args.page,
    mappingTable,
    pagesDir,
    noteGlob,
    mappingV1Name,
    dynamicName,
    schema: dynamicSchema,
  }
  if (args.uiDir) childArgs.uiDir = args.uiDir
  if (args.v4Manifest) childArgs.v4Manifest = args.v4Manifest
  if (args.cutoutSrc) childArgs.cutoutSrc = args.cutoutSrc
  if (args.report) childArgs.report = args.report
  const child = await genUiLvglHandoff.run(childArgs, ctx)
  let rc = child.exitCode
  let out = child.output
  let payload: JsonRecord = {}
  for (const rawLine of out.split(/\r\n|\r|\n/)) {
    const line = rawLine.trim()
    if (line.startsWith('{') && line.endsWith('}')) {
      try {
        const parsed: unknown = JSON.parse(line)
        if (isRecord(parsed)) payload = parsed
      } catch (_error) {
        // Non-JSON lines are skipped.
        continue
      }
    }
  }
  const v1 = join(pagesDir, args.page, mappingV1Name)
  const dynPath = join(pagesDir, args.page, dynamicName)
  for (const path of [v1, dynPath]) {
    if (!isFile(resolve(ctx.cwd, path)) && rc === EXIT_OK) {
      rc = EXIT_FAIL
      out += `\n[ERR] 未产出交接件: ${path}\n`
    }
  }
  const lines: string[] = []
  if (out.trim() && (!args.json || rc !== EXIT_OK)) lines.push(out.replace(/\s+$/, ''))
  const pick = (key: string): unknown => (Object.hasOwn(payload, key) ? payload[key] : null)
  return emitPayload({
    ok: rc === EXIT_OK,
    rc,
    op: 'handoff',
    page: args.page,
    mapping_v1: v1,
    dynamic_elements: dynPath,
    mapping_rows: pick('mapping_rows'),
    dynamic_true: pick('dynamic_true'),
    v4_matched: pick('v4_matched'),
    v4_unmatched: pick('v4_unmatched'),
    warnings: Object.hasOwn(payload, 'warnings') ? payload.warnings : [],
    report: args.report || '',
  }, rc, lines)
}

/** Model-facing description of the mapping-table wrapper. */
export const description = 'Generate the resource naming mapping table (`table`) or the upstream UI-LVGL v1 '
  + 'handoff artifacts (`handoff`), writing the step report JSON.'

/** Operation parameters mirroring the original `mapping-table-gen.py` flags and subcommands. */
export const parameters = {
  command: {
    type: 'string',
    enum: ['table', 'handoff'],
    required: true,
    description: 'Subcommand to run.',
  },
  src: {
    type: 'string',
    description: 'Cutout directory containing manifest.json (table).',
  },
  staging: {
    type: 'string',
    description: 'Staging directory containing import_list.json (table).',
  },
  page: {
    type: 'string',
    required: true,
    description: 'Page name (table header / page directory).',
  },
  out: {
    type: 'string',
    description: 'Mapping table markdown output path (table).',
  },
  descMap: {
    type: 'string',
    description: 'Optional JSON map of asset name to description (table).',
  },
  textLike: {
    type: 'string',
    description: 'Comma-separated text-like asset names (table); empty reads product config.',
  },
  productConfig: {
    type: 'string',
    description: 'Product config JSON with a mastergo_text_like data section (table).',
  },
  report: {
    type: 'string',
    description: 'Step report JSON output path.',
  },
  json: {
    type: 'boolean',
    description: 'Suppress captured child output on success.',
  },
  mappingTable: {
    type: 'string',
    description: 'Resource naming mapping table path (handoff).',
  },
  pagesDir: {
    type: 'string',
    description: 'Downstream pages root (handoff).',
  },
  uiDir: {
    type: 'string',
    description: 'v4 corpus root (handoff).',
  },
  v4Manifest: {
    type: 'string',
    description: 'Explicit v4 manifest.json path (handoff).',
  },
  cutoutSrc: {
    type: 'string',
    description: 'Cutout package directory (handoff).',
  },
  noteGlob: {
    type: 'string',
    description: 'Cutout note filename glob (handoff).',
  },
  mappingV1Name: {
    type: 'string',
    description: 'v1 mapping table output filename (handoff).',
  },
  dynamicName: {
    type: 'string',
    description: 'Dynamic element registry output filename (handoff).',
  },
  dynamicSchema: {
    type: 'string',
    description: 'Dynamic registry schema name (handoff).',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the mapping-table wrapper.
 * @param args - validated parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, output lines, and summary payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  if (args.command === 'table') return opTable(args, ctx)
  if (args.command === 'handoff') return opHandoff(args, ctx)
  return emitPayload({
    ok: false,
    rc: EXIT_INPUT,
    error: `未知子命令: ${args.command ?? ''}`,
  }, EXIT_INPUT, [])
}
