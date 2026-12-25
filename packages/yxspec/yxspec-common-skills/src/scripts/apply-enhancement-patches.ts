/**
 * Apply AI enhancement patches to defect-report outputs.
 *
 * Only anchor-body replacements and heading state updates are applied; other
 * report or summary content is never rewritten.
 * @module @deepseek-ai/dsh-yxspec-common-skills/src/scripts/apply-enhancement-patches
 */

import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** A JSON object record. */
type JsonRecord = Record<string, unknown>

const REPORT_REQUIRED_LINES = ['判定:', '证据:', '下一步:'] as const
const REPORT_ANCHORS = ['def.summary.responsibility', 'def.location.statement'] as const
const SUMMARY_ANCHORS = [
  'batch.common_observations',
  'batch.uncertainties',
  'batch.priority_order',
  'batch.non_def_cases',
  'batch.methodology',
] as const
const ALLOWED_PATCH_KEYS = new Set(['path', 'anchor_id', 'replacement', 'evidence_refs'])
const PLACEHOLDER_PATTERNS = ['AI 增强占位', '待补充'] as const
const ANCHOR_RE_TPL = '(<!--\\s*enhance:begin\\s+id={anchor}\\b[^>]*-->)([\\s\\S]*?)(<!--\\s*enhance:end\\s+id={anchor}\\s*-->)'
const HEADING_BY_ANCHOR: Readonly<Record<string, readonly [string, string]>> = {
  'def.summary.responsibility': ['### 责任归属特别说明（AI 增强占位）', '### 责任归属特别说明'],
  'def.location.statement': ['### 显著声明（AI 增强占位）', '### 显著声明'],
  'batch.common_observations': ['## 共性观察（待 AI 增强）', '## 共性观察'],
  'batch.uncertainties': ['## 关键不确定性（待 AI 增强）', '## 关键不确定性'],
  'batch.priority_order': ['## 建议优先处理顺序（待 AI 增强）', '## 建议优先处理顺序'],
  'batch.non_def_cases': ['## 未纳入本批 DEF 的非通过用例（待 AI 增强）', '## 未纳入本批 DEF 的非通过用例'],
  'batch.methodology': ['## 方法学说明（待 AI 增强）', '## 方法学说明'],
}
const IMMUTABLE_MARKERS = ['## 基本信息', '## 统计概览', '## 缺陷清单'] as const
const ENHANCED_CLASS_RE = /判定:\s*(app_code|test_case|test_script|test_env|uncertain|blocked_by_uf)/
const CONFIDENCE_RE = /confidence\s*=\s*(high|medium|low)/i
const ENHANCED_ANCHOR_RE = new RegExp(
  '<!--\\s*enhance:begin\\s+id=def\\.summary\\.responsibility\\b[^>]*-->'
  + '([\\s\\S]*?)'
  + '<!--\\s*enhance:end\\s+id=def\\.summary\\.responsibility\\s*-->',
)

/** Raised to reproduce Python `raise SystemExit(message)`. */
class ExitError extends Error {
  readonly exitCode: number
  constructor(message: string, exitCode = 1) {
    super(message)
    this.name = 'ExitError'
    this.exitCode = exitCode
  }
}

/* jscpd:ignore-start -- Python-compat scalar helpers intentionally mirror the other converted script modules. */
/** Whether a value is a plain JSON object record. */
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Python-style truthiness for JSON values. */
function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false
  if (value === 0 || value === '') return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/** Python-style repr of a scalar, list, or object. */
function pyRepr(value: unknown): string {
  if (typeof value === 'string') {
    const quote = value.includes("'") && !value.includes('"') ? '"' : "'"
    const escaped = value.replaceAll('\\', '\\\\').replaceAll(quote, `\\${quote}`)
      .replaceAll('\n', '\\n').replaceAll('\r', '\\r').replaceAll('\t', '\\t')
    return `${quote}${escaped}${quote}`
  }
  if (Array.isArray(value)) return `[${value.map(item => pyRepr(item)).join(', ')}]`
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (typeof value === 'symbol') return value.toString()
  const entries: string[] = []
  for (const [key, item] of Object.entries(value)) entries.push(`${pyRepr(key)}: ${pyRepr(item)}`)
  return `{${entries.join(', ')}}`
}

