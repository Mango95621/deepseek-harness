/**
 * Docverify UIUE wrapper: drives per-page UIUE verification, collects an audit
 * index (per-page exit code, mean, stats), and emits protocol JSON.
 * Converted from `docverify-uiue.py`.
 * @module @deepseek-ai/dsh-yxspec-ui-skills/src/scripts/docverify-uiue
 */

import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  formatTimestamp,
  isDir,
  isFile,
  isRecord,
  pyListRepr,
  pyRound,
  pyText,
  writeTextFile,
} from './uiue-verify.ts'
import type { JsonRecord } from './uiue-verify.ts'
import * as uiueVerify from './uiue-verify.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** Process-style exit codes. */
const EXIT_OK = 0
const EXIT_FAIL = 1
const EXIT_INPUT = 2

/** Per-page verification summary record. */
interface VerifyRecord extends JsonRecord {
  page: string
  rc: number
  verify_dir: string
  mean?: unknown
  stats?: unknown
  blocks_top?: unknown
  blocks_error?: string
  stdout_tail: string[]
}

/** Emit an input error payload. */
function emitError(error: string): ScriptResult {
  const payload = { ok: false, rc: EXIT_INPUT, error }
  return { exitCode: EXIT_INPUT, output: JSON.stringify(payload), data: payload }
}

/** Last non-empty lines of captured output, preserving original indentation. */
function outputTail(text: string, limit: number): string[] {
  const trimmed = text.trim()
  if (!trimmed) return []
  return trimmed.split(/\r\n|\r|\n/).filter(line => line.trim().length > 0).slice(-limit)
}

/** Verify one page and build its record. */
async function verifyOne(page: string, args: Args, ctx: ScriptContext): Promise<VerifyRecord> {
  const childArgs: uiueVerify.Args = {
    pageDir: page,
    expect: args.expect ?? '效果图',
    mode: args.mode ?? 'all',
  }
  if (args.uiRoot) childArgs.uiRoot = args.uiRoot
  if (args.font) childArgs.font = args.font
  if (args.out) childArgs.out = args.out
  const child = await uiueVerify.run(childArgs, ctx)
  const verifyDir = args.out || join(page, '_verify')
  const record: VerifyRecord = {
    page,
    rc: child.exitCode,
    verify_dir: verifyDir,
    stdout_tail: outputTail(child.output, 12),
  }
  const blocksPath = join(resolve(ctx.cwd, verifyDir), 'blocks.json')
  if (isFile(blocksPath)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(blocksPath, 'utf8'))
      if (isRecord(parsed)) {
        record.mean = Object.hasOwn(parsed, 'mean') ? parsed.mean : null
        record.stats = Object.hasOwn(parsed, 'stats') ? parsed.stats : null
        record.blocks_top = Array.isArray(parsed.blocks) ? parsed.blocks.slice(0, 5) : []
      }
    } catch (_error) {
      record.blocks_error = 'blocks.json 不可解析'
    }
  }
  return record
}

/** Model-facing description of the docverify wrapper. */
export const description = 'Run the UIUE document health check and assembly pre-check per page, writing an '
  + 'audit index with per-page exit codes, means, stats, and output tails.'

/** Operation parameters mirroring the original `docverify-uiue.py` CLI flags. */
export const parameters = {
  command: {
    type: 'string',
    enum: ['verify'],
    description: 'Subcommand (default verify).',
  },
  page: {
    type: 'array',
    items: { type: 'string' },
    description: 'Page directories to verify (repeatable).',
  },
  uiRoot: {
    type: 'string',
    description: 'UI tree root (second file-resolution base).',
  },
  expect: {
    type: 'string',
    description: 'Reference image name or path (default 效果图).',
  },
  mode: {
    type: 'string',
    enum: ['check', 'assemble', 'diff', 'all'],
    description: 'Verification mode (default all).',
  },
  font: {
    type: 'string',
    description: 'TTF font for approximating text: elements.',
  },
  out: {
    type: 'string',
    description: 'Output directory; defaults to <page>/_verify.',
  },
  index: {
    type: 'string',
    description: 'Audit index JSON output path.',
  },
  json: {
    type: 'boolean',
    description: 'Suppress per-page status lines.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the docverify wrapper.
 * @param args - validated parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code (1 when any page run failed, 2 for unreadable input), output, and audit index.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  if (args.command !== undefined && args.command !== 'verify') {
    return emitError(`未知子命令: ${String(args.command)}`)
  }
  const pages = (args.page ?? []).filter(page => page.length > 0)
  if (pages.length === 0) return emitError('缺 --page（至少一个屏目录）')
  if (args.uiRoot && !isDir(resolve(ctx.cwd, args.uiRoot))) {
    return emitError(`ui_root_not_found: ${args.uiRoot}`)
  }
  const bad = pages.filter(page => !isFile(resolve(ctx.cwd, page, 'manifest.json')))
  if (bad.length > 0) return emitError(`page_without_manifest: ${pyListRepr(bad)}`)

  const results: VerifyRecord[] = []
  const lines: string[] = []
  for (const page of pages) {
    const record = await verifyOne(page, args, ctx)
    results.push(record)
    if (!args.json) {
      const stats = isRecord(record.stats) ? record.stats : {}
      lines.push(`[${record.rc}] ${record.page}  mean=${pyText(record.mean)}  `
        + `struct=${pyText(stats.mean_struct)}`)
    }
  }
  const failed = results.filter(record => record.rc !== EXIT_OK)
  const rc = failed.length === 0 ? EXIT_OK : EXIT_FAIL
  const means = results.map(record => record.mean).filter((value): value is number => typeof value === 'number')
  const structs = results
    .map(record => (isRecord(record.stats) ? record.stats.mean_struct : null))
    .filter((value): value is number => typeof value === 'number')
  const meanAll = means.length > 0 ? pyRound(means.reduce((sum, value) => sum + value, 0) / means.length, 4) : null
  const meanStruct = structs.length > 0
    ? pyRound(structs.reduce((sum, value) => sum + value, 0) / structs.length, 4)
    : null
  const mode = args.mode ?? 'all'
  const expect = args.expect ?? '效果图'
  const index = {
    schema: 'yxspec.mastergo-doc-audit/1',
    generated: formatTimestamp(new Date()),
    mode,
    expect,
    page_count: results.length,
    failed_count: failed.length,
    mean_all: meanAll,
    mean_struct_mean: meanStruct,
    pages: results,
    note: '本报告只做逐项定位与报数，不判负；验收结论唯一源 = doc-gate 步的 gate.json',
  }
  if (args.index) writeTextFile(resolve(ctx.cwd, args.index), JSON.stringify(index, null, 1))
  const payload = {
    ok: rc === EXIT_OK,
    rc,
    op: 'verify',
    page_count: index.page_count,
    failed_count: index.failed_count,
    mean_all: index.mean_all,
    mean_struct_mean: index.mean_struct_mean,
    index: args.index || '',
  }
  lines.push(JSON.stringify(payload))
  return { exitCode: rc, output: lines.join('\n'), data: index }
}
