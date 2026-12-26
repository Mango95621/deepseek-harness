/**
 * Classify mqtt-check result.json failures into fixable mismatches and env_blocked items,
 * optionally rendering fix_context YAML.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/coding-verify-pc/mqtt-classify
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { pyStr } from '../../core/plan-io.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Shared infrastructure files that must never enter the automatic fix loop. */
export const SHARED_INFRA_GUARD = new Set(['store_mgr.c'])
const MOD_REPORT = 'tsp_cloud_report.c'
const MOD_DOWNLINK = 'tsp_cloud_downlink.c'
const MOD_MQTT = 'tsp_cloud_mqtt.c'
const BLE_MAC_TEST = 'test_login_ble_mac'

const TEST_TC: Readonly<Record<string, string>> = {
  test_login_compliance: 'TC-TSK-001',
  test_login_ble_mac: 'TC-TSK-001',
  test_gps_compliance: 'TC-TSK-004',
  test_gb_alarm_compliance: 'TC-TSK-004B',
  test_report_interval: 'TC-TSK-002',
  test_clock_sync: 'TC-TSK-006',
  test_cmd_response: 'TC-TSK-005',
  test_set_get_param_query_and_safe_set: 'TC-TSK-007',
  test_set_get_param_multi_query: 'TC-TSK-007',
  test_report_period_set: 'TC-TSK-008',
}

type JsonMap = Record<string, unknown>

