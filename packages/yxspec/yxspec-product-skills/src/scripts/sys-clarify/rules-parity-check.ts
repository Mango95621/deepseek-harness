/**
 * Check cross-source parity between the SYS CLQ rules YAML and the worker prompt's built-in
 * fallback tables across phase filters, labels, priority defaults, and frontmatter keys.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/sys-clarify/rules-parity-check
 */

import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import {
  displayPath,
  pyJsonDumps,
  pyRepr,
  pyStr,
  resolvePath,
  sortedStrings,
  stripChars,
} from '../clarify/yxspec-common.ts'
import { isYamlRecord, parseYamlDocument } from '../clarify/yaml-lite.ts'
import type { YamlRecord, YamlValue } from '../clarify/yaml-lite.ts'

/** Model-facing description of the parity check. */
export const description = 'Check cross-source parity between sys-clarify-rules.yaml and the '
  + 'worker prompt built-in tables, reporting drift without modifying files.'

/** Operation parameters mirroring the original `rules-parity-check.py` CLI flags. */
export const parameters = {
  rules: {
    type: 'string',
    description: 'YAML rules path (default: skill/workspace sys-clarify-rules.yaml).',
  },
  prompt: {
    type: 'string',
    description: 'Worker prompt path (default: skill/workspace sys-clarify-worker.md).',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

const RULES_REL = 'rules/sys-clarify-rules.yaml'
const PROMPT_REL = 'prompts/sys-clarify-worker.md'

/** Return the first existing workspace default path, or its primary candidate. */
function defaultPath(cwd: string, kind: 'rules' | 'prompt'): string {
  const rel = kind === 'rules' ? RULES_REL : PROMPT_REL
  const skillDir = kind === 'rules' ? 'rules' : 'prompts'
  const fileName = kind === 'rules' ? 'sys-clarify-rules.yaml' : 'sys-clarify-worker.md'
  const candidates = [
    resolve(cwd, 'project/traceability/mounts', skillDir, fileName),
    resolve(cwd, 'yxspec-skills/yxspec/yxspec-sys-clarify', rel),
    resolve(cwd, 'yxspec-sys-clarify', rel),
    resolve(cwd, rel),
    fileURLToPath(new URL(`../../../../../../yxspec-skills/yxspec/yxspec-sys-clarify/${rel}`, import.meta.url)),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return candidates[0] ?? resolve(cwd, rel)
}

/** Strip bold markers, backticks, and whitespace for literal comparison. */
function norm(value: unknown): string {
  return pyStr(value).replace(/[*`\s]/g, '')
}

/** Strip outer square brackets from a normalized label. */
function stripLabel(cell: unknown): string {
  return stripChars(norm(cell), '[]')
}

/** Extract Markdown table rows with the expected column count. */
function mdRows(text: string, columns: number): string[][] {
  const out: string[][] = []
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('|') || /^\|[\s:|-]+\|$/.test(trimmed)) continue
    const cells = stripChars(trimmed, '|').split('|').map(cell => cell.trim())
    if (cells.length === columns) out.push(cells)
  }
  return out
}

/** Extract the substring from `start` up to `end`. */
function section(text: string, start: string, end: string): string {
  const index = text.indexOf(start)
  if (index < 0) return ''
  const endIndex = text.indexOf(end, index + start.length)
  return endIndex < 0 ? text.slice(index) : text.slice(index, endIndex)
}

/** Sorted symmetric difference of two string sets. */
function symmetricDiff(left: Set<string>, right: Set<string>): string[] {
  const out: string[] = []
  for (const value of left) if (!right.has(value)) out.push(value)
  for (const value of right) if (!left.has(value)) out.push(value)
  return sortedStrings(out)
}

/** Read a list of records from a nested YAML section. */
function yamlRecords(parent: YamlRecord | undefined, key: string): YamlRecord[] {
  if (parent === undefined) return []
  const value = parent[key]
  if (!Array.isArray(value)) return []
  return value.filter((item): item is YamlRecord => isYamlRecord(item))
}

/** Parse the rules YAML into the four compared collections. */
function parseRulesYaml(text: string): {
  include: string[]
  exclude: string[]
  phaseLabels: Map<string, string>
  priorityLabels: Map<string, string>
} | null {
  let parsed: YamlValue
  try {
    parsed = parseYamlDocument(text)
  } catch (_error) {
    return null
  }
  if (!isYamlRecord(parsed)) return null
  const boundary = parsed['phase_boundary_filter']
  const boundaryRecord = isYamlRecord(boundary) ? boundary : undefined
  const include = yamlRecords(boundaryRecord, 'include').map(entry => norm(entry['blank_type']))
  const exclude = yamlRecords(boundaryRecord, 'exclude').map(entry => norm(entry['blank_type']))
  const labelSection = parsed['phase_label_assignment']
  const labelRecord = isYamlRecord(labelSection) ? labelSection : undefined
  const phaseLabels = new Map<string, string>()
  for (const rule of yamlRecords(labelRecord, 'rules')) {
    phaseLabels.set(norm(rule['sub_type']), stripLabel(rule['phase_label']))
  }
  const prioritySection = parsed['priority_sorting']
  const priorityRecord = isYamlRecord(prioritySection) ? prioritySection : undefined
  const priorityLabels = new Map<string, string>()
  for (const rule of yamlRecords(priorityRecord, 'rules')) {
    priorityLabels.set(norm(rule['clq_type']), stripLabel(rule['default_label']))
  }
  return { include, exclude, phaseLabels, priorityLabels }
}

/**
 * Check rules/prompt parity and report issues without modifying files.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const defaultRulesPath = defaultPath(ctx.cwd, 'rules')
  const defaultPromptPath = defaultPath(ctx.cwd, 'prompt')
  const rulesSource = args.rules && args.rules.length > 0
    ? { display: displayPath(args.rules), abs: resolvePath(ctx.cwd, args.rules) }
    : { display: displayPath(defaultRulesPath), abs: defaultRulesPath }
  const promptSource = args.prompt && args.prompt.length > 0
    ? { display: displayPath(args.prompt), abs: resolvePath(ctx.cwd, args.prompt) }
    : { display: displayPath(defaultPromptPath), abs: defaultPromptPath }

  for (const source of [rulesSource, promptSource]) {
    if (!existsSync(source.abs)) {
      const payload = { ok: false, error: `missing: ${source.display}` }
      return {
        exitCode: 2,
        output: pyJsonDumps(payload, { ensureAscii: false }),
        data: payload,
      }
    }
  }

  const rulesText = readFileSync(rulesSource.abs, 'utf8')
  const promptText = readFileSync(promptSource.abs, 'utf8')
  const parsedRules = parseRulesYaml(rulesText)
  if (parsedRules === null) {
    const payload = { ok: false, error: 'rules_unparsable' }
    return {
      exitCode: 2,
      output: pyJsonDumps(payload, { ensureAscii: false }),
      data: payload,
    }
  }
  const { include: yInclude, exclude: yExclude, phaseLabels: y2, priorityLabels: y3 } = parsedRules

  const sec1a = section(promptText, '### Step 1a', '### Step 1b')
  const sec1b = section(promptText, '### Step 1b', '### Step 2')
  const sec4 = section(promptText, '### Step 4:', '### Step 4a')
  const sectionFm = section(promptText, '### 输出结构', '## CLQ 条目格式强制规范')

  const promptInclude = new Set<string>()
  const promptExclude = new Set<string>()
  for (const cells of mdRows(sec1a, 3).slice(1)) {
    const label = norm(cells[0])
    if ((cells[1] ?? '').startsWith('✅')) promptInclude.add(label)
    else promptExclude.add(label)
  }
  const promptPhaseLabels = new Map<string, string>()
  for (const cells of mdRows(sec1b, 3).slice(1)) {
    promptPhaseLabels.set(norm(cells[0]), stripLabel(cells[1] ?? ''))
  }
  const promptPriorityLabels = new Map<string, string>()
  for (const cells of mdRows(sec4, 3).slice(1)) {
    if (norm(cells[0]).startsWith('所有')) continue
    promptPriorityLabels.set(norm(cells[0]), stripLabel(cells[1] ?? ''))
  }

  const issues: string[] = []
  const needsDecision: string[] = []

  for (const type of yInclude) {
    if (!y2.has(type)) {
      const near = [...y2.keys()].filter(other => type.includes(other) || other.includes(type))
      issues.push(
        `A §1include 的 ${pyRepr(type)} 在 §2 无逐字同名 sub_type`
        + (near.length > 0 ? `（形近：${pyRepr(near)}）` : '（§2 完全无对应）'),
      )
    }
  }
  const known = new Set([...yInclude, ...yExclude])
  for (const type of y2.keys()) {
    if (!known.has(type)) {
      needsDecision.push(
        `§2 的 ${pyRepr(type)}（${y2.get(type) ?? ''}）不在 §1 门控集合内 —— 该视图的条目由何处产生？`,
      )
    }
  }
  for (const type of yInclude) {
    if (!y3.has(type)) {
      const near = [...y3.keys()].filter(other => type.includes(other) || other.includes(type))
      issues.push(
        `C §1include 的 ${pyRepr(type)} 在 §3 无逐字同名 clq_type`
        + (near.length > 0 ? `（形近：${pyRepr(near)}）` : '（§3 完全无对应）'),
      )
    }
  }
  for (const type of symmetricDiff(new Set(yInclude), promptInclude)) {
    issues.push(`D §1include 与 prompt Step1a ✅ 不一致：${pyRepr(type)}`)
  }
  for (const type of symmetricDiff(new Set(yExclude), promptExclude)) {
    issues.push(`D §1exclude 与 prompt Step1a ❌ 不一致：${pyRepr(type)}`)
  }
  for (const type of symmetricDiff(new Set(y2.keys()), new Set(promptPhaseLabels.keys()))) {
    issues.push(`E §2 与 prompt Step1b 键不一致：${pyRepr(type)}`)
  }
  const commonPhase = sortedStrings([...y2.keys()].filter(type => promptPhaseLabels.has(type)))
  for (const type of commonPhase) {
    const yamlValue = y2.get(type) ?? ''
    const promptValue = promptPhaseLabels.get(type) ?? ''
    if (yamlValue !== promptValue) {
      issues.push(
        `E §2 与 prompt Step1b 标签不一致：${pyRepr(type)} yaml=${yamlValue} prompt=${promptValue}`,
      )
    }
  }
  for (const type of symmetricDiff(new Set(y3.keys()), new Set(promptPriorityLabels.keys()))) {
    issues.push(`F §3 与 prompt Step4 键不一致：${pyRepr(type)}`)
  }
  const commonPriority = sortedStrings([...y3.keys()].filter(type => promptPriorityLabels.has(type)))
  for (const type of commonPriority) {
    const yamlValue = y3.get(type) ?? ''
    const promptValue = promptPriorityLabels.get(type) ?? ''
    if (yamlValue !== promptValue) {
      issues.push(
        `F §3 与 prompt Step4 标签不一致：${pyRepr(type)} yaml=${yamlValue} prompt=${promptValue}`,
      )
    }
  }
  const fmKeys: string[] = []
  for (const line of sectionFm.split(/\r?\n/)) {
    const match = /^(\s*)([a-z_]+):/.exec(line)
    if (match !== null) fmKeys.push(match[2] ?? '')
  }
  const duplicateKeys = sortedStrings(
    new Set(fmKeys.filter(key => fmKeys.filter(other => other === key).length > 1)),
  )
  for (const key of duplicateKeys) {
    const count = fmKeys.filter(other => other === key).length
    issues.push(`G frontmatter 重复键：${pyRepr(key)} 出现 ${count} 次（脚本只读顶层那个）`)
  }
  const commonLabels = sortedStrings([...y2.keys()].filter(type => y3.has(type)))
  for (const type of commonLabels) {
    const phaseLabel = y2.get(type) ?? ''
    const priorityLabel = y3.get(type) ?? ''
    if (phaseLabel !== priorityLabel) {
      issues.push(`H §2 与 §3 标签矛盾：${pyRepr(type)} §2=${phaseLabel} §3=${priorityLabel}`)
    }
  }

  const ok = issues.length === 0
  const payload = {
    ok,
    counts: {
      A_include: yInclude.length,
      A_exclude: yExclude.length,
      B_section2: y2.size,
      C_section3: y3.size,
    },
    issues,
    needs_decision: needsDecision,
  }
  return {
    exitCode: ok ? 0 : 3,
    output: pyJsonDumps(payload, { ensureAscii: false, indent: 2 }),
    data: payload,
  }
}
