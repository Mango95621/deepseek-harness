/**
 * Resolution dialog data preparation and decision application: scan pending
 * unresolved items across INDEX plan files and apply a decision with INDEX
 * sync, msgbus auto-fix, done_check injection, and a transition-style commit.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/coding-plan/resolution-dialog
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  downgradeUnresolved,
  injectDoneCheckForResolution,
  isRecord,
  loadPlan,
  parseYamlSubset,
  pyRepr,
  pyStr,
  pyTruthy,
  readIndex,
  readResolution,
  updateMsgbusEntry,
  writeResolution,
  writeIndexRow,
  yamlDump,
  isFile,
} from '../../core/plan-io.ts'
import type { ResolutionSyncOptions, YamlRecord } from '../../core/plan-io.ts'
import { resolveIndexFile } from '../../core/pipeline-state.ts'
import { commitViaSubmoduleAware, normalizeRepoPaths } from '../../core/transition.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** SRS line-number pattern accepted in source anchors and `srs_anchor`. */
const SRS_LINE_RE = /SW-SRS[^:]*\.md:L(\d+)/i
/** Fenced YAML block pattern used for plan frontmatter reads. */
const PLAN_YAML_RE = /```yaml\s*\n([\s\S]*?)\n```/
/** Lazy-resolution phrase pattern (M-X15 warning). */
const LAZY_RESOLUTION_RE = /(?:coding-do|编码阶段|do\s*阶段|coding do)[^\n]{0,40}(?:查找|确认|提取|落地|搜索)/
/** SRS line window treated as the same source. */
export const FAN_OUT_WINDOW = 5

/** One related module hint attached to a pending item. */
export interface RelatedModule {
  module_id: unknown
  module_name: unknown
  srs_line: number
  matched_swr: unknown
}

/** One pending unresolved item returned by {@link scanPending}. */
export interface PendingItem {
  module_id: unknown
  plan_file: string
  u_id: unknown
  severity: unknown
  topic: unknown
  why: unknown
  source_anchors: unknown
  proposed_default: unknown
  related_modules: RelatedModule[]
  followup_arch_update: unknown
}

/** Per-plan SWR line index used for fan-out hints. */
interface PlanSwrIndexEntry {
  plan_file: string
  module_id: unknown
  module_name: unknown
  swr_lines: Array<[number, unknown]>
}

/** Options for {@link applyDecision}. */
export interface ApplyDecisionOptions {
  planFile: string
  uId: string
  decisionType: string
  decisionText?: string
  action?: string
  followup?: string
  followupArchUpdate?: boolean
  affectedTasks?: string[] | null
  decidedBy?: string
  moduleId?: string
  planDir?: string
  indexFile?: string
  skipCommit?: boolean
  cwd?: string
}

/** Result of the CLI-equivalent apply-decision command. */
export interface ApplyDecisionCommandResult {
  exitCode: number
  result: Record<string, unknown>
  output: string
}

/** Error message text. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Render an exception like Python `repr`. */
function pyReprError(error: unknown): string {
  if (error instanceof Error) return `${error.name}(${pyRepr(error.message)})`
  return pyRepr(error)
}

/** Python `Path.stem` for a basename. */
function pyStem(name: string): string {
  if (name === '' || name === '..') return name
  const dot = name.lastIndexOf('.')
  if (dot <= 0) return name
  return name.slice(0, dot)
}

/** Read a record field, returning the fallback only when the key is absent. */
function field(record: YamlRecord, key: string, fallback: unknown): unknown {
  return Object.hasOwn(record, key) ? record[key] : fallback
}

/** Load plan data, swallowing load errors as null. */
function safeLoadPlan(planFile: string, cwd: string): YamlRecord | null {
  try {
    return loadPlan(planFile, { rootDir: cwd }).data
  } catch (_error) {
    // Unreadable or malformed plans behave as absent in scan/apply.
    return null
  }
}

/**
 * Read resolution_pending.json items, returning a failure result when unreadable.
 * @param pendingFile - pending JSON path relative to cwd or absolute.
 * @param cwd - workspace root.
 * @param displayPath - path text used in error messages.
 * @returns item list or failure exit code and output.
 */
