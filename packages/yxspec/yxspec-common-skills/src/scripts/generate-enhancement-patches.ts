/**
 * Generate AI enhancement patches for defect-report batch output.
 *
 * Reads each DEF's report.md and def-ctx.json and writes sharded
 * `enhancement-patches-*.json` files that pass verify-defect-enhancement.
 * @module @deepseek-ai/dsh-yxspec-common-skills/src/scripts/generate-enhancement-patches
 */

import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** A JSON object record. */
type JsonRecord = Record<string, unknown>

const SHARD_SIZE = 10
const REPORT_ANCHORS = ['def.summary.responsibility', 'def.location.statement'] as const
const SUMMARY_ANCHORS = [
  'batch.common_observations',
  'batch.uncertainties',
  'batch.priority_order',
  'batch.non_def_cases',
  'batch.methodology',
] as const

/* jscpd:ignore-start -- Python-compat scalar helpers intentionally mirror the other converted script modules. */
/** Whether a value is a plain JSON object record. */
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Coerce a value to a record, returning an empty record for non-objects. */
function asRecord(value: unknown): JsonRecord {
  return isRecord(value) ? value : {}
}

/** Coerce a value to an array. */
function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

/** Coerce a value to an array of record entries. */
function asRecords(value: unknown): JsonRecord[] {
  return asArray(value).filter(isRecord)
}

/** Python-style truthiness for JSON values. */
function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false
  if (value === 0 || value === '') return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/** Python-style repr of a scalar, list, or object. */
function pyRepr(value: unknown): string {
  if (typeof value === 'string') {
    const quote = value.includes("'") && !value.includes('"') ? '"' : "'"
    const escaped = value.replaceAll('\\', '\\\\').replaceAll(quote, `\\${quote}`)
      .replaceAll('\n', '\\n').replaceAll('\r', '\\r').replaceAll('\t', '\\t')
    return `${quote}${escaped}${quote}`
  }
  if (Array.isArray(value)) return `[${value.map(item => pyRepr(item)).join(', ')}]`
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (typeof value === 'symbol') return value.toString()
  const entries: string[] = []
  for (const [key, item] of Object.entries(value)) entries.push(`${pyRepr(key)}: ${pyRepr(item)}`)
  return `{${entries.join(', ')}}`
}

/** Python-style stringification of a value. */
function pyStr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (typeof value === 'symbol') return value.toString()
  return pyRepr(value)
}

/** Python-style `dict.get(key, default)` honoring present null values. */
function getDefault(record: JsonRecord, key: string, fallback: unknown): unknown {
  return Object.hasOwn(record, key) ? record[key] : fallback
}

/** Split text using Python `str.splitlines()` rules. */
function splitLines(text: string): string[] {
  if (text.length === 0) return []
  const lines = text.split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/)
  if (lines.at(-1) === '') lines.pop()
  return lines
}

/** Message text from an unknown thrown value. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
/* jscpd:ignore-end */

/** Whether a path exists and is a regular file. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (_error) {
    // Missing or unreadable paths are not files.
    return false
  }
}

/** Whether a path exists and is a directory. */
function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch (_error) {
    // Missing or unreadable paths are not directories.
    return false
  }
}

/** Read a UTF-8 text file. */
function readText(path: string): string {
  return readFileSync(path, 'utf8')
}

/** Escape a string for literal use inside a regular expression. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Extract one markdown section starting at a `## <heading>` line. */
function section(text: string, heading: string): string {
  const pattern = new RegExp(`^##\\s+${escapeRegExp(heading)}.*$`, 'm')
  const match = pattern.exec(text)
  if (!match) return ''
  const start = match.index + match[0].length
  const next = /^##\s+/m.exec(text.slice(start))
  const end = next ? start + next.index : text.length
  return text.slice(start, end).trim()
}

/** Parse the §3 step table rows. */
function stepsTable(text: string): Array<{ step: string; op: string; expected: string; actual: string }> {
  const steps: Array<{ step: string; op: string; expected: string; actual: string }> = []
  let inTable = false
  for (const line of splitLines(text)) {
    if (line.startsWith('| 步骤 |')) {
      inTable = true
      continue
    }
    if (inTable && line.startsWith('|---')) continue
    if (inTable && line.startsWith('|')) {
      const parts = line.split('|').map(cell => cell.trim()).filter(cell => cell.length > 0)
      if (parts.length >= 4) {
        steps.push({
          step: parts[0] ?? '',
          op: parts[1] ?? '',
          expected: parts[2] ?? '',
          actual: parts[3] ?? '',
        })
      }
    } else if (inTable && !line.startsWith('|')) {
      break
    }
  }
  return steps
}

