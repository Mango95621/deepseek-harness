/**
 * Local serial firmware flashing script: load device configuration, locate
 * DownloadShell.exe and all.mimgx, detect download/flash handoff mode, run
 * the flasher with output filtering and automatic COM port selection.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/sqt-auto-test/flash-device
 */

import type { ChildProcess } from 'node:child_process'
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, resolve } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  DEFAULT_DEVICE_CONFIG,
  errorMessage,
  findDeviceConfigTemplate,
  isFile,
  isRecord,
  pySetRepr,
  pyStr,
  readTextUtf8,
  sleep,
  spawnProcessReady,
  walkFiles,
} from './common.ts'
import type { JsonObject } from './common.ts'
import {
  PortDetectionError,
  detectDownloadPort,
  detectPorts,
  queryLiveComPorts,
} from './port-detector.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Line patterns suppressed from DownloadShell output. */
const RE_RSA_HEX = /^\s{4}[0-9a-f]{2}(?::[0-9a-f]{2})+/
const RE_STEP = /^\[(\d+)\/(\d+)\]/
const RE_PCT = /^\s*\d+\.\d+%/
const RE_FOLDER_FILE = /^\d+ folder|\d+ file,/
const RE_RSA_SINGLE = /^\s{4}[0-9a-f]{2,}$/

const SUPPRESS_STARTSWITH = [
  'Modulus:', 'Exponent:', 'RSA Public-Key:', 'RSA Private-Key:',
  'modulus:', 'publicExponent:', 'privateExponent:',
  'prime1:', 'prime2:', 'exponent1:', 'exponent2:', 'coefficient:',
  '7-Zip ', 'Scanning the drive:', 'Creating archive:',
  'Add new data to archive:', 'Files read from disk:', 'Archive size:',
]

const SUCCESS_KEYWORDS = [
  'Download image success',
  'Everything is Ok',
  'Download end',
]

/** Internal signal used to return an exit code from nested helpers. */
class ExitSignal extends Error {
  readonly code: number

  constructor(code: number) {
    super(`exit ${code}`)
    this.code = code
  }
}

/** Model-facing description of the local flashing operation. */
export const description = 'Flash a locally connected device with DownloadShell.exe: initialize runtime '
  + 'device_config.json, locate the flash tool and all.mimgx, hand off to RDDownload.exe for download-mode devices, '
  + 'and stream filtered flasher output with automatic COM port selection.'

