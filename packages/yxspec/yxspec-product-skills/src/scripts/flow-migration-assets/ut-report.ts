/**
 * SWE.4 unit verification report generator: render one module report from
 * `mod-{nnn}-result.json` plus lcov `module.info`, or aggregate all module
 * results into the TS-UT summary specification from `templates/ts-ut.md.tpl`.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/flow-migration-assets/ut-report
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import {
  errorMessage,
  isRecord,
  pyRepr,
  pyRound,
  pySplitLines,
  pyTruthy,
  type JsonRecord,
} from '../prd-analysis/py-compat.ts'
import {
  fsErrorCode,
  getDefault,
  isFsError,
  pyIntStrict,
} from './flow-common.ts'

/** Workspace-relative TS-UT template path (mount package `templates/` sibling of `scripts/`). */
export const TS_UT_TEMPLATE_REL = join(
  'project',
  'traceability',
  'mounts',
  'templates',
  'ts-ut.md.tpl',
)

const USAGE = 'usage: ut_report.py [-h] (--module MOD-{NNN} | --summary) [--build-dir BUILD_DIR] [--spec-id BASE]'
const PROG = 'ut_report.py'
const REPORTS_REL = join('project', 'tests', 'reports')
const COVERAGE_REL = join(REPORTS_REL, 'coverage')
const SPECS_REL = join('project', 'specs')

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
  constructor(path: string) {
    super(path)
    this.name = 'MissingDataError'
  }
}

/** Python-style `str()` conversion for report values. */
function fmt(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (typeof value === 'symbol') return value.toString()
  return pyRepr(value)
}

/** Read a required record field, raising a KeyError-like message when absent. */
function required(record: JsonRecord, key: string): unknown {
  if (!Object.hasOwn(record, key)) throw new Error(pyRepr(key))
  return record[key]
}

/** Python `int(value or fallback)` conversion. */
function intOr(value: unknown, fallback: number): number {
  return pyIntStrict(pyTruthy(value) ? value : fallback)
}

/** Python equality `value == 0` for JSON scalars. */
function equalsZero(value: unknown): boolean {
  return value === 0 || value === false
}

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

function nowStr(pattern = '%Y-%m-%d %H:%M:%S'): string {
  return formatDate(new Date(), pattern)
}

/**
 * Derive the module number from a module id's trailing digits.
 * @param moduleId - module id such as MOD-020.
 * @returns the trailing digit run.
 */
export function moduleNumber(moduleId: unknown): string {
  const text = typeof moduleId === 'string' ? moduleId : pyTruthy(moduleId) ? String(moduleId) : ''
  const match = /(\d+)$/.exec(text)
  if (match === null) throw new Error(`cannot derive module number from module_id ${pyRepr(moduleId)}`)
  return match[1] ?? ''
}

/**
 * Build the result JSON path for a module id under the coverage directory.
 * @param moduleId - module id.
 * @param coverageDir - reports coverage directory.
 * @returns result JSON path.
 */
export function resultJsonPath(moduleId: string, coverageDir: string): string {
  return join(coverageDir, `mod-${moduleNumber(moduleId)}-result.json`)
}

/**
 * Parse an lcov module.info file into coverage totals and uncovered function names.
 * @param infoPath - module.info path.
 * @returns parsed coverage data, or null when the file does not exist.
 */
export function parseLcov(infoPath: string): LcovData | null {
  if (!existsSync(infoPath)) return null
  const out: LcovData = {
    lines: [0, 0],
    functions: [0, 0],
    branches: [0, 0],
    uncovered_functions: [],
  }
  const text = readFileSync(infoPath, 'utf8')
  for (const line of pySplitLines(text)) {
    const trimmed = line.trim()
    if (trimmed.startsWith('LF:')) out.lines[0] += pyIntStrict(trimmed.slice(3))
    else if (trimmed.startsWith('LH:')) out.lines[1] += pyIntStrict(trimmed.slice(3))
    else if (trimmed.startsWith('FNF:')) out.functions[0] += pyIntStrict(trimmed.slice(4))
    else if (trimmed.startsWith('FNH:')) out.functions[1] += pyIntStrict(trimmed.slice(4))
    else if (trimmed.startsWith('BRF:')) out.branches[0] += pyIntStrict(trimmed.slice(4))
    else if (trimmed.startsWith('BRH:')) out.branches[1] += pyIntStrict(trimmed.slice(4))
    else if (trimmed.startsWith('FNDA:')) {
      const rest = trimmed.slice(5)
      const comma = rest.indexOf(',')
      if (comma < 0) throw new Error('not enough values to unpack (expected 2, got 1)')
      const count = rest.slice(0, comma)
      const name = rest.slice(comma + 1)
      if (count === '0') out.uncovered_functions.push(name)
    }
  }
  return out
}

