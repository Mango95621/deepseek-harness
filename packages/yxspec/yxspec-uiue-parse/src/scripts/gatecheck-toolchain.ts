/**
 * Run the UIUE parse A1 environment and toolchain gate: verify active scripts,
 * writable directories, Node version, CDP `/file/` page availability, and legacy residue.
 * @module @deepseek-ai/dsh-yxspec-uiue-parse/src/scripts/gatecheck-toolchain
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from './types.ts'

const EXIT_OK = 0
const EXIT_MISSING = 2
const EXIT_CDP = 3
const EXIT_ENV = 4

const PAGE_URL_RE = /\/file\//
const DEEPEST_TAIL = 1 + 'export'.length + 1 + 24 + 1 + '图片'.length + 1 + 64

/** Current local timestamp in `YYYY-MM-DD HH:mm:ss`. */
function now(): string {
  const d = new Date()
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} `
    + `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

/** Whether a value is a plain JSON object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Whether a value counts as truthy in the Python sense. */
function truthy(value: unknown): boolean {
  if (value === undefined || value === null || value === false || value === 0) return false
  if (typeof value === 'string' || Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/** Convert a truthy value to its Python `str` form, or the empty string. */
function orEmptyString(value: unknown): string {
  return truthy(value) ? pyStr(value) : ''
}

/** Python-style repr for a string. */
function pyStringRepr(value: string): string {
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'"
  let out = quote
  for (const character of value) {
    if (character === '\\') out += '\\\\'
    else if (character === quote) out += `\\${quote}`
    else if (character === '\n') out += '\\n'
    else if (character === '\r') out += '\\r'
    else if (character === '\t') out += '\\t'
    else out += character
  }
  return out + quote
}

/** Python-style `str` for JSON values. */
function pyStr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'string') return value
  if (Array.isArray(value) || isRecord(value)) return pyRepr(value)
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  return ''
}

/** Python-style repr for JSON values. */
function pyRepr(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(pyRepr).join(', ')}]`
  if (isRecord(value)) {
    return `{${Object.entries(value).map(([key, item]) => `${pyStringRepr(key)}: ${pyRepr(item)}`).join(', ')}}`
  }
  if (typeof value === 'string') return pyStringRepr(value)
  return pyStr(value)
}

/** Whether a path names an existing file. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (error) {
    // Missing or unreadable paths count as absent.
    void error
    return false
  }
}

/** The Node error code carried by a thrown value, when present. */
function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const value: unknown = Reflect.get(error, 'code')
  return typeof value === 'string' ? value : undefined
}

/** Map a Node failure to the Python exception name shown in the original reports. */
function pyErrorName(error: unknown): string {
  if (!(error instanceof Error)) return typeof error
  const code = errorCode(error)
  if (code === 'ENOENT') return 'FileNotFoundError'
  if (code === 'EACCES' || code === 'EPERM') return 'PermissionError'
  if (code === 'EEXIST') return 'FileExistsError'
  if (code === 'EISDIR') return 'IsADirectoryError'
  if (code === 'ENOTDIR') return 'NotADirectoryError'
  if (code === 'ETIMEDOUT') return 'TimeoutExpired'
  if (error.name === 'SyntaxError') return 'JSONDecodeError'
  return error.name
}

/** Render a thrown value as `Name: message`. */
function errorLabel(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return `${pyErrorName(error)}: ${message}`
}

/** Build an error whose name matches Python's `HTTPError`. */
function httpError(status: number, statusText: string): Error {
  const error = new Error(`HTTP Error ${status}: ${statusText}`)
  error.name = 'HTTPError'
  return error
}

/** Combine the caller's cancellation signal with a request timeout. */
function requestSignal(ctx: ScriptContext, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs)
  if (ctx.signal === undefined) return timeout
  return AbortSignal.any([ctx.signal, timeout])
}

/**
 * Find the stage root holding `step-flow.yaml`, walking up from the module directory.
 * @param startDir - directory of this module.
 * @param cwd - fallback when no stage root is found.
 * @returns the stage root or `cwd`.
 */
function findStageDir(startDir: string, cwd: string): string {
  let current = resolve(startDir)
  for (;;) {
    if (isFile(join(current, 'step-flow.yaml'))) return current
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return cwd
}

/**
 * Probe the local Node executable version.
 * @returns the major version and its probe note.
 */
function nodeMajor(): { major: number | null; note: string } {
  try {
    const result = spawnSync('node', ['-v'], { encoding: 'utf8', timeout: 20_000 })
    if (result.error !== undefined) {
      return { major: null, note: `node 不可探测（${errorLabel(result.error)}）` }
    }
    const out = (result.stdout || result.stderr || '').trim()
    const match = /v?(\d+)\./.exec(out)
    const rc = result.status ?? -1
    if (rc !== 0 || match === null) {
      return { major: null, note: `node -v 异常 rc=${rc} out=${pyStringRepr(out.slice(0, 80))}` }
    }
    return { major: Number(match[1] ?? ''), note: out }
  } catch (error) {
    return { major: null, note: `node 不可探测（${errorLabel(error)}）` }
  }
}

/**
 * Read CDP `/json/list` page targets.
 * @param port - CDP debugging port.
 * @param ctx - workspace root and cancellation.
 * @returns page records and an informational note.
 */
async function cdpPages(port: number, ctx: ScriptContext): Promise<[Record<string, unknown>[], string]> {
  const url = `http://127.0.0.1:${port}/json/list`
  let data: unknown
  try {
    const response = await fetch(url, { signal: requestSignal(ctx, 5000) })
    if (!response.ok) throw httpError(response.status, response.statusText)
    data = JSON.parse(await response.text())
  } catch (error) {
    return [[], `${url} 不可达（${errorLabel(error)}）`]
  }
  const pages: Record<string, unknown>[] = []
  if (Array.isArray(data)) {
    for (const entry of data) {
      if (isRecord(entry) && entry.type === 'page') pages.push(entry)
    }
  }
  return [pages, `${url} 可读，page 标签 ${pages.length} 个`]
}

