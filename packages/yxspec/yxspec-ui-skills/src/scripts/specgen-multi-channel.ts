/**
 * Normalize one ui-autotune spec/fix-map readiness channel, invoke the
 * spec/detect engines in-process, and record the channel invocation.
 * @module @deepseek-ai/dsh-yxspec-ui-skills/src/scripts/specgen-multi-channel
 */

import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../types.ts'
import { run as runSpec } from './ui-pos-spec.ts'
import { run as runDetect } from './ui-pos-detect.ts'

const EXIT_OK = 0
const EXIT_BLOCK = 2
const EXIT_ENGINE = 3

const CHANNELS = ['export-spec', 'normalize', 'validate', 'scan-code', 'discover'] as const

type Channel = (typeof CHANNELS)[number] | 'loop'
type JsonRecord = Record<string, unknown>

const USAGE = 'usage: specgen-multi-channel.py [-h] --root ROOT --out-dir OUT_DIR '
  + '--runtime-dir RUNTIME_DIR --spec-file SPEC_FILE --fixmap-file FIXMAP_FILE '
  + '--fixmap-candidates FIXMAP_CANDIDATES --discovered DISCOVERED '
  + '[--positions-md POSITIONS_MD] [--spec-in SPEC_IN] [--validate-file VALIDATE_FILE] '
  + '[--code-file CODE_FILE] [--shot SHOT] [--top TOP] [--json]'

/** Engine call outcome with captured output. */
interface EngineResult {
  rc: number
  out: string
  err: string
}

/** Model-facing description of the specgen multi-channel preparation. */
export const description = 'Run one ui-autotune spec/fix-map readiness channel '
  + '(export-spec, normalize, validate, scan-code, discover) or verify spec readiness for the closed loop.'

/** Operation parameters mirroring the original `specgen-multi-channel.py` CLI flags. */
export const parameters = {
  root: {
    type: 'string',
    required: true,
    description: 'Project root used to resolve spec and fix-map paths.',
  },
  outDir: {
    type: 'string',
    required: true,
    description: 'Directory for flow artifacts.',
  },
  runtimeDir: {
    type: 'string',
    required: true,
    description: 'Directory for this channel invocation record.',
  },
  specFile: {
    type: 'string',
    required: true,
    description: 'Canonical spec.json path.',
  },
  fixmapFile: {
    type: 'string',
    required: true,
    description: 'Fix-map destination path after manual confirmation.',
  },
  fixmapCandidates: {
    type: 'string',
    required: true,
    description: 'Coordinate-macro candidates output path.',
  },
  discovered: {
    type: 'string',
    required: true,
    description: 'Screenshot-derived candidates output path.',
  },
  positionsMd: {
    type: 'string',
    description: 'export-spec channel: UE positions Markdown input (empty = channel not selected).',
  },
  specIn: {
    type: 'string',
    description: 'normalize channel: handwritten spec input (empty = channel not selected).',
  },
  validateFile: {
    type: 'string',
    description: 'validate channel: spec input to validate (empty = channel not selected).',
  },
  codeFile: {
    type: 'string',
    description: 'scan-code channel: coordinate-macro C source input (empty = channel not selected).',
  },
  shot: {
    type: 'string',
    description: 'discover channel: screenshot input (empty = channel not selected).',
  },
  top: {
    type: 'integer',
    default: 30,
    description: 'Maximum number of discover candidates; defaults to 30.',
  },
  json: {
    type: 'boolean',
    description: 'Print the structured payload as JSON for ledger collection.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/* jscpd:ignore-start -- Python-compat scalar helpers intentionally mirror the other converted script modules. */
/** Whether a value is a plain JSON object. */
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Whether a value counts as truthy in the Python sense. */
function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false || value === 0 || value === '') return false
  if (Array.isArray(value)) return value.length > 0
  if (isRecord(value)) return Object.keys(value).length > 0
  return true
}

/** Whether a path names an existing regular file. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (_error) {
    // Missing or unreadable paths count as absent, matching Path.is_file.
    return false
  }
}

/** Message text from an unknown thrown value. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Whether a required argument is absent. */
function isMissing(value: unknown): boolean {
  return value === undefined || value === null
}
/* jscpd:ignore-end */

/** Python-style repr of a string. */
function pyStringRepr(value: string): string {
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'"
  let out = quote
  for (const character of value) {
    if (character === '\\') out += '\\\\'
    else if (character === quote) out += `\\${quote}`
    else if (character === '\n') out += '\\n'
    else if (character === '\r') out += '\\r'
    else if (character === '\t') out += '\\t'
    else out += character
  }
  return `${out}${quote}`
}

