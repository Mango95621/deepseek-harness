/**
 * Write text font answers from clarification files back into manifests and UI/UE documents.
 * @module @deepseek-ai/dsh-yxspec-uiue-parse/src/scripts/mg-apply-font
 */

import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from './types.ts'

type FontTriple = readonly [unknown, unknown, unknown]

interface ClarifyItem {
  name: string
  type: string
  answer: string
  status: string
}

interface ParsedFont {
  fontSize: number | null
  color: string | null
  bitmap: boolean
  note: string
}

interface MdPlanEntry {
  name: string
  fontSize: number | null
  color: string | null
  bitmap: boolean
}

interface ManifestEntry {
  path: string
  manifest: Record<string, unknown>
}

const FK = ['fontWeight', 'lineHeight', 'letterSpacing'] as const

const MD_INDEX: readonly (readonly [string, number])[] = [
  ['fontWeight', 7],
  ['fontFamily', 9],
  ['lineHeight', 10],
  ['letterSpacing', 11],
]

/** Model-facing description of the font write-back operation. */
export const description = 'Write text font answers from clarification files back into manifests and UI/UE documents.'

/** Operation parameters mirroring the original CLI flags. */
export const parameters = {
  root: {
    type: 'string',
    required: true,
    description: 'UIUE artifact root directory.',
  },
  apply: {
    type: 'boolean',
    description: 'When true, write changes to disk; when false, report without modifying files.',
  },
  derive: {
    type: 'boolean',
    description: 'Also derive missing non-machine-readable font fields from library evidence.',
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

/** Return an array field, treating absent or non-array values as empty. */
function arrayOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

/** Format a value the way Python's f-string formatting does. */
function pyText(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (value === true) return 'True'
  if (value === false) return 'False'
  return String(value)
}

/** Whether a required argument is absent. */
function isMissing(value: unknown): boolean {
  return value === undefined || value === null
}

/** Compare two strings by code point, matching Python sorting. */
function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

/** Sort a string-keyed count record by key. */
function sortedEntries(stats: Record<string, number>): [string, number][] {
  return Object.entries(stats).sort(([left], [right]) => compareText(left, right))
}

/** Return a regex capture group, defaulting to an empty string when unmatched. */
function group(match: RegExpExecArray, index: number): string {
  return match[index] ?? ''
}

/** Truncate to the first `count` Unicode code points, matching Python slicing. */
function prefixChars(value: string, count: number): string {
  return Array.from(value).slice(0, count).join('')
}

/** Strip surrounding full-width and ASCII parentheses and spaces. */
function stripParentheses(value: string): string {
  return value.replace(/^[（）() ]+/, '').replace(/[（）() ]+$/, '')
}

/** Compare two JSON values by value, matching Python dictionary and list equality. */
function deepEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
    return left.every((item, index) => deepEqual(item, right[index]))
  }
  if (isRecord(left) && isRecord(right)) {
    const leftKeys = Object.keys(left)
    const rightKeys = Object.keys(right)
    if (leftKeys.length !== rightKeys.length) return false
    return leftKeys.every(key => Object.hasOwn(right, key) && deepEqual(left[key], right[key]))
  }
  return false
}

/** Load and parse a JSON file. */
function loadJson(path: string): unknown {
  const parsed: unknown = JSON.parse(readText(path))
  return parsed
}

