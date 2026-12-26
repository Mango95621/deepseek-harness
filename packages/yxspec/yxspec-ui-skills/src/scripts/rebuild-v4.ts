/**
 * UIUE element-table v4 rebuild wrapper: stage the working tree, deduplicate
 * screens by pixel comparison, run bulk v4, run one config-driven screen, and
 * unpremultiply flattened layers.
 * @module @deepseek-ai/dsh-yxspec-ui-skills/src/scripts/rebuild-v4
 */

import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  errorMessage,
  isDirectory,
  isFile,
  isRecord,
  pyJsonDumps,
  pyListRepr,
  readPngRgb,
  writePngRgba,
} from './asset-metrics.ts'
import type { JsonRecord } from './asset-metrics.ts'
import * as bulkV4 from './bulk-v4.ts'
import * as screenDedupModule from './screen-dedup.ts'
import * as v4Lib from './v4-lib.ts'
import { checkRoundtrip, unpremultiply } from './unpremultiply-crop.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

const EXIT_OK = 0
const EXIT_FAIL = 1
const EXIT_INPUT = 2
const OPS = ['stage-tree', 'screens', 'bulk-v4', 'one', 'unpremultiply'] as const

/** Model-facing description of the v4 rebuild wrapper. */
export const description = 'Rebuild UIUE element tables to v4: stage the ui-v4 working tree, deduplicate '
  + 'screens, batch-convert pages, run one config-driven screen, or unpremultiply flattened layers.'

/** Operation parameters mirroring the original `rebuild-v4.py` flags. */
export const parameters = {
  op: {
    type: 'string',
    required: true,
    enum: OPS,
    description: 'Subcommand to run.',
  },
  srcUi: {
    type: 'string',
    description: 'Read-only uiue-parse ui tree (stage-tree).',
  },
  dstUi: {
    type: 'string',
    description: 'Writable ui-v4 working tree (stage-tree).',
  },
  force: {
    type: 'boolean',
    description: 'Overwrite existing files in stage-tree.',
  },
  uiDir: {
    type: 'string',
    description: 'ui-v4 working-tree root (screens/one).',
  },
  sameMax: {
    type: 'number',
    description: 'A-bucket upper bound (default 0.0).',
  },
  nearMax: {
    type: 'number',
    description: 'B-bucket upper bound (default 1.0).',
  },
  variantMax: {
    type: 'number',
    description: 'C-bucket upper bound (default 15.0).',
  },
  only: {
    type: 'string',
    description: 'Comma-separated domains to include in screens.',
  },
  exclude: {
    type: 'string',
    description: 'Comma-separated domains to exclude in screens.',
  },
  json: {
    type: 'boolean',
    description: 'Emit protocol JSON only.',
  },
  uiRoot: {
    type: 'string',
    description: 'parsed_ui_ue library root (accepted for parity).',
  },
  page: {
    type: 'array',
    items: { type: 'string' },
    description: 'Screen directories to bulk-convert.',
  },
  noLocate: {
    type: 'boolean',
    description: 'Skip template-match coordinate correction in bulk-v4.',
  },
  limit: {
    type: 'integer',
    description: 'Limit output element count in bulk-v4.',
  },
  searchPx: {
    type: 'integer',
    description: 'Template-match search radius override.',
  },
  stepPx: {
    type: 'integer',
    description: 'Template-match step override (reserved).',
  },
  tolPx: {
    type: 'integer',
    description: 'Coordinate-change tolerance override.',
  },
  gainMax: {
    type: 'number',
    description: 'Maximum accepted match RMSE override.',
  },
  minBlob: {
    type: 'integer',
    description: 'Coverage-gap minimum blob area override.',
  },
  lumBg: {
    type: 'integer',
    description: 'Background luminance threshold override.',
  },
  screen: {
    type: 'string',
    description: 'Screen name for one.',
  },
  config: {
    type: 'string',
    description: 'Per-screen config JSON for one.',
  },
  fg: {
    type: 'string',
    description: 'Flattened composite PNG for unpremultiply.',
  },
  bg: {
    type: 'string',
    description: 'Known background PNG for unpremultiply.',
  },
  out: {
    type: 'string',
    description: 'Output RGBA PNG for unpremultiply.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Emit one single-line protocol record. */
function emit(payload: Record<string, unknown>): string {
  return pyJsonDumps(payload)
}

/** Extract the last JSON object line from captured output. */
function lastJsonLine(text: string): JsonRecord {
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(line => line.length > 0).reverse()
  for (const line of lines) {
    if (!line.startsWith('{') || !line.endsWith('}')) continue
    try {
      const parsed: unknown = JSON.parse(line)
      if (isRecord(parsed)) return parsed
    } catch (_error) {
      // Non-JSON lines are skipped.
      continue
    }
  }
  return {}
}

/** Python truthiness for JSON values. */
function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false
  if (typeof value === 'number') return value !== 0 && !Number.isNaN(value)
  if (typeof value === 'string') return value.length > 0
  if (Array.isArray(value)) return value.length > 0
  if (isRecord(value)) return Object.keys(value).length > 0
  return true
}

/** Validate required arguments per subcommand. */
function validateArgs(args: Args): string | undefined {
  const missing: string[] = []
  if (args.op === 'stage-tree') {
    if (args.srcUi === undefined) missing.push('--src-ui')
    if (args.dstUi === undefined) missing.push('--dst-ui')
  } else if (args.op === 'screens') {
    if (args.uiDir === undefined) missing.push('--ui-dir')
  } else if (args.op === 'one') {
    if (args.uiDir === undefined) missing.push('--ui-dir')
    if (args.screen === undefined) missing.push('--screen')
    if (args.config === undefined) missing.push('--config')
  } else if (args.op === 'unpremultiply') {
    if (args.fg === undefined) missing.push('--fg')
    if (args.bg === undefined) missing.push('--bg')
    if (args.out === undefined) missing.push('--out')
  }
  if (missing.length > 0) return `ERROR: the following arguments are required: ${missing.join(', ')}`
  return undefined
}

/** Recursively collect file paths relative to a root. */
function collectFiles(root: string): string[] {
  const out: string[] = []
  const walk = (dir: string, prefix: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true })
    for (const entry of entries) {
      const rel = prefix.length > 0 ? `${prefix}/${entry.name}` : entry.name
      const abs = join(dir, entry.name)
      if (entry.isDirectory()) walk(abs, rel)
      else if (entry.isFile()) out.push(rel)
    }
  }
  walk(root, '')
  return out.sort()
}

