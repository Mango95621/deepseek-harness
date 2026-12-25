/**
 * Launch or check a Chrome / Edge browser session that serves as the MasterGo CDP source.
 * @module @deepseek-ai/dsh-yxspec-uiue-parse/src/scripts/cdp-browser
 */

import { spawn } from 'node:child_process'
import { statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from './types.ts'

type JsonObject = Record<string, unknown>

interface BrowserCandidates {
  chrome: string[]
  edge: string[]
}

const CANDIDATES: BrowserCandidates = {
  chrome: [
    String.raw`%ProgramFiles%\Google\Chrome\Application\chrome.exe`,
    String.raw`%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe`,
    String.raw`%LocalAppData%\Google\Chrome\Application\chrome.exe`,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
  ],
  edge: [
    String.raw`%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe`,
    String.raw`%ProgramFiles%\Microsoft\Edge\Application\msedge.exe`,
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/usr/bin/microsoft-edge',
  ],
}

/** One page entry returned by the CDP `/json/list` endpoint. */
export interface CdpBrowserPage {
  /** Page title, or `null` when the endpoint omits it. */
  title: string | null
  /** Page URL, or an empty string when the endpoint omits it. */
  url: string
}

/** Browser session readiness report for one CDP port. */
export interface BrowserStatus {
  /** Whether the CDP HTTP endpoint answered on the port. */
  port_up: boolean
  /** Title and truncated URL of every `/file/` page, when the port is up. */
  file_pages?: Array<[string | null, string]>
  /** Whether a logged-in MasterGo file editor page is present. */
  ready?: boolean
  /** Truncated URLs of every non-file page, when the port is up. */
  other_pages?: string[]
}

/** Metadata recorded for a browser launched by this operation. */
export interface BrowserLaunchInfo {
  /** Browser family that was launched. */
  browser: string
  /** Absolute executable path. */
  exe: string
  /** Dedicated user data directory passed to the browser. */
  profile: string
  /** URL opened in the new browser session. */
  url: string
}

/** Model-facing description. */
export const description = 'Launch or check a Chrome / Edge browser session with a dedicated profile as the MasterGo CDP source.'

/** Operation parameters. */
export const parameters = {
  port: { type: 'integer', description: 'CDP debugging port. Defaults to 9334.' },
  fileId: { type: 'string', description: 'MasterGo file id to open or check.' },
  url: { type: 'string', description: 'URL to open instead of the default MasterGo file page.' },
  profile: { type: 'string', description: 'Dedicated browser user data directory. Defaults to ~/mg-cdp-profile.' },
  browser: { type: 'string', enum: ['auto', 'chrome', 'edge'], description: 'Browser family to launch. Defaults to auto.' },
  check: { type: 'boolean', description: 'Only check the existing CDP port without launching a browser.' },
  wait: { type: 'integer', description: 'Seconds to wait for the port and file page after launch. Defaults to 20.' },
} as const satisfies ParameterSchemaSpec

/** Validated operation arguments. */
export type Args = InferArgs<typeof parameters>

function isRecord(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

function isFile(target: string): boolean {
  try {
    return statSync(target).isFile()
  } catch (error) {
    // Missing paths are not files.
    void error
    return false
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

/**
 * Expand environment variables the way `os.path.expandvars` does.
 * @param value - path template possibly containing `%VAR%` or `$VAR` references.
 * @returns path with defined variables expanded.
 */
function expandVars(value: string): string {
  let out = value
  if (process.platform === 'win32') {
    out = out.replace(/%([^%]+)%/g, (match, name: string) => {
      const resolved = process.env[name]
      return resolved === undefined ? match : resolved
    })
  }
  out = out.replace(/\$\{([^}]+)\}/g, (match, name: string) => {
    const resolved = process.env[name]
    return resolved === undefined ? match : resolved
  })
  out = out.replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (match, name: string) => {
    const resolved = process.env[name]
    return resolved === undefined ? match : resolved
  })
  return out
}

/**
 * Locate an installed Chrome or Edge executable.
 * @param pref - preferred browser family: `auto`, `chrome`, or `edge`.
 * @returns matched browser family and executable path, or `[null, null]` when none exists.
 */
export function findBrowser(pref: string): [string | null, string | null] {
  const order: string[] = pref === 'chrome' || pref === 'edge' ? [pref] : ['chrome', 'edge']
  for (const name of order) {
    const candidates = name === 'chrome' ? CANDIDATES.chrome : CANDIDATES.edge
    for (const candidate of candidates) {
      const expanded = expandVars(candidate)
      if (isFile(expanded)) return [name, expanded]
    }
  }
  return [null, null]
}

/**
 * Fetch page targets from the CDP `/json/list` endpoint.
 * @param port - CDP debugging port.
 * @returns page entries, or `null` when the endpoint is unavailable or malformed.
 */
export async function listPages(port: number): Promise<CdpBrowserPage[] | null> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(3000) })
    const payload: unknown = await response.json()
    if (!Array.isArray(payload)) return null
    const pages: CdpBrowserPage[] = []
    for (const entry of payload) {
      if (!isRecord(entry) || entry.type !== 'page') continue
      pages.push({
        title: typeof entry.title === 'string' ? entry.title : null,
        url: typeof entry.url === 'string' ? entry.url : '',
      })
    }
    return pages
  } catch (error) {
    // Unreachable ports and invalid JSON both mean the CDP endpoint is unavailable.
    void error
    return null
  }
}

