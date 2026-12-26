/**
 * Remote test-rig diagnostics through the MCP HTTP interface (health, broker history,
 * command/param probes, device logs, and ASR network state).
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/coding-do/remote-diag
 */

import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { pyStr } from '../../core/plan-io.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

type JsonMap = Record<string, unknown>

/** Convert a JSON value to a display string with a fallback for nullish values. */
function text(value: unknown, fallback = '?'): string {
  if (value === null || value === undefined) return fallback
  return typeof value === 'string' ? value : pyStr(value)
}

/** Extract an environment variable value, treating empty strings as absent. */
function fromEnv(name: string): string | undefined {
  const value = (process.env[name] ?? '').trim()
  return value || undefined
}

/** Perform an HTTP JSON request and mirror the script's error-object results. */
async function requestJson(
  method: string,
  url: string,
  body?: unknown,
  timeoutSeconds = 15,
): Promise<JsonMap> {
  const headers: Record<string, string> = {}
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  try {
    const init: RequestInit = {
      method,
      headers,
      signal: AbortSignal.timeout(timeoutSeconds * 1000),
    }
    if (body !== undefined) init.body = JSON.stringify(body)
    const response = await fetch(url, init)
    const text = await response.text()
    if (!response.ok) return { _http_error: response.status, _body: text.slice(0, 200) }
    try {
      const parsed: unknown = JSON.parse(text)
      return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
        ? parsed as JsonMap
        : { _value: parsed }
    } catch (_error) {
      return { _error: `invalid JSON response: ${text.slice(0, 200)}` }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { _error: message.slice(0, 200) }
  }
}

/** POST to the MCP host port 10000. */
function post(host: string, path: string, body?: unknown, timeout = 15): Promise<JsonMap> {
  return requestJson('POST', `http://${host}:10000${path}`, body, timeout)
}

/** GET a URL. */
function get(url: string, timeout = 15): Promise<JsonMap> {
  return requestJson('GET', url, undefined, timeout)
}

/** Read a nested object field as a record. */
function record(value: unknown): JsonMap {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as JsonMap
    : {}
}

/** Read an array field as an array of unknown items. */
function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

/** Sleep for a number of seconds while respecting cancellation. */
async function sleep(seconds: number, signal?: AbortSignal): Promise<void> {
  if (seconds <= 0) return
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      resolvePromise()
    }, seconds * 1000)
    if (signal !== undefined) {
      signal.addEventListener('abort', () => {
        clearTimeout(timer)
        rejectPromise(new Error('aborted'))
      }, { once: true })
    }
  })
}

/** Shared diagnostic arguments. */
interface DiagArgs {
  host: string
  broker: string
  imei: string
  limit: number
  loginAfter: number
}

/** Probe MCP health and capabilities. */
async function cmdHealth(args: DiagArgs): Promise<ScriptResult> {
  const data = await get(`http://${args.host}:10000/health`)
  if ('_error' in data || '_http_error' in data) {
    const out = `❌ MCP ${args.host} 不可达: ${JSON.stringify(data)}`
    return { exitCode: 1, output: out, data }
  }
  const caps = list(data.capabilities)
  const lines = [`✅ MCP ${args.host} 在线，${caps.length} capabilities:`]
  for (const cap of caps) {
    const item = record(cap)
    lines.push(`  - ${text(item.name)} (${text(item.type)})`)
  }
  return { exitCode: 0, output: lines.join('\n'), data }
}

/** Read broker-side uplink history for a message type. */
async function cmdMsgHistory(args: DiagArgs, msgType: string): Promise<ScriptResult> {
  const url = `http://${args.broker}/api/logs/${args.imei}?msg_type=${msgType}&limit=${args.limit}`
  const data = await get(url)
  let logs = Array.isArray(data.data) ? data.data : list(data.logs)
  if (logs.length === 0 && typeof data.data === 'object' && data.data !== null && !Array.isArray(data.data)) {
    logs = list(record(data.data).logs)
  }
  const lines = [`=== broker ${msgType} 历史（${args.imei}）返回 ${logs.length} 条 ===`]
  for (const item of logs.slice(0, args.limit)) {
    const entry = record(item)
    const ts = entry.created_at ?? entry.datetime ?? '?'
    lines.push(`  ${text(ts)}  id=${text(entry.id)}`)
  }
  if (logs.length === 0) lines.push('  （无记录 — 设备确实没发该 msg_type，硬证据）')
  return { exitCode: 0, output: lines.join('\n'), data: { logs } }
}

