/**
 * Remote HTTP OTA firmware flasher: locate/upload .mimgx firmware, stream SSE
 * flash events, probe MQTT liveness, and verify post-flash device version.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/sqt-auto-test/ota-flash
 */

import { readFileSync, writeFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  errorMessage,
  isFile,
  isRecord,
  pyList,
  pyPosix,
  pyRepr,
  pyStr,
  pyTruthy,
  pythonCommand,
  readTextUtf8,
  recordOrEmpty,
  runCommand,
  sleep,
  splitLines,
  statOrNull,
  valueOr,
} from './common.ts'
import type { JsonObject } from './common.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Measured width of the 0x02 firmware version field. */
const VER_FIELD_LEN = 20

/** Default success keywords used when the service returns none. */
const DEFAULT_SUCCESS_KEYWORDS = ['Download image success', 'Everything is Ok', 'Download end']

/** Model-facing description of the OTA flashing operation. */
export const description = 'Flash .mimgx firmware to a remote OTA bench over HTTP: upload firmware, stream SSE '
  + 'flash events and match success keywords, optionally assert target IMEI, verify MQTT liveness, and verify post-flash APP_VERSION.'

/** Operation parameters mirroring the original `ota_flash.py` CLI flags. */
export const parameters = {
  server: {
    type: 'string',
    description: 'OTA service base URL; falls back to OTA_SERVER then profiles/devices.yaml.',
  },
  firmware: {
    type: 'string',
    description: 'Local .mimgx firmware path (mutually exclusive with useRemote).',
  },
  useRemote: {
    type: 'string',
    description: 'Existing firmware file name on the remote bench (skips upload).',
  },
  uploadName: {
    type: 'string',
    description: 'Remote file name used when uploading; defaults to local basename.',
  },
  imei: {
    type: 'string',
    description: 'Device IMEI / MQTT deviceId for online and version verification.',
  },
  assertImei: {
    type: 'string',
    description: 'Pre-flash target deviceId assertion; mismatch exits 3 without flashing.',
  },
  mqttBase: {
    type: 'string',
    description: 'OTA MQTT service base URL; defaults to server.',
  },
  verifyOnline: {
    type: 'boolean',
    description: 'Poll MQTT devices after flashing to confirm the device is online.',
  },
  verifyWait: {
    type: 'integer',
    default: 90,
    description: 'Maximum seconds to wait for online/version verification.',
  },
  flashTimeout: {
    type: 'integer',
    default: 600,
    description: 'SSE flash stream timeout in seconds.',
  },
  dryRun: {
    type: 'boolean',
    description: 'Run pre-checks and upload only; skip the actual flash.',
  },
  verifyVersion: {
    type: 'boolean',
    description: 'Verify the post-flash 0x02 uplink contains APP_VERSION.',
  },
  appVerHeader: {
    type: 'string',
    description: 'Header containing #define APP_VERSION; defaults to project/source/app_src/config/app_version.h.',
  },
  autoVersion: {
    type: 'boolean',
    description: 'Inject app_src git short hash into APP_VERSION, build, upload, flash, and verify.',
  },
  keepVersion: {
    type: 'boolean',
    description: 'With autoVersion, keep the injected APP_VERSION instead of restoring it.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Mutable console sink for one invocation. */
type LogSink = (line: string) => void

/** Parse a hostname the way Python `urlparse(...).hostname` does (only with a scheme). */
function urlHostname(value: string): string {
  if (!value.includes('://')) return ''
  try {
    return new URL(value).hostname
  } catch (_error) {
    return ''
  }
}

/** Read a YAML value line with the original simplified regular expression. */
function parseYamlValueLine(line: string): [string, string] | null {
  const match = /^\s*([A-Za-z_]+):\s*"?([^"#]+)"?/.exec(line)
  if (match === null) return null
  return [(match[1] ?? '').trim(), (match[2] ?? '').trim()]
}

/** Resolve the build_check script with the original three-level candidate order. */
function resolveBuildScript(cwd: string): string {
  const candidates = [
    process.env['OTA_BUILD_SCRIPT'],
    resolve(cwd, '.agents', 'skills', '编译验证技能', 'scripts', 'build_check.py'),
    resolve(cwd, '.claude', 'skills', '编译验证技能', 'scripts', 'build_check.py'),
  ]
  for (const candidate of candidates) {
    if (candidate !== undefined && candidate.length > 0 && isFile(candidate)) return candidate
  }
  return candidates[candidates.length - 1] ?? ''
}

/** Get the first five characters of the app_src git short hash. */
function gitShort5(appSrcDir: string): string | null {
  const result = runCommand(['git', '-C', appSrcDir, 'rev-parse', '--short=7', 'HEAD'], { timeoutSeconds: 10 })
  if (result.rc === 0) {
    const value = result.stdout.trim().slice(0, 5)
    return value.length > 0 ? value : null
  }
  return null
}

/** Replace the leading version segment of APP_VERSION with git5. */
function injectAppVer(
  headerDisplay: string,
  git5: string,
  cwd: string,
  log: LogSink,
): [string | null, string | null] {
  const headerAbs = resolve(cwd, headerDisplay)
  let txt: string
  try {
    txt = readTextUtf8(headerAbs)
  } catch (error) {
    log(`ERROR: 读不到版本头 ${headerDisplay}: ${errorMessage(error)}`)
    return [null, null]
  }
  const match = /(#\s*define\s+APP_VERSION\s+")([^"]+)(")/.exec(txt)
  if (match === null) {
    log(`ERROR: ${headerDisplay} 中未找到 #define APP_VERSION`)
    return [null, null]
  }
  const orig = match[2] ?? ''
  const replaced = orig.replace(/^[^-]+/, git5)
  if (replaced === orig) {
    log(`⚠ 注入后版本未变化（首段已是 ${git5}?）：${orig}`)
  }
  const start = match.index + (match[1]?.length ?? 0)
  const newText = txt.slice(0, start) + replaced + txt.slice(start + orig.length)
  writeTextPreserve(headerAbs, newText)
  return [orig, replaced]
}

/** Restore APP_VERSION to the original string. */
function restoreAppVer(headerDisplay: string, origStr: string, cwd: string): void {
  let txt: string
  try {
    txt = readTextUtf8(resolve(cwd, headerDisplay))
  } catch (_error) {
    return
  }
  const match = /(#\s*define\s+APP_VERSION\s+")([^"]+)(")/.exec(txt)
  if (match === null) return
  const start = match.index + (match[1]?.length ?? 0)
  const newText = txt.slice(0, start) + origStr + txt.slice(start + (match[2]?.length ?? 0))
  writeTextPreserve(resolve(cwd, headerDisplay), newText)
}

/** Write text without line-ending translation. */
function writeTextPreserve(path: string, text: string): void {
  writeFileSync(path, text, 'utf8')
}

/** Run build_check.py --build-all and return success plus output tail. */
function runBuild(buildScript: string, cwd: string, log: LogSink, timeoutSeconds = 900): [boolean, string] {
  log(`\n===== 编译固件（${buildScript} --build-all）=====`)
  const result = runCommand([pythonCommand(), buildScript, '--build-all'], { cwd, timeoutSeconds })
  if (result.timedOut) return [false, `编译超时（>${timeoutSeconds}s）`]
  const out = result.stdout + result.stderr
  const tail = splitLines(out).slice(-25).join('\n')
  if (result.rc !== 0) return [false, `build_check 退出码 ${result.rc}\n${tail}`]
  log('  编译完成（退出码 0）')
  return [true, tail]
}

/** Resolve an IMEI from profiles/devices.yaml by matching the server host. */
function resolveImeiByHost(server: string, yamlPath: string): string | null {
  let txt: string
  try {
    txt = readTextUtf8(yamlPath)
  } catch (_error) {
    return null
  }
  const host = (urlHostname(server) || server || '').trim()
  let cur: JsonObject = {}
  let imei: string | null = null
  for (const raw of splitLines(txt)) {
    const line = raw.trimEnd()
    if (line.length === 0 || line.trimStart().startsWith('#')) continue
    if (/^\S/.test(line) && line.endsWith(':')) {
      if (cur['host_match'] === true && typeof cur['imei'] === 'string') imei = cur['imei']
      cur = { name: line.slice(0, -1) }
      continue
    }
    const parsed = parseYamlValueLine(line)
    if (parsed === null) continue
    const [key, value] = parsed
    if (key === 'imei') cur['imei'] = value
    else if (key === 'mcp_base' || key === 'relay_host') {
      if (value === host) cur['host_match'] = true
    }
  }
  if (cur['host_match'] === true && typeof cur['imei'] === 'string') imei = cur['imei']
  return imei
}

/** Resolve the OTA server from the first bench block in profiles/devices.yaml. */
function resolveServerFromYaml(yamlPath: string): string | null {
  let txt: string
  try {
    txt = readTextUtf8(yamlPath)
  } catch (_error) {
    return null
  }
  const firstBlock: JsonObject = {}
  for (const raw of splitLines(txt)) {
    const line = raw.trimEnd()
    if (line.length === 0 || line.trimStart().startsWith('#')) continue
    if (/^\S/.test(line) && line.endsWith(':')) {
      if (Object.keys(firstBlock).length > 0) break
      continue
    }
    const parsed = parseYamlValueLine(line)
    if (parsed === null) continue
    firstBlock[parsed[0]] = parsed[1]
  }
  for (const key of ['ota_server', 'ota']) {
    const value = firstBlock[key]
    if (typeof value === 'string' && value.length > 0) {
      return value.includes('://') ? value : `http://${value}`
    }
  }
  const base = firstBlock['mcp_base']
  if (typeof base === 'string' && base.length > 0) {
    try {
      const url = new URL(base.includes('://') ? base : `http://${base}`)
      return `http://${url.hostname.length > 0 ? url.hostname : 'None'}:18000`
    } catch (_error) {
      return null
    }
  }
  return null
}

/** GET /api/ota/status. */
async function otaStatus(server: string, timeoutSeconds = 10): Promise<JsonObject> {
  const response = await fetch(`${server}/api/ota/status`, { signal: AbortSignal.timeout(timeoutSeconds * 1000) })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const parsed: unknown = await response.json()
  if (!isRecord(parsed)) throw new Error('OTA status response is not an object')
  return parsed
}

/** POST /api/ota/upload as multipart form data. */
async function uploadFirmware(
  server: string,
  fwPath: string,
  uploadName: string | undefined,
  cwd: string,
  timeoutSeconds = 180,
): Promise<JsonObject> {
  const name = uploadName !== undefined && uploadName.length > 0 ? uploadName : basename(fwPath)
  const bytes = readFileSync(resolve(cwd, fwPath))
  const form = new FormData()
  form.append('file', new Blob([new Uint8Array(bytes)], { type: 'application/octet-stream' }), name)
  const response = await fetch(`${server}/api/ota/upload`, {
    method: 'POST',
    body: form,
    signal: AbortSignal.timeout(timeoutSeconds * 1000),
  })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const parsed: unknown = await response.json()
  if (!isRecord(parsed)) throw new Error('OTA upload response is not an object')
  return parsed
}

/** Iterate SSE lines from a fetch response body. */
async function* streamLines(response: Response): AsyncGenerator<string> {
  if (response.body === null) return
  const decoder = new TextDecoder('utf-8')
  const reader = response.body.getReader()
  let pending = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      pending += decoder.decode(value, { stream: true })
      let index = pending.indexOf('\n')
      while (index >= 0) {
        let line = pending.slice(0, index)
        if (line.endsWith('\r')) line = line.slice(0, -1)
        pending = pending.slice(index + 1)
        yield line
        index = pending.indexOf('\n')
      }
    }
    pending += decoder.decode()
    if (pending.length > 0) {
      if (pending.endsWith('\r')) pending = pending.slice(0, -1)
      yield pending
    }
  } finally {
    reader.releaseLock()
  }
}

/** Trigger O-04 streaming flash and evaluate success keywords. */
async function flashStream(
  server: string,
  filename: string,
  successKeywords: readonly string[],
  log: LogSink,
  timeoutSeconds = 600,
): Promise<[boolean, string, number]> {
  const keywords = successKeywords.length > 0 ? successKeywords : DEFAULT_SUCCESS_KEYWORDS
  const start = Date.now()
  const matched = new Set<string>()
  let lastLine = ''
  const errLines: string[] = []
  const recordKeyword = (text: string): string | null => {
    for (const keyword of keywords) {
      if (text.includes(keyword) && !matched.has(keyword)) {
        matched.add(keyword)
        return keyword
      }
    }
    return null
  }
  const response = await fetch(`${server}/api/ota/flash_stream`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ filename }),
    signal: AbortSignal.timeout(timeoutSeconds * 1000),
  })
  log(`  HTTP ${response.status}  content-type=${response.headers.get('content-type') ?? 'None'}`)
  if (response.status !== 200) {
    const text = await response.text()
    return [false, `HTTP ${response.status}: ${text.slice(0, 200)}`, 0]
  }
  for await (const raw of streamLines(response)) {
    if (raw.length === 0) continue
    const body = raw.startsWith('data: ') ? raw.slice(6) : raw
    if (body === '[DONE]') continue
    lastLine = body
    const elapsed = `${((Date.now() - start) / 1000).toFixed(1).padStart(6, ' ')}s`
    let event: unknown = null
    if (body.startsWith('{')) {
      try {
        event = JSON.parse(body)
      } catch (_error) {
        event = null
      }
    }
    if (isRecord(event)) {
      if (Object.hasOwn(event, 'step')) {
        const message = valueOr(event, 'message', '')
        log(`[${elapsed}] [step] ${pyStr(event['step'])}: ${pyStr(message)}`)
        if (event['step'] === 'keyword') {
          const keyword = recordKeyword(pyStr(message))
          if (keyword !== null) {
            log(`[${elapsed}] ✅ 关键词命中: ${keyword}（已命中 ${pyList([...matched].sort())}）`)
          }
        }
      } else if (Object.hasOwn(event, 'log')) {
        const logText = valueOr(event, 'log', '')
        const text = pyStr(logText)
        const lowerErr = text.toLowerCase()
        if (lowerErr.includes('error') || lowerErr.includes('fail')) {
          errLines.push(text)
          log(`[${elapsed}] ⚠ ${text}`)
        }
        const keyword = recordKeyword(text)
        if (keyword !== null) {
          log(`[${elapsed}] ✅ 关键词命中: ${keyword}（已命中 ${pyList([...matched].sort())}）`)
        }
      } else if (Object.hasOwn(event, 'status')) {
        log(`[${elapsed}] [status] ${pyStr(event['status'])}: ${pyStr(valueOr(event, 'message', ''))}`)
      }
    } else {
      const lowerErr = body.toLowerCase()
      if (lowerErr.includes('error') || lowerErr.includes('fail')) {
        errLines.push(body)
        log(`[${elapsed}] ⚠ ${body}`)
      }
      const keyword = recordKeyword(body)
      if (keyword !== null) {
        log(`[${elapsed}] ✅ 关键词命中: ${keyword}（已命中 ${pyList([...matched].sort())}）`)
      }
    }
  }
  const hits = matched.size
  if (hits >= 2) {
    return [true, `关键词命中 ${hits} 个 ${pyList([...matched].sort())}`, hits]
  }
  const tail = errLines.length > 0 ? errLines.slice(-3) : [lastLine]
  return [false, `关键词命中不足(${hits}<2)；末尾: ${pyList(tail)}`, hits]
}

