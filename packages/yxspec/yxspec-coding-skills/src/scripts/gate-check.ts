/**
 * Coordinator-side pre-gates: coding completion, coding contract, test framework,
 * and required remote run parameters.
 * @module @deepseek-ai/dsh-yxspec-coding-skills/src/scripts/gate-check
 */

import { resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { deriveRepoDir, globMatches, isFile } from './scope-scan.ts'
import type { JsonRecord } from './scope-scan.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** JSON payload printed by the gate check. */
interface GateResult {
  ok: boolean
  stats: JsonRecord
  issues: string[]
}

/** Model-facing description of the coordinator gate check. */
export const description = 'Check the coordinator pre-gates G1 (C sources exist), G2 (a coding '
  + 'contract exists), G5 (test CMake entry exists), and the required app branch and repository URL.'

/** Operation parameters mirroring the original `gate_check.py` CLI flags. */
export const parameters = {
  sourceCGlob: {
    type: 'string',
    required: true,
    description: 'G1: glob of .c source files.',
  },
  codingContractGlobs: {
    type: 'string',
    required: true,
    description: 'G2: comma-separated coding contract globs; any hit passes.',
  },
  testsCmake: {
    type: 'string',
    required: true,
    description: 'G5: project/tests/CMakeLists.txt path.',
  },
  appBranch: {
    type: 'string',
    description: 'Required remote app_src branch (no default).',
  },
  repoUrl: {
    type: 'string',
    description: 'Required remote repository URL (no default).',
  },
  repoDir: {
    type: 'string',
    description: 'Checkout directory name; defaults to the last repo_url segment.',
  },
  frameworkRootOptional: {
    type: 'boolean',
    default: true,
    description: 'Treat a missing G5 framework root as non-blocking (default true).',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Emit the result payload as pretty JSON. */
function finish(result: GateResult, exitCode: number): ScriptResult {
  return { exitCode, output: JSON.stringify(result, null, 2), data: result }
}

/**
 * Run the coordinator pre-gates.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured result.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const cwd = ctx.cwd
  const result: GateResult = { ok: true, stats: {}, issues: [] }
  const frameworkOptional = args.frameworkRootOptional !== false

  const cSources = globMatches(args.sourceCGlob, true, cwd)
  if (cSources.length === 0) {
    result.ok = false
    result.issues.push(
      `G1 失败：${args.sourceCGlob} 下无 .c 源文件——编码未完成，请先执行 /yxspec:swe-coding-do`,
    )
  }

  const globs = args.codingContractGlobs.split(',').map(item => item.trim()).filter(item => item.length > 0)
  const contractHits = new Map<string, string[]>()
  for (const glob of globs) contractHits.set(glob, globMatches(glob, true, cwd))
  if (![...contractHits.values()].some(hits => hits.length > 0)) {
    result.ok = false
    result.issues.push(
      'G2 失败：未找到任何编码契约（历史 MDG 路线 '
      + `${globs[0] ?? '-'} 或基线编码路线 coding-plan 批次 plan/ 产物均无）`
      + '——编码契约未完成，请先执行 /yxspec:swe-coding-plan',
    )
  }

  const cmakePresent = isFile(resolve(cwd, args.testsCmake))
  if (!cmakePresent) {
    const message = `G5：测试框架入口 ${args.testsCmake} 在协调器本机不存在`
      + '（远端执行面在 Worker 侧，框架根随远端工作区）'
    if (frameworkOptional) {
      result.issues.push(`${message}——记录不阻塞（--framework-root-optional 默认开）`)
    } else {
      result.ok = false
      result.issues.push(`${message}——测试框架未初始化，请先搭建 project/tests/ 基础设施`)
    }
  }

  const appBranch = (args.appBranch ?? '').trim()
  const repoUrl = (args.repoUrl ?? '').trim()
  if (appBranch.length === 0) {
    result.ok = false
    result.issues.push(
      '运行参数门失败：--app-branch 未配置——源 §2 明文「基线无默认分支，未配置时必填」；'
      + '请先向用户取得 app_src 分支名',
    )
  }
  if (repoUrl.length === 0) {
    result.ok = false
    result.issues.push(
      '运行参数门失败：--repo-url 未配置——源 issue 模板明文「基线不内置 git 服务器地址/账号」；'
      + '请先向用户取得业务仓地址',
    )
  }
  let repoDir = (args.repoDir ?? '').trim()
  if (repoDir.length === 0 && repoUrl.length > 0) repoDir = deriveRepoDir(repoUrl)

  result.stats = {
    gate1_c_sources: cSources.length,
    gate2_contract_hits: Object.fromEntries([...contractHits].map(([glob, hits]) => [glob, hits.length])),
    gate2_contract_files: [...contractHits.values()].flatMap(hits => hits).slice(0, 5),
    gate5_tests_cmake: cmakePresent,
    gate5_enforced: !frameworkOptional && !cmakePresent,
    run_parameters: { app_branch: appBranch, repo_url: repoUrl, repo_dir: repoDir },
    note: 'G3（daemon 在线）/G4（agent idle）由 remote-dispatch 步派发前同批探测',
  }
  return finish(result, result.ok ? 0 : 1)
}
