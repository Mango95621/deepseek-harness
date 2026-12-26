/**
 * Per-element geometry audit: template-match every image slice around its declared
 * position, verify text ink bounding boxes, and attribute composite residuals to
 * element boxes. Converted from `element_geometry_audit.py`.
 * @module @deepseek-ai/dsh-yxspec-ui-skills/src/scripts/element-geometry-audit
 */

import { readFileSync, statSync } from 'node:fs'
import { basename, join, relative, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  isRecord,
  pyFixed,
  pyFloat,
  pyText,
  readRgbImage,
  readRgbaImageResized,
  resolveAsset,
} from './uiue-verify.ts'
import type { Manifest, ManifestElement, RgbImage } from './uiue-verify.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** Default maximum canvas-area percentage eligible for template matching. */
const DEFAULT_MAX_ELEM_PCT = 60

/** Decoded tile RGB and alpha planes. */
interface Tile {
  width: number
  height: number
  rgb: Uint8Array
  alpha: Uint8Array
}

/** Resolved element record from the manifest. */
interface GeometryManifest {
  manifest: Manifest
  elements: ManifestElement[]
}

/** Whether a path exists. */
function exists(path: string): boolean {
  try {
    statSync(path)
    return true
  } catch (_error) {
    // Missing or unreadable paths do not exist for resolution purposes.
    return false
  }
}

/** Load a manifest and resolve each image element against page then UI root. */
function loadGeometryManifest(pageDir: string, uiRoot: string): GeometryManifest {
  const manifestPath = join(pageDir, 'manifest.json')
  const raw: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const manifest: Manifest = isRecord(raw) ? raw as Manifest : {}
  const elements = Array.isArray(manifest.elements) ? manifest.elements : []
  for (const element of elements) {
    const file = typeof element.file === 'string' ? element.file : ''
    element._abs = null
    if (!file || file.startsWith('text:')) continue
    const resolved = resolveAsset(file, pageDir, uiRoot)
    element._abs = resolved.path
  }
  return { manifest, elements }
}

/** Decode and resize a slice to its declared 1x dimensions. */
async function loadTile(absPath: string, width: number, height: number): Promise<Tile> {
  const image = await readRgbaImageResized(absPath, width, height)
  const rgb = new Uint8Array(image.width * image.height * 3)
  const alpha = new Uint8Array(image.width * image.height)
  for (let index = 0; index < image.width * image.height; index += 1) {
    rgb[index * 3] = image.data[index * 4] ?? 0
    rgb[index * 3 + 1] = image.data[index * 4 + 1] ?? 0
    rgb[index * 3 + 2] = image.data[index * 4 + 2] ?? 0
    alpha[index] = image.data[index * 4 + 3] ?? 0
  }
  return { width: image.width, height: image.height, rgb, alpha }
}

/** Median of a numeric list (numpy `np.median` semantics). */
function median(values: number[]): number {
  if (values.length === 0) return Number.NaN
  const sorted = [...values].sort((left, right) => left - right)
  const middle = Math.floor(sorted.length / 2)
  if (sorted.length % 2 === 1) return sorted[middle] ?? 0
  return ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
}

/** Estimate the background color from the ring surrounding a box. */
function ringBg(shot: RgbImage, x: number, y: number, w: number, h: number, pad = 3): [number, number, number] | null {
  const width = shot.width
  const height = shot.height
  const x0 = Math.max(0, x - pad)
  const y0 = Math.max(0, y - pad)
  const x1 = Math.min(width, x + w + pad)
  const y1 = Math.min(height, y + h + pad)
  if (x1 - x0 < 2 || y1 - y0 < 2) return null
  const rs: number[] = []
  const gs: number[] = []
  const bs: number[] = []
  const push = (px: number, py: number): void => {
    if (px < 0 || py < 0 || px >= width || py >= height) return
    const index = (py * width + px) * 3
    rs.push(shot.data[index] ?? 0)
    gs.push(shot.data[index + 1] ?? 0)
    bs.push(shot.data[index + 2] ?? 0)
  }
  for (let px = x0; px < x1; px += 1) push(px, y0)
  for (let px = x0; px < x1; px += 1) push(px, y1 - 1)
  for (let py = y0; py < y1; py += 1) push(x0, py)
  for (let py = y0; py < y1; py += 1) push(x1 - 1, py)
  if (rs.length === 0) return null
  return [median(rs), median(gs), median(bs)]
}