/** Python-style stringification of a value. */
function pyStr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (typeof value === 'symbol') return value.toString()
  return pyRepr(value)
}

/** Python-style `str(value or fallback)`. */
function pyStrOr(value: unknown, fallback = ''): string {
  return pyTruthy(value) ? pyStr(value) : fallback
}

/** Python-style repr of a string list. */
function pyList(items: readonly string[]): string {
  return `[${items.map(item => pyRepr(item)).join(', ')}]`
}

/** Message text from an unknown thrown value. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
/* jscpd:ignore-end */

/** Whether a path exists and is a regular file. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (_error) {
    // Missing or unreadable paths are not files.
    return false
  }
}

/** Whether a path exists and is a directory. */
function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch (_error) {
    // Missing or unreadable paths are not directories.
    return false
  }
}

/** Escape a string for literal use inside a regular expression. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Whether a target path stays inside the batch directory. */
function isInside(root: string, target: string): boolean {
  const rel = relative(root, target)
  return !(rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel))
}

/** Count non-overlapping occurrences of a literal substring. */
function countOccurrences(text: string, needle: string): number {
  if (needle.length === 0) return 0
  return text.split(needle).length - 1
}

/** List immediate report.md paths under `def-` or `DEF-` directories. */
function reportPaths(batchDirAbs: string, prefix: string): string[] {
  let entries
  try {
    entries = readdirSync(batchDirAbs, { withFileTypes: true })
  } catch (_error) {
    // Unreadable batch directories contain no reports.
    return []
  }
  const paths: string[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue
    const report = join(batchDirAbs, entry.name, 'report.md')
    if (isFile(report)) paths.push(report)
  }
  paths.sort()
  return paths
}

/** List immediate summary paths matching either summary glob. */
function summaryPaths(batchDirAbs: string): string[] {
  let entries
  try {
    entries = readdirSync(batchDirAbs, { withFileTypes: true })
  } catch (_error) {
    // Unreadable batch directories contain no summaries.
    return []
  }
  return entries
    .filter(entry =>
      (entry.name.startsWith('defect-summary-') || entry.name.startsWith('DEFECT-SUMMARY-'))
      && entry.name.endsWith('.md'))
    .map(entry => join(batchDirAbs, entry.name))
    .sort()
}

/** Load a patch JSON file and return its patches array. */
function loadPatchFile(path: string): unknown[] {
  const data: unknown = JSON.parse(readFileSync(path, 'utf8'))
  if (!isRecord(data) || !Object.hasOwn(data, 'patches')) {
    throw new ExitError('patch file must be an object with a patches array')
  }
  const patches = data.patches
  if (!Array.isArray(patches)) throw new ExitError('patches must be an array')
  return patches
}

