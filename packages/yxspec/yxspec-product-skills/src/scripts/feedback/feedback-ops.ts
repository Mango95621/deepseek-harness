/**
 * Shared upstream-feedback (UF) state machine, frontmatter I/O, index
 * projection, and CLI subcommands (`next-id`, `validate-template`, `index`,
 * `list`, `status`, `validate`, `set-status`, `record-fix`, `record-verify`).
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/feedback/feedback-ops
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** A JSON object record. */
export type JsonRecord = Record<string, unknown>

/** Upstream-feedback UF schema id. */
export const SCHEMA = 'yxspec.upstream-feedback/v1'
/** Feedback index schema id. */
export const INDEX_SCHEMA = 'yxspec.upstream-feedback-index/v1'
/** Valid UF statuses. */
export const VALID_STATUSES = new Set(['open', 'fixed', 'verify_failed', 'closed'])
/** Valid UF severities. */
export const VALID_SEVERITIES = new Set(['blocking', 'major', 'minor', 'advisory'])
/** Valid upstream issue types. */
export const VALID_ISSUE_TYPES = new Set([
  'missing',
  'ambiguous',
  'conflict',
  'trace_gap',
  'contract_gap',
  'stale_input',
  'wrong_level',
  'protocol_gap',
  'other',
])
/** Valid root cause layers. */
export const VALID_ROOT_CAUSE_LAYERS = new Set(['artifact', 'tooling'])
/** Tooling fix target prefixes allowed as framework asset roots. */
export const TOOLING_TARGET_PREFIXES = ['.claude/commands', '.claude/skills', '.claude/agents'] as const
/** Allowed UF status transitions. */
export const ALLOWED_TRANSITIONS: ReadonlySet<string> = new Set([
  'open->fixed',
  'fixed->closed',
  'fixed->verify_failed',
  'verify_failed->fixed',
])
/** Severities that block downstream stages when open. */
export const BLOCKING_SEVERITIES = new Set(['blocking', 'major'])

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

/** Python `str()` for values stored in frontmatter. */
function pyStr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (Array.isArray(value)) return `[${value.map(item => pyRepr(item)).join(', ')}]`
  if (isRecord(value)) {
    const entries = Object.entries(value).map(([key, item]) => `${pyRepr(key)}: ${pyRepr(item)}`)
    return `{${entries.join(', ')}}`
  }
  if (typeof value === 'object') return JSON.stringify(value)
  return ''
}

/** Python-style repr for scalars. */
function pyRepr(value: unknown): string {
  if (typeof value === 'string') {
    const escaped = value
      .replaceAll('\\', '\\\\')
      .replaceAll('\n', '\\n')
      .replaceAll('\r', '\\r')
      .replaceAll('\t', '\\t')
    if (escaped.includes("'") && !escaped.includes('"')) return `"${escaped}"`
    return `'${escaped.replaceAll("'", "\\'")}'`
  }
  return pyStr(value)
}

/** Python-style list repr for diagnostic messages. */
function pyListRepr(items: readonly unknown[]): string {
  return `[${items.map(item => pyRepr(item)).join(', ')}]`
}

/** Error message text. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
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

/** Read an own key with a fallback only when absent. */
function fieldGet(record: JsonRecord, key: string, fallback: unknown): unknown {
  return Object.hasOwn(record, key) ? record[key] : fallback
}

/** Normalize path separators to POSIX. */
function toPosix(path: string): string {
  return path.replaceAll('\\', '/')
}

/** Format a Date as `YYYY-MM-DD HH:MM:SS` in local time. */
function formatDateTime(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/**
 * Current local timestamp as `YYYY-MM-DD HH:MM:SS`.
 * @returns current local timestamp.
 */
export function now(): string {
  return formatDateTime(new Date())
}

/**
 * Current local date as `YYYYMMDD`.
 * @returns current local date string.
 */
export function todayId(): string {
  const date = new Date()
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
}

/**
 * Build the UF markdown path for an id.
 * @param feedbackId - UF id.
 * @param feedbackDir - feedback directory.
 * @returns joined path.
 */
export function ufPath(feedbackId: string, feedbackDir: string): string {
  return join(feedbackDir, `${feedbackId}.md`)
}

/**
 * Read a UTF-8 text file.
 * @param path - file path.
 * @returns file content.
 */
export function readText(path: string): string {
  return readFileSync(path, 'utf8')
}

/**
 * Write a UTF-8 text file, creating parent directories.
 * @param path - target path.
 * @param text - content to write.
 */
export function writeText(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text, 'utf8')
}

/**
 * Split a UF markdown document into frontmatter text and body.
 * @param text - full markdown text.
 * @returns frontmatter text and remaining body.
 */
export function splitFrontmatter(text: string): [string, string] {
  if (!text.startsWith('---\n')) throw new Error('missing YAML frontmatter opening delimiter')
  const end = text.indexOf('\n---', 4)
  if (end < 0) throw new Error('missing YAML frontmatter closing delimiter')
  const fm = text.slice(4, end).replace(/^\n+|\n+$/gu, '')
  let body = text.slice(end + 4)
  if (body.startsWith('\n')) body = body.slice(1)
  return [fm, body]
}

/**
 * Parse one scalar from the limited UF frontmatter subset.
 * @param raw - scalar text.
 * @returns parsed scalar.
 */
export function parseScalar(raw: string): unknown {
  const text = raw.trim()
  if (text === '' || text === "''" || text === '""') return ''
  if (text === '[]') return []
  if (text.startsWith('[') && text.endsWith(']')) {
    const inner = text.slice(1, -1).trim()
    if (inner === '') return []
    return inner.split(',').map(part => parseScalar(part.trim()))
  }
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    return text.slice(1, -1)
  }
  if (text === 'true' || text === 'false') return text === 'true'
  return text
}

/**
 * Parse the limited YAML subset used by UF frontmatter.
 * @param fm - frontmatter text.
 * @returns parsed mapping.
 */
