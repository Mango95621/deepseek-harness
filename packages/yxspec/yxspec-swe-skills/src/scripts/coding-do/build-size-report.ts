/**
 * Attribute linker map object sizes to flash/RAM and record region capacities.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/coding-do/build-size-report
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, normalize, relative, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'

const OUT_SEC_RE = /^(\.[\w.]+)\s+0x[0-9a-fA-F]+\s+0x([0-9a-fA-F]+)/
const RECORD_RE = /^\s+(?:\S+\s+)?0x[0-9a-fA-F]+\s+0x([0-9a-fA-F]+)\s+(\S+\.o\)?)\s*$/
const REGION_RE = /^(\w+)\s+0x([0-9a-fA-F]+)\s+0x([0-9a-fA-F]+)\s+\S+$/
const OVERFLOW_RE = /region\s+[`']?\w+[`']?\s+overflowed|(?:FLASH|RAM)\s+overflow/
const TRUNC_RE = /\s*\.\.\.（共 \d+ 字符，已截断）\s*$/

const ALLOC = new Set([
  'text', 'rodata', 'data', 'bss', 'sramtext', 'ARM.exidx', 'ARM.extab',
  'init_array', 'fini_array', 'preinit_array', 'eh_frame', 'jcr', 'COMMON',
])
const FLASH_PARTS = new Set(['text', 'rodata', 'data', 'sramtext', 'ARM.exidx', 'ARM.extab'])
const RAM_PARTS = new Set(['bss', 'data', 'COMMON'])

/** One memory region from the linker map Memory Configuration table. */
export interface MapRegion {
  name: string
  origin: number
  length: number
}

/** One object-file attribution row. */
export interface SizeRow {
  object: string
  unit: string
  text: number
  rodata: number
  data: number
  sramtext: number
  bss: number
  flash: number
  ram: number
}

/** Model-facing description of the build size reporter. */
export const description = 'Parse a GNU ld .map file into flash/RAM attribution JSON '
  + 'with top object tables and capacity findings; writes available:false when no map matches.'

