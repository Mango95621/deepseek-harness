/**
 * Build the variant asset coverage list: which variant states have slices, which do not, and which declarations disagree with the slices.
 * @module @deepseek-ai/dsh-yxspec-uiue-parse/src/scripts/ue-variant-asset-coverage
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from './types.ts'

const STATE_SUFFIX_RE = /_\d+$/
const STRONG_PIXEL_DIFF = 0.02

type JsonObject = Record<string, unknown>
type PixelSize = [number, number]

/** Model-facing description. */
export const description = 'Build the variant asset coverage manifest and report aligning declared variant states with the exported slice images.'

/** Operation parameters. */
export const parameters = {
  root: { type: 'string', description: 'Path to the parsed_ui_ue directory. Defaults to project/inputs/parsed_ui_ue.' },
  out: { type: 'string', description: 'Directory for the coverage JSON and Markdown files. Defaults to project/inputs/extracted/uiue.' },
  jsonName: { type: 'string', description: 'Coverage JSON file name. Defaults to variant-asset-coverage.json.' },
  mdName: { type: 'string', description: 'Coverage Markdown file name. Defaults to variant-asset-coverage.md.' },
  quiet: { type: 'boolean', description: 'Suppress the summary lines on stdout.' },
} as const satisfies ParameterSchemaSpec

/** Validated operation arguments. */
export type Args = InferArgs<typeof parameters>

interface VariantInstance {
  current: string
  file: unknown
  md5: string
  pixels: PixelSize | null
  declared: unknown[] | null
}

interface ElementCoverage {
  sets: string[]
  declared: unknown[]
  rendered: unknown[]
  missing: unknown[]
  screens: Record<string, VariantInstance>
  anomalies: string[]
  slice_variants?: number
}

interface CoverageSummary {
  screens: number
  element_instances: number
  variant_instances: number
  distinct_variant_names: number
  declared_values: number
  rendered_values: number
  names_with_missing_state: number
  missing_state_values: number
  anomalies: Record<string, number>
  anomaly_names: Record<string, number>
}

interface CoverageData {
  generated_at: string
  root: string
  summary: CoverageSummary
  elements: Record<string, ElementCoverage>
  screens: Record<string, Record<string, { current: string; file: unknown }>>
  issues: Record<string, JsonObject[]>
}

/** A JSON number that Python would emit as a float (for example `1.0`). */
class PyFloat {
  constructor(readonly value: number) {}

  toJSON(): number {
    return this.value
  }
}

function isRecord(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asObject(value: unknown): JsonObject {
  return isRecord(value) ? value : {}
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function truthy(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0
  if (isRecord(value)) return Object.keys(value).length > 0
  return Boolean(value)
}

function asText(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === null || value === undefined) return ''
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value)
  return JSON.stringify(value)
}

function pyStringRepr(value: string): string {
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'"
  let out = quote
  for (const character of value) {
    if (character === '\\') out += '\\\\'
    else if (character === quote) out += `\\${quote}`
    else if (character === '\n') out += '\\n'
    else if (character === '\r') out += '\\r'
    else if (character === '\t') out += '\\t'
    else out += character
  }
  return out + quote
}

function pyRepr(value: unknown): string {
  if (value instanceof PyFloat) return pyFloatStr(value.value)
  if (Array.isArray(value)) return `[${value.map(pyRepr).join(', ')}]`
  if (typeof value === 'string') return pyStringRepr(value)
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (isRecord(value)) {
    return `{${Object.entries(value).map(([key, item]) => `${pyStringRepr(key)}: ${pyRepr(item)}`).join(', ')}}`
  }
  return JSON.stringify(value)
}

function pyStr(value: unknown): string {
  if (value instanceof PyFloat) return pyFloatStr(value.value)
  if (typeof value === 'string') return value
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  return pyRepr(value)
}

function pyFloatStr(value: number): string {
  if (!Number.isFinite(value)) return String(value)
  if (Number.isInteger(value)) return `${value}.0`
  return String(value)
}

function pyRound(value: number, digits: number): number {
  const factor = 10 ** digits
  const scaled = value * factor
  const floor = Math.floor(scaled)
  const diff = scaled - floor
  if (Math.abs(diff - 0.5) < 1e-9) {
    return (floor % 2 === 0 ? floor : floor + 1) / factor
  }
  return Math.round(scaled) / factor
}