export function parseFrontmatter(fm: string): JsonRecord {
  const root: JsonRecord = {}
  let currentKey: string | null = null
  let currentListKey: string | null = null
  for (const line of fm.split(/\r\n|\n|\r/u)) {
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue
    const indent = line.length - line.trimStart().length
    const stripped = line.trim()
    if (indent === 0) {
      currentListKey = null
      if (!stripped.includes(':')) continue
      const index = stripped.indexOf(':')
      const key = stripped.slice(0, index).trim()
      const raw = stripped.slice(index + 1).trim()
      if (raw === '') {
        root[key] = {}
        currentKey = key
      } else {
        root[key] = parseScalar(raw)
        currentKey = null
      }
    } else if (indent === 2 && currentKey !== null) {
      if (!stripped.includes(':')) continue
      const index = stripped.indexOf(':')
      const key = stripped.slice(0, index).trim()
      const raw = stripped.slice(index + 1).trim()
      const parent = root[currentKey]
      if (!isRecord(parent)) continue
      if (raw === '') {
        parent[key] = []
        currentListKey = key
      } else {
        parent[key] = parseScalar(raw)
        currentListKey = Array.isArray(parent[key]) ? key : null
      }
    } else if (indent >= 4 && currentKey !== null && currentListKey !== null && stripped.startsWith('-')) {
      const value = stripped.slice(1).trim()
      const parent = root[currentKey]
      if (!isRecord(parent)) continue
      const listKey = currentListKey
      if (!Array.isArray(parent[listKey])) parent[listKey] = []
      const list = parent[listKey]
      if (Array.isArray(list)) list.push(parseScalar(value))
    }
  }
  return root
}

/**
 * Quote a scalar for UF frontmatter; lists serialize as `[]`.
 * @param value - value to quote.
 * @returns quoted scalar text.
 */
export function yamlQuote(value: unknown): string {
  if (Array.isArray(value)) return value.length === 0 ? '[]' : ''
  const text = value === null || value === undefined ? '' : pyStr(value)
  const escaped = text.replaceAll('"', '\\"')
  return `"${escaped}"`
}

const TOP_ORDER = [
  'schema',
  'feedback_id',
  'title',
  'status',
  'severity',
  'created_at',
  'updated_at',
  'origin',
  'upstream',
  'downstream',
  'fix',
  'verification',
] as const

const NESTED_ORDER: Record<string, readonly string[]> = {
  origin: ['stage', 'command', 'artifact', 'anchors', 'evidence_summary'],
  upstream: ['stage', 'command', 'artifacts', 'item_ids', 'issue_type', 'root_cause_layer', 'tooling_targets'],
  downstream: ['blocked_stages', 'blocked_artifacts', 'validation_command'],
  fix: ['fixed_at', 'fixed_by_command', 'fixed_artifacts', 'summary', 'related_cr_id', 'plan_approved_at', 'plan_summary'],
  verification: ['verified_at', 'verified_by_command', 'evidence', 'result'],
}

/**
 * Serialize UF data back to frontmatter text.
 * @param data - UF frontmatter mapping.
 * @returns YAML frontmatter text (without delimiters).
 */
export function dumpFrontmatter(data: JsonRecord): string {
  const lines: string[] = []
  for (const key of TOP_ORDER) {
    if (!Object.hasOwn(data, key)) continue
    const value = data[key]
    if (isRecord(value)) {
      lines.push(`${key}:`)
      const keys = NESTED_ORDER[key] ?? Object.keys(value)
      for (const child of keys) {
        const fallback = child.endsWith('s') || child === 'anchors' || child === 'evidence' ? [] : ''
        const childValue = Object.hasOwn(value, child) ? value[child] : fallback
        if (Array.isArray(childValue)) {
          if (childValue.length === 0) {
            lines.push(`  ${child}: []`)
          } else {
            lines.push(`  ${child}:`)
            for (const item of childValue) lines.push(`    - ${yamlQuote(item)}`)
          }
        } else {
          lines.push(`  ${child}: ${yamlQuote(childValue)}`)
        }
      }
    } else if (Array.isArray(value)) {
      lines.push(`${key}: []`)
    } else {
      lines.push(`${key}: ${yamlQuote(value)}`)
    }
  }
  for (const [key, value] of Object.entries(data)) {
    if ((TOP_ORDER as readonly string[]).includes(key)) continue
    lines.push(`${key}: ${yamlQuote(value)}`)
  }
  return `${lines.join('\n')}\n`
}

/**
 * Load a UF file into frontmatter data and body.
 * @param path - UF markdown path.
 * @returns parsed frontmatter and body.
 */
export function loadUf(path: string): [JsonRecord, string] {
  const text = readText(path)
  const [fm, body] = splitFrontmatter(text)
  return [parseFrontmatter(fm), body]
}

/**
 * Save UF frontmatter data and body back to markdown.
 * @param path - UF markdown path.
 * @param data - UF frontmatter mapping.
 * @param body - UF markdown body.
 */
export function saveUf(path: string, data: JsonRecord, body: string): void {
  writeText(path, `---\n${dumpFrontmatter(data)}---\n\n${body.replace(/^\n+/u, '')}`)
}

/**
 * Normalize a scalar or list value into a list of strings.
 * @param value - raw value.
 * @returns normalized string list.
 */
export function normalizeList(value: unknown): string[] {
  if (value === null || value === undefined || value === '') return []
  if (Array.isArray(value)) return value.map(item => pyStr(item))
  return [pyStr(value)]
}

/**
 * List all UF markdown files in a feedback directory, sorted.
 * @param feedbackDir - feedback directory.
 * @returns sorted UF file paths.
 */
export function allUfFiles(feedbackDir: string): string[] {
  if (!existsSync(feedbackDir)) return []
  let names: string[]
  try {
    names = readdirSync(feedbackDir)
  } catch (_error) {
    return []
  }
  return names
    .filter(name => name.startsWith('UF-') && name.endsWith('.md'))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map(name => join(feedbackDir, name))
}

