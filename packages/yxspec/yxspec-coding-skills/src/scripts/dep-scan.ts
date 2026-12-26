/**
 * Deterministic per-module dependency scan: source list, include classes,
 * function skeleton, SW-IF cross-check, and coverage-obligation skeleton.
 * @module @deepseek-ai/dsh-yxspec-coding-skills/src/scripts/dep-scan
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, relative, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  errorMessage,
  globMatches,
  isFile,
  isRecord,
  modNnn,
  pyJoin,
  pyList,
  pyStr,
  pyTruthy,
  readJsonFile,
  splitLines,
} from './scope-scan.ts'
import type { JsonRecord } from './scope-scan.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

const FUNC_RE = /^([A-Za-z_][\w\s*]*?)\s+\**([A-Za-z_]\w*)\s*\(([^;]*)\)\s*\{/
const INCLUDE_RE = /^\s*#\s*include\s+[<"]([^>"]+)[>"]/
const SWIF_FUNC_RE = /^\|\s*\d+\s*\|\s*`?([A-Za-z_]\w*)`?\s*\|/

/** Classified include headers for one module. */
interface IncludeClasses {
  mock_headers: string[]
  direct_headers: string[]
  other_headers: string[]
}

/** Functions and callback registrations found in one C file. */
interface CScan {
  funcs: JsonRecord[]
  callbacks: JsonRecord[]
}

/** JSON payload printed by the dependency scan. */
interface DepResult {
  ok: boolean
  stats: JsonRecord
  issues: string[]
}

/** Model-facing description of the dependency scan. */
export const description = 'Scan each pending module deterministically: resolve implementation '
  + 'sources, classify includes, extract function and callback skeletons, cross-check SW-IF, '
  + 'and write dep-mod-{nnn}.json with file-level coverage obligations.'

