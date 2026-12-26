/**
 * Device log query, reset detection, crash-pattern analysis, real-time wait,
 * and stability-window analysis.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/sqt-auto-test/search-log
 */

import { closeSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  errorMessage,
  formatStamp,
  isRecord,
  joinPathLike,
  prettyJson,
  pyFloatStr,
  pyList,
  pyRepr,
  pyRound,
  pyStr,
  readTextUtf8,
  readLinesKeepEnds,
  sleep,
  splitLines,
  statOrNull,
  validateLogSelection,
  writeJsonFile,
} from './common.ts'
import type { JsonObject } from './common.ts'
import { run as runDiagnoseReset } from './diagnose-reset.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Device log timestamp at line start (`[HH:MM:SS.mmm]`). */
const TIMESTAMP_RE = /^\[?(\d{2}):(\d{2}):(\d{2})\.(\d{3})\]?/
/** LogviewCmd inline timestamp (`YYYY-MM-DD HH:MM:SS.mmm`). */
const LOGVIEWCMD_TS_RE = /\d{4}-\d{2}-\d{2}\s+(\d{2}):(\d{2}):(\d{2})\.(\d{3})/

/** Default silence threshold for --crash-pattern. */
export const DEFAULT_SILENCE_S = 3.0
/** Default context line count for --crash-pattern. */
export const DEFAULT_CONTEXT = 8
/** Default minimum signature cluster size. */
export const DEFAULT_MIN_CLUSTER = 2
/** Boot-loop period standard-deviation threshold. */
export const PERIODIC_STD_THRESHOLD = 5.0
/** Minimum silence gaps required for periodicity. */
export const PERIODIC_MIN_GAPS = 2
/** Maximum signature text length. */
export const SIG_TEXT_MAX = 50

/** One diagnostic keyword rule. */
export interface DiagKeyword {
  /** Stable keyword name used as the hit key. */
  name: string
  /** Regular expression source matching the keyword. */
  pattern: string
  /** Case-insensitive exclusion patterns suppressing false positives. */
  exclude: readonly string[]
  /** Whether the main pattern is case-sensitive. */
  case_sensitive: boolean
}

/** Generic crash diagnostic keyword rules. */
export const DIAG_KEYWORDS: readonly DiagKeyword[] = [
  { name: 'Assert', pattern: '\\bAssert\\b', exclude: [], case_sensitive: true },
  { name: 'fault', pattern: '\\bfault\\b', exclude: ['fault\\s*=\\s*0x00'], case_sensitive: false },
  { name: 'os_reset', pattern: '\\bos_reset\\b', exclude: [], case_sensitive: false },
  { name: 'wait_reset', pattern: '\\bwait\\b.*\\breset\\b', exclude: [], case_sensitive: false },
  {
    name: 'stack',
    pattern: '\\bstack\\b',
    exclude: ['call stack', 'stack trace', 'stack overflow check'],
    case_sensitive: false,
  },
  {
    name: 'timeout',
    pattern: '\\btimeout\\b',
    exclude: [
      'auth timeout',
      'reconnect timeout',
      'timeout[=\\s]+0(?:\\D|$)',
      'charger heartbeat timeout',
    ],
    case_sensitive: false,
  },
  {
    name: 'NULL',
    pattern: '\\bNULL\\b',
    exclude: [
      'ports\\s*=\\s*null',
      'value\\s*=\\s*null',
      '\\=\\s*null',
      '\\bis\\s+not\\s+NULL\\b',
      '\\bnot\\s+NULL\\b',
    ],
    case_sensitive: true,
  },
  { name: 'invalid', pattern: '\\binvalid\\b', exclude: ['pos is invalid'], case_sensitive: false },
  { name: 'deadlock', pattern: '\\bdeadlock\\b', exclude: [], case_sensitive: false },
]

/** Business-periodic print whitelist filtered before reset/crash analysis. */
export const BUSINESS_PERIODIC_KEYWORDS: readonly string[] = [
  'timer\\.c:\\d+\\]?\\s+run\\s+\\d+\\s+sec',
  'sys_time\\.c:\\d+\\]?\\s+heartbeat',
  'sys_tsk\\.c:\\d+\\]?\\s+tick',
]

/** Hard assert evidence matcher shared by reset and stability checks. */
export const ASSERT_PAT = new RegExp([
  'Assert\\s+type:\\s*\\d+',
  'ASSERT\\(',
  'assert\\s+failed',
  'system\\s+reset\\s+now',
  'system\\s+power\\s+off\\s+now',
  'try\\s+reset\\s+(modem|mpu)',
].join('|'), 'i')

/** Firmware process-start event matcher. */
const FW_MAIN_START_RE = /fw\s+main\s+start/i

/** Heapinfo line matcher. */
const HEAPINFO_RE = /heapinfo:\s*total:(\d+)\s+free:(\d+)\s+used:(\d+)\s+hismin:(\d+)/i

/** Signature extraction matcher. */
const SIG_RE = /\[(?:[A-Z]-)?(\w+\.c):(\d+)\]\s*(.*)/

/** Involved source file matcher. */
const SOURCE_FILE_RE = /\[(?:[A-Z]-)?(\w+\.c):\d+\]/

/** Cache of compiled keyword regexes keyed by flags and source. */
const REGEX_CACHE = new Map<string, RegExp | null>()

/** Compile a regex once, returning null for invalid patterns. */
function cachedRegex(pattern: string, flags: string): RegExp | null {
  const key = `${flags}\u0000${pattern}`
  if (REGEX_CACHE.has(key)) return REGEX_CACHE.get(key) ?? null
  try {
    const compiled = new RegExp(pattern, flags)
    REGEX_CACHE.set(key, compiled)
    return compiled
  } catch (_error) {
    REGEX_CACHE.set(key, null)
    return null
  }
}

/** Resolve business periodic patterns including the environment extension. */
function resolveBusinessPeriodicPatterns(): string[] {
  const resolved = [...BUSINESS_PERIODIC_KEYWORDS]
  const extra = (process.env['YXSPEC_BUSINESS_PERIODIC_KEYWORDS'] ?? '').trim()
  if (extra.length > 0) {
    for (const part of extra.split(';')) {
      const trimmed = part.trim()
      if (trimmed.length > 0) resolved.push(trimmed)
    }
  }
  return resolved
}

const RESOLVED_BUSINESS_PERIODIC = resolveBusinessPeriodicPatterns()

/**
 * Scan lines for hard assert evidence.
 * @param lines - log lines.
 * @returns matching lines.
 */
export function scanAssertEvidence(lines: readonly string[]): string[] {
  return lines.filter(line => ASSERT_PAT.test(line))
}

