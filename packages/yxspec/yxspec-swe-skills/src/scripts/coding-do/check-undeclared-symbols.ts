/**
 * Scan module sources for external symbols and verify them against upstream APIs,
 * repo interface headers, and the system whitelist.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/coding-do/check-undeclared-symbols
 */

import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** System symbols allowed without upstream or header verification, grouped by category. */
export const SYSTEM_WHITELIST: Record<string, Set<string>> = {
  cstd_io: new Set(['printf', 'sprintf', 'snprintf', 'fprintf', 'vprintf', 'vsprintf', 'vsnprintf']),
  cstd_string: new Set([
    'strlen', 'strcmp', 'strncmp', 'strcpy', 'strncpy', 'strcat', 'strncat', 'strchr', 'strstr',
    'memset', 'memcpy', 'memcmp', 'memmove',
  ]),
  cstd_mem: new Set(['malloc', 'free', 'calloc', 'realloc']),
  cstd_conv: new Set(['atoi', 'atol', 'strtol', 'strtoul', 'abs', 'labs']),
  cstd_null: new Set(['NULL', 'TRUE', 'FALSE', 'EOF']),
  utils_mem: new Set(['utils_mem_memset', 'utils_mem_memcpy', 'utils_mem_memcmp', 'utils_mem_memmove']),
  utils_str: new Set([
    'utils_str_strlen', 'utils_str_strcmp', 'utils_str_strncmp', 'utils_str_strcpy',
    'utils_str_strncpy', 'utils_str_strcat', 'utils_str_strchr', 'utils_str_strstr',
  ]),
  utils_crypto: new Set(['utils_md5_*', 'utils_aes_*', 'utils_sha256_*', 'utils_base64_*']),
  utils_stream: new Set(['utils_stream_*']),
  log_macro: new Set(['LOG_DEBUG', 'LOG_INFO', 'LOG_WARN', 'LOG_ERROR']),
  base_type: new Set([
    'INT8U', 'INT8S', 'INT16U', 'INT16S', 'INT32U', 'INT32S', 'INT64U', 'INT64S',
    'UINT8', 'UINT16', 'UINT32', 'UINT64',
    'BOOLEAN', 'VOID', 'CHAR', 'FP32', 'FP64', 'INTPTR', 'UINTPTR',
  ]),
  rtn_code: new Set(['RTN_OK', 'RTN_ERR', 'RTN_FAIL']),
  module_macro: new Set(['MODULE_DECLARE', 'MODULE_CREATE', 'MODULE_REGISTER', 'MODULE_FUNC_REGISTER']),
  os_macro: new Set(['OS_ASSERT', 'RETURN_VOID']),
  c_keyword: new Set([
    'extern', 'static', 'const', 'volatile', 'register', 'inline', 'sizeof',
    'return', 'if', 'for', 'while', 'switch', 'do', 'else', 'case', 'break',
    'continue', 'goto', 'default', 'defined',
  ]),
  posix_socket: new Set([
    'socket', 'connect', 'close', 'select', 'recv', 'send', 'recvfrom', 'sendto',
    'bind', 'listen', 'accept', 'shutdown', 'setsockopt', 'getsockopt', 'ioctl', 'fcntl',
    'htons', 'htonl', 'ntohs', 'ntohl',
    'inet_addr', 'inet_ntoa', 'inet_pton', 'inet_aton', 'strerror',
    'FD_SET', 'FD_ZERO', 'FD_CLR', 'FD_ISSET', 'FD_INIT',
  ]),
  posix_fs: new Set([
    'fopen', 'fclose', 'fread', 'fwrite', 'fseek', 'feof', 'ftell', 'fflush',
    'open', 'read', 'write', 'lseek', 'unlink', 'remove', 'stat',
  ]),
  fs: new Set(['fopen_m', 'fclose_m', 'fread_m', 'fwrite_m', 'fseek_m']),
  project_macro: new Set([
    'UNUSED', 'LOG_INFO_HEX', 'LOG_DEBUG_HEX', 'LOG_WARN_HEX', 'LOG_ERROR_HEX',
    'OS_RESET_ERRID', 'PERIOD_MILTICK', 'PERIOD_SECOND', 'PERIOD_MINUTE',
    'SECOND', 'MINUTE',
  ]),
}

const FLAT_WHITELIST = new Set<string>(
  Object.values(SYSTEM_WHITELIST).flatMap(group => [...group]),
)