/** Operation parameters mirroring the original `dep_scan.py` CLI flags. */
export const parameters = {
  queue: {
    type: 'string',
    required: true,
    description: 'Path to task_sw_ut.json.',
  },
  swArchGlob: {
    type: 'string',
    required: true,
    description: 'SW-ARCH document glob (authoritative source_files source).',
  },
  swIfGlob: {
    type: 'string',
    required: true,
    description: 'SW-IF document glob (authoritative public_api source).',
  },
  sourceRoot: {
    type: 'string',
    required: true,
    description: 'Source root used for path normalization.',
  },
  depDir: {
    type: 'string',
    required: true,
    description: 'Output directory for dep-mod-{nnn}.json files.',
  },
  mockHeaderPats: {
    type: 'string',
    required: true,
    description: 'Comma-separated mock_headers glob patterns.',
  },
  directHeaderPats: {
    type: 'string',
    required: true,
    description: 'Comma-separated direct_headers glob patterns.',
  },
  lifecycleMacros: {
    type: 'string',
    required: true,
    description: 'Comma-separated lifecycle entry macro names.',
  },
  callbackRegistrars: {
    type: 'string',
    required: true,
    description: 'Comma-separated callback registrar function names.',
  },
  callbackRegistrarPats: {
    type: 'string',
    required: true,
    description: 'Comma-separated callback registrar glob patterns.',
  },
  module: {
    type: 'array',
    items: { type: 'string' },
    description: 'Process only these module ids (repeatable).',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Escape regular-expression metacharacters. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Normalize case like Python `os.path.normcase` on the current platform. */
function normCase(value: string): string {
  return process.platform === 'win32' ? value.toLowerCase().replaceAll('/', '\\') : value
}

/** Translate a Python `fnmatch` pattern to a regular expression. */
function fnmatchRegex(pattern: string): RegExp {
  let out = ''
  for (let index = 0; index < pattern.length; index++) {
    const ch = pattern[index] ?? ''
    if (ch === '*') {
      out += '.*'
    } else if (ch === '?') {
      out += '.'
    } else if (ch === '[') {
      let j = index + 1
      if (j < pattern.length && (pattern[j] === '!' || pattern[j] === '^')) j++
      if (j < pattern.length && pattern[j] === ']') j++
      while (j < pattern.length && pattern[j] !== ']') j++
      if (j >= pattern.length) {
        out += '\\['
      } else {
        let stuff = pattern.slice(index + 1, j).replaceAll('\\', '\\\\')
        if (stuff.startsWith('!')) stuff = `^${stuff.slice(1)}`
        else if (stuff.startsWith('^') || stuff.startsWith('[')) stuff = `\\${stuff}`
        out += `[${stuff}]`
        index = j
      }
    } else {
      out += escapeRegExp(ch)
    }
  }
  return new RegExp(`^${out}$`, 's')
}

/** Python `fnmatch.fnmatch` equivalent. */
function fnmatch(name: string, pattern: string): boolean {
  return fnmatchRegex(normCase(pattern)).test(normCase(name))
}

/** Normalize a source path: forward slashes and no leading `./`. */
function normPath(value: string): string {
  return value.trim().replaceAll('\\', '/').replace(/^\.\//, '')
}

/** Split a comma-separated pattern list. */
function splitPats(value: string): string[] {
  return value.split(',').map(item => item.trim()).filter(item => item.length > 0)
}

/** Resolve implementation source files from declarations or directory fallback. */
function resolveSourceFiles(mod: JsonRecord, sourceRoot: string, cwd: string): [string[], string] {
  const declaredRaw = Array.isArray(mod.source_files_declared) ? mod.source_files_declared : []
  let declared = declaredRaw.filter((item): item is string => typeof item === 'string')
  declared = declared.filter(item => item.toLowerCase().endsWith('.c'))
  declared = declared.filter(item => !/role\s*=\s*(?!impl)\w+/i.test(item))
  if (declared.length > 0) return [declared.map(item => normPath(item)), '']

  const moduleNameRaw = mod.module_name
  const moduleName = typeof moduleNameRaw === 'string' ? moduleNameRaw.trim() : ''
  const root = `${sourceRoot.replace(/\/+$/, '')}/`
  const candidates: string[] = []
  const hintRaw = pyTruthy(mod.source_hint) ? mod.source_hint : pyTruthy(mod.module_path) ? mod.module_path : ''
  const hint = typeof hintRaw === 'string' ? hintRaw.trim().replaceAll('\\', '/') : ''
  if (hint.length > 0) {
    const hintDir = hint.endsWith('.c') ? hint.slice(0, -2) : hint
    candidates.push(...globMatches(pyJoin(root, hintDir, '*.c'), false, cwd))
    candidates.push(...globMatches(pyJoin(root, hintDir, '**', '*.c'), true, cwd))
  }
  if (moduleName.length > 0) {
    candidates.push(...globMatches(pyJoin(root, moduleName, '*.c'), false, cwd))
    candidates.push(...globMatches(pyJoin(root, '**', moduleName, '*.c'), true, cwd))
  }
  const seen = new Set<string>()
  const files: string[] = []
  for (const candidate of [...new Set(candidates)].sort()) {
    const rel = relative(cwd, resolve(cwd, candidate)).replaceAll('\\', '/')
    if (seen.has(rel)) continue
    seen.add(rel)
    files.push(rel)
  }
  const note = files.length > 0 ? 'SW-ARCH 未声明 impl .c，按 source_hint/module_name 目录 fallback 探测' : ''
  return [files, note]
}

/** Classify headers included by the implementation files. */
function classifyIncludes(
  files: readonly string[],
  mockPats: readonly string[],
  directPats: readonly string[],
  cwd: string,
): IncludeClasses {
  const out: IncludeClasses = { mock_headers: [], direct_headers: [], other_headers: [] }
  const seen = new Set<string>()
  for (const file of files) {
    const absolute = resolve(cwd, file)
    if (!isFile(absolute)) continue
    let lines: string[]
    try {
      lines = splitLines(readFileSync(absolute, 'utf8'))
    } catch (_error) {
      // Unreadable sources contribute no includes.
      continue
    }
    for (const line of lines) {
      const match = INCLUDE_RE.exec(line)
      if (match === null) continue
      const header = basename(match[1] ?? '')
      if (seen.has(header)) continue
      seen.add(header)
      if (mockPats.some(pattern => fnmatch(header, pattern))) out.mock_headers.push(header)
      else if (directPats.some(pattern => fnmatch(header, pattern))) out.direct_headers.push(header)
      else out.other_headers.push(header)
    }
  }
  return out
}

/** Scan one C source for functions and callback registrations. */
function scanC(
  path: string,
  lifecycleMacros: readonly string[],
  registrars: readonly string[],
  registrarPats: readonly string[],
  cwd: string,
): CScan {
  const funcs: JsonRecord[] = []
  const callbacks: JsonRecord[] = []
  let lines: string[]
  try {
    lines = splitLines(readFileSync(resolve(cwd, path), 'utf8'))
  } catch (_error) {
    // Unreadable sources yield an empty scan.
    return { funcs, callbacks }
  }
  const lifecycleRegexes = lifecycleMacros.map(mac => ({
    mac,
    regex: new RegExp(`\\b${escapeRegExp(mac)}\\s*\\(`),
  }))
  const registrarRegexes = registrars.map(reg => ({
    reg,
    regex: new RegExp(`${escapeRegExp(reg)}\\s*\\(([^)]*)\\)`),
  }))
  for (const [index, line] of lines.entries()) {
    let lifecycleMatched = false
    for (const { mac, regex } of lifecycleRegexes) {
      if (!regex.test(line)) continue
      const match = FUNC_RE.exec(line.trim())
      funcs.push({
        name: match?.[2] ?? '',
        line: index + 1,
        kind: 'lifecycle_api',
        source_of_truth: 'MODULE_CREATE',
        anchor: mac,
      })
      lifecycleMatched = true
      break
    }
    if (lifecycleMatched) continue
    const stripped = line.trim()
    const match = FUNC_RE.exec(stripped)
    if (match !== null && stripped.startsWith('static')) {
      funcs.push({
        name: match[2] ?? '',
        line: index + 1,
        kind: 'internal_static',
        source_of_truth: 'source',
        anchor: '',
      })
    } else if (match !== null) {
      funcs.push({
        name: match[2] ?? '',
        line: index + 1,
        kind: 'source_public_candidate',
        source_of_truth: 'source',
        anchor: '',
      })
    }
    for (const { reg, regex } of registrarRegexes) {
      if (!line.includes(reg)) continue
      const callMatch = regex.exec(line)
      let callback = ''
      if (callMatch !== null) {
        const args = (callMatch[1] ?? '').split(',').map(arg => arg.trim())
        for (const arg of args) {
          const fnMatch = /([A-Za-z_]\w*)\s*$/.exec(arg)
          if (fnMatch !== null && !/^(SID|PP|0x\d+|\d+)$/i.test(arg)) callback = fnMatch[1] ?? ''
        }
      }
      callbacks.push({
        registrar: reg,
        line: index + 1,
        callback,
        args_raw: callMatch?.[1] ?? '',
      })
      break
    }
    for (const pattern of registrarPats) {
      const target = line.includes('(')
        ? (stripped.split('(')[0] ?? '').split(/\s+/).filter(Boolean).at(-1) ?? ''
        : ''
      if (!fnmatch(target, pattern)) continue
      callbacks.push({ registrar: pattern, line: index + 1, callback: '', args_raw: '' })
      break
    }
  }
  return { funcs, callbacks }
}

/** Extract SW-IF public_api rows from the best-matching document. */
function parseSwif(
  swifFiles: readonly string[],
  moduleId: string,
  moduleName: string,
  cwd: string,
): [string | null, JsonRecord[]] {
  let chosen: string | null = null
  for (const path of swifFiles) {
    const base = basename(path).toUpperCase()
    if (moduleId.length > 0 && base.includes(moduleId.toUpperCase())) {
      chosen = path
      break
    }
  }
  if (chosen === null && moduleName.length > 0) {
    for (const path of swifFiles) {
      if (basename(path).toLowerCase().includes(moduleName.toLowerCase())) {
        chosen = path
        break
      }
    }
  }
  if (chosen === null) return [null, []]
  const funcs: JsonRecord[] = []
  try {
    const lines = splitLines(readFileSync(resolve(cwd, chosen), 'utf8'))
    for (const [index, line] of lines.entries()) {
      const match = SWIF_FUNC_RE.exec(line)
      if (match === null) continue
      funcs.push({
        name: match[1] ?? '',
        line: index + 1,
        kind: 'public_api',
        source_of_truth: 'SW-IF',
        anchor: basename(chosen),
      })
    }
  } catch (_error) {
    // Unreadable SW-IF documents contribute no functions.
    void _error
  }
  return [chosen, funcs]
}

/** Emit the result payload as pretty JSON. */
function finish(result: DepResult, exitCode: number): ScriptResult {
  return { exitCode, output: JSON.stringify(result, null, 2), data: result }
}

/**
 * Run the deterministic dependency scan.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured result.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const cwd = ctx.cwd
  const result: DepResult = { ok: true, stats: {}, issues: [] }
  const loaded = readJsonFile(resolve(cwd, args.queue))
  if (!loaded.ok) {
    result.ok = false
    result.issues.push(`队列读取失败: ${loaded.error}（先完成 module-list-confirm 步）`)
    return finish(result, 1)
  }
  const queue = loaded.value
  try {
    if (!isRecord(queue)) throw new Error('queue root is not a JSON object')
    const moduleRows = Array.isArray(queue.modules) ? queue.modules : []
    let targets = moduleRows.filter((mod): mod is JsonRecord =>
      isRecord(mod) && !pyTruthy(mod.done) && mod.status !== 'failed')
    if ((args.module ?? []).length > 0) {
      const wanted = new Set(args.module ?? [])
      targets = targets.filter(mod => wanted.has(typeof mod.module_id === 'string' ? mod.module_id : pyStr(mod.module_id)))
    }

    const mockPats = splitPats(args.mockHeaderPats)
    const directPats = splitPats(args.directHeaderPats)
    const lifecycleMacros = splitPats(args.lifecycleMacros)
    const registrars = splitPats(args.callbackRegistrars)
    const registrarPats = splitPats(args.callbackRegistrarPats)
    const swifFiles = globMatches(args.swIfGlob, false, cwd)
    mkdirSync(resolve(cwd, args.depDir), { recursive: true })

    let missingSources = 0
    let gapCount = 0
    const totals = { modules: 0, impl_c: 0, mock_headers: 0, entries: 0, obligations: 0 }
    for (const mod of targets) {
      const mid = typeof mod.module_id === 'string' ? mod.module_id : pyStr(mod.module_id)
      const nnn = modNnn(mid)
      const [files, fallbackNote] = resolveSourceFiles(mod, args.sourceRoot, cwd)
      if (files.length === 0) {
        result.issues.push(`${mid}: 源文件清单为空（SW-ARCH 未声明且 fallback 未探测到 .c）`)
        missingSources++
        continue
      }
      const includes = classifyIncludes(files, mockPats, directPats, cwd)
      let swifDoc: string | null = null
      let swifFuncs: JsonRecord[] = []
      const moduleNameRaw = mod.module_name
      const moduleName = typeof moduleNameRaw === 'string' ? moduleNameRaw : ''
      if (pyTruthy(mod.interface_doc) || swifFiles.length > 0) {
        const parsed = parseSwif(swifFiles, mid, moduleName, cwd)
        swifDoc = parsed[0]
        swifFuncs = parsed[1]
      }
      const entries: JsonRecord[] = [...swifFuncs]
      const callbacks: JsonRecord[] = []
      for (const path of files) {
        const scan = scanC(path, lifecycleMacros, registrars, registrarPats, cwd)
        entries.push(...scan.funcs)
        callbacks.push(...scan.callbacks)
      }
      const srcPublic = entries
        .filter(entry => entry.kind === 'source_public_candidate')
        .map(entry => typeof entry.name === 'string' ? entry.name : pyStr(entry.name))
      const swifNames = new Set(swifFuncs.map(entry => typeof entry.name === 'string' ? entry.name : pyStr(entry.name)))
      const gaps = [...new Set([...swifNames, ...srcPublic])].sort()
      const undocumented = srcPublic.filter(name => !swifNames.has(name)).sort()
      const obligations = files.map((path, index) => ({
        obligation_id: `COV-MOD${nnn}-${String(index + 1).padStart(3, '0')}`,
        source_file: path,
        function: 'N/A',
        function_type: 'file_level_na',
        source_of_truth: 'N/A',
        interface_ref: swifDoc !== null ? `SW-IF-MOD${nnn}` : 'N/A',
        reachability: 'N/A',
        reachable_via: '',
        required_paths: [],
        suggested_scenarios: [],
        na_reason: '骨架占位：LLM 语义补全后替换为真实函数级义务',
      }))
      const doc = {
        module_id: mid,
        module_name: Object.hasOwn(mod, 'module_name') ? mod.module_name : '',
        nnn,
        effective_test_scope: Object.hasOwn(mod, 'effective_test_scope') ? mod.effective_test_scope : 'full',
        source_files_impl: files,
        fallback_note: fallbackNote,
        excluded_source_files: [],
        mock_headers: includes.mock_headers,
        direct_headers: includes.direct_headers,
        other_headers: includes.other_headers,
        swif_doc: swifDoc,
        entries,
        callback_registrations: callbacks,
        interface_gaps: gaps,
        undocumented_public_candidates: undocumented,
        coverage_obligations: obligations,
        first_pass_coverage_hints: [],
        changed_api_list: Array.isArray(mod.api_list) ? mod.api_list.map((item: unknown) => item) : [],
        changed_source_functions: [],
        minimal_regression_entries: [],
        fallback_to_full_reason: '',
      }
      const out = pyJoin(args.depDir, `dep-mod-${nnn}.json`)
      writeFileSync(resolve(cwd, out), JSON.stringify(doc, null, 2), 'utf8')
      totals.modules++
      totals.impl_c += files.length
      totals.mock_headers += includes.mock_headers.length
      totals.entries += entries.length
      totals.obligations += obligations.length
    }

    for (const mod of targets) {
      const mid = typeof mod.module_id === 'string' ? mod.module_id : pyStr(mod.module_id)
      const nnn = modNnn(mid)
      const path = pyJoin(args.depDir, `dep-mod-${nnn}.json`)
      if (!isFile(resolve(cwd, path))) continue
      const parsed: unknown = JSON.parse(readFileSync(resolve(cwd, path), 'utf8'))
      if (!isRecord(parsed)) throw new Error(`dep json root is not an object: ${path}`)
      const rawObligations = parsed.coverage_obligations
      const obligations = Array.isArray(rawObligations) ? rawObligations : []
      const covered = new Set<string>()
      for (const item of obligations) {
        if (!isRecord(item)) continue
        covered.add(typeof item.source_file === 'string' ? item.source_file : pyStr(item.source_file))
      }
      const rawFiles = parsed.source_files_impl
      const sourceFiles = Array.isArray(rawFiles)
        ? rawFiles.map(item => typeof item === 'string' ? item : pyStr(item))
        : []
      const missing = sourceFiles.filter(file => !covered.has(file))
      if (missing.length > 0) {
        result.ok = false
        result.issues.push(`${mid}: coverage obligations 未覆盖 impl .c: ${pyList(missing)}`)
        gapCount++
      }
    }

    if (missingSources > 0) result.ok = false
    result.stats = {
      ...totals,
      missing_sources: missingSources,
      obligation_gaps: gapCount,
      dep_dir: args.depDir,
    }
    return finish(result, result.ok ? 0 : 1)
  } catch (error) {
    return { exitCode: 1, output: errorMessage(error) }
  }
}
