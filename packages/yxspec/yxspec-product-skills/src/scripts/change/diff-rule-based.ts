/**
 * Change diff-scan: resolve the CR id, inventory input files, run §A baseline
 * matching with version-stem fallback, and write the diff-report.json skeleton.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/change/diff-rule-based
 */

import { mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { basename, join, relative, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  errorMessage,
  failureResult,
  isDir,
  isFile,
  isRecord,
  nowStamp,
  pathStem,
  pyList,
  readText,
  toPosix,
  walkFiles,
} from '../sys-arch/helpers.ts'
import type { JsonRecord } from '../sys-arch/helpers.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

const RC_OK = 0
const RC_NO_RAW = 1
const RC_NO_INPUT = 3
const RC_AMBIGUOUS = 4

/** One file entry in diff-report.json. */
interface DiffFile {
  /** Input path relative to `input/`. */
  input: string
  /** Classification (`new`, `modified`, or `ambiguous`). */
  classification: string
  /** Matched raw baseline path, when any. */
  raw_baseline: string
  /** Match path (`exact`, `version-stem`, or `none`). */
  via: string
  /** Candidate baseline paths for ambiguous matches. */
  candidates: string[]
  /** Human-readable match summary. */
  summary: string
  /** Added points (filled in §B by the main agent). */
  added: unknown[]
  /** Modified points (filled in §B by the main agent). */
  modified: unknown[]
  /** Removed points (filled in §B by the main agent). */
  removed: unknown[]
}

/** Generated diff-report.json document. */
interface DiffReport {
  /** Report schema tag. */
  schema: string
  /** Generation timestamp. */
  generated_at: string
  /** CR directory path. */
  cr_dir: string
  /** Raw baseline root path. */
  raw_root: string
  /** Per-input-file matching records. */
  files: DiffFile[]
}

/** Escape characters for a regular-expression character class. */
function escapeCharClass(value: string): string {
  return value.replace(/[\\\]^\-]/g, '\\$&')
}

/** Load version-suffix regex patterns from match-rules.json. */
function loadVersionPatterns(rulesPath: string, cwd: string): string[] {
  try {
    const parsed: unknown = JSON.parse(readText(resolve(cwd, rulesPath)))
    if (!isRecord(parsed)) return []
    const value = parsed.version_suffix_patterns
    return Array.isArray(value) ? value.map(item => String(item)) : []
  } catch (_error) {
    // Missing or invalid rule files disable version-stem stripping.
    return []
  }
}

/** Strip a version suffix from a filename, returning the stem and matched version. */
function stripVersion(
  name: string,
  patterns: readonly string[],
  stripChars: string,
): { stem: string; version: string } {
  const stem = pathStem(name)
  const charClass = escapeCharClass(stripChars)
  for (const pattern of patterns) {
    const matcher = new RegExp(`(?:^|[\\s${charClass}])(${pattern})(?=$|[\\s${charClass}])`)
    const match = matcher.exec(stem)
    if (match !== null) {
      const version = match[1] ?? ''
      const start = match.index + match[0].length - version.length
      const stripped = stem.slice(0, start).replace(new RegExp(`[${charClass}]+$`), '').trim()
      return { stem: stripped, version }
    }
  }
  return { stem, version: '' }
}

/** List files under a raw baseline root as display paths. */
function scanRaw(rawRootDisplay: string, cwd: string): string[] {
  const rootAbs = resolve(cwd, rawRootDisplay)
  if (!isDir(rootAbs)) return []
  return walkFiles(rootAbs)
    .filter(isFile)
    .map(file => join(rawRootDisplay, relative(rootAbs, file)))
    .sort()
}

/** List files under a CR input directory as display paths. */
function inputFiles(crDirDisplay: string, cwd: string): string[] {
  const inputAbs = resolve(cwd, join(crDirDisplay, 'input'))
  if (!isDir(inputAbs)) return []
  return walkFiles(inputAbs)
    .filter(isFile)
    .map(file => join(crDirDisplay, 'input', relative(inputAbs, file)))
    .sort()
}