/** Operation parameters mirroring the original `flash_device.py` positional argument. */
export const parameters = {
  projectRoot: {
    type: 'string',
    description: 'Project root directory containing tools/device_config.json and the firmware tree.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Determine whether a line is noise that the original script suppresses. */
function shouldSuppress(line: string): boolean {
  if (line.length === 0) return true
  if (RE_RSA_HEX.test(line)) return true
  if (RE_RSA_SINGLE.test(line)) return true
  for (const prefix of SUPPRESS_STARTSWITH) {
    if (line.startsWith(prefix)) return true
  }
  if (RE_FOLDER_FILE.test(line)) return true
  if (RE_PCT.test(line)) return true
  const step = RE_STEP.exec(line)
  if (step !== null && Number.parseInt(step[1] ?? '0', 10) < Number.parseInt(step[2] ?? '0', 10)) return true
  return false
}

/** Load or initialize runtime device config. */
function loadConfig(projectRoot: string, cwd: string, out: string[]): { config: JsonObject; configPath: string } {
  const configPath = resolve(projectRoot, 'tools', 'device_config.json')
  if (!isFile(configPath)) {
    const template = findDeviceConfigTemplate(projectRoot, cwd)
    mkdirSync(dirname(configPath), { recursive: true })
    if (template !== null) copyFileSync(template, configPath)
    else writeFileSync(configPath, JSON.stringify(DEFAULT_DEVICE_CONFIG, null, 2), 'utf8')
    out.push(`[INFO] 首次运行，已从 skill 模板初始化运行时配置: ${configPath}`)
  }
  try {
    const parsed: unknown = JSON.parse(readTextUtf8(configPath))
    if (!isRecord(parsed)) throw new Error('config root is not an object')
    return { config: parsed, configPath }
  } catch (error) {
    out.push(`[ERROR] 读取配置失败: ${errorMessage(error)}`)
    throw new ExitSignal(1)
  }
}

/** Save runtime configuration. */
function saveConfig(config: JsonObject, configPath: string): void {
  writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8')
}

/** Resolve a flash tool path from config or by searching the project tree. */
function resolveTool(
  config: JsonObject,
  configPath: string,
  key: string,
  searchName: string,
  projectRoot: string,
  cwd: string,
  out: string[],
): string {
  const cached = config[key]
  if (typeof cached === 'string' && cached.length > 0 && isFile(resolve(cwd, cached))) {
    return isAbsolute(cached) ? cached : resolve(cwd, cached)
  }
  out.push(`[INFO] 在项目目录下搜索 ${searchName}...`)
  for (const found of walkFiles(projectRoot)) {
    if (basename(found) !== searchName) continue
    out.push(`[INFO] 找到 ${searchName}: ${found}`)
    config[key] = found
    saveConfig(config, configPath)
    out.push('[INFO] 路径已写回配置文件')
    return found
  }
  out.push(`[ERROR] 未找到 ${searchName}，请检查工具是否已安装`)
  throw new ExitSignal(1)
}

/** Locate all.mimgx, preferring paths containing `_build`. */
function resolveFirmware(projectRoot: string, out: string[]): string {
  const candidates = walkFiles(projectRoot).filter(path => basename(path) === 'all.mimgx')
  if (candidates.length === 0) {
    out.push('[ERROR] 未找到固件文件 all.mimgx，请先编译项目')
    throw new ExitSignal(1)
  }
  const buildCandidates = candidates.filter(path => path.includes('_build'))
  const chosen = buildCandidates[0] ?? candidates[0] ?? ''
  out.push(`[INFO] 固件文件: ${chosen}`)
  return chosen
}

/** Ensure RD_Download.ini uses DownloadMode=2. */
function ensureRdDownloadMode(toolDir: string, out: string[]): void {
  const iniPath = resolve(toolDir, 'RD_Download.ini')
  if (!isFile(iniPath)) {
    out.push(`[WARN] 未找到 RD_Download.ini: ${iniPath}`)
    return
  }
  const content = readTextUtf8(iniPath)
  const match = /^DownloadMode\s*=\s*(\d+)/m.exec(content)
  if (match === null) {
    out.push('[WARN] RD_Download.ini 中未找到 DownloadMode，请手动检查')
    return
  }
  const value = match[1] ?? ''
  if (value !== '2') {
    out.push(`[INFO] RD_Download.ini DownloadMode=${value}，修改为 2`)
    const updated = content.replace(/^DownloadMode\s*=\s*\d+/gm, 'DownloadMode=2')
    writeFileSync(iniPath, updated, 'utf8')
    out.push('[INFO] RD_Download.ini 已更新')
  } else {
    out.push('[INFO] RD_Download.ini DownloadMode=2 (正确)')
  }
}

/** Read live COM ports through the registry helper. */
function getComPorts(out: string[]): Set<string> {
  try {
    if (process.platform !== 'win32') {
      out.push('[WARN] 读取注册表失败: 仅支持 Windows 注册表')
      return new Set()
    }
    return queryLiveComPorts()
  } catch (error) {
    out.push(`[WARN] 读取注册表失败: ${errorMessage(error)}`)
    return new Set()
  }
}

/** Console input injection is unavailable without a ctypes equivalent. */
function sendTextViaConsoleInput(_text: string): void {
  throw new Error('WriteConsoleInput 在 Node 运行时不可用（客户端请手动输入端口号）')
}

/** Whether a child process has exited. */
function isExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null
}

/** Wait up to a timeout for a child process to exit, terminating it on timeout. */
async function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (isExited(child)) return true
  return new Promise((resolvePromise) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.off('exit', onExit)
      resolvePromise(false)
    }, timeoutMs)
    const onExit = (): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolvePromise(true)
    }
    child.once('exit', onExit)
  })
}

