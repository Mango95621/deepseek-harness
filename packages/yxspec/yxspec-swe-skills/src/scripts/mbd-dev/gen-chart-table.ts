/**
 * Stateflow chart geometry table generator: parses chart XML topology, types
 * transitions (default/fanout/cross/self), and deterministically emits the
 * CHARTS-style states/trans/junctions/maxid table from policy parameters.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/mbd-dev/gen-chart-table
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  asArray,
  isDir,
  isRecord,
  pyRound,
  readZipEntry,
  readZipEntries,
  splitLines,
} from './cli-io.ts'
import type { JsonRecord } from './cli-io.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Junction radius shared with verify_charts. */
export const JR = 7.0
/** dataLimits bounding-box padding. */
export const PAD = 2.4
const UP: readonly [number, number, number] = [1, 0, -1]
const DOWN: readonly [number, number, number] = [3, 0, 1]
const LEFT: readonly [number, number, number] = [4, -1, 0]
const RIGHT: readonly [number, number, number] = [2, 1, 0]

/** Eight-element Stateflow intersection / rim code. */
export type Int8 = [number, number, number, number, number, number, number, number]
/** A 2D coordinate pair. */
export type Point = [number, number]
/** One chain/straight transition segment tuple. */
export type Segment = [Int8, Int8, Point, number[]]
/** A state rectangle `[x, y, w, h]`. */
export type StateRect = [number, number, number, number]

/** One parsed chart transition. */
export interface ChartTrans {
  ssid: string
  src: string | null
  dst: string | null
  label: boolean
  lbl_w: number
}

/** Parsed chart topology. */
export interface ChartTopology {
  states: Map<string, StateRect>
  trans: ChartTrans[]
  hwm: number
}

/** Chart layout policy parameters. */
export interface ChartPolicy {
  orientation: string
  state_size: { w: number; h: number; gap: number }
  fanout: { corridor_top0: number; corridor_pitch: number; label_dx: number }
  self: { corridor_x0: number; corridor_dx: number; corridor_y0: number; corridor_dy: number }
  label_inbound_x: number
  label_exception: boolean
  ssid_offset: number
  ssid_reserved: unknown[]
  cross_exit_edge: string
  label_widths: Record<string, unknown>
  grid_pos: Record<string, number[]> | null
}

/** Over-cover guard failure (maps to exit code 2). */
class OverCoverError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'OverCoverError'
  }
}

/** Build a state-edge direction code. */
function stateCode(edge: string, t: number, x: number, y: number): Int8 {
  const triple: readonly [number, number, number] = edge === 'R'
    ? [2, 1, 0]
    : edge === 'L'
      ? [4, -1, 0]
      : edge === 'T'
        ? [1, 0, 0]
        : [3, 0, 0]
  return [
    triple[0], triple[1], triple[2], pyRound(t, 4),
    pyRound(x, 4), pyRound(y, 4), 0.0, 0.0,
  ]
}

/** Build a junction rim code. */
function rimCode(triple: readonly [number, number, number], x: number, y: number): Int8 {
  return [
    triple[0], triple[1], triple[2], 0.5,
    pyRound(x, 4), pyRound(y, 4), 0.0, 0.0,
  ]
}

/** Build a padded dataLimits bounding box. */
function bb(p1: Point, p2: Point): number[] {
  return [
    pyRound(Math.min(p1[0], p2[0]) - PAD, 4),
    pyRound(Math.max(p1[0], p2[0]) + PAD, 4),
    pyRound(Math.min(p1[1], p2[1]) - PAD, 4),
    pyRound(Math.max(p1[1], p2[1]) + PAD, 4),
  ]
}

/**
 * Read a chart XML file from an unpacked directory or a `.slx` archive.
 * @param slxOrDir - `.slx` path or extracted directory.
 * @param chartName - chart XML name (e.g. `chart_37.xml`).
 * @param cwd - workspace root.
 * @returns chart XML text.
 */
export function readChartXml(slxOrDir: string, chartName: string, cwd = '.'): string {
  const full = resolve(cwd, slxOrDir)
  if (isDir(full)) {
    return readFileSync(join(full, 'simulink', 'stateflow', chartName), 'utf8')
  }
  const entries = readZipEntries(full)
  const names = entries.filter(entry => entry.name.endsWith(`stateflow/${chartName}`))
  if (names.length === 0) {
    throw new Error(`chart ${chartName} not found in ${slxOrDir}`)
  }
  return readZipEntry(full, names[0]?.name ?? '').toString('utf8')
}

/**
 * Parse chart topology: states, transitions, and high-water mark.
 * @param xmlText - chart XML text.
 * @returns parsed topology.
 */
export function parseTopology(xmlText: string): ChartTopology {
  const states = new Map<string, StateRect>()
  const stateRe = /<state SSID="(\d+)">([\s\S]*?)<\/state>/g
  for (const match of xmlText.matchAll(stateRe)) {
    const sid = match[1] ?? ''
    const body = match[2] ?? ''
    const pos = /<P Name="position">\[(\S+) (\S+) (\S+) (\S+)\]<\/P>/.exec(body)
    if (pos !== null) {
      states.set(sid, [
        Number(pos[1]), Number(pos[2]), Number(pos[3]), Number(pos[4]),
      ])
    }
  }
  const trans: ChartTrans[] = []
  const transRe = /<transition\b([^>]*)>([\s\S]*?)<\/transition>/g
  for (const match of xmlText.matchAll(transRe)) {
    const attrs = match[1] ?? ''
    const body = match[2] ?? ''
    const ssidMatch = /SSID="(\d+)"/.exec(attrs)
    const ssid = ssidMatch?.[1] ?? ''
    const src = /<src>\s*<P Name="SSID">(\w+)<\/P>/.exec(body)
    const dst = /<dst>\s*<P Name="SSID">(\w+)<\/P>/.exec(body)
    const labelMatch = /<P Name="labelString">([\s\S]*?)<\/P>/.exec(body)
    let lblW = 0
    if (labelMatch !== null) {
      const text = labelMatch[1] ?? ''
      const lines = text.split('\n')
      const count = lines.length - 1
      let base = text.length
      if (count > 0) {
        const maxLen = Math.max(...lines.map(line => line.length))
        base = maxLen || text.length
      }
      lblW = Math.trunc(base * 7 + 12)
    }
    trans.push({
      ssid,
      src: src?.[1] ?? null,
      dst: dst?.[1] ?? null,
      label: labelMatch !== null,
      lbl_w: lblW,
    })
  }
  const hwmMatch = /<P Name="ssIdHighWaterMark">(\d+)<\/P>/.exec(xmlText)
  if (hwmMatch === null) throw new Error('chart XML 缺 ssIdHighWaterMark')
  const hwm = Number.parseInt(hwmMatch[1] ?? '0', 10)
  return { states, trans, hwm }
}