/**
 * Validate a UF status transition.
 * @param oldStatus - current status.
 * @param newStatus - target status.
 */
export function validateTransition(oldStatus: string, newStatus: string): void {
  if (!VALID_STATUSES.has(oldStatus)) throw new Error(`invalid current status: ${oldStatus}`)
  if (!VALID_STATUSES.has(newStatus)) throw new Error(`invalid target status: ${newStatus}`)
  if (!ALLOWED_TRANSITIONS.has(`${oldStatus}->${newStatus}`)) {
    throw new Error(`illegal status transition: ${oldStatus} -> ${newStatus}`)
  }
}

/**
 * Determine the next feedback action and recommended command for a status.
 * @param status - UF status.
 * @param feedbackId - UF id.
 * @returns action name and recommended command.
 */
export function nextAction(status: string, feedbackId: string): [string, string] {
  if (status === 'open') return ['fix', `/yxspec:feedback fix ${feedbackId}`]
  if (status === 'fixed') return ['verify', `/yxspec:feedback verify ${feedbackId}`]
  if (status === 'verify_failed') return ['fix', `/yxspec:feedback fix ${feedbackId}`]
  return ['none', '']
}

/** Lexically compute a POSIX relative path when `path` is under `base`. */
function relativeDisplay(path: string, base: string): string {
  const pathPosix = toPosix(path)
  const basePosix = toPosix(base).replace(/\/+$/u, '')
  if (pathPosix === basePosix) return '.'
  if (pathPosix.startsWith(`${basePosix}/`)) return pathPosix.slice(basePosix.length + 1)
  return toPosix(path)
}

/**
 * Project one UF file to an index item.
 * @param path - UF markdown path.
 * @param feedbackDir - feedback directory (unused in projection; kept for parity).
 * @param repoRoot - workspace root used for the relative file field.
 * @returns index item mapping.
 */
export function itemFromFile(path: string, feedbackDir: string, repoRoot: string): JsonRecord {
  void feedbackDir
  const [data] = loadUf(path)
  const feedbackId = pyTruthy(data.feedback_id)
    ? pyStr(data.feedback_id)
    : basename(path, extname(path))
  const statusRaw = data.status
  const status = pyTruthy(statusRaw) ? pyStr(statusRaw) : ''
  const [action, command] = nextAction(status, feedbackId)
  const originRaw = data.origin
  const origin = isRecord(originRaw) ? originRaw : {}
  const upstreamRaw = data.upstream
  const upstream = isRecord(upstreamRaw) ? upstreamRaw : {}
  const downstreamRaw = data.downstream
  const downstream = isRecord(downstreamRaw) ? downstreamRaw : {}
  let relFile: string
  try {
    relFile = relativeDisplay(path, repoRoot)
  } catch (_error) {
    relFile = path
  }
  const layerRaw = upstream.root_cause_layer
  return {
    feedback_id: feedbackId,
    title: fieldGet(data, 'title', ''),
    status,
    severity: fieldGet(data, 'severity', ''),
    origin_stage: fieldGet(origin, 'stage', ''),
    upstream_stage: fieldGet(upstream, 'stage', ''),
    root_cause_layer: pyTruthy(layerRaw) ? layerRaw : 'artifact',
    blocked_stages: normalizeList(fieldGet(downstream, 'blocked_stages', [])),
    file: relFile,
    next_action: action,
    recommended_command: command,
  }
}

/**
 * Build the feedback index object from all UF files.
 * @param feedbackDir - feedback directory.
 * @param repoRoot - workspace root used for relative file fields.
 * @returns index object.
 */
export function buildIndex(feedbackDir: string, repoRoot: string): JsonRecord {
  const items: JsonRecord[] = []
  for (const path of allUfFiles(feedbackDir)) {
    try {
      items.push(itemFromFile(path, feedbackDir, repoRoot))
    } catch (error) {
      items.push({
        feedback_id: basename(path, extname(path)),
        file: path,
        status: 'invalid',
        error: errorMessage(error),
      })
    }
  }
  return { schema: INDEX_SCHEMA, generated_at: now(), items }
}

/**
 * Rebuild and write `feedback-index.json`.
 * @param feedbackDir - feedback directory.
 * @param repoRoot - workspace root used for relative file fields.
 * @returns the written index object.
 */
export function writeIndex(feedbackDir: string, repoRoot: string): JsonRecord {
  const index = buildIndex(feedbackDir, repoRoot)
  writeText(
    join(feedbackDir, 'feedback-index.json'),
    `${JSON.stringify(index, null, 2)}\n`,
  )
  return index
}

const SORTED_STATUSES = [...VALID_STATUSES].sort()
const SORTED_SEVERITIES = [...VALID_SEVERITIES].sort()
const SORTED_ISSUE_TYPES = [...VALID_ISSUE_TYPES].sort()
const SORTED_LAYERS = [...VALID_ROOT_CAUSE_LAYERS].sort()
const TOOLING_PREFIXES_LIST = [...TOOLING_TARGET_PREFIXES]

/**
 * Validate UF frontmatter data against the schema and layer rules.
 * @param data - UF frontmatter mapping.
 * @returns validation error messages (empty when valid).
 */