export function readPendingFile(
  pendingFile: string,
  cwd: string,
  displayPath: string,
): { ok: true; items: unknown[] } | { ok: false; exitCode: number; output: string } {
  const pendingPath = resolve(cwd, pendingFile)
  if (!isFile(pendingPath)) {
    return { ok: false, exitCode: 1, output: `[error] pending 文件不存在: ${displayPath}` }
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(pendingPath, 'utf8'))
    return { ok: true, items: Array.isArray(parsed) ? parsed : [] }
  } catch (error) {
    return {
      ok: false,
      exitCode: 1,
      output: `[error] pending JSON 解析失败: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

/** Extract the first SRS line number from an anchor string. */
function extractSrsLine(text: unknown): number | null {
  if (typeof text !== 'string') return null
  const match = SRS_LINE_RE.exec(text)
  if (match === null) return null
  const value = Number.parseInt(match[1] ?? '0', 10)
  return value
}

/** Build the canonical/legacy plan path for a module without checking existence. */
function planPathFor(planDir: string, moduleId: unknown, cwd: string): string {
  const text = String(moduleId)
  const base = planDir
  const canonical = join(base, `coding-plan-${text.toLowerCase()}.md`)
  if (existsSync(resolve(cwd, canonical))) return canonical
  const legacy = join(base, `coding-plan-${text}.md`)
  if (existsSync(resolve(cwd, legacy))) return legacy
  return canonical
}

/** Update an existing resolution entry's `followup_arch_update` flag in fenced YAML. */
function upsertResolutionFollowup(planFileAbs: string, uId: string): boolean {
  let content: string
  try {
    content = readFileSync(planFileAbs, 'utf8')
  } catch (_error) {
    return false
  }
  const match = PLAN_YAML_RE.exec(content)
  if (match === null) return false
  let data: YamlRecord
  try {
    const parsed = parseYamlSubset(match[1] ?? '')
    if (!isRecord(parsed)) return false
    data = parsed
  } catch (_error) {
    return false
  }
  const rawResolutions = field(data, 'resolution', [])
  const resolutions = Array.isArray(rawResolutions) ? rawResolutions : []
  let updated = false
  for (const raw of resolutions) {
    if (!isRecord(raw)) continue
    if (raw.id !== uId) continue
    if (!pyTruthy(raw.followup_arch_update)) {
      raw.followup_arch_update = true
      updated = true
    }
    break
  }
  if (!updated) return false
  const newYaml = yamlDump(data).replace(/\s+$/, '')
  const newContent = content.replace(PLAN_YAML_RE, () => `\`\`\`yaml\n${newYaml}\n\`\`\``)
  try {
    writeFileSync(planFileAbs, newContent, 'utf8')
  } catch (_error) {
    return false
  }
  return true
}

/** Collect existing plan files declared by the INDEX modules. */
function collectPlanFiles(indexFile: string, cwd: string): Array<{ display: string; abs: string }> {
  let data: YamlRecord
  try {
    data = readIndex(indexFile, { rootDir: cwd })
  } catch (_error) {
    return []
  }
  const modules = Array.isArray(data.modules) ? data.modules : []
  const files: Array<{ display: string; abs: string }> = []
  const seen = new Set<string>()
  for (const raw of modules) {
    if (!isRecord(raw)) continue
    const pfRaw = raw.plan_file
    if (!pyTruthy(pfRaw)) continue
    const display = typeof pfRaw === 'string' ? pfRaw : String(pfRaw)
    if (seen.has(display)) continue
    const abs = resolve(cwd, display)
    if (existsSync(abs)) {
      files.push({ display, abs })
      seen.add(display)
    }
  }
  files.sort((left, right) => {
    const a = left.display
    const b = right.display
    return a < b ? -1 : a > b ? 1 : 0
  })
  return files
}

