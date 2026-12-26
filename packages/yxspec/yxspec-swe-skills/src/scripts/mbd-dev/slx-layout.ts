/**
 * Simulink/Stateflow canvas layout and routing normalizer: unzip `.slx`,
 * apply block Position / line Points / Stateflow geometry transforms, verify
 * orthogonality/overlap/routing constraints, and repack the archive.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/mbd-dev/slx-layout
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  asArray,
  asRecord,
  clearElement,
  extractZip,
  formatG,
  getP,
  isDir,
  isRecord,
  iterElements,
  listDir,
  parsePythonAssignments,
  parseXml,
  pyRepr,
  pyRound,
  pyStr,
  readZipEntry,
  readZipEntries,
  removeElement,
  serializeXml,
  setP,
  subElement,
  writeZip,
} from './cli-io.ts'
import type { XmlElement, ZipEntry } from './cli-io.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** One block port-offset pair (input rows, output rows). */
type OffsetPair = [number[], number[]]
/** A 2D point. */
type Point2 = [number, number]

/** One canvas layout entry. */
type CanvasLayout = [string, Record<string, unknown>]

/** Normalized chart configuration entry. */
interface ChartConfig {
  xmlname: string
  states: Record<string, unknown>
  trans: Record<string, unknown>
  junctions: Record<string, unknown>
  maxid: unknown
  newTrans: Record<string, unknown>
}

const PORT_OFF: Readonly<Record<string, OffsetPair>> = {
  Inport: [[], [7]],
  Outport: [[7], []],
  Constant: [[], [7]],
  Logic: [[10, 30], [20]],
  Switch: [[10, 30, 50], [30]],
  From: [[], [10]],
  Goto: [[10], []],
  Demux: [[20], [20]],
  Terminator: [[9], []],
}

const PORT_NEAR_MAX_DEFAULT = 240.0
const CROSS_MIN_OVERLAP = 1.0
const ROW_TOLERANCE = 0.0
void ROW_TOLERANCE

const STATE = {
  canvasLayouts: [] as CanvasLayout[],
  branchPoints: {} as Record<string, unknown>,
  optionalRoutes: {} as Record<string, unknown>,
  optionalBranchRoutes: {} as Record<string, unknown>,
  subBranchRoutes: {} as Record<string, unknown>,
  portOffsetOverrides: {} as Record<string, unknown>,
  charts: [] as ChartConfig[],
  sfLayouts: {} as Record<string, unknown>,
  layoutUnits: [] as unknown[][],
  chartExceptions: {} as Record<string, unknown>,
  portNearMax: PORT_NEAR_MAX_DEFAULT,
  measuredOffsets: null as Map<string, OffsetPair> | null,
  measuredOffsetsFallback: null as Map<string, OffsetPair[]> | null,
  labelMeta: {} as Record<string, [number, number, string]>,
}

/** Raised for explicit engine exits with a process code and output lines. */
class EngineExit extends Error {
  readonly exitCode: number
  readonly lines: string[]

  constructor(exitCode: number, lines: string[], message?: string) {
    super(message ?? lines.join('\n'))
    this.name = 'EngineExit'
    this.exitCode = exitCode
    this.lines = lines
  }
}

/** Convert an unknown value into a numeric array. */
function numbers(value: unknown): number[] {
  return asArray(value).map(Number)
}

/** Convert an unknown value into a point pair. */
function point(value: unknown): Point2 {
  const arr = numbers(value)
  return [arr[0] ?? 0, arr[1] ?? 0]
}

/** Format a number with Python-style fixed digits. */
function fixed(value: number, digits = 0): string {
  return Number(value).toFixed(digits)
}

/** Format a coordinate like Python's `f'{v:g}'` or integer print. */
function fmtCoord(value: number): string {
  return Number.isInteger(value) ? String(Math.trunc(value)) : formatG(value)
}

/** Build a route map key matching Python tuple keys. */
function routeKey(left: unknown, right: unknown): string {
  return JSON.stringify([left, right])
}

/** Build a config dict key for a Python tuple. */
function tupleKey(values: unknown[]): string {
  return JSON.stringify(values)
}

/** Whether an element has a child with tag. */
function childByTag(element: XmlElement, tag: string): XmlElement | null {
  return element.children.find(child => child.tag === tag) ?? null
}

/** Whether a name belongs to a state Exception set for a chart. */
function exceptionsFor(cid: string): Set<unknown> {
  const value = STATE.chartExceptions[cid]
  if (Array.isArray(value)) return new Set(value)
  if (isRecord(value)) return new Set(Object.keys(value))
  return new Set()
}

/** Python-style substring strip helper. */
function stripChars(text: string, chars: string): string {
  let start = 0
  let end = text.length
  while (start < end && chars.includes(text[start] ?? '')) start++
  while (end > start && chars.includes(text[end - 1] ?? '')) end--
  return text.slice(start, end)
}

/**
 * Compute even port row offsets for subsystem/chart multi-port blocks.
 * @param nin - input port count.
 * @param nout - output port count.
 * @param h - block height.
 * @returns `[inputOffsets, outputOffsets]`.
 */
export function subOffsets(nin: number, nout: number, h: number): OffsetPair {
  const rows = (n: number): number[] => {
    if (n === 0) return []
    const p = h / n
    let pitch = pyRound(pyRound(p / 5.0) * 5)
    if (pitch * (n - 1) > h) {
      pitch = p
      const margin = pitch / 2.0
      return Array.from({ length: n }, (_, i) => pyRound(margin + i * pitch, 3))
    }
    const margin = (h - pitch * (n - 1)) / 2.0
    return Array.from({ length: n }, (_, i) => pyRound(margin + i * pitch, 3))
  }
  return [rows(nin), rows(nout)]
}

/**
 * Load measured port offsets from `ports.json`.
 * @param portsJson - `ports.json` path.
 * @returns primary `(name, nin, nout)` map and fallback `(name, w, h)` map.
 */
export function loadMeasuredOffsets(
  portsJson: string,
): [Map<string, OffsetPair>, Map<string, OffsetPair[]>] {
  if (!existsSync(portsJson)) return [new Map(), new Map()]
  const d: unknown = JSON.parse(readFileSync(portsJson, 'utf8'))
  let items: unknown[] = []
  if (isRecord(d)) {
    items = Array.isArray(d.blocks) ? d.blocks : []
  } else if (Array.isArray(d)) {
    items = d.filter(isRecord).map(entry => entry.blocks)
  }
  const out = new Map<string, OffsetPair>()
  const nameMap = new Map<string, OffsetPair[]>()
  for (const rawBlock of items) {
    if (!isRecord(rawBlock) || !('path' in rawBlock)) continue
    const block = rawBlock
    const p = numbers(block.position)
    const y1 = p[1] ?? 0
    const bsize: [number, number] = [pyRound((p[2] ?? 0) - (p[0] ?? 0), 1), pyRound((p[3] ?? 0) - (p[1] ?? 0), 1)]
    const offs = (value: unknown): number[] => {
      if (!Array.isArray(value) || value.length === 0) return []
      const list = typeof value[0] === 'number' ? [value] : value
      return list.map((entry) => {
        const arr = numbers(entry)
        return pyRound((arr[1] ?? 0) - y1, 3)
      })
    }
    const pathText = String(block.path)
    const name = stripChars(pathText.split('/').pop() ?? '', ' ')
    const inOff = offs(block.inports)
    const outOff = offs(block.outports)
    out.set(tupleKey([name, inOff.length, outOff.length]), [inOff, outOff])
    const sizeKey = tupleKey([name, bsize[0], bsize[1]])
    const existing = nameMap.get(sizeKey)
    if (existing) existing.push([inOff, outOff])
    else nameMap.set(sizeKey, [[inOff, outOff]])
  }
  return [out, nameMap]
}

/**
 * Load measured label metrics from `ports.json`.
 * @param portsJson - `ports.json` path.
 * @returns label metrics keyed by block name.
 */
export function loadLabelMeta(portsJson: string): Record<string, [number, number, string]> {
  const out: Record<string, [number, number, string]> = {}
  if (!existsSync(portsJson)) return out
  const d: unknown = JSON.parse(readFileSync(portsJson, 'utf8'))
  let items: unknown[] = []
  if (isRecord(d)) items = Array.isArray(d.blocks) ? d.blocks : []
  else if (Array.isArray(d)) items = d.filter(isRecord).map(entry => entry.blocks)
  for (const rawBlock of items) {
    if (!isRecord(rawBlock) || !('path' in rawBlock)) continue
    const block = rawBlock
    const name = stripChars(String(block.path).split('/').pop() ?? '', ' ')
    if ('label_w' in block && !(name in out)) {
      out[name] = [
        Number(block.label_w),
        Number(block.label_h),
        typeof block.name_location === 'string' ? block.name_location : 'bottom',
      ]
    }
  }
  return out
}

/** Compute a block's label rectangle. */
function labelRect(blk: Block): number[] | null {
  const nm = blk.elem.attrs.Name ?? ''
  const meta = STATE.labelMeta[nm.trim()]
  let tw: number
  let th: number
  let nl: string
  if (meta !== undefined) {
    [tw, th, nl] = meta
  } else {
    tw = pyRound(0.62 * 10 * nm.length)
    th = 14
    nl = 'bottom'
  }
  if (blk.pos === null) return null
  const x1 = blk.pos[0] ?? 0
  const y1 = blk.pos[1] ?? 0
  const x2 = blk.pos[2] ?? 0
  const y2 = blk.pos[3] ?? 0
  const cx = (x1 + x2) / 2.0
  const cy = (y1 + y2) / 2.0
  if (nl === 'bottom' || nl === 'inside-bottom') {
    return [cx - tw / 2, y2 + 4, cx + tw / 2, y2 + 4 + th]
  }
  if (nl === 'top' || nl === 'inside-top') return [cx - tw / 2, y1 - 4 - th, cx + tw / 2, y1 - 4]
  if (nl === 'left' || nl === 'inside-left') return [x1 - 4 - th, cy - tw / 2, x1 - 4, cy + tw / 2]
  if (nl === 'right' || nl === 'inside-right') return [x2 + 4, cy - tw / 2, x2 + 4 + th, cy + tw / 2]
  return null
}

/**
 * Parse a Simulink position list like `[x, y; x, y]`.
 * @param text - position text.
 * @returns parsed floating-point values.
 */
export function parsePos(text: string): number[] {
  const match = /\[([^\]]*)\]/.exec(text.trim())
  if (match === null) return []
  return splitValues(match[1] ?? '')
}

/** Split comma/semicolon-separated position values. */
function splitValues(body: string): number[] {
  const trimmed = body.trim()
  if (!trimmed) return []
  return trimmed.split(/[;,]\s*/).filter(item => item.trim().length > 0).map(Number)
}

/**
 * Format a Simulink position list.
 * @param vals - coordinate values.
 * @returns position text.
 */
export function fmtPos(vals: readonly number[]): string {
  const parts = vals.map((value) => {
    if (Number.isInteger(value)) return String(Math.trunc(value))
    const fixed3 = value.toFixed(3).replace(/0+$/, '').replace(/\.$/, '')
    return fixed3
  })
  return `[${parts.join(', ')}]`
}

/**
 * Format a Stateflow space-separated array.
 * @param vals - values.
 * @returns bracketed text.
 */
export function fmtSf(vals: readonly number[]): string {
  return `[${vals.map(value => formatG(value)).join(' ')}]`
}

/**
 * Format relative line points as a MATLAB point matrix.
 * @param pts - relative offsets.
 * @returns point matrix text.
 */
export function fmtPoints(pts: readonly (readonly [number, number])[]): string {
  return `[${pts.map(([x, y]) => `${fmtCoord(x)}, ${fmtCoord(y)}`).join('; ')}]`
}

/** One canvas block model. */
class Block {
  readonly sid: string
  readonly type: string
  readonly elem: XmlElement
  readonly nin: number
  readonly nout: number
  readonly hasPc: boolean
  pos: number[] | null = null

  constructor(sid: string, type: string, elem: XmlElement, nin: number, nout: number, hasPc: boolean) {
    this.sid = sid
    this.type = type
    this.elem = elem
    this.nin = nin
    this.nout = nout
    this.hasPc = hasPc
  }

  /** Resolve this block's port row offsets. */
  portOffsets(): OffsetPair {
    if (this.pos === null) throw new Error(`block ${this.sid} has no position`)
    const h = (this.pos[3] ?? 0) - (this.pos[1] ?? 0)
    const name = (this.elem.attrs.Name ?? '').trim()
    if (Object.keys(STATE.portOffsetOverrides).length > 0) {
      const w = pyRound((this.pos[2] ?? 0) - (this.pos[0] ?? 0), 1)
      const mo0 = STATE.portOffsetOverrides[tupleKey([name, w, h])]
      if (mo0 !== undefined) return normalizeOffsets(mo0)
    }
    if (STATE.measuredOffsets !== null) {
      const w = pyRound((this.pos[2] ?? 0) - (this.pos[0] ?? 0), 1)
      const roundedH = pyRound((this.pos[3] ?? 0) - (this.pos[1] ?? 0), 1)
      let mo: OffsetPair | null = null
      const fallback = STATE.measuredOffsetsFallback
      if (!this.hasPc && fallback !== null && fallback.size > 0) {
        const candidates = fallback.get(tupleKey([name, w, roundedH]))
        if (candidates !== undefined) {
          const first = candidates[0]
          if (first === undefined) mo = null
          else {
            mo = first
            let matched = false
            for (const candidate of candidates) {
              if ((this.type === 'Inport' && (candidate[1]?.length ?? 0) > 0)
                || (this.type === 'Outport' && (candidate[0]?.length ?? 0) > 0)) {
                mo = candidate
                matched = true
                break
              }
            }
            if (!matched) mo = first
          }
        }
      }
      if (mo === null) {
        mo = STATE.measuredOffsets.get(tupleKey([name, this.nin, this.nout])) ?? null
      }
      if (mo === null && fallback !== null && fallback.size > 0 && this.hasPc) {
        const fallbackValue = fallback.get(tupleKey([name, w, roundedH]))
        if (fallbackValue !== undefined) mo = fallbackValue[0] ?? null
      }
      if (mo !== null) return mo
    }
    if (this.type === 'Logic') {
      const IN = [10, 30, 50, 70]
      return [this.nin <= IN.length ? IN.slice(0, this.nin) : subOffsets(this.nin, this.nout, h)[0], [20]]
    }
    if (this.type in PORT_OFF) {
      const value = PORT_OFF[this.type]
      if (value !== undefined) return [value[0], value[1]]
    }
    if (this.type === 'S-Function') {
      const value = STATE.sfLayouts[tupleKey([this.nin, this.nout])]
      if (value === undefined) {
        throw new Error(
          `no SF port layout for nin=${this.nin} nout=${this.nout}`
          + '（配置模块 SF_LAYO通用 未定义）',
        )
      }
      return normalizeOffsets(value)
    }
    if (['SubSystem', 'BusSelector', 'UnitDelay', 'RelationalOperator',
      'DataTypeConversion', 'Merge', 'DiscreteIntegrator', 'Mux'].includes(this.type)) {
      return subOffsets(this.nin, this.nout, h)
    }
    throw new Error(`no port rule for ${this.type}`)
  }

