/**
 * Redundancy audit for v4 element tables: detects duplicate visual layers using
 * bbox IoU plus overlapping content difference. Converted from `redundancy_audit.py`.
 * @module @deepseek-ai/dsh-yxspec-ui-skills/src/scripts/redundancy-audit
 */

import { existsSync, readFileSync } from 'node:fs'
import { basename, isAbsolute, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  isRecord,
  pyFloat,
  pyListRepr,
  pyRound,
  pyText,
  readRgbaImage,
} from './uiue-verify.ts'
import type { Manifest, ManifestElement, RgbaImage } from './uiue-verify.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** Default minimum IoU for a redundant candidate pair. */
const IOU_MIN = 0.4
/** Default maximum mean content difference for a redundant pair. */
const DIFF_MAX = 15.0

/** One redundant candidate pair: `[iou, meanDiff, indexA, indexB]`. */
export type RedundancyGroup = [number, number, number, number]

/** Result of auditing one page. */
export interface RedundancyPageResult {
  lines: string[]
  groups: RedundancyGroup[]
}

/** Resolve a slice path against the page directory and then the UI root. */
function resolveSlice(page: string, uiRoot: string, rel: string): string | null {
  const candidates = isAbsolute(rel) ? [rel] : [join(page, rel), join(uiRoot, rel)]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

/** Element bounding box `[x1, y1, x2, y2]`. */
function bbox(element: ManifestElement): [number, number, number, number] {
  const x = Math.trunc(Number(element.x ?? 0))
  const y = Math.trunc(Number(element.y ?? 0))
  return [x, y, x + Math.trunc(Number(element.w ?? 0)), y + Math.trunc(Number(element.h ?? 0))]
}

/** Python tuple formatting for a bounding box. */
function bboxText(values: readonly [number, number, number, number]): string {
  return `(${values[0]}, ${values[1]}, ${values[2]}, ${values[3]})`
}

/** Compare two redundancy tuples in descending Python tuple order. */
function compareGroups(left: RedundancyGroup, right: RedundancyGroup): number {
  for (let index = 0; index < 4; index += 1) {
    const difference = (right[index] ?? 0) - (left[index] ?? 0)
    if (difference !== 0) return difference
  }
  return 0
}

/**
 * Audit one page for redundant duplicate layers.
 * @param page - absolute page directory.
 * @param iouMin - minimum bbox IoU candidate threshold.
 * @param diffMax - maximum overlapping mean content difference.
 * @param uiRoot - UI tree root override.
 * @returns report lines and candidate groups.
 */
export async function auditPage(
  page: string,
  iouMin = IOU_MIN,
  diffMax = DIFF_MAX,
  uiRoot?: string | null,
): Promise<RedundancyPageResult> {
  const raw: unknown = JSON.parse(readFileSync(join(page, 'manifest.json'), 'utf8'))
  const manifest: Manifest = isRecord(raw) ? raw as Manifest : {}
  const elements: ManifestElement[] = Array.isArray(manifest.elements) ? manifest.elements : []
  const root = uiRoot ? resolve(uiRoot) : resolve(page, '..', '..')
  const images = new Map<number, RgbaImage>()
  const unresolved: string[] = []
  for (let index = 0; index < elements.length; index += 1) {
    const element = elements[index]
    if (element === undefined) continue
    const file = pyText(element.file ?? '')
    if (!file || file.startsWith('text:')) continue
    const path = resolveSlice(page, root, file)
    if (path === null) {
      unresolved.push(`z${pyText(element.z)}「${pyText(element.name)}」${file}`)
      continue
    }
    images.set(index, await readRgbaImage(path))
  }
  const lines: string[] = []
  if (unresolved.length > 0) {
    lines.push(`[WARN] ${unresolved.length} 个元素切片未解析（已跳过）：${pyListRepr(unresolved.slice(0, 3))}`)
  }
  const groups: RedundancyGroup[] = []
  for (let i = 0; i < elements.length; i += 1) {
    for (let j = i + 1; j < elements.length; j += 1) {
      const imageA = images.get(i)
      const imageB = images.get(j)
      const elementA = elements[i]
      const elementB = elements[j]
      if (imageA === undefined || imageB === undefined || elementA === undefined || elementB === undefined) continue
      const a = bbox(elementA)
      const b = bbox(elementB)
      const ix0 = Math.max(a[0], b[0])
      const iy0 = Math.max(a[1], b[1])
      const ix1 = Math.min(a[2], b[2])
      const iy1 = Math.min(a[3], b[3])
      if (ix1 <= ix0 || iy1 <= iy0) continue
      const intersection = (ix1 - ix0) * (iy1 - iy0)
      const union = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - intersection
      const iou = intersection / union
      if (iou < iouMin) continue
      const startXA = ix0 - a[0]
      const startYA = iy0 - a[1]
      const startXB = ix0 - b[0]
      const startYB = iy0 - b[1]
      const widthA = Math.max(0, Math.min(ix1 - ix0, imageA.width - startXA))
      const heightA = Math.max(0, Math.min(iy1 - iy0, imageA.height - startYA))
      const widthB = Math.max(0, Math.min(ix1 - ix0, imageB.width - startXB))
      const heightB = Math.max(0, Math.min(iy1 - iy0, imageB.height - startYB))
      const width = Math.min(widthA, widthB)
      const height = Math.min(heightA, heightB)
      if (width <= 0 || height <= 0) continue
      let count = 0
      let sum = 0
      for (let py = 0; py < height; py += 1) {
        for (let px = 0; px < width; px += 1) {
          const indexA = ((startYA + py) * imageA.width + (startXA + px)) * 4
          const indexB = ((startYB + py) * imageB.width + (startXB + px)) * 4
          const alphaA = imageA.data[indexA + 3] ?? 0
          const alphaB = imageB.data[indexB + 3] ?? 0
          if (alphaA <= 32 && alphaB <= 32) continue
          count += 1
          sum += Math.abs((imageA.data[indexA] ?? 0) - (imageB.data[indexB] ?? 0))
            + Math.abs((imageA.data[indexA + 1] ?? 0) - (imageB.data[indexB + 1] ?? 0))
            + Math.abs((imageA.data[indexA + 2] ?? 0) - (imageB.data[indexB + 2] ?? 0))
        }
      }
      if (count < 32) continue
      const difference = sum / (count * 3)
      if (difference <= diffMax) {
        groups.push([pyRound(iou, 2), pyRound(difference, 1), i, j])
      }
    }
  }
  lines.push('', `═══ ${basename(page)}  元素 ${elements.length}  冗余对 ${groups.length} ═══`)
  const sorted = [...groups].sort(compareGroups)
  for (const [iou, difference, i, j] of sorted) {
    const elementI = elements[i]
    const elementJ = elements[j]
    if (elementI === undefined || elementJ === undefined) continue
    lines.push(`  IoU ${pyFloat(iou)}  内容差 ${pyFloat(difference)}  z${pyText(elementI.z)}「${pyText(elementI.name)}」${bboxText(bbox(elementI))}`
      + `  ↔  z${pyText(elementJ.z)}「${pyText(elementJ.name)}」${bboxText(bbox(elementJ))}`)
  }
  const duplicateIndices = new Set<number>()
  for (const [, , i, j] of groups) {
    duplicateIndices.add(i)
    duplicateIndices.add(j)
  }
  const duplicates = [...duplicateIndices].sort((left, right) => left - right)
  if (duplicates.length > 0) {
    lines.push('  ── 建议保留（取面积最大者）／可删 ──')
    for (const k of duplicates) {
      const element = elements[k]
      if (element === undefined) continue
      const others: number[] = []
      for (const [, , i, j] of groups) {
        if (i === k) {
          others.push(i, j)
        } else if (j === k) {
          others.push(j, i)
        }
      }
      const otherZs = others.map(index => elements[index]?.z)
      const w = Math.trunc(Number(element.w ?? 0))
      const h = Math.trunc(Number(element.h ?? 0))
      lines.push(`   z${pyText(element.z)} 「${pyText(element.name)}」 ${bboxText(bbox(element))} 面积 ${w * h}`
        + `  与 z${pyListRepr(otherZs)} 冗余`)
    }
  }
  return { lines, groups }
}

/** Model-facing description of the redundancy audit. */
export const description = 'Detect duplicate visual layers in page manifests using bbox IoU and overlapping '
  + 'content difference; candidates require human adjudication.'

/** Operation parameters mirroring the original `redundancy_audit.py` CLI flags. */
export const parameters = {
  pages: {
    type: 'array',
    items: { type: 'string' },
    description: 'Page directories to audit (positional).',
  },
  iou: {
    type: 'number',
    description: 'Minimum bbox IoU (default 0.4).',
  },
  diff: {
    type: 'number',
    description: 'Maximum mean content difference (default 15.0).',
  },
  uiRoot: {
    type: 'string',
    description: 'UI tree root override; defaults to two directories above the page directory.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the redundancy audit over the given pages.
 * @param args - validated parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, report lines, and candidate groups per page.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const iouMin = args.iou ?? IOU_MIN
  const diffMax = args.diff ?? DIFF_MAX
  const uiRoot = args.uiRoot ? resolve(ctx.cwd, args.uiRoot) : null
  const lines: string[] = []
  const pages = args.pages ?? []
  const results: Array<{ page: string; groups: RedundancyGroup[] }> = []
  try {
    for (const pageArg of pages) {
      const page = resolve(ctx.cwd, pageArg)
      const result = await auditPage(page, iouMin, diffMax, uiRoot)
      lines.push(...result.lines)
      results.push({ page, groups: result.groups })
    }
    return { exitCode: 0, output: lines.join('\n'), data: results }
  } catch (error) {
    return {
      exitCode: 1,
      output: lines.length > 0
        ? lines.join('\n')
        : `[ERR] redundancy_audit 异常: ${error instanceof Error ? error.name : 'Error'}: `
          + `${error instanceof Error ? error.message : String(error)}`,
    }
  }
}
