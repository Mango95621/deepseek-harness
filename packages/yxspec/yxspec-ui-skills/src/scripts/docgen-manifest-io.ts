/**
 * Docgen manifest I/O wrapper: routes UI markdown generation and transition-index
 * rebuilds, returning protocol JSON and process-style exit codes.
 * Converted from `docgen-manifest-io.py`.
 * @module @deepseek-ai/dsh-yxspec-ui-skills/src/scripts/docgen-manifest-io
 */

import { join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  isDir,
  isFile,
} from './uiue-verify.ts'
import * as genUiMd from './gen-ui-md.ts'
import * as genTransitionIndex from './gen-transition-index.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** Process-style exit codes. */
const EXIT_OK = 0
const EXIT_INPUT = 2

/** Emit an input error payload. */
function emitError(error: string): ScriptResult {
  const payload = { ok: false, rc: EXIT_INPUT, error }
  return { exitCode: EXIT_INPUT, output: JSON.stringify(payload), data: payload }
}

/** Run the `ui-md` subcommand. */
async function opUiMd(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const page = args.page ?? ''
  if (!isFile(resolve(ctx.cwd, page, 'manifest.json'))) {
    return emitError(`page_without_manifest: ${page}`)
  }
  const childArgs: genUiMd.Args = { pageDir: page }
  if (args.out) childArgs.out = args.out
  const child = await genUiMd.run(childArgs, ctx)
  const lines: string[] = []
  if (child.output.trim() && (!args.json || child.exitCode !== EXIT_OK)) {
    lines.push(child.output.replace(/\s+$/, ''))
  }
  const payload = {
    ok: child.exitCode === EXIT_OK,
    rc: child.exitCode,
    op: 'ui-md',
    page,
    out: args.out || join(page, '（<screen>.md）'),
  }
  lines.push(JSON.stringify(payload))
  return { exitCode: child.exitCode, output: lines.join('\n'), data: payload }
}

/** Run the `transition-index` subcommand. */
async function opTransitionIndex(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const root = args.root ?? ''
  if (!isDir(resolve(ctx.cwd, root))) return emitError(`root_not_found: ${root}`)
  const childArgs: genTransitionIndex.Args = {
    root,
    check: Boolean(args.check),
  }
  if (args.outJson) childArgs.outJson = args.outJson
  if (args.outMd) childArgs.outMd = args.outMd
  if (args.inheritFrom) childArgs.inheritFrom = args.inheritFrom
  if (args.date) childArgs.date = args.date
  if (args.excludeDomain && args.excludeDomain.length > 0) childArgs.excludeDomain = args.excludeDomain
  const child = await genTransitionIndex.run(childArgs, ctx)
  const lines: string[] = []
  if (child.output.trim() && (!args.json || child.exitCode !== EXIT_OK)) {
    lines.push(child.output.replace(/\s+$/, ''))
  }
  const payload = {
    ok: child.exitCode === EXIT_OK,
    rc: child.exitCode,
    op: 'transition-index',
    root,
    check_only: Boolean(args.check),
    out_json: args.outJson || join(root, 'transition-index.json'),
    out_md: args.outMd || join(root, 'transition-index.md'),
  }
  lines.push(JSON.stringify(payload))
  return { exitCode: child.exitCode, output: lines.join('\n'), data: payload }
}

/** Model-facing description of the docgen wrapper. */
export const description = 'Generate the machine-derived UI markdown (`ui-md`) or mechanically rebuild the '
  + 'transition index with check mode (`transition-index`), returning protocol JSON.'

/** Operation parameters mirroring the original `docgen-manifest-io.py` flags and subcommands. */
export const parameters = {
  command: {
    type: 'string',
    enum: ['ui-md', 'transition-index'],
    required: true,
    description: 'Subcommand to run.',
  },
  page: {
    type: 'string',
    description: 'Page directory containing manifest.json (ui-md).',
  },
  out: {
    type: 'string',
    description: 'Output markdown path (ui-md).',
  },
  root: {
    type: 'string',
    description: 'parsed_ui_ue library root (transition-index).',
  },
  outJson: {
    type: 'string',
    description: 'Output JSON path (transition-index).',
  },
  outMd: {
    type: 'string',
    description: 'Output markdown path (transition-index).',
  },
  inheritFrom: {
    type: 'string',
    description: 'Inherited code snapshot JSON (transition-index).',
  },
  date: {
    type: 'string',
    description: 'Fixed generated date (transition-index).',
  },
  excludeDomain: {
    type: 'array',
    items: { type: 'string' },
    description: 'Domains to exclude (transition-index, repeatable).',
  },
  check: {
    type: 'boolean',
    description: 'Check only without writing (transition-index).',
  },
  json: {
    type: 'boolean',
    description: 'Suppress captured child output on success.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the docgen wrapper.
 * @param args - validated parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, output lines, and protocol payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  switch (args.command) {
    case 'ui-md':
      return opUiMd(args, ctx)
    case 'transition-index':
      return opTransitionIndex(args, ctx)
    default:
      return emitError(`未知子命令: ${String(args.command)}`)
  }
}
