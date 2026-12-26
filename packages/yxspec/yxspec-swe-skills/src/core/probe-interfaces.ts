/**
 * Probe real project interfaces: resolve upstream module names to headers and
 * extract function declarations and macros from the source tree.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/core/probe-interfaces
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import type { Dirent } from 'node:fs'
import { basename, dirname, isAbsolute, join, normalize, relative, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../types.ts'

const DEFAULT_SOURCE_ROOT = 'project/source/app_src'
const FUNCTION_DECL_SOURCE = '^\\s*'
  + '(?!\\s*typedef\\b)'
  + '(?:static\\s+|extern\\s+|inline\\s+|__inline\\s+)*'
  + '(?:const\\s+|volatile\\s+|unsigned\\s+|signed\\s+)*'
  + '(?:struct\\s+\\w+\\s*\\*?|union\\s+\\w+\\s*\\*?|enum\\s+\\w+\\s*\\*?|\\w+)'
  + '(?:\\s+\\**\\s*|\\*\\s*)'
  + '(?<name>[A-Za-z_]\\w*)'
  + '\\s*\\([^;{]*\\)\\s*;'
const MACRO_DEF_SOURCE = '^\\s*#\\s*define\\s+(?<name>[A-Z_][A-Z0-9_]{1,})\\b'
const INCLUDE_SOURCE = '#\\s*include\\s+[<"]([^">]+)[">]'
const C_KEYWORDS = new Set([
  'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'default',
  'break', 'continue', 'return', 'goto', 'sizeof', 'typedef',
  'struct', 'union', 'enum', 'static', 'extern', 'const', 'volatile',
  'inline', '__inline', 'register', 'auto', 'void', 'char', 'short',
  'int', 'long', 'float', 'double', 'signed', 'unsigned',
  'INT8U', 'INT8S', 'INT16U', 'INT16S', 'INT32U', 'INT32S',
  'UINT8', 'UINT16', 'UINT32', 'UINT64', 'BOOL', 'BOOLEAN',
])

/** One interface symbol extracted from a header. */
export interface ProbedSymbol {
  /** Symbol name. */
  name: string
  /** Symbol kind. */
  kind: 'function' | 'macro'
  /** Header path relative to the source root. */
  file: string
  /** 1-based line in the original header, or 0 when not located. */
  line: number
  /** Visibility classification. */
  visibility: 'public'
  /** Owning upstream module, added during probing. */
  upstream_module?: string
}

/** One missing header diagnostic. */
export interface MissingHeader {
  /** Header path when scanning an existing header failed. */
  path?: string
  /** Upstream module name. */
  module?: string
  /** Failure reason. */
  error: string
  /** Candidate paths tried (up to six) for unresolved modules. */
  candidates_tried?: string[]
}

/** Header candidate existence row. */
interface HeaderCandidate {
  rel: string
  exists: boolean
}

/** Resolved header entry. */
interface ResolvedHeader {
  module: string
  header: string
  resolved_by?: 'include-backtrace'
}

/** Missing module candidates entry. */
interface MissingModule {
  module: string
  candidates_tried: string[]
}

/** Result written by probing interfaces. */
interface ProbeOutput {
  module_id: string
  module_name: string
  if_plan_action: string
  baseline_action: 'new' | 'evolve'
  probed_at: string
  upstream_modules?: string[]
  resolved_headers?: string[]
  declared_symbols: ProbedSymbol[]
  missing_headers: MissingHeader[]
  note?: string
}

/* jscpd:ignore-start -- Python-compatible JSON and filesystem helpers. */

/** Read the message text of a thrown value. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Encode one JSON string literal with Python escaping rules. */
function pyJsonString(value: string, ensureAscii: boolean): string {
  let out = '"'
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0
    if (character === '"') out += '\\"'
    else if (character === '\\') out += '\\\\'
    else if (character === '\b') out += '\\b'
    else if (character === '\f') out += '\\f'
    else if (character === '\n') out += '\\n'
    else if (character === '\r') out += '\\r'
    else if (character === '\t') out += '\\t'
    else if (code < 0x20 || (ensureAscii && code >= 0x7f)) {
      out += `\\u${code.toString(16).padStart(4, '0')}`
    } else {
      out += character
    }
  }
  return `${out}"`
}