/** Validate one patch entry against the batch directory. */
function validatePatch(patch: unknown, batchDirAbs: string): [string, string, string] {
  if (!isRecord(patch)) throw new Error('patch entry must be an object')
  const unknownKeys = Object.keys(patch).filter(key => !ALLOWED_PATCH_KEYS.has(key)).sort()
  if (unknownKeys.length > 0) throw new Error(`patch contains unknown keys: ${unknownKeys.join(', ')}`)
  const relPath = pyStrOr(patch.path, '').trim()
  const anchorId = pyStrOr(patch.anchor_id, '').trim()
  const replacement = pyStrOr(patch.replacement, '').trim()
  if (!relPath || !anchorId || !replacement) {
    throw new Error('patch requires path, anchor_id and non-empty replacement')
  }
  const target = resolve(batchDirAbs, relPath)
  if (!isInside(batchDirAbs, target)) throw new Error(`patch path escapes batch_dir: ${relPath}`)
  if (!isFile(target)) throw new Error(`patch target not found: ${relPath}`)
  if (PLACEHOLDER_PATTERNS.some(token => replacement.includes(token))) {
    throw new Error(`replacement still contains placeholder text: ${relPath} ${anchorId}`)
  }
  if (replacement.includes('enhance:')) {
    throw new Error(`replacement must not include enhancement anchor comments: ${relPath} ${anchorId}`)
  }
  if (anchorId.startsWith('def.')) {
    const missing = REPORT_REQUIRED_LINES.filter(line => !replacement.includes(line))
    if (missing.length > 0) {
      throw new Error(`report anchor missing required lines ${pyList(missing)}: ${relPath} ${anchorId}`)
    }
    const refs = patch.evidence_refs
    if (!pyTruthy(refs)) {
      throw new Error(`report patch must provide evidence_refs: ${relPath} ${anchorId}`)
    }
  }
  return [target, anchorId, replacement]
}

/** Validate strict coverage of all DEF report and summary anchors. */
function validateStrictCoverage(validated: readonly [string, string, string][], batchDirAbs: string): string[] {
  const errors: string[] = []
  const coverage = new Map<string, Set<string>>()
  for (const [target, anchorId] of validated) {
    const key = resolve(target)
    let set = coverage.get(key)
    if (set === undefined) {
      set = new Set()
      coverage.set(key, set)
    }
    set.add(anchorId)
  }
  const reports = [...new Set([...reportPaths(batchDirAbs, 'def-'), ...reportPaths(batchDirAbs, 'DEF-')])].sort()
  for (const report of reports) {
    const have = coverage.get(resolve(report)) ?? new Set<string>()
    const missing = REPORT_ANCHORS.filter(anchor => !have.has(anchor)).sort()
    if (missing.length > 0) errors.push(`${report}: strict coverage missing ${missing.join(', ')}`)
  }
  const summaries = summaryPaths(batchDirAbs)
  if (summaries.length === 0) errors.push(`${batchDirAbs}: strict coverage found no defect summary`)
  for (const summary of summaries) {
    const have = coverage.get(resolve(summary)) ?? new Set<string>()
    const missing = SUMMARY_ANCHORS.filter(anchor => !have.has(anchor)).sort()
    if (missing.length > 0) errors.push(`${summary}: strict coverage missing ${missing.join(', ')}`)
  }
  return errors
}

/** Apply one anchor-body replacement and heading transition to a target file. */
function applyPatch(target: string, anchorId: string, replacement: string): void {
  const text = readFileSync(target, 'utf8')
  const patternSource = ANCHOR_RE_TPL.replaceAll('{anchor}', escapeRegExp(anchorId))
  const pattern = new RegExp(patternSource, 'gs')
  const matches = [...text.matchAll(pattern)]
  if (matches.length !== 1) throw new Error(`anchor count is not 1: ${target} ${anchorId}`)
  const beforeMarkers = IMMUTABLE_MARKERS.map(marker => countOccurrences(text, marker))
  const newText = text.replace(pattern, (_match: string, group1: string, _group2: string, group3: string) =>
    `${group1}\n${replacement}\n${group3}`)
  let updated = newText
  const heading = HEADING_BY_ANCHOR[anchorId]
  if (heading !== undefined) {
    const [placeholder, enhanced] = heading
    updated = updated.replaceAll(placeholder, () => enhanced)
  }
  const afterMarkers = IMMUTABLE_MARKERS.map(marker => countOccurrences(updated, marker))
  if (beforeMarkers.some((count, index) => count !== afterMarkers[index])) {
    throw new Error(`immutable marker count changed: ${target} ${anchorId}`)
  }
  writeFileSync(target, updated, 'utf8')
}