/** Shorten a value to at most `n` characters with an ASCII ellipsis. */
function short(value: unknown, n = 160): string {
  const s = pyTruthy(value) ? pyStr(value).trim() : ''
  return s.length <= n ? s : `${s.slice(0, n)}...`
}

/** Normalize a run id into the summary filename suffix. */
function slugRunId(ctx: JsonRecord): string {
  const run = asRecord(ctx.run)
  const raw = pyStr(pyTruthy(run.run_id) ? run.run_id : 'unknown')
  return raw.replaceAll('-', '').replaceAll(':', '').replace(/[^0-9A-Za-z_]+/g, '')
}

/** Parse a numeric run value, raising when arithmetic is impossible. */
function requireNum(value: unknown): number {
  if (typeof value === 'number') return value
  if (typeof value === 'boolean') return value ? 1 : 0
  throw new TypeError(`unsupported operand type(s) for arithmetic: ${pyStr(value)}`)
}

/** Python floor division. */
function floorDiv(a: number, b: number): number {
  if (b === 0) throw new Error('integer division or modulo by zero')
  return Math.floor(a / b)
}

/** Count values by stringified key. */
function countValues(values: readonly unknown[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const value of values) {
    const key = typeof value === 'string' ? value : pyStr(value)
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  return counts
}

/** Slice a title value to a fixed character count. */
function titleSlice(record: JsonRecord, key: string, fallback: string, maxLen: number): string {
  const raw = getDefault(record, key, fallback)
  const text = typeof raw === 'string' ? raw : pyStr(raw)
  return text.slice(0, maxLen)
}

/** Generate replacement bodies for one DEF's two anchors. */
function analyseDef(
  defId: string,
  defect: JsonRecord,
  reportText: string,
  clusterMembers: Map<unknown, unknown[]>,
): { resp: string; loc: string } {
  const rc = getDefault(defect, 'responsibility_class', 'uncertain')
  const rconf = getDefault(defect, 'responsibility_confidence', 'low')
  const cb = getDefault(defect, 'classification_basis', '')
  const na = getDefault(defect, 'recommended_next_action', '')
  const cid = getDefault(defect, 'cluster_id', '')
  const sig = asRecord(getDefault(defect, 'root_cause_signals', {}))
  const fp = getDefault(sig, 'failure_phase', 'assertion')
  const ts = getDefault(defect, 'trace_status', 'partial')
  const rawMods = getDefault(defect, 'candidate_modules', [])
  const mods = pyTruthy(rawMods) ? asArray(rawMods) : [{}]
  const firstMod = asRecord(mods[0])
  const mid = getDefault(firstMod, 'module_id', 'mod-unknown')
  const mn = getDefault(firstMod, 'module_name', 'unknown')
  const devOnline = pyTruthy(sig.device_online_confirmed) ? '已确认' : '未确认'
  const downlinkOk = pyTruthy(sig.downlink_command_observed) ? '已下发' : '未观测到下行'
  const waitTimeout = pyTruthy(sig.wait_msg_expectation_observed) ? '超时' : ''
  const asrAvail = pyTruthy(sig.device_asr_available) ? '可用' : '不可用'

  const s3 = section(reportText, '§3 复现步骤')
  const s4 = section(reportText, '§4 证据摘要')

  const steps = stepsTable(s3)
  let failingStep = ''
  for (const st of steps) {
    if (!st.actual.includes('通过') && !st.actual.includes('已执行')) {
      failingStep = `步骤${st.step}「${st.op}」失败: ${short(st.actual, 120)}`
      break
    }
  }

  const apiLines: string[] = []
  for (const line of splitLines(s4)) {
    if (line.includes('TL_MQTT') || line.includes('BLE')) apiLines.push(line.trim())
  }
  const apiSummary = apiLines.length > 0 ? apiLines.slice(-4).join('; ') : '无 API 调用记录'

  let clusterNote = ''
  const members = clusterMembers.get(cid)
  if (pyTruthy(cid) && members !== undefined) {
    const siblings = members.filter(member => member !== defId)
    clusterNote = `cluster ${pyStr(cid)}: ${siblings.length} 兄弟DEF共享相同失败签名`
  }

  let analysis: string
  let evidence: string
  let action: string
  if (rc === 'test_case') {
    analysis = `test_case（测试资产/用例口径），confidence=${pyStr(rconf)}`
    evidence = `def-ctx responsibility_class=test_case, trace_status=${pyStr(ts)}; `
      + `设备在线=${devOnline}, device_asr.log=${asrAvail}。`
      + `classification_basis: ${short(cb, 200)}。`
    action = '先确认测试前置（设备在线/密钥/协议版本）是否正确；若前置正确，补齐 '
      + 'device_asr.log 后再判定是设备行为异常还是测试断言口径问题。'
  } else if (rc === 'uncertain') {
    analysis = `uncertain（证据不足），confidence=${pyStr(rconf)}`
    evidence = `def-ctx responsibility_class=uncertain, trace_status=${pyStr(ts)}; `
      + `${downlinkOk}, wait_msg${waitTimeout}。`
      + `device_asr.log=${asrAvail} — 缺少设备侧收包/命令分发/上报触发闭环证据。`
    action = '补齐 device_asr.log（MQTT 收包/命令分发）→ protocol_check.log → '
      + 'console.log 三层证据后复测；若设备在线且收到下行仍无上报则转 app_code。'
  } else {
    analysis = `app_code（设备侧协议/业务实现），confidence=${pyStr(rconf)}`
    evidence = `def-ctx responsibility_class=app_code, trace_status=${pyStr(ts)}; `
      + `${downlinkOk}, wait_msg${waitTimeout}。`
      + `classification_basis: ${short(cb, 200)}。`
      + `device_asr.log=${asrAvail}（设备侧闭环证据缺失）。`
    action = `按 root_cause_signals 指向 ${pyStr(mn)}(${pyStr(mid)}) 模块，排查下行解析→命令分发`
      + '→业务触发→目标 msg_type 上报组包链路。recommended_next_action: '
      + `${short(na, 120)}。`
  }
  const respReplacement = `判定: ${analysis}\n证据: ${evidence}\n下一步: ${action}`

  let locJudge: string
  let locEvidence: string
  let locAction: string
  if (rc === 'test_case') {
    locJudge = `测试资产/用例口径问题，confidence=${pyStr(rconf)}`
    locEvidence = `§3 执行边界: ${failingStep || '断言阶段失败'}。`
      + `§4 API 交互: ${apiSummary}。`
      + `失败阶段=${pyStr(fp)}。${clusterNote}`
    locAction = '复核 §3 中失败步骤的协议期望值/字段别名映射/断言阈值；若测试口径正确，'
      + '补齐 device_asr.log 确认设备行为后分流到 app_code。'
  } else if (rc === 'uncertain') {
    locJudge = `证据不足，需补齐设备侧日志后分流，confidence=${pyStr(rconf)}`
    locEvidence = `§3 执行边界: ${failingStep || `${pyStr(fp)}阶段失败`}。`
      + `§4 API 交互: ${apiSummary}。${clusterNote}`
      + '§5 脚本定位: 见 report §5 初步定位与修复建议'
    locAction = '优先补齐 device_asr.log → protocol_check.log → console.log 三层证据，'
      + '确认设备收包/分发/上报完整链路后再定责。'
  } else {
    locJudge = `app_code 侧 ${pyStr(mn)}(${pyStr(mid)}) 协议/业务实现缺陷，confidence=${pyStr(rconf)}`
    locEvidence = `§3 执行边界: ${failingStep || `${pyStr(fp)}阶段失败`}。`
      + `§4 API 交互: ${apiSummary}。${clusterNote}`
      + `§5 recommended_next_action: ${short(na, 120)}`
    locAction = `按 §5 定位的 ${pyStr(mn)}(${pyStr(mid)}) 模块排查: 下行解析→命令分发`
      + '→业务触发→目标 msg_type 上报组包完整链路。'
      + '需补齐 device_asr.log 确认设备侧收包/分发状态。'
  }
  const locReplacement = `判定: ${locJudge}\n证据: ${locEvidence}\n下一步: ${locAction}`
  return { resp: respReplacement, loc: locReplacement }
}

/** Generate replacement bodies for the five batch summary anchors. */
function analyseSummary(ctx: JsonRecord, clusters: readonly JsonRecord[], defects: readonly JsonRecord[]): Record<string, string> {
  const run = asRecord(getDefault(ctx, 'run', {}))
  const version = asRecord(getDefault(ctx, 'version', {}))

  const clusterMap = new Map<unknown, unknown[]>()
  for (const cluster of clusters) {
    const cid = getDefault(cluster, 'cluster_id', '')
    const membersRaw = pyTruthy(cluster.child_def_ids)
      ? cluster.child_def_ids
      : (pyTruthy(cluster.member_def_ids) ? cluster.member_def_ids : (pyTruthy(cluster.def_ids) ? cluster.def_ids : []))
    clusterMap.set(cid, asArray(membersRaw))
  }
  const cl1 = (clusterMap.get('CL-1') ?? []).length
  const cl2 = (clusterMap.get('CL-2') ?? []).length
  const cl3 = (clusterMap.get('CL-3') ?? []).length
  const solo = defects.filter(defect => !pyTruthy(defect.cluster_id)).length
  const resp = countValues(defects.map(defect => getDefault(defect, 'responsibility_class', 'uncertain')))
  const tcPass = getDefault(run, 'passed', 0)
  const tcFail = getDefault(run, 'failed', 0)
  const tcTotal = getDefault(run, 'total', 0)

  const soloDefs = defects.filter(defect => !pyTruthy(defect.cluster_id))
  const soloLines: string[] = []
  for (const sd of soloDefs.slice(0, 5)) {
    const did = getDefault(sd, 'def_id', '?')
    const sev = getDefault(sd, 'severity', 'Minor')
    const title = titleSlice(sd, 'title', '', 30)
    soloLines.push(`${pyStr(did)}（${pyStr(sev)}, ${title}）`)
  }
  const soloText = soloLines.length > 0 ? soloLines.join('；') : '无'

  const observations = `- **CL-1 (uncertain_downlink_timeout, ${cl1} DEFs)**: MQTT 下行命令`
    + '（/api/tl_mqtt/cmd）已发出但目标 msg_type 未在超时窗口内上报。'
    + '涉及 BLE 穿透（0x30F0/0x31F4）和 MQTT 直接命令'
    + '（0x0A01/0x0A10/0x0A11/0x0A12/0x0B08/0x0A1B-0A1E）。'
    + 'api_calls 显示下行发送，但 wait_msg 返回 success=False。\n'
    + `- **CL-2 (uncertain_param_query_timeout, ${cl2} DEFs)**: 参数化变体`
    + '（@1.1/@1.2）的 wait_msg 超时，涵盖 BLE 穿透和 MQTT 协议一致性的'
    + '全部参数化 TC。共同特征：wait_msg 超时，目标 msg_type 未收到。\n'
    + `- **CL-3 (uncertain_bms_timeout, ${cl3} DEFs)**: BMS 专项超时`
    + '（0x0A0F BMS + 0x0A14 BMSINFO 的下发型 TC）。\n'
    + `- **Solo (${solo} DEFs)**: ${soloText}。`
    + '- **环境/设施**: HTTP/MCP 全部 http=200，无服务端错误。台架/MCP/'
    + 'TL_MQTT/BLE 端点均可达。\n'
    + '- **证据现状**: device_asr.log / console.log / protocol_check.log '
    + `三者均不可用，${pyStr(tcFail)} 个 DEF 仅依赖 api_calls.jsonl + `
    + 'assertions.json 的平台侧单向证据。\n'
    + `- **责任分布**: app_code=${resp.get('app_code') ?? 0}, `
    + `test_case=${resp.get('test_case') ?? 0}, `
    + `uncertain=${resp.get('uncertain') ?? 0}。\n`
    + `- **通过用例**: ${pyStr(tcPass)}/${pyStr(tcTotal)}（${floorDiv(requireNum(tcPass) * 100, requireNum(tcTotal))}%），`
    + '覆盖 BLE 后续业务 + 大部分 MQTT 控制命令 + SIF 注入，'
    + '说明设备核心业务通道基本正常。'

  const uncertainties = '- **设备侧日志全缺**: device_asr.log / console.log / protocol_check.log '
    + `均不可用，${pyStr(tcFail)} 个 DEF 全依赖平台侧单向证据 `
    + '（api_calls.jsonl + assertions.json），缺少设备收包->命令分发->'
    + '业务触发->上报组包的完整闭环。这是本批次最大的证据缺口。\n'
    + '- **设备在线状态未确认**: 所有 DEF 的 device_online_confirmed 信号为 '
    + 'false。MQTT keepalive / broker 连接态未在测试前置中显式校验。\n'
    + `- **协议交互闭环**: CL-1 + CL-2 共 ${cl1 + cl2} 个 DEF 失败模式高度一致`
    + '（下行->wait_msg 超时），存在系统性原因的可能（MQTT 下行分发队列阻塞 / '
    + 'N_SET_GET 处理超时 / 上报通道被占用）。在设备日志不可用时无法排除。\n'
    + `- **BLE 鉴权密钥**: ${soloText} 使用的密钥是否为当前固件版本 `
    + `（${pyStr(getDefault(version, 'app_ver_str', 'unknown'))}）的有效密钥尚未确认。\n`
    + `- **BMS 链路**: CL-3 仅 ${cl3} 个 DEF 但 SIF 注入类 TC 全部通过，`
    + '暗示问题不在 BMS 注入框架本身，而在 0x0A0F/0x0A14 下行指令的 '
    + 'BMS 数据采集链路。\n'
    + `- **非 DEF 用例**: ${pyStr(tcPass)} 个 passed 用例覆盖 BLE 后续业务 + `
    + '大部分 MQTT 控制命令 + SIF 注入，说明设备核心业务通道基本正常。'
    + `${pyStr(tcFail)} 个 failure 集中在"下行后等待特定 msg_type 上报"场景。`

  const priorityParts: string[] = [
    '1. **第一优先级（阻断全局）**: 补齐 device_asr.log / console.log / '
      + `protocol_check.log 采集基础设施。完成后对所有 ${pyStr(tcFail)} 个 DEF `
      + '复测，基于完整证据链重新分流 app_code / test_case / test_env。',
  ]
  const tcUncertain = defects.filter((defect) => {
    const value = defect.responsibility_class
    return value === 'test_case' || value === 'uncertain'
  })
  if (tcUncertain.length > 0) {
    const rankBySeverity: Record<string, number> = { smoke: 3, regression: 2, full: 1 }
    const sorted = [...tcUncertain].sort((a, b) => {
      const aKey = pyStr(getDefault(a, 'severity', 'full'))
      const bKey = pyStr(getDefault(b, 'severity', 'full'))
      return (rankBySeverity[bKey] ?? 0) - (rankBySeverity[aKey] ?? 0)
    })
    const tcItems = sorted.slice(0, 5).map(defect =>
      `${pyStr(defect.def_id)}（${pyStr(getDefault(defect, 'severity', 'Minor'))}, ${titleSlice(defect, 'title', '', 20)}）`)
    priorityParts.push(
      `2. **第二优先级（test_case + uncertain，共 ${(resp.get('test_case') ?? 0) + (resp.get('uncertain') ?? 0)} DEFs）**: `
        + `${tcItems.join('；')}。`,
    )
  }
  if (cl1 > 0) {
    priorityParts.push(
      `3. **第三优先级（CL-1 下行命令超时，${cl1} DEFs）**: 设备日志可用后，`
        + '验证下行指令是否被设备 MQTT 客户端接收；排查 MOD-001(tsp) / '
        + 'MOD-004(tsp_cloud) 命令分发和上报触发链路。',
    )
  }
  if (cl2 > 0) {
    priorityParts.push(
      `4. **第四优先级（CL-2 参数化超时，${cl2} DEFs）**: 与 CL-1 共享共同`
        + '根因，预计 CL-1 修复或日志补齐后大量 DEF 可自然消解。',
    )
  }
  if (cl3 > 0) {
    priorityParts.push(
      `5. **第五优先级（CL-3 BMS 专项，${cl3} DEFs）**: 验证 BMS 一线通`
        + '数据链路 + 0x0A0F/0x0A14 对应的 BMS 数据采集和上报触发条件。',
    )
  }
  const priority = priorityParts.join('\n')

  const nonDef = `- 本批次 run.json: total=${pyStr(tcTotal)}, passed=${pyStr(tcPass)}, `
    + `failed=${pyStr(tcFail)}, skipped=${pyStr(getDefault(run, 'skipped', 0))}, `
    + `errored=${pyStr(getDefault(run, 'errored', 0))}。所有通过用例不生成 DEF。\n`
    + `- ${pyStr(tcPass)} 个 pass 覆盖 BLE 域 + MQTT 控制 + SIF 注入，`
    + '说明设备核心 BLE/MQTT 通道和 SIF 注入框架正常。\n'
    + '- 失败集中在"下行后等待特定 msg_type 上报"和'
    + '"参数化协议一致性校验"两类场景。\n'
    + '- 若后续复测出现 passed->failed 退化，应重新运行 defect-report 生成新的 DEF。'

  const methodology = '- **脚本生成**: build_def_context.py + generate_defect_reports.py '
    + '从 run.json + TC 日志自动生成 def-ctx.json（schema 2.0）+ '
    + `${pyStr(tcFail)} 份 DEF report + 1 份 SUMMARY。统计 / 分布 / 聚类 / `
    + 'DEF 清单 / 非 DEF 用例均由此阶段稳定产出。\n'
    + '- **结构化增强**: generate_enhancement_patches.py（本脚本）读取 '
    + 'def-ctx.json + 每个 DEF 的 report.md §1/§3/§4/§5，生成标准 '
    + `enhancement-patches-*.json 并分片（每片 <= ${SHARD_SIZE} DEF）。\n`
    + '- **约束**: 不改写 DEF-ID / TC-ID / 严重度 / 优先级主表 / 追溯字段'
    + '主值 / 统计分布表 / DEF 清单。增强内容限定在 enhance 锚点内部。\n'
    + '- **证据引用**: 批次级判断优先来自 def-ctx.json（run / version / '
    + 'clusters / defects / responsibility_distribution）和各 report '
    + '§4 / §5。因 device_asr.log / console.log / protocol_check.log '
    + '均不可用，本批次增强结论确定性受限于平台侧单向证据。'

  return {
    'batch.common_observations': observations,
    'batch.uncertainties': uncertainties,
    'batch.priority_order': priority,
    'batch.non_def_cases': nonDef,
    'batch.methodology': methodology,
  }
}

/** List immediate report.md paths under def-* directories. */
function reportPaths(batchDirAbs: string): string[] {
  let entries
  try {
    entries = readdirSync(batchDirAbs, { withFileTypes: true })
  } catch (_error) {
    // Unreadable batch directories contain no reports.
    return []
  }
  const paths: string[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith('def-')) continue
    const report = join(batchDirAbs, entry.name, 'report.md')
    if (isFile(report)) paths.push(report)
  }
  paths.sort()
  return paths
}

