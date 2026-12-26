/**
 * resident-collect strategy runner: soak execution-end probing, config
 * validation/bench check/scenario fix delegation, resident monitor startup,
 * and first-window liveness check (half-stop semantics).
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/sqt-auto-test/soak-resident-collect
 */

import { closeSync, mkdirSync, openSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  ensureRecordField,
  errorMessage,
  formatCompactStamp,
  formatStamp,
  isDirectory,
  isFile,
  joinPathLike,
  loadOutPayload,
  prettyJson,
  pyStr,
  pyTruthy,
  pythonCommand,
  readTextSig,
  readTextUtf8,
  runCommand,
  sleep,
  spawnProcessReady,
  splitLines,
  statOrNull,
  toInt,
  writeJsonFile,
} from './common.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

const PHASES = ['probe', 'validate', 'check', 'fix', 'monitor', 'alive'] as const

/** Model-facing description of the resident-collect runner. */
export const description = 'Run the soak resident-collect strategy phases: probe execution-end scripts for '
  + 'archive exemption, validate soak config, run bench check/scenario fix, launch smoke or resident collection, '
  + 'and verify first-window process liveness.'

/** Operation parameters mirroring the original `soak-resident-collect.py` CLI flags. */
export const parameters = {
  phase: {
    type: 'string',
    required: true,
    enum: PHASES,
    description: 'Strategy phase: probe, validate, check, fix, monitor, or alive.',
  },
  autoTestRoot: {
    type: 'string',
    required: true,
    description: 'auto_test submodule root used as cwd.',
  },
  soakRunConfig: {
    type: 'string',
    required: true,
    description: 'config/soak.yaml path relative to the submodule root.',
  },
  archiveDir: {
    type: 'string',
    required: true,
    description: 'Execution-end archive directory relative to the submodule root.',
  },
  archivedScripts: {
    type: 'string',
    required: true,
    description: 'Comma-separated archived script file names.',
  },
  configModule: {
    type: 'string',
    required: true,
    description: 'Module name used for config validation.',
  },
  checkModule: {
    type: 'string',
    required: true,
    description: 'Module name used for bench check.',
  },
  scenarioModule: {
    type: 'string',
    required: true,
    description: 'Module name used for scenario fix.',
  },
  monitorModule: {
    type: 'string',
    required: true,
    description: 'Module name used for the monitor process.',
  },
  validateFlag: {
    type: 'string',
    required: true,
    description: 'Flag passed to the config module for validation.',
  },
  monitorLogSuffix: {
    type: 'string',
    required: true,
    description: 'Suffix for the monitor log filename.',
  },
  pidSuffix: {
    type: 'string',
    required: true,
    description: 'Suffix for the PID filename.',
  },
  soakLogs: {
    type: 'string',
    required: true,
    description: 'Soak evidence root relative to the submodule root.',
  },
  collectWindowKey: {
    type: 'string',
    required: true,
    description: 'Dotted key path for collect_window_min in soak.yaml.',
  },
  defaultDurationH: {
    type: 'integer',
    required: true,
    description: 'Default duration hours used when soak.yaml lacks the window key.',
  },
  waitGraceS: {
    type: 'integer',
    required: true,
    description: 'Grace seconds added to the first window wait.',
  },
  durationH: {
    type: 'string',
    default: '',
    description: 'Optional --duration-h override in hours.',
  },
  bench: {
    type: 'string',
    default: '',
    description: 'Optional comma-separated bench subset.',
  },
  smoke: {
    type: 'boolean',
    description: 'Run one collection window in the foreground and exit.',
  },
  noFix: {
    type: 'boolean',
    description: 'Skip scenario fixation (accepted for CLI parity).',
  },
  report: {
    type: 'boolean',
    description: 'Report re-entry: do not start a new collection.',
  },
  timeout: {
    type: 'integer',
    required: true,
    description: 'Subprocess timeout in seconds.',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Status JSON output path (soak-status.json).',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Extract an integer-valued window minutes key from soak.yaml. */
function windowMinutes(soakYamlPath: string, keyPath: string, defaultMinutes: number): number {
  let text: string
  try {
    text = readTextSig(soakYamlPath)
  } catch (_error) {
    return defaultMinutes
  }
  const parts = keyPath.split('.')
  let depth = 0
  for (const raw of splitLines(text)) {
    if (raw.trim().length === 0 || raw.trim().startsWith('#')) continue
    const leading = /^ */.exec(raw)?.[0].length ?? 0
    const indent = Math.floor(leading / 2)
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(raw.trim())
    if (match === null) continue
    if (indent === depth && match[1] === parts[depth]) {
      if (depth === parts.length - 1) {
        const value = (match[2] ?? '').trim()
        if (value.length === 0) return defaultMinutes
        const parsed = Number(value)
        if (!Number.isFinite(parsed)) return defaultMinutes
        return Math.trunc(parsed)
      }
      depth += 1
    } else if (indent < depth) {
      depth = indent
    }
  }
  return defaultMinutes
}

/**
 * Run the resident-collect mechanical phase.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON status payload, and structured data.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const payload = loadOutPayload(args.out, ctx.cwd)
  const stats = ensureRecordField(payload, 'stats')
  const issues: string[] = []
  const warnings: string[] = []
  const root = args.autoTestRoot
  const cfg = args.soakRunConfig
  const rootAbs = resolve(ctx.cwd, root)

  const runModule = (module: string, extra: readonly string[]): [number, string, string] => {
    const argv = [pythonCommand(), '-m', module, '--config', cfg, ...extra]
    const result = runCommand(argv, { cwd: rootAbs, timeoutSeconds: args.timeout })
    if (result.notFound) return [127, '', `业务脚本缺失（禁止替代实现）: ${module}`]
    if (result.timedOut) return [124, '', `业务脚本超时（>${args.timeout}s）: ${module}`]
    return [result.rc, result.stdout, result.stderr]
  }

  if (args.phase === 'probe') {
    const archived = args.archivedScripts
      .split(',')
      .map(item => item.trim())
      .filter(item => item.length > 0)
    const missing = archived.filter(script => !isFile(resolve(rootAbs, 'tools', script)))
    const archiveIsDir = isDirectory(resolve(rootAbs, args.archiveDir))
    stats['tools_root'] = joinPathLike(root, 'tools')
    stats['missing_scripts'] = missing
    stats['archive_dir_present'] = archiveIsDir
    const cfgOk = isFile(resolve(rootAbs, cfg))
    const configPyOk = isFile(resolve(rootAbs, 'tools', 'soak_config.py'))
    stats['config_yaml_present'] = cfgOk
    stats['soak_config_py_present'] = configPyOk
    if (!cfgOk) {
      issues.push('config/soak.yaml 不存在 → 中止（长稳运行配置：台架↔场景↔IMEI 映射）')
    }
    if (missing.length > 0 && archiveIsDir) {
      stats['archived'] = true
      warnings.push('UD-2 执行端归档豁免：以下脚本在业务仓现 HEAD 已归档 ' + args.archiveDir
        + '/：' + missing.join(', ') + '（仅 tools/soak_config.py + config/soak.yaml 可用）'
        + '→ 报告归档事实并暂停，等执行端重建后再续；不得把归档脚本当活契约运行。'
        + 'SOAK 运行时状态记 pending')
      payload['rc'] = 2
      payload['pending'] = true
    } else if (missing.length > 0) {
      issues.push('soak 执行端脚本缺失（且未见归档目录）: ' + missing.join(', ')
        + ' → 中止（禁止替代实现）')
    } else {
      stats['archived'] = false
      warnings.push('执行端齐备：validate → bench_check → scenario（--no-fix/--smoke-soak 跳过）→ monitor 常驻')
    }
  } else if (args.phase === 'validate') {
    const [rc, stdout, stderr] = runModule(args.configModule, [args.validateFlag])
    stats['phase_rc'] = rc
    stats['stdout_head'] = splitLines(stdout).slice(0, 20).join('\n')
    stats['stderr_head'] = stderr.slice(0, 200)
    if (rc === 0) {
      warnings.push('配置校验通过（台架↔场景↔IMEI 映射合法）')
    } else {
      issues.push(`soak_config --validate rc=${rc}（台架数≠场景数 / IMEI 非法 / mcp_base 缺）→ `
        + `中止：不固化不采集。${(stderr || stdout).slice(0, 200)}`)
    }
    if (rc === 127 || rc === 124) {
      issues.push(`soak_config 调用异常 rc=${rc}: ${(stderr || stdout).slice(0, 200)}`)
    }
  } else if (args.phase === 'check') {
    const [rc, stdout, stderr] = runModule(args.checkModule, [])
    stats['phase_rc'] = rc
    stats['stdout_head'] = splitLines(stdout).slice(0, 30).join('\n')
    if (rc === 127 || rc === 124) {
      issues.push(`soak_bench_check 调用异常 rc=${rc}: ${stderr.slice(0, 200)}`)
    } else if (rc !== 0) {
      warnings.push(`固化前核对 rc=${rc}（只读核对：场景符合性/SOC 一致性/硬编码位 GAP——非阻断，`
        + '差距表见 stdout；--no-fix 可跳过固化）')
    }
  } else if (args.phase === 'fix') {
    const extra: string[] = []
    if (pyTruthy(args.bench)) extra.push('--bench', args.bench ?? '')
    const [rc, stdout, stderr] = runModule(args.scenarioModule, extra)
    stats['phase_rc'] = rc
    stats['stdout_head'] = splitLines(stdout).slice(0, 30).join('\n')
    stats['stderr_head'] = stderr.slice(0, 200)
    if (rc === 127 || rc === 124) {
      issues.push(`soak_scenario 调用异常 rc=${rc}: ${stderr.slice(0, 200)}`)
    } else if (rc !== 0) {
      warnings.push(`场景固化 rc=${rc}：某台架 FAIL（BLE 鉴权失败等）→ 其余台架照常，`
        + 'FAIL 台架采集时由 COLLECT_API / R6 体现；重固化异常单轮跳过下轮重试')
    }
  } else if (args.phase === 'monitor') {
    const ts = formatCompactStamp()
    stats['run_ts'] = ts
    const monLogDisplay = joinPathLike(root, args.soakLogs, `soak-${ts}${args.monitorLogSuffix}`)
    const monLogAbs = resolve(ctx.cwd, monLogDisplay)
    mkdirSync(dirname(monLogAbs), { recursive: true })
    stats['monitor_log'] = monLogDisplay
    const extra: string[] = []
    const durationH = args.durationH ?? ''
    if (pyTruthy(durationH)) {
      extra.push('--duration-min', String(Math.trunc(Number(durationH) * 60)))
    }
    if (pyTruthy(args.bench)) extra.push('--bench', args.bench ?? '')
    if (args.smoke === true) extra.push('--smoke')
    if (args.report === true) {
      warnings.push('--report 重入：不启动新采集（据 docs/soak-report-template.md + events-*.jsonl 渲染报告；报告器未落地前由 AI 填充）')
      payload['rc'] = 0
    } else if (args.smoke === true) {
      const [rc, stdout, stderr] = runModule(args.monitorModule, extra)
      stats['mode'] = 'smoke'
      stats['phase_rc'] = rc
      stats['stdout_head'] = splitLines(stdout).slice(0, 30).join('\n')
      stats['stderr_head'] = stderr.slice(0, 200)
      if (rc !== 0) {
        issues.push(`冒烟采集 rc=${rc}: ${(stderr || stdout).slice(0, 200)}（单窗口验证链路：不固化不常驻）`)
      }
    } else {
      const argv = [pythonCommand(), '-m', args.monitorModule, '--config', cfg, ...extra]
      const fd = openSync(monLogAbs, 'a')
      try {
        const child = await spawnProcessReady(argv[0] ?? '', argv.slice(1), {
          cwd: rootAbs,
          stdio: ['ignore', fd, fd],
          detached: true,
          windowsHide: true,
        })
        const pid = child.pid ?? -1
        child.unref()
        const pidFileDisplay = joinPathLike(root, args.soakLogs, `soak-${ts}${args.pidSuffix}`)
        writeFileSync(resolve(ctx.cwd, pidFileDisplay), String(pid), 'utf8')
        stats['mode'] = 'resident'
        stats['pid'] = pid
        stats['pid_file'] = pidFileDisplay
      } catch (error) {
        issues.push(`常驻采集启动失败: ${errorMessage(error)}`)
      } finally {
        try {
          closeSync(fd)
        } catch (_error) {
          // Descriptor may already be closed by the spawn failure path.
        }
      }
    }
  } else {
    let pid: unknown = stats['pid']
    if (!pyTruthy(pid)) {
      const logsAbs = resolve(rootAbs, args.soakLogs)
      let names: string[] = []
      try {
        names = readdirSync(logsAbs)
      } catch (_error) {
        names = []
      }
      const pids: Array<{ name: string; mtime: number }> = []
      for (const name of names) {
        if (!name.endsWith(args.pidSuffix)) continue
        const stat = statOrNull(resolve(logsAbs, name))
        if (stat === null) continue
        pids.push({ name, mtime: stat.mtimeMs })
      }
      pids.sort((a, b) => a.mtime - b.mtime)
      if (pids.length === 0) {
        issues.push('无 .pid 文件（常驻采集未启动或已清理）')
      } else {
        const latest = pids[pids.length - 1]
        if (latest !== undefined) {
          const pidAbs = resolve(logsAbs, latest.name)
          pid = toInt(readTextSig(pidAbs).trim(), 0)
          stats['pid_file'] = joinPathLike(root, args.soakLogs, latest.name)
          stats['pid'] = pid
        }
      }
    }
    if (pyTruthy(pid)) {
      const windowMin = windowMinutes(resolve(rootAbs, cfg), args.collectWindowKey, args.defaultDurationH)
      const waitS = windowMin * 60 + args.waitGraceS
      stats['window_min'] = windowMin
      stats['wait_s'] = waitS
      if (process.env['SOAK_ALIVE_SKIP_WAIT'] !== '1') {
        await sleep(waitS * 1000)
      } else {
        warnings.push('SOAK_ALIVE_SKIP_WAIT=1：跳过首窗等待（仅联调用）')
      }
      let alive = false
      try {
        process.kill(toInt(pid, -1), 0)
        alive = true
      } catch (_error) {
        alive = false
      }
      stats['alive'] = alive
      const monLog = typeof stats['monitor_log'] === 'string' ? stats['monitor_log'] : ''
      if (alive) {
        warnings.push(`采集进程存活 PID=${pyStr(pid)}（首窗 ${windowMin}min + ${args.waitGraceS}s 已过）——`
          + '半停止收尾：启动 ≠ 完成')
      } else {
        const tail = monLog.length > 0 && isFile(resolve(ctx.cwd, monLog))
          ? readTextUtf8(resolve(ctx.cwd, monLog)).slice(-400)
          : 'monitor.log 不可读'
        issues.push(`[fatal] 采集进程已退出（PID=${pyStr(pid)}），查 ${monLog} 尾部：${tail}`)
      }
    }
  }

  const rc = issues.length > 0 ? 1 : 0
  if (issues.length > 0) payload['rc'] = 1
  else if (!Object.hasOwn(payload, 'rc')) payload['rc'] = rc
  if (args.phase === 'alive' && issues.length === 0 && pyTruthy(stats['alive'])) {
    payload['rc'] = 2
  }
  payload['step'] = 'soak-run'
  payload['phase'] = args.phase
  payload['ok'] = issues.length === 0
  payload['issues'] = issues
  payload['warnings'] = warnings
  payload['updated_at'] = formatStamp()
  if (rc === 0 && pyTruthy(payload['pending'])) payload['rc'] = 2
  writeJsonFile(args.out, ctx.cwd, payload)
  const output = prettyJson(payload)
  const exitCode = typeof payload['rc'] === 'number' ? payload['rc'] : rc
  return { exitCode, output, data: payload }
}
