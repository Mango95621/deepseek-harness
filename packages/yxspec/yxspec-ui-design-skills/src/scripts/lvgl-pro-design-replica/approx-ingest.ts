/**
 * Ingest design slices with approximate duplicate clustering and cross-domain manifest tracking.
 * @module @deepseek-ai/dsh-yxspec-ui-design-skills/src/scripts/lvgl-pro-design-replica/approx-ingest
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import sharp from 'sharp'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { ROW_RE } from './normalize-slices.ts'
import { errorMessage, pyJsonCompact, pyJsonIndented } from './script-utils.ts'
import { readRgbaImage, resizeRgba, writeRgbaPng } from './image-io.ts'
import type { RgbaImage } from './image-io.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** A JSON object record. */
type JsonRecord = Record<string, unknown>

/** One occurrence of a slice in a screen directory. */
interface Occurrence {
  /** Screen directory name. */
  screen: string
  /** Absolute slice file path. */
  path: string
  /** Slice file path in the user-provided argument form. */
  displayPath: string
  /** Element-table truth size when available. */
  truth: [number, number] | undefined
}

/** One approximate-duplicate cluster for a slice name. */
interface ClusterGroup {
  /** Representative decoded RGBA image. */
  image: RgbaImage
  /** Representative file path used to read bytes. */
  rep: string
  /** Representative file path recorded in the cluster map. */
  repDisplay: string
  /** Occurrences merged into this cluster. */
  members: Occurrence[]
  /** MD5 of the representative file bytes. */
  md5: string
}

/** Whether a value is a plain JSON object. */
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Test whether two same-size RGBA images are approximately equal within a gray threshold and diff ratio.
 * @param a - first decoded image.
 * @param b - second decoded image.
 * @param grayThr - allowed per-channel difference.
 * @param ratio - maximum differing-pixel ratio.
 * @returns true when the images cluster together.
 */
function approxEqual(a: RgbaImage, b: RgbaImage, grayThr: number, ratio: number): boolean {
  if (a.width !== b.width || a.height !== b.height) return false
  const n = a.width * a.height
  if (n === 0) return true
  let diff = 0
  let opaque = 0
  for (let index = 0; index < n; index += 1) {
    const ia = index * 4
    const ib = index * 4
    const ra = a.data[ia] ?? 0
    const ga = a.data[ia + 1] ?? 0
    const ba = a.data[ia + 2] ?? 0
    const aa = a.data[ia + 3] ?? 0
    const rb = b.data[ib] ?? 0
    const gb = b.data[ib + 1] ?? 0
    const bb = b.data[ib + 2] ?? 0
    const ab = b.data[ib + 3] ?? 0
    if (aa < 8 && ab < 8) continue
    opaque += 1
    if (
      Math.abs(ra - rb) > grayThr
      || Math.abs(ga - gb) > grayThr
      || Math.abs(ba - bb) > grayThr
      || Math.abs(aa - ab) > grayThr
    ) {
      diff += 1
      if (diff / Math.max(opaque, 1) >= ratio) return false
    }
  }
  return true
}

/** Model-facing description of the approximate slice ingestion script. */
export const description = 'Cluster and ingest design slices by approximate pixel equality, name state variants, '
  + 'and maintain the cross-domain ingest manifest and mapping table.'