  /** Absolute input port coordinate (zero-based index). */
  inPos(k: number): Point2 {
    const off = this.portOffsets()[0][k] ?? 0
    if (this.pos === null) throw new Error('no pos')
    return [(this.pos[0] ?? 0) - 15, (this.pos[1] ?? 0) + off]
  }

  /** Absolute output port coordinate (zero-based index). */
  outPos(k: number): Point2 {
    const off = this.portOffsets()[1][k] ?? 0
    if (this.pos === null) throw new Error('no pos')
    return [(this.pos[2] ?? 0) + 5, (this.pos[1] ?? 0) + off]
  }
}

/** Normalize an unknown offset pair value. */
function normalizeOffsets(value: unknown): OffsetPair {
  const arr = asArray(value)
  return [numbers(arr[0]), numbers(arr[1])]
}

/** One canvas (system XML) model. */
class Canvas {
  readonly root: XmlElement
  readonly branchMap: Record<string, unknown>
  readonly optRoutes: Record<string, unknown>
  readonly optBranchRoutes: Record<string, unknown>
  readonly subBranchRoutes: Record<string, unknown>
  private readonly subIdx = new Map<string, number>()
  readonly blocks = new Map<string, Block>()
  readonly lines: XmlElement[] = []

  constructor(
    xmlPath: string,
    branchMap?: Record<string, unknown>,
    optRoutes?: Record<string, unknown>,
    optBranchRoutes?: Record<string, unknown>,
    subBranchRoutes?: Record<string, unknown>,
  ) {
    this.root = parseXmlFile(xmlPath)
    this.branchMap = branchMap ?? {}
    this.optRoutes = optRoutes ?? {}
    this.optBranchRoutes = optBranchRoutes ?? {}
    this.subBranchRoutes = subBranchRoutes ?? {}
    for (const b of this.root.children.filter(child => child.tag === 'Block')) {
      const sid = b.attrs.SID ?? ''
      const pc = childByTag(b, 'PortCounts')
      let nin: number
      let nout: number
      if (pc !== null) {
        nin = Number.parseInt(pc.attrs.in ?? '0', 10)
        nout = Number.parseInt(pc.attrs.out ?? '0', 10)
      } else {
        const bt = b.attrs.BlockType ?? ''
        if (bt === 'RelationalOperator') [nin, nout] = [2, 1]
        else if (['UnitDelay', 'DataTypeConversion', 'Abs', 'Sqrt', 'Sum'].includes(bt)) [nin, nout] = [1, 1]
        else if (['Constant', 'Ground'].includes(bt)) [nin, nout] = [0, 1]
        else if (bt === 'Inport') [nin, nout] = [0, 1]
        else if (bt === 'Outport') [nin, nout] = [1, 0]
        else [nin, nout] = [0, 0]
      }
      const blk = new Block(sid, b.attrs.BlockType ?? '', b, nin, nout, pc !== null)
      const pp = getP(b, 'Position')
      if (pp !== null) blk.pos = parsePos(pp.text ?? '')
      this.blocks.set(sid, blk)
    }
    for (const line of this.root.children.filter(child => child.tag === 'Line')) {
      this.lines.push(line)
    }
  }

  /** Apply target positions to blocks and write Position elements. */
  applyPositions(layout: Record<string, unknown>): void {
    for (const [sid, rawPos] of Object.entries(layout)) {
      const block = this.blocks.get(sid)
      if (block === undefined) throw new Error(`no block ${sid}`)
      const pos = numbers(rawPos)
      block.pos = pos
      setP(block.elem, 'Position', fmtPos(pos))
    }
  }

  /** Resolve a `SID#in:3` / `SID#out:1` reference to absolute coordinates. */
  portOf(sidPort: string): Point2 | null {
    const hash = sidPort.indexOf('#')
    const sid = hash < 0 ? sidPort : sidPort.slice(0, hash)
    const port = hash < 0 ? '' : sidPort.slice(hash + 1)
    const block = this.blocks.get(sid)
    if (block === undefined) return null
    const colon = port.indexOf(':')
    const kind = colon < 0 ? port : port.slice(0, colon)
    const idx = Number.parseInt(colon < 0 ? '1' : port.slice(colon + 1), 10) - 1
    if (kind === 'in') return block.inPos(idx)
    return block.outPos(idx)
  }

  /** Recursively route one branch line. */
  private routeBranch(bch: XmlElement, origin: Point2, srcText: string): void {
    const bdst = getP(bch, 'Dst')
    let bpts = getP(bch, 'Points')
    if (bdst === null) {
      const idx = this.subIdx.get(srcText) ?? 0
      this.subIdx.set(srcText, idx + 1)
      const sbrRaw = this.subBranchRoutes[srcText]
      const sbr = Array.isArray(sbrRaw) ? sbrRaw : []
      const routeRaw = sbr[idx]
      const route = Array.isArray(routeRaw) ? routeRaw.map(item => point(item)) : null
      if (route !== null) {
        if (bpts === null) {
          bpts = subElement(bch, 'P')
          bpts.attrs.Name = 'Points'
        }
        bpts.text = fmtPoints(route)
        const last = route[route.length - 1] ?? [0, 0]
        origin = [origin[0] + last[0], origin[1] + last[1]]
      } else if (bpts !== null) {
        const seq = parsePos(bpts.text ?? '')
        origin = [
          origin[0] + (seq[seq.length - 2] ?? 0),
          origin[1] + (seq[seq.length - 1] ?? 0),
        ]
      }
      for (const sub of bch.children.filter(child => child.tag === 'Branch')) {
        this.routeBranch(sub, origin, srcText)
      }
      return
    }
    const dpos = this.portOf(bdst.text ?? '')
    if (dpos === null) return
    const bdx = dpos[0] - origin[0]
    const bdy = dpos[1] - origin[1]
    const brtRaw = this.optBranchRoutes[routeKey(srcText, bdst.text ?? '')]
    let ptsTxt: string
    if (Array.isArray(brtRaw)) {
      ptsTxt = fmtPoints(brtRaw.map(item => point(item)))
    } else if (bdy === 0) {
      ptsTxt = fmtPoints([[bdx, 0]])
    } else if (Math.abs(bdy) >= 30) {
      ptsTxt = fmtPoints([[0, bdy], [bdx, 0]])
    } else if (bdx !== 0) {
      ptsTxt = fmtPoints([[0, bdy], [bdx, 0]])
    } else {
      throw new Error(`cannot route branch ${srcText}->${bdst.text ?? ''} dx=${bdx} dy=${bdy}`)
    }
    if (bpts === null) {
      bpts = subElement(bch, 'P')
      bpts.attrs.Name = 'Points'
    }
    bpts.text = ptsTxt
  }

  /** Rewrite all line Points orthogonally. */
  rewriteLines(): void {
    for (const line of this.lines) {
      const src = getP(line, 'Src')
      const dst = getP(line, 'Dst')
      if (src === null) continue
      const srcPos = this.portOf(src.text ?? '')
      if (srcPos === null) continue
      const branches = line.children.filter(child => child.tag === 'Branch')
      if (branches.length > 0) {
        const br = this.branchMap[src.text ?? '']
        if (br === undefined) continue
        let bp: Point2
        if (Array.isArray(br) && br.length === 2 && Array.isArray(br[0])) {
          bp = point(br[0])
          const route = asArray(br[1]).map(item => point(item))
          setP(line, 'Points', fmtPoints(route))
        } else {
          bp = point(br)
          setP(line, 'Points', fmtPoints([[bp[0] - srcPos[0], bp[1] - srcPos[1]]]))
        }
        if (dst !== null) removeElement(line, dst)
        for (const bch of branches) this.routeBranch(bch, bp, src.text ?? '')
        continue
      }
      if (dst === null) continue
      const dpos = this.portOf(dst.text ?? '')
      if (dpos === null) continue
      const dx = dpos[0] - srcPos[0]
      const dy = dpos[1] - srcPos[1]
      const ptsElem = getP(line, 'Points')
      const opt = this.optRoutes[routeKey(src.text ?? '', dst.text ?? '')]
      if (Array.isArray(opt)) {
        setP(line, 'Points', fmtPoints(opt.map(item => point(item))))
      } else if (dy === 0) {
        if (ptsElem !== null) removeElement(line, ptsElem)
      } else if (Math.abs(dx) >= 8) {
        setP(line, 'Points', fmtPoints([[0, dy], [dx, 0]]))
      } else {
        throw new Error(
          `cannot route ${src.text ?? ''}->${dst.text ?? ''} dx=${dx} dy=${dy} `
          + '（端口直连零容差：须调整源/目标块 Position 或状态框尺寸使 dy==0 后重跑）',
        )
      }
    }
  }
}

/** Parse an XML file into a DOM. */
function parseXmlFile(path: string): XmlElement {
  return parseXml(readFileSync(path, 'utf8'))
}

/**
 * Load a project layout config Python module (literal assignments only).
 * @param configPath - config path.
 * @param options - legacy mode and output sink.
 */
export function loadConfig(
  configPath: string,
  options: { legacy?: boolean; sink?: (line: string) => void } = {},
): void {
  const legacy = options.legacy ?? false
  const full = resolve(configPath)
  if (!existsSync(full)) {
    throw new Error(
      `布局配置不存在: ${full}\n`
      + '（用法: slx_layout.py <in.slx> <out.slx> --config=<布局数据表.py>）',
    )
  }
  const source = readFileSync(full, 'utf8')
  const parsed = parsePythonAssignments(source)
  const normalizedLines = source.split(String.fromCharCode(10))
  for (const rawLine of normalizedLines) {
    const line = rawLine.endsWith(String.fromCharCode(13)) ? rawLine.slice(0, -1) : rawLine
    const trimmed = line.trim()
    if (!trimmed.startsWith('from ')) continue
    const parts = trimmed.split(' ').filter(part => part.length > 0)
    if (parts.length < 4 || parts[2] !== 'import') continue
    const moduleName = parts[1] ?? ''
    const modulePath = join(dirname(full), moduleName + '.py')
    if (!existsSync(modulePath)) continue
    try {
      const imported = parsePythonAssignments(readFileSync(modulePath, 'utf8'))
      const importClause = trimmed.slice(trimmed.indexOf(' import ') + ' import '.length)
      for (const spec of importClause.split(',')) {
        const name = spec.trim().split(' ')[0] ?? ''
        if (name && !(name in parsed) && name in imported) parsed[name] = imported[name]
      }
      for (const [key, value] of Object.entries(imported)) {
        if (!(key in parsed)) parsed[key] = value
      }
    } catch (_error) {
      // Unparseable sibling imports leave that module names unavailable.
      void _error
    }
  }
  const pick = (name: string, alias?: string): unknown => {
    if (name in parsed) return parsed[name]
    if (alias !== undefined && alias in parsed) return parsed[alias]
    throw new Error(`配置模块缺 ${name}: ${full}`)
  }
  for (const name of ['BRANCH_POINTS', 'OPTIONAL_ROUTES', 'OPTIONAL_BRANCH_ROUTES',
    'SUB_BRANCH_ROUTES', 'PORT_OFFSET_OVERRIDES', 'CHARTS', 'LAYOUT_UNITS']) {
    if (!(name in parsed)) throw new Error(`配置模块缺 ${name}: ${full}`)
  }
  const canvasRaw = pick('CANVAS_LAYOUTS', 'CANVAS_LAYO通用')
  const sfRaw = pick('SF_LAYOUTS', 'SF_LAYO通用')
  STATE.canvasLayouts = asArray(canvasRaw).map((entry) => {
    const items = asArray(entry)
    return [String(items[0] ?? ''), isRecord(items[1]) ? items[1] : {}] as CanvasLayout
  })
  STATE.branchPoints = asRecord(parsed.BRANCH_POINTS)
  STATE.optionalRoutes = asRecord(parsed.OPTIONAL_ROUTES)
  STATE.optionalBranchRoutes = asRecord(parsed.OPTIONAL_BRANCH_ROUTES)
  STATE.subBranchRoutes = asRecord(parsed.SUB_BRANCH_ROUTES)
  STATE.portOffsetOverrides = asRecord(parsed.PORT_OFFSET_OVERRIDES)
  STATE.charts = asArray(parsed.CHARTS).map((entry) => {
    const items = asArray(entry)
    return {
      xmlname: String(items[0] ?? ''),
      states: isRecord(items[1]) ? items[1] : {},
      trans: isRecord(items[2]) ? items[2] : {},
      junctions: isRecord(items[3]) ? items[3] : {},
      maxid: items[4],
      newTrans: items.length > 5 && isRecord(items[5]) ? items[5] : {},
    }
  })
  STATE.sfLayouts = asRecord(sfRaw)
  STATE.layoutUnits = asArray(parsed.LAYOUT_UNITS).map(entry => asArray(entry))
  STATE.chartExceptions = asRecord(parsed.CHART_EXCEPTIONS ?? {})
  const near = 'PORT_NEAR_MAX' in parsed ? Number(parsed.PORT_NEAR_MAX) : 240.0
  STATE.portNearMax = Number.isFinite(near) ? near : 240.0
  const extra = legacy ? '' : `、端口就近上限 ${formatG(STATE.portNearMax)}px`
  options.sink?.(
    `布局配置加载: ${full}（画布 ${STATE.canvasLayouts.length}、图表 ${STATE.charts.length}、`
    + `单元 ${STATE.layoutUnits.length}、例外 ${Object.keys(STATE.chartExceptions).length}${extra}）`,
  )
}

/**
 * Resolve a `--only` unit list into a set of XML paths.
 * @param only - comma-separated unit keys or null.
 * @param sink - output sink.
 * @returns allowed XML path set or null for all units.
 */
export function onlyUnits(only: string | null, sink?: (line: string) => void): Set<string> | null {
  if (!only) return null
  const keys = new Set(only.split(',').map(key => key.trim()).filter(key => key.length > 0))
  const known = new Map<string, string>()
  for (const unit of STATE.layoutUnits) {
    if (typeof unit[0] === 'string') known.set(unit[0], String(unit[1] ?? ''))
  }
  const missing = [...keys].filter(key => !known.has(key)).sort()
  if (missing.length > 0) {
    const lines = [
      `未知单元 key: ${missing.join(', ')}`,
      `可用单元: ${[...known.keys()].sort().join(', ')}`,
    ]
    throw new EngineExit(1, lines)
  }
  sink?.(`逐单元模式(--only): ${[...keys].sort().join(', ')}`)
  return new Set([...keys].map(key => known.get(key) ?? ''))
}