/** Hand off download-mode devices to the RDDownload.exe GUI. */
async function handoffToGui(
  downloadPort: number,
  toolDir: string,
  firmwarePath: string,
  out: string[],
): Promise<void> {
  const guiExe = resolve(toolDir, 'RDDownload.exe')
  out.push(`\n[HANDOFF] 设备处于下载/强刷模式（PID_0001），下载口: COM${downloadPort}`)
  out.push('[HANDOFF] DownloadShell.exe(CLI) 会先发 AT+FORCEDL，对已在下载模式的设备必然失败（10 次重试后 Download end）。')
  out.push('[HANDOFF] 已改为移交 GUI 工具手动刷写，请在弹出的 RDDownload.exe 窗口中操作：')
  out.push(`            1) "Image File" 选择: ${firmwarePath}`)
  out.push(`            2) "Download Port" 选择: COM${downloadPort}`)
  out.push('            3) 保持 Type 及下方选项默认，点击 "Download" 开始刷写')
  out.push(`          GUI 工具路径: ${guiExe}`)
  if (isFile(guiExe)) {
    try {
      const child = await spawnProcessReady(guiExe, [], { cwd: toolDir, stdio: 'ignore', detached: true })
      child.unref()
      out.push('[HANDOFF] 已自动启动 RDDownload.exe，请在窗口中完成上述手动操作。')
    } catch (error) {
      out.push(`[HANDOFF] 自动启动 GUI 失败: ${errorMessage(error)}（请手动双击运行上述 GUI 工具）`)
    }
  } else {
    out.push('[HANDOFF] 未在该目录找到 RDDownload.exe，请手动运行你的下载 GUI 工具。')
  }
  out.push('[HANDOFF] 本脚本退出（未执行 CLI 刷写）。刷写完成后可用 设备日志采集技能 验证设备行为。\n')
}

/** One queued output item. */
type QueueItem = { kind: 'line'; text: string } | { kind: 'eof' }

