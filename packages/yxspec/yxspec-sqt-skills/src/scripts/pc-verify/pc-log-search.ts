/**
 * PC log keyword search with incremental polling, timeout, crash evidence, and
 * silence detection.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/pc-verify/pc-log-search
 */

import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import { scanCrash } from './crash-signature.ts'
import type { CrashHit } from './crash-signature.ts'
import {
  normalizeNewlines,
  pyJsonDumps,
  pyReadText,
  pyRound,
  pySplitLines,
  resolveFrom,
  sleepSeconds,
} from './pc-verify-shared.ts'

/** Keyword match evidence. */
export interface KeywordMatch {
  /** Matched keyword. */
  kw: string
  /** 1-based line number of the first occurrence. */
  line: number
  /** Trimmed context around the match. */
  text: string
}

/** Matched/missing keyword lists for one class. */
export interface KeywordGroupResult {
  /** Keywords with at least one match. */
  matched: KeywordMatch[]
  /** Keywords not found. */
  missing: string[]
}

/** Result of searching keywords in a content block. */
export interface SearchKeywordsResult {
  /** `pass` only when primary keywords exist and all matched. */
  verdict: 'pass' | 'fail'
  /** Primary keyword results. */
  primary: KeywordGroupResult
  /** Secondary keyword results. */
  secondary: KeywordGroupResult
}

/** Arguments for {@link runSearch}. */
export interface SearchArgs {
  /** Log file path. */
  logFile: string
  /** Keywords list file path. */
  keywordsFile: string
  /** Maximum wait time in seconds. */
  timeout?: number
  /** Start at the current end of the log file. */
  seekEnd?: boolean
  /** Emit JSON to stdout. */
  json?: boolean
}

/**
 * Classify a keyword as a primary runtime token or a diagnostic secondary token.
 * @param kw - Keyword text.
 * @returns `primary` or `secondary`.
 */
export function classifyKeyword(kw: string): 'primary' | 'secondary' {
  if (kw.startsWith('[') && kw.includes(']')) return 'primary'
  if (kw.endsWith('.c')) return 'primary'
  if (kw.includes(' ') && !(kw.startsWith('') || kw.startsWith('tl_'))) return 'primary'
  return 'secondary'
}

/**
 * Load keywords from a UTF-8 (optional BOM) file, ignoring blank lines and `#` comments.
 * @param keywordsFile - Keywords file path.
 * @returns Keyword list.
 */
export function loadKeywords(keywordsFile: string): string[] {
  if (!existsSync(keywordsFile)) return []
  let text: string
  try {
    text = pyReadText(keywordsFile, { utf8Sig: true })
  } catch (_error) {
    return []
  }
  const keywords: string[] = []
  for (const raw of pySplitLines(text)) {
    const line = raw.trim()
    if (line && !line.startsWith('#')) keywords.push(line)
  }
  return keywords
}

/** Escape regex metacharacters. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Search keywords in a content block.
 * @param content - Content to search.
 * @param keywords - Keyword list.
 * @returns Verdict plus primary/secondary match results.
 */
export function searchKeywords(content: string, keywords: string[]): SearchKeywordsResult {
  const primaryKws = keywords.filter(kw => classifyKeyword(kw) === 'primary')
  const secondaryKws = keywords.filter(kw => classifyKeyword(kw) === 'secondary')
  const matchList = (list: string[]): [KeywordMatch[], string[]] => {
    const matched: KeywordMatch[] = []
    const missing: string[] = []
    for (const kw of list) {
      const expression = new RegExp(escapeRegExp(kw), 'i')
      const match = expression.exec(content)
      if (match) {
        const start = Math.max(0, match.index - 80)
        const end = Math.min(content.length, match.index + match[0].length + 80)
        matched.push({
          kw,
          line: content.slice(0, match.index).split('\n').length,
          text: content.slice(start, end).trim(),
        })
      } else {
        missing.push(kw)
      }
    }
    return [matched, missing]
  }
  const [pMatched, pMissing] = matchList(primaryKws)
  const [sMatched, sMissing] = matchList(secondaryKws)
  return {
    verdict: pMissing.length === 0 && primaryKws.length > 0 ? 'pass' : 'fail',
    primary: { matched: pMatched, missing: pMissing },
    secondary: { matched: sMatched, missing: sMissing },
  }
}