/** Parse clarification entries from one markdown file. */
function parseClarify(path: string): ClarifyItem[] {
  const text = readText(path)
  const itemPattern = /\*\*C\d+｜「([^」]+)」([（(][^）)]*[）)])?\*\*(.*?)>\s*状态：([^\n]*)/gs
  const answerPattern = /答：(.*?)(?=\n\s*(?:\*\*|>|##|$))/s
  const out: ClarifyItem[] = []
  for (const match of text.matchAll(itemPattern)) {
    const body = group(match, 3)
    const answer = answerPattern.exec(body)
    if (answer === null) continue
    out.push({
      name: group(match, 1).trim(),
      type: stripParentheses(group(match, 2)),
      answer: group(answer, 1).trim(),
      status: group(match, 4).trim(),
    })
  }
  return out
}

/** Extract font fields from one clarification answer. */
function parseFont(answer: string): ParsedFont {
  const bitmapPattern = /不单独文本渲染|整片位图|无独立字号|无代码字号|位图内字形/
  const fontSizePattern = /字号\s*[：:]?\s*(\d{1,3})|(\d{1,3})\s*号/
  const colorPattern = /#[0-9A-Fa-f]{6}/
  const result: ParsedFont = {
    fontSize: null,
    color: null,
    bitmap: false,
    note: prefixChars(answer, 200),
  }
  if (bitmapPattern.test(answer)) result.bitmap = true
  const sizeMatch = fontSizePattern.exec(answer)
  if (sizeMatch !== null && !result.bitmap) {
    const raw = sizeMatch[1] !== undefined ? sizeMatch[1] : sizeMatch[2] ?? ''
    const value = Number.parseInt(raw, 10)
    if (value >= 8 && value <= 400) result.fontSize = value
  }
  const colorMatch = colorPattern.exec(answer)
  if (colorMatch !== null && colorMatch[0] !== undefined) result.color = colorMatch[0].toUpperCase()
  return result
}

/** Patch font columns in one UI or UE markdown table. */
function patchMd(
  path: string,
  plan: readonly MdPlanEntry[],
  apply: boolean,
  stats: Record<string, number>,
  key: string,
): void {
  if (!isFile(path) || plan.length === 0) return
  const lines = readText(path).split('\n')
  const byName = new Map<string, MdPlanEntry[]>()
  for (const entry of plan) {
    const list = byName.get(entry.name) ?? []
    list.push(entry)
    byName.set(entry.name, list)
  }
  const used = new Map<string, number>()
  let changed = 0
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    if (!line.startsWith('|') || line.startsWith('| ---') || line.startsWith('| 名称')
      || line.startsWith('| 元素')) {
      continue
    }
    const cells = line.split('|')
    if (cells.length < 13) continue
    const name = (cells[1] ?? '').trim()
    const entries = byName.get(name)
    if (entries === undefined) continue
    const k = used.get(name) ?? 0
    if (k >= entries.length) continue
    used.set(name, k + 1)
    const entry = entries[k]
    if (entry === undefined) continue
    if (entry.fontSize === null && !entry.bitmap && entry.color === null) continue
    const updated = [...cells]
    if (entry.bitmap) updated[6] = ' 位图内字形 '
    else if (entry.fontSize !== null) updated[6] = ` ${entry.fontSize} `
    if (entry.color !== null) updated[8] = ` ${entry.color} `
    const joined = updated.join('|')
    if (joined !== line) {
      lines[i] = joined
      changed += 1
    }
  }
  if (changed > 0 && apply) writeFileSync(path, lines.join('\n'), 'utf8')
  stats[key] = (stats[key] ?? 0) + changed
}

