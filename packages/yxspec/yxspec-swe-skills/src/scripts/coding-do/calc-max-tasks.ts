/**
 * Compute per-module max_tasks from module complexity and the model context window.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/coding-do/calc-max-tasks
 */

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { extractFrontmatterYaml } from '../../core/plan-io.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Average token consumption per task by module type. */
export const TOKEN_COST_PER_TASK: Readonly<Record<string, number>> = {
  protocol: 15000,
  mixed: 12000,
  plain_logic: 8000,
  pp_user: 8000,
  common: 5000,
}

/** Fixed per-run overhead for plan, SRS window, coding rules, and self-check. */
export const OVERHEAD_TOKENS = 15000

/** Extra fixed overhead for protocol-related modules. */
export const PROTOCOL_OVERHEAD_TOKENS = 15000

/** Safe budget fraction of the context window. */
export const BUDGET_RATIO = 0.8

/** Conservative fallback context window when no model is detected. */
export const DEFAULT_CONTEXT_TOKENS = 200000

const MODEL_CONTEXT_PATTERNS: ReadonlyArray<readonly [string, number]> = [
  ['[1m]', 1000000],
  ['[200k]', 200000],
  ['haiku', 200000],
  ['sonnet', 1000000],
  ['opus', 1000000],
  ['fable', 1000000],
  ['glm-5.2', 1000000],
  ['glm-5.1', 200000],
  ['glm-5', 200000],
  ['glm-4', 200000],
  ['deepseek', 1000000],
]

const DETECT_ENV_VARS = [
  'CALIBER_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_DEFAULT_MODEL',
] as const

/** Result row for one module. */
export interface ModuleMaxTasks {
  module_id: unknown
  module_type: unknown
  task_count: number
  business_tasks: number
  max_tasks: number
  estimated_runs: number
}

/** Detect the model context window from environment variables.
 * @returns number.
 */
export function detectContextTokens(): number {
  const explicit = (process.env.YXSPEC_CONTEXT_TOKENS ?? '').trim()
  if (/^\d+$/.test(explicit)) return Number.parseInt(explicit, 10)

  for (const variable of DETECT_ENV_VARS) {
    const modelName = process.env[variable] ?? ''
    if (!modelName) continue
    const nameLower = modelName.toLowerCase()
    for (const [pattern, tokens] of MODEL_CONTEXT_PATTERNS) {
      if (nameLower.includes(pattern)) return tokens
    }
  }
  return DEFAULT_CONTEXT_TOKENS
}

/** Whether a value is a plain object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Convert a frontmatter value to Python-like truthiness. */
function truthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false
  if (value === 0 || value === '') return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/** Convert an integer-like frontmatter value, defaulting to 10. */
function taskCountOf(value: unknown): number {
  if (value === null || value === undefined) return 10
  if (typeof value === 'number') return Number.isFinite(value) ? Math.trunc(value) : 10
  if (typeof value === 'string') {
    const parsed = Number.parseInt(value, 10)
    return Number.isFinite(parsed) ? parsed : 10
  }
  return 10
}

/** Compute max_tasks for one module frontmatter mapping.
 * @param frontmatter - parameter.
 * @param contextTokens - parameter.
 * @returns number.
 */
export function calcMaxTasksForModule(
  frontmatter: Record<string, unknown>,
  contextTokens: number = DEFAULT_CONTEXT_TOKENS,
): number {
  const moduleType = frontmatter.module_type ?? 'plain_logic'
  const taskCount = taskCountOf(frontmatter.task_count)
  const protocolRelated = truthy(frontmatter.protocol_related)
  const swrs = frontmatter.swrs
  const swrCount = Array.isArray(swrs) ? swrs.length : 0

  const safeBudget = Math.trunc(contextTokens * BUDGET_RATIO)
  let overhead = OVERHEAD_TOKENS
  if (protocolRelated) overhead += PROTOCOL_OVERHEAD_TOKENS
  const taskBudget = Math.max(1, safeBudget - overhead)
  const moduleTypeKey = typeof moduleType === 'string' ? moduleType : ''
  const perTaskCost = protocolRelated
    ? TOKEN_COST_PER_TASK.protocol ?? 15000
    : TOKEN_COST_PER_TASK[moduleTypeKey] ?? 8000
  let maxTasks = Math.max(1, Math.floor(taskBudget / perTaskCost))
  if (maxTasks >= taskCount) return taskCount
  if (swrCount >= 20) maxTasks = Math.max(1, maxTasks - 2)
  return maxTasks
}