/** Send 0A15 and verify broker LOGIN evidence appears. */
async function cmdSend0a15(args: DiagArgs, signal?: AbortSignal): Promise<ScriptResult> {
  const before = await get(`http://${args.broker}/api/logs/${args.imei}?msg_type=LOGIN&limit=1`)
  const beforeLogs = list(before.logs)
  const firstBefore = record(beforeLogs[0])
  const beforeId = typeof firstBefore.id === 'number' ? firstBefore.id : 0
  const response = await post(args.host, '/api/tl_mqtt/cmd', {
    cmd_hex: '0A15',
    wait_reply: true,
    timeout: 20,
    require_data: true,
  }, 30)
  const responseData = record(response.data)
  const downlinkResult = record(responseData.downlink_result)
  const sent = downlinkResult.success
  const lines = [
    `0A15 下发: downlink_sent=${text(responseData.downlink_sent, 'None')} success=${text(sent, 'None')}`,
    `  reply_msg_type=${text(responseData.reply_msg_type, 'None')}（设备直接回包；LOGIN 应答可能走 broker）`,
  ]
  await sleep(args.loginAfter, signal)
  const after = await get(`http://${args.broker}/api/logs/${args.imei}?msg_type=LOGIN&limit=${args.loginAfter}`)
  const logs = list(after.logs)
  const fresh = logs.filter((item) => {
    const id = record(item).id
    return (typeof id === 'number' ? id : 0) > beforeId
  })
  lines.push(`  下发后 broker 新增 LOGIN: ${fresh.length} 条`)
  for (const item of fresh) {
    const entry = record(item)
    lines.push(`    ${text(entry.created_at, 'None')}  id=${text(entry.id, 'None')}`)
  }
  if (fresh.length > 0) {
    lines.push('✅ 0A15→LOGIN 通：设备已 AUTH + CMD topic 订阅 + LOGIN 回包链路全通')
  } else {
    lines.push('❌ 0A15 无 LOGIN 应答：可能 not-authed 或 CMD 链路断（再用 terminal_log 看 \'CMD recv cmd=0x0A15\' 是否到设备）')
  }
  return { exitCode: 0, output: lines.join('\n'), data: { response, new_login: fresh } }
}

/** Send param_set and verify N_SET_GETINFO evidence appears. */
async function cmdSendParam(
  args: DiagArgs,
  paramName: string,
  value: string,
  signal?: AbortSignal,
): Promise<ScriptResult> {
  const before = await get(`http://${args.broker}/api/logs/${args.imei}?msg_type=N_SET_GETINFO&limit=1`)
  const firstBefore = record(list(before.logs)[0])
  const beforeId = typeof firstBefore.id === 'number' ? firstBefore.id : 0
  const response = await post(args.host, '/api/tl_mqtt/param_set', {
    params: [{ name: paramName, value }],
    wait_reply: true,
    timeout: 20,
    require_data: true,
  }, 30)
  const data = record(response.data)
  const lines = [
    `param_set ${paramName}=${value}: downlink=${text(data.downlink_sent, 'None')} reply=${text(data.reply_msg_type, 'None')}`,
  ]
  await sleep(args.loginAfter, signal)
  const after = await get(`http://${args.broker}/api/logs/${args.imei}?msg_type=N_SET_GETINFO&limit=${args.loginAfter}`)
  const logs = list(after.logs)
  const fresh = logs.filter((item) => {
    const id = record(item).id
    return (typeof id === 'number' ? id : 0) > beforeId
  })
  lines.push(`  下发后 broker 新增 N_SET_GETINFO: ${fresh.length} 条`)
  if (fresh.length > 0) {
    lines.push('✅ N_SET_GET 链路通：设备收到 param_set 并回包')
  } else {
    lines.push('❌ 无 N_SET_GETINFO 回包：N_SET_GET topic 未到设备（订阅问题）或收到没回（publish 问题）')
    lines.push('   下一步：terminal_log 看 \'N_SET_GET\' 关键字，或加 LOG_INFO 在 handle_n_set_get 入口 + flash 复测')
  }
  return { exitCode: 0, output: lines.join('\n'), data: { response, new_logs: fresh } }
}

/** Read device application logs filtered by keyword. */
async function cmdDeviceLog(args: DiagArgs, keyword: string): Promise<ScriptResult> {
  const data = await post(args.host, '/api/terminal_log/read_logs', {
    keyword,
    limit: args.limit,
  }, 15)
  const payload = record(data.data)
  const logs = list(payload.logs)
  const total = payload.total ?? 0
  const lines = [`=== terminal_log keyword='${keyword}' total=${text(total, '0')} 返回 ${logs.length} ===`]
  for (const item of logs.slice(0, args.limit)) {
    const entry = record(item)
    lines.push(`  ${text(entry.datetime).slice(0, 19)}  ${text(entry.line, '').slice(0, 160)}`)
  }
  if (logs.length === 0) {
    lines.push('  （无匹配；注意：代码成功路径常不打 LOG_INFO，不能据此判断\'没收到/没执行\'）')
  }
  return { exitCode: 0, output: lines.join('\n'), data: { logs, total } }
}

