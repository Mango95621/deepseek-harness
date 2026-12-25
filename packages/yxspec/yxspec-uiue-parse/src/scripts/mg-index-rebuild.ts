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
    for (const sub of ['ui', 'ue', '澄清']) {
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
    for (const dom of readdirSync(join(root, 'ui')).sort()) {
      const domainDir = join(root, 'ui', dom)
      if (!isDirectory(domainDir)) continue
      for (const deliv of readdirSync(domainDir).sort()) {
        if (isDirectory(join(domainDir, deliv))) screens.push([dom, deliv])
      }
    }
    const byDomain = new Map<string, number>()
    for (const [dom] of screens) {
      byDomain.set(dom, (byDomain.get(dom) ?? 0) + 1)
    }
    const nameMap = new Map<string, Record<string, unknown>>()
    const nameMapPath = join(dirname(root), 'extracted', 'uiue', 'name_map.json')
    if (isFile(nameMapPath)) {
      for (const [key, value] of loadNameMap(nameMapPath)) nameMap.set(key, value)
    }
    log(`[index] 实况：${screens.length} 屏 / ${byDomain.size} 域 ${pyCounterRepr(byDomain)}`)

    const sortedScreens = [...screens].sort(comparePair)

    // Step 4: regenerate 总览.md.
    const overview: string[] = [
      `# UIUE 分屏总览（${screens.length} 屏 · ${byDomain.size} 域）`,
      '> 结构识别：`qa_` 容器(域) / `qb_` 单屏 / `qt_` 元素（前缀驱动）；命名 = `<域NN>-<屏NN><名>`，**名取 `qb_` 层名、号取本屏紧邻备注**（无备注则按域内出现序）。**无 `ui/_common/`**（共用元素机制已取消）。',
      '',
      '## 域总表',
      '',
      '| 域 | 屏数 | UI | UE |',
      '| --- | --- | --- | --- |',
    ]
    for (const dom of [...byDomain.keys()].sort()) {
      overview.push(`| ${dom} | ${byDomain.get(dom) ?? 0} | [ui](./ui/${dom}) | [ue](./ue/${dom}) |`)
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
      overview.push(`| ${deliv} | ${dom} | [UI](./ui/${dom}/${deliv}/${deliv}.md) | [UE](./ue/${dom}/${deliv}.md) | ${note} |`)
    }
    overview.push('')
    if (apply) writeFileSync(join(root, '总览.md'), `${overview.join('\n')}\n`, 'utf8')
    log(`[index] 总览.md 重生成（${screens.length} 行）`)

    // Step 5: regenerate 澄清清单.md.
    const clarifications: string[] = [
      '# UIUE 澄清清单 · 索引（每屏一份澄清在 澄清/<域>/<屏>-澄清.md）',
      `> 共 ${screens.length} 屏。回填逐屏销账。`,
      '',
    ]
    const missing: string[] = []
    for (const [dom, deliv] of sortedScreens) {
      const rel = `./澄清/${dom}/${deliv}-澄清.md`
      if (!isFile(join(root, '澄清', dom, `${deliv}-澄清.md`))) missing.push(deliv)
      clarifications.push(`- [${deliv}](${rel})`)
    }
    clarifications.push('')
    if (apply) writeFileSync(join(root, '澄清清单.md'), `${clarifications.join('\n')}\n`, 'utf8')
    log(`[index] 澄清清单.md 重生成（${screens.length} 条，缺澄清 ${missing.length}：${pyListRepr(missing.slice(0, 5))}）`)

    // Step 6: update the README domain/screen counts.
    const readmePath = join(root, 'README.md')
    if (isFile(readmePath)) {
      const original = readFileSync(readmePath, 'utf8')
      const updated = original.replace(/- \d+ 域 \/ \d+ 屏/, () => `- ${byDomain.size} 域 / ${screens.length} 屏`)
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
