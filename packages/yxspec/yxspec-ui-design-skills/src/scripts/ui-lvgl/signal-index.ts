/**
 * Protocol signal index and trigger-token resolution. Converted from
 * `signal_index.py`; bus names derive from protocol filename prefixes.
 * @module @deepseek-ai/dsh-yxspec-ui-design-skills/src/scripts/ui-lvgl/signal-index
 */

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'

/** Default protocols directory relative to the workspace root. */
export const DEFAULT_PROTOCOLS_DIR = 'project/specs/protocols'

/** Direction destination aliases that count as the local (display) side. */
export const SELF_ALIASES: ReadonlySet<string> = new Set([
  'SOC', 'IC', 'DEV', '仪表', 'INSTRUMENT', 'CLUSTER',
])

/** Direction split pattern around arrows and connector words. */
const DIR_SPLIT = /\s*(?:->|→|_to_|=>|至|到)\s*/i

/** One protocol message record in the signal index. */
export interface SignalMessage {
  /** Message id. */
  id: string
  /** Message name. */
  name: string
  /** Whether the local node receives this message. */
  rx: boolean
  /** Signal, field, or parameter names. */
  signals: string[]
  /** Source node value, or null. */
  source: unknown
  /** Target node value, or null. */
  target: unknown
  /** Direction text, or null. */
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

/** A plain JSON object record. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Whether a value counts as truthy in the Python sense. */
function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false || value === 0 || value === '') return false
  if (Array.isArray(value)) return value.length > 0
  if (isRecord(value)) return Object.keys(value).length > 0
  return true
}

/** Python `str()` for scalar values. */
function pyStr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  return typeof value === 'symbol' ? value.toString() : ''
}

/** Python `repr()` for a string, used in diagnostic lists. */
function pyReprString(value: string): string {
  const escaped = value.replaceAll('\\', '\\\\').replaceAll("'", "\\'")
    .replaceAll('\n', '\\n').replaceAll('\r', '\\r').replaceAll('\t', '\\t')
  return `'${escaped}'`
}

/** Python list repr for string lists. */
function pyListRepr(values: readonly string[]): string {
  return `[${values.map(pyReprString).join(', ')}]`
}

/** Python `str(msg.get(key, ""))` semantics. */
function pyStrField(record: Record<string, unknown>, key: string): string {
  if (!Object.hasOwn(record, key)) return ''
  return pyStr(record[key])
}

/** Whether a path names an existing directory. */
function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch (_error) {
    // Missing or unreadable paths are not directories.
    return false
  }
}

/**
 * Decide whether a direction string names the local receiver side.
 * @param direction - direction text from a protocol message.
 * @returns true/false when decidable, or null.
 */
