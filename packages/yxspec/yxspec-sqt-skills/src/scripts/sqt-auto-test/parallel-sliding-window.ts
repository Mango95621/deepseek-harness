/**
 * sliding-window strategy runner: alloc estimate wrapper and results
 * aggregation into parallel-summary.md.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/sqt-auto-test/parallel-sliding-window
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  errorMessage,
  finalizeStatusRun,
  initializeStatusRun,
  isFile,
  joinPathLike,
  isRecord,
  literalReplace,
  pyPosix,
  pyRepr,
  pyStr,
  pyTruthy,
  pythonCommand,
  readTextSig,
  recordOrEmpty,
  runCommand,
  splitLines,
  toInt,
  valueOr,
  writeJsonFile,
} from './common.ts'
import type { JsonObject } from './common.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

const PHASES = ['alloc', 'record'] as const
const VALID_STATUS = ['ok', 'no-defects', 'runner-error', 'def-error', 'agent-error'] as const

/** Model-facing description of the sliding-window runner. */
export const description = 'Run the sliding-window parallel strategy phases: delegate alloc estimation to '
  + 'tools.alloc_def_seqplan with tag validation, or aggregate workflow results and render parallel-summary.md.'

/** Operation parameters mirroring the original `parallel-sliding-window.py` CLI flags. */
export const parameters = {
  phase: {
    type: 'string',
    required: true,
    enum: PHASES,
    description: 'Strategy phase: alloc or record.',
  },
  autoTestRoot: {
    type: 'string',
    required: true,
    description: 'auto_test submodule root used as cwd.',
  },
  allocModule: {
    type: 'string',
    required: true,
    description: 'Python module name for the alloc estimator.',
  },
  allocArgsServers: {
    type: 'string',
    required: true,
    description: 'Flag name used to pass the servers subset to alloc.',
  },
  allocArgsDomains: {
    type: 'string',
    required: true,
    description: 'Flag name used to pass the domains subset to alloc.',
  },
  allocOut: {
    type: 'string',
    required: true,
    description: 'Alloc JSON handoff file path.',
  },
  allocServers: {
    type: 'string',
    description: 'Comma-separated servers subset passed to alloc.',
  },
  allocDomains: {
    type: 'string',
    description: 'Comma-separated domains subset passed to alloc.',
  },
  serversYaml: {
    type: 'string',
    required: true,
    description: 'Bench registry servers.yaml path.',
  },
  summaryPath: {
    type: 'string',
    required: true,
    description: 'parallel-summary.md output path; <BATCH_ID> is replaced.',
  },
  resultsFile: {
    type: 'string',
    description: 'Record phase results[] JSON written by the main agent.',
  },
  batch: {
    type: 'string',
    description: 'Record phase batch id.',
  },
  tag: {
    type: 'string',
    description: 'Round --tag value verified against servers.yaml domain keys.',
  },
  timeout: {
    type: 'integer',
    required: true,
    description: 'Alloc subprocess timeout in seconds.',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Status JSON output path (parallel-status.json).',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Extract top-level YAML keys with the original line-only parser. */
function yamlKeys(text: string): string[] {
  const keys: string[] = []
  for (const raw of splitLines(text)) {
    if (raw.trim().length === 0 || raw.trim().startsWith('#')) continue
    if (/^[A-Za-z0-9_-]+:\s*$/.test(raw)) {
      keys.push((raw.split(':')[0] ?? '').trim())
    }
  }
  return keys
}

/**
 * Run the sliding-window mechanical phase.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON status payload, and structured data.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const { payload, stats, issues, warnings } = initializeStatusRun(args.out, ctx.cwd)

  if (args.phase === 'alloc') {
    if (args.serversYaml.length === 0 || !isFile(resolve(ctx.cwd, args.serversYaml))) {
      issues.push('servers.yaml（台架注册表）缺失 → 中止：提示先写 servers.yaml（扩容 = 加一段 server，worker 数自动 = 台架数）')
    } else {
      const keys = yamlKeys(readTextSig(resolve(ctx.cwd, args.serversYaml)))
      stats['domain_keys'] = keys
      if (pyTruthy(args.tag) && keys.length > 0 && !keys.includes(args.tag ?? '')
        && args.tag !== 'mqtt_full' && args.tag !== 'smoke') {
        issues.push(`--tag=${args.tag} 非 servers.yaml 域 key（mqtt_full/smoke 亦非域 key）→ `
          + '中止：并行按域 work-stealing，提示用户改用 --domains 或退回单进程')
      } else if (args.tag === 'mqtt_full' || args.tag === 'smoke') {
        issues.push(`--tag=${args.tag} 并行不适用（非域 key）→ 中止：提示改用 --domains 或退回单进程`)
      }
      const argv: string[] = [pythonCommand(), '-m', args.allocModule]
      if (pyTruthy(args.allocServers)) argv.push(args.allocArgsServers, args.allocServers ?? '')
      if (pyTruthy(args.allocDomains)) argv.push(args.allocArgsDomains, args.allocDomains ?? '')
      try {
        const result = runCommand(argv, {
          cwd: resolve(ctx.cwd, args.autoTestRoot),
          timeoutSeconds: args.timeout,
        })
        if (result.notFound) {
          issues.push(`业务仓预估脚本缺失（禁止替代实现）: ${args.allocModule}`)
        } else if (result.timedOut) {
          issues.push(`alloc 超时（>${args.timeout}s）`)
        } else {
          stats['alloc_rc'] = result.rc
          if (result.rc !== 0) {
            const detail = result.stderr || result.stdout
            issues.push(`alloc rc=${result.rc}: ${detail.slice(0, 200)}`)
          } else {
            let alloc: JsonObject | null = null
            const raw = result.stdout.trim()
            if (raw.length > 0) {
              try {
                const parsed: unknown = JSON.parse(raw)
                alloc = isRecord(parsed) ? parsed : null
              } catch (_error) {
                alloc = null
              }
            }
            const allocOutDisplay = pyPosix(args.allocOut)
            let allocParseFailed = false
            if (alloc === null && args.allocOut.length > 0 && isFile(resolve(ctx.cwd, args.allocOut))) {
              try {
                const parsed: unknown = JSON.parse(readTextSig(resolve(ctx.cwd, args.allocOut)))
                alloc = isRecord(parsed) ? parsed : null
              } catch (error) {
                issues.push(`alloc JSON 不可解析: ${errorMessage(error)}`)
                allocParseFailed = true
              }
            }
            if (allocParseFailed) {
              // Parse failure already recorded above; skip the fallback message.
            } else if (alloc === null) {
              issues.push('alloc JSON 不可解析：脚本 stdout 非 JSON 且 alloc_out 无文件'
                + `（已执行：${argv.join(' ')}）`)
            } else {
              payload['alloc'] = alloc
              const servers = Array.isArray(alloc['servers']) ? alloc['servers'] : []
              const domains = Array.isArray(alloc['domains']) ? alloc['domains'] : []
              stats['servers_count'] = servers.length
              stats['domains_count'] = domains.length
              writeJsonFile(args.allocOut, ctx.cwd, alloc)
              stats['alloc_out'] = allocOutDisplay
              warnings.push('宿主 Workflow 工具检查：调 Workflow 前确认宿主已提供 '
                + 'Workflow 工具（不可用时停步提示——声明依赖不搬实现）')
            }
          }
        }
      } catch (error) {
        if (error instanceof SyntaxError) {
          issues.push(`alloc JSON 不可解析: ${errorMessage(error)}`)
        } else {
          throw error
        }
      }
    }
  } else {
    if (args.resultsFile === undefined || args.resultsFile.length === 0
      || !isFile(resolve(ctx.cwd, args.resultsFile))) {
      issues.push('record 段需 --results-file（主 agent 把 Workflow 返回的 results[] 写入 JSON）')
    } else if (args.batch === undefined || args.batch.length === 0) {
      issues.push('record 段需 --batch（batch_id）')
    } else {
      const parsedResults: unknown = JSON.parse(readTextSig(resolve(ctx.cwd, args.resultsFile)))
      if (!Array.isArray(parsedResults)) {
        issues.push('results[] 非列表（Workflow 返回契约破坏）')
      } else {
        const results = parsedResults
        const byStatus = new Map<string, JsonObject[]>()
        for (const status of VALID_STATUS) byStatus.set(status, [])
        let totalPass = 0
        let totalFail = 0
        for (const raw of results) {
          const record = recordOrEmpty(raw)
          const rawStatus = valueOr(record, 'status', 'agent-error')
          let status = 'agent-error'
          if (typeof rawStatus === 'string' && byStatus.has(rawStatus)) {
            status = rawStatus
          } else {
            warnings.push(`results 域 ${pyStr(valueOr(record, 'domain', null))} 未知 status ${pyRepr(valueOr(record, 'status', null))} → 按 agent-error 计`)
          }
          byStatus.get(status)?.push(record)
          totalPass += toInt(pyTruthy(valueOr(record, 'pass', 0)) ? valueOr(record, 'pass', 0) : 0, 0)
          totalFail += toInt(pyTruthy(valueOr(record, 'fail', 0)) ? valueOr(record, 'fail', 0) : 0, 0)
        }
        const statsSnapshot: JsonObject = {
          batch: args.batch,
          domains: results.length,
          pass: totalPass,
          fail: totalFail,
          ok: byStatus.get('ok')?.length ?? 0,
          no_defects: byStatus.get('no-defects')?.length ?? 0,
          runner_error: byStatus.get('runner-error')?.length ?? 0,
          def_error: byStatus.get('def-error')?.length ?? 0,
          agent_error: byStatus.get('agent-error')?.length ?? 0,
        }
        for (const [key, value] of Object.entries(statsSnapshot)) stats[key] = value
        const batch = args.batch
        const summaryRel = literalReplace(args.summaryPath, '<BATCH_ID>', batch)
        const summaryDisplay = joinPathLike(args.autoTestRoot, summaryRel)
        const lines: string[] = [
          `# parallel-summary — ${batch}`,
          '',
          `> 台架滑动窗口 work-stealing：${pyStr(stats['domains'])} 域 / `
            + `${pyStr(stats['pass'])} pass / ${pyStr(stats['fail'])} fail`,
          '',
          '| domain | server | run_id | pass | fail | total | def_count | def_ids | enhanced | status |',
          '|---|---|---|---|---|---|---|---|---|---|',
        ]
        for (const raw of results) {
          const r = recordOrEmpty(raw)
          const mark = pyStr(valueOr(r, 'status', '')).endsWith('error') ? ' **⚠ RED**' : ''
          const defIdsRaw = valueOr(r, 'def_ids', null)
          const defIds = Array.isArray(defIdsRaw)
            ? defIdsRaw.map(item => pyStr(item)).join(', ')
            : ''
          lines.push(
            `| ${pyStr(valueOr(r, 'domain', null))} | ${pyStr(valueOr(r, 'server', null))} | ${pyStr(valueOr(r, 'run_id', null))} | `
            + `${pyStr(valueOr(r, 'pass', null))} | ${pyStr(valueOr(r, 'fail', null))} | ${pyStr(valueOr(r, 'total', null))} | ${pyStr(valueOr(r, 'def_count', null))} | `
            + `${defIds.length > 0 ? defIds : '-'} | ${pyStr(valueOr(r, 'enhanced', null))} | `
            + `${pyStr(valueOr(r, 'status', null))}${mark} |`,
          )
        }
        const errs = [
          ...(byStatus.get('runner-error') ?? []),
          ...(byStatus.get('def-error') ?? []),
          ...(byStatus.get('agent-error') ?? []),
        ]
        if (errs.length > 0) {
          lines.push('', '## 异常域（红字标出，供人工排查；不进 DEF，不影响其它域）', '')
          for (const r of errs) {
            const runId = pyStr(valueOr(r, 'run_id', null))
            lines.push(`- **${pyStr(valueOr(r, 'domain', null))}** status=${pyStr(valueOr(r, 'status', null))} server=${pyStr(valueOr(r, 'server', null))} `
              + `→ 排查 logs/${runId}/；可手动跑下游命令 `
              + `/yxspec-defect-report --run-id=${runId} --batch`)
          }
        }
        const summaryAbs = resolve(ctx.cwd, summaryDisplay)
        mkdirSync(dirname(summaryAbs), { recursive: true })
        writeFileSync(summaryAbs, `${lines.join('\n')}\n`, 'utf8')
        stats['summary'] = pyPosix(summaryDisplay)
        if (errs.length > 0) {
          warnings.push(`${errs.length} 个异常域（runner-error/def-error/agent-error）不进 DEF，`
            + 'summary 红字标出——禁止为异常域合成成功')
        }
        payload['results'] = results
      }
    }
  }

  return finalizeStatusRun(payload, issues, warnings, {
    step: 'parallel-run',
    phase: args.phase,
    out: args.out,
    cwd: ctx.cwd,
  })
}
