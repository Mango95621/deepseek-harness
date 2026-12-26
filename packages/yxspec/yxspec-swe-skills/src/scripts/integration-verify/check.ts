/**
 * Run the five integration-verification pre-gates: SW-ARCH presence, SW-IF presence,
 * soft review verdict, integration test framework files, and the Linux AL layer.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/integration-verify/check
 */

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { globMatches, pyList, pyRepr } from './scan.ts'
import type { JsonRecord } from './scan.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

const VERDICT_RE = /^\s*(?:final_verdict|verdict)\s*[:：=]\s*([A-Za-z_-]+)/m
const VERDICT_TABLE_RE = /^\|\s*\**(?:AI\s*)?审查结论\**\s*\|\s*\**([A-Za-z]+)\**/m

/** JSON payload printed by the gate check. */
interface CheckPayload {
  ok: boolean
  stats: JsonRecord
  gates: JsonRecord[]
  issues: string[]
  warnings: string[]
}

/** Model-facing description of the five-gate pre-check. */
export const description = 'Run the integration-verify five gates: SW-ARCH exists, SW-IF exists, '
  + 'soft review verdict, integration framework files, and Linux AL readiness.'

/** Operation parameters mirroring the original `check.py` CLI flags. */
export const parameters = {
  swArchGlob: {
    type: 'string',
    required: true,
    description: 'G1 criterion glob for SW-ARCH documents.',
  },
  swIfGlobs: {
    type: 'string',
    required: true,
    description: 'G2 comma-separated SW-IF globs; any match passes.',
  },
  reviewGlob: {
    type: 'string',
    required: true,
    description: 'G3 soft-gate glob for review swe_coding documents.',
  },
  reviewPassVerdicts: {
    type: 'string',
    required: true,
    description: 'G3 comma-separated passing verdict allowlist.',
  },
  reviewRejectedVerdict: {
    type: 'string',
    required: true,
    description: 'G3 rejected verdict word (warning only, non-blocking).',
  },
  g4Required: {
    type: 'string',
    required: true,
    description: 'G4 comma-separated required integration framework paths.',
  },
  alLinuxDir: {
    type: 'string',
    required: true,
    description: 'G5 Linux AL directory.',
  },
  snapshot: {
    type: 'string',
    required: true,
    description: 'Gate snapshot JSON output path.',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Pick the lexicographically latest signed document. */
function latest(paths: readonly string[]): string | null {
  return [...paths].sort().at(-1) ?? null
}

/** Read a review verdict token from a document, or null when unreadable. */
function readVerdict(path: string, cwd: string): string | null {
  let text: string
  try {
    text = readFileSync(resolve(cwd, path), 'utf8')
  } catch (_error) {
    // Missing or unreadable review documents have no verdict.
    return null
  }
  const match = VERDICT_RE.exec(text) ?? VERDICT_TABLE_RE.exec(text)
  if (match === null) return null
  return (match[1] ?? '').trim().toLowerCase()
}

/** Whether a path names an existing directory. */
function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch (_error) {
    // Missing or unreadable paths are not directories.
    return false
  }
}

/**
 * Run the integration-verify five-gate pre-check.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured gate payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const cwd = ctx.cwd
  const gates: JsonRecord[] = []
  const issues: string[] = []
  const warnings: string[] = []

  const g1 = globMatches(args.swArchGlob, false, cwd)
  const ok1 = g1.length > 0
  gates.push({
    gate: 'G1',
    name: 'sw-arch 存在',
    pass: ok1,
    hint: ok1 ? '' : '架构设计未完成，请先执行 /yxspec:swe-arch',
  })
  if (!ok1) issues.push('G1: 架构设计未完成，请先执行 /yxspec:swe-arch')

  const g2: string[] = []
  for (const pattern of args.swIfGlobs.split(',').map(item => item.trim()).filter(item => item.length > 0)) {
    g2.push(...globMatches(pattern, false, cwd))
  }
  const ok2 = g2.length > 0
  gates.push({
    gate: 'G2',
    name: 'sw-if 接口规范存在',
    pass: ok2,
    hint: ok2 ? '' : '接口规范未完成，请先执行 /yxspec:swe-arch-if',
  })
  if (!ok2) issues.push('G2: 接口规范未完成，请先执行 /yxspec:swe-arch-if')

  const g3Files = globMatches(args.reviewGlob, false, cwd)
  const passVerdicts = new Set(
    args.reviewPassVerdicts.split(',').map(item => item.trim()).filter(item => item.length > 0).map(item => item.toLowerCase()),
  )
  if (g3Files.length > 0) {
    const newest = latest(g3Files)
    const verdict = newest === null ? null : readVerdict(newest, cwd)
    if (verdict !== null && passVerdicts.has(verdict)) {
      gates.push({
        gate: 'G3',
        name: 'review swe_coding（软门）',
        pass: true,
        detail: `verdict=${verdict}`,
        file: newest,
        level: 'ok',
      })
    } else if (verdict === args.reviewRejectedVerdict.trim().toLowerCase()) {
      warnings.push('G3: 编码审查未通过（verdict=rejected）——不阻塞，建议先修正后重审')
      gates.push({
        gate: 'G3',
        name: 'review swe_coding（软门）',
        pass: true,
        detail: 'verdict=rejected（警告不阻塞）',
        file: newest,
        level: 'warn',
      })
    } else {
      warnings.push(`G3: 评审 verdict 不可读（${pyRepr(verdict)}）——不阻塞，请人工确认 review-swe_coding 结论`)
      gates.push({
        gate: 'G3',
        name: 'review swe_coding（软门）',
        pass: true,
        detail: `verdict 不可读: ${pyRepr(verdict)}`,
        file: newest,
        level: 'warn',
      })
    }
  } else {
    warnings.push('G3: 未执行 review swe_coding——建议执行 /yxspec:review swe_coding 做实现符合性复核（可选）')
    gates.push({
      gate: 'G3',
      name: 'review swe_coding（软门）',
      pass: true,
      detail: '未执行（可选）',
      file: null,
      level: 'warn',
    })
  }

  const g4Required = args.g4Required.split(',').map(item => item.trim()).filter(item => item.length > 0)
  const g4Missing = g4Required.filter(path => !existsSync(resolve(cwd, path)))
  const ok4 = g4Missing.length === 0
  gates.push({
    gate: 'G4',
    name: '集成测试框架就绪',
    pass: ok4,
    missing: g4Missing,
    hint: ok4 ? '' : '集成测试框架未初始化，请先搭建 project/tests/integration/ 基础设施',
  })
  if (!ok4) issues.push(`G4: 集成测试框架未初始化，缺 ${pyList(g4Missing)}`)

  const ok5 = isDir(resolve(cwd, args.alLinuxDir))
  gates.push({
    gate: 'G5',
    name: 'al/linux/ 就绪',
    pass: ok5,
    hint: ok5
      ? ''
      : 'Linux AL 层未就绪，请执行: cd project/source/app_src && '
        + 'git checkout origin/develop/platform/linux -- al/linux/ Makefile config/build.mk',
  })
  if (!ok5) issues.push('G5: Linux AL 层未就绪（al/linux/ 不存在）')

  const payload: CheckPayload = {
    ok: issues.length === 0,
    stats: { hard_failed: issues.length, warnings: warnings.length },
    gates,
    issues,
    warnings,
  }

  const snapshotPath = resolve(cwd, args.snapshot)
  mkdirSync(dirname(snapshotPath), { recursive: true })
  writeFileSync(snapshotPath, JSON.stringify(payload, null, 2), 'utf8')
  payload.stats.snapshot = args.snapshot
  return {
    exitCode: payload.ok ? 0 : 1,
    output: JSON.stringify(payload, null, 2),
    data: payload,
  }
}
