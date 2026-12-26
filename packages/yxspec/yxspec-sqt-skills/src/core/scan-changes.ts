/**
 * Scan YXSpec change requests (CR) and impact stubs to build indexes, snapshots,
 * listings, and validation reports.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/core/scan-changes
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, normalize, relative, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** Index schema identifier written to `changes-index.json`. */
export const INDEX_SCHEMA = 'yxspec.change-index/v1'
/** Accepted CR statuses. */
export const VALID_CR_STATUSES: readonly string[] = ['open', 'in_progress', 'closed']
/** Accepted impact-stub statuses. */
export const VALID_STUB_STATUSES: readonly string[] = ['pending', 'done']
/** Stage directories that own impact stubs. */
export const STAGE_DIRS: ReadonlySet<string> = new Set(['prd', 'sys', 'sw-srs', 'sw-arch', 'sqt-tr', 'sqt-tc', 'sqt-tp'])
const CR_DIR_RE = /^cr-\d{8}-\d{3}$/
const CR_ID_RE = /^CR-\d{8}-\d{3}$/

/** Frontmatter value produced by the lightweight parser. */
export type FrontmatterValue = string | boolean | (string | boolean)[]

/** One CR stub entry. */
export interface CrStub {
  /** Stage directory name. */
  stage: string
  /** Repository-relative stub path. */
  path: string
  /** Stub status (`pending` / `done`). */
  status: string
}

/** One pending-stage reference inside a CR index item. */
export interface PendingStub {
  /** Stage directory name. */
  stage: string
  /** Repository-relative stub path. */
  path: string
}

/** One CR index item. */
export interface CrItem {
  /** CR identifier. */
  cr_id: string
  /** CR folder name. */
  folder: string
  /** CR title. */
  title: string
  /** CR status. */
  status: string
  /** Change type. */
  change_type: string
  /** Affected stages. */
  affected_stages: string[]
  /** Discovered stage stubs. */
  stubs: CrStub[]
  /** Stubs not yet done. */
  pending_stubs: PendingStub[]
  /** Creation date. */
  created_date: string
  /** Repository-relative CR document path. */
  cr_doc: string
  /** Parse failure detail on invalid items. */
  error?: string
}

/** Generated change index document. */
export interface CrIndex {
  /** Index schema identifier. */
  schema: string
  /** Generation timestamp. */
  generated_at: string
  /** CR entries. */
  items: CrItem[]
}

/** Machine-readable snapshot entry for one CR. */
export interface CrSnapshot {
  /** CR identifier. */
  cr_id: string
  /** CR title. */
  title: string
  /** CR status. */
  status: string
  /** Change type. */
  change_type: string
  /** Affected stages. */
  affected_stages: string[]
  /** Pending stubs. */
  pending_stubs: PendingStub[]
  /** Creation date. */
  created_date: string
  /** Repository-relative CR document path. */
  cr_doc: string
}

/* jscpd:ignore-start -- Python-compatible formatting helpers. */

/** Render a string as Python `repr` does. */
function pyRepr(value: string): string {
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'"
  let out = ''
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0
    if (character === '\\') out += '\\\\'
    else if (character === quote) out += `\\${quote}`
    else if (character === '\n') out += '\\n'
    else if (character === '\r') out += '\\r'
    else if (character === '\t') out += '\\t'
    else if (code < 0x20 || code === 0x7f) out += `\\x${code.toString(16).padStart(2, '0')}`
    else out += character
  }
  return `${quote}${out}${quote}`
}

/** Render a Python tuple literal for status-list diagnostics. */
function tupleRepr(values: readonly string[]): string {
  return `(${values.map(value => pyRepr(value)).join(', ')})`
}

/** Read the message text of a thrown value. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/* jscpd:ignore-end */

/** Python truthiness for parsed frontmatter values. */
function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false
  if (value === 0 || value === '') return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/** Convert one frontmatter scalar to Python `str(...)`. */
function scalarText(value: string | boolean): string {
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  return value
}

