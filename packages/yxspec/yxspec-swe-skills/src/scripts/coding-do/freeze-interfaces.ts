/**
 * Freeze SW-IF public interfaces into compilable header/source skeletons, materialize
 * evolve shared types, and integrate new modules into module-id and assembly files.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/coding-do/freeze-interfaces
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  ExitCode, atomicWriteText, isRecord, parseYamlSubset, pyRepr,
} from '../../core/plan-io.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Marker embedded in generated stubs to prevent false completion. */
export const STUB_MARK = 'INTERFACE-FREEZE STUB'

type JsonMap = Record<string, unknown>

const MODULE_ID_FILES: Record<'APP' | 'FUNC', string> = {
  APP: 'app/app_module_id_def.h',
  FUNC: 'common/module_id_def.h',
}
const OFFSET_RESERVED: Record<'APP' | 'FUNC', Set<number>> = {
  APP: new Set([100]),
  FUNC: new Set([0x60, 0x80]),
}

/** Parsed SW-IF API declaration. */
export interface ApiSpec {
  signature: string
  fail_ret: string | null
  is_void: boolean
}

/** Assembly integration hint for a newly created module. */
export interface AssemblyHint {
  module_id_macro?: string
  layer?: string
  reg_macro?: string
  predecessors_required?: string[]
}

/** One module entry passed to the freeze runner. */
export interface FreezeModuleSpec {
  file: string
  action: string
  module_id?: string | undefined
  module_name_hint?: string | undefined
  assembly_hint?: AssemblyHint | undefined
  source_baseline_action?: string | undefined
}

/** Cross-module module-id allocation state. */
interface AllocState {
  APP: Set<number>
  FUNC: Set<number>
  appended_macros: Set<string>
}

/** Path context for freezing one run. */
interface FreezeEnv {
  cwd: string
  sourceRootAbs: string
  sourceRootRaw: string
  swifDirAbs: string
  swifDirRaw: string
  allocState: AllocState
}

/** Convert a JSON value to a display string with a fallback for nullish values. */
function textField(value: unknown, fallback = ''): string {
  if (value === null || value === undefined) return fallback
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value)
  }
  return JSON.stringify(value)
}

/** Normalize backslashes and leading `./` components. */
function normSlash(value: string): string {
  let text = value.replaceAll('\\', '/').trim().replace(/^\/+/, '')
  while (text.startsWith('./')) text = text.slice(2)
  return text
}

/** Whether a header path repeats the source root prefix.
 * @param headerPath - parameter.
 * @param sourceRoot - parameter.
 * @returns boolean.
 */
export function headerPathHasRedundantPrefix(headerPath: string, sourceRoot: string): boolean {
  const h = normSlash(headerPath)
  const s = normSlash(sourceRoot)
  if (!s) return false
  return h.startsWith(s + '/')
}

/** Parse a YAML key/value block with the simple regex fallback. */
function parseFrontmatterFallback(block: string): JsonMap | null {
  const result: JsonMap = {}
  for (const line of block.split(/\r\n|[\n\r]/)) {
    const match = /^(\w[\w-]*)\s*:\s*(.+)$/.exec(line.trim())
    if (!match) continue
    const key = match[1] ?? ''
    let val = (match[2] ?? '').trim()
    if (val.length >= 2 && val[0] === val[val.length - 1] && (val[0] === '"' || val[0] === "'")) {
      val = val.slice(1, -1)
    }
    result[key] = val
  }
  return Object.keys(result).length > 0 ? result : null
}

/** Parse markdown YAML frontmatter using a 200-line scan limit and regex fallback. */
function parseYamlFrontmatter(text: string): JsonMap | null {
  if (!text) return null
  const lines = text.split(/\r\n|[\n\r]/)
  if (lines.length === 0 || (lines[0] ?? '').trim() !== '---') return null
  let endIdx: number | null = null
  for (let i = 1; i < Math.min(lines.length, 200); i += 1) {
    if ((lines[i] ?? '').trim() === '---') {
      endIdx = i
      break
    }
  }
  if (endIdx === null) return null
  const block = lines.slice(1, endIdx).join('\n')
  try {
    const data = parseYamlSubset(block)
    if (isRecord(data)) return data
  } catch (_error) {
    // Fall through to the regex reader on malformed YAML.
    void _error
  }
  return parseFrontmatterFallback(block)
}

/** Extract a section under a heading matching the pattern. */
function extractSection(text: string, headingPattern: RegExp): string | null {
  const lines = text.split(/\r\n|[\n\r]/)
  let start: number | null = null
  let headingLevel = 2
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    if (headingPattern.test(line)) {
      start = i
      const hdr = /^(#+)\s/.exec(line)
      headingLevel = hdr ? (hdr[1] ?? '').length : 2
      break
    }
  }
  if (start === null) return null
  const content: string[] = []
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    if (line.trim() === '---') break
    const hdr = /^(#+)\s/.exec(line)
    if (hdr && (hdr[1] ?? '').length <= headingLevel) break
    content.push(line)
  }
  return content.length > 0 ? content.join('\n') : null
}

/** Extract a markdown table field by matching its first column. */
function parseTableField(sectionText: string | null, fieldName: string): string | null {
  if (!sectionText) return null
  const fieldLower = fieldName.toLowerCase().trim()
  for (const line of sectionText.split(/\r\n|[\n\r]/)) {
    if (/^\|[\s\-:|]+\|$/.test(line.trim())) continue
    const cells = line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(cell => cell.trim())
    if (cells.length >= 2 && cells[0]) {
      const candidate = cells[0].toLowerCase()
      if (candidate.includes(fieldLower) || fieldLower.includes(candidate)) {
        const val = (cells[1] ?? '').trim().replace(/^`+/, '').replace(/`+$/, '').trim()
        return val || null
      }
    }
  }
  return null
}