/** Default policy values. */
export const DEFAULT_POLICY: ChartPolicy = {
  orientation: 'vertical',
  state_size: { w: 360, h: 200, gap: 240 },
  fanout: { corridor_top0: 430, corridor_pitch: 42, label_dx: 250 },
  self: { corridor_x0: 500, corridor_dx: 30, corridor_y0: 970, corridor_dy: 26 },
  label_inbound_x: 250,
  label_exception: true,
  ssid_offset: 0,
  ssid_reserved: [],
  cross_exit_edge: 'auto',
  label_widths: {},
  grid_pos: null,
}

/** Split an inline YAML flow sequence/mapping body respecting quotes/brackets. */
function splitFlow(text: string, separator = ','): string[] {
  const parts: string[] = []
  let buffer = ''
  let quote: string | null = null
  let depth = 0
  for (const ch of text) {
    if (quote !== null) {
      buffer += ch
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      buffer += ch
      continue
    }
    if (ch === '[' || ch === '{') depth++
    else if (ch === ']' || ch === '}') depth--
    if (ch === separator && depth === 0) {
      parts.push(buffer)
      buffer = ''
    } else {
      buffer += ch
    }
  }
  if (buffer.trim().length > 0) parts.push(buffer)
  return parts
}

/** Parse an inline YAML scalar/flow value. */
function parseYamlInline(raw: string): unknown {
  const text = raw.trim()
  if (text === '' || text === 'null' || text === 'Null' || text === 'NULL' || text === '~') return null
  if (text === 'true' || text === 'True' || text === 'TRUE') return true
  if (text === 'false' || text === 'False' || text === 'FALSE') return false
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    return text.slice(1, -1).replaceAll("''", "'").replaceAll('\\"', '"')
  }
  if (text.startsWith('[') && text.endsWith(']')) {
    const inner = text.slice(1, -1).trim()
    if (!inner) return []
    return splitFlow(inner).map(parseYamlInline)
  }
  if (text.startsWith('{') && text.endsWith('}')) {
    const inner = text.slice(1, -1).trim()
    const out: Record<string, unknown> = {}
    if (!inner) return out
    for (const pair of splitFlow(inner)) {
      const colon = pair.indexOf(':')
      if (colon < 0) continue
      const key = String(parseYamlInline(pair.slice(0, colon)))
      out[key] = parseYamlInline(pair.slice(colon + 1))
    }
    return out
  }
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) return Number(text)
  return text
}

/** Strip a YAML line comment outside quotes. */
function stripYamlComment(line: string): string {
  let quote: string | null = null
  for (let i = 0; i < line.length; i++) {
    const ch = line[i] ?? ''
    if (quote !== null) {
      if (ch === quote) quote = null
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1] ?? ''))) {
      return line.slice(0, i)
    }
  }
  return line
}

