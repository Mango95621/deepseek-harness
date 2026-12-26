/**
 * Scan C/C++ sources for forbidden native or non-project base types and report findings.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/coding-do/check-types
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { basename, normalize, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Forbidden type patterns with suggested project replacements and categories. */
export const FORBIDDEN_TYPES: ReadonlyArray<readonly [string, string, string]> = [
  ['\\buint8_t\\b', 'INT8U', 'cstdint'],
  ['\\buint16_t\\b', 'INT16U', 'cstdint'],
  ['\\buint32_t\\b', 'INT32U', 'cstdint'],
  ['\\buint64_t\\b', 'INT64U', 'cstdint'],
  ['\\bint8_t\\b', 'INT8S', 'cstdint'],
  ['\\bint16_t\\b', 'INT16S', 'cstdint'],
  ['\\bint32_t\\b', 'INT32S', 'cstdint'],
  ['\\bint64_t\\b', 'INT64S', 'cstdint'],
  ['\\bUINT8\\b', 'INT8U', 'legacy_windows'],
  ['\\bUINT16\\b', 'INT16U', 'legacy_windows'],
  ['\\bUINT32\\b', 'INT32U', 'legacy_windows'],
  ['\\bUINT64\\b', 'INT64U', 'legacy_windows'],
  ['\\bunsigned\\s+char\\b', 'INT8U', 'native'],
  ['\\bunsigned\\s+short\\b', 'INT16U', 'native'],
  ['\\bunsigned\\s+int\\b', 'INT32U', 'native'],
  ['\\bunsigned\\s+long\\b', 'INT32U/INT64U', 'native'],
  ['\\bsigned\\s+char\\b', 'INT8S', 'native'],
  ['\\bsigned\\s+short\\b', 'INT16S', 'native'],
  ['\\bsigned\\s+int\\b', 'INT32S', 'native'],
  ['\\bbool\\b', 'BOOLEAN', 'c99'],
  ['\\bBOOL\\b', 'BOOLEAN', 'mfc'],
  ['\\bfloat\\b', 'FP32', 'native'],
  ['\\bsize_t\\b', 'UINT32U/INTPTR', 'cstddef'],
  ['\\bssize_t\\b', 'INT32S/INTPTR', 'cstddef'],
  ['\\buintptr_t\\b', 'UINTPTR', 'cstdint'],
]

/** Default glob exclusions for baseline headers and tool libraries. */
export const DEFAULT_EXCLUDE_GLOBS: readonly string[] = [
  '**/base_type.h',
  '**/utils_*.h',
  '**/debug.h',
  '**/osdrv/**',
  '**/al/c/**',
  '**/al/api/**',
  '**/os/**',
  '**/tools/**',
]

const CXX_SUFFIXES = new Set(['.cpp', '.cc', '.cxx', '.hpp', '.hh', '.hxx', '.ipp', '.tpp'])
const CXX_EXEMPT_NAMES = new Set(['bool', 'size_t', 'ssize_t'])
const COMMENT_LIKE_RE = /^\s*(\/\/|\/\*|\*)|\".*\"\s*$/

/** One scanner finding. */
export interface TypeFinding {
  check: string
  file: string
  line?: number
  actual?: string
  suggested?: string
  category?: string
  snippet?: string
  error?: string
}

/** Whether a file path uses a C++ suffix.
 * @param path - parameter.
 * @returns boolean.
 */
export function isCxxFile(path: string): boolean {
  const base = basename(path)
  const dot = base.lastIndexOf('.')
  return dot >= 0 && CXX_SUFFIXES.has(base.slice(dot).toLowerCase())
}

/** Convert an exclusion glob like Python's `re.escape(...).replace(...)` into a regex. */
function globRegex(glob: string): RegExp {
  const escaped = glob.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pattern = escaped.replaceAll('\\*\\*', '.*').replaceAll('\\*', '[^/]*')
  return new RegExp(pattern)
}