/** Build the per-plan SWR SRS-line index for fan-out hints. */
function buildPlanSwrIndex(indexFile: string, cwd: string): PlanSwrIndexEntry[] {
  const index: PlanSwrIndexEntry[] = []
  for (const plan of collectPlanFiles(indexFile, cwd)) {
    let text: string
    try {
      text = readFileSync(plan.abs, 'utf8')
    } catch (_error) {
      continue
    }
    const match = PLAN_YAML_RE.exec(text)
    if (match === null) continue
    let data: YamlRecord
    try {
      const parsed = parseYamlSubset(match[1] ?? '')
      if (!isRecord(parsed)) continue
      data = parsed
    } catch (_error) {
      continue
    }
    const swrs = field(data, 'swrs', [])
    const swrLines: Array<[number, unknown]> = []
    if (Array.isArray(swrs)) {
      for (const raw of swrs) {
        if (!isRecord(raw)) continue
        const line = extractSrsLine(field(raw, 'srs_anchor', ''))
        if (line !== null) swrLines.push([line, field(raw, 'id', '')])
      }
    }
    index.push({
      plan_file: plan.display,
      module_id: field(data, 'module_id', ''),
      module_name: field(data, 'module_name', ''),
      swr_lines: swrLines,
    })
  }
  return index
}

/** Find related modules within the SRS line window of the first anchor. */
function findRelatedModules(
  sourceAnchors: unknown,
  currentPlanFile: string,
  planSwrIndex: readonly PlanSwrIndexEntry[],
): RelatedModule[] {
  const anchors = Array.isArray(sourceAnchors)
    ? sourceAnchors
    : (typeof sourceAnchors === 'string' ? [...sourceAnchors] : [])
  if (anchors.length === 0 || planSwrIndex.length === 0) return []
  let targetLine: number | null = null
  for (const anchor of anchors) {
    targetLine = extractSrsLine(anchor)
    if (targetLine !== null) break
  }
  if (targetLine === null) return []
  const related: RelatedModule[] = []
  for (const plan of planSwrIndex) {
    if (plan.plan_file === currentPlanFile) continue
    let hit: [number, unknown] | null = null
    let bestDist = FAN_OUT_WINDOW + 1
    for (const [line, swrId] of plan.swr_lines) {
      const dist = Math.abs(line - targetLine)
      if (dist <= FAN_OUT_WINDOW && dist < bestDist) {
        bestDist = dist
        hit = [line, swrId]
      }
    }
    if (hit !== null) {
      related.push({
        module_id: plan.module_id,
        module_name: plan.module_name,
        srs_line: hit[0],
        matched_swr: hit[1],
      })
    }
  }
  related.sort((left, right) => {
    const a = String(left.module_id)
    const b = String(right.module_id)
    return a < b ? -1 : a > b ? 1 : 0
  })
  return related.slice(0, 5)
}

/**
 * Scan INDEX plan files for pending unresolved items matching the severity filter.
 * @param indexFile - coding-plan INDEX path.
 * @param severityFilter - `blocking` (prefix match) or `all`.
 * @param cwd - workspace root.
 * @returns pending items ordered by severity then plan filename.
 */
export function scanPending(indexFile: string, severityFilter: string, cwd: string): PendingItem[] {
  const planSwrIndex = buildPlanSwrIndex(indexFile, cwd)
  const items: PendingItem[] = []
  for (const plan of collectPlanFiles(indexFile, cwd)) {
    let res: YamlRecord
    try {
      res = readResolution(plan.display, { rootDir: cwd })
    } catch (_error) {
      continue
    }
    const planData = safeLoadPlan(plan.display, cwd)
    const stem = pyStem(basename(plan.display))
    let moduleId: unknown
    const dataModuleId = planData === null ? undefined : planData.module_id
    if (pyTruthy(dataModuleId)) moduleId = dataModuleId
    else {
      moduleId = stem.startsWith('coding-plan-') ? stem.slice('coding-plan-'.length) : stem
    }
    const pendingRaw = field(res, 'unresolved_pending', [])
    const pending = Array.isArray(pendingRaw) ? pendingRaw : []
    for (const raw of pending) {
      if (!isRecord(raw)) continue
      const sev = field(raw, 'severity', '')
      const status = field(raw, 'status', '') || ''
      if (status === 'resolved') continue
      const sevText = typeof sev === 'string' ? sev : String(sev)
      if (severityFilter === 'blocking' && !sevText.startsWith('blocking')) continue
      const sourceAnchors = field(raw, 'source_anchors', [])
      const related = findRelatedModules(sourceAnchors, plan.display, planSwrIndex)
      items.push({
        module_id: moduleId,
        plan_file: plan.display,
        u_id: field(raw, 'id', 'U-?'),
        severity: sev,
        topic: field(raw, 'topic', ''),
        why: field(raw, 'why', ''),
        source_anchors: sourceAnchors,
        proposed_default: field(raw, 'proposed_default', ''),
        related_modules: related,
        followup_arch_update: field(raw, 'followup_arch_update', false),
      })
    }
  }
  items.sort((left, right) => {
    const leftRank = left.severity === 'blocking' ? 0 : 1
    const rightRank = right.severity === 'blocking' ? 0 : 1
    if (leftRank !== rightRank) return leftRank - rightRank
    return left.plan_file < right.plan_file ? -1 : left.plan_file > right.plan_file ? 1 : 0
  })
  return items
}