/**
 * Run the local flashing workflow.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and captured output lines.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const out: string[] = []
  if (args.projectRoot === undefined) {
    out.push('用法: flash_device.py <project_root>')
    out.push('示例: flash_device.py /path/to/your/project')
    out.push('说明: project_root 为项目根目录；运行时配置首次从 skill 模板自动初始化到 <project_root>/tools/device_config.json')
    return { exitCode: 1, output: out.join('\n') }
  }
  const projectRoot = resolve(ctx.cwd, args.projectRoot)
  try {
    out.push(`[INFO] 项目根目录: ${projectRoot}`)
    const loaded = loadConfig(projectRoot, ctx.cwd, out)
    out.push(`[INFO] 读取配置: ${loaded.configPath}`)
    const toolPath = resolveTool(loaded.config, loaded.configPath, 'DOWNLOAD_TOOL', 'DownloadShell.exe', projectRoot, ctx.cwd, out)
    out.push(`[INFO] 刷写工具: ${toolPath}`)
    const toolDir = dirname(toolPath)
    const firmwarePath = resolveFirmware(projectRoot, out)
    const downloadPort = detectDownloadPort(loaded.config, { log: line => out.push(line) })
    if (downloadPort !== null) {
      await handoffToGui(downloadPort, toolDir, firmwarePath, out)
      return { exitCode: 2, output: out.join('\n') }
    }
    ensureRdDownloadMode(toolDir, out)
    let detected
    try {
      detected = detectPorts(loaded.config, loaded.configPath, { log: line => out.push(line) })
    } catch (error) {
      if (error instanceof PortDetectionError) return { exitCode: 1, output: out.join('\n') }
      throw error
    }
    const atPort = detected.at
    out.push(`[INFO] AT 口: COM${pyStr(atPort)}`)
    const beforePorts = getComPorts(out)
    out.push(`[INFO] 当前 COM 口快照: ${pySetRepr(beforePorts)}`)
    const cmdDisplay = ['.\\DownloadShell.exe', '-dl', pyStr(atPort), firmwarePath]
    out.push(`[INFO] 切换到工具目录: ${toolDir}`)
    out.push(`[INFO] 执行命令: ${cmdDisplay.join(' ')}`)
    out.push('[INFO] 启动刷写工具...\n')
    let proc: ChildProcess
    try {
      proc = await spawnProcessReady(resolve(toolDir, 'DownloadShell.exe'), ['-dl', pyStr(atPort), firmwarePath], {
        cwd: toolDir,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (error) {
      out.push(`[ERROR] 启动刷写工具失败: ${errorMessage(error)}`)
      return { exitCode: 1, output: out.join('\n') }
    }

    const background = new AbortController()
    const queue: QueueItem[] = []
    let notifyLine: (() => void) | null = null
    const enqueue = (item: QueueItem): void => {
      queue.push(item)
      if (notifyLine !== null) {
        const wake = notifyLine
        notifyLine = null
        wake()
      }
    }
    const dequeue = (timeoutMs: number): Promise<QueueItem | undefined> => {
      if (queue.length > 0) return Promise.resolve(queue.shift())
      return new Promise((resolvePromise) => {
        let settled = false
        const timer = setTimeout(() => {
          if (settled) return
          settled = true
          if (notifyLine === wake) notifyLine = null
          resolvePromise(undefined)
        }, timeoutMs)
        const wake = (): void => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolvePromise(queue.shift())
        }
        notifyLine = wake
      })
    }
    const matched = new Set<string>()
    const portNumberHolder: string[] = []
    const portState: {
      resolve: ((result: 'found' | 'timeout' | 'cancelled') => void) | null
      settled: boolean
      timer: ReturnType<typeof setTimeout> | null
    } = { resolve: null, settled: false, timer: null }
    const portSignal = new Promise<'found' | 'timeout' | 'cancelled'>((resolvePromise) => {
      portState.resolve = (result) => {
        if (portState.settled) return
        portState.settled = true
        if (portState.timer !== null) clearTimeout(portState.timer)
        resolvePromise(result)
      }
      portState.timer = setTimeout(() => {
        portState.resolve?.('timeout')
      }, 120_000)
    })

    const monitorPromise = (async (): Promise<void> => {
      while (!background.signal.aborted) {
        const current = getComPorts(out)
        const added = [...current].filter(port => !beforePorts.has(port))
        if (added.length > 0) {
          const portStr = added[0] ?? ''
          const portNum = portStr.replaceAll('COM', '').replaceAll('com', '')
          portNumberHolder.push(portNum)
          out.push(`[INFO] 检测到新 COM 口: ${portStr}`)
          portState.resolve?.('found')
          return
        }
        try {
          await sleep(500, background.signal)
        } catch (_error) {
          return
        }
      }
    })()

    const senderPromise = (async (): Promise<void> => {
      const result = await portSignal
      if (result === 'cancelled') return
      if (result === 'timeout') {
        out.push('[WARN] 等待新 COM 口超时（120s），跳过自动输入')
        return
      }
      if (portNumberHolder.length === 0) return
      const portNum = portNumberHolder[0] ?? ''
      try {
        await sleep(300, background.signal)
      } catch (_error) {
        return
      }
      try {
        if (proc.stdin !== null) {
          await new Promise<void>((resolvePromise, reject) => {
            proc.stdin?.write(`${portNum}\r\n`, (error) => {
              if (error !== null && error !== undefined) reject(error)
              else resolvePromise()
            })
          })
          out.push(`[INFO] 已通过 stdin 发送端口号: ${portNum}`)
        } else {
          throw new Error('stdin pipe unavailable')
        }
      } catch (error) {
        out.push(`[WARN] stdin 写入失败: ${errorMessage(error)}`)
      }
      try {
        sendTextViaConsoleInput(portNum)
        out.push(`[INFO] 已通过 WriteConsoleInput 发送端口号: ${portNum}`)
      } catch (error) {
        out.push(`[WARN] WriteConsoleInput 发送失败: ${errorMessage(error)}`)
        out.push(`[HINT] 请在工具界面手动输入端口号: ${portNum}`)
      }
    })()

    let attachedReaders = 0
    let endedReaders = 0
    const attachReader = (stream: NodeJS.ReadableStream | null): void => {
      if (stream === null) return
      attachedReaders += 1
      const decoder = new StringDecoder('utf8')
      let pending = ''
      let ended = false
      const pushLine = (text: string): void => {
        enqueue({ kind: 'line', text })
      }
      stream.on('data', (chunk: Buffer | string) => {
        const text = typeof chunk === 'string' ? chunk : decoder.write(chunk)
        pending += text
        let index = pending.indexOf('\n')
        while (index >= 0) {
          pushLine(pending.slice(0, index))
          pending = pending.slice(index + 1)
          index = pending.indexOf('\n')
        }
      })
      const end = (): void => {
        if (ended) return
        ended = true
        const tail = pending + decoder.end()
        if (tail.length > 0) pushLine(tail)
        pending = ''
        endedReaders += 1
        if (endedReaders >= attachedReaders) enqueue({ kind: 'eof' })
      }
      stream.on('end', end)
      stream.on('error', end)
    }
    proc.stdout?.on('error', () => {})
    proc.stderr?.on('error', () => {})
    proc.stdin?.on('error', () => {})
    attachReader(proc.stdout)
    attachReader(proc.stderr)

    const timeoutSeconds = 300
    const startTime = Date.now()
    let suppressedCount = 0
    let stdoutDone = false
    let timedOutExit = false
    let interrupted = false
    try {
      while (true) {
        if (ctx.signal?.aborted === true) {
          out.push('\n[WARN] 用户中断')
          proc.kill()
          interrupted = true
          break
        }
        if ((Date.now() - startTime) / 1000 > timeoutSeconds) {
          out.push(`\n[ERROR] 刷写超时（${timeoutSeconds}s），请检查设备连接和 COM 口配置`)
          proc.kill()
          timedOutExit = true
          break
        }
        const item = await dequeue(100)
        if (item === undefined) {
          if (isExited(proc) && stdoutDone) break
          continue
        }
        if (item.kind === 'eof') {
          stdoutDone = true
          if (isExited(proc)) break
          continue
        }
        const line = item.text.trimEnd()
        if (shouldSuppress(line)) {
          suppressedCount += 1
          continue
        }
        out.push(line)
        for (const keyword of SUCCESS_KEYWORDS) {
          if (line.includes(keyword) && !matched.has(keyword)) {
            matched.add(keyword)
            out.push(`[INFO] 匹配成功标志: '${keyword}'`)
          }
        }
        if (matched.size >= 2) {
          out.push(`\n[INFO] 已匹配 ${matched.size} 个成功标志，等待工具退出...`)
          const exited = await waitForExit(proc, 30_000)
          if (!exited) proc.kill()
          break
        }
      }
    } finally {
      background.abort()
      portState.resolve?.('cancelled')
      if (portState.timer !== null) clearTimeout(portState.timer)
      proc.stdout?.destroy()
      proc.stderr?.destroy()
      proc.stdin?.destroy()
      await monitorPromise.catch(() => {})
      await senderPromise.catch(() => {})
      out.push(`[INFO] 已恢复工作目录: ${resolve(ctx.cwd)}`)
    }

    if (timedOutExit || interrupted) {
      return { exitCode: 1, output: out.join('\n') }
    }
    const elapsed = (Date.now() - startTime) / 1000
    if (suppressedCount > 0) {
      out.push(`[INFO] 已过滤噪声行: ${suppressedCount} 行（RSA/进度/7-Zip 详情）`)
    }
    if (matched.size >= 2) {
      out.push(`\n[OK] 刷写成功（耗时 ${elapsed.toFixed(1)}s）`)
      out.push(`   匹配标志: ${pySetRepr(matched)}`)
      return { exitCode: 0, output: out.join('\n') }
    }
    const rc = proc.exitCode ?? -1
    out.push(`\n[FAIL] 刷写失败（退出码: ${rc}，耗时 ${elapsed.toFixed(1)}s）`)
    out.push(`   匹配标志: ${pySetRepr(matched)}（需 ≥2 个）`)
    out.push('[HINT] 请检查：1) COM 口是否正确  2) 设备是否已连接  3) 固件文件是否完整')
    return { exitCode: 1, output: out.join('\n') }
  } catch (error) {
    if (error instanceof ExitSignal) return { exitCode: error.code, output: out.join('\n') }
    throw error
  }
}
