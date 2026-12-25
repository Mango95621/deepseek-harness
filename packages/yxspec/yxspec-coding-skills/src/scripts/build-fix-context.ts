/**
 * Build the fix_context payload consumed by fix-worker prompts from a failure_record.
 * @module @deepseek-ai/dsh-yxspec-coding-skills/src/scripts/build-fix-context
 */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../types.ts'

interface FailureTypeRule {
  required: readonly string[]
  defaultConfidence?: string
  defaultConfidenceRule?: string
  marker?: string
}

/** Per-failure-type required fields, default confidence rule, and provenance marker. */
export const FAILURE_TYPE_SCHEMA: Record<string, FailureTypeRule> = {
  compile_error: {
    required: ['error_signature', 'candidate_modules'],
    defaultConfidence: 'high',
  },
  reset_detected: {
    required: ['stage', 'reset_evidence', 'diagnosis', 'candidate_modules'],
    defaultConfidenceRule: 'diagnosis_based',
  },
  g1_missing: {
    required: ['missing_keywords', 'candidate_modules'],
    defaultConfidenceRule: 'single_candidate_high',
  },
  g2_missing: {
    required: ['missing_keywords', 'candidate_modules'],
    defaultConfidenceRule: 'single_candidate_high',
  },
  c4_broken: {
    required: ['module', 'verdict', 'reason', 'failed_step', 'evidence'],
    defaultConfidence: 'high',
  },
  c4_partial: {
    required: ['module', 'passed_steps', 'failed_step'],
    defaultConfidence: 'medium',
  },
  boot_loop: {
    required: ['crash_signature', 'precise_location', 'last_N_lines', 'involved_files'],
    defaultConfidence: 'low',
  },
  s1_unstable: {
    required: ['verdict_reasons', 'reset_events', 'involved_files'],
    defaultConfidence: 'low',
  },
  static_contract_missed: {
    required: ['contract_id', 'deviation', 'location'],
    defaultConfidence: 'high',
    marker: 'do_stage_missed',
  },
  protocol_compliance: {
    required: ['candidate_modules'],
    defaultConfidence: 'high',
  },
}

/** Model-facing description of the fix_context builder. */
export const description = 'Build fix_context from failure_record'

/** Operation parameters mirroring the original CLI flags. */
export const parameters = {
  failureRecordJson: {
    type: 'string',
    required: true,
    description: 'Path to JSON file containing failure_record',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Whether a value is a plain JSON object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Return an own property value or a fallback when the key is absent. */
function fieldOf(record: Record<string, unknown>, key: string, fallback: unknown): unknown {
  return Object.hasOwn(record, key) ? record[key] : fallback
}

/** Return a record-valued field, treating absent or non-object values as empty. */
function recordField(record: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = fieldOf(record, key, {})
  return isRecord(value) ? value : {}
}

/** Format a value the way Python's str and f-string formatting do. */
function pyText(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (value === true) return 'True'
  if (value === false) return 'False'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (Array.isArray(value) || isRecord(value)) return pyRepr(value)
  return typeof value === 'symbol' ? value.toString() : ''
}

/** Python-style repr for a string. */
function pyReprString(value: string): string {
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'"
  let output = quote
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0
    if (character === '\\') output += '\\\\'
    else if (character === quote) output += `\\${quote}`
    else if (character === '\n') output += '\\n'
    else if (character === '\r') output += '\\r'
    else if (character === '\t') output += '\\t'
    else if (code < 0x20 || code === 0x7f) output += `\\x${code.toString(16).padStart(2, '0')}`
    else output += character
  }
  return output + quote
}

/** Python-style repr for a JSON value. */
function pyRepr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (value === true) return 'True'
  if (value === false) return 'False'
  if (typeof value === 'string') return pyReprString(value)
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (Array.isArray(value)) return `[${value.map(pyRepr).join(', ')}]`
  if (isRecord(value)) {
    const entries = Object.entries(value).map(([key, item]) => `${pyReprString(key)}: ${pyRepr(item)}`)
    return `{${entries.join(', ')}}`
  }
  return typeof value === 'symbol' ? value.toString() : ''
}

/** Join an array of values with a separator using Python str formatting. */
function joinValues(value: unknown, separator: string): string {
  if (!Array.isArray(value)) return value === null || value === undefined ? '' : pyText(value)
  return value.map(item => (typeof item === 'string' ? item : pyText(item))).join(separator)
}

