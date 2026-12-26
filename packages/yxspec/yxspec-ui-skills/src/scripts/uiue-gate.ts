/**
 * UIUE per-screen completion gate: runs document health checks, composite residual
 * partitions, state visibility, geometry, self-certification, and redundancy checks
 * under one verdict. Converted from `uiue_gate.py`.
 * @module @deepseek-ai/dsh-yxspec-ui-skills/src/scripts/uiue-gate
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  assemble,
  formatTimestamp,
  healthCheck,
  isRecord,
  loadManifest,
  pyFixed,
  pyFloat,
  pyListRepr,
  pyRound,
  pyText,
  pyTruthy,
  readRgbImage,
  readRgbaImageResized,
  resizeRgbImage,
  ScriptExitError,
} from './uiue-verify.ts'
import type { ManifestElement, RgbImage } from './uiue-verify.ts'
import * as uiueVerify from './uiue-verify.ts'
import { auditScreen } from './state-visibility-audit.ts'
import * as elementGeometryAudit from './element-geometry-audit.ts'
import * as redundancyAudit from './redundancy-audit.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** Self-certification diff threshold. */
const SELFCERT_DIFF = 1.0
/** Full-screen coverage fraction. */
const FULLSCREEN_FRAC = 0.90
/** Mean below which the zero-residual warning fires. */
const ZERO_MEAN = 0.05
/** Grayscale std above which an element is considered to contain structure. */
const STD_STRUCT = 8.0
/** Default structural-region acceptance line. */
const DEFAULT_STRUCT_MAX = 2.5
/** Default whole-image acceptance line. */
const DEFAULT_ALL_MAX = 8.0

/** One gate check record. */
interface GateCheck extends Record<string, unknown> {
  key: string
  name: string
  result: 'PASS' | 'FAIL' | 'WARN' | 'SKIP'
  detail: string
}

/** One full-screen self-certification hit. */
interface SelfCertHit {
  z: unknown
  name: unknown
  bbox: [number, number, number, number]
  diff: number
  frac: number
}

/** Result of the self-certification audit. */
export interface SelfCertResult {
  full_screen: SelfCertHit[]
  opaque_match_frac: number
}

/** Load the reference screenshot resized to the canvas when needed. */
async function loadShot(path: string, canvas: { width: number; height: number }): Promise<RgbImage> {
  let image = await readRgbImage(path)
  if (image.width !== canvas.width || image.height !== canvas.height) {
    image = await resizeRgbImage(image, canvas.width, canvas.height)
  }
  return image
}

/**
 * Detect full-screen opaque self-certifying layers and opaque pixel-identical area.
 * @param elements - manifest elements with resolved asset paths.
 * @param shot - reference screenshot RGB image.
 * @param canvas - canvas dimensions.
 * @returns full-screen hits and opaque-match canvas fraction.
 */
