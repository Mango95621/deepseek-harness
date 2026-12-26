/**
 * Unified `idt_spec` loader shared by `pc_visual_check` and `pc_req_trace`.
 * Uses the line-based fallback parser because Node has no PyYAML dependency.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/pc-verify/spec-loader
 */

import { readFileSync } from 'node:fs'
import { pySplitLines } from './pc-verify-shared.ts'

/** One parsed visual-spec entry. */
export type SpecEntry = Record<string, unknown>

/**
 * Parse an `idt_spec` YAML file into entry records.
 * @param file - Path to the visual-spec YAML file.
 * @returns Parsed specification entries.
 */
export function parseSpec(file: string): SpecEntry[] {
  return parseSpecFallback(file)
}

/**
 * Parse an `idt_spec` file with the indentation-based line parser.
 * @param file - Path to the visual-spec YAML file.
 * @returns Parsed specification entries.
 */
export function parseSpecFallback(file: string): SpecEntry[] {
  const items: SpecEntry[] = []
  let cur: SpecEntry | null = null
  let curBlock: 'widget' | 'expect' | 'tolerance' | null = null
  const text = readFileSync(file, 'utf8')
  for (const raw of pySplitLines(text)) {
    const line = raw.trim()
    if (!line) continue
    if (line.startsWith('- id:')) {
      if (cur !== null) items.push(cur)
      cur = { id: line.slice('- id:'.length).trim() }
      curBlock = null
      continue
    }
    if (cur === null) continue
    const match = /^([\w.]+):\s*(.*)$/.exec(line)
    if (!match) continue
    const key = match[1] ?? ''
    let valueRaw = (match[2] ?? '').trim()
    if (valueRaw.includes(' #')) valueRaw = valueRaw.split(' #', 1)[0]?.trimEnd() ?? ''
    const value = stripDoubleQuotes(valueRaw.trim())
    if (value === '') {
      if (key === 'widget' || key === 'expect' || key === 'tolerance') {
        cur[key] = {}
        curBlock = key
      } else {
        cur[key] = null
        curBlock = null
      }
      continue
    }
    let target: SpecEntry
    if (curBlock === 'widget') {
      if (!Object.prototype.hasOwnProperty.call(cur, 'widget')) cur.widget = {}
      target = (cur.widget ?? {}) as SpecEntry
    } else if (curBlock === 'expect') {
      if (!Object.prototype.hasOwnProperty.call(cur, 'expect')) cur.expect = {}
      target = (cur.expect ?? {}) as SpecEntry
    } else if (curBlock === 'tolerance') {
      if (!Object.prototype.hasOwnProperty.call(cur, 'tolerance')) cur.tolerance = {}
      target = (cur.tolerance ?? {}) as SpecEntry
    } else {
      target = cur
    }
    if (key === 'bbox' || key === 'color_rgb') {
      const numbers = [...value.matchAll(/\d+/g)].map(item => Number.parseInt(item[0], 10))
      target[key] = numbers.length > 0 ? numbers : value
    } else if (key === 'final_frame_only' || key === 'font_ttf') {
      target[key] = value.toLowerCase() === 'true'
    } else if (
      key === 'color_max_delta' || key === 'pixel_jitter_pct'
      || key === 'bbox_shift_px' || key === 'flash_period_ms'
    ) {
      target[key] = /^[+-]?\d+$/.test(value) ? Number.parseInt(value, 10) : value
    } else {
      target[key] = value
    }
  }
  if (cur !== null) items.push(cur)
  return items
}

/** Strip leading/trailing double quotes like Python `str.strip('"')`. */
function stripDoubleQuotes(value: string): string {
  let start = 0
  let end = value.length
  while (start < end && value[start] === '"') start += 1
  while (end > start && value[end - 1] === '"') end -= 1
  return value.slice(start, end)
}
