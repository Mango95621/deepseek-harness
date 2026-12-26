/**
 * Minimal viable reset diagnosis: extract source-file references from reset
 * evidence and scan project C sources for five high-risk patterns, producing
 * machine-readable JSON and human-readable Markdown reports.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/sqt-auto-test/diagnose-reset
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  errorMessage,
  escapeRegex,
  isDirectory,
  isFile,
  isRecord,
  joinPathLike,
  pyPosix,
  pyStr,
  recordOrEmpty,
  splitLines,
  toInt,
  valueOr,
  walkFiles,
  writeJsonFile,
} from './common.ts'
import type { JsonObject } from './common.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Large local array (dimension >= 1000), excluding static/extern/typedef. */
const RE_LARGE_LOCAL_ARRAY = /^\s*(?!static\b|extern\b|typedef\b)(?:const\s+)?[A-Za-z_]\w*\s+\w+\s*\[\s*(\d{4,})\s*\]\s*[=;{]/
/** ISR function definition matcher. */
const RE_ISR_FUNC_DEF = /^\s*(?:static\s+|void\s+)?(?:void\s+)?(\w*(?:_irq_handler|_isr|_ISR|IRQHandler|_IRQn_handler))\s*\(/
/** Blocking API calls forbidden inside ISRs. */
const RE_ISR_BLOCKING_CALL = new RegExp([
  '\\b(osDelay|vTaskDelay|HAL_Delay|sleep|usleep|nanosleep|',
  'xSemaphoreTake|pthread_mutex_lock|pthread_cond_wait)\\s*\\(',
].join(''))
/** FreeRTOS indefinite semaphore wait. */
const RE_LONG_LOCK = /xSemaphoreTake\s*\([^,]+,\s*portMAX_DELAY\s*\)/
/** Rough function definition matcher used for recursion detection. */
const RE_FUNC_DEF = /^\s*(?:static\s+|inline\s+)*(?:const\s+)?[A-Za-z_][\w*]*\s+\**(\w+)\s*\([^;]*\)\s*\{?\s*$/
/** malloc/calloc/realloc call matcher. */
const RE_MALLOC = /\b(malloc|calloc|realloc)\s*\(/
/** Assert-line `file:xxx.c` reference matcher. */
const RE_LOG_FILE_REF = /file\s*[:=]\s*([A-Z_][\w./-]*\.c)\b/i
/** CMLOG `[级别-file.c:NNNN]` reference matcher. */
const RE_CMLOG_FILE_REF = /\[(?:[A-Z]-)?([A-Za-z_][\w]*\.c):\d+\]/

const CONFIDENCE_ORDER: Record<string, number> = { HIGH: 0, MEDIUM: 1, LOW: 2 }

/** One risky-pattern finding. */
interface Finding {
  confidence: string
  file: string
  line: number
  code: string
  category: string
  description: string
  fix_hint: string
}

/** Model-facing description of the reset diagnosis operation. */
export const description = 'Extract involved source files from search_log reset evidence and scan '
  + 'project .c files for stack overflow, ISR blocking, long lock, recursion, and non-HAL malloc patterns; write JSON and Markdown reports.'

/** Operation parameters mirroring the original `diagnose_reset.py` CLI flags. */
export const parameters = {
  input: {
    type: 'string',
    required: true,
    description: 'Reset JSON produced by search_log --check-reset.',
  },
  logFile: {
    type: 'string',
    description: 'Original trace log path used to scan assert file references.',
  },
  projectPath: {
    type: 'string',
    required: true,
    description: 'Project root directory.',
  },
  output: {
    type: 'string',
    required: true,
    description: 'Markdown human-readable report output path.',
  },
  jsonOutput: {
    type: 'string',
    required: true,
    description: 'JSON machine-readable report output path.',
  },
  scope: {
    type: 'string',
    default: 'project/source/app_src',
    description: 'Subdirectory to scan relative to project-path.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Collect all first-group matches of a pattern in text. */
function collectMatches(pattern: RegExp, text: string, flags: string): string[] {
  const matches: string[] = []
  const global = new RegExp(pattern.source, `${flags}g`)
  let match: RegExpExecArray | null
  while ((match = global.exec(text)) !== null) {
    matches.push(match[1] ?? '')
  }
  return matches
}

/** Extract involved .c filenames from reset evidence and the optional trace log. */
function extractInvolvedFiles(
  resetData: JsonObject,
  logFileDisplay: string | undefined,
  cwd: string,
): string[] {
  const files = new Set<string>()
  const fwFirst = resetData['fw_start_first']
  if (isRecord(fwFirst)) {
    const raw = valueOr(fwFirst, 'line', '')
    const text = typeof raw === 'string' ? raw : ''
    for (const name of collectMatches(RE_CMLOG_FILE_REF, text, '')) files.add(name)
    for (const name of collectMatches(RE_LOG_FILE_REF, text, 'i')) files.add(name)
  }
  for (const item of Array.isArray(resetData['usb_reenums']) ? resetData['usb_reenums'] : []) {
    if (!isRecord(item)) continue
    const raw = valueOr(item, 'line', '')
    const text = typeof raw === 'string' ? raw : ''
    for (const name of collectMatches(RE_LOG_FILE_REF, text, 'i')) files.add(name)
  }
  if (logFileDisplay !== undefined && logFileDisplay.length > 0) {
    const logAbs = resolve(cwd, logFileDisplay)
    if (isFile(logAbs)) {
      try {
        const text = readFileSync(logAbs, 'utf8')
        for (const line of splitLines(text)) {
          if (!line.toLowerCase().includes('assert') && !line.includes('Assert')) continue
          for (const name of collectMatches(RE_LOG_FILE_REF, line, 'i')) files.add(name)
        }
      } catch (_error) {
        // Unreadable logs contribute no additional references.
        void _error
      }
    }
  }
  return [...files].sort()
}

/** Scan one .c file for the five risky patterns. */
function scanFile(filePath: string, displayPath: string): Finding[] {
  const findings: Finding[] = []
  let text: string
  try {
    text = readFileSync(filePath, 'utf8')
  } catch (_error) {
    return findings
  }
  const lines = splitLines(text)
  const isrRanges: Array<[number, number]> = []
  const funcDefs = new Map<string, Array<[number, number]>>()
  let curFunc: string | null = null
  let curIsr = false
  let curStart = 0
  let braceDepth = 0
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? ''
    const idx = index + 1
    if (curFunc === null) {
      const isrMatch = RE_ISR_FUNC_DEF.exec(line)
      const fnMatch = RE_FUNC_DEF.exec(line)
      if (isrMatch !== null) {
        curFunc = isrMatch[1] ?? ''
        curIsr = true
        curStart = idx
        braceDepth = (line.match(/\{/g)?.length ?? 0) - (line.match(/\}/g)?.length ?? 0)
        if (braceDepth <= 0 && line.includes('{')) braceDepth = Math.max(braceDepth, 1)
      } else if (fnMatch !== null && line.includes('{')) {
        curFunc = fnMatch[1] ?? ''
        curIsr = false
        curStart = idx
        braceDepth = (line.match(/\{/g)?.length ?? 0) - (line.match(/\}/g)?.length ?? 0)
        if (braceDepth <= 0) braceDepth = 1
      }
    } else {
      braceDepth += (line.match(/\{/g)?.length ?? 0) - (line.match(/\}/g)?.length ?? 0)
      if (braceDepth <= 0) {
        if (curIsr) isrRanges.push([curStart, idx])
        const existing = funcDefs.get(curFunc) ?? []
        existing.push([curStart, idx])
        funcDefs.set(curFunc, existing)
        curFunc = null
        curIsr = false
        curStart = 0
        braceDepth = 0
      }
    }
  }
  const rel = pyPosix(displayPath)
  const lowerRel = rel.toLowerCase()
  const isHalLayer = ['/hal/', '/drv/', '/driver/', '/al/'].some(part => lowerRel.includes(part))
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? ''
    const idx = index + 1
    const snippet = line.trim().slice(0, 80)
    const arrayMatch = RE_LARGE_LOCAL_ARRAY.exec(line)
    if (arrayMatch !== null) {
      const size = Number.parseInt(arrayMatch[1] ?? '0', 10)
      findings.push({
        confidence: 'HIGH',
        file: rel,
        line: idx,
        code: snippet,
        category: 'stack_overflow',
        description: `局部大数组（维度 ${size}）`,
        fix_hint: '改为 static 静态分配或全局缓冲区，避免栈溢出',
      })
    }
    if (isrRanges.some(([start, end]) => start <= idx && idx <= end)) {
      const blocking = RE_ISR_BLOCKING_CALL.exec(line)
      if (blocking !== null) {
        findings.push({
          confidence: 'HIGH',
          file: rel,
          line: idx,
          code: snippet,
          category: 'isr_blocking',
          description: `ISR 上下文调用阻塞 API: ${blocking[1] ?? ''}`,
          fix_hint: 'ISR 必须立即返回；用消息队列/事件标志通知任务处理',
        })
      }
    }
    if (RE_LONG_LOCK.test(line)) {
      findings.push({
        confidence: 'MEDIUM',
        file: rel,
        line: idx,
        code: snippet,
        category: 'long_lock',
        description: 'FreeRTOS 信号量永久等待（portMAX_DELAY）',
        fix_hint: '改用有限超时（如 pdMS_TO_TICKS(1000)），失败时记 ERR 日志',
      })
    }
    if (!isHalLayer) {
      const mallocMatch = RE_MALLOC.exec(line)
      if (mallocMatch !== null) {
        findings.push({
          confidence: 'LOW',
          file: rel,
          line: idx,
          code: snippet,
          category: 'non_hal_malloc',
          description: `非 HAL 层调用 ${mallocMatch[1] ?? ''}`,
          fix_hint: '嵌入式优先静态分配；动态分配应限制在 HAL/驱动层并配套回收路径',
        })
      }
    }
  }
  for (const [fnName, ranges] of funcDefs) {
    for (const [start, end] of ranges) {
      const body = lines.slice(start, end).join('\n')
      const callRe = new RegExp(`\\b${escapeRegex(fnName)}\\s*\\(`, 'g')
      let callMatch: RegExpExecArray | null
      while ((callMatch = callRe.exec(body)) !== null) {
        const offset = body.slice(0, callMatch.index).split('\n').length - 1
        const callLine = start + 1 + offset
        if (callLine <= start || callLine >= end) continue
        findings.push({
          confidence: 'MEDIUM',
          file: rel,
          line: callLine,
          code: (lines[callLine - 1] ?? '').trim().slice(0, 80),
          category: 'recursion',
          description: `函数 ${fnName} 体内自递归调用`,
          fix_hint: '栈深度受限的嵌入式环境慎用递归；优先改写为循环 / 显式栈',
        })
        break
      }
    }
  }
  return findings
}

/** Render the Markdown diagnosis report. */
function renderMarkdown(result: JsonObject, scope: string, scannedCount: number): string {
  const out: string[] = []
  const rc = recordOrEmpty(result['reset_context'])
  out.push('# 复位诊断报告')
  out.push('')
  out.push('## 1. 复位证据')
  out.push('')
  out.push(`- reconnect_count: ${pyStr(rc['reconnect_count'])}`)
  out.push(`- usb_reenum_count: ${pyStr(rc['usb_reenum_count'])}`)
  out.push(`- stale_count: ${pyStr(rc['stale_count'])}`)
  out.push(`- assert_count: ${pyStr(rc['assert_count'])}`)
  out.push(`- fw_start_count: ${pyStr(valueOr(rc, 'fw_start_count', 0))}  # fw main start 出现次数`)
  out.push(`- fw_restarts: ${pyStr(valueOr(rc, 'fw_restarts', 0))}  # >=1 即为复位`)
  const involved = Array.isArray(rc['involved_files']) ? rc['involved_files'] : []
  if (involved.length > 0) {
    out.push('- involved_files:')
    for (const file of involved) out.push(`  - \`${pyStr(file)}\``)
  } else {
    out.push('- involved_files: (空 — 未能从日志提取 file: 引用)')
  }
  out.push('')
  out.push(`## 2. 高危模式扫描 — scope: \`${scope}\`，共扫 ${scannedCount} 个 .c 文件`)
  out.push('')
  const risks = Array.isArray(result['risky_patterns']) ? result['risky_patterns'] : []
  if (risks.length === 0) {
    out.push('无命中。')
  } else {
    const countBy = (confidence: string): number => risks.filter(item => isRecord(item) && item['confidence'] === confidence).length
    out.push(`共命中 ${risks.length} 项（HIGH=${countBy('HIGH')}, `
      + `MEDIUM=${countBy('MEDIUM')}, `
      + `LOW=${countBy('LOW')}）。`)
    out.push('')
    out.push('| 置信度 | 类别 | 文件:行 | 代码 | 描述 | 修复建议 |')
    out.push('|--------|------|---------|------|------|---------|')
    for (const raw of risks) {
      const r = recordOrEmpty(raw)
      const codeEsc = pyStr(r['code']).replaceAll('|', '\\|')
      out.push(`| ${pyStr(r['confidence'])} | ${pyStr(r['category'])} | \`${pyStr(r['file'])}:${pyStr(r['line'])}\` | `
        + `\`${codeEsc}\` | ${pyStr(r['description'])} | ${pyStr(r['fix_hint'])} |`)
    }
  }
  out.push('')
  out.push('---')
  out.push('')
  out.push('> 本报告由 `diagnose_reset.py` minimal viable 版本生成，基于行级正则；'
    + '可能存在误报，结合上下文判断。')
  return out.join('\n')
}

/**
 * Run the reset diagnosis scan.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and report/summary lines.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const projectAbs = resolve(ctx.cwd, args.projectPath)
  if (!isDirectory(projectAbs)) {
    return { exitCode: 2, output: `[diagnose_reset] project-path 不存在或非目录: ${args.projectPath}` }
  }
  let resetData: JsonObject
  try {
    const parsed: unknown = JSON.parse(readFileSync(resolve(ctx.cwd, args.input), 'utf8'))
    resetData = isRecord(parsed) ? parsed : {}
  } catch (error) {
    return { exitCode: 1, output: `[diagnose_reset] reset_json 解析失败: ${errorMessage(error)}` }
  }
  const out: string[] = []
  const scope = args.scope ?? 'project/source/app_src'
  const scopeAbs = isAbsolute(scope) ? resolve(scope) : resolve(projectAbs, scope)
  let scopeFiles: string[] = []
  let scopeExists = true
  if (!isDirectory(scopeAbs)) {
    out.push(`[diagnose_reset] scope 不存在: ${joinPathLike(args.projectPath, scope)}，使用空扫描结果`)
    scopeExists = false
  } else {
    scopeFiles = walkFiles(scopeAbs).filter(path => path.endsWith('.c'))
  }
  const involved = extractInvolvedFiles(resetData, args.logFile, ctx.cwd)
  const risky: Finding[] = []
  for (const fileAbs of scopeFiles) {
    const display = isAbsolute(args.projectPath)
      ? pyPosix(fileAbs)
      : pyPosix(relative(ctx.cwd, fileAbs))
    risky.push(...scanFile(fileAbs, display))
  }
  risky.sort((a, b) => {
    const confDiff = (CONFIDENCE_ORDER[a.confidence] ?? 9) - (CONFIDENCE_ORDER[b.confidence] ?? 9)
    if (confDiff !== 0) return confDiff
    if (a.file !== b.file) return a.file < b.file ? -1 : 1
    return a.line - b.line
  })
  const resetContext: JsonObject = {
    reconnect_count: toInt(valueOr(resetData, 'reconnect_count', 0), 0),
    usb_reenum_count: toInt(valueOr(resetData, 'usb_reenum_count', 0), 0),
    stale_count: toInt(valueOr(resetData, 'stale_count', 0), 0),
    assert_count: toInt(valueOr(resetData, 'assert_count', 0), 0),
    fw_start_count: toInt(valueOr(resetData, 'fw_start_count', 0), 0),
    fw_restarts: toInt(valueOr(resetData, 'fw_restarts', 0), 0),
    involved_files: involved,
  }
  const result: JsonObject = {
    reset_context: resetContext,
    risky_patterns: risky,
    call_chain: [],
  }
  writeJsonFile(args.jsonOutput, ctx.cwd, result)
  const markdown = renderMarkdown(result, scope, scopeFiles.length)
  const mdAbs = resolve(ctx.cwd, args.output)
  mkdirSync(dirname(mdAbs), { recursive: true })
  writeFileSync(mdAbs, markdown, 'utf8')
  const countBy = (confidence: string): number => risky.filter(item => item.confidence === confidence).length
  out.push(`[diagnose_reset] involved_files=${involved.length} risky_patterns=${risky.length} `
    + `(HIGH=${countBy('HIGH')}, `
    + `MEDIUM=${countBy('MEDIUM')}, `
    + `LOW=${countBy('LOW')}) `
    + `scope_files=${scopeFiles.length}`)
  return {
    exitCode: scopeExists ? 0 : 3,
    output: out.join('\n'),
    data: result,
  }
}
