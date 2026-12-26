/**
 * Generate coordinate fix patches from deviations and a fix-map, applying them
 * only when the gated `apply` flag is set.
 * @module @deepseek-ai/dsh-yxspec-ui-skills/src/scripts/ui-pos-fix
 */

import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, normalize, relative, resolve } from 'node:path'
import { parse as parseYaml } from 'yaml'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../types.ts'

const USAGE = 'usage: ui_pos_fix.py [-h] --spec FILE --deviations FILE --fixmap FILE [--root ROOT] [--apply] [--out FILE]'

type JsonRecord = Record<string, unknown>

/** One generated line edit. */
interface FixEdit {
  file: string
  element: unknown
  old: string
  new: string
  dx: number
  dy: number
}

/** Result of one edit builder: a line pair, or an error message. */
interface EditOutcome {
  edit: { oldLine: string; newLine: string } | null
  error: string | null
}

/** Model-facing description of the fix patch generator. */
export const description = 'Generate coordinate edit patches for SHIFTED elements from deviations '
  + 'and a fix-map YAML, and apply them only when --apply is enabled.'

/** Operation parameters mirroring the original `ui_pos_fix.py` CLI flags. */
export const parameters = {
  spec: {
    type: 'string',
    required: true,
    description: 'Position spec JSON.',
  },
  deviations: {
    type: 'string',
    required: true,
    description: 'Deviations JSON from ui-pos-diff.',
  },
  fixmap: {
    type: 'string',
    required: true,
    description: 'Fix-map YAML mapping element ids to macro or align edits.',
  },
  root: {
    type: 'string',
    default: '.',
    description: 'Project root used to resolve fix-map file paths; defaults to the workspace root.',
  },
  apply: {
    type: 'boolean',
    description: 'When true, edit the source files in place; defaults to dry-run.',
  },
  out: {
    type: 'string',
    description: 'Patch Markdown output path; printed to stdout when omitted.',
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
    // Missing or unreadable paths count as absent, matching os.path.isfile.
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

/** Round to the nearest integer using Python's round-half-even rule. */
function roundHalfEven(value: number): number {
  const floor = Math.floor(value)
  const fraction = value - floor
  if (fraction < 0.5) return floor
  if (fraction > 0.5) return floor + 1
  return floor % 2 === 0 ? floor : floor + 1
}

/** Python-style `int(round(value or 0))` for deviation deltas. */
function deltaInt(value: unknown): number {
  const numeric = typeof value === 'number' ? value : pyTruthy(value) ? Number(value) : 0
  return roundHalfEven(Number.isFinite(numeric) ? numeric : 0)
}

/** Stringify an element id for messages. */
function idText(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (Array.isArray(value) || isRecord(value)) return JSON.stringify(value)
  return ''
}

/** Format a number with an explicit sign and zero decimals like `f"{value:+.0f}"`. */
function formatSigned0(value: number): string {
  const rounded = roundHalfEven(Math.abs(value))
  return `${value < 0 || Object.is(value, -0) ? '-' : '+'}${rounded}`
}

/** Escape a literal string for use inside a RegExp source. */
function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Parse an integer capture the way Python's `int(text)` does. */
function parseIntStrict(value: string): number {
  const trimmed = value.trim()
  if (!/^[+-]?\d+$/.test(trimmed)) throw new Error(`invalid literal for int() with base 10: '${value}'`)
  return Number.parseInt(trimmed, 10)
}

/** Build the `#define` line replacement for one coordinate macro. */
function buildMacroEdits(src: string, macroName: string, delta: number): EditOutcome {
  const regex = new RegExp(`^#define\\s+${escapeRegex(macroName)}\\s+(-?\\d+)\\b.*$`, 'm')
  const match = regex.exec(src)
  if (!match) return { edit: null, error: `macro ${macroName} 未找到或非数字` }
  const oldVal = Number.parseInt(match[1] ?? '0', 10)
  const newVal = oldVal - delta
  if (newVal === oldVal) return { edit: null, error: null }
  const oldLine = match[0].replace(/\s+$/, '')
  const newLine = oldLine.replace(/-?\d+\b/, () => String(newVal))
  return { edit: { oldLine, newLine }, error: null }
}

/** Build the align-offset line replacement for one pattern match. */
function buildAlignEdits(src: string, pattern: string, dx: number, dy: number): EditOutcome {
  const regex = new RegExp(pattern, 'g')
  const hits = [...src.matchAll(regex)]
  if (hits.length === 0) return { edit: null, error: `align pattern 未匹配: ${pattern}` }
  if (hits.length > 1) return { edit: null, error: `align pattern 匹配 ${hits.length} 处（需唯一）` }
  const match = hits[0]
  if (!match) return { edit: null, error: `align pattern 未匹配: ${pattern}` }
  const xOff = parseIntStrict(match[1] ?? '')
  const yOff = parseIntStrict(match[2] ?? '')
  const nx = xOff - dx
  const ny = yOff - dy
  if (nx === xOff && ny === yOff) return { edit: null, error: null }
  const oldLine = match[0]
  const newLine = oldLine.replace(/(-?\d+)\s*,\s*(-?\d+)/, () => `${nx}, ${ny}`)
  return { edit: { oldLine, newLine }, error: null }
}

/** Load the fix-map element table, warning when the file is absent. */
function loadFixmap(displayPath: string, cwd: string, lines: string[]): Map<string, unknown> {
  const absPath = resolve(cwd, displayPath)
  if (!isFile(absPath)) {
    lines.push(`[fix] fix-map 不存在: ${displayPath}（跳过全部修复）`)
    return new Map()
  }
  const parsed: unknown = parseYaml(readFileSync(absPath, 'utf8'))
  const data: unknown = pyTruthy(parsed) ? parsed : {}
  if (!isRecord(data)) throw new Error('fix-map 必须是 YAML 映射')
  const elements: unknown = pyTruthy(data.elements) ? data.elements : {}
  if (!isRecord(elements)) throw new Error('fix-map elements 必须是映射')
  const map = new Map<string, unknown>()
  for (const [key, value] of Object.entries(elements)) map.set(key, value)
  return map
}

/**
 * Run the fix patch generator.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation for the run.
 * @returns exit code, printed lines, and generated edits.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const lines: string[] = []
  /* jscpd:ignore-start -- Shared CLI required-argument guard mirrors the other converted script modules. */
  const missing: string[] = []
  if (isMissing(args.spec)) missing.push('--spec')
  if (isMissing(args.deviations)) missing.push('--deviations')
  if (isMissing(args.fixmap)) missing.push('--fixmap')
  /* jscpd:ignore-end */
  if (missing.length > 0) {
    return {
      exitCode: 2,
      output: `${USAGE}\nui_pos_fix.py: error: the following arguments are required: ${missing.join(', ')}`,
    }
  }
  try {
    JSON.parse(readFileSync(resolve(ctx.cwd, args.spec), 'utf8'))
    const devParsed: unknown = JSON.parse(readFileSync(resolve(ctx.cwd, args.deviations), 'utf8'))
    if (!isRecord(devParsed) || !Array.isArray(devParsed.deviations)) {
      throw new Error('deviations 必须是含 deviations 数组的 JSON 对象')
    }
    const fixmap = loadFixmap(args.fixmap, ctx.cwd, lines)
    const rootArg = args.root ?? '.'
    const rootAbs = resolve(ctx.cwd, rootArg)

    const edits: FixEdit[] = []
    const skipped: string[] = []
    for (const rawDeviation of devParsed.deviations) {
      if (!isRecord(rawDeviation)) throw new Error('deviations 的每个元素必须是对象')
      const d = rawDeviation
      if (d.verdict !== 'SHIFTED') continue
      if (!Object.hasOwn(d, 'id')) throw new Error("'id'")
      const eid = d.id
      const eidKey = idText(eid)
      const fxRaw = fixmap.get(eidKey)
      if (!pyTruthy(fxRaw)) {
        skipped.push(`${eidKey}: fix-map 无该元素（跳过）`)
        continue
      }
      if (!isRecord(fxRaw)) throw new Error(`fix-map 元素 ${eidKey} 必须是映射`)
      const fx = fxRaw
      if (typeof fx.file !== 'string') throw new Error("'file'")
      const fpath = fx.file
      const joined = isAbsolute(fpath) ? fpath : join(rootArg, fpath)
      const displayPath = normalize(joined)
      const absPath = resolve(ctx.cwd, displayPath)
      if (!isFile(absPath)) {
        skipped.push(`${eidKey}: 文件不存在 ${displayPath}`)
        continue
      }
      const src = readFileSync(absPath, 'utf8')
      const dx = deltaInt(d.dx)
      const dy = deltaInt(d.dy)

      if (Object.hasOwn(fx, 'macro')) {
        const macroRaw = fx.macro
        let names: unknown[] = []
        if (Array.isArray(macroRaw)) names = macroRaw
        else if (typeof macroRaw === 'string') names = Array.from(macroRaw)
        const deltas = [dx, dy]
        for (let axis = 0; axis < deltas.length && axis < names.length; axis += 1) {
          const nameRaw = names[axis]
          const delta = deltas[axis] ?? 0
          if (delta === 0) continue
          if (typeof nameRaw !== 'string') throw new Error('macro 名必须是字符串')
          const { edit, error } = buildMacroEdits(src, nameRaw, delta)
          if (edit === null) {
            if (error) skipped.push(`${eidKey}: ${error}`)
            continue
          }
          edits.push({
            file: displayPath,
            element: eid,
            old: edit.oldLine,
            new: edit.newLine,
            dx,
            dy,
          })
        }
      } else if (fx.mode === 'align') {
        if (typeof fx.pattern !== 'string') throw new Error("'pattern'")
        const { edit, error } = buildAlignEdits(src, fx.pattern, dx, dy)
        if (edit === null) {
          if (error) skipped.push(`${eidKey}: ${error}`)
          continue
        }
        edits.push({
          file: displayPath,
          element: eid,
          old: edit.oldLine,
          new: edit.newLine,
          dx,
          dy,
        })
      } else {
        skipped.push(`${eidKey}: fix-map 需含 macro 或 mode:align`)
      }
    }

    const patchLines = ['# ui-autotune 修复补丁（--apply 才生效）', '']
    if (edits.length > 0) {
      for (const edit of edits) {
        const rel = relative(rootAbs, resolve(ctx.cwd, edit.file))
        patchLines.push(`## ${idText(edit.element)} (${rel})  dx=${formatSigned0(edit.dx)} dy=${formatSigned0(edit.dy)}`)
        patchLines.push(`- 旧: \`${edit.old}\``)
        patchLines.push(`- 新: \`${edit.new}\``)
        patchLines.push('')
      }
    } else {
      patchLines.push('（无 SHIFTED 且 fix-map 有对应项的编辑）')
    }
    if (skipped.length > 0) {
      patchLines.push('## 跳过')
      for (const item of skipped) patchLines.push(`- ${item}`)
    }
    patchLines.push('')
    const patch = patchLines.join('\n')

    if (args.apply && edits.length > 0) {
      const byFile = new Map<string, FixEdit[]>()
      for (const edit of edits) {
        const list = byFile.get(edit.file)
        if (list) list.push(edit)
        else byFile.set(edit.file, [edit])
      }
      for (const [file, list] of byFile) {
        const absPath = resolve(ctx.cwd, file)
        let src = readFileSync(absPath, 'utf8')
        for (const edit of list) {
          if (!src.includes(edit.old)) {
            lines.push(`[fix] 警告: 未找到旧行（可能已被改） ${idText(edit.element)}`)
            continue
          }
          src = src.replace(edit.old, () => edit.new)
        }
        writeFileSync(absPath, src, 'utf8')
        lines.push(`[fix] applied ${list.length} 处 → ${relative(rootAbs, absPath)}`)
      }
    } else if (edits.length > 0) {
      lines.push(`[fix] dry-run：${edits.length} 处编辑待应用（加 --apply 生效）`)
    }

    if (args.out) {
      writeFileSync(resolve(ctx.cwd, args.out), patch, 'utf8')
      lines.push(`补丁已写 ${args.out}`)
    } else {
      lines.push(patch)
    }
    lines.push(`RESULT edits=${edits.length} skipped=${skipped.length}`)
    return { exitCode: 0, output: lines.join('\n'), data: { edits, skipped } }
  } catch (error) {
    lines.push(errorMessage(error))
    return { exitCode: 1, output: lines.join('\n') }
  }
}
