/**
 * Change stub-scaffold: create per-stage pending impact stubs from impact.json
 * and verify stub presence, status, and identity.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/change/stub-per-stage
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  errorMessage,
  failureResult,
  getDefault,
  isFile,
  isRecord,
  nowStamp,
  pyList,
  pyRepr,
  pyStr,
  pyTruthy,
  readText,
  splitLines,
  stripQuotes,
  toUnknownArray,
} from '../sys-arch/helpers.ts'
import type { JsonRecord } from '../sys-arch/helpers.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Count non-overlapping occurrences of a literal substring. */
function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return haystack.length + 1
  let count = 0
  let index = 0
  for (;;) {
    const found = haystack.indexOf(needle, index)
    if (found === -1) return count
    count += 1
    index = found + needle.length
  }
}

/** Fill the stub template frontmatter for one stage. */
function fillStub(template: string, crId: string, stage: string, now: string): string {
  const fm = '---\n'
    + `cr_id: "${crId}"\n`
    + `stage: "${stage}"\n`
    + 'status: "pending"\n'
    + `created_at: "${now}"\n`
    + `filled_at:   "${now}"\n`
    + '---\n'
  const second = template.indexOf('---', 3)
  const body = template.startsWith('---') && countOccurrences(template, '---') >= 2 && second >= 0
    ? template.slice(second + 3)
    : template
  return fm + body
}

/** Read simplistic frontmatter key/value pairs from a stub file. */
function readStub(stubDisplay: string, cwd: string): Record<string, string> {
  let text: string
  try {
    text = readText(resolve(cwd, stubDisplay))
  } catch (_error) {
    // Unreadable stubs yield an empty metadata map.
    return {}
  }
  const meta: Record<string, string> = {}
  let key: string | null = null
  for (const line of splitLines(text)) {
    if (line.trim() === '---') {
      if (key !== null) break
      continue
    }
    if (line.includes(':')) {
      const separator = line.indexOf(':')
      key = line.slice(0, separator)
      const value = line.slice(separator + 1)
      meta[key.trim()] = stripQuotes(value.trim())
    }
  }
  return meta
}

/** Model-facing description of the change stub-scaffold operation. */
export const description = 'Change stub-scaffold: create per-stage pending impact stubs from impact.json '
  + 'without overwriting existing stubs, and verify stub presence, status, and identity.'

/** Operation parameters mirroring the original `stub-per-stage.py` CLI flags. */
export const parameters = {
  impact: {
    type: 'string',
    required: true,
    description: 'stage-infer output impact.json path.',
  },
  specsRoot: {
    type: 'string',
    required: true,
    description: 'Specs root directory.',
  },
  template: {
    type: 'string',
    required: true,
    description: 'cr-stage-impact.md.tpl template path.',
  },
  stageDirs: {
    type: 'string',
    required: true,
    description: 'Comma-separated specs-owning stage whitelist.',
  },
  status: {
    type: 'string',
    required: true,
    description: 'Scaffold status (always pending for this command).',
  },
  verify: {
    type: 'boolean',
    description: 'Verify only; do not write stubs.',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Create or verify per-stage impact stubs.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  try {
    const cwd = ctx.cwd
    const issues: string[] = []
    if (!isFile(resolve(cwd, args.impact))) issues.push(`impact 缺失: ${args.impact}`)
    if (!isFile(resolve(cwd, args.template))) issues.push(`stub 模板缺失: ${args.template}`)
    if (issues.length > 0) return failureResult({ ok: false, issues })

    const impactRaw: unknown = JSON.parse(readText(resolve(cwd, args.impact)))
    const impact: JsonRecord = isRecord(impactRaw) ? impactRaw : {}
    const stagesRaw = impact.affected_stages
    const stages = toUnknownArray(stagesRaw)
    const allowed = args.stageDirs.split(',')
      .map(stage => stage.trim())
      .filter(stage => stage.length > 0)
    const crDir = pyStr(getDefault(impact, 'cr_dir', ''))
    const folder = basename(crDir)
    const crId = folder.toUpperCase()

    const bad = stages.filter(stage => !(typeof stage === 'string' && allowed.includes(stage)))
    if (bad.length > 0) {
      issues.push(`affected_stages 越出 specs-owning 白名单: ${pyList(bad)}（允许 ${pyList(allowed)}）`)
      return failureResult({ ok: false, issues })
    }

    const stubs: JsonRecord[] = []
    let created = 0
    let skipped = 0
    for (const stage of stages) {
      const stageText = pyStr(stage)
      const stubDisplay = join(args.specsRoot, stageText, folder, `${folder}-impact.md`)
      const record: JsonRecord = { stage, path: stubDisplay, status: null, created: false }
      const stubAbs = resolve(cwd, stubDisplay)
      if (isFile(stubAbs)) {
        skipped += 1
        const status = readStub(stubDisplay, cwd).status
        record.status = pyTruthy(status) ? status : 'pending'
      } else if (args.verify !== true) {
        mkdirSync(dirname(stubAbs), { recursive: true })
        const template = readText(resolve(cwd, args.template))
        writeFileSync(stubAbs, fillStub(template, crId, stageText, nowStamp()), 'utf8')
        created += 1
        record.created = true
        record.status = args.status
      }
      stubs.push(record)
    }

    if (args.verify === true) {
      for (const record of stubs) {
        const stubDisplay = pyStr(record.path)
        const stubAbs = resolve(cwd, stubDisplay)
        if (!isFile(stubAbs)) {
          issues.push(`stub 未就位: ${stubDisplay}`)
          continue
        }
        const meta = readStub(stubDisplay, cwd)
        if (meta.status !== args.status) {
          issues.push(`stub status 非 ${args.status}: ${stubDisplay} = ${pyRepr(meta.status ?? null)}`)
        }
        if (meta.cr_id !== crId || meta.stage !== pyStr(record.stage)) {
          issues.push(`stub cr_id/stage 与 impact 不一致: ${stubDisplay}`)
        }
      }
    }
    const section4Raw = impact.section4_only
    const nSec4 = Array.isArray(section4Raw) ? section4Raw.length : 0
    const payload = {
      ok: issues.length === 0,
      stats: {
        affected_stages: stages,
        created,
        skipped_existing: skipped,
        section4_only_count: nSec4,
        stubs,
      },
      issues,
    }
    return {
      exitCode: issues.length === 0 ? 0 : 1,
      output: JSON.stringify(payload, null, 2),
      data: payload,
    }
  } catch (error) {
    return failureResult({ ok: false, issues: [errorMessage(error)] })
  }
}
