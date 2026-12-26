/**
 * Render-diff composite gate: assemble staged layers, compare with the official
 * assembled render, and turn a failed `pass` into exit code 1.
 * Converted from `render-diff-composite.py`.
 * @module @deepseek-ai/dsh-yxspec-ui-skills/src/scripts/render-diff-composite
 */

import { statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  formatTimestamp,
  isRecord,
  writeTextFile,
} from './uiue-verify.ts'
import type { JsonRecord } from './uiue-verify.ts'
import * as verifyRender from './verify-render.ts'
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

/** Extract the last JSON object line from captured child output. */
function lastJsonLine(text: string): JsonRecord {
  const lines = text.split(/\r\n|\r|\n/).map(line => line.trim()).filter(line => line.length > 0)
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index] ?? ''
    if (line.startsWith('{') && line.endsWith('}')) {
      try {
        const parsed: unknown = JSON.parse(line)
        if (isRecord(parsed)) return parsed
      } catch (_error) {
        // Non-JSON brace lines are skipped.
        continue
      }
    }
  }
  return {}
}

/** Model-facing description of the composite verification gate. */
export const description = 'Compose staged layers at manifest coordinates, compare with the official assembled '
  + 'render, and emit the render-diff gate report.'

/** Operation parameters mirroring the original `render-diff-composite.py` CLI flags. */
export const parameters = {
  command: {
    type: 'string',
    enum: ['composite'],
    description: 'Subcommand (default composite).',
  },
  src: {
    type: 'string',
    required: true,
    description: 'Cutout directory containing manifest.json and 组装渲染.png.',
  },
  staging: {
    type: 'string',
    required: true,
    description: 'Staging directory containing import_list.json and 1x PNGs.',
  },
  official: {
    type: 'string',
    description: 'Official reference image; defaults to <src>/组装渲染.png.',
  },
  threshold: {
    type: 'number',
    description: 'Passing threshold (default 2.0/255).',
  },
  index: {
    type: 'string',
    description: 'Report JSON output path.',
  },
  json: {
    type: 'boolean',
    description: 'Suppress captured child output on success.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the composite verification gate.
 * @param args - validated parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code (0 pass, 1 diff over threshold, 2 unreadable input), output, and report.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const threshold = args.threshold ?? 2.0
  const emitError = (error: string): ScriptResult => {
    const payload = { ok: false, rc: EXIT_INPUT, error }
    return { exitCode: EXIT_INPUT, output: JSON.stringify(payload), data: payload }
  }
  const manifestPath = join(args.src, 'manifest.json')
  const importListPath = join(args.staging, 'import_list.json')
  for (const path of [manifestPath, importListPath]) {
    if (!isFile(resolve(ctx.cwd, path))) return emitError(`input_not_found: ${path}`)
  }
  const officialArg = args.official || join(args.src, '组装渲染.png')
  if (!isFile(resolve(ctx.cwd, officialArg))) {
    return emitError(`official_not_found: ${officialArg}（不要拿效果图顶替——那是自证）`)
  }
  const child = await verifyRender.run({
    src: args.src,
    staging: args.staging,
    official: officialArg,
    threshold,
  }, ctx)
  const out = child.output
  let rc = child.exitCode
  const summary = lastJsonLine(out)
  const passed = Boolean(summary.pass)
  if (!passed && rc === EXIT_OK) rc = EXIT_FAIL
  const lines: string[] = []
  if (out.trim() && (!args.json || rc !== EXIT_OK)) lines.push(out.replace(/\s+$/, ''))
  const report = {
    schema: 'yxspec.mastergo-verify-render/1',
    generated: formatTimestamp(new Date()),
    cutout_src: args.src,
    staging: args.staging,
    official: officialArg,
    threshold,
    mean_abs_diff: summary.mean_abs_diff ?? null,
    pass: passed,
    composite: summary.composite ?? null,
    note: '切图包口径的硬校验；页面口径的拼装 diff 见 doc-audit 步。'
      + '差值超线按序排查：坐标 → 漏层 → z 序 → 底图取错。',
  }
  if (args.index) {
    writeTextFile(resolve(ctx.cwd, args.index), JSON.stringify(report, null, 1))
  }
  const payload = {
    ok: rc === EXIT_OK,
    rc,
    op: 'composite',
    mean_abs_diff: report.mean_abs_diff,
    pass: passed,
    threshold,
    composite: report.composite,
    index: args.index || '',
  }
  lines.push(JSON.stringify(payload))
  return { exitCode: rc, output: lines.join('\n'), data: report }
}
