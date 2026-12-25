/**
 * Rebuild the UIUE index documents and clean up leftover paths after a rename.
 * @module @deepseek-ai/dsh-yxspec-uiue-parse/src/scripts/mg-index-rebuild
 */

import { readdirSync, readFileSync, renameSync, rmdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from './types.ts'

const DEFAULT_ROOT = 'project/inputs/parsed_ui_ue'

/** Model-facing description of the index rebuild operation. */
export const description = 'Rebuild UIUE index documents and clean up leftover paths after a rename.'

/** Operation parameters mirroring the original CLI flags. */
export const parameters = {
  root: {
    type: 'string',
    description: `UIUE artifact root (default: ${DEFAULT_ROOT}).`,
  },
  apply: {
    type: 'boolean',
    description: 'When true, rename files and write the regenerated index documents.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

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

/** Whether a JSON value is a plain object record. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Python's repr for a string, used to reproduce list and dictionary log messages. */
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

/** Python's repr for a list of strings. */
function pyListRepr(values: readonly string[]): string {
  return `[${values.map(pyReprString).join(', ')}]`
}

/** Python's repr for a counter dictionary. */
function pyCounterRepr(values: ReadonlyMap<string, number>): string {
  const entries = [...values.entries()].map(([key, count]) => `${pyReprString(key)}: ${count}`)
  return `{${entries.join(', ')}}`
}

/** Compare two strings by code point, matching Python's tuple sorting. */
function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

/** Compare two domain/deliverable path pairs. */
function comparePair(left: readonly [string, string], right: readonly [string, string]): number {
  return compareText(left[0], right[0]) || compareText(left[1], right[1])
}

/** Return an array field, treating absent or non-array values as empty. */
function arrayOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

/** Split on the first separator only, matching Python's `str.split(sep, 1)`. */
function splitOnce(value: string, separator: string): string[] {
  const index = value.indexOf(separator)
  if (index < 0) return [value]
  return [value.slice(0, index), value.slice(index + separator.length)]
}

/** Load name_map entries keyed by deliverable. */
function loadNameMap(path: string): Map<string, Record<string, unknown>> {
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
  const entries = new Map<string, Record<string, unknown>>()
  if (!isRecord(parsed) || !Array.isArray(parsed.screens)) return entries
  for (const item of parsed.screens) {
    if (isRecord(item) && typeof item.deliverable === 'string') {
      entries.set(item.deliverable, item)
    }
  }
  return entries
}

/**
 * Run the index rebuild operation.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, log lines, and no structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const lines: string[] = []
  const log = (line: string): void => {
    lines.push(line)
  }
  try {
    const root = resolve(ctx.cwd, args.root ?? DEFAULT_ROOT)
    const apply = args.apply ?? false

    // Step 1: rename inner markdown files to match their deliverable directory.
    const fixed: [string, string][] = []
    const uiRoot = join(root, 'ui')
    for (const dom of readdirSync(uiRoot).sort()) {
      const domainDir = join(uiRoot, dom)
      if (!isDirectory(domainDir)) continue
      for (const deliv of readdirSync(domainDir).sort()) {
        const screenDir = join(domainDir, deliv)
        if (!isDirectory(screenDir)) continue
        const wanted = `${deliv}.md`
        const markdown = readdirSync(screenDir).filter(name => name.endsWith('.md'))
        if (markdown.includes(wanted)) continue
        const only = markdown[0]
        if (markdown.length === 1 && only !== undefined) {
          fixed.push([join(screenDir, only), join(screenDir, wanted)])
        } else {
          log(`   ⚠ ${dom}/${deliv} 内层 md 异常：${pyListRepr(markdown)}`)
        }
      }
    }
    for (const [source, target] of fixed) {
      if (apply) renameSync(source, target)
    }
    log(`[index] 内层 md 改名 ${fixed.length}`)

    // Step 2: remove empty domain directories.
    const removed: string[] = []
    for (const sub of ['ui', 'ue']) {
      const base = join(root, sub)
      if (!isDirectory(base)) continue
      for (const dom of readdirSync(base).sort()) {
        const directory = join(base, dom)
        if (isDirectory(directory) && readdirSync(directory).length === 0) {
          removed.push(directory)
          if (apply) rmdirSync(directory)
        }
      }
    }
    log(`[index] 空域目录删除 ${removed.length}：${pyListRepr(removed.map(item => relative(root, item)))}`)

    // Step 3: scan the actual artifact layout.
    const screens: [string, string][] = []
    const stray: string[] = []
    for (const dom of readdirSync(join(root, 'ui')).sort()) {
      const domainDir = join(root, 'ui', dom)
      if (!isDirectory(domainDir)) continue
      if (dom.startsWith('_')) {
        stray.push(`ui/${dom}`)
        continue
      }
      for (const deliv of readdirSync(domainDir).sort()) {
        if (isDirectory(join(domainDir, deliv))) screens.push([dom, deliv])
      }
    }
    if (stray.length > 0) {
      log(`   ⚠ 契约禁止的目录（源脚本遗留，未计屏）：${pyListRepr(stray)}`)
    }

    // Component slice frames and isomorphic aliases come from optional traceability manifests.
    const trace = join(root, '..', '..', 'traceability', 'uiue-parse')
    const loadTrace = (fileName: string): Record<string, unknown> => {
      try {
        const parsed: unknown = JSON.parse(readFileSync(join(trace, fileName), 'utf8'))
        return isRecord(parsed) ? parsed : {}
      } catch (error) {
        // Missing or malformed traceability manifests mean no registration.
        void error
        return {}
      }
    }
    const fragHost = new Map<string, [string, string]>()
    for (const raw of arrayOf(loadTrace('ue-fragments.json').fragments)) {
      if (!isRecord(raw)) continue
      if (!raw.host) continue
      const screenParts = splitOnce(String(raw.screen ?? ''), '/')
      const hostParts = splitOnce(String(raw.host), '/')
      fragHost.set(JSON.stringify(screenParts), [hostParts[0] ?? '', hostParts[1] ?? ''])
    }
    const aliasOf = new Map<string, [string, string]>()
    for (const raw of arrayOf(loadTrace('ue-aliases.json').aliases)) {
      if (!isRecord(raw)) continue
      const canonicalParts = splitOnce(String(raw.canonical ?? ''), '/')
      const canonical: [string, string] = [canonicalParts[0] ?? '', canonicalParts[1] ?? '']
      for (const member of arrayOf(raw.members)) {
        aliasOf.set(JSON.stringify(splitOnce(String(member), '/')), canonical)
      }
    }

    const ueScreens = screens.filter(screen => !fragHost.has(JSON.stringify(screen)))
    const byDomain = new Map<string, number>()
    for (const [dom] of screens) {
      byDomain.set(dom, (byDomain.get(dom) ?? 0) + 1)
    }
    const nameMap = new Map<string, Record<string, unknown>>()
    for (const candidate of [
      join(trace, 'corpus', '_meta', 'name_map.json'),
      join(dirname(root), 'extracted', 'uiue', 'name_map.json'),
    ]) {
      if (!isFile(candidate)) continue
      for (const [key, value] of loadNameMap(candidate)) {
        if (!nameMap.has(key)) nameMap.set(key, value)
      }
      break
    }
    const pubUe = isFile(join(root, 'ue', '_公共', '状态栏.md'))
    log(`[index] 实况：${screens.length} 帧（UE ${ueScreens.length} 份，组件切片帧 ${fragHost.size}，同构别名 ${aliasOf.size}）/ ${byDomain.size} 域 ${pyCounterRepr(byDomain)}`)

    const sortedScreens = [...screens].sort(comparePair)

    // Step 4: regenerate 总览.md.
    const overview: string[] = [
      `# UIUE 分屏总览（${screens.length} 帧 · UE ${ueScreens.length} 份 · ${byDomain.size} 域）`,
      '> 结构识别：`qa_` 容器(域) / `qb_` 单屏 / `qt_` 元素（前缀驱动）；命名 = `<域NN>-<屏NN><名>`，**名取 `qb_` 层名、号取本屏紧邻备注**（无备注则按域内出现序）。**无 `ui/_common/`**（共用元素机制已取消）。',
    ]
    if (pubUe) {
      overview.push('> 公共件：[状态栏](./ue/_公共/状态栏.md)（逐屏 ue §二 只折叠一行）。')
    }
    if (fragHost.size > 0) {
      overview.push(`> 组件切片帧（0 元素，${fragHost.size} 个）不单独出 ue，并入宿主屏 ue §二「叠加部件」。`)
    }
    overview.push(
      '',
      '## 域总表',
      '',
      '| 域 | 帧数 | UE 份数 | UI | UE |',
      '| --- | --- | --- | --- | --- |',
    )
    for (const dom of [...byDomain.keys()].sort()) {
      const ueCount = ueScreens.filter(([screenDomain]) => screenDomain === dom).length
      overview.push(`| ${dom} | ${byDomain.get(dom) ?? 0} | ${ueCount} | [ui](./ui/${dom}) | [ue](./ue/${dom}) |`)
    }
    overview.push(
      '',
      '## 逐屏索引',
      '',
      '| 交付名 | 域 | UI | UE | 备注 |',
      '| --- | --- | --- | --- | --- |',
    )
    for (const [dom, deliv] of sortedScreens) {
      let note = ''
      const entry = nameMap.get(deliv)
      if (entry && entry.anno) {
        note = String(entry.anno).replaceAll('|', '/')
      }
      let ueCell = `[UE](./ue/${dom}/${deliv}.md)`
      const host = fragHost.get(JSON.stringify([dom, deliv]))
      if (host !== undefined) {
        ueCell = `部件→[${host[1]}](./ue/${host[0]}/${host[1]}.md)`
        note = `组件切片（0 元素），并入宿主屏 ue §二；${note}`.replace(/；+$/, '')
      } else {
        const canonical = aliasOf.get(JSON.stringify([dom, deliv]))
        if (canonical !== undefined) {
          note = `${note ? `${note}；` : ''}同构→[${canonical[1]}](./ue/${canonical[0]}/${canonical[1]}.md)`
        }
      }
      overview.push(`| ${deliv} | ${dom} | [UI](./ui/${dom}/${deliv}/${deliv}.md) | ${ueCell} | ${note} |`)
    }
    overview.push('')
    if (apply) writeFileSync(join(root, '总览.md'), `${overview.join('\n')}\n`, 'utf8')
    log(`[index] 总览.md 重生成（${screens.length} 行）`)

    // Step 5: update the README domain/screen counts.
    const readmePath = join(root, 'README.md')
    if (isFile(readmePath)) {
      const original = readFileSync(readmePath, 'utf8')
      const updated = original.replace(
        /- \d+ 域 \/ \d+ (?:屏|帧)[^\n]*/,
        () => `- ${byDomain.size} 域 / ${screens.length} 帧（UE ${ueScreens.length} 份；组件切片帧 ${fragHost.size}，同构别名 ${aliasOf.size}）`,
      )
      if (updated !== original && apply) writeFileSync(readmePath, updated, 'utf8')
      log(`[index] README 计数${updated !== original ? '已更新' : '无需改'}`)
    }
    log(`[index] mode=${apply ? 'APPLY' : 'DRY-RUN'}`)
    return { exitCode: 0, output: lines.join('\n') }
  } catch (error) {
    lines.push(error instanceof Error ? error.message : String(error))
    return { exitCode: 1, output: lines.join('\n') }
  }
}
