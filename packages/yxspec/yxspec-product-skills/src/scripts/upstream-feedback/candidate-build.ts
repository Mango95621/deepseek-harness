/**
 * Upstream feedback candidate builder: validates root-cause assessment inputs,
 * synthesizes the exact feedback command only when ready, renders the four-part
 * candidate markdown, and writes `candidate.json` (no UF/index side effects).
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/upstream-feedback/candidate-build
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, extname, isAbsolute, relative, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { safeLoad } from '../review/fm-yaml.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** A JSON object record. */
type JsonRecord = Record<string, unknown>

/** Output candidate schema id. */
const CANDIDATE_SCHEMA = 'yxspec.upstream-feedback-candidate/v1'
const COMMAND_PREFIX = 'yxspec'
const SEVERITY_VALUES = ['blocking', 'major', 'minor', 'advisory'] as const
const ISSUE_TYPE_VALUES = [
  'missing',
  'ambiguous',
  'conflict',
  'trace_gap',
  'contract_gap',
  'stale_input',
  'wrong_level',
  'protocol_gap',
  'other',
] as const
const LAYER_VALUES = ['artifact', 'tooling'] as const
const REQUIRED_FIELDS: ReadonlyArray<readonly [string, string]> = [
  ['title', 'UF 标题（含上游 ID 或问题对象）'],
  ['severity', 'blocking|major|minor|advisory'],
  ['issue_type', 'missing|ambiguous|conflict|trace_gap|contract_gap|stale_input|wrong_level|protocol_gap|other'],
  ['root_cause_layer', 'artifact（数据产物错）|tooling（command/skill/agent 生成器错）'],
  ['origin.stage', '发现问题的阶段'],
  ['origin.command', '发现问题的命令（如 yxspec:swe-arch）'],
  ['origin.artifact', '发现问题的下游产物或中间产物'],
  ['origin.anchors', '证据锚点（章节/行号/Step 名，≥1）'],
  ['origin.evidence_summary', '一句话证据摘要'],
  ['upstream.stage', '需修复的上游阶段'],
  ['why_not_local_fix', '为什么不能在当前阶段局部修补'],
]
const SYSTEMIC_MARKERS = ['系统性', '复发', '再现', '复现', '重生成', '打地鼠', '同型', 'multiple', 'recur'] as const

/** Whether a value is a plain JSON object record. */
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Python-style truthiness. */
function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false
  if (value === 0 || value === '') return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/** Python `str()` for scalar values. */
function pyStr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (Array.isArray(value)) return `[${value.map(item => pyStr(item)).join(', ')}]`
  if (isRecord(value)) return `{${Object.entries(value).map(([key, item]) => `${key}: ${pyStr(item)}`).join(', ')}}`
  if (typeof value === 'object') return JSON.stringify(value)
  return ''
}

/** Python `str(value or "")`. */
function pyStrOrEmpty(value: unknown): string {
  return pyTruthy(value) ? pyStr(value) : ''
}

/** Error message text. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Normalize path separators to POSIX. */
function toPosix(path: string): string {
  return path.replaceAll('\\', '/')
}

/** Compact JSON with Python's default separators. */
function pyJsonCompact(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number') return String(value)
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (Array.isArray(value)) return `[${value.map(pyJsonCompact).join(', ')}]`
  if (isRecord(value)) {
    const entries = Object.entries(value).filter(([, entry]) => entry !== undefined)
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}: ${pyJsonCompact(entry)}`).join(', ')}}`
  }
  return 'null'
}