export async function selfcertAudit(
  elements: readonly ManifestElement[],
  shot: RgbImage,
  canvas: { width: number; height: number },
): Promise<SelfCertResult> {
  const area = canvas.width * canvas.height
  const full: SelfCertHit[] = []
  let infoFrac = 0
  for (const element of elements) {
    const file = typeof element.file === 'string' ? element.file : ''
    if (!file || file.startsWith('text:') || !element._abs) continue
    const x = Math.trunc(Number(element.x ?? 0))
    const y = Math.trunc(Number(element.y ?? 0))
    const w = Math.trunc(Number(element.w ?? 0))
    const h = Math.trunc(Number(element.h ?? 0))
    if (w <= 0 || h <= 0) continue
    const x0 = Math.max(x, 0)
    const y0 = Math.max(y, 0)
    const x1 = Math.min(x + w, canvas.width)
    const y1 = Math.min(y + h, canvas.height)
    if (x1 <= x0 || y1 <= y0) continue
    let tile
    try {
      tile = await readRgbaImageResized(element._abs, w, h)
    } catch (_error) {
      // Unreadable tiles are reported by the health check.
      continue
    }
    const subWidth = x1 - x0
    const subHeight = y1 - y0
    const subPixels = subWidth * subHeight
    if (subPixels === 0) continue
    let diffSum = 0
    let opaque = true
    let lumSum = 0
    let lumSquareSum = 0
    for (let sy = 0; sy < subHeight; sy += 1) {
      const tileY = y0 - y + sy
      const shotY = y0 + sy
      for (let sx = 0; sx < subWidth; sx += 1) {
        const tileX = x0 - x + sx
        const shotX = x0 + sx
        const ti = (tileY * tile.width + tileX) * 4
        const si = (shotY * shot.width + shotX) * 3
        const r = tile.data[ti] ?? 0
        const g = tile.data[ti + 1] ?? 0
        const b = tile.data[ti + 2] ?? 0
        const alpha = tile.data[ti + 3] ?? 0
        if (alpha < 250) opaque = false
        diffSum += Math.abs(r - (shot.data[si] ?? 0))
          + Math.abs(g - (shot.data[si + 1] ?? 0))
          + Math.abs(b - (shot.data[si + 2] ?? 0))
        const lum = (r + g + b) / 3
        lumSum += lum
        lumSquareSum += lum * lum
      }
    }
    const diff = diffSum / (subPixels * 3)
    if (diff >= SELFCERT_DIFF) continue
    const lumMean = lumSum / subPixels
    const variance = Math.max(0, lumSquareSum / subPixels - lumMean * lumMean)
    const std = Math.sqrt(variance)
    const frac = subPixels / area
    if (opaque && std > STD_STRUCT) infoFrac += frac
    if (opaque && frac >= FULLSCREEN_FRAC) {
      full.push({
        z: element.z ?? null,
        name: element.name ?? null,
        bbox: [x, y, w, h],
        diff: pyRound(diff, 3),
        frac: pyRound(frac, 3),
      })
    }
  }
  return { full_screen: full, opaque_match_frac: pyRound(infoFrac, 4) }
}

/** Count non-overlapping occurrences of a substring. */
function countOccurrences(text: string, needle: string): number {
  if (!needle) return 0
  return text.split(needle).length - 1
}

/** Model-facing description of the per-screen UIUE gate. */
export const description = 'Run the UIUE completion gate for one page: document health, composite residuals, '
  + 'state whitelist, element geometry, self-certification, and redundancy under one verdict.'

