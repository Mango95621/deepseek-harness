/**
 * Element-level audit wrapper: routes visibility, geometry, locate, redundancy,
 * gap, and ink checks to their mechanical implementations and normalizes exit codes.
 * Converted from `element-audit-five-checks.py`.
 * @module @deepseek-ai/dsh-yxspec-ui-skills/src/scripts/element-audit-five-checks
 */

import { statSync } from 'node:fs'
import { resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  formatTimestamp,
  isDir,
  isRecord,
  pyListRepr,
  pyText,
  writeTextFile,
} from './uiue-verify.ts'
import type { JsonRecord } from './uiue-verify.ts'
import * as stateVisibilityAudit from './state-visibility-audit.ts'
import * as elementGeometryAudit from './element-geometry-audit.ts'
import * as elementOffsetAudit from './element-offset-audit.ts'
import * as redundancyAudit from './redundancy-audit.ts'
import * as inkDiff from './ink-diff.ts'
import * as coverageGapAudit from './coverage-gap-audit.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** Process-style exit codes. */
const EXIT_OK = 0
const EXIT_FAIL = 1
const EXIT_INPUT = 2
/** Operations whose findings gate completion. */
const GATING = new Set(['visibility', 'geometry'])

/** Whether a path exists as a regular file. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (_error) {
    // Missing or unreadable paths are not files.
    return false
  }
}

/** Extract the last JSON object line from captured output. */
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

/** Emit an input error payload. */
function emitError(error: string): ScriptResult {
  const payload = { ok: false, rc: EXIT_INPUT, error }
  return { exitCode: EXIT_INPUT, output: JSON.stringify(payload), data: payload }
}

/** Model-facing description of the element audit wrapper. */
export const description = 'Run element-level UIUE audits: visibility whitelist, per-element geometry, FFT '
  + 'offset location, redundancy screening, coverage gap, and ink diff.'

