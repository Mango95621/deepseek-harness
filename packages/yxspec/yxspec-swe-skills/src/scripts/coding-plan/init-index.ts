/**
 * Create a coding-plan INDEX on first run (planned rows for confirmed modules,
 * blocked placeholder rows for blocked modules) or mark blocked rows through
 * INDEX status updates when the INDEX already exists.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/coding-plan/init-index
 */

import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { currentBatch } from '../../core/coding-batch.ts'
import { initIndex, isFile, pyTruthy, writeIndexRow } from '../../core/plan-io.ts'
import { readModuleList } from './parse-confirmed-modules.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Module metadata extracted from `.arch_modules.json`. */
interface ModuleMeta {
  module_name: unknown
  module_type: unknown
  module_action: unknown
  arch_anchor_line: unknown
}

/** One blocked placeholder item recorded by step 4. */
interface BlockedItem {
  module_id: unknown
  reason: unknown
}

/** Derive the three-digit plan-file suffix from a module id. */
function nnn(moduleId: string): string {
  const digits = [...moduleId].filter(character => /\d/.test(character)).join('')
  return digits ? digits.padStart(3, '0') : moduleId
}

/** Load module metadata keyed by module id. */
function loadModuleMeta(archModulesPath: string): Map<string, ModuleMeta> {
  const data: unknown = JSON.parse(readFileSync(archModulesPath, 'utf8'))
  const meta = new Map<string, ModuleMeta>()
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return meta
  const modules = (data as Record<string, unknown>).modules
  if (!Array.isArray(modules)) return meta
  for (const raw of modules) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue
    const entry = raw as Record<string, unknown>
    const moduleId = entry.module_id
    if (moduleId === undefined) continue
    meta.set(String(moduleId), {
      module_name: Object.hasOwn(entry, 'module_name') ? entry.module_name : '',
      module_type: Object.hasOwn(entry, 'module_type') ? entry.module_type : 'mixed',
      module_action: Object.hasOwn(entry, 'module_action') ? entry.module_action : 'new',
      arch_anchor_line: Object.hasOwn(entry, 'arch_anchor_line') ? entry.arch_anchor_line : '',
    })
  }
  return meta
}

/** Load blocked placeholder entries, degrading malformed JSON to an empty list. */
function loadBlocked(spawnDir: string): BlockedItem[] {
  const file = join(spawnDir, 'step4_blocked.json')
  if (!isFile(file)) return []
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
    return Array.isArray(parsed) ? parsed.filter((item): item is BlockedItem =>
      typeof item === 'object' && item !== null && !Array.isArray(item)) : []
  } catch (_error) {
    // Malformed blocked lists are treated as empty, matching the original loader.
    return []
  }
}

/** Resolve the current-batch INDEX, then canonical and legacy fallbacks. */
function resolveIndexFile(root: string): string {
  const batch = currentBatch(root)
  if (batch) {
    const candidate = join(root, 'project', 'tasks', `coding-${batch}`, 'coding-plan-index.md')
    if (existsSync(candidate)) return candidate
  }
  const canonical = join(root, 'project', 'tasks', 'coding-plan', 'coding-plan-index.md')
  if (existsSync(canonical)) return canonical
  const legacy = join(root, 'project', 'tasks', 'coding-plan', 'coding-plan-INDEX.md')
  if (existsSync(legacy)) return legacy
  return canonical
}

/** Model-facing description of the INDEX initializer. */
export const description = 'Initialize coding-plan-index.md with planned rows for confirmed modules and '
  + 'blocked placeholder rows, or mark blocked rows in an existing INDEX.'