/** Fetch /api/ota_mqtt/devices and find the target deviceId. */
async function fetchDevice(
  mqttBase: string,
  deviceId: string,
  timeoutSeconds = 12,
): Promise<[JsonObject | null, JsonObject[], string | null]> {
  try {
    const response = await fetch(`${mqttBase}/api/ota_mqtt/devices`, {
      signal: AbortSignal.timeout(timeoutSeconds * 1000),
    })
    const parsed: unknown = await response.json()
    const data = recordOrEmpty(isRecord(parsed) ? parsed['data'] : undefined)
    const rawDevices = data['devices']
    const devices = Array.isArray(rawDevices) ? rawDevices : []
    const records = devices.filter(isRecord)
    for (const device of records) {
      const rawId = device['deviceId']
      const idText = typeof rawId === 'string' ? rawId : rawId ? pyStr(rawId) : ''
      if (idText === deviceId) return [device, records, null]
    }
    return [null, records, null]
  } catch (error) {
    return [null, [], errorMessage(error)]
  }
}

/** Parse ISO-8601 datetime text to epoch seconds. */
function parseDtToEpoch(value: unknown): number | null {
  if (!value) return null
  const millis = Date.parse(pyStr(value))
  if (Number.isNaN(millis)) return null
  return millis / 1000
}