/** Emulate a `transition.py --to planned --no-time-stamp --commit-*` invocation. */
function runTransitionCommit(
  module: string,
  commitFiles: string,
  prefixMsg: string,
  cwd: string,
): { rc: number; stdout: string; stderr: string } {
  const indexFile = resolveIndexFile(cwd)
  const output: Record<string, unknown> = { module, to: 'planned', timestamp: null }
  try {
    writeIndexRow(indexFile, module, { status: 'planned' }, { rootDir: cwd })
    output.index_write = 'ok'
  } catch (error) {
    output.index_write = 'fail'
    output.index_error = errorMessage(error)
    output.status = 'fail'
    return { rc: 1, stdout: JSON.stringify(output, null, 2), stderr: '' }
  }
  const rawFiles = commitFiles.split(',').map(item => item.trim()).filter(item => item.length > 0)
  const { resolved: files, missing } = normalizeRepoPaths(rawFiles, cwd)
  if (missing.length > 0) {
    output.commit_warnings = [{ type: 'path_unresolved', files: missing }]
  }
  const commitResult = commitViaSubmoduleAware(files, 'Doc', prefixMsg, { cwd })
  output.commit = commitResult
  const commitStatus = commitResult.status
  const commitFailed = commitStatus === 'failed' || commitStatus === 'blocked' || commitStatus === 'partial'
  output.status = commitFailed ? 'partial' : 'ok'
  return { rc: 0, stdout: JSON.stringify(output, null, 2), stderr: '' }
}

/** Extract publisher and subscriber records from conflict metadata. */
function conflictParties(metadata: YamlRecord): { pubs: YamlRecord[]; subs: YamlRecord[] } {
  const rawPubs = field(metadata, 'publishers', [])
  const rawSubs = field(metadata, 'subscribers', [])
  return {
    pubs: Array.isArray(rawPubs) ? rawPubs.filter(isRecord) : [],
    subs: Array.isArray(rawSubs) ? rawSubs.filter(isRecord) : [],
  }
}

/** Apply one msgbus entry update to each listed module's plan file. */
function applyMsgbusUpdates(
  parties: readonly YamlRecord[],
  fieldName: string,
  mid: string,
  sid: string,
  updates: YamlRecord,
  planDir: string,
  cwd: string,
): { totalFixed: number; updatedPlans: string[] } {
  let totalFixed = 0
  const updatedPlans: string[] = []
  for (const party of parties) {
    const planPath = planPathFor(planDir, field(party, 'module_id', ''), cwd)
    if (!existsSync(resolve(cwd, planPath))) continue
    const ret = updateMsgbusEntry(planPath, fieldName, mid, sid, updates, { rootDir: cwd })
    if (ret.matched) {
      totalFixed += ret.matched
      updatedPlans.push(planPath)
    }
  }
  return { totalFixed, updatedPlans }
}