/**
 * Apply configured block positions and line routes to system XML files.
 * @param workdir - extracted archive directory.
 * @param only - allowed XML path set or null.
 * @param sink - output sink.
 */
export function applySystems(
  workdir: string,
  only: Set<string> | null = null,
  sink?: (line: string) => void,
): void {
  for (const [xmlpath, layout] of STATE.canvasLayouts) {
    if (only !== null && !only.has(xmlpath)) continue
    const full = join(workdir, xmlpath)
    const cv = new Canvas(
      full,
      STATE.branchPoints,
      STATE.optionalRoutes,
      STATE.optionalBranchRoutes,
      STATE.subBranchRoutes,
    )
    cv.applyPositions(layout)
    cv.rewriteLines()
    writeFileSync(full, serializeXml(cv.root, true), 'utf8')
    sink?.(`  变换 ${xmlpath}`)
  }
}

/**
 * Insert a blank second line after a state name (idempotent).
 * @param label - state label text.
 * @returns updated label.
 */
export function insertTitleGap(label: string): string {
  const lines = label.split('\n')
  if (lines.length >= 2 && lines[1] !== '') {
    return [lines[0] ?? '', '', ...lines.slice(1)].join('\n')
  }
  return label
}

/**
 * Format an eight-element intersection code.
 * @param vals - code values.
 * @returns bracketed text.
 */
export function fmtInt8(vals: readonly number[]): string {
  return `[${vals.map(value => formatG(value)).join(' ')}]`
}

/**
 * Rewrite one Stateflow chart XML according to config geometry.
 * @param xmlpath - chart XML path.
 * @param states - state geometry map.
 * @param trans - transition geometry map.
 * @param junctions - optional fold junction map.
 * @param maxid - optional high-water mark.
 * @param newTrans - optional new transition map.
 * @param sink - output sink.
 */
export function rewriteChart(
  xmlpath: string,
  states: Record<string, unknown>,
  trans: Record<string, unknown>,
  junctions: Record<string, unknown> | null = null,
  maxid: unknown = null,
  newTrans: Record<string, unknown> | null = null,
  sink?: (line: string) => void,
): void {
  const match = /chart_(\d+)\.xml$/.exec(xmlpath)
  const subviewer = match !== null ? match[1] ?? null : null
  const root = parseXmlFile(xmlpath)
  for (const st of iterElements(root, 'state')) {
    const ssid = st.attrs.SSID ?? ''
    if (ssid in states) {
      setP(st, 'position', fmtSf(numbers(states[ssid])))
      const lp = getP(st, 'labelString')
      if (lp !== null && lp.text) setP(st, 'labelString', insertTitleGap(lp.text))
    }
  }
  let children = childByTag(root, 'Children')
  if (children === null) children = subElement(root, 'Children')
  const junIds = new Set<string>()
  for (const jOld of iterElements(children, 'junction')) {
    junIds.add(jOld.attrs.SSID ?? '')
    removeChild(children, jOld)
  }
  for (const trOld of iterElements(children, 'transition')) {
    const ssid = trOld.attrs.SSID ?? ''
    if (ssid in trans || (newTrans !== null && ssid in newTrans)) continue
    const refs: string[] = []
    for (const s of trOld.children.filter(child => child.tag === 'src' || child.tag === 'dst')) {
      const ssidP = getP(s, 'SSID')
      if (ssidP !== null) refs.push(ssidP.text ?? '')
    }
    if (refs.some(ref => junIds.has(ref))) removeChild(children, trOld)
  }
  const makeP = (parent: XmlElement, name: string, text: string): void => {
    const p = subElement(parent, 'P')
    p.attrs.Name = name
    p.text = text
  }
  const makeJunction = (jid: unknown, jpos: unknown): void => {
    const [jx, jy] = point(jpos)
    const junc = subElement(children, 'junction', { SSID: String(jid) })
    makeP(junc, 'position', `[${formatG(jx)} ${formatG(jy)} 7]`)
    if (subviewer !== null) makeP(junc, 'subviewer', subviewer)
    makeP(junc, 'type', 'CONNECTIVE_JUNCTION')
  }
  const makeSplitTran = (
    tid2: unknown,
    jsrc: unknown,
    jsrcInt: number[],
    jdst: unknown,
    jdstInt: number[],
    mid: number[],
    limits: number[],
  ): void => {
    const t2 = subElement(children, 'transition', { SSID: String(tid2) })
    makeP(t2, 'fontSize', '12')
    const s2 = subElement(t2, 'src')
    makeP(s2, 'SSID', String(jsrc))
    makeP(s2, 'intersection', fmtInt8(jsrcInt))
    const d2 = subElement(t2, 'dst')
    makeP(d2, 'SSID', String(jdst))
    makeP(d2, 'intersection', fmtInt8(jdstInt))
    makeP(t2, 'midPoint', fmtSf([mid[0] ?? 0, mid[1] ?? 0]))
    makeP(t2, 'dataLimits', fmtSf(limits))
    if (subviewer !== null) makeP(t2, 'subviewer', subviewer)
    const sl2 = subElement(t2, 'slide')
    makeP(sl2, 'sticky', 'BOTH_STICK')
  }
  for (const [tid, rawNcfg] of Object.entries(newTrans ?? {})) {
    if (!isRecord(rawNcfg)) continue
    const ncfg = rawNcfg
    const t2 = subElement(children, 'transition', { SSID: String(tid) })
    makeP(t2, 'fontSize', '12')
    if (ncfg.text) makeP(t2, 'labelString', String(ncfg.text))
    if (ncfg.label) makeP(t2, 'labelPosition', fmtSf(numbers(ncfg.label)))
    const s2 = subElement(t2, 'src')
    makeP(s2, 'SSID', String(ncfg.src_sid))
    makeP(s2, 'intersection', fmtInt8(numbers(ncfg.src_int)))
    const d2 = subElement(t2, 'dst')
    makeP(d2, 'SSID', String(ncfg.dst_sid))
    makeP(d2, 'intersection', fmtInt8(numbers(ncfg.dst_int)))
    const mid = numbers(ncfg.mid)
    makeP(t2, 'midPoint', fmtSf([mid[0] ?? 0, mid[1] ?? 0]))
    makeP(t2, 'dataLimits', fmtSf(numbers(ncfg.limits)))
    if (ncfg.eo !== null && ncfg.eo !== undefined) makeP(t2, 'executionOrder', String(ncfg.eo))
    if (subviewer !== null) makeP(t2, 'subviewer', subviewer)
    const sl2 = subElement(t2, 'slide')
    makeP(sl2, 'sticky', 'BOTH_STICK')
  }
  for (const rawJcfg of Object.values(junctions ?? {})) {
    if (!isRecord(rawJcfg)) continue
    makeJunction(rawJcfg.jid, rawJcfg.j)
  }
  for (const tr of iterElements(root, 'transition')) {
    const ssid = tr.attrs.SSID ?? ''
    if (!(ssid in trans)) continue
    const rawT = trans[ssid]
    if (!isRecord(rawT)) continue
    const t = rawT
    const src = childByTag(tr, 'src')
    if (src !== null && t.src_int) {
      if (t.src_junc !== null && t.src_junc !== undefined
        || t.src_state !== null && t.src_state !== undefined) {
        const sidValue = t.src_junc !== null && t.src_junc !== undefined ? t.src_junc : t.src_state
        const ssup = getP(src, 'SSID')
        if (ssup !== null && ssup.text !== String(sidValue)) ssup.text = String(sidValue)
      }
      setP(src, 'intersection', fmtInt8(numbers(t.src_int)))
    }
    const dst = childByTag(tr, 'dst')
    if (t.chain) {
      const segs = asArray(t.segs).map(seg => asArray(seg))
      const jids = asArray(t.jids)
      const tids2 = asArray(t.tids2)
      const jpos = asArray(t.jpos)
      for (let index = 0; index < Math.min(jids.length, jpos.length); index++) {
        makeJunction(jids[index], jpos[index])
      }
      if (segs.length > 0) {
        const seg0 = segs[0] ?? []
        if (dst !== null) {
          clearElement(dst)
          makeP(dst, 'SSID', String(jids[0]))
          makeP(dst, 'intersection', fmtInt8(numbers(seg0[1])))
        }
        const mid0 = numbers(seg0[2])
        setP(tr, 'midPoint', fmtSf([mid0[0] ?? 0, mid0[1] ?? 0]))
        setP(tr, 'dataLimits', fmtSf(numbers(seg0[3])))
      }
      if (t.label) setP(tr, 'labelPosition', fmtSf(numbers(t.label)))
      for (let k = 1; k < segs.length; k++) {
        const seg = segs[k] ?? []
        makeSplitTran(
          tids2[k - 1],
          jids[k - 1],
          numbers(seg[0]),
          k === segs.length - 1 ? t.dst_state : jids[k],
          numbers(seg[1]),
          numbers(seg[2]),
          numbers(seg[3]),
        )
      }
    } else if (t.fold) {
      const jc = isRecord(junctions) && isRecord(junctions[ssid]) ? junctions[ssid] : null
      if (dst !== null && jc !== null) {
        clearElement(dst)
        makeP(dst, 'SSID', String(jc.jid))
        makeP(dst, 'intersection', fmtInt8(numbers(t.jdst_int)))
      }
      const mid1 = numbers(t.mid1)
      setP(tr, 'midPoint', fmtSf([mid1[0] ?? 0, mid1[1] ?? 0]))
      const srcInt = numbers(t.src_int)
      const jdstInt = numbers(t.jdst_int)
      setP(tr, 'dataLimits', fmtSf(bb([srcInt[4] ?? 0, srcInt[5] ?? 0], [jdstInt[4] ?? 0, jdstInt[5] ?? 0])))
      if (t.label) setP(tr, 'labelPosition', fmtSf(numbers(t.label)))
      if (jc !== null) {
        const jsrcInt = numbers(t.jsrc_int)
        const dstInt = numbers(t.dst_int)
        makeSplitTran(
          jc.tid2,
          jc.jid,
          jsrcInt,
          t.dst_state,
          dstInt,
          numbers(t.mid),
          bb([jsrcInt[4] ?? 0, jsrcInt[5] ?? 0], [dstInt[4] ?? 0, dstInt[5] ?? 0]),
        )
      }
    } else {
      if (dst !== null && t.dst_int !== undefined) {
        setP(dst, 'intersection', fmtInt8(numbers(t.dst_int)))
        if (t.dst_state) {
          const dss = getP(dst, 'SSID')
          if (dss !== null && dss.text !== String(t.dst_state)) dss.text = String(t.dst_state)
        }
      }
      if (t.mid) {
        const mid = numbers(t.mid)
        setP(tr, 'midPoint', fmtSf([mid[0] ?? 0, mid[1] ?? 0]))
      }
      if (t.limits) setP(tr, 'dataLimits', fmtSf(numbers(t.limits)))
      if (t.label) setP(tr, 'labelPosition', fmtSf(numbers(t.label)))
    }
    const slide = childByTag(tr, 'slide')
    if (slide !== null) {
      const mode = getP(slide, 'mode')
      if (t.curve && !(t.fold || t.chain)) {
        if (mode === null) {
          const m = subElement(slide, 'P')
          m.attrs.Name = 'mode'
          m.text = 'MIRROR_SLIDE'
        }
      } else if (mode !== null) {
        removeElement(slide, mode)
      }
    }
  }
  if (maxid) {
    const hwm = getP(root, 'ssIdHighWaterMark')
    if (hwm !== null) hwm.text = String(maxid)
  }
  writeFileSync(xmlpath, serializeXml(root, true), 'utf8')
  sink?.(`  变换 ${xmlpath}`)
}

/** Remove a child from the tree by searching the provided parent (or its own parent). */
function removeChild(parent: XmlElement, child: XmlElement): void {
  if (child.parent === parent) removeElement(parent, child)
  else if (child.parent !== null) removeElement(child.parent, child)
}

/**
 * Compute a `dataLimits` bounding box with padding.
 * @param p1 - first endpoint.
 * @param p2 - second endpoint.
 * @param pad - padding (default 2.4).
 * @returns `[x1, x2, y1, y2]`.
 */
export function bb(p1: readonly [number, number], p2: readonly [number, number], pad = 2.4): number[] {
  return [
    Math.min(p1[0], p2[0]) - pad,
    Math.max(p1[0], p2[0]) + pad,
    Math.min(p1[1], p2[1]) - pad,
    Math.max(p1[1], p2[1]) + pad,
  ]
}

/**
 * Apply configured chart rewrites.
 * @param workdir - extracted archive directory.
 * @param only - allowed XML path set or null.
 * @param sink - output sink.
 */
export function applyCharts(
  workdir: string,
  only: Set<string> | null = null,
  sink?: (line: string) => void,
): void {
  for (const chart of STATE.charts) {
    if (only !== null && !only.has(chart.xmlname)) continue
    rewriteChart(
      join(workdir, chart.xmlname),
      chart.states,
      chart.trans,
      chart.junctions,
      chart.maxid,
      chart.newTrans,
      sink,
    )
  }
}

/** Whether a point lies inside any state rectangle. */
function pointInStates(pointValue: Point2, stateEntries: Array<readonly [string, number[]]>): string | null {
  for (const [sid, r] of stateEntries) {
    if ((r[0] ?? 0) <= pointValue[0] && pointValue[0] <= (r[0] ?? 0) + (r[2] ?? 0)
      && (r[1] ?? 0) <= pointValue[1] && pointValue[1] <= (r[1] ?? 0) + (r[3] ?? 0)) {
      return sid
    }
  }
  return null
}

/**
 * Verify block overlap, spacing, routing orthogonality, and crossing rules.
 * @param workdir - extracted archive directory.
 * @param only - allowed XML path set or null.
 * @param legacy - use the older (pre-R-01) verification rules.
 * @param sink - output sink.
 * @returns problem strings.
 */