/**
 * Detect crash evidence in a full log and return its last 20 lines.
 * @param content - Log text.
 * @returns Crash hits and trailing lines.
 */
export function detectCrash(content: string): [CrashHit[], string[]] {
  const evidence = scanCrash(content, 0)
  const lastLines = content ? pySplitLines(content).slice(-20) : []
  return [evidence, lastLines]
}

/**
 * Build an empty failed search result for a keyword list.
 * @param keywords - Keyword list.
 * @returns Failed result with all keywords missing.
 */
export function makeEmptyResult(keywords: string[]): SearchKeywordsResult {
  const primaryKws = keywords.filter(kw => classifyKeyword(kw) === 'primary')
  const secondaryKws = keywords.filter(kw => classifyKeyword(kw) === 'secondary')
  return {
    verdict: 'fail',
    primary: { matched: [], missing: primaryKws },
    secondary: { matched: [], missing: secondaryKws },
  }
}

/** Read newly appended bytes from a text file starting at a byte offset. */
function readFromOffset(logFile: string, offset: number): { text: string; nextOffset: number } {
  const fd = openSync(logFile, 'r')
  try {
    const chunks: Buffer[] = []
    const buffer = Buffer.alloc(65536)
    let position = offset
    for (;;) {
      const read = readSync(fd, buffer, 0, buffer.length, position)
      if (read <= 0) break
      chunks.push(Buffer.from(buffer.subarray(0, read)))
      position += read
    }
    return {
      text: normalizeNewlines(Buffer.concat(chunks).toString('utf8')),
      nextOffset: position,
    }
  } finally {
    closeSync(fd)
  }
}

/**
 * Execute the log search through the skill tool contract.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, output lines, and structured result.
 */