/** Python-style `str(dict)` for the products table shown in the non-JSON summary. */
function productsDisplay(products: Record<string, string>): string {
  const entries = Object.entries(products)
  if (entries.length === 0) return '（无，仅校验）'
  return `{${entries.map(([key, value]) => `${pyStringRepr(key)}: ${pyStringRepr(value)}`).join(', ')}}`
}

/** Pass through the caller's abort signal without introducing undefined optional fields. */
function childContext(parent: ScriptContext): ScriptContext {
  const child: ScriptContext = { cwd: parent.cwd }
  if (parent.signal !== undefined) child.signal = parent.signal
  return child
}

/** Emit a payload only in JSON mode, matching the original `_emit` helper. */
function emit(payload: JsonRecord, asJson: boolean, lines: string[]): void {
  if (asJson) lines.push(JSON.stringify(payload, null, 2))
}

/** Read and parse a JSON file. */
function loadJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8'))
}

/** Strip surrounding whitespace like Python `str.strip()`. */
function strip(value: string): string {
  return value.trim()
}

/**
 * Run one specgen channel or the loop readiness check.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation for the run.
 * @returns exit code, printed lines, and the emitted payload when available.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const missing: string[] = []
  if (isMissing(args.root)) missing.push('--root')
  if (isMissing(args.outDir)) missing.push('--out-dir')
  if (isMissing(args.runtimeDir)) missing.push('--runtime-dir')
  if (isMissing(args.specFile)) missing.push('--spec-file')
  if (isMissing(args.fixmapFile)) missing.push('--fixmap-file')
  if (isMissing(args.fixmapCandidates)) missing.push('--fixmap-candidates')
  if (isMissing(args.discovered)) missing.push('--discovered')
  if (missing.length > 0) {
    return {
      exitCode: EXIT_BLOCK,
      output: `${USAGE}\nspecgen-multi-channel.py: error: the following arguments are required: ${missing.join(', ')}`,
    }
  }

  const lines: string[] = []
  const asJson = Boolean(args.json)
  try {
    const outDir = resolve(ctx.cwd, args.outDir)
    const runtimeDirAbs = resolve(ctx.cwd, args.runtimeDir)
    mkdirSync(outDir, { recursive: true })
    mkdirSync(runtimeDirAbs, { recursive: true })
    const specFile = args.specFile
    const child = childContext(ctx)

    const selected: Array<[Channel, string]> = []
    if (args.positionsMd) selected.push(['export-spec', args.positionsMd])
    if (args.specIn) selected.push(['normalize', args.specIn])
    if (args.validateFile) selected.push(['validate', args.validateFile])
    if (args.codeFile) selected.push(['scan-code', args.codeFile])
    if (args.shot) selected.push(['discover', args.shot])
    if (selected.length > 1) {
      const chans = selected.map(([name]) => name).join(' / ')
      lines.push(`[spec-prep] 通道互斥：本次同时给出 ${chans}——一次只走一个规格通道`)
      const payload = { ok: false, error: `通道互斥: ${chans}` }
      emit(payload, asJson, lines)
      return { exitCode: EXIT_BLOCK, output: lines.join('\n'), data: payload }
    }

    const channel: Channel = selected[0]?.[0] ?? 'loop'
    const source = selected[0]?.[1] ?? ''
    const products: Record<string, string> = {}
    let counts: Record<string, unknown> = {}
    let out = ''

    if (channel === 'loop') {
      if (!isFile(resolve(ctx.cwd, specFile))) {
        const msg = `spec 未就绪: ${specFile}——先用规格通道生成（export-spec / normalize / discover / 手写 spec 规范化）`
        lines.push(`[spec-prep] ${msg}`)
        const payload = { ok: false, channel: 'loop', error: msg }
        emit(payload, asJson, lines)
        return { exitCode: EXIT_BLOCK, output: lines.join('\n'), data: payload }
      }
      const engine = await runSpec({ validate: specFile }, child)
      const engineOut = engine.output
      if (engine.exitCode !== 0) {
        const errText = engineOut
        lines.push(`[spec-prep] spec schema 校验失败（rc=${engine.exitCode}）:\n${errText}`)
        const payload = { ok: false, channel: 'loop', error: strip(errText) }
        emit(payload, asJson, lines)
        return { exitCode: EXIT_ENGINE, output: lines.join('\n'), data: payload }
      }
      const specRaw = loadJson(resolve(ctx.cwd, specFile))
      if (!isRecord(specRaw)) throw new Error('spec 必须是 JSON 对象')
      const elementsRaw = pyTruthy(specRaw.elements) ? specRaw.elements : []
      const elements = Array.isArray(elementsRaw) ? elementsRaw : []
      const countsLoop = {
        elements: elements.length,
        optional: elements.filter(item => isRecord(item) && pyTruthy(item.optional)).length,
        fixmap_declared: pyTruthy(specRaw.fixmap),
      }
      counts = countsLoop
      emit({
        ok: true,
        channel: 'loop',
        spec: specFile,
        counts: countsLoop,
        engine: strip(engineOut),
      }, asJson, lines)
    } else {
      if (!isFile(resolve(ctx.cwd, source))) {
        const msg = `输入不存在: ${source}（通道 ${channel}）`
        lines.push(`[spec-prep] ${msg}`)
        const payload = { ok: false, channel, error: msg }
        emit(payload, asJson, lines)
        return { exitCode: EXIT_BLOCK, output: lines.join('\n'), data: payload }
      }
      let engine: EngineResult
      if (channel === 'export-spec') {
        const result = await runSpec({ positionsMd: source, out: specFile }, child)
        engine = { rc: result.exitCode, out: result.output, err: '' }
        products.spec = specFile
      } else if (channel === 'normalize') {
        const result = await runSpec({ json: source, out: specFile }, child)
        engine = { rc: result.exitCode, out: result.output, err: '' }
        products.spec = specFile
      } else if (channel === 'validate') {
        const result = await runSpec({ validate: source }, child)
        engine = { rc: result.exitCode, out: result.output, err: '' }
      } else if (channel === 'scan-code') {
        const candidate = args.fixmapCandidates
        const result = await runSpec({ scanCode: source, out: candidate }, child)
        engine = { rc: result.exitCode, out: result.output, err: '' }
        products.fixmap_candidates = candidate
      } else {
        const discovered = args.discovered
        const result = await runDetect({ discover: source, top: args.top ?? 30, out: discovered }, child)
        engine = { rc: result.exitCode, out: result.output, err: '' }
        products.discovered = discovered
      }
      out = engine.out
      if (engine.rc !== 0) {
        const errText = engine.err || engine.out
        lines.push(`[spec-prep] 引擎执行失败（通道 ${channel}, rc=${engine.rc}）:\n${errText}`)
        const payload = { ok: false, channel, rc: engine.rc, error: strip(errText) }
        emit(payload, asJson, lines)
        return { exitCode: EXIT_ENGINE, output: lines.join('\n'), data: payload }
      }
    }

    if ((channel === 'export-spec' || channel === 'normalize') && isFile(resolve(ctx.cwd, specFile))) {
      const specRaw = loadJson(resolve(ctx.cwd, specFile))
      if (!isRecord(specRaw)) throw new Error('spec 必须是 JSON 对象')
      const elementsRaw = pyTruthy(specRaw.elements) ? specRaw.elements : []
      const elements = Array.isArray(elementsRaw) ? elementsRaw : []
      counts = {
        elements: elements.length,
        optional: elements.filter(item => isRecord(item) && pyTruthy(item.optional)).length,
      }
    } else if (channel === 'scan-code' && isFile(resolve(ctx.cwd, args.fixmapCandidates))) {
      const text = readFileSync(resolve(ctx.cwd, args.fixmapCandidates), 'utf8')
      const count = text.split(/\r\n|\r|\n/).filter(line => line.startsWith('# ') && line.includes('=')).length
      counts = { candidate_macro_pairs: count }
    } else if (channel === 'discover' && isFile(resolve(ctx.cwd, args.discovered))) {
      const discoveredRaw = loadJson(resolve(ctx.cwd, args.discovered))
      if (!isRecord(discoveredRaw)) throw new Error('discovered 必须是 JSON 对象')
      const value = pyTruthy(discoveredRaw.discovered) ? discoveredRaw.discovered : []
      const count = Array.isArray(value)
        ? value.length
        : typeof value === 'string'
          ? value.length
          : isRecord(value)
            ? Object.keys(value).length
            : 0
      counts = { candidates: count }
    }

    const reg = {
      stage: 'ui-autotune',
      step: 'spec-prep',
      channel,
      source,
      products,
      counts,
      spec_file: specFile,
      fixmap_file: args.fixmapFile,
    }
    writeFileSync(resolve(ctx.cwd, args.runtimeDir, 'spec-prep.json'),
      `${JSON.stringify(reg, null, 2)}\n`, 'utf8')

    const payload = {
      ok: true,
      channel,
      source,
      products,
      counts,
      engine: strip(out),
    }
    emit(payload, asJson, lines)
    if (!asJson) {
      lines.push(`[spec-prep] 通道 ${channel} 完成；产物: ${productsDisplay(products)}`)
    }
    return { exitCode: EXIT_OK, output: lines.join('\n'), data: payload }
  } catch (error) {
    lines.push(errorMessage(error))
    return { exitCode: 1, output: lines.join('\n') }
  }
}
