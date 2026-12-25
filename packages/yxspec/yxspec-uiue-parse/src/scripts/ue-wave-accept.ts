/**
 * Machine-check UE documents against the five-section template and variant asset coverage.
 * @module @deepseek-ai/dsh-yxspec-uiue-parse/src/scripts/ue-wave-accept
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from './types.ts'

const SECTIONS = ['## 一、界面分区', '## 二、可见元素', '## 三、显示条件', '## 四、用户操作', '## 五、界面跳转']
const LEGACY: Array<[RegExp, string]> = [
  [/^## 七、溯源/m, '残留「七、溯源」'],
  [/^## 八、/m, '残留「八、元素动态与状态说明」'],
  [/^## 待确认/m, '残留「## 待确认」章'],
  [/^```/m, '残留 ASCII 布局图 / 代码块'],
  [/\| 元素id \||UE_P\d+_\d+(?:_\d+)?_e\d{3}/, '残留元素 id 列 / id 引用'],
  [/待澄清|(?<!〔)(?<!命名)待确认(?![〕：])/, '正文裸「待澄清/待确认」字样（未定事实须用规范标记〔待确认〕包裹）'],
]
const ALIAS_RE = /\*\*同构主屏\*\*：\[[^\]]+\]\(([^)]+)\)/

type JsonObject = Record<string, unknown>

/** Model-facing description. */
export const description = 'Accept UE documents against the five-section template, element coverage, variant markers, design notes, links, and variant asset coverage.'

