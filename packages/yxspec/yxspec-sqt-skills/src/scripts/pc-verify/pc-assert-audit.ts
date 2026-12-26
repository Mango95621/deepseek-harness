/**
 * Static assertion-strength audit for smoke test cases.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/pc-verify/pc-assert-audit
 */

import { readFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { isFile, pyRound } from './pc-verify-shared.ts'

const PRESENTATION_MARKERS: readonly string[] = [
  'sim_smoke_find_label_text',
  'sim_smoke_find_label_exact',
  'sim_smoke_is_visible',
  'sim_smoke_get_speed_display',
  'sim_smoke_get_battery_display',
  'sim_smoke_indicator_on',
  'sim_smoke_icon_lit',
  'sim_smoke_icon_opa',
  'sim_smoke_top_icon',
  'lv_obj_get_style',
  'lv_label_get_text',
  'tx[',
  'frame_count',
]

const ASSERT_RE = /\bASSERT(?:_PAGE|_MENU)?\s*\(/g
const CASE_FN_RE = /^static\s+smoke_step_t\s+(\w+)\s*\([^)]*\)\s*$/gm
const CASE_TABLE_RE = /\{\s*"([^"]+)"\s*,\s*(\w+)\s*\}/g

/** Assertion-strength grade for one case. */
export type AssertGrade = 'A' | 'B' | 'D'

/** Audit result for one case function. */
export interface AuditInfo {
  /** Case function name. */
  fn: string
  /** Assertion strength grade. */
  grade: AssertGrade
  /** Number of ASSERT macro invocations. */
  assert_count: number
  /** Whether an assertion reaches a presentation-layer check. */
  has_ui_assert: boolean
}

/** Runtime case result enriched by {@link annotate}. */
export interface AuditCase {
  /** Case display name matched against the case table. */
  name: string
  /** Injected assertion grade. */
  assert_grade?: string
  /** Injected assertion count. */
  assert_count?: number
  /** Additional runtime fields. */
  [key: string]: unknown
}

/** Assertion-strength statistics returned by {@link annotate}. */
export interface AuditStats {
  /** Number of A-grade cases. */
  A: number
  /** Number of B-grade cases. */
  B: number
  /** Number of D-grade cases. */
  D: number
  /** Cases absent from the audit table. */
  unknown: number
  /** Names of zero-assertion cases. */
  no_assertion_cases: string[]
  /** Names of data-only cases. */
  data_only_cases: string[]
  /** Total graded cases. */
  graded_total?: number
  /** Percentage of strong (A-grade) cases. */
  effective_pct?: number
  /** Case source path when attached by the caller. */
  source?: string
  /** Audit failure description when scanning failed. */
  error?: string
  /** Additional fields. */
  [key: string]: unknown
}

/** Human-readable grade labels. */
export const GRADE_LABEL: Record<AssertGrade, string> = {
  A: '数据层+表现层双验',
  B: '仅数据层（UI 仅截图）',
  D: '零断言（假通过）',
}

/** Split test-case function bodies by the smoke case signature. */
function splitFunctions(src: string): Record<string, string> {
  const starts: Array<[string, number]> = []
  for (const match of src.matchAll(CASE_FN_RE)) {
    starts.push([match[1] ?? '', match.index])
  }
  const bodies: Record<string, string> = {}
  for (let index = 0; index < starts.length; index += 1) {
    const entry = starts[index]
    if (entry === undefined) continue
    const [name, position] = entry
    const next = starts[index + 1]
    const end = next === undefined ? src.length : next[1]
    bodies[name] = src.slice(position, end)
  }
  return bodies
}

/** Remove C comments and string literals before counting assertions. */
function stripCommentsAndStrings(code: string): string {
  let clean = code.replace(/\/\*[\s\S]*?\*\//g, ' ')
  clean = clean.replace(/\/\/[^\n]*/g, ' ')
  return clean.replace(/"(?:[^"\\]|\\.)*"/g, '""')
}

/** Classify one case body into grade A/B/D. */
function classify(body: string): [AssertGrade, number, boolean] {
  const clean = stripCommentsAndStrings(body)
  const matches = [...clean.matchAll(ASSERT_RE)]
  const count = matches.length
  if (count === 0) return ['D', 0, false]
  let hasUi = false
  for (const match of matches) {
    let depth = 0
    let index = match.index + match[0].length - 1
    while (index < clean.length) {
      const character = clean[index]
      if (character === '(') depth += 1
      else if (character === ')') {
        depth -= 1
        if (depth === 0) break
      }
      index += 1
    }
    const argument = clean.slice(match.index + match[0].length - 1, index + 1)
    if (PRESENTATION_MARKERS.some(marker => argument.includes(marker))) {
      hasUi = true
      break
    }
  }
  return [hasUi ? 'A' : 'B', count, hasUi]
}

