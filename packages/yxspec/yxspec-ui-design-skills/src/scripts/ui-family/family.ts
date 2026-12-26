/**
 * ui-family: mgdoc + asset-map become evidence-based screen clusters, a
 * family report, side-by-side comparison PNGs, families.json, and family
 * specification XML files. Converted from `family.py`.
 * @module @deepseek-ai/dsh-yxspec-ui-design-skills/src/scripts/ui-family/family
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import {
  compareStrings,
  errorMessage,
  formatFixed,
  formatPercent,
  formatTimestamp,
  isRecord,
  PyFloatValue,
  pyStr,
  pyTruthy,
  readJsonFile,
  requireJsonRecord,
  stringifyJson,
} from '../ui-visual/py-compat.ts'
import type { JsonRecord } from '../ui-visual/py-compat.ts'
import {
  createRgbImage,
  drawRectOutline,
  drawText,
  parseHexColor,
  pasteFirstAssetFile,
  pasteRgb,
  writePngRgb,
} from '../ui-visual/image-ops.ts'
import type { RgbImage, TextMaskCache } from '../ui-visual/image-ops.ts'

/** Model-facing description of the page-family analyzer. */
export const description = 'ui-family: mgdoc + asset-map → 双证据聚类 → 分族报告 + 并排对比图 '
  + '+ families.json + 族规格 XML。'