/** Operation parameters. */
export const parameters = {
  root: { type: 'string', description: 'Path to the parsed_ui_ue directory. Defaults to project/inputs/parsed_ui_ue.' },
  dom: { type: 'string', description: 'Comma-separated domain directory names to accept; all domains when omitted.' },
  coverage: { type: 'string', description: 'Variant asset coverage JSON path. Defaults to project/inputs/extracted/uiue/variant-asset-coverage.json.' },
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
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  return pyRepr(value)
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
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

function isFile(target: string): boolean {
  try {
    return statSync(target).isFile()
  } catch (error) {
    // Missing paths are not files.
    void error
    return false
  }
}

function readText(filePath: string): string {
  return readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n')
}

function jload(filePath: string): JsonObject {
  try {
    return asObject(JSON.parse(readFileSync(filePath, 'utf8')))
  } catch (error) {
    // Unreadable or malformed JSON contributes no data.
    void error
    return {}
  }
}

function commonTxt(root: string): string {
  try {
    return readText(path.join(root, 'ue', '_公共', '状态栏.md'))
  } catch (error) {
    // The shared status-bar document is optional.
    void error
    return ''
  }
}

function section(text: string, title: string): string {
  const match = new RegExp(`^## ${escapeRegExp(title)}\\n([\\s\\S]*?)(?=^## |(?![^]))`, 'm').exec(text)
  return match ? (match[1] ?? '') : ''
}

function fold(value: unknown): string {
  return asText(value).replace(/\r?\n/g, ' ')
}

function accept(
  root: string,
  screenPath: string,
  errors: Map<string, string[]>,
  warnings: string[],
  coverage: JsonObject | null,
): void {
  const name = path.basename(screenPath).slice(0, -3)
  const domCode = name.slice(0, 2)
  const qa = path.basename(path.dirname(screenPath))
  const txt = readText(screenPath)
  let err = errors.get(name)
  if (err === undefined) {
    err = []
    errors.set(name, err)
  }
  const ma = ALIAS_RE.exec(txt)
  let canonTxt = ''

  // A 结构
  if (ma !== null) {
    const cp = path.normalize(path.join(path.dirname(screenPath), ma[1] ?? ''))
    if (!existsSync(cp)) {
      err.push(`同构主屏链接失效: ${ma[1]}`)
    } else {
      canonTxt = readText(cp)
    }
    if (!txt.includes('## 本屏差异')) err.push('别名文档缺「## 本屏差异」')
  } else {
    const pos = SECTIONS.map(item => txt.indexOf(item))
    for (const item of SECTIONS) {
      if (txt.indexOf(item) < 0) err.push(`缺节 ${item}`)
    }
    const allPresent = pos.every(index => index >= 0)
    const ordered = pos.every((value, index) => index === 0 || (pos[index - 1] ?? 0) <= value)
    if (allPresent && !ordered) err.push('章节顺序错乱')
  }
  if (!txt.slice(0, 800).includes(`UE_P${domCode}_`)) err.push('页头无 UE_P 标识')
  const md = /本屏 (\d+) 元素单元/.exec(txt.slice(0, 800))
  if (md === null) err.push('页头无「本屏 N 元素单元」')
  if (/\[([^\]]+-澄清\.md)\]\(([^)]+)\)/.test(txt)) {
    err.push('残留澄清链接（澄清子系统已撤销，须删除页头/页脚澄清链接）')
  }

  // B 元素覆盖
  const man = asArray(jload(path.join(root, 'ui', qa, name, 'manifest.json')).elements).map(asObject)
  let sec2 = section(ma !== null ? canonTxt : txt, '二、可见元素')
  if (ma !== null) sec2 += section(txt, '二、可见元素')
  if (md !== null && man.length > 0 && Number(md[1]) !== man.length) {
    err.push(`页头元素数 ${md[1]} != manifest ${man.length}`)
  }
  const miss = [...new Set(
    man
      .filter(element => truthy(element.name) && !sec2.includes(asText(element.name)))
      .map(element => asText(element.name)),
  )].sort()
  if (miss.length > 0) {
    err.push(`§二 未覆盖 manifest 元素 ${miss.length} 个: ${miss.slice(0, 6).join('、')}`)
  }

  // B2 组件变体状态（MasterGo 一手数据）：manifest 里带 variant 的元素，其变体集合/本帧取值/全部取值须以逐字标记
  const vtags = new Set<string>()
  for (const element of man) {
    const v = element.variant
    if (!truthy(v)) continue
    const elementName = asText(element.name)
    if (/^qt_(?:icon_)?i?status_|^qt_i?status_/.test(elementName)) continue
    const variant = asObject(v)
    const all = asArray(variant.all).map(pyStr).join('/')
    vtags.add(`〔变体：${pyStr(variant.set)}｜本帧：${pyStr(variant.current)}｜全部：${all}〕`)
  }
  const vpool = txt + canonTxt
  const vpoolN = vpool.replace(/\s*\/\s*/g, '/')
  const vmiss = [...vtags].filter(tag => !vpool.includes(tag) && !vpoolN.includes(tag)).sort()
  if (vmiss.length > 0) {
    err.push(`变体状态未落 ${vmiss.length} 条: ${vmiss[0] ?? ''}${vmiss.length > 1 ? ' …' : ''}`)
  }

  // H 变体素材一致性
  const foreign: string[] = []
  const names = man.filter(element => truthy(element.name)).map(element => asText(element.name))
  for (const element of man) {
    const v = asObject(element.variant)
    const nm = asText(element.name)
    const declared = asArray(v.all).filter(truthy)
    if (declared.length === 0 || !nm) continue
    const base = nm.replace(/_\d+$/, '').toLowerCase()
    if (declared.some((value) => {
      const lower = asText(value).toLowerCase()
      return lower.startsWith(base) || base.startsWith(lower)
    })) continue
    if (names.some(other => other && other !== nm && declared.some(value => asText(value).startsWith(other)))) {
      if (vpool.includes(`〔变体：${nm}｜`)) foreign.push(nm)
    }
  }
  if (foreign.length > 0 && !txt.includes('〔待确认：')) {
    err.push(`变体取值挂在别的元素名下但无〔待确认〕: ${[...new Set(foreign)].sort().slice(0, 4).join('、')}`)
  }
  if (coverage !== null && Object.keys(coverage).length > 0) {
    const screenKey = `${qa}/${name}`
    const issues = asObject(coverage.issues)
    const conflicts = [...new Set(
      asArray(issues.current_conflict)
        .map(asObject)
        .filter(item => asArray(item.screens).includes(screenKey))
        .map(item => asText(item.element)),
    )].sort()
    if (conflicts.length > 0) {
      warnings.push(`${name}: 本帧取值与切图冲突（人工核对/补〔待确认〕）: ${conflicts.slice(0, 4).join('、')}`)
    }
    for (const item of asArray(issues.size_mismatch).map(asObject)) {
      if (item.screen === screenKey) {
        warnings.push(`${name}: 切图尺寸非声明 2 倍 ${pyStr(item.element)} ${pyStr(item.declared)}→${pyStr(item.pixels)}`)
      }
    }
  }

  // C 设计注
  const nj = jload(path.join(root, 'ui', qa, name, 'note_join.json'))
  const pool = txt + canonTxt + commonTxt(root)
  const poolF = fold(pool)
  const noteTexts = new Set<string>()
  for (const notes of Object.values(asObject(nj.element_notes))) {
    for (const item of asArray(notes).map(asObject)) {
      if (typeof item.text === 'string') noteTexts.add(item.text)
    }
  }
  for (const item of [...noteTexts].sort()) {
    if (!pool.includes(`〔设计注：${item}〕`) && !poolF.includes(`〔设计注：${fold(item)}〕`)) {
      err.push(`设计注未落: ${item}`)
    }
  }
  for (const rawItem of asArray(nj.screen_notes)) {
    const item = asText(rawItem)
    const fi = fold(item)
    if (!pool.includes(`〔设计注：${item}〕`) && !pool.includes(`\`${item}\``) && !pool.includes(item)
      && !poolF.includes(`〔设计注：${fi}〕`) && !poolF.includes(fi)) {
      err.push(`屏级备注未照录: ${item}`)
    }
  }
  if (truthy(nj.unmatched) && !txt.includes('〔待确认：') && !txt.includes('〔待确认〕')) {
    err.push('有 unmatched 备注但正文无〔待确认：冲突说明〕登记')
  }
  if (txt.includes('〔待确认〕')) {
    err.push('泛泛〔待确认〕占位已作废：MasterGo 没写的不写；数据冲突才用〔待确认：<冲突>〕')
  }

  // D 骨架残留
  if (txt.includes('🟨')) err.push('残留 🟨')
  if (txt.includes('（待填）') || txt.includes('<一句话界面说明>')) err.push('残留骨架占位')

  // E 动态铁律
  for (const match of txt.matchAll(/^\|.*\|\s*\*{0,2}动态（[^）*]*）\*{0,2}\s*\|\s*$/gm)) {
    err.push(`动态仅标签: ${match[0].slice(0, 60)}`)
  }

  // F 关联 UI 链
  const mu = /\[([^\]]+)\]\((\.\.\/\.\.\/ui\/[^)]+\.md)\)/.exec(txt)
  if (mu === null) {
    err.push('页头无关联 UI 链接')
  } else if (!existsSync(path.normalize(path.join(path.dirname(screenPath), mu[2] ?? '')))) {
    err.push(`关联 UI 链接失效: ${mu[2]}`)
  }

  // G 旧结构残留
  for (const [rx, message] of LEGACY) {
    if (rx.test(txt)) err.push(message)
  }
  if (err.length === 0) errors.delete(name)
}

