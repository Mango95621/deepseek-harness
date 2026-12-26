/**
 * Unresolved-resolve pre-gate: locate the current batch, require at least one
 * plan file, and verify required plan frontmatter fields from the coding-plan schema.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/coding-plan/resolve-zero-block
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { currentBatch } from '../../core/coding-batch.ts'
import { isFile, isRecord, loadPlan, pyStr, pyTruthy } from '../../core/plan-io.ts'
import type { YamlRecord } from '../../core/plan-io.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Fallback required fields embedded from `schemas/coding-plan.schema.json`. */
const DEFAULT_REQUIRED_FIELDS = [
  'module_id', 'module_name', 'module_type', 'baseline_action_arch',
  'baseline_action_actual', 'arch_anchor', 'source_files', 'repo_interfaces_file',
  'swrs', 'upstream_apis', 'assembly', 'tasks',
]

/** Convert a display path to POSIX separators. */
function posixPath(path: string): string {
  return path.replaceAll('\\', '/')
}

/** Python-style `Path.stem` for a basename. */
function pyStem(name: string): string {
  if (name === '' || name === '..') return name
  const dot = name.lastIndexOf('.')
  if (dot <= 0) return name
  return name.slice(0, dot)
}

/**
 * Convert one shell wildcard pattern segment to an anchored regex.
 * @param pattern - wildcard segment (supports `*`, `?`, and character classes).
 * @returns anchored matcher.
 */
export function wildcardRegExp(pattern: string): RegExp {
  let out = '^'
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i] ?? ''
    if (ch === '*') out += '[^/]*'
    else if (ch === '?') out += '[^/]'
    else if (ch === '[') {
      const close = pattern.indexOf(']', i + 1)
      if (close > i + 1) {
        let body = pattern.slice(i + 1, close)
        if (body.startsWith('!')) body = `^${body.slice(1)}`
        out += `[${body.replaceAll('\\', '\\\\')}]`
        i = close
      } else out += '\\['
    } else out += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`${out}$`)
}

