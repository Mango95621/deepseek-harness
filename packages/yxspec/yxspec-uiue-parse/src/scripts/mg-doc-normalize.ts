/**
 * Normalize UI and UE markdown tables to their standard column counts.
 * @module @deepseek-ai/dsh-yxspec-uiue-parse/src/scripts/mg-doc-normalize
 */

import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from './types.ts'

const DEFAULT_ROOT = 'project/inputs/parsed_ui_ue'

const UI_HEAD = ['名称', '类型', '图片', '坐标', '尺寸', '字号', '粗细', '颜色',
  '字体族', '行高', '字间距', '对齐', '说明']
const UE_HEAD = ['元素', '类型', '图片资源名', '坐标', '尺寸', '字号', '粗细', '颜色',
  '字体族', '行高', '字间距', '对齐', '语义', '动态性']

/** Model-facing description of the document normalization operation. */
export const description = 'Normalize UI and UE markdown tables to their standard column counts.'

/** Operation parameters mirroring the original CLI flags. */
export const parameters = {
  root: {
    type: 'string',
    description: `UIUE artifact root (default: ${DEFAULT_ROOT}).`,
  },
  apply: {
    type: 'boolean',
    description: 'When true, write the normalized tables to disk.',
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

/** Normalize one markdown table when its header column count differs from the standard. */
function normTable(
  path: string,
  firstCell: string,
  want: readonly string[],
  apply: boolean,
  stats: Record<string, number>,
  key: string,
  cwd: string,
  lines: string[],
): void {
  if (!isFile(path)) return
  const content = readText(path).split('\n')
  let headerIndex: number | undefined
  for (let i = 0; i < content.length; i += 1) {
    const line = content[i] ?? ''
    if (line.startsWith('|')) {
      const cells = line.split('|').map(cell => cell.trim())
      if (cells.length > 1 && cells[1] === firstCell) {
        headerIndex = i
        break
      }
    }
  }
  if (headerIndex === undefined) return
  const headerLine = content[headerIndex] ?? ''
  const have = headerLine.split('|').length - 2
  const wantCount = want.length
  if (have === wantCount) return
  content[headerIndex] = `| ${want.join(' | ')} |`
  content[headerIndex + 1] = `| ${Array.from({ length: wantCount }, () => '---').join(' | ')} |`
  let fixed = 0
  let j = headerIndex + 2
  while (j < content.length && (content[j] ?? '').startsWith('|')) {
    const line = content[j] ?? ''
    let cells = line.split('|').slice(1, -1).map(cell => cell.trim())
    if (cells.length < wantCount) cells = cells.concat(Array.from({ length: wantCount - cells.length }, () => ''))
    else if (cells.length > wantCount) cells = cells.slice(0, wantCount)
    content[j] = `| ${cells.join(' | ')} |`
    fixed += 1
    j += 1
  }
  if (apply) writeFileSync(path, content.join('\n'), 'utf8')
  stats[key] = (stats[key] ?? 0) + 1
  const wantRepr = `[${want.map(item => `'${item}'`).join(', ')}]`
  lines.push(`  归一 ${relative(cwd, path)}: ${have} 列 → ${wantRepr} 列（${fixed} 行）`)
}

/**
 * Run the document normalization operation.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and log lines.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const lines: string[] = []
  try {
    const root = resolve(ctx.cwd, args.root ?? DEFAULT_ROOT)
    const apply = args.apply ?? false
    const stats: Record<string, number> = {}
    const uiRoot = join(root, 'ui')
    const ueRoot = join(root, 'ue')
    for (const dom of readdirSync(uiRoot).sort()) {
      const domainDir = join(uiRoot, dom)
      if (!isDirectory(domainDir)) continue
      for (const deliv of readdirSync(domainDir).sort()) {
        if (!isDirectory(join(domainDir, deliv))) continue
        normTable(join(domainDir, deliv, `${deliv}.md`), '名称', UI_HEAD, apply, stats, 'ui', ctx.cwd, lines)
        normTable(join(ueRoot, dom, `${deliv}.md`), '元素', UE_HEAD, apply, stats, 'ue', ctx.cwd, lines)
      }
    }
    lines.push(`[归一] mode=${apply ? 'APPLY' : 'DRY-RUN'}  ui md 归一 ${stats.ui ?? 0} 个，ue md 归一 ${stats.ue ?? 0} 个`)
    return { exitCode: 0, output: lines.join('\n') }
  } catch (error) {
    lines.push(error instanceof Error ? error.message : String(error))
    return { exitCode: 1, output: lines.join('\n') }
  }
}
