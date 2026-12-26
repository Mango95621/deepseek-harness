/**
 * Converted record-loop strategy runner: dry-run extraction, server health
 * checks, MCP record/preview/confirm HTTP calls, and post-confirm checks.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/sqt-script-gen/gen-run
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import {
  asRecord,
  errorMessage,
  formatDateTime,
  isFile,
  isRecord,
  pyJsonDumps,
  pyTruthy,
  readText,
  splitLines,
  spawnCommand,
} from './helpers.ts'

/** Model-facing description of the record-loop orchestration runner. */
export const description = 'Run one record-loop command (undefined, start, record, preview, or confirm), '
  + 'update the trace JSON, and return the accumulated pretty JSON payload.'

/** Operation parameters mirroring the original `gen_run.py` subcommands. */
export const parameters = {
  cmd: {
    type: 'string',
    required: true,
    enum: ['undefined', 'start', 'record', 'preview', 'confirm'],
    description: 'Record-loop subcommand.',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Trace JSON path accumulated across commands.',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
  autoTestRoot: {
    type: 'string',
    description: 'auto_test submodule root.',
  },
  featuresDir: {
    type: 'string',
    description: 'Features directory (recorded CLI argument).',
  },
  feature: {
    type: 'string',
    description: 'Target feature relative to features/.',
  },
  hint: {
    type: 'string',
    description: 'Undefined-step marker in behave dry-run output.',
  },
  timeout: {
    type: 'integer',
    description: 'Command timeout in seconds.',
  },
  host: {
    type: 'string',
    description: 'Server host.',
  },
  port: {
    type: 'integer',
    description: 'Server port.',
  },
  healthPath: {
    type: 'string',
    description: 'Health check path.',
  },
  apiStart: {
    type: 'string',
    description: 'Session start API path.',
  },
  serverModule: {
    type: 'string',
    description: 'Server module name.',
  },
  bootWait: {
    type: 'number',
    description: 'Seconds to wait after server boot.',
  },
  scenario: {
    type: 'string',
    description: 'Scenario passed to start.',
  },
  apiRecord: {
    type: 'string',
    description: 'Record API path.',
  },
  payload: {
    type: 'string',
    description: 'Record payload JSON string.',
  },
  apiPreview: {
    type: 'string',
    description: 'Preview API path.',
  },
  apiConfirm: {
    type: 'string',
    description: 'Confirm API path.',
  },
  targetFile: {
    type: 'string',
    description: 'Target step file written by confirm.',
  },
  lintModule: {
    type: 'string',
    description: 'Endpoint lint module name.',
  },
  lintArgs: {
    type: 'string',
    description: 'Endpoint lint arguments.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Required field names by subcommand in original argparse order. */
const REQUIRED: Record<string, readonly string[]> = {
  undefined: ['autoTestRoot', 'featuresDir', 'feature', 'hint', 'timeout', 'out'],
  start: ['host', 'port', 'healthPath', 'apiStart', 'serverModule', 'autoTestRoot', 'bootWait', 'scenario', 'timeout', 'out'],
  record: ['host', 'port', 'apiRecord', 'payload', 'timeout', 'out'],
  preview: ['host', 'port', 'apiPreview', 'timeout', 'out'],
  confirm: [
    'host', 'port', 'apiConfirm', 'targetFile', 'autoTestRoot', 'featuresDir',
    'feature', 'hint', 'lintModule', 'lintArgs', 'timeout', 'out',
  ],
}

/** Convert camelCase parameter names to kebab flags for messages. */
function flagName(name: string): string {
  return `--${name.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`)}`
}

/** Load the existing trace object or return an empty record. */
function loadOut(path: string): Record<string, unknown> {
  if (!isFile(path)) return {}
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return isRecord(parsed) ? parsed : {}
  } catch (_error) {
    // Unreadable or invalid trace JSON restarts from an empty object.
    return {}
  }
}

/** Save one trace object with Python's pretty JSON formatting (no trailing newline). */
function saveOut(path: string, payload: Record<string, unknown>): string {
  mkdirSync(dirname(path), { recursive: true })
  const text = JSON.stringify(payload, null, 2)
  writeFileSync(path, text, 'utf8')
  return text
}

/** One HTTP response outcome mirroring urllib's return pair. */
interface HttpOutcome {
  /** HTTP status code, or 0 on transport failure. */
  status: number
  /** Response body or failure message. */
  text: string
}

/** Perform one HTTP request with timeout and redirect handling. */
function requestOnce(
  method: 'GET' | 'POST',
  url: string,
  body: string | null,
  timeoutMs: number,
  redirects: number,
): Promise<HttpOutcome> {
  return new Promise((resolvePromise) => {
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch (error) {
      resolvePromise({ status: 0, text: `HTTP 调用失败: ${errorMessage(error)}` })
      return
    }
    const isHttps = parsed.protocol === 'https:'
    const requestImpl = isHttps ? httpsRequest : httpRequest
    const headers: Record<string, string | number> = {}
    if (body !== null) {
      headers['Content-Type'] = 'application/json'
      headers['Content-Length'] = Buffer.byteLength(body, 'utf8')
    }
    const request = requestImpl(parsed, { method, headers }, (response) => {
      const status = response.statusCode ?? 0
      const location = response.headers.location
      if ([301, 302, 303, 307, 308].includes(status) && typeof location === 'string' && redirects > 0) {
        response.resume()
        const targetUrl = new URL(location, parsed).toString()
        const nextMethod = status === 307 || status === 308 ? method : 'GET'
        const nextBody = nextMethod === 'GET' ? null : body
        void requestOnce(nextMethod, targetUrl, nextBody, timeoutMs, redirects - 1)
          .then(resolvePromise)
        return
      }
      const chunks: Buffer[] = []
      response.on('data', (chunk: Buffer) => chunks.push(chunk))
      response.on('end', () => {
        resolvePromise({ status, text: Buffer.concat(chunks).toString('utf8') })
      })
      response.on('error', (error: Error) => {
        resolvePromise({ status: 0, text: `HTTP 调用失败: ${error.message}` })
      })
    })
    request.setTimeout(timeoutMs, () => {
      request.destroy(new Error(`timed out after ${timeoutMs / 1000} seconds`))
    })
    request.on('error', (error: Error) => {
      resolvePromise({ status: 0, text: `HTTP 调用失败: ${error.message}` })
    })
    if (body !== null) request.write(body)
    request.end()
  })
}

/** POST a JSON object and return status plus response body. */
function postJson(url: string, payload: Record<string, unknown>, timeoutSeconds: number): Promise<HttpOutcome> {
  const body = pyJsonDumps(payload)
  return requestOnce('POST', url, body, timeoutSeconds * 1000, 5)
}

/** GET a URL and return status plus response body. */
function getUrl(url: string, timeoutSeconds: number): Promise<HttpOutcome> {
  return requestOnce('GET', url, null, timeoutSeconds * 1000, 5)
}

/** Run behave dry-run and extract lines containing the hint. */
function behaveUndefined(
  autoRoot: string,
  feature: string,
  hint: string,
  timeout: number,
  cwd: string,
): { rc: number; lines: string[]; tail: string } {
  const target = feature.startsWith('features/') ? feature : `features/${feature}`
  const result = spawnCommand(['behave', '--dry-run', target], resolve(cwd, autoRoot), timeout)
  if (result.missing) return { rc: 127, lines: [], tail: 'behave 不可执行（冷启动依赖：需 behave 环境）' }
  if (result.timedOut) return { rc: 124, lines: [], tail: `behave 超时（>${timeout}s）` }
  const text = `${result.stdout}\n${result.stderr}`
  const lines = splitLines(text).filter(line => line.includes(hint)).map(line => line.trim())
  return { rc: result.rc, lines, tail: splitLines(text).slice(-15).join('\n') }
}

/** Finish one command by writing the trace and producing output. */
function finish(
  outPath: string,
  payload: Record<string, unknown>,
  issues: string[],
): { payload: Record<string, unknown>; text: string; rc: number } {
  payload['issues'] = issues
  payload['ok'] = issues.length === 0
  payload['rc'] = issues.length > 0 ? 1 : 0
  payload['updated_at'] = formatDateTime()
  const text = saveOut(outPath, payload)
  return { payload, text, rc: issues.length > 0 ? 1 : 0 }
}

/** Validate required fields for one subcommand. */
function validateArgs(args: Args): string | undefined {
  const required = REQUIRED[args.cmd]
  if (required === undefined) return `ERROR: invalid subcommand: ${String(args.cmd)}`
  const values: Record<string, unknown> = { ...args }
  const missing = required.filter(name => values[name] === undefined)
  if (missing.length > 0) {
    return `ERROR: the following arguments are required: ${missing.map(flagName).join(', ')}`
  }
  return undefined
}

/**
 * Run one record-loop command.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, pretty JSON output, and trace payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const invalid = validateArgs(args)
  if (invalid !== undefined) return { exitCode: 2, output: invalid }
  try {
    const outPath = resolve(ctx.cwd, args.out)
    const payload = loadOut(outPath)
    const issues: string[] = []

    if (args.cmd === 'undefined') {
      const timeout = args.timeout ?? 0
      const result = behaveUndefined(
        args.autoTestRoot ?? '',
        args.feature ?? '',
        args.hint ?? '',
        timeout,
        ctx.cwd,
      )
      payload['dry_run_before'] = {
        rc: result.rc,
        undefined: result.lines,
        count: result.lines.length,
        tail: result.tail,
      }
      if (result.rc === 127) issues.push(result.tail)
      const done = finish(outPath, payload, issues)
      return { exitCode: done.rc, output: done.text, data: done.payload }
    }

    if (args.cmd === 'start') {
      const timeout = args.timeout ?? 0
      const base = `http://${args.host ?? ''}:${args.port ?? ''}`
      let health = await getUrl(`${base}${args.healthPath ?? ''}`, timeout)
      let hc = health.status
      let hb = health.text
      if (hc !== 200) {
        // Converted modules never spawn Python; wait for an externally started server.
        await new Promise<void>((resolveWait) => {
          setTimeout(resolveWait, Math.max(0, (args.bootWait ?? 0) * 1000))
        })
        health = await getUrl(`${base}${args.healthPath ?? ''}`, timeout)
        hc = health.status
        hb = health.text
        if (hc !== 200) {
          issues.push(`服务健康检查未通过（${base}${args.healthPath ?? ''} rc=${hc}）: ${hb.slice(0, 200)}`)
        }
      }
      payload['server'] = { base, health_rc: hc, spawned: false }
      if (issues.length > 0) {
        const done = finish(outPath, payload, issues)
        return { exitCode: done.rc, output: done.text, data: done.payload }
      }
      const started = await postJson(
        `${base}${args.apiStart ?? ''}`,
        { scenario: args.scenario ?? '' },
        timeout,
      )
      payload['session_start'] = { rc: started.status, body: started.text.slice(0, 400) }
      if (started.status !== 200) {
        issues.push(`start 失败 rc=${started.status}: ${started.text.slice(0, 200)}`)
      }
      const done = finish(outPath, payload, issues)
      return { exitCode: done.rc, output: done.text, data: done.payload }
    }

    if (args.cmd === 'record') {
      const timeout = args.timeout ?? 0
      const rawPayload = args.payload ?? ''
      let body: unknown
      try {
        body = JSON.parse(rawPayload)
      } catch (_error) {
        const done = finish(outPath, payload, [`record payload 非法 JSON: ${rawPayload.slice(0, 120)}`])
        return { exitCode: done.rc, output: done.text, data: done.payload }
      }
      const recordBody = asRecord(body)
      const result = await postJson(
        `http://${args.host ?? ''}:${args.port ?? ''}${args.apiRecord ?? ''}`,
        recordBody,
        timeout,
      )
      const records = Array.isArray(payload['records']) ? payload['records'] : []
      records.push({
        rc: result.status,
        tool_name: recordBody['tool_name'] ?? null,
        step_raw: recordBody['step_raw'] ?? null,
        body: result.text.slice(0, 300),
      })
      payload['records'] = records
      payload['records_count'] = records.length
      if (result.status !== 200) {
        issues.push(`record 失败 rc=${result.status}: ${result.text.slice(0, 200)}`)
      }
      const done = finish(outPath, payload, issues)
      return { exitCode: done.rc, output: done.text, data: done.payload }
    }

    if (args.cmd === 'preview') {
      const timeout = args.timeout ?? 0
      const result = await postJson(
        `http://${args.host ?? ''}:${args.port ?? ''}${args.apiPreview ?? ''}`,
        {},
        timeout,
      )
      let parsed: unknown = {}
      try {
        parsed = JSON.parse(result.text)
      } catch (_error) {
        // Non-JSON preview bodies leave empty conflict lists.
        parsed = {}
      }
      const parsedRecord = asRecord(parsed)
      const data = asRecord(parsedRecord['data'])
      const conflicts = data['conflicts']
      const violations = data['endpoint_violations']
      payload['preview'] = {
        rc: result.status,
        conflicts: pyTruthy(conflicts) ? conflicts : [],
        endpoint_violations: pyTruthy(violations) ? violations : [],
        body_head: result.text.slice(0, 1500),
      }
      payload['awaiting_confirmation'] = true
      const done = finish(outPath, payload, [])
      return { exitCode: done.rc, output: done.text, data: done.payload }
    }

    // confirm
    const timeout = args.timeout ?? 0
    const base = `http://${args.host ?? ''}:${args.port ?? ''}`
    const confirmed = await postJson(
      `${base}${args.apiConfirm ?? ''}`,
      { target_file: args.targetFile ?? '' },
      timeout,
    )
    payload['confirm'] = {
      rc: confirmed.status,
      target_file: args.targetFile ?? '',
      body: confirmed.text.slice(0, 400),
    }
    if (confirmed.status !== 200) {
      issues.push(`confirm 失败 rc=${confirmed.status}: ${confirmed.text.slice(0, 200)}`)
    }
    const after = behaveUndefined(
      args.autoTestRoot ?? '',
      args.feature ?? '',
      args.hint ?? '',
      timeout,
      ctx.cwd,
    )
    payload['dry_run_after'] = {
      rc: after.rc,
      count: after.lines.length,
      undefined: after.lines,
      tail: after.tail,
    }
    if (after.lines.length !== 0) {
      issues.push(`[D5] confirm 后仍有 ${after.lines.length} 条 undefined：不视为完成`)
    }
    // Converted modules never spawn Python; the lint module reports missing.
    const lintRc: number = 127
    const lintTail = `业务脚本缺失（禁止替代实现）: ${args.lintModule ?? ''}`
    payload['endpoint_lint'] = { rc: lintRc, tail: lintTail }
    if (lintRc !== 0) {
      issues.push(`[D6] api_endpoint_lint rc=${lintRc}（幽灵端点/能力文档白名单不符）: ${lintTail.slice(0, 200)}`)
    }
    const targetPath = resolve(ctx.cwd, args.autoTestRoot ?? '', args.targetFile ?? '')
    if (isFile(targetPath)) {
      const targetText = readText(targetPath)
      const marks = targetText.match(/#\s*hand-fixed/g)?.length ?? 0
      payload['hand_fixed_marks'] = marks
    }
    const done = finish(outPath, payload, issues)
    return { exitCode: done.rc, output: done.text, data: done.payload }
  } catch (error) {
    return { exitCode: 1, output: errorMessage(error) }
  }
}
