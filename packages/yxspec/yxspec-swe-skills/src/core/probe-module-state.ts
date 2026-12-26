/**
 * Module code-state probe: directory discovery, existing files, assembly
 * registration, module-id macro lookup, drift hints, and baseline symbol
 * extraction.
 *
 * Merged from `probe_module_state.py` variants: the yxspec-swe-coding-do base
 * plus the yxspec-swe-coding-plan superset (MCU candidate dirs, `c/`/`h/`
 * source subdirectories, `virtual` declarations, c-mcu function definitions,
 * and MPU `module-source-dirs.json` mapping). The yxspec-swe-arch variant's
 * different default source root is not used here.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/core/probe-module-state
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  escapeRegExp,
  ExitCode,
  isRecord,
  pyStr,
  pyTruthy,
  ScriptExitError,
} from './plan-io.ts'
import type { YamlRecord } from './plan-io.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** Candidate module parent directories, including the c-mcu source layout. */
export const CANDIDATE_DIRS = [
  'features', 'common', 'app', 'al/api', 'al/c', 'osdrv',
  'source/app', 'source/dal', 'source/hal',
] as const

/** Mapping file for MPU module source directories. */
export const MODULE_SOURCE_DIRS_FILE = 'project/inputs/extracted/swe-arch/mpu/module-source-dirs.json'

/** Anchored module-id pattern. */
export const MODULE_ID_RE = /^MOD-\d{3}$/

/**
 * Whether a value has the `MOD-NNN` module-id form.
 * @param value - value to test.
 * @returns true when the value is a module id string.
 */
export function isModuleId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && MODULE_ID_RE.test(value)
}

/** Convert a filesystem path to its POSIX string form. */
function toPosix(path: string): string {
  return path.replace(/\\/g, '/')
}

/** Strip the `ia_` / `app_` prefix to obtain a module short name. */
function shortName(name: string): string {
  for (const prefix of ['ia_', 'app_', '']) {
    if (name.startsWith(prefix)) {
      const short = name.slice(prefix.length)
      if (short !== '') return short
    }
  }
  return name
}

/** Whether a path is a directory. */
function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch (_error) {
    return false
  }
}

/** List immediate child directories sorted by name. */
function iterChildDirs(parent: string): string[] {
  let entries: Array<{ name: string; isDirectory(): boolean }>
  try {
    entries = readdirSync(parent, { withFileTypes: true })
  } catch (_error) {
    return []
  }
  return entries
    .filter(entry => entry.isDirectory())
    .map(entry => join(parent, entry.name))
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
}

/** Join a candidate directory (which may contain `/`) onto a base root. */
function candidatePath(base: string, candidate: string, ...rest: string[]): string {
  return join(base, ...candidate.split('/'), ...rest)
}

/** Recursively find a directory containing a file named `target` within 3 parts. */
function findDirByContent(sourceRootAbs: string, moduleName: string, short: string): string | null {
  const targets: string[] = []
  for (const nm of [moduleName, short]) {
    if (nm === '') continue
    for (const suffix of ['.c', '.h']) {
      const target = `${nm}${suffix}`
      if (!targets.includes(target)) targets.push(target)
    }
  }
  if (targets.length === 0) return null
  for (const sub of CANDIDATE_DIRS) {
    const base = candidatePath(sourceRootAbs, sub)
    if (!isDirectory(base)) continue
    for (const target of targets) {
      const found = findFileWithinDepth(base, target, 3)
      if (found !== null) return dirname(found)
    }
  }
  return null
}

/** Depth-first search for a file name within `maxParts` relative path segments. */
function findFileWithinDepth(base: string, target: string, maxParts: number): string | null {
  const visit = (dir: string, depth: number): string | null => {
    let entries: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch (_error) {
      return null
    }
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isFile() && entry.name === target && depth + 1 <= maxParts) return full
    }
    if (depth + 1 >= maxParts) return null
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const found = visit(join(dir, entry.name), depth + 1)
      if (found !== null) return found
    }
    return null
  }
  return visit(base, 0)
}

