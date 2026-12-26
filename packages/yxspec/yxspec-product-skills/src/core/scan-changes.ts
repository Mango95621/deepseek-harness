/**
 * Scan YXSpec change requests (CR): build and index CR frontmatter plus specs
 * impact stubs, print snapshots/lists, and validate CR and stub statuses.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/core/scan-changes
 */

import { existsSync, readdirSync } from 'node:fs'
import { basename, join, relative, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  errorMessage,
  isBelow,
  isDir,
  nowStamp,
  pyStr,
  pyTruthy,
  pyTuple,
  readText,
  splitLines,
  writeText,
} from '../scripts/sys-arch/helpers.ts'
import type { JsonRecord } from '../scripts/sys-arch/helpers.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** Schema tag written into `changes-index.json`. */
export const INDEX_SCHEMA = 'yxspec.change-index/v1'
/** Allowed CR frontmatter `status` values. */
export const VALID_CR_STATUSES = ['open', 'in_progress', 'closed'] as const
/** Allowed stub frontmatter `status` values. */
export const VALID_STUB_STATUSES = ['pending', 'done'] as const
/** Specs-owning stage directories that can carry impact stubs. */
export const STAGE_DIRS = ['prd', 'sys', 'sw-srs', 'sw-arch', 'sqt-tr', 'sqt-tc', 'sqt-tp'] as const
/** CR directory name pattern. */
export const CR_DIR_RE = /^cr-\d{8}-\d{3}$/

const CR_ID_RE = /^CR-\d{8}-\d{3}$/

/** One impact stub found under a specs stage directory. */
export interface CrStub {
  /** Specs-owning stage token. */
  stage: string
  /** Stub path relative to the repository root. */
  path: string
  /** Frontmatter status (`pending` or `done`). */
  status: string
}

/** One CR item in `changes-index.json`. */
export interface CrItem {
  /** CR identifier from frontmatter or folder name. */
  cr_id: string
  /** CR directory name. */
  folder: string
  /** CR title from frontmatter. */
  title: string
  /** CR status (`open`, `in_progress`, `closed`, or `invalid`). */
  status: string
  /** Change type from frontmatter. */
  change_type: string
  /** Affected specs-owning stage tokens. */
  affected_stages: string[]
  /** Discovered impact stubs. */
  stubs: CrStub[]
  /** Stubs still pending. */
  pending_stubs: Array<{ stage: string; path: string }>
  /** Creation date from frontmatter. */
  created_date: string
  /** CR document path relative to the repository root. */
  cr_doc: string
  /** Parse failure detail for invalid CR entries. */
  error?: string
}

/** Complete `changes-index.json` document. */
export interface CrIndex {
  /** Index schema tag. */
  schema: string
  /** Generation timestamp. */
  generated_at: string
  /** Indexed CR entries. */
  items: CrItem[]
}

/** Machine-readable snapshot entry consumed by `next_decision`. */
export interface CrSnapshotItem {
  /** CR identifier. */
  cr_id: string
  /** CR title. */
  title: string
  /** CR status. */
  status: string
  /** Change type. */
  change_type: string
  /** Affected stage tokens. */
  affected_stages: string[]
  /** Pending stub descriptors. */
  pending_stubs: Array<{ stage: string; path: string }>
  /** Creation date. */
  created_date: string
  /** CR document path. */
  cr_doc: string
}

/** Combined validate output expected by callers that inspect streams. */
export interface CrValidateResult {
  /** Process-style exit code. */
  exitCode: number
  /** Lines printed to stdout. */
  stdout: string
  /** Lines printed to stderr. */
  stderr: string
}

/** Frontmatter split result. */
export interface FrontmatterSplit {
  /** Parsed frontmatter fields. */
  data: JsonRecord
  /** Document body after the closing delimiter. */
  body: string
}

/**
 * Find the repository root by walking up from `cwd` for a directory containing both `project/` and `yxspec`.
 * @param cwd - starting directory.
 * @returns the repository root, or `cwd` when no ancestor matches.
 */
export function repoRootFromCwd(cwd: string): string {
  let current = resolve(cwd)
  for (;;) {
    if (isDir(join(current, 'project')) && existsSync(join(current, 'yxspec'))) return current
    const parent = resolve(current, '..')
    if (parent === current) return resolve(cwd)
    current = parent
  }
}

/**
 * Default `project/changes` directory for the repository containing `cwd`.
 * @param cwd - starting directory.
 * @returns the default changes directory.
 */
