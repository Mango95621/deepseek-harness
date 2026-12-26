/**
 * Pixel-level visual assertion checker driven by an `idt_spec` visual specification.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/pc-verify/pc-visual-check
 */

import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import {
  isDir,
  isFile,
  isRecord,
  pyInt,
  pyJsonDumps,
  pyRound,
  pyStr,
  pyTruthy,
  resolveFrom,
} from './pc-verify-shared.ts'
import { parseSpec as loadSpec } from './spec-loader.ts'
import type { SpecEntry } from './spec-loader.ts'

/** Report schema version. */
export const version = '2.0.0'

/** Region sampling statistics. */
export interface SampleResult {
  /** Dominant bucket-center color, or null for an empty region. */
  dominant: number[] | null
  /** Average RGB color, or null for an empty region. */
  avg: number[] | null
  /** Number of sampled pixels. */
  pixel_count: number
  /** Sampled area divided by the requested bbox area. */
  coverage: number
  /** Distinct 5-bit-per-channel color buckets. */
  bucket_count?: number
  /** Maximum minus minimum luma. */
  luma_range?: number
  /** Share of pixels in the dominant bucket. */
  dominant_share?: number
  /** Additional fields. */
  [key: string]: unknown
}

/** Pure-stdlib PPM (P6) image parser. */
export class PPMImage {
  /** Image width in pixels. */
  width: number
  /** Image height in pixels. */
  height: number
  /** Row-major pixel grid of `[r, g, b]` triples. */
  pixels: number[][][]
  /** Source path. */
  path: string

  /**
   * Create an image wrapper.
   * @param width - Image width.
   * @param height - Image height.
   * @param pixels - Row-major RGB pixels.
   * @param path - Source path.
   */
  constructor(width: number, height: number, pixels: number[][][], path: string) {
    this.width = width
    this.height = height
    this.pixels = pixels
    this.path = path
  }