/** Find the module directory under the candidate parent directories. */
function findModuleDir(
  sourceRootAbs: string,
  moduleName: string,
  parentModule: string | null,
): string | null {
  const short = shortName(moduleName)
  if (pyTruthy(parentModule)) {
    const parent = parentModule ?? ''
    for (const sub of CANDIDATE_DIRS) {
      const path = candidatePath(sourceRootAbs, sub, parent, moduleName)
      if (isDirectory(path)) return path
      if (short !== moduleName) {
        const shortPath = candidatePath(sourceRootAbs, sub, parent, short)
        if (isDirectory(shortPath)) return shortPath
      }
    }
  }
  for (const sub of CANDIDATE_DIRS) {
    const path = candidatePath(sourceRootAbs, sub, moduleName)
    if (isDirectory(path)) return path
    for (const child of iterChildDirs(candidatePath(sourceRootAbs, sub))) {
      if (isDirectory(join(child, moduleName))) return join(child, moduleName)
    }
    if (short !== moduleName) {
      const shortPath = candidatePath(sourceRootAbs, sub, short)
      if (isDirectory(shortPath)) return shortPath
      for (const child of iterChildDirs(candidatePath(sourceRootAbs, sub))) {
        if (isDirectory(join(child, short))) return join(child, short)
      }
    }
  }
  return findDirByContent(sourceRootAbs, moduleName, short)
}

/** Enumerate files under a module dir, including c-mcu `c/` and `h/` subfolders. */
function moduleSrcGlob(modDirAbs: string, matcher: (name: string) => boolean): string[] {
  const dirs = [modDirAbs, join(modDirAbs, 'c'), join(modDirAbs, 'h')]
  const out = new Set<string>()
  for (const dir of dirs) {
    let entries: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch (_error) {
      continue
    }
    for (const entry of entries) {
      if (entry.isFile() && matcher(entry.name)) out.add(join(dir, entry.name))
    }
  }
  return [...out].sort()
}

/** List existing module files as deduplicated sorted POSIX display paths. */
function listExistingFiles(modDirAbs: string | null, display: (abs: string) => string): string[] {
  if (modDirAbs === null || !isDirectory(modDirAbs)) return []
  const files: string[] = []
  for (const matcher of [
    (name: string) => name.endsWith('.h'),
    (name: string) => name.endsWith('.c'),
    (name: string) => name.endsWith('_if.h'),
    (name: string) => name === 'MODULE.md',
  ]) {
    for (const file of moduleSrcGlob(modDirAbs, matcher)) files.push(display(file))
  }
  const seen = new Set<string>()
  const out: string[] = []
  for (const file of files) {
    if (seen.has(file)) continue
    seen.add(file)
    out.push(file)
  }
  return out.sort()
}

/** Grep a single file and return `[lineNumber, lineText]` hits. */
function grepInFile(filePath: string, pattern: RegExp): Array<[number, string]> {
  if (!existsSync(filePath)) return []
  let text: string
  try {
    text = readFileSync(filePath, 'utf8')
  } catch (_error) {
    return []
  }
  const hits: Array<[number, string]> = []
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    if (pattern.test(line)) hits.push([index + 1, line])
  }
  return hits
}

/* ------------------------------------------------------------------------- */
/* Baseline symbol extraction                                                */
/* ------------------------------------------------------------------------- */

const FUNC_DECL_RE = new RegExp(
  '^\\s*(?!\\s*typedef\\b)'
  + '(?:static\\s+|extern\\s+|inline\\s+|__inline\\s+|virtual\\s+)*'
  + '(?:const\\s+|volatile\\s+|unsigned\\s+|signed\\s+)*'
  + '(?:struct\\s+\\w+\\s*\\*?|union\\s+\\w+\\s*\\*?|enum\\s+\\w+\\s*\\*?|\\w+)'
  + '(?:\\s+\\**\\s*|\\*\\s*)(?<name>[A-Za-z_]\\w*)\\s*\\((?<args>[^;{]*)\\)\\s*;',
  'gm',
)