export async function runSearch(args: SearchArgs, ctx: ScriptContext): Promise<ScriptResult> {
  const lines: string[] = []
  const logFile = resolveFrom(ctx.cwd, args.logFile)
  const keywords = loadKeywords(resolveFrom(ctx.cwd, args.keywordsFile))
  if (keywords.length === 0) {
    const errorPayload = { status: 'error', reason: '关键词文件为空或不存在' }
    return { exitCode: 2, output: pyJsonDumps(errorPayload), data: errorPayload }
  }
  const timeout = args.timeout ?? 30
  const seekEnd = args.seekEnd ?? false
  const emitJson = args.json ?? false
  const seekPos = seekEnd && existsSync(logFile) ? statSync(logFile).size : 0
  const startTime = Date.now() / 1000
  let lastSize = existsSync(logFile) ? seekPos : 0
  const lastSr = makeEmptyResult(keywords)
  const primaryKws = keywords.filter(kw => classifyKeyword(kw) === 'primary')
  const secondaryKws = keywords.filter(kw => classifyKeyword(kw) === 'secondary')
  let noPrimaryReason: string | null = null
  if (primaryKws.length === 0) {
    noPrimaryReason = '关键词全部被判为 secondary（无 primary 判据）：verdict 不可信。'
      + ' primary 词面特征见 classify_keyword()——[模块标签]、以 .c 结尾、'
      + '或含空格的日志消息片段。请在 VP 计划中补充可判定的日志原文关键词。'
    lines.push(`[pc_log_search] ⚠ ${noPrimaryReason}`)
  }

  for (;;) {
    const elapsed = Date.now() / 1000 - startTime
    if (!existsSync(logFile)) {
      if (elapsed >= timeout) {
        const result = {
          ...lastSr,
          crash_evidence: [] as CrashHit[],
          silence_evidence: {
            elapsed_s: pyRound(elapsed, 1),
            bytes_read: 0,
            reason: '日志文件未创建',
          },
          elapsed_s: pyRound(elapsed, 1),
        }
        if (emitJson) lines.push(pyJsonDumps(result, { ensureAscii: false }))
        return { exitCode: 3, output: lines.join('\n'), data: result }
      }
      await sleepSeconds(1)
      continue
    }

    const currentSize = statSync(logFile).size
    if (currentSize < lastSize) lastSize = 0

    if (currentSize > lastSize) {
      const appended = readFromOffset(logFile, lastSize)
      const newContent = appended.text
      lastSize = appended.nextOffset
      const sr = searchKeywords(newContent, keywords)
      lastSr.primary.matched.push(...sr.primary.matched)
      lastSr.secondary.matched.push(...sr.secondary.matched)
      const primaryHit = new Set(lastSr.primary.matched.map(item => item.kw))
      const secondaryHit = new Set(lastSr.secondary.matched.map(item => item.kw))
      lastSr.primary.missing = primaryKws.filter(kw => !primaryHit.has(kw))
      lastSr.secondary.missing = secondaryKws.filter(kw => !secondaryHit.has(kw))
      lastSr.verdict = lastSr.primary.missing.length === 0 && primaryKws.length > 0 ? 'pass' : 'fail'

      if (lastSr.verdict === 'pass') {
        let fullContent = ''
        try {
          fullContent = pyReadText(logFile)
        } catch (_error) {
          fullContent = ''
        }
        const [crashEvidence, lastLines] = detectCrash(fullContent)
        if (crashEvidence.length > 0) {
          const result = {
            ...lastSr,
            verdict: 'fail' as const,
            crash_evidence: { patterns: crashEvidence, last_lines: lastLines },
            elapsed_s: pyRound(elapsed, 1),
          }
          if (emitJson) lines.push(pyJsonDumps(result, { ensureAscii: false }))
          return { exitCode: 2, output: lines.join('\n'), data: result }
        }
        const result = {
          ...lastSr,
          crash_evidence: [] as CrashHit[],
          elapsed_s: pyRound(elapsed, 1),
        }
        if (emitJson) lines.push(pyJsonDumps(result, { ensureAscii: false }))
        return { exitCode: 0, output: lines.join('\n'), data: result }
      }
    }

    if (elapsed >= timeout) {
      let fullContent = ''
      if (existsSync(logFile)) {
        try {
          fullContent = pyReadText(logFile)
        } catch (_error) {
          fullContent = ''
        }
      }
      const [crashEvidence, lastLines] = detectCrash(fullContent)
      const totalRead = fullContent.length
      if (crashEvidence.length > 0) {
        const result = {
          ...lastSr,
          crash_evidence: { patterns: crashEvidence, last_lines: lastLines },
          elapsed_s: pyRound(elapsed, 1),
        }
        if (emitJson) lines.push(pyJsonDumps(result, { ensureAscii: false }))
        return { exitCode: 2, output: lines.join('\n'), data: result }
      }
      if (totalRead === 0) {
        const result = {
          ...makeEmptyResult(keywords),
          crash_evidence: [] as CrashHit[],
          silence_evidence: {
            elapsed_s: pyRound(elapsed, 1),
            bytes_read: 0,
            reason: '日志文件为空',
          },
          elapsed_s: pyRound(elapsed, 1),
        }
        if (emitJson) lines.push(pyJsonDumps(result, { ensureAscii: false }))
        return { exitCode: 3, output: lines.join('\n'), data: result }
      }
      const result: Record<string, unknown> = {
        ...lastSr,
        crash_evidence: [],
        elapsed_s: pyRound(elapsed, 1),
      }
      if (noPrimaryReason !== null) result.no_primary_keywords = noPrimaryReason
      if (emitJson) lines.push(pyJsonDumps(result, { ensureAscii: false }))
      return { exitCode: 1, output: lines.join('\n'), data: result }
    }
    await sleepSeconds(1)
  }
}

/** Model-facing description of the log keyword search. */
export const description = 'Search a PC log for primary/secondary keywords with timeout, '
  + 'incremental seek-end mode, crash-signature evidence, and silence detection.'

/** Operation parameters mirroring the original `pc_log_search.py` CLI flags. */
export const parameters = {
  logFile: {
    type: 'string',
    required: true,
    description: 'Log file path.',
  },
  keywordsFile: {
    type: 'string',
    required: true,
    description: 'Keyword list file (one keyword per line, # comments).',
  },
  timeout: {
    type: 'number',
    description: 'Maximum wait in seconds (default 30).',
  },
  seekEnd: {
    type: 'boolean',
    description: 'Start searching from the current end of the log file.',
  },
  json: {
    type: 'boolean',
    description: 'Emit JSON output.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the log search through the skill tool contract.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, output, and structured result when available.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  return runSearch(args, ctx)
}
