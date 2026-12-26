/**
 * Converted endpoint-diff strategy runner: records module rc/keyword counts and
 * hand-fixed segment fingerprints for diff/verify modes.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/sqt-script-gen/diff-run
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import {
  countOccurrences,
  errorMessage,
  formatDateTime,
  isDir,
  isFile,
  isRecord,
  posixPath,
  readText,
  sha256Hex,
  splitLines,
} from './helpers.ts'

/** Keywords counted from delegated stdout/stderr for the trace statistics. */
const KEYWORDS: Record<string, readonly string[]> = {
  ghost: ['幽灵', 'ghost', 'NOT-IN-CAPABILITY'],
  covers: ['覆盖缺口', 'coverage', 'UNMAPPED'],
  port_diff: ['端口', 'port', 'PORT-MISMATCH'],
}

/** Marker regex for hand-fixed guarded segments. */
const HAND_FIXED_RE = /#\s*hand-fixed/

/** Model-facing description of the endpoint-diff and verify runner. */
export const description = 'Run endpoint-diff diff/verify operations: record module keyword counts '
  + 'and hand-fixed segment fingerprints, or verify Python syntax and fingerprint stability.'

/** Operation parameters mirroring the original `diff_run.py` flags. */
export const parameters = {
  mode: {
    type: 'string',
    required: true,
    enum: ['diff', 'verify'],
    description: 'Subcommand mode: diff or verify.',
  },
  autoTestRoot: {
    type: 'string',
    description: 'auto_test submodule root (diff mode cwd).',
  },
  module: {
    type: 'string',
    description: 'Business comparison module name (diff mode).',
  },
  checkArgs: {
    type: 'string',
    description: 'CI-mode arguments passed to the module (diff mode).',
  },
  timeout: {
    type: 'integer',
    description: 'Delegated script timeout in seconds (diff mode).',
  },
  capApiDoc: {
    type: 'string',
    description: 'Capability document path recorded in the trace (diff mode).',
  },
  mcpClient: {
    type: 'string',
    description: 'mcp_client.py path (hand-fixed baseline or verify target).',
  },
  genCodeEngine: {
    type: 'string',
    description: 'gen_code_engine.py path (hand-fixed baseline or verify target).',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Trace JSON output path.',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Load the existing trace object or return an empty record. */
function loadOut(path: string): Record<string, unknown> {
  if (!isFile(path)) return {}
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return isRecord(parsed) ? parsed : {}
  } catch (_error) {
    // Unreadable or invalid trace JSON restarts from an empty object.
    return {}
  }
}

/** Count all keyword occurrences in one combined output string. */
function countKeywords(text: string): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const [name, keywords] of Object.entries(KEYWORDS)) {
    counts[name] = keywords.reduce((total, keyword) => total + countOccurrences(text, keyword), 0)
  }
  return counts
}

/**
 * Extract guarded `# hand-fixed` segments from Python source text.
 * @param text - source text to scan.
 * @returns the guarded segment texts.
 */
export function handFixedSegments(text: string): string[] {
  const lines = splitLines(text)
  const segments: string[] = []
  let index = 0
  while (index < lines.length) {
    const line = lines[index] ?? ''
    if (!HAND_FIXED_RE.test(line)) {
      index += 1
      continue
    }
    const indent = line.length - line.trimStart().length
    let end = index + 1
    while (end < lines.length) {
      const next = lines[end] ?? ''
      if (next.trim().length === 0) {
        if (indent === 0) break
        end += 1
        continue
      }
      const nextIndent = next.length - next.trimStart().length
      if (nextIndent < indent) break
      end += 1
    }
    segments.push(lines.slice(index, end).join('\n'))
    index = end
  }
  return segments
}

/**
 * Fingerprint the guarded hand-fixed segments of one file.
 * @param path - file path.
 * @returns segment count and SHA-256 digest, or null when the file is absent.
 */
export function handFixedFingerprint(path: string): Record<string, unknown> | null {
  if (!path || !isFile(path)) return null
  const segments = handFixedSegments(readText(path))
  const blob = segments.join('\n\n')
  return { segments: segments.length, digest: sha256Hex(blob) }
}

