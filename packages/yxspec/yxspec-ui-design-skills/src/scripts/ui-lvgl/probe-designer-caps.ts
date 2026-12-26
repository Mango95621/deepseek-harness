/**
 * Designer capability-probe environment preflight and probe-result recording.
 * Converted from `probe-designer-caps.py`; this module never calls MCP tools.
 * @module @deepseek-ai/dsh-yxspec-ui-design-skills/src/scripts/ui-lvgl/probe-designer-caps
 */

import { spawnSync } from 'node:child_process'
import { accessSync, constants, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'

const EXIT_OK = 0
const EXIT_INPUT = 1
const EXIT_ENV = 3

const CAPS_NAME = 'designer-caps-{spec}.json'

/** Probe questions answered by the main agent through MCP `batch_get`. */
const PROBE_ITEMS: readonly Record<string, unknown>[] = [
  {
    key: 'component_visible_property',
    question: '组件是否支持 visible / hidden 类属性（用于 state_light 的亮灭切换）？',
    mcp_hint: 'batch_get 读取一个 image 组件的 properties，检查是否存在 visible/hidden 键',
    values: ['supported', 'unsupported', 'unknown'],
  },
  {
    key: 'component_property_names',
    question: '该组件 properties 中与显隐相关的键名原文（无则空数组）',
    mcp_hint: 'batch_get 返回的 properties 键清单，如 ["visible"] 或 ["hidden"]',
    values: 'string[]',
  },
  {
    key: 'widget_types_available',
    question: '可创建的控件类型（确认 label / digitalclock 可用）',
    mcp_hint: '参考已装 skill beken-lvgl-ui-designer 的组件类型清单',
    values: 'string[]',
  },
  {
    key: 'font_available',
    question: 'montserrat 字体可用？（alibaba_puhuiti 字符集不全，实测禁用）',
    mcp_hint: 'batch_get 读取文本组件字体属性',
    values: ['available', 'unavailable', 'unknown'],
  },
]

/** Template schema for the recorded designer-caps document. */
const SCHEMA: Record<string, unknown> = {
  schema: 'yxspec.ui-designer-caps/v1',
  spec_id: '<spec>',
  probed_at: 'YYYY-MM-DD HH:mm:ss',
  designer_reachable: true,
  ai_workspace_path: '<绝对路径>',
  caps: Object.fromEntries(PROBE_ITEMS.map(item => [String(item.key), null])),
  notes: [],
}

type JsonRecord = Record<string, unknown>

/** Model-facing description of the Designer capability probe. */
export const description = 'Preflight the Designer bridge environment, print probe items and result schema, '
  + 'or validate and record a main-agent MCP batch_get capability probe result (no MCP calls).'

/** Operation parameters mirroring the original `probe-designer-caps.py` CLI flags. */
export const parameters = {
  checkEnv: {
    type: 'boolean',
    description: 'Run the environment and bridge reachability preflight.',
  },
  schema: {
    type: 'boolean',
    description: 'Print probe items and the result schema, then exit.',
  },
  record: {
    type: 'string',
    description: 'Record a main-agent MCP probe-result JSON at this path.',
  },
  specConfig: {
    type: 'string',
    description: 'Product config path (required for record).',
  },
  uiDir: {
    type: 'string',
    description: 'Output directory for designer-caps-<spec>.json (required for record).',
  },
  snapshot: {
    type: 'string',
    description: 'Snapshot output path for check-env.',
  },
  port: {
    type: 'integer',
    default: 39001,
    description: 'Designer bridge port.',
  },
  timeout: {
    type: 'integer',
    default: 25,
    description: 'Windows bridge probe timeout in seconds.',
  },
  root: {
    type: 'string',
    default: '.',
    description: 'Workspace root resolved against the caller working directory.',
  },
  specId: {
    type: 'string',
    description: 'Explicit spec id; overrides spec-config.',
  },
  json: {
    type: 'boolean',
    description: 'Print only JSON output (suppresses captured check output).',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/* jscpd:ignore-start -- Python-compat scalar helpers intentionally mirror the other converted script modules. */
/** Whether a value is a plain JSON object. */
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Whether a value counts as truthy in the Python sense. */
function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false || value === 0 || value === '') return false
  if (Array.isArray(value)) return value.length > 0
  if (isRecord(value)) return Object.keys(value).length > 0
  return true
}

/** Return a field value, or the fallback when the key is absent. */
function fieldValue(record: JsonRecord, key: string, fallback: unknown = null): unknown {
  return Object.hasOwn(record, key) ? record[key] : fallback
}
/* jscpd:ignore-end */

/** Whether a path names an existing regular file. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (_error) {
    // Missing or unreadable paths are not files.
    return false
  }
}

/** Message text from an unknown thrown value. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Format a local timestamp as `YYYY-MM-DD HH:MM:SS`. */
function nowText(): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  const date = new Date()
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/** Format JSON for stdout and files. */
function jsonText(value: unknown): string {
  return JSON.stringify(value, null, 2)
}

/** Read and parse the product spec id. */
function readSpecId(specConfig: string): string {
  let text: string
  try {
    text = readFileSync(specConfig, 'utf8')
  } catch (_error) {
    return ''
  }
  const match = /"spec_id"\s*:\s*"([^"]+)"/.exec(text)
  return match?.[1]?.trim() ?? ''
}

