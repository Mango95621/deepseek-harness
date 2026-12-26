/**
 * Protocol field usage verification (C5): search fields.json entries in a log
 * and classify pass/partial/fail/skipped/spec_error.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/sqt-auto-test/verify-fields
 */

import { resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  errorMessage,
  escapeRegex,
  isRecord,
  prettyJson,
  pyRound,
  pyStr,
  readTextUtf8,
  recordOrEmpty,
  splitLines,
  statOrNull,
  valueOr,
} from './common.ts'
import type { JsonObject } from './common.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Model-facing description of the field usage verifier. */
export const description = 'Verify protocol field usage against a fields.json spec in a device or PC log, '
  + 'returning pass/partial/fail/skipped/spec_error with per-field hit counts and sample lines.'

/** Operation parameters mirroring the original `verify_fields.py` CLI flags. */
export const parameters = {
  latest: {
    type: 'boolean',
    description: 'Use logs/trace.txt (mutually exclusive with log).',
  },
  log: {
    type: 'string',
    description: 'Explicit log file path (PC verification).',
  },
  spec: {
    type: 'string',
    required: true,
    description: 'fields.json specification file path.',
  },
  json: {
    type: 'boolean',
    description: 'Emit JSON instead of the human-readable summary.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** One search pattern plus the resulting field hit summary. */
interface FieldHit {
  used: boolean
  hit_count: number
  sample: string | null
  matched_pattern: string | null
}

/** Build grep patterns for one field entry. */
function buildSearchPatterns(field: JsonObject): string[] {
  const patterns: string[] = []
  const aliases = valueOr(field, 'aliases', [])
  if (Array.isArray(aliases)) {
    for (const alias of aliases) {
      if (!alias) continue
      patterns.push(`\\b${escapeRegex(pyStr(alias))}\\b`)
    }
  }
  const name = valueOr(field, 'name', '')
  if (name) patterns.push(escapeRegex(pyStr(name)))
  return patterns
}

/** Search one field across the full log text. */
function searchFieldInLog(logText: string, field: JsonObject): FieldHit {
  const patterns = buildSearchPatterns(field)
  const lines = splitLines(logText)
  let totalHits = 0
  let firstSample: string | null = null
  let matchedPattern: string | null = null
  for (const pattern of patterns) {
    let regex: RegExp
    try {
      regex = new RegExp(pattern, 'i')
    } catch (_error) {
      regex = new RegExp(escapeRegex(pattern), 'i')
    }
    for (const line of lines) {
      if (regex.test(line)) {
        totalHits += 1
        if (firstSample === null) {
          firstSample = line.trim().slice(0, 120)
          matchedPattern = pattern
        }
      }
    }
  }
  return {
    used: totalHits > 0,
    hit_count: totalHits,
    sample: firstSample,
    matched_pattern: matchedPattern,
  }
}

/** Run the verification against one spec and log. */
function runVerify(
  specDisplay: string,
  logDisplay: string,
  logAbs: string,
  asJson: boolean,
  cwd: string,
  out: string[],
): ScriptResult {
  const failSpec = (reason: string, prefix: string): ScriptResult => {
    const result: JsonObject = { verdict: 'spec_error', reason }
    if (asJson) out.push(prettyJson(result))
    else out.push(`[C5] ${prefix}: ${reason}`)
    return { exitCode: 3, output: out.join('\n'), data: result }
  }
  const specAbs = resolve(cwd, specDisplay)
  if (statOrNull(specAbs) === null) {
    const result: JsonObject = {
      verdict: 'skipped',
      reason: 'spec file not found',
      spec_file: specDisplay,
    }
    if (asJson) out.push(prettyJson(result))
    else out.push(`[C5] SKIPPED: spec file not found: ${specDisplay}`)
    return { exitCode: 4, output: out.join('\n'), data: result }
  }
  let spec: JsonObject
  try {
    const parsed: unknown = JSON.parse(readTextUtf8(specAbs))
    spec = isRecord(parsed) ? parsed : {}
  } catch (error) {
    return failSpec(errorMessage(error), 'SPEC_ERROR')
  }
  const logStat = statOrNull(logAbs)
  if (logStat === null) {
    return failSpec(`log file not found: ${logDisplay}`, 'ERROR')
  }
  let logText: string
  try {
    logText = readTextUtf8(logAbs)
  } catch (error) {
    return failSpec(errorMessage(error), 'SPEC_ERROR')
  }
  const moduleId = valueOr(spec, 'module_id', '')
  const moduleName = valueOr(spec, 'module_name', '')
  const rawFields = valueOr(spec, 'fields', [])
  const fields = Array.isArray(rawFields) ? rawFields : []
  if (fields.length === 0) {
    const result: JsonObject = {
      module_id: moduleId,
      module_name: moduleName,
      verdict: 'skipped',
      reason: 'no fields in spec',
      summary: { total: 0, used: 0, unused: 0 },
    }
    if (asJson) out.push(prettyJson(result))
    else out.push(`[C5] SKIPPED: no fields defined in spec for ${pyStr(moduleName)}`)
    return { exitCode: 4, output: out.join('\n'), data: result }
  }
  const fieldResults: JsonObject[] = []
  let usedCount = 0
  for (const rawField of fields) {
    const field = recordOrEmpty(rawField)
    const hit = searchFieldInLog(logText, field)
    if (hit.used) usedCount += 1
    fieldResults.push({
      name: valueOr(field, 'name', ''),
      section: valueOr(field, 'section', ''),
      line_range: valueOr(field, 'line_range', []),
      used: hit.used,
      hit_count: hit.hit_count,
      sample: hit.sample,
      matched_pattern: hit.matched_pattern,
    })
  }
  const total = fields.length
  const unusedCount = total - usedCount
  const useRatio = total > 0 ? usedCount / total : 0.0
  let verdict: string
  let exitCode: number
  if (useRatio === 1.0) {
    verdict = 'pass'
    exitCode = 0
  } else if (useRatio >= 0.5) {
    verdict = 'partial'
    exitCode = 1
  } else {
    verdict = 'fail'
    exitCode = 2
  }
  const result: JsonObject = {
    module_id: moduleId,
    module_name: moduleName,
    verdict,
    fields: fieldResults,
    summary: {
      total,
      used: usedCount,
      unused: unusedCount,
      use_ratio: pyRound(useRatio, 2),
    },
  }
  if (asJson) {
    out.push(prettyJson(result))
  } else {
    out.push(`[C5] ${pyStr(moduleName)} 字段验证 ${verdict.toUpperCase()}: ${usedCount}/${total} 字段使用`)
    for (const fr of fieldResults) {
      const used = fr['used'] === true
      const status = used ? '✅' : '❌'
      const sampleRaw = fr['sample']
      const sample = typeof sampleRaw === 'string' && sampleRaw.length > 0 ? sampleRaw : '-'
      out.push(`  ${status} [${pyStr(fr['section'])}] ${pyStr(fr['name'])}  hits=${pyStr(fr['hit_count'])}  `
        + `sample=${sample}`)
    }
  }
  return { exitCode, output: out.join('\n'), data: result }
}

/**
 * Run protocol field usage verification.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, output text, and structured verification result.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  if (args.latest === true && args.log !== undefined) {
    return { exitCode: 2, output: 'error: argument --log: not allowed with argument --latest' }
  }
  let logDisplay: string
  let logAbs: string
  if (args.log !== undefined && args.log.length > 0) {
    logDisplay = args.log
    logAbs = resolve(ctx.cwd, args.log)
  } else {
    logAbs = resolve(ctx.cwd, 'logs', 'trace.txt')
    logDisplay = logAbs
  }
  const out: string[] = []
  return runVerify(args.spec, logDisplay, logAbs, args.json === true, ctx.cwd, out)
}
