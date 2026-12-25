/**
 * Backfill `fontNote` provenance markers onto TEXT elements whose font field is empty.
 * @module @deepseek-ai/dsh-yxspec-uiue-parse/src/scripts/font-note-backfill
 */

import { globSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from './types.ts'

const DEFAULT_ROOT = 'project/inputs/parsed_ui_ue'
const FONT_NOTE = '设计稿导出未含文本样式属性（MasterGo 导出 API 未提供）；字号/颜色/字体以切图位图呈现为准，结构化字段待设计给定'

/** Whether a value is a plain JSON object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Whether a value counts as truthy in the Python sense. */
function truthy(value: unknown): boolean {
  if (value === undefined || value === null || value === false || value === 0) return false
  if (typeof value === 'string' || Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/** Normalize a path for use inside a glob pattern. */
function globPath(path: string): string {
  return path.replaceAll('\\', '/')
}

/** Model-facing description of the font-note backfill operation. */
export const description = 'Backfill fontNote provenance markers onto TEXT elements whose font field is empty, '
  + 'recording that the MasterGo export API did not provide text style attributes.'

/** Operation parameters mirroring the original `font_note_backfill.py` CLI arguments. */
export const parameters = {
  root: {
    type: 'string',
    description: `UIUE artifact root (default: ${DEFAULT_ROOT}).`,
  },
  apply: {
    type: 'boolean',
    description: 'When true, write the updated manifests to disk; otherwise report only.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the font-note backfill.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and the summary line.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const lines: string[] = []
  try {
    const root = resolve(ctx.cwd, args.root ?? DEFAULT_ROOT)
    const apply = args.apply === true
    const pattern = `${globPath(root)}/ui/qa_*/*/manifest.json`
    let count = 0
    for (const manifestPath of globSync(pattern).sort()) {
      const parsed: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'))
      if (!isRecord(parsed)) continue
      const elements: unknown[] = Array.isArray(parsed.elements) ? parsed.elements : []
      let changed = false
      for (const element of elements) {
        if (!isRecord(element)) continue
        if (element.type !== 'TEXT') continue
        if (truthy(element.font)) continue
        element.font = { fontNote: FONT_NOTE }
        changed = true
        count += 1
      }
      if (changed && apply) {
        writeFileSync(manifestPath, JSON.stringify(parsed, null, 1), 'utf8')
      }
    }
    lines.push(`[${apply ? 'APPLY' : 'DRY-RUN'}] 补 fontNote ${count} 个 TEXT 元素`)
    return { exitCode: 0, output: lines.join('\n') }
  } catch (error) {
    lines.push(error instanceof Error ? error.message : String(error))
    return { exitCode: 1, output: lines.join('\n') }
  }
}