/** Build the diff-report skeleton. */
function buildReport(
  crDirDisplay: string,
  rawRootDisplay: string,
  knowledgeIndexDisplay: string,
  rulesPathDisplay: string,
  cwd: string,
): DiffReport {
  const patterns = loadVersionPatterns(rulesPathDisplay, cwd)
  const rawFiles = scanRaw(rawRootDisplay, cwd)
  const rawByName = new Map<string, string>()
  const rawByStem = new Map<string, string[]>()
  for (const rawPath of rawFiles) {
    const name = basename(rawPath)
    if (!rawByName.has(name)) rawByName.set(name, rawPath)
    const { stem } = stripVersion(name, patterns, '_- ')
    const key = stem.toLowerCase()
    const bucket = rawByStem.get(key)
    if (bucket === undefined) rawByStem.set(key, [rawPath])
    else bucket.push(rawPath)
  }

  const files: DiffFile[] = []
  const inputRoot = resolve(cwd, join(crDirDisplay, 'input'))
  for (const inputPath of inputFiles(crDirDisplay, cwd)) {
    const relIn = toPosix(relative(inputRoot, resolve(cwd, inputPath)))
    let matched: string | null = rawByName.get(basename(inputPath)) ?? null
    let via = 'exact'
    let version = ''
    if (matched === null) {
      const stripped = stripVersion(basename(inputPath), patterns, '_- ')
      version = stripped.version
      const candidates = rawByStem.get(stripped.stem.toLowerCase()) ?? []
      if (candidates.length === 1) {
        matched = candidates[0] ?? null
        via = 'version-stem'
      } else if (candidates.length > 1) {
        files.push({
          input: relIn,
          classification: 'ambiguous',
          raw_baseline: '',
          via: 'version-stem',
          candidates: [...candidates],
          summary: '',
          added: [],
          modified: [],
          removed: [],
        })
        continue
      }
    }
    if (matched !== null) {
      const summary = `基线经 ${via} 匹配`
        + (version.length > 0 ? `（版本 ${version} → 基线 ${basename(matched)}）` : '')
        + '；差异待 §B 分流提取'
      files.push({
        input: relIn,
        classification: 'modified',
        raw_baseline: matched,
        via,
        candidates: [],
        summary,
        added: [],
        modified: [],
        removed: [],
      })
    } else {
      const hint = isFile(resolve(cwd, knowledgeIndexDisplay))
        ? `语义回退索引：${knowledgeIndexDisplay}（第 3 级，未命中）`
        : ''
      files.push({
        input: relIn,
        classification: 'new',
        raw_baseline: '',
        via: 'none',
        candidates: [],
        summary: `新增源（raw 无同名/同词干）。${hint}`.trim(),
        added: [],
        modified: [],
        removed: [],
      })
    }
  }
  return {
    schema: 'yxspec.change-diff/v1',
    generated_at: nowStamp(),
    cr_dir: crDirDisplay,
    raw_root: rawRootDisplay,
    files,
  }
}

/** Model-facing description of the change diff-scan operation. */
export const description = 'Change diff-scan: resolve the CR id, inventory input files, run §A '
  + 'baseline matching with version-stem fallback, and write diff-report.json.'