/** Prefix whitelist for utility/SDK and core infrastructure symbols. */
export const SYSTEM_PREFIX_WHITELIST: readonly string[] = [
  'utils_mem_', 'utils_str_', 'utils_list_', 'utils_rbuf_', 'utils_crc_',
  'utils_md5_', 'utils_aes_', 'utils_sha256_', 'utils_base64_',
  'utils_stream_', 'lwip_', 'LWIP_',
  'core_', 'timer_', 'ia_sys_', 'sys_',
  'dsc_',
]

const COMMENT_OR_STRING_RE = /^\s*(\/\/|\/\*|\*)|^\s*\*|\".*\"\s*$/
const CALL_RE = /\b([A-Za-z_][A-Za-z_0-9]{2,})\s*\(/g

/** One symbol finding. */
export interface SymbolFinding {
  check: string
  symbol: string
  evidence: string
  suggestion: string
}

/** Whether a line is a comment or a string-only line.
 * @param line - parameter.
 * @returns boolean.
 */
export function isCommentOrString(line: string): boolean {
  return COMMENT_OR_STRING_RE.test(line)
}

/** Extract called symbol-like tokens from source text.
 * @param sourceText - parameter.
 * @returns Set<string>.
 */
export function extractCalledSymbols(sourceText: string): Set<string> {
  const symbols = new Set<string>()
  for (const line of sourceText.split(/\r\n|[\n\r]/)) {
    if (isCommentOrString(line)) continue
    let stripped = line.replace(/"(?:\\.|[^"\\])*"/g, '""')
    stripped = stripped.replace(/'(?:\\.|[^'\\])*'/g, "''")
    CALL_RE.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = CALL_RE.exec(stripped)) !== null) {
      const sym = match[1] ?? ''
      if (sym.length <= 4) continue
      const pre = stripped.slice(0, match.index + match[0].indexOf(sym)).trimEnd()
      if (pre.endsWith('.') || pre.endsWith('->')) continue
      symbols.add(sym)
    }
  }
  return symbols
}

/** Extract module-defined function/macro/typedef/function-pointer names from source text.
 * @param sourceText - parameter.
 * @returns Set<string>.
 */
