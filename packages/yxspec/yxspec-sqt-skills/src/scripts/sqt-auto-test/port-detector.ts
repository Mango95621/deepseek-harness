/**
 * COM port auto-detection for flashing and log capture: USB registry cache,
 * optional AT command probing, and device_config.json fallback. Windows registry
 * access uses the built-in `reg` command; AT/data probes use PowerShell's
 * System.IO.Ports.SerialPort when available.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/sqt-auto-test/port-detector
 */

import { writeFileSync } from 'node:fs'
import { escapeRegex, isRecord, pyList, pyStr, recordOrEmpty, runCommand } from './common.ts'
import type { JsonObject } from './common.ts'

/** Role classification for a USB composite-interface friendly name. */
export type PortRole = '' | 'at' | 'log' | 'modem'

/** Registry-derived metadata for one COM port. */
export interface UsbPortInfo {
  /** Four-hex-digit USB vendor id (uppercase). */
  vid: string
  /** Four-hex-digit USB product id (uppercase). */
  pid: string
  /** Interface number parsed from the MI_XX registry key suffix. */
  mi: number
  /** USB serial-number registry key. */
  serial: string
  /** Device friendly name, when present. */
  friendly: string
}

/** Detected AT/LOG/MODEM port numbers, or null when unavailable. */
export interface DetectedPorts {
  /** AT command port COM number. */
  at: number | null
  /** Log output port COM number. */
  log: number | null
  /** Modem port COM number. */
  modem: number | null
}

/** Shared options for the port detection functions. */
export interface PortDetectorOptions {
  /** Sink for emitted `[INFO]`/`[WARN]` lines; defaults to a no-op. */
  log?: (line: string) => void
}

/** Signals that neither auto-detection nor config fallback produced ports. */
export class PortDetectionError extends Error {
  /**
   * Create the terminal detection error.
   * @param message - diagnostic message.
   */
  constructor(message = '端口自动检测失败，且配置文件中 AT_PORT/LOG_PORT 均未设置') {
    super(message)
    this.name = 'PortDetectionError'
  }
}

/** Resolve the optional line sink. */
function loggerOf(options: PortDetectorOptions): (line: string) => void {
  return options.log ?? (() => {})
}

/** Run a `reg.exe` query and return its stdout, or empty text on failure. */
function regQuery(keyPath: string): string {
  if (process.platform !== 'win32') return ''
  const result = runCommand(['reg', 'query', keyPath], { timeoutSeconds: 10 })
  return result.rc === 0 ? result.stdout : ''
}

/** Enumerate immediate subkey names under a registry key. */
function enumRegSubkeys(keyPath: string): string[] {
  const output = regQuery(keyPath)
  const names: string[] = []
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.toUpperCase().startsWith('HKEY_')) continue
    if (trimmed.toUpperCase() === keyPath.toUpperCase()) continue
    const lastSlash = Math.max(trimmed.lastIndexOf('\\'), -1)
    names.push(lastSlash >= 0 ? trimmed.slice(lastSlash + 1) : trimmed)
  }
  return names
}

/** Query named values of one registry key into a lower-cased-name map. */
function queryRegValues(keyPath: string): Map<string, string> {
  const values = new Map<string, string>()
  const output = regQuery(keyPath).replace(/^\uFEFF/, '')
  for (const raw of output.split(/\r?\n/)) {
    if (raw.trim().length === 0 || raw.trim().toUpperCase().startsWith('HKEY_')) continue
    const match = /^\s+(.+?)\s{2,}(REG_[A-Z0-9_]+)\s{2,}(.*)$/.exec(raw)
    if (match === null) continue
    const name = (match[1] ?? '').trim()
    const data = match[3] ?? ''
    values.set(name.toLowerCase(), data)
  }
  return values
}

/**
 * Read live COM port names from `HARDWARE\DEVICEMAP\SERIALCOMM`.
 * @returns uppercase COM names such as `COM12`.
 */
export function queryLiveComPorts(): Set<string> {
  const ports = new Set<string>()
  if (process.platform !== 'win32') return ports
  const output = regQuery('HKLM\\HARDWARE\\DEVICEMAP\\SERIALCOMM')
  for (const raw of output.split(/\r?\n/)) {
    const match = /^\s+(.+?)\s{2,}REG_[A-Z0-9_]+\s{2,}(.*)$/.exec(raw)
    if (match === null) continue
    const data = (match[2] ?? '').trim()
    if (data.length > 0) ports.add(data.toUpperCase())
  }
  return ports
}

