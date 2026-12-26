/**
 * Configuration-driven manifest v4 rebuild library: drop/fix elements, fill
 * coverage gaps, rename, crop per-element assets from the screen render, and
 * attach base/dynamic anchors while writing manifest.json plus manifest.v3.bak.
 * @module @deepseek-ai/dsh-yxspec-ui-skills/src/scripts/v4-lib
 */

import { copyFileSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { findBlobs, isRecord, pyStr, readPngRgb, writePngRgba } from './asset-metrics.ts'
import type { JsonRecord, RgbImage, RgbaImage } from './asset-metrics.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** Background luminance threshold for ink-to-alpha conversion. */
export const LUM_BG = 45
/** Minimum coverage-gap blob area in pixels. */
export const MIN_BLOB = 60

/** Anchor lookup table from element-name pattern to baseline asset reference. */
export const BASE_MAP: ReadonlyArray<readonly [string, string]> = [
  ['icon_gps|ico_gps', 'status/status_gps.png'],
  ['icon_phone|ico_phone', 'status/status_phone.png'],
  ['icon_bt|ico_bt', 'status/status_bt_on.png'],
  ['icon_5g|4g|icon_signal|信号', 'status/status_4g_0..4.png'],
  ['icon_wifi|wifi', 'status/status_wifi_0..4.png'],
  ['icon_left|turn_left|左转', 'status/turn_left.png'],
  ['icon_right|turn_right|右转', 'status/turn_right.png'],
  ['icon_light|近光', 'status/headlights_near.png'],
  ['autolight|自动灯', 'status/headlights_auto.png'],
  ['icon_abs|abs', 'status/abs.png'],
  ['icon_tc|\\btc\\b', 'status/tcs.png'],
  ['icon_ready|ready', 'status/ready.png'],
  ['icon_tire|胎压|tire', 'bg/tire_pressure.png + 各轮胎 label'],
  ['seat heat|hot_cushion|座椅', 'status/hot_cushion_1..5.png'],
  ['handleheat|手把', 'status/handlebar_1..5.png'],
  ['icon_seatbox|中箱', 'status/middle_box.png'],
  ['positionlight|示廓', 'status/position_light.png'],
  ['far light|远光', 'status/headlights_far.png'],
  ['fault|故障', 'status/fault_alarm.png'],
  ['side stand|边撑', 'status/side_support.png'],
  ['cruise|定速', 'status/cruise_control.png'],
  ['icon_record|dvr|记录仪', 'status/dvr_light.png'],
  ['驾驶模式|driving_mode|NORMAL', 'status/driving_mode_{mode}.png'],
  ['档位|gear', 'status/gear_p.png / gear_p.c（D 挡换 gear_d）'],
  ['dial_ring|椭圆形|circle|表盘环', 'bg/bg_gear_{mode}.png(400x400@312,100)'],
  ['dial_bar|编组 4备份|menu_panel', 'home/left_bg_{mode}.png + motor_power_* / battery_life_*'],
  ['矩形 1298|battery_bar_bg|电量条底', 'home/battery_bar_bg_{mode}.png'],
  ['矩形 1299|battery_bar_fill|电量条填充', 'home/battery_bar_{left,middle,right}_{mode}.png'],
  ['1194|island_music|island_warn|小心|碰撞|veh', 'dynamic_island/*.png (mn_dynamic_island.c)'],
  ['微信图片|vehicle|车图', 'home/vehicle_*.png（车身示意）'],
  ['charge|充电', 'home/rechargeable_light.png'],
  ['lowelectricity|低电量', 'home/low_battery.png'],
  ['20_30|20:30|时间', 'digitalclock / label HS30'],
  ['Trip|ODO|km|000|行驶时间|单次里程|平均速度', 'cmn_bottom_status_bar.c / menu_management label'],
  ['3\\.2|50|KW|PWR|%|110|km/h', 'label HS40/HS28（读数/数值）'],
]

/** Dynamic-behavior lookup table from element-name pattern to behavior text. */
export const DYN_MAP: ReadonlyArray<readonly [string, string]> = [
  ['icon_|ico_|灯|指示', '状态点亮：条件满足显示'],
  ['trip|odo|000|3\\.2|50|110|km|读数|里程|速度|时间', '动态：数值刷新'],
  ['电量|battery|fill|soc', '动态：随 SOC 伸缩/变色（≤20% 红，≤10% 闪烁）'],
  ['dial_ring|椭圆形|表盘', '静态；实机入场旋转一次（lv_arc_gear）'],
  ['island|小心|碰撞|音乐|来电', '动态：浮层按条件出现/消失'],
  ['P|档', '动态：挡位相关'],
]

/** Raised for conditions the original script reports through `SystemExit(message)`. */
export class V4ExitError extends Error {
  /** Create a SystemExit-compatible error. */
  constructor(message: string) {
    super(message)
    this.name = 'V4ExitError'
  }
}

/** Configuration fields accepted by {@link build}. */
export interface V4Config {
  /** Element z values to drop (numbers or string forms). */
  drop_z?: unknown[]
  /** Per-z coordinate fixes keyed by string z. */
  fix_z?: Record<string, unknown>
  /** Extra element records appended after gap filling. */
  add?: unknown[]
  /** Per-z rename map keyed by string z. */
  rename_z?: Record<string, unknown>
  /** Rename map keyed by original element name string. */
  rename_name?: Record<string, unknown>
}

/**
 * Look up the baseline anchor reference for an element name.
 * @param name - combined element name and original Name text.
 * @returns the baseline reference or the pending placeholder.
 */
export function baseOf(name: string): string {
  for (const [pattern, base] of BASE_MAP) {
    if (new RegExp(pattern, 'i').test(name)) return base
  }
  return '—(待补)'
}

/**
 * Look up the dynamic-behavior description for an element name.
 * @param name - combined element name and original Name text.
 * @returns the behavior description or the static-decoration label.
 */
export function dynOf(name: string): string {
  for (const [pattern, description] of DYN_MAP) {
    if (new RegExp(pattern, 'i').test(name)) return description
  }
  return '静态装饰'
}

/**
 * Crop one element rectangle from the screen render and derive ink alpha.
 * @param eff - RGB screen render.
 * @param x - crop left coordinate.
 * @param y - crop top coordinate.
 * @param w - crop width.
 * @param h - crop height.
 * @param opaque - keep full opacity for the base layer.
 * @param lumBg - luminance threshold below which pixels become transparent.
 * @returns an RGBA image of the requested rectangle.
 */
export function cropRgba(
  eff: RgbImage,
  x: number,
  y: number,
  w: number,
  h: number,
  opaque = false,
  lumBg = LUM_BG,
): RgbaImage {
  const width = Math.max(0, w)
  const height = Math.max(0, h)
  const data = new Uint8Array(width * height * 4)
  for (let yy = 0; yy < height; yy++) {
    for (let xx = 0; xx < width; xx++) {
      const sx = x + xx
      const sy = y + yy
      let r = 0
      let g = 0
      let b = 0
      if (sx >= 0 && sx < eff.width && sy >= 0 && sy < eff.height) {
        const source = (sy * eff.width + sx) * 3
        r = eff.data[source] ?? 0
        g = eff.data[source + 1] ?? 0
        b = eff.data[source + 2] ?? 0
      }
      const target = (yy * width + xx) * 4
      data[target] = r
      data[target + 1] = g
      data[target + 2] = b
      if (opaque) {
        data[target + 3] = 255
      } else {
        const lum = Math.floor((r + g + b) / 3)
        data[target + 3] = lum < lumBg ? 0 : Math.min(255, Math.trunc((lum - lumBg) * 2.2))
      }
    }
  }
  return { width, height, data }
}

/** Coerce a JSON value to an integer like Python `int()`, falling back when absent. */
function intOr(value: unknown, fallback = 0): number {
  if (value === null || value === undefined) return fallback
  const number = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.trunc(number)
}

/** Sanitize one element name to ASCII-safe plus CJK underscores. */
function sanitizeName(value: unknown): string {
  return pyStr(value)
    .replace(/[^0-9A-Za-z_\u4e00-\u9fff]/gu, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '') || 'el'
}

/** Read a config field when it is an array. */
function configArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

/** Read a config field when it is a record. */
function configRecord(value: unknown): JsonRecord {
  return isRecord(value) ? value : {}
}

/**
 * Rebuild one screen directory's manifest from v3 to v4.
 * @param screen - screen directory name under the ui working tree.
 * @param cfg - parsed per-screen configuration object.
 * @param uiDir - ui-v4 working tree root (mirrors `MG_PARSE_UI_DIR`).
 * @param cwd - directory relative paths resolve against.
 * @returns printed log lines.
 */
export async function build(
  screen: string,
  cfg: V4Config | JsonRecord,
  uiDir: string,
  cwd: string,
): Promise<string> {
  if (uiDir.length === 0) {
    throw new V4ExitError('v4_lib: 环境变量 MG_PARSE_UI_DIR 未设置（ui-v4 作业树的 <域> 目录）')
  }
  const screenDir = resolve(cwd, uiDir, screen)
  const manifestPath = join(screenDir, 'manifest.json')
  const manifestRaw: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'))
  if (!isRecord(manifestRaw)) throw new Error('manifest.json 顶层不是对象')
  const manifest = manifestRaw
  if (manifest.path_root === 'page' || (typeof manifest.v4_note === 'string' ? manifest.v4_note.length > 0 : Boolean(manifest.v4_note))) {
    throw new V4ExitError(
      `✗ ${screen} 已是 v4（path_root=page/v4_note 存在）——拒绝二次变换。`
      + '如需重做，先从 git 还原 v3 原文。',
    )
  }
  copyFileSync(manifestPath, join(screenDir, 'manifest.v3.bak'))
  const eff = await readPngRgb(join(screenDir, '效果图.png'))
  const W = eff.width
  const H = eff.height
  const elementsRaw = manifest.elements
  if (!Array.isArray(elementsRaw)) throw new Error('manifest elements missing')
  const elements = elementsRaw.filter(isRecord)
  const els = [...elements].sort((a, b) => Number(a.z ?? 0) - Number(b.z ?? 0))

  const cfgObject: JsonRecord = isRecord(cfg) ? cfg : {}
  const dropZ = configArray(cfgObject.drop_z)
  const fixZ = configRecord(cfgObject.fix_z)
  const addConfig = configArray(cfgObject.add)
  const renameZ = configRecord(cfgObject.rename_z)
  const renameName = configRecord(cfgObject.rename_name)

  const keep: JsonRecord[] = []
  const dropped: Array<[unknown, unknown]> = []
  for (const element of els) {
    const z = element.z ?? null
    const key = pyStr(z)
    if (dropZ.includes(z) || dropZ.includes(key)) {
      dropped.push([z, element.name ?? null])
      continue
    }
    const x = intOr(element.x, 0)
    const y = intOr(element.y, 0)
    const w = intOr(element.w, 0)
    const h = intOr(element.h, 0)
    if (w <= 0 || h <= 0) {
      dropped.push([z, element.name ?? null])
      continue
    }
    let dx = 0
    let dy = 0
    if (typeof z === 'string' && Object.hasOwn(fixZ, z)) {
      const delta = fixZ[z]
      if (Array.isArray(delta)) {
        dx = intOr(delta[0], 0)
        dy = intOr(delta[1], 0)
      }
    }
    keep.push({ ...element, x: x + dx, y: y + dy })
  }

  // Coverage gaps excluding true full-screen layers.
  const cover = new Uint8Array(W * H)
  for (const element of keep) {
    const w = intOr(element.w, 0)
    const h = intOr(element.h, 0)
    if (w >= W && h >= H) continue
    const x = intOr(element.x, 0)
    const y = intOr(element.y, 0)
    const x0 = Math.max(0, x)
    const y0 = Math.max(0, y)
    const x1 = Math.min(W, x + w)
    const y1 = Math.min(H, y + h)
    if (x1 <= x0 || y1 <= y0) continue
    for (let row = y0; row < y1; row++) {
      for (let col = x0; col < x1; col++) cover[row * W + col] = 1
    }
  }
  const gapMask = new Uint8Array(W * H)
  for (let index = 0; index < W * H; index++) {
    const source = index * 3
    const lum = ((eff.data[source] ?? 0) + (eff.data[source + 1] ?? 0) + (eff.data[source + 2] ?? 0)) / 3
    if (lum >= LUM_BG && cover[index] === 0) gapMask[index] = 1
  }
  const gaps = findBlobs(gapMask, W, H, MIN_BLOB)
  const add: JsonRecord[] = addConfig.filter(isRecord).map(item => ({ ...item }))
  gaps.forEach(([area, x0, y0, x1, y1], index) => {
    add.push({
      name: `decor_gap${index + 1}`,
      type: 'DECOR',
      x: x0,
      y: y0,
      w: x1 - x0 + 1,
      h: y1 - y0 + 1,
      sem: `装饰件（覆盖缺口补全，${area}px）`,
    })
  })

  const out: JsonRecord[] = []
  const used = new Map<string, number>()
  for (const element of [...keep, ...add]) {
    const z = element.z ?? null
    let nameRaw: unknown = element.name ?? null
    if (typeof z === 'string' && Object.hasOwn(renameZ, z)) {
      nameRaw = renameZ[z] ?? null
    }
    const originalName = pyStr(element.name ?? null)
    if (Object.hasOwn(renameName, originalName)) {
      nameRaw = renameName[originalName] ?? null
    }
    let name = sanitizeName(nameRaw)
    const count = (used.get(name) ?? 0) + 1
    used.set(name, count)
    if (count > 1) name = `${name}_${count}`
    const semRaw = element.sem
      ? element.sem
      : Object.hasOwn(element, 'type') ? (element.type ?? null) : ''
    out.push({
      name,
      x: intOr(element.x, 0),
      y: intOr(element.y, 0),
      w: intOr(element.w, 0),
      h: intOr(element.h, 0),
      sem: semRaw,
      orig: element.name ?? null,
      src_slice: element.file ?? null,
    })
  }

  const assetsDir = join(screenDir, 'assets')
  mkdirSync(assetsDir, { recursive: true })
  for (const fileName of readdirSync(assetsDir)) {
    if (fileName.endsWith('.png')) unlinkSync(join(assetsDir, fileName))
  }
  let baseDone = false
  const finalElements: JsonRecord[] = []
  for (let index = 0; index < out.length; index++) {
    const element = out[index]
    if (element === undefined) continue
    const z = index + 1
    const name = pyStr(element.name ?? 'el')
    const fileName = `z${String(z).padStart(3, '0')}_${name}`
    const x = intOr(element.x, 0)
    const y = intOr(element.y, 0)
    const w = intOr(element.w, 0)
    const h = intOr(element.h, 0)
    const isFull = w >= W && h >= H
    const opaque: boolean = isFull && !baseDone
    baseDone = baseDone || opaque
    const cropped = cropRgba(eff, x, y, w, h, opaque, LUM_BG)
    await writePngRgba(join(assetsDir, `${fileName}.png`), cropped)
    const orig = element.orig ?? null
    const lookupName = `${name} ${pyStr(orig)}`
    const base = baseOf(lookupName)
    const dyn = dynOf(lookupName)
    const srcSlice = element.src_slice ?? null
    const sem = opaque
      ? '整屏底图（不透明）'
      : (typeof srcSlice === 'string' && srcSlice.startsWith('text:')
        ? 'TEXT（原文本元素，验证页作贴图）'
        : element.sem)
    finalElements.push({
      name,
      x,
      y,
      w,
      h,
      sem,
      src_slice: srcSlice,
      z,
      type: 'IMAGE',
      file: `assets/${fileName}.png`,
      base,
      dyn,
    })
  }

  const note = 'v4：元素结构沿用 v3 真实 MasterGo 节点（名称/坐标/z），坐标经「切片模板匹配定位器」校准；'
    + '剔除混入元素；按「排除全屏底图的覆盖缺口」补全装饰件；素材逐元素自本屏效果图裁切（亮度→alpha），'
    + '页内自包含；base 列挂基线 rodata/代码锚点。'
    + '⚠ 素材源于效果图，拼装 diff 不构成独立验证（skill §8.11）；独立证据见 verify_note。'
  const updated: JsonRecord = {
    ...manifest,
    elements: finalElements,
    path_root: 'page',
    exportScale: 1,
    v4_note: note,
  }
  writeFileSync(manifestPath, JSON.stringify(updated, null, 1), 'utf8')

  const lines: string[] = [
    `${screen}: v3 ${els.length} → v4 ${out.length}（剔 ${dropped.length}，补 gap ${gaps.length} + 手工 ${addConfig.length}）`,
  ]
  if (dropped.length > 0) {
    lines.push(`   剔除：${dropped.map(([z, name]) => `z${pyStr(z)}:${pyStr(name)}`).join('、')}`)
  }
  for (const [area, x0, y0, x1, y1] of gaps) {
    lines.push(`   补 gap (${x0},${y0}) ${x1 - x0 + 1}x${y1 - y0 + 1} area=${area}`)
  }
  return lines.join('\n')
}

/** Model-facing description of the v4 manifest library. */
export const description = 'Configuration-driven manifest v4 rebuild library for the MasterGo-to-LVGL '
  + 'pipeline; exposes base/dyn anchor lookups, gap-finding crops, and build().'

/** Operation parameters for the legacy module entry point. */
export const parameters = {} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Legacy module entry point: the original file only prints a notice when run directly.
 * @param _args - unused parameters.
 * @param _ctx - unused run context.
 * @returns exit code 0 and the notice line.
 */
export async function run(_args: Args, _ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  return { exitCode: 0, output: '本模块由 _tmp_build_all.py 调用，不单独运行' }
}