export function validateUfData(data: JsonRecord): string[] {
  const errors: string[] = []
  if (data.schema !== SCHEMA) errors.push(`schema must be ${SCHEMA}`)
  const feedbackId = pyStr(fieldGet(data, 'feedback_id', ''))
  if (!/^UF-\d{8}-\d{3}$/u.test(feedbackId)) errors.push('feedback_id must match UF-YYYYMMDD-NNN')
  const status = data.status
  if (!VALID_STATUSES.has(pyStr(status))) {
    errors.push(`status must be one of ${pyListRepr(SORTED_STATUSES)}`)
  }
  for (const key of ['title', 'severity', 'created_at', 'updated_at']) {
    if (!pyTruthy(data[key])) errors.push(`missing required field: ${key}`)
  }
  const severity = data.severity
  if (pyTruthy(severity) && !VALID_SEVERITIES.has(pyStr(severity))) {
    errors.push(`severity must be one of ${pyListRepr(SORTED_SEVERITIES)}`)
  }
  for (const section of ['origin', 'upstream', 'downstream', 'fix', 'verification']) {
    if (!isRecord(data[section])) errors.push(`missing object section: ${section}`)
  }
  const origin = isRecord(data.origin) ? data.origin : {}
  const upstream = isRecord(data.upstream) ? data.upstream : {}
  for (const key of ['stage', 'command', 'artifact', 'evidence_summary']) {
    if (!pyTruthy(origin[key])) errors.push(`missing origin.${key}`)
  }
  for (const key of ['stage', 'issue_type']) {
    if (!pyTruthy(upstream[key])) errors.push(`missing upstream.${key}`)
  }
  const issueType = upstream.issue_type
  if (pyTruthy(issueType) && !VALID_ISSUE_TYPES.has(pyStr(issueType))) {
    errors.push(`upstream.issue_type must be one of ${pyListRepr(SORTED_ISSUE_TYPES)}`)
  }
  const layer = pyTruthy(upstream.root_cause_layer) ? pyStr(upstream.root_cause_layer) : 'artifact'
  if (!VALID_ROOT_CAUSE_LAYERS.has(layer)) {
    errors.push(`upstream.root_cause_layer must be one of ${pyListRepr(SORTED_LAYERS)}`)
  }
  if (layer === 'tooling') {
    const toolingTargets = normalizeList(upstream.tooling_targets)
    if (toolingTargets.length === 0) {
      errors.push('missing upstream.tooling_targets (required when root_cause_layer=tooling)')
    }
    for (const target of toolingTargets) {
      const normalized = target.replaceAll('\\', '/')
      if (!TOOLING_TARGET_PREFIXES.some(prefix => normalized.includes(prefix))) {
        errors.push(
          `upstream.tooling_targets[${target}] must point under one of ${pyListRepr(TOOLING_PREFIXES_LIST)}`,
        )
      }
    }
  } else {
    if (normalizeList(upstream.artifacts).length === 0) errors.push('missing upstream.artifacts')
    if (normalizeList(upstream.item_ids).length === 0) errors.push('missing upstream.item_ids')
  }
  return errors
}

/**
 * Append a state-transition row to the UF history section.
 * @param body - UF body markdown.
 * @param oldStatus - previous status.
 * @param newStatus - new status.
 * @param command - command that triggered the transition.
 * @param summary - transition summary.
 * @returns updated body.
 */
export function appendHistory(
  body: string,
  oldStatus: string,
  newStatus: string,
  command: string,
  summary: string,
): string {
  const line = `| ${now()} | ${oldStatus} | ${newStatus} | ${command} | ${summary} |`
  const marker = '## 8. 追溯链'
  if (body.includes('## 7. 状态流转历史') && body.includes(marker)) {
    const index = body.indexOf(marker)
    const before = body.slice(0, index)
    const after = body.slice(index + marker.length)
    return `${before.trimEnd()}\n${line}\n\n${marker}${after}`
  }
  return `${body.trimEnd()}\n\n## 7. 状态流转历史\n\n`
    + `| 时间 | from | to | 命令 | 说明 |\n|------|------|----|------|------|\n${line}\n`
}

/**
 * Insert a record row into a UF body section.
 * @param body - UF body markdown.
 * @param sectionTitle - target section heading.
 * @param row - markdown table row.
 * @returns updated body.
 */
export function appendSectionRecord(body: string, sectionTitle: string, row: string): string {
  if (!body.includes(sectionTitle)) {
    return `${body.trimEnd()}\n\n${sectionTitle}\n\n${row}\n`
  }
  const start = body.indexOf(sectionTitle)
  const restStart = start + sectionTitle.length
  const rest = body.slice(restStart)
  const match = /\n## \d+\. /u.exec(rest)
  if (match === null) return `${body.trimEnd()}\n${row}\n`
  const insertAt = restStart + match.index
  return `${body.slice(0, insertAt).trimEnd()}\n${row}\n${body.slice(insertAt)}`
}

/** Marker opening the UF next-action block. */
export const NEXT_ACTION_BEGIN = '<!-- NEXT-ACTION:BEGIN -->'
/** Marker closing the UF next-action block. */
export const NEXT_ACTION_END = '<!-- NEXT-ACTION:END -->'

/**
 * Render the §9 next-action block content (without markers).
 * @param status - UF status.
 * @param feedbackId - UF id.
 * @param validationCommand - downstream validation command, when declared.
 * @returns rendered markdown block.
 */
export function renderNextAction(status: string, feedbackId: string, validationCommand = ''): string {
  let label: string
  let cmd: string
  if (status === 'open') {
    label = '上游修复完成后执行 —— 落 fixed'
    cmd = `/yxspec:feedback fix ${feedbackId}`
  } else if (status === 'verify_failed') {
    label = '上游二次修复完成后执行 —— 复落 fixed'
    cmd = `/yxspec:feedback fix ${feedbackId}`
  } else if (status === 'fixed') {
    const hint = validationCommand !== '' ? `（执行档将重跑 \`${validationCommand}\`）` : ''
    label = `修复已落，执行验证 —— 落 closed / verify_failed${hint}`
    cmd = `/yxspec:feedback verify ${feedbackId}`
  } else if (status === 'closed') {
    label = '已闭环（closed），无下一步'
    cmd = ''
  } else {
    label = `未知状态 ${status}，先查状态`
    cmd = `/yxspec:feedback status ${feedbackId}`
  }
  let block = `**▶ 当前下一步（status=${status}）**：${label}\n`
  if (cmd !== '') block += `\n\`\`\`bash\n${cmd}\n\`\`\`\n`
  return block
}

