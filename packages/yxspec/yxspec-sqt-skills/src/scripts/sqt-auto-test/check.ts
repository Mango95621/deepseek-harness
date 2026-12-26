/**
 * ota-loop strategy runner: authorization gate, firmware build, artifact check,
 * and retest round recording.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/sqt-auto-test/check
 */

import { readdirSync } from 'node:fs'
import { extname, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  finalizeStatusRun,
  formatStamp,
  initializeStatusRun,
  isDirectory,
  isFile,
  joinPathLike,
  latestSubdirectory,
  pyPosix,
  pyRound,
  readTextSig,
  runCommand,
  splitLines,
  statOrNull,
} from './common.ts'
import type { SubdirectoryEntry } from './common.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Possible phases of the fix/flash/retest loop. */
const PHASES = ['gate', 'build', 'record'] as const

/** Keywords identifying program-code evidence inside a DEF batch. */
const APP_CODE_HINTS = ['app_code', '编码修复', 'responsibility_class'] as const

/** Model-facing description of the ota-loop check runner. */
export const description = 'Run the ota-loop repair strategy mechanical phases: authorization gate '
  + 'with program-defect evidence check, app_src firmware build with artifact validation, and retest round recording.'

/** Operation parameters mirroring the original `check.py` CLI flags. */
export const parameters = {
  phase: {
    type: 'string',
    required: true,
    enum: PHASES,
    description: 'Loop phase: gate, build, or record.',
  },
  defectReports: {
    type: 'string',
    required: true,
    description: 'DEF batch root used for program-defect classification.',
  },
  appSrc: {
    type: 'string',
    required: true,
    description: 'app_src module root used as build cwd.',
  },
  buildCmd: {
    type: 'string',
    required: true,
    description: 'Firmware build command, split on whitespace like the original.',
  },
  firmwareName: {
    type: 'string',
    required: true,
    description: 'Expected OTA artifact file name.',
  },
  firmwareBadExt: {
    type: 'string',
    required: true,
    description: 'Disallowed artifact extension such as .zip.',
  },
  authorized: {
    type: 'string',
    required: true,
    description: 'Authorization flag value; only "1" allows flashing.',
  },
  flashSkill: {
    type: 'string',
    required: true,
    description: 'Host flashing skill name recorded in the round.',
  },
  flashServer: {
    type: 'string',
    required: true,
    description: 'Remote bench server recorded in the round.',
  },
  retestFlag: {
    type: 'string',
    required: true,
    description: 'Retest command template recorded in the round.',
  },
  timeout: {
    type: 'integer',
    required: true,
    description: 'Build timeout in seconds.',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Status JSON output path (fix-status.json).',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Collect concatenated evidence text from one batch directory. */
function collectBatchText(batch: SubdirectoryEntry): string {
  let text = ''
  const readInto = (path: string): void => {
    try {
      text += readTextSig(path)
    } catch (_error) {
      // Unreadable evidence files are skipped like the original.
    }
  }
  readInto(resolve(batch.abs, 'def-ctx.json'))
  let names: string[] = []
  try {
    names = readdirSync(batch.abs)
  } catch (_error) {
    return text
  }
  const summaryFiles = names.filter(name => /^defect-summary-.*\.md$/.test(name)).slice(0, 20)
  for (const name of summaryFiles) {
    const full = resolve(batch.abs, name)
    if (isFile(full)) readInto(full)
  }
  for (const prefix of ['def-', 'DEF-']) {
    let count = 0
    for (const name of names) {
      if (count >= 20) break
      if (!name.startsWith(prefix)) continue
      const report = resolve(batch.abs, name, 'report.md')
      if (!isFile(report)) continue
      readInto(report)
      count += 1
    }
  }
  return text
}

/**
 * Run the ota-loop mechanical phase.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON status payload, and structured data.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const { payload, stats, issues, warnings } = initializeStatusRun(args.out, ctx.cwd)
  const existingRounds = payload['rounds']
  const rounds: unknown[] = Array.isArray(existingRounds) ? existingRounds : []

  if (args.phase === 'gate') {
    if (args.authorized !== '1') {
      issues.push('授权门未通过：远程刷写是破坏性动作，须用户显式授权后执行'
        + '（--arg authorized=1 显式通道）。当前未授权 → 停步请求授权，禁止刷写')
    }
    const batch = latestSubdirectory(args.defectReports, ctx.cwd)
    stats['batch_dir'] = batch === null ? null : pyPosix(batch.display)
    if (batch === null) {
      warnings.push('defect-reports 无批次——无 DEF 可定位程序类问题，按 skip 处理；'
        + '如需生成缺陷报告先跑 /yxspec-defect-report（缺失不停步）')
    } else {
      const text = collectBatchText(batch)
      const lower = text.toLowerCase()
      stats['app_code_evidence'] = APP_CODE_HINTS.some(hint => lower.includes(hint.toLowerCase()))
      if (stats['app_code_evidence'] !== true) {
        warnings.push('批次内未见程序类（app_code/编码修复）证据——终止条件 = 剩余失败全为'
          + '环境类/用例类（不靠刷固件修复），请确认是否真需刷写闭环')
      }
    }
    if (args.appSrc.length === 0 || !isDirectory(resolve(ctx.cwd, args.appSrc))) {
      issues.push(`app_src 模块不存在（${pyPosix(args.appSrc)}）——修复闭环无编译对象`)
    }
  } else if (args.phase === 'build') {
    stats['build_cmd'] = args.buildCmd
    const command = args.buildCmd.trim().split(/\s+/).filter(part => part.length > 0)
    const result = runCommand(command, {
      cwd: resolve(ctx.cwd, args.appSrc),
      timeoutSeconds: args.timeout,
    })
    if (result.notFound) {
      issues.push(`build.py 不可执行（${pyPosix(args.appSrc)}）`)
    } else if (result.timedOut) {
      issues.push(`编译超时（>${args.timeout}s）`)
    } else {
      stats['build_rc'] = result.rc
      const tail = splitLines(result.stdout + result.stderr).slice(-15).join('\n')
      stats['build_tail'] = tail
      if (result.rc !== 0) {
        issues.push(`编译 rc=${result.rc}: ${tail.slice(0, 200)}`)
      }
    }
    const firmwareDisplay = joinPathLike(args.appSrc, '_build', args.firmwareName)
    const firmwareAbs = resolve(ctx.cwd, firmwareDisplay)
    stats['firmware'] = pyPosix(firmwareDisplay)
    const firmwareStat = statOrNull(firmwareAbs)
    if (firmwareStat !== null && firmwareStat.isFile()) {
      stats['firmware_size_mb'] = pyRound(firmwareStat.size / 1024 / 1024, 1)
      if (extname(firmwareDisplay).toLowerCase() === args.firmwareBadExt) {
        issues.push(`产物格式非法：${args.firmwareBadExt} 是发布包路径，禁入 DownloadShell`
          + '（ota_flash.py 格式护栏亦会拒）')
      }
    } else {
      issues.push(`编译产物缺失: ${pyPosix(firmwareDisplay)}`)
    }
  } else {
    const roundNo = rounds.length + 1
    rounds.push({
      round: roundNo,
      flash_skill: args.flashSkill,
      flash_server: args.flashServer,
      retest_cmd: args.retestFlag,
      at: formatStamp(),
    })
    stats['rounds_count'] = roundNo
    warnings.push(`第 ${roundNo} 轮刷写已登记；回归 = --goto run-behave 原子复测（${args.retestFlag}），`
      + '重复 1~4 直到 app_code 类失败清零')
  }
  payload['rounds'] = rounds
  return finalizeStatusRun(payload, issues, warnings, {
    step: 'fix-flash-retest',
    phase: args.phase,
    out: args.out,
    cwd: ctx.cwd,
  })
}