/** Operation parameters mirroring the original `approx_ingest.py` CLI flags. */
export const parameters = {
  uiue: {
    type: 'string',
    required: true,
    description: 'Parsed UIUE domain directory containing per-screen tables and 图片 directories.',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Project UI images directory receiving unique slices.',
  },
  mapOut: {
    type: 'string',
    default: '',
    description: 'Optional mapping JSON output path.',
  },
  grayThr: {
    type: 'integer',
    default: 8,
    description: 'Maximum per-channel difference still treated as the same image (default 8).',
  },
  ratio: {
    type: 'number',
    default: 0.01,
    description: 'Maximum differing-pixel ratio still treated as the same image (default 0.01).',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run approximate slice clustering and ingestion.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, report lines, and mapping summary.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  try {
    const uiueAbs = resolve(ctx.cwd, args.uiue)
    const outAbs = resolve(ctx.cwd, args.out)
    const grayThr = args.grayThr ?? 8
    const ratio = args.ratio ?? 0.01
    mkdirSync(outAbs, { recursive: true })

    const items = new Map<string, Occurrence[]>()
    for (const screen of readdirSync(uiueAbs).sort()) {
      const imgDir = join(uiueAbs, screen, '图片')
      const md = join(uiueAbs, screen, `${screen}.md`)
      let imgIsDir = false
      try {
        imgIsDir = statSync(imgDir).isDirectory()
      } catch (_error) {
        // Missing or unreadable image directories are skipped.
        imgIsDir = false
      }
      if (!imgIsDir || !existsSync(md)) continue
      const truth = new Map<string, [number, number]>()
      const mdText = readFileSync(md, 'utf8')
      ROW_RE.lastIndex = 0
      for (const match of mdText.matchAll(ROW_RE)) {
        truth.set((match[1] ?? '').trim(), [
          Number.parseInt(match[5] ?? '0', 10),
          Number.parseInt(match[6] ?? '0', 10),
        ])
      }
      let files: string[]
      try {
        files = readdirSync(imgDir).filter(name => name.endsWith('.png')).sort()
      } catch (_error) {
        // Missing or unreadable image directories contribute no slices.
        continue
      }
      for (const file of files) {
        const name = file.slice(0, -4).replaceAll(' ', '_')
        const list = items.get(name)
        const occurrence: Occurrence = {
          screen,
          path: join(imgDir, file),
          displayPath: join(args.uiue, screen, '图片', file),
          truth: truth.get(file.slice(0, -4)),
        }
        if (list === undefined) items.set(name, [occurrence])
        else list.push(occurrence)
      }
    }

    const manifestPath = join(dirname(outAbs), 'ingest-manifest.json')
    let manifest: JsonRecord = {}
    if (existsSync(manifestPath)) {
      const parsed: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'))
      if (isRecord(parsed)) manifest = { ...parsed }
    }
    const domSfx = basename(uiueAbs).replace(/^qa_/, '')

    const clusters: Record<string, string> = {}
    const mapping: Record<string, string> = {}
    const stats = { files: 0, kept: 0, approx_merged: 0, variants: 0 }
    const sortedNames = [...items.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))

    for (const name of sortedNames) {
      const occurrences = items.get(name) ?? []
      const groups: ClusterGroup[] = []
      for (const occurrence of occurrences) {
        const key = createHash('md5').update(readFileSync(occurrence.path)).digest('hex')
        let placed = false
        for (const group of groups) {
          if (key === group.md5) {
            group.members.push(occurrence)
            placed = true
            break
          }
        }
        if (!placed) {
          const image = await readRgbaImage(occurrence.path)
          for (const group of groups) {
            if (
              group.image.width === image.width
              && group.image.height === image.height
              && approxEqual(group.image, image, grayThr, ratio)
            ) {
              group.members.push(occurrence)
              placed = true
              break
            }
          }
          if (!placed) {
            groups.push({
              image,
              rep: occurrence.path,
              repDisplay: occurrence.displayPath,
              members: [occurrence],
              md5: key,
            })
          }
        }
      }

      for (let gi = 0; gi < groups.length; gi += 1) {
        const group = groups[gi]
        if (group === undefined) continue
        const { image: img, rep, repDisplay, members } = group
        let outName = gi === 0 ? name : `${name}_v${gi + 1}`
        const digest = createHash('md5').update(readFileSync(rep)).digest('hex')
        const rawEntry: unknown = Object.hasOwn(manifest, name) ? manifest[name] : undefined
        const entry = isRecord(rawEntry) ? rawEntry : undefined
        if (gi === 0 && entry !== undefined && Object.keys(entry).length > 0) {
          const md5s = Array.isArray(entry.md5s) ? entry.md5s : []
          const size = entry.size
          const sameSize = Array.isArray(size) && size.length === 2
            && size[0] === img.width && size[1] === img.height
          if (md5s.includes(digest) || sameSize) {
            outName = typeof entry.kept === 'string' ? entry.kept : String(entry.kept)
          } else {
            outName = `${name}_${domSfx}`
          }
        } else if (gi > 0 && entry !== undefined && Object.keys(entry).length > 0) {
          const size = entry.size
          const sameSize = Array.isArray(size) && size.length === 2
            && size[0] === img.width && size[1] === img.height
          if (!sameSize) outName = `${name}_${domSfx}_v${gi + 1}`
        }
        const dst = join(outAbs, `${outName}.png`)
        if (!existsSync(dst)) {
          let truthSize: [number, number] | undefined
          for (const member of members) {
            if (member.truth !== undefined) {
              truthSize = member.truth
              break
            }
          }
          let outputImage = img
          if (
            truthSize !== undefined
            && truthSize[0] !== 0
            && truthSize[1] !== 0
            && (outputImage.width !== truthSize[0] || outputImage.height !== truthSize[1])
          ) {
            outputImage = await resizeRgba(outputImage, truthSize[0], truthSize[1])
          }
          await writeRgbaPng(dst, outputImage)
          if (truthSize !== undefined && truthSize[0] !== 0 && truthSize[1] !== 0) {
            const meta = await sharp(dst).metadata()
            const gotWidth = meta.width
            const gotHeight = meta.height
            if (gotWidth !== truthSize[0] || gotHeight !== truthSize[1]) {
              throw new Error(
                `尺寸校正失败: ${dst} -> (${gotWidth}, ${gotHeight}) != 真值 (${truthSize[0]}, ${truthSize[1]})`,
              )
            }
          }
          stats.kept += 1
        }
        for (const member of members) {
          mapping[`${member.screen}/${name}`] = outName
          const existing = Object.hasOwn(manifest, name) ? manifest[name] : undefined
          let me: JsonRecord
          if (existing === undefined) {
            me = { md5s: [], size: [img.width, img.height], kept: outName }
            manifest[name] = me
          } else if (isRecord(existing)) {
            me = existing
          } else {
            throw new Error(`invalid manifest entry: ${name}`)
          }
          const md5s: unknown[] = Array.isArray(me.md5s) ? me.md5s : []
          me.md5s = md5s
          if (!md5s.includes(digest)) md5s.push(digest)
          stats.files += 1
        }
        if (gi > 0) stats.variants += 1
        clusters[outName] = repDisplay
      }
    }

    stats.approx_merged = stats.files - new Set(Object.values(mapping)).size
    const lines = [
      `入库 ${stats.kept} 张唯一(文件 ${stats.files},近似合并 ${stats.approx_merged},状态变体 ${stats.variants})`,
    ]
    const varList = Object.entries(mapping).filter(([, value]) => value.includes('_v')).slice(0, 8)
    if (varList.length > 0) {
      lines.push(`状态变体样例: ${pyJsonCompact(Object.fromEntries(varList))}`)
    }
    if (args.mapOut !== undefined && args.mapOut.length > 0) {
      const mapAbs = resolve(ctx.cwd, args.mapOut)
      writeFileSync(mapAbs, pyJsonIndented({ mapping, clusters }), 'utf8')
      lines.push(`映射表: ${args.mapOut}`)
    }
    writeFileSync(manifestPath, pyJsonIndented(manifest), 'utf8')
    return {
      exitCode: 0,
      output: lines.join('\n'),
      data: { mapping, clusters, stats },
    }
  } catch (error) {
    return { exitCode: 1, output: errorMessage(error), data: { ok: false, error: errorMessage(error) } }
  }
}
