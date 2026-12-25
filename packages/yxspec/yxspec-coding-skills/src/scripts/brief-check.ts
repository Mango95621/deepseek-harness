/**
 * Adjudicate Briefing Pack scope and section/count completeness.
 * @module @deepseek-ai/dsh-yxspec-coding-skills/src/scripts/brief-check
 */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  errorMessage,
  isFile,
  isRecord,
  modNnn,
  normCell,
  parseTables,
  pyJoin,
  pyList,
  pyStr,
  pyTruthy,
  readJsonFile,
  splitLines,
} from './scope-scan.ts'
import type { JsonRecord } from './scope-scan.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

const REQUIRED_SECTIONS = ['## §1 ', '### §1.1', '## §2', '## §3.1', '## §3.2', '## §3.3', '## §3.4', '## §3.5', '## §4']
const LIST_ITEM = /^\s*-\s+(.+)$/
const NA_MARK = /^(?:n\/?a|none|无)(?![\p{L}\p{N}_])|^(?:—|-)(?=[\p{L}\p{N}_])/iu

/** JSON payload printed by the brief check. */
interface BriefResult {
  ok: boolean
  stats: JsonRecord
  issues: string[]
}

/** Model-facing description of the brief-pack completeness check. */
export const description = 'Check every pending module briefing pack for required sections, '
  + 'scope_check set equality against dep JSON, and 1:1 scenario/obligation/hint row counts.'

