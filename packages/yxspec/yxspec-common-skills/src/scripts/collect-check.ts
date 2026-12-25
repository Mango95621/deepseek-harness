/**
 * Check code-to-SRS worker results: watchdog, decision schema, fragment markers,
 * parameter files, and SRS boundary candidates.
 * @module @deepseek-ai/dsh-yxspec-common-skills/src/scripts/collect-check
 */

import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  checkDecisionFile,
  countOccurrences,
  dispatchGroupCheck,
  emitJson,
  errorMessage,
  isFile,
  isRecord,
  loadBoundaryRules,
  normalizePath,
  pyJsonDumps,
  pyLenOrZero,
  readCheckJsonFile,
  readFragmentBlocks,
  requireStringList,
} from './commit-helpers.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

const DECISION_FIELDS = ['group_id', 'status', 'fun_count', 'if_count', 'fragment_file'] as const
const PARAMS_FIELDS = [
  'group_id',
  'group_name',
  'spec_id',
  'fun_section',
  'if_section',
  'temp_id_prefix',
] as const

/** One boundary-classified SWR entry. */
interface BoundaryVerdict {
  id: string
  cat: string
  title: string
  mod: string
  class: string
}

/** Model-facing description of the code-to-SRS collect check. */
export const description = 'Check code-to-SRS worker results for one group: watchdog timeout, '
  + 'decision JSON schema, fragment markers, parameter fields, or SRS boundary classification.'