/**
 * Decide whether one line triggers a diagnostic keyword.
 * @param keyword - keyword configuration.
 * @param line - log line.
 * @returns true when the main pattern matches with no exclusion hit.
 */
export function isRealFatal(keyword: DiagKeyword, line: string): boolean {
  const flags = keyword.case_sensitive ? '' : 'i'
  const pattern = cachedRegex(keyword.pattern, flags)
  if (pattern === null || !pattern.test(line)) return false
  return !keyword.exclude.some((exclude) => {
    const excludeRe = cachedRegex(exclude, 'i')
    return excludeRe !== null && excludeRe.test(line)
  })
}

/**
 * Decide whether a line is a whitelisted business-periodic print.
 * @param line - log line.
 * @returns true when a periodic pattern matches case-insensitively.
 */
export function isBusinessPeriodic(line: string): boolean {
  return RESOLVED_BUSINESS_PERIODIC.some((pattern) => {
    const regex = cachedRegex(pattern, 'i')
    return regex !== null && regex.test(line)
  })
}

/**
 * Parse a log line timestamp into milliseconds since midnight.
 * @param line - log line.
 * @returns timestamp milliseconds, or null when no timestamp exists.
 */
export function parseTimestampMs(line: string): number | null {
  let match = TIMESTAMP_RE.exec(line)
  if (match === null) match = LOGVIEWCMD_TS_RE.exec(line)
  if (match === null) return null
  const hours = Number.parseInt(match[1] ?? '0', 10)
  const minutes = Number.parseInt(match[2] ?? '0', 10)
  const seconds = Number.parseInt(match[3] ?? '0', 10)
  const millis = Number.parseInt(match[4] ?? '0', 10)
  return hours * 3_600_000 + minutes * 60_000 + seconds * 1_000 + millis
}

/** Determine whether one line matches filters/excludes. */
function lineMatches(line: string, filters: readonly string[], excludes: readonly string[]): boolean {
  const lower = line.toLowerCase()
  if (excludes.length > 0 && excludes.some(keyword => lower.includes(keyword.toLowerCase()))) return false
  if (filters.length === 0) return true
  return filters.some(keyword => lower.includes(keyword.toLowerCase()))
}

/** Load keywords-file lines, warning on missing or empty files. */
function loadKeywordsFile(keywordsFile: string | undefined, cwd: string, out: string[]): string[] {
  if (keywordsFile === undefined || keywordsFile.length === 0) return []
  const abs = resolve(cwd, keywordsFile)
  if (statOrNull(abs) === null) {
    out.push(`[WARN] keywords-file not found: ${keywordsFile}（忽略，仅用 --filter）`)
    return []
  }
  const keywords = splitLines(readTextUtf8(abs))
    .map(line => line.trim())
    .filter(line => line.length > 0 && !line.startsWith('#'))
  if (keywords.length === 0) {
    out.push(`[WARN] keywords-file is empty: ${keywordsFile}（忽略，仅用 --filter）`)
  }
  return keywords
}

/** Count lines matching the OR keyword set. */
function cmdCount(
  logInfo: LogFileInfo,
  filters: readonly string[],
  excludes: readonly string[],
  extraKeywords: readonly string[],
  out: string[],
): number {
  const allKeywords = [...filters, ...extraKeywords]
  let total = 0
  let matched = 0
  const perKeyword = new Map<string, number>()
  for (const keyword of allKeywords) {
    if (!perKeyword.has(keyword)) perKeyword.set(keyword, 0)
  }
  const lines = splitLines(readTextUtf8(logInfo.abs)).map(line => line.trimEnd())
  for (const line of lines) {
    total += 1
    if (lineMatches(line, allKeywords, excludes)) matched += 1
    if (allKeywords.length > 0) {
      const low = line.toLowerCase()
      for (const keyword of allKeywords) {
        if (low.includes(keyword.toLowerCase())) {
          perKeyword.set(keyword, (perKeyword.get(keyword) ?? 0) + 1)
        }
      }
    }
  }
  out.push(`[INFO] File: ${logInfo.name}`)
  if (allKeywords.length > 0) out.push(`[INFO] Keywords (${allKeywords.length}): ${pyList(allKeywords)}`)
  out.push(`[COUNT] Total: ${total}  Matched: ${matched}`)
  if (allKeywords.length > 0) {
    out.push('[PER-KEYWORD] 每词命中行数:')
    for (const keyword of allKeywords) out.push(`  ${keyword}: ${perKeyword.get(keyword) ?? 0}`)
  } else if (matched > 0) {
    out.push(`[TIP] python search_log.py --latest --search --head ${Math.min(matched, 50)}`)
  }
  return 0
}

/** Print matching lines up to the head limit. */
function cmdSearch(
  logInfo: LogFileInfo,
  filters: readonly string[],
  excludes: readonly string[],
  head: number,
  extraKeywords: readonly string[],
  out: string[],
): number {
  const allKeywords = [...filters, ...extraKeywords]
  out.push(`[INFO] File: ${logInfo.name}`)
  if (allKeywords.length > 0) out.push(`[INFO] Keywords (${allKeywords.length}): ${pyList(allKeywords)}`)
  out.push('---')
  let total = 0
  let matched = 0
  const lines = splitLines(readTextUtf8(logInfo.abs)).map(line => line.trimEnd())
  for (const line of lines) {
    total += 1
    if (lineMatches(line, allKeywords, excludes)) {
      matched += 1
      if (matched <= head) out.push(line)
    }
  }
  out.push('---')
  out.push(`[INFO] Total: ${total}  Matched: ${matched}  Shown: ${Math.min(matched, head)}`)
  if (matched > head) {
    out.push(`[TIP] ${matched - head} lines not shown, use --head ${matched} to see all`)
  }
  return 0
}

/** First `fw main start` occurrence metadata. */
export interface FirstLineHit {
  lno: number
  line: string
}

/** Count `fw main start` occurrences and remember the first one. */
function countFwMainStart(lines: readonly string[]): [number, FirstLineHit | null] {
  let count = 0
  let firstLine: FirstLineHit | null = null
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? ''
    if (FW_MAIN_START_RE.test(line)) {
      count += 1
      if (firstLine === null) firstLine = { lno: index + 1, line: line.slice(0, 200) }
    }
  }
  return [count, firstLine]
}

/** Reset-file line entry for JSON output. */
export interface ResetLineEntry {
  lno: number
  line: string
}

/** Reset JSON emitted by check_reset. */
export interface ResetResult {
  verdict: string
  reconnect_count: number
  stale_count: number
  usb_reenum_count: number
  fw_start_count: number
  fw_restarts: number
  fw_start_first: FirstLineHit | null
  asserts: ResetLineEntry[]
  usb_reenums: ResetLineEntry[]
  log_file: string
}

