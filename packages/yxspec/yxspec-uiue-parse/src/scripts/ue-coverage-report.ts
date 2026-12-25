/**
 * Report UE information coverage: how much MasterGo provides, how much the UE documents use, and which elements have no MasterGo basis.
 * @module @deepseek-ai/dsh-yxspec-uiue-parse/src/scripts/ue-coverage-report
 */

import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from './types.ts'

const STATIC_RE = /(?:^|_)(bg|bgd|mask|shadow|line|divider)(?:_|\d|$)|背景|遮罩|装饰/i
const STATUS_RE = /^qt_(?:icon_)?i?status_|^qt_status_time$|^qt_\d{1,2}:\d{2}$/i
const ALIAS_RE = /\*\*同构主屏\*\*：\[[^\]]+\]\(([^)]+)\)/

type JsonObject = Record<string, unknown>

/** Model-facing description. */
export const description = 'Generate the UE information coverage report from parsed UIUE artifacts, listing per-screen element, note, variant, and gap counts.'

/** Operation parameters. */
export const parameters = {
  root: { type: 'string', description: 'Path to the parsed_ui_ue directory. Defaults to project/inputs/parsed_ui_ue.' },
  out: { type: 'string', description: 'Path of the Markdown report to write. Defaults to project/traceability/uiue-parse/ue-coverage.md.' },
} as const satisfies ParameterSchemaSpec

/** Validated operation arguments. */
export type Args = InferArgs<typeof parameters>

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

function pyStr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  return JSON.stringify(value)
}

function jl(filePath: string): JsonObject {
  try {
    return asObject(JSON.parse(readFileSync(filePath, 'utf8')))
  } catch (error) {
    // Unreadable or malformed JSON contributes no data.
    void error
    return {}
  }
}

function rd(filePath: string): string {
  try {
    return readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n')
  } catch (error) {
    // Missing documents contribute empty text.
    void error
    return ''
  }
}