/** Auto-unify msgbus subscriber literals to the publisher side when possible. */
function tryAutoFixMsgbusConflict(
  metadata: unknown,
  planDir: string,
  cwd: string,
): Record<string, unknown> {
  if (!isRecord(metadata)) return { fixed: 0, reason: 'no metadata' }
  const conflictType = field(metadata, 'type', null)
  if (conflictType === 'sid_lparam_mismatch') {
    const { pubs, subs } = conflictParties(metadata)
    if (pubs.length === 0) return { fixed: 0, reason: 'publisher empty in metadata' }
    const pubSchemaRaw = field(pubs[0] ?? {}, 'schema', '')
    if (!pyTruthy(pubSchemaRaw)) return { fixed: 0, reason: 'publisher schema empty' }
    const pubSchema = typeof pubSchemaRaw === 'string' ? pubSchemaRaw : String(pubSchemaRaw)
    const updateKey = pubSchema.startsWith('ref:') ? 'lparam_schema_ref' : 'lparam_schema'
    const updateVal = pubSchema.startsWith('ref:') ? pubSchema.slice(4) : pubSchema
    const mid = String(field(metadata, 'mid', '') ?? '')
    const sid = String(field(metadata, 'sid', '') ?? '')
    const updates = { [updateKey]: updateVal }
    const pubResult = applyMsgbusUpdates(pubs, 'msg_publishes', mid, sid, updates, planDir, cwd)
    const subResult = applyMsgbusUpdates(subs, 'msg_subscribes', mid, sid, updates, planDir, cwd)
    return {
      fixed: pubResult.totalFixed + subResult.totalFixed,
      rule: `unified-to-publisher: ${updateKey}=${updateVal}`,
      updated_plans: [...pubResult.updatedPlans, ...subResult.updatedPlans],
    }
  }
  if (conflictType === 'dsc_share_data_mismatch') {
    const { pubs, subs } = conflictParties(metadata)
    if (pubs.length === 0) return { fixed: 0, reason: 'publisher empty in metadata' }
    const pubData = field(pubs[0] ?? {}, 'share_data', '')
    if (!pyTruthy(pubData)) return { fixed: 0, reason: 'publisher share_data empty' }
    const target = String(field(metadata, 'target_module', '') ?? '')
    const pubResult = applyMsgbusUpdates(
      pubs, 'dsc_publishes', '', target, { share_data: pubData }, planDir, cwd,
    )
    const subResult = applyMsgbusUpdates(
      subs, 'dsc_subscribes', '', target, { share_data_schema: pubData }, planDir, cwd,
    )
    return {
      fixed: pubResult.totalFixed + subResult.totalFixed,
      rule: `unified-to-publisher: share_data=${String(pubData)}`,
      updated_plans: [...pubResult.updatedPlans, ...subResult.updatedPlans],
    }
  }
  return { fixed: 0, reason: `conflict type ${pyRepr(conflictType)} requires manual plan edit` }
}

/**
 * Apply one decision to a plan unresolved item.
 * @param options - decision parameters and workspace root.
 * @returns result mapping printed as JSON by the CLI.
 */