/** Convert an optional frontmatter value using Python `str(value or fallback)`. */
function frontmatterText(value: FrontmatterValue | undefined, fallback: string): string {
  if (!pyTruthy(value)) return fallback
  if (value === undefined) return fallback
  if (Array.isArray(value)) return `[${value.map(item => pyRepr(scalarText(item))).join(', ')}]`
  return scalarText(value)
}

/**
 * Current local timestamp formatted as `YYYY-MM-DD HH:MM:SS`.
 * @returns local timestamp string.
 */
export function now(): string {
  const date = new Date()
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/** Whether a path exists as a directory. */
function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch (_error) {
    // Missing or inaccessible paths are not directories.
    return false
  }
}

/**
 * Find the nearest ancestor containing both `project/` and `yxspec`.
 * @param cwd - starting workspace directory.
 * @returns repository root, or resolved cwd when no ancestor matches.
 */
export function repoRootFromCwd(cwd: string): string {
  const current = resolve(cwd)
  let candidate = current
  for (;;) {
    if (isDirectory(join(candidate, 'project')) && existsSync(join(candidate, 'yxspec'))) {
      return candidate
    }
    const parent = dirname(candidate)
    if (parent === candidate) return current
    candidate = parent
  }
}

/**
 * Default changes directory for a workspace.
 * @param cwd - starting workspace directory.
 * @returns `<repoRoot>/project/changes`.
 */
export function defaultChangesDir(cwd: string): string {
  return join(repoRootFromCwd(cwd), 'project', 'changes')
}

/**
 * Default specs directory for a workspace.
 * @param cwd - starting workspace directory.
 * @returns `<repoRoot>/project/specs`.
 */
export function defaultSpecsDir(cwd: string): string {
  return join(repoRootFromCwd(cwd), 'project', 'specs')
}

/** Format a path relative to the repository root when inside it. */
function relPath(path: string, repoRoot: string): string {
  const rel = relative(repoRoot, path)
  if (rel === '') return '.'
  if (rel === '..' || rel.startsWith('..\\') || rel.startsWith('../') || isAbsolute(rel)) return path
  return rel
}

/**
 * Read text with universal newline normalization.
 * @param path - file to read.
 * @returns file contents.
 */
export function readText(path: string): string {
  return readFileSync(path, 'utf8').replace(/\r\n?/g, '\n')
}

/**
 * Write UTF-8 text, creating missing parent directories.
 * @param path - destination file.
 * @param text - contents to write.
 */
export function writeText(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text, 'utf8')
}

/** Parse a scalar frontmatter value. */
function parseScalar(raw: string): string | boolean {
  let value = raw.trim()
  if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value[value.length - 1] === value[0]) {
    value = value.slice(1, -1)
  }
  const lower = value.toLowerCase()
  if (lower === 'true' || lower === 'false') return lower === 'true'
  if (lower === 'null' || lower === '~' || lower === 'none') return ''
  return value
}

/**
 * Parse flat scalar and block-list YAML frontmatter.
 * @param fm - frontmatter body without delimiters.
 * @returns parsed key/value map.
 */
export function parseFrontmatter(fm: string): Record<string, FrontmatterValue> {
  const data: Record<string, FrontmatterValue> = {}
  let currentKey: string | null = null
  for (const line of fm.split('\n')) {
    if (line.trim().length === 0 || line.trim().startsWith('#')) continue
    const keyMatch = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line)
    if (keyMatch !== null) {
      const key = keyMatch[1] ?? ''
      const value = keyMatch[2] ?? ''
      currentKey = key
      data[key] = value.trim().length === 0 ? [] : parseScalar(value)
      continue
    }
    const listMatch = /^\s*-\s+(.*)$/.exec(line)
    if (listMatch !== null && currentKey !== null) {
      const existing = data[currentKey]
      if (!Array.isArray(existing)) data[currentKey] = []
      const bucket = data[currentKey]
      if (Array.isArray(bucket)) bucket.push(parseScalar(listMatch[1] ?? ''))
    }
  }
  return data
}

/**
 * Split YAML frontmatter from the Markdown body.
 * @param text - full Markdown text.
 * @returns tuple of parsed frontmatter and body.
 */
