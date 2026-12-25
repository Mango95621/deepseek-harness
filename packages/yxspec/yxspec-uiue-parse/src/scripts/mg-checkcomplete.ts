/**
 * Validate element completeness for every screen.
 * @module @deepseek-ai/dsh-yxspec-uiue-parse/src/scripts/mg-checkcomplete
 */

import { existsSync, readdirSync, readFileSync, statSync, type Dirent } from 'node:fs'
import path from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from './types.ts'

const PROGRAM = 'mg_checkcomplete.py'
const USAGE = `usage: ${PROGRAM} [-h] --src SRC [--mcp MCP] [--waiver WAIVER]`

type JsonObject = Record<string, unknown>

interface Box {
  x: number
  y: number
  w: number
  h: number
}

/** Model-facing description. */
export const description = 'Validate element completeness for every screen against its images, screen document references, and the optional MCP element tree.'

/** Parameters mirroring the original CLI flags. */
export const parameters = {
  src: { type: 'string', required: true, description: 'Path to the screens directory to validate.' },
  mcp: { type: 'string', description: 'Path to the mg-pull directory for cross-checking the MCP element tree.' },
  waiver: { type: 'string', description: 'Path to export-waiver.json listing approved export failure/timeout elements.' },
} as const satisfies ParameterSchemaSpec

/** Validated arguments of the check-complete operation. */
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

function pyRepr(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(pyRepr).join(', ')}]`
  if (typeof value === 'string') return pyStringRepr(value)
  return pyStr(value)
}

function orNumber(value: unknown, fallback: number): number {
  if (value === undefined || value === null || value === '' || value === false || value === 0) return fallback
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

function isFile(target: string): boolean {
  try {
    return statSync(target).isFile()
  } catch (error) {
    // Missing paths are not files.
    void error
    return false
  }
}

/**
 * Extract the screen id from a screen directory path, matching Python basename.
 * @param screenDir - screen directory path.
 * @returns trailing path segment without separators.
 */
export function safeIdOf(screenDir: string): string {
  const trimmed = screenDir.replace(/[\\/]+$/, '')
  const slash = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed
}

/**
 * Build the lookup key for a `(screenId, element)` waiver pair.
 * @param screenId - screen id or safe id.
 * @param element - element name or hero file name.
 * @returns stable key shared by waiver loading and lookups.
 */
export function waiverKey(screenId: unknown, element: unknown): string {
  return JSON.stringify([screenId ?? null, element ?? null])
}

/**
 * Load the approved waiver list into `(screenId, element)` keys.
 * @param waiverPath - path to export-waiver.json, or undefined.
 * @returns keys for every listed item; empty when the file is absent or unreadable.
 */
export function loadWaived(waiverPath: string | undefined): Set<string> {
  if (!waiverPath || !existsSync(waiverPath)) return new Set()
  try {
    const parsed = JSON.parse(readFileSync(waiverPath, 'utf8'))
    const items = asArray(asObject(parsed).items).map(asObject)
    return new Set(items.map(item => waiverKey(item.screenId, item.element)))
  } catch (error) {
    // A malformed waiver file is treated as no waivers, matching the Python ValueError guard.
    void error
    return new Set()
  }
}

/**
 * Load offscreen-kind waivers that carry a reason.
 * @param waiverPath - path to export-waiver.json, or undefined.
 * @returns keys for every offscreen waiver with a reason.
 */
export function loadWaivedOffscreen(waiverPath: string | undefined): Set<string> {
  if (!waiverPath || !existsSync(waiverPath)) return new Set()
  try {
    const parsed = JSON.parse(readFileSync(waiverPath, 'utf8'))
    const items = asArray(asObject(parsed).items).map(asObject)
    return new Set(
      items
        .filter(item => item.kind === 'offscreen' && Boolean(item.reason))
        .map(item => waiverKey(item.screenId, item.element)),
    )
  } catch (error) {
    // A malformed waiver file is treated as no waivers, matching the Python ValueError guard.
    void error
    return new Set()
  }
}

/**
 * Reconcile element counts against the export identity.
 * @param screenDir - screen directory containing elements.json.
 * @param waived - keys of approved export failures/timeouts and missing hero images.
 * @returns element count, PNG count, and gap descriptions.
 */
export function screenGaps(screenDir: string, waived: ReadonlySet<string> = new Set()): { n: number; pngs: number; gaps: string[] } {
  const data = asObject(JSON.parse(readFileSync(path.join(screenDir, 'elements.json'), 'utf8')))
  const elements = asArray(data.elements).map(asObject)
  const n = elements.length
  const imageDir = path.join(screenDir, '图片')
  const pngs = isDir(imageDir) ? readdirSync(imageDir).filter(name => name.endsWith('.png')).length : 0
  const nText = elements.filter(element => element.type === 'TEXT').length
  const invisible = asArray(data.invisible)
  const failed = asArray(data.exportFailed)
  const timedOut = asArray(data.exportTimeout)
  const safe = safeIdOf(screenDir)
  const unwaived = [...failed, ...timedOut]
    .map(asObject)
    .filter(element => !waived.has(waiverKey(safe, element.name)))
    .map(element => element.name)
  const gaps: string[] = []
  const expected = n - nText - invisible.length - failed.length - timedOut.length
  if (pngs !== expected) {
    gaps.push(`切片账不平：元素 ${n} − TEXT ${nText} − 隐藏 ${invisible.length} − 失败 ${failed.length} − 超时 ${timedOut.length} = ${expected} ≠ 图片 ${pngs}`)
  }
  if (unwaived.length > 0) {
    gaps.push(`导出失败/超时且无豁免登记 ${unwaived.length}: ${pyRepr(unwaived.slice(0, 4))}`)
  }
  if (!isFile(path.join(screenDir, '效果图.png')) && !waived.has(waiverKey(safe, '效果图.png'))) {
    const why = data.heroFailed
    gaps.push(`缺 效果图.png${why ? `（导出报错：${pyStr(why).slice(0, 50)}）` : ''}，无豁免登记`)
  }
  return { n, pngs, gaps }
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

function nonEmptyArray(value: unknown): value is unknown[] {
  return Array.isArray(value) && value.length > 0
}

function mcpSections(frameDir: string): JsonObject[] {
  const sectionsPath = path.join(frameDir, 'sections.json')
  if (!existsSync(sectionsPath)) return []
  const parsed = asObject(JSON.parse(readFileSync(sectionsPath, 'utf8')))
  const chosen = nonEmptyArray(parsed.sections) ? parsed.sections : asObject(parsed.result).sections
  return nonEmptyArray(chosen) ? chosen.map(asObject) : []
}

function checkScreen(screenDir: string, waived: ReadonlySet<string> = new Set()): { problems: string[]; count: number } {
  const problems: string[] = []
  const elementsPath = path.join(screenDir, 'elements.json')
  if (!existsSync(elementsPath)) {
    return { problems: ['缺 elements.json'], count: -1 }
  }
  const top = asObject(JSON.parse(readFileSync(elementsPath, 'utf8')))
  const elements = asArray(top.elements)
  // Component slice frames with no qt_ nodes legitimately export 0 elements.
  if (elements.length === 0 && orNumber(top.qtCount, 0) > 0) {
    problems.push('空屏：树内有元素但导出 0 元素')
  }
  const { n, gaps } = screenGaps(screenDir, waived)
  problems.push(...gaps)

  const imageDir = path.join(screenDir, '图片')
  const markdownCandidates = readdirSync(screenDir).filter(name => name.endsWith('.md') && !name.includes('图标'))
  const markdownName = markdownCandidates[0]
  if (markdownName !== undefined) {
    const markdown = readFileSync(path.join(screenDir, markdownName), 'utf8')
    const references = [...markdown.matchAll(/图片\/([^\s`|]+\.png)/g)].map(match => match[1] ?? '')
    const missing = references.filter(reference => !existsSync(path.join(imageDir, reference)))
    if (missing.length > 0) {
      problems.push(`屏文档引用缺失 ${missing.length}: ${pyRepr(missing.slice(0, 3))}`)
    }
  }

  return { problems, count: n }
}