/** Local ISO timestamp with second precision. */
function nowIsoSeconds(): string {
  const date = new Date()
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    + `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/** Normalize a path to a repo-relative POSIX path when absolute and inside the repo. */
function normPath(raw: string, repoRoot: string): string {
  if (raw === '') return ''
  const s = raw.replaceAll('\\', '/').trim()
  try {
    if (isAbsolute(s)) {
      const resolved = resolve(s)
      const rel = relative(repoRoot, resolved)
      if (rel === '') return '.'
      if (!rel.startsWith('..') && !isAbsolute(rel)) return toPosix(rel)
    }
  } catch (_error) {
    return s
  }
  return s
}

/** Normalize a value into a non-empty string list like Python `_list`. */
function toList(value: unknown): string[] {
  if (value === null || value === undefined) return []
  if (typeof value === 'string') return value.trim() !== '' ? [value] : []
  const items: unknown[] = Array.isArray(value) ? value : (isRecord(value) ? Object.keys(value) : [])
  return items.map(item => pyStr(item)).filter(item => item.trim() !== '')
}

/** Quote a scalar for the candidate YAML block. */
function yamlScalar(value: unknown): string {
  const s = value === null || value === undefined ? '' : pyStr(value)
  if (s === '' || /[:#\[\]{},&*!|>'"%@`]|^\s|\s$/u.test(s)) {
    return `"${s.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
  }
  return s
}

/** Render minimal YAML block lines for the candidate artifact. */
function yamlLines(obj: unknown, indent = 0): string[] {
  const pad = '  '.repeat(indent)
  const out: string[] = []
  if (isRecord(obj)) {
    for (const [key, value] of Object.entries(obj)) {
      if ((isRecord(value) || Array.isArray(value)) && pyTruthy(value)) {
        out.push(`${pad}${key}:`)
        out.push(...yamlLines(value, indent + 1))
      } else if (isRecord(value) || Array.isArray(value)) {
        out.push(`${pad}${key}: ${isRecord(value) ? '{}' : '[]'}`)
      } else {
        out.push(`${pad}${key}: ${yamlScalar(value)}`)
      }
    }
  } else if (Array.isArray(obj)) {
    for (const item of obj) {
      if (isRecord(item) || Array.isArray(item)) {
        out.push(`${pad}-`)
        out.push(...yamlLines(item, indent + 1))
      } else {
        out.push(`${pad}- ${yamlScalar(item)}`)
      }
    }
  }
  return out
}

/** Render a YAML block. */
function yamlBlock(obj: unknown): string {
  return yamlLines(obj).join('\n')
}

/** Emit a result in JSON or compact Python-default JSON. */
function emit(obj: JsonRecord, asJson: boolean, rc: number): ScriptResult {
  const output = asJson ? JSON.stringify(obj, null, 2) : pyJsonCompact(obj)
  return { exitCode: rc, output, data: obj }
}

/** Load a draft payload file, returning notes on unreadable/missing input. */
function loadDraft(pathRaw: string, cwd: string): [JsonRecord, string[]] {
  if (pathRaw === '') return [{}, []]
  const pathAbs = isAbsolute(pathRaw) ? pathRaw : resolve(cwd, pathRaw)
  if (!existsSync(pathAbs)) return [{}, [`draft_missing:${pathRaw}`]]
  let data: unknown
  try {
    const raw = readFileSync(pathAbs, 'utf8')
    if (['.yaml', '.yml'].includes(extname(pathAbs).toLowerCase())) {
      data = safeLoad(raw) ?? {}
    } else {
      data = JSON.parse(raw)
    }
  } catch (error) {
    return [{}, [`draft_unreadable:${errorMessage(error)}`]]
  }
  if (!isRecord(data)) return [{}, ['draft_not_object']]
  if (Object.hasOwn(data, 'feedback_candidate') && isRecord(data.feedback_candidate)) {
    return [{ ...data.feedback_candidate }, []]
  }
  return [{ ...data }, []]
}

/** Whether a value is in Python's `(None, "", [], {})` sentinel set. */
function emptyLike(value: unknown): boolean {
  return value === null
    || value === undefined
    || value === ''
    || (Array.isArray(value) && value.length === 0)
    || (isRecord(value) && Object.keys(value).length === 0)
}

/** Mutable parameter view with defaults. */
interface BuildArgs {
  assessment: string
  out: string
  template: string
  repoRoot: string
  toolingTargetPrefixes: string
  title: string
  severity: string
  issueType: string
  rootCauseLayer: string
  originStage: string
  originCommand: string
  originArtifact: string
  originAnchor: string[]
  evidence: string[]
  upstreamCommand: string
  upstreamArtifact: string[]
  upstreamId: string[]
  toolingTarget: string[]
  blockedStage: string[]
  blockedArtifact: string[]
  validationCommand: string
  whyNotLocalFix: string
  draftPayload: string
  json: boolean
}

/**
 * Run the candidate build strategy.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, candidate summary, and artifact path.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const work: BuildArgs = {
    assessment: args.assessment,
    out: args.out,
    template: args.template,
    repoRoot: args.repoRoot,
    toolingTargetPrefixes: args.toolingTargetPrefixes ?? '.claude/commands .claude/skills .claude/agents',
    title: args.title ?? '',
    severity: args.severity ?? '',
    issueType: args.issueType ?? '',
    rootCauseLayer: args.rootCauseLayer ?? '',
    originStage: args.originStage ?? '',
    originCommand: args.originCommand ?? '',
    originArtifact: args.originArtifact ?? '',
    originAnchor: [...(args.originAnchor ?? [])],
    evidence: [...(args.evidence ?? [])],
    upstreamCommand: args.upstreamCommand ?? '',
    upstreamArtifact: [...(args.upstreamArtifact ?? [])],
    upstreamId: [...(args.upstreamId ?? [])],
    toolingTarget: [...(args.toolingTarget ?? [])],
    blockedStage: [...(args.blockedStage ?? [])],
    blockedArtifact: [...(args.blockedArtifact ?? [])],
    validationCommand: args.validationCommand ?? '',
    whyNotLocalFix: args.whyNotLocalFix ?? '',
    draftPayload: args.draftPayload ?? '',
    json: args.json === true,
  }
  const cwd = ctx.cwd
  const repoRoot = isAbsolute(work.repoRoot) ? resolve(work.repoRoot) : resolve(cwd, work.repoRoot)
  const assessAbs = isAbsolute(work.assessment) ? work.assessment : resolve(repoRoot, work.assessment)
  const assessDisplay = toPosix(assessAbs)
  if (!existsSync(assessAbs)) {
    return emit(
      { ok: false, error: `判定件缺失：${assessDisplay}（先跑上游根因归属判定步）` },
      work.json,
      4,
    )
  }
  let asmt: JsonRecord
  try {
    const raw: unknown = JSON.parse(readFileSync(assessAbs, 'utf8'))
    asmt = isRecord(raw) ? raw : {}
  } catch (error) {
    return emit(
      { ok: false, error: `判定件不可读/非法 JSON：${assessDisplay}: ${errorMessage(error)}` },
      work.json,
      4,
    )
  }

  const tplAbs = isAbsolute(work.template) ? work.template : resolve(repoRoot, work.template)
  const tplDisplay = toPosix(tplAbs)
  if (!existsSync(tplAbs)) {
    return emit({ ok: false, error: `呈现骨架模板缺失：${tplDisplay}` }, work.json, 4)
  }

  const [draft, draftNotes] = loadDraft(work.draftPayload, cwd)

  const pick = (cliVal: unknown, keyPath: string, fallback: unknown = ''): unknown => {
    if (cliVal !== '' && cliVal !== null && cliVal !== undefined) return cliVal
    let node: unknown = draft
    for (const part of keyPath.split('.')) {
      node = isRecord(node) && Object.hasOwn(node, part) ? node[part] : undefined
    }
    if (!emptyLike(node)) return node
    node = asmt
    for (const part of keyPath.split('.')) {
      node = isRecord(node) && Object.hasOwn(node, part) ? node[part] : undefined
    }
    return emptyLike(node) ? fallback : node
  }
  const pickList = (cliVals: readonly string[], keyPath: string): string[] => {
    if (cliVals.length > 0) return cliVals.map(item => pyStr(item)).filter(item => item.trim() !== '')
    let node: unknown = asmt
    for (const part of keyPath.split('.')) {
      node = isRecord(node) && Object.hasOwn(node, part) ? node[part] : undefined
    }
    return toList(node)
  }

  const asmtOriginRaw = asmt.origin
  const asmtOrigin = isRecord(asmtOriginRaw) ? asmtOriginRaw : {}
  const asmtDownstreamRaw = asmt.downstream
  const asmtDownstream = isRecord(asmtDownstreamRaw) ? asmtDownstreamRaw : {}

  const problem = pyStrOrEmpty(asmt.reason)
  const title = pyStrOrEmpty(pick(work.title, 'title'))
  const severity = pyStrOrEmpty(pick(work.severity, 'severity'))
  const issueType = pyStrOrEmpty(
    pyTruthy(pick(work.issueType, 'issue_type'))
      ? pick(work.issueType, 'issue_type')
      : (pyTruthy(asmt.issue_type_hint) ? asmt.issue_type_hint : ''),
  )
  const layer = pyStrOrEmpty(pick(work.rootCauseLayer, 'root_cause_layer'))
  const cliAnchors = work.originAnchor.filter(item => item.trim() !== '')
  const anchors = cliAnchors.length > 0 ? cliAnchors : toList(asmtOrigin.anchors)
  const cliEvidence = work.evidence.length > 0 ? pyStrOrEmpty(work.evidence[0]) : ''
  const evidenceSummary = cliEvidence !== ''
    ? cliEvidence
    : (pyTruthy(asmtOrigin.evidence_summary) ? pyStr(asmtOrigin.evidence_summary) : '')
  const origin = {
    stage: pyStrOrEmpty(pick(work.originStage, 'origin.stage')),
    command: pyStrOrEmpty(pick(work.originCommand, 'origin.command')),
    artifact: normPath(pyStrOrEmpty(pick(work.originArtifact, 'origin.artifact')), repoRoot),
    anchors,
    evidence_summary: evidenceSummary,
  }
  const upstreamStageCandidate = pick('', 'upstream.stage')
  const upstream = {
    stage: pyStrOrEmpty(
      pyTruthy(upstreamStageCandidate)
        ? upstreamStageCandidate
        : (pyTruthy(asmt.recommended_upstream_stage) ? asmt.recommended_upstream_stage : ''),
    ),
    command: pyTruthy(work.upstreamCommand) ? pyStr(work.upstreamCommand) : '',
    artifacts: pickList(work.upstreamArtifact, 'upstream.artifacts')
      .map(item => normPath(item, repoRoot)),
    item_ids: pickList(work.upstreamId, 'upstream.item_ids'),
    tooling_targets: pickList(work.toolingTarget, 'upstream.tooling_targets')
      .map(item => normPath(item, repoRoot)),
  }
  const cliBlockedArtifacts = toList(work.blockedArtifact).map(item => normPath(item, repoRoot))
  const downstream = {
    blocked_stages: pickList(work.blockedStage, 'downstream.blocked_stages'),
    blocked_artifacts: cliBlockedArtifacts.length > 0
      ? cliBlockedArtifacts
      : toList(asmtDownstream.blocked_artifacts).map(item => normPath(item, repoRoot)),
    validation_command: pyTruthy(work.validationCommand) ? pyStr(work.validationCommand) : '',
  }
  const whyNotLocal = pyStrOrEmpty(pick(work.whyNotLocalFix, 'why_not_local_fix'))

  const missing: string[] = []
  const state: JsonRecord = {
    title,
    severity,
    issue_type: issueType,
    root_cause_layer: layer,
    'origin.stage': origin.stage,
    'origin.command': origin.command,
    'origin.artifact': origin.artifact,
    'origin.anchors': origin.anchors,
    'origin.evidence_summary': origin.evidence_summary,
    'upstream.stage': upstream.stage,
    why_not_local_fix: whyNotLocal,
  }
  for (const [key] of REQUIRED_FIELDS) {
    if (!pyTruthy(state[key])) missing.push(key)
  }
  if (severity !== '' && !(SEVERITY_VALUES as readonly string[]).includes(severity)) {
    missing.push(`severity:非法值(${severity})`)
  }
  if (issueType !== '' && !(ISSUE_TYPE_VALUES as readonly string[]).includes(issueType)) {
    missing.push(`issue_type:非法值(${issueType})`)
  }
  if (layer === 'artifact') {
    if (upstream.artifacts.length === 0) missing.push('upstream.artifacts')
    if (upstream.item_ids.length === 0) missing.push('upstream.item_ids')
  } else if (layer === 'tooling') {
    if (upstream.tooling_targets.length === 0) missing.push('upstream.tooling_targets')
    const prefixes = work.toolingTargetPrefixes.split(/\s+/u).filter(item => item !== '')
    const off = upstream.tooling_targets.filter(target => (
      prefixes.length > 0 && !prefixes.some(prefix => target.startsWith(prefix))
    ))
    if (off.length > 0) {
      missing.push(`upstream.tooling_targets:不在白名单前缀下(${off.join(' ')})`)
    }
    if (
      whyNotLocal !== ''
      && !SYSTEMIC_MARKERS.some(marker => whyNotLocal.toLowerCase().includes(marker))
    ) {
      missing.push('why_not_local_fix:未说明为何是系统性/复发缺陷（tooling 层须给研判依据）')
    }
  }
  if ((severity === 'blocking' || severity === 'major') && downstream.blocked_stages.length === 0) {
    missing.push('downstream.blocked_stages')
  }

  const ownerRaw = asmt.root_cause_owner
  const ownerStr = pyStr(ownerRaw)
  const ready = missing.length === 0 && ownerStr === 'upstream'
  const owner = pyTruthy(ownerRaw) ? pyStr(ownerRaw) : ''
  if (owner !== '' && owner !== 'upstream') {
    missing.push(`root_cause_owner=${owner}:非 upstream，不产候选命令（改道见 routing）`)
  }

  let blockingQuestion = pyStrOrEmpty(asmt.blocking_question)
  if (!ready && blockingQuestion === '') {
    blockingQuestion = '请补齐：结论字段与上游证据锚点（上游权威产物路径 / 上游条目 ID 或生成器文件路径）。'
  }

  const nowDate = new Date()
  const seq = 1 + Math.trunc(((nowDate.getTime() / 1000) % 1000))
  const datePart = `${nowDate.getFullYear()}${String(nowDate.getMonth() + 1).padStart(2, '0')}`
    + String(nowDate.getDate()).padStart(2, '0')
  const candidateId = `UFC-${datePart}-${String(seq).padStart(3, '0')}`

  const candidate: JsonRecord = {
    title,
    severity,
    issue_type: issueType,
    root_cause_layer: layer,
    origin,
    upstream,
    downstream,
    why_not_local_fix: whyNotLocal,
    recommended_command: null,
    recommended_command_payload: null,
  }

  if (ready) {
    const toStage = upstream.stage
    const parts: string[] = []
    if (layer === 'tooling') {
      parts.push(
        `/${COMMAND_PREFIX}:feedback create`,
        `  --from ${origin.stage}`,
        `  --to ${toStage}`,
        `  --severity ${severity}`,
        `  --issue-type ${issueType}`,
        '  --root-cause-layer tooling',
        `  --title "${title}"`,
        `  --origin-command "${origin.command}"`,
        `  --origin-artifact "${origin.artifact}"`,
      )
      parts.push(...origin.anchors.map(anchor => `  --origin-anchor "${anchor}"`))
      parts.push(...upstream.tooling_targets.map(target => `  --tooling-target "${target}"`))
    } else {
      parts.push(
        `/${COMMAND_PREFIX}:feedback create`,
        `  --from ${origin.stage}`,
        `  --to ${toStage}`,
        `  --severity ${severity}`,
        `  --issue-type ${issueType}`,
        `  --title "${title}"`,
        `  --origin-command "${origin.command}"`,
        `  --origin-artifact "${origin.artifact}"`,
      )
      parts.push(...origin.anchors.map(anchor => `  --origin-anchor "${anchor}"`))
      parts.push(...upstream.artifacts.map(artifact => `  --upstream-artifact "${artifact}"`))
      parts.push(...upstream.item_ids.map(item => `  --upstream-id "${item}"`))
    }
    parts.push(...downstream.blocked_stages.map(stage => `  --blocked-stage "${stage}"`))
    parts.push(...downstream.blocked_artifacts.map(artifact => `  --blocked-artifact "${artifact}"`))
    if (downstream.validation_command !== '') {
      parts.push(`  --validation-command ${downstream.validation_command}`)
    }
    parts.push(`  --evidence "${origin.evidence_summary}"`)
    parts.push(`  --why-not-local-fix "${whyNotLocal}"`)
    candidate.recommended_command = parts.join(' \\\n')
    candidate.recommended_command_payload = `/${COMMAND_PREFIX}:feedback create --payload feedback_candidate`
  }

  const paramRows: JsonRecord[] = [
    { param: 'from', value: origin.stage, evidence: '当前执行阶段（现象发现处）' },
    {
      param: 'to',
      value: upstream.stage,
      evidence: `根因位于上游阶段（${pyStrOrEmpty(asmt.reason).slice(0, 48)}）`,
    },
    { param: 'severity', value: severity, evidence: '见结论段判据' },
    {
      param: 'issue_type',
      value: issueType,
      evidence: pyTruthy(asmt.issue_type_hint) ? asmt.issue_type_hint : '见现象描述',
    },
  ]
  if (upstream.item_ids.length > 0) {
    paramRows.push({
      param: 'upstream_id',
      value: upstream.item_ids.join('、'),
      evidence: '上游权威产物条目',
    })
  }
  if (upstream.tooling_targets.length > 0) {
    paramRows.push({
      param: 'tooling_target',
      value: upstream.tooling_targets.join('、'),
      evidence: '生成器缺陷根因文件（tooling 层）',
    })
  }

  const result: JsonRecord = {
    schema: CANDIDATE_SCHEMA,
    generated_at: nowIsoSeconds(),
    feedback_command_ready: ready,
    root_cause_owner: owner,
    root_cause_layer: layer,
    recommended_upstream_stage: upstream.stage,
    candidate_id: candidateId,
    source_assessment: normPath(assessDisplay, repoRoot),
    missing_required_fields: missing,
    blocking_question: ready ? '' : blockingQuestion,
    draft_notes: draftNotes,
    feedback_candidate: candidate,
    display: {
      headline: '',
      missing_markdown: '',
      sections: {},
      param_rows: paramRows,
    },
    written_by: 'candidate/build',
  }

  const conclusionReady = {
    feedback_command_ready: true,
    root_cause_owner: owner,
    root_cause_layer: layer,
    recommended_upstream_stage: upstream.stage,
    reason: problem,
  }
  const conclusionMissing = {
    feedback_command_ready: false,
    root_cause_owner: owner,
    root_cause_layer: layer,
    recommended_upstream_stage: upstream.stage,
    missing_required_fields: missing,
    blocking_question: result.blocking_question,
  }
  let headline: string
  let missingMd: string
  let cmdIntro: string
  let commandBlock: string
  if (ready) {
    headline = `**反馈候选就绪**：\`${origin.stage}\` 的根因位于上游 `
      + `\`${upstream.stage}\`（${layer} 层），可直接执行候选命令。`
    missingMd = '**必填与条件必填校验全部通过**——可直接执行下列候选命令；正式落盘与状态机流转归\n'
      + '反馈闭环命令（本命令不创建 UF 文件、不更新索引）。'
    cmdIntro = '参数完整，可直接复制执行；字段较多时用下方 payload 式（候选件本体的 '
      + '`feedback_candidate` 键即 payload）：'
    commandBlock = '```bash\n' + pyStr(candidate.recommended_command) + '\n```'
  } else {
    headline = '**反馈候选未就绪**（`feedback_command_ready: false`）'
      + `——根因归属 \`${owner || '未定'}\`，缺 ${missing.length} 项必填/条件必填，**不得输出可执行命令**。`
    missingMd = '**禁止事项**：不得编造上游 artifact / 条目 ID / 证据锚点；不得输出看似可执行的\n'
      + '候选命令；不得直接写反馈文件（正式落盘归反馈闭环命令）。'
    cmdIntro = '参数不足：**不输出可执行命令**（旧缺参禁止事项的机械化）；补齐下列缺项后重跑本命令：'
    commandBlock = missing.map(item => `- \`${item}\``).join('\n') || '- （无）'
  }
  const display = result.display as JsonRecord
  display.headline = headline
  display.missing_markdown = missingMd
  display.sections = {
    conclusion_ready: conclusionReady,
    conclusion_missing: conclusionMissing,
    command_intro: cmdIntro,
    command_block: commandBlock,
    param_rows: paramRows,
  }

  const outAbs = isAbsolute(work.out) ? work.out : resolve(repoRoot, work.out)
  const outDisplay = toPosix(outAbs)
  let templateText: string
  try {
    templateText = readFileSync(tplAbs, 'utf8')
  } catch (error) {
    return emit({ ok: false, error: `呈现骨架模板缺失：${tplDisplay}: ${errorMessage(error)}` }, work.json, 4)
  }
  const paramRowsText = paramRows.map((row) => {
    const value = pyTruthy(row.value) ? pyStr(row.value) : '—'
    const evidence = pyTruthy(row.evidence) ? pyStr(row.evidence) : '—'
    return `| ${pyStr(row.param)} | ${value} | ${evidence} |`
  }).join('\n')
  const draftNote = work.draftPayload === ''
    ? '本轮未用草稿 payload'
    : `草稿 payload：${work.draftPayload}（只补缺）`
  const outMd = templateText
    .replaceAll('@@HEADLINE@@', () => headline)
    .replaceAll('@@CONCLUSION_READY_YAML@@', () => yamlBlock(conclusionReady))
    .replaceAll('@@CONCLUSION_MISSING_YAML@@', () => yamlBlock(conclusionMissing))
    .replaceAll('@@MISSING@@', () => missingMd)
    .replaceAll('@@COMMAND_INTRO@@', () => cmdIntro)
    .replaceAll('@@COMMAND_BLOCK@@', () => commandBlock)
    .replaceAll('@@PARAM_ROWS@@', () => paramRowsText)
    .replaceAll('@@CANDIDATE_YAML@@', () => yamlBlock(candidate))
    .replaceAll('@@ARTIFACT_PATH@@', () => normPath(outDisplay, repoRoot))
    .replaceAll('@@DRAFT_NOTE@@', () => draftNote)
  display.rendered_markdown = outMd

  mkdirSync(dirname(outAbs), { recursive: true })
  writeFileSync(outAbs, `${JSON.stringify(result, null, 2)}\n`, 'utf8')

  return emit({
    ok: true,
    out: normPath(outDisplay, repoRoot),
    feedback_command_ready: ready,
    root_cause_owner: owner,
    root_cause_layer: layer,
    recommended_upstream_stage: upstream.stage,
    missing_required_fields: missing.length,
    commands: ready ? 2 : 0,
    param_rows: paramRows.length,
    blocked_stages: downstream.blocked_stages.length,
    draft_notes: draftNotes,
    stopped: !ready,
  }, work.json, ready ? 0 : 2)
}