/** Compare an alpha-composited slice over the locally estimated background to the shot. */
function maskedDiff(
  shot: RgbImage,
  tile: Tile,
  x: number,
  y: number,
): number {
  const width = shot.width
  const height = shot.height
  const w = tile.width
  const h = tile.height
  if (x < 0 || y < 0 || x + w > width || y + h > height) return Number.NaN
  const bg = ringBg(shot, x, y, w, h)
  if (bg === null) return Number.NaN
  let sum = 0
  let count = 0
  for (let ty = 0; ty < h; ty += 1) {
    for (let tx = 0; tx < w; tx += 1) {
      const ti = ty * w + tx
      const alpha = tile.alpha[ti] ?? 0
      if (alpha <= 8) continue
      const si = ((y + ty) * width + (x + tx)) * 3
      const factor = alpha / 255
      const er = (bg[0] ?? 0) * (1 - factor) + (tile.rgb[ti * 3] ?? 0) * factor
      const eg = (bg[1] ?? 0) * (1 - factor) + (tile.rgb[ti * 3 + 1] ?? 0) * factor
      const eb = (bg[2] ?? 0) * (1 - factor) + (tile.rgb[ti * 3 + 2] ?? 0) * factor
      const diff = (Math.abs((shot.data[si] ?? 0) - er)
        + Math.abs((shot.data[si + 1] ?? 0) - eg)
        + Math.abs((shot.data[si + 2] ?? 0) - eb)) / 3
      sum += diff
      count += 1
    }
  }
  return count > 0 ? sum / count : Number.NaN
}

/** Coarse-to-fine 2D search for the minimum masked difference around the declared position. */
function bestMatch(
  shot: RgbImage,
  tile: Tile,
  x: number,
  y: number,
  radius: number,
): [number, number, number] | null {
  const state: { best: [number, number, number] | null } = { best: null }
  const probe = (cx: number, cy: number): void => {
    const diff = maskedDiff(shot, tile, cx, cy)
    if (Number.isNaN(diff)) return
    if (state.best === null || diff < state.best[0]) state.best = [diff, cx, cy]
  }
  for (let dy = -radius; dy < radius + 1; dy += 4) {
    for (let dx = -radius; dx < radius + 1; dx += 4) {
      probe(x + dx, y + dy)
    }
  }
  if (state.best !== null) {
    const [, bx, by] = state.best
    for (let dy = -4; dy <= 4; dy += 1) {
      for (let dx = -4; dx <= 4; dx += 1) {
        probe(bx + dx, by + dy)
      }
    }
  }
  return state.best
}

/** Ink bounding box of non-background pixels inside a padded box. */
function inkBbox(shot: RgbImage, box: readonly [number, number, number, number], bgThreshold = 40, pad = 8): number[] | null {
  const [x, y, w, h] = box
  const width = shot.width
  const height = shot.height
  const corners: Array<[number, number]> = [
    [Math.max(0, x - 4), Math.max(0, y - 4)],
    [Math.min(width - 1, x + w + 3), Math.max(0, y - 4)],
    [Math.max(0, x - 4), Math.min(height - 1, y + h + 3)],
    [Math.min(width - 1, x + w + 3), Math.min(height - 1, y + h + 3)],
  ]
  const cr: number[] = []
  const cg: number[] = []
  const cb: number[] = []
  for (const [cx, cy] of corners) {
    const index = (cy * width + cx) * 3
    cr.push(shot.data[index] ?? 0)
    cg.push(shot.data[index + 1] ?? 0)
    cb.push(shot.data[index + 2] ?? 0)
  }
  const bg: [number, number, number] = [median(cr), median(cg), median(cb)]
  const x0 = Math.max(0, x - pad)
  const y0 = Math.max(0, y - pad)
  const x1 = Math.min(width, x + w + pad)
  const y1 = Math.min(height, y + h + pad)
  let minX = Number.POSITIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let maxX = -1
  let maxY = -1
  for (let py = y0; py < y1; py += 1) {
    for (let px = x0; px < x1; px += 1) {
      const index = (py * width + px) * 3
      const distance = Math.abs((shot.data[index] ?? 0) - (bg[0] ?? 0))
        + Math.abs((shot.data[index + 1] ?? 0) - (bg[1] ?? 0))
        + Math.abs((shot.data[index + 2] ?? 0) - (bg[2] ?? 0))
      if (distance > bgThreshold * 3) {
        if (px < minX) minX = px
        if (py < minY) minY = py
        if (px > maxX) maxX = px
        if (py > maxY) maxY = py
      }
    }
  }
  if (maxX < 0) return null
  return [minX, minY, maxX - minX + 1, maxY - minY + 1]
}

