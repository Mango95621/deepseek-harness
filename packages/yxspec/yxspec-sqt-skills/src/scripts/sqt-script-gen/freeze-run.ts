/**
 * Converted tag-freeze strategy runner: records drift, freeze, and dry-run
 * phases into release_freeze_status.json.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/sqt-script-gen/freeze-run
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import {
  errorMessage,
  formatDateTime,
  isDir,
  isFile,
  isRecord,
  posixPath,
  pyJsonDumps,
  splitLines,
  spawnCommand,
  type SpawnOutcome,
} from './helpers.ts'

/** Model-facing description of the release-freeze phase runner. */
export const description = 'Run one release-freeze phase (drift, freeze, or dryrun), append its '
  + 'rc and output heads to the trace JSON, and return the updated payload.'

/** Operation parameters mirroring the original `freeze_run.py` flags. */
export const parameters = {
  phase: {
    type: 'string',
    required: true,
    enum: ['drift', 'freeze', 'dryrun'],
    description: 'Phase to run.',
  },
  autoTestRoot: {
    type: 'string',
    description: 'auto_test submodule root (drift/freeze cwd).',
  },
  driftModule: {
    type: 'string',
    default: 'tools.check_released_drift',
    description: 'Drift-audit module name.',
  },
  driftArgs: {
    type: 'string',
    default: '--all',
    description: 'Arguments passed to the drift-audit module.',
  },
  freezeModule: {
    type: 'string',
    default: 'tools.freeze_release',
    description: 'Freeze module name.',
  },
  tag: {
    type: 'string',
    description: 'Release tag (required for freeze and dryrun).',
  },
  feature: {
    type: 'string',
    description: '--feature value passed through to freeze.',
  },
  fromRun: {
    type: 'string',
    description: '--from-run value passed through to freeze.',
  },
  force: {
    type: 'boolean',
    description: 'Explicitly pass --force to freeze.',
  },
  releasedDir: {
    type: 'string',
    description: 'Snapshot directory for dryrun (required for dryrun).',
  },
  releasedDirRel: {
    type: 'string',
    default: 'released',
    description: 'Snapshot directory relative to auto_test root.',
  },
  manifestName: {
    type: 'string',
    default: 'MANIFEST.yaml',
    description: 'Expected manifest filename.',
  },
  behaveCmd: {
    type: 'string',
    default: 'behave',
    description: 'Behave command line for dryrun.',
  },
  timeout: {
    type: 'integer',
    required: true,
    description: 'Delegated command timeout in seconds.',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Trace JSON output path.',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Load the existing trace object or return an empty record. */
function loadOut(path: string): Record<string, unknown> {
  if (!isFile(path)) return {}
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return isRecord(parsed) ? parsed : {}
  } catch (_error) {
    // Unreadable or invalid trace JSON restarts from an empty object.
    return {}
  }
}

/**
 * Represent a Python module invocation as an unavailable executable.
 * @param argv - Python module command vector whose first element is the interpreter.
 * @returns a missing-executable result matching the Python error branch.
 */
function runPythonModule(argv: readonly string[]): SpawnOutcome {
  return {
    rc: 127,
    stdout: '',
    stderr: `可执行缺失（禁止替代实现）: ${argv[0] ?? ''}`,
    missing: true,
    timedOut: false,
  }
}

/**
 * Run one release-freeze phase.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, pretty JSON output, and updated payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const phase = args.phase
  if ((phase === 'drift' || phase === 'freeze') && !args.autoTestRoot) {
    const error = { ok: false, rc: 1, issues: ['drift/freeze 段必须给 --auto-test-root'] }
    return { exitCode: 1, output: pyJsonDumps(error), data: error }
  }
  if ((phase === 'freeze' || phase === 'dryrun') && !args.tag) {
    const error = { ok: false, rc: 1, issues: ['freeze/dryrun 段必须给 --tag'] }
    return { exitCode: 1, output: pyJsonDumps(error), data: error }
  }
  if (phase === 'dryrun' && !args.releasedDir) {
    const error = { ok: false, rc: 1, issues: ['dryrun 段必须给 --released-dir'] }
    return { exitCode: 1, output: pyJsonDumps(error), data: error }
  }
  try {
    const outPath = resolve(ctx.cwd, args.out)
    const payload = loadOut(outPath)
    const phases = isRecord(payload['phases']) ? payload['phases'] : {}
    const issues: string[] = []
    let rec: Record<string, unknown> = {}

    if (phase === 'drift') {
      const argv = ['python3', '-m', args.driftModule ?? 'tools.check_released_drift',
        ...(args.driftArgs ?? '--all').split(/\s+/).filter(item => item.length > 0)]
      const res = runPythonModule(argv)
      const text = res.stdout + res.stderr
      const match = /FROZEN-DRIFT[^\d]*(\d+)/i.exec(text)
      rec = {
        argv: argv.join(' '),
        rc: res.rc,
        frozen_drift: match?.[1] ? Number.parseInt(match[1], 10) : null,
        stdout_head: splitLines(res.stdout).slice(0, 30).join('\n'),
        stderr_head: res.stderr.slice(0, 200),
      }
      if (res.rc !== 0) issues.push(`drift 审计 rc=${res.rc}: ${res.stderr.slice(0, 200)}`)
      if (match?.[1] !== undefined && Number.parseInt(match[1], 10) === 0) {
        rec['note'] = '零漂移：源相对既有快照未变，重冻价值低（是否重冻由用户裁决）'
      }
    } else if (phase === 'freeze') {
      const argv = ['python3', '-m', args.freezeModule ?? 'tools.freeze_release', '--tag', args.tag ?? '']
      if (args.feature) argv.push('--feature', args.feature)
      if (args.fromRun) argv.push('--from-run', args.fromRun)
      if (args.force) argv.push('--force')
      const res = runPythonModule(argv)
      const snapRaw = join(args.autoTestRoot ?? '', args.releasedDirRel ?? 'released', args.tag ?? '')
      const manifestRaw = join(snapRaw, args.manifestName ?? 'MANIFEST.yaml')
      rec = {
        argv: argv.join(' '),
        rc: res.rc,
        stdout_head: splitLines(res.stdout).slice(0, 40).join('\n'),
        stderr_head: res.stderr.slice(0, 300),
        snapshot_dir: posixPath(snapRaw),
        manifest_present: isFile(resolve(ctx.cwd, manifestRaw)),
      }
      if (res.rc !== 0) {
        issues.push(`freeze rc=${res.rc}: ${(res.stderr || res.stdout).slice(0, 300)}`)
      } else if (!isFile(resolve(ctx.cwd, manifestRaw))) {
        issues.push(`MANIFEST 缺失（冻结证据链不完整）: ${posixPath(manifestRaw)}`)
      }
      payload['tag'] = args.tag
    } else if (phase === 'dryrun') {
      const snapRaw = args.releasedDir ?? ''
      if (!isDir(resolve(ctx.cwd, snapRaw))) {
        issues.push(`快照目录缺失: ${posixPath(snapRaw)}`)
      } else {
        const behaveArgv = [
          ...(args.behaveCmd ?? 'behave').split(/\s+/).filter(item => item.length > 0),
          '--dry-run',
        ]
        const res = spawnCommand(behaveArgv, resolve(ctx.cwd, snapRaw), args.timeout)
        const text = res.stdout + res.stderr
        const match = /(\d+)\s+steps?\s+undefined|undefined[:\s]+(\d+)/i.exec(text)
        let count: number | null = null
        if (match !== null) {
          const raw = match[1] ?? match[2]
          if (raw !== undefined) count = Number.parseInt(raw, 10)
        }
        const low = text.toLowerCase()
        if (count === null) {
          count = low.includes('0 steps undefined') || low.includes('0 undefined') ? 0 : null
        }
        rec = {
          cwd: posixPath(snapRaw),
          rc: res.rc,
          undefined: count,
          tail: splitLines(text).slice(-15).join('\n'),
        }
        if (res.rc !== 0) issues.push(`冻结版 dry-run rc=${res.rc}`)
        if (count !== null && count !== 0) {
          issues.push(`冻结版自包含自检失败：${count} undefined（期望 0）`)
        }
        if (count === null) issues.push('冻结版 dry-run 输出未识别 undefined 计数，请人工复核')
      }
    }

    phases[phase] = rec
    const updated: Record<string, unknown> = {
      ...payload,
      step: 'release-freeze',
      phase,
      phases,
      ok: issues.length === 0,
      rc: issues.length > 0 ? 1 : 0,
      updated_at: formatDateTime(),
    }
    mkdirSync(dirname(outPath), { recursive: true })
    const text = JSON.stringify(updated, null, 2)
    writeFileSync(outPath, text, 'utf8')
    return { exitCode: issues.length > 0 ? 1 : 0, output: text, data: updated }
  } catch (error) {
    return { exitCode: 1, output: errorMessage(error) }
  }
}