/** Model-facing description of the candidate builder. */
export const description = '反馈候选合成（candidate/build）'

/** Operation parameters mirroring the original `candidate-build.py` CLI flags. */
export const parameters = {
  assessment: {
    type: 'string',
    required: true,
    description: '根因归属判定件路径（config.assessment_file）。',
  },
  out: {
    type: 'string',
    required: true,
    description: '候选件落盘路径（config.candidate_file）。',
  },
  template: {
    type: 'string',
    required: true,
    description: '四段呈现骨架模板路径（config.template）。',
  },
  repoRoot: {
    type: 'string',
    required: true,
    description: '工作区根（路径归一用；禁默认值）。',
  },
  toolingTargetPrefixes: {
    type: 'string',
    default: '.claude/commands .claude/skills .claude/agents',
    description: 'tooling 层目标白名单前缀（空格分隔）。',
  },
  title: {
    type: 'string',
    description: 'UF title.',
  },
  severity: {
    type: 'string',
    enum: ['', 'blocking', 'major', 'minor', 'advisory'],
    description: 'UF severity.',
  },
  issueType: {
    type: 'string',
    enum: ['', 'missing', 'ambiguous', 'conflict', 'trace_gap', 'contract_gap', 'stale_input', 'wrong_level', 'protocol_gap', 'other'],
    description: 'Upstream issue type.',
  },
  rootCauseLayer: {
    type: 'string',
    enum: ['', ...LAYER_VALUES],
    description: 'Root cause layer.',
  },
  originStage: {
    type: 'string',
    description: '发现问题的阶段。',
  },
  originCommand: {
    type: 'string',
    description: '发现问题的命令（如 yxspec:swe-arch）。',
  },
  originArtifact: {
    type: 'string',
    description: '发现问题的下游产物或中间产物。',
  },
  originAnchor: {
    type: 'array',
    items: { type: 'string' },
    description: '证据锚点（可重复）。',
  },
  evidence: {
    type: 'array',
    items: { type: 'string' },
    description: '一句话证据摘要（可重复；仅首项用于 evidence_summary）。',
  },
  upstreamCommand: {
    type: 'string',
    description: '上游命令。',
  },
  upstreamArtifact: {
    type: 'array',
    items: { type: 'string' },
    description: '典型上游权威产物路径（可重复）。',
  },
  upstreamId: {
    type: 'array',
    items: { type: 'string' },
    description: '上游条目 ID（可重复）。',
  },
  toolingTarget: {
    type: 'array',
    items: { type: 'string' },
    description: 'tooling 生成器定义文件（可重复）。',
  },
  blockedStage: {
    type: 'array',
    items: { type: 'string' },
    description: '被阻塞阶段（可重复）。',
  },
  blockedArtifact: {
    type: 'array',
    items: { type: 'string' },
    description: '被阻塞产物（可重复）。',
  },
  validationCommand: {
    type: 'string',
    description: '下游验收命令。',
  },
  whyNotLocalFix: {
    type: 'string',
    description: '为何不能在当前阶段局部修复。',
  },
  draftPayload: {
    type: 'string',
    description: 'feedback_candidate 草稿（只补缺；显式 CLI 优先）。',
  },
  json: {
    type: 'boolean',
    description: 'stdout 吐计数（台账数据源）。',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>