export async function applyDecision(options: ApplyDecisionOptions): Promise<Record<string, unknown>> {
  const cwd = options.cwd ?? '.'
  const planFile = options.planFile
  const uId = options.uId
  const decisionType = options.decisionType
  const decisionText = options.decisionText ?? ''
  const action = options.action ?? ''
  const followup = options.followup ?? ''
  let followupArchUpdate = options.followupArchUpdate === true
  const affectedTasks = options.affectedTasks ?? null
  const decidedBy = options.decidedBy ?? 'user'
  const moduleId = options.moduleId ?? ''
  const planDir = options.planDir ?? ''
  const indexFile = options.indexFile ?? ''
  const skipCommit = options.skipCommit === true
  const planFileAbs = resolve(cwd, planFile)

  const output: Record<string, unknown> = { u_id: uId, plan_file: planFile }
  const fullData = safeLoadPlan(planFile, cwd)
  let unresolvedData: YamlRecord | null = null
  if (fullData !== null) {
    const unresolved = Array.isArray(fullData.unresolved) ? fullData.unresolved : []
    for (const raw of unresolved) {
      if (isRecord(raw) && raw.id === uId) {
        unresolvedData = raw
        break
      }
    }
  }
  if (!followupArchUpdate && unresolvedData !== null && pyTruthy(unresolvedData.followup_arch_update)) {
    followupArchUpdate = true
  }

  const syncIndex = Boolean(indexFile) && Boolean(moduleId)
  const syncOptions: ResolutionSyncOptions = {
    rootDir: cwd,
    syncIndex,
    indexFile: indexFile ? indexFile : null,
    moduleId: moduleId ? moduleId : null,
  }

  let skipResolutionWrite = false
  if (decisionType === 'accept_default' || decisionType === 'custom') {
    const existingRaw = fullData === null ? [] : field(fullData, 'resolution', [])
    const existing = Array.isArray(existingRaw) ? existingRaw : []
    for (const raw of existing) {
      if (!isRecord(raw)) continue
      if (raw.id !== uId) continue
      if (followupArchUpdate && !pyTruthy(raw.followup_arch_update)) {
        if (upsertResolutionFollowup(planFileAbs, uId)) {
          output.action = 'updated_resolution_followup'
          skipResolutionWrite = true
          break
        }
        output.action = 'upsert_failed'
        return output
      }
      output.action = 'skipped_resolution_exists'
      return output
    }
  }

  if (!skipResolutionWrite) {
    let decText = ''
    if (decisionType === 'accept_default') {
      const proposed = unresolvedData === null ? '' : field(unresolvedData, 'proposed_default', '')
      decText = pyTruthy(proposed) ? String(proposed) : decisionText
    } else if (decisionType === 'custom') {
      decText = decisionText
    }
    if (decText && LAZY_RESOLUTION_RE.test(decText)) {
      output.lazy_resolution_warning = {
        u_id: uId,
        message: "decision 命中懒决议模式（M-X15：禁止'do 阶段查找/确认'类推迟）",
        decision_snippet: decText.slice(0, 120),
        hint: '建议回 plan 当场 grep 出具体签名/类型写进 upstream_apis；例外：依赖同轮产出的确认可推迟但须指向具体模块+字段',
      }
    }
    if (decisionType === 'accept_default') {
      const proposed = unresolvedData === null ? '' : field(unresolvedData, 'proposed_default', '')
      const resolutionDict: YamlRecord = {
        decision: pyTruthy(proposed) ? proposed : decisionText,
        decided_by: decidedBy,
        action,
        followup,
        followup_arch_update: followupArchUpdate,
      }
      writeResolution(planFile, uId, resolutionDict, syncOptions)
      output.action = 'wrote_resolution_accept_default'
    } else if (decisionType === 'custom') {
      const resolutionDict: YamlRecord = {
        decision: decisionText,
        decided_by: decidedBy,
        action,
        followup,
        followup_arch_update: followupArchUpdate,
      }
      writeResolution(planFile, uId, resolutionDict, syncOptions)
      output.action = 'wrote_resolution_custom'
    } else if (decisionType === 'skip') {
      output.action = 'skipped'
      return output
    } else if (decisionType === 'downgrade') {
      const newSeverity = affectedTasks && affectedTasks.length > 0
        ? `blocking_for_TASK-${affectedTasks[0] ?? ''}`
        : 'blocking_for_TASK-UNKNOWN'
      downgradeUnresolved(planFile, uId, newSeverity, affectedTasks ?? [], syncOptions)
      output.action = 'downgraded'
      output.new_severity = newSeverity
    } else {
      throw new Error(`Unknown decision_type: ${decisionType}`)
    }
  }

  if (!skipResolutionWrite
    && (decisionType === 'accept_default' || decisionType === 'custom')
    && unresolvedData !== null) {
    const meta = unresolvedData.msgbus_conflict_metadata
    if (pyTruthy(meta)) {
      const resolvedPlanDir = planDir || dirname(planFile)
      output.msgbus_auto_fix = tryAutoFixMsgbusConflict(meta, resolvedPlanDir, cwd)
    }
  }

  if (!skipResolutionWrite && (decisionType === 'accept_default' || decisionType === 'custom')) {
    let injectText: unknown
    if (decisionType === 'accept_default') {
      injectText = unresolvedData === null ? '' : field(unresolvedData, 'proposed_default', '')
    } else {
      const proposed = unresolvedData === null ? '' : field(unresolvedData, 'proposed_default', '')
      injectText = decisionText || proposed
    }
    if (pyTruthy(injectText)) {
      try {
        const injectRet = injectDoneCheckForResolution(
          planFile,
          uId,
          typeof injectText === 'string' ? injectText : String(injectText),
          { rootDir: cwd },
        )
        output.auto_inject_done_check = injectRet
      } catch (error) {
        output.auto_inject_done_check = {
          injected: 0,
          targets: [],
          attempted_targets: [],
          skipped_reason: `error: ${pyReprError(error)}`,
        }
      }
    } else {
      output.auto_inject_done_check = {
        injected: 0,
        targets: [],
        attempted_targets: [],
        skipped_reason: 'decision_text_and_proposed_default_both_empty',
      }
    }
  }

  const commitMsgSummary = (decisionText || 'proposed_default').slice(0, 40)
  const prefixMsg = (decisionType === 'accept_default' || decisionType === 'custom')
    ? `决议 ${moduleId} ${uId}（${commitMsgSummary}）`
    : `降级 ${moduleId} ${uId} severity`
  let commitFiles = planFile
  const autoFix = output.msgbus_auto_fix
  const extraPlans = isRecord(autoFix) && Array.isArray(autoFix.updated_plans)
    ? autoFix.updated_plans.filter((item): item is string => typeof item === 'string')
    : []
  if (extraPlans.length > 0) {
    const uniqueFiles = [planFile, ...extraPlans.filter(item => item !== planFile)]
    commitFiles = uniqueFiles.join(',')
  }

  if (!skipCommit) {
    const transition = runTransitionCommit(moduleId || 'COMMON', commitFiles, prefixMsg, cwd)
    output.commit_returncode = transition.rc
    if (transition.rc !== 0) {
      output.commit_stderr = transition.stderr ? transition.stderr.slice(-400) : ''
      output.commit_status = 'failed'
    } else {
      output.commit_status = 'ok'
      try {
        const parsed: unknown = transition.stdout.trim() ? JSON.parse(transition.stdout) : {}
        if (isRecord(parsed)) {
          const commitBlock = isRecord(parsed.commit) ? parsed.commit : {}
          const status = commitBlock.status
          if (status !== undefined && status !== null && status !== 'ok') {
            output.commit_status = 'failed'
            const detail = pyTruthy(commitBlock.stderr)
              ? commitBlock.stderr
              : (pyTruthy(commitBlock.stdout) ? commitBlock.stdout : '')
            output.commit_stderr = String(detail).slice(-400)
          }
        }
      } catch (_error) {
        // Non-JSON transition output leaves the success status intact.
        void _error
      }
    }
  }
  return output
}

