/**
 * Verify a protocol handshake sequence (handshake-sequence/v1 spec) against a
 * device trace log: required steps, regression patterns, and repeat limits.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/coding-verify/verify-sequence
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { pyTruthy } from '../../core/plan-io.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** LogviewCmd timestamp matcher capturing hh:mm:ss.mmm. */
const TS_RE = /\d{4}-\d{2}-\d{2}\s+(\d{2}):(\d{2}):(\d{2})\.(\d{3})/

/** Hard-failure regression classifier. */
const HARD_FAIL_RE = /reject|denied|invalid|broker|abort|panic|assert/i

/** Parsed trace entry: relative time in seconds and the text after the timestamp. */
type TraceEntry = [number, string]

/** A pattern validation error. */
interface BadPattern {
  section: string
  id: string
  error: string
}

/** Locate a trace log: explicit file, or newest `*trace.txt` across candidate dirs. */
function findLog(
  fileArg: string | undefined,
  cwd: string,
): { path: string; display: string } | null {
  if (fileArg) {
    return { path: resolve(cwd, fileArg), display: fileArg }
  }
  const moduleRoot = dirname(dirname(fileURLToPath(import.meta.url)))
  const candidateDirs: Array<{ display: string; fsPath: string }> = [
    { display: join(moduleRoot, 'logs'), fsPath: join(moduleRoot, 'logs') },
  ]
  const envDir = process.env.YXSPEC_DEVICE_LOG_DIR ?? ''
  if (envDir) {
    candidateDirs.push({
      display: envDir,
      fsPath: isAbsolute(envDir) ? envDir : resolve(cwd, envDir),
    })
  }
  candidateDirs.push({
    display: join(cwd, '.claude', 'skills', '设备日志采集技能', 'logs'),
    fsPath: join(cwd, '.claude', 'skills', '设备日志采集技能', 'logs'),
  })
  candidateDirs.push({
    display: join(cwd, 'tools', 'logs'),
    fsPath: join(cwd, 'tools', 'logs'),
  })
  const candidates: Array<{ path: string; display: string; mtime: number }> = []
  for (const dir of candidateDirs) {
    let names: string[]
    try {
      names = readdirSync(dir.fsPath)
    } catch (_error) {
      // Missing or unreadable log directories are skipped.
      continue
    }
    for (const name of names) {
      if (!name.endsWith('trace.txt')) continue
      const fsPath = join(dir.fsPath, name)
      let mtime: number
      try {
        mtime = statSync(fsPath).mtimeMs
      } catch (_error) {
        // Entries that vanish before stat cannot win selection.
        continue
      }
      const display = dir.display === dir.fsPath ? fsPath : join(dir.display, name)
      candidates.push({ path: fsPath, display, mtime })
    }
  }
  if (candidates.length === 0) return null
  let best = candidates[0]
  for (const candidate of candidates) {
    if (best === undefined || candidate.mtime > best.mtime) best = candidate
  }
  if (best === undefined) return null
  return { path: best.path, display: best.display }
}

/**
 * Parse timestamped log entries from a trace file.
 * @param path - trace file path.
 * @returns entries ordered as they appear in the file.
 */
function parseLog(path: string): TraceEntry[] {
  const entries: TraceEntry[] = []
  const text = readFileSync(path, 'utf8')
  for (const raw of text.split(/\r\n|\r|\n/)) {
    const line = raw.replaceAll('\0', '')
    const match = TS_RE.exec(line)
    if (match === null) continue
    const h = Number.parseInt(match[1] ?? '0', 10)
    const mi = Number.parseInt(match[2] ?? '0', 10)
    const s = Number.parseInt(match[3] ?? '0', 10)
    const ms = Number.parseInt(match[4] ?? '0', 10)
    const t = h * 3600 + mi * 60 + s + ms / 1000.0
    const offset = (match.index ?? 0) + match[0].length
    entries.push([t, line.slice(offset)])
  }
  return entries
}

/** Python-style round-half-to-even for millisecond formatting. */
function pyRound(value: number): number {
  const floor = Math.floor(value)
  if (value - floor === 0.5) return floor % 2 === 0 ? floor : floor + 1
  return Math.round(value)
}

/**
 * Format a relative time as `hh:mm:ss.mmm`.
 * @param t - seconds, or null.
 * @returns formatted time, or null when input is null.
 */