/**
 * Refresh the UF next-action block in place, leaving legacy UFs untouched.
 * @param body - UF body markdown.
 * @param status - UF status.
 * @param feedbackId - UF id.
 * @param validationCommand - downstream validation command, when declared.
 * @returns updated body.
 */
export function updateNextAction(
  body: string,
  status: string,
  feedbackId: string,
  validationCommand = '',
): string {
  if (!body.includes(NEXT_ACTION_BEGIN) || !body.includes(NEXT_ACTION_END)) return body
  const beginIndex = body.indexOf(NEXT_ACTION_BEGIN)
  const endIndex = body.indexOf(NEXT_ACTION_END)
  const pre = body.slice(0, beginIndex)
  const post = body.slice(endIndex + NEXT_ACTION_END.length)
  const newBlock = `${NEXT_ACTION_BEGIN}\n`
    + renderNextAction(status, feedbackId, validationCommand)
    + NEXT_ACTION_END
  return pre + newBlock + post
}

/**
 * Compute the next UF id for a date.
 * @param feedbackDir - feedback directory.
 * @param date - optional `YYYYMMDD` date prefix.
 * @returns next UF id.
 */
export function nextIdText(feedbackDir: string, date = ''): string {
  const prefix = `UF-${date !== '' ? date : todayId()}-`
  let maxSeq = 0
  for (const path of allUfFiles(feedbackDir)) {
    const stem = basename(path, extname(path))
    if (!stem.startsWith(prefix)) continue
    const lastDash = stem.lastIndexOf('-')
    if (lastDash < 0) continue
    const part = stem.slice(lastDash + 1)
    if (!/^[+-]?\d+$/u.test(part)) continue
    const value = Number.parseInt(part, 10)
    if (value > maxSeq) maxSeq = value
  }
  return `${prefix}${String(maxSeq + 1).padStart(3, '0')}`
}

/**
 * Validate the upstream feedback markdown template contract.
 * @param template - template path as provided by the caller.
 * @param cwd - workspace root used for relative path resolution.
 * @returns exit code and validation output.
 */
export function validateTemplateFile(
  template: string,
  cwd: string,
): { exitCode: number; output: string } {
  const pathAbs = isAbsolute(template) ? template : resolve(cwd, template)
  const errors: string[] = []
  if (!existsSync(pathAbs)) {
    errors.push(`template not found: ${template}`)
  } else {
    try {
      const text = readText(pathAbs)
      const [fm, body] = splitFrontmatter(text)
      const data = parseFrontmatter(fm)
      if (data.schema !== SCHEMA) errors.push(`frontmatter schema must be ${SCHEMA}`)
      for (const key of ['feedback_id', 'title', 'status', 'severity', 'created_at', 'updated_at']) {
        if (!Object.hasOwn(data, key)) errors.push(`missing frontmatter field: ${key}`)
      }
      for (let section = 1; section < 10; section += 1) {
        if (!body.includes(`## ${section}.`)) errors.push(`missing body section ## ${section}.`)
      }
      if (!body.includes(NEXT_ACTION_BEGIN) || !body.includes(NEXT_ACTION_END)) {
        errors.push('missing §9 NEXT-ACTION markers (<!-- NEXT-ACTION:BEGIN/END -->)')
      }
    } catch (error) {
      errors.push(errorMessage(error))
    }
  }
  if (errors.length > 0) {
    return {
      exitCode: 1,
      output: ['FAIL validate-template', ...errors.map(error => `- ${error}`)].join('\n'),
    }
  }
  return { exitCode: 0, output: 'OK validate-template' }
}

/* ------------------------------ CLI helpers ------------------------------ */

interface MutableArgs {
  command: string
  feedbackDir?: string | undefined
  repoRoot?: string | undefined
  template?: string | undefined
  feedbackId?: string | undefined
  id?: string | undefined
  date?: string | undefined
  open?: boolean | undefined
  blocking?: boolean | undefined
  stage?: string | undefined
  json?: boolean | undefined
  status?: string | undefined
  summary?: string | undefined
  fixedByCommand?: string | undefined
  fixedArtifact?: readonly string[] | undefined
  relatedCrId?: string | undefined
  planSummary?: string | undefined
  planApprovedAt?: string | undefined
  result?: string | undefined
  verifiedByCommand?: string | undefined
  evidence?: readonly string[] | undefined
}

/** Require common feedback-dir/repo-root arguments. */
function requireCommon(args: MutableArgs): { feedbackDir: string; repoRoot: string; error?: ScriptResult } {
  const missing: string[] = []
  if (!args.feedbackDir) missing.push('--feedback-dir')
  if (!args.repoRoot) missing.push('--repo-root')
  if (missing.length > 0) {
    return {
      feedbackDir: '',
      repoRoot: '',
      error: { exitCode: 2, output: `the following arguments are required: ${missing.join(', ')}` },
    }
  }
  return { feedbackDir: args.feedbackDir ?? '', repoRoot: args.repoRoot ?? '' }
}

/** Resolve the feedback id argument or alias. */
function resolveFeedbackId(args: MutableArgs): string {
  const feedbackId = (args.feedbackId ?? '') || (args.id ?? '')
  if (feedbackId === '') {
    throw new Error('feedback_id is required; pass positional UF-ID or --id UF-ID')
  }
  return feedbackId
}

/** Resolve a UF path for I/O and a raw display path. */
function ufPaths(
  feedbackId: string,
  rawFeedbackDir: string,
  cwd: string,
): { absPath: string; displayPath: string } {
  const displayPath = join(rawFeedbackDir, `${feedbackId}.md`)
  const absPath = isAbsolute(displayPath) ? displayPath : resolve(cwd, displayPath)
  return { absPath, displayPath }
}

