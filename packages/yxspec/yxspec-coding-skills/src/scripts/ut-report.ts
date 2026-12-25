/**
 * Generate per-module SWE.4 unit test reports and the aggregated TS-UT summary spec.
 * @module @deepseek-ai/dsh-yxspec-coding-skills/src/scripts/ut-report
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  errorMessage,
  globMatches,
  isRecord,
  pyRepr,
  pyTruthy,
  splitLines,
} from './scope-scan.ts'
import type { JsonRecord } from './scope-scan.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** Parsed lcov module.info coverage totals. */
export interface LcovData {
  /** `[total, hit]` line counts. */
  lines: [number, number]
  /** `[total, hit]` function counts. */
  functions: [number, number]
  /** `[total, hit]` branch counts. */
  branches: [number, number]
  /** Function names whose execution count was zero. */
  uncovered_functions: string[]
}

/** Missing required result data, mapped to exit code 2. */
class MissingDataError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'MissingDataError'
  }
}

const TEMPLATE_REL = 'project/traceability/mounts/templates/ts-ut.md.tpl'
const USAGE = 'usage: ut_report.py [-h] (--module MOD-{NNN} | --summary) [--build-dir BUILD_DIR] [--spec-id BASE]'

/** Model-facing description of the unit test report generator. */
export const description = 'Generate one module SWE.4 report from mod-{nnn}-result.json and lcov '
  + 'data, or aggregate all module results into the TS-UT summary specification.'

