/**
 * Automatically resolve advisory unresolved items (those with a proposed
 * default) in plan files, leaving blocking items for the resolve step.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/coding-plan/auto-resolve
 */

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  extractFrontmatterYaml,
  isFile,
  isRecord,
  normalizePath,
  nowStr,
  pyStr,
  pyTruthy,
  readIndex,
  yamlDump,
} from '../../core/plan-io.ts'
import type { YamlRecord } from '../../core/plan-io.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Output shape of one plan's auto-resolution pass. */
export interface AutoResolveResult {
  file: string
  status: 'ok' | 'skip'
  reason?: string
  module_id?: unknown
  auto_resolved?: number
  still_blocking?: unknown[]
  written?: boolean
}

/** One parsed unresolved item with auto-resolution behavior. */
class UnresolvedItem {
  readonly id: unknown
  readonly severity: unknown
  readonly description: unknown
  readonly proposed_default: unknown
  readonly status: unknown
  readonly blocking_for: unknown
  readonly followupArchUpdate: boolean

  constructor(data: YamlRecord) {
    this.id = data.id ?? ''
    this.severity = data.severity ?? ''
    this.description = data.description ?? ''
    this.proposed_default = data.proposed_default ?? ''
    this.status = data.status ?? 'pending'
    this.blocking_for = data.blocking_for ?? ''
    this.followupArchUpdate = pyTruthy(data.followup_arch_update)
  }

  /** Whether the item is an open advisory with a proposed default. */
  isAutoResolvable(): boolean {
    if (this.status === 'resolved') return false
    if (!pyTruthy(this.proposed_default)) return false
    return this.severity === 'advisory'
  }

  /** Build the resolution entry matching `plan_io.write_resolution` fields. */
  toResolution(): YamlRecord {
    return {
      id: this.id,
      decision: this.proposed_default,
      decision_type: 'auto_default',
      action: '(auto_resolve) accept proposed_default',
      decided_at: nowStr(),
      decided_by: 'auto',
      followup_arch_update: this.followupArchUpdate,
    }
  }
}

/** Replace the leading `---` frontmatter block through a replacer function. */
function writeFrontmatter(content: string, newFrontmatter: string): string {
  const pattern = /^---\n[\s\S]*?\n---\n/m
  return content.replace(pattern, () => `---\n${newFrontmatter}\n---\n`)
}

/** Run auto-resolution over one plan file. */
function autoResolvePlan(
  displayPath: string,
  absPath: string,
  dryRun = false,
): AutoResolveResult {
  const content = readFileSync(absPath, 'utf8')
  const frontmatter = extractFrontmatterYaml(content)
  if (frontmatter === null) {
    return { file: displayPath, status: 'skip', reason: 'no_frontmatter' }
  }

  const rawUnresolved = frontmatter.unresolved
  const unresolvedList = Array.isArray(rawUnresolved) ? rawUnresolved : []
  const rawResolution = frontmatter.resolution
  const resolutionList: unknown[] = Array.isArray(rawResolution) ? [...rawResolution] : []
  if (!pyTruthy(rawUnresolved) || unresolvedList.length === 0) {
    return { file: displayPath, status: 'skip', reason: 'no_unresolved' }
  }

  const resolvedIds = new Set<unknown>()
  for (const entry of resolutionList) {
    if (!isRecord(entry)) continue
    const id = entry.id
    if (pyTruthy(id)) resolvedIds.add(id)
  }

  const autoResolved: YamlRecord[] = []
  const stillBlocking: unknown[] = []
  for (const itemRaw of unresolvedList) {
    const itemData: YamlRecord = isRecord(itemRaw) ? itemRaw : {}
    const item = new UnresolvedItem(itemData)
    if (resolvedIds.has(item.id)) continue
    if (item.isAutoResolvable()) {
      const resolution = item.toResolution()
      autoResolved.push(resolution)
      itemData.status = 'resolved'
    } else if (typeof item.severity === 'string' && item.severity.startsWith('blocking')) {
      stillBlocking.push(item.id)
    }
  }

  const result: AutoResolveResult = {
    file: displayPath,
    module_id: Object.hasOwn(frontmatter, 'module_id') ? frontmatter.module_id : '?',
    auto_resolved: autoResolved.length,
    still_blocking: stillBlocking,
    status: 'ok',
  }

  if (autoResolved.length > 0 && !dryRun) {
    resolutionList.push(...autoResolved)
    frontmatter.resolution = resolutionList
    const newYaml = yamlDump(frontmatter).replace(/\s+$/, '')
    const newContent = writeFrontmatter(content, newYaml)
    writeFileSync(absPath, newContent, 'utf8')
    result.written = true
  }

  return result
}

