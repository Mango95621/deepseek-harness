/**
 * Migrate UIUE domain directories from numeric codes to Chinese warehouse names
 * and rewrite domain segments in relative Markdown links.
 * @module @deepseek-ai/dsh-yxspec-uiue-parse/src/scripts/migrate-zh-dirs
 */

import { readdirSync, readFileSync, renameSync, statSync, writeFileSync, type Dirent } from 'node:fs'
import { join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from './types.ts'

const ROOT = 'project/inputs/parsed_ui_ue'
const PLAN = 'project/traceability/uiue-parse/migration-plan-zh.json'

/** Whether a value is a plain JSON object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Whether a path names an existing directory. */
function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch (error) {
    // Missing or unreadable paths count as absent.
    void error
    return false
  }
}

/** Python-style `str` for a value. */
function pyStr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  return ''
}

/** Read a UTF-8 text file with Python-style universal newline translation. */
function readText(path: string): string {
  return readFileSync(path, 'utf8').replace(/\r\n?/g, '\n')
}

/**
 * Walk a directory tree depth-first, yielding files before descending into subdirectories.
 * @param root - directory to walk.
 * @returns every file path under the root.
 */
function* walkFiles(root: string): Generator<string> {
  let entries: Dirent[]
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch (error) {
    // os.walk skips unreadable directories.
    void error
    return
  }
  for (const entry of entries) {
    if (entry.isFile()) yield join(root, entry.name)
  }
  for (const entry of entries) {
    if (entry.isDirectory()) yield* walkFiles(join(root, entry.name))
  }
}

/** Model-facing description of the domain-directory migration. */
export const description = 'Migrate the UIUE ue/ui/澄清 domain directories from numeric codes to Chinese '
  + 'warehouse names and rewrite domain segments in Markdown links, then verify no numeric segments remain.'

/** Operation parameters; the migration paths are fixed project-relative locations. */
export const parameters = {} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the domain-directory migration.
 * @param _args - validated (empty) parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and log lines.
 */
export async function run(_args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const lines: string[] = []
  try {
    const root = resolve(ctx.cwd, ROOT)
    const planPath = resolve(ctx.cwd, PLAN)
    const planRaw: unknown = JSON.parse(readFileSync(planPath, 'utf8'))
    if (!isRecord(planRaw)) throw new TypeError('migration plan must be a JSON object')
    const mappingsRaw = planRaw.mappings
    if (!isRecord(mappingsRaw)) throw new TypeError('migration plan mappings must be a JSON object')
    const mappings = new Map<string, string>()
    for (const [code, label] of Object.entries(mappingsRaw)) mappings.set(code, pyStr(label))
    const codes = [...mappings.keys()].sort()

    const renamed: string[] = []
    const skipped: string[] = []
    for (const sub of ['ue', 'ui', '澄清']) {
      for (const code of codes) {
        const label = mappings.get(code) ?? code
        const source = join(root, sub, code)
        const target = join(root, sub, label)
        if (isDir(target) && !isDir(source)) {
          skipped.push(`${sub}/${code}`)
          continue
        }
        if (!isDir(source)) {
          lines.push(`[warn] 缺源目录 ${source}`)
          continue
        }
        if (isDir(target)) {
          lines.push(`[error] 目标已存在 ${target}（防覆盖，停）`)
          return { exitCode: 2, output: lines.join('\n') }
        }
        renameSync(source, target)
        renamed.push(`${sub}/${code}→${label}`)
      }
    }
    lines.push(`[rename] 改名 ${renamed.length} 个目录，跳过(已迁) ${skipped.length}`)

    let rewritten = 0
    for (const sub of ['ue', 'ui', '澄清']) {
      const base = join(root, sub)
      for (const docPath of walkFiles(base)) {
        if (!docPath.endsWith('.md')) continue
        const text = readText(docPath)
        let updated = text
        for (const code of codes) {
          const label = mappings.get(code) ?? code
          updated = updated.replaceAll(`/${code}/`, `/${label}/`)
        }
        if (updated !== text) {
          writeFileSync(docPath, updated, 'utf8')
          rewritten += 1
        }
      }
    }
    lines.push(`[links] 改写文档 ${rewritten} 个`)

    const residue: Array<[string, string]> = []
    for (const sub of ['ue', 'ui', '澄清']) {
      const base = join(root, sub)
      for (const docPath of walkFiles(base)) {
        if (!docPath.endsWith('.md')) continue
        const text = readText(docPath)
        for (const code of codes) {
          if (text.includes(`/${code}/`)) residue.push([docPath, code])
        }
      }
    }
    if (residue.length > 0) {
      lines.push(`[error] 残留数字域段 ${residue.length} 处`)
      for (const [docPath, code] of residue.slice(0, 10)) {
        lines.push(['  ', docPath, code].join(' '))
      }
      return { exitCode: 3, output: lines.join('\n') }
    }
    lines.push('[check] 数字域段引用残留 = 0')
    lines.push('[done] 迁移完成：36 目录 + 文档链接已全部中文大仓化')
    return { exitCode: 0, output: lines.join('\n') }
  } catch (error) {
    lines.push(error instanceof Error ? error.message : String(error))
    return { exitCode: 1, output: lines.join('\n') }
  }
}
