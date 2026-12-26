/**
 * ui-visual EEZ project generator: mgdoc + deduplicated asset library become a
 * LVGL 9.0 `.eez-project` JSON with per-domain pages, bitmaps, fonts, and
 * element click-navigation actions. Converted from `eez_project.py`.
 * @module @deepseek-ai/dsh-yxspec-ui-design-skills/src/scripts/ui-visual/eez-project
 */

import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import {
  errorMessage,
  formatTimestamp,
  isRecord,
  pyJoin,
  pyStr,
  pyTruthy,
  readJsonFile,
  requireJsonRecord,
} from './py-compat.ts'
import type { JsonRecord } from './py-compat.ts'
import { build_bindings } from './nav-builder.ts'

/** Model-facing description of the EEZ project generator. */
export const description = 'ui-visual EEZ 生成器: mgdoc + 素材库 → .eez-project(LVGL 9.0)，'
  + '每屏一 Page、位图内嵌、元素级点击导航与中文字体。'

/** Operation parameters mirroring the original `eez_project.py` CLI flags. */
export const parameters = {
  mgdoc: {
    type: 'string',
    required: true,
    description: 'mgdoc.json 路径。',
  },
  assetMap: {
    type: 'string',
    required: true,
    description: 'asset-map.json 路径（素材 key → 文件映射与 element_map）。',
  },
  out: {
    type: 'string',
    required: true,
    description: '输出目录（写入 ui-project.eez-project）。',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Fixed element rectangle `[x, y, width, height]`. */
type EezRect = [number, number, number, number]

/** One mgdoc element entry. */
interface EezElement extends JsonRecord {
  eid: string
  name: string
  rect: EezRect
  z?: number
  text?: unknown
  font?: unknown
  elementNoteObjs?: Array<{ note?: string | null }>
}

/** One mgdoc screen entry. */
interface EezScreen extends JsonRecord {
  id: string
  name: string
  domain?: string | null
  canvas: { width?: number | null; height?: number | null }
  elements: EezElement[]
}

/** Parsed mgdoc document. */
interface EezMgdoc extends JsonRecord {
  screens: EezScreen[]
}

/** One EEZ general-settings record. */
interface EezGeneral extends JsonRecord {
  displayWidth?: number
  displayHeight?: number
  description?: string
}

/** EEZ settings record. */
interface EezSettings extends JsonRecord {
  general: EezGeneral
}

/** EEZ global variables record. */
interface EezVariables extends JsonRecord {
  globalVariables?: unknown[]
}

/** Parsed sample EEZ project. */
interface EezBase extends JsonRecord {
  settings: EezSettings
  variables: EezVariables
  bitmaps?: unknown
  fonts?: unknown
  userPages?: unknown
  actions?: unknown
}

/** Source font sizes generated for the EEZ project. */
const FONT_SIZES: readonly number[] = [28]

/** Known Chinese domain names to ASCII page prefixes. */
const DOM_EN: Readonly<Record<string, string>> = {
  主页: 'home',
  收音机: 'radio',
  空调: 'hvac',
  蓝牙电话: 'btphone',
  视频: 'video',
  设置: 'settings',
  音乐: 'music',
  图片: 'gallery',
}

/** Directory of the bundled modules, used to locate shared skill resources. */
const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))