export function directionIsRx(direction: string): boolean | null {
  const text = (direction || '').trim()
  if (!text) return null
  const low = text.toLowerCase()
  if (text.includes('双向') || low.includes('both')) return true
  if (low.includes('broadcast') || text.includes('广播')) return true
  const parts = text.split(DIR_SPLIT)
  if (parts.length < 2) return null
  let dest = (parts.at(-1) ?? '').replace(/[（(].*/, '').trim().toUpperCase()
  dest = dest ? (dest.split(/[^A-Z0-9_\u4e00-\u9fff]/)[0] ?? '') : ''
  return SELF_ALIASES.has(dest)
}

/** Extract signal/field/param names from a message object. */
function childNames(message: Record<string, unknown>): string[] {
  for (const key of ['signals', 'fields', 'params']) {
    const values = message[key]
    if (Array.isArray(values) && values.length > 0) {
      const names: string[] = []
      for (const value of values) {
        if (isRecord(value) && pyTruthy(value.name)) names.push(pyStr(value.name))
      }
      return names
    }
  }
  return []
}

/** Derive the bus name from a protocol filename prefix. */
function busOf(path: string): string {
  const name = path.split(/[\\/]/).at(-1) ?? path
  return (name.split('-')[0] ?? '').toUpperCase()
}

/** Decide whether the local node receives one message. */
function isRx(message: Record<string, unknown>, selfNode: string | null): boolean {
  const source = pyStrField(message, 'source')
  const target = pyStrField(message, 'target')
  if (source || target) {
    if (selfNode === null || selfNode === '') return true
    return target.includes(selfNode) && !source.includes(selfNode)
  }
  const verdict = directionIsRx(pyStrField(message, 'direction'))
  return verdict === null ? true : verdict
}

/**
 * Scan the protocols directory and build the signal index.
 * @param protocolsDir - protocols directory; defaults to project/specs/protocols.
 * @param cwd - workspace root used to resolve relative directories.
 * @returns bus name to index entry; empty when the directory is absent.
 */
export function loadIndex(
  protocolsDir: string | null | undefined,
  cwd = '.',
): SignalIndex {
  const dir = protocolsDir || DEFAULT_PROTOCOLS_DIR
  const absoluteDir = isAbsolute(dir) ? dir : resolve(cwd, dir)
  const out: SignalIndex = {}
  if (!isDirectory(absoluteDir)) return out
  let names: string[]
  try {
    names = readdirSync(absoluteDir).filter(name => name.endsWith('.json')).sort()
  } catch (_error) {
    // Unreadable protocols directories yield an empty index.
    return out
  }
  for (const name of names) {
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(join(absoluteDir, name), 'utf8'))
    } catch (_error) {
      // Unparseable protocol files are skipped.
      continue
    }
    if (!isRecord(parsed)) continue
    const msgs = parsed.messages
    if (!Array.isArray(msgs) || msgs.length === 0) continue
    const bus = busOf(name)
    const node = parsed.node
    const selfNode = isRecord(node) && Object.hasOwn(node, 'IC') ? 'IC' : null
    const entry: SignalBusEntry = {
      doc: name,
      messages: {},
      tokens: new Set(),
      rx_tokens: [],
    }
    for (const messageItem of msgs) {
      if (!isRecord(messageItem)) continue
      const mid = pyStrField(messageItem, 'id')
      const mname = pyStrField(messageItem, 'name')
      const keys = [mname, mid].filter(key => key !== '')
      if (keys.length === 0) continue
      const children = childNames(messageItem)
      const rx = isRx(messageItem, selfNode)
      const rec: SignalMessage = {
        id: mid,
        name: mname,
        rx,
        signals: children,
        source: Object.hasOwn(messageItem, 'source') ? messageItem.source : null,
        target: Object.hasOwn(messageItem, 'target') ? messageItem.target : null,
        direction: Object.hasOwn(messageItem, 'direction') ? messageItem.direction : null,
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
 * Validate whether a trigger token resolves in the signal index.
 * @param token - token to validate.
 * @param index - signal index from {@link loadIndex}.
 * @returns whether the token resolves and the reason text.
 */
export function resolveToken(token: string, index: SignalIndex): [boolean, string] {
  const text = (token || '').trim()
  if (!text) return [false, '空 token']
  const parts = text.split('/').map(part => part.trim()).filter(part => part !== '')
  if (parts.length < 2) return [false, `格式应为 BUS/MSG[/SIGNAL]，实际 '${text}'`]
  const bus = (parts[0] ?? '').toUpperCase()
  if (!Object.hasOwn(index, bus)) {
    return [false, `未知总线 '${bus}'（可用：${pyListRepr(Object.keys(index).sort())}）`]
  }
  const entry = index[bus]
  if (entry === undefined) {
    return [false, `未知总线 '${bus}'（可用：${pyListRepr(Object.keys(index).sort())}）`]
  }
  const message = parts[1] ?? ''
  if (!Object.hasOwn(entry.messages, message)) return [false, `${bus} 中不存在报文 '${message}'`]
  if (parts.length >= 3) {
    const signal = parts[2] ?? ''
    const record = entry.messages[message]
    const known = record?.signals ?? []
    if (known.length > 0 && !known.includes(signal)) {
      return [false, `报文 '${message}' 下不存在信号/字段 '${signal}'`]
    }
  }
  return [true, 'ok']
}

/**
 * Normalize a token by trimming segments and upper-casing the bus name.
 * @param token - raw token.
 * @returns normalized token.
 */
export function normalizeToken(token: string): string {
  const parts = (token || '').split('/').map(part => part.trim()).filter(part => part !== '')
  if (parts.length === 0) return ''
  parts[0] = (parts[0] ?? '').toUpperCase()
  return parts.join('/')
}