function getByKey(record: JsonObject, key: unknown): unknown {
  if (typeof key !== 'string') return undefined
  return Object.hasOwn(record, key) ? record[key] : undefined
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

function ueMarkdownFiles(root: string): string[] {
  const ueDir = path.join(root, 'ue')
  if (!isDir(ueDir)) return []
  const files: string[] = []
  const domains = readdirSync(ueDir, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
    .map(entry => entry.name)
    .sort()
  for (const domain of domains) {
    const domainDir = path.join(ueDir, domain)
    let names: string[]
    try {
      names = readdirSync(domainDir)
    } catch (error) {
      // Unreadable domain directories contribute no documents.
      void error
      continue
    }
    for (const name of names.filter(entry => entry.endsWith('.md') && !entry.startsWith('.')).sort()) {
      files.push(path.join(domainDir, name))
    }
  }
  return files
}

/**
 * Run the coverage report operation.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, log lines, optional structured data.
 */
// oxlint-disable-next-line typescript/require-await -- async is required by the script module contract.
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const rootArg = args.root ?? 'project/inputs/parsed_ui_ue'
  const outArg = args.out ?? 'project/traceability/uiue-parse/ue-coverage.md'
  const lines: string[] = []
  try {
    const root = path.resolve(ctx.cwd, rootArg)
    const outPath = path.resolve(ctx.cwd, outArg)
    const rows: Array<Array<string | number>> = []
    const gapsAll: Array<[string, string[]]> = []
    const tot = { el: 0, note: 0, var2: 0, var1: 0, text: 0, gap: 0 }

    for (const ue of ueMarkdownFiles(root)) {
      const base = path.basename(ue)
      const parent = path.basename(path.dirname(ue))
      if (base.startsWith('_') || parent.startsWith('_')) continue
      const qa = parent
      const name = base.slice(0, -3)
      let txt = rd(ue)
      const alias = ALIAS_RE.exec(txt)
      if (alias !== null) {
        txt += rd(path.normalize(path.join(path.dirname(ue), alias[1] ?? '')))
      }
      const dir = path.join(root, 'ui', qa, name)
      const elements = asArray(jl(path.join(dir, 'manifest.json')).elements).map(asObject)
      const nj = jl(path.join(dir, 'note_join.json'))
      const elementNotes = asObject(nj.element_notes)
      const noted = new Set<unknown>()
      for (const element of elements) {
        const nodeId = element.nodeId
        if (truthy(getByKey(elementNotes, nodeId))) noted.add(nodeId)
      }
      const nEl = elements.length
      const nNote = noted.size
      const v2 = elements.filter((element) => {
        const variant = asObject(element.variant)
        return asArray(variant.all).length >= 2
      }).length
      const v1 = elements.filter((element) => {
        const variant = element.variant
        return truthy(variant) && asArray(asObject(variant).all).length < 2
      }).length
      const nText = elements.filter(element => element.type === 'TEXT').length
      const gaps: string[] = []
      for (const element of elements) {
        const nm = typeof element.name === 'string' ? element.name : ''
        if (noted.has(element.nodeId) || truthy(element.variant) || element.type === 'TEXT') continue
        if (STATIC_RE.test(nm) || STATUS_RE.test(nm)) continue
        gaps.push(nm)
      }
      const vtags: string[] = []
      for (const element of elements) {
        if (!truthy(element.variant)) continue
        const nm = typeof element.name === 'string' ? element.name : ''
        if (STATUS_RE.test(nm)) continue
        const variant = asObject(element.variant)
        const all = asArray(variant.all).map(pyStr).join('/')
        vtags.push(`〔变体：${pyStr(variant.set)}｜本帧：${pyStr(variant.current)}｜全部：${all}〕`)
      }
      const uniqueVtags = new Set(vtags)
      let vOk = 0
      for (const tag of uniqueVtags) {
        if (txt.includes(tag)) vOk += 1
      }
      rows.push([
        name,
        nEl,
        nNote,
        v2,
        v1,
        nText,
        gaps.length,
        asArray(nj.screen_notes).length,
        asArray(nj.unmatched).length,
        `${vOk}/${uniqueVtags.size}`,
      ])
      gapsAll.push([name, gaps])
      tot.el += nEl
      tot.note += nNote
      tot.var2 += v2
      tot.var1 += v1
      tot.text += nText
      tot.gap += gaps.length
    }

    const out: string[] = [
      '# UE 信息覆盖报告',
      '',
      '> 本技能不设澄清、UE 正文不放占位；缺口只在此呈现。「无依据元素」= 既无设计注、也无变体状态、也不是文本/静态装饰/状态栏公共件的元素：'
        + 'UE 对它们只能陈述名称与所属区域，其行为 MasterGo 未给出。',
      '',
      `合计：元素 ${tot.el}；带设计注 ${tot.note}；变体≥2 态 ${tot.var2}；变体仅 1 态 ${tot.var1}；文本 ${tot.text}；**无依据元素 ${tot.gap}**`,
      '',
      '| 屏 | 元素 | 带设计注 | 变体≥2态 | 变体仅1态 | 文本 | 无依据 | 屏级备注 | 错挂备注 | 变体已落 |',
      '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ]
    for (const row of rows) {
      out.push(`| ${row.map(pyStr).join(' | ')} |`)
    }
    out.push('', '## 无依据元素明细', '')
    for (const [name, gaps] of gapsAll) {
      if (gaps.length > 0) {
        out.push(`- **${name}**（${gaps.length}）：${gaps.slice(0, 30).join('、')}${gaps.length > 30 ? ' …' : ''}`)
      }
    }
    mkdirSync(path.dirname(outPath) || '.', { recursive: true })
    writeFileSync(outPath, `${out.join('\n')}\n`, 'utf8')
    lines.push(`[coverage] ${rows.length} 屏 / 元素 ${tot.el} / 带设计注 ${tot.note} / 变体≥2态 ${tot.var2} / 无依据 ${tot.gap} → ${outArg}`)
    return { exitCode: 0, output: lines.join('\n'), data: { screens: rows.length, totals: tot } }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    lines.push(message)
    return { exitCode: 1, output: lines.join('\n') }
  }
}
