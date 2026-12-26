/**
 * State-visibility whitelist consistency audit: verifies that every
 * `state-visibility.json` whitelist z-index still exists in the page manifest
 * and that name/file snapshots did not drift. Converted from `state_visibility_audit.py`.
 * @module @deepseek-ai/dsh-yxspec-ui-skills/src/scripts/state-visibility-audit
 */

import { globSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  isFile,
  isRecord,
  isDir,
  pyFixed,
  pyListRepr,
  pyTruthy,
  readJsonSafe,
} from './uiue-verify.ts'
import type { JsonRecord, ManifestElement } from './uiue-verify.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** Per-screen state-visibility audit outcome. */
export interface StateVisibilityAudit {
  screen: string
  status: 'OK' | 'DRIFT' | 'BROKEN' | 'NO_MANIFEST'
  dead: number
  shifted: number
  total: number
  ratio?: number
  detail: unknown[]
}

/** Model-facing description of the state-visibility audit. */
export const description = 'Audit state-visibility.json whitelists against each page manifest: dead z ids, '
  + 'name/file drift, and broken whitelist ratio.'

/** Operation parameters mirroring the original `state_visibility_audit.py` CLI flags. */
export const parameters = {
  uiRoot: {
    type: 'string',
    required: true,
    description: 'UI tree root containing <domain>/<screen>/manifest.json.',
  },
  tolRatio: {
    type: 'number',
    description: 'Dead-id ratio above which a screen is BROKEN (default 0.3).',
  },
  quiet: {
    type: 'boolean',
    description: 'Only print screens that are not OK.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Normalize a file snapshot: drop directories and strip uiue-parse text dedup suffixes. */
function normFile(path: unknown): string {
  let value = basename(typeof path === 'string' ? path : '')
  if (value.startsWith('text:')) value = value.replace(/\s[2-9]$/, '')
  return value
}

/**
 * Audit one state-visibility.json file against its sibling manifest.
 * @param svPath - path to state-visibility.json.
 * @param tolRatio - dead-id ratio threshold for BROKEN.
 * @returns audit record matching the original Python dictionary.
 */
export function auditScreen(svPath: string, tolRatio: number): StateVisibilityAudit {
  const dir = dirname(svPath)
  const manifestPath = join(dir, 'manifest.json')
  const screen = basename(dir)
  if (!isFile(manifestPath)) {
    return { screen, status: 'NO_MANIFEST', dead: 0, shifted: 0, total: 0, detail: [] }
  }
  const svRaw = readJsonSafe(svPath)
  const manRaw = readJsonSafe(manifestPath)
  const sv: JsonRecord = isRecord(svRaw) ? svRaw : {}
  const man: JsonRecord = isRecord(manRaw) ? manRaw : {}
  const elements = Array.isArray(man.elements) ? man.elements : []
  const byZ = new Map<unknown, ManifestElement>()
  for (const item of elements) {
    if (isRecord(item)) byZ.set(item.z, item as ManifestElement)
  }
  const visible = Array.isArray(sv.visible) ? sv.visible : []
  const dead: unknown[] = []
  const shifted: unknown[][] = []
  for (const item of visible) {
    if (!isRecord(item)) continue
    const z = item.z
    const element = byZ.get(z)
    if (element === undefined) {
      dead.push(z)
      continue
    }
    const vName = pyTruthy(item.name) ? item.name : ''
    const eName = pyTruthy(element.name) ? element.name : ''
    const nameOk = vName === eName
    const fileOk = normFile(item.file) === normFile(element.file)
    if (!nameOk || !fileOk) shifted.push([z, item.name ?? null, element.name ?? null])
  }
  const total = dead.length + shifted.length
  const ratio = total ? dead.length / total : 0
  const status: StateVisibilityAudit['status'] = ratio > tolRatio
    ? 'BROKEN'
    : (total ? 'DRIFT' : 'OK')
  return {
    screen,
    status,
    dead: dead.length,
    shifted: shifted.length,
    total: visible.length,
    ratio,
    detail: [...dead.slice(0, 8), ...shifted.slice(0, 8).map(item => item[0])],
  }
}

/** Pad text on the right to a fixed width. */
function padEndWidth(text: string, width: number): string {
  return text.length >= width ? text : text + ' '.repeat(width - text.length)
}

/** Pad text on the left to a fixed width. */
function padStartWidth(text: string, width: number): string {
  return text.length >= width ? text : ' '.repeat(width - text.length) + text
}

/** Sorted state-visibility.json paths two directory levels below the UI root.
 * @param uiRoot - parameter.
 * @returns result.
 */
export function listVisibilityFiles(uiRoot: string): string[] {
  let relativePaths: string[] = []
  try {
    relativePaths = globSync('*/*/state-visibility.json', { cwd: uiRoot })
  } catch (_error) {
    // Missing roots and unsupported patterns match no files.
    relativePaths = []
  }
  return relativePaths
    .map(rel => join(uiRoot, rel))
    .filter(path => isFile(path))
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
}

/**
 * Run the state-visibility audit.
 * @param args - validated parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code (1 when any screen is BROKEN), formatted table, and structured rows.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const uiRoot = resolve(ctx.cwd, args.uiRoot)
  const tolRatio = args.tolRatio ?? 0.3
  if (!isDir(uiRoot)) {
    return { exitCode: 1, output: `[ERR] 未找到 state-visibility.json：${args.uiRoot}` }
  }
  const paths = listVisibilityFiles(uiRoot)
  if (paths.length === 0) {
    return { exitCode: 1, output: `[ERR] 未找到 state-visibility.json：${args.uiRoot}` }
  }
  const rows = paths.map(path => auditScreen(path, tolRatio))
  const broken = rows.filter(row => row.status === 'BROKEN')
  const drift = rows.filter(row => row.status === 'DRIFT')
  const lines: string[] = []
  if (!args.quiet) {
    lines.push(`${padEndWidth('屏', 44)} ${padEndWidth('状态', 9)} ${padStartWidth('死编号', 5)} `
      + `${padStartWidth('漂移', 5)} ${padStartWidth('白名单', 6)}  样例 z`)
    lines.push('-'.repeat(104))
    for (const row of rows) {
      lines.push(`${padEndWidth(row.screen, 44)} ${padEndWidth(row.status, 9)} `
        + `${padStartWidth(String(row.dead), 5)} ${padStartWidth(String(row.shifted), 5)} `
        + `${padStartWidth(String(row.total), 6)}  ${pyListRepr(row.detail.slice(0, 6))}`)
    }
    lines.push('-'.repeat(104))
  } else {
    for (const row of [...broken, ...drift]) {
      lines.push(`${padEndWidth(row.status, 7)} ${padEndWidth(row.screen, 44)} 死编号=${row.dead} `
        + `漂移=${row.shifted} 白名单=${row.total}`)
    }
  }
  lines.push(`共 ${rows.length} 屏  损坏 ${broken.length}  漂移 ${drift.length}  `
    + `正常 ${rows.length - broken.length - drift.length}`)
  if (broken.length > 0) {
    lines.push('', '[损坏屏] 需按当前 manifest 重生成可见集（保持 ue_visible_coords 语义源不变）：')
    for (const row of broken) {
      const percent = pyFixed((row.ratio ?? 0) * 100, 0)
      lines.push(`  - ${row.screen}（死编号 ${row.dead}/${row.total} = ${percent}%）`)
    }
    return { exitCode: 1, output: lines.join('\n'), data: rows }
  }
  if (drift.length > 0) {
    lines.push('', '[漂移] 死编号为 0、过滤行为正确，仅快照过期（文本去重后缀/符号规范化/措辞），可不改。')
  }
  return { exitCode: 0, output: lines.join('\n'), data: rows }
}
