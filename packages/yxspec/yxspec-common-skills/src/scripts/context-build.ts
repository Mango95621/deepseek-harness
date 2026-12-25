/**
 * defect-context step entry: resolve the current run, SW-ARCH/SYS-REQ docs, and
 * SQT-TC directory, run build-def-context, and write the finalized def-ctx.json.
 * @module @deepseek-ai/dsh-yxspec-common-skills/src/scripts/context-build
 */

import { randomUUID } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../types.ts'
import * as buildDefContext from './build-def-context.ts'

/** A JSON object record. */
type JsonRecord = Record<string, unknown>

/* jscpd:ignore-start -- Python-compat scalar helpers intentionally mirror the other converted script modules. */
/** Whether a value is a plain JSON object record. */
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Coerce a value to a record, returning an empty record for non-objects. */
function asRecord(value: unknown): JsonRecord {
  return isRecord(value) ? value : {}
}

/** Coerce a value to an array. */
function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

/** Python-style truthiness for JSON values. */
function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false
  if (value === 0 || value === '') return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/** Python-style `int(value or 0)`. */
function intOrZero(value: unknown): number {
  if (!pyTruthy(value)) return 0
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'number') return Math.trunc(value)
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (/^[+-]?\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10)
  }
  return 0
}

/** Message text from an unknown thrown value. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
/* jscpd:ignore-end */

/** Whether a path exists and is a regular file. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (_error) {
    // Missing or unreadable paths are not files.
    return false
  }
}

/** Whether a path exists and is a directory. */
function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch (_error) {
    // Missing or unreadable paths are not directories.
    return false
  }
}

/** List the newest immediate child directory by name. */
function newestChildDir(rootDisplay: string, cwd: string): string | null {
  const rootAbs = resolve(cwd, rootDisplay)
  if (!isDir(rootAbs)) return null
  let entries
  try {
    entries = readdirSync(rootAbs, { withFileTypes: true })
  } catch (_error) {
    // Unreadable roots have no child directories.
    return null
  }
  const names: string[] = []
  for (const entry of entries) {
    const full = join(rootAbs, entry.name)
    let directory = entry.isDirectory()
    if (!directory && entry.isSymbolicLink()) {
      try {
        directory = statSync(full).isDirectory()
      } catch (_error) {
        // Broken links are ignored.
      }
    }
    if (directory) names.push(entry.name)
  }
  if (names.length === 0) return null
  names.sort()
  const newest = names.at(-1) ?? ''
  return join(rootDisplay, newest)
}

/** Convert a single-segment glob pattern to a regular expression. */
function globPattern(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.')
  return new RegExp(`^${escaped}$`)
}

/** Return the lexicographically newest immediate entry matching a glob pattern. */
function newestFile(dirDisplay: string, pattern: string, cwd: string): string | null {
  const dirAbs = resolve(cwd, dirDisplay)
  if (!isDir(dirAbs)) return null
  let entries
  try {
    entries = readdirSync(dirAbs, { withFileTypes: true })
  } catch (_error) {
    // Unreadable directories have no matching files.
    return null
  }
  const matcher = globPattern(pattern)
  const hits = entries
    .filter(entry => matcher.test(entry.name))
    .map(entry => join(dirDisplay, entry.name))
    .sort()
  return hits.at(-1) ?? null
}

/** Model-facing description of the defect-context wrapper. */
export const description = 'Resolve the current auto-test run, SW-ARCH/SYS-REQ docs, and SQT-TC directory, '
  + 'build def-ctx.json via build-def-context, and write the finalized context copy.'