/** Query live MQTT state using last_received_dt freshness. */
async function queryOnlineDevice(
  mqttBase: string,
  deviceId: string,
  freshness = 120,
  timeoutSeconds = 12,
): Promise<[JsonObject, string | null]> {
  const [device, , err] = await fetchDevice(mqttBase, deviceId, timeoutSeconds)
  if (err !== null) return [{}, err]
  if (device === null) return [{}, null]
  const last = valueOr(device, 'last_received_dt', null)
  const lastTs = parseDtToEpoch(last)
  const age = lastTs !== null ? Date.now() / 1000 - lastTs : null
  const online = age !== null && age <= freshness
  return [{
    deviceId: valueOr(device, 'deviceId', null),
    last_received_dt: last,
    age_sec: age,
    msg_count: valueOr(device, 'msg_count', null),
    online,
    freshness,
  }, null]
}

/** Assert that the expected IMEI has fresh MQTT traffic before flashing. */
async function assertTargetImei(
  mqttBase: string,
  expectImei: string,
  freshness = 300,
  timeoutSeconds = 12,
): Promise<[boolean, JsonObject]> {
  const [device, , err] = await fetchDevice(mqttBase, expectImei, timeoutSeconds)
  if (err !== null) {
    return [false, { reason: 'platform_unreachable', mqtt_base: mqttBase, error: err }]
  }
  if (device === null) {
    return [false, { reason: 'imei_not_found', expect: expectImei, mqtt_base: mqttBase }]
  }
  const last = valueOr(device, 'last_received_dt', null)
  const lastTs = parseDtToEpoch(last)
  const age = lastTs !== null ? Date.now() / 1000 - lastTs : null
  if (age === null || age > freshness) {
    return [false, {
      reason: 'device_stale',
      expect: expectImei,
      last_received_dt: last,
      age_sec: age,
      freshness,
    }]
  }
  return [true, {
    expect: expectImei,
    deviceId: valueOr(device, 'deviceId', null),
    last_received_dt: last,
    age_sec: age,
    msg_count: valueOr(device, 'msg_count', null),
  }]
}

