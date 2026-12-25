/**
 * Validate element completeness for every screen.
 * @module @deepseek-ai/dsh-yxspec-uiue-parse/src/scripts/mg-checkcomplete
 */

import { existsSync, readdirSync, readFileSync, statSync, type Dirent } from 'node:fs'
import path from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from './types.ts'

const PROGRAM = 'mg_checkcomplete.py'
const USAGE = `usage: ${PROGRAM} [-h] --src SRC [--mcp MCP]`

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

function checkScreen(screenDir: string): { problems: string[]; count: number } {
  const problems: string[] = []
  const elementsPath = path.join(screenDir, 'elements.json')
  if (!existsSync(elementsPath)) {
    return { problems: ['缺 elements.json'], count: -1 }
  }
  const top = asObject(JSON.parse(readFileSync(elementsPath, 'utf8')))
  const elements = asArray(top.elements).map(asObject)
  const count = elements.filter(element => element.file).length
  const qtCount = top.qtCount
  if (count === 0 && (qtCount === null || qtCount === undefined || Number(qtCount) > 0)) {
    problems.push('空屏：0 元素')
  }

  const imageDir = path.join(screenDir, '图片')
  const pngCount = isDir(imageDir) ? readdirSync(imageDir).filter(name => name.endsWith('.png')).length : 0
  if (count !== pngCount) {
    problems.push(`元素 ${count} ≠ 图片 ${pngCount}`)
  }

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

  return { problems, count }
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
      const screen = checkScreen(dir)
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
      lines.push(`[mg_checkcomplete] 违规 ${bad} 屏（不允许空屏/缺失/元素丢失）`)
      return { exitCode: 1, output: lines.join('\n'), data: { violations: bad, findings } }
    }
    lines.push('[mg_checkcomplete] 全部通过：元素完整，无空屏/缺失/元素丢失')
    return { exitCode: 0, output: lines.join('\n'), data: { violations: 0, findings } }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { exitCode: 1, output: [...lines, message].join('\n') }
  }
}
