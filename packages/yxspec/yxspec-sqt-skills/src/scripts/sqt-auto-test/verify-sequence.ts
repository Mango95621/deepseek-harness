/**
 * C4 protocol handshake sequence verifier: consume a handshake-sequence/v1
 * spec and validate required steps, regressions, and repeat limits in a trace log.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/sqt-auto-test/verify-sequence
 */

import { readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  errorMessage,
  isDirectory,
  isFile,
  isRecord,
  prettyJson,
  pyRound,
  pyTruthy,
  readTextUtf8,
  recordOrEmpty,
  splitLines,
  statOrNull,
  validateLogSelection,
  valueOr,
} from './common.ts'
import type { JsonObject } from './common.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** LogviewCmd timestamp matcher capturing hh:mm:ss.mmm. */
const TS_RE = /\d{4}-\d{2}-\d{2}\s+(\d{2}):(\d{2}):(\d{2})\.(\d{3})/

/** Hard-failure regression classifier. */
const HARD_FAIL_RE = /reject|denied|invalid|broker|abort|panic|assert/i

/** Parsed trace entry: relative time in seconds and the text after the timestamp. */
type TraceEntry = [number, string]

/** One parsed sequence step result. */
type SequenceResult = JsonObject

/** Model-facing description of the C4 sequence verifier. */
export const description = 'Verify a handshake-sequence/v1 protocol spec against a device trace log, '
  + 'reporting per-step pass/timeout, hard/transient regression hits, and repeat-limit violations as JSON.'

