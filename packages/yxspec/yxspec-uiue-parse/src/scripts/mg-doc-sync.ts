/**
 * Audit alignment between UI/UE markdown documents, manifests, overview, clarifications, and README.
 * @module @deepseek-ai/dsh-yxspec-uiue-parse/src/scripts/mg-doc-sync
 */

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from './types.ts'

const DEFAULT_ROOT = 'project/inputs/parsed_ui_ue'

const FONT_COLS: readonly (readonly [number, string])[] = [
  [6, 'fontSize'],
  [7, 'fontWeight'],
  [8, 'color'],
  [9, 'fontFamily'],
  [10, 'lineHeight'],
  [11, 'letterSpacing'],
  [12, 'textAlign'],
]
const COORD_RE = /^\(\s*(-?\d+)\s*,\s*(-?\d+)\s*\)$/
const SIZE_RE = /^(\d+)\s*[x×]\s*(\d+)$/
const LINK_RE = /\]\(([^()]*(?:\([^()]*\)[^()]*)*)\)/g
const TYPE_RE = /^[A-Z_]{3,}$/

const CHECK_ORDER = ['S1', 'S2', 'S7', 'S3', 'S4', 'S5', 'S6'] as const
type CheckKey = (typeof CHECK_ORDER)[number]

const CHECK_NAMES: Record<CheckKey, string> = {
  S1: 'ui md ↔ manifest',
  S2: 'ue md ↔ manifest',
  S7: '表结构一致(13/14列)',
  S3: '文档互链可解析',
  S4: '总览 ↔ 实况',
  S5: '澄清清单 ↔ 实况',
  S6: 'README 声明 ↔ 实况',
}

interface ScreenInfo {
  dom: string
  deliv: string
  sdir: string
}

/** Model-facing description of the document synchronization audit. */
export const description = 'Audit alignment between UI/UE markdown documents, manifests, overview, clarifications, and README.'

/** Operation parameters mirroring the original CLI flags. */
export const parameters = {
  root: {
    type: 'string',
    description: `UIUE artifact root (default: ${DEFAULT_ROOT}).`,
  },
  out: {
    type: 'string',
    description: 'Path of the markdown audit report to write; empty disables report output.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Read a UTF-8 file with Python-style universal newline translation. */
function readText(path: string): string {
  return readFileSync(path, 'utf8').replace(/\r\n?/g, '\n')
}

/** Whether a path names an existing directory. */
function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch (_error) {
    // Missing or unreadable paths count as absent, matching Python's os.path.isdir.
    return false
  }
}

/** Whether a path names an existing file. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (_error) {
    // Missing or unreadable paths count as absent, matching Python's os.path.isfile.
    return false
  }
}

/** Whether a value is a plain JSON object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Return a JSON object, throwing when the value is not one. */
function asRecord(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new TypeError('expected JSON object')
  return value
}

/** Return an array field, treating absent or non-array values as empty. */
function arrayOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

/** Load and parse a JSON file. */
function loadJson(path: string): unknown {
  const parsed: unknown = JSON.parse(readText(path))
  return parsed
}

/** Return a sequence element, failing like Python indexing when absent. */
function at<T>(values: readonly T[], index: number): T {
  const value = values[index]
  if (value === undefined) throw new RangeError(`list index out of range: ${index}`)
  return value
}

/** Return a regex capture group, defaulting to an empty string when unmatched. */
function group(match: RegExpExecArray, index: number): string {
  return match[index] ?? ''
}

/** Compare two strings by code point, matching Python sorting. */
function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

/** Format a value the way Python's str and f-string formatting do. */
function pyText(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (value === true) return 'True'
  if (value === false) return 'False'
  return String(value)
}

/** Python-style repr for a string. */
function pyReprString(value: string): string {
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'"
  let output = quote
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0
    if (character === '\\') output += '\\\\'
    else if (character === quote) output += `\\${quote}`
    else if (character === '\n') output += '\\n'
    else if (character === '\r') output += '\\r'
    else if (character === '\t') output += '\\t'
    else if (code < 0x20 || code === 0x7f) output += `\\x${code.toString(16).padStart(2, '0')}`
    else output += character
  }
  return output + quote
}