/** Expand a glob pattern under a base directory into matching display paths. */
function globPaths(baseDisplay: string, baseAbs: string, pattern: string): string[] {
  const segments = pattern.split('/').filter(segment => segment !== '')
  let current: Array<{ display: string; abs: string }> = [{ display: baseDisplay, abs: baseAbs }]
  for (const segment of segments) {
    const next: Array<{ display: string; abs: string }> = []
    if (!/[*?[]/.test(segment)) {
      for (const dir of current) {
        next.push({ display: `${dir.display}/${segment}`, abs: join(dir.abs, segment) })
      }
    } else {
      const regex = wildcardRegExp(segment)
      for (const dir of current) {
        let names: string[]
        try {
          names = readdirSync(dir.abs)
        } catch (_error) {
          continue
        }
        for (const name of names) {
          if (regex.test(name)) {
            next.push({ display: `${dir.display}/${name}`, abs: join(dir.abs, name) })
          }
        }
      }
    }
    current = next
  }
  return current.filter(entry => existsSync(entry.abs)).map(entry => entry.display)
}

/** Load required plan fields from candidate schema paths, else use embedded defaults. */
function loadRequiredFields(cwd: string): Set<string> {
  const candidates = ['schemas', 'scripts/schemas', 'project/tasks/coding-plan/schemas']
    .map(base => resolve(cwd, base, 'coding-plan.schema.json'))
  for (const candidate of candidates) {
    if (!isFile(candidate)) continue
    try {
      const parsed: unknown = JSON.parse(readFileSync(candidate, 'utf8'))
      if (isRecord(parsed) && Array.isArray(parsed.required)) {
        return new Set(parsed.required.filter((item): item is string => typeof item === 'string'))
      }
      return new Set()
    } catch (_error) {
      return new Set()
    }
  }
  return new Set(DEFAULT_REQUIRED_FIELDS)
}

/** Model-facing description of the resolve pre-gate. */
export const description = 'Pre-gate for unresolved-resolve: verify the current batch, require plan files '
  + 'under the batch plan directory, and check plan frontmatter required fields from the coding-plan schema.'

/** Operation parameters mirroring the original `resolve-zero-block.py` CLI flags. */
export const parameters = {
  codingBatch: {
    type: 'string',
    required: true,
    description: 'coding_batch.py copy path (accepted for CLI parity; the shared module is used).',
  },
  tasksRoot: {
    type: 'string',
    required: true,
    description: 'Batch root (project/tasks).',
  },
  planIo: {
    type: 'string',
    required: true,
    description: 'plan_io.py copy path (accepted for CLI parity; the shared module is used).',
  },
  planDirName: {
    type: 'string',
    required: true,
    description: 'Plan directory name inside the batch directory.',
  },
  planNameGlob: {
    type: 'string',
    required: true,
    description: 'Plan filename glob (for example coding-plan-mod-*.md).',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the resolve pre-gate.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const tasksRoot = args.tasksRoot.replace(/\/+$/, '')
  const result: {
    ok: boolean
    batch: string
    bdir: string
    plan_count: number
    missing: Array<{ module_id: string; fields: string[] }>
    issues: string[]
  } = { ok: false, batch: '', bdir: '', plan_count: 0, missing: [], issues: [] }
  const emit = (exitCode: number): ScriptResult => ({
    exitCode,
    output: JSON.stringify(result, null, 2),
    data: result,
  })

  let batch: string
  try {
    batch = currentBatch(ctx.cwd)
  } catch (error) {
    result.issues.push(`批次反查失败 rc=1: ${(error instanceof Error ? error.message : String(error)).trim().slice(0, 200)}`)
    return emit(1)
  }
  if (!batch) {
    result.issues.push('无当前批次（coding_batch current-batch 为空）——先完成 contract-slice / plan-dispatch')
    return emit(2)
  }

  const bdir = `${tasksRoot}/coding-${batch}`
  const planDirDisplay = `${bdir}/${args.planDirName}`.replace(/\/+/g, '/')
  const planDirAbs = resolve(ctx.cwd, planDirDisplay)
  result.batch = batch
  result.bdir = bdir

  const planDisplayPaths = globPaths(planDirDisplay, planDirAbs, args.planNameGlob).sort()
  result.plan_count = planDisplayPaths.length
  if (planDisplayPaths.length === 0) {
    result.issues.push(
      `前置产物缺失：无 ${posixPath(planDirDisplay)}/${args.planNameGlob}（先完成 spawn 阶段）`,
    )
    return emit(2)
  }

  const required = loadRequiredFields(ctx.cwd)
  if (required.size === 0) {
    result.issues.push(
      'plan 必填字段集合为空（schemas/coding-plan.schema.json 缺失或不可读）——门禁失效，停步',
    )
    return emit(1)
  }

  for (const display of planDisplayPaths) {
    const abs = resolve(ctx.cwd, display)
    const name = basename(display)
    let data: YamlRecord | null
    try {
      data = loadPlan(abs).data
    } catch (error) {
      result.missing.push({
        module_id: pyStem(name),
        fields: [`<plan 读取失败：${error instanceof Error ? error.message : String(error)}>`],
      })
      continue
    }
    const fm: YamlRecord = data ?? {}
    const missing: string[] = []
    for (const field of required) {
      if (field === 'assembly') continue
      if (!Object.hasOwn(fm, field)) missing.push(field)
    }
    missing.sort()
    if (missing.length > 0) {
      const moduleId = pyTruthy(fm.module_id) ? pyStr(fm.module_id) : pyStem(name)
      result.missing.push({ module_id: moduleId, fields: missing })
    }
  }

  if (result.missing.length > 0) {
    const detail = result.missing
      .map(item => `${item.module_id} 缺 ${item.fields.join(', ')}`)
      .join('；')
    const gateLine = '[gate] BLOCK resolve 前置：plan frontmatter 缺 schema 必填字段'
      + `（来源 schemas/coding-plan.schema.json，共 ${result.missing.length} 个模块）：${detail}`
    result.ok = false
    const payload = JSON.stringify(result, null, 2)
    return { exitCode: 2, output: `${gateLine}\n${payload}`, data: result }
  }

  result.ok = true
  return emit(0)
}