/** Operation parameters mirroring the original `init_index.py` CLI flags. */
export const parameters = {
  indexFile: {
    type: 'string',
    required: true,
    description: 'Coding-plan INDEX markdown path.',
  },
  archModules: {
    type: 'string',
    required: true,
    description: 'Path to .arch_modules.json.',
  },
  spawnDir: {
    type: 'string',
    required: true,
    description: 'Path to the .spawn directory.',
  },
  modules: {
    type: 'string',
    description: 'Space-separated module id list (mutually exclusive with modulesFile).',
  },
  modulesFile: {
    type: 'string',
    description: 'File with one module id per line (mutually exclusive with modules).',
  },
  specId: {
    type: 'string',
    required: true,
    description: 'Specification id recorded in the INDEX header.',
  },
  archFile: {
    type: 'string',
    required: true,
    description: 'SW-ARCH markdown path.',
  },
  srsFile: {
    type: 'string',
    required: true,
    description: 'SW-SRS markdown path.',
  },
  projectPath: {
    type: 'string',
    required: true,
    description: 'Project source root recorded in the INDEX.',
  },
  batchDir: {
    type: 'string',
    description: 'Plan directory used to build plan_file values (default project/tasks/coding-plan).',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Initialize or update the coding-plan INDEX.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed lines, and summary payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  if (Boolean(args.modules) === Boolean(args.modulesFile)) {
    return { exitCode: 2, output: 'usage: init_index.py [-h] --index-file INDEX_FILE ... (--modules MODULES | --modules-file MODULES_FILE)\nerror: one of the arguments --modules --modules-file is required' }
  }
  const options = { rootDir: ctx.cwd }
  const indexAbs = resolve(ctx.cwd, args.indexFile)
  const archModulesAbs = resolve(ctx.cwd, args.archModules)
  const spawnAbs = resolve(ctx.cwd, args.spawnDir)

  let confirmed: string[]
  try {
    confirmed = readModuleList(args.modules, args.modulesFile, ctx.cwd)
  } catch (error) {
    return {
      exitCode: 1,
      output: `confirmed 模块清单读取失败: ${error instanceof Error ? error.message : String(error)}`,
    }
  }

  let meta: Map<string, ModuleMeta>
  let blockedItems: BlockedItem[]
  try {
    meta = loadModuleMeta(archModulesAbs)
    blockedItems = loadBlocked(spawnAbs)
  } catch (error) {
    return {
      exitCode: 1,
      output: `arch_modules 读取失败: ${error instanceof Error ? error.message : String(error)}`,
    }
  }

  const lines: string[] = []
  if (isFile(indexAbs)) {
    lines.push(`[skip] INDEX 已存在: ${args.indexFile}，跳过 init-index/write-index-row`)
    const targetIndex = resolveIndexFile(ctx.cwd)
    for (const item of blockedItems) {
      const mid = pyTruthy(item.module_id) ? String(item.module_id) : ''
      const reason = pyTruthy(item.reason) ? String(item.reason) : ''
      if (!mid) continue
      try {
        writeIndexRow(targetIndex, mid, { status: 'blocked', notes: reason })
      } catch (_error) {
        // Blocked placeholder failures are best-effort, matching the original no-check call.
      }
    }
    return { exitCode: 0, output: lines.join('\n'), data: { index_file: args.indexFile, init: 'skipped' } }
  }

  try {
    initIndex(indexAbs, args.specId, args.archFile, args.srsFile, null, args.projectPath, [], options)
  } catch (error) {
    return {
      exitCode: 1,
      output: `[error] init-index 失败: ${error instanceof Error ? error.message : String(error)}`,
    }
  }

  try {
    for (const mid of confirmed) {
      const mt = meta.get(mid)
      const moduleName = mt === undefined ? mid : mt.module_name
      const moduleType = mt === undefined ? 'mixed' : mt.module_type
      const action = mt === undefined ? 'new' : mt.module_action
      const lineValue = mt === undefined ? '' : mt.arch_anchor_line
      const lineText = pyTruthy(lineValue) ? String(lineValue) : ''
      const archAnchor = lineText
        ? `sw-arch-${args.specId}.md L${lineText} ${mid}`
        : `sw-arch-${args.specId}.md ${mid}`
      const planPrefix = args.batchDir ? args.batchDir.replace(/\/+$/, '') : 'project/tasks/coding-plan'
      const planFile = `${planPrefix}/coding-plan-mod-${nnn(mid)}.md`
      writeIndexRow(args.indexFile, mid, {
        module_name: moduleName,
        type: moduleType,
        baseline_action_arch: action,
        baseline_action_actual: action,
        arch_anchor: archAnchor,
        plan_file: planFile,
        status: 'planned',
      }, options)
    }
  } catch (error) {
    return {
      exitCode: 1,
      output: `[error] planned 行写入失败: ${error instanceof Error ? error.message : String(error)}`,
    }
  }

  for (const item of blockedItems) {
    const mid = pyTruthy(item.module_id) ? String(item.module_id) : ''
    const reason = pyTruthy(item.reason) ? String(item.reason) : ''
    if (!mid) continue
    try {
      writeIndexRow(args.indexFile, mid, { status: 'blocked', notes: reason }, options)
    } catch (_error) {
      // Blocked placeholder rows are best-effort, matching the original no-check call.
    }
  }

  const summary = {
    index_file: args.indexFile,
    init: 'created',
    planned_rows: confirmed.length,
    blocked_rows: blockedItems.length,
  }
  lines.push(JSON.stringify(summary, null, 2))
  return { exitCode: 0, output: lines.join('\n'), data: summary }
}