/**
 * Derive the default confidence for a failure record.
 * @param failureRecord - parsed failure_record object.
 * @returns the confidence level, honoring `confidence_hint` when present.
 */
export function deriveConfidence(failureRecord: Record<string, unknown>): string {
  if (Object.hasOwn(failureRecord, 'confidence_hint')) {
    return pyText(failureRecord['confidence_hint'])
  }

  const failureType = pyText(failureRecord['failure_type'])
  const schema: FailureTypeRule = FAILURE_TYPE_SCHEMA[failureType] ?? { required: [] }

  if (schema.defaultConfidence !== undefined) return schema.defaultConfidence

  if (schema.defaultConfidenceRule === 'diagnosis_based') {
    const extraContext = recordField(failureRecord, 'extra_context')
    const diagnosis = recordField(extraContext, 'diagnosis')
    const patterns = fieldOf(diagnosis, 'risky_patterns', [])
    const list = Array.isArray(patterns) ? patterns : []
    if (list.some(pattern => isRecord(pattern) && pattern['confidence'] === 'HIGH')) return 'high'
    if (list.some(pattern => isRecord(pattern) && pattern['confidence'] === 'MEDIUM')) return 'medium'
    return 'low'
  }

  if (schema.defaultConfidenceRule === 'single_candidate_high') {
    const candidates = fieldOf(failureRecord, 'candidate_modules', [])
    return Array.isArray(candidates) && candidates.length === 1 ? 'high' : 'medium'
  }

  return 'medium'
}

/**
 * Build the worker prompt fix_hint for a failure record.
 * @param failureRecord - parsed failure_record object.
 * @returns an explicit fix_hint from the record, or a failure-type template.
 */
export function buildFixHint(failureRecord: Record<string, unknown>): string {
  const ownHint = fieldOf(failureRecord, 'fix_hint', undefined)
  if (ownHint) return pyText(ownHint)

  const failureType = pyText(failureRecord['failure_type'])
  const extraContext = recordField(failureRecord, 'extra_context')

  if (failureType === 'compile_error') {
    return '编译错误。请按错误关键词修复：\n'
      + '- undeclared / undefined identifier → 补 #include 或添加类型/变量定义\n'
      + '- implicit declaration → 在头文件补函数声明\n'
      + '- undefined reference → 实现缺失函数或加入编译\n'
      + '- too few/many arguments → 修正调用与签名一致\n'
      + '- incompatible type → 修正类型转换\n'
      + '- multiple definition → 改为声明或加 static\n'
      + '- no such file or directory → 修正 #include 路径'
  }

  if (failureType === 'reset_detected') {
    const stage = pyText(fieldOf(extraContext, 'stage', 'unknown'))
    const resetEvidence = recordField(extraContext, 'reset_evidence')
    const diagnosis = recordField(extraContext, 'diagnosis')
    const patterns = fieldOf(diagnosis, 'risky_patterns', [])
    const highCount = Array.isArray(patterns)
      ? patterns.filter(pattern => isRecord(pattern) && pattern['confidence'] === 'HIGH').length
      : 0
    return `设备在 ${stage} 阶段发生 ${pyText(fieldOf(resetEvidence, 'reconnect_count', 0))} 次硬复位`
      + `（USB 重枚举 ${pyText(fieldOf(resetEvidence, 'usb_reenum_count', 0))} 次）。\n`
      + `诊断发现 ${highCount} 个 HIGH 风险项。\n`
      + `涉及模块：${joinValues(fieldOf(failureRecord, 'candidate_modules', []), ',')}\n`
      + '详见 diagnosis 字段中的 risky_patterns[]。'
  }

  if (failureType === 'g1_missing' || failureType === 'g2_missing') {
    const keys = fieldOf(extraContext, 'missing_keywords', [])
    return `日志缺失关键词：${joinValues(keys, ',')}。请检查对应函数是否被调用、日志宏是否正确。`
  }

  if (failureType === 'c4_broken') {
    const step = recordField(extraContext, 'failed_step')
    return `协议握手序列中断在步骤 ${pyText(fieldOf(step, 'id', '?'))}：${pyText(fieldOf(step, 'pattern', '?'))}\n`
      + `deadline=${pyText(fieldOf(step, 'deadline', '?'))}, actual=${pyText(fieldOf(step, 'actual', '?'))}\n`
      + `reason=${pyText(fieldOf(extraContext, 'reason', '?'))}`
  }

  if (failureType === 'c4_partial') {
    return `协议握手序列在部分步骤后停止。已通过：${pyText(fieldOf(extraContext, 'passed_steps', []))}；失败：${pyText(fieldOf(extraContext, 'failed_step', {}))}`
  }

  if (failureType === 'boot_loop') {
    return `周期性 boot-loop。签名：${pyText(fieldOf(extraContext, 'crash_signature', '?'))}\n精确位置：${pyText(fieldOf(extraContext, 'precise_location', '?'))}`
  }

  if (failureType === 's1_unstable') {
    const reasons = fieldOf(extraContext, 'verdict_reasons', [])
    return `S1 稳定性窗口失败。原因：${joinValues(reasons, '; ')}`
  }

  if (failureType === 'static_contract_missed') {
    return `do 阶段漏检的静态契约 ${pyText(fieldOf(extraContext, 'contract_id', '?'))}：${pyText(fieldOf(extraContext, 'deviation', '?'))}（位置：${pyText(fieldOf(extraContext, 'location', '?'))}）`
  }

  if (failureType === 'protocol_compliance') {
    return `协议合规失败：用例 ${pyText(fieldOf(extraContext, 'case_id', '?'))} 字段 ${pyText(fieldOf(extraContext, 'field', '?'))}`
      + `（期望 ${pyText(fieldOf(extraContext, 'expected', '?'))}，实测 ${pyText(fieldOf(extraContext, 'actual', '?'))}）。\n`
      + `协议锚点：${pyText(fieldOf(extraContext, 'protocol_anchor', '?'))}；源码：${pyText(fieldOf(extraContext, 'source_file', '?'))}。\n`
      + `请按协议字段表修复组包 / handler 逻辑，重测用例 retest_k=${pyText(fieldOf(extraContext, 'retest_k', '?'))}。`
  }

  return '通用失败修复，请按 fix_context 中的 evidence 字段逐项排查。'
}