/** Operation parameters mirroring the original `verify_sequence.py` CLI flags. */
export const parameters = {
  spec: {
    type: 'string',
    required: true,
    description: 'Path to the handshake-sequence/v1 JSON spec.',
  },
  latest: {
    type: 'boolean',
    description: 'Auto-select the newest *trace.txt (mutually exclusive with file).',
  },
  file: {
    type: 'string',
    description: 'Explicit log file path (mutually exclusive with latest).',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Find the explicit log or the newest *trace.txt across candidate directories. */
function findLog(fileArg: string | undefined, cwd: string): string | null {
  if (fileArg !== undefined && fileArg.length > 0) return fileArg
  const candidates: Array<{ path: string; mtime: number }> = []
  const dirs = [
    join(cwd, 'yxspec/.claude/skills/设备日志采集技能/logs'),
    join(cwd, '.claude/skills/设备日志采集技能/logs'),
    join(cwd, 'tools/logs'),
  ]
  for (const directory of dirs) {
    if (!isDirectory(directory)) continue
    let names: string[] = []
    try {
      names = readdirSync(directory)
    } catch (_error) {
      continue
    }
    for (const name of names) {
      if (!name.endsWith('trace.txt')) continue
      const path = join(directory, name)
      const stat = statOrNull(path)
      if (stat === null) continue
      candidates.push({ path, mtime: stat.mtimeMs })
    }
  }
  if (candidates.length === 0) return null
  let best = candidates[0]
  for (const candidate of candidates) {
    if (best === undefined || candidate.mtime > best.mtime) best = candidate
  }
  return best === undefined ? null : best.path
}

/** Parse timestamped lines from a trace file. */
function parseLog(path: string): TraceEntry[] {
  const entries: TraceEntry[] = []
  const text = readTextUtf8(path)
  for (const raw of splitLines(text)) {
    const line = raw.replaceAll('\0', '')
    const match = TS_RE.exec(line)
    if (match === null) continue
    const hours = Number.parseInt(match[1] ?? '0', 10)
    const minutes = Number.parseInt(match[2] ?? '0', 10)
    const seconds = Number.parseInt(match[3] ?? '0', 10)
    const millis = Number.parseInt(match[4] ?? '0', 10)
    const time = hours * 3600 + minutes * 60 + seconds + millis / 1000.0
    const textStart = match.index + match[0].length
    entries.push([time, line.slice(textStart)])
  }
  return entries
}

/** Format relative seconds as `hh:mm:ss.mmm`. */
function t2str(value: number | null): string | null {
  if (value === null) return null
  let remaining = value
  const hours = Math.floor(remaining / 3600)
  remaining -= hours * 3600
  const minutes = Math.floor(remaining / 60)
  remaining -= minutes * 60
  const seconds = Math.floor(remaining)
  const millis = pyRound((remaining - seconds) * 1000)
  const pad = (part: number): string => String(part).padStart(2, '0')
  return `${pad(hours)}:${pad(minutes)}:${pad(seconds)}.${String(millis).padStart(3, '0')}`
}

/** Compile a regex, returning null for invalid non-string patterns. */
function safeCompile(pattern: unknown): RegExp | null {
  if (typeof pattern !== 'string') return null
  try {
    return new RegExp(pattern)
  } catch (_error) {
    return null
  }
}

/**
 * Verify the handshake sequence against the selected trace log.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured verdict.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const selectionError = validateLogSelection(args.latest, args.file)
  if (selectionError !== null) return { exitCode: 2, output: selectionError }
  let spec: JsonObject
  try {
    const parsed: unknown = JSON.parse(readTextUtf8(resolve(ctx.cwd, args.spec)))
    spec = isRecord(parsed) ? parsed : {}
  } catch (error) {
    return { exitCode: 1, output: `spec 读取失败: ${errorMessage(error)}` }
  }
  const logpath = findLog(args.file, ctx.cwd)
  if (logpath === null || !isFile(resolve(ctx.cwd, logpath))) {
    const result: JsonObject = {
      module_id: valueOr(spec, 'module_id', null),
      spec_file: args.spec,
      verdict: 'broken',
      reason: 'log file not found',
      log_file: logpath,
    }
    return { exitCode: 2, output: prettyJson(result), data: result }
  }
  const entries = parseLog(resolve(ctx.cwd, logpath))
  if (entries.length === 0) {
    const result: JsonObject = {
      module_id: valueOr(spec, 'module_id', null),
      spec_file: args.spec,
      log_file: logpath,
      verdict: 'broken',
      reason: 'no timestamped log entries',
    }
    return { exitCode: 2, output: prettyJson(result), data: result }
  }
  const bootRaw = valueOr(spec, 'device_boot_anchor', 'main_start|booting|sysrun:0')
  const bootPattern = pyTruthy(bootRaw) ? bootRaw : 'main_start|booting|sysrun:0'
  const bootRe = safeCompile(bootPattern)
  let bootTime = entries[0]?.[0] ?? 0
  if (bootRe !== null) {
    for (const [time, text] of entries) {
      if (bootRe.test(text)) {
        bootTime = time
        break
      }
    }
  }
  const rawReqSeq = valueOr(spec, 'required_sequence', [])
  const reqSeq = Array.isArray(rawReqSeq) ? rawReqSeq : []
  let seqStart = bootTime
  if (reqSeq.length > 0) {
    const first = recordOrEmpty(reqSeq[0])
    const pat0 = safeCompile(valueOr(first, 'pattern', ''))
    if (pat0 !== null) {
      for (const [time, text] of entries) {
        if (pat0.test(text)) {
          seqStart = time
          break
        }
      }
    }
  }
  const seqResults: SequenceResult[] = []
  let allPass = true
  for (const rawStep of reqSeq) {
    const step = recordOrEmpty(rawStep)
    const pat = safeCompile(valueOr(step, 'pattern', ''))
    const maxWaitRaw = valueOr(step, 'max_wait_ms', 60000)
    const maxWait = Number(maxWaitRaw) / 1000.0
    const deadline = seqStart + maxWait
    let matched: TraceEntry | null = null
    if (pat !== null) {
      for (const [time, text] of entries) {
        if (time >= seqStart - 0.001 && time <= deadline + 0.001 && pat.test(text)) {
          matched = [time, text]
          break
        }
      }
    }
    if (matched !== null) {
      seqResults.push({
        id: valueOr(step, 'id', null),
        status: 'pass',
        matched_time: t2str(matched[0]),
        matched_line: matched[1].trim().slice(0, 140),
      })
    } else {
      seqResults.push({
        id: valueOr(step, 'id', null),
        status: 'timeout',
        deadline: t2str(deadline),
        search_from: t2str(seqStart),
      })
      allPass = false
    }
  }
  const regHard: JsonObject[] = []
  const regTransient: JsonObject[] = []
  const rawRegression = valueOr(spec, 'regression_patterns', [])
  for (const rp of Array.isArray(rawRegression) ? rawRegression : []) {
    const pattern = safeCompile(rp)
    if (pattern === null) continue
    for (const [time, text] of entries) {
      if (time >= bootTime - 0.001 && pattern.test(text)) {
        const entry: JsonObject = {
          pattern: rp,
          time: t2str(time),
          line: text.trim().slice(0, 140),
        }
        if (typeof rp === 'string' && HARD_FAIL_RE.test(rp)) regHard.push(entry)
        else regTransient.push(entry)
        break
      }
    }
  }
  const stuckHits: JsonObject[] = []
  const rawRepeat = valueOr(spec, 'repeat_limit_patterns', [])
  for (const rawLimit of Array.isArray(rawRepeat) ? rawRepeat : []) {
    const limitRule = recordOrEmpty(rawLimit)
    const pattern = safeCompile(valueOr(limitRule, 'pattern', ''))
    if (pattern === null) continue
    let count = 0
    for (const [time, text] of entries) {
      if (time >= bootTime - 0.001 && pattern.test(text)) count += 1
    }
    const limitRaw = valueOr(limitRule, 'limit', 999)
    const limitCompare = typeof limitRaw === 'number' ? limitRaw : 999
    if (count > limitCompare) {
      stuckHits.push({
        pattern: valueOr(limitRule, 'pattern', null),
        count,
        limit: valueOr(limitRule, 'limit', null),
      })
    }
  }
  const s1Ok = seqResults.some(step =>
    step['id'] === 'S1_init' || step['id'] === 'S2_start' ? step['status'] === 'pass' : false)
  let verdict: string
  let exitCode: number
  if (stuckHits.length > 0) {
    verdict = 'stuck_loop'
    exitCode = 3
  } else if (regHard.length > 0) {
    verdict = 'regression'
    exitCode = 3
  } else if (allPass) {
    verdict = 'pass'
    exitCode = 0
  } else if (s1Ok) {
    verdict = 'partial'
    exitCode = 1
  } else {
    verdict = 'broken'
    exitCode = 2
  }
  const result: JsonObject = {
    module_id: valueOr(spec, 'module_id', null),
    module_log_tag: valueOr(spec, 'module_log_tag', null),
    spec_file: args.spec,
    log_file: logpath,
    boot_time: t2str(bootTime),
    seq_start: t2str(seqStart),
    log_entries: entries.length,
    verdict,
    sequence: seqResults,
    sequence_pass: seqResults.filter(step => step['status'] === 'pass').length,
    sequence_total: seqResults.length,
    regression_hard: regHard,
    regression_transient: regTransient,
    repeat_limit_hits: stuckHits,
  }
  return { exitCode, output: prettyJson(result), data: result }
}
