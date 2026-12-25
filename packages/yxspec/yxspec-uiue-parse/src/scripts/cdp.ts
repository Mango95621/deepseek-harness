/**
 * Shared Chrome DevTools Protocol helpers for the UIUE parse scripts.
 * @module @deepseek-ai/dsh-yxspec-uiue-parse/src/scripts/cdp
 */

/** One target entry returned by the CDP `/json/list` endpoint. */
export interface CdpTarget {
  /** Target id. */
  id: string
  /** Target kind, for example `page`. */
  type: string
  /** Target URL, or an empty string when the endpoint omits it. */
  url: string
  /** WebSocket debugger URL for the target. */
  webSocketDebuggerUrl: string
}

/** Decoded response to one CDP command. */
export interface CdpResponse {
  /** Echoed request id. */
  id?: number
  /** Protocol error reported for the request. */
  error?: unknown
  /** Command result value. */
  result?: unknown
}

/** Result fields of one `Runtime.evaluate` response. */
export interface EvaluateResult {
  /** Command-level exception details, present when evaluation threw. */
  exceptionDetails?: unknown
  /** Inner evaluation result payload. */
  result?: {
    /** Page value returned when `returnByValue` is enabled. */
    value?: unknown
    /** Inner exception details, present when evaluation threw. */
    exceptionDetails?: unknown
  }
}

/** Connected WebSocket session for one CDP page target. */
export interface CdpConnection {
  /**
   * Send one CDP command and wait for its response.
   * @param method - CDP method name.
   * @param params - method parameters.
   * @returns decoded response message.
   */
  send(method: string, params: Record<string, unknown>): Promise<CdpResponse>
  /** Close the underlying WebSocket. */
  close(): void
}

/**
 * Check whether a value is a non-array object record.
 * @param value - value to test.
 * @returns whether the value is a plain object record.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Extract a human-readable message from an unknown thrown value.
 * @param error - thrown value.
 * @returns the error message or its string form.
 */
export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * Decode one CDP WebSocket message payload.
 * @param data - message payload received from the WebSocket.
 * @returns decoded response fields.
 */
function decodeMessage(data: unknown): CdpResponse {
  let text: string | undefined
  if (typeof data === 'string') text = data
  else if (data instanceof ArrayBuffer) text = new TextDecoder().decode(data)
  else if (ArrayBuffer.isView(data)) text = new TextDecoder().decode(data)
  if (text === undefined) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    // Malformed frames carry no response; ignore them and keep waiting.
    return {}
  }
  if (!isRecord(parsed)) return {}
  const response: CdpResponse = {}
  if (typeof parsed.id === 'number') response.id = parsed.id
  if (Object.hasOwn(parsed, 'error')) response.error = parsed.error
  if (Object.hasOwn(parsed, 'result')) response.result = parsed.result
  return response
}

/**
 * List CDP targets from `http://127.0.0.1:<port>/json/list`.
 * @param cdp - CDP port string.
 * @returns decoded target entries.
 */
export async function fetchCdpTargets(cdp: string): Promise<CdpTarget[]> {
  const response = await fetch(`http://127.0.0.1:${cdp}/json/list`)
  const payload: unknown = await response.json()
  if (!Array.isArray(payload)) return []
  const targets: CdpTarget[] = []
  for (const entry of payload) {
    if (!isRecord(entry)) continue
    targets.push({
      id: typeof entry.id === 'string' ? entry.id : '',
      type: typeof entry.type === 'string' ? entry.type : '',
      url: typeof entry.url === 'string' ? entry.url : '',
      webSocketDebuggerUrl: typeof entry.webSocketDebuggerUrl === 'string' ? entry.webSocketDebuggerUrl : '',
    })
  }
  return targets
}

/**
 * Find the MasterGo document page among CDP targets.
 * @param targets - targets returned by {@link fetchCdpTargets}.
 * @returns the first page target whose URL contains `/file/`.
 */