/**
 * Run the UE wave acceptance operation.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, log lines, optional structured data.
 */
// oxlint-disable-next-line typescript/require-await -- async is required by the script module contract.
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const rootArg = args.root ?? 'project/inputs/parsed_ui_ue'
  const domArg = args.dom ?? ''
  const coverageArg = args.coverage ?? 'project/inputs/extracted/uiue/variant-asset-coverage.json'
  const lines: string[] = []
  try {
    const root = path.resolve(ctx.cwd, rootArg)
    const ue = path.join(root, 'ue')
    if (!isDir(ue)) {
      return { exitCode: 2, output: `ue 目录不存在: ${rootArg}/ue` }
    }
    const coveragePath = path.resolve(ctx.cwd, coverageArg)
    const coverage = coverageArg && isFile(coveragePath) ? jload(coveragePath) : null
    if (coverage === null) {
      lines.push(`[warn] 未找到覆盖清单 ${coverageArg}，H2/H3 跳过（先跑 ue_variant_asset_coverage.py）`)
    }
    const doms = domArg
      ? domArg.split(',')
      : readdirSync(ue, { withFileTypes: true })
        .filter(entry => entry.isDirectory() && !entry.name.startsWith('_'))
        .map(entry => entry.name)
        .sort()
    const errors = new Map<string, string[]>()
    const warnings: string[] = []
    let n = 0
    for (const qa of doms) {
      const domainDir = path.join(ue, qa.trim())
      let names: string[]
      try {
        names = readdirSync(domainDir).filter(entry => entry.endsWith('.md') && !entry.startsWith('.')).sort()
      } catch (error) {
        // Missing or unreadable domain directories contribute no screens.
        void error
        names = []
      }
      for (const name of names) {
        if (name.startsWith('_')) continue
        accept(root, path.join(domainDir, name), errors, warnings, coverage)
        n += 1
      }
    }
    const bad = [...errors.values()].reduce((total, errs) => total + errs.length, 0)
    lines.push(`验收 ${n} 屏 / 问题 ${bad} 处 / 涉及 ${errors.size} 屏`)
    const sortedErrors = [...errors.entries()].sort(([left], [right]) => (left < right ? -1 : (left > right ? 1 : 0)))
    for (const [name, errs] of sortedErrors) {
      for (const message of errs) lines.push(`  ✗ ${name}: ${message}`)
    }
    if (warnings.length > 0) {
      lines.push(`告警 ${warnings.length} 处（不判失败，逐条见 variant-asset-coverage.md）`)
      for (const warning of warnings) lines.push(`  ⚠ ${warning}`)
    }
    return {
      exitCode: errors.size > 0 ? 1 : 0,
      output: lines.join('\n'),
      data: { screens: n, errors: errors.size, warnings },
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    lines.push(message)
    return { exitCode: 1, output: lines.join('\n') }
  }
}