function verifySystems(
  workdir: string,
  only: Set<string> | null = null,
  legacy = false,
  _sink?: (line: string) => void,
): string[] {
  const problems: string[] = []
  for (const [xmlpath] of STATE.canvasLayouts) {
    if (only !== null && !only.has(xmlpath)) continue
    const cv = new Canvas(join(workdir, xmlpath))
    // 1) same-level block overlap + horizontal spacing >= 40px
    for (const [sid, b] of cv.blocks) {
      if (b.pos === null) continue
      for (const [sid2, b2] of cv.blocks) {
        if (sid === sid2 || b2.pos === null) continue
        const [x1, y1, x2, y2] = b.pos
        const [a1, c1, a2, c2] = b2.pos
        if (b.type === b2.type && (b.type === 'Inport' || b.type === 'Outport')) {
          if ((x1 ?? 0) < (a2 ?? 0) && (a1 ?? 0) < (x2 ?? 0)
            && (y1 ?? 0) < (c2 ?? 0) && (c1 ?? 0) < (y2 ?? 0)) {
            problems.push(`${xmlpath}: 端口卡重叠 ${sid} x ${sid2}`)
          }
          continue
        }
        if ((x1 ?? 0) < (a2 ?? 0) && (a1 ?? 0) < (x2 ?? 0)
          && (y1 ?? 0) < (c2 ?? 0) && (c1 ?? 0) < (y2 ?? 0)) {
          problems.push(`${xmlpath}: 块重叠 ${sid} ${b.type} x ${sid2} ${b2.type}`)
        } else if ((y1 ?? 0) < (c2 ?? 0) && (c1 ?? 0) < (y2 ?? 0)) {
          const dx = Math.max((x1 ?? 0) - (a2 ?? 0), (a1 ?? 0) - (x2 ?? 0), 0)
          if (dx < 40) {
            problems.push(
              `${xmlpath}: 模块横向间距 ${fixed(dx)}px<40 ${sid} ${b.type} x ${sid2} ${b2.type}`,
            )
          }
        }
        for (const [blk, other] of [[b, b2], [b2, b]] as const) {
          if (blk.nin + blk.nout === 0 || blk.pos === null || other.pos === null) continue
          for (let k = 0; k < blk.nin; k++) {
            const [px, py] = blk.inPos(k)
            if (!((other.pos[1] ?? 0) <= py && py <= (other.pos[3] ?? 0))) continue
            const d = Math.max((other.pos[0] ?? 0) - px, px - (other.pos[2] ?? 0), 0)
            if (d < 40) {
              problems.push(
                `${xmlpath}: 模块-端口横向间距 ${fixed(d)}px<40 ${sid}端口 x ${sid2} ${b2.type}`,
              )
            }
          }
          for (let k = 0; k < blk.nout; k++) {
            const [px, py] = blk.outPos(k)
            if (!((other.pos[1] ?? 0) <= py && py <= (other.pos[3] ?? 0))) continue
            const d = Math.max((other.pos[0] ?? 0) - px, px - (other.pos[2] ?? 0), 0)
            if (d < 40) {
              problems.push(
                `${xmlpath}: 模块-端口横向间距 ${fixed(d)}px<40 ${sid}端口 x ${sid2} ${b2.type}`,
              )
            }
          }
        }
      }
    }
    if (!legacy) {
      // 1b) R-01 port-card proximity to directly connected blocks.
      const conn = new Map<string, Set<string>>()
      const addConn = (left: string, right: string): void => {
        const set = conn.get(left)
        if (set) set.add(right)
        else conn.set(left, new Set([right]))
      }
      for (const line of cv.lines) {
        for (const [sref, dref] of lineEdges(line)) {
          const sSid = sref.split('#')[0] ?? ''
          const dSid = dref.split('#')[0] ?? ''
          if (sSid === dSid) continue
          addConn(sSid, dSid)
          addConn(dSid, sSid)
        }
      }
      for (const [sid, b] of cv.blocks) {
        if ((b.type !== 'Inport' && b.type !== 'Outport') || b.pos === null) continue
        const gaps: Array<[number, Block]> = []
        for (const oid of conn.get(sid) ?? []) {
          const ob = cv.blocks.get(oid)
          if (ob === undefined || ob.pos === null || ob.type === 'Inport' || ob.type === 'Outport') continue
          gaps.push([manhattanGap(b.pos, ob.pos), ob])
        }
        if (gaps.length === 0) continue
        let best = gaps[0]
        if (best === undefined) continue
        for (const candidate of gaps) {
          if (candidate[0] < best[0]) best = candidate
        }
        const [g, ob] = best
        if (g > STATE.portNearMax) {
          problems.push(
            `${xmlpath}: 端口卡远离连接块 ${fixed(g)}px>${formatG(STATE.portNearMax)} `
            + `${sid} ${b.type} x ${ob.sid} ${ob.type}`,
          )
        }
      }
    }
    // 2) line orthogonality + aligned tail + crossing
    for (const line of cv.lines) {
      const src = getP(line, 'Src')
      if (src === null) continue
      const sp = cv.portOf(src.text ?? '')
      if (sp === null) continue
      const pts = getP(line, 'Points')
      const seq: Point2[] = [sp]
      if (pts !== null) {
        const values = parsePos(pts.text ?? '')
        for (let i = 0; i + 1 < values.length; i += 2) {
          seq.push([(seq[seq.length - 1]?.[0] ?? 0) + (values[i] ?? 0), (seq[seq.length - 1]?.[1] ?? 0) + (values[i + 1] ?? 0)])
        }
      }
      const dst = getP(line, 'Dst')
      if (dst !== null) {
        const dp = cv.portOf(dst.text ?? '')
        const last = seq[seq.length - 1]
        if (dp !== null && (last === undefined || dp[0] !== last[0] || dp[1] !== last[1])) {
          seq.push(dp)
        }
      }
      for (let i = 0; i + 1 < seq.length; i++) {
        const [ax, ay] = seq[i] ?? [0, 0]
        const [bx, by] = seq[i + 1] ?? [0, 0]
        if (Math.abs(ax - bx) > 0.5 && Math.abs(ay - by) > 0.5) {
          problems.push(`${xmlpath}: 斜线段 ${src.text ?? ''} (${ax},${ay})->(${bx},${by})`)
        }
      }
      const dstD = getP(line, 'Dst')
      if (dstD !== null && line.children.every(child => child.tag !== 'Branch')
        && !(routeKey(src.text ?? '', dstD.text ?? '') in STATE.optionalRoutes)) {
        const dpD = cv.portOf(dstD.text ?? '')
        if (dpD !== null) {
          const dy = dpD[1] - sp[1]
          let l2ok = false
          if (seq.length >= 2) {
            let nTurn = 0
            let vCnt = 0
            let lastDir = 0
            let nSeg = 0
            let shapeOk = true
            for (let i = 0; i + 1 < seq.length; i++) {
              const [ax, ay] = seq[i] ?? [0, 0]
              const [bx, by] = seq[i + 1] ?? [0, 0]
              const ddx = bx - ax
              const ddy = by - ay
              if (Math.abs(ddx) > 0.5 && Math.abs(ddy) > 0.5) {
                shapeOk = false
                break
              }
              let d: number
              if (Math.abs(ddx) > 0.5) d = 1
              else if (Math.abs(ddy) > 0.5) {
                d = 2
                vCnt++
              } else continue
              nSeg++
              if (nSeg > 1 && d !== lastDir) nTurn++
              lastDir = d
            }
            const lastH = Math.abs((seq[seq.length - 1]?.[0] ?? 0) - (seq[seq.length - 2]?.[0] ?? 0)) > 0.5
            l2ok = shapeOk && vCnt >= 1 && nTurn <= 2 && lastH
          }
          if (Math.abs(dy) > 0.5 && !l2ok) {
            const kind = pts === null ? '零存点→渲染斜线' : '含 Points 台阶'
            problems.push(
              `${xmlpath}: 端口直连错位 ${src.text ?? ''}->${dstD.text ?? ''} `
              + `dy=${fixed(dy)}px 直连须 L0 dy==0（挪块/调尺寸归零或登记显式路由；当前: ${kind}）`,
            )
          }
        }
      }
      const branches = line.children.filter(child => child.tag === 'Branch')
      if (branches.length > 0) {
        const checkBranch = (bch: XmlElement, origin: Point2): void => {
          const bdst2 = getP(bch, 'Dst')
          const bpts2 = getP(bch, 'Points')
          if (bdst2 === null) {
            let nextOrigin = origin
            if (bpts2 !== null) {
              const s2 = parsePos(bpts2.text ?? '')
              nextOrigin = [
                origin[0] + (s2[s2.length - 2] ?? 0),
                origin[1] + (s2[s2.length - 1] ?? 0),
              ]
            }
            for (const sub of bch.children.filter(child => child.tag === 'Branch')) {
              checkBranch(sub, nextOrigin)
            }
            return
          }
          const bseq: Point2[] = [origin]
          if (bpts2 !== null) {
            const values = parsePos(bpts2.text ?? '')
            for (let i = 0; i + 1 < values.length; i += 2) {
              bseq.push([
                (bseq[bseq.length - 1]?.[0] ?? 0) + (values[i] ?? 0),
                (bseq[bseq.length - 1]?.[1] ?? 0) + (values[i + 1] ?? 0),
              ])
            }
          }
          const dp = cv.portOf(bdst2.text ?? '')
          if (dp !== null) bseq.push(dp)
          for (let i = 0; i + 1 < bseq.length; i++) {
            const [ax, ay] = bseq[i] ?? [0, 0]
            const [bx, by] = bseq[i + 1] ?? [0, 0]
            if (Math.abs(ax - bx) > 0.5 && Math.abs(ay - by) > 0.5) {
              problems.push(
                `${xmlpath}: 分支斜线段 ${src.text ?? ''}->${bdst2.text ?? ''} (${ax},${ay})->(${bx},${by})`,
              )
            }
          }
        }
        const lastSeq = seq[seq.length - 1]
        const bpOrigin: Point2 = pts !== null ? lastSeq ?? sp : sp
        for (const bch of branches) checkBranch(bch, bpOrigin)
      }
      if (legacy) {
        for (let i = 0; i + 1 < seq.length; i++) {
          const [ax, ay] = seq[i] ?? [0, 0]
          const [bx, by] = seq[i + 1] ?? [0, 0]
          for (const [sid, b] of cv.blocks) {
            if (b.pos === null) continue
            const rects: Array<[number[], string]> = [[b.pos, '块']]
            const lr = labelRect(b)
            if (lr !== null) rects.push([lr, '标签'])
            for (const [rect, kind] of rects) {
              const [rx1, ry1, rx2, ry2] = rect
              if (Math.abs(ay - by) < 0.5) {
                if ((ry1 ?? 0) < ay && ay < (ry2 ?? 0)
                  && (rx1 ?? 0) < Math.min(ax, bx) && Math.max(ax, bx) < (rx2 ?? 0)) {
                  problems.push(`${xmlpath}: 线 ${src.text ?? ''} 穿过${kind} ${sid} ${b.type}`)
                }
              } else if (Math.abs(ax - bx) < 0.5) {
                if ((rx1 ?? 0) < ax && ax < (rx2 ?? 0)
                  && (ry1 ?? 0) < Math.min(ay, by) && Math.max(ay, by) < (ry2 ?? 0)) {
                  problems.push(`${xmlpath}: 垂直线 ${src.text ?? ''} 穿过${kind} ${sid} ${b.type}`)
                }
              }
            }
          }
        }
      }
    }
    if (!legacy) {
      // 2b) unified block/label crossing check over all segments.
      const rects: Array<[number[], string, string, string]> = []
      for (const [sid, b] of cv.blocks) {
        if (b.pos === null) continue
        rects.push([b.pos, '块', sid, b.type])
        const lr = labelRect(b)
        if (lr !== null) rects.push([lr, '标签', sid, b.type])
      }
      for (const line of cv.lines) {
        const srcp = getP(line, 'Src')
        if (srcp === null) continue
        for (const [p, q] of lineSegments(line, cv)) {
          for (const [r, kind, sid, btype] of rects) {
            const ov = segRectOverlap(p, q, r)
            if (ov > CROSS_MIN_OVERLAP) {
              problems.push(
                `${xmlpath}: 线 ${srcp.text ?? ''} 穿过${kind} ${sid} ${btype} 交叠${fixed(ov)}px`,
              )
            }
          }
        }
      }
    }
    if (legacy) {
      // 3) branch segment orthogonality + crossing (legacy branch map path).
      for (const line of cv.lines) {
        const src = getP(line, 'Src')
        if (src === null) continue
        const branches = line.children.filter(child => child.tag === 'Branch')
        if (branches.length === 0) continue
        const br = cv.branchMap[src.text ?? '']
        if (br === undefined) continue
        for (const bch of branches) {
          const bdst = getP(bch, 'Dst')
          const bpts = getP(bch, 'Points')
          if (bdst === null || bpts === null) continue
          const bseq: Point2[] = [point(br)]
          const values = parsePos(bpts.text ?? '')
          for (let i = 0; i + 1 < values.length; i += 2) {
            bseq.push([
              (bseq[bseq.length - 1]?.[0] ?? 0) + (values[i] ?? 0),
              (bseq[bseq.length - 1]?.[1] ?? 0) + (values[i + 1] ?? 0),
            ])
          }
          const dpos = cv.portOf(bdst.text ?? '')
          if (dpos !== null) bseq.push(dpos)
          for (let i = 0; i + 1 < bseq.length; i++) {
            const [ax, ay] = bseq[i] ?? [0, 0]
            const [bx, by] = bseq[i + 1] ?? [0, 0]
            if (Math.abs(ax - bx) > 0.5 && Math.abs(ay - by) > 0.5) {
              problems.push(
                `${xmlpath}: 分支斜线段 ${src.text ?? ''}->${bdst.text ?? ''} (${ax},${ay})->(${bx},${by})`,
              )
            }
          }
          for (const [sid, b] of cv.blocks) {
            if (b.pos === null) continue
            const rects: Array<[number[], string]> = [[b.pos, '块']]
            const lr = labelRect(b)
            if (lr !== null) rects.push([lr, '标签'])
            for (let i = 0; i + 1 < bseq.length; i++) {
              const [ax, ay] = bseq[i] ?? [0, 0]
              const [bx, by] = bseq[i + 1] ?? [0, 0]
              for (const [rect, kind] of rects) {
                const [rx1, ry1, rx2, ry2] = rect
                if (Math.abs(ay - by) < 0.5) {
                  if ((ry1 ?? 0) < ay && ay < (ry2 ?? 0)
                    && (rx1 ?? 0) < Math.min(ax, bx) && Math.max(ax, bx) < (rx2 ?? 0)) {
                    problems.push(
                      `${xmlpath}: 分支线 ${src.text ?? ''}->${bdst.text ?? ''} 穿过${kind} ${sid} ${b.type}`,
                    )
                  }
                } else if (Math.abs(ax - bx) < 0.5) {
                  if ((rx1 ?? 0) < ax && ax < (rx2 ?? 0)
                    && (ry1 ?? 0) < Math.min(ay, by) && Math.max(ay, by) < (ry2 ?? 0)) {
                    problems.push(
                      `${xmlpath}: 分支垂直线 ${src.text ?? ''}->${bdst.text ?? ''} 穿过${kind} ${sid} ${b.type}`,
                    )
                  }
                }
              }
            }
          }
        }
      }
    }
  }
  return problems
}

/**
 * Manhattan gap between two rectangles.
 * @param a - rectangle `[x1,y1,x2,y2]`.
 * @param b - rectangle `[x1,y1,x2,y2]`.
 * @returns gap distance.
 */