/**
 * Run one rebuild-v4 subcommand.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed lines, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const invalid = validateArgs(args)
  if (invalid !== undefined) return { exitCode: EXIT_INPUT, output: invalid }
  const asJson = args.json === true
  switch (args.op) {
    case 'stage-tree': {
      const srcDisplay = args.srcUi ?? ''
      const dstDisplay = args.dstUi ?? ''
      const srcAbs = resolve(ctx.cwd, srcDisplay)
      const dstAbs = resolve(ctx.cwd, dstDisplay)
      if (!isDirectory(srcAbs)) {
        const payload = {
          ok: false,
          rc: EXIT_INPUT,
          error: `src_ui_not_found: ${srcDisplay}`,
          note: 'src-ui = uiue-parse 独占产出的 ui 树（只读源）；先跑上游 uiue-parse',
        }
        return { exitCode: EXIT_INPUT, output: emit(payload), data: payload }
      }
      mkdirSync(dstAbs, { recursive: true })
      let copied = 0
      let skipped = 0
      try {
        for (const rel of collectFiles(srcAbs)) {
          const source = resolve(srcAbs, rel)
          const target = resolve(dstAbs, rel)
          if (existsSync(target) && args.force !== true) {
            skipped++
            continue
          }
          mkdirSync(dirname(target), { recursive: true })
          cpSync(source, target, { preserveTimestamps: true })
          copied++
        }
      } catch (error) {
        const payload = {
          ok: false,
          rc: EXIT_FAIL,
          error: `copy_failed: ${errorMessage(error)}`,
          copied,
          skipped,
        }
        return { exitCode: EXIT_FAIL, output: emit(payload), data: payload }
      }
      const payload = {
        ok: true,
        rc: EXIT_OK,
        op: 'stage-tree',
        src_ui: srcDisplay,
        dst_ui: dstDisplay,
        copied,
        skipped,
        force: args.force === true,
        note: '作业树就位；源树（uiue-parse 产物）只读，本命令的写入一律落 dst_ui（ui-v4）',
      }
      return { exitCode: EXIT_OK, output: emit(payload), data: payload }
    }
    case 'screens': {
      const child = await screenDedupModule.run({
        uiDir: args.uiDir ?? '',
        sameMax: args.sameMax ?? 0.0,
        nearMax: args.nearMax ?? 1.0,
        variantMax: args.variantMax ?? 15.0,
        only: args.only ?? '',
        exclude: args.exclude ?? '',
        json: false,
      }, ctx)
      const summary = lastJsonLine(child.output)
      const payload = {
        ok: child.exitCode === EXIT_OK,
        rc: child.exitCode,
        op: 'screens',
        scanned: summary.scanned ?? null,
        bucket_counts: summary.bucket_counts ?? null,
        groups: Array.isArray(summary.groups) ? summary.groups : [],
      }
      const lines: string[] = []
      if (!asJson && child.output.trim().length > 0) lines.push(child.output.trimEnd())
      lines.push(emit(payload))
      return { exitCode: child.exitCode, output: lines.join('\n'), data: payload }
    }
    case 'bulk-v4': {
      const pages = (args.page ?? []).filter(page => page.length > 0)
      if (pages.length === 0) {
        const payload = { ok: false, rc: EXIT_INPUT, error: '缺 --page（至少一个屏目录）' }
        return { exitCode: EXIT_INPUT, output: emit(payload), data: payload }
      }
      const missing = pages.filter(page => !isFile(resolve(ctx.cwd, page, 'manifest.json')))
      if (missing.length > 0) {
        const payload = { ok: false, rc: EXIT_INPUT, error: `屏目录缺 manifest.json: ${pyListRepr(missing)}` }
        return { exitCode: EXIT_INPUT, output: emit(payload), data: payload }
      }
      const childArgs: bulkV4.Args = {
        pages,
        noLocate: args.noLocate === true,
        ...(args.limit !== undefined ? { limit: args.limit } : {}),
        ...(args.searchPx !== undefined ? { searchPx: args.searchPx } : {}),
        ...(args.stepPx !== undefined ? { stepPx: args.stepPx } : {}),
        ...(args.tolPx !== undefined ? { tolPx: args.tolPx } : {}),
        ...(args.gainMax !== undefined ? { gainMax: args.gainMax } : {}),
        ...(args.minBlob !== undefined ? { minBlob: args.minBlob } : {}),
        ...(args.lumBg !== undefined ? { lumBg: args.lumBg } : {}),
      }
      const child = await bulkV4.run(childArgs, ctx)
      const summary = lastJsonLine(child.output)
      const payload = {
        ok: child.exitCode === EXIT_OK,
        rc: child.exitCode,
        op: 'bulk-v4',
        total: summary.total ?? null,
        converted: summary.ok ?? null,
        failed: summary.failed ?? null,
        skipped: summary.skipped ?? null,
        results: Array.isArray(summary.results) ? summary.results : [],
      }
      const lines: string[] = []
      if (!asJson && child.output.trim().length > 0) lines.push(child.output.trimEnd())
      else if (asJson && child.exitCode !== EXIT_OK && child.output.trim().length > 0) lines.push(child.output)
      lines.push(emit(payload))
      return { exitCode: child.exitCode, output: lines.join('\n'), data: payload }
    }
    case 'one': {
      const uiDisplay = args.uiDir ?? ''
      const uiAbs = resolve(ctx.cwd, uiDisplay)
      if (!isDirectory(uiAbs)) {
        const payload = { ok: false, rc: EXIT_INPUT, error: `ui_dir_not_found: ${uiDisplay}` }
        return { exitCode: EXIT_INPUT, output: emit(payload), data: payload }
      }
      const configDisplay = args.config ?? ''
      const configAbs = resolve(ctx.cwd, configDisplay)
      if (!isFile(configAbs)) {
        const payload = { ok: false, rc: EXIT_INPUT, error: `config_not_found: ${configDisplay}` }
        return { exitCode: EXIT_INPUT, output: emit(payload), data: payload }
      }
      let cfgText = readFileSync(configAbs, 'utf8')
      if (cfgText.startsWith('\uFEFF')) cfgText = cfgText.slice(1)
      let cfgParsed: unknown
      try {
        cfgParsed = JSON.parse(cfgText)
      } catch (error) {
        const payload = { ok: false, rc: EXIT_INPUT, error: `config_unreadable: ${errorMessage(error)}` }
        return { exitCode: EXIT_INPUT, output: emit(payload), data: payload }
      }
      let captured = ''
      let rc: number = EXIT_OK
      try {
        if (pyTruthy(cfgParsed) && !isRecord(cfgParsed)) {
          throw new Error(`config must be a JSON object, got ${typeof cfgParsed}`)
        }
        const cfg: JsonRecord = isRecord(cfgParsed) ? cfgParsed : {}
        captured = await v4Lib.build(args.screen ?? '', cfg, uiDisplay, ctx.cwd)
        if (captured.length > 0) captured += '\n'
      } catch (error) {
        rc = EXIT_FAIL
        if (error instanceof v4Lib.V4ExitError) {
          captured += `\n[EXIT] ${error.message}\n`
        } else {
          captured += `[ERR] v4_lib.build 异常: ${error instanceof Error ? error.name : 'Error'}: ${errorMessage(error)}\n`
        }
      }
      const trimmed = captured.trim()
      const log = trimmed.length > 0 ? trimmed.split(/\r?\n/).slice(-1) : []
      const payload = {
        ok: rc === EXIT_OK,
        rc,
        op: 'one',
        screen: args.screen ?? '',
        ui_dir: uiDisplay,
        config: configDisplay,
        log,
      }
      const lines: string[] = []
      if (!asJson && captured.trim().length > 0) lines.push(captured.trimEnd())
      else if (rc !== EXIT_OK && captured.trim().length > 0) lines.push(captured)
      lines.push(emit(payload))
      return { exitCode: rc, output: lines.join('\n'), data: payload }
    }
    case 'unpremultiply': {
      for (const path of [args.fg ?? '', args.bg ?? '']) {
        if (!isFile(resolve(ctx.cwd, path))) {
          const payload = { ok: false, rc: EXIT_INPUT, error: `input_not_found: ${path}` }
          return { exitCode: EXIT_INPUT, output: emit(payload), data: payload }
        }
      }
      try {
        const fgImg = await readPngRgb(resolve(ctx.cwd, args.fg ?? ''))
        const bgImg = await readPngRgb(resolve(ctx.cwd, args.bg ?? ''))
        if (fgImg.width !== bgImg.width || fgImg.height !== bgImg.height) {
          const payload = {
            ok: false,
            rc: EXIT_INPUT,
            error: `尺寸不一致: fg=${fgImg.width}x${fgImg.height} bg=${bgImg.width}x${bgImg.height}`,
          }
          return { exitCode: EXIT_INPUT, output: emit(payload), data: payload }
        }
        const P = new Float32Array(fgImg.data.length)
        const B = new Float32Array(bgImg.data.length)
        for (let index = 0; index < fgImg.data.length; index++) {
          P[index] = fgImg.data[index] ?? 0
          B[index] = bgImg.data[index] ?? 0
        }
        const rgba = unpremultiply(P, B, fgImg.width, fgImg.height)
        const err = checkRoundtrip(P, B, rgba, args.fg ?? '')
        const outAbs = resolve(ctx.cwd, args.out ?? '')
        mkdirSync(dirname(outAbs), { recursive: true })
        await writePngRgba(outAbs, rgba)
        const payload = {
          ok: true,
          rc: EXIT_OK,
          op: 'unpremultiply',
          out: args.out ?? '',
          roundtrip_mean_err: err,
          note: '压平层裁切：本层墨迹 + 反预乘 alpha；roundtrip 均值误差越小越好（量化误差）',
        }
        return { exitCode: EXIT_OK, output: emit(payload), data: payload }
      } catch (error) {
        const payload = {
          ok: false,
          rc: EXIT_FAIL,
          error: `${error instanceof Error ? error.name : 'Error'}: ${errorMessage(error)}`,
        }
        return { exitCode: EXIT_FAIL, output: emit(payload), data: payload }
      }
    }
    default:
      return { exitCode: EXIT_INPUT, output: emit({ ok: false, rc: EXIT_INPUT, error: 'invalid subcommand' }) }
  }
}