/** Serialize a value with Python `json.dumps` default separators. */
function encodePyJson(value: unknown, ensureAscii: boolean): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'string') return pyJsonString(value, ensureAscii)
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return 'NaN'
    if (value === Infinity) return 'Infinity'
    if (value === -Infinity) return '-Infinity'
    return String(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map(item => encodePyJson(item, ensureAscii)).join(', ')}]`
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .map(([key, item]) => `${pyJsonString(key, ensureAscii)}: ${encodePyJson(item, ensureAscii)}`)
    return `{${entries.join(', ')}}`
  }
  return 'null'
}

/** Serialize a value with Python `json.dumps(..., ensure_ascii=False)` rules. */
function pyJsonDumps(value: unknown): string {
  return encodePyJson(value, false)
}

/** Escape a literal string for use inside a RegExp. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Count newlines before an offset for 1-based line numbers. */
function lineNoAt(text: string, offset: number): number {
  let line = 1
  for (let index = 0; index < offset && index < text.length; index += 1) {
    if (text[index] === '\n') line += 1
  }
  return line
}

/** Whether an absolute path exists as a directory. */
function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch (_error) {
    // Missing or inaccessible paths are not directories.
    return false
  }
}

/** Whether an absolute path exists as a regular file. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (_error) {
    // Missing or inaccessible paths are not files.
    return false
  }
}

/** Read a text file with universal newline normalization. */
function readTextNormalized(path: string): string {
  return readFileSync(path, 'utf8').replace(/\r\n?/g, '\n')
}

/** Read the basename stem of a path and lowercase it. */
function stemLower(path: string): string {
  const name = basename(path)
  const dot = name.lastIndexOf('.')
  const stem = dot > 0 ? name.slice(0, dot) : name
  return stem.toLowerCase()
}

/** Current local timestamp formatted as `YYYY-MM-DD HH:MM:SS`. */
function now(): string {
  const date = new Date()
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/* jscpd:ignore-end */

/** Whether a module directory exists one level below the source root. */
function hasModuleDir(rootAbs: string, name: string): boolean {
  if (name.length === 0) return false
  let entries: Dirent[] = []
  try {
    entries = readdirSync(rootAbs, { withFileTypes: true })
  } catch (_error) {
    // Missing source roots have no module directories.
    return false
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    if (isDirectory(join(rootAbs, entry.name, name))) return true
  }
  return false
}

/** Enumerate candidate interface headers for one upstream module. */
function candidateHeadersForModule(name: string, rootAbs: string): HeaderCandidate[] {
  const candidates: string[] = []
  const short = name.slice(3)
  candidates.push(
    `common/${name}/${name}_if.h`,
    `common/${name}/${name}_if.h`,
    `features/${name}/${name}_if.h`,
    `features/${name}/${name}_if.h`,
    `features/tsp/${name}/${name}_if.h`,
    `features/tsp/${name}/${name}_if.h`,
  )
  candidates.push(
    `common/${short}/${name}_if.h`,
    `common/${short}/${short}_if.h`,
    `common/${short}/${name}_if.h`,
    `features/${short}/${name}_if.h`,
    `features/${short}/${short}_if.h`,
    `features/${short}/${short}_if.h`,
    `al/api/${name}.h`,
    `al/api/ia_${short}.h`,
  )
  for (const base of ['features', 'common']) {
    const baseDir = join(rootAbs, base)
    if (!isDirectory(baseDir)) continue
    let subdirs: string[] = []
    try {
      subdirs = readdirSync(baseDir, { withFileTypes: true })
        .filter(entry => entry.isDirectory())
        .map(entry => entry.name)
    } catch (_error) {
      // Unreadable base directories contribute no subdirectory candidates.
      continue
    }
    for (const sub of subdirs) {
      candidates.push(
        `${base}/${sub}/${name}/${name}_if.h`,
        `${base}/${sub}/${name}/${name}_if.h`,
        `${base}/${sub}/${short}/${short}_if.h`,
        `${base}/${sub}/${name}_if.h`,
        `${base}/${sub}/${short}_if.h`,
        `${base}/${sub}/${short}/${short}_if.h`,
      )
    }
  }
  if (name.startsWith('ia_')) candidates.push(`al/api/${name}.h`)
  candidates.push(`al/api/${name}.h`, `features/tsp/${name}.h`, `${name}.h`)

  const seen = new Set<string>()
  const out: HeaderCandidate[] = []
  for (const rel of candidates) {
    if (seen.has(rel)) continue
    seen.add(rel)
    out.push({ rel, exists: existsSync(join(rootAbs, rel)) })
  }
  return out
}

/** Resolve a header-relative path against root for IO while honoring absolute includes. */
function resolveHeaderPath(rootAbs: string, headerRel: string): string {
  return isAbsolute(headerRel) ? headerRel : join(rootAbs, headerRel)
}

/** Backtrace a header path through `#include` lines when candidates all miss. */
function includeBacktraceHeader(
  name: string,
  rootAbs: string,
  rootDisplay: string,
  maxDepth = 4,
): string | null {
  const hits: { inc: string; stem: string }[] = []
  const nameLower = name.toLowerCase()
  const short = nameLower.slice(3)

  const walk = (dirAbs: string, relFromRoot: string, depth: number): void => {
    if (depth > maxDepth) return
    const dirDisplay = relFromRoot === '' ? rootDisplay : join(rootDisplay, relFromRoot)
    const norm = dirDisplay.replaceAll('\\', '/')
    let entries: Dirent[] = []
    try {
      entries = readdirSync(dirAbs, { withFileTypes: true })
    } catch (_error) {
      // Unreadable directories contribute no include hits.
      return
    }
    if (!(norm + '/').includes('/sdk/')) {
      for (const entry of entries) {
        if (entry.isDirectory()) continue
        const file = entry.name
        if (!file.endsWith('.c') && !file.endsWith('.h')) continue
        let text: string
        try {
          text = readTextNormalized(join(dirAbs, file))
        } catch (_error) {
          // Unreadable source files are skipped.
          continue
        }
        for (const match of text.matchAll(new RegExp(INCLUDE_SOURCE, 'g'))) {
          const inc = match[1] ?? ''
          const stem = stemLower(inc)
          if (stem.includes(nameLower) || (short.length > 0 && stem.includes(short) && stem.endsWith('_if'))) {
            hits.push({ inc, stem })
          }
        }
      }
    }
    if (depth >= maxDepth) return
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      walk(
        join(dirAbs, entry.name),
        relFromRoot === '' ? entry.name : join(relFromRoot, entry.name),
        depth + 1,
      )
    }
  }
  walk(rootAbs, '', 0)
  if (hits.length === 0) return null
  for (const hit of hits) {
    const candidate = resolve(rootAbs, hit.inc)
    if (isFile(candidate)) return hit.inc
  }
  const stems = new Set(hits.map(hit => basename(hit.inc)))
  const findInBase = (dirAbs: string): string | null => {
    let entries: Dirent[] = []
    try {
      entries = readdirSync(dirAbs, { withFileTypes: true })
    } catch (_error) {
      // Missing base directories stop the fallback walk.
      return null
    }
    for (const entry of entries) {
      if (entry.isDirectory()) continue
      if (stems.has(entry.name)) {
        const relDir = relative(rootAbs, dirAbs).replaceAll('\\', '/')
        return `${relDir}/${entry.name}`
      }
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const found = findInBase(join(dirAbs, entry.name))
      if (found !== null) return found
    }
    return null
  }
  for (const base of ['features', 'common', 'al']) {
    const found = findInBase(join(rootAbs, base))
    if (found !== null) return found
  }
  return null
}