/**
 * Scan the USB enum registry for `VID_XXXX&PID_XXXX&MI_XX` composite interfaces.
 * @param options - logging sink.
 * @returns map of uppercase COM name to registry metadata.
 */
export function queryUsbPortInfo(options: PortDetectorOptions = {}): Record<string, UsbPortInfo> {
  const log = loggerOf(options)
  const result: Record<string, UsbPortInfo> = {}
  if (process.platform !== 'win32') {
    log('[WARN] USB注册表查询失败（非Windows环境？）: 仅支持 Windows 注册表')
    return result
  }
  const base = 'HKLM\\SYSTEM\\CurrentControlSet\\Enum\\USB'
  const pat = /^VID_([0-9A-F]{4})&PID_([0-9A-F]{4})&MI_([0-9A-F]{2})/i
  let interfaceKeys: string[]
  try {
    interfaceKeys = enumRegSubkeys(base)
  } catch (error) {
    log(`[WARN] USB注册表查询失败（非Windows环境？）: ${error instanceof Error ? error.message : String(error)}`)
    return result
  }
  for (const vidPidMiName of interfaceKeys) {
    const match = pat.exec(vidPidMiName)
    if (match === null) continue
    const vid = (match[1] ?? '').toUpperCase()
    const pid = (match[2] ?? '').toUpperCase()
    const mi = Number.parseInt(match[3] ?? '0', 16)
    const deviceKey = `${base}\\${vidPidMiName}`
    for (const serialName of enumRegSubkeys(deviceKey)) {
      const serialKey = `${deviceKey}\\${serialName}`
      const portName = queryRegValues(`${serialKey}\\Device Parameters`).get('portname')
      if (portName === undefined) continue
      const comUpper = portName.trim().toUpperCase()
      if (comUpper.length === 0) continue
      const friendly = queryRegValues(serialKey).get('friendlyname') ?? ''
      result[comUpper] = { vid, pid, mi, serial: serialName, friendly }
    }
  }
  return result
}

/**
 * Classify a device friendly name into a port role.
 * @param friendly - registry FriendlyName text.
 * @returns `at`, `log`, `modem`, or empty string.
 */
export function classifyFriendlyRole(friendly: string): PortRole {
  if (friendly.length === 0) return ''
  const upper = friendly.toUpperCase()
  if (upper.includes('SERIAL LOG')) return 'log'
  if (upper.includes('SERIAL AT')) return 'at'
  if (upper.includes('MODEM')) return 'modem'
  return ''
}

/** Extract the chip VID from USB_PORT_MAP keys, falling back to 2C91. */
function chipVidOf(config: JsonObject): string {
  const portMap = recordOrEmpty(config['USB_PORT_MAP'])
  for (const key of Object.keys(portMap)) {
    if (key.includes('_')) return (key.split('_')[0] ?? '').toUpperCase()
  }
  return '2C91'
}

/**
 * Detect a device currently in download/flash mode and return its COM number.
 * @param config - device configuration object.
 * @param options - logging sink.
 * @returns COM number, or null when none is found.
 */
export function detectDownloadPort(config: JsonObject, options: PortDetectorOptions = {}): number | null {
  const log = loggerOf(options)
  if (process.platform !== 'win32') return null
  const vid = chipVidOf(config)
  const live = queryLiveComPorts()
  const pat = new RegExp(`^VID_${escapeRegex(vid)}&PID_([0-9A-Fa-f]{4})$`, 'i')
  const base = 'HKLM\\SYSTEM\\CurrentControlSet\\Enum\\USB'
  const found: Array<[string, string]> = []
  for (const name of enumRegSubkeys(base)) {
    const match = pat.exec(name)
    if (match === null) continue
    const pid = (match[1] ?? '').toUpperCase()
    const deviceKey = `${base}\\${name}`
    for (const serial of enumRegSubkeys(deviceKey)) {
      const portName = queryRegValues(`${deviceKey}\\${serial}\\Device Parameters`).get('portname')
      if (portName === undefined) continue
      const com = portName.trim().toUpperCase()
      if (live.has(com)) found.push([pid, com])
    }
  }
  if (found.length === 0) return null
  for (const [pid, com] of found) {
    if (pid === '0001') {
      log(`[INFO] 检测到下载模式设备 VID_${vid}&PID_${pid} -> ${com}`)
      return Number.parseInt(com.replace('COM', ''), 10)
    }
  }
  const first = found[0]
  if (first === undefined) return null
  const [pid, com] = first
  log(`[INFO] 检测到下载模式设备 VID_${vid}&PID_${pid} -> ${com}`)
  return Number.parseInt(com.replace('COM', ''), 10)
}