/** Python-style repr for a list of strings. */
function pyListRepr(values: readonly string[]): string {
  return `[${values.map(pyReprString).join(', ')}]`
}

/** Python-style repr for a string or scalar value. */
function pyRepr(value: unknown): string {
  return typeof value === 'string' ? pyReprString(value) : pyText(value)
}

/** Normalize a markdown cell by trimming and stripping one backtick pair. */
function norm(value: unknown): string {
  let text = pyText(value).trim()
  if (text.startsWith('`') && text.endsWith('`')) text = text.slice(1, -1)
  return text
}

/** Whether a font cell is empty or marked pending. */
function cellEmpty(value: string): boolean {
  const trimmed = value.trim()
  return trimmed === '' || trimmed === '待确认' || trimmed === '—' || trimmed === '-'
}

/** Read a font cell, returning null when empty or pending. */
function cellFont(value: string): string | null {
  return cellEmpty(value) ? null : value.trim()
}

/** Read a manifest font field as a string, returning null when absent or empty. */
function manFont(font: Record<string, unknown>, key: string): string | null {
  const value = font[key]
  if (value === null || value === undefined || value === '') return null
  return pyText(value)
}

/** Extract the data rows of the table whose header starts with the requested first cell. */
function rowsOf(path: string, headerFirstCell: string): string[][] | null {
  if (!isFile(path)) return null
  const out: string[][] = []
  let inTable = false
  for (const line of readText(path).split('\n')) {
    if (!line.startsWith('|')) {
      inTable = false
      continue
    }
    const cells = line.split('|')
    if (!inTable) {
      if ((cells[1] ?? '').trim() === headerFirstCell) inTable = true
      continue
    }
    const typeCell = (cells[2] ?? '').trim().replace(/（\d+ 片）$/, '')
    if (cells.length >= 13 && TYPE_RE.test(typeCell)) out.push(cells)
  }
  return out
}

/** Return the column count of the table whose header starts with the requested first cell. */
function headerCols(path: string, headerFirstCell: string): number | null {
  if (!isFile(path)) return null
  for (const line of readText(path).split('\n')) {
    if (!line.startsWith('|')) continue
    const cells = line.split('|').map(cell => cell.trim())
    if (cells.length > 1 && cells[1] === headerFirstCell) return cells.length - 2
  }
  return null
}

/** Extract markdown link targets from a file. */
function links(path: string): string[] {
  if (!isFile(path)) return []
  const text = readText(path)
  return [...text.matchAll(LINK_RE)].map(match => group(match, 1))
}

/** Count string occurrences, matching Python's collections.Counter. */
function counterOf(values: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1)
  return counts
}

/** Compare two string counters by counts. */
function countersEqual(left: ReadonlyMap<string, number>, right: ReadonlyMap<string, number>): boolean {
  if (left.size !== right.size) return false
  for (const [key, count] of left) {
    if (right.get(key) !== count) return false
  }
  return true
}

/** Yield every directory in depth-first order, matching Python's os.walk. */
function* walkDirectories(root: string): Generator<string> {
  if (!isDirectory(root)) return
  yield root
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.isDirectory()) yield* walkDirectories(join(root, entry.name))
  }
}