/** Operation parameters mirroring the original `element-audit-five-checks.py` CLI flags. */
export const parameters = {
  command: {
    type: 'string',
    enum: ['visibility', 'geometry', 'locate', 'redundancy', 'gap', 'ink'],
    required: true,
    description: 'Subcommand to run.',
  },
  page: {
    type: 'array',
    items: { type: 'string' },
    description: 'Page directories (repeatable).',
  },
  uiRoot: {
    type: 'string',
    description: 'UI tree root.',
  },
  expect: {
    type: 'string',
    description: 'Reference image name (default 效果图).',
  },
  tolRatio: {
    type: 'number',
    description: 'Visibility dead-id ratio threshold (default 0.3).',
  },
  quiet: {
    type: 'boolean',
    description: 'Suppress the visibility table.',
  },
  radius: {
    type: 'integer',
    description: 'Geometry template match radius (default 40).',
  },
  tolPos: {
    type: 'number',
    description: 'Geometry allowed coordinate offset (default 3.0).',
  },
  minGain: {
    type: 'number',
    description: 'Geometry confidence gain threshold (default 2.0).',
  },
  maxElemPct: {
    type: 'number',
    description: 'Geometry max canvas area percent (default 60).',
  },
  only: {
    type: 'string',
    description: 'Geometry comma-separated element names.',
  },
  composite: {
    type: 'string',
    description: 'Geometry composite image path.',
  },
  search: {
    type: 'integer',
    description: 'Locate search radius (default 72).',
  },
  tol: {
    type: 'integer',
    description: 'Locate allowed offset (default 8).',
  },
  iou: {
    type: 'number',
    description: 'Redundancy minimum IoU (default 0.4).',
  },
  diff: {
    type: 'number',
    description: 'Redundancy maximum content difference (default 15.0).',
  },
  lumBg: {
    type: 'integer',
    description: 'Gap luminance background threshold (default 45).',
  },
  minBlob: {
    type: 'integer',
    description: 'Gap minimum blob area (default 60).',
  },
  bg: {
    type: 'string',
    description: 'Ink diff true background PNG.',
  },
  threshold: {
    type: 'integer',
    description: 'Ink diff per-pixel threshold (default 40).',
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

/** Finish a subcommand, writing the consolidated index and emitting the summary. */
function finish(
  op: string,
  rc: number,
  out: string,
  args: Args,
  extra: JsonRecord,
  ctx: ScriptContext,
): ScriptResult {
  const summary = lastJsonLine(out)
  const hard = GATING.has(op)
  const effectiveRc = hard ? rc : ((rc === EXIT_OK || rc === EXIT_FAIL) ? EXIT_OK : rc)
  const index: JsonRecord = {
    schema: 'yxspec.mastergo-element-audit/1',
    generated: formatTimestamp(new Date()),
    op,
    gating: hard,
    rc: effectiveRc,
    ops_rc: rc,
    ops_summary: summary,
    ...extra,
    note: hard
      ? '硬项：发现项即 rc=1，是回修清单不是步骤失败'
      : '提示项：rc 恒 0，发现项交人裁决',
  }
  if (args.index) writeTextFile(resolve(ctx.cwd, args.index), JSON.stringify(index, null, 1))
  const lines: string[] = []
  if (out.trim() && (!args.json || rc !== EXIT_OK)) lines.push(out.replace(/\s+$/, ''))
  lines.push(JSON.stringify({
    ok: effectiveRc === EXIT_OK,
    rc: effectiveRc,
    op,
    gating: hard,
    ops_rc: rc,
    index: args.index || '',
    ...extra,
  }))
  return { exitCode: effectiveRc, output: lines.join('\n'), data: index }
}

/** Run the chosen subcommand. */
async function dispatch(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const pages = (args.page ?? []).filter(page => page.length > 0)
  switch (args.command) {
    case 'visibility': {
      const uiRoot = args.uiRoot ?? ''
      if (!isDir(resolve(ctx.cwd, uiRoot))) return emitError(`ui_root_not_found: ${uiRoot}`)
      const child = await stateVisibilityAudit.run({
        uiRoot,
        tolRatio: args.tolRatio ?? 0.3,
        quiet: Boolean(args.quiet),
      }, ctx)
      return finish('visibility', child.exitCode, child.output, args, { ui_root: uiRoot }, ctx)
    }
    case 'geometry': {
      if (pages.length === 0) return emitError('缺 --page')
      const bad = pages.filter(page => !isFile(resolve(ctx.cwd, page, 'manifest.json')))
      if (bad.length > 0) return emitError(`page_without_manifest: ${pyListRepr(bad)}`)
      let worstRc = EXIT_OK
      const blobs: string[] = []
      for (const page of pages) {
        const childArgs: elementGeometryAudit.Args = {
          pageDir: page,
          expect: args.expect ?? '效果图',
          radius: args.radius ?? 40,
          tolPos: args.tolPos ?? 3.0,
          minGain: args.minGain ?? 2.0,
          maxElemPct: args.maxElemPct ?? 60,
        }
        if (args.uiRoot) childArgs.uiRoot = args.uiRoot
        if (args.only) childArgs.only = args.only
        if (args.composite) childArgs.composite = args.composite
        const child = await elementGeometryAudit.run(childArgs, ctx)
        blobs.push(child.output)
        const rc = child.exitCode
        worstRc = rc !== EXIT_INPUT ? Math.max(worstRc, rc) : EXIT_INPUT
      }
      return finish('geometry', worstRc, blobs.join('\n'), args, { page_count: pages.length }, ctx)
    }
    case 'locate': {
      if (pages.length === 0) return emitError('缺 --page')
      const child = await elementOffsetAudit.run({
        pages,
        search: args.search ?? 72,
        tol: args.tol ?? 8,
      }, ctx)
      return finish('locate', child.exitCode, child.output, args, { page_count: pages.length }, ctx)
    }
    case 'redundancy': {
      if (pages.length === 0) return emitError('缺 --page')
      const childArgs: redundancyAudit.Args = {
        pages,
        iou: args.iou ?? 0.4,
        diff: args.diff ?? 15.0,
      }
      if (args.uiRoot) childArgs.uiRoot = args.uiRoot
      const child = await redundancyAudit.run(childArgs, ctx)
      return finish('redundancy', child.exitCode, child.output, args, { page_count: pages.length }, ctx)
    }
    case 'gap': {
      if (pages.length === 0) return emitError('缺 --page')
      const child = await coverageGapAudit.run({
        pages,
        lumBg: args.lumBg ?? 45,
        minBlob: args.minBlob ?? 60,
      }, ctx)
      return finish('gap', child.exitCode, child.output, args, { page_count: pages.length }, ctx)
    }
    case 'ink': {
      const bg = args.bg ?? ''
      if (!bg) {
        return emitError('缺 --bg（真·底图；不能是效果图整屏裁切，否则每个元素 ink 都非 0，判据失效）')
      }
      if (!isFile(resolve(ctx.cwd, bg))) return emitError(`bg_not_found: ${bg}`)
      const page = pages[0]
      if (page === undefined) return emitError('缺 --page')
      const childArgs: inkDiff.Args = {
        page,
        bg,
        expect: args.expect ?? '效果图',
        threshold: args.threshold ?? 40,
      }
      const child = await inkDiff.run(childArgs, ctx)
      return finish('ink', child.exitCode, child.output, args, { bg }, ctx)
    }
    default:
      return emitError(`未知子命令: ${pyText(args.command)}`)
  }
}

/**
 * Run the element audit wrapper.
 * @param args - validated parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, output lines, and consolidated audit index.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  return dispatch(args, ctx)
}