export function manhattanGap(a: readonly number[], b: readonly number[]): number {
  const dx = Math.max((b[0] ?? 0) - (a[2] ?? 0), (a[0] ?? 0) - (b[2] ?? 0), 0.0)
  const dy = Math.max((b[1] ?? 0) - (a[3] ?? 0), (a[1] ?? 0) - (b[3] ?? 0), 0.0)
  return dx + dy
}

/**
 * Directed overlap length of an orthogonal segment and a rectangle.
 * @param p - segment start.
 * @param q - segment end.
 * @param r - rectangle `[x1,y1,x2,y2]`.
 * @returns overlap length (0 when disjoint or tangent).
 */
export function segRectOverlap(p: Point2, q: Point2, r: readonly number[]): number {
  const [x1, y1] = p
  const [x2, y2] = q
  const rx1 = r[0] ?? 0
  const ry1 = r[1] ?? 0
  const rx2 = r[2] ?? 0
  const ry2 = r[3] ?? 0
  if (Math.abs(y1 - y2) < 0.5) {
    if (!(ry1 < y1 && y1 < ry2)) return 0.0
    return Math.max(0.0, Math.min(Math.max(x1, x2), rx2) - Math.max(Math.min(x1, x2), rx1))
  }
  if (Math.abs(x1 - x2) < 0.5) {
    if (!(rx1 < x1 && x1 < rx2)) return 0.0
    return Math.max(0.0, Math.min(Math.max(y1, y2), ry2) - Math.max(Math.min(y1, y2), ry1))
  }
  return 0.0
}

/**
 * Expand a Line element into absolute orthogonal segments including nested branches.
 * @param line - line element.
 * @param cv - canvas providing port coordinates.
 * @returns segment list.
 */
export function lineSegments(line: XmlElement, cv: Canvas): Array<[Point2, Point2]> {
  const srcp = getP(line, 'Src')
  if (srcp === null || !srcp.text) return []
  const sp = cv.portOf(srcp.text)
  if (sp === null) return []
  const segs: Array<[Point2, Point2]> = []
  const walk = (node: XmlElement, origin: Point2): void => {
    let cur = origin
    const pts = getP(node, 'Points')
    if (pts !== null) {
      const vals = parsePos(pts.text ?? '')
      for (let i = 0; i + 1 < vals.length; i += 2) {
        const nxt: Point2 = [cur[0] + (vals[i] ?? 0), cur[1] + (vals[i + 1] ?? 0)]
        segs.push([cur, nxt])
        cur = nxt
      }
    }
    const d = getP(node, 'Dst')
    if (d !== null && d.text) {
      const dp = cv.portOf(d.text)
      if (dp !== null && (dp[0] !== cur[0] || dp[1] !== cur[1])) segs.push([cur, dp])
    }
    for (const br of node.children.filter(child => child.tag === 'Branch')) walk(br, cur)
  }
  walk(line, sp)
  return segs
}

/**
 * Expand a Line element into `[srcRef, dstRef]` edges across nested branches.
 * @param line - line element.
 * @returns edge reference pairs.
 */
export function lineEdges(line: XmlElement): Array<[string, string]> {
  const src = getP(line, 'Src')
  if (src === null || !src.text) return []
  const out: Array<[string, string]> = []
  const walk = (node: XmlElement): void => {
    const dst = getP(node, 'Dst')
    if (dst !== null && dst.text) out.push([src.text ?? '', dst.text])
    for (const br of node.children.filter(child => child.tag === 'Branch')) walk(br)
  }
  walk(line)
  return out
}

/** Segment-to-point distance helper matching verify_charts. */
function segLineDist(seg: readonly number[], jx: number, jy: number): number {
  const ax0 = seg[0] ?? 0
  const ay0 = seg[1] ?? 0
  const bx0 = seg[2] ?? 0
  const by0 = seg[3] ?? 0
  if (Math.abs(ay0 - by0) < 0.5) {
    if (Math.min(ax0, bx0) <= jx && jx <= Math.max(ax0, bx0)) return Math.abs(jy - ay0)
    return Math.hypot(Math.min(Math.abs(jx - ax0), Math.abs(jx - bx0)), Math.abs(jy - ay0))
  }
  if (Math.abs(ax0 - bx0) < 0.5) {
    if (Math.min(ay0, by0) <= jy && jy <= Math.max(ay0, by0)) return Math.abs(jx - ax0)
    return Math.hypot(Math.abs(jx - ax0), Math.min(Math.abs(jy - ay0), Math.abs(jy - by0)))
  }
  const vx = bx0 - ax0
  const vy = by0 - ay0
  let tt = ((jx - ax0) * vx + (jy - ay0) * vy) / (vx * vx + vy * vy)
  tt = Math.max(0.0, Math.min(1.0, tt))
  return Math.hypot(jx - (ax0 + tt * vx), jy - (ay0 + tt * vy))
}

/**
 * Verify Stateflow chart geometry invariants.
 * @param workdir - extracted archive directory.
 * @param only - allowed XML path set or null.
 * @param sink - warning sink.
 * @returns problem strings.
 */
