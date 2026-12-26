/**
 * Requirement ↔ scene ↔ pixel visual-spec traceability report.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/pc-verify/pc-req-trace
 */

import { mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import {
  isDir,
  isFile,
  isRecord,
  pyJsonDumps,
  pyReadText,
  pyStr,
  pyTruthy,
  resolveFrom,
} from './pc-verify-shared.ts'
import { parseSpec } from './spec-loader.ts'

/** Report schema version. */
export const version = '1.0.0'

const REQ_ID_RE = /\b((?:REQ|PRD|SWR)-[A-Z0-9-]+)\b/gi
const DEFAULT_EXTS = ['.md', '.yaml', '.yml', '.json', '.txt']

/** One traceability row. */
interface TraceRow {
  visual_spec: unknown
  scene: unknown
  requirement: string | null
  missing_requirement: boolean
  req_in_dir: boolean
  scene_in_dir: boolean
  snapshot: string | null
  baseline: string | null
  broken: boolean
}

/** Recursively collect files in a directory matching the extensions. */
function scanFiles(dir: string, exts: readonly string[] = DEFAULT_EXTS): string[] {
  if (!isDir(dir)) return []
  const out: string[] = []
  const walk = (current: string): void => {
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch (_error) {
      return
    }
    entries.sort((left, right) => left.name.localeCompare(right.name))
    for (const entry of entries) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile() && exts.includes(extname(entry.name).toLowerCase())) out.push(full)
    }
  }
  walk(dir)
  return out
}

/** Extract requirement ids and their source files. */
function extractRequirements(dir: string): Record<string, string[]> {
  const reqs: Record<string, string[]> = {}
  for (const file of scanFiles(dir)) {
    let text: string
    try {
      text = pyReadText(file)
    } catch (_error) {
      continue
    }
    for (const match of text.matchAll(REQ_ID_RE)) {
      const id = (match[1] ?? '').toUpperCase()
      const reqList = reqs[id] ?? []
      reqList.push(file)
      reqs[id] = reqList
    }
  }
  return reqs
}

/** Extract scene names from filenames and YAML name/scene keys. */
function extractScenes(dir: string): Record<string, string[]> {
  const scenes: Record<string, string[]> = {}
  for (const file of scanFiles(dir)) {
    const extension = extname(file)
    const name = basename(file, extension)
    const nameList = scenes[name] ?? []
    nameList.push(file)
    scenes[name] = nameList
    let text: string
    try {
      text = pyReadText(file)
    } catch (_error) {
      continue
    }
    for (const match of text.matchAll(/^\s*(?:name|scene)\s*:\s*([\w.-]+)/gm)) {
      const sceneName = match[1] ?? ''
      const sceneList = scenes[sceneName] ?? []
      sceneList.push(file)
      scenes[sceneName] = sceneList
    }
  }
  return scenes
}

/** Load visual-spec entries through the shared spec loader. */
function loadVisualSpec(specPath: string): Record<string, unknown>[] {
  const doc: unknown = parseSpec(specPath)
  if (isRecord(doc)) {
    const candidate = (Array.isArray(doc.specs) && doc.specs.length > 0
      ? doc.specs
      : Array.isArray(doc.visual_specs) && doc.visual_specs.length > 0
        ? doc.visual_specs
        : [])
    return Array.isArray(candidate) ? candidate.filter(isRecord) : []
  }
  if (Array.isArray(doc)) return doc.filter(isRecord)
  return isRecord(doc) ? [doc] : []
}

/** Find the first top-level PPM matching `<exe>__<scene>__<n>.ppm`. */
function findScenePpm(dir: string, scene: string): string | null {
  if (!isDir(dir)) return null
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch (_error) {
    return null
  }
  const escaped = scene.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pattern = new RegExp(`^.*__${escaped}__.*\\.ppm$`)
  const hits = names.filter(name => pattern.test(name)).sort()
  const first = hits[0]
  return first === undefined ? null : join(dir, first)
}

/** Read an own property with a fallback, distinguishing missing from null. */
function getOwn(record: Record<string, unknown>, key: string, fallback: unknown): unknown {
  return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : fallback
}

/**
 * Build traceability rows for all visual specs.
 * @param reqs - Extracted requirements keyed by uppercase id.
 * @param scenes - Extracted scene names.
 * @param specs - Visual-spec entries.
 * @param snapDir - Snapshot directory.
 * @param baseDir - Baseline directory.
 * @returns Rows and the count of broken chains.
 */
