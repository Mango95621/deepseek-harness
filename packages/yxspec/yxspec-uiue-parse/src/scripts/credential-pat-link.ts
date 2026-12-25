/**
 * Validate the UIUE parse A2 credentials: parse the MasterGo file link,
 * confirm the PAT credential file exists and is non-empty, and probe the CDP
 * `/file/` page without ever reading or printing the PAT value.
 * @module @deepseek-ai/dsh-yxspec-uiue-parse/src/scripts/credential-pat-link
 */

import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from './types.ts'

const EXIT_OK = 0
const EXIT_LINK = 2
const EXIT_CDP = 3

const FILE_RE = /\/file\/(\d+)/
const INVITE_RE = /files\/invite-member\/(\d+)/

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

/** Whether a value is a path to an existing file. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (error) {
    // Missing or unreadable paths count as absent.
    void error
    return false
  }
}

/** Whether a value counts as truthy in the Python sense. */
function truthy(value: unknown): boolean {
  if (value === undefined || value === null || value === false || value === 0) return false
  if (typeof value === 'string' || Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/** Python-style `str` for scalar values, with list/object repr fallback. */
function pyStr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'string') return value
  if (Array.isArray(value) || isRecord(value)) return pyRepr(value)
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  return ''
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

/** Python-style repr for a JSON value. */
function pyRepr(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(pyRepr).join(', ')}]`
  if (isRecord(value)) {
    return `{${Object.entries(value).map(([key, item]) => `${pyStringRepr(key)}: ${pyRepr(item)}`).join(', ')}}`
  }
  if (typeof value === 'string') return pyStringRepr(value)
  return pyStr(value)
}

/** Convert a truthy value to its Python `str` form, or the empty string. */
function orEmptyString(value: unknown): string {
  return truthy(value) ? pyStr(value) : ''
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
  if (code === 'EISDIR') return 'IsADirectoryError'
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
 * Parse a MasterGo link into a file id.
 * @param link - user-provided MasterGo link.
 * @returns the file id and an error description when the link is unusable.
 */
function parseFileId(link: string): [string, string] {
  const text = (link || '').trim()
  if (text.length === 0) return ['', '链接为空']
  if (INVITE_RE.test(text)) {
    return ['', '链接是邀请号（files/invite-member/<数字>），非文件号——请给 mastergo.com/file/<fileId> 链接']
  }
  const match = FILE_RE.exec(text)
  if (match === null) return ['', '链接里找不到 file/<fileId> 段——请给文件本身的链接']
  return [match[1] ?? '', '']
}

/**
 * Check that the PAT credential file exists and is non-empty without reading its value into output.
 * @param path - credential file path.
 * @returns readiness and a length-class note.
 */
function tokenState(path: string): [boolean, string] {
  if (!isFile(path)) return [false, '凭据文件不存在']
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    return [false, `凭据文件不可读（${pyErrorName(error)}）`]
  }
  const length = Array.from(text.trim()).length
  if (length === 0) return [false, '凭据文件为空']
  return [true, length < 40 ? '短' : '正常档']
}

/**
 * Probe the CDP `/json/list` endpoint for an open `/file/` page matching the file id.
 * @param port - CDP debugging port.
 * @param fileId - file id parsed from the link.
 * @param ctx - workspace root and cancellation.
 * @returns readiness, note, and every page URL.
 */
async function probeCdp(port: number, fileId: string, ctx: ScriptContext): Promise<[boolean, string, string[]]> {
  const url = `http://127.0.0.1:${port}/json/list`
  let data: unknown
  try {
    const response = await fetch(url, { signal: requestSignal(ctx, 5000) })
    if (!response.ok) throw httpError(response.status, response.statusText)
    data = JSON.parse(await response.text())
  } catch (error) {
    return [false, `${url} 不可达（${errorLabel(error)}）`, []]
  }
  const pages: string[] = []
  if (Array.isArray(data)) {
    for (const entry of data) {
      if (!isRecord(entry)) continue
      if (entry.type !== 'page') continue
      pages.push(orEmptyString(entry.url))
    }
  }
  const hits = pages.filter(page => page.includes('/file/'))
  if (hits.length === 0) {
    return [false, '无 /file/ 页（未打开文件页或未登录 → mg 未定义）', pages]
  }
  if (fileId.length > 0 && !hits.some(page => page.includes(fileId))) {
    return [false, `/file/ 页的 fileId 与链接不符（页 ${(hits[0] ?? '').slice(0, 90)}）`, pages]
  }
  return [true, '就绪', pages]
}