/** Operation parameters mirroring the original `family.py` CLI flags. */
export const parameters = {
  mgdoc: {
    type: 'string',
    required: true,
    description: 'mgdoc.json 路径。',
  },
  assetMap: {
    type: 'string',
    required: true,
    description: 'asset-map.json 路径（element_map 提供内容键）。',
  },
  out: {
    type: 'string',
    required: true,
    description: '输出目录（写入 family-report.md、families.json、family-compare/、xml/）。',
  },
  threshold: {
    type: 'number',
    description: '底座占比阈值（默认 0.6）；达到阈值的同域屏幕建边。',
  },
  domainName: {
    type: 'string',
    description: '报告与 families.json 中的域名覆盖；默认取 mgdoc.domain。',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Fixed element rectangle `[x, y, width, height]`. */
type FamilyRect = [number, number, number, number]

/** One mgdoc element entry. */
interface FamilyElement extends JsonRecord {
  eid: string
  name: string
  rect: FamilyRect
  text?: unknown
  assetFiles?: string[]
}

/** One mgdoc screen entry. */
interface FamilyScreen extends JsonRecord {
  id: string
  name: string
  domain?: string | null
  canvas: { width?: number | null; height?: number | null }
  elements: FamilyElement[]
}

/** Parsed mgdoc document. */
interface FamilyMgdoc extends JsonRecord {
  screens: FamilyScreen[]
  domain?: string | null
}

/** One screen element feature used for matching. */
interface Feature {
  /** Content key: asset key when mapped, otherwise the element name. */
  key: string
  /** Normalized center x. */
  cx: number
  /** Normalized center y. */
  cy: number
  /** Normalized area. */
  area: number
  /** Source element. */
  el: FamilyElement
}

/** Result of matching two feature lists. */
interface MatchResult {
  /** Matched pairs where the first feature belongs to the left screen. */
  pairs: Array<[Feature, Feature]>
  /** Unmatched left features. */
  ua: Feature[]
  /** Unmatched right features. */
  ub: Feature[]
}

/** One element difference from the family reference screen. */
interface ChangeRecord {
  eid: string
  name: string
  op: string
  note: string
}

/** One family state variant. */
interface VariantRecord {
  state: string
  screen: string
  name: string
  bbox: number[] | null
  changes: ChangeRecord[]
}

/** One page family record. */
interface FamilyRecord {
  id: string
  name: string
  base_ratio: number
  base_keys: string[]
  screens: string[]
  variants: VariantRecord[]
}

/** Center-point matching tolerance in normalized screen width. */
const POS_TOL = 0.08

/** Thumbnail width in pixels. */
const THUMB_WIDTH = 320
/** Thumbnail height in pixels. */
const THUMB_HEIGHT = 188
/** Height of the title band below each thumbnail row. */
const THUMB_BAND = 18

/** Read the first mapped asset key for a `screen|element` entry. */
function firstAssetKey(amap: JsonRecord, entryKey: string): string | null {
  const raw = amap.element_map
  if (!isRecord(raw)) return null
  const value = raw[entryKey]
  if (!Array.isArray(value)) return null
  const items: readonly unknown[] = value
  const first = items[0]
  return typeof first === 'string' ? first : null
}

/** Domain value with Python `dict.get("domain")` semantics. */
function domainOf(screen: FamilyScreen): string | null {
  if (!Object.hasOwn(screen, 'domain')) return null
  return screen.domain ?? null
}

/** Extract screen features, skipping full-canvas backgrounds. */
function screenFeats(screen: FamilyScreen, amap: JsonRecord): Feature[] {
  const width = Number(screen.canvas.width || 1)
  const height = Number(screen.canvas.height || 1)
  const feats: Feature[] = []
  for (const element of screen.elements) {
    const [x, y, elementWidth, elementHeight] = element.rect
    if (elementWidth <= 0 || elementHeight <= 0) continue
    if ((elementWidth * elementHeight) / (width * height) >= 0.95) continue
    const first = firstAssetKey(amap, `${screen.id}|${element.eid}`)
    const key = first === null ? `name:${element.name}` : `img:${first}`
    feats.push({
      key,
      cx: (x + elementWidth / 2) / width,
      cy: (y + elementHeight / 2) / height,
      area: (elementWidth * elementHeight) / (width * height),
      el: element,
    })
  }
  return feats
}

/** Greedy match of same-key features within the center tolerance. */
function matchScreens(left: Feature[], right: Feature[]): MatchResult {
  const buckets = new Map<string, Feature[]>()
  for (const feature of left) {
    const existing = buckets.get(feature.key)
    if (existing === undefined) buckets.set(feature.key, [feature])
    else existing.push(feature)
  }
  const pairs: Array<[Feature, Feature]> = []
  const used = new Set<Feature>()
  for (const candidate of right) {
    let best: { distance: number; feature: Feature } | null = null
    for (const feature of buckets.get(candidate.key) ?? []) {
      if (used.has(feature)) continue
      const distance = Math.sqrt((feature.cx - candidate.cx) ** 2 + (feature.cy - candidate.cy) ** 2)
      if (distance <= POS_TOL && (best === null || distance < best.distance)) {
        best = { distance, feature }
      }
    }
    if (best !== null) {
      used.add(best.feature)
      pairs.push([best.feature, candidate])
    }
  }
  const matchedLeft = new Set(pairs.map(pair => pair[0]))
  const matchedRight = new Set(pairs.map(pair => pair[1]))
  return {
    pairs,
    ua: left.filter(feature => !matchedLeft.has(feature)),
    ub: right.filter(feature => !matchedRight.has(feature)),
  }
}

/** Score two feature lists by matched area over the smaller total area. */
function pairScore(left: Feature[], right: Feature[]): MatchResult & { score: number } {
  const { pairs, ua, ub } = matchScreens(left, right)
  let totalLeft = 0
  for (const feature of left) totalLeft += feature.area
  let totalRight = 0
  for (const feature of right) totalRight += feature.area
  const denominator = Math.min(totalLeft, totalRight) || 1
  let base = 0
  for (const [a, b] of pairs) base += Math.min(a.area, b.area)
  return { score: base / denominator, pairs, ua, ub }
}

/** Compute the bounding box of unmatched features clipped to the canvas. */
function unionBbox(feats: Feature[], screen: FamilyScreen): FamilyRect | null {
  const width = Number(screen.canvas.width)
  const height = Number(screen.canvas.height)
  const xs: number[] = []
  const ys: number[] = []
  const xe: number[] = []
  const ye: number[] = []
  for (const feature of feats) {
    const [x, y, elementWidth, elementHeight] = feature.el.rect
    xs.push(Math.max(0, x))
    ys.push(Math.max(0, y))
    xe.push(Math.min(width, x + elementWidth))
    ye.push(Math.min(height, y + elementHeight))
  }
  if (xs.length === 0) return null
  let minX = xs[0] ?? 0
  let minY = ys[0] ?? 0
  let maxX = xe[0] ?? 0
  let maxY = ye[0] ?? 0
  for (const value of xs) if (value < minX) minX = value
  for (const value of ys) if (value < minY) minY = value
  for (const value of xe) if (value > maxX) maxX = value
  for (const value of ye) if (value > maxY) maxY = value
  return [minX, minY, maxX - minX, maxY - minY]
}

/** Derive a unique state name from a screen name. */
function stateName(screenName: string, used: Set<string>, screenId = ''): string {
  let name = screenName.replace(/^qb_/, '')
  name = name.replace(/^收音机[-—]?/, '')
  name = name.replace(/[^A-Za-z0-9_]+/gu, '_').replace(/^_+|_+$/g, '').toLowerCase()
  if (!name) name = `s${screenId.replaceAll(':', '_').toLowerCase()}`
  const base = name
  let suffix = 2
  while (used.has(name)) {
    name = `${base}_${suffix}`
    suffix += 1
  }
  used.add(name)
  return name
}

/** Cluster screens within the same domain by thresholded pairwise scores. */
function cluster(
  screens: FamilyScreen[],
  feats: Feature[][],
  threshold: number,
): { components: number[][]; edges: Map<string, number> } {
  const count = screens.length
  const adj: Array<Set<number>> = Array.from({ length: count }, () => new Set<number>())
  const edges = new Map<string, number>()
  for (let i = 0; i < count; i += 1) {
    for (let j = i + 1; j < count; j += 1) {
      const leftScreen = screens[i]
      const rightScreen = screens[j]
      if (leftScreen === undefined || rightScreen === undefined) continue
      if (domainOf(leftScreen) !== domainOf(rightScreen)) continue
      const score = pairScore(feats[i] ?? [], feats[j] ?? []).score
      if (score >= threshold) {
        adj[i]?.add(j)
        adj[j]?.add(i)
        edges.set(`${i},${j}`, score)
      }
    }
  }
  const components: number[][] = []
  const seen = new Set<number>()
  for (let i = 0; i < count; i += 1) {
    if (seen.has(i)) continue
    const stack = [i]
    const component: number[] = []
    seen.add(i)
    while (stack.length > 0) {
      const current = stack.pop()
      if (current === undefined) continue
      component.push(current)
      for (const neighbor of adj[current] ?? []) {
        if (seen.has(neighbor)) continue
        seen.add(neighbor)
        stack.push(neighbor)
      }
    }
    component.sort((left, right) => left - right)
    components.push(component)
  }
  return { components, edges }
}

/** Render a side-by-side thumbnail comparison sheet for one family. */
async function renderCompare(
  screens: readonly FamilyScreen[],
  mgdir: string,
  outPng: string,
): Promise<void> {
  const thumbs: RgbImage[] = []
  const textCache: TextMaskCache = new Map()
  const outline = parseHexColor('#5B8DD9')
  const titleColor = parseHexColor('#FFD866')
  for (const screen of screens) {
    const image = createRgbImage(THUMB_WIDTH, THUMB_HEIGHT, parseHexColor('#202836'))
    const canvasWidth = Number(screen.canvas.width || 1024)
    const canvasHeight = Number(screen.canvas.height || 600)
    for (const element of screen.elements) {
      const [x, y, elementWidth, elementHeight] = element.rect
      const drawn = await pasteFirstAssetFile(
        image,
        mgdir,
        element.assetFiles,
        Math.max(1, Math.trunc(elementWidth * THUMB_WIDTH / canvasWidth)),
        Math.max(1, Math.trunc(elementHeight * THUMB_HEIGHT / canvasHeight)),
        Math.trunc(x * THUMB_WIDTH / canvasWidth),
        Math.trunc(y * THUMB_HEIGHT / canvasHeight),
      )
      if (!drawn) {
        drawRectOutline(
          image,
          x * THUMB_WIDTH / canvasWidth,
          y * THUMB_HEIGHT / canvasHeight,
          (x + elementWidth) * THUMB_WIDTH / canvasWidth,
          (y + elementHeight) * THUMB_HEIGHT / canvasHeight,
          outline,
          1,
        )
      }
    }
    await drawText(image, 4, 2, screen.name.slice(0, 28), titleColor, textCache)
    thumbs.push(image)
  }
  const columns = Math.min(thumbs.length, 4)
  const rows = Math.floor((thumbs.length + columns - 1) / columns)
  const sheet = createRgbImage(
    columns * THUMB_WIDTH,
    rows * (THUMB_HEIGHT + THUMB_BAND),
    parseHexColor('#12161F'),
  )
  for (let index = 0; index < thumbs.length; index += 1) {
    const thumb = thumbs[index]
    if (thumb === undefined) continue
    const column = index % columns
    const row = Math.floor(index / columns)
    pasteRgb(sheet, thumb, column * THUMB_WIDTH, row * (THUMB_HEIGHT + THUMB_BAND) + THUMB_BAND)
  }
  await writePngRgb(outPng, sheet)
}

/** Escape XML text like Python `xml.sax.saxutils.escape`. */
function escapeXml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

/** Write one family specification XML file. */
function writeFamilyXml(family: FamilyRecord, path: string): void {
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!-- 族规格:由 ui-family 生成,人工定案后生效;状态表另交 swe-analysis -->',
    `<ui-family id="${escapeXml(family.id)}" name="${escapeXml(family.name)}" `
      + `screens="${family.screens.length}" base-ratio="${formatFixed(family.base_ratio, 2)}" `
      + `generated-at="${formatTimestamp()}">`,
    `  <!-- 公共底座内容键:${escapeXml(family.base_keys.slice(0, 12).join(', '))} -->`,
    `  <base keys="${escapeXml(family.base_keys.slice(0, 24).join(' '))}"/>`,
  ]
  for (const variant of family.variants) {
    lines.push(
      `  <variant state="${escapeXml(variant.state)}" screen="${escapeXml(variant.screen)}" `
        + `name="${escapeXml(variant.name)}">`,
    )
    if (variant.bbox !== null && variant.bbox.length > 0) {
      lines.push(
        `    <!-- 变化区(像素): x=${pyStr(variant.bbox[0] ?? 0)} y=${pyStr(variant.bbox[1] ?? 0)} `
          + `w=${pyStr(variant.bbox[2] ?? 0)} h=${pyStr(variant.bbox[3] ?? 0)} -->`,
      )
    }
    for (const change of variant.changes) {
      lines.push(
        `    <change target="${escapeXml(change.eid)}" element="${escapeXml(change.name)}" `
          + `op="${escapeXml(change.op)}" note="${escapeXml(change.note)}"/>`,
      )
    }
    lines.push('  </variant>')
  }
  lines.push('  <!-- nav:族间导航;设计稿无跳转数据,由人工/澄清补充 -->')
  lines.push('  <nav/>')
  lines.push('</ui-family>')
  writeFileSync(path, `${lines.join('\n')}\n`, 'utf8')
}

/** Text field normalized like Python `value or ""`. */
function textValue(element: FamilyElement): string {
  return pyTruthy(element.text) ? pyStr(element.text) : ''
}

/** Sorted copy of an element's asset file list. */
function sortedAssets(element: FamilyElement): string[] {
  return [...(element.assetFiles ?? [])].sort(compareStrings)
}

/** Whether two asset file lists are equal after sorting. */
function sameAssets(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false
  }
  return true
}