/** Operation parameters mirroring the original `context-build.py` CLI flags. */
export const parameters = {
  logsRoot: {
    type: 'string',
    required: true,
    description: 'auto_test logs root containing <run_id>/ directories.',
  },
  runId: {
    type: 'string',
    description: 'Run id for this round; empty selects the newest run under logsRoot.',
  },
  batch: {
    type: 'boolean',
    description: 'Compatibility no-op flag; run.json is authoritative.',
  },
  env: {
    type: 'string',
    description: 'Compatibility no-op environment name (default HIL); run.json is authoritative.',
  },
  version: {
    type: 'string',
    description: 'Compatibility no-op version string; run.json/def-ctx version is authoritative.',
  },
  result: {
    type: 'string',
    description: 'Compatibility no-op result filename; run.json is authoritative.',
  },
  log: {
    type: 'string',
    description: 'Compatibility no-op console.log filename; run.json is authoritative.',
  },
  defectReportsRoot: {
    type: 'string',
    required: true,
    description: 'Defect report batch root (historical DEF scan and output root).',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Finalized def-ctx.json copy path.',
  },
  sourceRoot: {
    type: 'string',
    required: true,
    description: 'Embedded source root for module candidate lookup.',
  },
  archDocDir: {
    type: 'string',
    required: true,
    description: 'Directory containing the SW-ARCH document.',
  },
  archDocGlob: {
    type: 'string',
    required: true,
    description: 'SW-ARCH filename glob pattern.',
  },
  sysReqDocDir: {
    type: 'string',
    required: true,
    description: 'Directory containing the SYS-REQ document.',
  },
  sysReqDocGlob: {
    type: 'string',
    required: true,
    description: 'SYS-REQ filename glob pattern.',
  },
  sqtTcDir: {
    type: 'string',
    required: true,
    description: 'SQT-TC directory (tc_priority/scope main path).',
  },
  sqtTpPath: {
    type: 'string',
    description: 'Optional SQT-TP path for cross-validation.',
  },
  moduleMapOverride: {
    type: 'string',
    description: 'Optional project-side module-map override table.',
  },
  startDefSeq: {
    type: 'integer',
    description: 'Override DEF start sequence; 0 scans history automatically.',
  },
  tc: {
    type: 'string',
    description: 'Comma-separated TC filter; empty processes all failed/errored cases.',
  },
  json: {
    type: 'boolean',
    description: 'Print a JSON count payload to stdout.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the defect-context wrapper.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed lines, and the count payload on success.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const cwd = ctx.cwd
  const output: string[] = []
  const finish = (exitCode: number, data?: unknown): ScriptResult =>
    (data === undefined
      ? { exitCode, output: output.join('\n') }
      : { exitCode, output: output.join('\n'), data })
  try {
    const compat: string[] = []
    if (args.env !== undefined) compat.push(`--env=${args.env || 'HIL'}`)
    if (args.batch === true) compat.push('--batch')
    if (typeof args.result === 'string' && args.result.length > 0) compat.push('--result')
    if (typeof args.log === 'string' && args.log.length > 0) compat.push('--log')
    if (typeof args.version === 'string' && args.version.length > 0) compat.push(`--version=${args.version}`)
    if (compat.length > 0) {
      output.push(`[INFO] 兼容参数（no-op，run.json 为唯一权威）已忽略：${compat.join(' ')}`)
    }

    const logsRoot = args.logsRoot
    const logsDir = typeof args.runId === 'string' && args.runId.length > 0
      ? join(logsRoot, args.runId)
      : newestChildDir(logsRoot, cwd)
    if (logsDir === null || !isDir(resolve(cwd, logsDir))) {
      output.push(`[ERR] logs 目录不存在：${logsRoot}/${args.runId || '<最新一轮>'}；请先执行 /yxspec:sqt-auto-test 产出本轮日志`)
      return finish(1)
    }
    const runJsonDisplay = join(logsDir, 'run.json')
    if (!isFile(resolve(cwd, runJsonDisplay))) {
      output.push(`[ERR] run.json 缺失：${runJsonDisplay}（视为运行器异常，不得静默产出）`)
      return finish(1)
    }

    const archDoc = newestFile(args.archDocDir, args.archDocGlob, cwd)
    const sysReqDoc = newestFile(args.sysReqDocDir, args.sysReqDocGlob, cwd)
    const sqtTcDirAbs = resolve(cwd, args.sqtTcDir)
    const outPathDisplay = args.out
    mkdirSync(resolve(cwd, dirname(outPathDisplay)), { recursive: true })

    if (typeof args.moduleMapOverride === 'string' && args.moduleMapOverride.length > 0) {
      if (!isFile(resolve(cwd, args.moduleMapOverride))) {
        output.push(`[WARN] 模块映射覆盖表不存在，按内置兜底表处理：${args.moduleMapOverride}`)
      }
    }

    const tmpCtx = join(tmpdir(), `def-ctx-${randomUUID()}.json`)

    const cmdDisplay: string[] = [
      'build-def-context',
      '--logs-dir', logsDir,
      '--project-root', '.',
      '--defect-reports-root', args.defectReportsRoot,
      '--source-root', args.sourceRoot,
      '--out', tmpCtx,
      '--pretty',
    ]
    if (archDoc !== null) cmdDisplay.push('--arch-doc', archDoc)
    if (sysReqDoc !== null) cmdDisplay.push('--sys-req-doc', sysReqDoc)
    if (isDir(sqtTcDirAbs)) cmdDisplay.push('--sqt-tc-dir', args.sqtTcDir)
    if (typeof args.sqtTpPath === 'string' && args.sqtTpPath.length > 0) cmdDisplay.push('--sqt-tp-path', args.sqtTpPath)
    if (args.startDefSeq !== undefined && args.startDefSeq !== 0) cmdDisplay.push('--start-def-seq', String(args.startDefSeq))
    if (typeof args.tc === 'string' && args.tc.length > 0) cmdDisplay.push('--tc', args.tc)
    output.push(`+ ${cmdDisplay.join(' ')}`)

    const buildArgs: buildDefContext.Args = {
      logsDir,
      projectRoot: '.',
      defectReportsRoot: args.defectReportsRoot,
      sourceRoot: args.sourceRoot,
      out: tmpCtx,
      pretty: true,
      ...(archDoc !== null ? { archDoc } : {}),
      ...(sysReqDoc !== null ? { sysReqDoc } : {}),
      ...(isDir(sqtTcDirAbs) ? { sqtTcDir: args.sqtTcDir } : {}),
      ...(typeof args.sqtTpPath === 'string' && args.sqtTpPath.length > 0 ? { sqtTpPath: args.sqtTpPath } : {}),
      ...(args.startDefSeq !== undefined && args.startDefSeq !== 0 ? { startDefSeq: args.startDefSeq } : {}),
      ...(typeof args.tc === 'string' && args.tc.length > 0 ? { tc: args.tc } : {}),
    }
    const built = await buildDefContext.run(buildArgs, { cwd })
    if (built.output.length > 0) output.push(built.output)
    if (built.exitCode !== 0) {
      try {
        unlinkSync(tmpCtx)
      } catch (_error) {
        // Missing temp file is already cleaned up.
      }
      output.push(`[ERR] build_def_context.py rc=${built.exitCode}（1=必要文件缺失 / 2=解析异常；不得静默产出）`)
      return finish(built.exitCode === 1 ? 1 : 2)
    }

    let contextData: JsonRecord
    try {
      const parsed: unknown = JSON.parse(readFileSync(tmpCtx, 'utf8'))
      if (!isRecord(parsed)) throw new TypeError('def-ctx root is not a JSON object')
      contextData = parsed
    } finally {
      try {
        unlinkSync(tmpCtx)
      } catch (_error) {
        // Missing temp file is already cleaned up.
      }
    }

    contextData.logs_dir = logsDir.replaceAll('\\', '/')
    writeFileSync(resolve(cwd, outPathDisplay), `${JSON.stringify(contextData, null, 2)}\n`, 'utf8')

    const run = asRecord(contextData.run)
    const failures = asArray(contextData.failures)
    const defects = asArray(contextData.defects)
    const clusters = asArray(contextData.clusters)
    const nonDef = asArray(contextData.non_def_cases)
    const runFailedErrored = intOrZero(run.failed) + intOrZero(run.errored)
    if (defects.length < runFailedErrored) {
      output.push(`[ERR] DEF 数下限契约失败：run.json failed+errored=${runFailedErrored} > defects=${defects.length}`)
      return finish(2)
    }

    const payload: JsonRecord = {
      ok: true,
      step: 'defect-context',
      rc: 0,
      logs_dir: logsDir,
      run_id: run.run_id ?? null,
      imei: run.imei ?? null,
      total: run.total ?? null,
      passed: run.passed ?? null,
      failed: run.failed ?? null,
      errored: run.errored ?? null,
      skipped: run.skipped ?? null,
      failures: failures.length,
      defects: defects.length,
      clusters: clusters.length,
      non_def_cases: nonDef.length,
      arch_doc: archDoc ?? '',
      sys_req_doc: sysReqDoc ?? '',
      context: outPathDisplay,
    }
    if (args.json === true) {
      output.push(JSON.stringify(payload, null, 2))
    } else {
      output.push(`def-ctx.json: ${outPathDisplay}  defects=${defects.length} failures=${failures.length} clusters=${clusters.length} non_def=${nonDef.length}`)
    }
    return finish(0, payload)
  } catch (error) {
    output.push(errorMessage(error))
    return finish(1)
  }
}