export function defaultChangesDir(cwd: string): string {
  return join(repoRootFromCwd(cwd), 'project', 'changes')
}

/**
 * Default `project/specs` directory for the repository containing `cwd`.
 * @param cwd - starting directory.
 * @returns the default specs directory.
 */
export function defaultSpecsDir(cwd: string): string {
  return join(repoRootFromCwd(cwd), 'project', 'specs')
}

/** Parse one scalar frontmatter value. */
function parseScalar(raw: string): string | boolean {
  let value = raw.trim()
  if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.at(-1) === value[0]) {
    value = value.slice(1, -1)
  }
  const lower = value.toLowerCase()
  if (lower === 'true') return true
  if (lower === 'false') return false
  if (lower === 'null' || lower === '~' || lower === 'none') return ''
  return value
}

/**
 * Parse flat scalar frontmatter fields and single-level block lists.
 * @param fm - raw frontmatter text without delimiters.
 * @returns parsed key/value map.
 */
export function parseFrontmatter(fm: string): JsonRecord {
  const data: JsonRecord = {}
  let currentKey: string | null = null
  for (const line of splitLines(fm)) {
    if (line.trim() === '' || line.trim().startsWith('#')) continue
    const match = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line)
    if (match !== null) {
      const key = match[1] ?? ''
      const value = match[2] ?? ''
      currentKey = key
      data[key] = value.trim() === '' ? [] : parseScalar(value)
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
 * Split a leading `---` frontmatter block from a document body.
 * @param text - full document text.
 * @returns parsed frontmatter and body.
 */
export function splitFrontmatter(text: string): FrontmatterSplit {
  if (!text.startsWith('---')) return { data: {}, body: text }
  const end = text.indexOf('\n---', 3)
  if (end < 0) return { data: {}, body: text }
  const fm = text.slice(3, end).replace(/^\n+/, '').replace(/\n+$/, '')
  const body = text.slice(end + 4).replace(/^\n+/, '')
  return { data: parseFrontmatter(fm), body }
}

/**
 * Normalize a frontmatter list value into non-empty strings.
 * @param value - scalar or list value.
 * @returns normalized list entries.
 */
export function normalizeList(value: unknown): string[] {
  if (!pyTruthy(value)) return []
  if (Array.isArray(value)) {
    return value.map(item => pyStr(item).trim()).filter(item => item.length > 0)
  }
  let text = pyStr(value).trim()
  if (text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1)
  return text.split(/[,;]/).map(item => item.trim()).filter(item => item.length > 0)
}

/**
 * List CR directories sorted by name.
 * @param changesDir - changes directory.
 * @returns matching CR directories.
 */
export function allCrDirs(changesDir: string): string[] {
  if (!existsSync(changesDir)) return []
  let entries
  try {
    entries = readdirSync(changesDir, { withFileTypes: true })
  } catch (_error) {
    // Missing or unreadable changes directories contain no CRs.
    return []
  }
  return entries
    .filter(entry => entry.isDirectory() && CR_DIR_RE.test(entry.name))
    .map(entry => join(changesDir, entry.name))
    .sort()
}

/**
 * Path of the CR document inside a CR directory.
 * @param crDir - CR directory path.
 * @returns the CR Markdown path.
 */
export function crDocPath(crDir: string): string {
  const folder = basename(crDir)
  return join(crDir, `${folder}.md`)
}

/** Return a path relative to the repository root when possible. */
function relativeToRoot(path: string, repoRoot: string): string {
  return isBelow(path, repoRoot) ? relative(repoRoot, path) : path
}

/**
 * Scan impact stubs for one CR folder across specs stage directories.
 * @param folder - CR folder name.
 * @param specsDir - specs root directory.
 * @param repoRoot - repository root for relative paths.
 * @returns discovered stubs.
 */
export function scanStubs(folder: string, specsDir: string, repoRoot: string): CrStub[] {
  const stubs: CrStub[] = []
  if (!existsSync(specsDir)) return stubs
  let entries
  try {
    entries = readdirSync(specsDir, { withFileTypes: true })
  } catch (_error) {
    // Missing or unreadable specs directories contain no stubs.
    return stubs
  }
  const stageNames = entries
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
    .filter(name => (STAGE_DIRS as readonly string[]).includes(name))
    .sort()
  for (const stage of stageNames) {
    const stubFile = join(specsDir, stage, folder, `${folder}-impact.md`)
    if (!existsSync(stubFile)) continue
    let status = 'pending'
    try {
      const { data } = splitFrontmatter(readText(stubFile))
      const rawStatus = pyTruthy(data.status) ? data.status : 'pending'
      status = pyStr(rawStatus).trim() || 'pending'
    } catch (_error) {
      // Unreadable stubs default to pending.
      status = 'pending'
    }
    stubs.push({ stage, path: relativeToRoot(stubFile, repoRoot), status })
  }
  return stubs
}

/**
 * Build one index item from a CR directory.
 * @param crDir - CR directory path.
 * @param specsDir - specs root directory.
 * @param repoRoot - repository root for relative paths.
 * @returns the index item.
 */
export function itemFromCr(crDir: string, specsDir: string, repoRoot: string): CrItem {
  const doc = crDocPath(crDir)
  let data: JsonRecord = {}
  if (existsSync(doc)) {
    try {
      data = splitFrontmatter(readText(doc)).data
    } catch (_error) {
      // Unreadable CR documents leave frontmatter fields empty.
      data = {}
    }
  }
  const folder = basename(crDir)
  const crId = pyStr(pyTruthy(data.cr_id) ? data.cr_id : folder).trim()
  const status = pyStr(pyTruthy(data.status) ? data.status : 'open').trim() || 'open'
  const stubs = scanStubs(folder, specsDir, repoRoot)
  let affected = normalizeList(data.affected_stages)
  if (affected.length === 0) affected = stubs.map(stub => stub.stage)
  const title = pyTruthy(data.title) ? pyStr(data.title).trim() : ''
  const changeType = pyTruthy(data.change_type) ? pyStr(data.change_type).trim() : ''
  const dateValue = pyTruthy(data.date) ? data.date : (pyTruthy(data.created_at) ? data.created_at : '')
  return {
    cr_id: crId,
    folder,
    title,
    status,
    change_type: changeType,
    affected_stages: affected,
    stubs,
    pending_stubs: stubs.filter(stub => stub.status !== 'done')
      .map(stub => ({ stage: stub.stage, path: stub.path })),
    created_date: pyStr(dateValue).trim(),
    cr_doc: existsSync(doc) ? relativeToRoot(doc, repoRoot) : '',
  }
}

/**
 * Build the full index for a project.
 * @param changesDir - changes directory.
 * @param specsDir - specs directory.
 * @param cwd - workspace root used to locate the repository root.
 * @returns the index document.
 */
export function buildIndex(changesDir: string, specsDir: string, cwd: string): CrIndex {
  const repoRoot = repoRootFromCwd(cwd)
  const items: CrItem[] = []
  for (const dir of allCrDirs(changesDir)) {
    try {
      items.push(itemFromCr(dir, specsDir, repoRoot))
    } catch (error) {
      // One invalid CR entry must not fail the whole index.
      items.push({
        cr_id: basename(dir),
        folder: basename(dir),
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
  return { schema: INDEX_SCHEMA, generated_at: nowStamp(), items }
}

/**
 * Validate CR and stub frontmatter enums for one index item.
 * @param item - index item to validate.
 * @returns diagnostic messages (empty when valid).
 */
export function validateItem(item: CrItem): string[] {
  const errors: string[] = []
  const crId = pyStr(item.cr_id)
  if (!CR_ID_RE.test(crId) && !CR_DIR_RE.test(crId)) {
    errors.push(`cr_id 不合规（期望 CR-YYYYMMDD-NNN 或 cr-yyyymmdd-nnn）：${crId}`)
  }
  if (pyTruthy(item.status) && !(VALID_CR_STATUSES as readonly string[]).includes(item.status)) {
    errors.push(`status 非法（${pyTuple(VALID_CR_STATUSES)}）：${pyStr(item.status)}`)
  }
  for (const stub of item.stubs) {
    if (pyTruthy(stub.status) && !(VALID_STUB_STATUSES as readonly string[]).includes(stub.status)) {
      errors.push(`stub status 非法（${pyTuple(VALID_STUB_STATUSES)}）：${stub.stage}=${stub.status}`)
    }
  }
  return errors
}

/**
 * Render the human-readable CR index Markdown table.
 * @param index - index document.
 * @returns Markdown text ending with a newline.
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
    const link = item.folder ? `[${item.cr_id}](./${item.folder}/${item.folder}.md)` : item.cr_id
    lines.push(
      `| ${item.cr_id} | ${item.title || '—'} | ${item.change_type || '—'} | ${item.status} | `
      + `${stages} | ${pending} | ${item.created_date || '—'} | ${link} |`,
    )
  }
  return `${lines.join('\n')}\n`
}

/**
 * Build the machine-readable `change_requests[]` snapshot.
 * @param index - index document.
 * @returns snapshot entries excluding invalid CRs.
 */
export function buildSnapshot(index: CrIndex): CrSnapshotItem[] {
  const out: CrSnapshotItem[] = []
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
 * Build and write `changes-index.json` and `cr_index.md`.
 * @param changesDir - changes directory.
 * @param specsDir - specs directory.
 * @param cwd - workspace root used to locate the repository root.
 * @returns the written index document.
 */
export function writeIndex(changesDir: string, specsDir: string, cwd: string): CrIndex {
  const index = buildIndex(changesDir, specsDir, cwd)
  writeText(join(changesDir, 'changes-index.json'), `${JSON.stringify(index, null, 2)}\n`)
  writeText(join(changesDir, 'cr_index.md'), renderCrIndexMd(index))
  return index
}

/**
 * Validate every indexed CR and keep stdout/stderr separated for callers.
 * @param changesDir - changes directory.
 * @param specsDir - specs directory.
 * @param cwd - workspace root used to locate the repository root.
 * @returns exit code and printed streams.
 */
export function validateChanges(changesDir: string, specsDir: string, cwd: string): CrValidateResult {
  const index = buildIndex(changesDir, specsDir, cwd)
  const errors: string[] = []
  let errorCount = 0
  for (const item of index.items) {
    for (const error of validateItem(item)) {
      errors.push(`${item.cr_id || item.folder || '?'}: ${error}`)
      errorCount += 1
    }
  }
  const stdout = errorCount === 0 ? `OK: ${index.items.length} CR(s) valid` : ''
  return { exitCode: errorCount === 0 ? 0 : 1, stdout, stderr: errors.join('\n') }
}

/** Model-facing description of the CR scanning family. */
export const description = 'Scan YXSpec change requests (CR): rebuild cr_index.md and changes-index.json, '
  + 'print a change_requests snapshot or list, and validate CR and stub frontmatter statuses.'

/** Operation parameters mirroring the original `scan_changes.py` CLI subcommands. */
export const parameters = {
  command: {
    type: 'string',
    enum: ['index', 'snapshot', 'list', 'validate'],
    required: true,
    description: 'Subcommand to run.',
  },
  changesDir: {
    type: 'string',
    description: 'Changes directory (defaults to project/changes under the workspace).',
  },
  specsDir: {
    type: 'string',
    description: 'Specs directory (defaults to project/specs under the workspace).',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run one CR scanning subcommand.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed lines, and structured data for JSON commands.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const rawChanges = args.changesDir ?? defaultChangesDir(ctx.cwd)
  const rawSpecs = args.specsDir ?? defaultSpecsDir(ctx.cwd)
  const changesDir = resolve(ctx.cwd, rawChanges)
  const specsDir = resolve(ctx.cwd, rawSpecs)
  switch (args.command) {
    case 'index': {
      const index = writeIndex(changesDir, specsDir, ctx.cwd)
      const output = `indexed ${index.items.length} CR(s) → ${join(rawChanges, 'cr_index.md')} + changes-index.json`
      return { exitCode: 0, output }
    }
    case 'snapshot': {
      const data = buildSnapshot(buildIndex(changesDir, specsDir, ctx.cwd))
      return { exitCode: 0, output: JSON.stringify(data, null, 2), data }
    }
    case 'list': {
      const index = buildIndex(changesDir, specsDir, ctx.cwd)
      if (index.items.length === 0) return { exitCode: 0, output: '(no CR)' }
      const lines = index.items.map(item => `${item.cr_id.padEnd(20)} ${item.status.padEnd(12)} `
        + `pend=${String(item.pending_stubs.length).padEnd(2)} [${item.affected_stages.join(',')}]  ${item.title}`)
      return { exitCode: 0, output: lines.join('\n') }
    }
    case 'validate': {
      const result = validateChanges(changesDir, specsDir, ctx.cwd)
      const output = [result.stderr, result.stdout].filter(line => line.length > 0).join('\n')
      return { exitCode: result.exitCode, output }
    }
    default: {
      return { exitCode: 2, output: `unknown command: ${String(args.command)}` }
    }
  }
}