/** Extract declared module ids from a coding-plan INDEX. */
function extractIndexModules(
  displayIndexFile: string,
  cwd: string,
): { ids: Set<string> | null; error: string } {
  if (!isFile(resolve(cwd, displayIndexFile))) return { ids: null, error: 'file not found' }
  try {
    const data = readIndex(displayIndexFile, { rootDir: cwd })
    const mods = Array.isArray(data.modules) ? data.modules : []
    const ids = new Set<string>()
    for (const module of mods) {
      if (!isRecord(module)) continue
      if (pyTruthy(module.module_id)) ids.add(pyStr(module.module_id))
    }
    if (ids.size === 0) return { ids: null, error: 'modules[] empty' }
    return { ids, error: '' }
  } catch (error) {
    return { ids: null, error: error instanceof Error ? error.message : String(error) }
  }
}

/** Derive `MOD-NNN` from a plan filename. */
function planFileModuleId(planFileName: string): string {
  const match = /^coding-plan-(?:mod|MOD)-?(\d+)\.md/.exec(planFileName)
  if (match === null) return ''
  const value = Number.parseInt(match[1] ?? '0', 10)
  return `MOD-${String(value).padStart(3, '0')}`
}

/** Expand simple `*` file globs inside a directory, returning names. */
function globNames(dirAbs: string, pattern: string): string[] {
  const regex = new RegExp(`^${pattern.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`)
  let names: string[]
  try {
    names = readdirSync(dirAbs)
  } catch (_error) {
    return []
  }
  return names.filter(name => regex.test(name)).sort()
}

/** Model-facing description of the advisory auto-resolver. */
export const description = 'Resolve advisory unresolved items with proposed defaults in one plan or a '
  + 'plan directory, writing resolution entries and reporting remaining blocking items.'

