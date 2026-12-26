/**
 * Shared crash-signature detection used by G1 (log search), S1 (process monitor),
 * and G2/G3 (smoke/assert runners).
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/pc-verify/crash-signature
 */

/** Literal crash patterns matched case-insensitively anywhere in the log. */
export const HARD_PATTERNS: readonly string[] = [
  'Segmentation fault',
  'SIGSEGV',
  'SIGABRT',
  'abort\\(\\)',
  'Assertion .+ failed',
  'Access violation',
  '0xC0000005',
  '0xC0000135',
  'double free',
  'stack smashing',
]

/** Generic words requiring whole-word matching plus negation-context exemption. */
export const SOFT_WORDS: readonly string[] = ['FATAL', 'panic', 'corruption']

/** Normal log phrases that suppress a soft-word match on the same line. */
export const NEGATION_HINTS: readonly string[] = [
  'no fatal', 'not fatal', 'non-fatal', 'nonfatal', 'any fatal error',
  'no panic', "don't panic", 'dont panic', 'panic handler', 'panic=0',
  'check passed', 'no corruption', 'not corrupt',
]

/** Default tail window in bytes (overridable with `VERIFY_CRASH_TAIL_BYTES`). */
export const DEFAULT_TAIL_BYTES: number = (() => {
  const raw = process.env.VERIFY_CRASH_TAIL_BYTES
  if (raw === undefined || raw === '') return 256 * 1024
  const parsed = Number.parseInt(raw, 10)
  return Number.isNaN(parsed) ? 256 * 1024 : parsed
})()

/** One crash-signature match. */
export interface CrashHit {
  /** Pattern or soft word that matched. */
  pattern: string
  /** Matched text. */
  match: string
  /** Trimmed text of the line containing the match. */
  line_text: string
  /** Trimmed context window around the match. */
  context: string
}

/** Escape regex metacharacters for literal soft-word matching. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Return the full line containing `position` in `content`. */
function lineAt(content: string, position: number): string {
  const start = content.lastIndexOf('\n', position - 1) + 1
  const endIndex = content.indexOf('\n', position)
  const end = endIndex === -1 ? content.length : endIndex
  return content.slice(start, end)
}

/**
 * Scan log content for crash signatures.
 * @param content - Log text to scan.
 * @param tailBytes - Tail window in bytes; 0 scans the whole content.
 * @returns Matches in hard-pattern then soft-word order.
 */
export function scanCrash(content: string, tailBytes: number = DEFAULT_TAIL_BYTES): CrashHit[] {
  if (!content) return []
  let text = content
  if (tailBytes && tailBytes > 0 && text.length > tailBytes) {
    text = text.slice(text.length - tailBytes)
    const newline = text.indexOf('\n')
    if (newline !== -1) text = text.slice(newline + 1)
  }
  const hits: CrashHit[] = []
  const appendHit = (pattern: string, match: RegExpExecArray): void => {
    const start = match.index
    const end = start + match[0].length
    hits.push({
      pattern,
      match: match[0],
      line_text: lineAt(text, start).trim(),
      context: text.slice(Math.max(0, start - 40), Math.min(text.length, end + 40)).trim(),
    })
  }
  for (const pattern of HARD_PATTERNS) {
    const expression = new RegExp(pattern, 'gi')
    for (const match of text.matchAll(expression)) appendHit(pattern, match)
  }
  for (const word of SOFT_WORDS) {
    const expression = new RegExp(`\\b${escapeRegExp(word)}\\b`, 'gi')
    for (const match of text.matchAll(expression)) {
      const line = lineAt(text, match.index)
      const lower = line.toLowerCase()
      if (NEGATION_HINTS.some(hint => lower.includes(hint))) continue
      appendHit(word, match)
    }
  }
  return hits
}
