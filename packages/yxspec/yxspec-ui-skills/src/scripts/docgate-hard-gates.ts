/**
 * Docgate hard-gates wrapper: drives single-screen gate runs (`screen`) or a
 * whole-library gate scan (`library`) and consolidates index JSON and exit codes.
 * Converted from `docgate-hard-gates.py`.
 * @module @deepseek-ai/dsh-yxspec-ui-skills/src/scripts/docgate-hard-gates
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  formatTimestamp,
  isDir,
  isFile,
  isRecord,
  pyListRepr,
  pyText,
  pyTruthy,
  readJsonSafe,
} from './uiue-verify.ts'
import type { JsonRecord } from './uiue-verify.ts'
import * as uiueGate from './uiue-gate.ts'
import * as uiueGateScan from './uiue-gate-scan.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** Process-style exit codes. */
const EXIT_OK = 0
const EXIT_FAIL = 1
const EXIT_INPUT = 2

/** Emit an input error payload. */
function emitError(error: string): ScriptResult {
  const payload = { ok: false, rc: EXIT_INPUT, error }
  return { exitCode: EXIT_INPUT, output: JSON.stringify(payload), data: payload }
}

/** Write the consolidated index JSON when a path is provided. */
function writeIndex(path: string | undefined, payload: JsonRecord, ctx: ScriptContext): void {
  if (!path) return
  const target = resolve(ctx.cwd, path)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, JSON.stringify(payload, null, 1), 'utf8')
}

/** Run the `screen` subcommand. */
async function opScreen(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const pages = (args.page ?? []).filter(page => page.length > 0)
  if (pages.length === 0) return emitError('缺 --page')
  const bad = pages.filter(page => !isFile(resolve(ctx.cwd, page, 'manifest.json')))
  if (bad.length > 0) return emitError(`page_without_manifest: ${pyListRepr(bad)}`)
  const results: JsonRecord[] = []
  const lines: string[] = []
  let worst = EXIT_OK
  for (const page of pages) {
    const outRaw = args.out ?? ''
    const gateJson = outRaw ? join(outRaw, 'gate.json') : join(page, '_verify', 'gate.json')
    const gateArgs: uiueGate.Args = {
      pageDir: page,
      expect: args.expect ?? '效果图',
      json: gateJson,
    }
    if (args.uiRoot) gateArgs.uiRoot = args.uiRoot
    if (args.font) gateArgs.font = args.font
    if (outRaw) gateArgs.out = outRaw
    if (args.structMax !== undefined && args.structMax !== '') gateArgs.structMax = Number(args.structMax)
    if (args.allMax !== undefined && args.allMax !== '') gateArgs.allMax = Number(args.allMax)
    if (args.skipGeometry) gateArgs.skipGeometry = true
    const child = await uiueGate.run(gateArgs, ctx)
    const rc = child.exitCode
    const gate = readJsonSafe(resolve(ctx.cwd, gateJson))
    const hardFail: unknown[] = []
    if (isRecord(gate)) {
      const candidatesRaw = pyTruthy(gate.checks)
        ? gate.checks
        : (pyTruthy(gate.items) ? gate.items : [])
      const candidates = Array.isArray(candidatesRaw) ? candidatesRaw : []
      for (const item of candidates) {
        if (!isRecord(item)) continue
        const passValue = Object.hasOwn(item, 'pass') ? item.pass : true
        if (pyTruthy(item.hard) && !pyTruthy(passValue)) {
          hardFail.push(pyTruthy(item.id) ? item.id : item.name)
        }
      }
    }
    const verdict = isRecord(gate) && Object.hasOwn(gate, 'verdict') ? gate.verdict : null
    const tail = child.output.trim()
      ? child.output.trim().split(/\r\n|\r|\n/).filter(line => line.trim().length > 0).slice(-15)
      : []
    results.push({
      page,
      rc,
      gate_json: gateJson,
      verdict,
      hard_fail: hardFail,
      stdout_tail: tail,
    })
    if (!args.json) {
      lines.push(`[${rc}] ${page}  verdict=${pyText(verdict)}  hard_fail=${pyListRepr(hardFail)}`)
    } else if (rc !== EXIT_OK && child.output.trim()) {
      lines.push(child.output.replace(/\s+$/, ''))
    }
    worst = rc !== EXIT_INPUT ? Math.max(worst, rc) : EXIT_INPUT
  }
  const hardFailedCount = results.filter(result => result.rc !== EXIT_OK).length
  const index = {
    schema: 'yxspec.mastergo-doc-gate/1',
    generated: formatTimestamp(new Date()),
    op: 'screen',
    page_count: results.length,
    hard_failed_count: hardFailedCount,
    pages: results,
  }
  writeIndex(args.index, index, ctx)
  const payload = {
    ok: worst === EXIT_OK,
    rc: worst,
    op: 'screen',
    page_count: results.length,
    hard_failed_count: hardFailedCount,
    index: args.index || '',
  }
  lines.push(JSON.stringify(payload))
  return { exitCode: worst, output: lines.join('\n'), data: index }
}