/** Whether a value is a plain object. */
function isRecord(value: unknown): value is JsonMap {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Convert a JSON value to a display string with a fallback for nullish values. */
function textOf(value: unknown, fallback = ''): string {
  if (value === null || value === undefined) return fallback
  return typeof value === 'string' ? value : pyStr(value)
}

/** Extract the TC identifier from a report title. */
function tcId(title: string): string {
  const match = /TC-TSK-\d+[A-Z]?/.exec(title)
  if (match) return match[0]
  return title.split(/\s+/)[0] || 'UNKNOWN'
}

/** Whether a title is a clock-drift case that cannot be fixed in firmware on PC Twins. */
function isClockDrift(title: string): boolean {
  const lower = title.toLowerCase()
  return lower.includes('tc-tsk-006') || title.includes('时钟')
    || lower.includes('clock') || lower.includes('drift')
}

/** Map a TC/field mismatch to a candidate fix module. */
function anchorFor(title: string, fieldName: string): string {
  const t = title.toLowerCase()
  const fn = (fieldName || '').toLowerCase()
  if (['client', 'topic'].some(key => fn.includes(key))
    || ['鉴权', '连接', 'login topic', 'auth'].some(key => t.includes(key))) {
    if (fn.includes('client') || t.includes('鉴权') || t.includes('auth')) return MOD_MQTT
  }
  if (['cmd', '回包', 'set_get', 'set get', '参数', 'n_set'].some(key => t.includes(key))) {
    return MOD_DOWNLINK
  }
  return MOD_REPORT
}

/** Render the actual field value (error string or decoded value). */
function actualOf(field: JsonMap): string {
  const err = field.error
  if (err !== null && err !== undefined && err !== false && err !== '' && err !== 0) {
    return pyStr(err)
  }
  const dec = field.decoded
  return dec === null || dec === undefined ? '' : pyStr(dec)
}

/** Normalize a pytest node id to its test function name. */
function nodeName(nodeid: unknown): string {
  const text = textOf(nodeid)
  const tail = text ? text.split('::').at(-1) ?? text : text
  return tail.split('[')[0] ?? ''
}

/** Result of classifying one result.json payload. */
export interface ClassificationResult {
  fixable_mismatches: JsonMap[]
  env_blocked: JsonMap[]
  out_of_pc_scope: JsonMap[]
  candidate_modules: string[]
  failed_tests: string[]
  dropped_shared: string[]
  notes: string[]
}

/** Classify mqtt-check result.json data.
 * @param data - parameter.
 * @returns ClassificationResult.
 */
export function classify(data: unknown): ClassificationResult {
  const root = isRecord(data) ? data : {}
  const reports = Array.isArray(root.reports) ? root.reports : []
  const tests = Array.isArray(root.tests) ? root.tests : []
  const skipped = Array.isArray(root.skipped) ? root.skipped : []

  const fixable: JsonMap[] = []
  const envBlocked: JsonMap[] = []
  const outOfScope: JsonMap[] = []
  const candidateModules: string[] = []
  const droppedShared: string[] = []
  const notes: string[] = []

  for (const rawReport of reports) {
    if (!isRecord(rawReport)) continue
    const title = textOf(rawReport.title)
    const tc = tcId(title)
    const topic = textOf(rawReport.topic)
    const fields = Array.isArray(rawReport.fields) ? rawReport.fields : []
    const failedFields = fields.filter((field) => {
      if (!isRecord(field)) return false
      return !(field.passed === undefined ? true : Boolean(field.passed))
    })
    if (failedFields.length === 0) continue

    if (isClockDrift(title)) {
      envBlocked.push({
        tc,
        title,
        reason: 'PC Twins 设备时钟=宿主 PC 时钟，漂移为环境（PC 未对时），改固件无效',
      })
      continue
    }

    for (const field of failedFields) {
      if (!isRecord(field)) continue
      const name = textOf(field.name)
      const mismatch: JsonMap = {
        tc,
        field: name,
        expect: field.expected ?? '',
        actual: actualOf(field),
        evidence: `topic=${topic} raw=${textOf(field.raw_hex)}`,
      }
      const anchor = anchorFor(title, name)
      if (SHARED_INFRA_GUARD.has(anchor)) {
        droppedShared.push(anchor)
        mismatch.anchor_blocked = anchor
        notes.push(`${tc}/${name} 根因疑似落到共享 ${anchor}，已守卫拦截：`
          + '不自动改，需人工 + gitnexus impact 评估')
        fixable.push(mismatch)
        continue
      }
      mismatch.anchor = anchor
      fixable.push(mismatch)
      if (!candidateModules.includes(anchor)) candidateModules.push(anchor)
    }
  }

  for (const nodeid of skipped) {
    envBlocked.push({
      tc: nodeName(nodeid),
      title: nodeid,
      reason: '用例 skip：服务不可达 / 无样本',
    })
  }

  const failedTests: string[] = []
  const coveredTcs = new Set<string>(
    fixable.filter(item => Object.hasOwn(item, 'anchor')).map(item => textOf(item.tc)),
  )
  for (const rawTest of tests) {
    if (!isRecord(rawTest) || rawTest.outcome !== 'failed') continue
    const name = textOf(rawTest.name)
    const nodeid = textOf(rawTest.nodeid)
    if (name === BLE_MAC_TEST) {
      outOfScope.push({
        tc: 'TC-TSK-001(ble_mac)',
        test: name,
        reason: 'Twins 无 BLE 硬件，ble_mac 物理不可验',
      })
      continue
    }
    if (name && !failedTests.includes(name)) failedTests.push(name)
    const tc = TEST_TC[name] ?? nodeName(nodeid)
    if (coveredTcs.has(tc)) continue
    if (isClockDrift(tc) || name.toLowerCase().includes('clock')) {
      envBlocked.push({
        tc,
        title: name,
        reason: 'PC Twins 设备时钟=宿主 PC 时钟，漂移为环境（PC 未对时），改固件无效',
      })
      continue
    }
    const anchor = anchorFor(name, '')
    const fallback: JsonMap = {
      tc,
      field: '(用例级断言失败，无字段级详情)',
      expect: `见 mqtt-check 用例 ${name} 的 assert`,
      actual: '见 result.json / mqtt-check md 报告',
      evidence: nodeid || name,
      source: 'test_level',
    }
    if (SHARED_INFRA_GUARD.has(anchor)) {
      droppedShared.push(anchor)
      fallback.anchor_blocked = anchor
      notes.push(`${tc}/${name} 根因疑似落到共享 ${anchor}，已守卫拦截：需人工 + gitnexus impact`)
      fixable.push(fallback)
    } else {
      fallback.anchor = anchor
      fixable.push(fallback)
      if (!candidateModules.includes(anchor)) candidateModules.push(anchor)
    }
    coveredTcs.add(tc)
  }

  return {
    fixable_mismatches: fixable,
    env_blocked: envBlocked,
    out_of_pc_scope: outOfScope,
    candidate_modules: candidateModules,
    failed_tests: failedTests,
    dropped_shared: [...new Set(droppedShared)].sort(),
    notes,
  }
}

/** Whether any mismatch has a real (non-guarded) anchor. */
function hasRealFixable(result: ClassificationResult): boolean {
  return result.fixable_mismatches.some(item => Object.hasOwn(item, 'anchor'))
}

/** Escape a string for a double-quoted YAML scalar. */
function yamlEscape(value: unknown): string {
  return `"${String(value).replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
}

/** Render the fix_context YAML document.
 * @param result - parameter.
 * @returns string.
 */
export function renderFixContext(result: ClassificationResult): string {
  const lines: string[] = []
  lines.push('stage: M1_mqtt_compliance')
  lines.push('confidence: high')
  const fixable = result.fixable_mismatches.filter(item => Object.hasOwn(item, 'anchor'))
  const cases = [...new Set(fixable.map(item => String(item.tc)))].sort()
  lines.push(`failed_cases: [${cases.join(', ')}]`)
  lines.push('mismatches:')
  for (const mismatch of fixable) {
    lines.push(`  - tc: ${String(mismatch.tc)}`)
    lines.push(`    field: ${yamlEscape(mismatch.field)}`)
    lines.push(`    expect: ${yamlEscape(mismatch.expect)}`)
    lines.push(`    actual: ${yamlEscape(mismatch.actual)}`)
    lines.push(`    evidence: ${yamlEscape(mismatch.evidence)}`)
    lines.push(`    anchor: ${String(mismatch.anchor)}`)
  }
  lines.push(`candidate_modules: [${result.candidate_modules.join(', ')}]`)
  const retestK = result.failed_tests.length > 0 ? result.failed_tests.join(' or ') : ''
  lines.push(`retest_k: ${yamlEscape(retestK)}`)
  if (result.env_blocked.length > 0) {
    lines.push('env_blocked:')
    for (const entry of result.env_blocked) {
      lines.push(`  - tc: ${String(entry.tc)}`)
      lines.push(`    reason: ${yamlEscape(entry.reason)}`)
    }
  }
  if (result.notes.length > 0) {
    lines.push('notes:')
    for (const note of result.notes) lines.push(`  - ${yamlEscape(note)}`)
  }
  return `${lines.join('\n')}\n`
}

/** Model-facing description of the mqtt result classifier. */
export const description = 'Classify mqtt-check result.json failures into fixable mismatches and '
  + 'env_blocked items, write optional fix_context YAML, and exit 1 when real fixables exist.'

/** Operation parameters mirroring the original `mqtt_classify.py` CLI flags. */
export const parameters = {
  result: {
    type: 'string',
    required: true,
    description: 'Path to mqtt-check --json result.json.',
  },
  fixContext: {
    type: 'string',
    description: 'Optional fix_context.yaml output path.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the MQTT result classifier through the skill tool contract.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed summary, and classification data.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const resultPath = resolve(ctx.cwd, args.result)
  if (!existsSync(resultPath)) {
    return {
      exitCode: 2,
      output: `[mqtt_classify] result.json 不存在：${args.result}（视作 env_blocked）`,
    }
  }
  let data: unknown
  try {
    data = JSON.parse(readFileSync(resultPath, 'utf8'))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return {
      exitCode: 2,
      output: `[mqtt_classify] result.json 读取失败：${message}（视作 env_blocked）`,
    }
  }
  const result = classify(data)
  const realFixable = result.fixable_mismatches.filter(item => Object.hasOwn(item, 'anchor'))
  const lines = [
    '=== mqtt_classify 分流结果 ===',
    `fixable（进 fix loop）: ${realFixable.length} 处字段失配`,
  ]
  for (const item of realFixable) {
    lines.push(`  - ${String(item.tc)} ${String(item.field)}: expect=${String(item.expect)} `
      + `actual=${String(item.actual)} → ${String(item.anchor)}`)
  }
  lines.push(`env_blocked（不修，报告）: ${result.env_blocked.length}`)
  for (const entry of result.env_blocked) {
    lines.push(`  - ${String(entry.tc)}: ${String(entry.reason)}`)
  }
  if (result.out_of_pc_scope.length > 0) {
    lines.push(`out_of_pc_scope（外设缺失，不修）: ${result.out_of_pc_scope.length}`)
  }
  if (result.dropped_shared.length > 0) {
    lines.push(`⚠️ 共享基础设施守卫拦截: ${result.dropped_shared.join(', ')}（不自动改）`)
  }
  lines.push(`candidate_modules: [${result.candidate_modules.map(String).join(', ')}]`)
  lines.push(`retest_k: ${result.failed_tests.join(' or ')}`)

  if (args.fixContext) {
    const fixPath = resolve(ctx.cwd, args.fixContext)
    mkdirSync(dirname(fixPath), { recursive: true })
    writeFileSync(fixPath, renderFixContext(result), 'utf8')
    lines.push(`[mqtt_classify] fix_context 已写入：${args.fixContext}`)
  }
  return {
    exitCode: hasRealFixable(result) ? 1 : 0,
    output: lines.join('\n'),
    data: result,
  }
}
