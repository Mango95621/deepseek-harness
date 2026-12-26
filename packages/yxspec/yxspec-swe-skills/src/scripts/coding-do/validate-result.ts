/**
 * Validate coding-result-MOD*.md bare-YAML schema and report errors as JSON.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/coding-do/validate-result
 */

import { existsSync, readFileSync } from 'node:fs'
import { normalize, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { parseYamlSubset, pyRepr } from '../../core/plan-io.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Allowed self_check values. */
export const VALID_SELF_CHECK = new Set(['passed', 'failed', 'partial'])
const DATETIME_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/
const MODULE_ID_RE = /^MOD-?\d+$/

/** Whether a value is a plain JSON object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Strip leading markdown prose until the first YAML `key:` line. */
function stripMdIntro(text: string): string {
  const lines = text.split('\n')
  let yamlStart = 0
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = (lines[i] ?? '').trim()
    if (!trimmed) continue
    if (trimmed.startsWith('#') || trimmed.startsWith('>') || trimmed.startsWith('-')) continue
    if (/^[A-Za-z_][\w]*\s*:/.test(trimmed)) {
      yamlStart = i
      break
    }
  }
  return lines.slice(yamlStart).join('\n')
}

/** Check strict bare-YAML formatting rules and return violation descriptions.
 * @param text - parameter.
 * @returns string[].
 */
export function checkFormatStrict(text: string): string[] {
  const issues: string[] = []
  const lines = text.split(/\r\n|[\n\r]/)
  const first = lines.find(line => line.trim() !== '') ?? ''
  if (first.trim() === '---') {
    issues.push('frontmatter_delimiter: 文件以 --- 开头（应为裸 YAML，删除 frontmatter 分隔符）')
  }
  const fenceLines: number[] = []
  lines.forEach((line, index) => {
    if (line.trim().startsWith('```')) fenceLines.push(index + 1)
  })
  if (fenceLines.length > 0) {
    issues.push(`yaml_fence: 含 markdown 代码围栏（行 ${JSON.stringify(fenceLines.slice(0, 3)).replaceAll(',', ', ')}），应为裸 YAML，删除围栏`)
  }
  return issues
}

/** Parse a result file's YAML body.
 * @param path - parameter.
 * @returns { data: unknown; error?: string }.
 */
export function parseResult(path: string): { data: unknown; error?: string } {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    return { data: null, error: error instanceof Error ? error.message : String(error) }
  }
  try {
    return { data: parseYamlSubset(stripMdIntro(text)) }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { data: null, error: `YAML parse error: ${message}` }
  }
}


/** Validate parsed result data against the schema.
 * @param data - parameter.
 * @returns string[].
 */