export function verifyCharts(
  workdir: string,
  only: Set<string> | null = null,
  sink?: (line: string) => void,
): string[] {
  const problems: string[] = []
  const charts: ChartConfig[] = []
  for (const chart of STATE.charts) {
    if (only !== null && !only.has(chart.xmlname)) continue
    charts.push(chart)
  }
  for (const chart of charts) {
    const xmlpath = join(workdir, chart.xmlname)
    const states = chart.states
    const trans = chart.trans
    const junctions = chart.junctions
    const newTrans = chart.newTrans
    const cid = basename(xmlpath).replace('chart_', '').replace('.xml', '')
    const stateEntries = Object.entries(states).map(
      ([sid, rect]) => [sid, numbers(rect)] as readonly [string, number[]],
    )
    const transEntries = Object.entries(trans)

    // Collinear/overlap and junction clearance checks on transition segments.
    const allSegsp: number[][] = []
    const segOwner: string[] = []
    for (const [tid, rawT] of transEntries) {
      if (!isRecord(rawT)) continue
      const t = rawT
      if (t.src_none || t.curve) continue
      if (t.chain) {
        for (const seg of asArray(t.segs)) {
          const s8 = numbers(asArray(seg)[0])
          const d8 = numbers(asArray(seg)[1])
          allSegsp.push([s8[4] ?? 0, s8[5] ?? 0, d8[4] ?? 0, d8[5] ?? 0])
          segOwner.push(tid)
        }
      } else {
        const srcInt = numbers(t.src_int)
        const dstInt = numbers(t.dst_int)
        allSegsp.push([srcInt[4] ?? 0, srcInt[5] ?? 0, dstInt[4] ?? 0, dstInt[5] ?? 0])
        segOwner.push(tid)
      }
    }
    for (let i = 0; i < allSegsp.length; i++) {
      for (let k = i + 1; k < allSegsp.length; k++) {
        const a = allSegsp[i]
        const b = allSegsp[k]
        if (a === undefined || b === undefined) continue
        if (Math.abs((a[1] ?? 0) - (a[3] ?? 0)) < 0.5 && Math.abs((b[1] ?? 0) - (b[3] ?? 0)) < 0.5
          && Math.abs((a[1] ?? 0) - (b[1] ?? 0)) < 0.5
          && Math.min(a[0] ?? 0, b[0] ?? 0) - Math.max(a[2] ?? 0, b[2] ?? 0) > 0.5) {
          problems.push(
            `${xmlpath}: 线共线(水平 y=${fixed(a[1] ?? 0)}) 重叠 `
            + `${fixed(Math.max(a[0] ?? 0, b[0] ?? 0))}..${fixed(Math.min(a[2] ?? 0, b[2] ?? 0))}`,
          )
        }
        if (Math.abs((a[0] ?? 0) - (a[2] ?? 0)) < 0.5 && Math.abs((b[0] ?? 0) - (b[2] ?? 0)) < 0.5
          && Math.abs((a[0] ?? 0) - (b[0] ?? 0)) < 0.5
          && Math.min(a[1] ?? 0, b[1] ?? 0) - Math.max(a[3] ?? 0, b[3] ?? 0) > 0.5) {
          problems.push(
            `${xmlpath}: 线共线(垂直 x=${fixed(a[0] ?? 0)}) 重叠 `
            + `${fixed(Math.max(a[1] ?? 0, b[1] ?? 0))}..${fixed(Math.min(a[3] ?? 0, b[3] ?? 0))}`,
          )
        }
      }
    }
    for (const [i, seg] of allSegsp.entries()) {
      for (const [tid2, rawT2] of transEntries) {
        if (!isRecord(rawT2)) continue
        if (tid2 === segOwner[i]) continue
        for (const rawJp of asArray(rawT2.jpos)) {
          if (!Array.isArray(rawJp)) continue
          const jp = numbers(rawJp)
          const jx = jp[0] ?? 0
          const jy = jp[1] ?? 0
          const d = segLineDist(seg, jx, jy)
          if (d < 7) {
            problems.push(
              `${xmlpath}: 线(${fixed(seg[0] ?? 0)},${fixed(seg[1] ?? 0)})-`
              + `(${fixed(seg[2] ?? 0)},${fixed(seg[3] ?? 0)}) `
              + `距结点(${fixed(jx)},${fixed(jy)}) ${fixed(d, 1)}px<7`,
            )
          }
        }
      }
    }

    let labeled = new Set<string>()
    try {
      const rr = parseXmlFile(xmlpath)
      for (const tr of iterElements(rr, 'transition')) {
        const ssid = tr.attrs.SSID
        if (!ssid) continue
        const hasLabel = iterElements(tr).some(
          element => element.tag.endsWith('labelString') && (element.text ?? '').trim().length > 0,
        )
        if (hasLabel) labeled.add(ssid)
      }
    } catch (_error) {
      labeled = new Set<string>()
    }
    for (const [ss0, rawT0] of transEntries) {
      if (!isRecord(rawT0)) continue
      const t0 = rawT0
      if (labeled.has(ss0) && !t0.label) {
        problems.push(
          `${xmlpath}: T${ss0} 配置缺 label 键（原图带标签转移——标签未随锚点重排，§4-7 联动条款）`,
        )
        continue
      }
      if (!t0.label) continue
      let sa: number[]
      let sb: number[]
      if (t0.chain) {
        const seg0 = asArray(asArray(t0.segs)[0])
        sa = numbers(seg0[0])
        sb = numbers(seg0[1])
      } else {
        sa = numbers(t0.src_int)
        sb = numbers(t0.dst_int)
      }
      const label = numbers(t0.label)
      const lx = label[0] ?? 0
      const ly = label[1] ?? 0
      const lw = label[2] ?? 0
      const lh = label[3] ?? 0
      const seg0 = [sa[4] ?? 0, sa[5] ?? 0, sb[4] ?? 0, sb[5] ?? 0]
      const samples: Point2[] = [
        [lx, ly], [lx + lw, ly], [lx, ly + lh], [lx + lw, ly + lh], [lx + lw / 2, ly + lh / 2],
      ]
      const dmin = Math.min(...samples.map(([x2, y2]) => segLineDist(seg0, x2, y2)))
      if (!(dmin >= 6.0 && dmin <= 21.0)) {
        const cid2 = basename(xmlpath).replace('chart_', '').replace('.xml', '')
        if (!exceptionsFor(cid2).has(ss0)) {
          problems.push(
            `${xmlpath}: T${ss0} 标签距所属段 ${fixed(dmin, 1)}px 超 [6,20] `
            + `(label=${fixed(lx, 1)},${fixed(ly, 1)}; seg (${pyStr(sa[4])}, ${pyStr(sa[5])})`
            + `->(${pyStr(sb[4])}, ${pyStr(sb[5])}))`,
          )
        }
      }
    }

    let rt: XmlElement | null = null
    try {
      rt = parseXmlFile(xmlpath)
    } catch (_error) {
      rt = null
    }
    const hwmE = rt !== null ? getP(rt, 'ssIdHighWaterMark') : null
    if (hwmE !== null) {
      const si: number[] = []
      for (const element of iterElements(rt as XmlElement)) {
        const ssid = element.attrs.SSID
        if (ssid !== undefined && /^\d+$/.test(ssid)) si.push(Number.parseInt(ssid, 10))
      }
      if (si.length > 0) {
        const maxSi = Math.max(...si)
        const hwmValue = Number.parseInt(hwmE.text ?? '0', 10)
        if (maxSi > hwmValue) {
          problems.push(
            `${xmlpath}: SSID 高水位 ${hwmValue} < 实际最高 ${maxSi}`
            + '（加载即报"零 SSID 对象"，须提高 maxid）',
          )
        }
      }
    }
    if (hwmE !== null && rt !== null) {
      const trXml = iterElements(rt, 'transition').length
      const jnXml = iterElements(rt, 'junction').length
      let mmXml = 0
      for (const p of iterElements(rt, 'P')) {
        if (p.attrs.Name === 'mode' && (p.text ?? '') === 'MIRROR_SLIDE') mmXml++
      }
      let mmExpect = 0
      for (const rawT of Object.values(trans)) {
        if (isRecord(rawT) && rawT.curve) mmExpect++
      }
      const idsAll: string[] = []
      for (const element of iterElements(rt)) {
        const ssid = element.attrs.SSID
        if (ssid !== undefined && /^\d+$/.test(ssid)) idsAll.push(ssid)
      }
      const counts = new Map<string, number>()
      for (const id of idsAll) counts.set(id, (counts.get(id) ?? 0) + 1)
      const dup = [...counts.entries()].filter(([, count]) => count > 1).map(([id]) => id).sort()
      if (dup.length > 0) {
        problems.push(`${xmlpath}: SSID 重复 ${pyRepr(dup)}（loadhierarchy 将断言崩溃）`)
      }
      const mids: number[] = []
      try {
        const mrt = parseXmlFile(join(workdir, 'simulink', 'stateflow', 'machine.xml'))
        for (const element of iterElements(mrt)) {
          const id = element.attrs.id
          if (id !== undefined && /^\d+$/.test(id)) mids.push(Number.parseInt(id, 10))
        }
      } catch (_error) {
        // Missing machine.xml leaves the machine-id list empty.
        void _error
      }
      const chartDir = join(workdir, 'simulink', 'stateflow')
      if (isDir(chartDir)) {
        for (const name of listDir(chartDir)) {
          if (!/^chart_\d+\.xml$/.test(name)) continue
          try {
            const crt = parseXmlFile(join(chartDir, name))
            const cidRoot = crt.attrs.id
            if (cidRoot !== undefined && /^\d+$/.test(cidRoot)) {
              mids.push(Number.parseInt(cidRoot, 10))
            }
          } catch (_error) {
            // Unreadable chart XML contributes no root id.
            void _error
          }
        }
      }
      const midsSet = new Set(mids)
      const hitm = [...new Set(idsAll.map(value => Number.parseInt(value, 10)).filter(value => midsSet.has(value)))].sort((a, b) => a - b)
      if (hitm.length > 0) {
        problems.push(
          `${xmlpath}: SSID 与 machine 级冲突 ${pyRepr(hitm)}（machine 级 id=${pyRepr(mids)}）`,
        )
      }
      for (const element of iterElements(rt)) {
        if (element.tag !== 'state' && element.tag !== 'junction') continue
        const pp = getP(element, 'position')
        if (pp === null || pp.text === null) continue
        const pn = stripChars(pp.text, '[] ').trim().split(/\s+/).map(Number)
        if (pn.some(value => Number.isNaN(value)) || pn.length < 2) continue
        let mnx = pn[0] ?? 0
        let mny = pn[1] ?? 0
        if (element.tag === 'junction') {
          mnx = (pn[0] ?? 0) - (pn[2] ?? 0)
          mny = (pn[1] ?? 0) - (pn[2] ?? 0)
        }
        const mn = Math.min(mnx, mny)
        if (mn < 0) {
          problems.push(
            `${xmlpath}: ${element.tag} SSID=${element.attrs.SSID ?? ''} `
            + `负坐标越界 min=(${fixed(mnx)},${fixed(mny)})<0 `
            + `(SKILL-LAY-002 §2.1-8 屋顶约束 R-05, position=${pp.text})`,
          )
        } else if (mn < 10) {
          sink?.(
            `[warn] ${xmlpath}: ${element.tag} SSID=${element.attrs.SSID ?? ''} `
            + `近上/左边缘 min=(${fixed(mnx)},${fixed(mny)})∈[0,10) (R-05 边距)`,
          )
        }
      }
      let cfgTr = Object.keys(trans).length
      for (const rawT of Object.values(trans)) {
        if (isRecord(rawT)) cfgTr += asArray(rawT.tids2).length
      }
      cfgTr += Object.keys(newTrans).length
      let cfgJ = Object.keys(junctions).length
      for (const rawT of Object.values(trans)) {
        if (isRecord(rawT)) cfgJ += asArray(rawT.jpos).length
      }
      if (trXml !== cfgTr) {
        problems.push(
          `${xmlpath}: 写后不一致 transition 元素 ${trXml} != 期望 ${cfgTr}`
          + '（rewrite 未生效——交付物保真性失败）',
        )
      }
      if (jnXml !== cfgJ) {
        problems.push(`${xmlpath}: 写后不一致 junction 元素 ${jnXml} != 期望 ${cfgJ}`)
      }
      if (mmXml !== mmExpect) {
        problems.push(
          `${xmlpath}: MIRROR_SLIDE ${mmXml} 条 != 设计声明 curve ${mmExpect} 条`
          + '（曲线仅限引擎限制兜底并登记）',
        )
      }
    }

    // §2.1-x orientation policy.
    if (stateEntries.length > 0) {
      const minSy = Math.min(...stateEntries.map(([, rect]) => rect[1] ?? 0))
      const minSb = Math.min(...stateEntries.map(([, rect]) => (rect[1] ?? 0) + (rect[3] ?? 0)))
      if (minSy < 10) {
        problems.push(
          `${xmlpath}: 图面惯例-状态未贴顶（min_y=${fixed(minSy)}<10，§2.1-x-1）`,
        )
      }
      let defSid: string | null = null
      let defDst: number[] | null = null
      for (const [s0, rawT0] of transEntries) {
        if (isRecord(rawT0) && rawT0.src_none && rawT0.dst_int) {
          defSid = s0
          defDst = numbers(rawT0.dst_int)
          break
        }
      }
      void defDst
      for (const [s0, rawT0] of transEntries) {
        if (!isRecord(rawT0)) continue
        if (defSid !== null && s0 === defSid) continue
        const t0 = rawT0
        const elems: number[][] = []
        if (t0.chain) {
          for (const seg of asArray(t0.segs)) {
            const parts = asArray(seg)
            elems.push(numbers(parts[0]), numbers(parts[1]))
          }
        } else if (!t0.src_none) {
          elems.push(numbers(t0.src_int), numbers(t0.dst_int))
        }
        const inBand = (e: number[]): boolean => {
          for (const [, rect] of stateEntries) {
            if ((rect[1] ?? 0) - 2 <= (e[5] ?? 0) && (e[5] ?? 0) <= (rect[1] ?? 0) + (rect[3] ?? 0) + 2
              && (rect[0] ?? 0) - 460 <= (e[4] ?? 0) && (e[4] ?? 0) <= (rect[0] ?? 0) + (rect[2] ?? 0) + 460) {
              return true
            }
          }
          return false
        }
        for (const e of elems) {
          if ((e[5] ?? 0) < minSy + 2 && !inBand(e)) {
            problems.push(
              `${xmlpath}: T${s0} 转移线在状态行上方（元素 y=${fixed(e[5] ?? 0)} `
              + `< 状态顶 ${fixed(minSy)}+2，§2.1-x-2/3）`,
            )
          }
          if ((e[5] ?? 0) < minSb - 2 && !inBand(e)) {
            problems.push(
              `${xmlpath}: T${s0} 走廊未在状态下方（元素 y=${fixed(e[5] ?? 0)} `
              + `< 状态底缘 ${fixed(minSb)}-2，§2.1-x-2）`,
            )
          }
          if (Math.abs((e[5] ?? 0) - minSy) <= 2 && e[0] === 1 && e[1] === 0 && e[2] === -1) {
            problems.push(
              `${xmlpath}: T${s0} 非豁免线顶缘接入 [1 0 -1]（§2.1-x-5 主线应底缘 [3 0 1]）`,
            )
          }
        }
      }
    }

    // State overlap.
    for (let i = 0; i < stateEntries.length; i++) {
      for (let j = i + 1; j < stateEntries.length; j++) {
        const left = stateEntries[i]
        const right = stateEntries[j]
        if (left === undefined || right === undefined) continue
        const [s1, r1] = left
        const [s2, r2] = right
        if ((r1[0] ?? 0) < (r2[0] ?? 0) + (r2[2] ?? 0) && (r2[0] ?? 0) < (r1[0] ?? 0) + (r1[2] ?? 0)
          && (r1[1] ?? 0) < (r2[1] ?? 0) + (r2[3] ?? 0) && (r2[1] ?? 0) < (r1[1] ?? 0) + (r1[3] ?? 0)) {
          problems.push(`${xmlpath}: 状态重叠 ${s1} x ${s2}`)
        }
      }
    }

    // Junction circle overlap.
    const jy: Array<[string, number, number]> = []
    for (const [ss, rawT] of transEntries) {
      if (!isRecord(rawT)) continue
      for (const rawJp of asArray(rawT.jpos)) {
        const jp = numbers(rawJp)
        jy.push([ss, jp[0] ?? 0, jp[1] ?? 0])
      }
    }
    for (let i = 0; i < jy.length; i++) {
      for (let k = i + 1; k < jy.length; k++) {
        const left = jy[i]
        const right = jy[k]
        if (left === undefined || right === undefined) continue
        const d = Math.hypot(left[1] - right[1], left[2] - right[2])
        if (d < 14) {
          problems.push(
            `${xmlpath}: junction 重叠 T${left[0]}(${fixed(left[1])},${fixed(left[2])}) `
            + `x T${right[0]}(${fixed(right[1])},${fixed(right[2])}) d=${fixed(d, 1)}px`,
          )
        }
      }
    }

    let currentSsid = ''
    const edgePerp = (role: string, _label: string, int8: number[], other8: number[]): void => {
      const ax = int8[4] ?? 0
      const ay = int8[5] ?? 0
      const bx = other8[4] ?? 0
      const by = other8[5] ?? 0
      const hseg = Math.abs(bx - ax) >= Math.abs(by - ay)
      if (int8[0] === 1 || int8[0] === 3) {
        if (hseg) {
          problems.push(
            `${xmlpath}: T${currentSsid} ${role}段方向违规: 码 [${int8[0]}, ${int8[1]}, ${int8[2]}]`
            + `锚(${fixed(ax)},${fixed(ay)}) 出线水平——应为垂直（§11.1）`,
          )
        }
      } else if (int8[0] === 2 || int8[0] === 4) {
        if (!hseg) {
          problems.push(
            `${xmlpath}: T${currentSsid} ${role}段方向违规: 码 [${int8[0]}, ${int8[1]}, ${int8[2]}]`
            + `锚(${fixed(ax)},${fixed(ay)}) 出线垂直——应为水平（§11.1）`,
          )
        }
      }
    }
    const anchorEdgeProblem = (role: string, tag: string, int8: number[]): void => {
      const x = int8[4] ?? 0
      const y = int8[5] ?? 0
      for (const [st, r] of stateEntries) {
        const nearX1 = Math.abs(x - (r[0] ?? 0)) <= 2
          && (r[1] ?? 0) - 2 <= y && y <= (r[1] ?? 0) + (r[3] ?? 0) + 2
        const nearX2 = Math.abs(x - ((r[0] ?? 0) + (r[2] ?? 0))) <= 2
          && (r[1] ?? 0) - 2 <= y && y <= (r[1] ?? 0) + (r[3] ?? 0) + 2
        const nearY1 = Math.abs(y - (r[1] ?? 0)) <= 2
          && (r[0] ?? 0) - 2 <= x && x <= (r[0] ?? 0) + (r[2] ?? 0) + 2
        const nearY2 = Math.abs(y - ((r[1] ?? 0) + (r[3] ?? 0))) <= 2
          && (r[0] ?? 0) - 2 <= x && x <= (r[0] ?? 0) + (r[2] ?? 0) + 2
        if (!(nearX1 || nearX2 || nearY1 || nearY2)) continue
        if (int8[0] === 2 && int8[1] === 1 && nearX2) {
          // ok
        } else if (int8[0] === 4 && int8[1] === -1 && nearX1) {
          // ok
        } else if (int8[0] === 1 && int8[1] === 0 && nearY1) {
          // ok
        } else if (int8[0] === 3 && int8[1] === 0 && nearY2) {
          // ok
        } else {
          problems.push(
            `${xmlpath}: T${currentSsid} ${role}方向码与锚点边不符 `
            + `(${tag} 点(${fixed(x)},${fixed(y)}) 落在状态 ${st} `
            + `[${pyStr(r[0])}, ${pyStr(r[1])}, ${pyStr((r[0] ?? 0) + (r[2] ?? 0))}, `
            + `${pyStr((r[1] ?? 0) + (r[3] ?? 0))}] `
            + `的码 [${int8[0]}, ${int8[1]}, ${int8[2]}] 与边不符)`,
          )
        }
        break
      }
    }
    const juncSideOk = (
      pt8: number[],
      toward: number[],
      jx: number,
      jy: number,
    ): [boolean, string] => {
      const ax = toward[4] ?? 0
      const ay = toward[5] ?? 0
      const px = pt8[4] ?? 0
      const py = pt8[5] ?? 0
      const a = pt8[0]
      const b = pt8[1]
      const c = pt8[2]
      if (Math.abs(py - ay) > Math.abs(px - ax)) {
        if (py > ay) {
          return [
            a === 1 && b === 0 && c === -1 && Math.abs(py - (jy - 7)) <= 2,
            '上缘[1 0 -1]@y-7',
          ]
        }
        return [
          a === 3 && b === 0 && c === 1 && Math.abs(py - (jy + 7)) <= 2,
          '下缘[3 0 1]@y+7',
        ]
      }
      if (px > ax) {
        return [
          a === 4 && b === -1 && c === 0 && Math.abs(px - (jx - 7)) <= 2,
          '左缘[4 -1 0]@x-7',
        ]
      }
      return [
        a === 2 && b === 1 && c === 0 && Math.abs(px - (jx + 7)) <= 2,
        '右缘[2 1 0]@x+7',
      ]
    }

    for (const [ssid, rawT] of transEntries) {
      currentSsid = ssid
      if (!isRecord(rawT)) continue
      const t = rawT
      const exceptions = exceptionsFor(cid)
      if (t.chain) {
        const segs = asArray(t.segs).map((seg) => {
          const parts = asArray(seg)
          return {
            src: numbers(parts[0]),
            dst: numbers(parts[1]),
            mid: numbers(parts[2]),
            limits: numbers(parts[3]),
          }
        })
        const jpos = asArray(t.jpos).map(item => numbers(item))
        for (let k = 0; k < segs.length; k++) {
          const seg = segs[k]
          if (seg === undefined) continue
          const sx = seg.src[4] ?? 0
          const sy = seg.src[5] ?? 0
          const dx = seg.dst[4] ?? 0
          const dy = seg.dst[5] ?? 0
          const mx = seg.mid[0] ?? 0
          const my = seg.mid[1] ?? 0
          const cross = (mx - sx) * (dy - my) - (my - sy) * (dx - mx)
          if (Math.abs(cross) > 3) {
            problems.push(`${xmlpath}: T${ssid} 链段${k + 1}不共线 cross=${fixed(cross, 1)}`)
          }
          if (k > 0) {
            const jp = jpos[k - 1] ?? [0, 0]
            const jx = jp[0] ?? 0
            const jy = jp[1] ?? 0
            const d = Math.hypot(sx - jx, sy - jy)
            if (Math.abs(d - 7) > 2) {
              problems.push(
                `${xmlpath}: T${ssid} 链段${k + 1}起点距j${k}圆心${fixed(d, 1)}px≠7`,
              )
            }
            const [ok, want] = juncSideOk(seg.src, seg.dst, jx, jy)
            if (!ok) {
              problems.push(
                `${xmlpath}: T${ssid} 链段${k + 1}起点(j${k})方向/锚点错（应${want}，`
                + `实际码[${seg.src[0] ?? 0},${seg.src[1] ?? 0},${seg.src[2] ?? 0}]`
                + `@(${fixed(sx)},${fixed(sy)})）`,
              )
            }
          }
          if (k < segs.length - 1) {
            const jp = jpos[k] ?? [0, 0]
            const jx = jp[0] ?? 0
            const jy = jp[1] ?? 0
            const d = Math.hypot(dx - jx, dy - jy)
            if (Math.abs(d - 7) > 2) {
              problems.push(
                `${xmlpath}: T${ssid} 链段${k + 1}终点距j${k}圆心${fixed(d, 1)}px≠7`,
              )
            }
            const [ok, want] = juncSideOk(seg.dst, seg.src, jx, jy)
            if (!ok) {
              problems.push(
                `${xmlpath}: T${ssid} 链段${k + 1}终点(j${k})方向/锚点错（应${want}，`
                + `实际码[${seg.dst[0] ?? 0},${seg.dst[1] ?? 0},${seg.dst[2] ?? 0}]`
                + `@(${fixed(dx)},${fixed(dy)})）`,
              )
            }
          }
          const hitState = pointInStates([mx, my], stateEntries)
          if (hitState !== null) {
            problems.push(
              `${xmlpath}: T${ssid} 链段${k + 1} midPoint(${fixed(mx)},${fixed(my)}) 落在状态 ${hitState} 内`,
            )
          }
        }
        if (!t.src_none) {
          const srcInt = numbers(t.src_int)
          anchorEdgeProblem('src', pyStr(srcInt), srcInt)
          edgePerp('src', pyStr(srcInt), srcInt, segs[0]?.dst ?? [])
        }
        const lastSeg = segs[segs.length - 1]
        const dlast = lastSeg?.dst ?? []
        anchorEdgeProblem('dst', pyStr(dlast), dlast)
        edgePerp('dst', pyStr(dlast), dlast, lastSeg?.src ?? [])
        if (t.label) {
          const label = numbers(t.label)
          const lx = label[0] ?? 0
          const ly = label[1] ?? 0
          const lw = label[2] ?? 0
          const lh = label[3] ?? 0
          for (const [st, r] of stateEntries) {
            if (lx < (r[0] ?? 0) + (r[2] ?? 0) && (r[0] ?? 0) < lx + lw
              && ly < (r[1] ?? 0) + (r[3] ?? 0) && (r[1] ?? 0) < ly + lh) {
              if (!exceptions.has(ssid)) problems.push(`${xmlpath}: T${ssid} 标签压状态 ${st}`)
            }
          }
        }
        continue
      }
      if (t.fold) {
        const jcRaw = junctions[ssid]
        const jc = isRecord(jcRaw) ? jcRaw : null
        const jpos = jc !== null ? numbers(jc.j) : [0, 0]
        const jx = jpos[0] ?? 0
        const jy = jpos[1] ?? 0
        const srcInt = numbers(t.src_int)
        const jdstInt = numbers(t.jdst_int)
        const mid1 = numbers(t.mid1)
        const m1x = mid1[0] ?? 0
        const m1y = mid1[1] ?? 0
        const cross1 = (m1x - (srcInt[4] ?? 0)) * ((jdstInt[5] ?? 0) - m1y)
          - (m1y - (srcInt[5] ?? 0)) * ((jdstInt[4] ?? 0) - m1x)
        if (Math.abs(cross1) > 3) {
          problems.push(`${xmlpath}: T${ssid} 折线段1不共线 cross=${fixed(cross1, 1)}`)
        }
        const jsrcInt = numbers(t.jsrc_int)
        const dstInt = numbers(t.dst_int)
        const mid = numbers(t.mid)
        const m2x = mid[0] ?? 0
        const m2y = mid[1] ?? 0
        const cross2 = (m2x - (jsrcInt[4] ?? 0)) * ((dstInt[5] ?? 0) - m2y)
          - (m2y - (jsrcInt[5] ?? 0)) * ((dstInt[4] ?? 0) - m2x)
        if (Math.abs(cross2) > 3) {
          problems.push(`${xmlpath}: T${ssid} 折线段2不共线 cross=${fixed(cross2, 1)}`)
        }
        for (const [tag, pt] of [['jdst', jdstInt], ['jsrc', jsrcInt]] as const) {
          const d = Math.hypot((pt[4] ?? 0) - jx, (pt[5] ?? 0) - jy)
          if (Math.abs(d - 7) > 2) {
            problems.push(`${xmlpath}: T${ssid} ${tag} 距junction圆心${fixed(d, 1)}px≠7`)
          }
        }
        const [ok1, want1] = juncSideOk(jdstInt, srcInt, jx, jy)
        if (!ok1) {
          const from = (jdstInt[5] ?? 0) > (srcInt[5] ?? 0)
            ? '上方'
            : (jdstInt[5] ?? 0) !== (srcInt[5] ?? 0)
              ? '下方'
              : (jdstInt[4] ?? 0) < (srcInt[4] ?? 0)
                ? '左方'
                : '右方'
          problems.push(
            `${xmlpath}: T${ssid} jdst接入方向/锚点错（线从${from}来，应${want1}，`
            + `实际码[${jdstInt[0] ?? 0},${jdstInt[1] ?? 0},${jdstInt[2] ?? 0}]`
            + `@(${fixed(jdstInt[4] ?? 0)},${fixed(jdstInt[5] ?? 0)})）`,
          )
        }
        const [ok2, want2] = juncSideOk(jsrcInt, dstInt, jx, jy)
        if (!ok2) {
          problems.push(
            `${xmlpath}: T${ssid} jsrc出线方向/锚点错（线应${want2}，`
            + `实际码[${jsrcInt[0] ?? 0},${jsrcInt[1] ?? 0},${jsrcInt[2] ?? 0}]`
            + `@(${fixed(jsrcInt[4] ?? 0)},${fixed(jsrcInt[5] ?? 0)})）`,
          )
        }
        for (const [st, r] of stateEntries) {
          for (const mm of [[m1x, m1y], [m2x, m2y]] as const) {
            if ((r[0] ?? 0) <= mm[0] && mm[0] <= (r[0] ?? 0) + (r[2] ?? 0)
              && (r[1] ?? 0) <= mm[1] && mm[1] <= (r[1] ?? 0) + (r[3] ?? 0)) {
              problems.push(
                `${xmlpath}: T${ssid} midPoint(${fixed(mm[0])},${fixed(mm[1])}) 落在状态 ${st} 内`,
              )
            }
          }
        }
        if (!t.src_none) {
          anchorEdgeProblem('src', pyStr(srcInt), srcInt)
          edgePerp('src', pyStr(srcInt), srcInt, jdstInt)
        }
        anchorEdgeProblem('dst', pyStr(dstInt), dstInt)
        edgePerp('dst', pyStr(dstInt), dstInt, jsrcInt)
        continue
      }
      const srcInt = numbers(t.src_int)
      const dstInt = numbers(t.dst_int)
      const mid = numbers(t.mid)
      const sx = srcInt[4] ?? 0
      const sy = srcInt[5] ?? 0
      const dx = dstInt[4] ?? 0
      const dy = dstInt[5] ?? 0
      const mx = mid[0] ?? 0
      const my = mid[1] ?? 0
      if (!t.curve) {
        if (!t.src_none) {
          anchorEdgeProblem('src', pyStr(srcInt), srcInt)
          edgePerp('src', pyStr(srcInt), srcInt, dstInt)
        }
        anchorEdgeProblem('dst', pyStr(dstInt), dstInt)
        edgePerp('dst', pyStr(dstInt), dstInt, srcInt)
      }
      if (!t.curve) {
        const cross = (mx - sx) * (dy - my) - (my - sy) * (dx - mx)
        if (Math.abs(cross) > 1) {
          problems.push(`${xmlpath}: T${ssid} L形迁移违规（三点不共线）cross=${fixed(cross, 1)}`)
        }
      }
      if (!t.curve) {
        for (const [st, r] of stateEntries) {
          if ((r[0] ?? 0) <= mx && mx <= (r[0] ?? 0) + (r[2] ?? 0)
            && (r[1] ?? 0) <= my && my <= (r[1] ?? 0) + (r[3] ?? 0)) {
            problems.push(`${xmlpath}: T${ssid} midPoint 落在状态 ${st} 内`)
          }
        }
      }
      if (t.label) {
        const label = numbers(t.label)
        const lx = label[0] ?? 0
        const ly = label[1] ?? 0
        const lw = label[2] ?? 0
        const lh = label[3] ?? 0
        for (const [st, r] of stateEntries) {
          if (lx < (r[0] ?? 0) + (r[2] ?? 0) && (r[0] ?? 0) < lx + lw
            && ly < (r[1] ?? 0) + (r[3] ?? 0) && (r[1] ?? 0) < ly + lh) {
            if (!exceptions.has(ssid)) problems.push(`${xmlpath}: T${ssid} 标签压状态 ${st}`)
          }
        }
      }
    }

    // Label vs segments/junctions and bounds.
    const segsAll: Array<[number[], number[]]> = []
    const jposAll: Array<[number, number]> = []
    for (const rawT of Object.values(trans)) {
      if (!isRecord(rawT)) continue
      if (rawT.chain) {
        for (const seg of asArray(rawT.segs)) {
          const parts = asArray(seg)
          segsAll.push([numbers(parts[0]), numbers(parts[1])])
        }
        for (const rawJp of asArray(rawT.jpos)) {
          const jp = numbers(rawJp)
          jposAll.push([jp[0] ?? 0, jp[1] ?? 0])
        }
      } else if (!rawT.curve) {
        segsAll.push([numbers(rawT.src_int), numbers(rawT.dst_int)])
      }
    }
    for (const [ssid, rawT] of transEntries) {
      if (!isRecord(rawT) || !rawT.label) continue
      const t = rawT
      const label = numbers(t.label)
      const lx = label[0] ?? 0
      const ly = label[1] ?? 0
      const lw = label[2] ?? 0
      const lh = label[3] ?? 0
      const maxX = stateEntries.length > 0
        ? Math.max(...stateEntries.map(([, r]) => (r[0] ?? 0) + (r[2] ?? 0)))
        : 1486.0
      const ys: number[] = stateEntries.map(([, r]) => (r[1] ?? 0) + (r[3] ?? 0))
      for (const rawT2 of Object.values(trans)) {
        if (!isRecord(rawT2)) continue
        for (const rawJp of asArray(rawT2.jpos)) {
          const jp = numbers(rawJp)
          ys.push((jp[1] ?? 0) + 7)
        }
        if (rawT2.chain) {
          for (const seg of asArray(rawT2.segs)) {
            const parts = asArray(seg)
            const s8 = numbers(parts[0])
            const d8 = numbers(parts[1])
            ys.push(s8[5] ?? 0, d8[5] ?? 0)
          }
        }
      }
      let maxY = ys.length > 0 ? Math.max(...ys) : 2450.0
      maxY = Math.max(maxY, 2450.0)
      if (lx < -40 || lx + lw > maxX + 500 || ly < -40 || ly + lh > maxY + 500) {
        problems.push(
          `${xmlpath}: T${ssid} 标签越界图表区[${fixed(lx)} ${fixed(ly)} `
          + `${fixed(lx + lw)} ${fixed(ly + lh)}]`,
        )
      }
      let hit: string | null = null
      for (const [s8, d8] of segsAll) {
        const ax = s8[4] ?? 0
        const ay = s8[5] ?? 0
        const bx = d8[4] ?? 0
        const by = d8[5] ?? 0
        if (Math.abs(ay - by) < 0.5) {
          if (ly < ay && ay < ly + lh && Math.min(ax, bx) < lx + lw && lx < Math.max(ax, bx)) {
            hit = `线段(${fixed(ax)},${fixed(ay)})-(${fixed(bx)},${fixed(by)})`
            break
          }
        } else if (lx < ax && ax < lx + lw && Math.min(ay, by) < ly + lh && ly < Math.max(ay, by)) {
          hit = `线段(${fixed(ax)},${fixed(ay)})-(${fixed(bx)},${fixed(by)})`
          break
        }
      }
      if (hit === null) {
        for (const [jx, jy] of jposAll) {
          const nx = Math.max(lx, Math.min(jx, lx + lw))
          const ny = Math.max(ly, Math.min(jy, ly + lh))
          if (Math.hypot(jx - nx, jy - ny) <= 7.01) {
            hit = `结点(${fixed(jx)},${fixed(jy)})`
            break
          }
        }
      }
      if (hit !== null) {
        const cid2 = basename(xmlpath).replace('chart_', '').replace('.xml', '')
        if (!exceptionsFor(cid2).has(ssid)) {
          problems.push(`${xmlpath}: T${ssid} 标签压${hit}`)
        }
      }
    }

    // Label overlap.
    const labs: Array<[string, number[]]> = []
    for (const [ssid, rawT] of transEntries) {
      if (isRecord(rawT) && rawT.label) labs.push([ssid, numbers(rawT.label)])
    }
    const exov = exceptionsFor(cid)
    for (let i = 0; i < labs.length; i++) {
      for (let j = i + 1; j < labs.length; j++) {
        const left = labs[i]
        const right = labs[j]
        if (left === undefined || right === undefined) continue
        const [a, la] = left
        const [b, lb] = right
        if (exov.has(a) || exov.has(b)) continue
        if ((la[0] ?? 0) < (lb[0] ?? 0) + (lb[2] ?? 0) && (lb[0] ?? 0) < (la[0] ?? 0) + (la[2] ?? 0)
          && (la[1] ?? 0) < (lb[1] ?? 0) + (lb[3] ?? 0) && (lb[1] ?? 0) < (la[1] ?? 0) + (la[3] ?? 0)) {
          problems.push(`${xmlpath}: 标签重叠 T${a} x T${b}`)
        }
      }
    }

    // Anchor equal-division check against disk XML.
    const exDiv = exceptionsFor(cid)
    let art: XmlElement | null = null
    try {
      art = parseXmlFile(xmlpath)
    } catch (_error) {
      art = null
    }
    if (art !== null) {
      const statesXml = new Map<string, [number, number, number, number]>()
      for (const stE of iterElements(art, 'state')) {
        const sidp = getP(stE, 'position')
        if (sidp === null) continue
        const vals = stripChars(sidp.text ?? '', '[]').trim().split(/\s+/).map(Number)
        statesXml.set(stE.attrs.SSID ?? '', [
          vals[0] ?? 0, vals[1] ?? 0, vals[2] ?? 0, vals[3] ?? 0,
        ])
      }
      const div = new Map<string, { st: string; edge: string; items: Array<[string, number, number, number]> }>()
      const addDiv = (st: string, edge: string, item: [string, number, number, number]): void => {
        const key = `${st}\u0000${edge}`
        const existing = div.get(key)
        if (existing) existing.items.push(item)
        else div.set(key, { st, edge, items: [item] })
      }
      for (const tE of iterElements(art, 'transition')) {
        const tsid = tE.attrs.SSID ?? ''
        const src = childByTag(tE, 'src')
        if (src === null || getP(src, 'SSID') === null) continue
        for (const sr of [src, childByTag(tE, 'dst')]) {
          if (sr === null) continue
          const i8 = getP(sr, 'intersection')
          if (i8 === null) continue
          const nums = stripChars(i8.text ?? '', '[]').trim().split(/\s+/).map(Number)
          const x = nums[4] ?? 0
          const y = nums[5] ?? 0
          for (const [st, [x1, y1, w, h]] of statesXml) {
            if (Math.abs(x - x1) <= 2 && y1 <= y && y <= y1 + h) {
              addDiv(st, 'L', [tsid, y - y1, y1, h])
              break
            }
            if (Math.abs(x - (x1 + w)) <= 2 && y1 <= y && y <= y1 + h) {
              addDiv(st, 'R', [tsid, y - y1, y1, h])
              break
            }
            if (Math.abs(y - y1) <= 2 && x1 <= x && x <= x1 + w) {
              addDiv(st, 'T', [tsid, x - x1, x1, w])
              break
            }
            if (Math.abs(y - (y1 + h)) <= 2 && x1 <= x && x <= x1 + w) {
              addDiv(st, 'B', [tsid, x - x1, x1, w])
              break
            }
          }
        }
      }
      const divEntries = [...div.values()].sort((a, b) => {
        if (a.st !== b.st) return a.st < b.st ? -1 : 1
        return a.edge < b.edge ? -1 : a.edge > b.edge ? 1 : 0
      })
      for (const { st, edge, items } of divEntries) {
        const n = items.length
        if (n < 2) continue
        const sorted = [...items].sort((a, b) => a[1] - b[1])
        for (const [k, item] of sorted.entries()) {
          const [sid, pos, _orig, len] = item
          const exp = ((k + 1) / (n + 1)) * len
          const dev = Math.abs(pos - exp)
          if (dev > 12) {
            if (!exDiv.has(sid)) {
              problems.push(
                `${xmlpath}: T${sid} 锚点${st}.${edge} 等分位偏差 ${fixed(dev, 1)}px>12`
                + `（预期 ${fixed(((k + 1) * 100) / (n + 1))}% 位 ${fixed(exp)}，未登记例外）`,
              )
            } else {
              sink?.(
                `[warn] ${xmlpath}: T${sid} 锚点${st}.${edge} 等分位偏差 ${fixed(dev, 1)}px>12`
                + '（已登记 CHART_EXCEPTIONS 例外）',
              )
            }
          } else if (dev > 6) {
            sink?.(
              `[warn] ${xmlpath}: T${sid} 锚点${st}.${edge} 等分位偏差 ${fixed(dev, 1)}px（6~12 带，`
              + `第 ${k + 1}/${n} 位）`,
            )
          }
        }
      }
    }
  }
  return problems
}