/** Execute the `next-id` subcommand. */
function cmdNextId(args: MutableArgs, cwd: string): ScriptResult {
  const common = requireCommon(args)
  if (common.error !== undefined) return common.error
  const absDir = resolve(cwd, common.feedbackDir)
  return {
    exitCode: 0,
    output: nextIdText(absDir, args.date ?? ''),
  }
}

/** Execute the `validate-template` subcommand. */
function cmdValidateTemplate(args: MutableArgs, cwd: string): ScriptResult {
  if (!args.template) {
    return { exitCode: 2, output: 'the following arguments are required: --template' }
  }
  const result = validateTemplateFile(args.template, cwd)
  return { exitCode: result.exitCode, output: result.output }
}

/** Execute the `index` subcommand. */
function cmdIndex(args: MutableArgs, cwd: string): ScriptResult {
  const common = requireCommon(args)
  if (common.error !== undefined) return common.error
  const absDir = resolve(cwd, common.feedbackDir)
  const absRoot = resolve(cwd, common.repoRoot)
  const index = writeIndex(absDir, absRoot)
  return { exitCode: 0, output: JSON.stringify(index, null, 2), data: index }
}

/** Execute the `list` subcommand. */
function cmdList(args: MutableArgs, cwd: string): ScriptResult {
  const common = requireCommon(args)
  if (common.error !== undefined) return common.error
  const absDir = resolve(cwd, common.feedbackDir)
  const absRoot = resolve(cwd, common.repoRoot)
  let items: JsonRecord[] = allUfFiles(absDir).map(path => itemFromFile(path, absDir, absRoot))
  if (args.open === true) {
    items = items.filter(item => (
      typeof item.status === 'string' && ['open', 'fixed', 'verify_failed'].includes(item.status)
    ))
  }
  if (args.blocking === true) {
    items = items.filter(item => (
      item.status !== 'closed' && typeof item.severity === 'string' && BLOCKING_SEVERITIES.has(item.severity)
    ))
  }
  if (args.stage) {
    const stage = args.stage
    items = items.filter(item => (
      item.origin_stage === stage
      || item.upstream_stage === stage
      || (Array.isArray(item.blocked_stages) && item.blocked_stages.includes(stage))
    ))
  }
  if (args.json === true) {
    return { exitCode: 0, output: JSON.stringify(items, null, 2), data: items }
  }
  const lines = ['UF-ID | status | severity | origin | upstream | next']
  for (const item of items) {
    lines.push(
      `${pyStr(item.feedback_id)} | ${pyStr(item.status)} | ${pyStr(item.severity)} | `
      + `${pyStr(item.origin_stage)} | ${pyStr(item.upstream_stage)} | ${pyStr(item.recommended_command)}`,
    )
  }
  return { exitCode: 0, output: lines.join('\n'), data: items }
}

/** Execute the `status` subcommand. */
function cmdStatus(args: MutableArgs, cwd: string): ScriptResult {
  const common = requireCommon(args)
  if (common.error !== undefined) return common.error
  const feedbackId = resolveFeedbackId(args)
  const absDir = resolve(cwd, common.feedbackDir)
  const absRoot = resolve(cwd, common.repoRoot)
  const { absPath, displayPath } = ufPaths(feedbackId, common.feedbackDir, cwd)
  if (!existsSync(absPath)) {
    return { exitCode: 2, output: `not found: ${displayPath}` }
  }
  const [data] = loadUf(absPath)
  const item = itemFromFile(absPath, absDir, absRoot)
  if (args.json === true) {
    return { exitCode: 0, output: JSON.stringify(item, null, 2), data: item }
  }
  const lines = [
    JSON.stringify(data, null, 2),
    `next_action: ${pyStr(item.next_action)}`,
    `recommended_command: ${pyStr(item.recommended_command)}`,
  ]
  return { exitCode: 0, output: lines.join('\n'), data: data }
}

/** Execute the `validate` subcommand. */
function cmdValidate(args: MutableArgs, cwd: string): ScriptResult {
  const common = requireCommon(args)
  if (common.error !== undefined) return common.error
  const absDir = resolve(cwd, common.feedbackDir)
  const hasId = Boolean(args.feedbackId || args.id)
  const feedbackId = hasId ? resolveFeedbackId(args) : null
  const targets = feedbackId !== null
    ? [ufPaths(feedbackId, common.feedbackDir, cwd)]
    : allUfFiles(absDir).map(path => ({
      absPath: path,
      displayPath: join(common.feedbackDir, basename(path)),
    }))
  const errors: JsonRecord = {}
  for (const target of targets) {
    if (!existsSync(target.absPath)) {
      errors[target.displayPath] = ['file not found']
      continue
    }
    try {
      const [data] = loadUf(target.absPath)
      const fileErrors = validateUfData(data)
      if (fileErrors.length > 0) errors[target.displayPath] = fileErrors
    } catch (error) {
      errors[target.displayPath] = [errorMessage(error)]
    }
  }
  if (Object.keys(errors).length > 0) {
    return {
      exitCode: 1,
      output: `FAIL validate\n${JSON.stringify(errors, null, 2)}`,
      data: errors,
    }
  }
  return { exitCode: 0, output: 'OK validate' }
}

