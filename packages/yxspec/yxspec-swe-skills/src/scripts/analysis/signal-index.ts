/**
 * Protocol signal index and 触发源 token resolution (V2.17 closed-loop 1+2).
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/analysis/signal-index
 */

import { readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  asRecord,
  isDirAt,
  isRecord,
  pyListRepr,
  pyName,
  readTextAt,
} from './swr-io.ts'

/** Default protocols directory relative to the workspace root. */
export const DEFAULT_PROTOCOLS_DIR = 'project/specs/protocols'

const DIR_SPLIT = /\s*(?:->|→|_to_|=>|至|到)\s*/i

/** Direction destination aliases that count as the local (display) side. */
export const SELF_ALIASES = new Set(['SOC', 'IC', 'DEV', '仪表', 'INSTRUMENT', 'CLUSTER'])

/** One protocol message record in the signal index. */
export interface SignalMessage {
  /** Message id. */
  id: string
  /** Message name. */
  name: string
  /** Whether the local node receives this message. */
  rx: boolean
  /** Signal/field/param names. */
  signals: string[]
  /** Source node (or null). */
  source: unknown
  /** Target node (or null). */
  target: unknown
  /** Direction text (or null). */
  direction: unknown
}

/** Index entry for one bus. */
export interface SignalBusEntry {
  /** Protocol JSON filename. */
  doc: string
  /** Message key to record. */
  messages: Record<string, SignalMessage>
  /** All `BUS/MSG[/SIGNAL]` tokens. */
  tokens: Set<string>
  /** Tokens received by the local node. */
  rx_tokens: string[]
}

/** Bus name to index entry. */
export type SignalIndex = Record<string, SignalBusEntry>

function pyStrField(record: Record<string, unknown>, key: string): string {
  if (!(key in record)) return ''
  const value = record[key]
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  return String(value)
}