/**
 * Compute a rounded percentage, or null when the total is zero.
 * @param hit - covered count.
 * @param total - total count.
 * @returns percentage rounded to two decimals, or null.
 */
export function pct(hit: number, total: number): number | null {
  return total ? pyRound((100.0 * hit) / total, 2) : null
}

function fmtPct(value: number | null): string {
  if (value === null) return '-'
  return Number.isInteger(value) ? `${value}.0` : String(value)
}

function readJsonObject(path: string): JsonRecord {
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
  if (!isRecord(parsed)) throw new TypeError(`json root is not an object: ${path}`)
  return parsed
}

/**
 * Load one module's result JSON.
 * @param moduleId - module id.
 * @param coverageDir - reports coverage directory.
 * @returns parsed result record.
 * @throws {@link MissingDataError} when the result JSON does not exist.
 */
export function loadResult(moduleId: string, coverageDir: string): JsonRecord {
  const path = resultJsonPath(moduleId, coverageDir)
  if (!existsSync(path)) throw new MissingDataError(path)
  return readJsonObject(path)
}

/**
 * Render one module's Markdown unit test report.
 * @param record - parsed mod-{nnn}-result.json.
 * @param cov - parsed lcov data, or null when coverage is skipped or absent.
 * @param covPath - declared module_info_path used in the missing-data note.
 * @returns Markdown report text.
 */