/** Operation parameters mirroring the original `ut_report.py` CLI flags. */
export const parameters = {
  module: {
    type: 'string',
    description: 'Module id (MOD-{NNN}); generate project/tests/reports/sw-ut-mod-{nnn}.md.',
  },
  summary: {
    type: 'boolean',
    description: 'Generate the TS-UT summary specification (mutually exclusive with module).',
  },
  buildDir: {
    type: 'string',
    description: 'Accepted for CLI parity; data comes from result JSON and lcov module.info.',
  },
  specId: {
    type: 'string',
    description: 'Summary specification base id without .md; required with summary.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Python-style `{}` formatting for report values. */
function fmt(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (typeof value === 'symbol') return value.toString()
  return pyRepr(value)
}

/** Return a field's value, or the fallback only when the key is absent. */
function getDefault(record: JsonRecord, key: string, fallback: unknown): unknown {
  return Object.hasOwn(record, key) ? record[key] : fallback
}

/** Python `int()` over JSON scalar values. */
function pyInt(value: unknown): number {
  if (typeof value === 'number') return Math.trunc(value)
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (/^[+-]?\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10)
    throw new Error(`invalid literal for int() with base 10: ${pyRepr(value)}`)
  }
  throw new Error(`int() argument must be a string or number, not ${pyRepr(value)}`)
}

/** Python `int(value or fallback)`. */
function intOr(value: unknown, fallback: number): number {
  return pyInt(pyTruthy(value) ? value : fallback)
}

/** Pad a number to two digits. */
function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

/** Format a local date using the Python strftime tokens used by this script. */
function formatDate(date: Date, pattern: string): string {
  return pattern.replace(/%([YmdHMS])/g, (match: string, token: string) => {
    if (token === 'Y') return String(date.getFullYear()).padStart(4, '0')
    if (token === 'm') return pad2(date.getMonth() + 1)
    if (token === 'd') return pad2(date.getDate())
    if (token === 'H') return pad2(date.getHours())
    if (token === 'M') return pad2(date.getMinutes())
    if (token === 'S') return pad2(date.getSeconds())
    return match
  })
}

/** Local timestamp formatted with Python strftime tokens. */
function nowStr(pattern: string): string {
  return formatDate(new Date(), pattern)
}

/**
 * Derive the module number from a module id's trailing digits.
 * @param moduleId - module id such as MOD-020.
 * @returns the trailing digit run.
 */
export function moduleNumber(moduleId: unknown): string {
  const text = typeof moduleId === 'string' ? moduleId : ''
  const match = /(\d+)$/.exec(text)
  if (match === null) throw new Error(`cannot derive module number from module_id ${pyRepr(moduleId)}`)
  return match[1] ?? ''
}

/**
 * Parse an lcov module.info file into totals and uncovered function names.
 * @param path - module.info path.
 * @returns parsed coverage data, or null when the file does not exist.
 */
export function parseLcov(path: string): LcovData | null {
  if (!existsSync(path)) return null
  const out: LcovData = { lines: [0, 0], functions: [0, 0], branches: [0, 0], uncovered_functions: [] }
  let text = readFileSync(path, 'utf8')
  if (text.startsWith('\uFEFF')) text = text.slice(1)
  for (const line of splitLines(text)) {
    const trimmed = line.trim()
    if (trimmed.startsWith('LF:')) out.lines[0] += pyInt(trimmed.slice(3))
    else if (trimmed.startsWith('LH:')) out.lines[1] += pyInt(trimmed.slice(3))
    else if (trimmed.startsWith('FNF:')) out.functions[0] += pyInt(trimmed.slice(4))
    else if (trimmed.startsWith('FNH:')) out.functions[1] += pyInt(trimmed.slice(4))
    else if (trimmed.startsWith('BRF:')) out.branches[0] += pyInt(trimmed.slice(4))
    else if (trimmed.startsWith('BRH:')) out.branches[1] += pyInt(trimmed.slice(4))
    else if (trimmed.startsWith('FNDA:')) {
      const rest = trimmed.slice(5)
      const comma = rest.indexOf(',')
      if (comma < 0) throw new Error(`invalid FNDA line: ${pyRepr(trimmed)}`)
      if (rest.slice(0, comma) === '0') out.uncovered_functions.push(rest.slice(comma + 1))
    }
  }
  return out
}

/** Percentage rounded to two decimals, or null when the total is zero. */
function pct(hit: number, total: number): number | null {
  return total !== 0 ? Number(((100 * hit) / total).toFixed(2)) : null
}

/** Format a percentage like Python's rounded float, or `-` when absent. */
function fmtPct(value: number | null): string {
  if (value === null) return '-'
  return Number.isInteger(value) ? `${value}.0` : String(value)
}

/** Read a JSON object file with UTF-8 BOM stripping. */
function readJsonObject(path: string): JsonRecord {
  let text = readFileSync(path, 'utf8')
  if (text.startsWith('\uFEFF')) text = text.slice(1)
  const parsed: unknown = JSON.parse(text)
  if (!isRecord(parsed)) throw new Error(`json root is not an object: ${path}`)
  return parsed
}

/** Load one module's result JSON, raising MissingDataError when absent. */
function loadResult(coverage: string, moduleId: unknown): JsonRecord {
  const path = join(coverage, `mod-${moduleNumber(moduleId)}-result.json`)
  if (!existsSync(path)) {
    throw new MissingDataError(path)
  }
  return readJsonObject(path)
}

/**
 * Render one module's Markdown report.
 * @param record - parsed mod-{nnn}-result.json.
 * @param cov - parsed lcov data, or null when coverage is skipped or absent.
 * @param covPath - declared module_info_path value used in the missing-data note.
 * @returns the Markdown report text.
 */
export function renderMdReport(record: JsonRecord, cov: LcovData | null, covPath: unknown): string {
  const mnum = moduleNumber(record.module_id)
  const moduleId = fmt(record.module_id)
  const moduleName = fmt(record.module_name)
  const scope = fmt(getDefault(record, 'effective_test_scope', 'unknown'))
  const lines: string[] = []
  const add = (line: string): void => { lines.push(line) }
  add(`# sw-ut-mod-${mnum}.md — ${moduleName} 模块单元测试报告 (SWE.4)`)
  add('')
  add('| 项目 | 值 |')
  add('|------|-----|')
  add(`| 模块 | ${moduleId} (${moduleName}) |`)
  add(`| 测试范围 | ${scope} |`)
  add(`| 模块状态 | ${fmt(getDefault(record, 'status', '-'))} |`)
  add(`| worker self_check | ${fmt(getDefault(record, 'self_check', '-'))} |`)
  add(`| 用例数 | ${fmt(getDefault(record, 'test_count', '-'))}（通过 ${fmt(getDefault(record, 'tests_passed', '-'))} / 失败 ${fmt(getDefault(record, 'tests_failed', '-'))}） |`)
  add(`| coverage gate | ${fmt(getDefault(record, 'coverage_gate', '-'))} |`)
  if (pyTruthy(getDefault(record, 'coverage_skipped_reason', undefined))) {
    add(`| coverage 跳过原因 | ${fmt(record.coverage_skipped_reason)} |`)
  }
  if (pyTruthy(getDefault(record, 'fallback_to_full_reason', undefined))) {
    add(`| fallback_to_full | ${fmt(record.fallback_to_full_reason)} |`)
  }
  add('')
  add('## 覆盖率汇总')
  add('')
  if (cov === null) {
    add(`> 覆盖率数据缺失（${pyTruthy(covPath) ? fmt(covPath) : 'module.info'} 不存在或 --skip-coverage）。`)
  } else {
    add('| 维度 | 命中 | 总量 | 覆盖率 | 门槛 | 达标 |')
    add('|------|------|------|--------|------|------|')
    const lt = intOr(getDefault(record, 'line_threshold', 80), 80)
    const bt = intOr(getDefault(record, 'branch_threshold', 70), 70)
    const [ltotal, lhit] = cov.lines
    const [ftotal, fhit] = cov.functions
    const [btotal, bhit] = cov.branches
    const lp = pct(lhit, ltotal)
    const fp = pct(fhit, ftotal)
    const bp = pct(bhit, btotal)
    const lineOk = lp !== null && lp >= lt ? '✅' : '❌/N/A'
    add(`| 行 | ${lhit} | ${ltotal} | ${fmtPct(lp)}% | >= ${lt}% | ${lineOk} |`)
    const funcOk = ftotal === 0 || fhit === ftotal ? '✅' : '⚠'
    add(`| 函数 | ${fhit} | ${ftotal} | ${fmtPct(fp)}% | 信息项 | ${funcOk} |`)
    const branchOk = bp !== null && btotal > 0 && bp >= bt ? '✅' : btotal === 0 ? 'N/A' : '❌'
    add(`| 分支 | ${bhit} | ${btotal} | ${fmtPct(bp)}% | >= ${bt}% | ${branchOk} |`)
    if (cov.uncovered_functions.length > 0) {
      add('')
      add(`未覆盖函数（N/A/waiver 需在 gap/unreachable 中说明）：${cov.uncovered_functions.join('、')}`)
    }
  }
  add('')
  add('## 数据文件')
  add('')
  add('| 文件 | 路径 |')
  add('|------|------|')
  if (pyTruthy(getDefault(record, 'module_info_path', undefined))) {
    add(`| 模块覆盖率 | \`${fmt(record.module_info_path)}\` |`)
  }
  if (pyTruthy(getDefault(record, 'trace_yml_path', undefined))) {
    add(`| 追溯映射 | \`${fmt(record.trace_yml_path)}\` |`)
  }
  if (pyTruthy(getDefault(record, 'has_gap_report', undefined))) {
    add(`| 覆盖率缺口矩阵 | \`project/tests/reports/coverage/${moduleName}-gap.md\` |`)
  }
  if (pyTruthy(getDefault(record, 'has_unreachable_report', undefined))) {
    add(`| 不可达分支分析 | \`project/tests/reports/coverage/${moduleName}-unreachable-analysis.md\` |`)
  }
  add('')
  add('## 追溯与说明')
  add('')
  add(`- 每条非 N/A 用例追溯见 \`${fmt(getDefault(record, 'trace_yml_path', 'trace.yml'))}\`；per-case 执行结果以 ctest 输出为准。`)
  add('- 本报告由随 cell `scripts/ut_report.py` 确定性生成（UV-3），覆盖数据源为 lcov module.info。')
  return `${lines.join('\n')}\n`
}

/** Build template metadata from project/config/yxspec.json. */
function tplMeta(ws: string, outputLines: string[]): Record<string, string> {
  const meta: Record<string, string> = {
    '{{PROJECT_NAME}}': '待确认',
    '{{VERSION}}': '待确认',
    '{{AUTHOR}}': '待确认',
    '{{PARENT_ID}}': 'N/A（SW-DDD 已废弃；追溯以 SW-ARCH/SW-IF/SW-SRS 为准）',
  }
  const configPath = join(ws, 'project', 'config', 'yxspec.json')
  if (!existsSync(configPath)) return meta
  let parsed: unknown
  try {
    let text = readFileSync(configPath, 'utf8')
    if (text.startsWith('\uFEFF')) text = text.slice(1)
    parsed = JSON.parse(text)
  } catch (error) {
    outputLines.push(`[ut_report] config read warning: ${errorMessage(error)}`)
    return meta
  }
  if (!isRecord(parsed)) throw new Error('config root is not a JSON object')
  const specValue = pyTruthy(parsed.spec_id) ? fmt(parsed.spec_id) : ''
  if (specValue.length > 0) meta['{{VERSION}}'] = specValue
  const nameSource = pyTruthy(parsed.product_name) ? parsed.product_name : parsed.project_name
  const name = pyTruthy(nameSource) ? fmt(nameSource) : ''
  if (name.length > 0) meta['{{PROJECT_NAME}}'] = name
  return meta
}

/** Load all mod-*-result.json files in sorted order. */
function allResults(coverage: string): JsonRecord[] {
  const files = globMatches(join(coverage, 'mod-*-result.json'), false, coverage)
  return files.map(file => readJsonObject(file))
}

/** Aggregate per-module rows for template sections 5.2, 5.4, and 7. */
function summaryCells(results: readonly JsonRecord[], covMap: ReadonlyMap<string, LcovData>): [string[], string[], string[]] {
  const rows52: string[] = []
  const rows54: string[] = []
  const rows7: string[] = []
  for (const record of results) {
    const moduleName = fmt(record.module_name)
    const moduleId = fmt(record.module_id)
    const mnum = moduleNumber(record.module_id)
    const cov = covMap.get(mnum) ?? covMap.get(moduleName)
    const infoRaw = getDefault(record, 'module_info_path', undefined)
    const infoRel = pyTruthy(infoRaw) ? fmt(infoRaw) : `project/tests/reports/coverage/${moduleName}.module.info`
    const lt = intOr(getDefault(record, 'line_threshold', 80), 80)
    const bt = intOr(getDefault(record, 'branch_threshold', 70), 70)
    if (cov !== undefined) {
      const [ltotal, lhit] = cov.lines
      const [ftotal, fhit] = cov.functions
      const [btotal, bhit] = cov.branches
      const lp = pct(lhit, ltotal)
      const fp = pct(fhit, ftotal)
      const bp = pct(bhit, btotal)
      const ok = lp !== null && lp >= lt && (btotal === 0 || (bp !== null && bp >= bt)) ? '✅' : '❌'
      rows52.push(`| ${moduleId} | ${moduleName} | >= ${lt}% | ${fmtPct(lp)}% | >= ${bt}% | ${fmtPct(bp)}% | ${fmtPct(fp)}% | \`${infoRel}\` | ${ok} |`)
      const failedRaw = getDefault(record, 'tests_failed', 0)
      const passed = failedRaw === 0 || failedRaw === false
      const infoCell = pyTruthy(infoRaw) ? fmt(infoRaw) : '-'
      rows54.push(`| ${moduleId} | test_${moduleName} | ${passed ? 'passed' : 'failed'} | \`${infoCell}\` | \`${infoRel}\` | lines ${fmtPct(lp)}% / funcs ${fmtPct(fp)}% / branches ${fmtPct(bp)}% |`)
    } else {
      rows52.push(`| ${moduleId} | ${moduleName} | >= ${lt}% | 待确认 | >= ${bt}% | 待确认 | 待确认 | \`${infoRel}\` | ⏳ |`)
      rows54.push(`| ${moduleId} | test_${moduleName} | 待确认 | - | - | coverage 数据缺失（--skip-coverage） |`)
    }
    rows7.push(`| ${moduleId} | ${moduleId}-UT-${moduleName} 全部用例 | 单元测试 | ✅已覆盖 |`)
  }
  return [rows52, rows54, rows7]
}

/**
 * Inject aggregated rows into the first table body under a section marker.
 * @param tpl - template text.
 * @param rows - table rows to insert.
 * @param sectionMarker - line-start section marker such as `## 4.`.
 * @param outputLines - sink for anchor warnings.
 * @returns the updated template text.
 */
export function injectRows(
  tpl: string,
  rows: readonly string[],
  sectionMarker: string,
  outputLines: string[] = [],
): string {
  const lines = splitLines(tpl)
  const out: string[] = []
  let state = 0
  let inserted = false
  const marker = sectionMarker.trimEnd()
  for (const line of lines) {
    if (!inserted && state === 0 && line.startsWith(marker)) {
      state = 1
      out.push(line)
      continue
    }
    if (state === 1) {
      if (/^\s*\|[\s:\-|]+\|\s*$/.test(line)) state = 2
      out.push(line)
      continue
    }
    if (state === 2) {
      if (line.trim().length === 0 || !line.trimStart().startsWith('|')) {
        out.push(...rows)
        inserted = true
        state = 0
        out.push(line)
        continue
      }
      continue
    }
    out.push(line)
  }
  if (state === 2 && !inserted) {
    out.push(...rows)
    inserted = true
  }
  if (!inserted) {
    outputLines.push(`[ut_report] warning: section ${pyRepr(sectionMarker)} table anchor not matched; rows appended at end`)
    out.push(...rows)
  }
  return `${out.join('\n')}\n`
}

/** Generate one module report and return the exit code. */
function cmdModule(moduleId: string, ws: string, reports: string, coverage: string, outputLines: string[]): number {
  const record = loadResult(coverage, moduleId)
  const mnum = moduleNumber(record.module_id)
  const infoRaw = getDefault(record, 'module_info_path', undefined)
  const infoPath = pyTruthy(infoRaw)
    ? resolve(ws, typeof infoRaw === 'string' ? infoRaw : fmt(infoRaw))
    : join(coverage, `${fmt(record.module_name)}.module.info`)
  const cov = record.coverage_gate !== 'skipped' ? parseLcov(infoPath) : null
  const text = renderMdReport(record, cov, infoRaw)
  const out = join(reports, `sw-ut-mod-${mnum}.md`)
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, text, 'utf8')
  outputLines.push(`module report written: ${out}`)
  return 0
}