/**
 * Repack a modified `.slx` archive preserving each entry's compression method.
 * @param srcSlx - source archive path.
 * @param dstSlx - destination archive path.
 * @param workdir - extracted work directory.
 * @param modified - entry names that were rewritten.
 */
export function repack(
  srcSlx: string,
  dstSlx: string,
  workdir: string,
  modified: readonly string[],
): void {
  const entries = readZipEntries(srcSlx)
  const byName = new Map<string, ZipEntry>()
  const ordered = entries.map((entry) => {
    const copy: ZipEntry = { name: entry.name, method: entry.method, data: entry.data }
    byName.set(entry.name, copy)
    return copy
  })
  for (const name of modified) {
    const target = byName.get(name)
    if (target !== undefined) target.data = readFileSync(join(workdir, name))
  }
  writeZip(dstSlx, ordered)
}

/**
 * Extract semantic label forms from chart XML for equivalence checks.
 * @param xmlText - chart XML text.
 * @param statesBySid - state id → label map.
 * @returns sorted-form entries `[label, srcForm, dstForm]`.
 */
function labelFormsXml(xmlText: string, statesBySid: Record<string, string>): Array<[string, string, string]> {
  const root = parseXml(xmlText)
  const jid = new Set<string>()
  for (const j of iterElements(root, 'junction')) jid.add(j.attrs.SSID ?? '')
  const form = (sid: string | null): string => {
    if (sid === null) return 'None'
    if (sid in statesBySid) return `st:${statesBySid[sid] ?? ''}`
    return 'J'
  }
  const sidOf = (element: XmlElement | null): string | null => {
    if (element === null) return null
    const p = getP(element, 'SSID')
    return p !== null ? p.text : null
  }
  const ts: Array<[string, string, string]> = []
  for (const tr of iterElements(root, 'transition')) {
    const lab = getP(tr, 'labelString')
    const labelText = (lab?.text ?? '').trim()
    if (lab === null || labelText.length === 0) continue
    const ssid = tr.attrs.SSID ?? ''
    const src = childByTag(tr, 'src')
    const dst = childByTag(tr, 'dst')
    const s = sidOf(src)
    let d = sidOf(dst)
    const seen = new Set<string>()
    while (d !== null && jid.has(d) && !seen.has(d)) {
      seen.add(d)
      let nxt: string | null = null
      for (const tr2 of iterElements(root, 'transition')) {
        const s2 = sidOf(childByTag(tr2, 'src'))
        const d2 = sidOf(childByTag(tr2, 'dst'))
        if (s2 === d && tr2.attrs.SSID !== ssid && d2 !== null) {
          nxt = d2
          break
        }
      }
      if (nxt === null || seen.has(nxt)) break
      d = nxt
    }
    ts.push([lab.text ?? '', form(s), form(d)])
  }
  return ts
}