/** Analyze reset evidence with check_reset output. */
async function cmdCheckReset(
  logInfo: LogFileInfo,
  jsonOut: boolean,
  ctx: ScriptContext,
  out: string[],
): Promise<ScriptResult> {
  const text = readTextUtf8(logInfo.abs)
  const rawLines = readLinesKeepEnds(text)
  const reconnects: ResetLineEntry[] = []
  const usbReenums: ResetLineEntry[] = []
  const asserts: ResetLineEntry[] = []
  let totalLines = 0
  for (let index = 0; index < rawLines.length; index++) {
    const line = (rawLines[index] ?? '').trimEnd()
    const lno = index + 1
    totalLines += 1
    if (ASSERT_PAT.test(line)) asserts.push({ lno, line })
    if (line.includes('[CAT_LOG][RECONNECT]')) {
      reconnects.push({ lno, line })
      continue
    }
    if (line.includes('[device] waiting for device')) {
      usbReenums.push({ lno, line })
    }
  }
  const [fwStartCount, fwStartFirst] = countFwMainStart(rawLines)
  const fwRestarts = Math.max(0, fwStartCount - 1)
  out.push(`[INFO] File: ${logInfo.name}`)
  out.push(`[INFO] Total lines: ${totalLines}`)
  out.push('---')
  const hasIssue = fwRestarts > 0 || reconnects.length > 0 || usbReenums.length > 0 || asserts.length > 0
  if (asserts.length > 0) {
    out.push(`[CRIT] 软件 Assert / OS_RESET 触发 ${asserts.length} 次（最高优先级证据，必须修复）：`)
    for (const item of asserts) out.push(`  line ${item.lno}: ${item.line}`)
  }
  if (fwRestarts > 0) {
    const first = fwStartFirst ?? { lno: 0, line: '' }
    out.push(`[CRIT] 进程级重启 ${fwRestarts} 次（fw main start 出现 ${fwStartCount} 次）：`)
    out.push(`       首次: line ${first.lno}: ${first.line}`)
  }
  if (usbReenums.length > 0) {
    out.push(`[WARN] 设备复位证据 — USB 重枚举 ${usbReenums.length} 次（设备断开后重新连接，等同硬复位）：`)
    for (const item of usbReenums) out.push(`  line ${item.lno}: ${item.line}`)
  }
  if (reconnects.length > 0) {
    out.push(`[WARN] 设备复位证据 — RECONNECT 标记 ${reconnects.length} 次（LogviewCmd 退出并被 watchdog 重启，对应设备一次复位）：`)
    for (const item of reconnects) out.push(`  line ${item.lno}: ${item.line}`)
  }
  if (!hasIssue) {
    out.push('[OK] 无异常：fw main start 仅 1 次，无 RECONNECT/STALE/USB 重枚举/Assert')
    return { exitCode: 0, output: out.join('\n') }
  }
  out.push('\n[TIP] 查看复位/重连后的初始化日志：')
  out.push('       python search_log.py --latest --search --filter "init" --head 30')
  let data: ResetResult | undefined
  if (jsonOut) {
    const resetResult: ResetResult = {
      verdict: 'reset_detected',
      reconnect_count: reconnects.length,
      stale_count: 0,
      usb_reenum_count: usbReenums.length,
      fw_start_count: fwStartCount,
      fw_restarts: fwRestarts,
      fw_start_first: fwStartFirst,
      asserts: asserts.map(item => ({ lno: item.lno, line: item.line })),
      usb_reenums: usbReenums.map(item => ({ lno: item.lno, line: item.line })),
      log_file: logInfo.display,
    }
    data = resetResult
    out.push(JSON.stringify(resetResult, null, 2))
    if (process.env['AUTO_DIAGNOSE_RESET'] === '1') {
      const resetFileDisplay = joinPathLike(dirname(logInfo.display), 'reset_detection.json')
      writeJsonFile(resetFileDisplay, ctx.cwd, resetResult)
      const projectPath = process.env['PROJECT_PATH'] ?? 'project/source/app_src'
      const diagnosis = await runDiagnoseReset({
        input: resetFileDisplay,
        logFile: logInfo.display,
        projectPath,
        output: joinPathLike(dirname(logInfo.display), 'reset_diagnosis.md'),
        jsonOutput: joinPathLike(dirname(logInfo.display), 'reset_diagnosis.json'),
        scope: 'project/source/app_src',
      }, ctx)
      if (diagnosis.output.length > 0) out.push(diagnosis.output)
    }
  }
  return { exitCode: 1, output: out.join('\n'), ...(data === undefined ? {} : { data }) }
}

/**
 * Extract crash signature and precise location from one line.
 * @param line - log line to summarize.
 * @returns cross-build signature and precise location.
 */
export function extractSignature(line: string): [string, string] {
  const match = SIG_RE.exec(line)
  if (match !== null) {
    const filename = match[1] ?? ''
    const lineNo = match[2] ?? ''
    const text = (match[3] ?? '').slice(0, SIG_TEXT_MAX)
    const textKey = text.replace(/\b0x[0-9a-fA-F]+\b|\b\d+\b/g, 'N').trim()
    return [`${filename} | ${textKey}`, `${filename}:${lineNo}`]
  }
  const textKey = line.slice(-SIG_TEXT_MAX).replace(/\b0x[0-9a-fA-F]+\b|\b\d+\b/g, 'N').trim()
  return [textKey, '']
}

/** Append one line to a bounded context ring buffer. */
function pushRingLine(ring: readonly string[], line: string, maxLength: number): string[] {
  if (maxLength <= 0) return [...ring]
  const next = [...ring, line]
  return next.length > maxLength ? next.slice(next.length - maxLength) : next
}

/**
 * Collect silence gaps from lines, optionally skipping business-periodic prints.
 * @param lines - log lines.
 * @param silenceSeconds - silence threshold in seconds.
 * @param contextLines - context ring-buffer line count.
 * @param skipPeriodic - skip whitelisted periodic prints entirely.
 * @returns collected gaps and timestamped line count.
 */
function collectCrashGaps(
  lines: readonly string[],
  silenceSeconds: number,
  contextLines: number,
  skipPeriodic: boolean,
): { gaps: JsonObject[]; totalTs: number } {
  const gaps: JsonObject[] = []
  let ring: string[] = []
  let prevMs: number | null = null
  let totalTs = 0
  for (const line of lines) {
    if (skipPeriodic && isBusinessPeriodic(line)) continue
    const ms = parseTimestampMs(line)
    if (ms === null) {
      ring = pushRingLine(ring, line, contextLines)
      continue
    }
    totalTs += 1
    if (prevMs !== null) {
      let deltaMs = ms - prevMs
      if (deltaMs < -3_600_000) deltaMs += 86_400_000
      if (deltaMs >= Math.trunc(silenceSeconds * 1000)) {
        gaps.push({
          gap_sec: pyRound(deltaMs / 1000, 2),
          before_ms: prevMs,
          after_ms: ms,
          last_lines: [...ring],
          resume_line: line,
        })
      }
    }
    ring = pushRingLine(ring, line, contextLines)
    prevMs = ms
  }
  return { gaps, totalTs }
}