function t2str(t: number | null): string | null {
  if (t === null) return null
  let remaining = t
  const h = Math.floor(remaining / 3600)
  remaining -= h * 3600
  const mi = Math.floor(remaining / 60)
  remaining -= mi * 60
  const s = Math.floor(remaining)
  const ms = pyRound((remaining - s) * 1000)
  const pad2 = (value: number): string => String(value).padStart(2, '0')
  return `${pad2(h)}:${pad2(mi)}:${pad2(s)}.${String(ms).padStart(3, '0')}`
}

/** Compile a regex, returning null for invalid input. */
function safeCompile(pattern: unknown): RegExp | null {
  if (typeof pattern !== 'string') return null
  try {
    return new RegExp(pattern)
  } catch (_error) {
    // Invalid patterns are skipped by the matching paths after validation.
    return null
  }
}

/** Whether a value is a plain JSON object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Read an array-valued spec field, treating missing/non-array values as empty. */
function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

/** Model-facing description of the C4 sequence verifier. */
export const description = 'Verify a handshake-sequence/v1 protocol spec against a device trace log, '
  + 'reporting per-step pass/timeout, hard/transient regressions, and repeat-limit hits as JSON.'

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

/**
 * Verify the handshake sequence against the selected trace log.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured verdict.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  if (args.latest === true && args.file !== undefined) {
    return { exitCode: 2, output: 'error: argument --file: not allowed with argument --latest' }
  }
  if (args.latest !== true && args.file === undefined) {
    return { exitCode: 2, output: 'error: one of the arguments --latest --file is required' }
  }
  const specPath = resolve(ctx.cwd, args.spec)
  let spec: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(readFileSync(specPath, 'utf8'))
    if (!isRecord(parsed)) throw new Error('spec root is not an object')
    spec = parsed
  } catch (error) {
    return {
      exitCode: 1,
      output: `spec 读取失败: ${error instanceof Error ? error.message : String(error)}`,
    }
  }

  const badPatterns: BadPattern[] = []
  const checkPattern = (section: string, ident: unknown, pattern: unknown): void => {
    try {
      if (typeof pattern !== 'string') {
        throw new TypeError(`expected string or bytes-like object, got '${typeof pattern}'`)
      }
      new RegExp(pattern)
    } catch (error) {
      badPatterns.push({
        section,
        id: String(ident),
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
  for (const stepRaw of asArray(spec.required_sequence)) {
    const step = isRecord(stepRaw) ? stepRaw : {}
    checkPattern('required_sequence', step.id ?? '?', step.pattern ?? '')
  }
  for (const rp of asArray(spec.regression_patterns)) {
    checkPattern('regression_patterns', rp, rp)
  }
  for (const rlRaw of asArray(spec.repeat_limit_patterns)) {
    const rl = isRecord(rlRaw) ? rlRaw : {}
    checkPattern('repeat_limit_patterns', rl.pattern ?? '?', rl.pattern ?? '')
  }
  if (badPatterns.length > 0) {
    const result = {
      module_id: spec.module_id ?? null,
      spec_file: args.spec,
      verdict: 'broken',
      reason: 'invalid_spec: 规约含非法正则 pattern',
      invalid_patterns: badPatterns.map(item => ({
        section: item.section,
        id: item.id,
        error: item.error,
      })),
    }
    const lines = badPatterns.map(item =>
      `[ERR] spec 非法正则 [${item.section}] ${item.id}: ${item.error}`)
    lines.push(JSON.stringify(result, null, 2))
    return { exitCode: 2, output: lines.join('\n'), data: result }
  }

  const found = findLog(args.file, ctx.cwd)
  if (found === null || !isFile(found.path)) {
    const result = {
      module_id: spec.module_id ?? null,
      spec_file: args.spec,
      verdict: 'broken',
      reason: 'log file not found',
      log_file: found === null ? null : found.display,
    }
    return { exitCode: 2, output: JSON.stringify(result, null, 2), data: result }
  }
  const logDisplay = found.display

  let entries: TraceEntry[]
  try {
    entries = parseLog(found.path)
  } catch (error) {
    return {
      exitCode: 1,
      output: `log 读取失败: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  if (entries.length === 0) {
    const result = {
      module_id: spec.module_id ?? null,
      spec_file: args.spec,
      log_file: logDisplay,
      verdict: 'broken',
      reason: 'no timestamped log entries',
    }
    return { exitCode: 2, output: JSON.stringify(result, null, 2), data: result }
  }

  const bootPatternRaw = Object.hasOwn(spec, 'device_boot_anchor') ? spec.device_boot_anchor : undefined
  const bootPattern = bootPatternRaw === undefined || !pyTruthy(bootPatternRaw)
    ? 'main_start|booting|sysrun:0'
    : bootPatternRaw
  const bootRe = safeCompile(bootPattern)
  let bootTime = entries[0]?.[0] ?? 0
  if (bootRe !== null) {
    for (const [t, txt] of entries) {
      if (bootRe.test(txt)) {
        bootTime = t
        break
      }
    }
  }

  const reqSeq = asArray(spec.required_sequence)
  let seqStart = bootTime
  if (reqSeq.length > 0) {
    const first = isRecord(reqSeq[0]) ? reqSeq[0] : {}
    const pat0 = safeCompile(first.pattern ?? '')
    if (pat0 !== null) {
      for (const [t, txt] of entries) {
        if (pat0.test(txt)) {
          seqStart = t
          break
        }
      }
    }
  }

  const seqResults: Array<Record<string, unknown>> = []
  let allPass = true
  for (const stepRaw of reqSeq) {
    const step = isRecord(stepRaw) ? stepRaw : {}
    const pat = safeCompile(step.pattern ?? '')
    const maxWaitRaw = step.max_wait_ms
    const maxWaitMs = typeof maxWaitRaw === 'number' ? maxWaitRaw : 60000
    const maxWait = maxWaitMs / 1000.0
    const deadline = seqStart + maxWait
    let matched: TraceEntry | null = null
    if (pat !== null) {
      for (const [t, txt] of entries) {
        if (pat.test(txt) && t >= seqStart - 0.001 && t <= deadline + 0.001) {
          matched = [t, txt]
          break
        }
      }
    }
    if (matched !== null) {
      seqResults.push({
        id: step.id,
        status: 'pass',
        matched_time: t2str(matched[0]),
        matched_line: matched[1].trim().slice(0, 140),
      })
    } else {
      seqResults.push({
        id: step.id,
        status: 'timeout',
        deadline: t2str(deadline),
        search_from: t2str(seqStart),
      })
      allPass = false
    }
  }

  const regHard: Array<Record<string, unknown>> = []
  const regTransient: Array<Record<string, unknown>> = []
  for (const rp of asArray(spec.regression_patterns)) {
    const pattern = safeCompile(rp)
    if (pattern === null) continue
    for (const [t, txt] of entries) {
      if (pattern.test(txt) && t >= bootTime - 0.001) {
        const entry = {
          pattern: rp,
          time: t2str(t),
          line: txt.trim().slice(0, 140),
        }
        if (typeof rp === 'string' && HARD_FAIL_RE.test(rp)) regHard.push(entry)
        else regTransient.push(entry)
        break
      }
    }
  }

  const stuckHits: Array<Record<string, unknown>> = []
  for (const rlRaw of asArray(spec.repeat_limit_patterns)) {
    const rl = isRecord(rlRaw) ? rlRaw : {}
    const pattern = safeCompile(rl.pattern ?? '')
    if (pattern === null) continue
    let count = 0
    for (const [t, txt] of entries) {
      if (pattern.test(txt) && t >= bootTime - 0.001) count += 1
    }
    const limitRaw = Object.hasOwn(rl, 'limit') ? rl.limit : null
    const limitForCompare = typeof limitRaw === 'number' ? limitRaw : 999
    if (count > limitForCompare) {
      stuckHits.push({ pattern: rl.pattern, count, limit: limitRaw })
    }
  }

  const s1Ok = seqResults.some(step =>
    (step.id === 'S1_init' || step.id === 'S2_start') && step.status === 'pass')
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

  const sequencePass = seqResults.filter(step => step.status === 'pass').length
  const result = {
    module_id: spec.module_id ?? null,
    module_log_tag: spec.module_log_tag ?? null,
    spec_file: args.spec,
    log_file: logDisplay,
    boot_time: t2str(bootTime),
    seq_start: t2str(seqStart),
    log_entries: entries.length,
    verdict,
    sequence: seqResults,
    sequence_pass: sequencePass,
    sequence_total: seqResults.length,
    regression_hard: regHard,
    regression_transient: regTransient,
    repeat_limit_hits: stuckHits,
  }
  return { exitCode, output: JSON.stringify(result, null, 2), data: result }
}

/** Whether a path is a regular readable file. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (_error) {
    // Missing or unreadable paths are not files.
    return false
  }
}