function formatDateTime(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

function displayJoin(base: string, name: string): string {
  if (!base) return name
  return base.endsWith('/') || base.endsWith('\\') ? `${base}${name}` : `${base}${path.sep}${name}`
}

function isFile(target: string): boolean {
  try {
    return statSync(target).isFile()
  } catch (error) {
    // Missing paths are not files.
    void error
    return false
  }
}

function isDir(target: string): boolean {
  try {
    return statSync(target).isDirectory()
  } catch (error) {
    // Missing paths are not directories.
    void error
    return false
  }
}

function readJson(filePath: string): JsonObject {
  try {
    return asObject(JSON.parse(readFileSync(filePath, 'utf8')))
  } catch (error) {
    // Unreadable or malformed JSON contributes no data.
    void error
    return {}
  }
}

function md5Of(filePath: string): string {
  try {
    return createHash('md5').update(readFileSync(filePath)).digest('hex').slice(0, 8)
  } catch (error) {
    // Missing files contribute an empty digest.
    void error
    return ''
  }
}

function pngSize(filePath: string): PixelSize | null {
  try {
    const head = readFileSync(filePath).subarray(0, 24)
    if (head.length < 24) return null
    const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
    for (let index = 0; index < signature.length; index += 1) {
      if (head[index] !== signature[index]) return null
    }
    if (head[12] !== 0x49 || head[13] !== 0x48 || head[14] !== 0x44 || head[15] !== 0x52) return null
    return [head.readUInt32BE(16), head.readUInt32BE(20)]
  } catch (error) {
    // Unreadable or non-PNG files have no size.
    void error
    return null
  }
}

/**
 * Compare two PNG files by size. Pixel-level comparison is unavailable without Pillow,
 * so this preserves the original script's Pillow-missing path.
 * @param p1 - first PNG path.
 * @param p2 - second PNG path.
 * @returns differing-pixel ratio or `null`, plus both parsed sizes.
 */
function pixelDiff(p1: string, p2: string): [number | null, PixelSize | null, PixelSize | null] {
  const s1 = pngSize(p1)
  const s2 = pngSize(p2)
  if (s1 && s2 && (s1[0] !== s2[0] || s1[1] !== s2[1])) return [1.0, s1, s2]
  return [null, s1, s2]
}

function baseName(name: string): string {
  return STATE_SUFFIX_RE.test(name) ? name.replace(STATE_SUFFIX_RE, '').toLowerCase() : name.toLowerCase()
}

function belongsTo(value: string, elementName: string): boolean {
  const v = value.toLowerCase()
  const e = baseName(elementName)
  return Boolean(v && e && (v.startsWith(e) || e.startsWith(v)))
}

function sortValues(values: unknown[]): unknown[] {
  return [...values].sort((left, right) => {
    if (typeof left === 'number' && typeof right === 'number') return left - right
    if (typeof left === 'string' && typeof right === 'string') return left < right ? -1 : (left > right ? 1 : 0)
    const l = pyStr(left)
    const r = pyStr(right)
    return l < r ? -1 : (l > r ? 1 : 0)
  })
}

function sortedRecord<T>(record: Record<string, T>): Record<string, T> {
  const out: Record<string, T> = {}
  for (const [key, value] of Object.entries(record).sort(([left], [right]) => (left < right ? -1 : (left > right ? 1 : 0)))) {
    out[key] = value
  }
  return out
}

function manifestPaths(uiDir: string): string[] {
  if (!isDir(uiDir)) return []
  const manifests: string[] = []
  const domains = readdirSync(uiDir, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
    .map(entry => entry.name)
    .sort()
  for (const domain of domains) {
    const domainDir = path.join(uiDir, domain)
    let screens: string[]
    try {
      screens = readdirSync(domainDir, { withFileTypes: true })
        .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
        .map(entry => entry.name)
        .sort()
    } catch (error) {
      // Unreadable domain directories contribute no manifests.
      void error
      continue
    }
    for (const screen of screens) {
      const manifest = path.join(domainDir, screen, 'manifest.json')
      if (existsSync(manifest)) manifests.push(manifest)
    }
  }
  return manifests
}

function pushIssue(issues: Map<string, JsonObject[]>, key: string, item: JsonObject): void {
  const list = issues.get(key)
  if (list === undefined) {
    issues.set(key, [item])
    return
  }
  list.push(item)
}

function addAnomaly(element: ElementCoverage, key: string): void {
  if (!element.anomalies.includes(key)) element.anomalies.push(key)
}

function build(rootArg: string, cwd: string): CoverageData {
  const root = path.resolve(cwd, rootArg)
  const uiDir = path.join(root, 'ui')
  const screens: Record<string, Record<string, { current: string; file: unknown }>> = {}
  const elements: Record<string, ElementCoverage> = {}
  const issues = new Map<string, JsonObject[]>()
  let nInstances = 0
  let nVariantInstances = 0

  for (const manifestPath of manifestPaths(uiDir)) {
    const screenDir = path.relative(uiDir, path.dirname(manifestPath)).split(path.sep).join('/')
    const manifest = readJson(manifestPath)
    const els = asArray(manifest.elements).map(asObject)
    const pic = path.join(path.dirname(manifestPath), '图片')
    const siblingNames = new Set<string>()
    for (const element of els) {
      if (truthy(element.name)) siblingNames.add(asText(element.name))
    }
    const screenRecord: Record<string, { current: string; file: unknown }> = {}
    screens[screenDir] = screenRecord

    for (const element of els) {
      nInstances += 1
      const name = element.name
      if (!truthy(name)) continue
      const nameText = asText(name)
      const fname = element.file === undefined ? null : element.file
      const fp = truthy(fname) && fname !== 'None' ? path.join(pic, asText(fname)) : null
      const hasFile = fp !== null && isFile(fp)
      const px = hasFile ? pngSize(fp) : null
      const w = element.w
      const h = element.h

      // 尺寸异常（全部带图元素都查）
      if (hasFile && px !== null && truthy(w) && truthy(h)) {
        const wn = Number(w)
        const hn = Number(h)
        if ((px[0] !== wn * 2 || px[1] !== hn * 2) && (px[0] !== wn || px[1] !== hn)) {
          pushIssue(issues, 'size_mismatch', {
            screen: screenDir,
            element: nameText,
            file: fname,
            declared: [w, h],
            pixels: [px[0], px[1]],
            ratio: [new PyFloat(pyRound(px[0] / wn, 3)), new PyFloat(pyRound(px[1] / hn, 3))],
          })
        }
      }

      const variantRaw = element.variant
      if (!isRecord(variantRaw) || Object.keys(variantRaw).length === 0) continue
      const variant = variantRaw
      nVariantInstances += 1
      const declared = asArray(variant.all).filter(truthy)
      const currentRaw = variant.current
      const current = truthy(currentRaw) ? asText(currentRaw) : ''
      let elementCoverage = elements[nameText]
      if (elementCoverage === undefined) {
        elementCoverage = {
          sets: [],
          declared: [],
          rendered: [],
          missing: [],
          screens: {},
          anomalies: [],
        }
        elements[nameText] = elementCoverage
      }
      if (truthy(variant.set)) {
        const setName = asText(variant.set)
        if (!elementCoverage.sets.includes(setName)) elementCoverage.sets.push(setName)
      }
      for (const value of declared) {
        if (!elementCoverage.declared.includes(value)) elementCoverage.declared.push(value)
      }
      const inst: VariantInstance = {
        current,
        file: fname,
        md5: hasFile ? md5Of(fp) : '',
        pixels: px ? [px[0], px[1]] : null,
        declared: truthy(w) && truthy(h) ? [w, h] : null,
      }
      elementCoverage.screens[screenDir] = inst
      screenRecord[nameText] = { current, file: fname }
      if (hasFile && current && !elementCoverage.rendered.includes(current)) {
        elementCoverage.rendered.push(current)
      }

      // 变体元素无切图（隐藏节点留痕）
      if (!hasFile) {
        pushIssue(issues, 'no_slice', {
          screen: screenDir,
          element: nameText,
          current,
          declared,
        })
        addAnomaly(elementCoverage, 'no_slice')
      }

      // 串味：取值全部挂在别的元素名下
      const foreign = declared.filter(value => !belongsTo(asText(value), nameText))
      if (foreign.length > 0) {
        const sibs = sortValues([...new Set(
          [...siblingNames].filter(sibling =>
            sibling !== nameText && declared.some(value => asText(value).startsWith(sibling))),
        )])
        if (foreign.length === declared.length && sibs.length > 0) {
          pushIssue(issues, 'variant_foreign', {
            screen: screenDir,
            element: nameText,
            declared,
            siblings: sibs,
            set: variant.set === undefined ? null : variant.set,
          })
          addAnomaly(elementCoverage, 'variant_foreign')
        } else if (declared.some(value => !foreign.includes(value))) {
          pushIssue(issues, 'variant_mixed', {
            screen: screenDir,
            element: nameText,
            declared,
            foreign,
          })
          addAnomaly(elementCoverage, 'variant_mixed')
        }
      }
    }
  }

  // 缺图态 + 本帧冲突（跨帧汇总）
  for (const [name, elementCoverage] of Object.entries(elements)) {
    const renderedSet = new Set(elementCoverage.rendered)
    elementCoverage.missing = sortValues([...new Set(elementCoverage.declared)].filter(value => !renderedSet.has(value)))
    elementCoverage.rendered = sortValues([...renderedSet])
    elementCoverage.slice_variants = elementCoverage.rendered.length

    // 同一 current 取值 → 多个 md5，按像素差异分级
    const buckets = new Map<string, Array<[string, VariantInstance]>>()
    for (const [screenDir, inst] of Object.entries(elementCoverage.screens)) {
      if (!truthy(inst.file) || !inst.md5) continue
      const bucket = buckets.get(inst.current)
      if (bucket === undefined) buckets.set(inst.current, [[screenDir, inst]])
      else bucket.push([screenDir, inst])
    }
    for (const [current, items] of buckets) {
      if (new Set(items.map(([, inst]) => inst.md5)).size < 2) continue
      let worst: { pixel_diff: number; screens: [string, string]; pixels: [PixelSize | null, PixelSize | null] } | null = null
      for (let i = 0; i < items.length; i += 1) {
        for (let j = i + 1; j < items.length; j += 1) {
          const first = items[i]
          const second = items[j]
          if (first === undefined || second === undefined) continue
          const [s1, a] = first
          const [s2, b] = second
          if (a.md5 === b.md5) continue
          const p1 = path.join(uiDir, s1.split('/').join(path.sep), '图片', asText(a.file))
          const p2 = path.join(uiDir, s2.split('/').join(path.sep), '图片', asText(b.file))
          const [rawRatio, sz1, sz2] = pixelDiff(p1, p2)
          let ratio = rawRatio
          if (ratio === null) {
            ratio = sz1 && sz2 && (sz1[0] !== sz2[0] || sz1[1] !== sz2[1]) ? 1.0 : 0.0
          }
          if (worst === null || ratio > worst.pixel_diff) {
            worst = {
              pixel_diff: pyRound(ratio, 4),
              screens: [s1, s2],
              pixels: [sz1 ? [sz1[0], sz1[1]] : null, sz2 ? [sz2[0], sz2[1]] : null],
            }
          }
        }
      }
      if (worst !== null
        && (worst.pixel_diff >= STRONG_PIXEL_DIFF
          || (worst.pixels[0] !== null && worst.pixels[1] !== null
            && (worst.pixels[0][0] !== worst.pixels[1][0] || worst.pixels[0][1] !== worst.pixels[1][1])))) {
        pushIssue(issues, 'current_conflict', {
          element: name,
          current,
          screens: sortValues(items.map(([screenDir]) => screenDir)),
          pixel_diff: new PyFloat(worst.pixel_diff),
          pixels: worst.pixels,
        })
        addAnomaly(elementCoverage, 'current_conflict')
      }
    }
  }

  // 汇总
  const namesWithMissing = Object.entries(elements).filter(([, element]) => element.missing.length > 0)
  const declaredValues = new Set<unknown>()
  const renderedValues = new Set<unknown>()
  for (const element of Object.values(elements)) {
    for (const value of element.declared) declaredValues.add(value)
    for (const value of element.rendered) renderedValues.add(value)
  }
  const sortedIssueKeys = [...issues.keys()].sort()
  const anomalies: Record<string, number> = {}
  const anomalyNames: Record<string, number> = {}
  for (const key of sortedIssueKeys) {
    const list = issues.get(key) ?? []
    anomalies[key] = list.length
    anomalyNames[key] = new Set(list.map(item => pyStr(item.element))).size
  }
  const summary: CoverageSummary = {
    screens: Object.keys(screens).length,
    element_instances: nInstances,
    variant_instances: nVariantInstances,
    distinct_variant_names: Object.keys(elements).length,
    declared_values: declaredValues.size,
    rendered_values: renderedValues.size,
    names_with_missing_state: namesWithMissing.length,
    missing_state_values: Object.values(elements).reduce((total, element) => total + element.missing.length, 0),
    anomalies,
    anomaly_names: anomalyNames,
  }
  const sortedIssues: Record<string, JsonObject[]> = {}
  for (const key of sortedIssueKeys) {
    sortedIssues[key] = issues.get(key) ?? []
  }
  return {
    generated_at: formatDateTime(new Date()),
    root: rootArg.replace(/\\/g, '/'),
    summary,
    elements: sortedRecord(elements),
    screens: sortedRecord(screens),
    issues: sortedIssues,
  }
}

function formatIssueCell(value: unknown): string {
  if (value === undefined) return ''
  if (value === null) return 'None'
  return pyStr(value)
}

function pyJsonDumps(value: unknown, level = 0): string {
  if (value instanceof PyFloat) return pyFloatStr(value.value)
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') return String(value)
  if (typeof value === 'string') return JSON.stringify(value)
  const pad = ' '.repeat(level)
  const childPad = ' '.repeat(level + 1)
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]'
    const items = value.map(item => `${childPad}${pyJsonDumps(item, level + 1)}`)
    return `[\n${items.join(',\n')}\n${pad}]`
  }
  if (isRecord(value)) {
    const entries = Object.entries(value).filter(([, item]) => item !== undefined)
    if (entries.length === 0) return '{}'
    const items = entries.map(([key, item]) => `${childPad}${JSON.stringify(key)}: ${pyJsonDumps(item, level + 1)}`)
    return `{\n${items.join(',\n')}\n${pad}}`
  }
  return 'null'
}