/** Write the check-env snapshot, returning an error line on failure. */
function writeSnapshot(path: string, payload: JsonRecord): string | null {
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, `${jsonText(payload)}\n`, 'utf8')
    return null
  } catch (error) {
    return `[ui-lvgl/probe] 快照写入失败：${errorMessage(error)}`
  }
}

/** Locate the external mastergo-to-lvgl launcher when present. */
function findMastergoScript(): string | null {
  const moduleFile = fileURLToPath(import.meta.url)
  const home = homedir()
  const roots = [
    resolve(moduleFile, '../../..', 'mastergo-to-lvgl/scripts/wsl-launch-mcp.sh'),
    join(home, '.claude/skills/mastergo-to-lvgl/scripts/wsl-launch-mcp.sh'),
    join(home, '.agents/skills/mastergo-to-lvgl/scripts/wsl-launch-mcp.sh'),
  ]
  for (const candidate of roots) {
    if (isFile(candidate)) return candidate
  }
  return null
}

/** Whether a path names an executable regular file. */
function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false
    if (process.platform !== 'win32') accessSync(path, constants.X_OK)
    return true
  } catch (_error) {
    // Missing or non-executable paths are not executables.
    return false
  }
}

/** Locate an executable on PATH without invoking an external which command. */
function which(command: string): string | null {
  if (command.includes('/') || command.includes('\\')) {
    return isExecutableFile(command) ? command : null
  }
  const pathValue = process.env.PATH ?? process.env.Path ?? ''
  const directories = pathValue.split(delimiter).filter(directory => directory.length > 0)
  const candidates: string[] = []
  const extensions = process.platform === 'win32'
    ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(extension => extension.length > 0)
    : ['']
  for (const directory of directories) {
    if (process.platform === 'win32' && !command.includes('.')) {
      for (const extension of extensions) candidates.push(join(directory, `${command}${extension}`))
    } else {
      candidates.push(join(directory, command))
    }
  }
  for (const candidate of candidates) {
    if (isExecutableFile(candidate)) return candidate
  }
  return null
}

/** Probe Windows bridge reachability through PowerShell interop. */
function probeWindowsBridge(port = 39001, timeoutS = 25): JsonRecord {
  if (which('powershell.exe') === null) {
    return { probed: false, reason: '无 powershell.exe（非 WSL/Windows interop 环境）' }
  }
  const ps = (
    "$ErrorActionPreference='Stop';"
    + "try{$r=Invoke-WebRequest -Uri 'http://127.0.0.1:%d/' -TimeoutSec 5 -UseBasicParsing;"
    + "Write-Output ('BRIDGE_OK_' + $r.StatusCode)}"
    + 'catch{'
    + "if($_.Exception.Response){Write-Output ('BRIDGE_OK_' + [int]$_.Exception.Response.StatusCode)}"
    + "else{Write-Output 'BRIDGE_FAIL'}}"
  ).replace('%d', String(port))
  const result = spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], {
    encoding: 'utf8',
    timeout: timeoutS * 1000,
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  })
  if (result.error !== undefined) {
    return { probed: false, reason: `powershell 调用失败：${errorMessage(result.error)}` }
  }
  const stdout = typeof result.stdout === 'string' ? result.stdout : ''
  const stderr = typeof result.stderr === 'string' ? result.stderr : ''
  const text = stdout + stderr
  if (text.includes('BRIDGE_OK_')) {
    const after = text.slice(text.indexOf('BRIDGE_OK_') + 'BRIDGE_OK_'.length)
    const code = after.trim().split(/\s+/)[0] ?? ''
    return { probed: true, listening: true, http_status: code }
  }
  return { probed: true, listening: false, detail: text.trim().slice(0, 200) }
}