/** Execute the `set-status` subcommand. */
function cmdSetStatus(args: MutableArgs, cwd: string): ScriptResult {
  const common = requireCommon(args)
  if (common.error !== undefined) return common.error
  if (!args.status) return { exitCode: 2, output: 'the following arguments are required: status' }
  const feedbackId = resolveFeedbackId(args)
  const absDir = resolve(cwd, common.feedbackDir)
  const absRoot = resolve(cwd, common.repoRoot)
  const { absPath, displayPath } = ufPaths(feedbackId, common.feedbackDir, cwd)
  if (!existsSync(absPath)) return { exitCode: 2, output: `not found: ${displayPath}` }
  const [data, bodyBefore] = loadUf(absPath)
  const old = pyStr(data.status)
  const newStatus = args.status
  try {
    validateTransition(old, newStatus)
  } catch (error) {
    return { exitCode: 1, output: errorMessage(error) }
  }
  data.status = newStatus
  data.updated_at = now()
  let body = appendHistory(bodyBefore, old, newStatus, 'scan_feedback.py set-status', args.summary || '状态流转')
  const downstream = isRecord(data.downstream) ? data.downstream : {}
  body = updateNextAction(body, newStatus, feedbackId, pyStr(fieldGet(downstream, 'validation_command', '')))
  saveUf(absPath, data, body)
  const index = writeIndex(absDir, absRoot)
  if (args.json === true) {
    const payload = {
      ok: true,
      feedback_id: feedbackId,
      from: old,
      to: newStatus,
      next_action: nextAction(newStatus, feedbackId)[0],
      uf_count: Array.isArray(index.items) ? index.items.length : 0,
    }
    return { exitCode: 0, output: JSON.stringify(payload, null, 2), data: payload }
  }
  return { exitCode: 0, output: `OK ${feedbackId}: ${old} -> ${newStatus}` }
}

/** Execute the `record-fix` subcommand. */
function cmdRecordFix(args: MutableArgs, cwd: string): ScriptResult {
  const fixedArtifacts = args.fixedArtifact ?? []
  if (fixedArtifacts.length === 0) {
    return { exitCode: 2, output: 'record-fix requires at least one --fixed-artifact' }
  }
  const common = requireCommon(args)
  if (common.error !== undefined) return common.error
  const summary = args.summary ?? ''
  const missing: string[] = []
  if (!args.fixedByCommand) missing.push('--fixed-by-command')
  if (!summary) missing.push('--summary')
  if (missing.length > 0) {
    return { exitCode: 2, output: `the following arguments are required: ${missing.join(', ')}` }
  }
  const feedbackId = resolveFeedbackId(args)
  const absDir = resolve(cwd, common.feedbackDir)
  const absRoot = resolve(cwd, common.repoRoot)
  const { absPath, displayPath } = ufPaths(feedbackId, common.feedbackDir, cwd)
  if (!existsSync(absPath)) return { exitCode: 2, output: `not found: ${displayPath}` }
  const [data, bodyBefore] = loadUf(absPath)
  const old = pyStr(data.status)
  try {
    validateTransition(old, 'fixed')
  } catch (error) {
    return { exitCode: 1, output: errorMessage(error) }
  }
  if (!isRecord(data.fix)) data.fix = {}
  const fix = data.fix
  if (!isRecord(fix)) return { exitCode: 1, output: 'fix section is not an object' }
  const fixedAt = now()
  fix.fixed_at = fixedAt
  fix.fixed_by_command = args.fixedByCommand
  fix.fixed_artifacts = [...fixedArtifacts]
  fix.summary = summary
  fix.related_cr_id = args.relatedCrId || fieldGet(fix, 'related_cr_id', '')
  if (args.planApprovedAt) {
    fix.plan_approved_at = args.planApprovedAt
  } else if (args.planSummary) {
    fix.plan_approved_at = now()
  } else {
    fix.plan_approved_at = fieldGet(fix, 'plan_approved_at', '')
  }
  if (args.planSummary) {
    fix.plan_summary = args.planSummary
  } else {
    fix.plan_summary = fieldGet(fix, 'plan_summary', '')
  }
  data.status = 'fixed'
  data.updated_at = now()
  const row = `| ${pyStr(fix.fixed_at)} | ${args.fixedByCommand} | ${fixedArtifacts.join(', ')} | `
    + `${pyStr(fix.plan_approved_at)} | ${pyStr(fix.related_cr_id)} | ${summary} |`
  let body = appendSectionRecord(bodyBefore, '## 5. 上游修复记录', row)
  body = appendHistory(body, old, 'fixed', '/yxspec:feedback fix', summary)
  const downstream = isRecord(data.downstream) ? data.downstream : {}
  body = updateNextAction(body, 'fixed', feedbackId, pyStr(fieldGet(downstream, 'validation_command', '')))
  saveUf(absPath, data, body)
  const index = writeIndex(absDir, absRoot)
  if (args.json === true) {
    const payload = {
      ok: true,
      feedback_id: feedbackId,
      from: old,
      to: 'fixed',
      fixed_artifacts: [...fixedArtifacts],
      plan_approved_at: fieldGet(fix, 'plan_approved_at', ''),
      next_action: nextAction('fixed', feedbackId)[0],
      uf_count: Array.isArray(index.items) ? index.items.length : 0,
    }
    return { exitCode: 0, output: JSON.stringify(payload, null, 2), data: payload }
  }
  return { exitCode: 0, output: `OK ${feedbackId}: ${old} -> fixed` }
}

