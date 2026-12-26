/**
 * Generate, normalize, and validate ui-autotune position specs, and extract
 * coordinate-macro fix-map candidates from C source.
 * @module @deepseek-ai/dsh-yxspec-ui-skills/src/scripts/ui-pos-spec
 */

import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, extname, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../types.ts'

const SCHEMA = 'ui-autotune/spec@1'
const ROW_RE = /^\s*\|(.+)\|\s*$/
const POS_RE = /\((-?\d+(?:\.\d+)?)\s*[,，]\s*(-?\d+(?:\.\d+)?)\)/
const SIZE_RE = /(\d+)\s*[x×X]\s*(\d+)/
const MACRO_RE = /^\s*#define\s+([A-Za-z_][A-Za-z0-9_]*)\s+(-?\d+)/gm
const USAGE = 'usage: ui_pos_spec.py [-h] [--positions-md FILE] [--json FILE] [--scan-code FILE] [--out FILE] [--validate FILE]'

type JsonRecord = Record<string, unknown>

/** Error carrying an argparse-style process exit code. */
class CliError extends Error {
  /** Process exit code; 1 for the original script's `SystemExit` messages. */
  readonly exitCode: number

  constructor(message: string, exitCode = 1) {
    super(message)
    this.name = 'CliError'
    this.exitCode = exitCode
  }
}

/** Model-facing description of the position-spec generator. */
export const description = 'Generate a ui-autotune position spec from UE position notes, '
  + 'normalize or validate a handwritten spec, or extract coordinate-macro fix-map candidates from C source.'

/** Operation parameters mirroring the original `ui_pos_spec.py` CLI flags. */
export const parameters = {
  positionsMd: {
    type: 'string',
    description: 'UE positions Markdown table to convert into a spec.',
  },
  json: {
    type: 'string',
    description: 'Handwritten spec JSON to validate and normalize.',
  },
  scanCode: {
    type: 'string',
    description: 'C source file whose coordinate macros become fix-map candidates.',
  },
  out: {
    type: 'string',
    description: 'Output path; printed to stdout when omitted.',
  },
  validate: {
    type: 'string',
    description: 'Spec JSON to validate without rewriting it.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Whether a value is a plain JSON object. */
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Whether a path names an existing regular file. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (_error) {
    // Missing or unreadable paths count as absent, matching os.path.isfile.
    return false
  }
}

/** Message text from an unknown thrown value. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Round to the nearest integer using Python's round-half-even rule. */
function roundHalfEven(value: number): number {
  const floor = Math.floor(value)
  const fraction = value - floor
  if (fraction < 0.5) return floor
  if (fraction > 0.5) return floor + 1
  return floor % 2 === 0 ? floor : floor + 1
}

/** Fill a key only when the record does not already own it. */
function setDefault(record: JsonRecord, key: string, value: unknown): void {
  if (!Object.hasOwn(record, key)) record[key] = value
}

/** Return an existing nested object, creating it when absent. */
function ensureRecord(record: JsonRecord, key: string): JsonRecord {
  if (!Object.hasOwn(record, key)) {
    const created: JsonRecord = {}
    record[key] = created
    return created
  }
  const existing = record[key]
  if (!isRecord(existing)) throw new Error(`${key} 必须是对象`)
  return existing
}

/** ASCII slug used for generated element ids; null when unusable. */
function slug(value: string): string | null {
  const out = value.replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '').toLowerCase()
  if (out.length === 0) return null
  if (out.length < 2 || /^\d+$/.test(out)) return null
  return out
}