function renderMd(data: CoverageData, maxRows = 200): string {
  const s = data.summary
  const lines: string[] = [
    '# 变体素材覆盖清单',
    '',
    `> 生成时间：${data.generated_at}　数据源：\`${data.root}\``,
    '',
    '> **口径**：切片按帧、按节点导出（`<元素名>.png`，不带态后缀）；元素的 `variant` 是'
      + '**状态语义**，不是素材清单。某个态只有在某张帧里被画出来（作为该帧 `current` 且有切片）才有图。',
    '',
    '## 总览',
    '',
    `- 屏 ${s.screens} / 元素实例 ${s.element_instances} / 带变体实例 ${s.variant_instances}`
      + ` / 变体元素名 ${s.distinct_variant_names}`,
    `- 声明取值 ${s.declared_values} / 有图取值 ${s.rendered_values}`
      + ` / **无图取值 ${s.declared_values - s.rendered_values}**`,
    `- **存在无图态的元素名 ${s.names_with_missing_state} / ${s.distinct_variant_names}**`
      + `（无图取值合计 ${s.missing_state_values} 条，含同一取值在多个元素名下重复计）`,
    '',
  ]

  if (Object.keys(s.anomalies).length > 0) {
    lines.push('## 异常计数', '', '| 类型 | 条数 | 涉及元素 |', '| --- | --- | --- |')
    for (const [key, count] of Object.entries(s.anomalies)) {
      lines.push(`| ${key} | ${count} | ${s.anomaly_names[key] ?? 0} |`)
    }
    lines.push('')
  }

  lines.push(
    '## 一、无图态（声明了但全库从未渲染）',
    '',
    '| 元素 | 变体集合 | 声明态 | 有图态 | 无图态 |',
    '| --- | --- | --- | --- | --- |',
  )
  const rows = Object.entries(data.elements).filter(([, element]) => element.missing.length > 0)
  for (const [name, element] of rows.slice(0, maxRows)) {
    lines.push(
      `| ${name} | ${element.sets.join('、')} | ${element.declared.length} | ${element.rendered.length} | `
      + `${element.missing.map(pyStr).join('、')} |`,
    )
  }
  if (rows.length > maxRows) {
    lines.push(`| … | | | | 其余 ${rows.length - maxRows} 个元素见 JSON |`)
  }
  lines.push('')

  const issueTable = (key: string, title: string, cols: string[]): void => {
    const items = data.issues[key] ?? []
    lines.push(`## ${title}`, '')
    if (items.length === 0) {
      lines.push('（无）', '')
      return
    }
    lines.push(`| ${cols.join(' | ')} |`)
    lines.push('|' + cols.map(() => ' --- |').join(''))
    for (const item of items.slice(0, maxRows)) {
      lines.push(`| ${cols.map(column => formatIssueCell(item[column])).join(' | ')} |`)
    }
    if (items.length > maxRows) {
      lines.push(`| … 其余 ${items.length - maxRows} 条见 JSON |${' |'.repeat(cols.length - 1)}`)
    }
    lines.push('')
  }

  issueTable('variant_foreign', '二、变体取值挂在别的元素名下（串味，需澄清）',
    ['element', 'declared', 'siblings', 'screen'])
  issueTable('current_conflict', '三、本帧取值相同但切图显著不同（本帧声明不可信）',
    ['element', 'current', 'pixel_diff', 'screens'])
  issueTable('size_mismatch', '四、切图尺寸不是声明尺寸的 2 倍（导出/声明异常）',
    ['screen', 'element', 'declared', 'pixels', 'ratio'])
  issueTable('no_slice', '五、带变体但无切图（设计稿隐藏节点）',
    ['screen', 'element', 'current'])

  lines.push(
    '## 六、用法',
    '',
    '- 取图规则：某态要取图，只能去「该屏 `current` = 该态」的屏目录里找同名 `<元素名>.png`；查不到 = 无图。',
    '- 无图态的处理：按设计自有配色重着色 / 自绘叠层 / 登记返修（见 LVGL 还原技能 `ue-state-coverage.md`）。',
    '- 下游勿再用 md5 猜态：直接读本清单 JSON 的 `elements.<名>.rendered` / `missing`。',
    '',
  )
  return lines.join('\n')
}