export function splitFrontmatter(text: string): [Record<string, FrontmatterValue>, string] {
  if (!text.startsWith('---')) return [{}, text]
  const end = text.indexOf('\n---', 3)
  if (end < 0) return [{}, text]
  const fm = text.slice(3, end).replace(/^\n+|\n+$/g, '')
  const body = text.slice(end + 4).replace(/^\n+/, '')
  return [parseFrontmatter(fm), body]
}

/**
 * Normalize a frontmatter list value into non-empty strings.
 * @param value - scalar, boolean, or list frontmatter value.
 * @returns trimmed non-empty entries.
 */
export function normalizeList(value: FrontmatterValue | undefined): string[] {
  if (!pyTruthy(value)) return []
  if (Array.isArray(value)) {
    return value
      .map(item => scalarText(item).trim())
      .filter(item => item.length > 0)
  }
  if (value === undefined) return []
  let text = scalarText(value).trim()
  if (text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1)
  return text.split(/[,;]/).map(item => item.trim()).filter(item => item.length > 0)
}

/**
 * List CR directories in sorted order.
 * @param changesDir - changes root directory.
 * @returns absolute CR directory paths.
 */
export function allCrDirs(changesDir: string): string[] {
  if (!isDirectory(changesDir)) return []
  return readdirSync(changesDir, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && CR_DIR_RE.test(entry.name))
    .map(entry => entry.name)
    .sort()
    .map(name => join(changesDir, name))
}

/**
 * Compute the CR document path for one CR directory.
 * @param crDir - CR folder path.
 * @returns expected `<crDir>/<folder>.md` path.
 */
export function crDocPath(crDir: string): string {
  const folder = basename(crDir)
  return join(crDir, `${folder}.md`)
}

/**
 * Scan stage impact stubs for one CR folder.
 * @param folder - CR folder name.
 * @param specsDir - resolved specs root directory.
 * @param repoRoot - repository root for relative paths.
 * @returns discovered stubs in stage-name order.
 */
export function scanStubs(folder: string, specsDir: string, repoRoot: string): CrStub[] {
  const stubs: CrStub[] = []
  if (!isDirectory(specsDir)) return stubs
  const stageNames = readdirSync(specsDir, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && STAGE_DIRS.has(entry.name))
    .map(entry => entry.name)
    .sort()
  for (const stage of stageNames) {
    const stageDir = join(specsDir, stage)
    const stubFile = join(stageDir, folder, `${folder}-impact.md`)
    if (!existsSync(stubFile)) continue
    let status = 'pending'
    try {
      const [fm] = splitFrontmatter(readText(stubFile))
      status = frontmatterText(fm['status'], 'pending').trim() || 'pending'
    } catch (_error) {
      // Unreadable or malformed stubs stay pending.
      status = 'pending'
    }
    stubs.push({ stage, path: relPath(stubFile, repoRoot), status })
  }
  return stubs
}

/**
 * Build one CR item from a CR directory.
 * @param crDir - CR folder path.
 * @param specsDir - resolved specs root directory.
 * @param repoRoot - repository root for relative paths.
 * @returns normalized CR item.
 */
export function itemFromCr(crDir: string, specsDir: string, repoRoot: string): CrItem {
  const doc = crDocPath(crDir)
  let fm: Record<string, FrontmatterValue> = {}
  if (existsSync(doc)) {
    try {
      const [parsed] = splitFrontmatter(readText(doc))
      fm = parsed
    } catch (_error) {
      // Unreadable CR documents fall back to empty frontmatter.
      fm = {}
    }
  }
  const folder = basename(crDir)
  const crId = frontmatterText(fm['cr_id'], folder).trim()
  const status = frontmatterText(fm['status'], 'open').trim() || 'open'
  const stubs = scanStubs(folder, specsDir, repoRoot)
  let affected = normalizeList(fm['affected_stages'])
  if (affected.length === 0) affected = stubs.map(stub => stub.stage)
  const title = frontmatterText(fm['title'], '').trim()
  const changeType = frontmatterText(fm['change_type'], '').trim()
  const createdRaw = pyTruthy(fm['date']) ? fm['date'] : fm['created_at']
  const createdDate = frontmatterText(createdRaw, '').trim()
  return {
    cr_id: crId,
    folder,
    title,
    status,
    change_type: changeType,
    affected_stages: affected,
    stubs,
    pending_stubs: stubs
      .filter(stub => stub.status !== 'done')
      .map(stub => ({ stage: stub.stage, path: stub.path })),
    created_date: createdDate,
    cr_doc: existsSync(doc) ? relPath(doc, repoRoot) : '',
  }
}