function checkMcp(screenDir: string, frameDir: string): string[] {
  if (!frameDir) return []
  const sections = mcpSections(frameDir)
  if (sections.length === 0) return []
  const elementsPath = path.join(screenDir, 'elements.json')
  if (!existsSync(elementsPath)) return ['缺 elements.json']
  const top = asObject(JSON.parse(readFileSync(elementsPath, 'utf8')))
  const mine: Box[] = asArray(top.elements).map((value) => {
    const element = asObject(value)
    return { x: Number(element.x), y: Number(element.y), w: Number(element.w), h: Number(element.h) }
  })
  const uncovered: string[] = []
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
      const rawName = section.name === undefined ? '?' : section.name
      uncovered.push(`${pyStr(rawName).slice(0, 12)}@(${Math.trunc(box.x)},${Math.trunc(box.y)})`)
    }
  }
  if (uncovered.length > 0) {
    return [`MCP section 无元素覆盖 ${uncovered.length}: ${pyRepr(uncovered.slice(0, 4))}`]
  }
  return []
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
    const waived = loadWaived(args.waiver === undefined ? undefined : path.resolve(ctx.cwd, args.waiver))
    const framesBySafe = new Map<string, string>()
    const mcpArg = args.mcp
    if (mcpArg) {
      const mcpPath = path.resolve(ctx.cwd, mcpArg)
      if (isDir(mcpPath)) {
        const framesRoot = path.join(mcpPath, 'frames')
        if (isDir(framesRoot)) {
          for (const name of readdirSync(framesRoot)) {
            framesBySafe.set(name, path.join(framesRoot, name))
          }
        }
      }
    }

    let bad = 0
    const findings: Array<{ screen: string; problems: string[] }> = []
    walkTree(srcPath, (dir, files) => {
      if (!files.includes('elements.json')) return
      const screen = checkScreen(dir, waived)
      const problems = [...screen.problems]
      if (mcpArg && framesBySafe.size > 0) {
        const safe = path.basename(dir)
        const frameDir = framesBySafe.get(safe)
        if (frameDir) problems.push(...checkMcp(dir, frameDir))
      }
      if (problems.length > 0) {
        bad += 1
        const screenName = path.basename(dir)
        findings.push({ screen: screenName, problems })
        lines.push(`[x] ${screenName}: ${problems.join('; ')}`)
      }
    })

    if (bad > 0) {
      lines.push(`[mg_checkcomplete] 违规 ${bad} 屏（不允许空屏/缺失/元素丢失；豁免须登记）`)
      return { exitCode: 1, output: lines.join('\n'), data: { violations: bad, findings } }
    }
    lines.push('[mg_checkcomplete] 全部通过：元素完整，无空屏/缺失/元素丢失')
    return { exitCode: 0, output: lines.join('\n'), data: { violations: 0, findings } }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { exitCode: 1, output: [...lines, message].join('\n') }
  }
}