const STRUCT_TYPEDEF_RE = /typedef\s+struct\b[^{]*\{(?<body>[^{}]*(?:\{[^{}]*\}[^{}]*)*)\}\s*(?<name>[A-Za-z_]\w*)\s*;/gs

const ENUM_TYPEDEF_RE = /typedef\s+enum\b[^{]*\{(?<body>[^{}]*)\}\s*(?<name>[A-Za-z_]\w*)\s*;/gs

const MODULE_CREATE_RE = new RegExp(
  'MODULE_CREATE\\s*\\(\\s*'
  + '(?<mod_name>\\w+)\\s*,\\s*(?<id_macro>\\w+)\\s*,\\s*'
  + '(?<version>[^,]+),\\s*(?<init_fn>\\w+)\\s*,\\s*'
  + '(?<start_fn>\\w+)\\s*,\\s*(?<uninit_fn>\\w+)\\s*\\)',
  'g',
)

const C_FN_DEF_RE = /^(?<ret>[A-Za-z_][\w \t*]*?)\s+\**(?<name>[A-Za-z_]\w*)\s*\((?<args>[^;{}()]*)\)\s*\{/gm

const C_FN_KEYWORDS = new Set([
  'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'return',
  'sizeof', 'typedef', 'struct', 'union', 'enum',
])

/**
 * Remove C block and line comments.
 * @param text - C source or header text.
 * @returns text without comments.
 */
export function stripCComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
}

const KNOWN_MACRO_STMTS = [
  'MODULE_DECLARE', 'MODULE_CREATE',
  'MODULE_REGISTER', 'MODULE_FUNC_REGISTER',
  'LOG_INFO', 'LOG_WARN', 'LOG_ERROR', 'LOG_DEBUG',
  'FUNC_ENTER', 'FUNC_EXIT',
]

/** Remove naked known macro invocation statements from text. */
function stripKnownMacroStmts(text: string): string {
  let output = text
  for (const macro of KNOWN_MACRO_STMTS) {
    output = output.replace(
      new RegExp(`\\b${escapeRegExp(macro)}\\s*\\([^;]*\\)\\s*;?`, 'gs'),
      '',
    )
  }
  return output
}

/** Extract struct field names in order, deduplicated. */
function extractStructFields(body: string): string[] {
  const fields: string[] = []
  const seen = new Set<string>()
  const cleaned = stripCComments(body)
  for (const rawLine of cleaned.split(';')) {
    const line = rawLine.trim()
    if (line === '') continue
    let last: string | null = null
    const pattern = /(?<name>[A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*$/g
    let match: RegExpExecArray | null
    while ((match = pattern.exec(line)) !== null) {
      last = match.groups?.name ?? null
      if (pattern.lastIndex === line.length) break
    }
    if (last !== null && !seen.has(last)) {
      seen.add(last)
      fields.push(last)
    }
  }
  return fields
}

/** Extract enum value names in order, deduplicated. */
function extractEnumValues(body: string): string[] {
  const values: string[] = []
  const seen = new Set<string>()
  const cleaned = stripCComments(body)
  for (const rawLine of cleaned.split(',')) {
    const line = rawLine.trim()
    if (line === '') continue
    const namePart = line.split('=')[0]?.trim() ?? ''
    if (namePart !== '' && /^[A-Za-z_]\w*$/.test(namePart) && !seen.has(namePart)) {
      seen.add(namePart)
      values.push(namePart)
    }
  }
  return values
}

/** Find the 1-based line number of the first occurrence of a token. */
function findLineNo(rawText: string, token: string): number {
  const index = rawText.indexOf(token)
  if (index < 0) return 0
  return rawText.slice(0, index).split('\n').length
}

/** Relative POSIX path when `child` is inside `parent`, otherwise null. */
function relativePosix(parent: string, child: string): string | null {
  const rel = relative(parent, child).replace(/\\/g, '/')
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return null
  return rel
}

/**
 * Extract public symbols and MODULE_CREATE declarations from a module directory.
 * @param modDirAbs - module directory (absolute or cwd-relative).
 * @param sourceRootAbs - source root used for relative checks and HAL header lookup.
 * @param moduleName - module name for HAL `al/api` header lookup.
 * @param display - maps filesystem paths to reported POSIX paths.
 * @returns baseline symbol payload.
 */
export function extractBaselineSymbols(
  modDirAbs: string,
  sourceRootAbs: string,
  moduleName?: string | null,
  display: (abs: string) => string = toPosix,
): YamlRecord {
  const result: YamlRecord = {
    public_apis: [],
    public_structs: [],
    public_enums: [],
    module_decl: [],
  }
  if (!isDirectory(modDirAbs)) return result

  const hFilesIf = moduleSrcGlob(modDirAbs, name => name.endsWith('_if.h'))
  const hFilesOther = moduleSrcGlob(modDirAbs, name => name.endsWith('.h'))
    .filter(file => !hFilesIf.includes(file))
  const hFiles = [...hFilesIf, ...hFilesOther]

  const relToSource = relativePosix(sourceRootAbs, modDirAbs)
  const inAlC = (relToSource !== null && relToSource.includes('al/c'))
    || toPosix(modDirAbs).includes('al/c/')
  if (inAlC && sourceRootAbs !== '' && pyTruthy(moduleName)) {
    const apiDir = join(sourceRootAbs, 'al', 'api')
    const short = shortName(moduleName ?? '')
    for (const candidate of [moduleName ?? '', short, `ia_${short}`]) {
      const apiHeader = join(apiDir, `${candidate}.h`)
      if (existsSync(apiHeader) && !hFiles.includes(apiHeader)) hFiles.unshift(apiHeader)
    }
  }

  const seenApi = new Set<string>()
  const seenStruct = new Set<string>()
  const seenEnum = new Set<string>()
  for (const header of hFiles) {
    let raw: string
    try {
      raw = readFileSync(header, 'utf8')
    } catch (_error) {
      continue
    }
    const text = stripCComments(raw)
    const textForFunc = stripKnownMacroStmts(text)
    const rel = display(header)

    for (const match of textForFunc.matchAll(FUNC_DECL_RE)) {
      const name = match.groups?.name ?? ''
      if (name === '' || C_FN_KEYWORDS.has(name) || seenApi.has(name)) continue
      seenApi.add(name)
      const lineNo = findLineNo(raw, name)
      const signature = match[0].replace(/;+$/, '').trim().replace(/\s+/g, ' ')
      const list = result.public_apis as YamlRecord[]
      list.push({ name, signature, file: rel, line: lineNo })
    }

    for (const match of text.matchAll(STRUCT_TYPEDEF_RE)) {
      const name = match.groups?.name ?? ''
      if (seenStruct.has(name)) continue
      seenStruct.add(name)
      const lineNo = findLineNo(raw, name)
      const fields = extractStructFields(match.groups?.body ?? '')
      const list = result.public_structs as YamlRecord[]
      list.push({ name, fields, file: rel, line: lineNo })
    }

    for (const match of text.matchAll(ENUM_TYPEDEF_RE)) {
      const name = match.groups?.name ?? ''
      if (seenEnum.has(name)) continue
      seenEnum.add(name)
      const lineNo = findLineNo(raw, name)
      const values = extractEnumValues(match.groups?.body ?? '')
      const list = result.public_enums as YamlRecord[]
      list.push({ name, values, file: rel, line: lineNo })
    }
  }

  const isCMcu = relToSource !== null && relToSource.startsWith('source/')
  if (isCMcu) {
    for (const cfile of moduleSrcGlob(modDirAbs, name => name.endsWith('.c'))) {
      let raw: string
      try {
        raw = readFileSync(cfile, 'utf8')
      } catch (_error) {
        continue
      }
      const text = stripCComments(raw)
      for (const match of text.matchAll(C_FN_DEF_RE)) {
        const name = match.groups?.name ?? ''
        const ret = match.groups?.ret ?? ''
        if (ret.includes('static') || C_FN_KEYWORDS.has(name) || seenApi.has(name)) continue
        seenApi.add(name)
        const args = match.groups?.args ?? ''
        const signature = `${ret} ${name}(${args})`.trim().replace(/\s+/g, ' ')
        const list = result.public_apis as YamlRecord[]
        list.push({
          name,
          signature,
          file: display(cfile),
          line: findLineNo(raw, name),
        })
      }
    }
  }

  const seenDecl = new Set<string>()
  for (const cfile of moduleSrcGlob(modDirAbs, name => name.endsWith('.c'))) {
    let raw: string
    try {
      raw = readFileSync(cfile, 'utf8')
    } catch (_error) {
      continue
    }
    const text = stripCComments(raw)
    const rel = display(cfile)
    for (const match of text.matchAll(MODULE_CREATE_RE)) {
      const modName = match.groups?.mod_name ?? ''
      const idMacro = match.groups?.id_macro ?? ''
      const key = `${modName}\u0000${idMacro}`
      if (seenDecl.has(key)) continue
      seenDecl.add(key)
      const lineNo = findLineNo(raw, 'MODULE_CREATE')
      const list = result.module_decl as YamlRecord[]
      list.push({
        create_module_id_macro: idMacro,
        init_fn: match.groups?.init_fn ?? '',
        start_fn: match.groups?.start_fn ?? '',
        uninit_fn: match.groups?.uninit_fn ?? '',
        file: rel,
        line: lineNo,
      })
    }
  }

  return result
}

/* ------------------------------------------------------------------------- */
/* Probe                                                                     */
/* ------------------------------------------------------------------------- */

/** Look up a module directory mapped by the MPU module-source-dirs file. */
function mappedModuleDir(
  sourceRootAbs: string,
  moduleId: string | null | undefined,
  workspaceRoot: string,
): string | null {
  if (!pyTruthy(moduleId) || sourceRootAbs === '') return null
  const mappingPath = resolve(workspaceRoot, MODULE_SOURCE_DIRS_FILE)
  if (!existsSync(mappingPath)) return null
  let mapping: unknown
  try {
    mapping = JSON.parse(readFileSync(mappingPath, 'utf8'))
  } catch (_error) {
    return null
  }
  if (!isRecord(mapping)) return null
  const sub = mapping[moduleId ?? '']
  if (!pyTruthy(sub)) return null
  const target = join(sourceRootAbs, pyStr(sub))
  return isDirectory(target) ? target : null
}

/** Compute a display path relative to the workspace root when possible. */
function makeDisplay(rootAbs: string, sourceRootRaw: string): (abs: string) => string {
  if (isAbsolute(sourceRootRaw)) return (abs: string) => toPosix(abs)
  return (abs: string) => {
    const rel = relative(rootAbs, abs).replace(/\\/g, '/')
    if (rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)) return rel
    return toPosix(abs)
  }
}

/** Options for {@link probe}. */
export interface ProbeOptions {
  /** Module id (MOD-NNN). */
  moduleId?: string | null
  /** Architecture layer hint (APP or any other non-APP value). */
  layerHint?: string | null
  /** Parent module directory name. */
  parentModule?: string | null
  /** Extract baseline symbols from module headers/sources. */
  extractBaselineSymbols?: boolean
  /** Workspace root used for the module source-dirs mapping file. */
  workspaceRoot?: string
}

/**
 * Probe a module's current implementation state.
 * @param sourceRoot - source root path (relative to `workspaceRoot` or absolute).
 * @param moduleName - module name.
 * @param options - optional ids, hints, and extraction flags.
 * @returns probe result record.
 */
export function probe(sourceRoot: string, moduleName: string, options: ProbeOptions = {}): YamlRecord {
  const moduleId = options.moduleId ?? null
  const rawLayerHint = options.layerHint ?? null
  const parentModule = options.parentModule ?? null
  const extractBaseline = Boolean(options.extractBaselineSymbols)
  const workspaceRoot = options.workspaceRoot ?? process.cwd()
  const rootAbs = resolve(workspaceRoot)
  const sourceRootAbs = resolve(rootAbs, sourceRoot)
  const display = makeDisplay(rootAbs, sourceRoot)

  if (isModuleId(parentModule)) {
    throw new ScriptExitError(
      `FATAL: --parent-module 收到模块 ID '${parentModule}'（应为目录名）。`
      + '目录路径推断用的是父模块的 module_name（如 tsp），不是追溯用的 module_id。'
      + '上游 params 应提供 parent_dir_chain（目录名链）；请检查 scan_arch._build_params_from_registry'
      + '是否已解析父链，或直接传父模块目录名。',
      ExitCode.INVALID_ARGS,
    )
  }

  let layerHint = rawLayerHint
  if (layerHint !== null && layerHint !== 'APP') layerHint = 'FUNC'
  const parentName = typeof parentModule === 'string' ? parentModule : ''
  const nameUpper = moduleName.toUpperCase()
  const result: YamlRecord = {
    module_name: moduleName,
    module_id: moduleId,
    parent_module: parentModule,
    layer_guess: layerHint ?? null,
    module_dir_path: null,
    module_dir_exists: false,
    existing_files: [],
    if_header_exists: false,
    module_md_exists: false,
    assembly_registered_app: false,
    assembly_registered_app_location: null,
    assembly_registered_func: false,
    assembly_registered_func_location: null,
    assembly_include_remaining: false,
    assembly_include_location: null,
    module_id_assigned: false,
    module_id_macro: null,
    module_id_macro_location: null,
    baseline_drift_hint: '',
  }

  const modDir = mappedModuleDir(sourceRootAbs, moduleId, rootAbs)
    ?? findModuleDir(sourceRootAbs, moduleName, parentModule)
  if (modDir !== null) {
    result.module_dir_path = display(modDir)
    result.module_dir_exists = true
    const files = listExistingFiles(modDir, display)
    result.existing_files = files
    const ifHeaderRe = new RegExp(`(^|/)${escapeRegExp(moduleName)}_if\\.h$`)
    result.if_header_exists = files.some(file => ifHeaderRe.test(file))
    result.module_md_exists = files.some(file => file.endsWith('/MODULE.md'))
  } else {
    const layerForPath = layerHint ?? 'APP'
    const sub = layerForPath === 'APP' ? 'features' : 'common'
    const target = pyTruthy(parentModule)
      ? join(sourceRootAbs, sub, parentName, moduleName)
      : join(sourceRootAbs, sub, moduleName)
    result.module_dir_path = `${display(target)} (待新建)`
  }

  const appMain = join(sourceRootAbs, 'app', 'app_main.c')
  const appHits = grepInFile(
    appMain,
    new RegExp(`MODULE_REGISTER\\s*\\(\\s*${escapeRegExp(moduleName)}\\s*\\)`),
  )
  if (appHits.length > 0) {
    result.assembly_registered_app = true
    result.assembly_registered_app_location = `${display(appMain)}:${appHits[0]?.[0] ?? 0}`
  }

  const fwMain = join(sourceRootAbs, 'common', 'fw', 'fw_main.c')
  const funcHits = grepInFile(
    fwMain,
    new RegExp(`MODULE_FUNC_REGISTER\\s*\\(\\s*${escapeRegExp(moduleName)}\\s*\\)`),
  )
  if (funcHits.length > 0) {
    result.assembly_registered_func = true
    result.assembly_registered_func_location = `${display(fwMain)}:${funcHits[0]?.[0] ?? 0}`
  }

  if (pyTruthy(result.assembly_registered_app) || pyTruthy(result.assembly_registered_func)) {
    for (const entryFile of [appMain, fwMain]) {
      const includeHits = grepInFile(
        entryFile,
        new RegExp(`#include\\s+"${escapeRegExp(moduleName)}\\.h"`),
      )
      if (includeHits.length > 0) {
        result.assembly_include_remaining = true
        result.assembly_include_location = `${display(entryFile)}:${includeHits[0]?.[0] ?? 0}`
        break
      }
    }
  }

  const macroApp = `APP_MODULE_ID_${nameUpper}`
  const macroFunc = `FUNC_MODULE_ID_${nameUpper}`
  const idDefApp = join(sourceRootAbs, 'app', 'app_module_id_def.h')
  const idHitsApp = grepInFile(idDefApp, new RegExp(`\\b${escapeRegExp(macroApp)}\\b`))
  if (idHitsApp.length > 0) {
    result.module_id_assigned = true
    result.module_id_macro = macroApp
    result.module_id_macro_location = `${display(idDefApp)}:${idHitsApp[0]?.[0] ?? 0}`
  } else {
    const idDefFunc = join(sourceRootAbs, 'common', 'module_id_def.h')
    const idHitsFunc = grepInFile(idDefFunc, new RegExp(`\\b${escapeRegExp(macroFunc)}\\b`))
    if (idHitsFunc.length > 0) {
      result.module_id_assigned = true
      result.module_id_macro = macroFunc
      result.module_id_macro_location = `${display(idDefFunc)}:${idHitsFunc[0]?.[0] ?? 0}`
    }
  }

  if (!pyTruthy(result.layer_guess)) {
    const shownDir = modDir !== null ? display(modDir) : ''
    if (pyTruthy(result.assembly_registered_app) || result.module_id_macro === macroApp) {
      result.layer_guess = 'APP'
    } else if (pyTruthy(result.assembly_registered_func) || result.module_id_macro === macroFunc) {
      result.layer_guess = 'FUNC'
    } else if (modDir !== null && shownDir.includes('features')) {
      result.layer_guess = 'APP'
    } else if (modDir !== null && (shownDir.includes('common') || shownDir.includes('al/'))) {
      result.layer_guess = 'FUNC'
    }
  }

  const drifts: string[] = []
  if (!pyTruthy(result.module_dir_exists)
    && (pyTruthy(result.assembly_registered_app) || pyTruthy(result.assembly_registered_func))) {
    drifts.push('模块目录不存在但装配仍在 → 编译期会失败')
  }
  if (!pyTruthy(result.module_dir_exists) && pyTruthy(result.assembly_include_remaining)) {
    drifts.push('include 头文件残留 → 必须新建 .h 或清理 include')
  }
  if ((pyTruthy(result.assembly_registered_app) || pyTruthy(result.assembly_registered_func))
    && !pyTruthy(result.module_id_assigned)) {
    drifts.push('装配存在但 module_id 宏未分配 → MODULE_CREATE 宏调用会编译失败')
  }
  result.baseline_drift_hint = drifts.join('; ')

  if (extractBaseline && modDir !== null && isDirectory(modDir)) {
    result.baseline_symbols = extractBaselineSymbols(modDir, sourceRootAbs, moduleName, display)
  }
  return result
}

/** Model-facing description of the module-state probe. */
export const description = 'Probe a module\'s current source state: directory discovery, existing files, '
  + 'assembly registration, module-id macro, drift hints, and optional baseline symbol extraction.'

/** Operation parameters mirroring `probe_module_state.py`. */
export const parameters = {
  moduleName: {
    type: 'string',
    required: true,
    description: 'Module name (for example led_indicator).',
  },
  moduleId: {
    type: 'string',
    description: 'Module id (MOD-XXX).',
  },
  parentModule: {
    type: 'string',
    description: 'Parent module directory name (for example tsp).',
  },
  layer: {
    type: 'string',
    description: 'Architecture layer hint; only APP is kept as APP, others map to FUNC.',
  },
  sourceRoot: {
    type: 'string',
    default: 'project/source/app_src',
    description: 'Project source root (default project/source/app_src).',
  },
  extractBaselineSymbols: {
    type: 'boolean',
    description: 'Scan module headers/sources for baseline symbols.',
  },
  out: {
    type: 'string',
    description: 'Output JSON path; stdout when omitted.',
  },
  pretty: {
    type: 'boolean',
    description: 'Pretty-print JSON output.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the module-state probe.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON/confirmation output, and structured result.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const sourceRoot = args.sourceRoot ?? 'project/source/app_src'
  const sourceRootAbs = resolve(ctx.cwd, sourceRoot)
  if (!existsSync(sourceRootAbs)) {
    return {
      exitCode: 3,
      output: `FATAL: source-root not found: ${sourceRoot}`,
    }
  }
  try {
    const options: ProbeOptions = {
      workspaceRoot: ctx.cwd,
      extractBaselineSymbols: Boolean(args.extractBaselineSymbols),
    }
    if (args.moduleId !== undefined) options.moduleId = args.moduleId
    if (args.parentModule !== undefined) options.parentModule = args.parentModule
    if (args.layer !== undefined) options.layerHint = args.layer
    const result = probe(sourceRoot, args.moduleName, options)
    const output = JSON.stringify(result, null, args.pretty ? 2 : undefined)
    if (args.out !== undefined && args.out !== '') {
      const outPath = resolve(ctx.cwd, args.out)
      mkdirSync(dirname(outPath), { recursive: true })
      writeFileSync(outPath, output, 'utf8')
      const line = `✓ probe_module_state: ${args.moduleName} → ${args.out}`
      return { exitCode: 0, output: line, data: result }
    }
    return { exitCode: 0, output, data: result }
  } catch (error) {
    const exitCode = error instanceof ScriptExitError ? error.exitCode : 1
    const message = error instanceof Error ? error.message : String(error)
    return { exitCode, output: message }
  }
}
