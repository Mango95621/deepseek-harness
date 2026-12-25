/**
 * Recheck extracted screens for out-of-bounds, missing, and incomplete elements.
 * @module @deepseek-ai/dsh-yxspec-uiue-parse/src/scripts/mg-recheck
 */

import { existsSync, readdirSync, readFileSync, statSync, type Dirent } from 'node:fs'
import path from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { loadWaived, loadWaivedOffscreen, safeIdOf, screenGaps, waiverKey } from './mg-checkcomplete.ts'
import type { ScriptContext, ScriptResult } from './types.ts'

const PROGRAM = 'mg_recheck.py'
const USAGE = `usage: ${PROGRAM} [-h] --src SRC [--mcp MCP] [--real-base REAL_BASE] [--waiver WAIVER]`

type JsonObject = Record<string, unknown>

interface Box {
  x: number
  y: number
  w: number
  h: number
}

/** Model-facing description. */
export const description = 'Recheck extracted screens for out-of-bounds, missing, and incomplete elements after extraction.'

/** Parameters mirroring the original CLI flags. */
export const parameters = {
  src: { type: 'string', required: true, description: 'Path to the screens directory to recheck.' },
  mcp: { type: 'string', description: 'Path to the mg-pull directory for cross-checking the MCP element tree.' },
  realBase: { type: 'string', description: 'Path to the reference real-render root.' },
  waiver: { type: 'string', description: 'Path to export-waiver.json listing approved export failures/timeouts and intentional offscreen elements.' },
} as const satisfies ParameterSchemaSpec

/** Validated arguments of the recheck operation. */
export type Args = InferArgs<typeof parameters>

function isRecord(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asObject(value: unknown): JsonObject {
  return isRecord(value) ? value : {}
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function pyStr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  return String(value)
}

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
  return out + quote
}