/** Run the environment and bridge preflight. */
function checkEnv(port: number, timeoutS: number): JsonRecord {
  const result: JsonRecord = { port, checked_at: nowText() }
  const script = findMastergoScript()
  result.mastergo_script = script !== null ? script : null
  if (script !== null) {
    const child = spawnSync('bash', [script, '--check'], {
      encoding: 'utf8',
      timeout: 60_000,
      windowsHide: true,
      maxBuffer: 64 * 1024 * 1024,
    })
    if (child.error !== undefined) {
      result.check_rc = -1
      result.check_output = `调用失败：${errorMessage(child.error)}`
    } else {
      result.check_rc = child.status ?? -1
      const stdout = typeof child.stdout === 'string' ? child.stdout : ''
      const stderr = typeof child.stderr === 'string' ? child.stderr : ''
      result.check_output = stdout + stderr
    }
  } else {
    result.check_rc = -1
    result.check_output = '未找到 mastergo-to-lvgl/scripts/wsl-launch-mcp.sh（外部依赖缺失，降级）'
  }
  const bridge = probeWindowsBridge(port, timeoutS)
  result.bridge = bridge
  const ok = result.check_rc === 0 || bridge.listening === true
  result.designer_reachable = ok
  return result
}

/** Validate and record a probe-result JSON file. */
function record(root: string, spec: string, src: string, uiDir: string): ScriptResult {
  if (!isFile(src)) {
    const payload: JsonRecord = {
      ok: false,
      error: { code: 'PROBE_RESULT_NOT_FOUND', message: `探测结果文件不存在：${src}` },
    }
    return { exitCode: EXIT_INPUT, output: jsonText(payload), data: payload }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(src, 'utf8'))
  } catch (error) {
    const payload: JsonRecord = {
      ok: false,
      error: { code: 'PROBE_RESULT_INVALID', message: `解析失败：${errorMessage(error)}` },
    }
    return { exitCode: EXIT_INPUT, output: jsonText(payload), data: payload }
  }
  const data = isRecord(parsed) ? parsed : {}
  const capsRaw = fieldValue(data, 'caps', null)
  const caps: unknown = pyTruthy(capsRaw) ? capsRaw : {}
  const missing = PROBE_ITEMS
    .filter((item) => {
      const key = String(item.key)
      if (isRecord(caps)) return !Object.hasOwn(caps, key)
      if (Array.isArray(caps)) return !caps.includes(key)
      if (typeof caps === 'string') return !caps.includes(key)
      return true
    })
    .map(item => String(item.key))
  const probedAtRaw = fieldValue(data, 'probed_at', null)
  const notesRaw = fieldValue(data, 'notes', null)
  const out: JsonRecord = {
    schema: 'yxspec.ui-designer-caps/v1',
    spec_id: spec,
    probed_at: pyTruthy(probedAtRaw) ? probedAtRaw : nowText(),
    designer_reachable: fieldValue(data, 'designer_reachable', true),
    ai_workspace_path: fieldValue(data, 'ai_workspace_path', ''),
    caps,
    notes: pyTruthy(notesRaw) ? notesRaw : [],
    probe_items_answered: PROBE_ITEMS.length - missing.length,
    probe_items_missing: missing,
  }
  const outPath = resolve(root, uiDir, CAPS_NAME.replace('{spec}', spec))
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, `${jsonText(out)}\n`, 'utf8')

  const vis = isRecord(caps) ? fieldValue(caps, 'component_visible_property', null) : null
  const decisions: Record<string, string> = {
    supported: 'Designer 内配置显隐（state_light 走组件属性切换）',
    unsupported: 'Designer 不支持 → UE 侧按双素材切换契约实现（本命令只定契约）',
    unknown: '未探测 → 禁止臆断，重新探测后再定',
  }
  const fallbackDecision = '未探测 → 禁止臆断，重新探测后再定'
  const decision = typeof vis === 'string' && Object.hasOwn(decisions, vis)
    ? decisions[vis] ?? fallbackDecision
    : fallbackDecision

  const payload: JsonRecord = {
    ok: missing.length === 0,
    out: outPath,
    probe_items_missing: missing,
    state_light_decision: decision,
  }
  return {
    exitCode: missing.length === 0 ? EXIT_OK : EXIT_INPUT,
    output: jsonText(payload),
    data: payload,
  }
}