/** Compute silence period average and standard deviation. */
function periodStats(gaps: readonly JsonObject[]): [number | null, number | null] {
  if (gaps.length < 2) return [null, null]
  const periods: number[] = []
  for (let index = 1; index < gaps.length; index++) {
    let period = Number(gaps[index]?.['before_ms'] ?? 0) - Number(gaps[index - 1]?.['before_ms'] ?? 0)
    if (period < 0) period += 86_400_000
    periods.push(period / 1000)
  }
  const avg = periods.reduce((sum, value) => sum + value, 0) / periods.length
  const variance = periods.reduce((sum, value) => sum + (value - avg) ** 2, 0) / periods.length
  return [avg, Math.sqrt(variance)]
}

/** Scan generic diagnostic keywords across a file. */
function scanDiagKeywordsFile(logInfo: LogFileInfo): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const keyword of DIAG_KEYWORDS) counts[keyword.name] = 0
  const lines = splitLines(readTextUtf8(logInfo.abs)).map(line => line.trimEnd())
  for (const line of lines) {
    if (isBusinessPeriodic(line)) continue
    for (const keyword of DIAG_KEYWORDS) {
      if (isRealFatal(keyword, line)) counts[keyword.name] = (counts[keyword.name] ?? 0) + 1
    }
  }
  return counts
}

/** Run crash-pattern silence analysis and print diagnostics. */
function cmdCrashPattern(
  logInfo: LogFileInfo,
  silenceSeconds: number,
  contextLines: number,
  minCluster: number,
  out: string[],
): number {
  const lines = splitLines(readTextUtf8(logInfo.abs)).map(line => line.trimEnd())
  const { gaps, totalTs } = collectCrashGaps(lines, silenceSeconds, contextLines, false)
  out.push(`[INFO] File: ${logInfo.name}`)
  out.push(`[INFO] Timestamped lines: ${totalTs}`)
  out.push(`[INFO] Silence threshold: ${pyFloatStr(silenceSeconds)}s  Context: ${contextLines} lines`)
  out.push('---')
  if (gaps.length === 0) {
    out.push('[OK] 无静默窗口，设备运行稳定')
    return 0
  }
  const [avgPeriod, stdPeriod] = periodStats(gaps)
  const isPeriodic = avgPeriod !== null && stdPeriod !== null
    && stdPeriod < PERIODIC_STD_THRESHOLD && gaps.length >= PERIODIC_MIN_GAPS
  let periodText = ''
  if (avgPeriod !== null && stdPeriod !== null) {
    periodText = `  平均间隔: ${avgPeriod.toFixed(1)}s  标准差: ${stdPeriod.toFixed(1)}s`
    periodText += isPeriodic ? '  → ⚠️ 高度规律（疑似定时 boot-loop）' : '  → 不规律（偶发）'
  }
  out.push(`[CRASH-PATTERN] 检测到 ${gaps.length} 次静默（>${pyFloatStr(silenceSeconds)}s）${periodText}`)
  const clusters = new Map<string, JsonObject[]>()
  const preciseMap = new Map<string, string>()
  for (const gap of gaps) {
    const lastLines = Array.isArray(gap['last_lines']) ? gap['last_lines'] as string[] : []
    const last = lastLines[lastLines.length - 1] ?? ''
    const [sig, precise] = extractSignature(last)
    const list = clusters.get(sig) ?? []
    list.push(gap)
    clusters.set(sig, list)
    if (!preciseMap.has(sig) && precise.length > 0) preciseMap.set(sig, precise)
  }
  const fixed = [...clusters.entries()].filter(([, list]) => list.length >= minCluster)
  if (fixed.length > 0) {
    out.push(`\n固定崩溃点（出现 ≥${minCluster} 次，按频率排序）：`)
    for (const [sig, gapList] of [...fixed].sort((a, b) => b[1].length - a[1].length)) {
      const first = gapList[0]
      if (first === undefined) continue
      const precise = preciseMap.get(sig) ?? ''
      out.push(`\n  ── 签名（跨构建稳定）: ${sig}`)
      if (precise.length > 0) out.push(`     精确位置（本轮）  : ${precise}`)
      out.push(`     出现次数: ${gapList.length}/${gaps.length}  `
        + `典型静默时长: ${pyFloatStr(Number(first['gap_sec'] ?? 0))}s`)
      const lastLines = Array.isArray(first['last_lines']) ? first['last_lines'] as string[] : []
      out.push(`     崩溃前 ${Math.min(3, lastLines.length)} 行（典型）：`)
      for (const line of lastLines.slice(-3)) out.push(`       ${line}`)
      out.push(`     静默后首行: ${pyStr(first['resume_line']).slice(0, 100)}`)
    }
  } else {
    out.push('\n无固定崩溃点（各次崩溃位置不同）：')
    for (let index = 0; index < gaps.length; index++) {
      const gap = gaps[index]
      if (gap === undefined) continue
      const lastLines = Array.isArray(gap['last_lines']) ? gap['last_lines'] as string[] : []
      const last = lastLines[lastLines.length - 1] ?? '(无日志)'
      out.push(`  [${index + 1}] 静默 ${pyFloatStr(Number(gap['gap_sec'] ?? 0))}s，最后行: ${last.slice(0, 100)}`)
    }
  }
  const singles = [...clusters.entries()].filter(([, list]) => list.length < minCluster)
  if (singles.length > 0 && fixed.length > 0) {
    out.push('\n其他静默（出现1次，未聚类）：')
    for (const [sig, gapList] of singles) {
      out.push(`  ${sig}  静默 ${pyFloatStr(Number(gapList[0]?.['gap_sec'] ?? 0))}s`)
    }
  }
  out.push('\n通用诊断关键词扫描（全文件，供 Worker 分析原因）：')
  const kwCounts = scanDiagKeywordsFile(logInfo)
  let anyHit = false
  for (const [keyword, count] of Object.entries(kwCounts)) {
    const flag = count > 0 ? '⚠' : ' '
    if (count > 0) anyHit = true
    out.push(`  ${flag} ${keyword.padEnd(25, ' ')}: ${count} 次`)
  }
  if (!anyHit) out.push('  （所有关键词均为 0，无标准崩溃特征）')
  const fileSet = new Set<string>()
  for (const gap of gaps) {
    const lastLines = Array.isArray(gap['last_lines']) ? gap['last_lines'] as string[] : []
    for (const line of lastLines) {
      const match = SOURCE_FILE_RE.exec(line)
      if (match !== null) fileSet.add(match[1] ?? '')
    }
  }
  if (fileSet.size > 0) {
    out.push(`\n崩溃路径涉及源文件: ${[...fileSet].sort().join(', ')}`)
  }
  if (isPeriodic) {
    out.push('\n[RESULT] 规律性 boot-loop（退出码 2）→ 建议跳过 VP 搜索，进入崩溃诊断')
    return 2
  }
  out.push('\n[RESULT] 偶发静默（退出码 1）→ 建议标记 ⚠️ 后继续验证')
  return 1
}