/** Poll MQTT until the device reports a fresh uplink. */
async function verifyOnline(
  mqttBase: string,
  deviceId: string,
  waitSec = 70,
  poll = 5,
  freshness = 120,
  timeoutSeconds = 12,
): Promise<[boolean, JsonObject]> {
  const deadline = Date.now() / 1000 + waitSec
  let last: JsonObject = {}
  while (Date.now() / 1000 < deadline) {
    const [info, err] = await queryOnlineDevice(mqttBase, deviceId, freshness, timeoutSeconds)
    last = Object.keys(info).length > 0 ? info : { error: err }
    if (info['online'] === true) return [true, info]
    await sleep(poll * 1000)
  }
  return [false, last]
}

/** Read #define APP_VERSION from a header file. */
function readAppVerStr(headerPath: string): string | null {
  let txt: string
  try {
    txt = readTextUtf8(headerPath)
  } catch (_error) {
    return null
  }
  const match = /#\s*define\s+APP_VERSION\s+"([^"]+)"/.exec(txt)
  return match?.[1] ?? null
}

/** Locate the expected version fingerprint inside a hex payload. */
function extractVersionFromPayload(payloadHex: string, expectedVer: string): string | null {
  const cleaned = payloadHex.trim().replace(/\s+/g, '')
  if (cleaned.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(cleaned)) return null
  const bytes = Buffer.from(cleaned, 'hex')
  let txt = ''
  for (const byte of bytes) {
    txt += byte <= 0x7f ? String.fromCharCode(byte) : '\uFFFD'
  }
  const fingerprint = expectedVer.slice(0, VER_FIELD_LEN)
  const index = txt.indexOf(fingerprint)
  if (index < 0) return null
  return txt.slice(index, index + VER_FIELD_LEN)
}