/** Operation parameters mirroring the original `build_size_report.py` CLI flags. */
export const parameters = {
  mapGlob: {
    type: 'string',
    required: true,
    description: 'Glob pattern relative to the workspace root, e.g. "**/out/image/*.map".',
  },
  buildLog: {
    type: 'string',
    description: 'Optional build console log path used to collect overflow lines.',
  },
  output: {
    type: 'string',
    required: true,
    description: 'Output JSON path.',
  },
  top: {
    type: 'integer',
    description: 'Number of top_flash/top_ram rows to keep; defaults to 20.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Convert `.text.foo` / `.text` to `text`; other names stay unchanged. */
function sectionKey(section: string): string {
  return section.startsWith('.') ? section.slice(1).split('.')[0] ?? '' : section
}

/** Parse a GNU ld map file into regions, section totals, and object rows.
 * @param mapPath - parameter.
 * @returns {
  regions: MapRegion[]
  sections: Record<string, { size: number; attributed: number }>
  rows: SizeRow[]
}.
 */
export function parseMap(mapPath: string): {
  regions: MapRegion[]
  sections: Record<string, { size: number; attributed: number }>
  rows: SizeRow[]
} {
  const lines = readFileSync(mapPath, 'utf8').split(/\r\n|[\n\r]/)
  let current: string | null = null
  const regions: MapRegion[] = []
  const sectionSizes = new Map<string, number>()
  const perObject = new Map<string, Map<string, number>>()
  let inMemConfig = false
  for (const line of lines) {
    if (line.startsWith('Memory Configuration')) {
      inMemConfig = true
      continue
    }
    if (inMemConfig) {
      if (line.startsWith('Linker script')) {
        inMemConfig = false
      } else {
        const m = REGION_RE.exec(line.trim())
        if (m && !(m[1] ?? '').startsWith('*')) {
          regions.push({
            name: m[1] ?? '',
            origin: Number.parseInt(m[2] ?? '0', 16),
            length: Number.parseInt(m[3] ?? '0', 16),
          })
        }
        continue
      }
    }

    const m0 = OUT_SEC_RE.exec(line)
    if (m0) {
      current = sectionKey(m0[1] ?? '')
      sectionSizes.set(current, (sectionSizes.get(current) ?? 0) + Number.parseInt(m0[2] ?? '0', 16))
      continue
    }
    const m = RECORD_RE.exec(line)
    if (m && current !== null && ALLOC.has(current)) {
      const objectName = m[2] ?? ''
      let objectTotals = perObject.get(objectName)
      if (objectTotals === undefined) {
        objectTotals = new Map<string, number>()
        perObject.set(objectName, objectTotals)
      }
      objectTotals.set(current, (objectTotals.get(current) ?? 0) + Number.parseInt(m[1] ?? '0', 16))
    }
  }

  const rows: SizeRow[] = []
  for (const [objectName, sections] of perObject) {
    let flash = 0
    let ram = 0
    for (const [key, value] of sections) {
      if (FLASH_PARTS.has(key)) flash += value
      if (RAM_PARTS.has(key)) ram += value
    }
    const parts = objectName.replaceAll('\\', '/').split('/')
    rows.push({
      object: objectName,
      unit: parts.at(-1) ?? objectName,
      text: sections.get('text') ?? 0,
      rodata: sections.get('rodata') ?? 0,
      data: sections.get('data') ?? 0,
      sramtext: sections.get('sramtext') ?? 0,
      bss: sections.get('bss') ?? 0,
      flash,
      ram,
    })
  }

  const sections: Record<string, { size: number; attributed: number }> = {}
  const sortedSizes = [...sectionSizes.entries()].sort((a, b) => b[1] - a[1])
  for (const [key, value] of sortedSizes) {
    if (!ALLOC.has(key)) continue
    let attributed = 0
    for (const objectSections of perObject.values()) attributed += objectSections.get(key) ?? 0
    sections[key] = { size: value, attributed }
  }
  return { regions, sections, rows }
}

/** Minimal recursive glob supporting `**`, `*`, and `?` path segments. */
function expandGlob(pattern: string, cwd: string): string[] {
  const normalized = pattern.replaceAll('\\', '/')
  const root = normalized.startsWith('/') ? '/' : cwd
  const segments = normalized.split('/').filter(part => part !== '' && part !== '.')
  const results: string[] = []
  const walk = (dir: string, index: number): void => {
    const segment = segments[index]
    if (segment === undefined) {
      if (existsSync(dir) && statSync(dir).isFile()) results.push(dir)
      return
    }
    if (segment === '**') {
      walk(dir, index + 1)
      let entries: string[]
      try {
        entries = readdirNames(dir)
      } catch (_error) {
        // Missing directories contribute no glob matches.
        return
      }
      for (const entry of entries) walk(join(dir, entry), index)
      return
    }
    if (segment.includes('*') || segment.includes('?')) {
      const matcher = new RegExp('^' + segment
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '[^/]*')
        .replace(/\?/g, '[^/]') + '$')
      let entries: string[]
      try {
        entries = readdirNames(dir)
      } catch (_error) {
        // Missing directories contribute no glob matches.
        return
      }
      for (const entry of entries) {
        if (matcher.test(entry)) walk(join(dir, entry), index + 1)
      }
      return
    }
    walk(join(dir, segment), index + 1)
  }
  if (normalized.startsWith('/')) {
    walk('/', 0)
  } else {
    walk(root, 0)
  }
  return [...new Set(results)]
}

/** List directory entry names, throwing when the directory is unreadable. */
function readdirNames(dir: string): string[] {
  return readdirSync(dir)
}

/** Format a number with Python-style comma grouping. */
function commaGroup(value: number): string {
  return value.toLocaleString('en-US')
}

/** Format a fixed number with the given decimal places. */
function fixed(value: number, digits: number): string {
  return value.toFixed(digits)
}

/**
 * Run the size reporter through the skill tool contract.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed summary, and report payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const hits = expandGlob(args.mapGlob, ctx.cwd)
    .filter(path => existsSync(path) && statSync(path).isFile())
  const out = resolve(ctx.cwd, args.output)
  const shownOut = normalize(args.output)
  mkdirSync(dirname(out), { recursive: true })

  if (hits.length === 0) {
    const payload = { available: false, searched: args.mapGlob }
    writeFileSync(out, JSON.stringify(payload, null, 2), 'utf8')
    return {
      exitCode: 0,
      output: `[build_size_report] map 未命中（${args.mapGlob}）→ available:false → ${shownOut}`,
      data: payload,
    }
  }

  const mapPath = hits.reduce((best, candidate) => (
    statSync(candidate).mtimeMs > statSync(best).mtimeMs ? candidate : best
  ), hits[0] ?? '')
  const shownMap = isAbsolute(args.mapGlob)
    ? normalize(mapPath)
    : normalize(relative(ctx.cwd, mapPath))
  const parsed = parseMap(mapPath)
  const rows = parsed.rows
  const flashTotal = rows.reduce((sum, row) => sum + row.flash, 0)
  const ramTotal = rows.reduce((sum, row) => sum + row.ram, 0)
  const top = args.top ?? 20

  const capacity: string[] = []
  if (args.buildLog) {
    const logPath = resolve(ctx.cwd, args.buildLog)
    if (existsSync(logPath)) {
      for (const raw of readFileSync(logPath, 'utf8').split(/\r\n|[\n\r]/)) {
        const line = raw.trim().replace(TRUNC_RE, '')
        if (line && OVERFLOW_RE.test(line) && !capacity.includes(line)) capacity.push(line)
      }
    }
  }

  const report = {
    available: true,
    map_path: shownMap,
    map_candidates: hits.length,
    regions: parsed.regions,
    sections: parsed.sections,
    usage: { flash: flashTotal, ram: ramTotal },
    top_flash: [...rows].sort((a, b) => b.flash - a.flash).slice(0, top),
    top_ram: [...rows].sort((a, b) => b.ram - a.ram).slice(0, top),
    capacity_findings: capacity,
  }
  writeFileSync(out, JSON.stringify(report, null, 2), 'utf8')

  const header = parsed.regions.map(region => `${region.name}=${Math.floor(region.length / 1024)}KB`).join(' ')
  const lines = [
    `[build_size_report] ${shownMap} | 区域: ${header} | 归因 flash=${fixed(flashTotal / 1024, 1)}KB `
      + `ram=${fixed(ramTotal / 1024, 1)}KB → ${shownOut}`,
    ...report.top_flash.slice(0, 5).map(row => `    flash ${commaGroup(row.flash).padStart(8)}  ${row.unit}`),
  ]
  return { exitCode: 0, output: lines.join('\n'), data: report }
}