/** Execute the `record-verify` subcommand. */
function cmdRecordVerify(args: MutableArgs, cwd: string): ScriptResult {
  const evidence = args.evidence ?? []
  if (evidence.length === 0) {
    return {
      exitCode: 2,
      output: 'record-verify requires at least one --evidence for both pass and fail results',
    }
  }
  const common = requireCommon(args)
  if (common.error !== undefined) return common.error
  const missing: string[] = []
  if (!args.result) missing.push('--result')
  if (!args.verifiedByCommand) missing.push('--verified-by-command')
  if (missing.length > 0) {
    return { exitCode: 2, output: `the following arguments are required: ${missing.join(', ')}` }
  }
  const feedbackId = resolveFeedbackId(args)
  const absDir = resolve(cwd, common.feedbackDir)
  const absRoot = resolve(cwd, common.repoRoot)
  const { absPath, displayPath } = ufPaths(feedbackId, common.feedbackDir, cwd)
  if (!existsSync(absPath)) return { exitCode: 2, output: `not found: ${displayPath}` }
  const [data, bodyBefore] = loadUf(absPath)
  const old = pyStr(data.status)
  const result = args.result
  const newStatus = result === 'pass' ? 'closed' : 'verify_failed'
  try {
    validateTransition(old, newStatus)
  } catch (error) {
    return { exitCode: 1, output: errorMessage(error) }
  }
  if (!isRecord(data.verification)) data.verification = {}
  const verification = data.verification
  if (!isRecord(verification)) return { exitCode: 1, output: 'verification section is not an object' }
  const verifiedAt = now()
  verification.verified_at = verifiedAt
  verification.verified_by_command = args.verifiedByCommand
  verification.evidence = [...evidence]
  verification.result = result
  data.status = newStatus
  data.updated_at = now()
  const summary = args.summary || (result === 'pass' ? '验证通过' : '验证失败')
  const row = `| ${pyStr(verification.verified_at)} | ${args.verifiedByCommand} | ${result} | `
    + `${evidence.join(', ')} | ${summary} |`
  let body = appendSectionRecord(bodyBefore, '## 6. 下游验证记录', row)
  body = appendHistory(body, old, newStatus, '/yxspec:feedback verify', summary)
  const downstream = isRecord(data.downstream) ? data.downstream : {}
  body = updateNextAction(body, newStatus, feedbackId, pyStr(fieldGet(downstream, 'validation_command', '')))
  saveUf(absPath, data, body)
  const index = writeIndex(absDir, absRoot)
  if (args.json === true) {
    const payload = {
      ok: true,
      feedback_id: feedbackId,
      from: old,
      to: newStatus,
      result,
      evidence: [...evidence],
      next_action: nextAction(newStatus, feedbackId)[0],
      uf_count: Array.isArray(index.items) ? index.items.length : 0,
    }
    return { exitCode: 0, output: JSON.stringify(payload, null, 2), data: payload }
  }
  return { exitCode: 0, output: `OK ${feedbackId}: ${old} -> ${newStatus}` }
}

/** Subcommands accepted by {@link run}. */
export const FEEDBACK_OPS_COMMANDS = [
  'next-id',
  'validate-template',
  'index',
  'list',
  'status',
  'validate',
  'set-status',
  'record-fix',
  'record-verify',
] as const

/** Model-facing description of the feedback operations tool. */
export const description = 'Scan and update YXSpec upstream feedback UF files'

/** Operation parameters mirroring the original `feedback_ops.py` subcommands and flags. */
export const parameters = {
  command: {
    type: 'string',
    enum: [...FEEDBACK_OPS_COMMANDS],
    required: true,
    description: 'feedback_ops subcommand to run.',
  },
  feedbackDir: {
    type: 'string',
    description: 'Feedback directory (project/feedback).',
  },
  repoRoot: {
    type: 'string',
    description: 'Workspace root (index file field derives from it).',
  },
  template: {
    type: 'string',
    description: 'Template path (validate-template).',
  },
  feedbackId: {
    type: 'string',
    description: 'UF ID (positional).',
  },
  id: {
    type: 'string',
    description: 'UF ID (alias of positional).',
  },
  date: {
    type: 'string',
    description: 'YYYYMMDD date prefix; default today (next-id).',
  },
  open: {
    type: 'boolean',
    description: 'Show non-closed items (list).',
  },
  blocking: {
    type: 'boolean',
    description: 'Show blocking/major non-closed items (list).',
  },
  stage: {
    type: 'string',
    description: 'Filter by origin/upstream/blocked stage (list).',
  },
  json: {
    type: 'boolean',
    description: 'Print JSON output.',
  },
  status: {
    type: 'string',
    enum: SORTED_STATUSES,
    description: 'Target status (set-status).',
  },
  summary: {
    type: 'string',
    description: 'Transition summary/notes (set-status / record-fix / record-verify).',
  },
  fixedByCommand: {
    type: 'string',
    description: 'Command that performed the fix (record-fix).',
  },
  fixedArtifact: {
    type: 'array',
    items: { type: 'string' },
    description: 'Fixed artifact path; repeat for multiple artifacts (record-fix).',
  },
  relatedCrId: {
    type: 'string',
    description: 'Related change-request id (record-fix).',
  },
  planSummary: {
    type: 'string',
    description: 'Approved tooling modification plan summary (record-fix).',
  },
  planApprovedAt: {
    type: 'string',
    description: 'Tooling plan approval timestamp YYYY-MM-DD HH:mm:ss (record-fix).',
  },
  result: {
    type: 'string',
    enum: ['pass', 'fail'],
    description: 'Verification result (record-verify).',
  },
  verifiedByCommand: {
    type: 'string',
    description: 'Command that performed verification (record-verify).',
  },
  evidence: {
    type: 'array',
    items: { type: 'string' },
    description: 'Verification evidence path or text; repeat for multiple items (record-verify).',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run one feedback_ops subcommand.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, output, and optional structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const mutable: MutableArgs = args
  try {
    switch (mutable.command) {
      case 'next-id':
        return cmdNextId(mutable, ctx.cwd)
      case 'validate-template':
        return cmdValidateTemplate(mutable, ctx.cwd)
      case 'index':
        return cmdIndex(mutable, ctx.cwd)
      case 'list':
        return cmdList(mutable, ctx.cwd)
      case 'status':
        return cmdStatus(mutable, ctx.cwd)
      case 'validate':
        return cmdValidate(mutable, ctx.cwd)
      case 'set-status':
        return cmdSetStatus(mutable, ctx.cwd)
      case 'record-fix':
        return cmdRecordFix(mutable, ctx.cwd)
      case 'record-verify':
        return cmdRecordVerify(mutable, ctx.cwd)
      default:
        return {
          exitCode: 1,
          output: pyJsonCompact({ error: `unknown command: ${mutable.command}` }),
        }
    }
  } catch (error) {
    return { exitCode: 1, output: `error: ${errorMessage(error)}` }
  }
}