/** Derive consistent non-machine-readable font fields across every manifest. */
function derivePass(root: string, apply: boolean, stats: Record<string, number>): void {
  const rootUi = join(root, 'ui')
  const families = new Map<unknown, number>()
  const sizeMap = new Map<unknown, Map<string, { tuple: FontTriple; count: number }>>()
  const manifests: ManifestEntry[] = []
  for (const dir of walkDirectories(rootUi)) {
    const manifestPath = join(dir, 'manifest.json')
    if (!isFile(manifestPath)) continue
    const manifest = asRecord(loadJson(manifestPath))
    manifests.push({ path: manifestPath, manifest })
    for (const raw of arrayOf(manifest.elements)) {
      if (!isRecord(raw) || pyText(raw.type) !== 'TEXT') continue
      const font = isRecord(raw.font) ? raw.font : {}
      if (font.fontFamily) {
        families.set(font.fontFamily, (families.get(font.fontFamily) ?? 0) + 1)
      }
      const fontSize = font.fontSize
      const tuple: [unknown, unknown, unknown] = [
        font.fontWeight ?? null,
        font.lineHeight ?? null,
        font.letterSpacing ?? null,
      ]
      if (fontSize && tuple.every(value => value !== null)) {
        let counter = sizeMap.get(fontSize)
        if (counter === undefined) {
          counter = new Map()
          sizeMap.set(fontSize, counter)
        }
        const tupleKey = JSON.stringify(tuple)
        const existing = counter.get(tupleKey)
        if (existing === undefined) counter.set(tupleKey, { tuple, count: 1 })
        else existing.count += 1
      }
    }
  }
  const unique = new Map<unknown, FontTriple>()
  const ambiguous = new Map<unknown, number>()
  for (const [fontSize, counter] of sizeMap) {
    const first = [...counter.values()][0]
    if (counter.size === 1 && first !== undefined) unique.set(fontSize, first.tuple)
    else if (counter.size !== 1) ambiguous.set(fontSize, counter.size)
  }
  const ambiguousAgree = new Map<unknown, Record<string, unknown>>()
  for (const [fontSize, counter] of sizeMap) {
    if (counter.size === 1) continue
    const agree: Record<string, unknown> = {}
    FK.forEach((key, index) => {
      const values = new Set<unknown>()
      for (const item of counter.values()) values.add(item.tuple[index])
      if (values.size === 1) agree[key] = [...values][0]
    })
    if (Object.keys(agree).length > 0) ambiguousAgree.set(fontSize, agree)
  }
  stats['derive_字号唯一映射'] = unique.size
  stats['derive_字号有分歧'] = ambiguous.size
  let agreeCount = 0
  for (const agree of ambiguousAgree.values()) agreeCount += Object.keys(agree).length
  stats['derive_分歧字号中仍一致的字段'] = agreeCount
  if (families.size === 0) return
  let domFamily: unknown = undefined
  let bestCount = -1
  for (const [family, count] of families) {
    if (count > bestCount) {
      bestCount = count
      domFamily = family
    }
  }
  const singleFamily = families.size === 1
  let familyAdded = 0
  let tupleAdded = 0
  let ambiguousBlank = 0
  for (const { path, manifest } of manifests) {
    let dirty = false
    for (const raw of arrayOf(manifest.elements)) {
      if (!isRecord(raw) || pyText(raw.type) !== 'TEXT') continue
      const originalFont = isRecord(raw.font) ? raw.font : {}
      const font: Record<string, unknown> = { ...originalFont }
      if (font.bitmapGlyph) continue
      if (!font.fontFamily && singleFamily) {
        font.fontFamily = domFamily
        familyAdded += 1
      }
      const fontSize = font.fontSize
      if (unique.has(fontSize)) {
        const tuple = unique.get(fontSize)
        if (tuple !== undefined) {
          FK.forEach((key, index) => {
            if (font[key] === null || font[key] === undefined) {
              font[key] = tuple[index]
              tupleAdded += 1
            }
          })
        }
        font.fontDerived = 'fontSize-style-map'
      } else if (fontSize && ambiguous.has(fontSize)) {
        const agree = ambiguousAgree.get(fontSize) ?? {}
        for (const key of FK) {
          if (!Object.hasOwn(agree, key)) continue
          if (font[key] === null || font[key] === undefined) {
            font[key] = agree[key]
            tupleAdded += 1
          }
        }
        const rest = FK.filter(key => font[key] === null || font[key] === undefined)
        if (rest.length > 0) {
          font.fontDerivedNote = `字号 ${pyText(fontSize)} 对应 ${ambiguous.get(fontSize) ?? 0} 种字重/行高变体，${rest.join('/')} 未推导，待设计给定`
          ambiguousBlank += 1
        }
      } else if (fontSize) {
        const rest = FK.filter(key => font[key] === null || font[key] === undefined)
        if (rest.length > 0) {
          font.fontDerivedNote = `字号 ${pyText(fontSize)} 无同字号机读样本，${rest.join('/')} 无可据推导，待设计给定`
          ambiguousBlank += 1
        }
      }
      const hasSource = ['fontResolvedFrom', 'fontDerived', 'fontDerivedNote', 'fontNote']
        .some(key => Boolean(font[key]))
      if ((font.fontSize === null || font.fontSize === undefined) && !font.bitmapGlyph && !hasSource) {
        font.fontDerivedNote = '设计稿未机读、澄清亦无对应条目，字号/字重/行高/字间距待设计给定'
        stats['derive_兜底说明'] = (stats['derive_兜底说明'] ?? 0) + 1
      }
      if (!deepEqual(font, originalFont)) {
        raw.font = font
        dirty = true
      }
    }
    if (dirty && apply) {
      writeFileSync(path, JSON.stringify(manifest, null, 1), 'utf8')
      stats['derive_manifest'] = (stats['derive_manifest'] ?? 0) + 1
    }
  }
  stats['derive_fontFamily补入'] = familyAdded
  stats['derive_三元组补入'] = tupleAdded
  stats['derive_歧义留白'] = ambiguousBlank
}