export function buildTrace(
  reqs: Record<string, string[]>,
  scenes: Record<string, string[]>,
  specs: Record<string, unknown>[],
  snapDir: string,
  baseDir: string,
): { rows: TraceRow[]; broken_count: number } {
  const rows: TraceRow[] = []
  for (const spec of specs) {
    const sid = getOwn(spec, 'id', '?')
    const scene = getOwn(spec, 'scene', '?')
    const requirement = spec.requirement || spec.req_id || spec.derived_from || null
    const reqId = requirement === null ? null : pyStr(requirement)
    const sceneName = pyStr(scene)
    const snap = findScenePpm(snapDir, sceneName)
    const base = findScenePpm(baseDir, sceneName)
    const reqOk = reqId === null || reqId === '' ? true : Object.prototype.hasOwnProperty.call(reqs, reqId.toUpperCase())
    const sceneOk = Object.prototype.hasOwnProperty.call(scenes, sceneName)
    const carrierOk = snap !== null || base !== null
    const missingReq = reqId === null
    const broken = !(reqOk && sceneOk && carrierOk) || missingReq
    rows.push({
      visual_spec: sid,
      scene,
      requirement: reqId,
      missing_requirement: missingReq,
      req_in_dir: Boolean(reqId && Object.prototype.hasOwnProperty.call(reqs, reqId.toUpperCase())),
      scene_in_dir: sceneOk,
      snapshot: snap,
      baseline: base,
      broken,
    })
  }
  return { rows, broken_count: rows.filter(row => row.broken).length }
}

/** Model-facing description of the traceability report. */
export const description = 'Build a requirement ↔ scene ↔ pixel traceability table for visual '
  + 'specs, reporting broken links as JSON or Markdown.'

/** Operation parameters mirroring the original `pc_req_trace.py` CLI flags. */
export const parameters = {
  reqDir: {
    type: 'string',
    description: 'Requirement document directory (default project/specs/prd).',
  },
  sceneDir: {
    type: 'string',
    description: 'Scenario directory (default project/scenarios).',
  },
  spec: {
    type: 'string',
    required: true,
    description: 'visual_spec YAML path.',
  },
  snapshotDir: {
    type: 'string',
    description: 'Snapshot directory (default pc_verify_out/snap).',
  },
  baselineDir: {
    type: 'string',
    description: 'Baseline directory (default project/visual/baseline).',
  },
  out: {
    type: 'string',
    description: 'Optional JSON output path.',
  },
  md: {
    type: 'string',
    description: 'Optional Markdown traceability table path.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Generate the traceability report through the skill tool contract.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON/summary output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const specPath = resolveFrom(ctx.cwd, args.spec)
  if (!isFile(specPath)) {
    return { exitCode: 2, output: `[pc_req_trace] 缺少 visual_spec: ${specPath}` }
  }
  const reqDir = args.reqDir ?? 'project/specs/prd'
  const sceneDir = args.sceneDir ?? 'project/scenarios'
  const snapshotDir = args.snapshotDir ?? 'pc_verify_out/snap'
  const baselineDir = args.baselineDir ?? 'project/visual/baseline'
  const reqs = extractRequirements(resolveFrom(ctx.cwd, reqDir))
  const scenes = extractScenes(resolveFrom(ctx.cwd, sceneDir))
  const specs = loadVisualSpec(specPath)
  if (specs.length === 0) {
    return { exitCode: 2, output: '[pc_req_trace] visual_spec 无条目' }
  }

  const trace = buildTrace(
    reqs,
    scenes,
    specs,
    resolveFrom(ctx.cwd, snapshotDir),
    resolveFrom(ctx.cwd, baselineDir),
  )
  const total = trace.rows.length
  const broken = trace.broken_count
  const payload = {
    tool: 'pc_req_trace',
    version,
    req_dir: reqDir,
    scene_dir: sceneDir,
    requirements: Object.keys(reqs).sort(),
    scenes: Object.keys(scenes).sort(),
    total_specs: total,
    broken_count: broken,
    rows: trace.rows,
  }
  if (args.out) {
    const outPath = resolveFrom(ctx.cwd, args.out)
    mkdirSync(dirname(outPath) || '.', { recursive: true })
    writeFileSync(outPath, pyJsonDumps(payload, { ensureAscii: false, indent: 2 }), 'utf8')
  }
  const lines: string[] = []
  if (args.md) {
    const mdPath = resolveFrom(ctx.cwd, args.md)
    mkdirSync(dirname(mdPath) || '.', { recursive: true })
    const mdLines = [
      '# 需求↔场景↔像素三向追溯',
      '',
      '| visual_spec | scene | requirement | req_in_dir | snapshot | baseline |',
      '|---|---|---|---|---|---|',
    ]
    for (const row of trace.rows) {
      const requirement = pyTruthy(row.requirement) ? pyStr(row.requirement) : ''
      mdLines.push(
        `| ${pyStr(row.visual_spec)} | ${pyStr(row.scene)} | ${requirement} `
          + `| ${pyStr(row.req_in_dir)} | ${row.snapshot ?? '✗'} | ${row.baseline ?? '✗'} |`,
      )
    }
    writeFileSync(mdPath, `${mdLines.join('\n')}\n`, 'utf8')
  } else {
    lines.push(pyJsonDumps(payload, { ensureAscii: false, indent: 2 }))
  }
  lines.push(`[pc_req_trace] ${total} 条 visual spec，${broken} 条三向断裂（缺 requirement 来源/场景/基线）`)
  return { exitCode: broken > 0 ? 1 : 0, output: lines.join('\n'), data: payload }
}