/** Diagnose ASR cellular modem network state. */
async function cmdAsrNet(args: DiagArgs, signal?: AbortSignal): Promise<ScriptResult> {
  const connect = await post(args.host, '/api/log_serial/connect', {}, 10)
  const connectData = record(connect.data)
  const lines = [`log_serial connect: ${text(connectData.port)} ${text(connectData.baudrate)}`]
  await sleep(1, signal)
  const chunks: string[] = []
  for (let i = 0; i < 8; i += 1) {
    const read = await post(args.host, '/api/log_serial/read', {}, 5)
    const result = record(read.data).result
    if (typeof result === 'string' && result.length > 0) chunks.push(result)
    await sleep(0.5, signal)
  }
  let raw = chunks.join('')
  try {
    const cleaned = raw.replaceAll(' ', '').replaceAll('\n', '').replaceAll('\r', '')
    if (cleaned.length > 40 && /^[0-9a-fA-F]+$/.test(cleaned.slice(0, 40))) {
      raw = Buffer.from(cleaned, 'hex').toString('utf8')
    }
  } catch (_error) {
    // Non-hex responses are displayed as-is.
    void _error
  }
  lines.push('=== ASR AT 响应（网络层）===')
  for (const keyword of ['+CSQ', '+CEREG', '+CPIN', '+CGATT']) {
    for (const line of raw.split(/\r\n|[\n\r]/)) {
      if (line.includes(keyword)) {
        lines.push(`  ${line.trim().slice(0, 100)}`)
        break
      }
    }
  }
  lines.push('（+CSQ rssi≥20=良好，+CEREG: 5,1=LTE 注册成功，+CPIN: READY=SIM OK；网络正常时重连是应用层问题）')
  return { exitCode: 0, output: lines.join('\n'), data: { raw } }
}

/** Model-facing description of the remote diagnostic helper. */
export const description = 'Diagnose a remote test-rig device via the MCP HTTP interface: '
  + 'health, 0A15 login probe, param_set probe, broker history, device logs, or ASR network status.'

/** Operation parameters mirroring the original `remote_diag.py` CLI flags. */
export const parameters = {
  host: { type: 'string', description: 'MCP host; defaults to REMOTE_DIAG_HOST.' },
  broker: { type: 'string', description: 'Broker web host:port; defaults to REMOTE_DIAG_BROKER.' },
  imei: { type: 'string', description: 'Device IMEI; defaults to REMOTE_DIAG_IMEI.' },
  health: { type: 'boolean', description: 'Check MCP health and capabilities.' },
  send0a15: { type: 'boolean', description: 'Send 0A15 and check broker LOGIN evidence.' },
  sendParam: {
    type: 'array',
    items: { type: 'string' },
    description: 'Two values NAME VALUE for a param_set probe.',
  },
  msgHistory: { type: 'string', description: 'Broker-side uplink history for this msg_type.' },
  deviceLog: { type: 'string', description: 'Device application log keyword filter.' },
  asrNet: { type: 'boolean', description: 'Diagnose ASR 4G modem network state.' },
  limit: { type: 'integer', description: 'Returned entry limit; defaults to 5.' },
  loginAfter: { type: 'integer', description: 'Seconds to wait before checking broker evidence; defaults to 5.' },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the remote diagnostic helper through the skill tool contract.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and printed diagnostic output.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const host = args.host ?? fromEnv('REMOTE_DIAG_HOST')
  const broker = args.broker ?? fromEnv('REMOTE_DIAG_BROKER')
  const imei = args.imei ?? fromEnv('REMOTE_DIAG_IMEI')
  for (const [opt, env, value] of [
    ['--host', 'REMOTE_DIAG_HOST', host],
    ['--broker', 'REMOTE_DIAG_BROKER', broker],
    ['--imei', 'REMOTE_DIAG_IMEI', imei],
  ] as const) {
    if (value === undefined) {
      return {
        exitCode: 2,
        output: `${opt} 未提供：工装地址/设备标识不随包分发默认值，请传参或设置环境变量 ${env}`,
      }
    }
  }
  const modeCount = [
    args.health === true,
    args.send0a15 === true,
    args.sendParam !== undefined,
    args.msgHistory !== undefined,
    args.deviceLog !== undefined,
    args.asrNet === true,
  ].filter(Boolean).length
  if (modeCount !== 1) {
    return { exitCode: 2, output: '选择一个诊断模式：--health / --send-0a15 / --send-param / --msg-history / --device-log / --asr-net' }
  }
  const diag: DiagArgs = {
    host: host as string,
    broker: broker as string,
    imei: imei as string,
    limit: args.limit ?? 5,
    loginAfter: args.loginAfter ?? 5,
  }
  if (args.health) return cmdHealth(diag)
  if (args.send0a15) return cmdSend0a15(diag, ctx.signal)
  if (args.sendParam !== undefined) {
    if (args.sendParam.length !== 2) return { exitCode: 2, output: '--send-param 需要 NAME VALUE 两个参数' }
    return cmdSendParam(diag, args.sendParam[0] ?? '', args.sendParam[1] ?? '', ctx.signal)
  }
  if (args.msgHistory !== undefined) return cmdMsgHistory(diag, args.msgHistory)
  if (args.deviceLog !== undefined) return cmdDeviceLog(diag, args.deviceLog)
  return cmdAsrNet(diag, ctx.signal)
}
