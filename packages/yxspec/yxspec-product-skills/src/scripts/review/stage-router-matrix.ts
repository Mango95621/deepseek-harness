/**
 * Matrix strategy for the review stage router: validates the stage against the
 * authoritative matrix, checks target artifacts/checklists, and runs per-module
 * gates for coding-plan/coding stages.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/review/stage-router-matrix
 */

import { existsSync, globSync, readFileSync, statSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { safeLoad } from './fm-yaml.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** A JSON object record. */
type JsonRecord = Record<string, unknown>

/** Whether a value is a plain JSON object record. */
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Normalize path separators to POSIX. */
function toPosix(path: string): string {
  return path.replaceAll('\\', '/')
}

/** Compare strings by code unit. */
function compareStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/** Read a string field, treating missing/non-string values as empty. */
function fieldString(record: JsonRecord, key: string): string {
  const value = record[key]
  return typeof value === 'string' ? value : ''
}

/** Python-style truthiness. */
function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false
  if (value === 0 || value === '') return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/** Error message text. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Load the stage matrix (JSON first, YAML subset fallback). */
function loadMatrix(path: string): JsonRecord {
  const text = readFileSync(path, 'utf8')
  try {
    const parsed: unknown = JSON.parse(text)
    if (!isRecord(parsed)) throw new Error('stage matrix root must be an object')
    return parsed
  } catch (error) {
    if (error instanceof SyntaxError) {
      const parsed = safeLoad(text)
      if (!isRecord(parsed)) throw new Error('stage matrix root must be an object')
      return parsed
    }
    throw error
  }
}

const SOURCE_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../../..')

/** Resolve the review references directory from workspace candidates. */
function resolveAssetsRoot(cwd: string): string {
  const candidates = [
    'project/traceability/mounts/references',
    '.agents/skills/yxspec-review/references',
    '.claude/skills/yxspec-review/references',
    'yxspec-skills/yxspec/yxspec-review/references',
  ]
  for (const rel of candidates) {
    const candidate = resolve(cwd, rel)
    try {
      if (existsSync(candidate) && statSync(candidate).isDirectory()) return candidate
    } catch (_error) {
      // Unreadable candidate falls through to the next location.
    }
  }
  const sourceCandidate = resolve(SOURCE_REPO_ROOT, 'yxspec-skills/yxspec/yxspec-review/references')
  try {
    if (existsSync(sourceCandidate) && statSync(sourceCandidate).isDirectory()) return sourceCandidate
  } catch (_error) {
    // Missing source-tree references falls through to the workspace default.
  }
  return resolve(cwd, candidates[candidates.length - 1] ?? 'references')
}

/** Resolve a workspace-relative pattern to matching POSIX paths. */
function hasFiles(ws: string, pattern: string, cwd: string): string[] {
  const joined = ws === '' ? pattern : `${ws}/${pattern}`
  return globSync(joined, { cwd }).map(toPosix).sort(compareStr)
}

/** Resolve the current coding batch directory relative to the workspace. */
function currentBatchDir(ws: string, cwd: string): string | null {
  const joined = ws === ''
    ? 'project/tasks/coding-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]-[0-9][0-9][0-9]'
    : `${ws}/project/tasks/coding-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]-[0-9][0-9][0-9]`
  const hits = globSync(joined, { cwd }).map(toPosix).sort(compareStr)
  if (hits.length === 0) return null
  const last = hits[hits.length - 1] ?? ''
  const rel = relative(resolve(cwd, ws === '' ? '.' : ws), resolve(cwd, last))
  return toPosix(rel)
}

/**
 * Run the per-module gates for stages whose matrix entry declares `per_module`.
 * @param stageCfg - matrix entry for the stage.
 * @param workspace - workspace root (relative to cwd or absolute).
 * @param specId - spec id used for placeholder expansion.
 * @param cwd - workspace root for relative path resolution.
 * @returns issues and statistics from the module gate.
 */
export function checkModuleGates(
  stageCfg: JsonRecord,
  workspace: string,
  specId: string,
  cwd: string,
): { issues: string[]; stats: JsonRecord } {
  void specId
  const ws = workspace.replace(/\/+$/, '')
  const out: { issues: string[]; stats: JsonRecord } = { issues: [], stats: {} }
  const batch = currentBatchDir(ws, cwd)
  const indexRel = batch !== null
    ? `${batch}/coding-plan-index.md`
    : 'project/tasks/coding-plan/coding-plan-index.md'
  const indexAbs = resolve(cwd, ws === '' ? indexRel : `${ws}/${indexRel}`)
  const checklist = fieldString(stageCfg, 'checklist')
  if (checklist.startsWith('review-swe_coding')) {
    if (!existsSync(indexAbs)) {
      out.issues.push(`coding-plan-index.md 不存在: ${indexRel}`)
      return out
    }
    out.stats.coding_plan_index = 'ok'
    if (stageCfg.report_stem === 'review-swe_coding') {
      const text = readFileSync(indexAbs, 'utf8')
      const statuses = [...text.matchAll(/status:\s*([\w]+)/gu)].map(match => match[1] ?? '')
      const doneLike = statuses.filter(status => (
        status === 'done' || status === 'done_with_blocked_tasks' || status === 'verified'
      ))
      out.stats.modules_status_done = doneLike.length
      if (doneLike.length === 0) {
        out.issues.push(
          'coding-plan-index.md 无任何模块 status=done/verified——先执行编码执行命令（swe-coding-do）',
        )
      }
    }
  } else {
    const targetGlob = fieldString(stageCfg, 'target_glob')
    const hits = hasFiles(ws, targetGlob, cwd)
    out.stats.module_artifacts = hits.length
    if (hits.length === 0) out.issues.push(`无模块产物文件命中: ${targetGlob}`)
  }
  return out
}

/**
 * Run the stage router gates.
 * @param stage - review stage name.
 * @param workspace - workspace root (relative to cwd or absolute).
 * @param matrixPath - stage matrix path (relative to cwd or absolute).
 * @param specId - spec id used for `{spec_id}` expansion.
 * @param cwd - workspace root for relative path resolution.
 * @returns exit code, JSON output, and structured result.
 */
export async function runStageRouter(
  stage: string,
  workspace: string,
  matrixPath: string,
  specId: string,
  cwd: string,
): Promise<ScriptResult> {
  await Promise.resolve()
  try {
    const matrixAbs = isAbsolute(matrixPath) ? matrixPath : resolve(cwd, matrixPath)
    const mx = loadMatrix(matrixAbs)
    const stagesRaw = mx.stages
    if (!isRecord(stagesRaw)) throw new Error('stage matrix missing stages object')
    const stages = stagesRaw
    const ws = workspace.replace(/\/+$/, '')

    if (!Object.hasOwn(stages, stage)) {
      const result = {
        ok: false,
        error: 'invalid_stage',
        stage,
        valid_stages: Object.keys(stages).sort(compareStr),
        hint: 'stage 参数非法；上方 valid_stages 为全部合法值',
      }
      return { exitCode: 1, output: JSON.stringify(result, null, 2), data: result }
    }

    const cfgRaw = stages[stage]
    if (!isRecord(cfgRaw)) throw new Error(`stage config is not an object: ${stage}`)
    const cfg = cfgRaw
    const issues: string[] = []
    const stats: JsonRecord = {
      stage,
      aspice: cfg.aspice,
      per_module: cfg.per_module,
    }

    const patterns: string[] = [fieldString(cfg, 'target_glob').replaceAll('{spec_id}', specId)]
    if (pyTruthy(cfg.target_glob_fallback)) {
      patterns.push(String(cfg.target_glob_fallback).replaceAll('{spec_id}', specId))
    }
    const altRaw = cfg.target_glob_alt
    const alts = Array.isArray(altRaw) ? altRaw : (pyTruthy(altRaw) ? [altRaw] : [])
    for (const alt of alts) {
      patterns.push(String(alt).replaceAll('{spec_id}', specId))
    }
    const hits: string[] = []
    for (const pattern of patterns) hits.push(...hasFiles(ws, pattern, cwd))
    stats.target_hits = hits.length
    if (hits.length === 0) {
      issues.push(`目标阶段规格产物不存在（glob 无命中）: ${patterns[0] ?? ''}`)
    } else {
      let latest = hits[0] ?? ''
      let latestMtime = -Infinity
      for (const hit of hits) {
        let mtime = -Infinity
        try {
          mtime = statSync(resolve(cwd, hit)).mtimeMs
        } catch (_error) {
          // A vanished match is ignored; Python getmtime would raise, but keep the scan alive.
        }
        if (mtime > latestMtime) {
          latestMtime = mtime
          latest = hit
        }
      }
      stats.target_latest = latest
    }

    const assetsRoot = resolveAssetsRoot(cwd)
    const checklistName = fieldString(cfg, 'checklist')
    let checklistPath = resolve(assetsRoot, 'checklists', checklistName)
    if (!existsSync(checklistPath)) {
      const flat = resolve(assetsRoot, checklistName)
      if (existsSync(flat)) checklistPath = flat
    }
    stats.checklist = checklistName
    if (pyTruthy(cfg.checklist_missing) || !existsSync(checklistPath)) {
      issues.push(`审查检查单缺失（源仓即缺，不新造）: ${checklistName}`)
    } else {
      stats.checklist_path = toPosix(checklistPath)
    }

    if (pyTruthy(cfg.per_module) && issues.length === 0) {
      const mg = checkModuleGates(cfg, ws, specId, cwd)
      issues.push(...mg.issues)
      for (const [key, value] of Object.entries(mg.stats)) stats[key] = value
    }

    let reportDir = fieldString(cfg, 'report_dir')
    if (pyTruthy(cfg.report_dir_batch)) {
      const batch = currentBatchDir(ws, cwd)
      if (batch !== null) {
        reportDir = `${batch}/${String(cfg.report_dir_batch).replace(/^\/+|\/+$/g, '')}`
      }
    }
    const mechanicalGatesRaw = cfg.mechanical_gates
    const mechanicalGates = Array.isArray(mechanicalGatesRaw) ? mechanicalGatesRaw : []
    stats.report_dir = reportDir
    stats.report_stem = cfg.report_stem
    stats.mechanical_gates = mechanicalGates.map(gate => (
      isRecord(gate) ? gate.id : undefined
    ))
    stats.review_token_exception = Object.hasOwn(cfg, 'review_token_exception')
      ? cfg.review_token_exception
      : ''

    const result = { ok: issues.length === 0, stage, stats, issues }
    return {
      exitCode: issues.length === 0 ? 0 : 2,
      output: JSON.stringify(result, null, 2),
      data: result,
    }
  } catch (error) {
    const failure = { error: errorMessage(error) }
    return { exitCode: 1, output: JSON.stringify(failure, null, 2), data: failure }
  }
}

/** Model-facing description of the stage router matrix strategy. */
export const description = 'matrix 策略（provides: stage-router）—— stage 合法性、目标产物/检查单存在性'
  + '与 per-module 门控检查。'

/** Operation parameters mirroring the original `stage-router-matrix.py` CLI flags. */
export const parameters = {
  stage: {
    type: 'string',
    required: true,
    description: '待审 stage 参数（合法值以 stage_matrix.json 为准）。',
  },
  workspace: {
    type: 'string',
    required: true,
    description: '业务 workspace 根（含 project/）。',
  },
  matrix: {
    type: 'string',
    required: true,
    description: 'stage 映射表路径（stage_matrix.json）。',
  },
  specId: {
    type: 'string',
    required: true,
    description: 'spec_id（project/config/yxspec.json）。',
  },
  json: {
    type: 'boolean',
    description: '输出 JSON 计数（当前恒输出 JSON，保留 CLI 契约）。',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the stage router through the skill tool contract.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  return runStageRouter(args.stage, args.workspace, args.matrix, args.specId, ctx.cwd)
}