/** Resolve upstream modules to headers and record missing candidates. */
function resolveHeadersFromModules(
  upstream: readonly string[],
  rootAbs: string,
  rootDisplay: string,
): { resolved: ResolvedHeader[]; missing: MissingModule[] } {
  const resolved: ResolvedHeader[] = []
  const missing: MissingModule[] = []
  for (const name of upstream) {
    const candidates = candidateHeadersForModule(name, rootAbs)
    const hit = candidates.find(candidate => candidate.exists)
    if (hit !== undefined) {
      resolved.push({ module: name, header: hit.rel })
      continue
    }
    const backtrace = includeBacktraceHeader(name, rootAbs, rootDisplay)
    if (backtrace !== null) {
      resolved.push({ module: name, header: backtrace, resolved_by: 'include-backtrace' })
    } else {
      missing.push({ module: name, candidates_tried: candidates.map(candidate => candidate.rel) })
    }
  }
  return { resolved, missing }
}

/** Join backslash continuation lines and unclosed parentheses. */
function joinContinuationLines(text: string): string {
  const outLines: string[] = []
  let buffer = ''
  let depth = 0
  for (const line of text.split('\n')) {
    if (buffer.length > 0 || depth > 0) buffer += ` ${line.trim()}`
    else buffer = line
    if (buffer.trimEnd().endsWith('\\')) {
      buffer = buffer.trimEnd().slice(0, -1)
      continue
    }
    if (!buffer.includes('{')) {
      let open = 0
      let close = 0
      for (const character of buffer) {
        if (character === '(') open += 1
        else if (character === ')') close += 1
      }
      depth = open - close
    } else {
      depth = 0
    }
    if (depth <= 0) {
      outLines.push(buffer)
      buffer = ''
      depth = 0
    }
  }
  if (buffer.length > 0) outLines.push(buffer)
  return outLines.join('\n')
}