/** Fetch the latest 0x02 uplink message for a device. */
async function fetchLatestUplink(
  mqttBase: string,
  deviceId: string,
  timeoutSeconds = 15,
): Promise<[JsonObject | null, string | null]> {
  const params = new URLSearchParams({
    device_id: deviceId,
    msg_id: '0x02',
    direction: 'UP',
    limit: '1',
  })
  try {
    const response = await fetch(`${mqttBase}/api/ota_mqtt/messages?${params.toString()}`, {
      signal: AbortSignal.timeout(timeoutSeconds * 1000),
    })
    const parsed: unknown = await response.json()
    const data = recordOrEmpty(isRecord(parsed) ? parsed['data'] : undefined)
    const messages = data['messages']
    const first: unknown = Array.isArray(messages) ? messages[0] : undefined
    return [isRecord(first) ? first : null, null]
  } catch (error) {
    return [null, errorMessage(error)]
  }
}

/** Verify that a post-flash 0x02 uplink reports the expected APP_VERSION. */
async function verifyVersion(
  mqttBase: string,
  deviceId: string,
  expectedVer: string,
  flashTs: number,
  waitSec = 90,
  poll = 5,
  skew = 10,
  timeoutSeconds = 15,
): Promise<[boolean, string | null, JsonObject]> {
  const fingerprint = expectedVer.slice(0, VER_FIELD_LEN)
  const deadline = Date.now() / 1000 + waitSec
  const flashFloor = flashTs - skew
  let lastDetail: JsonObject = {}
  while (Date.now() / 1000 < deadline) {
    const [message, err] = await fetchLatestUplink(mqttBase, deviceId, timeoutSeconds)
    if (err !== null) {
      lastDetail = { error: err }
    } else if (message === null) {
      lastDetail = { reason: 'no_0x02_uplink' }
    } else {
      const recvDt = message['received_dt'] || message['received_at']
      const recvTs = parseDtToEpoch(recvDt)
      if (recvTs !== null && recvTs < flashFloor) {
        lastDetail = { reason: 'stale_login', received_dt: recvDt ?? null }
      } else {
        const payloadHex = pyStr(message['payload_hex'] || '')
        const actual = extractVersionFromPayload(payloadHex, expectedVer)
        if (actual !== null && actual.includes(fingerprint)) {
          const note = expectedVer.length > VER_FIELD_LEN
            ? `（版本字段20B截断，匹配前${VER_FIELD_LEN}字符指纹）`
            : ''
          return [true, actual + note, { received_dt: recvDt ?? null, fingerprint }]
        }
        const shown = actual !== null && actual.length > 0 ? actual : '(未解析出版本)'
        return [false, shown, {
          reason: 'version_mismatch',
          expected: expectedVer,
          fingerprint,
          received_dt: recvDt ?? null,
        }]
      }
    }
    await sleep(poll * 1000)
  }
  return [false, null, { reason: 'no_post_flash_login', flash_ts: flashTs, ...lastDetail }]
}