/** Locate one resource shared with the original Python skill scripts. */
function findResource(cwd: string, name: string): string | null {
  const candidates: string[] = [join(SCRIPT_DIR, name)]
  const visited = new Set<string>()
  for (const start of [SCRIPT_DIR, cwd]) {
    let dir = resolve(start)
    while (!visited.has(dir)) {
      visited.add(dir)
      candidates.push(join(dir, 'yxspec-skills', 'yxspec', 'ui-visual', 'scripts', name))
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

/** Resolve an environment-provided path against the tool working directory. */
function resolveEnvPath(value: string | undefined, fallback: string, cwd: string): string {
  if (value === undefined) return fallback
  if (value === '') return ''
  return isAbsolute(value) ? value : resolve(cwd, value)
}

/** Generate a UUID v4 string like Python's `uuid.uuid4()`. */
function uid(): string {
  return randomUUID()
}

/** Sanitize a name to `[A-Za-z0-9_]` and truncate like the original helper. */
function sanitize(name: string, length = 40): string {
  const replaced = Array.from(name.replace(/[^A-Za-z0-9_]/gu, '_')).slice(0, length).join('')
  return replaced || 'x'
}

/** Pick the nearest configured font size for a requested element font size. */
function nearestSize(fontSize: unknown): number {
  const value = pyTruthy(fontSize) ? Math.trunc(Number(fontSize)) : 24
  let best = FONT_SIZES[0] ?? 28
  let bestDistance = Math.abs(best - value)
  for (const size of FONT_SIZES) {
    const distance = Math.abs(size - value)
    if (distance < bestDistance) {
      best = size
      bestDistance = distance
    }
  }
  return best
}

/** Map a domain field to its EEZ page prefix. */
function domainPrefix(screen: EezScreen): string {
  const hasDomain = Object.hasOwn(screen, 'domain')
  const rawDomain = hasDomain ? screen.domain : undefined
  const lookup = hasDomain ? (rawDomain ?? '') : ''
  if (typeof lookup === 'string' && Object.hasOwn(DOM_EN, lookup)) {
    const mapped = DOM_EN[lookup]
    if (mapped !== undefined) return mapped
  }
  if (typeof rawDomain === 'string') return sanitize(rawDomain, 10)
  if (!hasDomain) return sanitize('dom', 10)
  return sanitize(pyStr(rawDomain ?? null), 10)
}

/** Sort elements by z ascending, preserving document order on ties. */
function sortedElements(elements: readonly EezElement[]): EezElement[] {
  return [...elements].sort((left, right) => (left.z ?? 0) - (right.z ?? 0))
}

/** Build the asset key → absolute file path map from asset-map.json. */
function parseAssetFileMap(mgdir: string, amap: JsonRecord): Map<string, string> {
  const result = new Map<string, string>()
  if (!Array.isArray(amap.assets)) throw new Error('asset-map 缺少 assets 数组')
  const assets: readonly unknown[] = amap.assets
  for (const entry of assets) {
    if (!isRecord(entry)) continue
    const key = entry.key
    const file = entry.file
    if (typeof key !== 'string' || typeof file !== 'string') {
      throw new Error('asset-map.assets 项缺少 key/file')
    }
    result.set(key, pyJoin(mgdir, file))
  }
  return result
}

/** Build the `screen|element` → asset key list map from asset-map.json. */
function parseElementMap(amap: JsonRecord): Map<string, string[]> {
  const result = new Map<string, string[]>()
  const raw = amap.element_map
  if (!isRecord(raw)) return result
  for (const [key, value] of Object.entries(raw)) {
    if (!Array.isArray(value)) continue
    const items: readonly unknown[] = value
    const keys: string[] = []
    for (const item of items) {
      if (typeof item === 'string') keys.push(item)
    }
    result.set(key, keys)
  }
  return result
}

/** Deep-clone one widget template record. */
function cloneTemplate(value: unknown, label: string): JsonRecord {
  if (!isRecord(value)) throw new Error(`${label} 不是 JSON 对象`)
  return structuredClone(value)
}

/**
 * Build one EEZ widget from a widget template with the validated overrides.
 * @param templates - parsed widget-templates.json.
 * @param wtype - template/widget type key.
 * @param x - left coordinate.
 * @param y - top coordinate.
 * @param width - requested width, or falsy for the type default.
 * @param height - requested height, or falsy for the type default.
 * @param image - asset key for image widgets, or null.
 * @param text - literal text for label widgets, or null.
 * @param objname - optional exported object name.
 * @returns the cloned widget record ready for serialization.
 */
function makeWidget(
  templates: JsonRecord,
  wtype: string,
  x: number,
  y: number,
  width: number,
  height: number,
  image: string | null = null,
  text: unknown = null,
  objname = '',
): JsonRecord {
  const rawTemplate = templates[wtype] ?? templates.LVGLPanelWidget
  const widget = cloneTemplate(rawTemplate, `widget 模板 ${wtype}`)
  const defaultWidth = wtype === 'LVGLLabelWidget' ? 120 : 40
  const defaultHeight = wtype === 'LVGLLabelWidget' ? 24 : 40
  widget.objID = uid()
  widget.left = Math.trunc(Number(x))
  widget.top = Math.trunc(Number(y))
  widget.width = Math.trunc(Number(pyTruthy(width) ? width : defaultWidth))
  widget.height = Math.trunc(Number(pyTruthy(height) ? height : defaultHeight))
  widget.leftUnit = 'px'
  widget.topUnit = 'px'
  widget.widthUnit = 'px'
  widget.heightUnit = 'px'
  widget.style = {
    objID: uid(),
    useStyle: 'default',
    conditionalStyles: [],
    childStyles: [],
  }
  widget.localStyles = { objID: uid() }
  delete widget.identifier
  delete widget.hiddenFlag
  delete widget.hiddenFlagType
  if (image !== null) widget.image = image
  if (text !== null) {
    widget.text = pyStr(text)
    widget.textType = 'literal'
    const localStyles = widget.localStyles
    if (isRecord(localStyles)) {
      localStyles.definition = {
        MAIN: { DEFAULT: { text_color: '#FFFFFF', text_align: 'CENTER' } },
      }
    }
  }
  if (objname) widget.objName = objname
  return widget
}

/** Build the embedded Chinese font records from the sample font template. */
function buildCnFonts(ttfPath: string, sampleFont: JsonRecord | null): JsonRecord[] {
  if (sampleFont === null || !existsSync(ttfPath)) return []
  const encoded = readFileSync(ttfPath).toString('base64')
  const fonts: JsonRecord[] = []
  for (const size of FONT_SIZES) {
    const font = structuredClone(sampleFont)
    font.objID = uid()
    font.name = `sourcehan_${size}`
    font.embeddedFontFile = encoded
    font.height = size
    const ascent = Math.round(size * 0.86)
    font.ascent = ascent
    font.descent = size - ascent
    font.lvglBinFile = ''
    fonts.push(font)
  }
  return fonts
}

/** Build the action object for an element click handler. */
function clickAction(binding: { targetPage: string | null; back: boolean }): JsonRecord {
  if (binding.back) {
    return {
      action: 'CHANGE_SCREEN',
      showPreviousScreen: true,
      screenType: 'literal',
      fadeMode: 'NONE',
      fadeModeType: 'literal',
      speed: 0,
      speedType: 'literal',
      delay: 0,
      delayType: 'literal',
    }
  }
  return {
    action: 'CHANGE_SCREEN',
    showPreviousScreen: false,
    screen: binding.targetPage,
    screenType: 'literal',
    fadeMode: 'NONE',
    fadeModeType: 'literal',
    speed: 0,
    speedType: 'literal',
    delay: 0,
    delayType: 'literal',
  }
}

/**
 * Generate the EEZ Studio project file from mgdoc and the deduplicated asset map.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed summary, and generated project metadata.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  try {
    const templatesPath = findResource(ctx.cwd, 'widget-templates.json')
    if (templatesPath === null) throw new Error('缺少模板文件 widget-templates.json')
    const templates = requireJsonRecord(readJsonFile(templatesPath), 'widget-templates.json')
    const actionPath = findResource(ctx.cwd, 'lvgl-action-template.json')
    if (actionPath === null) throw new Error('缺少模板文件 lvgl-action-template.json')
    const actionTemplate = requireJsonRecord(readJsonFile(actionPath), 'lvgl-action-template.json')

    const mgdocPath = resolve(ctx.cwd, args.mgdoc)
    const amapPath = resolve(ctx.cwd, args.assetMap)
    const outDir = resolve(ctx.cwd, args.out)
    const mgdocRecord = requireJsonRecord(readJsonFile(mgdocPath), 'mgdoc')
    if (!Array.isArray(mgdocRecord.screens)) throw new Error('mgdoc 缺少 screens 数组')
    const mgdoc = mgdocRecord as EezMgdoc
    const amap = requireJsonRecord(readJsonFile(amapPath), 'asset-map')

    const sampleDefault = `${homedir()}/.eez-sample/myapp.eez-project`
    const sample = resolveEnvPath(process.env.EEZ_SAMPLE, sampleDefault, ctx.cwd)
    if (!existsSync(sample)) {
      return { exitCode: 1, output: `缺少样例基底 ${sample}` }
    }

    mkdirSync(outDir, { recursive: true })
    const mgdir = dirname(mgdocPath)
    const assetFile = parseAssetFileMap(mgdir, amap)
    const elementMap = parseElementMap(amap)

    const eezPageOf: Record<string, string> = {}
    for (const screen of mgdoc.screens) {
      const dom = domainPrefix(screen)
      eezPageOf[screen.id] = `${dom}_${sanitize(screen.name, 30)}_${sanitize(screen.id, 10)}`
    }
    const bindings = build_bindings(mgdoc, null, eezPageOf)

    const bitmaps: JsonRecord[] = []
    const bitmapKeys = new Set<string>()
    const topActions: JsonRecord[] = []
    const pages: JsonRecord[] = []
    let navBindings = 0

    for (const screenData of mgdoc.screens) {
      const canvasWidth = Math.trunc(Number(screenData.canvas.width || 1024))
      const canvasHeight = Math.trunc(Number(screenData.canvas.height || 600))
      const pageName = eezPageOf[screenData.id] ?? ''
      const screen = cloneTemplate(templates.LVGLScreenWidget, 'widget 模板 LVGLScreenWidget')
      screen.objID = uid()
      screen.width = canvasWidth
      screen.height = canvasHeight
      const children: JsonRecord[] = []
      const screenBindings = Object.hasOwn(bindings, screenData.id)
        ? (bindings[screenData.id] ?? [])
        : []

      for (const element of sortedElements(screenData.elements)) {
        const [x, y, elementWidth, elementHeight] = element.rect
        const name = sanitize(element.name, 40)
        const keys = elementMap.get(`${screenData.id}|${element.eid}`) ?? []
        let handled = false
        for (const key of keys) {
          if (!bitmapKeys.has(key) && assetFile.has(key)) {
            const assetPath = assetFile.get(key)
            if (assetPath !== undefined && existsSync(assetPath)) {
              bitmapKeys.add(key)
              bitmaps.push({
                objID: uid(),
                name: key,
                image: `data:image/png;base64,${readFileSync(assetPath).toString('base64')}`,
                bpp: 32,
                alwaysBuild: false,
                lvglBinaryOutputFormat: 3,
                lvglDither: false,
              })
            }
          }
          if (bitmapKeys.has(key)) {
            const widget = makeWidget(
              templates,
              'LVGLImageWidget',
              x,
              y,
              elementWidth,
              elementHeight,
              key,
              null,
              name,
            )
            for (const binding of screenBindings) {
              if (binding.eid !== element.eid) continue
              const component = structuredClone(actionTemplate)
              component.objID = uid()
              component.actions = [clickAction(binding)]
              topActions.push(component)
              widget.eventHandlers = [{
                objID: uid(),
                eventName: 'CLICKED',
                handlerType: 'action',
                action: component.objID,
                userData: 0,
              }]
              navBindings += 1
            }
            children.push(widget)
            handled = true
            break
          }
        }
        if (!handled && pyTruthy(element.text)) {
          const font = isRecord(element.font) ? element.font : {}
          const size = nearestSize(font.fontSize)
          const label = makeWidget(
            templates,
            'LVGLLabelWidget',
            x,
            y,
            pyTruthy(elementWidth) ? elementWidth : 120,
            pyTruthy(elementHeight) ? elementHeight : size + 8,
            null,
            element.text,
            name,
          )
          let color: unknown = pyTruthy(font.color) ? font.color : '#FFFFFF'
          if (isRecord(color)) color = '#FFFFFF'
          label.localStyles = {
            objID: uid(),
            definition: {
              MAIN: {
                DEFAULT: {
                  text_color: color,
                  text_align: 'CENTER',
                  text_font: `sourcehan_${size}`,
                },
              },
            },
          }
          children.push(label)
        }
      }
      screen.children = children
      pages.push({
        objID: uid(),
        name: pageName,
        left: 0,
        top: 0,
        width: canvasWidth,
        height: canvasHeight,
        components: [screen],
        connectionLines: [],
        localVariables: [],
        userProperties: [],
        createAtStart: true,
        deleteOnScreenUnload: false,
      })
    }

    const baseRecord = requireJsonRecord(readJsonFile(sample), 'sample-base')
    const base = baseRecord as EezBase
    base.settings.general.displayWidth = 1024
    base.settings.general.displayHeight = 600
    base.settings.general.description = `FINAL ${pages.length} pages, ${navBindings} nav bindings (${formatTimestamp()})`
    base.bitmaps = bitmaps
    const sampleFontPath = findResource(ctx.cwd, 'sample-font.json')
    const sampleFont = sampleFontPath === null
      ? null
      : requireJsonRecord(readJsonFile(sampleFontPath), 'sample-font.json')
    const defaultFontPath = findResource(ctx.cwd, 'SourceHanSansCN-Medium.otf') ?? ''
    const fontPath = resolveEnvPath(process.env.CN_FONT, defaultFontPath, ctx.cwd)
    base.fonts = buildCnFonts(fontPath, sampleFont)
    base.userPages = pages
    base.actions = topActions
    base.variables.globalVariables = []

    const outputPath = join(outDir, 'ui-project.eez-project')
    writeFileSync(outputPath, JSON.stringify(base, null, 1), 'utf8')
    const output = [
      `最终版: ${join(args.out, 'ui-project.eez-project')}`,
      `  页 ${pages.length} / 位图 ${bitmaps.length} / 导航绑定 ${navBindings} / 顶层动作 ${topActions.length}`,
    ].join('\n')
    return {
      exitCode: 0,
      output,
      data: {
        out: outputPath,
        pages: pages.length,
        bitmaps: bitmaps.length,
        navBindings,
        topActions: topActions.length,
      },
    }
  } catch (error) {
    return { exitCode: 1, output: errorMessage(error) }
  }
}