/** Parse a minimal YAML document into nested maps/lists. */
function parseYamlSubset(text: string): unknown {
  const rawLines = splitLines(text)
  const lines: Array<{ indent: number; content: string }> = []
  for (const line of rawLines) {
    const cleaned = stripYamlComment(line).replace(/\s+$/, '')
    if (!cleaned.trim()) continue
    if (cleaned.trim() === '---' || cleaned.trim() === '...') continue
    const indent = cleaned.length - cleaned.trimStart().length
    lines.push({ indent, content: cleaned.trim() })
  }
  let index = 0
  const parseBlock = (indent: number): unknown => {
    const first = lines[index]
    if (first === undefined) return {}
    if (first.indent < indent) return {}
    if (first.content.startsWith('- ') || first.content === '-') {
      const list: unknown[] = []
      while (index < lines.length) {
        const line = lines[index]
        if (line === undefined || line.indent < indent) break
        if (line.indent > indent) break
        if (!(line.content.startsWith('- ') || line.content === '-')) break
        const itemText = line.content === '-' ? '' : line.content.slice(2).trim()
        index++
        if (itemText === '') {
          const next = lines[index]
          list.push(next !== undefined && next.indent > indent ? parseBlock(next.indent) : null)
        } else if (/^[^:'"{\[]+:\s*$/.test(itemText)) {
          const key = stripQuotesKey(itemText.slice(0, itemText.indexOf(':')).trim())
          const map: Record<string, unknown> = {}
          const next = lines[index]
          map[key] = next !== undefined && next.indent > indent ? parseBlock(next.indent) : {}
          list.push(map)
        } else {
          const colon = findUnquotedColon(itemText)
          if (colon > 0 && !itemText.startsWith('"') && !itemText.startsWith("'")
            && !itemText.startsWith('{') && !itemText.startsWith('[')) {
            const map: Record<string, unknown> = {}
            const key = stripQuotesKey(itemText.slice(0, colon).trim())
            const valueText = itemText.slice(colon + 1).trim()
            map[key] = valueText === '' ? {} : parseYamlInline(valueText)
            // Consume additional indented mapping entries under this list item.
            let peek = lines[index]
            while (peek !== undefined && peek.indent > indent
              && !(peek.content.startsWith('- ') || peek.content === '-')) {
              const innerIndent = peek.indent
              const nested = parseBlock(innerIndent)
              if (isRecord(nested)) Object.assign(map, nested)
              peek = lines[index]
            }
            list.push(map)
          } else {
            list.push(parseYamlInline(itemText))
          }
        }
      }
      return list
    }
    const map: Record<string, unknown> = {}
    while (index < lines.length) {
      const line = lines[index]
      if (line === undefined || line.indent < indent) break
      if (line.indent > indent) break
      if (line.content.startsWith('- ')) break
      const colon = findUnquotedColon(line.content)
      if (colon < 0) {
        index++
        continue
      }
      const key = stripQuotesKey(line.content.slice(0, colon).trim())
      const valueText = line.content.slice(colon + 1).trim()
      index++
      if (valueText === '') {
        const next = lines[index]
        map[key] = next !== undefined && next.indent > indent ? parseBlock(next.indent) : {}
      } else {
        map[key] = parseYamlInline(valueText)
      }
    }
    return map
  }
  return parseBlock(lines[0]?.indent ?? 0)
}

/** Strip surrounding quotes from a YAML key. */
function stripQuotesKey(key: string): string {
  if ((key.startsWith('"') && key.endsWith('"')) || (key.startsWith("'") && key.endsWith("'"))) {
    return key.slice(1, -1)
  }
  return key
}

/** Find the first colon outside quotes. */
function findUnquotedColon(line: string): number {
  let quote: string | null = null
  for (let i = 0; i < line.length; i++) {
    const ch = line[i] ?? ''
    if (quote !== null) {
      if (ch === quote) quote = null
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === ':') {
      return i
    }
  }
  return -1
}

/** Coerce a record into a typed policy, filling defaults. */
function asPolicy(raw: unknown): ChartPolicy {
  const r = isRecord(raw) ? raw : {}
  const stateSize = isRecord(r.state_size) ? r.state_size : {}
  const fanout = isRecord(r.fanout) ? r.fanout : {}
  const self = isRecord(r.self) ? r.self : {}
  const numberOr = (value: unknown, fallback: number): number => {
    const numeric = Number(value)
    return Number.isFinite(numeric) && value !== undefined && value !== null ? numeric : fallback
  }
  const labelWidthsRaw = isRecord(r.label_widths) ? r.label_widths : {}
  const labelWidths: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(labelWidthsRaw)) labelWidths[key] = value
  let gridPos: Record<string, number[]> | null = null
  if (isRecord(r.grid_pos) && Object.keys(r.grid_pos).length > 0) {
    gridPos = {}
    for (const [key, value] of Object.entries(r.grid_pos)) {
      if (Array.isArray(value)) gridPos[key] = value.map(Number)
    }
  }
  return {
    orientation: typeof r.orientation === 'string' ? r.orientation : DEFAULT_POLICY.orientation,
    state_size: {
      w: numberOr(stateSize.w, DEFAULT_POLICY.state_size.w),
      h: numberOr(stateSize.h, DEFAULT_POLICY.state_size.h),
      gap: numberOr(stateSize.gap, DEFAULT_POLICY.state_size.gap),
    },
    fanout: {
      corridor_top0: numberOr(fanout.corridor_top0, DEFAULT_POLICY.fanout.corridor_top0),
      corridor_pitch: numberOr(fanout.corridor_pitch, DEFAULT_POLICY.fanout.corridor_pitch),
      label_dx: numberOr(fanout.label_dx, DEFAULT_POLICY.fanout.label_dx),
    },
    self: {
      corridor_x0: numberOr(self.corridor_x0, DEFAULT_POLICY.self.corridor_x0),
      corridor_dx: numberOr(self.corridor_dx, DEFAULT_POLICY.self.corridor_dx),
      corridor_y0: numberOr(self.corridor_y0, DEFAULT_POLICY.self.corridor_y0),
      corridor_dy: numberOr(self.corridor_dy, DEFAULT_POLICY.self.corridor_dy),
    },
    label_inbound_x: numberOr(r.label_inbound_x, DEFAULT_POLICY.label_inbound_x),
    label_exception: typeof r.label_exception === 'boolean' ? r.label_exception : DEFAULT_POLICY.label_exception,
    ssid_offset: numberOr(r.ssid_offset, DEFAULT_POLICY.ssid_offset),
    ssid_reserved: Array.isArray(r.ssid_reserved) ? [...r.ssid_reserved] : [],
    cross_exit_edge: typeof r.cross_exit_edge === 'string' ? r.cross_exit_edge : DEFAULT_POLICY.cross_exit_edge,
    label_widths: labelWidths,
    grid_pos: gridPos,
  }
}

/**
 * Load a chart policy YAML file merged over defaults.
 * @param path - policy YAML path; empty returns defaults.
 * @param cwd - workspace root.
 * @returns merged policy.
 */
export function loadPolicy(path: string | null, cwd = '.'): ChartPolicy {
  if (!path) return asPolicy({})
  const text = readFileSync(resolve(cwd, path), 'utf8')
  const parsed = parseYamlSubset(text)
  const user: Record<string, unknown> = isRecord(parsed) ? parsed : {}
  const merged: Record<string, unknown> = { ...DEFAULT_POLICY }
  for (const [key, value] of Object.entries(user)) {
    const current = merged[key]
    if (isRecord(value) && isRecord(current)) {
      merged[key] = { ...current, ...value }
    } else {
      merged[key] = value
    }
  }
  return asPolicy(merged)
}

/** Classify transitions into default / fanout / cross / self groups. */
function classify(
  _states: Map<string, StateRect>,
  trans: ChartTrans[],
): [ChartTrans[], Array<[string, string, ChartTrans[]]>, ChartTrans[], ChartTrans[]] {
  const defaultTrans = trans.filter(t => t.src === null)
  const rest = trans.filter(t => t.src !== null)
  const groups = new Map<string, { s: string; d: string; ts: ChartTrans[] }>()
  for (const t of rest) {
    const s = t.src ?? ''
    const d = t.dst ?? ''
    const key = `${s}\u0000${d}`
    const existing = groups.get(key)
    if (existing) existing.ts.push(t)
    else groups.set(key, { s, d, ts: [t] })
  }
  const fanout: Array<[string, string, ChartTrans[]]> = []
  const cross: ChartTrans[] = []
  const self: ChartTrans[] = []
  for (const group of groups.values()) {
    if (group.s === group.d) self.push(...group.ts)
    else if (group.ts.length >= 3) fanout.push([group.s, group.d, group.ts])
    else cross.push(...group.ts)
  }
  return [defaultTrans, fanout, cross, self]
}

