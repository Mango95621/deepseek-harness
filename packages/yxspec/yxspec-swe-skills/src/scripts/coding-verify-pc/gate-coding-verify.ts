/**
 * Entry gates for swe-coding-verify and swe-coding-verify-pc orchestration commands.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/coding-verify-pc/gate-coding-verify
 */

import { statSync } from 'node:fs'
import { resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { currentBatch } from '../../core/coding-batch.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

interface FlowConfig {
  name: string
  run_input: readonly [string, string]
  run_state: readonly [string, string]
  plan_missing_hint: string
  run_missing_hint: string
}

const FLOWS: Readonly<Record<string, FlowConfig>> = {
  verify: {
    name: '嵌入式编码验证',
    run_input: ['verify/coding-verify-plan.md', 'project/tasks/coding-verify/coding-verify-plan.md'],
    run_state: ['verify/.spawn/run_state.json', 'project/tasks/coding-verify/.spawn/run_state.json'],
    plan_missing_hint: '先完成 swe-coding-verify-plan 生成验证计划矩阵',
    run_missing_hint: '先完成 swe-coding-verify-run 设备级验证',
  },
  'verify-pc': {
    name: 'PC 编码验证',
    run_input: ['verify-pc/g1_keywords.txt', 'project/tasks/coding-verify-pc/g1_keywords.txt'],
    run_state: ['verify-pc/.spawn/run_state.json', 'project/tasks/coding-verify-pc/.spawn/run_state.json'],
    plan_missing_hint: '先完成 swe-coding-verify-pc-plan 生成 G1 启动组关键词',
    run_missing_hint: '先完成 swe-coding-verify-pc-run PC 运行时验证',
  },
}

/** Whether a path is a regular file. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (_error) {
    return false
  }
}

/** Resolve the current batch directory prefix, or an empty string when no batch exists. */
function batchDir(cwd: string): string {
  try {
    const batch = currentBatch(cwd)
    return batch ? `project/tasks/coding-${batch}` : ''
  } catch (_error) {
    return ''
  }
}

/** Resolve a batch-relative path, falling back to the legacy path when no batch exists. */
function resolveBatchPath(batchRel: string, legacy: string, cwd: string): string {
  const b = batchDir(cwd)
  if (b) return `${b}/${batchRel}`
  return legacy
}

/** Check the plan-stage entry gate. */
function gatePlan(cwd: string): [boolean, string] {
  const idx = resolveBatchPath('coding-plan-index.md', 'project/tasks/coding-plan/coding-plan-index.md', cwd)
  if (!isFile(resolve(cwd, idx))) {
    return [false, `前置产物缺失：无 ${idx}（先执行  旧斜杠入口 swe-coding-do）`]
  }
  return [true, '']
}

/** Check the run-stage entry gate. */
function gateRun(flow: string, cwd: string): [boolean, string] {
  const config = FLOWS[flow]
  if (config === undefined) return [false, `未知 flow: ${flow}`]
  const ri = resolveBatchPath(config.run_input[0], config.run_input[1], cwd)
  if (!isFile(resolve(cwd, ri))) {
    return [false, `前置产物缺失：无 ${ri}（${config.plan_missing_hint}）`]
  }
  return [true, '']
}

/** Check the report-stage entry gate. */
function gateReport(flow: string, cwd: string): [boolean, string] {
  const config = FLOWS[flow]
  if (config === undefined) return [false, `未知 flow: ${flow}`]
  const rs = resolveBatchPath(config.run_state[0], config.run_state[1], cwd)
  if (!isFile(resolve(cwd, rs))) {
    return [false, `前置产物缺失：无 ${rs}（${config.run_missing_hint}）`]
  }
  return [true, '']
}

function gateFor(gate: string, flow: string, cwd: string): [boolean, string] {
  if (gate === 'plan') return gatePlan(cwd)
  if (gate === 'run') return gateRun(flow, cwd)
  if (gate === 'report') return gateReport(flow, cwd)
  return [false, `未知 gate: ${gate}`]
}

/** Model-facing description of the verify gate CLI. */
export const description = 'Check plan/run/report entry gates for swe-coding-verify and '
  + 'swe-coding-verify-pc; exits 2 with a BLOCK reason when prerequisite artifacts are missing.'

/** Operation parameters mirroring the original `gate_coding_verify.py` CLI flags. */
export const parameters = {
  flow: {
    type: 'string',
    enum: ['verify', 'verify-pc'],
    required: true,
    description: 'Verification flow: verify (embedded target) or verify-pc (PC Twins).',
  },
  gate: {
    type: 'string',
    enum: ['plan', 'run', 'report'],
    required: true,
    description: 'Stage entry gate to check.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the verification gate through the skill tool contract.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and BLOCK output on failure.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const [ok, reason] = gateFor(args.gate, args.flow, ctx.cwd)
  if (ok) return { exitCode: 0, output: '' }
  return {
    exitCode: 2,
    output: `[gate_coding_verify] BLOCK flow=${args.flow} 阶段「${args.gate}」前置门禁失败：${reason}`,
  }
}