export function renderMdReport(record: JsonRecord, cov: LcovData | null, covPath: unknown): string {
  const mnum = moduleNumber(required(record, 'module_id'))
  const moduleId = fmt(required(record, 'module_id'))
  const moduleName = fmt(required(record, 'module_name'))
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
  add(
    `| 用例数 | ${fmt(getDefault(record, 'test_count', '-'))}`
    + `（通过 ${fmt(getDefault(record, 'tests_passed', '-'))}`
    + ` / 失败 ${fmt(getDefault(record, 'tests_failed', '-'))}） |`,
  )
  add(`| coverage gate | ${fmt(getDefault(record, 'coverage_gate', '-'))} |`)
  const skippedReason = getDefault(record, 'coverage_skipped_reason', undefined)
  if (pyTruthy(skippedReason)) {
    add(`| coverage 跳过原因 | ${fmt(skippedReason)} |`)
  }
  const fallbackReason = getDefault(record, 'fallback_to_full_reason', undefined)
  if (pyTruthy(fallbackReason)) {
    add(`| fallback_to_full | ${fmt(fallbackReason)} |`)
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
  const infoPath = getDefault(record, 'module_info_path', undefined)
  if (pyTruthy(infoPath)) {
    add(`| 模块覆盖率 | \`${fmt(infoPath)}\` |`)
  }
  const tracePath = getDefault(record, 'trace_yml_path', undefined)
  if (pyTruthy(tracePath)) {
    add(`| 追溯映射 | \`${fmt(tracePath)}\` |`)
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
  add(
    `- 每条非 N/A 用例追溯见 \`${fmt(getDefault(record, 'trace_yml_path', 'trace.yml'))}\`；`
    + 'per-case 执行结果以 ctest 输出为准。',
  )
  add('- 本报告由随包 `scripts/ut_report.py` 确定性生成（UV-3），覆盖数据源为 lcov module.info。')
  return `${lines.join('\n')}\n`
}

/**
 * Build template metadata from `project/config/yxspec.json`.
 * @param ws - workspace root.
 * @param outputLines - sink for config read warnings.
 * @returns placeholder-to-value mapping.
 */
export function tplMeta(ws: string, outputLines: string[] = []): Record<string, string> {
  const meta: Record<string, string> = {
    '{{PROJECT_NAME}}': '待确认',
    '{{VERSION}}': '待确认',
    '{{AUTHOR}}': '待确认',
    '{{PARENT_ID}}': 'N/A（SW-DDD 已废弃；追溯以 SW-ARCH/SW-IF/SW-SRS 为准）',
  }
  const configPath = join(ws, 'project', 'config', 'yxspec.json')
  if (!existsSync(configPath)) return meta
  try {
    const parsed: unknown = JSON.parse(readFileSync(configPath, 'utf8'))
    if (!isRecord(parsed)) throw new TypeError('config root is not an object')
    const scopeRaw = parsed.product_scope
    let scope: JsonRecord = {}
    if (pyTruthy(scopeRaw)) {
      if (!isRecord(scopeRaw)) throw new TypeError('product_scope is not an object')
      scope = scopeRaw
    }
    const product = scope.product
    if (pyTruthy(product)) meta['{{PROJECT_NAME}}'] = fmt(product)
    const utRaw = parsed.ut
    const utSpec = isRecord(utRaw) ? utRaw.spec_id : undefined
    if (pyTruthy(utSpec)) meta['{{VERSION}}'] = fmt(utSpec)
    else if (pyTruthy(parsed.spec_id)) meta['{{VERSION}}'] = fmt(parsed.spec_id)
  } catch (error) {
    outputLines.push(`[ut_report] config read warning: ${errorMessage(error)}`)
  }
  return meta
}

/**
 * Load all `mod-*-result.json` files in sorted filename order.
 * @param coverageDir - reports coverage directory.
 * @returns parsed result records.
 */
export function allResults(coverageDir: string): JsonRecord[] {
  let names: string[]
  try {
    names = readdirSync(coverageDir)
  } catch (_error) {
    // A missing coverage directory behaves like an empty glob.
    return []
  }
  return names
    .filter(name => /^mod-.*-result\.json$/.test(name))
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
    .map(name => readJsonObject(join(coverageDir, name)))
}

/**
 * Aggregate per-module rows for template sections 5.2, 5.4, and 7.
 * @param results - parsed module results.
 * @param covMap - lcov data keyed by module name and module number.
 * @returns rows for sections 5.2, 5.4, and 7.
 */
export function summaryCells(
  results: readonly JsonRecord[],
  covMap: ReadonlyMap<string, LcovData>,
): [string[], string[], string[]] {
  const rows52: string[] = []
  const rows54: string[] = []
  const rows7: string[] = []
  for (const record of results) {
    const moduleIdRaw = required(record, 'module_id')
    const moduleNameRaw = required(record, 'module_name')
    const moduleId = fmt(moduleIdRaw)
    const moduleName = fmt(moduleNameRaw)
    const mnum = moduleNumber(moduleIdRaw)
    const cov = covMap.get(mnum) ?? covMap.get(moduleName)
    const infoRaw = getDefault(record, 'module_info_path', undefined)
    const infoRel = pyTruthy(infoRaw)
      ? fmt(infoRaw)
      : `project/tests/reports/coverage/${moduleName}.module.info`
    const lt = intOr(getDefault(record, 'line_threshold', 80), 80)
    const bt = intOr(getDefault(record, 'branch_threshold', 70), 70)
    if (cov !== undefined) {
      const [ltotal, lhit] = cov.lines
      const [ftotal, fhit] = cov.functions
      const [btotal, bhit] = cov.branches
      const lp = pct(lhit, ltotal)
      const fp = pct(fhit, ftotal)
      const bp = pct(bhit, btotal)
      const ok = lp !== null && lp >= lt && (btotal === 0 || (bp !== null && bp >= bt))
        ? '✅'
        : '❌'
      rows52.push(
        `| ${moduleId} | ${moduleName} | >= ${lt}% | ${lp !== null ? fmtPct(lp) : '-'}% | `
        + `>= ${bt}% | ${bp !== null ? fmtPct(bp) : '-'}% | ${fp !== null ? fmtPct(fp) : '-'}% | `
        + `\`${infoRel}\` | ${ok} |`,
      )
      const failedRaw = getDefault(record, 'tests_failed', 0)
      const passed = equalsZero(failedRaw)
      const infoCell = pyTruthy(infoRaw) ? fmt(infoRaw) : '-'
      rows54.push(
        `| ${moduleId} | test_${moduleName} | ${passed ? 'passed' : 'failed'} | `
        + `\`${infoCell}\` | \`${infoRel}\` | lines ${lp !== null ? fmtPct(lp) : '-'}% / `
        + `funcs ${fp !== null ? fmtPct(fp) : '-'}% / branches ${bp !== null ? fmtPct(bp) : '-'}% |`,
      )
    } else {
      rows52.push(
        `| ${moduleId} | ${moduleName} | >= ${lt}% | 待确认 | >= ${bt}% | 待确认 | 待确认 | `
        + `\`${infoRel}\` | ⏳ |`,
      )
      rows54.push(
        `| ${moduleId} | test_${moduleName} | 待确认 | - | - | coverage 数据缺失（--skip-coverage） |`,
      )
    }
    rows7.push(`| ${moduleId} | ${moduleId}-UT-${moduleName} 全部用例 | 单元测试 | ✅已覆盖 |`)
  }
  return [rows52, rows54, rows7]
}

/**
 * Inject aggregated rows into the first table body under a section marker.
 * @param tpl - template text.
 * @param rows - table rows to insert.
 * @param sectionMarker - substring identifying the section heading.
 * @param outputLines - sink for anchor warnings.
 * @returns updated template text.
 */
export function injectRows(
  tpl: string,
  rows: readonly string[],
  sectionMarker: string,
  outputLines: string[] = [],
): string {
  const lines = pySplitLines(tpl)
  const out: string[] = []
  let state = 0
  let inserted = false
  for (const line of lines) {
    if (!inserted && state === 0 && line.includes(sectionMarker)) {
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
  if (!inserted) {
    outputLines.push(
      `[ut_report] warning: section ${pyRepr(sectionMarker)} table anchor not matched; rows appended at end`,
    )
    out.push(...rows)
  }
  return `${out.join('\n')}\n`
}

/**
 * Generate one module report and return its exit code.
 * @param moduleId - module id from the CLI argument.
 * @param ws - workspace root.
 * @param outputLines - sink for printed lines.
 * @returns exit code.
 */
export function cmdModule(moduleId: string, ws: string, outputLines: string[] = []): number {
  const reports = join(ws, REPORTS_REL)
  const coverage = join(ws, COVERAGE_REL)
  const record = loadResult(moduleId, coverage)
  const mnum = moduleNumber(required(record, 'module_id'))
  const infoRaw = getDefault(record, 'module_info_path', undefined)
  const infoPath = pyTruthy(infoRaw)
    ? resolve(ws, fmt(infoRaw))
    : join(coverage, `${fmt(required(record, 'module_name'))}.module.info`)
  const gate = getDefault(record, 'coverage_gate', undefined)
  const cov = !pyTruthy(gate) || gate !== 'skipped' ? parseLcov(infoPath) : null
  const text = renderMdReport(record, cov, infoRaw)
  const out = join(reports, `sw-ut-mod-${mnum}.md`)
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, text, 'utf8')
  outputLines.push(`module report written: ${out}`)
  return 0
}

/**
 * Generate the TS-UT summary specification and return its exit code.
 * @param specId - summary specification base id.
 * @param ws - workspace root.
 * @param outputLines - sink for printed lines.
 * @returns exit code.
 */
export function cmdSummary(specId: string, ws: string, outputLines: string[] = []): number {
  const coverage = join(ws, COVERAGE_REL)
  const specs = join(ws, SPECS_REL)
  const results = allResults(coverage)
  if (results.length === 0) {
    outputLines.push(`[ut_report] no mod-*-result.json under ${coverage} — run Step 7 first`)
    return 2
  }
  const covMap = new Map<string, LcovData>()
  for (const record of results) {
    const moduleIdRaw = required(record, 'module_id')
    const moduleName = fmt(required(record, 'module_name'))
    const infoRaw = getDefault(record, 'module_info_path', undefined)
    const infoPath = pyTruthy(infoRaw)
      ? resolve(ws, fmt(infoRaw))
      : join(coverage, `${moduleName}.module.info`)
    const parsed = parseLcov(infoPath)
    if (parsed !== null) {
      covMap.set(moduleName, parsed)
      covMap.set(moduleNumber(moduleIdRaw), parsed)
    }
  }
  const templatePath = resolve(ws, TS_UT_TEMPLATE_REL)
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
  for (const record of results) total += intOr(getDefault(record, 'test_count', 0), 0)
  tpl = tpl.replaceAll('<!-- AI_FILL -->', () => '待确认')
  tpl = tpl.replaceAll('<!-- AI_FILL: 计划用例总数 -->', () => String(total))
  tpl = tpl.replaceAll('<!-- AI_FILL -->%', () => '待确认%')
  const [rows52, rows54, rows7] = summaryCells(results, covMap)
  const rows4: string[] = []
  const rows6: string[] = []
  for (const record of results) {
    const moduleIdRaw = required(record, 'module_id')
    const moduleId = fmt(moduleIdRaw)
    const moduleName = fmt(required(record, 'module_name'))
    const mnum = moduleNumber(moduleIdRaw)
    const failedCount = intOr(getDefault(record, 'tests_failed', 0), 0)
    rows4.push(
      `| ${moduleId} 全部用例（${fmt(getDefault(record, 'test_count', '-'))} 条） | ${moduleName} | `
      + `单元验证（${fmt(getDefault(record, 'effective_test_scope', '-'))}） | 见 trace.yml / brief | `
      + `见 sw-ut-mod-${mnum}.md | 见场景矩阵 | `
      + `通过 ${fmt(getDefault(record, 'tests_passed', '-'))} / `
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

/** Model-facing description of the unit test report generator. */
export const description = 'Generate one module SWE.4 report from mod-{nnn}-result.json and lcov '
  + 'module.info, or aggregate all module results into the TS-UT summary specification.'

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
    description: 'Build directory accepted for CLI parity; data comes from result JSON and lcov module.info.',
  },
  specId: {
    type: 'string',
    description: 'Summary specification base id without .md; required with summary.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

function finish(code: number, outputLines: readonly string[]): ScriptResult {
  const output = outputLines.length > 0 ? `${outputLines.join('\n')}\n` : ''
  return { exitCode: code, output }
}

/**
 * Run the unit test report generator CLI operation.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and printed output.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const ws = resolve(ctx.cwd)
  if (args.module !== undefined && args.summary === true) {
    return {
      exitCode: 2,
      output: `${USAGE}\n${PROG}: error: argument --summary: not allowed with argument --module\n`,
    }
  }
  if (args.module === undefined && args.summary !== true) {
    return {
      exitCode: 2,
      output: `${USAGE}\n${PROG}: error: one of the arguments --module --summary is required\n`,
    }
  }
  const outputLines: string[] = []
  try {
    if (args.module) {
      const code = cmdModule(args.module, ws, outputLines)
      return finish(code, outputLines)
    }
    if (args.summary === true) {
      if (!args.specId) {
        outputLines.push('[ut_report] --summary requires --spec-id')
        return finish(3, outputLines)
      }
      const code = cmdSummary(args.specId, ws, outputLines)
      return finish(code, outputLines)
    }
    return finish(3, outputLines)
  } catch (error) {
    if (error instanceof MissingDataError) {
      outputLines.push(`[ut_report] required data missing: ${error.message}`)
      return finish(2, outputLines)
    }
    if (isFsError(error) && fsErrorCode(error) === 'ENOENT') {
      outputLines.push(`[ut_report] required data missing: ${errorMessage(error)}`)
      return finish(2, outputLines)
    }
    outputLines.push(`[ut_report] error: ${errorMessage(error)}`)
    return finish(1, outputLines)
  }
}