/**
 * Run the remote OTA firmware flashing workflow.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and console log lines.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const lines: string[] = []
  const log: LogSink = line => lines.push(line)
  const appSrcDir = resolve(ctx.cwd, 'project', 'source', 'app_src')
  const defaultHeaderDisplay = pyPosix(resolve(appSrcDir, 'config', 'app_version.h'))
  const headerDisplay = args.appVerHeader ?? defaultHeaderDisplay
  const devicesYaml = resolve(ctx.cwd, 'project', 'tests', 'auto_test', 'profiles', 'devices.yaml')
  const firmwareDefault = resolve(appSrcDir, '_build', 'all.mimgx')
  const buildScript = resolveBuildScript(ctx.cwd)
  let restoreInfo: { header: string; orig: string } | null = null

  try {
    let server = args.server
    let serverSource: string | null = null
    if (server === undefined || server.length === 0) {
      const envServer = (process.env['OTA_SERVER'] ?? '').trim()
      if (envServer.length > 0) {
        server = envServer
        serverSource = '环境变量 OTA_SERVER'
      } else {
        const yamlServer = resolveServerFromYaml(devicesYaml)
        if (yamlServer !== null && yamlServer.length > 0) {
          server = yamlServer
          serverSource = 'profiles/devices.yaml'
        } else {
          return {
            exitCode: 2,
            output: '--server 未提供，且未能从环境变量 OTA_SERVER / profiles/devices.yaml 解析台架地址'
              + '（基线不内置默认台架 IP；请显式传 --server 或配置上述来源）',
          }
        }
      }
    }
    let mqttBase = args.mqttBase !== undefined && args.mqttBase.length > 0 ? args.mqttBase : server
    if (serverSource !== null) log(`  台架地址取自 ${serverSource}：${server}`)
    server = server.replace(/\/+$/, '')
    mqttBase = mqttBase.replace(/\/+$/, '')

    let deviceId: string
    const imeiArg = args.imei ?? ''
    if (imeiArg.length > 0) {
      deviceId = imeiArg
    } else {
      deviceId = resolveImeiByHost(server, devicesYaml) ?? ''
      if (deviceId.length > 0) {
        log(`  未传 --imei，按 server host 自动解析 IMEI = ${deviceId}（来自 profiles/devices.yaml）`)
      } else {
        log('  ⚠ 未传 --imei 且未能从 devices.yaml 解析（复测在线/版本核验将受限）')
      }
    }

    log(`===== OTA 服务状态 @ ${server} =====`)
    let status: JsonObject
    try {
      status = await otaStatus(server)
    } catch (error) {
      log(`ERROR: 无法连接 OTA 服务 ${server}: ${errorMessage(error)}`)
      return { exitCode: 2, output: lines.join('\n') }
    }
    const data = recordOrEmpty(status['data'])
    if (pyTruthy(data['is_flashing'])) {
      log(`ERROR: 服务正忙（is_flashing=true, task=${pyStr(valueOr(data, 'current_task_id', null))}），稍后再试或调 /reset`)
      return { exitCode: 2, output: lines.join('\n') }
    }
    const keywordSource = data['success_keywords']
    const successKeywords = Array.isArray(keywordSource)
      ? keywordSource.filter((item): item is string => typeof item === 'string')
      : []
    log(`  is_flashing=${pyStr(valueOr(data, 'is_flashing', null))}  download_port=${pyStr(valueOr(data, 'download_port', null))}  `
      + `relay=${pyStr(valueOr(data, 'relay_capability_name', null))}`)
    log(`  success_keywords=${pyStr(successKeywords)}`)
    const lastResult = recordOrEmpty(data['last_result'])
    log(`  last_result: status=${pyStr(valueOr(lastResult, 'status', null))} matched=${pyStr(valueOr(lastResult, 'matched', null))}`)

    let firmware = args.firmware
    let uploadName = args.uploadName
    let verifyVersionFlag = args.verifyVersion === true

    if (args.autoVersion === true) {
      if (args.useRemote !== undefined && args.useRemote.length > 0) {
        log('ERROR: --auto-version 与 --use-remote 互斥（auto-version 须本地编译产物烧录）')
        return { exitCode: 2, output: lines.join('\n') }
      }
      const git5 = gitShort5(appSrcDir)
      if (git5 === null) {
        log('ERROR: 取不到 app_src git short5，无法 --auto-version')
        return { exitCode: 2, output: lines.join('\n') }
      }
      const [orig, injected] = injectAppVer(headerDisplay, git5, ctx.cwd, log)
      if (orig === null) return { exitCode: 2, output: lines.join('\n') }
      log(`  版本注入: ${orig} → ${pyStr(injected)}（git5=${git5}）`)
      if (args.keepVersion !== true) restoreInfo = { header: headerDisplay, orig }
      const [ok, tail] = runBuild(buildScript, ctx.cwd, log)
      if (!ok) {
        log(`ERROR: 编译失败:\n${tail}`)
        return { exitCode: 2, output: lines.join('\n') }
      }
      if (!isFile(firmwareDefault)) {
        log(`ERROR: 编译完成但产物不存在: ${firmwareDefault}`)
        return { exitCode: 2, output: lines.join('\n') }
      }
      firmware = firmwareDefault
      if (uploadName === undefined || uploadName.length === 0) uploadName = `all_${git5}.mimgx`
      verifyVersionFlag = true
      log(`  使用新编译产物: ${firmware}（上传名 ${uploadName}，已开启 --verify-version）`)
    }

    let flashName: string
    if (args.useRemote !== undefined && args.useRemote.length > 0) {
      flashName = args.useRemote
      if (!flashName.toLowerCase().endsWith('.mimgx')) {
        log(`ERROR: 固件格式错误（${flashName}）：OTA 只接受 .mimgx 全量镜像。`)
        log('  .zip/.bin 会被 DownloadShell 拒(Err: 11)；台架 firmware/ 应只有 .mimgx。')
        return { exitCode: 2, output: lines.join('\n') }
      }
      log(`\n===== 使用台架已有固件: ${flashName} =====`)
    } else {
      if (firmware === undefined || firmware.length === 0) {
        log('ERROR: 必须提供 --firmware 或 --use-remote')
        return { exitCode: 2, output: lines.join('\n') }
      }
      if (!firmware.toLowerCase().endsWith('.mimgx')) {
        log(`ERROR: 固件格式错误（${firmware}）：OTA 只接受 .mimgx 全量镜像。`)
        log('  正确产物: project/source/app_src/_build/all.mimgx（python build.py --build-all）。')
        log('  .zip 是发布包，不能进 DownloadShell（会枚举正常但报 Err: 11，曾致误诊）。')
        return { exitCode: 2, output: lines.join('\n') }
      }
      const firmwareAbs = resolve(ctx.cwd, firmware)
      const firmwareStat = statOrNull(firmwareAbs)
      if (firmwareStat === null || !firmwareStat.isFile()) {
        log(`ERROR: 固件文件不存在: ${firmware}`)
        return { exitCode: 2, output: lines.join('\n') }
      }
      const size = firmwareStat.size
      flashName = uploadName !== undefined && uploadName.length > 0 ? uploadName : basename(firmware)
      log(`\n===== 上传固件 ${firmware} (${size} bytes) → ${flashName} =====`)
      let uploaded: JsonObject
      try {
        uploaded = await uploadFirmware(server, firmware, flashName, ctx.cwd)
      } catch (error) {
        log(`ERROR: 上传失败: ${errorMessage(error)}`)
        return { exitCode: 1, output: lines.join('\n') }
      }
      if (!pyTruthy(uploaded['success'])) {
        log(`ERROR: 上传失败: ${pyStr(valueOr(uploaded, 'message', null))}`)
        return { exitCode: 1, output: lines.join('\n') }
      }
      const uploadData = recordOrEmpty(uploaded['data'])
      const uploadSize = valueOr(uploadData, 'size', null)
      log(`  上传成功: ${pyStr(valueOr(uploaded, 'message', null))}  size=${pyStr(uploadSize)}`)
      if (uploadSize !== null && uploadSize !== undefined && uploadSize !== size) {
        log(`ERROR: 上传大小不一致（本地 ${size} vs 服务器 ${pyStr(uploadSize)}）`)
        return { exitCode: 1, output: lines.join('\n') }
      }
    }

    if (args.dryRun === true) {
      log('\n[dry-run] 跳过真正烧录。前置检查 + 上传链路验证通过。')
      return { exitCode: 0, output: lines.join('\n') }
    }

    if (args.assertImei !== undefined && args.assertImei.length > 0) {
      log(`\n===== 刷前目标设备断言 (期望 deviceId=${args.assertImei} @ ${mqttBase}) =====`)
      const [ok, detail] = await assertTargetImei(mqttBase, args.assertImei)
      if (!ok) {
        log(`  ❌ device_mismatch: ${pyStr(detail)} —— 拒绝烧录（疑似连错台架/设备未上电），未触发任何烧录`)
        return { exitCode: 3, output: lines.join('\n') }
      }
      log(`  ✅ 目标在线确认: ${pyStr(detail)}`)
    }

    log(`\n===== 流式烧录 ${flashName}（DownloadShell stdout → 关键词命中≥2 判成功）=====`)
    const flashStartTs = Date.now() / 1000
    let flashResult: [boolean, string, number]
    try {
      flashResult = await flashStream(server, flashName, successKeywords, log, args.flashTimeout ?? 600)
    } catch (error) {
      log(`\n❌ 烧录失败: ${errorMessage(error)}`)
      return { exitCode: 1, output: lines.join('\n') }
    }
    const [flashOk, flashMessage] = flashResult
    if (!flashOk) {
      log(`\n❌ 烧录失败: ${flashMessage}`)
      return { exitCode: 1, output: lines.join('\n') }
    }
    log(`\n✅ 烧录成功: ${flashMessage}`)

    if (args.verifyOnline === true) {
      if (deviceId.length === 0) {
        log('\n⚠ --verify-online 需配合 --imei（deviceId），跳过复测在线')
      } else {
        log(`\n===== 复测设备上线 (deviceId=${deviceId}) =====`)
        const [online, info] = await verifyOnline(mqttBase, deviceId, args.verifyWait ?? 90)
        if (online) log(`  ✅ 设备已上线: ${pyStr(info)}`)
        else log(`  ⚠ 复测窗口内未确认在线（不代表烧录失败，可能平台延迟）: ${pyStr(info)}`)
      }
    }

    if (verifyVersionFlag) {
      if (deviceId.length === 0) {
        log('\n⚠ --verify-version 需配合 --imei（deviceId），跳过版本核验')
      } else {
        log(`\n===== 刷后版本核验 (APP_VERSION @ ${headerDisplay}) =====`)
        const expected = readAppVerStr(resolve(ctx.cwd, headerDisplay))
        if (expected === null || expected.length === 0) {
          log(`  ⚠ 读不到 APP_VERSION（${headerDisplay} 不存在或未定义），跳过版本核验`)
        } else {
          log(`  期望 APP_VERSION = ${expected}`)
          const [vok, actual, detail] = await verifyVersion(
            mqttBase,
            deviceId,
            expected,
            flashStartTs,
            args.verifyWait ?? 90,
          )
          if (vok) {
            log(`  ✅ 版本一致：刷后 0x02 上报 ${pyStr(actual)}`)
          } else if (detail['reason'] === 'version_mismatch') {
            log(`  ❌ 版本不一致：刷后 0x02 上报 ${pyRepr(actual)}，期望含 ${pyRepr(expected)} → 判刷写未生效`)
            return { exitCode: 1, output: lines.join('\n') }
          } else {
            log(`  ⚠ 版本核验未完成（${pyStr(detail)}）：窗口内未取到刷后 0x02，不代表刷写失败`)
          }
        }
      }
    }
    return { exitCode: 0, output: lines.join('\n') }
  } finally {
    if (restoreInfo !== null) {
      restoreAppVer(restoreInfo.header, restoreInfo.orig, ctx.cwd)
      log(`\n  [auto-version] 已恢复 APP_VERSION = ${restoreInfo.orig}（工作树保持干净）`)
    }
  }
}