/**
 * Read the CDP `/json/version` browser identity.
 * @param port - CDP debugging port.
 * @param ctx - workspace root and cancellation.
 * @returns the user agent or browser name, or an empty string on failure.
 */
async function cdpBrowser(port: number, ctx: ScriptContext): Promise<string> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: requestSignal(ctx, 5000) })
    if (!response.ok) return ''
    const value: unknown = JSON.parse(await response.text())
    if (!isRecord(value)) return ''
    const userAgent = value['User-Agent']
    const browser = value.Browser
    if (truthy(userAgent)) return pyStr(userAgent)
    if (truthy(browser)) return pyStr(browser)
    return ''
  } catch (error) {
    // Probe failures leave the user agent unknown.
    void error
    return ''
  }
}

/**
 * Check that a directory can be created and written.
 * @param directory - directory to probe.
 * @returns an empty string when writable, otherwise the failure description.
 */
function writableProbe(directory: string): string {
  try {
    mkdirSync(directory, { recursive: true })
    const probe = join(directory, '.write-probe')
    writeFileSync(probe, 'ok', 'utf8')
    unlinkSync(probe)
    return ''
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return `${directory} 不可写（${pyErrorName(error)}: ${message}）`
  }
}

/** Model-facing description of the toolchain gate operation. */
export const description = 'Run the UIUE parse A1 environment gate: verify active scripts, writable directories, '
  + 'Node version, a CDP /file/ page, and legacy artifact residue, then write the gate snapshot.'

