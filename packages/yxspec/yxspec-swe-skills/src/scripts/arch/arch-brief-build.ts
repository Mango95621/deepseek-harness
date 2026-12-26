/**
 * Build the impl-judge worker brief and the SWR SRS window slice.
 * Converted from `arch_brief_build.py`.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/arch/arch-brief-build
 */

import { existsSync, globSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Baseline SRS window size in lines. */
const WINDOW = 10

/** Entry safety cap: at most `hit + 4 * WINDOW` lines are sliced. */
const ENTRY_CAP_LINES = 4 * WINDOW

/** Entry boundary: anchor line or markdown heading. */
const ENTRY_BOUNDARY_RE = /^(?:<a id="|#### )/

/** Default spawn directory. */
const SPAWN_DIR = 'project/inputs/extracted/swe-arch/.spawn'

/** A JSON object record. */
type JsonRecord = Record<string, unknown>

/** Model-facing description of the brief builder. */
export const description = 'Build an impl-judge worker brief JSON plus its SWR-bounded SW-SRS window slice; '
  + 'exit 3 with a UF marker when all SWR anchors miss.'

/** Operation parameters mirroring the original `arch_brief_build.py` CLI flags. */
export const parameters = {
  moduleId: {
    type: 'string',
    required: true,
    description: 'Module identifier (MOD-NNN).',
  },
  moduleName: {
    type: 'string',
    required: true,
    description: 'Module display name.',
  },
  moduleType: {
    type: 'string',
    description: 'Module type: protocol|mixed|plain_logic|empty.',
  },
  swrIds: {
    type: 'string',
    required: true,
    description: 'Comma-separated needs_ai_review SWR list.',
  },
  candidatesFile: {
    type: 'string',
    required: true,
    description: 'Path to swr-impl-candidates.json.',
  },
  srsFile: {
    type: 'string',
    description: 'SW-SRS file; empty auto-selects the newest sw-srs-*.md.',
  },
  storedImplJson: {
    type: 'string',
    description: 'Path to mod-swr-mapping.json for stored impl verdicts.',
  },
  spawnDir: {
    type: 'string',
    description: 'Brief/window output directory.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Escape a literal string for use inside a regular expression. */
function regexEscape(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Split text using Python `str.splitlines()` semantics for CRLF/LF/CR endings. */
function pySplitLines(text: string): string[] {
  if (text === '') return []
  const lines = text.split(/\r\n|\n|\r/)
  if (/(?:\r\n|\n|\r)$/.test(text)) lines.pop()
  return lines
}

/** Whether an unknown value is a JSON object record. */
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Compute the entry slice `[start, end]` (1-based, right-open) from the hit line.
 * @param lines - SRS lines (0-based).
 * @param hit - 1-based hit line number.
 * @param swr - SWR identifier used to skip self-referential headings.
 * @returns start/end line bounds.
 */
function entrySpan(lines: string[], hit: number, swr: string): [number, number] {
  const own = new RegExp(regexEscape(swr), 'i')
  const start = hit
  let end = Math.min(lines.length, hit + ENTRY_CAP_LINES)
  for (let j = hit; j < end; j += 1) {
    const line = lines[j] ?? ''
    if (ENTRY_BOUNDARY_RE.test(line) && !own.test(line)) {
      end = j
      break
    }
  }
  return [start, end]
}

/** One located SWR slice: identifier, start/end lines, and slice body. */
interface LocatedSwr {
  swr: string
  start: number
  end: number
  body: string
}

/**
 * Locate each SWR heading/anchor in the SRS text and slice to the next entry boundary.
 * @param srsText - full SW-SRS text.
 * @param swrIds - SWR identifiers to locate.
 * @returns located slices in request order.
 */
export function locateSwrs(srsText: string, swrIds: string[]): LocatedSwr[] {
  const lines = pySplitLines(srsText)
  const out: LocatedSwr[] = []
  for (const swr of swrIds) {
    const eswr = regexEscape(swr)
    const rx = new RegExp(`^#### .*${eswr}|<a id=".*${eswr}"`, 'i')
    let hit = 0
    for (let index = 0; index < lines.length; index += 1) {
      if (rx.test(lines[index] ?? '')) {
        hit = index + 1
        break
      }
    }
    if (hit === 0) {
      out.push({
        swr,
        start: 0,
        end: 0,
        body: `<!-- srs_window missing ${swr} (grep 未命中，worker 按从严判） -->`,
      })
      continue
    }
    const [start, end] = entrySpan(lines, hit, swr)
    const slice = lines.slice(start - 1, end).join('\n')
    out.push({
      swr,
      start,
      end,
      body: `<!-- ${swr} (SRS line ${start}~${end}) -->\n${slice}`,
    })
  }
  return out
}

/**
 * Build the brief and window files for one module.
 * @param args - validated parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed lines, and optional payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const cwd = ctx.cwd
  const spawnDir = args.spawnDir || SPAWN_DIR
  const storedImplPath = args.storedImplJson || 'project/inputs/extracted/swe-arch/mod-swr-mapping.json'
  const trackFile = resolve(cwd, 'project/runtime/swe-arch/track_current')
  let track = ''
  if (existsSync(trackFile)) {
    track = readFileSync(trackFile, 'utf8').trim()
  }
  const trackPattern = track ? `project/specs/sw-srs/${track}/*.md` : ''
  const srsGlob = trackPattern && globSync(trackPattern, { cwd }).length > 0
    ? trackPattern
    : 'project/specs/sw-srs/*.md'
  const candidates = globSync(srsGlob, { cwd })
    .map(item => item.replaceAll('\\', '/'))
    .filter((item) => {
      const name = basename(item)
      return !['verify-', 'tbd-', 'id-map-', 'review-', 'uiue-'].some(prefix => name.startsWith(prefix))
    })
    .sort()
  const srsFile = args.srsFile || candidates[candidates.length - 1] || ''
  const srsPath = srsFile ? resolve(cwd, srsFile) : ''
  if (!srsFile || !existsSync(srsPath) || !statSync(srsPath).isFile()) {
    return { exitCode: 2, output: `✗ 未找到 SW-SRS：${srsFile}` }
  }
  const srsText = readFileSync(srsPath, 'utf8')

  const swrIds = args.swrIds.split(',').map(item => item.trim()).filter(item => item.length > 0)
  if (swrIds.length === 0) {
    return { exitCode: 2, output: '✗ swr-ids 为空' }
  }

  const spawnPath = resolve(cwd, spawnDir)
  mkdirSync(spawnPath, { recursive: true })
  const mod = args.moduleId
  const windowPath = join(spawnPath, `srs-window-${mod}.md`)
  const briefPath = join(spawnPath, `brief-${mod}.json`)

  const located = locateSwrs(srsText, swrIds)
  writeFileSync(windowPath, `${located.map(item => item.body).join('\n')}\n`, 'utf8')
  const windowDisplay = join(spawnDir, `srs-window-${mod}.md`)

  const windowSize = statSync(windowPath).size
  const allMissing = located.every(item => item.body.includes('srs_window missing'))
  if (windowSize === 0 || allMissing) {
    const ufPath = join(spawnPath, `uf-arch-b11-${mod}.json`)
    writeFileSync(ufPath, JSON.stringify({ module: mod, type: 'srs_window_empty' }), 'utf8')
    return {
      exitCode: 3,
      output: `⚠ srs-window-${mod}.md 切片为空（该模块 SWR 全部 grep 未命中），降级：`
        + 'impl_status=unknown + UF(srs_window_empty) + 跳过该模块 spawn',
      data: { module: mod, type: 'srs_window_empty', brief: null },
    }
  }

  let storedImpl: JsonRecord = {}
  const storedPath = resolve(cwd, storedImplPath)
  if (existsSync(storedPath) && statSync(storedPath).isFile()) {
    try {
      const raw: unknown = JSON.parse(readFileSync(storedPath, 'utf8'))
      if (isRecord(raw)) {
        const modules = isRecord(raw.modules) ? raw.modules : {}
        const entry = modules[mod]
        if (isRecord(entry) && isRecord(entry.stored_impl)) {
          storedImpl = entry.stored_impl
        }
      }
    } catch (_error) {
      // Malformed stored mapping falls back to an empty stored verdict map.
      storedImpl = {}
    }
  }

  const brief = {
    module_id: mod,
    module_name: args.moduleName,
    module_type: args.moduleType ?? '',
    swr_ids: swrIds,
    candidates_file: args.candidatesFile,
    srs_window_file: windowDisplay.replaceAll('\\', '/'),
    stored_impl: storedImpl,
    output_file: join(spawnDir, `impl-judge-${mod}.json`).replaceAll('\\', '/'),
  }
  writeFileSync(briefPath, JSON.stringify(brief, null, 2), 'utf8')
  const briefDisplay = join(spawnDir, `brief-${mod}.json`)
  const lineCount = pySplitLines(readFileSync(windowPath, 'utf8')).length
  return {
    exitCode: 0,
    output: `✓ brief=${briefDisplay}  window=${windowDisplay} (${lineCount} 行)`,
    data: brief,
  }
}