/** Timestamped log entry used by wait/silence helpers. */
interface WaitEvidence {
  keyword: string
  line: string
  elapsed_s: number
}

/** Silence evidence object. */
interface SilenceEvidence {
  silence_for_s: number
  detected_at_elapsed_s: number
}

/** Error result for wait input errors. */
function waitErrorExit(message: string, jsonOut: boolean, out: string[]): number {
  if (jsonOut) out.push(JSON.stringify({ error: message }))
  else out.push(`[ERROR] ${message}`)
  return 4
}

/** Print wait-mode result in JSON or human form. */
function waitPrint(result: JsonObject, jsonOut: boolean, out: string[]): number {
  const exitCode = typeof result['exit_code'] === 'number' ? result['exit_code'] : 0
  delete result['exit_code']
  if (jsonOut) {
    out.push(prettyJson(result))
    return exitCode
  }
  const matched = Array.isArray(result['matched']) ? result['matched'] : []
  const missing = Array.isArray(result['missing']) ? result['missing'] : []
  out.push(`[INFO] elapsed=${pyFloatStr(Number(result['elapsed_s']))}s  `
    + `matched=${matched.length}/${matched.length + missing.length}`)
  if (matched.length > 0) {
    out.push('[OK] matched:')
    for (const keyword of matched) out.push(`  - ${pyStr(keyword)}`)
  }
  if (missing.length > 0) {
    out.push('[MISS] missing:')
    for (const keyword of missing) out.push(`  - ${pyStr(keyword)}`)
  }
  const crash = result['crash_evidence']
  if (isRecord(crash)) {
    out.push(`[CRASH] keyword=${pyRepr(crash['keyword'])} @ elapsed=${pyFloatStr(Number(crash['elapsed_s']))}s`)
    out.push(`        line: ${pyStr(crash['line'])}`)
  }
  const silence = result['silence_evidence']
  if (isRecord(silence)) {
    out.push(`[SILENCE] silent for ${pyFloatStr(Number(silence['silence_for_s']))}s @ elapsed=${pyFloatStr(Number(silence['detected_at_elapsed_s']))}s`)
  }
  return exitCode
}

/** Poll a log file for keyword hits, crash evidence, or silence. */
async function cmdWait(
  logInfo: LogFileInfo,
  keywordsFile: string | undefined,
  timeoutSeconds: number,
  silenceSeconds: number,
  pollInterval: number,
  jsonOut: boolean,
  out: string[],
): Promise<ScriptResult> {
  if (keywordsFile === undefined || keywordsFile.length === 0) {
    return { exitCode: waitErrorExit('--wait requires --keywords-file <path>', jsonOut, out), output: out.join('\n') }
  }
  const kwAbs = resolve(logInfo.cwd, keywordsFile)
  if (statOrNull(kwAbs) === null) {
    return {
      exitCode: waitErrorExit(`keywords-file not found: ${keywordsFile}`, jsonOut, out),
      output: out.join('\n'),
    }
  }
  const keywords = splitLines(readTextUtf8(kwAbs))
    .map(line => line.trim())
    .filter(line => line.length > 0 && !line.startsWith('#'))
  if (keywords.length === 0) {
    return { exitCode: waitErrorExit(`keywords-file is empty: ${keywordsFile}`, jsonOut, out), output: out.join('\n') }
  }
  let fd: number
  try {
    fd = openSync(logInfo.abs, 'r')
  } catch (error) {
    const message = `open failed: ${errorMessage(error)}`
    return { exitCode: waitErrorExit(message, jsonOut, out), output: out.join('\n') }
  }
  let position = fstatSync(fd).size
  let pendingBytes = Buffer.alloc(0)
  const readNewLines = (): string[] => {
    const size = fstatSync(fd).size
    if (size <= position) return []
    const length = size - position
    const buffer = Buffer.alloc(length)
    const read = readSync(fd, buffer, 0, length, position)
    if (read <= 0) return []
    position += read
    pendingBytes = Buffer.concat([pendingBytes, buffer.subarray(0, read)])
    const lines: string[] = []
    let newline = pendingBytes.indexOf(0x0a)
    while (newline >= 0) {
      let lineBuffer = pendingBytes.subarray(0, newline)
      if (lineBuffer.length > 0 && lineBuffer[lineBuffer.length - 1] === 0x0d) {
        lineBuffer = lineBuffer.subarray(0, lineBuffer.length - 1)
      }
      lines.push(lineBuffer.toString('utf8'))
      pendingBytes = pendingBytes.subarray(newline + 1)
      newline = pendingBytes.indexOf(0x0a)
    }
    if (pendingBytes.length > 0) {
      lines.push(pendingBytes.toString('utf8'))
      pendingBytes = Buffer.alloc(0)
    }
    return lines
  }
  const matched = new Set<string>()
  let crashEvidence: WaitEvidence | null = null
  let silenceEvidence: SilenceEvidence | null = null
  const start = performance.now() / 1000
  let lastLineAt = start
  let pendingLines: string[] = []
  try {
    while (true) {
      const elapsed = performance.now() / 1000 - start
      if (elapsed >= timeoutSeconds) break
      if (pendingLines.length === 0) pendingLines = readNewLines()
      const line = pendingLines.shift()
      if (line === undefined) {
        const quietFor = performance.now() / 1000 - lastLineAt
        if (silenceEvidence === null && quietFor >= silenceSeconds && silenceSeconds > 0) {
          silenceEvidence = {
            silence_for_s: pyRound(quietFor, 2),
            detected_at_elapsed_s: pyRound(elapsed, 2),
          }
        }
        if (keywords.every(keyword => matched.has(keyword)) && crashEvidence === null) break
        await sleep(pollInterval * 1000)
        continue
      }
      lastLineAt = performance.now() / 1000
      const lineStrip = line.replace(/[\r\n]+$/, '')
      const low = lineStrip.toLowerCase()
      for (const keyword of keywords) {
        if (!matched.has(keyword) && low.includes(keyword.toLowerCase())) matched.add(keyword)
      }
      if (crashEvidence === null && !isBusinessPeriodic(lineStrip)) {
        for (const keyword of DIAG_KEYWORDS) {
          if (isRealFatal(keyword, lineStrip)) {
            crashEvidence = {
              keyword: keyword.name,
              line: lineStrip.slice(0, 200),
              elapsed_s: pyRound(performance.now() / 1000 - start, 2),
            }
            break
          }
        }
      }
      if (keywords.every(keyword => matched.has(keyword))) break
    }
  } finally {
    closeSync(fd)
  }
  const elapsedFinal = pyRound(performance.now() / 1000 - start, 2)
  const matchedList = keywords.filter(keyword => matched.has(keyword))
  const missingList = keywords.filter(keyword => !matched.has(keyword))
  const result: JsonObject = {
    elapsed_s: elapsedFinal,
    matched: matchedList,
    missing: missingList,
    crash_evidence: crashEvidence,
    silence_evidence: silenceEvidence,
    log_file: logInfo.display,
    timeout_s: timeoutSeconds,
  }
  let exitCode: number
  if (missingList.length === 0) exitCode = 0
  else if (crashEvidence !== null) exitCode = 2
  else if (silenceEvidence !== null && matchedList.length === 0) exitCode = 3
  else exitCode = 1
  result['exit_code'] = exitCode
  const code = waitPrint(result, jsonOut, out)
  return { exitCode: code, output: out.join('\n'), data: result }
}