/** Check obvious Python 3 syntax errors in-process without spawning Python. */
function pythonSyntaxError(text: string): string | null {
  const lines = splitLines(text)
  const stack: Array<{ ch: string; line: number }> = []
  let triple: string | null = null
  let tripleLine = 0
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex] ?? ''
    const lineNumber = lineIndex + 1
    let i = 0
    while (i < line.length) {
      const ch = line[i] ?? ''
      if (triple !== null) {
        if (ch === '\\' && i + 1 < line.length) {
          i += 2
          continue
        }
        if (line.startsWith(triple, i)) {
          triple = null
          i += 3
          continue
        }
        i += 1
        continue
      }
      if (ch === '#') break
      if (ch === '\'' || ch === '"') {
        if (line.startsWith(ch.repeat(3), i)) {
          triple = ch.repeat(3)
          tripleLine = lineNumber
          i += 3
          continue
        }
        const quote = ch
        i += 1
        let closed = false
        while (i < line.length) {
          const current = line[i] ?? ''
          if (current === '\\') {
            i += 2
            continue
          }
          if (current === quote) {
            closed = true
            i += 1
            break
          }
          i += 1
        }
        if (!closed && !line.endsWith('\\')) {
          return `unterminated string literal (detected at line ${lineNumber}) (<unknown>, line ${lineNumber})`
        }
        continue
      }
      if (ch === '(' || ch === '[' || ch === '{') {
        stack.push({ ch, line: lineNumber })
      } else if (ch === ')' || ch === ']' || ch === '}') {
        const open = stack.pop()
        if (open === undefined) {
          return `unmatched '${ch}' (<unknown>, line ${lineNumber})`
        }
        const expected = open.ch === '(' ? ')' : open.ch === '[' ? ']' : '}'
        if (ch !== expected) {
          return `closing parenthesis '${ch}' does not match opening '${open.ch}' (<unknown>, line ${lineNumber})`
        }
      }
      i += 1
    }
    if (triple === null && stack.length === 0) {
      const stripped = line.trim()
      if (stripped.length > 0 && !stripped.startsWith('#')) {
        if (/^(?:async\s+)?(?:def|class|if|elif|else|for|while|try|except|finally|with|match|case)\b/.test(stripped)) {
          if (!stripped.includes(':')) {
            return `expected ':' (<unknown>, line ${lineNumber})`
          }
        }
        if (/^print\s+["']/.test(stripped)) {
          return `Missing parentheses in call to 'print'. Did you mean print(...)? (<unknown>, line ${lineNumber})`
        }
      }
    }
  }
  if (triple !== null) {
    return `unterminated triple-quoted string literal (detected at line ${lines.length}) (<unknown>, line ${tripleLine})`
  }
  const open = stack.at(-1)
  if (open !== undefined) {
    return `'${open.ch}' was never closed (<unknown>, line ${open.line})`
  }
  return null
}

/** Run diff mode and build its payload. */
function runDiff(args: Args, cwd: string): { payload: Record<string, unknown>; rc: number } {
  const stats: Record<string, unknown> = {}
  const issues: string[] = []
  const autoRootRaw = args.autoTestRoot ?? ''
  if (!isDir(resolve(cwd, autoRootRaw))) {
    return { payload: { error: `auto_test 工程不存在: ${posixPath(autoRootRaw)}` }, rc: 1 }
  }
  const moduleName = args.module ?? ''
  // Converted modules never spawn Python; both delegated runs report missing.
  const missing = `业务脚本缺失: ${moduleName}（禁止替代实现，报错停止）`
  const rcCheck = 127
  const outCheck = ''
  const errCheck = missing
  const rcFull = 127
  const outFull = ''
  const errFull = missing
  stats['check_rc'] = rcCheck
  stats['full_rc'] = rcFull
  const combined = `${outFull}\n${errFull}\n${outCheck}\n${errCheck}`
  Object.assign(stats, countKeywords(combined))
  stats['stdout_head'] = splitLines(outFull).slice(0, 40).join('\n')
  stats['stderr_head'] = splitLines(errFull || errCheck).slice(0, 20).join('\n')
  stats['cap_api_doc'] = posixPath(args.capApiDoc ?? '')
  const mcpClient = args.mcpClient ?? ''
  const genCodeEngine = args.genCodeEngine ?? ''
  stats['mcp_client_hand_fixed_before'] = handFixedFingerprint(
    mcpClient ? resolve(cwd, mcpClient) : '',
  )
  stats['gen_code_engine_hand_fixed_before'] = handFixedFingerprint(
    genCodeEngine ? resolve(cwd, genCodeEngine) : '',
  )
  if (rcFull === 127 || rcCheck === 127) {
    issues.push(typeof stats['stderr_head'] === 'string' && stats['stderr_head'].length > 0
      ? stats['stderr_head']
      : '业务脚本缺失')
  }
  const payload = loadOut(resolve(cwd, args.out))
  const updated: Record<string, unknown> = {
    ...payload,
    step: 'sync-api',
    mode: 'diff',
    module: moduleName,
    stats,
    issues,
    checked_at: formatDateTime(),
  }
  const ok = issues.length === 0
  updated['ok'] = ok
  updated['rc'] = issues.length > 0 ? 1 : 0
  return { payload: updated, rc: issues.length > 0 ? 1 : 0 }
}