/** Extract module_name and header_path from SW-IF markdown. */
function readMeta(text: string): { name: string | null; header: string | null } {
  let name: string | null = null
  let header: string | null = null
  const fm = parseYamlFrontmatter(text)
  if (fm) {
    const fmName = fm.module_name ?? fm.name
    const fmHeader = fm.header_path ?? fm.header
    if (typeof fmName === 'string' && fmName && typeof fmHeader === 'string' && fmHeader) {
      return { name: fmName, header: fmHeader }
    }
  }
  const sec1 = extractSection(text, /^##\s+§1\s+模块标识/)
  if (sec1) {
    name = parseTableField(sec1, '模块名')
    header = parseTableField(sec1, '头文件')
  }
  if (!name) {
    const match = /\*\*模块名称[：:]\*\*\s*`?\s*([^\s*`"]+)/.exec(text)
    if (match) name = (match[1] ?? '').trim().replace(/^[`"]+|[`"]+$/g, '').trim()
  }
  if (!header) {
    const match = /\*\*头文件[：:]\*\*\s*`?\s*([^\s*`"（(]+)/.exec(text)
    if (match) header = (match[1] ?? '').trim().replace(/^[`"]+|[`"]+$/g, '').trim()
  }
  return { name, header }
}

/** Return all ```c fence bodies in a markdown segment. */
function iterCFences(segment: string): string[] {
  const blocks: string[] = []
  for (const match of segment.matchAll(/```[ \t]*c[^\n]*\n([\s\S]*?)```/g)) {
    const body = (match[1] ?? '').replace(/\n+$/, '')
    if (body.trim()) blocks.push(body)
  }
  return blocks
}

/** Extract typedef/define fragments from one C fence body. */
function extractTypedefFragments(body: string): string[] {
  const frags: string[] = []
  const lines = body.split(/\r\n|[\n\r]/)
  let i = 0
  let pendingDefines: string[] = []
  while (i < lines.length) {
    const line = lines[i] ?? ''
    const stripped = line.trim()
    if (/^#define\s+\w+/.test(stripped)) {
      pendingDefines.push(line)
      i += 1
      continue
    }
    if (/^typedef\s+(enum|struct|union)\b/.test(stripped)) {
      const foundAt = body.indexOf(stripped)
      if (foundAt >= 0 && body.slice(foundAt).includes('{')) {
        let depth = 0
        const buf: string[] = []
        let started = false
        let j = i
        while (j < lines.length) {
          const current = lines[j] ?? ''
          buf.push(current)
          depth += (current.match(/\{/g)?.length ?? 0) - (current.match(/\}/g)?.length ?? 0)
          if (current.includes('{')) started = true
          if (started && depth === 0 && current.includes(';')) break
          j += 1
        }
        frags.push([...pendingDefines, ...buf].join('\n'))
        pendingDefines = []
        i = j + 1
        continue
      }
    }
    if (/^typedef\b.*;/.test(stripped)) {
      frags.push([...pendingDefines, line].join('\n'))
      pendingDefines = []
      i += 1
      continue
    }
    if (stripped && !stripped.startsWith('/*') && !stripped.startsWith('*')) {
      pendingDefines = []
    }
    i += 1
  }
  return frags
}

/** Extract deduplicated type definition blocks from all C fences. */
function extractTypeBlocks(text: string): string[] {
  const blocks: string[] = []
  const seen = new Set<string>()
  for (const body of iterCFences(text)) {
    for (const frag of extractTypedefFragments(body)) {
      const key = frag.trim().replace(/\s+/g, ' ')
      if (key && !seen.has(key)) {
        seen.add(key)
        blocks.push(frag)
      }
    }
  }
  return blocks
}

/** Extract the first function declaration from a prototype block. */
function normalizeSignature(block: string): string | null {
  const lines = block.split(/\r\n|[\n\r]/)
  let depth = 0
  let i = 0
  const n = lines.length
  while (i < n) {
    let s = (lines[i] ?? '').trim()
    depth += (s.match(/\{/g)?.length ?? 0) - (s.match(/\}/g)?.length ?? 0)
    if (!s || s.startsWith('//') || s.startsWith('/*') || s.startsWith('*')) {
      i += 1
      continue
    }
    if (depth > 0 || s.startsWith('}') || s.startsWith('#')) {
      i += 1
      continue
    }
    if (s.startsWith('typedef')) {
      i += 1
      continue
    }
    const openCount = (s.match(/\(/g)?.length ?? 0)
    const closeCount = (s.match(/\)/g)?.length ?? 0)
    if (s.includes('(') && openCount > closeCount) {
      let j = i
      let merged = s
      while ((merged.match(/\(/g)?.length ?? 0) > (merged.match(/\)/g)?.length ?? 0)
        && j + 1 < n) {
        const next = (lines[j + 1] ?? '').trim()
        if (!next || next.startsWith('//') || next.startsWith('/*') || next.startsWith('*')
          || next.startsWith('typedef') || next.startsWith('#') || next.startsWith('}')
          || next.includes('{')) break
        merged = `${merged} ${next}`
        j += 1
      }
      s = merged
      i = j
    }
    const match = /^([A-Za-z_][\w\s*]*\b\w+\s*\([^;{]*\))\s*;?/.exec(s)
    if (match && (match[1] ?? '').includes('(')) {
      return (match[1] ?? '').trim().replace(/\s+/g, ' ')
    }
    i += 1
  }
  return null
}

/** Extract the failure return literal from the return-value table (default -1). */
function extractFailReturn(body: string, isVoid: boolean): string | null {
  if (isVoid) return null
  const rm = /\*\*返回值：\*\*([\s\S]*?)(?=\*\*|$)/.exec(body)
  const seg = rm ? rm[1] ?? '' : body
  for (const match of seg.matchAll(/\|\s*(-?\w+)\s*(?:\([^)]*\))?\s*\|/g)) {
    const val = (match[1] ?? '').trim()
    if (val === '0' || val === 'E_OK' || val === 'ERRCODE_OK') continue
    if (/^-?\d+$/.test(val) || (/[A-Za-z]/.test(val) && val === val.toUpperCase())) return val
  }
  return '-1'
}

/** Parse API blocks from SW-IF markdown. */
function parseApis(text: string): ApiSpec[] {
  const apis: ApiSpec[] = []
  const parts = text.split(/^###\s+/m)
  for (const body of parts.slice(1)) {
    let cm = /```[ \t]*c[^\n]*\n([\s\S]*?)```/.exec(body)
    if (!cm) cm = /\*\*函数原型：\*\*\s*```[ \t]*c[^\n]*\n([\s\S]*?)```/.exec(body)
    if (!cm) continue
    const sigBlock = (cm[1] ?? '').trim()
    const sig = normalizeSignature(sigBlock)
    if (!sig) continue
    const isVoid = /^\s*void\s+\w+\s*\(/.test(sig)
    const failRet = extractFailReturn(body, isVoid)
    apis.push({ signature: sig, fail_ret: failRet, is_void: isVoid })
  }
  return apis
}

/** Generate an include guard name from a header path. */
function guardName(headerPath: string): string {
  return basename(headerPath.replaceAll('\\', '/')).replace(/[^A-Za-z0-9]/g, '_').toUpperCase()
}

/** Extract the function name from a C signature. */
function funcName(signature: string): string | null {
  const match = /(\w+)\s*\(/.exec(signature)
  return match?.[1] ?? null
}

/** Extract type names defined by type blocks. */
function definedTypeNames(typeBlocks: readonly string[]): Set<string> {
  const names = new Set<string>()
  for (const blk of typeBlocks) {
    for (const match of blk.matchAll(/\}\s*(\w+)\s*;/g)) names.add(match[1] ?? '')
    for (const match of blk.matchAll(/typedef\s+.*\(\s*\*\s*(\w+)\s*\)/g)) names.add(match[1] ?? '')
    for (const match of blk.matchAll(/typedef\s+[\w\s*]+?\b(\w+)\s*;/g)) names.add(match[1] ?? '')
  }
  return names
}

/** Extract referenced `*_t` / `*_E` type names excluding standard C types. */
function referencedTypes(signatures: readonly string[], typeBlocks: readonly string[]): Set<string> {
  const stdTypes = new Set([
    'uint8_t', 'uint16_t', 'uint32_t', 'uint64_t',
    'int8_t', 'int16_t', 'int32_t', 'int64_t',
    'size_t', 'ssize_t', 'wchar_t', 'time_t', 'bool_t',
    'intptr_t', 'uintptr_t', 'ptrdiff_t',
  ])
  const refs = new Set<string>()
  const pat = /\b([a-z]\w*_t|[A-Z]\w*_E)\b/g
  const scan = (input: string): void => {
    for (const match of input.matchAll(pat)) {
      const name = match[1] ?? ''
      if (!stdTypes.has(name)) refs.add(name)
    }
  }
  for (const sig of signatures) scan(sig)
  for (const blk of typeBlocks) scan(blk)
  return refs
}

/** Parse all markdown tables in sw-shared-types.md. */
function parseSharedTypesTables(text: string): Array<{
  heading: string
  colNames: string[]
  rows: Array<Record<string, string>>
}> {
  const results: Array<{ heading: string; colNames: string[]; rows: Array<Record<string, string>> }> = []
  const segments = text.split(/(\n\|[-\s|]+\|\n)/)
  for (let i = 1; i < segments.length; i += 2) {
    const headerLine = (segments[i - 1] ?? '').replace(/\n$/, '')
    const bodyText = segments[i + 1] ?? ''
    const headings = [...headerLine.matchAll(/^#{2,4}\s+(.+)$/gm)]
    const heading = headings.length > 0 ? (headings.at(-1)?.[1] ?? '').trim() : ''
    const lines = headerLine.split('\n')
    let colNames: string[] = []
    for (const line of [...lines].reverse()) {
      if (/^\|[\s\S]+\|$/.test(line.trim())) {
        colNames = line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(cell => cell.trim())
        break
      }
    }
    if (colNames.length === 0) continue
    const rows: Array<Record<string, string>> = []
    for (const raw of bodyText.trim().split('\n')) {
      const line = raw.trim()
      if (!line.startsWith('|') || !line.endsWith('|')) continue
      const vals = line.replace(/^\|/, '').replace(/\|$/, '').split('|').map(cell => cell.trim())
      if (vals.length === colNames.length) {
        const row: Record<string, string> = {}
        colNames.forEach((col, index) => {
          row[col] = vals[index] ?? ''
        })
        rows.push(row)
      }
    }
    if (rows.length > 0) results.push({ heading, colNames, rows })
  }
  return results
}

/** Build the type-name to defined-in-file index from sw-shared-types.md. */
function buildTypeIndex(sharedTypesFile: string | undefined): Record<string, string> {
  if (!sharedTypesFile || !existsSync(sharedTypesFile) || !statSync(sharedTypesFile).isFile()) return {}
  let text: string
  try {
    text = readFileSync(sharedTypesFile, 'utf8')
  } catch (_error) {
    return {}
  }
  const idx: Record<string, string> = {}
  const nameKeywords = ['类型名', '枚举名', '结构体名', 'typedef 名', '回调类型名', '宏名', 'typedef', 'type', 'name', 'macro']
  const posKeywords = ['定义位置', 'defined_in', 'location', 'file']
  for (const { colNames, rows } of parseSharedTypesTables(text)) {
    const nameCol = colNames.find(cn => nameKeywords.some(keyword => cn.toLowerCase().includes(keyword)))
    const posCol = colNames.find(cn => posKeywords.some(keyword => cn.toLowerCase().includes(keyword)))
    if (!nameCol || !posCol) continue
    for (const row of rows) {
      const name = (row[nameCol] ?? '').trim()
      const pos = (row[posCol] ?? '').trim()
      if (name && pos && name !== '<!-- AI_FILL -->') {
        const filePart = pos.split(':')[0]?.trim() ?? ''
        if (filePart && filePart !== '<!-- AI_FILL -->') idx[name] = filePart
      }
    }
  }
  return idx
}

/** Lifecycle function names for a new module. */
function lifecycleFns(moduleName: string): [string, string, string] {
  return [`${moduleName}_init`, `${moduleName}_start`, `${moduleName}_uninit`]
}

/** Generate the frozen interface header. */
function genHeader(
  moduleName: string,
  headerPath: string,
  typeBlocks: readonly string[],
  signatures: readonly string[],
  extraIncludes: readonly string[],
  moduleDecl?: { module_id_macro?: string } | null,
): string {
  const guard = guardName(headerPath)
  const lines = [
    '/**',
    ` * @file ${basename(headerPath.replaceAll('\\', '/'))}`,
    ` * @brief ${moduleName} 对外接口定义（INTERFACE-FREEZE 自动生成骨架）。`,
    ' * @note  本文件由 freeze_interfaces.py 从 SW-IF 冻结生成；',
    ' *        函数声明 + 共享类型为契约骨架，实现见对应 .c（stub 待 MOD 编码填充）。',
    ' */',
    `#ifndef ${guard}`,
    `#define ${guard}`,
    '',
    '#include "base_type.h"',
    '#include "base_module.h"',
  ]
  if (moduleDecl?.module_id_macro) {
    const macro = moduleDecl.module_id_macro
    const kind = macro.startsWith('APP_') ? 'APP' : 'FUNC'
    const idHeader = basename(MODULE_ID_FILES[kind])
    lines.push(`#include "${idHeader}"`)
  }
  for (const inc of extraIncludes) lines.push(`#include "${inc}"`)
  lines.push('')
  for (const blk of typeBlocks) {
    lines.push(blk)
    lines.push('')
  }
  for (const sig of signatures) lines.push(`${sig};`)
  if (moduleDecl) lines.push('', `MODULE_DECLARE(${moduleName});`)
  lines.push('', `#endif /* ${guard} */`, '')
  return lines.join('\n')
}

/** Generate the frozen source file with stubs. */
function genSource(
  moduleName: string,
  headerPath: string,
  apis: readonly ApiSpec[],
  moduleDecl?: { module_id_macro?: string } | null,
): string {
  const headerBase = basename(headerPath.replaceAll('\\', '/'))
  const stem = headerBase.includes('.') ? headerBase.slice(0, headerBase.lastIndexOf('.')) : headerBase
  const lines = [
    '/**',
    ` * @file ${stem.replaceAll('_if', '')}.c`,
    ` * @brief ${moduleName} 实现（INTERFACE-FREEZE stub 骨架）。`,
    ` * @note  本文件由 freeze_interfaces.py 冻结生成，所有函数体为 ${STUB_MARK}；`,
    ' *        MOD coding-worker 编码时整体替换 stub 函数体为真实实现。',
    ' */',
    `#include "${headerBase}"`,
    '#include "debug.h"',
    '',
  ]
  const apiFns = new Set(apis.map(api => funcName(api.signature)))
  if (moduleDecl) {
    const [initFn, startFn, uninitFn] = lifecycleFns(moduleName)
    for (const fn of [initFn, startFn, uninitFn]) {
      if (apiFns.has(fn)) continue
      const isUninit = fn === uninitFn
      lines.push(`${isUninit ? 'VOID' : 'INT32S'} ${fn}(VOID)`, '{')
      lines.push(`    /* ${STUB_MARK}: ${fn} 待 MOD 编码实现（生命周期入口）*/`)
      lines.push('    LOG_INFO("[STUB] %s", __func__);')
      if (!isUninit) lines.push('    return RTN_OK;')
      lines.push('}', '')
    }
  }
  for (const api of apis) {
    const fn = funcName(api.signature)
    lines.push(api.signature, '{')
    lines.push(`    /* ${STUB_MARK}: ${fn} 待 MOD 编码实现 */`)
    lines.push('    LOG_ERROR("[STUB] %s not implemented", __func__);')
    if (!api.is_void) lines.push(`    return ${api.fail_ret ?? '-1'};`)
    lines.push('}', '')
  }
  if (moduleDecl) {
    const [initFn, startFn, uninitFn] = lifecycleFns(moduleName)
    const macro = moduleDecl.module_id_macro ?? '0'
    lines.push(
      `MODULE_CREATE(${moduleName}, ${macro}, 0x010000, ${initFn}, ${startFn}, ${uninitFn});`,
      '',
    )
  }
  return lines.join('\n')
}

/** Strip comments and string literals from lines while preserving line indexes. */
function codeLines(lines: readonly string[]): string[] {
  const out: string[] = []
  let inBlock = false
  for (const ln of lines) {
    let buf = ''
    let i = 0
    const n = ln.length
    while (i < n) {
      if (inBlock) {
        const j = ln.indexOf('*/', i)
        if (j < 0) break
        inBlock = false
        i = j + 2
        continue
      }
      const ch = ln[i] ?? ''
      if (ch === '/' && ln.startsWith('/*', i)) {
        inBlock = true
        i += 2
        continue
      }
      if (ch === '/' && ln.startsWith('//', i)) break
      if (ch === '"' || ch === "'") {
        const quote = ch
        buf += ch
        i += 1
        while (i < n) {
          if (ln[i] === '\\') {
            buf += ln.slice(i, i + 2)
            i += 2
            continue
          }
          buf += ln[i] ?? ''
          i += 1
          if (buf.endsWith(quote)) break
        }
        continue
      }
      buf += ch
      i += 1
    }
    out.push(buf)
  }
  return out
}

/** Compute brace and preprocessor depths before each line. */
function depths(code: readonly string[]): { depthAt: number[]; ppAt: number[] } {
  let depth = 0
  let pp = 0
  const depthAt: number[] = []
  const ppAt: number[] = []
  for (const ln of code) {
    depthAt.push(depth)
    ppAt.push(pp)
    const s = ln.trimStart()
    if (s.startsWith('#')) {
      const kwParts = s.slice(1).trimStart().split(/\s+/)
      const kw = kwParts[0] ?? ''
      if (kw === 'if' || kw === 'ifdef' || kw === 'ifndef') pp += 1
      else if (kw === 'endif') pp = Math.max(0, pp - 1)
      continue
    }
    depth += (ln.match(/\{/g)?.length ?? 0) - (ln.match(/\}/g)?.length ?? 0)
  }
  return { depthAt, ppAt }
}

/** Locate the assembly function body by function name. */
function assemblyFuncRange(text: string, funcNameText: string): {
  start: number | null
  close: number | null
  lines: string[]
} {
  const lines = text.split(/\r\n|[\n\r]/)
  const code = codeLines(lines)
  let start: number | null = null
  for (let i = 0; i < code.length; i += 1) {
    const ln = code[i] ?? ''
    if (!ln.includes(funcNameText) || !ln.includes('(')) continue
    const s = ln.trim()
    if (s.startsWith('#') || s.endsWith(';') || s.endsWith(',')) continue
    start = i
    break
  }
  if (start === null) return { start: null, close: null, lines }
  let depth = 0
  let started = false
  for (let j = start; j < code.length; j += 1) {
    const ln = code[j] ?? ''
    depth += (ln.match(/\{/g)?.length ?? 0) - (ln.match(/\}/g)?.length ?? 0)
    if (ln.includes('{')) started = true
    if (started && depth === 0) return { start, close: j, lines }
  }
  return { start, close: null, lines }
}

/** Locate the assembly function body containing a register macro call. */
function assemblyFuncRangeByMacro(text: string, regMacro: string): {
  start: number | null
  close: number | null
  lines: string[]
} {
  const lines = text.split(/\r\n|[\n\r]/)
  const code = codeLines(lines)
  const pat = new RegExp(`\\b${regMacro.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\(\\s*[A-Za-z_]\\w*\\s*\\)`)
  const regLines: number[] = []
  code.forEach((ln, index) => {
    if (pat.test(ln)) regLines.push(index)
  })
  if (regLines.length === 0) return { start: null, close: null, lines }
  const firstReg = regLines[0] ?? 0
  let depth = 0
  const depthAt: number[] = []
  for (const ln of code) {
    depthAt.push(depth)
    depth += (ln.match(/\{/g)?.length ?? 0) - (ln.match(/\}/g)?.length ?? 0)
  }
  let start = firstReg
  for (let j = firstReg; j >= 0; j -= 1) {
    if (depthAt[j] === 0 && (code[j] ?? '').includes('(') && !(code[j] ?? '').trim().startsWith('#')) {
      start = j
      break
    }
  }
  let close: number | null = null
  for (let k = Math.max(start, firstReg); k < code.length; k += 1) {
    const line = code[k] ?? ''
    const after = (depthAt[k] ?? 0) + (line.match(/\{/g)?.length ?? 0) - (line.match(/\}/g)?.length ?? 0)
    if (after === 0) {
      close = k
      break
    }
  }
  if (close === null) return { start: null, close: null, lines }
  return { start, close, lines }
}

/** Choose the insertion line for a new register call inside the assembly function. */
function regInsertIndex(
  lines: readonly string[],
  start: number,
  close: number,
  regMacro: string,
): number {
  const code = codeLines(lines)
  const { depthAt, ppAt } = depths(code)
  const bodyDepth = start < depthAt.length ? (depthAt[start] ?? 0) + 1 : 1
  const bodyPp = start < ppAt.length ? ppAt[start] ?? 0 : 0
  const atBody = (index: number): boolean => depthAt[index] === bodyDepth && ppAt[index] === bodyPp
  const regPat = new RegExp(`\\b${regMacro.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\(`)
  let lastReg: number | null = null
  for (let i = start; i < close; i += 1) {
    if (atBody(i) && regPat.test(code[i] ?? '')) lastReg = i
  }
  let lastRet: number | null = null
  for (let i = start; i < close; i += 1) {
    if (atBody(i) && /^\s*return\b/.test(code[i] ?? '')) lastRet = i
  }
  if (lastReg !== null) {
    const ins = lastReg + 1
    if (lastRet !== null && ins > lastRet) return lastRet
    return ins
  }
  return lastRet ?? close
}

/** Write text while preserving the target file's majority line ending. */
function writePreservingEol(path: string, text: string): void {
  let data: Buffer
  try {
    data = readFileSync(path)
  } catch (_error) {
    data = Buffer.alloc(0)
  }
  const crlf = (data.toString('latin1').match(/\r\n/g) ?? []).length
  const lf = data.length > 0 ? (data.toString('latin1').match(/\n/g) ?? []).length - crlf : 0
  let output = text
  if (crlf > lf) output = text.replaceAll('\r\n', '\n').replaceAll('\n', '\r\n')
  atomicWriteText(path, output)
}

/** Append lines before the last #endif directive. */
function appendBeforeEndif(text: string, newLines: readonly string[]): string {
  const lines = text.split(/\r\n|[\n\r]/)
  let idx: number | null = null
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if ((lines[i] ?? '').trimStart().startsWith('#endif')) {
      idx = i
      break
    }
  }
  const block = ['', ...newLines]
  if (idx === null) return `${text.replace(/\n+$/, '')}\n${newLines.join('\n')}\n`
  lines.splice(idx, 0, ...block)
  return lines.join('\n') + (text.endsWith('\n') ? '\n' : '')
}

/** Grep existing module-id macro names. */
function grepExistingMacros(sourceRoot: string): Set<string> {
  const existing = new Set<string>()
  for (const rel of Object.values(MODULE_ID_FILES)) {
    const file = join(sourceRoot, rel)
    if (!existsSync(file) || !statSync(file).isFile()) continue
    for (const line of readFileSync(file, 'utf8').split(/\r\n|[\n\r]/)) {
      const match = /^\s*#define\s+((?:APP|FUNC)_MODULE_ID_\w+)/.exec(line)
      if (match?.[1]) existing.add(match[1])
    }
  }
  return existing
}

/** Parse used offsets from a module-id header. */
function existingOffsets(sourceRoot: string, kind: 'APP' | 'FUNC'): Set<number> {
  const used = new Set<number>()
  const file = join(sourceRoot, MODULE_ID_FILES[kind])
  if (!existsSync(file) || !statSync(file).isFile()) return used
  const text = readFileSync(file, 'utf8')
  if (kind === 'APP') {
    for (const match of text.matchAll(/APP_MODULE_ID_BASE\s*\+\s*(\d+)/g)) {
      used.add(Number.parseInt(match[1] ?? '0', 10))
    }
  } else {
    for (const match of text.matchAll(/#define\s+FUNC_MODULE_ID_\w+\s+(0x[0-9A-Fa-f]+|\d+)/g)) {
      used.add(Number.parseInt(match[1] ?? '0', 0))
    }
  }
  return used
}

/** Compute the next append offset, skipping reserved slots. */
function nextOffset(used: Set<number>, kind: 'APP' | 'FUNC'): number {
  const reserved = OFFSET_RESERVED[kind]
  const pool = [...used].filter(value => !reserved.has(value))
  const base = pool.length > 0 ? Math.max(...pool) : 0
  let next = base + 1
  while (used.has(next) || reserved.has(next)) next += 1
  return next
}

/** Render an offset literal for the target layer. */
function offsetLiteral(kind: 'APP' | 'FUNC', offset: number): string {
  if (kind === 'APP') return `APP_MODULE_ID_BASE + ${offset}`
  return `0x${offset.toString(16).toUpperCase().padStart(2, '0')}`
}

/** Map a layer name to its module-id header kind. */
function layerKind(layer: string): 'APP' | 'FUNC' {
  return layer === 'APP' ? 'APP' : 'FUNC'
}

/** Append one module-id macro to its layer header. */
function appendModuleIdMacro(
  sourceRoot: string,
  kind: 'APP' | 'FUNC',
  macroName: string,
  moduleName: string,
  dryRun: boolean,
  allocState: AllocState,
): { status: string; literal: string | null } {
  const existing = grepExistingMacros(sourceRoot)
  if (existing.has(macroName) || allocState.appended_macros.has(macroName)) {
    return { status: 'exists', literal: null }
  }
  const used = new Set<number>([...existingOffsets(sourceRoot, kind), ...allocState[kind]])
  const offset = nextOffset(used, kind)
  const literal = offsetLiteral(kind, offset)
  const file = join(sourceRoot, MODULE_ID_FILES[kind])
  if (!existsSync(file) || !statSync(file).isFile()) return { status: 'error_no_file', literal: null }
  const line = `#define ${macroName} (${literal})           /**< ${moduleName}模块 */`
  if (!dryRun) {
    const text = readFileSync(file, 'utf8')
    writePreservingEol(file, appendBeforeEndif(text, [line]))
  }
  allocState[kind].add(offset)
  allocState.appended_macros.add(macroName)
  return { status: 'appended', literal }
}

/** Grep module registration order from an assembly file. */
function grepAssemblyOrder(sourceRoot: string, relFile: string, macro: string): string[] {
  const file = join(sourceRoot, relFile)
  if (!existsSync(file) || !statSync(file).isFile()) return []
  const pat = new RegExp(`\\b${macro.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\(\\s*(\\w+)\\s*\\)`)
  const order: string[] = []
  for (const line of codeLines(readFileSync(file, 'utf8').split(/\r\n|[\n\r]/))) {
    const match = pat.exec(line)
    if (match?.[1]) order.push(match[1])
  }
  return order
}

/** Read baseline header function names, or null when the header is missing. */
function baselineSymbols(sourceRoot: string, headerPath: string): Set<string> | null {
  const file = join(sourceRoot, headerPath)
  if (!existsSync(file) || !statSync(file).isFile()) return null
  const funcs = new Set<string>()
  for (const match of readFileSync(file, 'utf8').matchAll(/\b(\w+)\s*\([^;{]*\)\s*;/g)) {
    funcs.add(match[1] ?? '')
  }
  return funcs
}

/** Find a baseline near-name for a SW-IF function (always checks the 3-char prefix heuristic). */
function driftCandidate(swifName: string, baselineFuncs: Set<string>): string | null {
  if (baselineFuncs.has(swifName)) return swifName
  const alt = swifName.slice(3)
  if (baselineFuncs.has(alt)) return alt
  return null
}

/** Ensure a header include exists after the last include line. */
function ensureInclude(lines: string[], includePath: string): boolean {
  const incLine = `#include "${includePath}"`
  const targetBase = basename(includePath.replaceAll('\\', '/'))
  for (const ln of lines) {
    const match = /^\s*#include\s+["<]([^">]+)[">]/.exec(ln)
    if (match && basename((match[1] ?? '').replaceAll('\\', '/')) === targetBase) return false
  }
  let lastInc: number | null = null
  for (let index = 0; index < lines.length; index += 1) {
    if (/^\s*#include\s+["<]/.test(lines[index] ?? '')) lastInc = index
  }
  if (lastInc === null) return false
  lines.splice(lastInc + 1, 0, incLine)
  return true
}

/** Register a module into its assembly function, adding the header include. */
function registerAssembly(
  sourceRoot: string,
  relFile: string,
  funcNameText: string,
  regMacro: string,
  moduleName: string,
  predecessors: readonly string[],
  dryRun: boolean,
  headerName?: string,
): JsonMap {
  const file = join(sourceRoot, relFile)
  const warnings: string[] = []
  if (!existsSync(file) || !statSync(file).isFile()) {
    return { status: 'error_no_file', warnings }
  }
  const text = readFileSync(file, 'utf8')
  const order = grepAssemblyOrder(sourceRoot, relFile, regMacro)
  const already = order.includes(moduleName)
  const missingPred = predecessors.filter(pred => !order.includes(pred))
  if (missingPred.length > 0 && !already) {
    warnings.push(`${moduleName} 装配前置未全部就位（append 末尾仍执行）：${pyRepr(missingPred)}`)
  }
  const lines = text.split(/\r\n|[\n\r]/)
  let incChanged = false
  if (headerName) incChanged = ensureInclude(lines, headerName)
  if (already) {
    if (incChanged && !dryRun) {
      writePreservingEol(file, lines.join('\n') + (text.endsWith('\n') ? '\n' : ''))
    }
    return { status: 'exists', warnings, include_added: incChanged }
  }
  const bodyText = lines.join('\n')
  let range = assemblyFuncRange(bodyText, funcNameText)
  if (range.close === null) {
    range = assemblyFuncRangeByMacro(bodyText, regMacro)
    if (range.close !== null) {
      warnings.push(`装配函数名 ${funcNameText} 未在 ${relFile} 找到，已回退按 ${regMacro} 调用`
        + '定位实际函数体（代码装配函数可能已重命名，属 SW-ARCH↔代码漂移，建议上游同步函数名）')
    }
  }
  if (range.close === null || range.start === null) {
    return {
      status: 'error_no_func',
      warnings: [...warnings, `装配函数 ${funcNameText} 未在 ${relFile} 找到`],
    }
  }
  const regLine = `    ${regMacro}(${moduleName});`
  const lines2 = [...range.lines]
  const insertAt = regInsertIndex(lines2, range.start, range.close, regMacro)
  lines2.splice(insertAt, 0, regLine)
  if (!dryRun) {
    writePreservingEol(file, lines2.join('\n') + (text.endsWith('\n') ? '\n' : ''))
  }
  return { status: 'registered', warnings, include_added: incChanged }
}

/** Integrate a new module's module-id macro and assembly registration. */
function integrateNewModule(
  result: JsonMap,
  env: FreezeEnv,
  moduleName: string,
  headerPath: string,
  assemblyHint: AssemblyHint | undefined,
  dryRun: boolean,
): void {
  const ah = assemblyHint ?? {}
  const macro = ah.module_id_macro
  const layer = ah.layer
  let regMacro = ah.reg_macro
  const preds = ah.predecessors_required ?? []
  const integ: JsonMap = { module_id_macro: null, assembly: null }
  const warnings = Array.isArray(result.warnings) ? result.warnings as string[] : []

  if (!macro || !layer) {
    warnings.push(`${moduleName} assembly_hint 缺 module_id_macro/layer，跳过全局集成`)
    result.warnings = warnings
    result.integration = integ
    return
  }

  const kind = layerKind(layer)
  const allocated = appendModuleIdMacro(
    env.sourceRootAbs, kind, macro, moduleName, dryRun, env.allocState,
  )
  integ.module_id_macro = {
    macro,
    kind,
    status: allocated.status,
    literal: allocated.literal,
  }

  let relFile: string
  let funcNameText: string
  if (kind === 'APP') {
    relFile = 'app/app_main.c'
    funcNameText = 'load_app_modules'
    regMacro = regMacro || 'MODULE_REGISTER'
  } else {
    relFile = 'common/fw/fw_main.c'
    funcNameText = 'load_func_modules'
    regMacro = regMacro || 'MODULE_FUNC_REGISTER'
  }
  const hpParts = headerPath.replaceAll('\\', '/').split('/').filter(Boolean)
  const includeRel = hpParts.length > 1
    ? hpParts.slice(1).join('/')
    : basename(headerPath.replaceAll('\\', '/'))
  const asm = registerAssembly(
    env.sourceRootAbs, relFile, funcNameText, regMacro,
    moduleName, preds, dryRun, includeRel,
  )
  integ.assembly = { file: relFile, reg_macro: regMacro, ...asm }
  if (Array.isArray(asm.warnings)) warnings.push(...(asm.warnings as string[]))
  result.warnings = warnings
  result.integration = integ
}

/** Display a source-relative path matching Python's relative/absolute behavior. */
function sourceDisplay(env: FreezeEnv, relPath: string): string {
  if (isAbsolute(env.sourceRootRaw)) {
    return join(env.sourceRootRaw, relPath).replaceAll('\\', '/')
  }
  return relative(env.cwd, join(env.sourceRootAbs, relPath)).replaceAll('\\', '/')
}

/** Freeze one module from a SW-IF file.
 * @param swifFile - parameter.
 * @param env - parameter.
 * @param moduleAction - parameter.
 * @param dryRun - parameter.
 * @param typeIndex - parameter.
 * @param assemblyHint - parameter.
 * @param integrate - parameter.
 * @param force - parameter.
 * @returns JsonMap.
 */
export function freezeModule(
  swifFile: string,
  env: FreezeEnv,
  moduleAction: string,
  dryRun: boolean,
  typeIndex: Record<string, string>,
  assemblyHint?: AssemblyHint,
  integrate = true,
  force = false,
): JsonMap {
  const text = readFileSync(swifFile, 'utf8')
  const meta = readMeta(text)
  const moduleName = meta.name
  const headerPath = meta.header
  if (!moduleName) {
    return {
      status: 'error',
      reason: '无法从 SW-IF 提取 module_name。请确认 **模块名称[：:]** 行或 §1 模块标识表格存在。',
      file: swifFile,
    }
  }
  if (!headerPath) {
    return {
      module: moduleName,
      action: moduleAction,
      status: 'evolve_noop',
      reason: 'no_public_api_header',
      note: 'IF-MOD 声明「无 _if.h，模块框架注册」（public_api_delta=none）；无对外 public API 头，freeze 无 stub 可生成，交 MOD worker',
      file: swifFile,
    }
  }
  if (headerPathHasRedundantPrefix(headerPath, env.sourceRootRaw)) {
    return {
      status: 'error',
      reason: `header_path 含 source_root 冗余前缀：${headerPath} `
        + `(source_root=${env.sourceRootRaw})。应声明相对 source_root 的路径 `
        + '(如 features/<module>/<module>_if.h)，请修正 SW-IF if-mod §1 头文件声明。',
      module: moduleName,
      file: swifFile,
    }
  }

  const typeBlocks = extractTypeBlocks(text)
  const apis = parseApis(text)
  if (apis.length === 0) {
    return { status: 'skipped', reason: 'no API prototypes parsed', module: moduleName, file: swifFile }
  }
  const signatures = apis.map(api => api.signature)
  const funcNames = signatures.map(funcName)

  const headerAbs = join(env.sourceRootAbs, headerPath)
  const headerDir = dirname(headerAbs)
  const headerBase = basename(headerPath.replaceAll('\\', '/'))
  const headerStem = headerBase.includes('.')
    ? headerBase.slice(0, headerBase.lastIndexOf('.'))
    : headerBase
  const sourceBase = headerStem.replaceAll('_if', '') + '.c'
  const sourceAbs = join(headerDir, sourceBase)
  const sourceRel = headerPath.replaceAll('\\', '/').split('/').slice(0, -1).concat(sourceBase).join('/')

  const result: JsonMap = {
    module: moduleName,
    action: moduleAction,
    header: sourceDisplay(env, headerPath),
    source: sourceDisplay(env, sourceRel),
    api_count: apis.length,
    warnings: [],
  }
  const warnings = result.warnings as string[]

  const definedHere = definedTypeNames(typeBlocks)
  const referenced = referencedTypes(signatures, typeBlocks)
  const external = [...referenced].filter(type => !definedHere.has(type)).sort()
  const extraIncludes: string[] = []
  const unresolvedTypes: string[] = []
  for (const type of external) {
    const definedIn = typeIndex[type]
    if (definedIn && definedIn !== headerPath) {
      const inc = basename(definedIn)
      if (!extraIncludes.includes(inc)) extraIncludes.push(inc)
    } else if (!definedIn) {
      unresolvedTypes.push(type)
    }
  }
  if (unresolvedTypes.length > 0) {
    warnings.push('引用类型未在 sw-shared-types 找到 defined_in，无法自动 include：'
      + `${pyRepr(unresolvedTypes)}（SW-IF/ST 缺口，交 MOD worker 处理）`)
  }
  result.extra_includes = extraIncludes
  result.unresolved_types = unresolvedTypes

  if (moduleAction === 'new') {
    if (!force && existsSync(sourceAbs) && statSync(sourceAbs).isFile()) {
      result.status = 'skipped_coded'
      result.reason = `${sourceDisplay(env, sourceRel)} 已存在（worker 已编码介入），freeze 跳过防覆盖；`
        + '如需重生成 stub，删除该 .c 或用 --force。'
      return result
    }
    const ah = assemblyHint ?? {}
    const decl = integrate && ah.module_id_macro ? { module_id_macro: ah.module_id_macro } : null
    const headerTxt = genHeader(moduleName, headerPath, typeBlocks, signatures, extraIncludes, decl)
    const sourceTxt = genSource(moduleName, headerPath, apis, decl)
    result.status = 'generated_full'
    result.type_block_count = typeBlocks.length
    if (!dryRun) {
      mkdirSync(headerDir, { recursive: true })
      let hWritten = false
      try {
        writePreservingEol(headerAbs, headerTxt)
        hWritten = true
        atomicWriteText(sourceAbs, sourceTxt)
        if (decl) {
          const moduleHBase = headerStem.replaceAll('_if', '') + '.h'
          const moduleHPath = join(headerDir, moduleHBase)
          if (!existsSync(moduleHPath)) {
            const modGuard = guardName(moduleHPath)
            const moduleHTxt = '/**\n'
              + ` * @file ${basename(moduleHPath)}\n`
              + ` * @brief ${moduleName} 模块对象声明（INTERFACE-FREEZE 自动生成）。\n`
              + ' * @note  本文件由 freeze_interfaces.py 配套 _if.h 自动创建，\n'
              + ' *        用于兼容既有项目"<module>.h 装 MODULE_DECLARE"的范式。\n'
              + ' *        既有 bms/tsp/its 等模块的 .h 不受影响（已存在则跳过）。\n'
              + ' */\n'
              + `#ifndef ${modGuard}\n`
              + `#define ${modGuard}\n`
              + '\n'
              + '#include "base_module.h"\n'
              + '\n'
              + `MODULE_DECLARE(${moduleName});\n`
              + '\n'
              + `#endif /* ${modGuard} */\n`
            atomicWriteText(moduleHPath, moduleHTxt)
            result.module_h_created = sourceDisplay(env, headerPath.replaceAll('\\', '/').split('/').slice(0, -1).concat(moduleHBase).join('/'))
          }
        }
      } catch (error) {
        if (hWritten && existsSync(headerAbs)) {
          try {
            unlinkSync(headerAbs)
          } catch (_cleanupError) {
            // Rollback failure leaves the original write error to report.
          }
        }
        const message = error instanceof Error ? error.message : String(error)
        const reason = `paired write failed (${message}), rolled back .h; retry freeze or check disk/permissions.`
        result.status = 'write_failed'
        result.reason = reason
        warnings.push(reason)
        return result
      }
    }
    if (integrate) {
      integrateNewModule(result, env, moduleName, headerPath, ah, dryRun)
    }
  } else {
    const baselineFuncs = baselineSymbols(env.sourceRootAbs, headerPath)
    if (baselineFuncs === null) {
      warnings.push(`baseline header ${headerPath} 不存在；evolve 模块跳过全量生成，`
        + '交由 MOD worker 处理（避免误建）')
      result.status = 'skipped_evolve_no_baseline'
    } else {
      const missing = apis.filter((_api, index) => {
        const fn = funcNames[index]
        return fn === null || fn === undefined || !baselineFuncs.has(fn)
      })
      const present = funcNames.filter(
        (fn): fn is string => typeof fn === 'string' && baselineFuncs.has(fn),
      )
      result.status = missing.length === 0 ? 'evolve_noop' : 'evolve_append'
      result.baseline_present = present.length
      result.missing_count = missing.length
      const suspectedDrift: Record<string, string> = {}
      const genuinelyNew: string[] = []
      for (const api of missing) {
        const fn = funcName(api.signature) ?? ''
        const cand = driftCandidate(fn, baselineFuncs)
        if (cand) suspectedDrift[fn] = cand
        else genuinelyNew.push(fn)
      }
      result.missing_funcs = genuinelyNew
      result.suspected_drift = suspectedDrift
      if (Object.keys(suspectedDrift).length > 0) {
        warnings.push('疑似命名 drift（SW-IF 名 vs baseline 名不一致，非真缺失）：'
          + `${pyRepr(suspectedDrift)}。freeze 不改 baseline，建议走 upstream-feedback `
          + '对齐 SW-IF/ST 与 baseline 命名')
      }
      if (genuinelyNew.length > 0) {
        warnings.push(`evolve 真新增对外声明（baseline 无同名/近名）：${pyRepr(genuinelyNew)}，`
          + '交 MOD coding-worker 在自身 plan 内补，freeze 不改 baseline 头')
      }
    }
  }
  return result
}

/** Resolve skeleton file paths from the coding-plan frontmatter. */
function skeletonPathsFromPlan(
  planDir: string,
  moduleId: string,
  moduleName: string,
): { header: string; source: string; module_h: string | null; used_fallback: boolean } {
  const num = (moduleId || '').replace(/\D/g, '')
  let usedFallback = false
  const planPath = join(planDir, `coding-plan-mod-${num.toLowerCase()}.md`)
  let srcs: string[] = []
  if (existsSync(planPath) && statSync(planPath).isFile()) {
    const text = readFileSync(planPath, 'utf8')
    if (text.startsWith('---')) {
      const first = text.indexOf('---')
      const second = text.indexOf('---', first + 3)
      if (second >= 0) {
        const block = text.slice(first + 3, second)
        try {
          const fm = parseYamlSubset(block)
          if (isRecord(fm) && Array.isArray(fm.source_files)) {
            srcs = fm.source_files
              .filter((item): item is string => typeof item === 'string' && item.length > 0)
              .map(item => item.trim().replace(/^["']+|["']+$/g, ''))
          }
        } catch (_error) {
          // Malformed plan frontmatter leaves source_files empty.
          void _error
        }
      }
    }
  }
  const pick = (pred: (value: string) => boolean, prefer?: string): string | null => {
    if (prefer) {
      for (const item of srcs) {
        if (item === prefer || item.endsWith(prefer)) return item
      }
    }
    for (const item of srcs) {
      if (pred(item)) return item
    }
    return null
  }
  let header = pick(value => value.endsWith('_if.h'))
  let source = pick(value => value.endsWith('.c'), `${moduleName}.c`)
  const moduleH = pick(
    value => value.endsWith('.h') && !value.endsWith('_if.h'),
    `${moduleName}.h`,
  )
  if (!header) {
    header = `features/${moduleName}/${moduleName}_if.h`
    source = source ?? `features/${moduleName}/${moduleName}.c`
    usedFallback = true
  }
  if (!source) {
    const slash = header.lastIndexOf('/')
    const headDir = slash >= 0 ? header.slice(0, slash) : ''
    const headFile = slash >= 0 ? header.slice(slash + 1) : header
    source = `${headDir}/${headFile.replace('_if.h', '.c')}`.replace(/^\/+/, '')
    usedFallback = true
  }
  return { header, source, module_h: moduleH, used_fallback: usedFallback }
}

/** Bootstrap a minimal skeleton for a new module without an IF-MOD document.
 * @param m - parameter.
 * @param env - parameter.
 * @param planDir - parameter.
 * @param dryRun - parameter.
 * @param integrate - parameter.
 * @param force - parameter.
 * @returns JsonMap.
 */
export function freezeSkeletonModule(
  m: FreezeModuleSpec,
  env: FreezeEnv,
  planDir: string,
  dryRun: boolean,
  integrate = true,
  force = false,
): JsonMap {
  const moduleName = m.module_name_hint
  const moduleId = m.module_id ?? ''
  const result: JsonMap = {
    module: moduleName ?? moduleId,
    module_id: moduleId,
    action: 'new',
    warnings: [],
  }
  const warnings = result.warnings as string[]
  if (!moduleName) {
    result.status = 'error'
    result.reason = 'new 模块骨架自举缺少 module_name_hint（assembly_hint/plan 未提供），无法推导模块名与脚手架符号'
    return result
  }
  const paths = skeletonPathsFromPlan(planDir, moduleId, moduleName)
  if (paths.used_fallback) {
    const planNum = moduleId.replace(/\D/g, '')
    warnings.push(`未从 coding-plan-mod-${planNum}.md 解析到 source_files，`
      + `回退约定路径 ${paths.header}（建议核对 plan frontmatter）`)
  }
  const headerPath = paths.header
  const headerAbs = join(env.sourceRootAbs, headerPath)
  const sourceAbs = join(env.sourceRootAbs, paths.source)
  const ah = m.assembly_hint ?? {}
  const decl = integrate && ah.module_id_macro ? { module_id_macro: ah.module_id_macro } : null

  if (!force && existsSync(sourceAbs) && statSync(sourceAbs).isFile()) {
    result.status = 'skipped_coded'
    result.header = sourceDisplay(env, headerPath)
    result.source = sourceDisplay(env, paths.source)
    result.reason = `${sourceDisplay(env, paths.source)} 已存在（worker 已编码介入），freeze 跳过防覆盖`
    return result
  }

  const headerTxt = genHeader(moduleName, headerPath, [], [], [], decl)
  const sourceTxt = genSource(moduleName, headerPath, [], decl)
  result.header = sourceDisplay(env, headerPath)
  result.source = sourceDisplay(env, paths.source)
  result.api_count = 0
  result.type_block_count = 0
  result.extra_includes = []
  result.unresolved_types = []

  if (!dryRun) {
    mkdirSync(dirname(headerAbs), { recursive: true })
    let hWritten = false
    let cWritten = false
    try {
      writePreservingEol(headerAbs, headerTxt)
      hWritten = true
      atomicWriteText(sourceAbs, sourceTxt)
      cWritten = true
      const moduleHRel = paths.module_h
      if (decl && moduleHRel) {
        const moduleHPath = join(env.sourceRootAbs, moduleHRel)
        if (!existsSync(moduleHPath)) {
          const modGuard = guardName(moduleHPath)
          const moduleHTxt = '/**\n'
            + ` * @file ${basename(moduleHPath)}\n`
            + ` * @brief ${moduleName} 模块对象声明（INTERFACE-FREEZE 自动生成）。\n`
            + ' */\n'
            + `#ifndef ${modGuard}\n#define ${modGuard}\n\n`
            + '#include "base_module.h"\n\n'
            + `MODULE_DECLARE(${moduleName});\n\n`
            + `#endif /* ${modGuard} */\n`
          atomicWriteText(moduleHPath, moduleHTxt)
          result.module_h_created = sourceDisplay(env, moduleHRel)
        }
      }
    } catch (error) {
      if (hWritten && existsSync(headerAbs)) {
        try {
          unlinkSync(headerAbs)
        } catch (_cleanupError) {
          // Rollback failure leaves the original write error to report.
        }
      }
      if (cWritten && !force && existsSync(sourceAbs)) {
        try {
          unlinkSync(sourceAbs)
        } catch (_cleanupError) {
          // Rollback failure leaves the original write error to report.
        }
      }
      const message = error instanceof Error ? error.message : String(error)
      const reason = `paired write failed (${message}), rolled back .h/.c`
      result.status = 'write_failed'
      result.reason = reason
      warnings.push(reason)
      return result
    }
  }
  result.status = 'generated_skeleton'
  if (integrate) integrateNewModule(result, env, moduleName, headerPath, ah, dryRun)
  return result
}

/** Find a type definition fragment across SW-IF files. */
function findTypeDefInSwif(
  swifDir: string,
  typeName: string,
): { kind: 'alias'; fragment: string; base: string } | { kind: 'struct'; fragment: string } | null {
  if (!existsSync(swifDir) || !statSync(swifDir).isDirectory()) return null
  const aliasRe = new RegExp(`typedef\\s+([A-Za-z_]\\w*)\\s+${typeName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*;`)
  const seen = new Map<string, string>()
  for (const pattern of ['sw-if-*-if-mod*.md', 'SW-IF-*-IF-MOD*.md']) {
    const regex = new RegExp('^' + pattern
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replaceAll('*', '.*') + '$', 'i')
    for (const entry of readdirSync(swifDir)) {
      if (regex.test(entry)) seen.set(entry.toLowerCase(), join(swifDir, entry))
    }
  }
  for (const swif of [...seen.values()].sort()) {
    const text = readFileSync(swif, 'utf8')
    for (const body of iterCFences(text)) {
      const aliasMatch = aliasRe.exec(body)
      if (aliasMatch) {
        return { kind: 'alias', fragment: aliasMatch[0], base: aliasMatch[1] ?? '' }
      }
      for (const frag of extractTypedefFragments(body)) {
        if (new RegExp(`\\}\\s*${typeName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*;`).test(frag)) {
          return { kind: 'struct', fragment: frag }
        }
      }
    }
  }
  return null
}

/** Whether target header text already defines a type name. */
function baselineHasType(targetText: string, typeName: string): boolean {
  const escaped = typeName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  if (new RegExp(`typedef\\b[^;{]*\\b${escaped}\\s*;`).test(targetText)) return true
  return new RegExp(`\\}\\s*${escaped}\\s*;`).test(targetText)
}

/** Materialize evolve shared types declared in sw-shared-types but missing from baseline headers.
 * @param env - parameter.
 * @param sharedTypesFile - parameter.
 * @param dryRun - parameter.
 * @returns JsonMap.
 */
export function materializeEvolveTypes(
  env: FreezeEnv,
  sharedTypesFile: string | undefined,
  dryRun: boolean,
): JsonMap {
  const out: JsonMap = {
    materialized: [],
    skipped_exists: [],
    skipped_new_owner: [],
    warnings: [],
  }
  const materialized = out.materialized as JsonMap[]
  const skippedExists = out.skipped_exists as string[]
  const skippedNewOwner = out.skipped_new_owner as JsonMap[]
  const warnings = out.warnings as string[]
  if (!sharedTypesFile || !existsSync(sharedTypesFile) || !statSync(sharedTypesFile).isFile()) {
    return out
  }

  const typeEntries = buildTypeIndex(sharedTypesFile)
  let types: Array<[string, string]>
  if (Object.keys(typeEntries).length > 0) {
    types = Object.entries(typeEntries)
  } else {
    let text: string
    try {
      text = readFileSync(sharedTypesFile, 'utf8')
    } catch (error) {
      warnings.push(`sw-shared-types 读取失败，跳过类型冻结：${error instanceof Error ? error.message : String(error)}`)
      return out
    }
    types = []
    const nameKeywords = ['类型名', '枚举名', '结构体名', 'typedef 名', '回调类型名', '宏名', 'typedef', 'type', 'name', 'macro']
    const posKeywords = ['定义位置', 'defined_in', 'location', 'file']
    for (const { heading, colNames, rows } of parseSharedTypesTables(text)) {
      const headingLower = heading.toLowerCase()
      if (headingLower.includes('变更历史') || headingLower.includes('change history')) continue
      const nameCol = colNames.find(cn => nameKeywords.some(keyword => cn.toLowerCase().includes(keyword)))
      const posCol = colNames.find(cn => posKeywords.some(keyword => cn.toLowerCase().includes(keyword)))
      if (!nameCol || !posCol) continue
      for (const row of rows) {
        const name = (row[nameCol] ?? '').trim()
        const di = (row[posCol] ?? '').trim()
        if (name && di && !name.startsWith('<!--') && !di.startsWith('<!--')) {
          const filePart = di.split(':')[0]?.trim() ?? ''
          if (filePart) types.push([name, filePart])
        }
      }
    }
  }

  for (const [name, di] of types) {
    if (!name || !di) continue
    const target = join(env.sourceRootAbs, di)
    if (!existsSync(target) || !statSync(target).isFile()) {
      skippedNewOwner.push({ type: name, defined_in: di })
      continue
    }
    const ttext = readFileSync(target, 'utf8')
    if (baselineHasType(ttext, name)) {
      skippedExists.push(name)
      continue
    }
    const found = findTypeDefInSwif(env.swifDirAbs, name)
    if (!found) {
      const baseGuess = name.startsWith('') ? name.slice(3) : null
      if (baseGuess && baselineHasType(ttext, baseGuess)) {
        const frag = `typedef ${baseGuess} ${name};`
        const block = [
          `/* INTERFACE-FREEZE TYPE materialize: ${name}（evolve 契约别名→baseline ${baseGuess}，owner 编码时可整体替换）*/`,
          frag,
        ]
        if (!dryRun) writePreservingEol(target, appendBeforeEndif(ttext, block))
        materialized.push({ type: name, kind: 'alias_synth', target: di, base: baseGuess })
        continue
      }
      warnings.push(`${name}: SW-IF 无可提取定义（上游契约缺口），freeze 不猜字段；`
        + `交 owner MOD worker 在 ${di} 定义后 new 模块再编译`)
      continue
    }
    if (found.kind === 'alias') {
      const base = found.base
      const basePresent = baselineHasType(ttext, base)
        || new RegExp(`\\b${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(ttext)
      if (!basePresent) {
        warnings.push(`${name}: 别名基础类型 ${base} 未在 ${di} 就位，跳过冻结（交 MOD worker）`)
        continue
      }
    }
    const block = [
      `/* INTERFACE-FREEZE TYPE materialize: ${name}（evolve 共享类型契约，owner 编码时可整体替换）*/`,
      found.fragment,
    ]
    if (!dryRun) writePreservingEol(target, appendBeforeEndif(ttext, block))
    materialized.push({ type: name, kind: found.kind, target: di })
  }
  return out
}

/** Build upstream-feedback candidates from type materialization warnings. */
function buildUfCandidates(typeMaterialize: JsonMap): JsonMap[] {
  const candidates: JsonMap[] = []
  const warnings = Array.isArray(typeMaterialize.warnings) ? typeMaterialize.warnings : []
  const pattern = /^(?<type>\w+):\s*(?<reason>.*?)(?:在\s+(?<defined_in>\S+)\s+定义后|未在\s+(?<defined_in_alt>\S+)\s+就位)/
  for (const warning of warnings) {
    if (typeof warning !== 'string') continue
    const match = pattern.exec(warning)
    if (match?.groups) {
      candidates.push({
        type: match.groups.type,
        reason: (match.groups.reason ?? '').trim().replace(/[，,]+$/, ''),
        defined_in: match.groups.defined_in ?? match.groups.defined_in_alt ?? '',
        source_hint: 'sw-shared-types',
        severity: 'blocking',
      })
    } else {
      candidates.push({
        reason_raw: warning,
        source_hint: 'sw-shared-types',
        severity: 'advisory',
      })
    }
  }
  return candidates
}

/** Options for {@link runFreeze}. */
export interface RunFreezeOptions {
  cwd: string
  swifDir: string
  sourceRoot: string
  modules: readonly FreezeModuleSpec[]
  dryRun?: boolean | undefined
  pretty?: boolean | undefined
  sharedTypesFile?: string | undefined
  integrate?: boolean | undefined
  force?: boolean | undefined
  planDir?: string | undefined
}

/**
 * Execute interface freezing for a set of modules.
 * @param options - paths, module list, and freeze flags.
 * @returns exit code and the result object.
 */
export function runFreeze(options: RunFreezeOptions): { rc: number; result: JsonMap; notice?: string } {
  const cwd = options.cwd
  const swifDirAbs = resolve(cwd, options.swifDir)
  if (!existsSync(swifDirAbs) || !statSync(swifDirAbs).isDirectory()) {
    return { rc: ExitCode.FILE_NOT_FOUND, result: { error: `swif-dir not found: ${options.swifDir}` } }
  }
  const sharedTypesFile = options.sharedTypesFile !== undefined
    ? resolve(cwd, options.sharedTypesFile)
    : undefined
  const planDir = resolve(cwd, options.planDir ?? 'project/tasks/coding-plan')
  const env: FreezeEnv = {
    cwd,
    sourceRootAbs: resolve(cwd, options.sourceRoot),
    sourceRootRaw: options.sourceRoot,
    swifDirAbs,
    swifDirRaw: options.swifDir,
    allocState: { APP: new Set(), FUNC: new Set(), appended_macros: new Set() },
  }
  const integrate = options.integrate !== false
  const dryRun = options.dryRun === true
  const force = options.force === true
  const typeIndex = buildTypeIndex(sharedTypesFile)

  let typeMaterialize: JsonMap = { materialized: [], skipped_exists: [], warnings: [] }
  if (integrate) {
    typeMaterialize = materializeEvolveTypes(env, sharedTypesFile, dryRun)
  }

  const results: JsonMap[] = []
  const displaySwif = (path: string): string => {
    if (isAbsolute(options.swifDir)) return path.replaceAll('\\', '/')
    return relative(cwd, path).replaceAll('\\', '/')
  }
  for (const moduleSpec of options.modules) {
    let file = isAbsolute(moduleSpec.file) ? moduleSpec.file : join(swifDirAbs, moduleSpec.file)
    let exists = existsSync(file) && statSync(file).isFile()
    if (!exists) {
      const num = (moduleSpec.module_id || basename(file)).replace(/\D/g, '')
      let alt: string | null = null
      if (num && existsSync(swifDirAbs) && statSync(swifDirAbs).isDirectory()) {
        const pattern = new RegExp(`^sw-if-.*-if-mod-?(?:mod-)?0*${Number.parseInt(num, 10)}\\.md$`, 'i')
        for (const candidate of readdirSync(swifDirAbs).sort()) {
          const candidatePath = join(swifDirAbs, candidate)
          if (pattern.test(candidate) && statSync(candidatePath).isFile()) {
            alt = candidatePath
            break
          }
        }
      }
      if (alt !== null) {
        file = alt
        exists = true
      } else {
        const action = (moduleSpec.action || 'evolve').trim().toLowerCase()
        if (action === 'new') {
          results.push(freezeSkeletonModule(
            moduleSpec, env, planDir, dryRun, integrate, force,
          ))
        } else {
          results.push({
            module: moduleSpec.module_name_hint ?? moduleSpec.module_id ?? '',
            module_id: moduleSpec.module_id ?? '',
            action,
            status: 'evolve_noop',
            reason: 'no_ifmod_delta_none',
            note: 'IF-MOD 缺失=上游判定 public_api_delta=none（合法）；evolve 签名权威=baseline 头，freeze 无事可做',
            file: displaySwif(file),
          })
        }
        continue
      }
    }
    results.push(freezeModule(
      file, env, moduleSpec.action, dryRun, typeIndex,
      moduleSpec.assembly_hint, integrate, force,
    ))
  }

  const countInteg = (key: string, status: string): number => results.filter((r) => {
    const integ = r.integration
    if (!isRecord(integ)) return false
    const sub = integ[key]
    return isRecord(sub) && sub.status === status
  }).length
  const countIntegIn = (key: string, statuses: readonly string[]): number => results.filter((r) => {
    const integ = r.integration
    if (!isRecord(integ)) return false
    const sub = integ[key]
    return isRecord(sub) && typeof sub.status === 'string' && statuses.includes(sub.status)
  }).length

  const summary = {
    total: results.length,
    generated_full: results.filter(r => r.status === 'generated_full').length,
    generated_skeleton: results.filter(r => r.status === 'generated_skeleton').length,
    evolve_noop: results.filter(r => r.status === 'evolve_noop').length,
    evolve_noop_no_ifmod: results.filter(
      r => r.status === 'evolve_noop' && r.reason === 'no_ifmod_delta_none',
    ).length,
    evolve_append: results.filter(r => r.status === 'evolve_append').length,
    skipped: results.filter(
      r => typeof r.status === 'string' && r.status.startsWith('skipped'),
    ).length,
    write_failures: results.filter(r => r.status === 'write_failed').length,
    errors: results.filter(r => r.status === 'error').length,
    module_id_appended: countInteg('module_id_macro', 'appended'),
    module_id_exists: countInteg('module_id_macro', 'exists'),
    assembly_registered: countInteg('assembly', 'registered'),
    assembly_exists: countInteg('assembly', 'exists'),
    assembly_failed: countIntegIn('assembly', ['error_no_func', 'error_no_file']),
    evolve_types_materialized: Array.isArray(typeMaterialize.materialized)
      ? typeMaterialize.materialized.length : 0,
    evolve_types_skipped_exists: Array.isArray(typeMaterialize.skipped_exists)
      ? typeMaterialize.skipped_exists.length : 0,
    evolve_types_unresolved: Array.isArray(typeMaterialize.warnings)
      ? typeMaterialize.warnings.length : 0,
    shared_types_indexed: Object.keys(typeIndex).length,
    dry_run: dryRun,
  }
  const assemblyFailed = summary.assembly_failed
  const ufCandidates = buildUfCandidates(typeMaterialize)
  const notice = assemblyFailed > 0
    ? `✘ 装配注册失败 ${assemblyFailed} 个模块（assembly_failed）——`
      + 'REG_*_MODULE 未落进装配函数，固件不会装配这些模块；'
      + '逐条原因见 results[].integration.assembly.status / warnings。'
    : undefined
  return {
    rc: ExitCode.SUCCESS,
    result: {
      summary,
      results,
      type_materialize: typeMaterialize,
      uf_candidates: ufCandidates,
    },
    ...(notice !== undefined ? { notice } : {}),
  }
}

/** Parse --modules-json or --module/--action into module specs. */
function loadModulesArg(args: {
  modulesJson?: string
  module?: string
  action?: string
  specId?: string
}, cwd: string): FreezeModuleSpec[] {
  if (args.modulesJson) {
    const data: unknown = JSON.parse(readFileSync(resolve(cwd, args.modulesJson), 'utf8'))
    const list = Array.isArray(data)
      ? data
      : isRecord(data) && Array.isArray(data.modules) ? data.modules : []
    const mods: FreezeModuleSpec[] = []
    for (const item of list) {
      if (!isRecord(item)) continue
      if (typeof item.file === 'string' && typeof item.action === 'string') {
        mods.push({
          file: item.file,
          action: item.action,
          module_id: typeof item.module_id === 'string' ? item.module_id : undefined,
          module_name_hint: typeof item.module_name_hint === 'string' ? item.module_name_hint : undefined,
          assembly_hint: isRecord(item.assembly_hint) ? item.assembly_hint : undefined,
          source_baseline_action: typeof item.source_baseline_action === 'string'
            ? item.source_baseline_action : undefined,
        })
      } else {
        const mid = textField(item.module_id)
        const num = mid.replace(/\D/g, '')
        const action = textField(item.baseline_action ?? item.module_action, 'evolve')
        mods.push({
          file: `sw-if-${args.specId ?? ''}-if-mod-${num}.md`,
          action,
          source_baseline_action: action,
          module_id: mid,
          module_name_hint: typeof item.module_name === 'string' ? item.module_name : undefined,
          assembly_hint: isRecord(item.assembly_hint) ? item.assembly_hint : {},
        })
      }
    }
    return mods
  }
  return [{ file: args.module ?? '', action: args.action ?? 'new' }]
}

/** Model-facing description of interface freezing. */
export const description = 'Freeze SW-IF interfaces into compilable header/source skeletons with '
  + 'INTERFACE-FREEZE stubs, materialize evolve shared types, and integrate new modules; prints result JSON.'

/** Operation parameters mirroring the original `freeze_interfaces.py` CLI flags. */
export const parameters = {
  swifDir: { type: 'string', description: 'SW-IF directory; defaults to project/specs/SW-ARCH/SW-IF.' },
  sourceRoot: { type: 'string', description: 'Source root; defaults to project/source/app_src.' },
  specId: { type: 'string', description: 'Spec id used for modules-json filename derivation; defaults to 2026-001.' },
  modulesJson: { type: 'string', description: 'JSON file with [{file,action}] or list-modules-style entries.' },
  module: { type: 'string', description: 'Single SW-IF filename used with action.' },
  action: { type: 'string', enum: ['new', 'evolve'], description: 'Action for --module; defaults to new.' },
  sharedTypes: { type: 'string', description: 'sw-shared-types.md path for cross-module type includes.' },
  registry: { type: 'string', description: 'Deprecated alias for sharedTypes.' },
  dryRun: { type: 'boolean', description: 'Plan without writing files or running git operations.' },
  noIntegrate: { type: 'boolean', description: 'Skip new-module module_id macro and assembly integration.' },
  pretty: { type: 'boolean', description: 'Pretty-print the result JSON.' },
  force: { type: 'boolean', description: 'Force overwrite existing new-module .c files.' },
  planDir: { type: 'string', description: 'Coding-plan directory; defaults to project/tasks/coding-plan.' },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run interface freezing through the skill tool contract.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed JSON, and result payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const logs: string[] = []
  const sharedTypes = args.sharedTypes ?? args.registry
  if (args.registry && !args.sharedTypes) {
    logs.push('WARNING: --registry 已废弃，数据源 SW-CONTRACT-REGISTRY YAML 不再生成。请改用 --shared-types sw-shared-types.md')
  }
  const modules = loadModulesArg(args, ctx.cwd)
  const frozen = runFreeze({
    cwd: ctx.cwd,
    swifDir: args.swifDir ?? 'project/specs/SW-ARCH/SW-IF',
    sourceRoot: args.sourceRoot ?? 'project/source/app_src',
    modules,
    dryRun: args.dryRun === true,
    pretty: args.pretty === true,
    sharedTypesFile: sharedTypes,
    integrate: args.noIntegrate !== true,
    force: args.force === true,
    planDir: args.planDir ?? 'project/tasks/coding-plan',
  })
  if (frozen.notice !== undefined) logs.push(frozen.notice)
  if (args.modulesJson && args.dryRun !== true && args.noIntegrate !== true) {
    const conflicts = modules.filter(m => m.action === 'new' && m.source_baseline_action === 'evolve')
    if (conflicts.length > 0) {
      const ids = conflicts.map(m => m.file || '?').join(', ')
      const fatal = `FATAL: SW-IF 标记 evolve 但 modules.json 要求按 new 处理的模块: ${ids}。`
        + '此类模块若走 stub-first 会覆盖既有实现。\n'
        + '处理方式: 把 modules.json 中对应模块的 action 改为 evolve，'
        + '或先确认 SW-IF 文档已标注 evolve 标记。'
      const payload = { ok: false, error: 'action_conflict', conflicts }
      const display = JSON.stringify(payload, undefined, args.pretty === true ? 2 : undefined)
      return {
        exitCode: ExitCode.INVALID_ARGS,
        output: [...logs, fatal, display].join('\n'),
        data: payload,
      }
    }
  }
  logs.push(JSON.stringify(frozen.result, undefined, args.pretty === true ? 2 : undefined))
  return { exitCode: frozen.rc, output: logs.join('\n'), data: frozen.result }
}