/** Reset evidence summary from sliced lines. */
export interface ResetAnalysis {
  reconnect_count: number
  stale_count: number
  usb_reenum_count: number
  fw_start_count: number
  fw_restarts: number
  fw_start_first: FirstLineHit | null
}

/** Crash silence summary from sliced lines. */
export interface CrashAnalysis {
  gaps_count: number
  is_periodic: boolean
  avg_period_s: number | null
  std_period_s: number | null
  first_signature: string
  first_precise: string
  last_lines: string[]
}

/** Fatal keyword summary from sliced lines. */
export interface FatalAnalysis {
  hits: Record<string, number>
  first_lines: Array<{ keyword: string; lno: number; line: string }>
}

/** Heapinfo trend summary from sliced lines. */
export interface HeapAnalysis {
  samples: number
  trend: 'insufficient' | 'suspected_leak' | 'stable'
  net_drop_bytes: number
  first_free: number | null
  last_free: number | null
  min_free: number | null
  free_seq: number[]
}

/**
 * Analyze reset evidence in a line slice.
 * @param lines - sliced log lines.
 * @returns reset event counts and first fw-main-start line.
 */
export function analyzeResetInLines(lines: readonly string[]): ResetAnalysis {
  let reconnects = 0
  let stales = 0
  let usbReenums = 0
  for (const line of lines) {
    if (line.includes('[CAT_LOG][RECONNECT]')) {
      reconnects += 1
      continue
    }
    if (line.includes('[CAT_LOG][STALE]')) {
      stales += 1
      continue
    }
    if (line.includes('[device] waiting for device')) {
      usbReenums += 1
    }
  }
  const [fwStartCount, fwStartFirst] = countFwMainStart(lines)
  return {
    reconnect_count: reconnects,
    stale_count: stales,
    usb_reenum_count: usbReenums,
    fw_start_count: fwStartCount,
    fw_restarts: Math.max(0, fwStartCount - 1),
    fw_start_first: fwStartFirst,
  }
}

/**
 * Analyze crash silence patterns in a line slice.
 * @param lines - sliced log lines.
 * @param silenceSeconds - silence threshold in seconds.
 * @param contextLines - context ring-buffer line count.
 * @returns silence gap and periodicity summary.
 */
export function analyzeCrashInLines(
  lines: readonly string[],
  silenceSeconds: number,
  contextLines = DEFAULT_CONTEXT,
): CrashAnalysis {
  const { gaps } = collectCrashGaps(lines, silenceSeconds, contextLines, true)
  const [avgPeriod, stdPeriod] = periodStats(gaps)
  const isPeriodic = avgPeriod !== null && stdPeriod !== null
    && stdPeriod < PERIODIC_STD_THRESHOLD && gaps.length >= PERIODIC_MIN_GAPS
  let firstSignature = ''
  let firstPrecise = ''
  let lastLines: string[] = []
  const firstGap = gaps[0]
  if (firstGap !== undefined) {
    const gapLines = Array.isArray(firstGap['last_lines']) ? firstGap['last_lines'] as string[] : []
    const last = gapLines[gapLines.length - 1] ?? ''
    const signature = extractSignature(last)
    firstSignature = signature[0]
    firstPrecise = signature[1]
    lastLines = gapLines.slice(-3)
  }
  return {
    gaps_count: gaps.length,
    is_periodic: isPeriodic,
    avg_period_s: avgPeriod === null ? null : pyRound(avgPeriod, 2),
    std_period_s: stdPeriod === null ? null : pyRound(stdPeriod, 2),
    first_signature: firstSignature,
    first_precise: firstPrecise,
    last_lines: lastLines,
  }
}

/**
 * Scan diagnostic keywords in a line slice.
 * @param lines - sliced log lines.
 * @returns per-keyword hit counts and first hits.
 */
export function scanFatalInLines(lines: readonly string[]): FatalAnalysis {
  const hits: Record<string, number> = {}
  for (const keyword of DIAG_KEYWORDS) hits[keyword.name] = 0
  const firstLines: Array<{ keyword: string; lno: number; line: string }> = []
  const seen = new Set<string>()
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? ''
    if (isBusinessPeriodic(line)) continue
    for (const keyword of DIAG_KEYWORDS) {
      if (isRealFatal(keyword, line)) {
        hits[keyword.name] = (hits[keyword.name] ?? 0) + 1
        if (!seen.has(keyword.name)) {
          seen.add(keyword.name)
          firstLines.push({ keyword: keyword.name, lno: index + 1, line: line.slice(0, 200) })
        }
      }
    }
  }
  return { hits, first_lines: firstLines }
}

/**
 * Extract involved .c filenames from lines.
 * @param lines - log lines to scan.
 * @returns sorted unique .c filenames.
 */
export function extractInvolvedFiles(lines: readonly string[]): string[] {
  const files = new Set<string>()
  for (const line of lines) {
    const match = SOURCE_FILE_RE.exec(line)
    if (match !== null) files.add(match[1] ?? '')
  }
  return [...files].sort()
}

/**
 * Analyze heapinfo trend in a line slice.
 * @param lines - sliced log lines.
 * @returns heap samples and trend classification.
 */
