/**
 * Re-check collected worker artifacts: three outputs, trace.yml hard rules, and summary parity.
 * @module @deepseek-ai/dsh-yxspec-coding-skills/src/scripts/collect-check
 */

import { readFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  errorMessage,
  globMatches,
  isFile,
  isRecord,
  modNnn,
  pyJoin,
  pyList,
  pyStr,
  pyTruthy,
  splitLines,
} from './scope-scan.ts'
import type { JsonRecord } from './scope-scan.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

const BAD_VERIFY = /^\s*(COV-[\w-]+|baseline|TBD)\s*$/i
const NA_MARK = /^(?:n\/?a|none|无)(?![\p{L}\p{N}_])|^(?:—|-)(?=[\p{L}\p{N}_])/iu

/** Parsed trace.yml subset. */
interface TraceData {
  module: string
  executable: string
  entries: JsonRecord[]
}

/** JSON payload printed by the collection check. */
interface CollectResult {
  ok: boolean
  stats: JsonRecord
  issues: string[]
}

/** Model-facing description of the worker artifact re-check. */
export const description = 'Re-check worker artifacts for one module: test files, trace.yml '
  + 'hard rules, CMake snippet, and summary coverage against the brief source scope.'

/** Operation parameters mirroring the original `collect_check.py` CLI flags. */
export const parameters = {
  moduleId: {
    type: 'string',
    required: true,
    description: 'Module id (MOD-NNN).',
  },
  queue: {
    type: 'string',
    required: true,
    description: 'Path to task_sw_ut.json (accepted for CLI parity).',
  },
  testsDir: {
    type: 'string',
    required: true,
    description: 'Directory holding test_*.c and _cmake_snippet_MOD*.txt files.',
  },
  traceDir: {
    type: 'string',
    required: true,
    description: 'Directory holding mod-{nnn}_trace.yml files.',
  },
  brief: {
    type: 'string',
    required: true,
    description: 'Path to sw-ut-brief-mod-{nnn}.md.',
  },
  summaryFile: {
    type: 'string',
    description: 'Path to the worker summary JSON text.',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Strip matching quote characters from both ends like Python strip calls. */
function stripQuotes(value: string): string {
  return value.replace(/^"+/, '').replace(/"+$/, '').replace(/^'+/, '').replace(/'+$/, '')
}

/** Narrow-parse trace.yml: header fields plus `tests:` entries. */
function parseTrace(path: string): TraceData {
  const out: TraceData = { module: '', executable: '', entries: [] }
  let lines: string[]
  try {
    lines = splitLines(readFileSync(path, 'utf8'))
  } catch (_error) {
    // Missing or unreadable trace files parse as empty.
    return out
  }
  let inTests = false
  let current: JsonRecord | null = null
  for (const line of lines) {
    if (/^tests\s*:\s*$/.test(line)) {
      inTests = true
      continue
    }
    if (!inTests) {
      const match = /^(\w+)\s*:\s*(.*)$/.exec(line)
      if (match !== null) {
        if (match[1] === 'module') out.module = (match[2] ?? '').trim()
        else if (match[1] === 'executable') out.executable = (match[2] ?? '').trim()
      }
      continue
    }
    const entryMatch = /^\s*-\s+(\w+):\s*(.*)$/.exec(line)
    if (entryMatch !== null) {
      current = { [entryMatch[1] ?? '']: stripQuotes((entryMatch[2] ?? '').trim()) }
      out.entries.push(current)
    } else if (current !== null) {
      const nested = /^\s+(\w+)\s*:\s*(.*)$/.exec(line)
      if (nested !== null) current[nested[1] ?? ''] = stripQuotes((nested[2] ?? '').trim())
    }
  }
  return out
}

/** Narrow-parse brief §1 source scope into implementation and excluded file lists. */
function briefScope(path: string): [string[], string[]] {
  const impl: string[] = []
  const excluded: string[] = []
  let lines: string[]
  try {
    lines = splitLines(readFileSync(path, 'utf8'))
  } catch (_error) {
    // Missing or unreadable briefs expose no source scope.
    return [impl, excluded]
  }
  let grab: 'impl' | 'excluded' | null = null
  for (const line of lines) {
    if (line.startsWith('### ') || (line.startsWith('## ') && !line.startsWith('## §1 '))) {
      grab = null
      continue
    }
    const match = /^\s*-\s+(.+?)\s*$/.exec(line)
    if (match === null) continue
    const item = (match[1] ?? '').trim().replace(/^`+/, '').replace(/`+$/, '')
    if (item.startsWith('模块实现源文件') || item.startsWith('source_files_impl')) {
      grab = 'impl'
      continue
    }
    if (item.startsWith('排除源文件') || item.startsWith('excluded_source_files')) {
      grab = 'excluded'
      continue
    }
    if (NA_MARK.test(item)) continue
    if (grab === 'impl') impl.push(item)
    else if (grab === 'excluded') excluded.push((item.split('|')[0] ?? '').trim().replace(/^`+/, '').replace(/`+$/, ''))
  }
  return [impl, excluded]
}

/** Read an object field as trimmed text. */
function fieldText(record: JsonRecord, key: string): string {
  const value = record[key]
  return typeof value === 'string' ? value.trim() : ''
}

/** Emit the result payload as pretty JSON. */
function finish(result: CollectResult, exitCode: number): ScriptResult {
  return { exitCode, output: JSON.stringify(result, null, 2), data: result }
}

/**
 * Run the worker artifact re-check.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured result.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const cwd = ctx.cwd
  const result: CollectResult = { ok: true, stats: {}, issues: [] }
  try {
    const mid = args.moduleId
    const nnn = modNnn(mid)
    const suffix = mid.split('-').at(-1) ?? ''
    const specific = globMatches(pyJoin(args.testsDir, `test_*${suffix}*.c`), false, cwd)
    const tests = specific.length > 0 ? specific : globMatches(pyJoin(args.testsDir, 'test_*.c'), false, cwd)
    const tracePath = pyJoin(args.traceDir, `mod-${nnn}_trace.yml`)
    const snippetPath = pyJoin(args.testsDir, `_cmake_snippet_MOD${nnn}.txt`)

    if (tests.length === 0) {
      result.ok = false
      result.stats.missing = 'test_*.c'
      return finish(result, 2)
    }
    if (!isFile(resolve(cwd, tracePath))) {
      result.ok = false
      result.stats.missing = tracePath
      return finish(result, 2)
    }
    if (!isFile(resolve(cwd, snippetPath))) result.issues.push(`CMake 片段缺失: ${snippetPath}`)

    const trace = parseTrace(resolve(cwd, tracePath))
    const entries = trace.entries
    if (entries.length === 0) {
      result.issues.push('trace.yml 无 tests entry（窄解析 0 条——检查 `- test_name:` 形制）')
    }
    let splitFiles = 0
    for (const entry of entries) {
      const verify = fieldText(entry, 'verifies')
      if (verify.length > 0 && BAD_VERIFY.test(verify)) {
        const testName = Object.hasOwn(entry, 'test_name') ? pyStr(entry.test_name) : '?'
        result.issues.push(`${testName}: verifies 违规值 ${verify}（COV-*/baseline/TBD 禁入 verifies）`)
      }
      const sourceFile = fieldText(entry, 'source_test_file')
      if (sourceFile.length > 0) splitFiles++
    }

    let summary: JsonRecord = {}
    if (args.summaryFile !== undefined && args.summaryFile.length > 0 && isFile(resolve(cwd, args.summaryFile))) {
      let parsed: unknown = undefined
      let parsedOk = false
      try {
        parsed = JSON.parse(readFileSync(resolve(cwd, args.summaryFile), 'utf8'))
        parsedOk = true
      } catch (_error) {
        // Unreadable or malformed summaries are treated as absent.
        parsedOk = false
      }
      if (parsedOk) {
        if (isRecord(parsed)) summary = parsed
        else if (pyTruthy(parsed)) throw new Error('summary root is not a JSON object')
      }
    }
    if (!pyTruthy(summary)) {
      result.issues.push(
        'worker 摘要缺失或不可解析（summary-file 无有效 JSON）'
        + '——记 status=failed，解析失败原因入 notes，不置 done',
      )
    } else {
      const splitRaw = Object.hasOwn(summary, 'split_required') ? summary.split_required : ''
      const splitRequired = pyStr(splitRaw).toLowerCase() === 'true'
      const layoutRaw = Object.hasOwn(summary, 'test_file_layout') ? summary.test_file_layout : ''
      const layout = pyStr(layoutRaw).toLowerCase()
      if (splitRequired && layout !== 'split') {
        result.issues.push('摘要 split_required=true 但 test_file_layout 非 split（Worker self_check 应 failed）')
      }
      const declaredRaw = summary.test_source_files
      if (Array.isArray(declaredRaw)) {
        for (const item of declaredRaw) {
          const file = typeof item === 'string' ? item : pyStr(item)
          if (!isFile(resolve(cwd, file))) result.issues.push(`摘要声明文件不存在: ${file}`)
        }
      }
      const tcRaw = summary.traceability_check
      const tc: JsonRecord = isRecord(tcRaw) ? tcRaw : {}
      for (const key of ['verifies_cov_count', 'verifies_baseline_count']) {
        const rawValue = Object.hasOwn(tc, key) ? tc[key] : '0'
        const text = pyStr(rawValue).trim()
        if (text !== '0' && text !== '' && text !== 'None') {
          result.issues.push(`摘要 ${key}=${pyStr(rawValue)} 非 0`)
        }
      }
      const selfRaw = Object.hasOwn(summary, 'self_check') ? summary.self_check : ''
      if (pyStr(selfRaw).toLowerCase() === 'failed') {
        result.issues.push('Worker self_check=failed（按 strategy ③ 分诊：brief 责任→brief-pack；Worker 责任→重派）')
      }

      const [implFiles, exclFiles] = briefScope(resolve(cwd, args.brief))
      if (implFiles.length > 0) {
        const coveredRaw = summary.source_files_impl_covered
        const covered = Array.isArray(coveredRaw) ? coveredRaw.map(item => pyStr(item).trim()) : []
        const declared = new Set([...covered, ...exclFiles])
        const missingCov = implFiles.filter(file => !declared.has(file))
        if (missingCov.length > 0) {
          result.issues.push(
            '完成条件 1 未满足：摘要 source_files_impl_covered 未覆盖 brief §1 impl 源文件 '
            + `${pyList(missingCov)}（且不在 excluded_source_files）`,
          )
        }
      } else if (!isFile(resolve(cwd, args.brief))) {
        result.issues.push(`brief 缺失: ${args.brief}（source scope 无从对账）`)
      }
    }

    result.stats = {
      module_id: mid,
      test_files: tests.map(path => basename(path)),
      trace_entries: entries.length,
      entries_with_source_test_file: splitFiles,
      snippet_present: isFile(resolve(cwd, snippetPath)),
      summary_present: pyTruthy(summary),
    }
    if (result.issues.length > 0) result.ok = false
    return finish(result, result.ok ? 0 : 1)
  } catch (error) {
    return { exitCode: 1, output: errorMessage(error) }
  }
}