function orNumber(value: unknown, fallback: number): number {
  if (value === undefined || value === null || value === '' || value === false || value === 0) return fallback
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

function isDir(target: string): boolean {
  try {
    return statSync(target).isDirectory()
  } catch (error) {
    // Missing paths are not directories.
    void error
    return false
  }
}

function walkTree(dir: string, visit: (current: string, files: string[]) => void): void {
  let entries: Dirent[]
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch (error) {
    // os.walk skips unreadable directories; they contribute no entries.
    void error
    return
  }
  visit(dir, entries.filter(entry => entry.isFile()).map(entry => entry.name))
  for (const entry of entries) {
    if (entry.isDirectory()) walkTree(path.join(dir, entry.name), visit)
  }
}

function overlaps(left: Box, right: Box): boolean {
  return !(left.x + left.w <= right.x || right.x + right.w <= left.x || left.y + left.h <= right.y || right.y + right.h <= left.y)
}

function recheckScreen(
  screenDir: string,
  frameDir: string | undefined,
  waived: ReadonlySet<string> = new Set(),
  waivedOff: ReadonlySet<string> = new Set(),
): { problems: string[]; count: number } {
  const problems: string[] = []
  const elementsPath = path.join(screenDir, 'elements.json')
  if (!existsSync(elementsPath)) {
    return { problems: ['缺 elements.json'], count: -1 }
  }
  const top = asObject(JSON.parse(readFileSync(elementsPath, 'utf8')))
  const elements = asArray(top.elements).map(asObject)
  const count = elements.length
  if (count === 0 && orNumber(top.qtCount, 0) > 0) {
    problems.push('空屏：树内有元素但导出 0 元素')
  }

  const safe = safeIdOf(screenDir)
  const outOfBounds = elements.filter((element) => {
    const x = Number(element.x)
    const y = Number(element.y)
    if (!(x < -1 || y < -1 || x >= 1024 || y >= 600)) return false
    // Intentional offscreen content is allowed only when exported with offscreen=true and waived.
    return !(element.offscreen && waivedOff.has(waiverKey(safe, element.name)))
  })
  if (outOfBounds.length > 0) {
    const tuples = outOfBounds.slice(0, 4).map((element) => {
      const namePart = pyStr(element.name).slice(0, 10)
      return `(${pyStringRepr(namePart)}, ${pyStr(element.x)}, ${pyStr(element.y)})`
    })
    problems.push(`屏外多余 ${outOfBounds.length}: [${tuples.join(', ')}]`)
  }

  const { gaps } = screenGaps(screenDir, waived)
  problems.push(...gaps)

  let mcpUncovered = 0
  if (frameDir) {
    const sectionsPath = path.join(frameDir, 'sections.json')
    if (existsSync(sectionsPath)) {
      const parsed = asObject(JSON.parse(readFileSync(sectionsPath, 'utf8')))
      const sections = asArray(parsed.sections).map(asObject)
      const mine: Box[] = elements.map(element => ({
        x: Number(element.x),
        y: Number(element.y),
        w: Number(element.w),
        h: Number(element.h),
      }))
      for (const section of sections) {
        const box: Box = {
          x: orNumber(section.x, 0),
          y: orNumber(section.y, 0),
          w: orNumber(section.width, 1),
          h: orNumber(section.height, 1),
        }
        if (box.x < -1 || box.y < -1 || box.x >= 1024 || box.y >= 600) continue
        if (box.w > 1030 && box.h > 610) continue
        if (!mine.some(element => overlaps(box, element))) {
          mcpUncovered += 1
        }
      }
      if (mcpUncovered > 0) {
        problems.push(`MCP section 无元素覆盖 ${mcpUncovered}`)
      }
    }
  }

  const imageDir = path.join(screenDir, '图片')
  const markdownCandidates = readdirSync(screenDir).filter(name => name.endsWith('.md') && !name.includes('图标'))
  const markdownName = markdownCandidates[0]
  if (markdownName !== undefined) {
    const markdown = readFileSync(path.join(screenDir, markdownName), 'utf8')
    const references = [...markdown.matchAll(/图片\/([^\s`|]+\.png)/g)].map(match => match[1] ?? '')
    const missing = references.filter(reference => !existsSync(path.join(imageDir, reference)))
    if (missing.length > 0) {
      problems.push(`引用缺失 ${missing.length}`)
    }
  }

  return { problems, count }
}

/**
 * Run the operation.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, log lines, optional structured data.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  if (typeof args.src !== 'string') {
    return {
      exitCode: 2,
      output: `${USAGE}\n${PROGRAM}: error: the following arguments are required: --src`,
    }
  }

  const lines: string[] = []
  try {
    const srcPath = path.resolve(ctx.cwd, args.src)
    const waiverPath = args.waiver === undefined ? undefined : path.resolve(ctx.cwd, args.waiver)
    const waived = loadWaived(waiverPath)
    const waivedOff = loadWaivedOffscreen(waiverPath)
    const framesBySafe = new Map<string, string>()
    if (args.mcp) {
      const framesRoot = path.join(path.resolve(ctx.cwd, args.mcp), 'frames')
      if (isDir(framesRoot)) {
        for (const name of readdirSync(framesRoot)) {
          framesBySafe.set(name, path.join(framesRoot, name))
        }
      }
    }

    let bad = 0
    let total = 0
    lines.push('=== uiue 元素复检报告 ===')
    walkTree(srcPath, (dir, files) => {
      if (!files.includes('elements.json')) return
      const screen = recheckScreen(dir, framesBySafe.get(path.basename(dir)), waived, waivedOff)
      total += Math.max(screen.count, 0)
      if (screen.problems.length > 0) {
        bad += 1
        lines.push(`  [x] ${path.basename(dir)}: ${screen.problems.join('; ')}`)
      }
    })
    lines.push(`复检 ${args.src}: 全量元素 ${total}`)
    if (bad > 0) {
      lines.push(`[mg_recheck] 异常 ${bad} 屏（缺失/冗余/屏外多余）→ 阻塞交付`)
      return { exitCode: 1, output: lines.join('\n'), data: { total, screens_with_problems: bad } }
    }
    lines.push('[mg_recheck] 复检通过：无缺失/冗余/屏外多余')
    return { exitCode: 0, output: lines.join('\n'), data: { total, screens_with_problems: 0 } }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { exitCode: 1, output: [...lines, message].join('\n') }
  }
}