/** Compute max_tasks metadata from one plan file.
 * @param planFile - parameter.
 * @param contextTokens - parameter.
 * @returns ModuleMaxTasks | null.
 */
export function calcMaxTasksFromFile(
  planFile: string,
  contextTokens: number = DEFAULT_CONTEXT_TOKENS,
): ModuleMaxTasks | null {
  if (!existsSync(planFile)) return null
  const content = readFileSync(planFile, 'utf8')
  const frontmatter = extractFrontmatterYaml(content)
  if (frontmatter === null) return null

  const moduleId = frontmatter.module_id ?? ''
  const moduleType = frontmatter.module_type ?? 'plain_logic'
  const taskCount = taskCountOf(frontmatter.task_count)
  const maxTasks = calcMaxTasksForModule(frontmatter, contextTokens)
  const tasks = Array.isArray(frontmatter.tasks) ? frontmatter.tasks : []
  let businessTasks = tasks.filter(item => !(
    isRecord(item) && (item.type === 'self-check' || item.type === 'self_check')
  )).length
  if (businessTasks === 0) businessTasks = taskCount
  const estimatedRuns = Math.max(1, Math.ceil(businessTasks / maxTasks))

  return {
    module_id: moduleId,
    module_type: moduleType,
    task_count: taskCount,
    business_tasks: businessTasks,
    max_tasks: maxTasks,
    estimated_runs: estimatedRuns,
  }
}

/** Convert a simple wildcard pattern into an anchored regex. */
function patternRegex(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replaceAll('*', '.*')
    .replaceAll('?', '.')
  return new RegExp(`^${escaped}$`, 'i')
}

/** Model-facing description of the max_tasks calculator. */
export const description = 'Calculate dynamic max_tasks per coding plan from module complexity '
  + 'and model context window; prints one number for --plan-file or a summary JSON for --plan-dir.'

/** Operation parameters mirroring the original `calc_max_tasks.py` CLI flags. */
export const parameters = {
  planFile: { type: 'string', description: 'Single plan file path.' },
  planDir: { type: 'string', description: 'Directory containing coding-plan plan files.' },
  output: { type: 'string', description: 'Output JSON path (only with planDir).' },
  contextTokens: {
    type: 'integer',
    description: 'Model context window in tokens; defaults to auto-detection.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the max_tasks calculator through the skill tool contract.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and printed JSON or numeric result.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  if ((args.planFile === undefined) === (args.planDir === undefined)) {
    return { exitCode: 2, output: 'error: one of --plan-file or --plan-dir is required' }
  }
  const contextTokens = args.contextTokens ?? detectContextTokens()

  if (args.planFile !== undefined) {
    const result = calcMaxTasksFromFile(resolve(ctx.cwd, args.planFile), contextTokens)
    if (result !== null) {
      return { exitCode: 0, output: String(result.max_tasks), data: result }
    }
    return { exitCode: 0, output: '6', data: { max_tasks: 6 } }
  }

  const planDir = resolve(ctx.cwd, args.planDir ?? '.')
  const seen = new Map<string, string>()
  const candidates: string[] = []
  const patterns = ['coding-plan-mod*.md', 'coding-plan-MOD*.md'].map(patternRegex)
  try {
    for (const entry of readdirSync(planDir)) {
      if (!patterns.some(regex => regex.test(entry))) continue
      const full = join(planDir, entry)
      seen.set(full.toLowerCase(), full)
    }
  } catch (_error) {
    // Missing plan directories yield an empty module map.
  }
  candidates.push(...[...seen.values()].sort())

  const results: Record<string, ModuleMaxTasks> = {}
  for (const planFile of candidates) {
    const row = calcMaxTasksFromFile(planFile, contextTokens)
    if (row !== null) results[String(row.module_id)] = row
  }
  const runs = Object.values(results).map(row => row.estimated_runs)
  const amount = Object.keys(results).length
  const output = {
    modules: results,
    summary: {
      total_modules: amount,
      total_estimated_runs: runs.reduce((sum, value) => sum + value, 0),
      avg_runs_per_module: amount > 0
        ? Math.round((runs.reduce((sum, value) => sum + value, 0) / amount) * 10) / 10
        : 0,
    },
  }
  if (args.output) {
    writeFileSync(resolve(ctx.cwd, args.output), JSON.stringify(output, null, 2), 'utf8')
  }
  return { exitCode: 0, output: JSON.stringify(output, null, 2), data: output }
}