/** Operation parameters mirroring the original `gatecheck-toolchain.py` CLI flags. */
export const parameters = {
  workRoot: {
    type: 'string',
    required: true,
    description: 'Runtime work root inside project/.',
  },
  productRoot: {
    type: 'string',
    required: true,
    description: 'Parsed UIUE product root.',
  },
  stateDir: {
    type: 'string',
    required: true,
    description: 'State card directory (extracted/uiue).',
  },
  nodeMinMajor: {
    type: 'integer',
    required: true,
    description: 'Minimum Node major version (source value: 18).',
  },
  cdpPort: {
    type: 'integer',
    required: true,
    description: 'CDP debugging port (source value: 9333).',
  },
  snapshot: {
    type: 'string',
    required: true,
    description: 'Gate snapshot output path (gate.json).',
  },
  inventory: {
    type: 'string',
    required: true,
    description: 'Probe data table JSON (expect_scripts / legacy_probes).',
  },
  json: {
    type: 'boolean',
    description: 'Return the JSON payload instead of the detail lines.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the toolchain gate.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, log lines, and the structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const lines: string[] = []
  const inventoryPath = resolve(ctx.cwd, args.inventory)
  if (!isFile(inventoryPath)) {
    return { exitCode: EXIT_ENV, output: `[gate] 探针数据表缺失: ${inventoryPath}` }
  }
  let inventoryRaw: unknown
  try {
    inventoryRaw = JSON.parse(readFileSync(inventoryPath, 'utf8'))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { exitCode: EXIT_ENV, output: `[gate] 探针数据表不可解析: ${message}` }
  }
  const inventory = isRecord(inventoryRaw) ? inventoryRaw : {}
  const expect: string[] = Array.isArray(inventory.expect_scripts)
    ? inventory.expect_scripts.map(item => String(item))
    : []
  const probes: string[] = Array.isArray(inventory.legacy_probes)
    ? inventory.legacy_probes.map(item => String(item))
    : []

  const moduleDir = dirname(resolve(fileURLToPath(import.meta.url)))
  const stageDir = findStageDir(moduleDir, resolve(ctx.cwd))
  const detail: Record<string, unknown> = {
    stage_dir: stageDir,
    checked_at: now(),
  }

  const missing: string[] = []
  for (const rel of expect) {
    const name = basename(rel)
    if (
      isFile(join(stageDir, rel))
      || isFile(join(stageDir, 'scripts', name))
      || isFile(join(moduleDir, name))
    ) continue
    missing.push(rel)
  }
  detail.scripts = { expect: expect.length, missing }

  const writableErrors: Record<string, string> = {}
  const writableTargets: Array<[string, string]> = [
    ['product_root', args.productRoot],
    ['work_root', args.workRoot],
    ['state_dir', args.stateDir],
  ]
  for (const [key, rel] of writableTargets) {
    const failure = writableProbe(resolve(ctx.cwd, rel))
    if (failure.length > 0) writableErrors[key] = failure
  }
  detail.writable = { ok: Object.keys(writableErrors).length === 0, errors: writableErrors }

  const node = nodeMajor()
  const nodeOk = node.major !== null && node.major >= args.nodeMinMajor
  detail.node = { major: node.major, min: args.nodeMinMajor, ok: nodeOk, note: node.note }

  const [pages, cdpInfo] = await cdpPages(args.cdpPort, ctx)
  const filePages = pages.filter(page => PAGE_URL_RE.test(orEmptyString(page.url)))
  const cdpOk = filePages.length > 0
  const cdpDetail: Record<string, unknown> = {
    port: args.cdpPort,
    ok: cdpOk,
    note: cdpInfo,
    file_pages: filePages.map(page => pyStr(page.url).slice(0, 120)),
    other_pages: pages.filter(page => !filePages.includes(page)).map(page => pyStr(page.url).slice(0, 80)),
  }
  detail.cdp = cdpDetail

  const warnings: string[] = []
  const userAgent = cdpOk ? await cdpBrowser(args.cdpPort, ctx) : ''
  cdpDetail.user_agent = userAgent.slice(0, 160)
  warnings.push('导出前须保证 MasterGo 窗口在前台、可见（document.visibilityState=visible）：hidden 时渲染停摆，'
    + 'exportAsync 永不返回，表现为切片超时与整屏效果图缺失（mg_exportapi.js 会自动 bringToFront 并做导出探针）')
  const workRootResolved = resolve(ctx.cwd, args.workRoot)
  const estimatedDepth = Array.from(workRootResolved).length + DEEPEST_TAIL
  detail.path_depth = { estimated_max: estimatedDepth, limit: 260 }
  if (process.platform === 'win32' && estimatedDepth > 250) {
    warnings.push(`工作区路径过深：导出切片全路径估计可达 ${estimatedDepth} 字符（Windows 上限 260）。`
      + 'Python 侧已走长路径前缀，但资源管理器/其它工具可能打不开，建议把工作区放到更浅的目录')
  }
  detail.warnings = warnings

  const residueHits = probes.filter(rel => existsSync(resolve(ctx.cwd, rel)))
  detail.legacy_residue = { probes: probes.length, hits: residueHits }

  const fails: Array<[string, number]> = []
  if (missing.length > 0) fails.push(['scripts', EXIT_MISSING])
  if (Object.keys(writableErrors).length > 0) fails.push(['writable', EXIT_MISSING])
  if (!cdpOk) fails.push(['cdp', EXIT_CDP])
  if (!nodeOk) fails.push(['node', EXIT_ENV])
  if (residueHits.length > 0) fails.push(['legacy_residue', EXIT_MISSING])
  const rc = fails.length > 0 ? (fails[0]?.[1] ?? EXIT_OK) : EXIT_OK

  const payload = {
    ok: fails.length === 0,
    rc,
    failed: fails.map(([key]) => key),
    counts: {
      checks: 5,
      passed: 5 - fails.length,
      missing_scripts: missing.length,
      legacy_hits: residueHits.length,
      file_pages: filePages.length,
    },
    detail,
  }

  const snapshotPath = resolve(ctx.cwd, args.snapshot)
  try {
    mkdirSync(dirname(snapshotPath), { recursive: true })
    writeFileSync(snapshotPath, JSON.stringify(payload, null, 1), 'utf8')
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    lines.push(`[gate] 快照落盘失败 ${snapshotPath}: ${message}`)
  }

  if (args.json === true) {
    lines.push(JSON.stringify(payload, null, 1))
  } else {
    for (const [key, value] of Object.entries(detail)) {
      lines.push(`[gate] ${key}: ${pyStr(value)}`)
    }
  }
  for (const warning of warnings) {
    lines.push(`[gate] ⚠ ${warning}`)
  }
  if (fails.length > 0) {
    const first = fails[0]?.[0] ?? ''
    let message: string
    if (first === 'scripts') message = `缺 ${missing.length} 个现役脚本: ${pyRepr(missing.slice(0, 3))}`
    else if (first === 'writable') message = `目录不可写: ${pyRepr(Object.keys(writableErrors))}`
    else if (first === 'cdp') {
      message = `CDP ${args.cdpPort} 无 /file/ 页（${cdpInfo}）——请开启调试端口并打开/登录文件页`
    } else if (first === 'node') {
      message = `Node 主版本 ${pyStr(node.major)} < ${args.nodeMinMajor}（${node.note}）`
    } else {
      message = `检出历史产物残留: ${pyRepr(residueHits)}`
    }
    lines.push(`[gate] 停步：${message}`)
  }
  return { exitCode: rc, output: lines.join('\n'), data: payload }
}