/** Compare label-form tuples lexicographically like Python tuple sorting. */
function compareForms(left: [string, string, string], right: [string, string, string]): number {
  for (let i = 0; i < 3; i++) {
    const a = left[i] ?? ''
    const b = right[i] ?? ''
    if (a !== b) return a < b ? -1 : 1
  }
  return 0
}

/** Format a tuple-count map like Python repr (approximate). */
function formatFormCounts(entries: Array<[[string, string, string], number]>): string {
  return `[${entries.map(([key, count]) => `(${pyRepr(key)}, ${count})`).join(', ')}]`
}

/**
 * Verify tag/label semantic equivalence between the source model and modified work copies.
 * @param workdir - extracted work directory.
 * @param srcSlxPath - source `.slx` path.
 * @param charts - normalized chart configs.
 * @param only - allowed XML path set or null.
 * @param sink - output sink for distribution lines.
 * @returns problem strings.
 */
export function verifySemanticLabels(
  workdir: string,
  srcSlxPath: string,
  charts: readonly ChartConfig[],
  only: Set<string> | null = null,
  sink?: (line: string) => void,
): string[] {
  const problems: string[] = []
  for (const chart of charts) {
    const xmlname = chart.xmlname
    if (only !== null && !only.has(xmlname)) continue
    const states = chart.states
    const nmap: Record<string, string> = {}
    for (const sid of Object.keys(states)) nmap[sid] = `S_${sid}`
    let oldForms: Array<[string, string, string]>
    try {
      const oldText = readZipEntry(srcSlxPath, xmlname).toString('utf8')
      oldForms = labelFormsXml(oldText, nmap).sort(compareForms)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      problems.push(`${xmlname}: 语义等价校验无法读取旧模型 ${message}`)
      continue
    }
    let newForms: Array<[string, string, string]>
    try {
      const newText = readFileSync(join(workdir, xmlname), 'utf8')
      newForms = labelFormsXml(newText, nmap).sort(compareForms)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      problems.push(`${xmlname}: 语义等价校验无法读取旧模型 ${message}`)
      continue
    }
    const oldCounts = new Map<string, { key: [string, string, string]; count: number }>()
    for (const item of oldForms) {
      const id = JSON.stringify(item)
      const existing = oldCounts.get(id)
      if (existing) existing.count++
      else oldCounts.set(id, { key: item, count: 1 })
    }
    const newCounts = new Map<string, { key: [string, string, string]; count: number }>()
    for (const item of newForms) {
      const id = JSON.stringify(item)
      const existing = newCounts.get(id)
      if (existing) existing.count++
      else newCounts.set(id, { key: item, count: 1 })
    }
    let diffs = oldCounts.size !== newCounts.size
    if (!diffs) {
      for (const [id, entry] of oldCounts) {
        if (newCounts.get(id)?.count !== entry.count) {
          diffs = true
          break
        }
      }
    }
    if (diffs) {
      const onlyOld: Array<[[string, string, string], number]> = []
      const onlyNew: Array<[[string, string, string], number]> = []
      for (const [id, entry] of oldCounts) {
        if (newCounts.get(id)?.count !== entry.count) onlyOld.push([entry.key, entry.count])
      }
      for (const [id, entry] of newCounts) {
        if (oldCounts.get(id)?.count !== entry.count) onlyNew.push([entry.key, entry.count])
      }
      problems.push(
        `${xmlname}: 语义等价校验不一致（标记计数差：旧独有 `
        + `${formatFormCounts(onlyOld)}；新独有 ${formatFormCounts(onlyNew)}）`,
      )
    }
    const formOld = new Map<string, { pair: [string, string]; count: number }>()
    for (const [, srcForm, dstForm] of oldForms) {
      const id = JSON.stringify([srcForm, dstForm])
      const existing = formOld.get(id)
      if (existing) existing.count++
      else formOld.set(id, { pair: [srcForm, dstForm], count: 1 })
    }
    const formNew = new Map<string, { pair: [string, string]; count: number }>()
    for (const [, srcForm, dstForm] of newForms) {
      const id = JSON.stringify([srcForm, dstForm])
      const existing = formNew.get(id)
      if (existing) existing.count++
      else formNew.set(id, { pair: [srcForm, dstForm], count: 1 })
    }
    const sortedFormNew = [...formNew.values()].sort((a, b) => {
      const left = a.pair
      const right = b.pair
      if (left[0] !== right[0]) return left[0] < right[0] ? -1 : 1
      return left[1] < right[1] ? -1 : left[1] > right[1] ? 1 : 0
    })
    sink?.(
      `${xmlname}: 标签边形态分布 新: `
      + `[${sortedFormNew.map(entry => `((${pyRepr(entry.pair)}, ${entry.count}))`).join(', ')}]`,
    )
    const oldKeys = [...formOld.values()].map(entry => entry.pair)
      .sort((a, b) => (a[0] !== b[0] ? (a[0] < b[0] ? -1 : 1) : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
    const newKeys = [...formNew.values()].map(entry => entry.pair)
      .sort((a, b) => (a[0] !== b[0] ? (a[0] < b[0] ? -1 : 1) : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
    if (JSON.stringify(oldKeys) !== JSON.stringify(newKeys)) {
      problems.push(
        `${xmlname}: 标签边形态分布不一致（旧 ${pyRepr(oldKeys)}；新 ${pyRepr(newKeys)}）`,
      )
    }
  }
  return problems
}

/**
 * Run the full SLX layout and verification pipeline.
 * @param args - operation parameters.
 * @param ctx - workspace root and cancellation.
 * @param legacy - apply legacy verification rules (plan-from-arch variant).
 * @returns exit code, printed lines, and status data.
 */
export async function runLayout(
  args: {
    src?: string
    dst?: string
    config?: string
    only?: string
    ports?: string
    noPorts?: boolean
  },
  ctx: ScriptContext,
  legacy: boolean,
): Promise<ScriptResult> {
  const lines: string[] = []
  const sink = (line: string): void => {
    lines.push(line)
  }
  const usage = '用法: slx_layout.py <输入.slx> <输出.slx> [--config=<布局配置.py>] '
    + '[--only=<单元key,...>] [--no-ports | --ports=<文件>]'
  if (!args.src || !args.dst) return { exitCode: 1, output: usage }
  try {
    const configPath = args.config
      ? resolve(ctx.cwd, args.config)
      : resolve(ctx.cwd, 'tools', 'bcm_layout.py')
    loadConfig(configPath, { legacy, sink })
    let portsJson: string | null = args.noPorts ? null : resolve(ctx.cwd, 'tools', 'ports.json')
    if (!args.noPorts && args.ports !== undefined) portsJson = resolve(ctx.cwd, args.ports)
    const onlySet = onlyUnits(args.only ?? null, sink)
    if (portsJson !== null) {
      const [measured, fallback] = loadMeasuredOffsets(portsJson)
      STATE.measuredOffsets = measured
      STATE.measuredOffsetsFallback = fallback
    } else {
      STATE.measuredOffsets = null
      STATE.measuredOffsetsFallback = null
    }
    STATE.labelMeta = portsJson !== null ? loadLabelMeta(portsJson) : {}
    if (STATE.measuredOffsets !== null && STATE.measuredOffsets.size > 0) {
      sink(`实测端口偏移覆盖: ${STATE.measuredOffsets.size} 个块`)
    }
    const srcPath = resolve(ctx.cwd, args.src)
    const dstPath = resolve(ctx.cwd, args.dst)
    const work = resolve(ctx.cwd, 'temp', `_work_layout_${process.pid}`)
    if (existsSync(work)) rmSync(work, { recursive: true, force: true })
    mkdirSync(work, { recursive: true })
    extractZip(srcPath, work)
    sink('解包完成')
    applySystems(work, onlySet, sink)
    applyCharts(work, onlySet, sink)
    const problems = [
      ...verifySystems(work, onlySet, legacy, sink),
      ...verifyCharts(work, onlySet, sink),
      ...verifySemanticLabels(work, srcPath, STATE.charts, onlySet, sink),
    ]
    if (problems.length > 0) {
      sink(`[LAYOUT] VERIFY FAIL (${problems.length})`)
      for (const problem of problems) sink(`  - ${problem}`)
      return { exitCode: 2, output: lines.join('\n'), data: { problems } }
    }
    sink('[LAYOUT] VERIFY PASS')
    const modified = STATE.canvasLayouts
      .filter(([xmlpath]) => onlySet === null || onlySet.has(xmlpath))
      .map(([xmlpath]) => xmlpath)
      .concat(
        STATE.charts
          .filter(chart => onlySet === null || onlySet.has(chart.xmlname))
          .map(chart => chart.xmlname),
      )
    repack(srcPath, dstPath, work, modified)
    sink(`打包完成 -> ${args.dst}`)
    rmSync(work, { recursive: true, force: true })
    return { exitCode: 0, output: lines.join('\n'), data: { problems: [] } }
  } catch (error) {
    if (error instanceof EngineExit) {
      const output = [...lines, ...error.lines].join('\n')
      return { exitCode: error.exitCode, output }
    }
    const message = error instanceof Error ? error.message : String(error)
    return { exitCode: 1, output: [...lines, message].join('\n') }
  }
}

/** Model-facing description of the SLX layout normalizer. */
export const description = 'Apply Simulink canvas and Stateflow chart layout transforms to an .slx model, '
  + 'verify geometry constraints, and repack the archive.'

/** Operation parameters mirroring the original `slx_layout.py` CLI flags. */
export const parameters = {
  src: {
    type: 'string',
    description: 'Input .slx path.',
  },
  dst: {
    type: 'string',
    description: 'Output .slx path.',
  },
  config: {
    type: 'string',
    description: 'Layout config Python file (default <cwd>/tools/bcm_layout.py).',
  },
  only: {
    type: 'string',
    description: 'Comma-separated layout unit keys to process.',
  },
  ports: {
    type: 'string',
    description: 'Measured ports.json path (default <cwd>/tools/ports.json).',
  },
  noPorts: {
    type: 'boolean',
    description: 'Disable measured port offset / label metrics.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the SLX layout normalizer CLI.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed lines, and status data.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  return runLayout(args, ctx, false)
}