/** Python-style signed integer text (`+3`, `-2`, `+0`). */
function signed(value: number): string {
  return `${value >= 0 ? '+' : ''}${value}`
}

/** Python `os.path.relpath(path, start)` with `.` fallback for identical paths. */
function relPath(path: string, start: string): string {
  const value = relative(start, path)
  return value === '' ? '.' : value
}

/** Model-facing description of the per-element geometry audit. */
export const description = 'Audit each element slice against the reference screenshot: template-match '
  + 'declared positions, check text ink bounding boxes, and attribute composite residuals to element boxes.'

/** Operation parameters mirroring the original `element_geometry_audit.py` CLI flags. */
export const parameters = {
  pageDir: {
    type: 'string',
    required: true,
    description: 'Page directory containing manifest.json.',
  },
  uiRoot: {
    type: 'string',
    description: 'UI root; defaults to two directories above the page directory.',
  },
  expect: {
    type: 'string',
    description: 'Reference image name or path (default 效果图).',
  },
  radius: {
    type: 'integer',
    description: 'Template-match search radius in pixels (default 40).',
  },
  tolPos: {
    type: 'number',
    description: 'Allowed coordinate offset in pixels (default 3.0).',
  },
  minGain: {
    type: 'number',
    description: 'Minimum fit gain required to trust a moved match (default 2.0).',
  },
  only: {
    type: 'string',
    description: 'Comma-separated element names to check.',
  },
  maxElemPct: {
    type: 'number',
    description: 'Skip template matching for elements covering more canvas percentage (default 60).',
  },
  composite: {
    type: 'string',
    description: 'Composite image path; defaults to 拼装图.png or _verify/composite.png.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the per-element geometry audit.
 * @param args - validated parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code (1 on any over-tolerance finding), report lines, and findings.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const radius = args.radius ?? 40
  const tolPos = args.tolPos ?? 3.0
  const minGain = args.minGain ?? 2.0
  const maxElemPct = args.maxElemPct ?? DEFAULT_MAX_ELEM_PCT
  const expectArg = args.expect ?? '效果图'
  const page = resolve(ctx.cwd, args.pageDir)
  const uiRoot = args.uiRoot ? resolve(ctx.cwd, args.uiRoot) : resolve(page, '..', '..')
  try {
    const { manifest, elements } = loadGeometryManifest(page, uiRoot)
    const canvas = isRecord(manifest.canvas) ? manifest.canvas : { w: 1024, h: 600 }
    const area = Number(canvas.w ?? 1024) * Number(canvas.h ?? 600)
    const expPath = expectArg === '效果图' || expectArg === '拼装图'
      ? join(page, `${expectArg}.png`)
      : resolve(ctx.cwd, expectArg)
    const shot = await readRgbImage(expPath)
    const only = args.only ? new Set(args.only.split(',')) : null
    const screen = manifest.screen === undefined || manifest.screen === null
      ? basename(page)
      : pyText(manifest.screen)
    const lines: string[] = [
      `# 逐元素坐标校验 — ${screen}`,
      `- 真值图：\`${relPath(expPath, page)}\`   元素 ${elements.length}   搜索半径 ±${radius}px`,
      '',
      '## ① 模板匹配定位（图片元素）',
      '',
      '| 元素 | 声明 | 实测 | Δ | fit@声明 | fit@实测 | 判定 |',
      '| --- | --- | --- | --- | --- | --- | --- |',
    ]
    const bad: string[] = []
    for (const element of elements) {
      const name = pyText(element.name)
      if (only !== null && !only.has(name)) continue
      if (element.type === 'TEXT' || !element._abs) continue
      const x = Number(element.x ?? 0)
      const y = Number(element.y ?? 0)
      const w = Number(element.w ?? 0)
      const h = Number(element.h ?? 0)
      if (w * h > area * maxElemPct / 100) {
        lines.push(`| ${name} | (${x},${y}) | — | — | — | — | 跳过（占画布 >${pyFixed(maxElemPct, 0)}%） |`)
        continue
      }
      const tile = await loadTile(element._abs, w, h)
      const declFit = maskedDiff(shot, tile, x, y)
      const result = bestMatch(shot, tile, x, y, radius)
      if (result === null) {
        lines.push(`| ${name} | (${x},${y}) | 搜索越界 | — | ${pyFixed(declFit, 2)} | — | ⚠ |`)
        continue
      }
      const [fit, mx, my] = result
      const dx = mx - x
      const dy = my - y
      const gain = declFit - fit
      if (dx === 0 && dy === 0) {
        lines.push(`| ${name} | (${x},${y}) | (${mx},${my}) | (+0,+0) | `
          + `${pyFixed(declFit, 2)} | ${pyFixed(fit, 2)} | ✅ |`)
        continue
      }
      if (gain < minGain) {
        lines.push(`| ${name} | (${x},${y}) | (${mx},${my}) | (—) | `
          + `${pyFixed(declFit, 2)} | ${pyFixed(fit, 2)} | ⚠ 低对比（增益 ${pyFixed(gain, 2)} < ${pyFloat(minGain)}，Δ 不可信） |`)
        continue
      }
      const ok = Math.abs(dx) <= tolPos && Math.abs(dy) <= tolPos
      if (!ok) bad.push(`${name}(Δ${signed(dx)},${signed(dy)})`)
      lines.push(`| ${name} | (${x},${y}) | (${mx},${my}) | (${signed(dx)},${signed(dy)}) | `
        + `${pyFixed(declFit, 2)} | ${pyFixed(fit, 2)} | ${ok ? '✅' : '❌ 超差'} |`)
    }
    lines.push(
      '',
      '## ② ink bbox 复核（TEXT 元素）',
      '',
      '| 元素 | 声明框 | 墨迹 bbox | Δpos | Δsize | 判定 |',
      '| --- | --- | --- | --- | --- | --- |',
    )
    for (const element of elements) {
      const name = pyText(element.name)
      if (only !== null && !only.has(name)) continue
      if (element.type !== 'TEXT') continue
      const x = Number(element.x ?? 0)
      const y = Number(element.y ?? 0)
      const w = Number(element.w ?? 0)
      const h = Number(element.h ?? 0)
      const bb = inkBbox(shot, [x, y, w, h])
      if (bb === null) {
        lines.push(`| ${name} | (${x},${y}) ${w}x${h} | 框内无墨迹 | — | — | ⚠ 空 |`)
        bad.push(`${name}(框内无墨迹)`)
        continue
      }
      const dpx = (bb[0] ?? 0) - x
      const dpy = (bb[1] ?? 0) - y
      const dw = (bb[2] ?? 0) - w
      const dh = (bb[3] ?? 0) - h
      const ok = Math.abs(dpx) <= tolPos && Math.abs(dpy) <= tolPos
      lines.push(`| ${name} | (${x},${y}) ${w}x${h} | `
        + `(${bb[0]},${bb[1]}) ${bb[2]}x${bb[3]} | (${signed(dpx)},${signed(dpy)}) | `
        + `(${signed(dw)},${signed(dh)}) | ${ok ? '✅' : '❌ 超差'} |`)
    }
    let compPath: string | null = null
    if (args.composite) {
      compPath = resolve(ctx.cwd, args.composite)
    } else if (exists(join(page, '拼装图.png'))) {
      compPath = join(page, '拼装图.png')
    } else if (exists(join(page, '_verify', 'composite.png'))) {
      compPath = join(page, '_verify', 'composite.png')
    }
    if (compPath) {
      const comp = await readRgbImage(compPath)
      const width = Math.min(comp.width, shot.width)
      const height = Math.min(comp.height, shot.height)
      const diff = new Float64Array(width * height)
      let diffSum = 0
      for (let index = 0; index < width * height; index += 1) {
        const si = index * 3
        const value = (Math.abs((comp.data[si] ?? 0) - (shot.data[si] ?? 0))
          + Math.abs((comp.data[si + 1] ?? 0) - (shot.data[si + 1] ?? 0))
          + Math.abs((comp.data[si + 2] ?? 0) - (shot.data[si + 2] ?? 0))) / 3
        diff[index] = value
        diffSum += value
      }
      const covered = new Uint8Array(width * height)
      lines.push(
        '',
        '## ③ 逐元素残差归属（拼装 vs 真值图）',
        '',
        `- 拼装图：\`${relPath(compPath, page)}\``,
        `- 全图 mean_abs_diff：**${pyFixed(diffSum / Math.max(1, width * height), 3)}/255**`,
        '',
        '| 元素 | 框内均差 | 框内面积占比 |',
        '| --- | --- | --- |',
      )
      const rows: Array<[number, string, number]> = []
      for (const element of elements) {
        const x = Number(element.x ?? 0)
        const y = Number(element.y ?? 0)
        const w = Number(element.w ?? 0)
        const h = Number(element.h ?? 0)
        const x0 = Math.max(0, x)
        const y0 = Math.max(0, y)
        const x1 = Math.min(width, x + w)
        const y1 = Math.min(height, y + h)
        let sum = 0
        let count = 0
        for (let py = y0; py < y1; py += 1) {
          for (let px = x0; px < x1; px += 1) {
            sum += diff[py * width + px] ?? 0
            count += 1
            covered[py * width + px] = 1
          }
        }
        const mean = count > 0 ? sum / count : Number.NaN
        rows.push([mean, pyText(element.name), w * h])
      }
      const ordered = [...rows].sort((left, right) => {
        if (left[0] !== right[0]) {
          if (Number.isNaN(left[0])) return 1
          if (Number.isNaN(right[0])) return -1
          return right[0] - left[0]
        }
        if (left[1] !== right[1]) return left[1] < right[1] ? 1 : -1
        return right[2] - left[2]
      })
      for (const [value, name, elementArea] of ordered.slice(0, 12)) {
        lines.push(`| ${name} | ${pyFixed(value, 2)} | ${pyFixed(elementArea / area * 100, 1)}% |`)
      }
      let uncoveredSum = 0
      let uncoveredCount = 0
      for (let index = 0; index < width * height; index += 1) {
        if (covered[index] === 0) {
          uncoveredSum += diff[index] ?? 0
          uncoveredCount += 1
        }
      }
      const outsideText = uncoveredCount > 0
        ? pyFixed(uncoveredSum / uncoveredCount, 2)
        : '—（元素已铺满画布）'
      lines.push(`| **【框外残余】** | **${outsideText}** | ${pyFixed(uncoveredCount / area * 100, 1)}% |`)
    }
    lines.push('')
    if (bad.length > 0) {
      lines.push(`**❌ ${bad.length} 项超差**：${bad.join('；')}`)
      return { exitCode: 1, output: lines.join('\n'), data: { bad } }
    }
    lines.push(`**✅ 全部通过**（图片元素落点均在声明位置 ±${pyFixed(tolPos, 0)}px 内，文字墨迹与声明框一致）`)
    return { exitCode: 0, output: lines.join('\n'), data: { bad } }
  } catch (error) {
    return {
      exitCode: 1,
      output: `[ERR] element_geometry_audit 异常: ${error instanceof Error ? error.name : 'Error'}: `
        + `${error instanceof Error ? error.message : String(error)}`,
    }
  }
}