/** Locate the first line mentioning a symbol invocation in the original header. */
function locateLineInOriginal(text: string, symbolName: string): number {
  const match = new RegExp(`\\b${escapeRegExp(symbolName)}\\s*\\(`).exec(text)
  return match === null ? 0 : lineNoAt(text, match.index)
}

/** Extract function declarations and macros from one header. */
function extractSymbolsFromHeader(
  headerRel: string,
  rootAbs: string,
  rootDisplay: string,
): [ProbedSymbol[], string | null] {
  const displayPath = isAbsolute(headerRel) ? normalize(headerRel) : join(rootDisplay, headerRel)
  const absPath = resolveHeaderPath(rootAbs, headerRel)
  if (!existsSync(absPath)) return [[], `header_not_found: ${displayPath}`]
  let text: string
  try {
    text = readTextNormalized(absPath)
  } catch (error) {
    return [[], `read_failed: ${displayPath} (${errorMessage(error)})`]
  }

  const textNoLineComment = text.replace(/\/\/[^\n]*/g, '')
  const textNoComment = textNoLineComment.replace(/\/\*[\s\S]*?\*\//g, '')
  const textJoined = joinContinuationLines(textNoComment)
  const file = headerRel.replaceAll('\\', '/')

  const symbols: ProbedSymbol[] = []
  const seen = new Set<string>()
  for (const match of textJoined.matchAll(new RegExp(FUNCTION_DECL_SOURCE, 'gm'))) {
    const name = match.groups?.['name'] ?? ''
    if (C_KEYWORDS.has(name) || seen.has(name)) continue
    const line = locateLineInOriginal(text, name)
    seen.add(name)
    symbols.push({ name, kind: 'function', file, line, visibility: 'public' })
  }
  for (const match of textNoComment.matchAll(new RegExp(MACRO_DEF_SOURCE, 'gm'))) {
    const name = match.groups?.['name'] ?? ''
    if (seen.has(name)) continue
    const line = lineNoAt(textNoComment, match.index)
    seen.add(name)
    symbols.push({ name, kind: 'macro', file, line, visibility: 'public' })
  }
  return [symbols, null]
}

/** Read a truthy string field from a JSON record. */
function truthyField(record: Record<string, unknown>, key: string): string {
  const value = record[key]
  if (value === null || value === undefined || value === false || value === 0 || value === '') return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean') return String(value)
  return ''
}

/** Sort symbols by upstream module, name, and kind. */
function compareSymbols(left: ProbedSymbol, right: ProbedSymbol): number {
  const leftModule = left.upstream_module ?? ''
  const rightModule = right.upstream_module ?? ''
  if (leftModule !== rightModule) return leftModule < rightModule ? -1 : 1
  if (left.name !== right.name) return left.name < right.name ? -1 : 1
  if (left.kind !== right.kind) return left.kind < right.kind ? -1 : 1
  return 0
}

/** Model-facing description of the interface probe. */
export const description = 'Probe real project interfaces from an upstream module list: resolve '
  + 'headers under the source root, extract public function declarations and macros, and write '
  + 'the repo-interfaces JSON.'

/** Operation parameters mirroring the original `probe_interfaces.py` CLI flags. */
export const parameters = {
  paramsFile: {
    type: 'string',
    description: 'params.json path used to derive module id/name/baseline/upstream.',
  },
  upstreamModulesHint: {
    type: 'string',
    description: 'Comma-separated upstream module names.',
  },
  moduleName: {
    type: 'string',
    description: 'Module name used in the result.',
  },
  moduleId: {
    type: 'string',
    description: 'Module ID (`--module-id` / `--module`).',
  },
  sourceRoot: {
    type: 'string',
    default: DEFAULT_SOURCE_ROOT,
    description: 'Project source root (default project/source/app_src).',
  },
  baselineAction: {
    type: 'string',
    enum: ['new', 'evolve', 'retain'],
    description: 'baseline_action fallback when params.json has none.',
  },
  out: {
    type: 'string',
    description: 'Output JSON path; derived from module ID when omitted.',
  },
  summary: {
    type: 'boolean',
    description: 'Print a single-line summary instead of JSON.',
  },
  extraModules: {
    type: 'string',
    description: 'Comma-separated extra upstream modules from SW-ARCH semantic extraction.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Build a fatal diagnostic result. */
function fatal(message: string, exitCode: number): ScriptResult {
  return { exitCode, output: message, data: { error: message } }
}

/**
 * Probe upstream interfaces and write the repo-interfaces JSON.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, summary/JSON output, and structured result.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const cwd = ctx.cwd
  const rawSource = args.sourceRoot !== undefined && args.sourceRoot !== ''
    ? args.sourceRoot
    : DEFAULT_SOURCE_ROOT
  const sourceRootDisplay = normalize(rawSource)
  const sourceRootAbs = resolve(cwd, rawSource)
  if (!existsSync(sourceRootAbs)) {
    return fatal(`FATAL: source-root not found: ${sourceRootDisplay}`, 3)
  }

  let paramsData: Record<string, unknown> = {}
  if (args.paramsFile !== undefined && args.paramsFile !== '') {
    const paramsDisplay = normalize(args.paramsFile)
    const paramsPath = resolve(cwd, args.paramsFile)
    if (!existsSync(paramsPath)) return fatal(`FATAL: params-file not found: ${paramsDisplay}`, 3)
    try {
      const parsed: unknown = JSON.parse(readFileSync(paramsPath, 'utf8'))
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return fatal('FATAL: params-file parse failed: params must be a JSON object', 3)
      }
      paramsData = parsed as Record<string, unknown>
    } catch (error) {
      return fatal(`FATAL: params-file parse failed: ${errorMessage(error)}`, 3)
    }
  }

  let outRaw: string
  if (args.out !== undefined && args.out !== '') {
    outRaw = args.out
  } else {
    const repoHint = truthyField(paramsData, 'repo_interfaces_out')
    if (repoHint !== '') {
      outRaw = repoHint
    } else {
      const fallbackId = args.moduleId !== undefined && args.moduleId !== ''
        ? args.moduleId
        : truthyField(paramsData, 'module_id')
      const nnn = fallbackId.includes('-') ? fallbackId.split('-')[1] ?? '' : fallbackId
      outRaw = `project/tasks/coding-plan/repo-interfaces-mod-${nnn}.json`
    }
  }
  const outDisplay = normalize(outRaw)
  const outAbs = resolve(cwd, outRaw)

  const argModuleId = args.moduleId !== undefined && args.moduleId !== '' ? args.moduleId : ''
  const moduleId = argModuleId !== '' ? argModuleId : truthyField(paramsData, 'module_id') || 'UNKNOWN'
  const argModuleName = args.moduleName !== undefined && args.moduleName !== '' ? args.moduleName : ''
  const moduleName = argModuleName !== '' ? argModuleName : truthyField(paramsData, 'module_name') || 'unknown'

  const baArg = args.baselineAction !== undefined && args.baselineAction !== 'new'
    ? args.baselineAction
    : undefined
  const baselineAction = baArg ?? (truthyField(paramsData, 'baseline_action') || 'new')

  if (moduleId === 'UNKNOWN') {
    return fatal('FATAL: --module-id 未提供且 --params-file 无 module_id 字段', 3)
  }

  let upstream: string[] = []
  const hintArg = args.upstreamModulesHint ?? ''
  if (hintArg !== '') {
    upstream = hintArg.split(',').map(item => item.trim()).filter(item => item.length > 0)
  } else {
    const hintValue = paramsData['upstream_modules_hint']
    if (Array.isArray(hintValue)) upstream = hintValue.map(item => String(item))
    else if (typeof hintValue === 'string' && hintValue.length > 0) upstream = Array.from(hintValue)
  }
  const extraArg = args.extraModules ?? ''
  if (extraArg !== '') {
    const seen = new Set(upstream)
    for (const name of extraArg.split(',').map(item => item.trim()).filter(item => item.length > 0)) {
      if (!seen.has(name)) {
        upstream.push(name)
        seen.add(name)
      }
    }
  }

  if (upstream.length === 0) {
    const short0 = moduleName.slice(3)
    const dirFound = hasModuleDir(sourceRootAbs, moduleName) || hasModuleDir(sourceRootAbs, short0)
    const result: ProbeOutput = {
      module_id: moduleId,
      module_name: moduleName,
      if_plan_action: baselineAction,
      baseline_action: dirFound ? 'evolve' : 'new',
      probed_at: now(),
      declared_symbols: [],
      missing_headers: [],
      note: 'upstream_modules_hint 为空：本模块无外部 API 依赖（或调用方未传）',
    }
    mkdirSync(dirname(outAbs), { recursive: true })
    writeFileSync(outAbs, JSON.stringify(result, null, 2), 'utf8')
    if (args.summary === true) {
      return {
        exitCode: 0,
        output: `[probe] ${moduleId} (${moduleName}) upstream=[] → empty JSON written`,
        data: result,
      }
    }
    return { exitCode: 0, output: '', data: result }
  }

  const { resolved, missing: missingModules } = resolveHeadersFromModules(
    upstream,
    sourceRootAbs,
    sourceRootDisplay,
  )
  const allSymbols: ProbedSymbol[] = []
  let scannedCount = 0
  const missingHeaders: MissingHeader[] = []
  for (const entry of resolved) {
    const [symbols, error] = extractSymbolsFromHeader(entry.header, sourceRootAbs, sourceRootDisplay)
    if (error !== null) {
      missingHeaders.push({ path: entry.header, error, module: entry.module })
      continue
    }
    scannedCount += 1
    for (const symbol of symbols) {
      allSymbols.push({ ...symbol, upstream_module: entry.module })
    }
  }
  for (const missing of missingModules) {
    missingHeaders.push({
      module: missing.module,
      error: 'header_not_found: 候选路径全部缺失',
      candidates_tried: missing.candidates_tried.slice(0, 6),
    })
  }

  const dedup = new Map<string, ProbedSymbol>()
  for (const symbol of allSymbols) {
    const key = `${symbol.name}\u0000${symbol.kind}`
    if (!dedup.has(key)) dedup.set(key, symbol)
  }
  const declaredSymbols = [...dedup.values()].sort(compareSymbols)

  const short = moduleName.slice(3)
  const dirFound = hasModuleDir(sourceRootAbs, moduleName) || hasModuleDir(sourceRootAbs, short)
  const result: ProbeOutput = {
    module_id: moduleId,
    module_name: moduleName,
    if_plan_action: baselineAction,
    baseline_action: dirFound ? 'evolve' : 'new',
    probed_at: now(),
    upstream_modules: upstream,
    resolved_headers: resolved.map(entry => entry.header),
    declared_symbols: declaredSymbols,
    missing_headers: missingHeaders,
  }
  mkdirSync(dirname(outAbs), { recursive: true })
  writeFileSync(outAbs, JSON.stringify(result, null, 2), 'utf8')

  const missingCount = missingHeaders.length
  if (args.summary === true) {
    let message = `[probe] ${moduleId} (${moduleName}) baseline=${baselineAction} `
      + `modules=${upstream.length} resolved=${resolved.length} `
      + `symbols=${declaredSymbols.length} → ${outDisplay}`
    if (missingCount > 0) message += ` (missing: ${missingCount})`
    return { exitCode: 0, output: message, data: result }
  }
  const summaryPayload = {
    ok: true,
    out: outDisplay,
    module_id: moduleId,
    baseline: baselineAction,
    upstream_modules_total: upstream.length,
    resolved_count: resolved.length,
    headers_scanned_count: scannedCount,
    headers_missing_count: missingCount,
    missing_modules: missingHeaders
      .filter(header => header.candidates_tried !== undefined)
      .map(header => header.module),
    symbol_count: declaredSymbols.length,
  }
  return { exitCode: 0, output: pyJsonDumps(summaryPayload), data: result }
}
