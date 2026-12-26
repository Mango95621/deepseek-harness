/**
 * SYS clarify matrix three-phase operations: sequence allocation, prompt preparation,
 * and mechanical matrix verification.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/sys-clarify/matrix-three-phase
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import {
  compareStrings,
  displayJoin,
  displayPath,
  emit,
  escapeRegExp,
  isDir,
  isFile,
  pyJsonDumps,
  pyRepr,
  pyStr,
  pyTruthy,
  resolvePath,
  stripChars,
} from '../clarify/yxspec-common.ts'
import { renderPromptText } from './render-prompt.ts'

/** Model-facing description of the matrix three-phase operations. */
export const description = 'Run the SYS clarify matrix phases: allocate matrix sequence, prepare the '
  + 'rendered worker prompt delivery copy, or verify matrix self-checks and anchoring rate.'

/** Operation parameters mirroring the original `matrix-three-phase.py` CLI flags. */
export const parameters = {
  mode: {
    type: 'string',
    required: true,
    enum: ['seq', 'prepare', 'verify'],
    description: 'Operation mode: seq, prepare, or verify.',
  },
  matrixDir: {
    type: 'string',
    description: 'Matrix directory (required for --mode seq).',
  },
  matrix: {
    type: 'string',
    description: 'Matrix file path (required for --mode verify).',
  },
  prompt: {
    type: 'string',
    description: 'Worker role prompt source path (required for --mode prepare).',
  },
  rules: {
    type: 'string',
    description: 'SYS clarify rules path (required for --mode prepare).',
  },
  matrixSeq: {
    type: 'string',
    description: 'Matrix sequence yyyy-nnn from --mode seq (required for --mode prepare).',
  },
  dispatchRoot: {
    type: 'string',
    description: 'Rendered prompt output directory (required for --mode prepare).',
  },
  renderer: {
    type: 'string',
    description: 'Renderer path accepted for CLI parity; rendering runs in-process.',
  },
  anchoringGate: {
    type: 'number',
    description: 'Anchoring-rate gate percentage (required for --mode verify).',
  },
  json: {
    type: 'boolean',
    description: 'Pretty-print JSON output.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

const REQUIRED_FIELDS = [
  'matrix_id:',
  'generated_at:',
  'source_prd:',
  'binding_file:',
  'total_clq:',
  'summary:',
  'deferred:',
] as const
const ANCHOR_RULES = 'templates/rules/clarify/sys-clarify-rules.yaml'
const ANCHOR_MATRIX_SAMPLE = 'clq-sys-matrix-2026-001.md'
const APPENDIX_SECTION = '阶段边界过滤记录'

/** One evaluated verification check. */
interface CheckResult {
  pass: boolean
  [key: string]: unknown
}

/** Parse `clq-sys-matrix-YYYY-NNN[-ANSWERED...].md` into its year and sequence. */
function matrixSeqFrom(name: string): [string, string] | null {
  const match = /^clq-sys-matrix-(\d{4})-(\d{3,})(?:-.*|\.)/.exec(name)
  if (match === null) return null
  return [match[1] ?? '', match[2] ?? '']
}

/** Whether a file name matches `clq-sys-matrix-*.md`, honoring Windows case rules. */
function matchesMatrixGlob(name: string): boolean {
  const compared = process.platform === 'win32' ? name.toLowerCase() : name
  const prefix = 'clq-sys-matrix-'
  const suffix = '.md'
  return compared.startsWith(prefix) && compared.endsWith(suffix)
    && compared.length >= prefix.length + suffix.length
}

/** Execute the sequence-allocation mode. */
function runSeq(matrixDir: string, jsonOut: boolean, cwd: string): ScriptResult {
  const displayDir = displayPath(matrixDir)
  const dirAbs = resolvePath(cwd, matrixDir)
  if (!isDir(dirAbs)) {
    return emit({
      ok: false,
      error: 'matrix_dir_missing',
      matrix_dir: displayDir,
      hint: `mkdir -p ${displayDir} 后重跑`,
    }, jsonOut, 2)
  }
  const answered: string[] = []
  const openFiles: string[] = []
  const names = readdirSync(dirAbs)
    .filter(matchesMatrixGlob)
    .sort(compareStrings)
  for (const name of names) {
    if (matrixSeqFrom(name) === null) continue
    if (name.includes('-answered')) answered.push(name)
    else openFiles.push(name)
  }
  if (answered.length > 0) {
    const latest = answered.at(-1) ?? ''
    const parsed = matrixSeqFrom(latest)
    const year = parsed?.[0] ?? ''
    const seq = parsed?.[1] ?? ''
    return emit({
      ok: false,
      stop: 'matrix_already_answered',
      answered_matrix: displayJoin(displayDir, latest),
      seq: `${year}-${seq}`,
      hint: '已回答 Matrix 存在 → 本步自跳生成（断点续传）；--goto answer-import 进回收段',
    }, jsonOut, 3)
  }
  if (openFiles.length > 0) {
    const latest = openFiles.at(-1) ?? ''
    const parsed = matrixSeqFrom(latest)
    const year = parsed?.[0] ?? ''
    const seq = parsed?.[1] ?? ''
    return emit({
      ok: true,
      seq: `${year}-${seq}`,
      matrix_file: displayJoin(displayDir, latest),
      resume: 'existing_open_matrix',
    }, jsonOut)
  }
  const year = String(new Date().getFullYear()).padStart(4, '0')
  return emit({
    ok: true,
    seq: `${year}-001`,
    matrix_file: displayJoin(displayDir, `clq-sys-matrix-${year}-001.md`),
    resume: 'new',
  }, jsonOut)
}

/** Execute the prompt-preparation mode. */
function runPrepare(
  prompt: string,
  rules: string,
  matrixSeq: string,
  dispatchRoot: string,
  jsonOut: boolean,
  cwd: string,
): ScriptResult {
  const displayPrompt = displayPath(prompt)
  const promptAbs = resolvePath(cwd, prompt)
  if (!isFile(promptAbs)) {
    return emit({ ok: false, error: `worker_prompt_missing: ${displayPrompt}` }, jsonOut, 2)
  }
  const displayRules = displayPath(rules)
  const rulesAbs = resolvePath(cwd, rules)
  if (!isFile(rulesAbs)) {
    return emit({ ok: false, error: `rules_missing: ${displayRules}` }, jsonOut, 2)
  }

  const matrixBasename = `clq-sys-matrix-${matrixSeq}.md`
  const outDirAbs = resolvePath(cwd, dispatchRoot)
  mkdirSync(outDirAbs, { recursive: true })
  const promptFileName = `sys-clarify-worker-${matrixSeq}.md`
  const promptFileAbs = join(outDirAbs, promptFileName)

  let templateText: string
  try {
    templateText = readFileSync(promptAbs, 'utf8')
  } catch (error) {
    const stderr = pyJsonDumps({
      ok: false,
      error: `read failed: ${pyStr(error)}`,
    }, { ensureAscii: true })
    return emit({
      ok: false,
      stop: 'prompt_render_failed',
      renderer_rc: 4,
      stderr: stderr.slice(0, 500),
      hint: '锚点缺失/渲染失败：不得带残留派发（修 worker_prompt 锚点字面或 --rules 路径后重跑）',
    }, jsonOut, 2)
  }

  const pairs = new Map<string, string>([
    [ANCHOR_RULES, resolvePath(cwd, rules)],
    [ANCHOR_MATRIX_SAMPLE, matrixBasename],
  ])
  const { rendered, counts } = renderPromptText(templateText, pairs)
  const missing = [ANCHOR_RULES, ANCHOR_MATRIX_SAMPLE].filter(anchor => (counts[anchor] ?? 0) === 0)
  if (missing.length > 0) {
    const stderr = pyJsonDumps({
      ok: false,
      error: 'REQUIRED_ANCHOR_MISSING',
      missing,
    }, { ensureAscii: true })
    return emit({
      ok: false,
      stop: 'required_anchor_missing',
      renderer_rc: 3,
      stderr: stderr.slice(0, 500),
      hint: '锚点缺失/渲染失败：不得带残留派发（修 worker_prompt 锚点字面或 --rules 路径后重跑）',
    }, jsonOut, 3)
  }

  const bytes = Buffer.from(rendered, 'utf8')
  writeFileSync(promptFileAbs, bytes)
  const promptFile = resolvePath(cwd, promptFileAbs)
  const digest = createHash('sha256').update(bytes).digest('hex')
  return emit({
    ok: true,
    prompt_file: promptFile,
    prompt_sha256: digest,
    prompt_bytes: bytes.length,
    matrix_out: `project/inputs/clarify/clq_sys/${matrixBasename}`,
    replacements: counts,
    channel: 'spawn-file',
    diagnostics: true,
  }, jsonOut)
}

/** Parse YAML-like frontmatter key/value lines. */
function frontmatter(text: string): Record<string, string> {
  const match = /^---\s*\n([\s\S]*?)\n---\s*\n/.exec(text)
  if (match === null) return {}
  const fm: Record<string, string> = {}
  for (const line of (match[1] ?? '').split(/\r?\n/)) {
    const kv = /^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/.exec(line)
    if (kv !== null) fm[kv[1] ?? ''] = (kv[2] ?? '').trim()
  }
  return fm
}

/** Parse a leading unsigned integer like Python `re.match(r"^(\d+)", str(v or ""))`. */
function intOrNone(value: unknown): number | null {
  const text = pyTruthy(value) ? pyStr(value) : ''
  const match = /^(\d+)/.exec(text)
  if (match === null) return null
  return Number.parseInt(match[1] ?? '0', 10)
}

/** Count data rows in the deferred-filter appendix table. */
function appendixRows(text: string): number | null {
  const pattern = new RegExp(
    '^#+\\s*[^\\n]*' + escapeRegExp(APPENDIX_SECTION)
      + '[^\\n]*\\n([\\s\\S]*?)(?=^#+\\s|(?![\\s\\S]))',
    'm',
  )
  const match = pattern.exec(text)
  if (match === null) return null
  let rows = 0
  let separatorSeen = false
  for (const line of (match[1] ?? '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!/^\|.*\|$/.test(trimmed)) continue
    if (/^\|[\s:\-|]+\|$/.test(trimmed)) {
      separatorSeen = true
      continue
    }
    if (!separatorSeen) continue
    rows += 1
  }
  return rows
}

/** Extract value_source counts and anchoring rate percentage. */
function frontmatterValueSource(text: string): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  const block = /^value_source:\s*\n((?:\s{2,}\w+\s*:.*\n)+)/m.exec(text)
  if (block !== null) {
    for (const line of (block[1] ?? '').split(/\r?\n/)) {
      const kv = /^\s*(\w+)\s*:\s*(.*)$/.exec(line)
      if (kv === null) continue
      let value = (kv[2] ?? '').trim()
      value = stripChars(stripChars(value, '"'), "'")
      out[kv[1] ?? ''] = value
    }
  }
  const rateRaw = typeof out['anchoring_rate'] === 'string' ? out['anchoring_rate'] : ''
  const rateMatch = /(\d+(?:\.\d+)?)\s*%/.exec(rateRaw)
  if (rateMatch !== null) out['anchoring_rate_pct'] = Number.parseFloat(rateMatch[1] ?? '0')
  for (const key of ['L1_standard', 'L2_notional', 'L3_deferred', 'unanchored']) {
    if (Object.hasOwn(out, key)) out[key] = intOrNone(out[key])
  }
  return out
}

/** Execute the verification mode. */
function runVerify(matrix: string, gate: number, jsonOut: boolean, cwd: string): ScriptResult {
  const display = displayPath(matrix)
  const abs = resolvePath(cwd, matrix)
  if (!existsSync(abs)) {
    return emit({ ok: false, error: `matrix_missing: ${display}` }, jsonOut, 2)
  }
  const text = readFileSync(abs, 'utf8')
  const fm = frontmatter(text)
  if (Object.keys(fm).length === 0) {
    return emit({
      ok: false,
      error: 'matrix_frontmatter_unparsable',
      matrix: display,
    }, jsonOut, 2)
  }

  const checks: Record<string, CheckResult> = {}

  const missing = REQUIRED_FIELDS.filter(field => !text.includes(field))
  checks['frontmatter_complete'] = { pass: missing.length === 0, missing }

  const declared = intOrNone(fm['total_clq'] ?? '')
  const actualMatches = text.match(/^### CLQ-/gm)
  const actual = actualMatches === null ? 0 : actualMatches.length
  checks['clq_count_match'] = {
    pass: declared !== null && declared === actual,
    declared,
    actual,
  }

  const labelMatches = text.match(/phase_label\s*:/g)
  const tableLabelMatches = text.match(/\*{0,2}阶段标签\*{0,2}\s*\|/g)
  const hasLabel = (labelMatches === null ? 0 : labelMatches.length)
    + (tableLabelMatches === null ? 0 : tableLabelMatches.length)
  checks['phase_label_covered'] = {
    pass: actual > 0 && hasLabel >= actual,
    with_label: hasLabel,
    total: actual,
  }

  const declaredDefer = intOrNone(fm['deferred'] ?? '')
  const rows = appendixRows(text)
  if (declaredDefer === null) {
    checks['deferred_consistent'] = {
      pass: false,
      declared: null,
      actual: rows,
      reason: 'deferred_unparsable',
    }
  } else if (rows === null) {
    checks['deferred_consistent'] = {
      pass: false,
      declared: declaredDefer,
      actual: null,
      reason: 'appendix_section_missing',
      hint: '「阶段边界过滤记录」附录章节缺失（输出结构强制要求），补写后重出',
    }
  } else {
    checks['deferred_consistent'] = {
      pass: declaredDefer === rows,
      declared: declaredDefer,
      actual: rows,
    }
  }

  const failed = Object.entries(checks).filter(([, check]) => !check.pass).map(([key]) => key)
  if (failed.length > 0) {
    return emit({
      ok: false,
      stop: 'matrix_selfcheck_fail',
      failed,
      checks,
      hint: '退回 worker 按失败项修正后重新 Write（[MATRIX-SELFCHECK-FAIL]）',
    }, jsonOut, 3)
  }

  const valueSource = frontmatterValueSource(text)
  const rate = valueSource['anchoring_rate_pct']
  if (typeof rate !== 'number') {
    return emit({
      ok: false,
      stop: 'matrix_selfcheck_fail',
      failed: ['value_source_block'],
      checks,
      hint: 'frontmatter value_source 块缺失或 anchoring_rate 不可解析，退回 worker 重写',
    }, jsonOut, 3)
  }
  if (rate < gate) {
    return emit({
      ok: false,
      stop: 'batch_alert',
      value_source: valueSource,
      gate,
      hint: '锚定率低于门限：[BATCH-ALERT] 阻塞发布，退回 worker 按明细补锚后重出',
    }, jsonOut, 4)
  }
  return emit({
    ok: true,
    matrix: display,
    total_clq: actual,
    value_source: valueSource,
    gate,
    self_check: 'pass',
  }, jsonOut)
}

/**
 * Run matrix sequence allocation, preparation, or verification.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const jsonOut = args.json ?? false
  if (args.mode === 'seq') {
    if (!args.matrixDir) {
      const payload = { ok: false, error: '--matrix-dir required for --mode seq' }
      return {
        exitCode: 2,
        output: pyJsonDumps(payload, { ensureAscii: false }),
        data: payload,
      }
    }
    return runSeq(args.matrixDir, jsonOut, ctx.cwd)
  }
  if (args.mode === 'prepare') {
    const missing: string[] = []
    if (!args.prompt) missing.push('--prompt')
    if (!args.rules) missing.push('--rules')
    if (!args.matrixSeq) missing.push('--matrix-seq')
    if (!args.dispatchRoot) missing.push('--dispatch-root')
    if (missing.length > 0) {
      const payload = { ok: false, error: `--mode prepare 缺参: ${pyRepr(missing)}` }
      return {
        exitCode: 2,
        output: pyJsonDumps(payload, { ensureAscii: false }),
        data: payload,
      }
    }
    return runPrepare(
      args.prompt ?? '',
      args.rules ?? '',
      args.matrixSeq ?? '',
      args.dispatchRoot ?? '',
      jsonOut,
      ctx.cwd,
    )
  }
  if (!args.matrix) {
    const payload = { ok: false, error: '--matrix required for --mode verify' }
    return {
      exitCode: 2,
      output: pyJsonDumps(payload, { ensureAscii: false }),
      data: payload,
    }
  }
  if (args.anchoringGate === undefined) {
    const payload = { ok: false, error: '--anchoring-gate required for --mode verify' }
    return {
      exitCode: 2,
      output: pyJsonDumps(payload, { ensureAscii: false }),
      data: payload,
    }
  }
  return runVerify(args.matrix, args.anchoringGate, jsonOut, ctx.cwd)
}