/** Count anchors touching a state (coarse fanout guard). */
function edgeAnchorCount(trans: ChartTrans[], s: string): number {
  return trans.filter(t => t.src === s || t.dst === s).length
}

/** Lexicographic string comparison. */
function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

/** Sort transitions by numeric SSID. */
function sortBySsid(ts: ChartTrans[]): ChartTrans[] {
  return [...ts].sort((a, b) => Number(a.ssid) - Number(b.ssid))
}

/**
 * Generate the layout table for one chart XML.
 * @param xmlText - chart XML text.
 * @param policy - chart policy.
 * @returns geometry table payload.
 */
export function genTable(xmlText: string, policy: ChartPolicy): JsonRecord {
  const topology = parseTopology(xmlText)
  const states0 = topology.states
  const trans = topology.trans
  const hwm = topology.hwm
  const [defaultTrans, fanout, cross, selfTrans] = classify(states0, trans)

  if (states0.size > 8) {
    throw new OverCoverError(`OVER_COVER: states=${states0.size} > 8`)
  }
  for (const [s, d, ts] of fanout) {
    if (edgeAnchorCount(trans, s) > 15) {
      throw new OverCoverError(`OVER_COVER: fanout ${s}->${d} anchors=${ts.length} > 15`)
    }
  }

  const { w: W, h: H, gap: GAP } = policy.state_size
  const vert = policy.orientation === 'vertical'
  const states = new Map<string, StateRect>()
  const sids = [...states0.keys()]
  const gridPos = policy.grid_pos
  if (gridPos !== null && sids.every(sid => sid in gridPos)) {
    for (const sid of sids) {
      const r = gridPos[sid] ?? [0, 0, 0, 0]
      states.set(sid, [Number(r[0]), Number(r[1]), Number(r[2]), Number(r[3])])
    }
  } else {
    const mainPair = fanout[0] ?? null
    const aSid = mainPair ? mainPair[0] : sids[0] ?? ''
    const bSid = mainPair ? mainPair[1] : (sids[1] ?? sids[0] ?? '')
    states.set(aSid, [100.0, 60.0, W, H])
    if (vert) states.set(bSid, [100.0, 60.0 + H + GAP, W, H])
    else states.set(bSid, [100.0 + W + GAP, 60.0, W, H])
    const others = sids.filter(sid => sid !== aSid && sid !== bSid)
    for (const [i, sid] of others.entries()) {
      states.set(sid, [
        600.0 + (i % 2) * (W + 80),
        60.0 + Math.floor(i / 2) * (H + 60),
        W,
        H,
      ])
    }
  }

  let outTrans = new Map<string, JsonRecord>()
  let exceptions = new Set<string>()
  const reserved = new Set<unknown>(
    asArray(policy.ssid_reserved).map((item) => {
      const numeric = Number(item)
      return Number.isFinite(numeric) ? Math.trunc(numeric) : item
    }),
  )
  let nextId = hwm + 1 + Math.trunc(policy.ssid_offset)
  const lwOverrides: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(policy.label_widths)) lwOverrides[key] = value

  // Phase A: register anchor needs in edge-use order.
  const stY = new Map<string, number>()
  const stX = new Map<string, number>()
  for (const [sid, rect] of states) {
    stY.set(sid, rect[1])
    stX.set(sid, rect[0])
  }
  const edgeUse = new Map<string, string[]>()
  const edgeDir = new Map<string, 'h' | 'v_down' | 'v_up'>()
  const registerEdge = (sid: string, edge: string, tid: string): void => {
    const key = `${sid}\u0000${edge}`
    const list = edgeUse.get(key)
    if (list) list.push(tid)
    else edgeUse.set(key, [tid])
  }
  for (const t of cross) {
    const src = t.src ?? ''
    const dst = t.dst ?? ''
    const sameRow = Math.abs((stY.get(src) ?? 0) - (stY.get(dst) ?? 0)) < 1.0
    let direction: 'h' | 'v_down' | 'v_up'
    if (sameRow) direction = 'h'
    else if ((stY.get(src) ?? 0) < (stY.get(dst) ?? 0)) direction = 'v_down'
    else direction = 'v_up'
    edgeDir.set(t.ssid, direction)
    let eOut: string
    let eIn: string
    if (direction === 'h') {
      const rightward = (stX.get(src) ?? 0) < (stX.get(dst) ?? 0)
      eOut = rightward ? 'R' : 'L'
      eIn = rightward ? 'L' : 'R'
    } else if (direction === 'v_down') {
      eOut = 'B'
      eIn = 'T'
    } else {
      eOut = 'L'
      eIn = 'L'
    }
    registerEdge(src, eOut, t.ssid)
    registerEdge(dst, eIn, t.ssid)
  }
  for (const t of selfTrans) {
    const src = t.src ?? ''
    registerEdge(src, 'R', t.ssid)
    registerEdge(src, vert ? 'B' : 'T', t.ssid)
  }

  // Phase B: equal-division anchor coordinates.
  const anchorXy = new Map<string, [number, number, number]>()
  const anchorKey = (sid: string, edge: string, tid: string): string => `${sid}\u0000${edge}\u0000${tid}`
  for (const [key, tids] of edgeUse) {
    const [sid = '', edge = ''] = key.split('\u0000')
    const rect = states.get(sid)
    if (rect === undefined) continue
    const [x1, y1, w1, h1] = rect
    const N = tids.length
    for (const [i, tid] of tids.entries()) {
      const k = i + 1
      const tf = k / (N + 1.0)
      if (edge === 'R') anchorXy.set(anchorKey(sid, edge, tid), [tf, x1 + w1, pyRound(y1 + h1 * tf, 4)])
      else if (edge === 'L') anchorXy.set(anchorKey(sid, edge, tid), [tf, x1, pyRound(y1 + h1 * tf, 4)])
      else if (edge === 'T') anchorXy.set(anchorKey(sid, edge, tid), [tf, pyRound(x1 + w1 * tf, 4), y1])
      else anchorXy.set(anchorKey(sid, edge, tid), [tf, pyRound(x1 + w1 * tf, 4), y1 + h1])
    }
  }
  const A = (sid: string, edge: string, tid: string): [number, number, number] => {
    const value = anchorXy.get(anchorKey(sid, edge, tid))
    if (value === undefined) throw new Error(`missing anchor ${sid}.${edge} for ${tid}`)
    return value
  }

  outTrans = new Map<string, JsonRecord>()
  exceptions = new Set<string>()
  const lw = (t: ChartTrans): number => {
    const override = lwOverrides[t.ssid]
    const base = override !== undefined ? Number(override) : Math.max(t.lbl_w, 148)
    return Number(base)
  }
  const lbx = policy.label_inbound_x
  const takeIds = (n: number): number[] => {
    const ids: number[] = []
    while (ids.length < n) {
      if (!reserved.has(nextId)) ids.push(nextId)
      nextId += 1
    }
    return ids
  }

  // Default transitions: top-edge midpoint vertical straight line.
  for (const t of defaultTrans) {
    const dst = t.dst ?? ''
    const rect = states.get(dst)
    if (rect === undefined) continue
    const [x1, y1, w1] = rect
    const ax = x1 + w1 / 2.0
    const e: JsonRecord = {
      src_none: true,
      src_int: [UP[0], UP[1], UP[2], 0.0, pyRound(ax, 4), pyRound(y1 - 40.0, 4), 0.0, 0.0],
      dst_int: stateCode('T', 0.5, ax, y1),
      mid: [ax, y1 - 20.0],
      limits: bb([ax, y1 - 40.0], [ax, y1]),
    }
    if (t.label) e.label = [lbx, pyRound(y1 - 60.0, 4), lw(t), 30.0]
    outTrans.set(t.ssid, e)
  }

  // Fanout: bottom edge of a to top edge of b at equal divisions.
  for (const [s, d, ts] of fanout) {
    const n = ts.length
    const srcRect = states.get(s)
    const dstRect = states.get(d)
    if (srcRect === undefined || dstRect === undefined) continue
    const [x1, y1, w1, h1] = srcRect
    const [, y2] = dstRect
    for (const [i, t] of sortBySsid(ts).entries()) {
      const k = i + 1
      const ax = pyRound(x1 + (w1 * k) / (n + 1.0), 4)
      const e: JsonRecord = {
        src_int: stateCode('B', k / (n + 1.0), ax, y1 + h1),
        dst_int: stateCode('T', k / (n + 1.0), ax, y2),
        mid: [ax, (y1 + h1 + y2) / 2.0],
        limits: bb([ax, y1 + h1], [ax, y2]),
      }
      if (t.label) {
        const fo = policy.fanout
        e.label = [
          lbx,
          pyRound(fo.corridor_top0 + fo.corridor_pitch * i, 4),
          lw(t),
          30.0,
        ]
        exceptions.add(t.ssid)
      }
      outTrans.set(t.ssid, e)
    }
  }

  // Corridor domains.
  let maxBottom = 0
  for (const rect of states.values()) maxBottom = Math.max(maxBottom, rect[1] + rect[3])
  const nSelf = selfTrans.length
  const selfY0 = policy.self.corridor_y0
  const crossY0 = Math.max(
    maxBottom + 90.0,
    selfY0 + nSelf * policy.self.corridor_dy + 40.0,
  )

  // Self loops.
  const selfByState = new Map<string, ChartTrans[]>()
  for (const t of selfTrans) {
    const src = t.src ?? ''
    const list = selfByState.get(src)
    if (list) list.push(t)
    else selfByState.set(src, [t])
  }
  const sc = policy.self
  for (const [s, ts] of selfByState) {
    const n = ts.length
    const rect = states.get(s)
    if (rect === undefined) continue
    const [x1, , w1] = rect
    const idsJ = takeIds(3 * n)
    const idsT = takeIds(3 * n)
    for (const [i, t] of sortBySsid(ts).entries()) {
      const [tfO, , ayO] = A(s, 'R', t.ssid)
      const [tfI, axI, ayI] = A(s, vert ? 'B' : 'T', t.ssid)
      const xCor = pyRound(x1 + w1 + sc.corridor_dx * (i + 1), 4)
      const yCor = pyRound(maxBottom + 60.0 + sc.corridor_dy * i, 4)
      const j1: Point = [xCor, ayO]
      const j2: Point = [xCor, yCor]
      const j3: Point = [axI, yCor]
      const seg0: Segment = [
        stateCode('R', tfO, x1 + w1, ayO),
        rimCode(LEFT, j1[0] - JR, j1[1]),
        [(x1 + w1 + j1[0] - JR) / 2.0, ayO],
        bb([x1 + w1, ayO], [j1[0] - JR, j1[1]]),
      ]
      const seg1: Segment = [
        rimCode(DOWN, j1[0], j1[1] + JR),
        rimCode(UP, j2[0], j2[1] - JR),
        [j1[0], (j1[1] + JR + j2[1] - JR) / 2.0],
        bb([j1[0], j1[1] + JR], [j2[0], j2[1] - JR]),
      ]
      const seg2: Segment = [
        rimCode(LEFT, j2[0] - JR, j2[1]),
        rimCode(RIGHT, j3[0] + JR, j3[1]),
        [(j2[0] - JR + j3[0] + JR) / 2.0, j2[1]],
        bb([j2[0] - JR, j2[1]], [j3[0] + JR, j3[1]]),
      ]
      const seg3: Segment = [
        rimCode(UP, j3[0], j3[1] - JR),
        stateCode(vert ? 'B' : 'T', tfI, axI, ayI),
        [j3[0], (j3[1] - JR + ayI) / 2.0],
        bb([j3[0], j3[1] - JR], [axI, ayI]),
      ]
      const e: JsonRecord = {
        chain: true,
        src_int: seg0[0],
        jids: idsJ.slice(3 * i, 3 * i + 3),
        jpos: [[...j1], [...j2], [...j3]],
        tids2: idsT.slice(3 * i, 3 * i + 3),
        dst_state: Number.parseInt(s, 10),
        segs: [seg0, seg1, seg2, seg3],
      }
      if (t.label) {
        e.label = [lbx, pyRound(ayO - 15.0, 4), lw(t), 30.0]
        exceptions.add(t.ssid)
      }
      outTrans.set(t.ssid, e)
    }
  }

  // Cross-state lanes.
  const crossByPair = new Map<string, { s: string; d: string; ts: ChartTrans[] }>()
  for (const t of cross) {
    const s = t.src ?? ''
    const d = t.dst ?? ''
    const key = `${s}\u0000${d}`
    const existing = crossByPair.get(key)
    if (existing) existing.ts.push(t)
    else crossByPair.set(key, { s, d, ts: [t] })
  }
  const sortedPairs = [...crossByPair.values()].sort((a, b) => {
    const byS = compareText(a.s, b.s)
    return byS !== 0 ? byS : compareText(a.d, b.d)
  })
  let pairIdx = 0
  for (const { s, d, ts } of sortedPairs) {
    const n = ts.length
    const srcRect = states.get(s)
    const dstRect = states.get(d)
    if (srcRect === undefined || dstRect === undefined) continue
    const [x1, y1, w1, h1] = srcRect
    const [x2, y2, w2, h2] = dstRect
    const idsJ = takeIds(2 * n)
    const idsT = takeIds(2 * n)
    for (const [i, t] of sortBySsid(ts).entries()) {
      const direction = edgeDir.get(t.ssid) ?? 'h'
      let yLbl: number
      if (direction === 'h') {
        const right = (stX.get(s) ?? 0) < (stX.get(d) ?? 0)
        const [xLo, xHi] = right ? [x1 + w1, x2] : [x2 + w2, x1]
        let blocked = false
        for (const [sid2, rect2] of states) {
          if (sid2 === s || sid2 === d) continue
          if (xLo < rect2[0] && rect2[0] + rect2[2] < xHi) {
            blocked = true
            break
          }
        }
        if (blocked) {
          registerEdge(s, 'B', t.ssid)
          registerEdge(d, 'B', t.ssid)
          for (const sid2 of [s, d]) {
            const tidsB = edgeUse.get(`${sid2}\u0000B`) ?? []
            const nB = tidsB.length
            const rect2 = states.get(sid2)
            if (rect2 === undefined) continue
            const [x2b, y2b, w2b, h2b] = rect2
            for (const [kbIndex, tidB] of tidsB.entries()) {
              const kb = kbIndex + 1
              anchorXy.set(
                anchorKey(sid2, 'B', tidB),
                [kb / (nB + 1.0), pyRound(x2b + (w2b * kb) / (nB + 1.0), 4), y2b + h2b],
              )
            }
          }
          const [tfA, xa] = A(s, 'B', t.ssid)
          const [tfB, xb] = A(d, 'B', t.ssid)
          const yCor = pyRound(crossY0 + 60.0 * pairIdx + 20.0, 4)
          const j1: Point = [xa, yCor]
          const j2: Point = [xb, yCor]
          const seg0: Segment = [
            stateCode('B', tfA, xa, y1 + h1),
            rimCode(DOWN, xa, yCor - JR),
            [xa, (y1 + h1 + yCor - JR) / 2.0],
            bb([xa, y1 + h1], [xa, yCor - JR]),
          ]
          const seg1: Segment = [
            rimCode(UP, xa, yCor - JR),
            rimCode(DOWN, xb, yCor - JR),
            [(xa + xb) / 2.0, yCor],
            bb([xa, yCor], [xb, yCor]),
          ]
          const seg2: Segment = [
            rimCode(UP, xb, yCor - JR),
            stateCode('B', tfB, xb, y2 + h2),
            [xb, (yCor - JR + y2 + h2) / 2.0],
            bb([xb, yCor - JR], [xb, y2 + h2]),
          ]
          const e: JsonRecord = {
            chain: true,
            src_int: seg0[0],
            jids: idsJ.slice(2 * i, 2 * i + 2),
            jpos: [[...j1], [...j2]],
            tids2: idsT.slice(2 * i, 2 * i + 2),
            dst_state: Number.parseInt(d, 10),
            segs: [seg0, seg1, seg2],
          }
          if (t.label) {
            e.label = [lbx, pyRound(yCor - 36.0, 4), lw(t), 30.0]
            exceptions.add(t.ssid)
          }
          outTrans.set(t.ssid, e)
          continue
        }
        const [tfA, , ya] = A(s, right ? 'R' : 'L', t.ssid)
        const [tfB, , yb] = A(d, right ? 'L' : 'R', t.ssid)
        const axS = right ? x1 + w1 : x1
        const axD = right ? x2 : x2 + w2
        const lane = pyRound((x1 + w1 + x2) / 2.0 + 26.0 * pairIdx, 4)
        const j1: Point = [lane, ya]
        const j2: Point = [lane, yb]
        let seg0: Segment
        let seg1: Segment
        let seg2: Segment
        if (right) {
          seg0 = [
            stateCode('R', tfA, axS, ya),
            rimCode(LEFT, j1[0] - JR, j1[1]),
            [(axS + j1[0] - JR) / 2.0, ya],
            bb([axS, ya], [j1[0] - JR, ya]),
          ]
          seg1 = ya > yb
            ? [
              rimCode(UP, j1[0], j1[1] - JR),
              rimCode(DOWN, j2[0], j2[1] + JR),
              [j1[0], (j1[1] - JR + j2[1] + JR) / 2.0],
              bb([j1[0], j1[1] - JR], [j2[0], j2[1] + JR]),
            ]
            : [
              rimCode(DOWN, j1[0], j1[1] + JR),
              rimCode(UP, j2[0], j2[1] - JR),
              [j1[0], (j1[1] + JR + j2[1] - JR) / 2.0],
              bb([j1[0], j1[1] + JR], [j2[0], j2[1] - JR]),
            ]
          seg2 = [
            rimCode(RIGHT, j2[0] + JR, j2[1]),
            stateCode('L', tfB, axD, yb),
            [(j2[0] + JR + axD) / 2.0, yb],
            bb([j2[0] + JR, yb], [axD, yb]),
          ]
        } else {
          seg0 = [
            stateCode('L', tfA, axS, ya),
            rimCode(RIGHT, j1[0] + JR, j1[1]),
            [(axS + j1[0] + JR) / 2.0, ya],
            bb([axS, ya], [j1[0] + JR, ya]),
          ]
          seg1 = ya > yb
            ? [
              rimCode(UP, j1[0], j1[1] - JR),
              rimCode(DOWN, j2[0], j2[1] + JR),
              [j1[0], (j1[1] - JR + j2[1] + JR) / 2.0],
              bb([j1[0], j1[1] - JR], [j2[0], j2[1] + JR]),
            ]
            : [
              rimCode(DOWN, j1[0], j1[1] + JR),
              rimCode(UP, j2[0], j2[1] - JR),
              [j1[0], (j1[1] + JR + j2[1] - JR) / 2.0],
              bb([j1[0], j1[1] + JR], [j2[0], j2[1] - JR]),
            ]
          seg2 = [
            rimCode(LEFT, j2[0] - JR, j2[1]),
            stateCode('R', tfB, axD, yb),
            [(j2[0] - JR + axD) / 2.0, yb],
            bb([j2[0] - JR, yb], [axD, yb]),
          ]
        }
        yLbl = Math.min(ya, yb)
        const e: JsonRecord = {
          chain: true,
          src_int: seg0[0],
          jids: idsJ.slice(2 * i, 2 * i + 2),
          jpos: [[...j1], [...j2]],
          tids2: idsT.slice(2 * i, 2 * i + 2),
          dst_state: Number.parseInt(d, 10),
          segs: [seg0, seg1, seg2],
        }
        if (t.label) {
          e.label = [lbx, pyRound(yLbl - 36.0, 4), lw(t), 30.0]
          exceptions.add(t.ssid)
        }
        outTrans.set(t.ssid, e)
        continue
      }
      if (direction === 'v_down') {
        const [tfA, xa] = A(s, 'B', t.ssid)
        const [tfB, xb] = A(d, 'T', t.ssid)
        const yCor = pyRound(crossY0 + 60.0 * pairIdx, 4)
        const j1: Point = [xa, yCor]
        const j2: Point = [xb, yCor]
        const seg0: Segment = [
          stateCode('B', tfA, xa, y1 + h1),
          rimCode(DOWN, xa, yCor - JR),
          [xa, (y1 + h1 + yCor - JR) / 2.0],
          bb([xa, y1 + h1], [xa, yCor - JR]),
        ]
        const seg1: Segment = [
          rimCode(UP, xa, yCor - JR),
          rimCode(DOWN, xb, yCor - JR),
          [(xa + xb) / 2.0, yCor],
          bb([xa, yCor], [xb, yCor]),
        ]
        const seg2: Segment = [
          rimCode(DOWN, xb, yCor - JR),
          stateCode('T', tfB, xb, y2),
          [xb, (yCor - JR + y2) / 2.0],
          bb([xb, yCor - JR], [xb, y2]),
        ]
        yLbl = yCor
        const e: JsonRecord = {
          chain: true,
          src_int: seg0[0],
          jids: idsJ.slice(2 * i, 2 * i + 2),
          jpos: [[...j1], [...j2]],
          tids2: idsT.slice(2 * i, 2 * i + 2),
          dst_state: Number.parseInt(d, 10),
          segs: [seg0, seg1, seg2],
        }
        if (t.label) {
          e.label = [lbx, pyRound(yLbl - 36.0, 4), lw(t), 30.0]
          exceptions.add(t.ssid)
        }
        outTrans.set(t.ssid, e)
        continue
      }
      // v_up
      const [tfA, , ya] = A(s, 'L', t.ssid)
      const [tfB, , yb] = A(d, 'L', t.ssid)
      const xLeft = Math.min(x1, x2)
      const lane = pyRound(Math.max(40.0, xLeft - 40.0 - 26.0 * pairIdx), 4)
      const j1: Point = [lane, ya]
      const j2: Point = [lane, yb]
      const seg0: Segment = [
        stateCode('L', tfA, x1, ya),
        rimCode(RIGHT, j1[0] + JR, j1[1]),
        [(x1 + j1[0] + JR) / 2.0, ya],
        bb([x1, ya], [j1[0] + JR, ya]),
      ]
      const seg1: Segment = [
        rimCode(UP, j1[0], j1[1] - JR),
        rimCode(DOWN, j2[0], j2[1] + JR),
        [j1[0], (j1[1] - JR + j2[1] + JR) / 2.0],
        bb([j1[0], j1[1] - JR], [j2[0], j2[1] + JR]),
      ]
      const seg2: Segment = [
        rimCode(RIGHT, j2[0] + JR, j2[1]),
        stateCode('L', tfB, x2, yb),
        [(j2[0] + JR + x2) / 2.0, yb],
        bb([j2[0] + JR, yb], [x2, yb]),
      ]
      yLbl = Math.min(ya, yb)
      const e: JsonRecord = {
        chain: true,
        src_int: seg0[0],
        jids: idsJ.slice(2 * i, 2 * i + 2),
        jpos: [[...j1], [...j2]],
        tids2: idsT.slice(2 * i, 2 * i + 2),
        dst_state: Number.parseInt(d, 10),
        segs: [seg0, seg1, seg2],
      }
      if (t.label) {
        e.label = [lbx, pyRound(yLbl - 36.0, 4), lw(t), 30.0]
        exceptions.add(t.ssid)
      }
      outTrans.set(t.ssid, e)
    }
    pairIdx += 1
  }

  const statesOut: Record<string, StateRect> = {}
  for (const [sid, rect] of states) statesOut[sid] = rect
  const transOut: Record<string, JsonRecord> = {}
  for (const [tid, entry] of outTrans) transOut[tid] = entry
  return {
    states: statesOut,
    trans: transOut,
    maxid: nextId + 20,
    exceptions: [...exceptions].sort(),
    chart_states_order: sids,
  }
}