/** Generate the TS-UT summary specification and return the exit code. */
function cmdSummary(specId: string, ws: string, coverage: string, specs: string, outputLines: string[]): number {
  const results = allResults(coverage)
  if (results.length === 0) {
    outputLines.push(`[ut_report] no mod-*-result.json under ${coverage} — run the build-coverage-gate step first`)
    return 2
  }
  const covMap = new Map<string, LcovData>()
  for (const record of results) {
    const moduleName = fmt(record.module_name)
    const infoRaw = getDefault(record, 'module_info_path', undefined)
    const infoPath = pyTruthy(infoRaw)
      ? resolve(ws, fmt(infoRaw))
      : join(coverage, `${moduleName}.module.info`)
    const parsed = parseLcov(infoPath)
    if (parsed !== null) {
      covMap.set(moduleName, parsed)
      covMap.set(moduleNumber(record.module_id), parsed)
    }
  }
  const templatePath = resolve(ws, TEMPLATE_REL)
  if (!existsSync(templatePath)) {
    outputLines.push(`[ut_report] template missing: ${templatePath}`)
    return 1
  }
  let tpl = readFileSync(templatePath, 'utf8').replace(/\r\n?/g, '\n')
  const meta = tplMeta(ws, outputLines)
  tpl = tpl.replaceAll('{{SPEC_ID}}', () => specId)
  for (const [key, value] of Object.entries(meta)) tpl = tpl.replaceAll(key, () => value)
  const dtDay = nowStr('%Y%m%d %H:%M:%S')
  tpl = tpl.replaceAll('{{DATETIME:YYYYMMDD hh:mm:ss}}', () => dtDay)
  tpl = tpl.replace(/\{\{DATETIME:[^}]*\}\}/g, () => dtDay)
  let total = 0
  let passed = 0
  let failed = 0
  for (const record of results) {
    total += intOr(getDefault(record, 'test_count', 0), 0)
    passed += intOr(getDefault(record, 'tests_passed', 0), 0)
    failed += intOr(getDefault(record, 'tests_failed', 0), 0)
  }
  tpl = tpl.replaceAll('<!-- AI_FILL -->', '待确认')
  tpl = tpl.replaceAll('<!-- AI_FILL: 计划用例总数 -->', () => String(total))
  tpl = tpl.replaceAll('<!-- AI_FILL -->%', '待确认%')
  const [rows52, rows54, rows7] = summaryCells(results, covMap)
  const rows4: string[] = []
  const rows6: string[] = []
  for (const record of results) {
    const mnum = moduleNumber(record.module_id)
    const moduleId = fmt(record.module_id)
    const moduleName = fmt(record.module_name)
    const failedCount = intOr(getDefault(record, 'tests_failed', 0), 0)
    rows4.push(
      `| ${moduleId} 全部用例（${fmt(getDefault(record, 'test_count', '-'))} 条） | ${moduleName} | `
      + `单元验证（${fmt(getDefault(record, 'effective_test_scope', '-'))}） | 见 trace.yml / brief | `
      + `见 sw-ut-mod-${mnum}.md | 见场景矩阵 | 通过 ${fmt(getDefault(record, 'tests_passed', '-'))} / `
      + `失败 ${fmt(getDefault(record, 'tests_failed', '-'))} | ${failedCount === 0 ? 'done' : 'blocked'} |`,
    )
    if (failedCount > 0) {
      rows6.push(
        `| ${moduleId} UT 失败 | 关联 ${moduleName} | 用例失败需补测/人工处理 | Major | `
        + `${nowStr('%Y-%m-%d')} | ut_report | Open | - |`,
      )
    }
  }
  if (rows6.length === 0) rows6.push('| - | - | 本批无失败用例记录 | - | - | - | - | - |')
  tpl = injectRows(tpl, rows4, '## 4.', outputLines)
  tpl = injectRows(tpl, rows6, '## 6.', outputLines)
  tpl = injectRows(tpl, rows52, '### 5.2', outputLines)
  tpl = injectRows(tpl, rows54, '### 5.4', outputLines)
  tpl = injectRows(tpl, rows7, '## 7.', outputLines)
  tpl = tpl.replace(/\{\{[^{}]*\}\}/g, '')
  const out = join(specs, `${specId}.md`)
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, tpl, 'utf8')
  outputLines.push(`TS-UT summary written: ${out}`)
  return 0
}