/**
 * Run the document synchronization audit.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, log lines, and optional report path data.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const lines: string[] = []
  try {
    const root = resolve(ctx.cwd, args.root ?? DEFAULT_ROOT)
    const out = args.out ?? ''
    const results: Record<CheckKey, string[]> = {
      S1: [],
      S2: [],
      S7: [],
      S3: [],
      S4: [],
      S5: [],
      S6: [],
    }
    const uiRoot = join(root, 'ui')
    const ueRoot = join(root, 'ue')
    const clRoot = join(root, '澄清')
    const screens: ScreenInfo[] = []
    for (const dom of readdirSync(uiRoot).sort()) {
      const domainDir = join(uiRoot, dom)
      if (!isDirectory(domainDir)) continue
      for (const deliv of readdirSync(domainDir).sort()) {
        const screenDir = join(domainDir, deliv)
        if (isDirectory(screenDir)) screens.push({ dom, deliv, sdir: screenDir })
      }
    }

    for (const { dom, deliv, sdir } of screens) {
      const rel = `ui/${dom}/${deliv}`
      const manifestPath = join(sdir, 'manifest.json')
      const uiMd = join(sdir, `${deliv}.md`)
      const ueMd = join(ueRoot, dom, `${deliv}.md`)
      const clMd = join(clRoot, dom, `${deliv}-澄清.md`)
      if (!isFile(manifestPath)) {
        results.S1.push(`${rel} 缺 manifest.json`)
        continue
      }
      const manifest = asRecord(loadJson(manifestPath))
      const els: Record<string, unknown>[] = arrayOf(manifest.elements).map(raw => asRecord(raw))

      // S7: table structure consistency.
      const uiCols = headerCols(uiMd, '名称')
      if (uiCols !== null && uiCols !== 13) {
        results.S7.push(`${rel}/${deliv}.md ui 表列数 ${uiCols} ≠ 标准 13`)
      }
      const ueCols = headerCols(ueMd, '元素')
      if (ueCols !== null && ueCols !== 14) {
        results.S7.push(`ue/${dom}/${deliv}.md §二 表列数 ${ueCols} ≠ 标准 14`)
      }

      // S1: UI markdown against the manifest.
      const rows = rowsOf(uiMd, '名称')
      if (rows === null) {
        results.S1.push(`${rel} 缺 ${deliv}.md`)
      } else {
        if (rows.length !== els.length) {
          results.S1.push(`${rel} ui md 数据行 ${rows.length} ≠ manifest 元素 ${els.length}`)
        }
        const count = Math.min(rows.length, els.length)
        for (let i = 0; i < count; i += 1) {
          const row = rows[i]
          const element = els[i]
          if (row === undefined || element === undefined) continue
          const tag = `${rel} 第${i + 1}行 \`${pyText(element.name)}\``
          const mdName = at(row, 1).trim()
          if (mdName !== pyText(element.name)) {
            results.S1.push(`${tag} 名称不符：md=${pyReprString(mdName)} manifest=${pyRepr(element.name)}`)
          }
          const mdType = at(row, 2).trim()
          if (mdType !== pyText(element.type)) {
            results.S1.push(`${tag} 类型不符：md=${mdType} manifest=${pyText(element.type)}`)
          }
          const img = norm(at(row, 3)).replaceAll('图片/', '')
          const expectedFile = element.file ? pyText(element.file) : ''
          if (expectedFile && img !== expectedFile) {
            results.S1.push(`${tag} 图片不符：md=${img} manifest=${expectedFile}`)
          } else if (!expectedFile && pyText(element.type) !== 'TEXT' && img) {
            results.S1.push(`${tag} 非 TEXT 但 md 写了图片：${img}`)
          }
          const coordText = at(row, 4).trim()
          const coord = COORD_RE.exec(coordText)
          if (coord === null
            || Math.trunc(Number(group(coord, 1))) !== Math.trunc(Number(element.x))
            || Math.trunc(Number(group(coord, 2))) !== Math.trunc(Number(element.y))) {
            results.S1.push(`${tag} 坐标不符：md=${coordText} manifest=(${pyText(element.x)},${pyText(element.y)})`)
          }
          const sizeText = at(row, 5).trim()
          const size = SIZE_RE.exec(sizeText)
          if (size === null
            || Math.trunc(Number(group(size, 1))) !== Math.trunc(Number(element.w))
            || Math.trunc(Number(group(size, 2))) !== Math.trunc(Number(element.h))) {
            results.S1.push(`${tag} 尺寸不符：md=${sizeText} manifest=${pyText(element.w)}x${pyText(element.h)}`)
          }
          const font = isRecord(element.font) ? element.font : {}
          for (const [index, key] of FONT_COLS) {
            if (key === 'fontSize' && font.bitmapGlyph) continue
            const got = cellFont(at(row, index))
            const want = manFont(font, key)
            if (want !== null && got !== want) {
              results.S1.push(`${tag} ${key} 不符：md=${pyRepr(got)} manifest=${pyRepr(want)}`)
            }
          }
        }
      }

      // S2: UE markdown against the manifest, grouped by element name.
      const groups = new Map<string, Record<string, unknown>[]>()
      for (const element of els) {
        const key = pyText(element.name)
        const list = groups.get(key) ?? []
        list.push(element)
        groups.set(key, list)
      }
      const ueRows = rowsOf(ueMd, '元素')
      if (ueRows === null) {
        results.S2.push(`ue/${dom}/${deliv}.md 缺失或缺 §二 表`)
      } else {
        const ueNames = ueRows.map(row => at(row, 1).trim())
        if (!countersEqual(counterOf(ueNames), counterOf([...groups.keys()]))) {
          const ueSet = new Set(ueNames)
          const onlyUe = [...ueSet].filter(name => !groups.has(name)).sort(compareText).slice(0, 5)
          if (onlyUe.length > 0) {
            results.S2.push(`ue/${dom}/${deliv}.md §二 有多余元素名：${pyListRepr(onlyUe)}`)
          }
          const onlyManifest = [...groups.keys()].filter(name => !ueSet.has(name)).sort(compareText).slice(0, 5)
          if (onlyManifest.length > 0) {
            results.S2.push(`ue/${dom}/${deliv}.md §二 缺元素名：${pyListRepr(onlyManifest)}`)
          }
        }
        for (let i = 0; i < ueRows.length; i += 1) {
          const row = ueRows[i]
          if (row === undefined) continue
          const element = groups.get(at(row, 1).trim())?.[0]
          if (element === undefined) continue
          const tag = `ue/${dom}/${deliv}.md 第${i + 1}行 \`${pyText(element.name)}\``
          const ueName = at(row, 1).trim()
          if (ueName !== pyText(element.name)) {
            results.S2.push(`${tag} 名称不符：ue=${pyReprString(ueName)} manifest=${pyRepr(element.name)}`)
          }
          const ueTypeRaw = at(row, 2).trim()
          const ueType = ueTypeRaw.replace(/（\d+ 片）$/, '')
          if (ueType !== pyText(element.type)) {
            results.S2.push(`${tag} 类型不符：ue=${ueTypeRaw} manifest=${pyText(element.type)}`)
          }
          const img = norm(at(row, 3))
          if (/^(\*\*)?\d+ 片/.test(img) || img.includes('见 UI 文档')) {
            // Merged row: the image cell names the slice count; per-slice files live in the UI document.
          } else {
            const expectedFile = element.file ? pyText(element.file) : ''
            if (expectedFile) {
              if (img !== expectedFile) {
                results.S2.push(`${tag} 图片不符：ue=${img} manifest=${expectedFile}`)
              }
            } else if (img !== '—' && img !== '-' && img !== '') {
              results.S2.push(`${tag} 无切片但 ue 写了图片：${img}`)
            }
          }
          const coordText = at(row, 4).trim()
          const coord = COORD_RE.exec(coordText)
          if (coord === null
            || Math.trunc(Number(group(coord, 1))) !== Math.trunc(Number(element.x))
            || Math.trunc(Number(group(coord, 2))) !== Math.trunc(Number(element.y))) {
            results.S2.push(`${tag} 坐标不符：ue=${coordText} manifest=(${pyText(element.x)},${pyText(element.y)})`)
          }
          const sizeText = at(row, 5).trim()
          const size = SIZE_RE.exec(sizeText)
          if (size === null
            || Math.trunc(Number(group(size, 1))) !== Math.trunc(Number(element.w))
            || Math.trunc(Number(group(size, 2))) !== Math.trunc(Number(element.h))) {
            results.S2.push(`${tag} 尺寸不符：ue=${sizeText} manifest=${pyText(element.w)}x${pyText(element.h)}`)
          }
          const font = isRecord(element.font) ? element.font : {}
          for (const [index, key] of FONT_COLS) {
            if (key === 'fontSize' && font.bitmapGlyph) continue
            const got = cellFont(at(row, index))
            const want = manFont(font, key)
            if (want !== null && got !== want) {
              results.S2.push(`${tag} ${key} 不符：ue=${pyRepr(got)} manifest=${pyRepr(want)}`)
            }
          }
        }
      }

      // S3: document cross-links resolve.
      const baseUi = dirname(uiMd)
      for (const target of links(uiMd)) {
        if (target.startsWith('http')) continue
        if (!existsSync(resolve(baseUi, target))) {
          results.S3.push(`${rel}/${deliv}.md 链接失效：${target}`)
        }
      }
      const baseUe = dirname(ueMd)
      for (const target of links(ueMd)) {
        if (target.startsWith('http')) continue
        if (!existsSync(resolve(baseUe, target))) {
          results.S3.push(`ue/${dom}/${deliv}.md 链接失效：${target}`)
        }
      }
      if (isFile(clMd)) {
        const baseCl = dirname(clMd)
        for (const target of links(clMd)) {
          if (target.startsWith('http')) continue
          if (!existsSync(resolve(baseCl, target))) {
            results.S3.push(`澄清/${dom}/${deliv}-澄清.md 链接失效：${target}`)
          }
        }
      } else {
        results.S5.push(`澄清/${dom}/${deliv}-澄清.md 缺失`)
      }
    }

    // S4: overview document against reality.
    const overviewPath = join(root, '总览.md')
    if (!isFile(overviewPath)) {
      results.S4.push('缺 总览.md')
    } else {
      const text = readText(overviewPath)
      const domainTotals = [...text.matchAll(/^\|\s*(\d{2})\s*\|\s*(\d+)\s*\|/gm)]
        .map(match => [group(match, 1), group(match, 2)] as const)
      const realCounts = new Map<string, number>()
      for (const screen of screens) {
        realCounts.set(screen.dom, (realCounts.get(screen.dom) ?? 0) + 1)
      }
      for (const [dom, count] of domainTotals) {
        if (Math.trunc(Number(count)) !== (realCounts.get(dom) ?? 0)) {
          results.S4.push(`总览 域总表 域${dom} 屏数=${count} ≠ 实际 ${realCounts.get(dom) ?? 0}`)
        }
      }
      const screenRows: string[] = []
      let inBlock = false
      for (const line of text.split('\n')) {
        if (!line.startsWith('|')) {
          inBlock = false
          continue
        }
        const cells = line.split('|').map(cell => cell.trim())
        if (!inBlock) {
          if (cells.length > 1 && cells[1] === '交付名') inBlock = true
          continue
        }
        if (cells.length > 4 && [...(cells[1] ?? '')].some(character => !'-: '.includes(character))) {
          screenRows.push(line)
        }
      }
      if (screenRows.length !== screens.length) {
        results.S4.push(`总览 逐屏索引 ${screenRows.length} 行 ≠ 实际屏 ${screens.length}`)
      }
      const indexNames = new Set<string>()
      for (const line of screenRows) {
        const cells = line.split('|').map(cell => cell.trim())
        indexNames.add(cells[1] ?? '')
      }
      const realNames = new Set(screens.map(screen => screen.deliv))
      for (const name of [...realNames].filter(name => !indexNames.has(name)).sort(compareText).slice(0, 10)) {
        results.S4.push(`总览 缺行（有产物无索引）：${name}`)
      }
      for (const name of [...indexNames].filter(name => !realNames.has(name)).sort(compareText).slice(0, 10)) {
        results.S4.push(`总览 幽灵行（有索引无产物）：${name}`)
      }
      const baseOverview = dirname(overviewPath)
      for (const match of text.matchAll(LINK_RE)) {
        const target = group(match, 1)
        if (target.startsWith('http')) continue
        if (!existsSync(resolve(baseOverview, target))) {
          results.S4.push(`总览 链接失效：${target}`)
        }
      }
    }

    // S5: clarification index against actual clarification files.
    const clarificationIndex = join(root, '澄清清单.md')
    const clarificationFiles = new Set<string>()
    for (const dir of walkDirectories(clRoot)) {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith('.md')) {
          clarificationFiles.add(relative(clRoot, join(dir, entry.name)).replaceAll('\\', '/'))
        }
      }
    }
    if (!isFile(clarificationIndex)) {
      results.S5.push('缺 澄清清单.md')
    } else {
      const text = readText(clarificationIndex)
      const listedLinks = [...text.matchAll(LINK_RE)]
        .map(match => group(match, 1))
        .filter(target => target.startsWith('./澄清/'))
      if (listedLinks.length !== clarificationFiles.size) {
        results.S5.push(`澄清清单 条目 ${listedLinks.length} ≠ 实际澄清文件 ${clarificationFiles.size}`)
      }
      const baseIndex = dirname(clarificationIndex)
      for (const target of listedLinks) {
        if (!existsSync(resolve(baseIndex, target))) {
          results.S5.push(`澄清清单 链接失效：${target}`)
        }
      }
      const listed = new Set(listedLinks.map(target => target.slice('./澄清/'.length)))
      for (const name of [...clarificationFiles].filter(name => !listed.has(name)).sort(compareText).slice(0, 10)) {
        results.S5.push(`澄清清单 缺条目：${name}`)
      }
    }

    // S6: README domain/screen declaration against reality.
    const readmePath = join(root, 'README.md')
    if (isFile(readmePath)) {
      const text = readText(readmePath)
      const match = /(\d+)\s*域\s*\/\s*(\d+)\s*屏/.exec(text)
      if (match !== null) {
        const domainCount = new Set(screens.map(screen => screen.dom)).size
        if (Math.trunc(Number(group(match, 1))) !== domainCount
          || Math.trunc(Number(group(match, 2))) !== screens.length) {
          results.S6.push(`README 声明 ${group(match, 1)} 域 / ${group(match, 2)} 屏 ≠ 实际 ${domainCount} 域 / ${screens.length} 屏`)
        }
      }
    }

    const screenCount = screens.length
    const domainCount = new Set(screens.map(screen => screen.dom)).size
    lines.push(`[结构] 屏 ${screenCount}  域 ${domainCount}  澄清文件 ${clarificationFiles.size}`)
    lines.push('')
    lines.push('【文档同步审计】')
    let total = 0
    for (const key of CHECK_ORDER) {
      const count = results[key].length
      total += count
      lines.push(`  ${count === 0 ? 'OK  ' : 'FAIL'} ${key} ${CHECK_NAMES[key].padEnd(22)} = ${count}`)
    }
    lines.push(`  ---- 合计 = ${total}`)
    lines.push('')
    for (const key of CHECK_ORDER) {
      const issues = results[key]
      if (issues.length === 0) continue
      lines.push(`--- ${key} ${CHECK_NAMES[key]}（${issues.length}）---`)
      for (const issue of issues.slice(0, 25)) lines.push(`    ${issue}`)
      if (issues.length > 25) lines.push(`    …另有 ${issues.length - 25} 条`)
      lines.push('')
    }
    if (out) {
      const report: string[] = [
        '# UIUE 文档层同步审计报告',
        '',
        `- 屏 **${screenCount}** / 域 **${domainCount}** / 澄清文件 **${clarificationFiles.size}**`,
        `- **问题合计 ${total}**`,
        '',
        '| 检查 | 条数 | 说明 |',
        '|---|---|---|',
      ]
      for (const key of CHECK_ORDER) {
        report.push(`| ${key} | ${results[key].length} | ${CHECK_NAMES[key]} |`)
      }
      report.push('')
      for (const key of CHECK_ORDER) {
        const issues = results[key]
        if (issues.length === 0) continue
        report.push(`## ${key} ${CHECK_NAMES[key]}（${issues.length}）`)
        report.push('')
        for (const issue of issues.slice(0, 400)) report.push(`- ${issue}`)
        report.push('')
      }
      writeFileSync(resolve(ctx.cwd, out), `${report.join('\n')}\n`, 'utf8')
      lines.push(`报告已写 ${out}`)
    }
    return { exitCode: total > 0 ? 1 : 0, output: lines.join('\n') }
  } catch (error) {
    lines.push(error instanceof Error ? error.message : String(error))
    return { exitCode: 1, output: lines.join('\n') }
  }
}