/** Run verify mode and build its payload. */
function runVerify(args: Args, cwd: string): { payload: Record<string, unknown>; rc: number } {
  const stats: Record<string, unknown> = {}
  const issues: string[] = []
  const outPath = resolve(cwd, args.out)
  const payload = loadOut(outPath)
  const prevStats = isRecord(payload['stats']) ? payload['stats'] : {}
  const files: Array<[string, string]> = [
    ['mcp_client', args.mcpClient ?? ''],
    ['gen_code_engine', args.genCodeEngine ?? ''],
  ]
  for (const [name, rawPath] of files) {
    if (!rawPath) continue
    const filePath = resolve(cwd, rawPath)
    if (!isFile(filePath)) {
      issues.push(`${name} 文件不存在: ${posixPath(rawPath)}`)
      continue
    }
    const text = readText(filePath)
    const syntaxError = pythonSyntaxError(text)
    if (syntaxError === null) {
      stats[`${name}_ast_ok`] = true
    } else {
      stats[`${name}_ast_ok`] = false
      issues.push(`${name} 语法自检失败（${posixPath(rawPath)}）: ${syntaxError}`)
    }
    const marks = text.match(/#\s*hand-fixed/g)?.length ?? 0
    stats[`${name}_hand_fixed_marks`] = marks
    const before = prevStats[`${name}_hand_fixed_before`]
    const after = handFixedFingerprint(resolve(cwd, rawPath))
    if (isRecord(before) && after !== null) {
      const touched = before['digest'] !== after['digest']
        || before['segments'] !== after['segments']
      stats[`${name}_hand_fixed_touched`] = touched
      if (touched) {
        issues.push(
          `${name} 的 \`# hand-fixed\` 段发生变化（${posixPath(rawPath)}）——`
          + '跳过覆盖并告警，停步等人工决定；未经人明确认禁止提交',
        )
      }
    } else {
      stats[`${name}_hand_fixed_touched`] = null
    }
  }
  const updated: Record<string, unknown> = {
    ...payload,
    step: 'sync-api',
    mode: 'verify',
    stats: { ...prevStats, ...stats },
    issues,
    ok: issues.length === 0,
    rc: issues.length > 0 ? 1 : 0,
    verified_at: formatDateTime(),
  }
  return { payload: updated, rc: issues.length > 0 ? 1 : 0 }
}

/**
 * Run endpoint-diff diff or verify mode.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, pretty JSON output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  try {
    const result = args.mode === 'diff' ? runDiff(args, ctx.cwd) : runVerify(args, ctx.cwd)
    const outPath = resolve(ctx.cwd, args.out)
    mkdirSync(dirname(outPath), { recursive: true })
    const text = JSON.stringify(result.payload, null, 2)
    writeFileSync(outPath, text, 'utf8')
    return { exitCode: result.rc, output: text, data: result.payload }
  } catch (error) {
    return { exitCode: 1, output: errorMessage(error) }
  }
}