export function validate(data: unknown): string[] {
  const errors: string[] = []
  if (!isRecord(data)) {
    errors.push('top-level not a YAML mapping')
    return errors
  }

  for (const field of ['module_id', 'module_name', 'self_check', 'coding_done_at', 'source_files']) {
    if (!Object.hasOwn(data, field)) errors.push(`missing required field: ${field}`)
  }

  const mid = data.module_id
  if (typeof mid === 'string' && !MODULE_ID_RE.test(mid)) {
    errors.push(`module_id format invalid: ${pyRepr(mid)} (expected MOD-?\\d+)`)
  }

  const sc = data.self_check
  if (sc !== null && sc !== undefined && !(typeof sc === 'string' && VALID_SELF_CHECK.has(sc))) {
    errors.push(`self_check invalid: ${pyRepr(sc)} (expected one of ${JSON.stringify([...VALID_SELF_CHECK].sort())})`)
  }

  const cda = data.coding_done_at
  if (typeof cda === 'string' && cda !== '-') {
    if (!DATETIME_RE.test(cda)) {
      errors.push(`coding_done_at format invalid: ${pyRepr(cda)} (expected YYYY-MM-DD HH:MM:SS or "-")`)
    }
  }

  const sf = data.source_files
  if (sf !== null && sf !== undefined) {
    if (!Array.isArray(sf) || sf.length === 0) {
      errors.push('source_files: expected non-empty list')
    } else if (!sf.every(item => typeof item === 'string' && item.trim() !== '')) {
      errors.push('source_files: each item must be non-empty string')
    }
  }

  if (sc === 'partial') {
    if (!Object.hasOwn(data, 'completed_tasks')) {
      errors.push('self_check=partial, missing required field: completed_tasks')
    } else {
      const ct = data.completed_tasks
      if (!Array.isArray(ct) || !ct.every(item => typeof item === 'string')) {
        errors.push('completed_tasks: expected list of strings')
      }
    }
    if (!Object.hasOwn(data, 'next_task')) {
      errors.push('self_check=partial, missing required field: next_task')
    } else {
      const nt = data.next_task
      if (typeof nt !== 'string' || nt.trim() === '') {
        errors.push('next_task: expected non-empty string')
      }
    }
  }

  const hasReadDocs = Object.hasOwn(data, 'read_protocol_docs')
  const hasCoverage = Object.hasOwn(data, 'protocol_topic_coverage')
  if (hasReadDocs || hasCoverage) {
    if (!hasReadDocs) {
      errors.push('protocol-harden mode: missing read_protocol_docs (must accompany protocol_topic_coverage)')
    } else {
      const rpd = data.read_protocol_docs
      if (!Array.isArray(rpd)) {
        errors.push('read_protocol_docs: expected list of string paths')
      } else if (sc !== 'failed' && rpd.length === 0) {
        errors.push('read_protocol_docs: empty list under protocol-harden mode with self_check != failed')
      }
    }
    if (!hasCoverage) {
      errors.push('protocol-harden mode: missing protocol_topic_coverage (must accompany read_protocol_docs)')
    } else {
      const cov = data.protocol_topic_coverage
      if (!isRecord(cov)) {
        errors.push('protocol_topic_coverage: expected mapping')
      } else {
        for (const key of ['expected', 'found', 'rate']) {
          if (!Object.hasOwn(cov, key)) errors.push(`protocol_topic_coverage.${key}: required field missing`)
        }
        if (Object.hasOwn(cov, 'expected') && !Array.isArray(cov.expected)) {
          errors.push('protocol_topic_coverage.expected: expected list')
        }
        if (Object.hasOwn(cov, 'found') && !Array.isArray(cov.found)) {
          errors.push('protocol_topic_coverage.found: expected list')
        }
        if (Object.hasOwn(cov, 'rate') && typeof cov.rate !== 'string') {
          errors.push('protocol_topic_coverage.rate: expected string (e.g. "50%")')
        }
      }
    }
  }

  if (Object.hasOwn(data, 'fix_summary')) {
    const fs = data.fix_summary
    if (!Array.isArray(fs)) {
      errors.push('fix_summary: expected list (empty list allowed for non-fix mode)')
    } else if (fs.length > 0 && !fs.every(item => typeof item === 'string')) {
      errors.push('fix_summary: each item must be string')
    }
  }

  if (Object.hasOwn(data, 'failed_at_task')) {
    const fat = data.failed_at_task
    if (typeof fat !== 'string') {
      errors.push('failed_at_task: expected string')
    } else if (sc === 'passed' && fat.trim() !== '') {
      errors.push(`failed_at_task is set (${pyRepr(fat)}) but self_check=passed; must be empty string when no failure occurred`)
    }
  }

  return errors
}

/** Model-facing description of the coding-result validator. */
export const description = 'Validate a coding-result-MOD*.md bare-YAML schema file and print '
  + '{valid, errors, file_path} JSON; exits 2 on missing/unparseable files and 1 on schema errors.'

/** Operation parameters mirroring the original `validate_result.py` CLI arguments. */
export const parameters = {
  resultFile: {
    type: 'string',
    required: true,
    description: 'Path to the coding-result-MOD*.md file.',
  },
  strict: {
    type: 'boolean',
    description: 'Reject markdown code fences and --- frontmatter delimiters.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the result validator through the skill tool contract.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed JSON, and validation payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const path = resolve(ctx.cwd, args.resultFile)
  const displayPath = normalize(args.resultFile)
  if (!existsSync(path)) {
    const payload = {
      valid: false,
      errors: [`file not found: ${args.resultFile}`],
      file_path: displayPath,
    }
    return {
      exitCode: 2,
      output: `${JSON.stringify(payload)}\n${JSON.stringify({ errors: payload.errors })}`,
      data: payload,
    }
  }

  const text = readFileSync(path, 'utf8')
  const formatErrors = args.strict === true ? checkFormatStrict(text) : []
  const { data, error } = parseResult(path)
  if (error !== undefined) {
    const payload = { valid: false, errors: [error, ...formatErrors], file_path: displayPath }
    return {
      exitCode: 2,
      output: `${JSON.stringify(payload)}\n${JSON.stringify({ errors: payload.errors })}`,
      data: payload,
    }
  }

  const errors = [...validate(data), ...formatErrors]
  const payload = { valid: errors.length === 0, errors, file_path: displayPath }
  const output = errors.length > 0
    ? `${JSON.stringify(payload)}\n${JSON.stringify({ errors })}`
    : JSON.stringify(payload)
  return { exitCode: errors.length === 0 ? 0 : 1, output, data: payload }
}