/** Operation parameters mirroring the original `uiue_gate.py` CLI flags. */
export const parameters = {
  pageDir: {
    type: 'string',
    required: true,
    description: 'Page directory containing manifest.json.',
  },
  uiRoot: {
    type: 'string',
    description: 'UI tree root; defaults to two directories above the page directory.',
  },
  expect: {
    type: 'string',
    description: 'Reference image name (default 效果图).',
  },
  font: {
    type: 'string',
    description: 'TTF font for rendering text: elements (optional).',
  },
  structMax: {
    type: 'number',
    description: 'Structural-region acceptance line; priority CLI > manifest.gate > default 2.5.',
  },
  allMax: {
    type: 'number',
    description: 'Whole-image acceptance line; priority CLI > manifest.gate > default 8.',
  },
  skipGeometry: {
    type: 'boolean',
    description: 'Skip the per-element geometry check.',
  },
  json: {
    type: 'string',
    description: 'gate.json output path; defaults to <out>/gate.json.',
  },
  out: {
    type: 'string',
    description: 'Artifact directory; defaults to <page>/_verify.',
  },
  quiet: {
    type: 'boolean',
    description: 'Suppress console summary lines.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the UIUE completion gate.
 * @param args - validated parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code (1 on any hard-gate failure), textual summary, and gate report.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const page = resolve(ctx.cwd, args.pageDir)
  const uiRoot = args.uiRoot ? resolve(ctx.cwd, args.uiRoot) : resolve(page, '..', '..')
  const outDir = args.out ? resolve(ctx.cwd, args.out) : join(page, '_verify')
  mkdirSync(outDir, { recursive: true })
  const jsonPath = args.json ? resolve(ctx.cwd, args.json) : join(outDir, 'gate.json')
  const expectArg = args.expect ?? '效果图'
  const quiet = Boolean(args.quiet)
  const outputLines: string[] = []
  const say = (line: string): void => {
    if (!quiet) outputLines.push(line)
  }
  const checks: GateCheck[] = []
  const metrics: Record<string, unknown> = {}
  const add = (
    key: string,
    name: string,
    result: GateCheck['result'],
    detail: string,
    extra?: Record<string, unknown>,
  ): void => {
    checks.push({ key, name, result, detail, ...(extra ?? {}) })
  }
  try {
    const { manifest, elements } = loadManifest(page, uiRoot)
    const screen = manifest.screen === undefined ? basename(page) : pyText(manifest.screen)
    const canvasInfo = isRecord(manifest.canvas) ? manifest.canvas : {}
    const canvas = {
      width: Number(canvasInfo.w ?? 1024),
      height: Number(canvasInfo.h ?? 600),
    }
    const gate = isRecord(manifest.gate) ? manifest.gate : {}
    const structMax = args.structMax !== undefined
      ? args.structMax
      : (gate.struct_max !== undefined ? Number(gate.struct_max) : DEFAULT_STRUCT_MAX)
    const allMax = args.allMax !== undefined
      ? args.allMax
      : (gate.all_max !== undefined ? Number(gate.all_max) : DEFAULT_ALL_MAX)
    const lineSrc = (args.structMax !== undefined || args.allMax !== undefined)
      ? 'CLI'
      : (Object.keys(gate).length > 0 ? 'manifest.gate' : '默认')
    const waiver: unknown = Object.hasOwn(gate, 'waiver') ? gate.waiver : undefined
    const finish = (): ScriptResult => {
      const fails = checks.filter(check => check.result === 'FAIL')
      const verdict = fails.length > 0 ? 'FAIL' : 'PASS'
      say('╠═ 检查明细')
      const icons: Record<string, string> = { PASS: '✅', FAIL: '❌', WARN: '⚠ ', SKIP: '· ' }
      for (const check of checks) {
        say(`║  ${icons[check.result] ?? '?'} ${check.name} — ${check.detail}`)
      }
      say('╠═ 结果')
      say(`║  ${fails.length > 0 ? '❌ FAIL' : '✅ PASS'}  （硬门失败 ${fails.length} 项`
        + ` / 检查 ${checks.length} 项）`)
      say('╚═')
      const report = {
        screen,
        page,
        ui_root: uiRoot,
        expect: expectArg,
        generated_at: formatTimestamp(new Date()),
        verdict,
        lines: {
          struct_max: structMax,
          all_max: allMax,
          source: lineSrc,
          waiver: waiver === undefined ? null : waiver,
        },
        checks,
        metrics,
      }
      mkdirSync(dirname(jsonPath), { recursive: true })
      writeFileSync(jsonPath, JSON.stringify(report, null, 1), 'utf8')
      say(`报告 → ${jsonPath}`)
      return { exitCode: fails.length > 0 ? 1 : 0, output: outputLines.join('\n'), data: report }
    }

    say(`╔═ UIUE 收工门控 — ${screen}`)
    say(`║  页面 ${page}`)
    say(`║  验收线 结构区 ≤${pyFloat(structMax)}/255 · 全图 ≤${pyFloat(allMax)}/255（来源 ${lineSrc}）`
      + (pyTruthy(waiver) ? ` · 放宽理由：${pyText(waiver)}` : ''))

    const verifyArgs: uiueVerify.Args = {
      pageDir: page,
      uiRoot,
      expect: expectArg,
      mode: 'all',
      out: outDir,
    }
    if (args.font) verifyArgs.font = args.font
    const verify = await uiueVerify.run(verifyArgs, ctx)
    if (verify.exitCode !== 0) {
      add('verify', 'uiue_verify 主跑', 'FAIL',
        verify.output.trim().slice(-400) || `退出码 ${verify.exitCode}`)
      return finish()
    }

    const issues = await healthCheck(manifest, elements, page, uiRoot)
    add('health', '文档健康检查（断链/重名/尺寸/越界/z序）', issues.length === 0 ? 'PASS' : 'FAIL',
      `${issues.length} 项` + (issues.length > 0 ? `；${issues.slice(0, 4).join('；')}` : '（全过）'),
      { items: issues })
    metrics.health_issues = issues

    const assembled = await assemble(elements)
    outputLines.push(...assembled.warnings)
    const miss = assembled.missing.map(element =>
      `z${pyText(element.z)}「${pyText(element.name)}」${pyText(element.file)}`)
    add('missing', '拼装缺失（切片断链/打不开）', miss.length === 0 ? 'PASS' : 'FAIL',
      `${miss.length} 个` + (miss.length > 0 ? `；${miss.slice(0, 4).join('；')}` : '（全过）'),
      { items: miss })
    metrics.missing = miss
    metrics.text_elements = assembled.skipped.length

    let stats: Record<string, unknown> | null = null
    let meanAll: unknown = null
    const blocksPath = join(outDir, 'blocks.json')
    if (existsSync(blocksPath)) {
      const parsed: unknown = JSON.parse(readFileSync(blocksPath, 'utf8'))
      if (isRecord(parsed)) {
        stats = isRecord(parsed.stats) ? parsed.stats : null
        meanAll = Object.hasOwn(parsed, 'mean') ? parsed.mean : null
      }
    }
    metrics.stats = stats
    metrics.mean_all = meanAll
    const meanStruct = stats?.mean_struct
    if (meanStruct === undefined || meanStruct === null) {
      add('struct', `结构区残差（≤${pyFloat(structMax)}/255）`, 'SKIP',
        '结构区样本 <5%（该屏几乎全为 text: 元素），改由全图判定')
    } else {
      const value = Number(meanStruct)
      add('struct', `结构区残差（≤${pyFloat(structMax)}/255）`, value <= structMax ? 'PASS' : 'FAIL',
        `${pyFixed(value, 3)}/255` + (structMax !== DEFAULT_STRUCT_MAX
          ? `（本屏放宽自 ${pyFloat(DEFAULT_STRUCT_MAX)}/255）`
          : ''))
    }
    if (meanAll === undefined || meanAll === null) {
      add('all', `全图残差（≤${pyFloat(allMax)}/255）`, 'SKIP', '未产出 blocks.json')
    } else {
      const value = Number(meanAll)
      add('all', `全图残差（≤${pyFloat(allMax)}/255）`, value <= allMax ? 'PASS' : 'FAIL',
        `${pyFixed(value, 3)}/255`)
      const meanText = stats?.mean_text
      const textFrac = stats?.text_frac
      if (meanText !== undefined && meanText !== null) {
        say(`║  文字区 ${pyFixed(Number(meanText), 3)}/255（${pyFixed(Number(textFrac ?? 0) * 100, 2)}% 面积，单列报数不设线）`)
      }
    }

    const stateFile = join(page, 'state-visibility.json')
    if (!existsSync(stateFile)) {
      add('state', '状态白名单（§8.17）', 'SKIP', '本屏无 state-visibility.json')
    } else {
      const state = auditScreen(stateFile, 0.3)
      metrics.state_visibility = state
      const result: GateCheck['result'] = state.status === 'OK' || state.status === 'DRIFT'
        ? 'PASS'
        : (state.status === 'BROKEN' ? 'FAIL' : 'WARN')
      let detail = `${state.status} 死编号 ${state.dead} 漂移 ${state.shifted} / 白名单 ${state.total}`
      if (state.status === 'DRIFT') detail += '（快照过期但过滤行为正确，可不改）'
      if (state.status === 'BROKEN') detail += ' —— 必须按当前 manifest 重生成（§8.17 重生成口径）'
      add('state', '状态白名单（§8.17）', result, detail)
    }

    if (args.skipGeometry) {
      add('geometry', '逐元素坐标（§8.19）', 'SKIP', '--skip-geometry')
    } else {
      const geometry = await elementGeometryAudit.run({
        pageDir: page,
        uiRoot,
        expect: expectArg,
        radius: 40,
        tolPos: 3.0,
        minGain: 2.0,
        maxElemPct: 60,
        composite: join(outDir, 'composite.png'),
      }, ctx)
      const out2 = geometry.output
      const geometryMd = join(outDir, 'geometry_audit.md')
      writeFileSync(geometryMd, out2 && !out2.endsWith('\n') ? `${out2}\n` : out2, 'utf8')
      const bad = out2.split(/\r\n|\r|\n/).filter(line => line.includes('超差') && line.startsWith('**'))
      add('geometry', '逐元素坐标（§8.19）', geometry.exitCode === 0 ? 'PASS' : 'FAIL',
        geometry.exitCode === 0
          ? '全部落点在 ±3px 内'
          : (bad[0]?.slice(0, 200) ?? `退出码 ${geometry.exitCode}`))
      metrics.geometry_bad = bad
    }

    const expPath = expectArg === '效果图' || expectArg === '拼装图'
      ? join(page, `${expectArg}.png`)
      : (isAbsolute(expectArg) ? expectArg : resolve(ctx.cwd, expectArg))
    if (existsSync(expPath)) {
      const shot = await loadShot(expPath, canvas)
      const selfCert = await selfcertAudit(elements, shot, canvas)
      metrics.selfcert = selfCert
      if (selfCert.full_screen.length > 0) {
        const first = selfCert.full_screen[0]
        add('selfcert', '验证独立性（§8.11/§8.23）', 'FAIL',
          `检出 ${selfCert.full_screen.length} 个整屏不透明自证底图：`
          + `z${pyText(first?.z)}「${pyText(first?.name)}」${pyListRepr(first?.bbox ?? [])} 占画布 ${pyFixed(Number(first?.frac ?? 0) * 100, 0)}%、`
          + `与效果图同区差 ${pyFloat(Number(first?.diff ?? 0))} —— 拼装 diff 恒≈0，不构成独立验证`,
          { items: selfCert.full_screen })
      } else {
        add('selfcert', '验证独立性（§8.11/§8.23）', 'PASS',
          `无整屏自证底图；不透明且逐像素同源元素面积占 ${pyFixed(selfCert.opaque_match_frac * 100, 1)}%`
          + '（该比例高＝这些区域的 diff 非独立证据，交付说明需按 §8.11 声明）')
      }
      if (meanAll !== undefined && meanAll !== null && Number(meanAll) < ZERO_MEAN) {
        add('zero', '恒零判据提示（§8.23）', 'WARN',
          `全图 ${pyFixed(Number(meanAll), 4)}/255 —— 拼装与效果图几乎逐像素相同。`
          + '纯色屏 + 设计切片属正常；否则请确认底图不是效果图整屏裁切')
      }
    } else {
      add('selfcert', '验证独立性（§8.11/§8.23）', 'SKIP', `参照图不存在：${expPath}`)
    }

    const redundancy = await redundancyAudit.run({ pages: [page], uiRoot }, ctx)
    const out3 = redundancy.output
    const redundancyMd = join(outDir, 'redundancy_audit.md')
    writeFileSync(redundancyMd, out3 && !out3.endsWith('\n') ? `${out3}\n` : out3, 'utf8')
    const redundancyPairs = countOccurrences(out3, '  IoU ')
    metrics.redundancy_pairs = redundancyPairs
    add('redundancy', '冗余粗筛（§8.22）', redundancyPairs > 0 ? 'WARN' : 'PASS',
      redundancyPairs > 0
        ? `疑似冗余对 ${redundancyPairs} 组 —— 脚本只做粗筛，判据是 IoU + 语义，需人判`
        : '无疑似冗余对')
    return finish()
  } catch (error) {
    if (error instanceof ScriptExitError) {
      return { exitCode: error.exitCode, output: [...outputLines, error.message].join('\n') }
    }
    return {
      exitCode: 1,
      output: [...outputLines, `[ERR] uiue_gate 异常: ${error instanceof Error ? error.name : 'Error'}: `
        + `${error instanceof Error ? error.message : String(error)}`].join('\n'),
    }
  }
}