/** Parse UE positions Markdown rows into spec elements and screen dimensions. */
function parsePositionsMd(
  displayPath: string,
  cwd: string,
  lines: string[],
): { elements: JsonRecord[]; w: number | null; h: number | null } {
  const absPath = resolve(cwd, displayPath)
  if (!isFile(absPath)) throw new CliError(`positions-md 不存在: ${displayPath}`)
  const source = readFileSync(absPath, 'utf8').replace(/\r\n?/g, '\n')
  const sourceLines = source.split('\n')

  let w: number | null = null
  let h: number | null = null
  for (const line of sourceLines.slice(0, 20)) {
    const match = SIZE_RE.exec(line)
    if (match) {
      w = Number.parseInt(match[1] ?? '0', 10)
      h = Number.parseInt(match[2] ?? '0', 10)
      break
    }
  }

  const elements: JsonRecord[] = []
  for (let index = 0; index < sourceLines.length; index += 1) {
    const line = sourceLines[index] ?? ''
    if (!ROW_RE.test(line)) continue
    const cells = line.trim().replace(/^\|+|\|+$/g, '').split('|').map(cell => cell.trim())
    if (cells.length < 4 || (cells[0] ?? '').startsWith('子控件') || (cells[0] ?? '').startsWith('---')) continue
    const name = cells[0] ?? ''
    const resid = cells[1] ?? ''
    const posMatch = POS_RE.exec(cells[2] ?? '')
    const sizeMatch = SIZE_RE.exec(cells[3] ?? '')
    const lineNo = index + 1
    if (!posMatch) {
      lines.push(`  [skip] L${lineNo}: 无坐标 ${line.trim()}`)
      continue
    }
    const ex = roundHalfEven(Number.parseFloat(posMatch[1] ?? '0'))
    const ey = roundHalfEven(Number.parseFloat(posMatch[2] ?? '0'))
    const ew = sizeMatch ? Number.parseInt(sizeMatch[1] ?? '0', 10) : 60
    const eh = sizeMatch ? Number.parseInt(sizeMatch[2] ?? '0', 10) : 30
    const kind = /\.(png|jpe?g)/i.test(name + resid) ? 'image' : 'text'
    const elemid = slug(name) ?? slug(resid) ?? `el${lineNo}`
    elements.push({
      id: elemid,
      label: name,
      kind,
      expected: { x: ex, y: ey, w: ew, h: eh },
      detect: { method: 'bright_region', window: 40, thresh: 150 },
      optional: false,
    })
  }
  return { elements, w, h }
}

/** Validate a raw spec object and fill in defaults in place. */
function normalizeSpec(raw: unknown): JsonRecord {
  if (!isRecord(raw) || !Object.hasOwn(raw, 'elements') || !Array.isArray(raw.elements)) {
    throw new CliError('spec 必须是含 elements 数组的 JSON 对象')
  }
  if (!Object.hasOwn(raw, 'geometry')) raw.geometry = { w: 1024, h: 600 }
  for (const item of raw.elements) {
    if (!isRecord(item)) throw new Error('elements 的每个元素必须是对象')
    const exp = ensureRecord(item, 'expected')
    setDefault(exp, 'w', 40)
    setDefault(exp, 'h', 30)
    const det = ensureRecord(item, 'detect')
    setDefault(det, 'method', 'bright_region')
    setDefault(det, 'window', 40)
    if (det.method === 'bright_region') {
      setDefault(det, 'thresh', 150)
    } else if (det.method === 'color_mask') {
      setDefault(det, 'rgb', [255, 255, 255])
      setDefault(det, 'tol', 40)
    }
    setDefault(item, 'optional', false)
    if (!Object.hasOwn(item, 'id')) throw new Error("'id'")
    const id = item.id
    setDefault(item, 'label', id)
    setDefault(item, 'kind', 'text')
    setDefault(item, 'anchor', 'top-left')
  }
  raw.schema = SCHEMA
  return raw
}