/**
 * Run the variant asset coverage operation.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, log lines, optional coverage data.
 */
// oxlint-disable-next-line typescript/require-await -- async is required by the script module contract.
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const rootArg = args.root ?? 'project/inputs/parsed_ui_ue'
  const outArg = args.out ?? 'project/inputs/extracted/uiue'
  const jsonName = args.jsonName ?? 'variant-asset-coverage.json'
  const mdName = args.mdName ?? 'variant-asset-coverage.md'
  const quiet = args.quiet ?? false
  const lines: string[] = []
  try {
    const root = path.resolve(ctx.cwd, rootArg)
    if (!isDir(path.join(root, 'ui'))) {
      return { exitCode: 2, output: `ui 目录不存在: ${rootArg}/ui` }
    }
    const data = build(rootArg, ctx.cwd)
    const outDir = path.resolve(ctx.cwd, outArg)
    mkdirSync(outDir, { recursive: true })
    const jsonPath = path.join(outDir, jsonName)
    const mdPath = path.join(outDir, mdName)
    writeFileSync(jsonPath, `${pyJsonDumps(data)}\n`, 'utf8')
    writeFileSync(mdPath, `${renderMd(data)}\n`, 'utf8')
    if (!quiet) {
      const s = data.summary
      lines.push(
        `[variant-coverage] 屏 ${s.screens} / 变体元素 ${s.distinct_variant_names} / `
        + `无图态元素 ${s.names_with_missing_state} / 异常 `
        + Object.entries(s.anomalies).map(([key, count]) => `${key}=${count}`).join('、'),
      )
      lines.push(`  → ${displayJoin(outArg, jsonName)}`)
      lines.push(`  → ${displayJoin(outArg, mdName)}`)
    }
    return { exitCode: 0, output: lines.join('\n'), data }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    lines.push(message)
    return { exitCode: 1, output: lines.join('\n') }
  }
}
