/**
 * Deterministic message-integrity checks over gherkin blocks and worker summaries:
 * placeholder leaks (S1), invalid hex frames (S2), and suspicious all-zero/all-F frames.
 * Converted from `frame_check.py`.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/sqt-case-design/frame-check
 */

import { globSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/* jscpd:ignore-start -- Python-compatible path, glob, text, and formatting helpers. */

/** Convert paths to forward slashes. */
function toPosix(path: string): string {
  return path.replaceAll('\\', '/')
}

/** Join a base directory and a glob pattern using Python `os.path.join` semantics. */
function joinPattern(base: string, pattern: string): string {
  return isAbsolute(pattern) ? pattern : join(base, pattern)
}

/** List one glob pattern sorted and POSIX-normalized. */
function listGlob(cwd: string, pattern: string): string[] {
  return globSync(toPosix(pattern), { cwd }).map(toPosix).sort()
}

/** Read text with universal newline normalization. */
function readText(path: string): string {
  return readFileSync(path, 'utf8').replace(/\r\n?/g, '\n')
}

/** Read a path resolved against the workspace root. */
function readAt(cwd: string, path: string): string {
  return readText(resolve(cwd, path))
}

/** Split text into lines like Python `str.splitlines()`. */
function splitLines(text: string): string[] {
  if (text.length === 0) return []
  const lines = text.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
}

/** Escape one literal string for use in a regular expression. */
function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Format the current local time as `YYYY-MM-DD HH:mm:ss`. */
function nowStr(): string {
  const now = new Date()
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} `
    + `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`
}

/** Render a string like Python's `repr()`. */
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

/** Render a list of strings like Python's `str(list)`. */
function pyStringList(values: readonly string[]): string {
  return `[${values.map(pyRepr).join(', ')}]`
}

/* jscpd:ignore-end */

/** Match an entire string against a pattern like Python `re.fullmatch`. */
function fullMatch(pattern: RegExp, value: string): boolean {
  const flags = pattern.flags.replace(/[gm]/g, '')
  return new RegExp(`^(?:${pattern.source})$`, flags).test(value)
}

/** Whether a token is a plausible two-byte frame group or placeholder. */
function isGroup(group: string): boolean {
  return fullMatch(/[0-9A-Fa-f]{2}|[A-Z]{1,2}|[0-9][A-Za-z]|[A-Za-z][0-9]/, group)
}

/** Extract fenced gherkin blocks with their 1-based start line numbers. */
function gherkinBlocks(text: string): { start: number; body: string[] }[] {
  const blocks: { start: number; body: string[] }[] = []
  const lines = splitLines(text)
  let index = 0
  while (index < lines.length) {
    const line = lines[index] ?? ''
    const stripped = line.trim()
    if (stripped.startsWith('```') && stripped.toLowerCase().includes('gherkin')) {
      const start = index + 2
      const body: string[] = []
      let cursor = index + 1
      while (cursor < lines.length && !(lines[cursor] ?? '').trim().startsWith('```')) {
        body.push(lines[cursor] ?? '')
        cursor += 1
      }
      blocks.push({ start, body })
      index = cursor + 1
    } else {
      index += 1
    }
  }
  return blocks
}

/** Scan one gherkin block for S1/S2 violations and S3 warnings. */
function scanBlock(
  rel: string,
  startLine: number,
  body: readonly string[],
  s1Patterns: readonly RegExp[],
  hexRe: RegExp,
  hexMinLen: number,
): { violations: Record<string, unknown>[]; warnings: Record<string, unknown>[] } {
  const violations: Record<string, unknown>[] = []
  const warnings: Record<string, unknown>[] = []
  let inExamples = false
  const stepPrefixes = ['Given', 'When', 'Then', 'And', 'But', 'Feature', 'Background', 'Scenario', '@', '#']
  for (let idx = 0; idx < body.length; idx += 1) {
    const lineno = startLine + idx
    const raw = (body[idx] ?? '').replace(/\n+$/, '')
    const stripped = raw.trim()
    if (stripped.toUpperCase().startsWith('EXAMPLES:')) {
      inExamples = true
      continue
    }
    if (stripped.length > 0 && !inExamples && !stepPrefixes.some(prefix => stripped.startsWith(prefix))) {
      inExamples = false
    }
    const targets: [string, string][] = []
    for (const match of raw.matchAll(/"([^"]*)"/g)) {
      targets.push(['step 参数', match[1] ?? ''])
    }
    if (stripped.startsWith('|')) {
      for (const cell of stripped.replace(/^\|+|\|+$/g, '').split('|')) {
        const trimmed = cell.trim()
        if (trimmed.length > 0) targets.push(['Examples 单元格', trimmed])
      }
    }
    for (const [where, value] of targets) {
      for (const pattern of s1Patterns) {
        if (pattern.test(value)) {
          violations.push({
            check: 'S1',
            path: rel,
            line: lineno,
            where,
            hit: pattern.source,
            text: value.slice(0, 80),
          })
          break
        }
      }
      if (value.toLowerCase().includes('0x')) continue
      const compact = value.replaceAll(' ', '')
      const trimmedValue = value.trim()
      const groups = trimmedValue.length === 0 ? [] : trimmedValue.split(/\s+/)
      const candidate = compact.length >= hexMinLen
        && groups.length >= 2
        && groups.every(group => isGroup(group))
      if (!candidate) continue
      if (!fullMatch(hexRe, trimmedValue)) {
        const badGroups = groups.filter(group => !fullMatch(/[0-9A-Fa-f]{2}/, group))
        violations.push({
          check: 'S2',
          path: rel,
          line: lineno,
          where,
          hit: `hex 帧非法（非法字节组: ${pyStringList(badGroups.slice(0, 3))}）`,
          text: value.slice(0, 80),
        })
      } else {
        const upper = compact.toUpperCase()
        const allZero = /^0*$/.test(upper)
        const allF = /^F*$/.test(upper)
        if (allZero || allF) {
          warnings.push({
            check: 'S3',
            path: rel,
            line: lineno,
            where,
            hit: '全 0/全 F 帧疑占位',
            text: value.slice(0, 80),
          })
        }
      }
    }
  }
  return { violations, warnings }
}