/** Operation parameters mirroring the original `brief_check.py` CLI flags. */
export const parameters = {
  briefDir: {
    type: 'string',
    required: true,
    description: 'Directory holding sw-ut-brief-mod-*.md files.',
  },
  queue: {
    type: 'string',
    required: true,
    description: 'Path to task_sw_ut.json.',
  },
  depDir: {
    type: 'string',
    required: true,
    description: 'Directory holding dep-mod-{nnn}.json files.',
  },
  prefix: {
    type: 'string',
    required: true,
    description: 'Brief filename prefix.',
  },
  template: {
    type: 'string',
    required: true,
    description: 'Brief template path used for required-section diagnostics.',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Extract one markdown section starting at a header prefix. */
function section(text: string, headerPrefix: string): string {
  const out: string[] = []
  let grab = false
  for (const line of splitLines(text)) {
    if (line.startsWith(headerPrefix)) {
      grab = true
      continue
    }
    if (grab && line.startsWith('## ')) break
    if (grab) out.push(line)
  }
  return out.join('\n')
}

/** Extract every data row from markdown tables. */
function tableRows(text: string): string[][] {
  return parseTables(text).flatMap(table => table.slice(1))
}

/** Compare the brief §1 scope against the dep JSON expected source set. */
function scopeCheck(briefText: string, dep: JsonRecord, issues: string[]): boolean {
  const sec = section(briefText, '## §1 ')
  const impl: string[] = []
  const excluded: string[] = []
  let grab: 'impl' | 'excluded' | null = null
  for (const line of sec.split('\n')) {
    const match = LIST_ITEM.exec(line)
    if (match === null) {
      if (line.trim().length > 0 && !line.startsWith(' ') && !line.startsWith('-') && !line.startsWith('#')) grab = null
      continue
    }
    const item = normCell(match[1])
    if (item.startsWith('模块实现源文件') || item.startsWith('source_files_impl')) {
      grab = 'impl'
      continue
    }
    if (item.startsWith('排除源文件') || item.startsWith('excluded_source_files')) {
      grab = 'excluded'
      continue
    }
    if (grab === 'impl') {
      if (!NA_MARK.test(item)) impl.push(item)
    } else if (grab === 'excluded') {
      if (!NA_MARK.test(item)) excluded.push((item.split('|')[0] ?? '').trim())
    }
  }
  const rawExpected = dep.source_files_impl
  const expected = Array.isArray(rawExpected) ? rawExpected.filter((item): item is string => typeof item === 'string') : []
  const declared = expected.length > 0 && !pyTruthy(dep.fallback_note)
  const actual = new Set([...impl, ...excluded])
  const want = new Set(expected)
  const missing = [...want].filter(item => !actual.has(item)).sort()
  const extra = [...actual].filter(item => !want.has(item)).sort()
  if (missing.length > 0 || extra.length > 0) {
    issues.push(
      `scope_check FAIL（${declared ? 'SW-ARCH 声明' : 'fallback 探测'}集合不一致）: `
      + `missing=${pyList(missing)} extra=${pyList(extra)}——禁止 spawn worker`,
    )
    return false
  }
  return true
}

/** Emit the result payload as pretty JSON. */
function finish(result: BriefResult, exitCode: number): ScriptResult {
  return { exitCode, output: JSON.stringify(result, null, 2), data: result }
}

/**
 * Run the brief-pack completeness check.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured result.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const cwd = ctx.cwd
  const result: BriefResult = { ok: true, stats: {}, issues: [] }
  /* jscpd:ignore-start -- Each checker reports queue-read failures with its own result type and exit path. */
  const loaded = readJsonFile(resolve(cwd, args.queue))
  if (!loaded.ok) {
    result.ok = false
    result.issues.push(`队列读取失败: ${loaded.error}`)
    return finish(result, 1)
  }
  const queue = loaded.value
  /* jscpd:ignore-end */
  try {
    if (!isRecord(queue)) throw new Error('queue root is not a JSON object')
    const moduleRows = Array.isArray(queue.modules) ? queue.modules : []
    const targets = moduleRows.filter((mod): mod is JsonRecord =>
      isRecord(mod) && !pyTruthy(mod.done) && mod.status !== 'failed')
    let passCount = 0
    let scenarioRows = 0
    let obligationRows = 0
    let hintRows = 0
    for (const mod of targets) {
      const mid = typeof mod.module_id === 'string' ? mod.module_id : pyStr(mod.module_id)
      const nnn = modNnn(mid)
      const briefPath = pyJoin(args.briefDir, `${args.prefix}-${nnn}.md`)
      const depPath = pyJoin(args.depDir, `dep-mod-${nnn}.json`)
      if (!isFile(resolve(cwd, briefPath))) {
        result.issues.push(`${mid}: brief 缺失（${briefPath}）`)
        result.ok = false
        continue
      }
      if (!isFile(resolve(cwd, depPath))) {
        result.issues.push(`${mid}: dep json 缺失（先完成 dep-analysis 步）`)
        result.ok = false
        continue
      }
      const text = readFileSync(resolve(cwd, briefPath), 'utf8')
      const parsedDep: unknown = JSON.parse(readFileSync(resolve(cwd, depPath), 'utf8'))
      if (!isRecord(parsedDep)) throw new Error(`dep json root is not an object: ${depPath}`)
      const dep = parsedDep
      const modIssues: string[] = []
      for (const required of REQUIRED_SECTIONS) {
        if (!text.includes(required)) modIssues.push(`缺必备章节 ${required.trim()}（模板 ${args.template}）`)
      }
      scopeCheck(text, dep, modIssues)
      const n32 = tableRows(section(text, '## §3.2')).length
      const n33 = tableRows(section(text, '## §3.3')).length
      const n34 = tableRows(section(text, '## §3.4')).length
      const ref = dep.scenarios_total_ref
      const entries = dep.entries
      const want32Source = pyTruthy(ref) ? ref : pyTruthy(entries) ? entries : []
      let want32 = Array.isArray(want32Source) ? want32Source.length : pyStr(want32Source).length
      const scenariosPath = pyJoin(args.depDir, `mod-${nnn}-scenarios.md`)
      if (isFile(resolve(cwd, scenariosPath))) {
        const scenarioText = readFileSync(resolve(cwd, scenariosPath), 'utf8')
        want32 = tableRows(scenarioText).length
      }
      if (want32 !== 0 && n32 !== want32) {
        modIssues.push(`§3.2 场景行数 ${n32} ≠ 场景矩阵 ${want32}（1:1 抄写被改写）`)
      }
      const obligations = dep.coverage_obligations
      const obligationCount = pyTruthy(obligations) && Array.isArray(obligations) ? obligations.length : 0
      if (n33 !== obligationCount) {
        modIssues.push(`§3.3 义务行数 ${n33} ≠ dep obligations ${obligationCount}`)
      }
      const hints = dep.first_pass_coverage_hints
      const hintCount = pyTruthy(hints) && Array.isArray(hints) ? hints.length : 0
      if (n34 !== hintCount) {
        modIssues.push(`§3.4 hint 行数 ${n34} ≠ dep hints ${hintCount}`)
      }
      const scopeText = pyStr(mod.effective_test_scope)
      if (!text.includes(`effective_test_scope: ${scopeText}`) && !text.includes(`effective_test_scope:${scopeText}`)) {
        modIssues.push(`§1 effective_test_scope 与队列不一致（应为 ${scopeText}）`)
      }
      if (modIssues.length > 0) {
        result.ok = false
        result.issues.push(`${mid}: ${modIssues.join('；')}`)
      } else {
        passCount++
        scenarioRows += n32
        obligationRows += n33
        hintRows += n34
      }
    }
    result.stats = {
      briefs_total: targets.length,
      scope_pass: passCount,
      scenario_rows: scenarioRows,
      obligation_rows: obligationRows,
      hint_rows: hintRows,
      brief_dir: args.briefDir,
    }
    return finish(result, result.ok ? 0 : 1)
  } catch (error) {
    return { exitCode: 1, output: errorMessage(error) }
  }
}