/** Copy derived font values into the UI and UE markdown font columns. */
function deriveMd(root: string, apply: boolean, stats: Record<string, number>): void {
  let total = 0
  const uiRoot = join(root, 'ui')
  for (const dom of readdirSync(uiRoot).sort()) {
    const domainDir = join(uiRoot, dom)
    if (!isDirectory(domainDir)) continue
    for (const screen of readdirSync(domainDir).sort()) {
      const screenDir = join(domainDir, screen)
      const manifestPath = join(screenDir, 'manifest.json')
      if (!isFile(manifestPath)) continue
      const manifest = asRecord(loadJson(manifestPath))
      const fonts = new Map<unknown, Record<string, unknown>[]>()
      for (const raw of arrayOf(manifest.elements)) {
        if (!isRecord(raw) || pyText(raw.type) !== 'TEXT') continue
        const name = raw.name ?? null
        const list = fonts.get(name) ?? []
        list.push(isRecord(raw.font) ? raw.font : {})
        fonts.set(name, list)
      }
      for (const path of [join(screenDir, `${screen}.md`), join(root, 'ue', dom, `${screen}.md`)]) {
        if (!isFile(path)) continue
        const lines = readText(path).split('\n')
        const used = new Map<string, number>()
        let changed = 0
        for (let i = 0; i < lines.length; i += 1) {
          const line = lines[i] ?? ''
          if (!line.startsWith('|') || line.startsWith('| ---') || line.startsWith('| 名称')
            || line.startsWith('| 元素')) {
            continue
          }
          const cells = line.split('|')
          if (cells.length < 13) continue
          const name = (cells[1] ?? '').trim()
          const entries = fonts.get(name)
          if (entries === undefined) continue
          const k = used.get(name) ?? 0
          if (k >= entries.length) continue
          used.set(name, k + 1)
          const font = entries[k] ?? {}
          const updated = [...cells]
          for (const [key, index] of MD_INDEX) {
            const value = font[key]
            if (value === null || value === undefined) continue
            const cell = updated[index]
            if (cell !== undefined && (cell.trim() === '' || cell.trim() === '待确认')) {
              updated[index] = ` ${pyText(value)} `
            }
          }
          const joined = updated.join('|')
          if (joined !== line) {
            lines[i] = joined
            changed += 1
          }
        }
        if (changed > 0 && apply) writeFileSync(path, lines.join('\n'), 'utf8')
        total += changed
      }
    }
  }
  stats.derive_md = total
}