/** Stable stringify with sorted object keys for golden comparison. */
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(', ')}]`
  if (isRecord(value)) {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}: ${stableStringify(value[key])}`).join(', ')}}`
  }
  return JSON.stringify(value)
}

/** Normalize a value for golden comparison (round floats to 4 decimals). */
function normalizeForGolden(value: unknown, ignoreIds: boolean): unknown {
  if (Array.isArray(value)) return value.map(item => normalizeForGolden(item, ignoreIds))
  if (isRecord(value)) {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) {
      if (ignoreIds && (key === 'jids' || key === 'tids2')) continue
      out[key] = normalizeForGolden(item, ignoreIds)
    }
    return out
  }
  if (typeof value === 'number' && !Number.isInteger(value)) return pyRound(value, 4)
  if (typeof value === 'number') return pyRound(value, 4)
  return value
}

/**
 * Compare two generated tables (golden regression) ignoring float noise.
 * @param goldenPath - golden JSON path.
 * @param nowPath - candidate JSON path.
 * @param ignoreIds - ignore jids/tids2 arrays.
 * @returns exit code and output lines.
 */
export function selftest(
  goldenPath: string,
  nowPath: string,
  ignoreIds = false,
): { exitCode: number; output: string } {
  const golden: unknown = JSON.parse(readFileSync(goldenPath, 'utf8'))
  const now: unknown = JSON.parse(readFileSync(nowPath, 'utf8'))
  const g = isRecord(golden) ? golden : {}
  const c = isRecord(now) ? now : {}
  const diffs: string[] = []
  for (const key of ['states', 'trans']) {
    const gk = isRecord(g[key]) ? g[key] : {}
    const ck = isRecord(c[key]) ? c[key] : {}
    const all = [...new Set([...Object.keys(gk), ...Object.keys(ck)])].sort()
    for (const sid of all) {
      if (!(sid in gk)) diffs.push(`${key}[${sid}] 仅在新表`)
      else if (!(sid in ck)) diffs.push(`${key}[${sid}] 仅在 golden`)
      else if (
        stableStringify(normalizeForGolden(gk[sid], ignoreIds))
        !== stableStringify(normalizeForGolden(ck[sid], ignoreIds))
      ) {
        diffs.push(`${key}[${sid}] 内容不同`)
      }
    }
  }
  if (diffs.length > 0) {
    return {
      exitCode: 3,
      output: [`SELFTEST_DIFF (${diffs.length}):`, ...diffs.slice(0, 20).map(d => `   ${d}`)].join('\n'),
    }
  }
  return { exitCode: 0, output: 'SELFTEST_OK: golden diff=0' }
}

const USAGE = [
  'gen_chart_table.py — Stateflow 图表几何表生成引擎（P1，从 MOD-005 手搓表反提）',
  '',
  '用法：',
  '  python gen_chart_table.py <in.slx|解包目录> --chart=chart_37.xml \\',
  '      --policy=<工作台>/tools/chart_policy.yaml --out=<工作台>/temp/chart_table_gen.json',
  '  python gen_chart_table.py --selftest golden.json now.json   # golden 回归 diff=0 判定',
].join('\n')

/** Model-facing description of the chart table generator. */
export const description = 'Generate Stateflow chart geometry tables (states/trans/junctions/maxid) from '
  + 'chart XML topology and a policy YAML, with over-cover guards and golden selftest.'

/** Operation parameters mirroring the original `gen_chart_table.py` CLI arguments. */
export const parameters = {
  input: {
    type: 'string',
    description: '.slx path or extracted directory (required in generate mode).',
  },
  chart: {
    type: 'string',
    description: 'Chart XML filename (required in generate mode).',
  },
  policy: {
    type: 'string',
    description: 'Optional chart_policy.yaml path.',
  },
  out: {
    type: 'string',
    description: 'Output JSON path (required in generate mode).',
  },
  selftest: {
    type: 'boolean',
    description: 'Compare golden and candidate JSON tables (diff=0).',
  },
  golden: {
    type: 'string',
    description: 'Golden JSON path for selftest mode.',
  },
  now: {
    type: 'string',
    description: 'Candidate JSON path for selftest mode.',
  },
  ignoreIds: {
    type: 'boolean',
    description: 'Ignore jids/tids2 arrays during selftest.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the chart table generator.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed lines, and generated table payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  if (args.selftest) {
    if (!args.golden || !args.now) {
      return { exitCode: 1, output: USAGE }
    }
    try {
      const result = selftest(
        resolve(ctx.cwd, args.golden),
        resolve(ctx.cwd, args.now),
        args.ignoreIds ?? false,
      )
      return { exitCode: result.exitCode, output: result.output }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return { exitCode: 1, output: message }
    }
  }
  if (!args.input || !args.chart || !args.out) {
    return { exitCode: 1, output: USAGE }
  }
  let xml: string
  let policy: ChartPolicy
  try {
    xml = readChartXml(args.input, args.chart, ctx.cwd)
    policy = loadPolicy(args.policy ?? null, ctx.cwd)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { exitCode: 1, output: message }
  }
  let table: JsonRecord
  try {
    table = genTable(xml, policy)
  } catch (error) {
    if (error instanceof OverCoverError) {
      return { exitCode: 2, output: error.message }
    }
    const message = error instanceof Error ? error.message : String(error)
    return { exitCode: 1, output: message }
  }
  const outPath = resolve(ctx.cwd, args.out)
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, JSON.stringify(table, null, 1), 'utf8')
  const states = isRecord(table.states) ? table.states : {}
  const trans = isRecord(table.trans) ? table.trans : {}
  return {
    exitCode: 0,
    output: `GEN_OK: states=${Object.keys(states).length} trans=${Object.keys(trans).length} `
      + `maxid=${String(table.maxid)} exceptions=${asArray(table.exceptions).length} -> ${args.out}`,
    data: table,
  }
}