/**
 * Build the full change index.
 * @param changesDir - resolved changes directory.
 * @param specsDir - resolved specs directory.
 * @param repoRoot - repository root for relative paths.
 * @returns generated index.
 */
export function buildIndex(changesDir: string, specsDir: string, repoRoot: string): CrIndex {
  const items: CrItem[] = []
  for (const dir of allCrDirs(changesDir)) {
    try {
      items.push(itemFromCr(dir, specsDir, repoRoot))
    } catch (error) {
      const folder = basename(dir)
      items.push({
        cr_id: folder,
        folder,
        status: 'invalid',
        title: '',
        change_type: '',
        affected_stages: [],
        stubs: [],
        pending_stubs: [],
        created_date: '',
        cr_doc: '',
        error: errorMessage(error),
      })
    }
  }
  return { schema: INDEX_SCHEMA, generated_at: now(), items }
}

/**
 * Validate one CR item's identifiers and statuses.
 * @param item - CR index item.
 * @returns validation error messages.
 */
export function validateItem(item: CrItem): string[] {
  const errors: string[] = []
  const crId = item.cr_id
  if (!CR_ID_RE.test(crId) && !CR_DIR_RE.test(crId)) {
    errors.push(`cr_id 不合规（期望 CR-YYYYMMDD-NNN 或 cr-yyyymmdd-nnn）：${crId}`)
  }
  if (item.status.length > 0 && !VALID_CR_STATUSES.includes(item.status)) {
    errors.push(`status 非法（${tupleRepr(VALID_CR_STATUSES)}）：${item.status}`)
  }
  for (const stub of item.stubs) {
    if (stub.status.length > 0 && !VALID_STUB_STATUSES.includes(stub.status)) {
      errors.push(`stub status 非法（${tupleRepr(VALID_STUB_STATUSES)}）：${stub.stage}=${stub.status}`)
    }
  }
  return errors
}

/**
 * Render the human-readable CR index Markdown table.
 * @param index - change index.
 * @returns Markdown document ending with a newline.
 */
export function renderCrIndexMd(index: CrIndex): string {
  const lines = [
    '# 变更请求总索引（CR Index）',
    '',
    '> 由变更管理流程经 ``scan_changes.py index`` 自动维护，每行一个 CR。请勿手动编辑本表。',
    '> 重建：``python3 <本包 scripts 目录>/scan_changes.py index``（以实际安装位置为准）',
    '',
    '| CR-ID | 标题/概述 | 类型 | 状态 | 影响阶段 | pending stub | 创建日期 | CR 文档 |',
    '|-------|----------|------|------|----------|-------------|----------|---------|',
  ]
  for (const item of index.items) {
    if (item.status === 'invalid') {
      lines.push(`| ${item.folder} | _（解析失败）_ | — | invalid | — | — | — | ${item.error ?? ''} |`)
      continue
    }
    const pending = item.pending_stubs.map(stub => `${stub.stage}(${stub.path})`).join('; ') || '—'
    const stages = item.affected_stages.join(';') || '—'
    const link = item.folder.length > 0
      ? `[${item.cr_id}](./${item.folder}/${item.folder}.md)`
      : item.cr_id
    lines.push(
      `| ${item.cr_id} | ${item.title || '—'} | ${item.change_type || '—'} | ${item.status} | `
      + `${stages} | ${pending} | ${item.created_date || '—'} | ${link} |`,
    )
  }
  return `${lines.join('\n')}\n`
}

/**
 * Project items into machine-readable change requests.
 * @param index - change index.
 * @returns snapshot entries excluding invalid items.
 */