/** Model-facing description of the credential validation operation. */
export const description = 'Validate UIUE parse credentials: parse the MasterGo file link, confirm the PAT '
  + 'credential file exists and is non-empty (never reading or printing its value), and verify that the CDP '
  + '/file/ page matches the link file id.'

/** Operation parameters mirroring the original `credential-pat-link.py` CLI flags. */
export const parameters = {
  link: {
    type: 'string',
    required: true,
    description: 'User-provided MasterGo file link.',
  },
  tokenFile: {
    type: 'string',
    required: true,
    description: 'PAT credential file (gitignored; only checked for existence and non-empty length).',
  },
  context: {
    type: 'string',
    required: true,
    description: 'Session context output path for credentials.json.',
  },
  cdpPort: {
    type: 'integer',
    required: true,
    description: 'CDP debugging port.',
  },
  json: {
    type: 'boolean',
    description: 'Return the JSON payload instead of the detail lines.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the credential validation.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, log lines, and the structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const lines: string[] = []
  const tokenPath = resolve(ctx.cwd, args.tokenFile)
  const contextPath = resolve(ctx.cwd, args.context)

  const [fileId, linkError] = parseFileId(args.link)
  const [tokenOk, tokenNote] = tokenState(tokenPath)
  let cdpOk = false
  let cdpNote = '未试连（链接或凭据未过）'
  let pages: string[] = []
  if (fileId.length > 0 && tokenOk) {
    const probed = await probeCdp(args.cdpPort, fileId, ctx)
    cdpOk = probed[0]
    cdpNote = probed[1]
    pages = probed[2]
  }

  const fails: Array<[string, number]> = []
  if (linkError.length > 0) fails.push(['link', EXIT_LINK])
  if (!tokenOk) fails.push(['token', EXIT_LINK])
  if (fails.length === 0 && !cdpOk) fails.push(['cdp', EXIT_CDP])
  const rc = fails.length > 0 ? (fails[0]?.[1] ?? EXIT_OK) : EXIT_OK

  const detail = {
    file_id: fileId,
    link_sha_hint: (args.link || '').slice(0, 32),
    link_error: linkError,
    token_file: tokenPath,
    token_present: tokenOk,
    token_len_class: tokenNote,
    cdp_port: args.cdpPort,
    cdp_ok: cdpOk,
    cdp_note: cdpNote,
    file_pages: pages.filter(page => page.includes('/file/')).map(page => page.slice(0, 120)),
    checked_at: now(),
  }
  const payload = {
    ok: fails.length === 0,
    rc,
    failed: fails.map(([key]) => key),
    counts: { checks: 3, passed: 3 - fails.length, cdp_pages: pages.length },
    detail,
  }

  try {
    mkdirSync(dirname(contextPath), { recursive: true })
    writeFileSync(contextPath, JSON.stringify(payload, null, 1), 'utf8')
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    lines.push(`[credential] 上下文落盘失败 ${contextPath}: ${message}`)
  }

  if (args.json === true) {
    lines.push(JSON.stringify(payload, null, 1))
  } else {
    for (const [key, value] of Object.entries(detail)) {
      lines.push(`[credential] ${key}: ${pyStr(value)}`)
    }
  }
  if (fails.length > 0) {
    const first = fails[0]?.[0] ?? ''
    let why: string
    if (first === 'link') why = linkError
    else if (first === 'token') why = `PAT 未就绪（${tokenNote}）→ 向用户索取并写入 ${tokenPath}`
    else why = cdpNote
    lines.push(`[credential] 停步：${why}`)
  }
  return { exitCode: rc, output: lines.join('\n'), data: payload }
}