/**
 * Report whether a browser on the port has a ready MasterGo file editor page.
 * @param port - CDP debugging port.
 * @param fileId - optional MasterGo file id used to filter file pages.
 * @returns port and page readiness report.
 */
export async function browserStatus(port: number, fileId: string): Promise<BrowserStatus> {
  const pages = await listPages(port)
  if (pages === null) return { port_up: false }
  const files = pages.filter(page => page.url.includes('/file/') && (!fileId || page.url.includes(fileId)))
  const ready = files.filter(page => (page.title ?? '').includes('设计文件'))
  return {
    port_up: true,
    file_pages: files.map(page => [page.title, page.url.slice(0, 100)] as [string | null, string]),
    ready: ready.length > 0,
    other_pages: pages.filter(page => !files.includes(page)).map(page => page.url.slice(0, 80)),
  }
}

function pyJsonCompact(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') return String(value)
  if (typeof value === 'string') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(pyJsonCompact).join(', ')}]`
  if (isRecord(value)) {
    return `{${Object.entries(value).map(([key, item]) => `${JSON.stringify(key)}: ${pyJsonCompact(item)}`).join(', ')}}`
  }
  return JSON.stringify(value)
}

/**
 * Run the browser launch or readiness-check operation.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON report, and structured status.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  void ctx
  const port = args.port ?? 9334
  const fileId = args.fileId ?? ''
  const urlArg = args.url ?? ''
  const profile = args.profile ?? path.join(os.homedir(), 'mg-cdp-profile')
  const browserPref = args.browser ?? 'auto'
  const check = args.check ?? false
  const wait = args.wait ?? 20

  let st = await browserStatus(port, fileId)
  let launched: BrowserLaunchInfo | null = null
  if (!st.port_up && !check) {
    const [name, exe] = findBrowser(browserPref)
    if (exe === null) {
      return {
        exitCode: 2,
        output: pyJsonCompact({ ok: false, rc: 2, error: '找不到 Chrome / Edge' }),
      }
    }
    const targetUrl = urlArg || (fileId ? `https://mastergo.com/file/${fileId}` : 'https://mastergo.com/files/home')
    const spawnArgs = [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profile}`,
      '--no-first-run',
      targetUrl,
    ]
    try {
      const child = spawn(exe, spawnArgs, {
        detached: process.platform === 'win32',
        stdio: 'ignore',
      })
      await new Promise<void>((resolvePromise, rejectPromise) => {
        child.once('spawn', () => { resolvePromise() })
        child.once('error', (error) => { rejectPromise(error) })
      })
      child.unref()
    } catch (error) {
      return {
        exitCode: 2,
        output: pyJsonCompact({ ok: false, rc: 2, error: `启动失败：${errorMessage(error)}` }),
      }
    }
    launched = { browser: name ?? '', exe, profile, url: targetUrl }
    for (let attempt = 0; attempt < wait * 2; attempt += 1) {
      await sleep(500)
      st = await browserStatus(port, fileId)
      if (st.port_up && st.file_pages && st.file_pages.length > 0) break
    }
    await sleep(3000)
    st = await browserStatus(port, fileId)
  }

  const rc = st.ready ? 0 : (st.port_up ? 3 : 2)
  let hint = ''
  if (rc === 3) {
    hint = '浏览器已开但文件编辑页未就绪：在该调试窗口里点「在浏览器打开」→ 登录 MasterGo → 打开设计稿'
      + `（https://mastergo.com/file/${fileId || '<fileId>'}），画布加载后重跑 --check`
  } else if (rc === 2) {
    hint = `端口 ${port} 未起：确认没有同端口的其它进程，或不带 --check 重跑以启动浏览器`
  }
  const payload = {
    ok: rc === 0,
    rc,
    port,
    launched,
    ...st,
    hint,
  }
  return { exitCode: rc, output: JSON.stringify(payload, null, 1), data: payload }
}