function directionIsRx(direction: string): boolean | null {
  const d = (direction || '').trim()
  if (!d) return null
  const low = d.toLowerCase()
  if (d.includes('双向') || low.includes('both')) return true
  if (low.includes('broadcast') || d.includes('广播')) return true
  const parts = d.split(DIR_SPLIT)
  if (parts.length < 2) return null
  let dest = (parts.at(-1) ?? '').replace(/[（(].*/, '').trim().toUpperCase()
  dest = dest ? (dest.split(/[^A-Z0-9_\u4e00-\u9fff]/)[0] ?? '') : ''
  return SELF_ALIASES.has(dest)
}

function childNames(msg: Record<string, unknown>): string[] {
  for (const key of ['signals', 'fields', 'params']) {
    const values = msg[key]
    if (Array.isArray(values) && values.length > 0) {
      const names: string[] = []
      for (const value of values) {
        if (isRecord(value) && value.name) names.push(String(value.name))
      }
      return names
    }
  }
  return []
}

function busOf(path: string): string {
  return (pyName(path).split('-', 1)[0] ?? '').toUpperCase()
}

function isRx(msg: Record<string, unknown>, selfNode: string | null): boolean {
  const src = pyStrField(msg, 'source')
  const tgt = pyStrField(msg, 'target')
  if (src || tgt) {
    if (!selfNode) return true
    return tgt.includes(selfNode) && !src.includes(selfNode)
  }
  const verdict = directionIsRx(pyStrField(msg, 'direction'))
  return verdict === null ? true : verdict
}

/**
 * Scan the protocols directory and build the signal index.
 * @param protocolsDir - protocols directory; defaults to project/specs/protocols.
 * @param cwd - workspace root.
 * @returns bus name to index entry.
 */
export function loadIndex(
  protocolsDir: string | null | undefined,
  cwd: string,
): SignalIndex {
  const dir = protocolsDir || DEFAULT_PROTOCOLS_DIR
  const out: SignalIndex = {}
  if (!isDirAt(cwd, dir)) return out
  let names: string[]
  try {
    names = readdirSync(resolve(cwd, dir))
      .filter(name => name.endsWith('.json'))
      .sort()
  } catch (_error) {
    // Unreadable protocols directories yield an empty index.
    return out
  }
  for (const name of names) {
    const display = join(dir, name)
    let parsed: unknown
    try {
      parsed = JSON.parse(readTextAt(cwd, display))
    } catch (_error) {
      // Unparseable protocol files are skipped.
      continue
    }
    const data = asRecord(parsed)
    const msgs = data.messages
    if (!Array.isArray(msgs) || msgs.length === 0) continue
    const bus = busOf(display)
    const node = data.node
    const selfNode = isRecord(node) && 'IC' in node ? 'IC' : null
    const entry: SignalBusEntry = { doc: name, messages: {}, tokens: new Set(), rx_tokens: [] }
    for (const msgItem of msgs) {
      if (!isRecord(msgItem)) continue
      const mid = pyStrField(msgItem, 'id')
      const mname = pyStrField(msgItem, 'name')
      const keys = [mname, mid].filter(key => key !== '')
      if (keys.length === 0) continue
      const children = childNames(msgItem)
      const rx = isRx(msgItem, selfNode)
      const rec: SignalMessage = {
        id: mid,
        name: mname,
        rx,
        signals: children,
        source: 'source' in msgItem ? msgItem.source : null,
        target: 'target' in msgItem ? msgItem.target : null,
        direction: 'direction' in msgItem ? msgItem.direction : null,
      }
      for (const key of keys) {
        entry.messages[key] = rec
        entry.tokens.add(`${bus}/${key}`)
        for (const child of children) entry.tokens.add(`${bus}/${key}/${child}`)
      }
      if (rx) {
        const primary = mname || mid
        if (children.length > 0) {
          for (const child of children) entry.rx_tokens.push(`${bus}/${primary}/${child}`)
        } else {
          entry.rx_tokens.push(`${bus}/${primary}`)
        }
      }
    }
    out[bus] = entry
  }
  return out
}

/**
 * Validate whether a 触发源 token resolves in the index.
 * @param token - token to validate.
 * @param index - signal index from {@link loadIndex}.
 * @returns `[ok, reason]`.
 */
export function resolveToken(token: string, index: SignalIndex): [boolean, string] {
  const t = (token || '').trim()
  if (!t) return [false, '空 token']
  const parts = t.split('/').map(part => part.trim()).filter(part => part !== '')
  if (parts.length < 2) return [false, `格式应为 BUS/MSG[/SIGNAL]，实际 '${t}'`]
  const bus = (parts[0] ?? '').toUpperCase()
  if (!Object.hasOwn(index, bus)) {
    return [false, `未知总线 '${bus}'（可用：${pyListRepr(Object.keys(index).sort())}）`]
  }
  const entry = index[bus]
  if (entry === undefined) return [false, `未知总线 '${bus}'（可用：${pyListRepr(Object.keys(index).sort())}）`]
  const msg = parts[1] ?? ''
  if (!Object.hasOwn(entry.messages, msg)) return [false, `${bus} 中不存在报文 '${msg}'`]
  if (parts.length >= 3) {
    const sig = parts[2] ?? ''
    const rec = entry.messages[msg]
    const known = rec?.signals ?? []
    if (known.length > 0 && !known.includes(sig)) {
      return [false, `报文 '${msg}' 下不存在信号/字段 '${sig}'`]
    }
  }
  return [true, 'ok']
}

/**
 * Normalize a token by trimming segments and upper-casing the bus.
 * @param token - raw token.
 * @returns normalized token.
 */
export function normalizeToken(token: string): string {
  const parts = (token || '').split('/').map(part => part.trim()).filter(part => part !== '')
  if (parts.length === 0) return ''
  parts[0] = (parts[0] ?? '').toUpperCase()
  return parts.join('/')
}