/** Run the `library` subcommand. */
async function opLibrary(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const uiRootRaw = args.uiRoot ?? ''
  if (!isDir(resolve(ctx.cwd, uiRootRaw))) {
    return emitError(`ui_root_not_found: ${uiRootRaw}`)
  }
  const outRaw = args.out ?? ''
  if (!outRaw) {
    return emitError('库级体检必须给 --out（独立产物目录；不给会写各屏 _verify/，污染并发会话工作树）')
  }
  const scanArgs: uiueGateScan.Args = {
    uiRoot: uiRootRaw,
    out: outRaw,
    jobs: args.jobs ?? 4,
    timeout: args.timeout ?? 600,
  }
  if (args.skipGeometry) scanArgs.skipGeometry = true
  if (args.only) scanArgs.only = args.only
  if (args.exclude) scanArgs.exclude = args.exclude
  if (args.staged) scanArgs.staged = true
  if (args.quiet) scanArgs.quiet = true
  const child = await uiueGateScan.run(scanArgs, ctx)
  const rc = child.exitCode
  const lines: string[] = []
  if (child.output.trim() && (!args.json || rc !== EXIT_OK)) {
    lines.push(child.output.replace(/\s+$/, ''))
  }
  const reportBase = resolve(ctx.cwd, outRaw)
  const reportRaw = readJsonSafe(join(reportBase, '体检表.json'))
  const report: JsonRecord = isRecord(reportRaw) ? reportRaw : {}
  const pagesRaw = pyTruthy(report.records)
    ? report.records
    : (pyTruthy(report.pages) ? report.pages : (pyTruthy(report.results) ? report.results : []))
  const pages = Array.isArray(pagesRaw) ? pagesRaw : []
  let passed: unknown = isRecord(reportRaw) && Object.hasOwn(reportRaw, 'passed')
    ? reportRaw.passed
    : null
  if ((passed === null || passed === undefined) && pages.length > 0) {
    passed = pages.filter(item => isRecord(item)
      && (item.exit === 0 || item.verdict === 'PASS' || item.verdict === 'pass')).length
  }
  const failDist: Record<string, number> = {}
  for (const item of pages) {
    if (!isRecord(item)) continue
    const checks = Array.isArray(item.checks) ? item.checks : []
    for (const check of checks) {
      if (!isRecord(check) || check.result !== 'FAIL') continue
      const keyRaw = pyTruthy(check.key) ? check.key : check.name
      const key = keyRaw === null || keyRaw === undefined ? 'null' : String(keyRaw)
      failDist[key] = (failDist[key] ?? 0) + 1
    }
  }
  const failDistribution = pyTruthy(report.fail_distribution)
    ? report.fail_distribution
    : (Object.keys(failDist).length > 0 ? failDist : null)
  const pageCount = Array.isArray(pagesRaw) ? pages.length : null
  const reportJson = join(outRaw, '体检表.json')
  const reportMd = join(outRaw, '体检表.md')
  const index = {
    schema: 'yxspec.mastergo-doc-gate/1',
    generated: formatTimestamp(new Date()),
    op: 'library',
    ui_root: uiRootRaw,
    out_dir: outRaw,
    page_count: pageCount,
    passed: passed ?? null,
    fail_distribution: failDistribution,
    report_json: reportJson,
    report_md: reportMd,
  }
  writeIndex(args.index, index, ctx)
  const payload = {
    ok: rc === EXIT_OK,
    rc,
    op: 'library',
    page_count: pageCount,
    passed: passed ?? null,
    fail_distribution: failDistribution,
    report: reportMd,
    index: args.index || '',
  }
  lines.push(JSON.stringify(payload))
  return { exitCode: rc, output: lines.join('\n'), data: index }
}

/** Model-facing description of the docgate wrapper. */
export const description = 'Run UIUE document completion gates: per-screen checks (`screen`) or the whole-library '
  + 'check table (`library`), consolidating hard-gate exit codes and index JSON.'

/** Operation parameters mirroring the original `docgate-hard-gates.py` flags and subcommands. */
export const parameters = {
  command: {
    type: 'string',
    enum: ['screen', 'library'],
    required: true,
    description: 'Subcommand to run.',
  },
  page: {
    type: 'array',
    items: { type: 'string' },
    description: 'Page directories (screen, repeatable).',
  },
  uiRoot: {
    type: 'string',
    description: 'UI tree root (library required; screen optional).',
  },
  expect: {
    type: 'string',
    description: 'Reference image name (screen, default 效果图).',
  },
  font: {
    type: 'string',
    description: 'TTF font for text rendering (screen).',
  },
  out: {
    type: 'string',
    description: 'Artifact directory (screen) or independent output root (library).',
  },
  structMax: {
    type: 'string',
    description: 'Structural-region hard line override (screen; empty keeps manifest/default).',
  },
  allMax: {
    type: 'string',
    description: 'Whole-image hard line override (screen; empty keeps manifest/default).',
  },
  skipGeometry: {
    type: 'boolean',
    description: 'Skip per-element geometry checks.',
  },
  jobs: {
    type: 'integer',
    description: 'Parallel workers (library, default 4).',
  },
  only: {
    type: 'string',
    description: 'Comma-separated domains to scan (library).',
  },
  exclude: {
    type: 'string',
    description: 'Comma-separated domains to exclude (library).',
  },
  staged: {
    type: 'boolean',
    description: 'Gate only git-staged screens (library).',
  },
  timeout: {
    type: 'integer',
    description: 'Per-screen timeout seconds (library, default 600).',
  },
  quiet: {
    type: 'boolean',
    description: 'Suppress scan progress (library).',
  },
  index: {
    type: 'string',
    description: 'Aggregate index JSON output path.',
  },
  json: {
    type: 'boolean',
    description: 'Suppress captured child output on success.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the docgate wrapper.
 * @param args - validated parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code (0 pass, 1 hard failure, 2 unreadable input), output, and index payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  try {
    if (args.command === 'screen') return await opScreen(args, ctx)
    if (args.command === 'library') return await opLibrary(args, ctx)
    return emitError(`未知子命令: ${String(args.command)}`)
  } catch (error) {
    return {
      exitCode: EXIT_FAIL,
      output: `[ERR] docgate-hard-gates 异常: ${error instanceof Error ? error.name : 'Error'}: `
        + `${error instanceof Error ? error.message : String(error)}`,
    }
  }
}