export function analyzeHeapTrendInLines(lines: readonly string[]): HeapAnalysis {
  const samples: Array<{ free: number; used: number; hismin: number }> = []
  for (const line of lines) {
    const match = HEAPINFO_RE.exec(line)
    if (match === null) continue
    samples.push({
      free: Number.parseInt(match[2] ?? '0', 10),
      used: Number.parseInt(match[3] ?? '0', 10),
      hismin: Number.parseInt(match[4] ?? '0', 10),
    })
  }
  const count = samples.length
  if (count < 2) {
    const first = samples[0]
    const last = samples[count - 1]
    return {
      samples: count,
      trend: 'insufficient',
      net_drop_bytes: 0,
      first_free: first === undefined ? null : first.free,
      last_free: last === undefined ? null : last.free,
      min_free: first === undefined ? null : first.free,
      free_seq: samples.map(sample => sample.free),
    }
  }
  const freeSeq = samples.map(sample => sample.free)
  const firstFree = freeSeq[0] ?? 0
  const lastFree = freeSeq[freeSeq.length - 1] ?? 0
  const minFree = Math.min(...freeSeq)
  const netDrop = firstFree - lastFree
  const trend: HeapAnalysis['trend'] = lastFree < firstFree && lastFree === minFree
    ? 'suspected_leak'
    : 'stable'
  return {
    samples: count,
    trend,
    first_free: firstFree,
    last_free: lastFree,
    min_free: minFree,
    net_drop_bytes: netDrop,
    free_seq: freeSeq,
  }
}

/** Stability analysis result with exit code. */
export interface StabilityAnalysis {
  /** JSON payload printed by --stability-check. */
  output: JsonObject
  /** stable or unstable verdict. */
  verdict: 'stable' | 'unstable'
  /** Process-style exit code (0 stable, 1 unstable). */
  exitCode: number
}

/**
 * Analyze a stability window slice into the check-reset/crash/fatal/heap payload.
 * @param lines - sliced log lines.
 * @param durationSeconds - window duration recorded in output.
 * @param silenceSeconds - crash silence threshold.
 * @param startedAt - window start timestamp string.
 * @param endedAt - window end timestamp string.
 * @returns output payload, verdict, and exit code.
 */
export function analyzeStabilityLines(
  lines: readonly string[],
  durationSeconds: number,
  silenceSeconds: number,
  startedAt: string,
  endedAt: string,
): StabilityAnalysis {
  const reset = analyzeResetInLines(lines)
  const crash = analyzeCrashInLines(lines, silenceSeconds)
  const fatal = scanFatalInLines(lines)
  const assertHits = scanAssertEvidence(lines)
  const involved = extractInvolvedFiles(lines)
  const heap = analyzeHeapTrendInLines(lines)
  const reasons: string[] = []
  if (reset.reconnect_count > 0 || reset.stale_count > 0 || reset.usb_reenum_count > 0) {
    reasons.push('reset')
  }
  if (reset.fw_restarts > 0) reasons.push('fw_restart_detected')
  if (crash.is_periodic) reasons.push('crash_periodic')
  if (Object.values(fatal.hits).some(count => count > 0)) reasons.push('fatal_keyword')
  if (assertHits.length > 0) reasons.push('assert_evidence')
  if (lines.length === 0 && !reasons.includes('reset')) reasons.push('reset')
  const verdict: StabilityAnalysis['verdict'] = reasons.length === 0 ? 'stable' : 'unstable'
  const output: JsonObject = {
    duration_s: durationSeconds,
    started_at: startedAt,
    ended_at: endedAt,
    verdict,
    reasons,
    reset,
    crash,
    fatal,
    assert_hits: assertHits,
    involved_files: involved,
    heap,
  }
  return { output, verdict, exitCode: verdict === 'stable' ? 0 : 1 }
}

/** Slice a trace file after a byte offset and rstrip every line. */
function sliceLogAfter(logInfo: LogFileInfo, position: number): string[] {
  const stat = statOrNull(logInfo.abs)
  if (stat === null) return []
  const buffer = readFileSync(logInfo.abs)
  const sliced = buffer.subarray(Math.min(position, buffer.length)).toString('utf8')
  return splitLines(sliced).map(line => line.trimEnd())
}

/** Run the stability window command. */
async function cmdStabilityCheck(
  logInfo: LogFileInfo,
  durationSeconds: number,
  silenceSeconds: number,
  jsonOut: boolean,
  out: string[],
): Promise<ScriptResult> {
  if (durationSeconds <= 0) {
    const message = `--duration must be positive, got ${durationSeconds}`
    if (jsonOut) out.push(JSON.stringify({ error: message }))
    else out.push(`[ERROR] ${message}`)
    return { exitCode: 4, output: out.join('\n') }
  }
  const stat = statOrNull(logInfo.abs)
  if (stat === null) {
    const message = `log file not found: ${logInfo.display}`
    if (jsonOut) out.push(JSON.stringify({ error: message }))
    else out.push(`[ERROR] ${message}`)
    return { exitCode: 4, output: out.join('\n') }
  }
  const startedAt = formatStamp()
  const position = stat.size
  await sleep(durationSeconds * 1000)
  const endedAt = formatStamp()
  const lines = sliceLogAfter(logInfo, position)
  const analysis = analyzeStabilityLines(lines, durationSeconds, silenceSeconds, startedAt, endedAt)
  const reset = analysis.output['reset'] as ResetAnalysis
  const crash = analysis.output['crash'] as CrashAnalysis
  const fatal = analysis.output['fatal'] as FatalAnalysis
  const heap = analysis.output['heap'] as HeapAnalysis
  const reasons = analysis.output['reasons'] as string[]
  if (jsonOut) {
    out.push(prettyJson(analysis.output))
  } else {
    out.push(`[INFO] Stability window: ${durationSeconds}s  (${startedAt} ~ ${endedAt})`)
    out.push(`[RESULT] verdict=${analysis.verdict}  reasons=${pyList(reasons)}`)
    out.push(`         reset: reconnects=${reset.reconnect_count} stales=${reset.stale_count} `
      + `usb_reenums=${reset.usb_reenum_count} fw_restarts=${reset.fw_restarts} (fw_starts=${reset.fw_start_count})`)
    out.push(`         crash: gaps=${crash.gaps_count} periodic=${pyStr(crash.is_periodic)}`)
    const fatalText = Object.entries(fatal.hits)
      .filter(([, count]) => count > 0)
      .map(([name, count]) => `${name}=${count}`)
      .join(', ')
    out.push(`         fatal: ${fatalText.length > 0 ? fatalText : '(none)'}`)
    if (heap.trend === 'suspected_leak') {
      out.push(`         heap: [WARN] suspected_leak  free ${pyStr(heap.first_free)}->${pyStr(heap.last_free)} `
        + `(net_drop=${heap.net_drop_bytes} bytes, samples=${heap.samples}) - need manual check for leak`)
    } else {
      out.push(`         heap: ${heap.trend}  (samples=${heap.samples})`)
    }
  }
  return { exitCode: analysis.exitCode, output: out.join('\n'), data: analysis.output }
}