/**
 * Convert a failure_record into the fix_context object used by worker prompts.
 * @param failureRecord - parsed failure_record object.
 * @returns the fix_context object.
 */
export function buildFixContext(failureRecord: Record<string, unknown>): Record<string, unknown> {
  const failureType = pyText(failureRecord['failure_type'])

  if (!Object.hasOwn(FAILURE_TYPE_SCHEMA, failureType)) {
    throw new Error(`Unknown failure_type: ${failureType}`)
  }

  const schema = FAILURE_TYPE_SCHEMA[failureType]
  if (schema === undefined) throw new Error(`Unknown failure_type: ${failureType}`)
  const extraContext = recordField(failureRecord, 'extra_context')
  for (const field of schema.required) {
    if (!Object.hasOwn(failureRecord, field) && !Object.hasOwn(extraContext, field)) {
      throw new Error(`failure_record missing required field: ${field} for type ${failureType}`)
    }
  }

  const fixContext: Record<string, unknown> = {
    error_type: failureType,
    confidence: deriveConfidence(failureRecord),
    fix_hint: buildFixHint(failureRecord),
    candidate_modules: fieldOf(failureRecord, 'candidate_modules', []),
    evidence_files: fieldOf(failureRecord, 'evidence_files', []),
  }
  for (const [key, value] of Object.entries(extraContext)) fixContext[key] = value
  if (Object.hasOwn(failureRecord, 'vp_ids')) fixContext['failed_vp'] = failureRecord['vp_ids']
  if (schema.marker !== undefined) fixContext['source'] = schema.marker

  return fixContext
}

/**
 * Run the CLI-compatible fix_context builder.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed JSON or error line, and parsed fix_context data.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  try {
    const inputPath = resolve(ctx.cwd, args.failureRecordJson)
    const parsed: unknown = JSON.parse(readFileSync(inputPath, 'utf8'))
    if (!isRecord(parsed)) throw new Error('failure_record must be a JSON object')
    const fixContext = buildFixContext(parsed)
    const output = JSON.stringify(fixContext, null, 2)
    return { exitCode: 0, output, data: fixContext }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { exitCode: 1, output: `ERROR: ${message}` }
  }
}
