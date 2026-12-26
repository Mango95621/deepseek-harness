/**
 * selector-route strategy runner: three-selector convoy routing, run_test.sh
 * invocation, RUN_ID/run.json validation, and post-run health check.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/sqt-auto-test/run-selector-route
 */

import { readdirSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  ensureRecordField,
  errorMessage,
  escapeRegex,
  formatStamp,
  isDirectory,
  isFile,
  isRecord,
  joinPathLike,
  loadOutPayload,
  prettyJson,
  pyStr,
  pyTruthy,
  readTextSig,
  recordOrEmpty,
  runCommand,
  splitLines,
  statOrNull,
  valueOr,
  writeJsonFile,
  SHARED_KEY_PARAMETER_SCHEMAS,
} from './common.ts'
import type { JsonObject } from './common.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

const PHASES = ['run', 'health'] as const

/** Model-facing description of the selector-route runner. */
export const description = 'Run the selector-route strategy phases: build the retest/tag/released command '
  + 'line from run-scope.json, execute run_test.sh through bash, validate run.json counts, or check device_asr.log health.'

/** Operation parameters mirroring the original `run-selector-route.py` CLI flags. */
export const parameters = {
  phase: {
    type: 'string',
    required: true,
    enum: PHASES,
    description: 'Strategy phase: run or health.',
  },
  autoTestRoot: {
    type: 'string',
    required: true,
    description: 'auto_test submodule root used as cwd.',
  },
  runTestCmd: {
    type: 'string',
    required: true,
    description: 'Test entry script relative to the submodule root.',
  },
  logsRoot: {
    type: 'string',
    required: true,
    description: 'Run logs root inside the submodule.',
  },
  runIdGlob: {
    type: 'string',
    required: true,
    description: 'RUN_ID directory prefix used for lookup.',
  },
  runJsonName: {
    type: 'string',
    required: true,
    description: 'run.json file name.',
  },
  asrLogName: {
    type: 'string',
    required: true,
    description: 'device_asr.log file name.',
  },
  consoleLogName: {
    type: 'string',
    required: true,
    description: 'console.log file name recorded in stats.',
  },
  runScope: {
    type: 'string',
    required: true,
    description: 'run-scope.json written by the device-profile step.',
  },
  mcpAsrHint: {
    type: 'string',
    required: true,
    description: 'ASR troubleshooting hint included in health warnings.',
  },
  selectorKeys: {
    type: 'string',
    required: true,
    description: 'Comma-separated selector key order (retest_tc,tag,released).',
  },
  timeout: {
    type: 'integer',
    required: true,
    description: 'run_test.sh timeout in seconds.',
  },
  retestTcKey: {
    type: 'string',
    default: 'retest_tc',
    description: 'Argument key for --retest-tc.',
  },
  tagKey: {
    type: 'string',
    default: 'tag',
    description: 'Argument key for --tag.',
  },
  releasedKey: {
    type: 'string',
    default: 'released',
    description: 'Argument key for --released.',
  },
  ...SHARED_KEY_PARAMETER_SCHEMAS,
  out: {
    type: 'string',
    required: true,
    description: 'Status JSON output path (run-status.json).',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Resolved argument keys with defaults applied. */
interface RouteKeys {
  retestTcKey: string
  tagKey: string
  releasedKey: string
  deviceKey: string
  imeiKey: string
  mcpBaseKey: string
  relayKey: string
}

/** Resolve argument keys from selectorKeys overrides and defaults. */
function routeKeysFor(args: Args): RouteKeys {
  const parsed = args.selectorKeys.split(',').map(item => item.trim()).filter(item => item.length > 0)
  let retestTcKey = args.retestTcKey ?? 'retest_tc'
  let tagKey = args.tagKey ?? 'tag'
  let releasedKey = args.releasedKey ?? 'released'
  if (parsed.length >= 3) {
    retestTcKey = parsed[0] ?? 'retest_tc'
    tagKey = parsed[1] ?? 'tag'
    releasedKey = parsed[2] ?? 'released'
  }
  return {
    retestTcKey,
    tagKey,
    releasedKey,
    deviceKey: args.deviceKey ?? 'device',
    imeiKey: args.imeiKey ?? 'imei',
    mcpBaseKey: args.mcpBaseKey ?? 'mcp_base',
    relayKey: args.relayKey ?? 'relay_host',
  }
}

/** Load run-scope.json, returning an empty object on error. */
function loadScope(path: string, cwd: string): JsonObject {
  try {
    const parsed: unknown = JSON.parse(readTextSig(resolve(cwd, path)))
    return isRecord(parsed) ? parsed : {}
  } catch (_error) {
    return {}
  }
}

/** Match a directory name against a simple glob (`*` and `?` wildcards). */
function globMatch(pattern: string, name: string): boolean {
  const source = escapeRegex(pattern)
    .replaceAll('\\*', '.*')
    .replaceAll('\\?', '.')
  return new RegExp(`^${source}$`).test(name)
}

/** Find the newest RUN_ID directory matching the prefix glob. */
function latestRunId(logsRoot: string, prefix: string, cwd: string): string | null {
  const rootAbs = resolve(cwd, logsRoot)
  if (!isDirectory(rootAbs)) return null
  let names: string[] = []
  try {
    names = readdirSync(rootAbs)
  } catch (_error) {
    return null
  }
  const pattern = `${prefix}*`
  const hits: Array<{ name: string; mtime: number }> = []
  for (const name of names) {
    if (!globMatch(pattern, name)) continue
    const full = resolve(rootAbs, name)
    if (!isDirectory(full)) continue
    const stat = statOrNull(full)
    if (stat === null) continue
    hits.push({ name, mtime: stat.mtimeMs })
  }
  hits.sort((a, b) => b.mtime - a.mtime)
  return hits[0]?.name ?? null
}

/** Execute the run phase and return issues/warnings. */
function phaseRun(args: Args, payload: JsonObject, cwd: string): [string[], string[]] {
  const issues: string[] = []
  const warnings: string[] = []
  const stats = ensureRecordField(payload, 'stats')
  const keys = routeKeysFor(args)
  const scope = loadScope(args.runScope, cwd)
  const scopeStats = recordOrEmpty(scope['stats'])
  const params = recordOrEmpty(scopeStats['run_parameters'])
  const envMap = recordOrEmpty(scopeStats['env'])
  stats['mode'] = valueOr(scopeStats, 'mode', 'single')
  const get = (key: string): string => {
    const value = Object.hasOwn(params, key) ? params[key] : ''
    return pyTruthy(value) ? pyStr(value) : ''
  }
  let route: string[]
  if (get(keys.retestTcKey).length > 0) {
    route = [args.runTestCmd, '--retest-tc', get(keys.retestTcKey)]
    stats['selector'] = `retest:${get(keys.retestTcKey)}`
  } else if (get(keys.tagKey).length > 0) {
    route = [args.runTestCmd, get(keys.tagKey)]
    stats['selector'] = `live:${get(keys.tagKey)}`
  } else if (get(keys.releasedKey).length > 0) {
    route = [args.runTestCmd, `--released=${get(keys.releasedKey)}`]
    stats['selector'] = `released:${get(keys.releasedKey)}`
  } else {
    route = [args.runTestCmd, '--released']
    stats['selector'] = 'released:(latest)'
    warnings.push('三个选择器都未传 → 默认 --released：跑最新发布快照')
  }
  for (const [key, flag] of [
    [keys.deviceKey, '--device'],
    [keys.imeiKey, '--imei'],
    [keys.mcpBaseKey, '--mcp-base'],
    [keys.relayKey, '--relay-host'],
  ] as const) {
    if (get(key).length > 0) route.push(flag, get(key))
  }
  stats['argv'] = route.join(' ')

  const scriptDisplay = joinPathLike(args.autoTestRoot, args.runTestCmd)
  const scriptBaseCheck = resolve(cwd, args.autoTestRoot, basename(args.runTestCmd))
  if (!isFile(scriptBaseCheck)) {
    issues.push(`业务仓跑测脚本缺失: ${scriptDisplay}（禁止替代实现，报错停止）`)
    return [issues, warnings]
  }

  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const [key, value] of Object.entries(envMap)) env[key] = pyStr(value)
  const result = runCommand(['bash', '-c', route.join(' ')], {
    cwd: resolve(cwd, args.autoTestRoot),
    env,
    timeoutSeconds: args.timeout,
  })
  let rc: number
  let tail: string
  if (result.notFound) {
    rc = 127
    tail = 'bash 不可执行（冷启动依赖：需 Git Bash/behave 环境 + auto_test 子模块）'
  } else if (result.timedOut) {
    rc = 124
    tail = `run_test.sh 超时（>${args.timeout}s）`
  } else {
    rc = result.rc
    tail = splitLines(`${result.stdout}\n${result.stderr}`).slice(-30).join('\n')
  }
  stats['run_test_rc'] = rc
  stats['tail'] = tail
  if (rc === 127 || rc === 124) {
    issues.push(tail)
    return [issues, warnings]
  }

  const runId = latestRunId(args.logsRoot, args.runIdGlob, cwd)
  stats['run_id'] = runId
  if (runId === null) {
    issues.push(`未抓到 RUN_ID（${args.logsRoot} 下无 ${args.runIdGlob} 目录）——run_test.sh 未产出日志目录`)
    return [issues, warnings]
  }
  const runJsonDisplay = joinPathLike(args.logsRoot, runId, args.runJsonName)
  stats['run_json'] = runJsonDisplay
  const runJsonAbs = resolve(cwd, runJsonDisplay)
  if (!isFile(runJsonAbs)) {
    issues.push(`logs/${runId}/run.json 不存在 → 视为运行器异常，中止（behave 退出码 ${rc} 不可单独作为成败依据）`)
    return [issues, warnings]
  }
  let counts: JsonObject
  try {
    const parsed: unknown = JSON.parse(readTextSig(runJsonAbs))
    counts = isRecord(parsed) ? parsed : {}
  } catch (error) {
    issues.push(`run.json 不可解析（${errorMessage(error)}）→ 中止`)
    return [issues, warnings]
  }
  stats['counts'] = {
    total: valueOr(counts, 'total', null),
    passed: valueOr(counts, 'passed', null),
    failed: valueOr(counts, 'failed', null),
    errored: valueOr(counts, 'errored', null),
    skipped: valueOr(counts, 'skipped', null),
  }
  if (rc !== 0) {
    warnings.push(`behave 整 run 退出码非 0（${rc}）但有 run.json → 按失败用例继续（失败正是缺陷报告输入）`)
  }
  stats['console_log'] = joinPathLike(args.logsRoot, runId, args.consoleLogName)
  stats['asr_log'] = joinPathLike(args.logsRoot, runId, args.asrLogName)
  return [issues, warnings]
}

/** Execute the post-health phase and return issues/warnings. */
function phaseHealth(args: Args, payload: JsonObject, cwd: string): [string[], string[]] {
  const issues: string[] = []
  const warnings: string[] = []
  const stats = ensureRecordField(payload, 'stats')
  const runId = stats['run_id']
  if (!pyTruthy(runId)) {
    issues.push('post-health 缺 RUN_ID（先跑 --phase run）')
    return [issues, warnings]
  }
  const asrDisplay = joinPathLike(args.logsRoot, pyStr(runId), args.asrLogName)
  const stat = statOrNull(resolve(cwd, asrDisplay))
  if (stat === null || !stat.isFile() || stat.size === 0) {
    warnings.push(`⚠ WARNING: ${args.asrLogName} 缺失或为空（${asrDisplay}）→ `
      + `defect-report §5/§6 ASR 字段将退化为 TBD；排查：${args.mcpAsrHint}`)
    stats['asr_available'] = false
  } else {
    stats['asr_available'] = true
  }
  return [issues, warnings]
}

/**
 * Run the selector-route mechanical phase.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON status payload, and structured data.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const payload = loadOutPayload(args.out, ctx.cwd)
  const [issues, warnings] = args.phase === 'run'
    ? phaseRun(args, payload, ctx.cwd)
    : phaseHealth(args, payload, ctx.cwd)
  payload['step'] = 'run-behave'
  payload['phase'] = args.phase
  payload['issues'] = issues
  payload['warnings'] = warnings
  payload['updated_at'] = formatStamp()
  const rc = issues.length > 0 ? 1 : (warnings.length > 0 ? 2 : 0)
  payload['rc'] = rc
  payload['ok'] = issues.length === 0
  writeJsonFile(args.out, ctx.cwd, payload)
  const output = prettyJson(payload)
  return { exitCode: rc, output, data: payload }
}