/** Build a PowerShell script that runs a serial action and returns its exit code. */
function runSerialPowerShell(comNum: number, baud: number, timeoutSeconds: number, script: string): number | null {
  if (process.platform !== 'win32') return null
  const wrapped = `$ErrorActionPreference='Stop'; try { $p = New-Object System.IO.Ports.SerialPort('COM${comNum}', ${baud}); `
    + `$p.ReadTimeout = ${Math.max(100, Math.round(timeoutSeconds * 1000))}; $p.Open(); try { ${script} } finally { $p.Close() } } `
    + 'catch { exit 2 }'
  const result = runCommand([
    'powershell.exe',
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    wrapped,
  ], { timeoutSeconds: timeoutSeconds + 5 })
  if (result.rc === 0) return 0
  if (result.rc === 1) return 1
  return null
}

/**
 * Probe a COM port with `AT\r\n`, returning true only when `OK` is observed.
 * @param comNum - COM port number.
 * @param baud - serial baud rate.
 * @param timeoutSeconds - response timeout.
 * @returns true for AT port, false for silent port, null when unavailable.
 */
export function probeAtPort(comNum: number, baud = 115200, timeoutSeconds = 1.5): boolean | null {
  const limit = Math.max(100, Math.round(timeoutSeconds * 1000))
  const script = '$p.DiscardInBuffer(); $p.Write("AT" + [char]13 + [char]10); '
    + '$sw = [Diagnostics.Stopwatch]::StartNew(); $d = \'\'; '
    + `while ($sw.ElapsedMilliseconds -lt ${limit}) { $d += $p.ReadExisting(); if ($d -match 'OK') { break }; Start-Sleep -Milliseconds 50 }; `
    + "if ($d -match 'OK') { exit 0 } else { exit 1 }"
  const code = runSerialPowerShell(comNum, baud, timeoutSeconds, script)
  if (code === null) return null
  return code === 0
}

/** Probe a COM port for any incoming bytes within the timeout. */
function probeHasData(comNum: number, baud = 115200, timeoutSeconds = 0.5): boolean | null {
  const limit = Math.max(100, Math.round(timeoutSeconds * 1000))
  const script = '$sw = [Diagnostics.Stopwatch]::StartNew(); $d = \'\'; '
    + `while ($sw.ElapsedMilliseconds -lt ${limit}) { $d += $p.ReadExisting(); if ($d.Length -ge 256) { break }; Start-Sleep -Milliseconds 50 }; `
    + 'if ($d.Length -gt 0) { exit 0 } else { exit 1 }'
  const code = runSerialPowerShell(comNum, baud, timeoutSeconds, script)
  if (code === null) return null
  return code === 0
}

/** Convert a config port value to a number or null. */
function portNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** Choose the candidate number closest to the AT port. */
function nearestPort(candidates: readonly number[], atPort: number): number {
  let best = candidates[0] ?? atPort
  let bestDistance = Math.abs(best - atPort)
  for (const candidate of candidates.slice(1)) {
    const distance = Math.abs(candidate - atPort)
    if (distance < bestDistance) {
      best = candidate
      bestDistance = distance
    }
  }
  return best
}

/**
 * Run three-tier COM port detection and persist results into config.
 * @param config - mutable device configuration object.
 * @param configPath - path to device_config.json written on changes.
 * @param options - logging sink.
 * @returns detected AT/LOG/MODEM ports.
 * @throws {PortDetectionError} when no port is detected and config has no fallback.
 */