/** Whether a path matches any exclusion glob using a normalized forward-slash path.
 * @param path - parameter.
 * @param excludeGlobs - parameter.
 * @returns boolean.
 */
export function isExcluded(path: string, excludeGlobs: readonly string[]): boolean {
  const normalized = path.replaceAll('\\', '/')
  return excludeGlobs.some(glob => globRegex(glob).test(normalized))
}

/** Whether a line is a comment-like line that is skipped by the coarse scanner.
 * @param line - parameter.
 * @returns boolean.
 */
export function isCommentLine(line: string): boolean {
  return COMMENT_LIKE_RE.test(line)
}

/** Whether a C++ match is exempt under the cpp-mpu rules. */
function isCxxExempt(line: string, match: RegExpExecArray, isCxx: boolean): boolean {
  if (!isCxx) return false
  const name = match[0]
  if (CXX_EXEMPT_NAMES.has(name)) return true
  const prefix = line.slice(Math.max(0, match.index - 5), match.index)
  return prefix.endsWith('std::')
}

/**
 * Scan a single file for forbidden type usages.
 * @param path - resolved path to read.
 * @param displayPath - path shown in findings; defaults to path.
 * @returns TypeFinding[].
 */
export function scanFile(path: string, displayPath: string = path): TypeFinding[] {
  const findings: TypeFinding[] = []
  const isCxx = isCxxFile(path)
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    return [{ check: 'io_error', file: displayPath, error: error instanceof Error ? error.message : String(error) }]
  }
  let lineno = 0
  for (const line of text.split(/\r\n|[\n\r]/)) {
    lineno += 1
    if (isCommentLine(line)) continue
    for (const [typeRe, suggested, category] of FORBIDDEN_TYPES) {
      const match = new RegExp(typeRe).exec(line)
      if (match && !isCxxExempt(line, match, isCxx)) {
        findings.push({
          check: 'type_violation',
          file: displayPath,
          line: lineno,
          actual: match[0],
          suggested,
          category,
          snippet: line.trim().slice(0, 200),
        })
      }
    }
  }
  return findings
}

/** Model-facing description of the type scanner. */
export const description = 'Scan C/C++ source files for forbidden native/non-project base types '
  + 'and print a JSON payload; --mode fail exits 1 when findings exist.'

/** Operation parameters mirroring the original `check_types.py` CLI flags. */
export const parameters = {
  files: {
    type: 'array',
    items: { type: 'string' },
    required: true,
    description: 'Source files to scan.',
  },
  excludeGlob: {
    type: 'array',
    items: { type: 'string' },
    description: 'Exclusion glob patterns; defaults to DEFAULT_EXCLUDE_GLOBS.',
  },
  mode: {
    type: 'string',
    enum: ['fail', 'warning'],
    description: 'fail exits 1 on findings; warning exits 0 while still reporting findings.',
  },
  outputFormat: {
    type: 'string',
    enum: ['json'],
    description: 'Output format; only json is supported.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the type scanner through the skill tool contract.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON payload, and findings data.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const excludeGlobs = args.excludeGlob ?? DEFAULT_EXCLUDE_GLOBS
  const mode = args.mode ?? 'fail'
  const allFindings: TypeFinding[] = []
  const checkedFiles: string[] = []
  for (const file of args.files) {
    const display = normalize(file)
    if (isExcluded(display, excludeGlobs)) continue
    checkedFiles.push(file)
    const path = resolve(ctx.cwd, file)
    if (!existsSync(path) || !statSync(path).isFile()) {
      allFindings.push({ check: 'file_missing', file: display })
      continue
    }
    allFindings.push(...scanFile(path, display))
  }
  const payload = {
    passed: allFindings.length === 0,
    tool: 'check_types',
    mode,
    checked_files: checkedFiles,
    findings: allFindings,
  }
  const exitCode = mode === 'fail' && allFindings.length > 0 ? 1 : 0
  return { exitCode, output: JSON.stringify(payload), data: payload }
}