/**
 * Execute the CLI-equivalent apply-decision flow including post-write verification.
 * @param options - decision parameters and workspace root.
 * @returns exit code, result mapping, and pretty JSON output.
 */
export async function applyDecisionCommand(
  options: ApplyDecisionOptions,
): Promise<ApplyDecisionCommandResult> {
  const cwd = options.cwd ?? '.'
  let result: Record<string, unknown>
  try {
    result = await applyDecision(options)
  } catch (error) {
    const message = errorMessage(error)
    return { exitCode: 1, result: { error: message }, output: message }
  }
  if (options.decisionType === 'accept_default' || options.decisionType === 'custom') {
    try {
      const res = readResolution(options.planFile, { rootDir: cwd })
      const pendingRaw = field(res, 'unresolved_pending', [])
      const pending = Array.isArray(pendingRaw) ? pendingRaw : []
      const stillPending = pending.some(item => isRecord(item) && item.id === options.uId)
      if (stillPending) {
        result.verify_status = 'fail_still_pending'
        result.verify_detail = `apply-decision 后 unresolved[${options.uId}] 仍存在于 `
          + 'unresolved_pending[]，可能是 plan_io.write_resolution 未生效'
        return {
          exitCode: 1,
          result,
          output: JSON.stringify(result, null, 2),
        }
      }
      result.verify_status = 'ok'
    } catch (error) {
      result.verify_status = 'fail_read_error'
      result.verify_detail = errorMessage(error)
      return {
        exitCode: 1,
        result,
        output: JSON.stringify(result, null, 2),
      }
    }
  }
  if (result.commit_status === 'failed') {
    return { exitCode: 2, result, output: JSON.stringify(result, null, 2) }
  }
  return { exitCode: 0, result, output: JSON.stringify(result, null, 2) }
}

const DECISION_TYPES = ['accept_default', 'custom', 'skip', 'downgrade'] as const
const USAGE = 'usage: resolution_dialog.py [-h] {scan-pending,apply-decision} ...'

