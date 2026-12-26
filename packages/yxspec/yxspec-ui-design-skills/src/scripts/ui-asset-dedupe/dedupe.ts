/**
 * ui-asset-dedupe: cutout assets are deduplicated by MD5 exact hash and dHash
 * near matching into a unique asset library plus asset-map.json.
 * Converted from `dedupe.py`.
 * @module @deepseek-ai/dsh-yxspec-ui-design-skills/src/scripts/ui-asset-dedupe/dedupe
 */

import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, normalize, relative, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import {
  compareStrings,
  errorMessage,
  formatTimestamp,
  pyJoin,
  readJsonFile,
  requireJsonRecord,
  splitext,
  stringifyJson,
} from '../ui-visual/py-compat.ts'
import type { JsonRecord } from '../ui-visual/py-compat.ts'
import { decodeRgba, grayFromRgba, resampleBicubic } from '../ui-visual/image-ops.ts'
import type { RgbaImage } from '../ui-visual/image-ops.ts'

/** Model-facing description of the asset dedupe step. */
export const description = 'ui-asset-dedupe: 按 MD5 精确去重 + dHash 近似分组，'
  + '生成唯一素材库 assets/ 与 asset-map.json（元素→物理文件映射与内容哈希）。'

/** Operation parameters mirroring the original `dedupe.py` CLI flags. */
export const parameters = {
  mgdoc: {
    type: 'string',
    required: true,
    description: 'mgdoc.json 路径（元素含 assetFiles 相对切图路径）。',
  },
  out: {
    type: 'string',
    required: true,
    description: '输出目录（写入 assets/ 与 asset-map.json）。',
  },
  nearThreshold: {
    type: 'integer',
    description: 'dHash 64bit 汉明距离近似阈值（默认 6）；距离≤阈值且未自动合并的进 near_review。',
  },
  autoThreshold: {
    type: 'integer',
    description: 'dHash 同尺寸自动合并距离阈值（默认 4）。',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** One mgdoc element entry. */
interface DedupeElement extends JsonRecord {
  eid: string
  name: string
  assetFiles?: string[]
}

/** One mgdoc screen entry. */
interface DedupeScreen extends JsonRecord {
  id: string
  elements: DedupeElement[]
}

/** Parsed mgdoc document. */
interface DedupeMgdoc extends JsonRecord {
  screens: DedupeScreen[]
}

/** One screen/element reference to an asset file. */
interface SourceRef {
  screen: string
  element: string
  elementName: string
}

/** One source file collected from element references. */
interface SourceItem {
  refs: SourceRef[]
  md5?: string
  assetKey?: string
}

/** One unique asset entry written to asset-map.json. */
interface AssetRecord {
  key: string
  file: string
  md5: string
  dhash: bigint
  width: number
  height: number
  sources: SourceRef[]
}

/** One discarded source entry. */
interface DiscardRecord {
  origin: string
  reason: string
  of: string
  dhash_distance?: number
}

/** One automatic near-duplicate merge record. */
interface AutoMergedRecord {
  merged: string
  into: string
  distance: number
}

/** One near-duplicate review candidate. */
interface NearRecord {
  a: string
  b: string
  distance: number
  verdict: null
}

/** Default dHash near threshold. */
const DEFAULT_NEAR_THRESHOLD = 6
/** Default dHash automatic merge threshold. */
const DEFAULT_AUTO_THRESHOLD = 4

/** Sanitize an asset base name to `[A-Za-z0-9_]`. */
function sanitize(name: string): string {
  return name.replace(/[^A-Za-z0-9_]/gu, '_') || 'asset'
}

/** Compute the 64-bit dHash of a decoded RGBA image using Pillow pipelines. */
function dhashFromRgba(image: RgbaImage, size = 8): bigint {
  const gray = grayFromRgba(image)
  const resized = resampleBicubic(gray, image.width, image.height, 1, size + 1, size)
  const rowWidth = size + 1
  let bits = 0n
  for (let row = 0; row < size; row += 1) {
    for (let column = 0; column < size; column += 1) {
      const left = resized[row * rowWidth + column] ?? 0
      const right = resized[row * rowWidth + column + 1] ?? 0
      bits = (bits << 1n) | (left > right ? 1n : 0n)
    }
  }
  return bits
}

/** Count differing bits between two dHash values. */
function hamming(left: bigint, right: bigint): number {
  let value = left ^ right
  let count = 0
  while (value > 0n) {
    if ((value & 1n) === 1n) count += 1
    value >>= 1n
  }
  return count
}

/**
 * Deduplicate the mgdoc cutout assets and write the unique library and map.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed summary, and dedupe counts.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  try {
    const mgdocPath = resolve(ctx.cwd, args.mgdoc)
    const outDir = resolve(ctx.cwd, args.out)
    const nearThreshold = args.nearThreshold ?? DEFAULT_NEAR_THRESHOLD
    const autoThreshold = args.autoThreshold ?? DEFAULT_AUTO_THRESHOLD
    const mgdir = dirname(mgdocPath)
    const mgdocRecord = requireJsonRecord(readJsonFile(mgdocPath), 'mgdoc')
    if (!Array.isArray(mgdocRecord.screens)) throw new Error('mgdoc 缺少 screens 数组')
    const mgdoc = mgdocRecord as DedupeMgdoc
    const assetsDir = join(outDir, 'assets')
    mkdirSync(assetsDir, { recursive: true })

    const items = new Map<string, SourceItem>()
    for (const screen of mgdoc.screens) {
      for (const element of screen.elements) {
        for (const rel of element.assetFiles ?? []) {
          const origin = normalize(pyJoin(mgdir, rel))
          if (!existsSync(origin)) continue
          const ref: SourceRef = {
            screen: screen.id,
            element: element.eid,
            elementName: element.name,
          }
          const existing = items.get(origin)
          if (existing === undefined) items.set(origin, { refs: [ref] })
          else existing.refs.push(ref)
        }
      }
    }

    const groups = new Map<string, string[]>()
    for (const origin of items.keys()) {
      const digest = createHash('md5').update(readFileSync(origin)).digest('hex')
      const item = items.get(origin)
      if (item !== undefined) item.md5 = digest
      const existing = groups.get(digest)
      if (existing === undefined) groups.set(digest, [origin])
      else existing.push(origin)
    }

    let assets: AssetRecord[] = []
    const discarded: DiscardRecord[] = []
    const usedNames = new Set<string>()
    for (const [hash, origins] of groups) {
      const keep = [...origins].sort(compareStrings)[0]
      if (keep === undefined) continue
      const [stem, extension] = splitext(basename(keep))
      const base = sanitize(stem)
      let key = base
      let suffix = 2
      while (usedNames.has(key)) {
        key = `${base}_${suffix}`
        suffix += 1
      }
      usedNames.add(key)
      const ext = extension.toLowerCase() || '.png'
      const filename = `${key}_${hash.slice(0, 8)}${ext}`
      copyFileSync(keep, join(assetsDir, filename))
      const rgba = await decodeRgba(keep)
      const item = items.get(keep)
      const sources = item === undefined ? [] : item.refs
      assets.push({
        key,
        file: `assets/${filename}`,
        md5: hash,
        dhash: dhashFromRgba(rgba),
        width: rgba.width,
        height: rgba.height,
        sources,
      })
      for (const duplicate of origins) {
        const duplicateItem = items.get(duplicate)
        if (duplicateItem !== undefined) duplicateItem.assetKey = key
        if (duplicate !== keep) {
          discarded.push({
            origin: relative(mgdir, duplicate),
            reason: 'exact_dup',
            of: key,
          })
        }
      }
    }

    const near: NearRecord[] = []
    const autoMerged: AutoMergedRecord[] = []
    const alias = new Map<string, string>()
    const representatives = [...assets].sort((left, right) => {
      if (left.dhash < right.dhash) return -1
      if (left.dhash > right.dhash) return 1
      return 0
    })
    for (let i = 0; i < representatives.length; i += 1) {
      const left = representatives[i]
      if (left === undefined) continue
      if (alias.has(left.key)) continue
      for (let j = i + 1; j < representatives.length; j += 1) {
        const right = representatives[j]
        if (right === undefined) continue
        if (alias.has(right.key)) continue
        if (left.width !== right.width || left.height !== right.height) continue
        const distance = hamming(left.dhash, right.dhash)
        if (distance <= autoThreshold) {
          alias.set(right.key, left.key)
          autoMerged.push({ merged: right.key, into: left.key, distance })
        } else if (distance <= nearThreshold) {
          near.push({ a: left.key, b: right.key, distance, verdict: null })
        }
      }
    }

    if (alias.size > 0) {
      const byKey = new Map(assets.map(asset => [asset.key, asset]))
      for (const [merged, into] of alias) {
        const target = byKey.get(into)
        const source = byKey.get(merged)
        if (target !== undefined && source !== undefined) {
          target.sources.push(...source.sources)
        }
        const mergedRecord = autoMerged.find(record => record.merged === merged)
        discarded.push({
          origin: `asset:${merged}`,
          reason: 'auto_near_dup',
          of: into,
          dhash_distance: mergedRecord?.distance ?? 0,
        })
      }
      for (const merged of alias.keys()) {
        const asset = byKey.get(merged)
        if (asset === undefined) continue
        try {
          unlinkSync(join(assetsDir, basename(asset.file)))
        } catch (_error) {
          // Missing or locked files are ignored like the original OSError pass.
        }
      }
      assets = assets.filter(asset => !alias.has(asset.key))
    }

    const elementMap: Record<string, string[]> = {}
    for (const screen of mgdoc.screens) {
      for (const element of screen.elements) {
        const rawKeys = new Set<string>()
        for (const rel of element.assetFiles ?? []) {
          const origin = normalize(pyJoin(mgdir, rel))
          const item = items.get(origin)
          if (item !== undefined && item.assetKey !== undefined) rawKeys.add(item.assetKey)
        }
        const aliasedKeys = new Set<string>()
        for (const key of rawKeys) aliasedKeys.add(alias.get(key) ?? key)
        const keys = [...aliasedKeys].sort(compareStrings)
        if (keys.length > 0) elementMap[`${screen.id}|${element.eid}`] = keys
      }
    }

    const amap = {
      assetmap_version: '2.0',
      generated_at: formatTimestamp(),
      library: 'assets/',
      mgdoc: basename(args.mgdoc),
      assets,
      discarded,
      auto_merged: autoMerged,
      near_review: near,
      element_map: elementMap,
    }
    writeFileSync(join(outDir, 'asset-map.json'), stringifyJson(amap, 1), 'utf8')
    const output = `素材 ${items.size} → 唯一 ${assets.length} `
      + `(精确 ${discarded.length} 中含自动合并 ${autoMerged.length}) | 近似待人工 ${near.length}`
    return {
      exitCode: 0,
      output,
      data: {
        assetMap: join(outDir, 'asset-map.json'),
        sources: items.size,
        assets: assets.length,
        discarded: discarded.length,
        autoMerged: autoMerged.length,
        nearReview: near.length,
        elements: Object.keys(elementMap).length,
      },
    }
  } catch (error) {
    return { exitCode: 1, output: errorMessage(error) }
  }
}