/** Extract classification and confidence from an enhanced responsibility anchor. */
function parseEnhancedClassification(reportText: string): [string | null, string | null] {
  const match = ENHANCED_ANCHOR_RE.exec(reportText)
  if (!match) return [null, null]
  const block = match[1] ?? ''
  const classMatch = ENHANCED_CLASS_RE.exec(block)
  const confMatch = CONFIDENCE_RE.exec(block)
  const classification = classMatch ? (classMatch[1] ?? null) : null
  const confidence = confMatch ? (confMatch[1] ?? '').toLowerCase() : null
  return [classification, confidence]
}

/** Write AI-enhanced classification back to def-ctx.json. */
function syncDefCtxFromEnhancements(batchDirAbs: string, output: string[]): number {
  const ctxPath = join(batchDirAbs, 'def-ctx.json')
  if (!isFile(ctxPath)) {
    output.push(`WARNING: def-ctx.json not found at ${ctxPath}, skip sync`)
    return 0
  }
  const parsed: unknown = JSON.parse(readFileSync(ctxPath, 'utf8'))
  if (!isRecord(parsed)) throw new TypeError('def-ctx root is not a JSON object')
  const ctx = parsed
  const defects = Array.isArray(ctx.defects) ? ctx.defects : []
  const defectById = new Map<unknown, JsonRecord>()
  for (const defect of defects) {
    if (isRecord(defect)) defectById.set(defect.def_id, defect)
  }

  let updated = 0
  const reports = [...new Set([...reportPaths(batchDirAbs, 'def-'), ...reportPaths(batchDirAbs, 'DEF-')])].sort()
  for (const reportPath of reports) {
    const defId = basename(dirname(reportPath)).split('_')[0]?.toLowerCase() ?? ''
    const defect = defectById.get(defId)
    if (defect === undefined) continue
    let reportText: string
    try {
      reportText = readFileSync(reportPath, 'utf8')
    } catch (_error) {
      // Unreadable report files are skipped.
      continue
    }
    const [enhancedCls, enhancedConf] = parseEnhancedClassification(reportText)
    if (!enhancedCls || !enhancedConf) continue
    const originalCls = Object.hasOwn(defect, 'responsibility_class') ? defect.responsibility_class : 'uncertain'
    if (enhancedCls === originalCls) continue
    if (enhancedConf !== 'high' && enhancedConf !== 'medium') continue
    const oldCls = originalCls
    const oldConf = Object.hasOwn(defect, 'responsibility_confidence') ? defect.responsibility_confidence : 'low'
    defect.responsibility_class = enhancedCls
    defect.responsibility_confidence = enhancedConf
    const relReport = relative(batchDirAbs, reportPath).replaceAll('\\', '/')
    defect.responsibility_reason = `AI增强回写覆盖: 机判=${pyStr(oldCls)}(${pyStr(oldConf)}) → 增强判定=${enhancedCls}(${enhancedConf})；`
      + `增强原文见 ${relReport} §1 责任归属特别说明`
    updated += 1
    output.push(`SYNC: ${defId} ${pyStr(oldCls)}(${pyStr(oldConf)}) → ${enhancedCls}(${enhancedConf})`)
  }
  if (updated > 0) {
    writeFileSync(ctxPath, JSON.stringify(ctx, null, 2), 'utf8')
    output.push(`def-ctx.json updated: ${updated} DEF(s) classification changed`)
  } else {
    output.push('def-ctx.json: no classification changes from AI enhancement')
  }
  return updated
}

/** Locate the bundled enhancement patch example JSON. */
function exampleTemplatePath(cwd: string): string {
  const candidates = [
    resolve(cwd, 'project', 'traceability', 'mounts', 'references', 'enhancement-patches.example.json'),
    resolve(cwd, 'yxspec-skills', 'yxspec', 'yxspec-defect-report', 'references', 'enhancement-patches.example.json'),
    resolve(cwd, 'references', 'enhancement-patches.example.json'),
    fileURLToPath(new URL('../../references/enhancement-patches.example.json', import.meta.url)),
  ]
  for (const candidate of candidates) {
    if (isFile(candidate)) return candidate
  }
  return candidates[0] as string
}