/**
 * Audit a smoke-case C source file.
 * @param srcPath - Path to `sim_smoke_cases.c`, or null/undefined when absent.
 * @returns Mapping from case name to audit info.
 */
export function auditCaseSource(srcPath: string | null | undefined): Record<string, AuditInfo> {
  if (!srcPath || !isFile(srcPath)) return {}
  let src: string
  try {
    src = readFileSync(srcPath, 'utf8')
  } catch (_error) {
    return {}
  }
  const bodies = splitFunctions(src)
  const tableStart = src.indexOf('g_smoke_cases[]')
  let tableSrc = tableStart === -1 ? '' : src.slice(tableStart)
  tableSrc = tableSrc.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ')
  const out: Record<string, AuditInfo> = {}
  for (const match of tableSrc.matchAll(CASE_TABLE_RE)) {
    const name = match[1] ?? ''
    const fn = match[2] ?? ''
    const body = bodies[fn]
    if (body === undefined) continue
    const [grade, count, hasUi] = classify(body)
    out[name] = { fn, grade, assert_count: count, has_ui_assert: hasUi }
  }
  return out
}

/**
 * Locate `sim_smoke_cases.c` from an executable or project root.
 * @param exePath - Built simulation executable path.
 * @param projectRoot - Project root used as a fallback.
 * @param cwd - Working directory used to resolve relative paths.
 * @returns The case source path, or null when not found.
 */
export function findCaseSource(
  exePath: string | null | undefined,
  projectRoot: string | null | undefined,
  cwd = '.',
): string | null {
  const candidates: string[] = []
  if (exePath) {
    const absoluteExe = isAbsolute(exePath) ? exePath : resolve(cwd, exePath)
    const simDir = dirname(dirname(absoluteExe))
    candidates.push(join(simDir, 'src', 'sim_smoke_cases.c'))
  }
  if (projectRoot) candidates.push(join(projectRoot, 'sim', 'src', 'sim_smoke_cases.c'))
  for (const candidate of candidates) {
    if (isFile(candidate)) return candidate
  }
  return null
}

/**
 * Attach assertion grades to runtime case results and compute statistics.
 * @param cases - Mutable runtime case results.
 * @param audit - Audit table from {@link auditCaseSource}.
 * @returns The annotated cases and aggregate statistics.
 */
export function annotate<T extends AuditCase>(
  cases: T[],
  audit: Record<string, AuditInfo>,
): [T[], AuditStats] {
  const stats: AuditStats = {
    A: 0,
    B: 0,
    D: 0,
    unknown: 0,
    no_assertion_cases: [],
    data_only_cases: [],
  }
  for (const item of cases) {
    const info = audit[item.name]
    if (info === undefined) {
      item.assert_grade = 'unknown'
      stats.unknown += 1
      continue
    }
    item.assert_grade = info.grade
    item.assert_count = info.assert_count
    stats[info.grade] += 1
    if (info.grade === 'D') stats.no_assertion_cases.push(item.name)
    else if (info.grade === 'B') stats.data_only_cases.push(item.name)
  }
  const graded = stats.A + stats.B + stats.D
  stats.graded_total = graded
  if (graded > 0) stats.effective_pct = pyRound((100.0 * stats.A) / graded, 1)
  return [cases, stats]
}

/**
 * Format the operator-facing warning for cases with no assertions.
 * @param stats - Statistics from {@link annotate}.
 * @returns Warning text, or an empty string when no D-grade cases exist.
 */
export function formatWarning(stats: AuditStats): string {
  const noAssertion = stats.no_assertion_cases
  const countD = noAssertion.length
  if (countD === 0) return ''
  const lines: string[] = [
    `⚠ 断言强度护栏：${countD} 个用例零断言（${GRADE_LABEL.D}）——`
      + '它们对任何注入的 bug 都会返回 PASS，不构成功能正确性证据：',
  ]
  for (const name of noAssertion) lines.push(`    · ${name}`)
  lines.push(
    `  强度分布：A ${stats.A} 强 / B ${stats.B} 仅数据层 / D ${countD} 零断言`
      + `（共 ${stats.graded_total ?? 0} 已分级，强断言占 ${stats.effective_pct ?? 0}%）`,
  )
  lines.push(
    '  注：B 级只断言 cache/结构体，不验 UI——'
      + '「cache→UI」整段渲染链路坏掉时仍会 PASS。',
  )
  return lines.join('\n')
}