export function findMasterGoPage(targets: readonly CdpTarget[]): CdpTarget | undefined {
  return targets.find(target => target.type === 'page' && /\/file\//.test(target.url))
}

/** Located MasterGo document page plus every page target in the listing. */
export interface MasterGoPageLookup {
  /** Matched MasterGo document page, when one is open. */
  page: CdpTarget | undefined
  /** Every page target in listing order. */
  pages: CdpTarget[]
}

/**
 * List CDP targets and locate the MasterGo document page.
 * @param cdp - CDP port string.
 * @returns the matched page and all page targets.
 */
export async function locateMasterGoPage(cdp: string): Promise<MasterGoPageLookup> {
  const targets = await fetchCdpTargets(cdp)
  return {
    page: findMasterGoPage(targets),
    pages: targets.filter(target => target.type === 'page'),
  }
}

/**
 * Join page URLs for a page-missing error message.
 * @param pages - page targets from {@link locateMasterGoPage}.
 * @returns page URLs joined with ` | `.
 */
export function pageUrls(pages: readonly CdpTarget[]): string {
  return pages.map(page => page.url).join(' | ')
}

/**
 * Open a CDP WebSocket connection to one target.
 * @param webSocketUrl - target WebSocket debugger URL.
 * @returns connected session.
 */
export async function connectCdp(webSocketUrl: string): Promise<CdpConnection> {
  const ws = new WebSocket(webSocketUrl)
  let nextId = 0
  const pending = new Map<number, (message: CdpResponse) => void>()
  ws.addEventListener('message', (event) => {
    const message = decodeMessage(event.data)
    if (message.id === undefined) return
    const resolve = pending.get(message.id)
    if (resolve === undefined) return
    pending.delete(message.id)
    resolve(message)
  })
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => { resolve() })
    ws.addEventListener('error', () => { reject(new Error('CDP WebSocket error')) })
  })
  return {
    send(method, params) {
      const id = ++nextId
      return new Promise<CdpResponse>((resolve) => {
        pending.set(id, resolve)
        ws.send(JSON.stringify({ id, method, params }))
      })
    },
    close() {
      ws.close()
    },
  }
}

/**
 * Evaluate one expression in the page through `Runtime.evaluate`.
 * @param connection - active CDP connection.
 * @param expression - self-contained page-context expression.
 * @returns decoded CDP response.
 */
export function evaluateInPage(connection: CdpConnection, expression: string): Promise<CdpResponse> {
  return connection.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
}

/**
 * Read the fields the scripts use from a `Runtime.evaluate` response.
 * @param response - decoded CDP response.
 * @returns extracted evaluation fields.
 */
export function readEvaluateResult(response: CdpResponse): EvaluateResult {
  if (!isRecord(response.result)) return {}
  const commandResult = response.result
  const evaluated: EvaluateResult = {}
  if (commandResult.exceptionDetails) evaluated.exceptionDetails = commandResult.exceptionDetails
  if (isRecord(commandResult.result)) {
    const inner = commandResult.result
    evaluated.result = {}
    if (Object.hasOwn(inner, 'value')) evaluated.result.value = inner.value
    if (Object.hasOwn(inner, 'exceptionDetails')) evaluated.result.exceptionDetails = inner.exceptionDetails
  }
  return evaluated
}

/**
 * Return the page value from a `Runtime.evaluate` response when present.
 * @param response - decoded CDP response.
 * @returns the evaluated value, or `undefined` when absent.
 */
export function evaluateValue(response: CdpResponse): unknown {
  return readEvaluateResult(response).result?.value
}

/**
 * Evaluate one expression on a page target and close the connection.
 * @param page - matched page target.
 * @param expression - self-contained page-context expression.
 * @returns decoded CDP response.
 */
export async function evaluatePageExpression(page: CdpTarget, expression: string): Promise<CdpResponse> {
  const connection = await connectCdp(page.webSocketDebuggerUrl)
  try {
    return await evaluateInPage(connection, expression)
  } finally {
    connection.close()
  }
}

/** Failure of one MasterGo page evaluation. */
export interface PageEvaluationFailure {
  /** Exit code matching the original script contract. */
  exitCode: number
  /** Log line reported for the failure. */
  message: string
}

/** Result of evaluating one expression on the MasterGo page. */
export type PageEvaluationResult =
  | { ok: true; value: unknown }
  | { ok: false; failure: PageEvaluationFailure }

/**
 * Evaluate one expression on the MasterGo page and classify protocol failures.
 * @param page - matched page target.
 * @param expression - self-contained page-context expression.
 * @param noValueLimit - maximum characters of the raw result shown when no value returns.
 * @returns evaluated value or the rendered failure.
 */
export async function evaluateMasterGoPage(
  page: CdpTarget,
  expression: string,
  noValueLimit: number,
): Promise<PageEvaluationResult> {
  const response = await evaluatePageExpression(page, expression)
  if (response.error) {
    return { ok: false, failure: { exitCode: 4, message: 'CDP 错误: ' + JSON.stringify(response.error) } }
  }
  const value = evaluateValue(response)
  if (!value) {
    return {
      ok: false,
      failure: { exitCode: 5, message: '无返回值: ' + JSON.stringify(response.result).slice(0, noValueLimit) },
    }
  }
  return { ok: true, value }
}