/**
 * Run the report generator.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and printed lines.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  if (args.module !== undefined && args.summary === true) {
    return {
      exitCode: 2,
      output: `${USAGE}\n[ut_report] error: argument --summary: not allowed with argument --module`,
    }
  }
  if (args.module === undefined && args.summary !== true) {
    return {
      exitCode: 2,
      output: `${USAGE}\n[ut_report] error: one of the arguments --module --summary is required`,
    }
  }
  const ws = resolve(ctx.cwd)
  const reports = join(ws, 'project', 'tests', 'reports')
  const coverage = join(reports, 'coverage')
  const specs = join(ws, 'project', 'specs')
  const outputLines: string[] = []
  try {
    if (args.module) {
      const code = cmdModule(args.module, ws, reports, coverage, outputLines)
      return { exitCode: code, output: outputLines.join('\n') }
    }
    if (args.summary === true) {
      if (!args.specId) {
        outputLines.push('[ut_report] --summary requires --spec-id')
        return { exitCode: 3, output: outputLines.join('\n') }
      }
      const code = cmdSummary(args.specId, ws, coverage, specs, outputLines)
      return { exitCode: code, output: outputLines.join('\n') }
    }
    return { exitCode: 3, output: outputLines.join('\n') }
  } catch (error) {
    if (error instanceof MissingDataError) {
      outputLines.push(`[ut_report] required data missing: ${error.message}`)
      return { exitCode: 2, output: outputLines.join('\n') }
    }
    outputLines.push(`[ut_report] error: ${errorMessage(error)}`)
    return { exitCode: 1, output: outputLines.join('\n') }
  }
}