/** Render usage text for the no-mode invocation. */
function usageText(): string {
  const lines = [
    'usage: probe-designer-caps [-h] [--check-env] [--schema] [--record RECORD]',
    '                            [--spec-config SPEC_CONFIG] [--ui-dir UI_DIR]',
    '                            [--snapshot SNAPSHOT] [--port PORT] [--timeout TIMEOUT]',
    '                            [--root ROOT] [--spec-id SPEC_ID] [--json]',
    '',
    'Designer 能力探测：环境预检 + 结果落盘（不做 MCP 调用）',
    '',
    'options:',
    '  -h, --help            show this help message and exit',
    '  --check-env           环境/bridge 可达性预检',
    '  --schema              打印待探测项与结果 schema',
    '  --record RECORD       落盘主 agent 的 MCP 探测结果 JSON',
    '  --spec-config SPEC_CONFIG',
    '                        产品配置（--record 时必填，spec_id 来源）',
    '  --ui-dir UI_DIR       designer-caps-<spec>.json 落点目录（--record 时必填）',
    '  --snapshot SNAPSHOT   --check-env 结果留痕路径（project/traceability/…）',
    '  --port PORT           Designer bridge 端口（源实测默认 39001）',
    '  --timeout TIMEOUT     Windows 侧 bridge 探测超时（秒）',
    '  --root ROOT           工作区根（默认 cwd = 仓根）',
    '  --spec-id SPEC_ID',
    '  --json',
  ]
  return lines.join('\n')
}

/**
 * Run one Designer capability-probe mode.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const root = resolve(ctx.cwd, args.root ?? '.')
  const asJson = Boolean(args.json)

  if (args.schema) {
    const payload: JsonRecord = {
      probe_items: PROBE_ITEMS,
      result_schema: SCHEMA,
      controller_action: '用 mcp__beken_lvgl_ui_designer__batch_get 执行上述探测项，'
        + '把结果写成 schema 形态的 JSON 后交给 --record',
    }
    return { exitCode: EXIT_OK, output: jsonText(payload), data: payload }
  }

  if (args.checkEnv) {
    const result = checkEnv(args.port ?? 39001, args.timeout ?? 25)
    const lines: string[] = []
    if (args.snapshot) {
      const failure = writeSnapshot(resolve(root, args.snapshot), result)
      if (failure !== null) lines.push(failure)
    }
    lines.push(jsonText(result))
    const checkOutput = result.check_output
    if (!asJson && typeof checkOutput === 'string' && checkOutput.length > 0) {
      lines.push(checkOutput)
    }
    return {
      exitCode: result.designer_reachable === true ? EXIT_OK : EXIT_ENV,
      output: lines.join('\n'),
      data: result,
    }
  }

  if (args.record) {
    if (!args.specConfig || !args.uiDir) {
      return {
        exitCode: EXIT_INPUT,
        output: '[ui-lvgl/probe] --record 需要同时提供 --spec-config 与 --ui-dir',
      }
    }
    const specConfig = resolve(root, args.specConfig)
    const spec = args.specId || readSpecId(specConfig)
    if (!spec) {
      return {
        exitCode: EXIT_INPUT,
        output: `[ui-lvgl/probe] spec_id 不可得：${specConfig}`,
      }
    }
    try {
      return record(root, spec, resolve(ctx.cwd, args.record), args.uiDir)
    } catch (error) {
      return { exitCode: EXIT_INPUT, output: errorMessage(error) }
    }
  }

  return { exitCode: EXIT_INPUT, output: usageText() }
}