/** Extract `#define` integer macros and format fix-map candidate comments. */
function scanCodeMacros(displayPath: string, cwd: string): string {
  const src = readFileSync(resolve(cwd, displayPath), 'utf8')
  const regex = new RegExp(MACRO_RE.source, MACRO_RE.flags)
  const found: Array<{ name: string; value: number; lineNo: number }> = []
  let match: RegExpExecArray | null
  while ((match = regex.exec(src)) !== null) {
    const name = match[1] ?? ''
    const value = Number.parseInt(match[2] ?? '0', 10)
    const lineNo = src.slice(0, match.index).split('\n').length
    found.push({ name, value, lineNo })
  }
  interface MacroPair {
    x?: { name: string; value: number; lineNo: number }
    y?: { name: string; value: number; lineNo: number }
  }
  const pairs = new Map<string, MacroPair>()
  for (const macro of found) {
    const axis = macro.name.endsWith('_X') ? 'x' : macro.name.endsWith('_Y') ? 'y' : null
    if (axis === null) continue
    const prefix = macro.name.slice(0, -2)
    const pair = pairs.get(prefix) ?? {}
    pair[axis] = macro
    pairs.set(prefix, pair)
  }
  const lines = ['# ui-autotune fix-map 候选（--scan-code 提取，供确认后整理进 fixmap.yaml）', '']
  for (const prefix of [...pairs.keys()].sort()) {
    const pair = pairs.get(prefix)
    if (!pair) continue
    if (pair.x && pair.y) {
      lines.push(`# ${prefix}: ${pair.x.name}=${pair.x.value} (L${pair.x.lineNo}) / `
        + `${pair.y.name}=${pair.y.value} (L${pair.y.lineNo})`)
    } else {
      if (pair.x) lines.push(`# ${prefix}_X: ${pair.x.name}=${pair.x.value} (L${pair.x.lineNo})`)
      if (pair.y) lines.push(`# ${prefix}_Y: ${pair.y.name}=${pair.y.value} (L${pair.y.lineNo})`)
    }
  }
  return `${lines.join('\n')}\n`
}

/**
 * Run one position-spec subcommand.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation for the run.
 * @returns exit code, printed lines, and the normalized spec when built.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const lines: string[] = []
  try {
    if (args.validate) {
      const raw: unknown = JSON.parse(readFileSync(resolve(ctx.cwd, args.validate), 'utf8'))
      const spec = normalizeSpec(raw)
      const elements = Array.isArray(spec.elements) ? spec.elements : []
      lines.push(`OK: ${args.validate} 合法 (schema=${SCHEMA}, elements=${elements.length})`)
      return { exitCode: 0, output: lines.join('\n'), data: { ok: true, schema: SCHEMA, elements: elements.length } }
    }

    if (args.scanCode) {
      const text = scanCodeMacros(args.scanCode, ctx.cwd)
      if (args.out) {
        writeFileSync(resolve(ctx.cwd, args.out), text, 'utf8')
        const newlineCount = (text.match(/\n/g) ?? []).length
        lines.push(`fix-map 候选已写 ${args.out}（${newlineCount} 行）`)
        return { exitCode: 0, output: lines.join('\n'), data: { text } }
      }
      return { exitCode: 0, output: text.endsWith('\n') ? text.slice(0, -1) : text, data: { text } }
    }

    let spec: JsonRecord
    if (args.positionsMd) {
      const { elements, w, h } = parsePositionsMd(args.positionsMd, ctx.cwd, lines)
      const screen = basename(args.positionsMd, extname(args.positionsMd))
      spec = normalizeSpec({
        schema: SCHEMA,
        project: '',
        screen,
        geometry: { w: w || 1024, h: h || 600 },
        render: { adapter_key: screen },
        elements,
      })
    } else if (args.json) {
      const raw: unknown = JSON.parse(readFileSync(resolve(ctx.cwd, args.json), 'utf8'))
      spec = normalizeSpec(raw)
    } else {
      throw new CliError(`${USAGE}\nui_pos_spec.py: error: 需提供 --positions-md 或 --json 或 --scan-code 或 --validate`, 2)
    }

    const outText = JSON.stringify(spec, null, 2)
    const elementCount = Array.isArray(spec.elements) ? spec.elements.length : 0
    if (args.out) {
      writeFileSync(resolve(ctx.cwd, args.out), `${outText}\n`, 'utf8')
      lines.push(`spec 已写 ${args.out}（elements=${elementCount}）`)
    } else {
      lines.push(outText)
    }
    return { exitCode: 0, output: lines.join('\n'), data: spec }
  } catch (error) {
    if (error instanceof CliError) return { exitCode: error.exitCode, output: error.message }
    lines.push(errorMessage(error))
    return { exitCode: 1, output: lines.join('\n') }
  }
}