/** Model-facing description of the log query operation. */
export const description = 'Search, count, reset-check, crash-pattern analyze, live-wait on keywords, or '
  + 'run a stability window over device trace logs, preserving the original Python CLI modes and exit codes.'

/** Operation parameters mirroring the original `search_log.py` CLI flags. */
export const parameters = {
  latest: {
    type: 'boolean',
    description: 'Use the fixed logs/trace.txt (mutually exclusive with file).',
  },
  file: {
    type: 'string',
    description: 'Explicit log file path (mutually exclusive with latest).',
  },
  count: {
    type: 'boolean',
    description: 'Count matching lines without printing content.',
  },
  search: {
    type: 'boolean',
    description: 'Print matching lines.',
  },
  checkReset: {
    type: 'boolean',
    description: 'Detect reset evidence (fw main start, RECONNECT, USB re-enumeration, asserts).',
  },
  crashPattern: {
    type: 'boolean',
    description: 'Analyze timestamp silence gaps for boot loops.',
  },
  wait: {
    type: 'boolean',
    description: 'Poll newly appended log lines for keywords or timeout.',
  },
  stabilityCheck: {
    type: 'boolean',
    description: 'Sleep a duration then analyze the newly appended window.',
  },
  filter: {
    type: 'array',
    items: { type: 'string' },
    description: 'Repeatable include keyword (OR logic).',
  },
  exclude: {
    type: 'array',
    items: { type: 'string' },
    description: 'Repeatable exclude keyword.',
  },
  head: {
    type: 'integer',
    default: 200,
    description: 'Maximum output lines for search.',
  },
  silence: {
    type: 'number',
    default: DEFAULT_SILENCE_S,
    description: 'Silence threshold in seconds.',
  },
  context: {
    type: 'integer',
    default: DEFAULT_CONTEXT,
    description: 'Context lines captured before each silence.',
  },
  minCluster: {
    type: 'integer',
    default: DEFAULT_MIN_CLUSTER,
    description: 'Minimum occurrences to report a crash signature.',
  },
  keywordsFile: {
    type: 'string',
    description: 'File with one keyword per line.',
  },
  timeout: {
    type: 'number',
    default: 60.0,
    description: 'Maximum wait seconds in wait mode.',
  },
  pollInterval: {
    type: 'number',
    default: 0.5,
    description: 'Poll interval seconds in wait mode.',
  },
  json: {
    type: 'boolean',
    description: 'Emit structured JSON for check-reset, wait, and stability-check.',
  },
  duration: {
    type: 'integer',
    default: 300,
    description: 'Stability window duration in seconds.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Resolved log file used by all modes. */
interface LogFileInfo {
  abs: string
  display: string
  name: string
  cwd: string
}

/** Resolve the selected log file, printing the original error hints. */
function resolveLogFile(
  args: Args,
  cwd: string,
  out: string[],
): LogFileInfo | null {
  if (args.file !== undefined && args.file.length > 0) {
    const abs = resolve(cwd, args.file)
    if (statOrNull(abs) === null) {
      out.push(`[ERROR] File not found: ${args.file}`)
      return null
    }
    return { abs, display: args.file, name: basename(args.file), cwd }
  }
  const abs = resolve(cwd, 'logs', 'trace.txt')
  if (statOrNull(abs) === null) {
    out.push(`[ERROR] Log file not found: ${abs}`)
    out.push('[INFO] Run: python cat_log.py --start')
    return null
  }
  return { abs, display: abs, name: basename(abs), cwd }
}

/**
 * Run the selected log query mode.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, output text, and structured data for JSON modes.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const selectionError = validateLogSelection(args.latest, args.file)
  if (selectionError !== null) return { exitCode: 2, output: selectionError }
  const modeFlags: Array<[string, boolean]> = [
    ['--count', args.count === true],
    ['--search', args.search === true],
    ['--check-reset', args.checkReset === true],
    ['--crash-pattern', args.crashPattern === true],
    ['--wait', args.wait === true],
    ['--stability-check', args.stabilityCheck === true],
  ]
  const activeModes = modeFlags.filter(([, enabled]) => enabled)
  if (activeModes.length === 0) {
    return {
      exitCode: 2,
      output: 'error: one of the arguments --count --search --check-reset --crash-pattern --wait --stability-check is required',
    }
  }
  if (activeModes.length > 1) {
    const first = activeModes[0]?.[0] ?? ''
    const second = activeModes[1]?.[0] ?? ''
    return { exitCode: 2, output: `error: argument ${second}: not allowed with argument ${first}` }
  }
  const out: string[] = []
  const logInfo = resolveLogFile(args, ctx.cwd, out)
  if (logInfo === null) return { exitCode: 1, output: out.join('\n') }
  const filters = args.filter ?? []
  const excludes = args.exclude ?? []
  const jsonOut = args.json === true
  if (args.count === true) {
    const extra = loadKeywordsFile(args.keywordsFile, ctx.cwd, out)
    const code = cmdCount(logInfo, filters, excludes, extra, out)
    return { exitCode: code, output: out.join('\n') }
  }
  if (args.search === true) {
    const extra = loadKeywordsFile(args.keywordsFile, ctx.cwd, out)
    const code = cmdSearch(logInfo, filters, excludes, args.head ?? 200, extra, out)
    return { exitCode: code, output: out.join('\n') }
  }
  if (args.checkReset === true) {
    return await cmdCheckReset(logInfo, jsonOut, ctx, out)
  }
  if (args.crashPattern === true) {
    const code = cmdCrashPattern(
      logInfo,
      args.silence ?? DEFAULT_SILENCE_S,
      args.context ?? DEFAULT_CONTEXT,
      args.minCluster ?? DEFAULT_MIN_CLUSTER,
      out,
    )
    return { exitCode: code, output: out.join('\n') }
  }
  if (args.wait === true) {
    return await cmdWait(
      logInfo,
      args.keywordsFile,
      args.timeout ?? 60.0,
      args.silence ?? DEFAULT_SILENCE_S,
      args.pollInterval ?? 0.5,
      jsonOut,
      out,
    )
  }
  return await cmdStabilityCheck(
    logInfo,
    args.duration ?? 300,
    args.silence ?? DEFAULT_SILENCE_S,
    jsonOut,
    out,
  )
}