/**
 * Cluster screens into families and write the report, JSON, XML, and comparison images.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed summary, and generated artifact paths.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  try {
    const mgdocPath = resolve(ctx.cwd, args.mgdoc)
    const amapPath = resolve(ctx.cwd, args.assetMap)
    const outDir = resolve(ctx.cwd, args.out)
    const threshold = args.threshold ?? 0.6
    const mgdir = dirname(mgdocPath)
    const mgdocRecord = requireJsonRecord(readJsonFile(mgdocPath), 'mgdoc')
    if (!Array.isArray(mgdocRecord.screens)) throw new Error('mgdoc 缺少 screens 数组')
    const mgdoc = mgdocRecord as FamilyMgdoc
    const amap = requireJsonRecord(readJsonFile(amapPath), 'asset-map')
    const screens = mgdoc.screens
    const feats = screens.map(screen => screenFeats(screen, amap))
    const { components } = cluster(screens, feats, threshold)
    components.sort((left, right) => right.length - left.length)

    mkdirSync(join(outDir, 'family-compare'), { recursive: true })
    mkdirSync(join(outDir, 'xml'), { recursive: true })

    const rawDocDomain: unknown = Object.hasOwn(mgdoc, 'domain') ? (mgdoc.domain ?? null) : ''
    const domainForJson: unknown = args.domainName ? args.domainName : rawDocDomain
    const domainForReport = typeof domainForJson === 'string' ? domainForJson : pyStr(domainForJson)

    const families: FamilyRecord[] = []
    const report: string[] = [
      '# ui-family 分族建议报告',
      '',
      `- 时间: ${formatTimestamp()}  阈值: ${threshold}  屏数: ${screens.length}`,
      `- 域: ${domainForReport}`,
      '',
    ]
    const usedStates = new Set<string>()
    for (let familyIndex = 0; familyIndex < components.length; familyIndex += 1) {
      const component = components[familyIndex]
      if (component === undefined) continue
      const fid = `F${String(familyIndex + 1).padStart(3, '0')}`
      const members: FamilyScreen[] = []
      for (const index of component) {
        const member = screens[index]
        if (member !== undefined) members.push(member)
      }
      const scores: number[] = []
      for (let a = 0; a < component.length; a += 1) {
        for (let b = a + 1; b < component.length; b += 1) {
          const leftFeats = feats[component[a] ?? -1]
          const rightFeats = feats[component[b] ?? -1]
          if (leftFeats === undefined || rightFeats === undefined) continue
          scores.push(pairScore(leftFeats, rightFeats).score)
        }
      }
      let scoreSum = 0
      for (const score of scores) scoreSum += score
      const baseRatio = scores.length > 0 ? scoreSum / scores.length : 1
      const keySets: Array<Set<string>> = []
      for (const index of component) {
        const screenFeatsList = feats[index] ?? []
        keySets.push(new Set(screenFeatsList.map(feature => feature.key)))
      }
      let baseKeys: string[] = []
      const firstKeySet = keySets[0]
      if (firstKeySet !== undefined) {
        const intersection = new Set(firstKeySet)
        for (const keySet of keySets.slice(1)) {
          for (const key of [...intersection]) {
            if (!keySet.has(key)) intersection.delete(key)
          }
        }
        baseKeys = [...intersection].sort(compareStrings)
      }
      const refIndex = component[0]
      const refScreen = refIndex === undefined ? undefined : screens[refIndex]
      if (refIndex === undefined || refScreen === undefined) continue
      const refFeats = feats[refIndex] ?? []
      const variants: VariantRecord[] = []
      for (const index of component) {
        const screen = screens[index]
        if (screen === undefined) continue
        const { pairs, ub } = pairScore(refFeats, feats[index] ?? [])
        const changes: ChangeRecord[] = []
        for (const feature of ub) {
          changes.push({
            eid: feature.el.eid,
            name: feature.el.name,
            op: 'diff',
            note: `与基准 ${refScreen.name} 不匹配`,
          })
        }
        const referenceElements = new Map<string, FamilyElement>()
        for (const [reference] of pairs) referenceElements.set(reference.el.name, reference.el)
        for (const [, currentFeature] of pairs) {
          const current = currentFeature.el
          const reference = referenceElements.get(current.name)
          if (reference === undefined) continue
          if (textValue(reference) !== textValue(current)) {
            changes.push({
              eid: current.eid,
              name: current.name,
              op: 'text',
              note: `${textValue(reference) || '∅'} → ${textValue(current) || '∅'}`,
            })
          }
          if (!sameAssets(sortedAssets(reference), sortedAssets(current))) {
            changes.push({
              eid: current.eid,
              name: current.name,
              op: 'asset',
              note: '素材引用不同',
            })
          }
        }
        variants.push({
          state: stateName(screen.name, usedStates, screen.id),
          screen: screen.id,
          name: screen.name,
          bbox: unionBbox(ub, screen),
          changes,
        })
      }
      const family: FamilyRecord = {
        id: fid,
        name: members[0]?.name ?? '',
        base_ratio: baseRatio,
        base_keys: baseKeys,
        screens: members.map(member => member.id),
        variants,
      }
      families.push(family)
      const compareDisplay = join(args.out, 'family-compare', `${fid}.png`)
      await renderCompare(members, mgdir, join(outDir, 'family-compare', `${fid}.png`))
      report.push(
        `## ${fid} · ${family.name}(建议族,待定案)`,
        `- 成员 ${members.length} 屏,底座占比 ${formatPercent(baseRatio)}:`,
        `  ${members.map(member => member.name).join(', ')}`,
        `- 公共底座 ${baseKeys.length} 项;变化区与状态表见 xml/ui-family-${fid}.xml`,
        `- 对比图: ${compareDisplay}`,
        '',
      )
    }

    const familiesDoc = {
      domain: domainForJson,
      generated_at: formatTimestamp(),
      threshold: new PyFloatValue(threshold),
      families: families.map(family => ({
        ...family,
        base_ratio: new PyFloatValue(family.base_ratio),
      })),
    }
    writeFileSync(join(outDir, 'families.json'), stringifyJson(familiesDoc, 1), 'utf8')
    for (const family of families) {
      writeFamilyXml(family, join(outDir, 'xml', `ui-family-${family.id}.xml`))
    }
    writeFileSync(join(outDir, 'family-report.md'), `${report.join('\n')}\n`, 'utf8')
    const familySummary = families
      .map(family => `${family.id}(${family.screens.length}屏/${formatPercent(family.base_ratio)})`)
      .join(', ')
    const output = [
      `分族 ${families.length} 族: ${familySummary}`,
      `报告: ${join(args.out, 'family-report.md')}`,
    ].join('\n')
    return {
      exitCode: 0,
      output,
      data: {
        families: families.length,
        report: join(outDir, 'family-report.md'),
        familiesJson: join(outDir, 'families.json'),
        compare: join(outDir, 'family-compare'),
        xml: join(outDir, 'xml'),
      },
    }
  } catch (error) {
    return { exitCode: 1, output: errorMessage(error) }
  }
}