/** Model-facing description of the resolution dialog helper. */
export const description = 'Prepare resolution dialog data: scan pending unresolved items across INDEX '
  + 'plan files (scan-pending) or apply one decision with INDEX sync and commit (apply-decision).'

/** Operation parameters mirroring the original `resolution_dialog.py` CLI flags. */
export const parameters = {
  cmd: {
    type: 'string',
    enum: ['scan-pending', 'apply-decision'],
    required: true,
    description: 'Subcommand: scan-pending or apply-decision.',
  },
  indexFile: {
    type: 'string',
    description: 'INDEX file path used to read modules[].plan_file (or sync blocking_unresolved).',
  },
  severityFilter: {
    type: 'string',
    description: 'scan-pending severity filter (default blocking; all returns every pending item).',
  },
  json: {
    type: 'boolean',
    description: 'Print scan-pending items as JSON.',
  },
  planFile: {
    type: 'string',
    description: 'Plan markdown path (apply-decision).',
  },
  uId: {
    type: 'string',
    description: 'Target unresolved id (apply-decision).',
  },
  decisionType: {
    type: 'string',
    enum: [...DECISION_TYPES],
    description: 'Decision type: accept_default, custom, skip, or downgrade.',
  },
  decisionText: {
    type: 'string',
    description: 'Custom decision text.',
  },
  action: {
    type: 'string',
    description: 'Resolution action text.',
  },
  followup: {
    type: 'string',
    description: 'Resolution followup text.',
  },
  followupArchUpdate: {
    type: 'boolean',
    description: 'Mark the resolution for a follow-up architecture update.',
  },
  affectedTasks: {
    type: 'string',
    description: 'Comma-separated TASK ids for downgrade.',
  },
  decidedBy: {
    type: 'string',
    description: 'Decision actor recorded in resolution[] (default user).',
  },
  moduleId: {
    type: 'string',
    description: 'Module id used for INDEX sync and the commit message.',
  },
  planDir: {
    type: 'string',
    description: 'Plan directory used for msgbus auto-fix (default parent of planFile).',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run scan-pending or apply-decision.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  if (args.cmd === 'scan-pending') {
    const indexFile = args.indexFile ?? 'project/tasks/coding-plan/coding-plan-index.md'
    const filter = args.severityFilter ?? 'blocking'
    const items = scanPending(indexFile, filter, ctx.cwd)
    if (args.json === true) {
      return { exitCode: 0, output: JSON.stringify(items, null, 2), data: items }
    }
    const lines = items.map(item =>
      `${pyStr(item.u_id)} [${pyStr(item.severity)}] ${item.plan_file}: ${pyStr(item.topic).slice(0, 50)}`)
    return { exitCode: 0, output: lines.join('\n'), data: items }
  }

  if (args.planFile === undefined || args.uId === undefined || args.decisionType === undefined) {
    return {
      exitCode: 2,
      output: `${USAGE}\n[resolution_dialog] error: --plan-file, --u-id and --decision-type are required`,
    }
  }
  if (!(DECISION_TYPES as readonly string[]).includes(args.decisionType)) {
    return {
      exitCode: 2,
      output: `${USAGE}\n[resolution_dialog] error: argument --decision-type: invalid choice: ${pyRepr(args.decisionType)}`,
    }
  }
  const affected = args.affectedTasks ? args.affectedTasks.split(',') : null
  try {
    const command = await applyDecisionCommand({
      planFile: args.planFile,
      uId: args.uId,
      decisionType: args.decisionType,
      decisionText: args.decisionText ?? '',
      action: args.action ?? '',
      followup: args.followup ?? '',
      followupArchUpdate: args.followupArchUpdate === true,
      affectedTasks: affected,
      decidedBy: args.decidedBy ?? 'user',
      moduleId: args.moduleId ?? '',
      planDir: args.planDir ?? '',
      indexFile: args.indexFile ?? '',
      cwd: ctx.cwd,
    })
    return { exitCode: command.exitCode, output: command.output, data: command.result }
  } catch (error) {
    return { exitCode: 1, output: errorMessage(error), data: { error: errorMessage(error) } }
  }
}