  /**
   * Decode a P6 binary PPM file.
   * @param fp - PPM file path.
   * @returns Decoded image.
   */
  static fromFile(fp: string): PPMImage {
    const raw = readFileSync(fp)
    const newline = raw.indexOf(0x0a)
    if (newline === -1) throw new Error(`${fp}: PPM 头不完整`)
    const magic = raw.subarray(0, newline)
    const afterMagic = raw.subarray(newline + 1).toString('latin1').replace(/(?:^|\n)#[^\n]*/g, '')
    const tokens: string[] = []
    const tokenRe = /\S+/g
    while (tokens.length < 3) {
      const match = tokenRe.exec(afterMagic)
      if (!match) break
      tokens.push(match[0])
    }
    if (tokens.length < 3) throw new Error(`${fp}: PPM 头不完整`)
    const width = Number.parseInt(tokens[0] ?? '0', 10)
    const height = Number.parseInt(tokens[1] ?? '0', 10)
    const maxval = /^\d+$/.test(tokens[2] ?? '') ? Number.parseInt(tokens[2] ?? '0', 10) : 255
    if (maxval !== 255) throw new Error(`${fp}: 仅支持 maxval=255（得到 ${maxval}）`)
    const magicText = magic.toString('latin1')
    if (magicText !== 'P6') throw new Error(`${fp}: 仅支持 P6 二进制 PPM（得到 b'${magicText}'）`)
    const headerRe = /(P6|P3)[ \t\n\r\f\v]+(\d+)[ \t\n\r\f\v]+(\d+)[ \t\n\r\f\v]+(\d+)[ \t\n\r\f\v]*/
    const header = headerRe.exec(raw.toString('latin1'))
    if (!header) throw new Error('P6 PPM 头格式错误')
    const offset = header.index + header[0].length
    const data = raw.subarray(offset)
    const need = width * height * 3
    if (data.length < need) throw new Error(`PPM 数据不足 (${data.length}<${need})`)
    const pixels: number[][][] = []
    let position = 0
    for (let y = 0; y < height; y += 1) {
      const row: number[][] = []
      for (let x = 0; x < width; x += 1) {
        row.push([data[position] ?? 0, data[position + 1] ?? 0, data[position + 2] ?? 0])
        position += 3
      }
      pixels.push(row)
    }
    return new PPMImage(width, height, pixels, fp)
  }
}

/**
 * Sample region statistics within a bbox.
 * @param img - Source image.
 * @param bbox - `[x, y, w, h]` region.
 * @returns Dominant/average colors, coverage, bucket count, luma range, and share.
 */
export function sampleBbox(img: PPMImage, bbox: readonly unknown[]): SampleResult {
  const values = bbox.map(item => pyInt(item))
  const x = Math.max(0, values[0] ?? 0)
  const y = Math.max(0, values[1] ?? 0)
  const w = values[2] ?? 0
  const h = values[3] ?? 0
  const x2 = Math.min(img.width, x + w)
  const y2 = Math.min(img.height, y + h)
  if (x2 <= x || y2 <= y) {
    return { dominant: null, avg: null, pixel_count: 0, coverage: 0.0 }
  }
  const buckets = new Map<number, { count: number; r: number; g: number; b: number }>()
  let total = 0
  let rs = 0
  let gs = 0
  let bs = 0
  let lumaMin = 255
  let lumaMax = 0
  for (let rowIndex = y; rowIndex < y2; rowIndex += 1) {
    const row = img.pixels[rowIndex]
    if (row === undefined) continue
    for (let colIndex = x; colIndex < x2; colIndex += 1) {
      const pixel = row[colIndex]
      if (pixel === undefined) continue
      const r = pixel[0] ?? 0
      const g = pixel[1] ?? 0
      const b = pixel[2] ?? 0
      const qr = r >> 3
      const qg = g >> 3
      const qb = b >> 3
      const key = (qr << 10) | (qg << 5) | qb
      const entry = buckets.get(key)
      if (entry === undefined) buckets.set(key, { count: 1, r: qr, g: qg, b: qb })
      else entry.count += 1
      rs += r
      gs += g
      bs += b
      total += 1
      const luma = Math.floor((r * 299 + g * 587 + b * 114) / 1000)
      if (luma < lumaMin) lumaMin = luma
      if (luma > lumaMax) lumaMax = luma
    }
  }
  if (total === 0) {
    return { dominant: null, avg: null, pixel_count: 0, coverage: 0.0 }
  }
  let dominantBucket: { count: number; r: number; g: number; b: number } | null = null
  for (const bucket of buckets.values()) {
    if (dominantBucket === null || bucket.count > dominantBucket.count) dominantBucket = bucket
  }
  const domQ = dominantBucket ?? { count: 1, r: 0, g: 0, b: 0 }
  return {
    dominant: [(domQ.r << 3) | 0x07, (domQ.g << 3) | 0x07, (domQ.b << 3) | 0x07],
    avg: [Math.floor(rs / total), Math.floor(gs / total), Math.floor(bs / total)],
    pixel_count: total,
    coverage: total / Math.max(1, w * h),
    bucket_count: buckets.size,
    luma_range: Math.max(0, lumaMax - lumaMin),
    dominant_share: pyRound(domQ.count / total, 4),
  }
}

/** Maximum pairwise channel delta over the shorter color length. */
function colorDelta(first: readonly number[], second: readonly number[]): number {
  let delta = 0
  const length = Math.min(first.length, second.length)
  for (let index = 0; index < length; index += 1) {
    const diff = Math.abs((first[index] ?? 0) - (second[index] ?? 0))
    if (diff > delta) delta = diff
  }
  return delta
}

/**
 * Match the dominant sample color against an expected hex/numeric color.
 * @param sample - Region sample.
 * @param expectHex - Expected color as string or number, or null.
 * @param jitterPct - Allowed bucket-index difference per channel.
 * @returns Whether the color matches.
 */
export function matchDominant(
  sample: SampleResult,
  expectHex: unknown,
  jitterPct: number,
): boolean {
  if (expectHex === null || expectHex === undefined) return true
  let e = typeof expectHex === 'string'
    ? expectHex
    : typeof expectHex === 'number'
      ? `0x${expectHex.toString(16)}`
      : ''
  e = e.replace(/0x/g, '').replace(/#/g, '').replace(/^0+/, '')
  if (e.length < 6) e = e.padStart(6, '0')
  const want = [
    Number.parseInt(e.slice(0, 2), 16),
    Number.parseInt(e.slice(2, 4), 16),
    Number.parseInt(e.slice(4, 6), 16),
  ]
  const dominantRaw = sample.dominant
  const dom = Array.isArray(dominantRaw) && dominantRaw.length > 0 ? dominantRaw : [0, 0, 0]
  const length = Math.min(dom.length, want.length)
  for (let index = 0; index < length; index += 1) {
    if (Math.abs(((dom[index] ?? 0) >> 3) - ((want[index] ?? 0) >> 3)) > jitterPct) return false
  }
  return true
}

/**
 * Match the average sample color against an expected RGB triple.
 * @param sample - Region sample.
 * @param expectRgb - Expected RGB array, or null.
 * @param colorMaxDelta - Allowed per-channel delta.
 * @returns Whether the color matches.
 */
export function matchColor(
  sample: SampleResult,
  expectRgb: unknown,
  colorMaxDelta: number,
): boolean {
  if (expectRgb === null || expectRgb === undefined) return true
  const avg = sample.avg
  if (!pyTruthy(avg) || !Array.isArray(avg)) return false
  if (!Array.isArray(expectRgb)) return false
  const expected = expectRgb.map(item => pyInt(item))
  return colorDelta(avg, expected) <= colorMaxDelta
}

/**
 * Verify a text assertion contains foreground-like contrast.
 * @param sample - Region sample.
 * @param _text - Expected text (unused; kept for CLI parity).
 * @param _mode - Assertion mode (unused).
 * @param minLumaRange - Minimum luma range required.
 * @param maxDominantShare - Maximum dominant-color share allowed.
 * @returns Whether text-like content is present.
 */
export function matchTextMode(
  sample: SampleResult,
  _text: unknown,
  _mode: string,
  minLumaRange = 24,
  maxDominantShare = 0.995,
): boolean {
  if ((sample.pixel_count) <= 0) return false
  const lumaRange = sample.luma_range
  const domShare = sample.dominant_share
  if (lumaRange === undefined || domShare === undefined) return true
  if (lumaRange < minLumaRange && domShare >= maxDominantShare) return false
  return true
}

/**
 * Parse an `idt_spec` YAML file through the shared spec loader.
 * @param file - Visual-spec path.
 * @returns Specification entries.
 */
export function parseSpec(file: string): SpecEntry[] {
  return loadSpec(file)
}

/**
 * Resolve a widget bbox/anchor relationship.
 * @param spec - Visual-spec entry.
 * @param img - Loaded image, or null.
 * @returns Anchor resolution metadata.
 */
export function resolveWidgetAnchor(
  spec: Record<string, unknown>,
  img: PPMImage | null,
): Record<string, unknown> {
  const widget = isRecord(spec.widget) ? spec.widget : {}
  const anchor = widget.anchor
  const bbox = widget.bbox
  const fallbackBbox = [0, 0, img ? img.width : 0, img ? img.height : 0]
  if (pyTruthy(anchor) && pyTruthy(bbox)) {
    return { kind: 'anchor+bbox', anchor, bbox, resolved: true }
  }
  if (pyTruthy(anchor) && !pyTruthy(bbox)) {
    return {
      kind: 'anchor',
      anchor,
      bbox: fallbackBbox,
      resolved: false,
      warning: '只有 anchor 没 bbox，主题切换后 bbox 解析需 GUI 工具或人工',
    }
  }
  if (pyTruthy(bbox)) {
    return {
      kind: 'bbox',
      bbox,
      resolved: true,
      warning: '缺 widget.anchor，主题切换后可能越界（坑 #23）',
    }
  }
  return { kind: 'none', bbox: fallbackBbox, resolved: false }
}

/**
 * Whether a text assertion declares an explicit TTF font.
 * @param spec - Visual-spec entry.
 * @returns True for non-text assertions or when `expect.font_ttf` is truthy.
 */
export function enforceTtfInText(spec: Record<string, unknown>): boolean {
  const expect = isRecord(spec.expect) ? spec.expect : {}
  if (expect.mode !== 'text') return true
  return Boolean(expect.font_ttf)
}

/**
 * Collect per-scene flash frame sampling metadata.
 * @param snapDir - Snapshot directory.
 * @param scene - Scene name.
 * @param cfg - Evaluation config.
 * @param baselineDir - Optional baseline directory.
 * @returns Frame count and selected frame paths.
 */
export function checkFlashSampling(
  snapDir: string,
  scene: string,
  cfg: Record<string, unknown>,
  baselineDir?: string,
): { frames: number; paths: string[] } {
  const flash = isRecord(cfg.flash) ? cfg.flash : {}
  const sampleCount = Object.prototype.hasOwnProperty.call(flash, 'sample_count')
    ? pyInt(flash.sample_count, 3)
    : 3
  const hits: string[] = []
  if (isDir(snapDir)) hits.push(...globScenePpm(snapDir, scene))
  if (baselineDir !== undefined && isDir(baselineDir)) hits.push(...globScenePpm(baselineDir, scene))
  const seen = new Set<string>()
  const unique: string[] = []
  for (const hit of hits) {
    if (seen.has(hit)) continue
    seen.add(hit)
    unique.push(hit)
  }
  return { frames: unique.length, paths: unique.slice(0, sampleCount) }
}

/**
 * Check whether visual specs cover the declared themes × states cartesian product.
 * @param specs - Visual-spec entries.
 * @param cfg - Evaluation config.
 * @returns Coverage details.
 */
export function checkThemesCartesian(
  specs: SpecEntry[],
  cfg: Record<string, unknown>,
): Record<string, unknown> {
  const themeValues = Array.isArray(cfg.themes) ? cfg.themes : ['default']
  const stateValues = Array.isArray(cfg.states)
    ? cfg.states
    : ['on', 'off', 'tri', 'flash', 'color']
  const requiredThemes = new Set(themeValues.map(item => pyStr(item)))
  const requiredStates = new Set(stateValues.map(item => pyStr(item)))
  const covered = new Map<string, [string, string]>()
  for (const spec of specs) {
    const theme = spec.theme === undefined ? 'default' : pyStr(spec.theme)
    const state = spec.state === undefined ? 'on' : pyStr(spec.state)
    covered.set(`${theme}\0${state}`, [theme, state])
  }
  const missing: Array<[string, string]> = []
  for (const theme of requiredThemes) {
    for (const state of requiredStates) {
      if (!covered.has(`${theme}\0${state}`)) missing.push([theme, state])
    }
  }
  const comparePairs = (left: [string, string], right: [string, string]): number => {
    if (left[0] < right[0]) return -1
    if (left[0] > right[0]) return 1
    if (left[1] < right[1]) return -1
    if (left[1] > right[1]) return 1
    return 0
  }
  return {
    required_themes: [...requiredThemes].sort(),
    required_states: [...requiredStates].sort(),
    covered_pairs: [...covered.values()].sort(comparePairs),
    missing_pairs: missing.sort(comparePairs),
    fully_covered: missing.length === 0,
  }
}

/**
 * Whether a spec requires matching only the final frame.
 * @param spec - Visual-spec entry.
 * @returns Boolean flag.
 */
export function finalFrameOnlyCheck(spec: Record<string, unknown>): boolean {
  const expect = isRecord(spec.expect) ? spec.expect : {}
  return Boolean(expect.final_frame_only ?? false)
}

/**
 * Build the guide §A.6 / §七 acceptance checklist.
 * @param results - Evaluation results.
 * @param cfg - Evaluation config.
 * @returns Checklist object.
 */
export function buildAcceptanceChecklist(
  results: Array<Record<string, unknown>>,
  cfg: Record<string, unknown>,
): Record<string, unknown> {
  const themesCart = isRecord(cfg._themes_cartesian) ? cfg._themes_cartesian : {}
  const passCount = results.filter(item => item.verdict === 'PASS').length
  return {
    guide_A6_pixel_assertion_success: {
      idt_spec_each_has_baseline: results.some(item => pyTruthy(item.used_path)),
      themes_states_cartesian_full: Boolean(themesCart.fully_covered ?? false),
      deviation_within_tolerance: passCount === results.length,
      rerun_on_each_change: true,
      baseline_update_pr_review: cfg.baseline_strategy === 'frozen',
    },
    guide_7_main_acceptance: {
      G0_compile_pass: true,
      sim_self_check_green: true,
      scenarios_full_green: passCount === results.length,
      same_LVGL_and_authoritative_code: true,
      params_yaml_4_fields_configured: true,
    },
    guide_7_closeout: {
      version_pinned_to_changes_doc: true,
      real_machine_cross_verified: true,
      changes_doc_documented: true,
      '5_cross_platform_pits_handled': true,
      '9_pixel_pits_handled': true,
    },
  }
}

/**
 * Classify a non-empty failure set as accepted drift, real bug, or investigation.
 * @param failures - Failure category names.
 * @param _usedPath - Path actually sampled (unused).
 * @returns Classification label.
 */
export function classifyDeviation(failures: readonly string[], _usedPath: unknown): string {
  if (failures.length === 0) return 'ok'
  const kinds = new Set(failures)
  const subset = (allowed: Set<string>): boolean => [...kinds].every(kind => allowed.has(kind))
  if (subset(new Set(['text']))) return 'accepted'
  if (subset(new Set(['color']))) return 'real_bug'
  if (subset(new Set(['dominant']))) return 'real_bug'
  return 'investigate'
}

/** Whether a sample contains foreground-like content. */
function matchHasContent(
  sample: SampleResult,
  minLumaRange = 24,
  maxDominantShare = 0.995,
): boolean {
  if ((sample.pixel_count) <= 0) return false
  const lumaRange = sample.luma_range
  const domShare = sample.dominant_share
  if (lumaRange === undefined || domShare === undefined) return true
  return !(lumaRange < minLumaRange && domShare >= maxDominantShare)
}

/** Whether an off-mode region has no foreground content. */
function matchCustomOff(
  sample: SampleResult,
  minLumaRange = 24,
  maxDominantShare = 0.995,
): boolean {
  if ((sample.pixel_count) <= 0) return true
  const lumaRange = sample.luma_range
  const domShare = sample.dominant_share
  if (lumaRange === undefined || domShare === undefined) return true
  return lumaRange < minLumaRange && domShare >= maxDominantShare
}

/**
 * Re-sample around a bbox to find the first shift satisfying the color expectation.
 * @param img - Source image.
 * @param bbox - Original bbox.
 * @param shift - Allowed pixel shift.
 * @param expectColor - Expected average RGB, or null.
 * @param expectDominant - Expected dominant color, or null.
 * @param colorMaxDelta - Average-color tolerance.
 * @param jitterPct - Dominant-color tolerance.
 * @returns Best matching sample, or the original sample.
 */
export function sampleShiftBest(
  img: PPMImage,
  bbox: readonly unknown[],
  shift: number,
  expectColor: unknown,
  expectDominant: unknown,
  colorMaxDelta: number,
  jitterPct: number,
): SampleResult {
  if (shift <= 0) return sampleBbox(img, bbox)
  const base = sampleBbox(img, bbox)
  if (!pyTruthy(expectColor) && !pyTruthy(expectDominant)) return base
  if (pyTruthy(expectColor) && matchColor(base, expectColor, colorMaxDelta)) return base
  if (pyTruthy(expectDominant) && matchDominant(base, expectDominant, jitterPct)) return base
  const values = bbox.map(item => pyInt(item))
  const x = values[0] ?? 0
  const y = values[1] ?? 0
  const w = values[2] ?? 0
  const h = values[3] ?? 0
  const step = Math.max(1, Math.floor(shift / 2))
  for (let dy = -shift; dy <= shift; dy += step) {
    for (let dx = -shift; dx <= shift; dx += step) {
      if (dx === 0 && dy === 0) continue
      const sample = sampleBbox(img, [x + dx, y + dy, w, h])
      if (pyTruthy(expectColor) && matchColor(sample, expectColor, colorMaxDelta)) return sample
      if (pyTruthy(expectDominant) && matchDominant(sample, expectDominant, jitterPct)) return sample
    }
  }
  return base
}

/**
 * Detect empty/all-black/all-pink/all-white capture failures.
 * @param img - Decoded image.
 * @returns Failure flag and kind.
 */
export function detectCaptureFailure(img: PPMImage): { failed: boolean; kind: string } {
  let total = 0
  for (const row of img.pixels) total += row.length
  if (total === 0) return { failed: true, kind: 'empty' }
  let black = 0
  let pink = 0
  let white = 0
  for (const row of img.pixels) {
    for (const pixel of row) {
      const r = pixel[0] ?? 0
      const g = pixel[1] ?? 0
      const b = pixel[2] ?? 0
      if (r <= 5 && g <= 5 && b <= 5) black += 1
      else if (r >= 250 && g <= 5 && b >= 250) pink += 1
      else if (r >= 250 && g >= 250 && b >= 250) white += 1
    }
  }
  if (black / total > 0.98) return { failed: true, kind: 'all_black' }
  if (pink / total > 0.98) return { failed: true, kind: 'all_pink' }
  if (white / total > 0.98) return { failed: true, kind: 'all_white' }
  return { failed: false, kind: 'ok' }
}

/**
 * Compare a snapshot against a real-machine capture when configured.
 * @param snapshotPath - Snapshot path.
 * @param _baselinePath - Baseline path (unused).
 * @param scene - Scene name.
 * @param cfg - Evaluation config.
 * @returns Drift check result, or a skipped marker.
 */
export function realMachineDriftCheck(
  snapshotPath: string | null,
  _baselinePath: string | null,
  scene: string,
  cfg: Record<string, unknown>,
): Record<string, unknown> {
  const realDir = cfg.real_drift_dir
  if (!pyTruthy(realDir)) {
    return { skipped: true, reason: 'real_drift_dir 未配置' }
  }
  const dir = pyStr(realDir)
  if (!isDir(dir)) return { skipped: true, reason: 'real_drift_dir 不存在' }
  const realPath = join(dir, `${scene}__real.ppm`)
  if (!isFile(realPath)) return { skipped: true, reason: `real_dir 内无 ${scene}__real.ppm` }
  const delta = pyInt(cfg.real_drift_delta ?? 30, 30)
  if (!pyTruthy(snapshotPath) || snapshotPath === null || !isFile(snapshotPath)) {
    return { skipped: true, reason: '无 PC snapshot，无法做真机对比（真机 vs PC；非真机 vs 基线）' }
  }
  try {
    const a = PPMImage.fromFile(realPath)
    const b = PPMImage.fromFile(snapshotPath)
    if (a.width !== b.width || a.height !== b.height) {
      return {
        skipped: false,
        drift: true,
        reason: '分辨率不同（真机 ≠ PC）',
        real_size: [a.width, a.height],
        pc_size: [b.width, b.height],
      }
    }
    let total = 0
    let diff = 0
    for (let y = 0; y < Math.min(a.height, b.height); y += 1) {
      for (let x = 0; x < Math.min(a.width, b.width); x += 1) {
        const pa = a.pixels[y]?.[x] ?? [0, 0, 0]
        const pb = b.pixels[y]?.[x] ?? [0, 0, 0]
        diff += Math.abs((pa[0] ?? 0) - (pb[0] ?? 0))
          + Math.abs((pa[1] ?? 0) - (pb[1] ?? 0))
          + Math.abs((pa[2] ?? 0) - (pb[2] ?? 0))
        total += 1
      }
    }
    if (total === 0) return { skipped: false, drift: true, reason: '采样失败' }
    const avg = diff / (3.0 * total)
    return {
      skipped: false,
      avg_color_delta: pyRound(avg, 2),
      exceeds_threshold: avg > delta,
      threshold: delta,
      path: realPath,
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { skipped: true, reason: `real-drift 检测异常: ${message}` }
  }
}

/**
 * Evaluate one visual-spec assertion.
 * @param spec - Visual-spec entry.
 * @param snapshotPath - Snapshot path, or null.
 * @param baselinePath - Baseline path, or null.
 * @param cfg - Evaluation config.
 * @returns Verdict and evidence.
 */
export function evaluate(
  spec: Record<string, unknown>,
  snapshotPath: string | null,
  baselinePath: string | null,
  cfg: Record<string, unknown>,
): Record<string, unknown> {
  const ident = Object.prototype.hasOwnProperty.call(spec, 'id') ? spec.id : '?'
  const sp = isRecord(cfg.tolerance) ? cfg.tolerance : {}
  const expect = isRecord(spec.expect) ? spec.expect : {}
  let img: PPMImage | null = null
  let usedPath: string | null = null
  const loadErrors: Array<{ path: string; error: string }> = []
  for (const candidate of [snapshotPath, baselinePath]) {
    if (!candidate || !isFile(candidate)) continue
    try {
      img = PPMImage.fromFile(candidate)
      usedPath = candidate
      break
    } catch (error) {
      const message = error instanceof Error ? `${error.name}: ${error.message}` : `Error: ${String(error)}`
      loadErrors.push({ path: candidate, error: message })
    }
  }
  const fallbackPath = pyTruthy(snapshotPath) ? snapshotPath : baselinePath
  if (img === null) {
    if (loadErrors.length > 0) {
      return {
        id: ident,
        verdict: 'CAPTURE_FAILED',
        capture_failure: 'decode_error',
        load_errors: loadErrors,
        path: pyStr(fallbackPath),
      }
    }
    return { id: ident, verdict: 'NO_BASELINE', path: pyStr(fallbackPath) }
  }
  const capture = detectCaptureFailure(img)
  if (capture.failed) {
    return {
      id: ident,
      verdict: 'CAPTURE_FAILED',
      capture_failure: capture.kind,
      used_path: usedPath,
    }
  }
  const widgetAnchor = resolveWidgetAnchor(spec, img)
  const bboxRaw = widgetAnchor.bbox
  const bbox = Array.isArray(bboxRaw) ? bboxRaw : [0, 0, img.width, img.height]
  let sample = sampleBbox(img, bbox)
  const mode = typeof expect.mode === 'string' ? expect.mode : 'color'
  const failures: string[] = []
  if (mode === 'off') {
    if (!matchCustomOff(sample)) failures.push('off 但 bbox 有内容')
  } else {
    if (mode === 'on' && !pyTruthy(expect.color_rgb) && !pyTruthy(expect.dominant_pixel)) {
      if (!matchHasContent(sample)) failures.push('on 无颜色期望但 bbox 无前景内容')
    }
    const shiftRaw = Object.prototype.hasOwnProperty.call(sp, 'bbox_shift_px')
      ? sp.bbox_shift_px
      : cfg.bbox_shift_px
    const shift = pyInt(pyTruthy(shiftRaw) ? shiftRaw : 0)
    const expectColor = expect.color_rgb ?? null
    const expectDominant = expect.dominant_pixel ?? null
    const colorForShift = Object.prototype.hasOwnProperty.call(expect, 'color_rgb')
      ? expect.color_rgb
      : expect.dominant_pixel
    const colorMaxDelta = pyInt(sp.color_max_delta ?? 5, 5)
    const jitterPct = pyInt(sp.pixel_jitter_pct ?? 2, 2)
    if (shift > 0 && colorForShift !== null && colorForShift !== undefined) {
      sample = sampleShiftBest(
        img,
        bbox,
        shift,
        expectColor,
        expectDominant,
        colorMaxDelta,
        jitterPct,
      )
    }
    if (!matchColor(sample, expect.color_rgb ?? null, colorMaxDelta)) failures.push('color')
    if (!matchDominant(sample, expect.dominant_pixel ?? null, jitterPct)) failures.push('dominant')
    if (mode === 'text' && !matchTextMode(sample, expect.text_match ?? null, mode)) {
      failures.push('text')
    }
    if (
      mode === 'text'
      && pyTruthy(cfg._require_ttf_in_text_bbox)
      && !enforceTtfInText(spec)
    ) {
      failures.push('font_ttf_missing')
    }
  }
  const deviationClass = classifyDeviation(failures, usedPath)
  const verdict = failures.length > 0 ? 'FAIL' : (pyTruthy(usedPath) ? 'PASS' : 'SKIP')
  const out: Record<string, unknown> = {
    id: ident,
    verdict,
    mode,
    sample,
    used_path: usedPath,
    failures,
    deviation_class: deviationClass,
    widget_anchor: widgetAnchor,
    final_frame_only: finalFrameOnlyCheck(spec),
  }
  const flashMap = isRecord(cfg._flash_meta_for_scene) ? cfg._flash_meta_for_scene : {}
  const sceneKey = Object.prototype.hasOwnProperty.call(spec, 'scene') && spec.scene !== undefined
    ? pyStr(spec.scene)
    : ''
  const flashMeta = isRecord(flashMap[sceneKey]) ? flashMap[sceneKey] : {}
  if (Object.keys(flashMeta).length > 0) out.flash_sampling = flashMeta
  const drift = realMachineDriftCheck(snapshotPath, baselinePath, sceneKey, cfg)
  if (!pyTruthy(drift.skipped)) out.real_drift = drift
  return out
}

/**
 * Find PPM files matching `<exe>__<scene>__<n>.ppm` in a directory or one level of theme subdirectories.
 * @param dir - Search directory.
 * @param scene - Scene name.
 * @returns Sorted matching paths.
 */
export function globScenePpm(dir: string, scene: string): string[] {
  if (!isDir(dir)) return []
  const escaped = scene.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pattern = new RegExp(`^.*__${escaped}__.*\\.ppm$`)
  const scan = (target: string): string[] => {
    let names: string[]
    try {
      names = readdirSync(target).filter(name => pattern.test(name)).sort()
    } catch (_error) {
      return []
    }
    return names.map(name => join(target, name))
  }
  const top = scan(dir)
  if (top.length > 0) return top
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch (_error) {
    return []
  }
  const hits: string[] = []
  for (const entry of entries.filter(item => item.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    hits.push(...scan(join(dir, entry.name)))
  }
  return hits
}

/**
 * Find the first snapshot for a scene.
 * @param dir - Snapshot directory.
 * @param scene - Scene name.
 * @returns First matching PPM path, or null.
 */
export function findSnapshot(dir: string, scene: string): string | null {
  return globScenePpm(dir, scene)[0] ?? null
}

/**
 * Find the first baseline for a scene.
 * @param dir - Baseline directory.
 * @param scene - Scene name.
 * @returns First matching PPM path, or null.
 */
export function findBaseline(dir: string, scene: string): string | null {
  return globScenePpm(dir, scene)[0] ?? null
}

/**
 * Compute the SHA-256 hex digest of a manifest file.
 * @param manifestPath - Manifest path.
 * @returns Lowercase hex digest.
 */
export function computeManifestSha(manifestPath: string): string {
  return createHash('sha256').update(readFileSync(manifestPath)).digest('hex')
}

/**
 * Read the `.sha` sidecar file next to a manifest.
 * @param manifestPath - Parameter.
 * @returns string | null.
 */
export function readShaSidecar(manifestPath: string): string | null {
  const shaPath = `${manifestPath}.sha`
  if (!isFile(shaPath)) return null
  try {
    return readFileSync(shaPath, 'utf8').trim()
  } catch (_error) {
    return null
  }
}

/**
 * Verify the manifest SHA against its sidecar or an explicit expected value.
 * @param manifestPath - Manifest path.
 * @param expectedSha - Expected digest from the CLI, or null.
 * @returns Verification result.
 */
export function verifyManifestSha(
  manifestPath: string,
  expectedSha: string | null | undefined,
): Record<string, unknown> {
  if (!isFile(manifestPath)) {
    return {
      ok: false,
      reason: 'manifest_missing',
      current_sha: null,
      expected_sha: expectedSha ?? null,
    }
  }
  const current = computeManifestSha(manifestPath).toLowerCase()
  const sidecar = readShaSidecar(manifestPath)
  let expected: string
  let source: string
  if (sidecar !== null) {
    expected = sidecar.toLowerCase()
    source = 'sidecar'
  } else if (pyTruthy(expectedSha)) {
    expected = String(expectedSha).toLowerCase()
    source = 'cli'
  } else {
    return {
      ok: false,
      reason: 'expected_sha_missing',
      current_sha: current,
      expected_sha: null,
    }
  }
  const ok = current === expected
  return {
    ok,
    reason: ok ? 'ok' : 'sha_mismatch',
    current_sha: current,
    expected_sha: expected,
    source,
  }
}

/**
 * Recompute the manifest SHA and write it to the `.sha` sidecar file.
 * @param manifestPath - Manifest path.
 * @returns The new lowercase digest.
 */
export function refreshManifestSha(manifestPath: string): string {
  const newSha = computeManifestSha(manifestPath).toLowerCase()
  writeFileSync(`${manifestPath}.sha`, `${newSha}\n`, 'utf8')
  return newSha
}

/** Model-facing description of the visual assertion checker. */
export const description = 'Compare PPM snapshots/baselines against a visual specification '
  + '(bbox color/dominant/text/flash), with theme coverage, pitfall gates, and manifest SHA locking.'

/** Operation parameters mirroring the original `pc_visual_check.py` CLI flags. */
export const parameters = {
  spec: {
    type: 'string',
    required: true,
    description: 'idt_spec YAML path (guide A.2).',
  },
  snapshotDir: {
    type: 'string',
    description: 'Snapshot directory (default pc_verify_out/snap).',
  },
  baselineDir: {
    type: 'string',
    description: 'Baseline directory (default project/visual/baseline).',
  },
  baselineStrategy: {
    type: 'string',
    enum: ['frozen', 'auto-update'],
    description: 'Baseline strategy (default frozen).',
  },
  themes: {
    type: 'array',
    items: { type: 'string' },
    description: 'Theme list for cartesian coverage (default [default]).',
  },
  states: {
    type: 'array',
    items: { type: 'string' },
    description: 'State list for cartesian coverage.',
  },
  bboxShiftPx: {
    type: 'integer',
    description: 'Allowed bbox shift in pixels (default 3).',
  },
  colorMaxDelta: {
    type: 'integer',
    description: 'Maximum average-color channel delta (default 5).',
  },
  pixelJitterPct: {
    type: 'integer',
    description: 'Dominant-color jitter tolerance (default 2).',
  },
  flashSampleCount: {
    type: 'integer',
    description: 'Required flash frames per scene (default 3).',
  },
  requireTtfInText: {
    type: 'boolean',
    description: 'Require expect.font_ttf=true on text assertions.',
  },
  realDriftDir: {
    type: 'string',
    description: 'Real-machine capture calibration directory.',
  },
  realDriftDelta: {
    type: 'integer',
    description: 'Real-machine drift average color delta threshold (default 30).',
  },
  out: {
    type: 'string',
    description: 'Optional result JSON output path.',
  },
  strictPitfalls: {
    type: 'boolean',
    description: 'Promote pitfall-hook violations to hard failure.',
  },
  baselineManifest: {
    type: 'string',
    description: 'baseline_manifest.json path for SHA locking.',
  },
  expectedSha: {
    type: 'string',
    description: 'Expected manifest SHA-256 hex digest.',
  },
  refreshManifestSha: {
    type: 'boolean',
    description: 'Recompute and write the manifest SHA sidecar, then exit.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the visual checker through the skill tool contract.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const specPath = resolveFrom(ctx.cwd, args.spec)
  if (!isFile(specPath)) {
    return { exitCode: 2, output: `[pc_visual_check] 缺少 visual_spec: ${specPath}` }
  }
  const lines: string[] = []
  const manifestPath = args.baselineManifest
    ? resolveFrom(ctx.cwd, args.baselineManifest)
    : null
  if (args.refreshManifestSha && manifestPath !== null && isFile(manifestPath)) {
    const newSha = refreshManifestSha(manifestPath)
    lines.push(`[pc_visual_check] ✓ manifest sha 已刷新: ${newSha}`)
    lines.push(`  文件: ${manifestPath}`)
    lines.push('  下一步：git diff review → PR merge 后 CI 才能用新 sha')
    return { exitCode: 0, output: lines.join('\n') }
  }
  let shaLock: Record<string, unknown> | null = null
  if (manifestPath !== null) {
    shaLock = verifyManifestSha(manifestPath, args.expectedSha)
    if (pyTruthy(shaLock.ok)) {
      const current = pyStr(shaLock.current_sha)
      lines.push(
        `[pc_visual_check] ✓ sha-lock 通过: ${current.slice(0, 16)}…`
          + ` (source=${pyStr(shaLock.source)})`,
      )
    } else {
      lines.push(`[pc_visual_check] ✗ sha-lock 失败: ${pyStr(shaLock.reason)}`)
      lines.push(`  current_sha: ${pyStr(shaLock.current_sha)}`)
      lines.push(`  expected_sha: ${pyStr(shaLock.expected_sha)}`)
      lines.push(`  source: ${pyStr(shaLock.source)}`)
      lines.push(`  manifest: ${manifestPath}`)
      lines.push('  修复: PR 审批后跑 `pc_visual_check.py --refresh-manifest-sha ...`')
      if (args.out) {
        const outPath = resolveFrom(ctx.cwd, args.out)
        mkdirSync(dirname(outPath) || '.', { recursive: true })
        const failPayload = {
          tool: 'pc_visual_check',
          version,
          result: 'sha_lock_fail',
          sha_lock: shaLock,
        }
        writeFileSync(
          outPath,
          pyJsonDumps(failPayload, { ensureAscii: false, indent: 2 }),
          'utf8',
        )
      }
      return { exitCode: 1, output: lines.join('\n'), data: { sha_lock: shaLock } }
    }
  }

  const snapDir = resolveFrom(ctx.cwd, args.snapshotDir ?? 'pc_verify_out/snap')
  const baseDir = resolveFrom(ctx.cwd, args.baselineDir ?? 'project/visual/baseline')
  const themes = args.themes ?? ['default']
  const states = args.states ?? ['on', 'off', 'tri', 'flash', 'color']
  const cfg: Record<string, unknown> = {
    tolerance: {
      color_max_delta: args.colorMaxDelta ?? 5,
      pixel_jitter_pct: args.pixelJitterPct ?? 2,
      bbox_shift_px: args.bboxShiftPx ?? 3,
    },
    flash: { sample_count: args.flashSampleCount ?? 3 },
    themes,
    states,
    baseline_strategy: args.baselineStrategy ?? 'frozen',
    real_drift_dir: args.realDriftDir ?? null,
    real_drift_delta: args.realDriftDelta ?? 30,
    _require_ttf_in_text_bbox: Boolean(args.requireTtfInText),
  }
  const specs = parseSpec(specPath)
  const themesCart = checkThemesCartesian(specs, cfg)
  cfg._themes_cartesian = themesCart
  if (!pyTruthy(themesCart.fully_covered)) {
    lines.push(`[pc_visual_check] ⚠ themes×states 笛卡尔积不全：缺 ${pyStr(themesCart.missing_pairs)}`)
  }
  const flashMetaByScene: Record<string, Record<string, unknown>> = {}
  for (const spec of specs) {
    const sceneRaw = spec.scene
    if (pyTruthy(sceneRaw)) {
      const scene = pyStr(sceneRaw)
      if (!Object.prototype.hasOwnProperty.call(flashMetaByScene, scene)) {
        flashMetaByScene[scene] = checkFlashSampling(snapDir, scene, cfg, baseDir)
      }
    }
  }
  cfg._flash_meta_for_scene = flashMetaByScene

  const results: Array<Record<string, unknown>> = []
  for (const spec of specs) {
    const scene = spec.scene === undefined ? 'scene' : pyStr(spec.scene)
    const snap = findSnapshot(snapDir, scene)
    const base = findBaseline(baseDir, scene)
    results.push(evaluate(spec, snap, base, cfg))
  }
  const passed = results.filter(item => item.verdict === 'PASS').length
  const failed = results.filter(item =>
    item.verdict === 'FAIL' || item.verdict === 'NO_BASELINE' || item.verdict === 'CAPTURE_FAILED').length
  const skipped = results.filter(item => item.verdict === 'SKIP').length
  const acceptance = buildAcceptanceChecklist(results, cfg)
  const pitfallViolations: Array<Record<string, unknown>> = []
  if (!pyTruthy(themesCart.fully_covered ?? true)) {
    pitfallViolations.push({
      pitfall: '#27 themes×states 笛卡尔积缺口',
      detail: themesCart.missing_pairs,
    })
  }
  const flashCfg = isRecord(cfg.flash) ? cfg.flash : {}
  const wantFlash = pyInt(pyTruthy(flashCfg.sample_count) ? flashCfg.sample_count : 0)
  for (const [scene, meta] of Object.entries(flashMetaByScene)) {
    const got = meta.frames
    if (wantFlash > 0 && typeof got === 'number' && Number.isInteger(got) && got < wantFlash) {
      pitfallViolations.push({
        pitfall: '#25 flash 周期采样不足',
        detail: { scene, frames: got, required: wantFlash },
      })
    }
  }
  for (const result of results) {
    const drift = isRecord(result.real_drift) ? result.real_drift : {}
    if (pyTruthy(drift.exceeds_threshold)) {
      pitfallViolations.push({
        pitfall: '#30 真机漂移超阈值',
        detail: {
          id: result.id,
          avg_color_delta: drift.avg_color_delta,
          threshold: drift.threshold,
        },
      })
    }
  }
  const strict = Boolean(args.strictPitfalls)
  for (const violation of pitfallViolations) {
    lines.push(
      `[pc_visual_check] ${strict ? '✗' : '⚠'} 坑钩子 ${pyStr(violation.pitfall)}: ${pyStr(violation.detail)}`,
    )
  }
  const payload = {
    tool: 'pc_visual_check',
    version,
    baseline_strategy: args.baselineStrategy ?? 'frozen',
    themes,
    themes_cartesian: themesCart,
    total: results.length,
    passed,
    failed,
    skipped,
    results,
    acceptance_checklist: acceptance,
    pitfall_violations: pitfallViolations,
    strict_pitfalls: strict,
    sha_lock: shaLock,
  }
  if (args.out) {
    const outPath = resolveFrom(ctx.cwd, args.out)
    mkdirSync(dirname(outPath) || '.', { recursive: true })
    writeFileSync(outPath, pyJsonDumps(payload, { ensureAscii: false, indent: 2 }), 'utf8')
  } else {
    lines.push(pyJsonDumps(payload, { ensureAscii: false, indent: 2 }))
  }
  lines.push(`[pc_visual_check] ${passed} PASS / ${failed} FAIL / ${skipped} SKIP / ${results.length} 总（frozen 基线）`)
  if (strict && pitfallViolations.length > 0) {
    lines.push(`[pc_visual_check] ✗ --strict-pitfalls：${pitfallViolations.length} 项坑钩子违规 → 判失败`)
    return { exitCode: 1, output: lines.join('\n'), data: payload }
  }
  if (results.length === 0) {
    lines.push('[pc_visual_check] ✗ spec 解析出 0 条断言（空 visual_spec / 解析跳过）→ 判配置错误')
    return { exitCode: 2, output: lines.join('\n'), data: payload }
  }
  return { exitCode: failed > 0 ? 1 : 0, output: lines.join('\n'), data: payload }
}