/** Model-facing description of the message-integrity check. */
export const description = 'Check gherkin step parameters and Examples cells for placeholder leaks (S1), '
  + 'invalid hex frames (S2), and suspicious all-zero/all-F frames (S3).'

/** Operation parameters mirroring the original `frame_check.py` CLI flags. */
export const parameters = {
  tcDir: {
    type: 'string',
    required: true,
    description: 'Split-file artifact root (main library).',
  },
  invocationsRoot: {
    type: 'string',
    required: true,
    description: 'Worker summary trace directory.',
  },
  s1Patterns: {
    type: 'string',
    required: true,
    description: 'Comma-separated S1 placeholder/ellipsis literals.',
  },
  s2HexRe: {
    type: 'string',
    required: true,
    description: 'S2 valid hex-frame regular expression.',
  },
  hexMinLen: {
    type: 'integer',
    required: true,
    description: 'Minimum hex length for a suspected frame.',
  },
  gherkinFence: {
    type: 'string',
    required: true,
    description: 'Gherkin code-fence marker (accepted for CLI parity).',
  },
  maxItems: {
    type: 'integer',
    required: true,
    description: 'Maximum violation list length.',
  },
  archiveExclude: {
    type: 'string',
    required: true,
    description: 'Fresh archive path excluded from scanning.',
  },
  strict: {
    type: 'boolean',
    description: 'In strict mode warnings also fail the gate.',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Gate trace JSON output path.',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is already JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the message-integrity check.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured result.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const cwd = ctx.cwd
  const s1Res = args.s1Patterns.split(',')
    .filter(item => item.trim().length > 0)
    .map(item => new RegExp(escapeRegex(item.trim())))
  const hexRe = new RegExp(args.s2HexRe)
  const violations: Record<string, unknown>[] = []
  const warnings: Record<string, unknown>[] = []
  const mdFiles = listGlob(cwd, joinPattern(args.tcDir, '**/*.md'))
    .filter(path => !path.includes(args.archiveExclude) && !path.includes(toPosix(args.archiveExclude))
      && !path.includes('.bak') && !path.includes('worktrees') && !path.includes('_core_vendor'))
  const jsonFiles = listGlob(cwd, joinPattern(args.invocationsRoot, '*.json'))
  const files = mdFiles.concat(jsonFiles).sort()
  let filesScanned = 0
  const summaryRe = /"((?:[0-9A-Fa-f]{2} ){4,}[0-9A-Fa-f]{2}|\S*(?:\.\.\.|XX|<待填>)[^"]*)"/g
  for (const path of files) {
    const rel = toPosix(path)
    const text = readAt(cwd, path)
    filesScanned += 1
    if (path.endsWith('.json')) {
      for (const match of text.matchAll(summaryRe)) {
        const start = match.index
        const lineNo = text.slice(0, start).split('\n').length
        const value = match[1] ?? ''
        if (s1Res.some(pattern => pattern.test(value))) {
          violations.push({
            check: 'S1',
            path: rel,
            line: lineNo,
            where: 'worker 摘要',
            hit: '占位/省略',
            text: value.slice(0, 80),
          })
        } else if (value.replaceAll(' ', '').length >= args.hexMinLen && !fullMatch(hexRe, value.trim())) {
          violations.push({
            check: 'S2',
            path: rel,
            line: lineNo,
            where: 'worker 摘要',
            hit: 'hex 非法',
            text: value.slice(0, 80),
          })
        }
      }
      continue
    }
    for (const block of gherkinBlocks(text)) {
      const scanned = scanBlock(rel, block.start, block.body, s1Res, hexRe, args.hexMinLen)
      violations.push(...scanned.violations)
      warnings.push(...scanned.warnings)
    }
  }

  const p0 = violations.length
  const stats = {
    files_scanned: filesScanned,
    s1_violations: violations.filter(item => item['check'] === 'S1').length,
    s2_violations: violations.filter(item => item['check'] === 'S2').length,
    warnings: warnings.length,
    p0_block: p0,
    strict: args.strict === true,
  }
  const status = p0 === 0 ? 'pass' : 'fail'
  const rc = p0 > 0 || (args.strict === true && warnings.length > 0) ? 1 : 0
  const result = {
    ok: rc === 0,
    rc,
    status,
    stats,
    violations: violations.slice(0, args.maxItems),
    warnings: warnings.slice(0, args.maxItems),
    issues: p0 > 0 ? [`S1/S2 P0 block ×${p0}——阶段 blocked，修复后重跑门控`] : [],
    mode: 'msg-integrity',
    checked_at: nowStr(),
  }
  const outPath = resolve(cwd, args.out)
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, JSON.stringify(result, null, 2), 'utf8')
  return { exitCode: rc, output: JSON.stringify(result, null, 2), data: result }
}
