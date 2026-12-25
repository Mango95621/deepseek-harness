/**
 * Extract the SW-ARCH module table, decide each module's test scope, probe the
 * Gate 3 toolchain, and write the task_sw_ut.json queue.
 * @module @deepseek-ai/dsh-yxspec-coding-skills/src/scripts/scope-scan
 */

import { accessSync, constants, existsSync, globSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { delimiter, dirname, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** A JSON object record. */
export type JsonRecord = Record<string, unknown>

/** Default Unity installation root when neither the flag nor UNITY_ROOT is set. */
const UNITY_ROOT_DEFAULT = '/opt/test-frameworks/Unity'

/** Default minimum cmake/ctest version. */
const CMAKE_MIN_DEFAULT = '3.16'

/** Missing-tool fix descriptions: what to install and the install command. */
const MISSING_FIX: Readonly<Record<string, readonly [string, string]>> = {
  cmake: [
    'CMake ≥{ver}（含 ctest）',
    'Debian/Ubuntu：`sudo apt install -y cmake`；'
      + 'Windows MSYS2 UCRT64：`pacman -S --needed mingw-w64-ucrt-x86_64-cmake`',
  ],
  ctest: [
    'CMake ≥{ver}（ctest 随 cmake 分发）',
    '同上（安装 cmake 即得 ctest）',
  ],
  Unity: [
    'Unity 源码（ThrowTheSwitch）',
    '系统级：`sudo mkdir -p /opt/test-frameworks && sudo git clone --depth 1 '
      + 'https://github.com/ThrowTheSwitch/Unity.git /opt/test-frameworks/Unity`；'
      + '项目内：`git clone --depth 1 https://github.com/ThrowTheSwitch/Unity.git '
      + 'project/tests/third_party/Unity && export UNITY_ROOT=$(pwd)/project/tests/third_party/Unity`',
  ],
}

const ROW_RE = /^\s*\|(.+)\|\s*$/
const SEP_RE = /^\s*\|[\s:|-]+\|\s*$/

/** Module-table field aliases in recognition priority order. */
const FIELD_MAP: readonly (readonly [string, readonly string[]])[] = [
  ['module_id', ['module_id', '模块ID', '模块编号', 'id']],
  ['module_name', ['module_name', '模块名', '模块名称']],
  ['baseline_action', ['baseline_action', '基线动作']],
  ['module_type', ['module_type', '类型', '模块类型']],
  ['source_files', ['source_files', 'source_files_impl', '实现文件', '源文件', 'source_hint', 'module_path']],
  ['interface_doc', ['interface_doc', '接口文档']],
]

/** Fields copied from a previously done queue row on resume. */
const COPY_KEYS = ['test_count', 'ut_start', 'ut_done_at', 'duration', 'function_count'] as const

/** Gate 3 toolchain probe output. */
interface ProbeResult {
  cmake: string | null
  ctest: string | null
  unity_root: string
  unity_header: string | null
  missing: string[]
  lines: string[]
  non_gate_missing: string[]
  gate3: 'PASS' | 'BLOCK'
}

/** One extracted module row before queue fields are attached. */
interface ExtractedModule extends JsonRecord {
  module_id: string
  module_name: string
  baseline_action: string
  module_type: string
  source_files: string
  interface_doc: string
  _arch_file: string
  _line: number
}

/** One row of the generated task_sw_ut.json module queue. */
interface QueueRow {
  module_id: string
  module_name: string
  baseline_action: string
  arch_metadata_gap: boolean
  module_type: string
  source_files_declared: string[]
  interface_doc: string
  arch_file: string
  arch_line: number
  effective_test_scope: string
  scope_override_reason: string
  api_list: string[]
  function_count: number
  status: string
  test_count: number
  ut_start: unknown
  ut_done_at: unknown
  duration: unknown
  done: boolean
  notes: string
}

/** The JSON payload printed to stdout by the scan. */
interface ScanResult {
  ok: boolean
  stats: JsonRecord
  issues: string[]
}

/** Model-facing description of the scope-scan operation. */
export const description = 'Run the three planning gates, extract the SW-ARCH module list, '
  + 'decide each module test scope, probe the Gate 3 toolchain, and write task_sw_ut.json.'

/** Operation parameters mirroring the original `scope_scan.py` CLI flags. */
export const parameters = {
  sourceCGlob: {
    type: 'string',
    required: true,
    description: 'Gate 1: glob of .c source files.',
  },
  swArchGlob: {
    type: 'string',
    required: true,
    description: 'Gate 2 and module-list source: SW-ARCH document glob.',
  },
  testsCmake: {
    type: 'string',
    required: true,
    description: 'Gate 3: project/tests/CMakeLists.txt path.',
  },
  moduleColumns: {
    type: 'string',
    required: true,
    description: 'Comma-separated module-table column aliases (accepted for CLI parity).',
  },
  baselineActions: {
    type: 'string',
    required: true,
    description: 'Comma-separated allowed baseline_action values.',
  },
  targetActions: {
    type: 'string',
    required: true,
    description: 'Comma-separated default baseline_action filter.',
  },
  queueOut: {
    type: 'string',
    required: true,
    description: 'Output path for task_sw_ut.json.',
  },
  module: {
    type: 'array',
    items: { type: 'string' },
    description: 'Restrict processing to these module ids (repeatable).',
  },
  scope: {
    type: 'string',
    description: 'Comma-separated baseline_action filter overriding targetActions.',
  },
  testScope: {
    type: 'string',
    description: 'Test scope decision mode: auto | full | changed-api-lite (default auto).',
  },
  api: {
    type: 'array',
    items: { type: 'string' },
    description: 'Changed APIs for changed-api-lite mode (repeatable).',
  },
  probeEnv: {
    type: 'boolean',
    default: true,
    description: 'Probe Gate 3 toolchain availability; a missing tool blocks (default true).',
  },
  unityRoot: {
    type: 'string',
    description: 'Unity root (default: UNITY_ROOT environment variable or /opt/test-frameworks/Unity).',
  },
  cmakeMin: {
    type: 'string',
    description: 'Minimum cmake/ctest version (default 3.16).',
  },
  appBranch: {
    type: 'string',
    description: 'Remote app_src branch stored in run_parameters.',
  },
  repoUrl: {
    type: 'string',
    description: 'Remote business repository URL stored in run_parameters.',
  },
  repoDir: {
    type: 'string',
    description: 'Checkout directory name; defaults to the last repo_url segment.',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Whether a value is a JSON object record.
 * @param value - value to inspect.
 * @returns true for a non-array object.
 */
export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Whether a path names an existing regular file.
 * @param path - path to test.
 * @returns true when the path is a file.
 */
export function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (_error) {
    // Missing or unreadable paths are not files.
    return false
  }
}

/**
 * Message text from an unknown thrown value.
 * @param error - thrown value.
 * @returns the message text.
 */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Read and parse a JSON file, reporting I/O and syntax errors instead of throwing.
 * @param path - JSON file path.
 * @returns parsed value on success or the error message.
 */
export function readJsonFile(path: string): { ok: true; value: unknown } | { ok: false; error: string } {
  try {
    return { ok: true, value: JSON.parse(readFileSync(path, 'utf8')) }
  } catch (error) {
    return { ok: false, error: errorMessage(error) }
  }
}

/* jscpd:ignore-start -- Python-compat scalar helpers intentionally mirror the other converted script modules. */
/**
 * Python-style truthiness for JSON values.
 * @param value - value to test.
 * @returns true for truthy values.
 */
export function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false
  if (value === 0 || value === '') return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/**
 * Python-style stringification of a scalar value.
 * @param value - value to stringify.
 * @returns the Python-style text.
 */
export function pyStr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (typeof value === 'symbol') return value.toString()
  if (typeof value === 'function') return `<function ${value.name.length > 0 ? value.name : '<lambda>'}>`
  return pyRepr(value)
}

/**
 * Python-style repr of a string, list, or scalar value.
 * @param value - value to repr.
 * @returns the Python-style repr text.
 */
export function pyRepr(value: unknown): string {
  if (typeof value === 'string') {
    const quote = value.includes("'") && !value.includes('"') ? '"' : "'"
    const escaped = value.replaceAll('\\', '\\\\').replaceAll(quote, `\\${quote}`)
      .replaceAll('\n', '\\n').replaceAll('\r', '\\r').replaceAll('\t', '\\t')
    return `${quote}${escaped}${quote}`
  }
  if (Array.isArray(value)) return `[${value.map(item => pyRepr(item)).join(', ')}]`
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (typeof value === 'symbol') return value.toString()
  if (typeof value === 'function') return `<function ${value.name.length > 0 ? value.name : '<lambda>'}>`
  const entries: string[] = []
  for (const key of Object.keys(value)) {
    const item: unknown = (value as Record<string, unknown>)[key]
    entries.push(`${pyRepr(key)}: ${pyRepr(item)}`)
  }
  return `{${entries.join(', ')}}`
}
/* jscpd:ignore-end */

/**
 * Python-style repr of a string list.
 * @param items - list items.
 * @returns the bracketed repr text.
 */
export function pyList(items: readonly string[]): string {
  return `[${items.map(item => pyRepr(item)).join(', ')}]`
}

/**
 * Split text using Python `str.splitlines()` rules.
 * @param text - text to split.
 * @returns lines without terminators.
 */
export function splitLines(text: string): string[] {
  if (text.length === 0) return []
  const lines = text.split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/)
  if (lines.at(-1) === '') lines.pop()
  return lines
}

/**
 * Join path parts with Python `os.path.join` separator rules.
 * @param first - first path part.
 * @param rest - remaining path parts.
 * @returns the joined path, preserving the first part's separators.
 */
export function pyJoin(first: string, ...rest: readonly string[]): string {
  let result = first
  const win = process.platform === 'win32'
  const sep = win ? '\\' : '/'
  for (const part of rest) {
    if (part.startsWith('/') || (win && (part.startsWith('\\') || /^[A-Za-z]:/.test(part)))) {
      result = part
    } else if (result.length === 0 || result.endsWith('/') || (win && result.endsWith('\\'))) {
      result += part
    } else {
      result += sep + part
    }
  }
  return result
}

/** Reformat Node glob matches to preserve the literal prefix separators Python keeps. */
function pythonGlobPaths(pattern: string, matches: readonly string[]): string[] {
  const tokens = pattern.split(/([\\/])/)
  const literalSegments: string[] = []
  let prefixText = ''
  let foundMagic = false
  for (let index = 0; index < tokens.length; index += 2) {
    const segment = tokens[index] ?? ''
    if (/[*?[]/.test(segment)) {
      foundMagic = true
      break
    }
    if (prefixText.length > 0 || index > 0) prefixText += tokens[index - 1] ?? ''
    prefixText += segment
    literalSegments.push(segment)
  }
  if (!foundMagic) return [...matches]
  const normalized: string[] = []
  for (const segment of literalSegments) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') normalized.pop()
    else normalized.push(segment)
  }
  let prefix = prefixText.replace(/[\\/]+$/, '')
  if (prefix.length === 0 && /^[\\/]/.test(prefixText)) prefix = process.platform === 'win32' ? '\\' : '/'
  const sep = process.platform === 'win32' ? '\\' : '/'
  return matches.map((match) => {
    const segments = match.split(/[\\/]+/).filter(segment => segment.length > 0)
    const remainder = segments.slice(normalized.length)
    if (prefix.length === 0) return remainder.length === segments.length ? match : remainder.join(sep)
    return remainder.length > 0 ? `${prefix}${sep}${remainder.join(sep)}` : prefix
  }).sort()
}

/**
 * Match a glob pattern relative to a workspace, mirroring `glob.glob`.
 * @param pattern - glob pattern, relative to cwd or absolute.
 * @param recursive - whether `**` recurses; false treats `**` as one segment.
 * @param cwd - workspace root for relative patterns.
 * @returns matching paths in sorted order.
 */
export function globMatches(pattern: string, recursive: boolean, cwd: string): string[] {
  if (pattern.length === 0) return []
  if (!/[*?[]/.test(pattern)) return existsSync(resolve(cwd, pattern)) ? [pattern] : []
  const effective = recursive ? pattern : pattern.replace(/(^|[\\/])\*\*(?=$|[\\/])/g, '$1*')
  try {
    const found: string[] = globSync(effective, { cwd })
    return pythonGlobPaths(pattern, found)
  } catch (_error) {
    // Invalid or inaccessible patterns match nothing.
    return []
  }
}

/**
 * Derive the three-digit module number from a module id.
 * @param moduleId - module id such as MOD-001.
 * @returns the first digit run padded to three digits, or 000.
 */
export function modNnn(moduleId: unknown): string {
  const match = /(\d+)/.exec(typeof moduleId === 'string' ? moduleId : '')
  return match === null ? '000' : (match[1] ?? '').padStart(3, '0')
}

/**
 * Normalize a markdown table cell.
 * @param value - raw cell text.
 * @returns trimmed text without backticks, bold markers, or repeated spaces.
 */
export function normCell(value: unknown): string {
  const text = typeof value === 'string' ? value : ''
  const stripped = text.trim().replace(/^`+/, '').replace(/`+$/, '').replace(/^\*+/, '').replace(/\*+$/, '').trim()
  return stripped.replace(/\s+/g, ' ')
}

/**
 * Parse every markdown table into header-plus-row cell arrays.
 * @param text - markdown text.
 * @returns tables, each an array of normalized cell arrays with the header first.
 */
export function parseTables(text: string): string[][][] {
  const lines = splitLines(text)
  const tables: string[][][] = []
  let index = 0
  while (index < lines.length) {
    const headerLine = lines[index] ?? ''
    if (ROW_RE.test(headerLine) && index + 1 < lines.length && SEP_RE.test(lines[index + 1] ?? '')) {
      const headerMatch = ROW_RE.exec(headerLine)
      const table = [(headerMatch?.[1] ?? '').split('|').map(cell => normCell(cell))]
      let row = index + 2
      while (row < lines.length && ROW_RE.test(lines[row] ?? '')) {
        const match = ROW_RE.exec(lines[row] ?? '')
        table.push((match?.[1] ?? '').split('|').map(cell => normCell(cell)))
        row++
      }
      tables.push(table)
      index = row
    } else {
      index++
    }
  }
  return tables
}

/**
 * Derive the checkout directory name from a repository URL.
 * @param repoUrl - repository URL.
 * @returns the final URL segment without trailing slashes or `.git`.
 */
export function deriveRepoDir(repoUrl: string): string {
  return repoUrl.replace(/\/+$/, '').replace(/[.git]+$/, '').split('/').at(-1) ?? ''
}

/** Normalize a scope-scan table cell (also strips underscores). */
function norm(value: unknown): string {
  const text = typeof value === 'string' ? value : ''
  return text.trim().replace(/^`+/, '').replace(/`+$/, '').replace(/^\*+/, '').replace(/\*+$/, '')
    .replace(/^_+/, '').replace(/_+$/, '').trim().replace(/\s+/g, ' ')
}

/** Split a markdown row into normalized cells. */
function splitRow(line: string): string[] {
  const match = ROW_RE.exec(line)
  if (match === null) return []
  return (match[1] ?? '').split('|').map(cell => norm(cell))
}

/** Return the first wanted alias present in the header, preserving Python's alias return. */
function columnAlias(keys: readonly string[], wanted: readonly string[]): string | undefined {
  const low = keys.map(key => key.toLowerCase())
  for (const word of wanted) {
    if (low.includes(word.toLowerCase())) return word
  }
  return undefined
}

/** Parse a source-file cell into individual file paths. */
function parseCellList(value: unknown): string[] {
  if (typeof value !== 'string' || value.length === 0) return []
  const upper = value.toUpperCase()
  if (upper === 'N/A' || upper === 'NA' || upper === '—' || upper === '-') return []
  const parts = value.split(/<br\s*\/?>|;|,,|\s{2,}/)
  const out: string[] = []
  for (const part of parts) {
    let text = part.trim().replace(/^,+|,+$/g, '').trim()
    text = text.replace(/(?<![\p{L}\p{N}_])role\s*=\s*[\p{L}\p{N}_]+\s*[:：]?\s*/giu, '').trim()
    const lower = text.toLowerCase()
    if (text.length > 0 && lower !== 'n/a' && lower !== 'na' && lower !== '—' && lower !== '-' && lower !== 'todo' && lower !== 'tbd') {
      out.push(text)
    }
  }
  return out
}

/** Scan SW-ARCH documents for module design tables. */
function extractModules(archFiles: readonly string[], _columnsCfg: string, cwd: string): ExtractedModule[] {
  const modules: ExtractedModule[] = []
  const seenIds = new Set<string>()
  for (const path of archFiles) {
    let lines: string[]
    try {
      lines = splitLines(readFileSync(resolve(cwd, path), 'utf8'))
    } catch (_error) {
      // Unreadable architecture documents contribute no rows.
      continue
    }
    let index = 0
    while (index < lines.length) {
      const header = splitRow(lines[index] ?? '')
      if (header.length >= 3 && index + 1 < lines.length && SEP_RE.test(lines[index + 1] ?? '')) {
        const colidx = new Map<string, number>()
        for (const [field, wanted] of FIELD_MAP) {
          const alias = columnAlias(header, wanted)
          if (alias === undefined) continue
          const found = header.indexOf(alias)
          if (found < 0) throw new Error(`header cell ${pyRepr(alias)} not found`)
          colidx.set(field, found)
        }
        if (colidx.has('module_id') || colidx.has('module_name')) {
          let rowIndex = index + 2
          while (rowIndex < lines.length && ROW_RE.test(lines[rowIndex] ?? '')) {
            const cells = splitRow(lines[rowIndex] ?? '')
            const row: JsonRecord = {}
            for (const [field, cellIndex] of colidx) {
              if (cellIndex < cells.length) row[field] = cells[cellIndex]
            }
            const rawMid = row.module_id
            const rawName = row.module_name
            let mid = typeof rawMid === 'string' ? rawMid : ''
            const mname = typeof rawName === 'string' ? rawName : ''
            if ((mid.length > 0 || mname.length > 0) && !/^(#|\*{2,}|注[:：]?)$/.test(mid)) {
              if (mid.length === 0) mid = mname
              const key = `${path}::${mid}`
              if (!seenIds.has(key)) {
                seenIds.add(key)
                const extracted: ExtractedModule = {
                  module_id: mid,
                  module_name: mname,
                  baseline_action: typeof row.baseline_action === 'string' ? row.baseline_action : '',
                  module_type: typeof row.module_type === 'string' ? row.module_type : '',
                  source_files: typeof row.source_files === 'string' ? row.source_files : '',
                  interface_doc: typeof row.interface_doc === 'string' ? row.interface_doc : '',
                  _arch_file: path,
                  _line: rowIndex + 1,
                }
                modules.push(extracted)
              }
            }
            rowIndex++
          }
          index = rowIndex
          continue
        }
      }
      index++
    }
  }
  return modules
}

/** Decide effective test scope and override reason for one module. */
function decideScope(baselineAction: string, testScopeArg: string): [string, string] {
  const action = baselineAction.length > 0 ? baselineAction.toLowerCase() : 'unknown'
  if (testScopeArg === 'full') return ['full', '']
  if (testScopeArg === 'changed-api-lite') {
    if (action === 'new') return ['full', 'baseline_action=new 不适用 changed-api-lite，自动降级 full']
    return ['changed-api-lite', '']
  }
  if (action === 'new') return ['full', '']
  return ['changed-api-lite', '']
}

/** Parse up to three numeric version components. */
function versionNums(value: string): number[] {
  return (value.match(/\d+/g) ?? []).slice(0, 3).map(part => Number.parseInt(part, 10))
}

/** Compare two numeric tuples like Python tuple ordering. */
function compareTuples(left: readonly number[], right: readonly number[]): number {
  const length = Math.min(left.length, right.length)
  for (let index = 0; index < length; index++) {
    const a = left[index] ?? 0
    const b = right[index] ?? 0
    if (a !== b) return a < b ? -1 : 1
  }
  return left.length - right.length
}

/** Whether a `--version` first line meets the minimum version. */
function cmakeVersionOk(raw: string, minimum: string): boolean {
  const got = versionNums(raw)
  const want = versionNums(minimum)
  if (got.length === 0) return false
  return compareTuples(got, want) >= 0
}

/** Candidate filenames for one command, honoring PATHEXT on Windows. */
function executableCandidates(command: string): string[] {
  if (process.platform !== 'win32') return [command]
  const exts = (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(ext => ext.length > 0)
  if (exts.some(ext => command.toLowerCase().endsWith(ext.toLowerCase()))) return [command]
  return exts.map(ext => `${command}${ext}`)
}

/** Whether a candidate path is an executable file. */
function checkExecutable(candidate: string): boolean {
  if (!isFile(candidate)) return false
  if (process.platform === 'win32') return true
  try {
    accessSync(candidate, constants.X_OK)
    return true
  } catch (_error) {
    // A file without execute permission is not runnable.
    return false
  }
}

/** Python `shutil.which` equivalent over PATH. */
function which(command: string): string | undefined {
  if (command.includes('/') || command.includes('\\')) {
    for (const file of executableCandidates(command)) {
      if (checkExecutable(file)) return file
    }
    return undefined
  }
  const pathEnv = process.env.PATH ?? process.env.Path ?? ''
  for (const dir of pathEnv.split(delimiter)) {
    const base = dir.length > 0 ? dir : '.'
    for (const file of executableCandidates(command)) {
      const candidate = pyJoin(base, file)
      if (checkExecutable(candidate)) return candidate
    }
  }
  return undefined
}

/** First trimmed line of command output. */
function firstLine(output: string): string {
  return (splitLines(output)[0] ?? '').trim()
}

/** Probe cmake, ctest, Unity, and non-gate tools without compiling. */
function probeSubstrate(unityRoot: string, cmakeMin: string, cwd: string): ProbeResult {
  const probe: ProbeResult = {
    cmake: null,
    ctest: null,
    unity_root: unityRoot,
    unity_header: null,
    missing: [],
    lines: [],
    non_gate_missing: [],
    gate3: 'PASS',
  }
  for (const tool of ['cmake', 'ctest'] as const) {
    const exe = which(tool)
    if (exe === undefined) {
      probe[tool] = 'MISSING'
      probe.missing.push(tool)
      probe.lines.push(`MISSING  ${tool}（Gate 3 必需）`)
      continue
    }
    let first = ''
    let returncode = -1
    try {
      const result = spawnSync(exe, ['--version'], {
        encoding: 'utf8',
        timeout: 30000,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
      })
      returncode = result.status ?? -1
      const stdout = typeof result.stdout === 'string' ? result.stdout : ''
      const stderr = typeof result.stderr === 'string' ? result.stderr : ''
      const combined = stdout.length > 0 ? stdout : stderr
      first = combined.length > 0 ? firstLine(combined) : ''
    } catch (_error) {
      // A spawn failure leaves the tool unavailable.
      first = ''
      returncode = -1
    }
    if (returncode !== 0 || first.length === 0 || !cmakeVersionOk(first, cmakeMin)) {
      probe[tool] = 'MISSING'
      probe.missing.push(tool)
      probe.lines.push(`MISSING  ${tool}（Gate 3 必需，需 ≥${cmakeMin}）`)
    } else {
      probe[tool] = first
      probe.lines.push(`OK  ${tool}: ${first}`)
    }
  }
  const header = pyJoin(unityRoot, 'src', 'unity.h')
  probe.unity_header = header
  if (isFile(resolve(cwd, header))) {
    probe.lines.push(`OK  Unity: ${header}`)
  } else {
    probe.missing.push('Unity')
    probe.lines.push(`MISSING  Unity: ${header}（Gate 3 必需）`)
  }
  if (which('lcov') === undefined) probe.non_gate_missing.push('lcov')
  const cmockRoot = process.env.CMOCK_ROOT ?? '/opt/test-frameworks/CMock'
  if (!isFile(resolve(cwd, pyJoin(cmockRoot, 'src', 'cmock.h')))) probe.non_gate_missing.push('cmock')
  probe.gate3 = probe.missing.length === 0 ? 'PASS' : 'BLOCK'
  return probe
}

/** Build the BLOCK report lines: what is missing, what to install, and the command. */
function gate3Issues(probe: ProbeResult, cmakeMin: string): string[] {
  const out = ['Gate 3 基建探测 BLOCK（ISS-033，与文件存在性同批复判）：']
  for (const item of probe.missing) {
    const fix = MISSING_FIX[item]
    const what = fix === undefined ? '未知' : fix[0].replaceAll('{ver}', cmakeMin)
    const command = fix === undefined ? '' : fix[1]
    out.push(`  缺：${item} → 装：${what} → 命令：${command}`)
  }
  return out
}

/** Emit a result payload as pretty JSON. */
function finish(result: ScanResult, exitCode: number): ScriptResult {
  return { exitCode, output: JSON.stringify(result, null, 2), data: result }
}

/**
 * Run the scope scan and queue writer.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured result.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const cwd = ctx.cwd
  const result: ScanResult = { ok: true, stats: {}, issues: [] }
  try {
    const probeEnv = args.probeEnv !== false
    const unityRoot = args.unityRoot ?? (process.env.UNITY_ROOT || UNITY_ROOT_DEFAULT)
    const cmakeMin = args.cmakeMin ?? CMAKE_MIN_DEFAULT
    const testScope = args.testScope ?? 'auto'
    const cSources = globMatches(args.sourceCGlob, true, cwd)
    const swArch = globMatches(args.swArchGlob, true, cwd)
    const testsCmake = isFile(resolve(cwd, args.testsCmake)) ? args.testsCmake : null

    if (cSources.length === 0) {
      result.ok = false
      result.issues.push('Gate 1 失败：project/source/ 下无 .c 源文件——编码未完成，请先执行 /yxspec:swe-coding-do')
    }
    if (swArch.length === 0) {
      result.ok = false
      result.issues.push('Gate 2 失败：未找到 SW-ARCH 文档——软件架构设计文档未完成，请先执行 /yxspec:swe-arch')
    }
    if (testsCmake === null) {
      result.ok = false
      result.issues.push('Gate 3 失败：project/tests/CMakeLists.txt 不存在——测试框架未初始化，请先手动搭建 project/tests/ 基础设施')
    }

    const probe = probeSubstrate(unityRoot, cmakeMin, cwd)
    if (probeEnv && probe.gate3 === 'BLOCK') {
      result.ok = false
      result.issues.push(...gate3Issues(probe, cmakeMin))
    } else if (probe.gate3 === 'BLOCK') {
      result.issues.push(
        '提示（--no-probe-env，不阻塞）：Gate 3 基建探测 GATE3=BLOCK，缺失 '
        + `${pyList(probe.missing)}——后续 Step 6/7 将在编译或覆盖率采集期显式失败`,
      )
    }

    if (!result.ok) {
      result.stats = {
        gate3_probe: {
          gate3: probe.gate3,
          missing: probe.missing,
          unity_root: probe.unity_root,
          missing_lines: probe.lines,
          non_gate_missing: probe.non_gate_missing,
        },
      }
      return finish(result, 1)
    }

    const modules = extractModules(swArch, args.moduleColumns, cwd)
    if (modules.length === 0) {
      result.ok = false
      result.issues.push(
        `SW-ARCH 模块表提取为 0 行（${swArch.length} 份文档均未识别出模块设计表）——检查 §6 模块清单表列名`,
      )
      return finish(result, 1)
    }

    const allowed = args.baselineActions.split(',').map(item => item.trim().toLowerCase()).filter(item => item.length > 0)
    const targetSource = args.scope ? args.scope : args.targetActions
    const target = targetSource.split(',').map(item => item.trim().toLowerCase()).filter(item => item.length > 0)
    const only = (args.module ?? []).map(item => item.trim()).filter(item => item.length > 0)

    const rows: QueueRow[] = []
    let unknownGap = 0
    for (const mod of modules) {
      const mid = mod.module_id
      const mname = mod.module_name
      const baRaw = norm(mod.baseline_action).toLowerCase()
      const ba = allowed.includes(baRaw) ? baRaw : 'unknown'
      if (only.length > 0) {
        if (!only.includes(mid)) continue
        if (ba === 'unknown') unknownGap++
      } else if (!target.includes(ba)) {
        continue
      }
      const [scope, overrideReason] = decideScope(ba, testScope)
      rows.push({
        module_id: mid,
        module_name: mname,
        baseline_action: ba,
        arch_metadata_gap: ba === 'unknown',
        module_type: norm(mod.module_type),
        source_files_declared: parseCellList(mod.source_files),
        interface_doc: norm(mod.interface_doc),
        arch_file: mod._arch_file,
        arch_line: mod._line,
        effective_test_scope: scope,
        scope_override_reason: overrideReason,
        api_list: [...(args.api ?? [])],
        function_count: 0,
        status: 'pending',
        test_count: 0,
        ut_start: null,
        ut_done_at: null,
        duration: null,
        done: false,
        notes: '',
      })
    }
    if (rows.length === 0) {
      result.ok = false
      result.issues.push(
        `过滤后目标模块为 0（全部 ${modules.length} 模块 baseline_action 不在 `
        + `[${target.join(',')}]；用 --module 显式指定可带 unknown 进入）`,
      )
      return finish(result, 1)
    }

    const queuePath = resolve(cwd, args.queueOut)
    const prevDone = new Map<string, JsonRecord>()
    if (existsSync(queuePath)) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(queuePath, 'utf8'))
        const previous = isRecord(parsed) && Array.isArray(parsed.modules) ? parsed.modules : []
        for (const item of previous) {
          if (!isRecord(item)) continue
          if (pyTruthy(item.done)) {
            const id = typeof item.module_id === 'string' ? item.module_id : ''
            prevDone.set(id, item)
          }
        }
      } catch (_error) {
        // An unreadable or malformed queue resumes from a fresh state.
        prevDone.clear()
      }
    }
    if (prevDone.size > 0) {
      const prevIds = new Set(prevDone.keys())
      const newIds = new Set(rows.map(row => row.module_id))
      const drift = [...prevIds].filter(id => !newIds.has(id)).sort()
      if (drift.length > 0) {
        result.ok = false
        result.issues.push(
          `队列模块集漂移：已 done 的 ${pyList(drift)} 不在本轮目标清单——`
          + '请裁决（重置队列或改回 --scope/--module）',
        )
        result.stats = { drift }
        return finish(result, 2)
      }
      for (const row of rows) {
        const previous = prevDone.get(row.module_id)
        if (previous === undefined) continue
        row.done = true
        row.status = 'done'
        const patch: Record<string, unknown> = {}
        for (const key of COPY_KEYS) {
          const value = previous[key]
          if (value !== undefined && value !== null) patch[key] = value
        }
        Object.assign(row, patch)
      }
    }

    mkdirSync(dirname(queuePath), { recursive: true })
    const appBranch = (args.appBranch ?? '').trim()
    const repoUrl = (args.repoUrl ?? '').trim()
    let repoDir = (args.repoDir ?? '').trim()
    if (repoDir.length === 0 && repoUrl.length > 0) repoDir = deriveRepoDir(repoUrl)
    const runParameters = {
      app_branch: appBranch,
      repo_url: repoUrl,
      repo_dir: repoDir,
      probe_env: probeEnv,
      remote_gates_owner: 'remote-dispatch',
    }
    writeFileSync(queuePath, JSON.stringify({ run_parameters: runParameters, modules: rows }, null, 2), 'utf8')

    result.stats = {
      gate_passed: true,
      c_sources: cSources.length,
      sw_arch_docs: swArch.length,
      module_total: modules.length,
      target_total: rows.length,
      full_scope: rows.filter(row => row.effective_test_scope === 'full').length,
      lite_scope: rows.filter(row => row.effective_test_scope === 'changed-api-lite').length,
      scope_overrides: rows.filter(row => pyTruthy(row.scope_override_reason)).length,
      arch_metadata_gaps: rows.filter(row => row.arch_metadata_gap).length + unknownGap,
      done_kept: rows.filter(row => pyTruthy(row.done)).length,
      gate3_probe: {
        gate3: probe.gate3,
        missing: probe.missing,
        unity_root: probe.unity_root,
        missing_lines: probe.lines,
        non_gate_missing: probe.non_gate_missing,
        enforced: probeEnv,
      },
      queue_out: args.queueOut,
      run_parameters: runParameters,
    }
    return finish(result, 0)
  } catch (error) {
    return { exitCode: 1, output: errorMessage(error) }
  }
}