/** Model-facing description of the enhancement patch applier. */
export const description = 'Apply deterministic AI enhancement patches to DEF report anchors and '
  + 'batch summary anchors, optionally syncing enhanced classifications back to def-ctx.json.'

/** Operation parameters mirroring the original `apply_enhancement_patches.py` CLI flags. */
export const parameters = {
  batchDir: {
    type: 'string',
    description: 'defect-report batch directory.',
  },
  patchFile: {
    type: 'string',
    description: 'JSON patch file generated by AI.',
  },
  emitTemplate: {
    type: 'boolean',
    description: 'Print the bundled example patch JSON and exit.',
  },
  strictCoverage: {
    type: 'boolean',
    description: 'Require this patch file to cover all DEF and summary anchors.',
  },
  syncDefCtx: {
    type: 'boolean',
    description: 'After applying patches, sync AI-enhanced classification back to def-ctx.json.',
  },
  dryRun: {
    type: 'boolean',
    description: 'Validate patches without writing files.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the enhancement patch applier.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed lines, and structured counts on success.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const cwd = ctx.cwd
  const output: string[] = []
  const finish = (exitCode: number, data?: unknown): ScriptResult =>
    (data === undefined
      ? { exitCode, output: output.join('\n') }
      : { exitCode, output: output.join('\n'), data })
  try {
    if (args.emitTemplate === true) {
      const templatePath = exampleTemplatePath(cwd)
      if (!isFile(templatePath)) throw new ExitError(`template not found: ${templatePath}`)
      const text = readFileSync(templatePath, 'utf8')
      output.push(text)
      return finish(0)
    }
    if (typeof args.batchDir !== 'string' || args.batchDir.length === 0) {
      throw new ExitError('--batch-dir is required unless --emit-template is set')
    }
    const batchDirAbs = resolve(cwd, args.batchDir)
    if (!isDir(batchDirAbs)) throw new ExitError(`batch dir not found: ${batchDirAbs}`)

    const patchFileValue = typeof args.patchFile === 'string' && args.patchFile.length > 0 ? args.patchFile : null
    if (args.syncDefCtx === true && patchFileValue === null) {
      const updated = syncDefCtxFromEnhancements(batchDirAbs, output)
      return finish(updated >= 0 ? 0 : 1, { updated })
    }
    if (patchFileValue === null) {
      throw new ExitError('--patch-file is required unless --emit-template or --sync-def-ctx is set')
    }
    const patches = loadPatchFile(resolve(cwd, patchFileValue))
    const validated: Array<[string, string, string]> = []
    const errors: string[] = []
    for (let index = 0; index < patches.length; index += 1) {
      try {
        validated.push(validatePatch(patches[index], batchDirAbs))
      } catch (error) {
        errors.push(`patch[${index + 1}]: ${errorMessage(error)}`)
      }
    }
    if (args.strictCoverage === true && errors.length === 0) {
      errors.push(...validateStrictCoverage(validated, batchDirAbs))
    }
    if (errors.length > 0) {
      for (const error of errors) output.push(`ERROR: ${error}`)
      return finish(1)
    }
    if (args.dryRun === true) {
      output.push(`dry-run ok: patches=${validated.length}`)
      return finish(0, { applied: validated.length, dry_run: true })
    }
    for (const [target, anchorId, replacement] of validated) applyPatch(target, anchorId, replacement)
    output.push(`applied enhancement patches: ${validated.length}`)
    if (args.syncDefCtx === true) syncDefCtxFromEnhancements(batchDirAbs, output)
    return finish(0, { applied: validated.length })
  } catch (error) {
    output.push(error instanceof ExitError ? error.message : errorMessage(error))
    return finish(error instanceof ExitError ? error.exitCode : 1)
  }
}