export function extractDefinedSymbols(sourceText: string): Set<string> {
  const defined = new Set<string>()
  const patterns = [
    /\b([A-Za-z_][A-Za-z_0-9]{2,})\s*\([^;{}]*\)\s*\{/g,
    /#define\s+([A-Za-z_][A-Za-z_0-9]{2,})/g,
    /typedef\s+[^;{}]+\b([A-Za-z_][A-Za-z_0-9]{2,})\s*;/g,
    /\(\s*\*\s*([A-Za-z_][A-Za-z_0-9]{2,})\s*\)\s*\(/g,
  ]
  for (const pattern of patterns) {
    let match: RegExpExecArray | null
    while ((match = pattern.exec(sourceText)) !== null) {
      if (match[1]) defined.add(match[1])
    }
  }
  return defined
}

/** Load declared symbols and header paths from repo-interfaces JSON.
 * @param repoInterfacesFile - parameter.
 * @returns { declared: Set<string>; headers: string[] }.
 */
export function loadRepoInterfaces(repoInterfacesFile: string): { declared: Set<string>; headers: string[] } {
  const declared = new Set<string>()
  const headers: string[] = []
  if (!existsSync(repoInterfacesFile)) return { declared, headers }
  let data: unknown
  try {
    data = JSON.parse(readFileSync(repoInterfacesFile, 'utf8'))
  } catch (_error) {
    // Missing or malformed interface files contribute no declarations.
    return { declared, headers }
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return { declared, headers }
  const record = data as Record<string, unknown>
  const rawDeclared = Array.isArray(record.declared_symbols) ? record.declared_symbols : []
  for (const sym of rawDeclared) {
    if (typeof sym === 'string') {
      declared.add(sym)
    } else if (typeof sym === 'object' && sym !== null && !Array.isArray(sym)) {
      const name = (sym as Record<string, unknown>).name
      if (typeof name === 'string' && name.length > 0) declared.add(name)
    }
  }
  const rawHeaders = Array.isArray(record.resolved_headers)
    ? record.resolved_headers
    : Array.isArray(record.headers) ? record.headers : []
  for (const header of rawHeaders) {
    if (typeof header === 'string') headers.push(header)
  }
  return { declared, headers }
}

/** Search repository headers for a whole-word symbol match.
 * @param symbol - parameter.
 * @param headers - parameter.
 * @param sourceRoot - parameter.
 * @returns string | null.
 */
export function grepSymbolInHeaders(symbol: string, headers: readonly string[], sourceRoot: string): string | null {
  const wordRe = new RegExp('\\b' + symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b')
  for (const header of headers) {
    const path = sourceRoot ? join(sourceRoot, header) : header
    if (!existsSync(path)) continue
    let text: string
    try {
      text = readFileSync(path, 'utf8')
    } catch (_error) {
      // Unreadable headers are skipped.
      continue
    }
    let lineno = 0
    for (const line of text.split(/\r\n|[\n\r]/)) {
      lineno += 1
      if (wordRe.test(line)) return `${header}:${lineno}`
    }
  }
  return null
}

/** Model-facing description of the undeclared-symbol scanner. */
export const description = 'Scan module source files for referenced external symbols and verify them '
  + 'against upstream APIs, repo interface headers, and the system whitelist; prints JSON findings.'

/** Operation parameters mirroring the original `check_undeclared_symbols.py` CLI flags. */
export const parameters = {
  sourceFiles: {
    type: 'array',
    items: { type: 'string' },
    required: true,
    description: 'Source files (.c/.h) to scan.',
  },
  repoInterfaces: {
    type: 'string',
    description: 'Optional repo-interfaces-mod-NNN.json path.',
  },
  upstreamApis: {
    type: 'array',
    items: { type: 'string' },
    description: 'Optional upstream_apis names from the plan frontmatter.',
  },
  sourceRoot: {
    type: 'string',
    description: 'Header root relative to the workspace; defaults to project/source/app_src.',
  },
  mode: {
    type: 'string',
    enum: ['fail', 'warning'],
    description: 'fail exits 1 on findings; warning exits 0.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the undeclared-symbol scanner through the skill tool contract.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON payload, and findings data.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const sourceRoot = resolve(ctx.cwd, args.sourceRoot ?? 'project/source/app_src')
  const mode = args.mode ?? 'fail'
  const upstreamSet = new Set<string>(args.upstreamApis ?? [])
  let repoDeclared = new Set<string>()
  let repoHeaders: string[] = []
  if (args.repoInterfaces) {
    const loaded = loadRepoInterfaces(resolve(ctx.cwd, args.repoInterfaces))
    repoDeclared = loaded.declared
    repoHeaders = loaded.headers
  }
  const allowed = new Set<string>([...FLAT_WHITELIST, ...upstreamSet, ...repoDeclared])

  const allSymbols = new Set<string>()
  const moduleDefined = new Set<string>()
  for (const sourceFile of args.sourceFiles) {
    const path = resolve(ctx.cwd, sourceFile)
    if (!existsSync(path)) continue
    let text: string
    try {
      text = readFileSync(path, 'utf8')
    } catch (_error) {
      // Unreadable source files are skipped.
      continue
    }
    for (const sym of extractCalledSymbols(text)) allSymbols.add(sym)
    for (const sym of extractDefinedSymbols(text)) moduleDefined.add(sym)
  }
  for (const sym of moduleDefined) allowed.add(sym)

  const findings: SymbolFinding[] = []
  for (const sym of [...allSymbols].sort()) {
    if (allowed.has(sym)) continue
    if (SYSTEM_PREFIX_WHITELIST.some(prefix => sym.startsWith(prefix))) continue
    if (grepSymbolInHeaders(sym, repoHeaders, sourceRoot) !== null) continue
    findings.push({
      check: 'undeclared_symbol',
      symbol: sym,
      evidence: 'no_match_in_upstream_apis_no_match_in_repo_headers',
      suggestion: '在 upstream_apis[] 添加 / 或在 repo_interfaces_*.json 补登 / '
        + '或确认它属于 SYSTEM_WHITELIST / C 标准库',
    })
  }

  const payload = {
    passed: findings.length === 0,
    tool: 'check_undeclared_symbols',
    mode,
    checked_files: args.sourceFiles,
    extracted_symbols_count: allSymbols.size,
    allowed_via_upstream: upstreamSet.size,
    allowed_via_repo_declared: repoDeclared.size,
    findings,
  }
  const exitCode = mode === 'fail' && findings.length > 0 ? 1 : 0
  return { exitCode, output: JSON.stringify(payload), data: payload }
}
