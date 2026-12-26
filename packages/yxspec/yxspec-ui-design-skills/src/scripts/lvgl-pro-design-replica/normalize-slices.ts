/**
 * Normalize design slices to the element-table truth sizes and ingest them into a UI images directory.
 * @module @deepseek-ai/dsh-yxspec-ui-design-skills/src/scripts/lvgl-pro-design-replica/normalize-slices
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import sharp from 'sharp'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { errorMessage, formatCountDict } from './script-utils.ts'
import { readRgbaImage, resizeRgba, writeRgbaPng } from './image-io.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Element-table row pattern used to read slice truth sizes. */
export const ROW_RE = /\| (qt_[^|]+?) \| [\p{L}\p{N}_]+ \| `图片\/([^|`]+?\.png)` \| \(([-\d]+),([-\d]+)\) \| (\d+)x(\d+)/gu

/** Truth table extracted from the per-screen element tables. */
export interface TruthTableResult {
  /** Slice name (without `.png`, spaces replaced by `_`) to truth width and height. */
  truth: Map<string, [number, number]>
  /** Conflicting sizes per slice name, keyed by `WxH` with occurrence counts. */
  conflicts: Map<string, Map<string, number>>
}

/** Model-facing description of the slice normalizer. */
export const description = 'Normalize design slices to the element-table truth sizes using Lanczos resampling, '
  + 'ingest unique images into the UI images directory, and report same-name conflicts.'

/** Operation parameters mirroring the original `normalize_slices.py` CLI flags. */
export const parameters = {
  uiue: {
    type: 'string',
    required: true,
    description: 'Parsed UIUE domain directory (for example .../ui/qa_收音机).',
  },
  out: {
    type: 'string',
    required: true,
    description: 'LVGL Pro project images directory.',
  },
  authFirst: {
    type: 'string',
    default: '',
    description: 'Comma-separated authoritative screen directory names whose versions win same-name conflicts.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Build the slice truth table from every screen element table in a parsed UIUE domain.
 * @param uiue - parsed UIUE domain directory.
 * @returns truth sizes and per-name size conflicts.
 */
export function truthTable(uiue: string): TruthTableResult {
  const sizes = new Map<string, Array<[number, number]>>()
  for (const screen of readdirSync(uiue).sort()) {
    const md = join(uiue, screen, `${screen}.md`)
    if (!existsSync(md)) continue
    const text = readFileSync(md, 'utf8')
    ROW_RE.lastIndex = 0
    for (const match of text.matchAll(ROW_RE)) {
      const rawName = match[2] ?? ''
      const name = rawName.trim().replaceAll(' ', '_').replace(/\.png$/, '')
      const width = Number.parseInt(match[5] ?? '0', 10)
      const height = Number.parseInt(match[6] ?? '0', 10)
      const list = sizes.get(name)
      if (list === undefined) sizes.set(name, [[width, height]])
      else list.push([width, height])
    }
  }
  const conflicts = new Map<string, Map<string, number>>()
  const truth = new Map<string, [number, number]>()
  for (const [name, values] of sizes) {
    const counts = new Map<string, number>()
    for (const [width, height] of values) {
      const key = `${width}x${height}`
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    if (counts.size > 1) conflicts.set(name, counts)
    let best: [number, number] = values[0] ?? [0, 0]
    let bestCount = -1
    for (const [width, height] of values) {
      const count = counts.get(`${width}x${height}`) ?? 0
      if (count > bestCount) {
        bestCount = count
        best = [width, height]
      }
    }
    truth.set(name, best)
  }
  return { truth, conflicts }
}

/**
 * Alias of {@link truthTable} preserving the original Python export name.
 * @param uiue - parsed UIUE domain directory.
 * @returns truth sizes and per-name size conflicts.
 */
export function truth_table(uiue: string): TruthTableResult {
  return truthTable(uiue)
}

/**
 * Run slice normalization and ingestion.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, report lines, and structured summary.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  try {
    const uiueAbs = resolve(ctx.cwd, args.uiue)
    const outAbs = resolve(ctx.cwd, args.out)
    mkdirSync(outAbs, { recursive: true })
    const { truth } = truthTable(uiueAbs)
    if (truth.size === 0) throw new Error('真值表为空:检查域目录/元素表格式')

    const authFirst = (args.authFirst ?? '').split(',').filter(value => value.length > 0)
    const authSet = new Set(authFirst)
    const names = readdirSync(uiueAbs)
    const order = [
      ...authFirst,
      ...names.filter(name => !authSet.has(name)).sort(),
    ]
    const stat = new Map<string, number>()
    const conflictsNamed: Array<[string, string]> = []
    const md5Seen = new Map<string, [string, string]>()

    for (const screen of order) {
      const dir = join(uiueAbs, screen, '图片')
      if (!existsSync(dir)) continue
      let entries: string[]
      try {
        if (!statSync(dir).isDirectory()) continue
        entries = readdirSync(dir).filter(name => name.endsWith('.png')).sort()
      } catch (_error) {
        // Unreadable screen directories behave like missing image directories.
        continue
      }
      for (const file of entries) {
        const path = join(dir, file)
        const name = file.slice(0, -4).replaceAll(' ', '_')
        const truthSize = truth.get(name)
        let image = await readRgbaImage(path)
        if (truthSize !== undefined && (image.width !== truthSize[0] || image.height !== truthSize[1])) {
          image = await resizeRgba(image, truthSize[0], truthSize[1])
          stat.set('校正(降采样/强缩)', (stat.get('校正(降采样/强缩)') ?? 0) + 1)
        } else {
          stat.set('原样', (stat.get('原样') ?? 0) + 1)
        }
        const hash = createHash('md5').update(image.data).digest('hex')
        const seen = md5Seen.get(name)
        if (seen !== undefined && seen[0] !== hash) {
          conflictsNamed.push([name, screen])
          continue
        }
        const dst = join(outAbs, `${name}.png`)
        if (seen === undefined) {
          await writeRgbaPng(dst, image)
          md5Seen.set(name, [hash, screen])
        }
        const meta = await sharp(dst).metadata()
        const gotWidth = meta.width
        const gotHeight = meta.height
        if (truthSize !== undefined && (gotWidth !== truthSize[0] || gotHeight !== truthSize[1])) {
          throw new Error(`${name}: (${gotWidth}, ${gotHeight}) != (${truthSize[0]}, ${truthSize[1]})`)
        }
      }
    }

    const lines = [`入库 ${md5Seen.size} 张 | ${formatCountDict(stat)}`]
    if (conflictsNamed.length > 0) {
      lines.push(`⚠ 同名异图 ${conflictsNamed.length} 处(需 _on/_off 显式状态命名,已跳过后到者):`)
      for (const [name, screen] of conflictsNamed.slice(0, 10)) {
        lines.push(`  ${name} @ ${screen}`)
      }
    }
    return {
      exitCode: 0,
      output: lines.join('\n'),
      data: { ingested: md5Seen.size, stat: Object.fromEntries(stat), conflicts: conflictsNamed },
    }
  } catch (error) {
    return { exitCode: 1, output: errorMessage(error), data: { ok: false, error: errorMessage(error) } }
  }
}
