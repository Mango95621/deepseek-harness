/**
 * Drive the delivery-name derivation, the node-count baseline, and the three
 * downstream glue files from one `prefix_tree.json`.
 * @module @deepseek-ai/dsh-yxspec-uiue-parse/src/scripts/naming-nn-name
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from './types.ts'
import { run as runNaming } from './uiue-nn-name.ts'

const ILLEGAL = /[\\/:*?"<>|]/
const EXIT_OK = 0
const EXIT_BAD = 2

/** Current local timestamp in `YYYY-MM-DD HH:mm:ss`. */
function now(): string {
  const d = new Date()
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} `
    + `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

/** Clean a Windows directory name; illegal characters become `_`. */
function clean(name: unknown): string {
  return String(name ?? '').replace(ILLEGAL, '_').trim() || 'unnamed'
}

/** A JSON object from an arbitrary value. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Model-facing description of the naming operation. */
export const description = 'Derive UIUE delivery names and the node-count baseline from a prefix tree, '
  + 'write the three glue files, and record the name report.'

/** Operation parameters mirroring the original `naming-nn-name.py` CLI flags. */
export const parameters = {
  tree: {
    type: 'string',
    required: true,
    description: 'Path to the prefix_tree.json enumeration output.',
  },
  corpus: {
    type: 'string',
    required: true,
    description: 'Corpus root where _meta/name_map.json is read and name_report.json is written.',
  },
  nearPx: {
    type: 'number',
    required: true,
    description: 'Maximum pixel gap for a nearby annotation to supply screen codes (source value: 200).',
  },
  glueDir: {
    type: 'string',
    required: true,
    description: 'Runtime root where screens.json, full_frames.json, and anno_map.json are written.',
  },
  json: {
    type: 'boolean',
    description: 'Return the JSON payload instead of the human-readable summary line.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the naming driver.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, log lines, and the structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const lines: string[] = []
  const treePath = resolve(ctx.cwd, args.tree)
  let treeParsed: unknown
  try {
    treeParsed = JSON.parse(readFileSync(treePath, 'utf8'))
  } catch (_error) {
    lines.push(`[nn-name] 枚举产物缺失/不可解析: ${treePath}`)
    return { exitCode: EXIT_BAD, output: lines.join('\n') }
  }
  if (!isRecord(treeParsed)) {
    lines.push(`[nn-name] 枚举产物缺失/不可解析: ${treePath}`)
    return { exitCode: EXIT_BAD, output: lines.join('\n') }
  }

  const corpus = resolve(ctx.cwd, args.corpus)
  const naming = await runNaming({ tree: args.tree, out: args.corpus, nearPx: args.nearPx }, ctx)
  lines.push(...naming.output.split('\n').filter(line => line.length > 0))
  if (naming.exitCode !== 0) {
    lines.push(`[nn-name] 定名工具 rc=${naming.exitCode}`)
    return { exitCode: EXIT_BAD, output: lines.join('\n') }
  }

  const nmPath = join(corpus, '_meta', 'name_map.json')
  let nmRaw: unknown
  try {
    nmRaw = JSON.parse(readFileSync(nmPath, 'utf8'))
  } catch (error) {
    lines.push(`[nn-name] 不可解析 ${nmPath}: ${error instanceof Error ? error.message : String(error)}`)
    lines.push(`[nn-name] name_map 缺失或无 screens: ${nmPath}`)
    return { exitCode: EXIT_BAD, output: lines.join('\n') }
  }
  if (!isRecord(nmRaw) || !Array.isArray(nmRaw.screens)) {
    lines.push(`[nn-name] name_map 缺失或无 screens: ${nmPath}`)
    return { exitCode: EXIT_BAD, output: lines.join('\n') }
  }
  const screens = nmRaw.screens.filter(isRecord)

  const glue = resolve(ctx.cwd, args.glueDir)
  mkdirSync(glue, { recursive: true })
  const outScreens = screens.map(s => ({
    id: s.screen_nodeId ?? '',
    name: clean(s.deliverable),
    domain: clean(s.domain_label),
  }))
  const outFrames = screens.map(s => ({ id: s.screen_nodeId ?? '', name: clean(s.deliverable) }))
  const outAnno = screens.map(s => ({
    screenId: s.screen_nodeId ?? '',
    screenName: s.screen_name ?? '',
    annoText: s.anno ?? '',
    board: clean(s.domain_label),
  }))
  writeFileSync(join(glue, 'screens.json'), JSON.stringify({ screens: outScreens }, null, 1), 'utf8')
  writeFileSync(join(glue, 'full_frames.json'), JSON.stringify({ frames: outFrames }, null, 1), 'utf8')
  writeFileSync(join(glue, 'anno_map.json'), JSON.stringify(outAnno, null, 1), 'utf8')

  const baseline: Record<string, number> = {}
  for (const s of screens) {
    baseline[clean(s.deliverable)] = Math.trunc(Number(s.elem_count ?? 0)) || 0
  }
  // Node-count baseline keyed by screen nodeId; diff checks compare by id because duplicate names merge.
  const baselineById: Record<string, number> = {}
  for (const s of screens) {
    if (s.screen_nodeId) baselineById[String(s.screen_nodeId)] = Math.trunc(Number(s.elem_count ?? 0)) || 0
  }
  const needsClarify: Record<string, unknown>[] = []
  for (const s of screens) {
    const dsrc = String(s.domain_code_src ?? '')
    const ssrc = String(s.screen_code_src ?? '')
    const dl = clean(s.deliverable)
    if (dsrc !== 'screen-annotation' || ssrc !== 'screen-annotation') {
      needsClarify.push({
        deliverable: dl,
        orig: s.screen_name ?? '',
        anno: s.anno ?? '',
        domain_code_src: dsrc,
        screen_code_src: ssrc,
      })
    }
    if (/_\d+$/.test(dl)) {
      needsClarify.push({
        deliverable: dl,
        orig: s.screen_name ?? '',
        anno: s.anno ?? '',
        reason: 'name_collision_suffix',
      })
    }
  }
  const domains: string[] = []
  for (const s of screens) {
    const dl = clean(s.domain_label)
    if (!domains.includes(dl)) domains.push(dl)
  }
  const counts = {
    domains: domains.length,
    screens: screens.length,
    elements: Object.values(baseline).reduce((a, b) => a + b, 0),
    needs_clarify: needsClarify.length,
  }
  const report = {
    checked_at: now(),
    counts,
    domains,
    baseline,
    baseline_by_id: baselineById,
    needs_clarify: needsClarify,
    glue: {
      screens: join(glue, 'screens.json'),
      full_frames: join(glue, 'full_frames.json'),
      anno_map: join(glue, 'anno_map.json'),
    },
  }
  writeFileSync(join(corpus, 'name_report.json'), JSON.stringify(report, null, 1), 'utf8')

  const payload = {
    ok: true,
    rc: EXIT_OK,
    counts,
    artifacts: {
      name_map: nmPath,
      name_report: join(corpus, 'name_report.json'),
      ...report.glue,
    },
  }
  if (args.json === true) {
    lines.push(JSON.stringify(payload, null, 1))
  } else {
    lines.push(`[nn-name] 域 ${counts.domains} / 屏 ${counts.screens} / `
      + `元素 ${counts.elements} / 需澄清 ${counts.needs_clarify}`)
  }
  if (needsClarify.length > 0) {
    lines.push(`[nn-name] 提示：${needsClarify.length} 屏按 fallback/重名定名 → 必须向用户复述并由人工确认定名`
      + '（原始帧名与备注已记入 name_report.json）')
  }
  return { exitCode: EXIT_OK, output: lines.join('\n'), data: payload }
}