/** Whether a value is a plain JSON object, throwing otherwise. */
function asRecord(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new TypeError('expected JSON object')
  return value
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
 * Run the font write-back operation.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and log lines.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  if (isMissing(args.root)) {
    return {
      exitCode: 2,
      output: [
        'usage: mg_apply_font.py [-h] --root ROOT [--apply] [--derive]',
        'mg_apply_font.py: error: the following arguments are required: --root',
      ].join('\n'),
    }
  }
  const lines: string[] = []
  try {
    const root = resolve(ctx.cwd, args.root)
    const apply = args.apply ?? false
    const derive = args.derive ?? false
    const stats: Record<string, number> = {}
    let numericCount = 0
    let bitmapCount = 0
    let noneCount = 0
    let uiMissing = 0
    const clarifyRoot = join(root, '澄清')
    for (const dom of readdirSync(clarifyRoot).sort()) {
      const domainDir = join(clarifyRoot, dom)
      if (!isDirectory(domainDir)) continue
      for (const file of readdirSync(domainDir).sort()) {
        if (!file.endsWith('-澄清.md')) continue
        const screen = file.slice(0, -'-澄清.md'.length)
        const items = parseClarify(join(domainDir, file)).filter(item => item.type === 'TEXT')
        if (items.length === 0) continue
        const screenDir = join(root, 'ui', dom, screen)
        const manifestPath = join(screenDir, 'manifest.json')
        if (!isFile(manifestPath)) {
          uiMissing += 1
          continue
        }
        const manifest = asRecord(loadJson(manifestPath))
        const elements = arrayOf(manifest.elements)
        const byName = new Map<unknown, Record<string, unknown>[]>()
        for (const raw of elements) {
          if (!isRecord(raw)) continue
          const name = raw.name ?? null
          const list = byName.get(name) ?? []
          list.push(raw)
          byName.set(name, list)
        }
        const used = new Map<string, number>()
        const plan: MdPlanEntry[] = []
        let dirty = false
        for (const item of items) {
          if (item.status.startsWith('⏳') || item.status.startsWith('open')) continue
          const parsed = parseFont(item.answer)
          const entries = byName.get(item.name)
          if (entries === undefined || entries.length === 0) continue
          const k = used.get(item.name) ?? 0
          if (k >= entries.length) continue
          used.set(item.name, k + 1)
          const element = entries[k]
          if (element === undefined) continue
          const font = isRecord(element.font) ? element.font : {}
          const nextFont: Record<string, unknown> = { ...font }
          if (parsed.bitmap) {
            nextFont.bitmapGlyph = true
            bitmapCount += 1
          } else if (parsed.fontSize) {
            nextFont.fontSize = parsed.fontSize
            numericCount += 1
          } else {
            noneCount += 1
          }
          if (parsed.color) nextFont.color = parsed.color
          nextFont.fontResolvedFrom = 'clarify'
          nextFont.fontNote = parsed.note
          if (!deepEqual(nextFont, font)) {
            element.font = nextFont
            dirty = true
          }
          plan.push({
            name: item.name,
            fontSize: parsed.fontSize,
            color: parsed.color,
            bitmap: parsed.bitmap,
          })
        }
        if (dirty && apply) {
          writeFileSync(manifestPath, JSON.stringify(manifest, null, 1), 'utf8')
          stats.manifest_font = (stats.manifest_font ?? 0) + 1
        }
        patchMd(join(screenDir, `${screen}.md`), plan, apply, stats, 'ui_md_font')
        patchMd(join(root, 'ue', dom, `${screen}.md`), plan, apply, stats, 'ue_md_font')
      }
    }
    lines.push(`[mg_apply_font] mode=${apply ? 'APPLY' : 'DRY-RUN'}`)
    lines.push(`[mg_apply_font] 字号数值回填 = ${numericCount}`)
    lines.push(`[mg_apply_font] 判定位图内字形 = ${bitmapCount}`)
    lines.push(`[mg_apply_font] 答案无可取值 = ${noneCount}`)
    if (uiMissing > 0) lines.push(`[mg_apply_font] 无对应 ui 目录的屏 = ${uiMissing}`)
    for (const [key, value] of sortedEntries(stats)) {
      lines.push(`[mg_apply_font]   ${key} = ${value}`)
    }
    if (derive) {
      lines.push('[mg_apply_font] --- 证据推导补齐非机读字段 ---')
      derivePass(root, apply, stats)
      deriveMd(root, apply, stats)
      for (const [key, value] of sortedEntries(stats)) {
        if (key.startsWith('derive')) lines.push(`[mg_apply_font]   ${key} = ${value}`)
      }
    }
    return { exitCode: 0, output: lines.join('\n') }
  } catch (error) {
    lines.push(error instanceof Error ? error.message : String(error))
    return { exitCode: 1, output: lines.join('\n') }
  }
}