/** Operation parameters mirroring the original `diff-rule-based.py` CLI flags. */
export const parameters = {
  changesDir: {
    type: 'string',
    required: true,
    description: 'Changes directory containing cr-* directories.',
  },
  rawRoot: {
    type: 'string',
    required: true,
    description: 'Raw baseline root directory.',
  },
  extracted: {
    type: 'string',
    required: true,
    description: 'diff-report.json output directory.',
  },
  matchRules: {
    type: 'string',
    required: true,
    description: 'match-rules.json path (version suffix patterns).',
  },
  knowledgeIndex: {
    type: 'string',
    required: true,
    description: 'Semantic fallback knowledge index path.',
  },
  crIdRe: {
    type: 'string',
    required: true,
    description: 'CR directory name regular expression.',
  },
  crId: {
    type: 'string',
    description: 'Explicit CR directory name (user pre-created; otherwise auto-selected).',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Resolve the CR directory, match input files against raw baselines, and write diff-report.json.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  try {
    const cwd = ctx.cwd
    const issues: string[] = []
    const stats: JsonRecord = {}
    const rawRoot = args.rawRoot

    if (!isDir(resolve(cwd, rawRoot))) {
      return failureResult({ ok: false, rc: RC_NO_RAW, issues: [`raw 基线目录缺失: ${rawRoot}`] }, RC_NO_RAW)
    }

    const dirRe = new RegExp(args.crIdRe)
    const matchesCrDir = (name: string): boolean => {
      const match = dirRe.exec(name)
      return match !== null && match.index === 0
    }
    const changesDir = args.changesDir
    let crDirs: string[] = []
    if (isDir(resolve(cwd, changesDir))) {
      try {
        crDirs = readdirSync(resolve(cwd, changesDir), { withFileTypes: true })
          .filter(entry => entry.isDirectory() && matchesCrDir(entry.name))
          .map(entry => join(changesDir, entry.name))
          .sort()
      } catch (_error) {
        crDirs = []
      }
    }
    const nonempty = crDirs.filter(dir => inputFiles(dir, cwd).length > 0)

    let crDir: string
    if (args.crId) {
      crDir = join(changesDir, args.crId)
      if (!isDir(resolve(cwd, crDir)) || inputFiles(crDir, cwd).length === 0) {
        return failureResult({
          ok: false,
          rc: RC_NO_INPUT,
          issues: [`显式 cr 目录不存在或 input 为空: ${crDir}`],
        }, RC_NO_INPUT)
      }
    } else if (nonempty.length === 1) {
      crDir = nonempty[0] ?? ''
    } else if (nonempty.length === 0) {
      return failureResult({
        ok: false,
        rc: RC_NO_INPUT,
        issues: ['无 cr-*/input 非空目录：请先把变更文件投入 project/changes/cr-{id}/input/'],
      }, RC_NO_INPUT)
    } else {
      return failureResult({
        ok: false,
        rc: RC_AMBIGUOUS,
        issues: [`多个 cr 目录 input 非空，cr-id 歧义: ${pyList(nonempty.map(dir => basename(dir)))}`],
      }, RC_AMBIGUOUS)
    }

    const files = inputFiles(crDir, cwd)
    if (files.length === 0) {
      return failureResult({
        ok: false,
        rc: RC_NO_INPUT,
        issues: [`input 目录为空: ${join(crDir, 'input')}`],
      }, RC_NO_INPUT)
    }

    const report = buildReport(
      crDir,
      rawRoot,
      args.knowledgeIndex,
      args.matchRules,
      cwd,
    )
    const outDirAbs = resolve(cwd, args.extracted)
    mkdirSync(outDirAbs, { recursive: true })
    const outP = join(args.extracted, 'diff-report.json')
    writeFileSync(resolve(cwd, outP), `${JSON.stringify(report, null, 2)}\n`, 'utf8')

    const nNew = report.files.filter(file => file.classification === 'new').length
    const nMod = report.files.filter(file => file.classification === 'modified').length
    const nAmb = report.files.filter(file => file.classification === 'ambiguous').length
    Object.assign(stats, {
      cr_dir: crDir,
      input_files: files.length,
      new: nNew,
      modified: nMod,
      ambiguous: nAmb,
      raw_files_indexed: scanRaw(rawRoot, cwd).length,
      diff_report: outP,
    })
    if (nAmb > 0) {
      issues.push(`${nAmb} 个文件去版本号后多候选，需人工裁决（见 diff-report 的 ambiguous 项）`)
    }
    const payload = { ok: nAmb === 0, cr_id: basename(crDir), stats, issues }
    return {
      exitCode: nAmb === 0 ? RC_OK : RC_AMBIGUOUS,
      output: JSON.stringify(payload, null, 2),
      data: payload,
    }
  } catch (error) {
    return failureResult({ ok: false, issues: [errorMessage(error)] })
  }
}