/** Operation parameters mirroring the original `auto_resolve.py` CLI flags. */
export const parameters = {
  planFile: {
    type: 'string',
    description: 'Single plan file path (mutually exclusive with planDir).',
  },
  planDir: {
    type: 'string',
    description: 'Plan directory to process (mutually exclusive with planFile).',
  },
  indexFile: {
    type: 'string',
    description: 'INDEX path for directory-mode completeness reconciliation (default derived from planDir).',
  },
  allowPartial: {
    type: 'boolean',
    description: 'Only warn when INDEX declares modules missing plan files (default exits 3).',
  },
  dryRun: {
    type: 'boolean',
    description: 'Preview resolutions without writing plan files.',
  },
  quiet: {
    type: 'boolean',
    description: 'Suppress stderr warnings about remaining blocking items.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Auto-resolve advisory items across the selected plan files.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed output, and summary payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  if (Boolean(args.planFile) === Boolean(args.planDir)) {
    return { exitCode: 2, output: 'usage: auto_resolve.py [-h] (--plan-file PLAN_FILE | --plan-dir PLAN_DIR)\nerror: one of the arguments --plan-file --plan-dir is required' }
  }
  const results: AutoResolveResult[] = []
  let indexIds: Set<string> | null = null
  let planIds = new Set<string>()

  if (args.planFile) {
    const abs = resolve(ctx.cwd, args.planFile)
    if (!existsSync(abs)) {
      const error = { error: `文件不存在: ${normalizePath(args.planFile)}` }
      return { exitCode: 1, output: JSON.stringify(error), data: error }
    }
    results.push(autoResolvePlan(normalizePath(args.planFile), abs, args.dryRun === true))
  } else {
    const planDirRaw = args.planDir ?? ''
    const planDirAbs = resolve(ctx.cwd, planDirRaw)
    const seen = new Map<string, { display: string; abs: string }>()
    for (const pattern of ['coding-plan-mod*.md', 'coding-plan-MOD*.md']) {
      for (const name of globNames(planDirAbs, pattern)) {
        const display = join(planDirRaw, name)
        seen.set(normalizePath(display).toLowerCase(), { display, abs: join(planDirAbs, name) })
      }
    }

    const parentDir = dirname(planDirRaw.replace(/[\\/]+$/, ''))
    const indexDisplay = args.indexFile
      ? args.indexFile
      : normalizePath(join(parentDir, 'coding-plan-index.md'))
    const indexResult = extractIndexModules(indexDisplay, ctx.cwd)
    indexIds = indexResult.ids
    planIds = new Set<string>()
    for (const entry of seen.values()) {
      const id = planFileModuleId(basename(entry.display))
      if (id) planIds.add(id)
    }
    const lines: string[] = []
    if (indexIds === null) {
      if (args.indexFile !== undefined && args.indexFile !== '') {
        const error = { error: `INDEX 不可读: ${indexDisplay} (${indexResult.error})` }
        return { exitCode: 1, output: JSON.stringify(error), data: error }
      }
      lines.push(`⚠ INDEX not found at ${indexDisplay} (${indexResult.error}); `
        + 'plan completeness check skipped（可传 --index-file 指定）')
    } else {
      const missing = [...indexIds].filter(id => !planIds.has(id)).sort()
      if (missing.length > 0) {
        lines.push(`⚠ INDEX declares ${indexIds.size} modules but only ${planIds.size} plan files found; `
          + `missing: ${missing.join(', ')} — re-run assemble for missing modules before resolve`)
        const completeness = {
          index_completeness: {
            index_module_count: indexIds.size,
            plan_file_count: planIds.size,
            missing_modules: missing,
          },
        }
        lines.push(JSON.stringify(completeness))
        if (args.allowPartial !== true) {
          return { exitCode: 3, output: lines.join('\n'), data: completeness }
        }
      }
    }

    const ordered = [...seen.values()].sort((left, right) => {
      const a = left.display
      const b = right.display
      return a < b ? -1 : a > b ? 1 : 0
    })
    for (const entry of ordered) {
      results.push(autoResolvePlan(normalizePath(entry.display), entry.abs, args.dryRun === true))
    }
    // Preserve directory-mode warning lines before the summary.
    if (lines.length > 0) {
      const summary = await finishSummary(results, args, indexIds, planIds, ctx)
      return { ...summary, output: `${lines.join('\n')}\n${summary.output}` }
    }
  }

  return finishSummary(results, args, indexIds, planIds, ctx)
}

/** Build the final summary JSON and remaining-blocking warnings. */
async function finishSummary(
  results: AutoResolveResult[],
  args: Args,
  indexIds: Set<string> | null,
  planIds: Set<string>,
  _ctx: ScriptContext,
): Promise<ScriptResult> {
  await Promise.resolve()
  const totalResolved = results.reduce((sum, item) => sum + (item.auto_resolved ?? 0), 0)
  const stillBlockingAll: string[] = []
  for (const item of results) {
    for (const bid of item.still_blocking ?? []) {
      stillBlockingAll.push(`${String(item.module_id)}.${pyStr(bid)}`)
    }
  }
  const summary: YamlRecord = {
    dry_run: args.dryRun === true,
    plans_processed: results.filter(item => item.status === 'ok').length,
    total_auto_resolved: totalResolved,
    still_blocking_count: stillBlockingAll.length,
    still_blocking: stillBlockingAll,
    details: results,
  }
  if (args.planDir && indexIds !== null) {
    summary.index_module_count = indexIds.size
    summary.plan_file_count = planIds.size
    summary.missing_modules = [...indexIds].filter(id => !planIds.has(id)).sort()
  }
  const lines = [JSON.stringify(summary, null, 2)]
  if (stillBlockingAll.length > 0 && args.quiet !== true) {
    lines.push(`\n⚠️  以下 ${stillBlockingAll.length} 个 blocking unresolved 留步骤 12 分流：`)
    lines.push('    （模块级 blocking 有 default → 自动 accept；blocking_for_TASK-* / 无 default → 人工拍板）')
    for (const bid of stillBlockingAll) lines.push(`  - ${bid}`)
  }
  return { exitCode: 0, output: lines.join('\n'), data: summary }
}