export function buildSnapshot(index: CrIndex): CrSnapshot[] {
  const out: CrSnapshot[] = []
  for (const item of index.items) {
    if (item.status === 'invalid') continue
    out.push({
      cr_id: item.cr_id,
      title: item.title,
      status: item.status,
      change_type: item.change_type,
      affected_stages: item.affected_stages,
      pending_stubs: item.pending_stubs,
      created_date: item.created_date,
      cr_doc: item.cr_doc,
    })
  }
  return out
}

/**
 * Write `changes-index.json` and `cr_index.md`, returning the index.
 * @param changesDir - resolved changes directory.
 * @param specsDir - resolved specs directory.
 * @param repoRoot - repository root for relative paths.
 * @returns generated index written to disk.
 */
export function writeIndex(changesDir: string, specsDir: string, repoRoot: string): CrIndex {
  const index = buildIndex(changesDir, specsDir, repoRoot)
  writeText(join(changesDir, 'changes-index.json'), `${JSON.stringify(index, null, 2)}\n`)
  writeText(join(changesDir, 'cr_index.md'), renderCrIndexMd(index))
  return index
}

/** Model-facing description of the CR scanner. */
export const description = 'Scan YXSpec change requests and impact stubs: rebuild cr_index.md plus '
  + 'changes-index.json, print a change_requests snapshot, list CRs, or validate frontmatter.'

/** Operation parameters mirroring the original `scan_changes.py` CLI flags. */
export const parameters = {
  command: {
    type: 'string',
    required: true,
    enum: ['index', 'snapshot', 'list', 'validate'],
    description: 'Subcommand to execute.',
  },
  changesDir: {
    type: 'string',
    description: 'Changes directory (default project/changes).',
  },
  specsDir: {
    type: 'string',
    description: 'Specs directory (default project/specs).',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is already JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the change-request scanner subcommand.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, text/JSON output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const cwd = ctx.cwd
  const repoRoot = repoRootFromCwd(cwd)
  const defaultChanges = join(repoRoot, 'project', 'changes')
  const defaultSpecs = join(repoRoot, 'project', 'specs')
  const displayChanges = args.changesDir === undefined ? defaultChanges : args.changesDir
  const displaySpecs = args.specsDir === undefined ? defaultSpecs : args.specsDir
  const changesDir = resolve(cwd, displayChanges)
  const specsDir = resolve(cwd, displaySpecs)

  if (args.command === 'index') {
    const index = writeIndex(changesDir, specsDir, repoRoot)
    const target = normalize(join(displayChanges, 'cr_index.md'))
    const output = `indexed ${index.items.length} CR(s) → ${target} + changes-index.json`
    return { exitCode: 0, output, data: index }
  }

  if (args.command === 'snapshot') {
    const index = buildIndex(changesDir, specsDir, repoRoot)
    const snapshot = buildSnapshot(index)
    return { exitCode: 0, output: JSON.stringify(snapshot, null, 2), data: snapshot }
  }

  if (args.command === 'list') {
    const index = buildIndex(changesDir, specsDir, repoRoot)
    if (index.items.length === 0) return { exitCode: 0, output: '(no CR)', data: index.items }
    const lines = index.items.map((item) => {
      const pending = String(item.pending_stubs.length).padEnd(2)
      const stages = item.affected_stages.join(',')
      return `${item.cr_id.padEnd(20)} ${item.status.padEnd(12)} `
        + `pend=${pending} [${stages}]  ${item.title}`
    })
    return { exitCode: 0, output: lines.join('\n'), data: index.items }
  }

  const index = buildIndex(changesDir, specsDir, repoRoot)
  const lines: string[] = []
  let errorCount = 0
  for (const item of index.items) {
    for (const error of validateItem(item)) {
      lines.push(`${item.cr_id}: ${error}`)
      errorCount += 1
    }
  }
  if (errorCount === 0) lines.push(`OK: ${index.items.length} CR(s) valid`)
  const payload = { ok: errorCount === 0, total: index.items.length, errors: errorCount }
  return { exitCode: errorCount === 0 ? 0 : 1, output: lines.join('\n'), data: payload }
}