export function detectPorts(
  config: JsonObject,
  configPath: string,
  options: PortDetectorOptions = {},
): DetectedPorts {
  const log = loggerOf(options)
  const saveConfig = (): void => {
    writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8')
  }
  const existingMap = config['USB_PORT_MAP']
  const portMap: JsonObject = isRecord(existingMap) ? existingMap : {}

  let usbInfo: Record<string, UsbPortInfo> = {}
  try {
    usbInfo = queryUsbPortInfo({ log })
  } catch (error) {
    log(`[WARN] USB注册表扫描异常: ${error instanceof Error ? error.message : String(error)}`)
  }

  if (Object.keys(usbInfo).length > 0) {
    try {
      const liveComs = queryLiveComPorts()
      if (liveComs.size > 0) {
        const filtered: Record<string, UsbPortInfo> = {}
        for (const [com, info] of Object.entries(usbInfo)) {
          if (liveComs.has(com.toUpperCase())) filtered[com] = info
        }
        usbInfo = filtered
      }
    } catch (error) {
      log(`[WARN] 存活 COM 口过滤失败，回退注册表全集: ${error instanceof Error ? error.message : String(error)}`)
    }

    const devices = new Map<string, Array<{ mi: number; com: number; friendly: string }>>()
    for (const [comPort, info] of Object.entries(usbInfo)) {
      const key = `${info.vid}_${info.pid}`
      const digits = comPort.replace('COM', '')
      if (!/^\d+$/.test(digits)) continue
      const comNum = Number.parseInt(digits, 10)
      const list = devices.get(key) ?? []
      list.push({ mi: info.mi, com: comNum, friendly: info.friendly })
      devices.set(key, list)
    }

    const cachedCandidates: Array<[string, Array<{ mi: number; com: number; friendly: string }>]> = []
    for (const [vidPid, ports] of devices) {
      log(`[INFO] USB注册表: 检测到设备 VID_${vidPid.replace('_', '&PID_')}, ${ports.length} 个接口`)
      if (Object.hasOwn(portMap, vidPid)) cachedCandidates.push([vidPid, ports])
    }

    for (const [vidPid, ports] of cachedCandidates) {
      const mapping = recordOrEmpty(portMap[vidPid])
      const miAt = mapping['mi_at']
      const miLog = mapping['mi_log']
      const miModem = mapping['mi_modem']
      const miAtCandidates = ports.filter(p => p.mi === miAt).map(p => p.com)
      const miLogCandidates = ports.filter(p => p.mi === miLog).map(p => p.com)
      const miModemCandidates = ports.filter(p => p.mi === miModem).map(p => p.com)
      if (miAtCandidates.length === 0) continue
      log(`[INFO] 缓存映射 ${vidPid}: AT 候选端口 ${pyList(miAtCandidates.map(c => `COM${c}`))}`)
      for (const atPort of miAtCandidates) {
        const result = probeAtPort(atPort)
        if (result === true) {
          log(`[INFO] 缓存映射验证: COM${atPort} 响应 AT 命令 -> AT 口`)
          const roleToCom: Partial<Record<PortRole, number>> = {}
          for (const port of ports) {
            const role = classifyFriendlyRole(port.friendly)
            if (role.length > 0) roleToCom[role] = port.com
          }
          const namedLog = roleToCom.log
          const namedModem = roleToCom.modem
          let logPort: number | null = null
          let modemPort: number | null = null
          if (namedLog !== undefined) {
            logPort = namedLog
            log(`[INFO] 按名称定位: COM${logPort} 为 LOG 口`)
          } else if (miLogCandidates.length > 0) {
            logPort = nearestPort(miLogCandidates, atPort)
            log(`[INFO] 按MI定位: COM${logPort} 为 LOG 口（无名称角色）`)
          }
          if (namedModem !== undefined) {
            modemPort = namedModem
          } else if (miModemCandidates.length > 0) {
            modemPort = nearestPort(miModemCandidates, atPort)
          }
          let changed = false
          if (config['AT_PORT'] !== atPort) {
            config['AT_PORT'] = atPort
            changed = true
          }
          if (logPort !== null && config['LOG_PORT'] !== logPort) {
            config['LOG_PORT'] = logPort
            changed = true
          }
          if (modemPort !== null && config['MODEM_PORT'] !== modemPort) {
            config['MODEM_PORT'] = modemPort
            changed = true
          }
          if (changed) {
            saveConfig()
            log('[INFO] 端口号已同步写回配置文件')
          }
          return { at: atPort, log: logPort, modem: modemPort }
        }
        if (result === null) log(`[INFO] 缓存映射验证: COM${atPort} 无法访问，跳过`)
        else log(`[INFO] 缓存映射验证: COM${atPort} 不响应 AT 命令，跳过`)
      }
      log(`[INFO] 缓存映射 ${vidPid}: 所有 AT 候选端口均未响应，继续探测其他设备`)
    }

    let atCom: number | null = null
    let logCom: number | null = null
    let modemCom: number | null = null
    let foundVidPid: string | null = null
    let foundPorts: Array<{ mi: number; com: number; friendly: string }> | null = null
    let pyserialUnavailable = false

    for (const [vidPid, ports] of devices) {
      if (Object.hasOwn(portMap, vidPid)) continue
      const candidateComs = ports.map(p => p.com).sort((a, b) => a - b)
      log(`[INFO] AT探测: 对设备 ${vidPid} 的 ${candidateComs.length} 个端口 `
        + `${pyList(candidateComs.map(c => `COM${c}`))} 进行探测...`)
      let pyserialAvailable = true
      for (const comNum of candidateComs) {
        const result = probeAtPort(comNum)
        if (result === null) {
          pyserialAvailable = false
          continue
        }
        if (result) {
          atCom = comNum
          log(`[INFO] AT探测: COM${comNum} 响应 AT 命令 -> AT 口`)
          break
        }
      }
      if (!pyserialAvailable && atCom === null) {
        log(`[INFO] AT探测: 设备 ${vidPid} 无可用端口或 pyserial 不可用，继续下一设备...`)
        pyserialUnavailable = true
        continue
      }
      if (atCom !== null) {
        foundVidPid = vidPid
        foundPorts = ports
        break
      }
    }

    if (atCom !== null && foundPorts !== null && foundVidPid !== null) {
      const candidateComs = foundPorts.map(p => p.com).sort((a, b) => a - b)
      const remaining = candidateComs.filter(c => c !== atCom)
      const comRole = new Map<number, PortRole>()
      for (const port of foundPorts) {
        const role = classifyFriendlyRole(port.friendly)
        if (role.length > 0) comRole.set(port.com, role)
      }
      let namedLog: number | null = null
      let namedModem: number | null = null
      for (const [com, role] of comRole) {
        if (role === 'log' && namedLog === null) namedLog = com
        if (role === 'modem' && namedModem === null) namedModem = com
      }
      if (namedLog !== null && namedLog !== atCom) {
        logCom = namedLog
        log(`[INFO] AT探测: 按名称定位 COM${logCom} 为 LOG 口`)
      } else {
        for (const comNum of remaining) {
          const hasData = probeHasData(comNum)
          if (hasData) {
            logCom = comNum
            log(`[INFO] AT探测: COM${comNum} 有数据输出 -> LOG 口`)
            break
          }
        }
      }
      if (logCom === null && remaining.length > 0) {
        logCom = Math.min(...remaining)
        log(`[INFO] AT探测: 无数据端口，按编号取最低 COM${logCom} -> LOG 口`)
      }
      if (namedModem !== null && namedModem !== atCom && namedModem !== logCom) {
        modemCom = namedModem
      } else {
        const others = candidateComs.filter(c => c !== atCom && c !== logCom)
        modemCom = others[0] ?? null
      }
      const comToMi = new Map<number, number>()
      for (const port of foundPorts) comToMi.set(port.com, port.mi)
      const miAt = comToMi.get(atCom) ?? null
      const miLog = logCom === null ? null : (comToMi.get(logCom) ?? null)
      const miModem = modemCom === null ? null : (comToMi.get(modemCom) ?? null)
      portMap[foundVidPid] = { mi_at: miAt, mi_log: miLog, mi_modem: miModem }
      config['USB_PORT_MAP'] = portMap
      log(`[INFO] AT探测: 已缓存 MI 映射 ${foundVidPid} -> `
        + `AT:MI${miAt === null ? 'None' : String(miAt)}/LOG:MI${miLog === null ? 'None' : String(miLog)}/MODEM:MI${miModem === null ? 'None' : String(miModem)}`)
      config['AT_PORT'] = atCom
      config['LOG_PORT'] = logCom
      if (modemCom !== null) config['MODEM_PORT'] = modemCom
      saveConfig()
      return { at: atCom, log: logCom, modem: modemCom }
    }

    if (pyserialUnavailable) {
      log('[WARN] pyserial 未安装，跳过 AT 命令探测（pip install pyserial）')
    }
  }

  const atPort = portNumber(config['AT_PORT'])
  const logPort = portNumber(config['LOG_PORT'])
  const modemPort = portNumber(config['MODEM_PORT'])
  if (!atPort && !logPort) {
    log('[ERROR] 端口自动检测失败，且配置文件中 AT_PORT/LOG_PORT 均未设置')
    log('[HINT] 请检查设备是否已连接，或手动在 tools/device_config.json 中设置端口号')
    throw new PortDetectionError()
  }
  if (!atPort || !logPort) {
    log('[WARN] 端口自动检测失败，使用配置文件: '
      + `AT_PORT=${pyStr(atPort)}, LOG_PORT=${pyStr(logPort)}`)
    log('[HINT] 建议连接设备后重新运行，以启用端口自动检测')
  } else {
    log(`[INFO] 使用配置文件端口（兜底）: AT=COM${pyStr(atPort)}, LOG=COM${pyStr(logPort)}`)
  }
  return { at: atPort, log: logPort, modem: modemPort }
}