/** Operation parameters mirroring the original `collect_check.py` CLI flags. */
export const parameters = {
  check: {
    type: 'string',
    required: true,
    enum: ['watchdog', 'decision', 'fragment', 'params', 'boundary'],
    description: 'Check kind to run.',
  },
  groupId: {
    type: 'string',
    description: 'Worker group id (required for watchdog, decision, and fragment).',
  },
  spawnDir: {
    type: 'string',
    description: 'Spawn directory holding worker outputs.',
  },
  paramsFile: {
    type: 'string',
    description: 'Params JSON file for the params check.',
  },
  swrsFile: {
    type: 'string',
    description: 'SRS document or fragment for the boundary check.',
  },
  scope: {
    type: 'string',
    enum: ['business', 'business+platform', 'full'],
    description: 'Boundary scope (default business).',
  },
  outReport: {
    type: 'string',
    description: 'Boundary detail report output path.',
  },
  timeout: {
    type: 'integer',
    description: 'Watchdog timeout in seconds (default 1800).',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

// collect_check.py and collect_check_prd.py share the decision and params shells; payloads differ.
/* jscpd:ignore-start */
/** Validate a worker decision JSON file. */
function checkDecision(cwd: string, spawnDir: string, groupId: string): ScriptResult {
  return checkDecisionFile(cwd, spawnDir, groupId, DECISION_FIELDS, (decision, status) => ({
    ok: true,
    group_id: groupId,
    status,
    fun_count: Object.hasOwn(decision, 'fun_count') ? decision['fun_count'] : 0,
    if_count: Object.hasOwn(decision, 'if_count') ? decision['if_count'] : 0,
    tbd_count: pyLenOrZero(decision['tbd']),
  }))
}
/* jscpd:ignore-end */

/** Validate a worker fragment's FUN/IF markers and headings. */
function checkFragment(cwd: string, spawnDir: string, groupId: string): ScriptResult {
  const fragment = readFragmentBlocks(cwd, spawnDir, groupId, 'FUN', 'IF')
  if (fragment.exitCode !== 0) return emitJson(fragment.error, fragment.exitCode)
  const [funBlock, ifBlock] = fragment.blocks
  const funHeadings = countOccurrences(funBlock, '#### ')
  const ifHeadings = countOccurrences(ifBlock, '#### ')
  if (funHeadings === 0 && ifHeadings === 0) {
    return emitJson({ ok: false, error: 'fragment_empty', group_id: groupId }, 3)
  }
  return emitJson({
    ok: true,
    group_id: groupId,
    fun_headings: funHeadings,
    if_headings: ifHeadings,
    bytes: Buffer.byteLength(fragment.text, 'utf8'),
  }, 0)
}

/* jscpd:ignore-start */
/** Validate a worker params JSON file. */
function checkParams(cwd: string, paramsFile: string): ScriptResult {
  const loaded = readCheckJsonFile(
    resolve(cwd, paramsFile),
    normalizePath(paramsFile),
    'params_file_not_found',
    'params_invalid_json',
    4,
  )
  if (!loaded.ok) return emitJson(loaded.error, loaded.exitCode)
  const params = loaded.value
  if (!isRecord(params)) {
    return emitJson({
      ok: false,
      error: 'params_missing_fields',
      missing: [...PARAMS_FIELDS, 'processes(non-empty list)'],
    }, 4)
  }
  const missing: string[] = PARAMS_FIELDS.filter(field => !Object.hasOwn(params, field))
  const processes = params['processes']
  if (!Array.isArray(processes) || processes.length === 0) {
    missing.push('processes(non-empty list)')
    return emitJson({ ok: false, error: 'params_missing_fields', missing }, 4)
  }
  if (missing.length > 0) {
    return emitJson({ ok: false, error: 'params_missing_fields', missing }, 4)
  }
  const processList: readonly unknown[] = processes
  let modules = 0
  for (const process of processList) {
    if (!isRecord(process)) continue
    const rawModules = Object.hasOwn(process, 'modules') ? process['modules'] : []
    if (Array.isArray(rawModules)) modules += rawModules.length
  }
  return emitJson({
    ok: true,
    group_id: params['group_id'],
    processes: processList.length,
    modules,
  }, 0)
}
/* jscpd:ignore-end */

/** Classify SW-SRS entries into drop, to_tbd, merge_hint, and keep candidates. */
function checkBoundary(
  cwd: string,
  swrsFile: string,
  scope: string,
  outReport: string | undefined,
): ScriptResult {
  const resolvedSwrs = resolve(cwd, swrsFile)
  if (!isFile(resolvedSwrs)) {
    return emitJson({ ok: false, error: 'swrs_file_not_found', path: normalizePath(swrsFile) }, 5)
  }
  const rulesLoaded = loadBoundaryRules(cwd)
  if (!rulesLoaded.ok) return emitJson(rulesLoaded.error, rulesLoaded.exitCode)
  const rules = rulesLoaded.rules
  const scopes = rules['scopes']
  if (!isRecord(scopes)) throw new Error('boundary_rules missing scopes')
  if (!Object.hasOwn(scopes, scope)) {
    return emitJson({ ok: false, error: 'unknown_scope', scope }, 5)
  }
  const scopeEntry = scopes[scope]
  if (!isRecord(scopeEntry)) throw new Error(`boundary_rules scope ${scope} is not an object`)
  const active = new Set(requireStringList(scopeEntry, 'apply_classes'))

  const classes = rules['classes']
  if (!isRecord(classes)) throw new Error('boundary_rules missing classes')
  const classEntry = (name: string): Record<string, unknown> => {
    const entry = classes[name]
    if (!isRecord(entry)) throw new Error(`boundary_rules missing class ${name}`)
    return entry
  }
  const classA = classEntry('A_platform_mechanism')
  const modsA = new Set(requireStringList(classA, 'modules'))
  const patsA = requireStringList(classA, 'title_patterns')
  const patsE = requireStringList(classEntry('E_skeleton_stub'), 'title_patterns')
  const thresholdValue = classEntry('F_internal_iface_detail')['merge_threshold']
  if (typeof thresholdValue !== 'number') {
    throw new Error('boundary_rules merge_threshold is not a number')
  }
  const thresholdF = thresholdValue
  const keepWhitelist = new Set(requireStringList(rules, 'keep_whitelist'))
  const modSets: Array<[string, Set<string>]> = [
    ['B_internal_middleware', new Set(requireStringList(classEntry('B_internal_middleware'), 'modules'))],
    ['C_fs_log_facility', new Set(requireStringList(classEntry('C_fs_log_facility'), 'modules'))],
    ['D_test_debug', new Set(requireStringList(classEntry('D_test_debug'), 'modules'))],
  ]

  const text = readFileSync(resolvedSwrs, 'utf8')
  const verdicts: BoundaryVerdict[] = []
  const ifByMod = new Map<string, string[]>()
  const entryPattern = /^#### (\S+-SWR-(FUN|IF)-\d{4})：(.+)$/gm
  for (const match of text.matchAll(entryPattern)) {
    const id = match[1] ?? ''
    const cat = match[2] ?? ''
    const title = (match[3] ?? '').trim()
    const start = match.index + match[0].length
    const segment = text.slice(start, start + 4500).split('\n#### ')[0] ?? ''
    const trace = /- \*\*实现追溯\*\*: (.+)/.exec(segment)
    let mod = ''
    if (trace !== null) {
      const found = /MODULE_ID_[\p{L}\p{N}_]+/u.exec(trace[1] ?? '')
      if (found !== null) mod = found[0]
    }
    let classification = 'KEEP'
    if (active.has('A') && keepWhitelist.has(mod)) {
      classification = 'KEEP'
    } else if (active.has('A') && modsA.has(mod)) {
      classification = 'A_platform_mechanism/drop'
    } else if (active.has('A') && patsA.some(pattern => title.includes(pattern))) {
      classification = 'A_platform_mechanism/drop'
    } else {
      for (const [name, modules] of modSets) {
        if (active.has(name[0] ?? '') && modules.has(mod)) {
          classification = `${name}/drop`
          break
        }
      }
    }
    if (classification === 'KEEP' && active.has('E') && patsE.some(pattern => title.includes(pattern))) {
      classification = 'E_skeleton_stub/to_tbd'
    }
    if (cat === 'IF') {
      const key = mod.length > 0 ? mod : '(无模块)'
      const ids = ifByMod.get(key) ?? []
      ids.push(id)
      ifByMod.set(key, ids)
    }
    verdicts.push({ id, cat, title: title.slice(0, 48), mod, class: classification })
  }

  const mergeHints: Array<{ mod: string; if_count: number; ids: string[] }> = []
  if (active.has('F')) {
    for (const [mod, ids] of ifByMod) {
      if (ids.length > thresholdF && !keepWhitelist.has(mod)) {
        mergeHints.push({ mod, if_count: ids.length, ids })
      }
    }
  }

  const counts: Record<string, number> = {}
  for (const verdict of verdicts) {
    counts[verdict.class] = (counts[verdict.class] ?? 0) + 1
  }
  let drops = 0
  let toTbd = 0
  for (const [name, count] of Object.entries(counts)) {
    if (name.endsWith('/drop')) drops += count
    if (name.endsWith('/to_tbd')) toTbd += count
  }
  const keeps = counts['KEEP'] ?? 0
  const report = {
    scope,
    total: verdicts.length,
    counts,
    drop_total: drops,
    to_tbd_total: toTbd,
    keep_total: keeps,
    merge_hints: mergeHints,
    detail_drop_or_tbd: verdicts.filter(verdict => verdict.class !== 'KEEP'),
  }
  let reportPath: string | null = null
  if (outReport !== undefined && outReport.length > 0) {
    writeFileSync(resolve(cwd, outReport), pyJsonDumps(report, { indent: 1 }), 'utf8')
    reportPath = normalizePath(outReport)
  }
  return emitJson({
    ok: true,
    scope,
    total: verdicts.length,
    drop_total: drops,
    to_tbd_total: toTbd,
    keep_total: keeps,
    merge_hint_mods: mergeHints.length,
    report: reportPath,
  }, 0)
}

/* jscpd:ignore-start */
/**
 * Run one collect check selected by `--check`.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, single-line JSON output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  try {
    if (args.check === 'params') {
      if (!args.paramsFile) return emitJson({ ok: false, error: '--params-file required' }, 2)
      return checkParams(ctx.cwd, args.paramsFile)
    }
    if (args.check === 'boundary') {
      if (!args.swrsFile) return emitJson({ ok: false, error: '--swrs-file required' }, 2)
      return checkBoundary(ctx.cwd, args.swrsFile, args.scope ?? 'business', args.outReport)
    }
    return dispatchGroupCheck(
      ctx.cwd,
      args.check,
      args.groupId,
      args.spawnDir,
      args.timeout,
      checkDecision,
      checkFragment,
    )
  } catch (error) {
    return emitJson({ ok: false, error: errorMessage(error) }, 1)
  }
}
/* jscpd:ignore-end */