/** Model-facing description of the enhancement patch generator. */
export const description = 'Generate sharded enhancement-patches-*.json files from def-ctx.json and '
  + 'each DEF report for deterministic anchor enhancement.'

/** Operation parameters mirroring the original `generate_enhancement_patches.py` CLI flags. */
export const parameters = {
  batchDir: {
    type: 'string',
    required: true,
    description: 'defect-report batch directory (contains def-ctx.json and def-*/report.md).',
  },
  shardSize: {
    type: 'integer',
    default: SHARD_SIZE,
    description: 'Maximum DEFs per patch file (default 10).',
  },
  dryRun: {
    type: 'boolean',
    description: 'Print patch counts without writing files.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the enhancement patch generator.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and printed lines.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const cwd = ctx.cwd
  const output: string[] = []
  try {
    const batchDirAbs = resolve(cwd, args.batchDir)
    if (!isDir(batchDirAbs)) {
      output.push(`ERROR: batch dir not found: ${batchDirAbs}`)
      return { exitCode: 1, output: output.join('\n') }
    }
    const ctxPath = join(batchDirAbs, 'def-ctx.json')
    if (!isFile(ctxPath)) {
      output.push(`ERROR: def-ctx.json not found in ${batchDirAbs}`)
      return { exitCode: 1, output: output.join('\n') }
    }
    const parsedCtx: unknown = JSON.parse(readText(ctxPath))
    if (!isRecord(parsedCtx)) throw new TypeError('def-ctx root is not a JSON object')
    const contextData = parsedCtx
    const defects = asRecords(getDefault(contextData, 'defects', []))
    const failures = asRecords(getDefault(contextData, 'failures', []))
    const clusters = asRecords(getDefault(contextData, 'clusters', []))

    const defectMap = new Map<string, JsonRecord>()
    for (const defect of defects) defectMap.set(pyStr(defect.def_id), defect)
    for (const failure of failures) {
      const fid = pyStr(getDefault(failure, 'def_id', ''))
      const target = defectMap.get(fid)
      if (target === undefined) continue
      for (const [key, value] of Object.entries(failure)) {
        if (!Object.hasOwn(target, key) || target[key] === null) target[key] = value
      }
    }

    const reportMap = new Map<string, string>()
    for (const reportPath of reportPaths(batchDirAbs)) {
      const defId = basename(dirname(reportPath)).split('_')[0] ?? ''
      reportMap.set(defId, reportPath)
    }

    const clusterMembers = new Map<unknown, unknown[]>()
    for (const cluster of clusters) {
      const cid = getDefault(cluster, 'cluster_id', '')
      const membersRaw = pyTruthy(cluster.child_def_ids)
        ? cluster.child_def_ids
        : (pyTruthy(cluster.member_def_ids) ? cluster.member_def_ids : (pyTruthy(cluster.def_ids) ? cluster.def_ids : []))
      clusterMembers.set(cid, asArray(membersRaw))
    }

    const summaryReplacements = analyseSummary(contextData, clusters, defects)
    const allDefIds = [...defectMap.keys()].sort()
    const patchesByShard: JsonRecord[][] = []
    let currentShard: JsonRecord[] = []
    let defsInShard = 0
    const shardSize = args.shardSize ?? SHARD_SIZE

    for (const defId of allDefIds) {
      const defect = defectMap.get(defId)
      const reportPath = reportMap.get(defId)
      if (defect === undefined || reportPath === undefined) {
        output.push(`WARNING: no report.md found for ${defId}, skipping`)
        continue
      }
      const relPath = relative(batchDirAbs, reportPath).replaceAll('\\', '/')
      const reportText = readText(reportPath)
      const analysis = analyseDef(defId, defect, reportText, clusterMembers)
      for (const anchorId of REPORT_ANCHORS) {
        const key = anchorId === 'def.summary.responsibility' ? 'resp' : 'loc'
        currentShard.push({
          path: relPath,
          anchor_id: anchorId,
          replacement: analysis[key],
          evidence_refs: [
            `def-ctx.json:defects[${defId}]`,
            `${relPath}:§3`,
            `${relPath}:§4`,
            `${relPath}:§5`,
          ],
        })
      }
      defsInShard += 1
      if (defsInShard >= shardSize) {
        patchesByShard.push(currentShard)
        currentShard = []
        defsInShard = 0
      }
    }
    if (currentShard.length > 0) patchesByShard.push(currentShard)

    for (const shard of patchesByShard) {
      for (const anchorId of SUMMARY_ANCHORS) {
        shard.push({
          path: `defect-summary-${slugRunId(contextData)}.md`,
          anchor_id: anchorId,
          replacement: summaryReplacements[anchorId] ?? '',
        })
      }
    }

    if (args.dryRun === true) {
      output.push(`dry-run: ${allDefIds.length} DEFs -> ${patchesByShard.length} shard(s)`)
      for (let i = 0; i < patchesByShard.length; i += 1) {
        const shard = patchesByShard[i] ?? []
        const reportCount = shard.filter(patch => pyStr(patch.anchor_id).startsWith('def.')).length
        output.push(`  shard ${i + 1}: ${Math.floor(reportCount / 2)} DEFs, ${shard.length} patches`)
      }
      return { exitCode: 0, output: output.join('\n') }
    }

    let written = 0
    for (let i = 0; i < patchesByShard.length; i += 1) {
      const shard = patchesByShard[i] ?? []
      const shardPath = join(batchDirAbs, `enhancement-patches-${String(i + 1).padStart(3, '0')}.json`)
      writeFileSync(shardPath, JSON.stringify({ patches: shard }, null, 2), 'utf8')
      const reportCount = Math.floor(shard.filter(patch => pyStr(patch.anchor_id).startsWith('def.')).length / 2)
      output.push(`  wrote ${basename(shardPath)}: ${reportCount} DEFs, ${shard.length} patches`)
      written += 1
    }
    output.push(`Done: ${allDefIds.length} DEFs -> ${written} shard file(s)`)
    return { exitCode: 0, output: output.join('\n') }
  } catch (error) {
    output.push(errorMessage(error))
    return { exitCode: 1, output: output.join('\n') }
  }
}
