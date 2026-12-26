/**
 * Message-ID semantic index and binding-anchor matching. Converted from
 * `msg_id_index.py`; message enum names are the primary binding anchor.
 * @module @deepseek-ai/dsh-yxspec-ui-design-skills/src/scripts/ui-lvgl/msg-id-index
 */

import { readFileSync, statSync } from 'node:fs'
import { concepts as conceptsOf, conceptNames, splitIdentifier } from './synonyms.ts'

/** Upstream indicator state semantics copied from the `msg_ids.h` comment. */
export const INDICATOR_STATE_SEMANTICS = '0=灭 1=亮 2=500ms闪 3=250ms闪'

/** Modifier tokens that mark a derived/companion ID and lose ranking ties. */
export const MODIFIER_TOKENS: ReadonlySet<string> = new Set([
  'UNIT', 'AVG', 'MAX', 'MIN', 'FLAG', 'SWITCH', 'STATE', 'CNT', 'COUNT',
  'TOTAL', 'SUM', 'RATE', 'RATIO', 'LIMIT', 'THRESHOLD', 'ENABLE', 'REMAIN',
])

/** Allowed message-ID categories for each binding class. */
export const CLASS_CATEGORY: Readonly<Record<string, ReadonlySet<string>>> = {
  value_refresh: new Set(['state_data', 'state_indicator_data']),
  state_light: new Set(['state_indicator']),
  page_switch: new Set(['queue_key', 'queue_page']),
  ui_local: new Set(),
}

/** Exact-name category overrides that must beat prefix matching. */
const EXACT_CATEGORY: Readonly<Record<string, string>> = {
  MSG_SYS_TIME: 'state_data',
  MSG_SYS_UPTIME: 'state_data',
  MSG_TEST_MOVE: 'queue_sys',
}

/** Prefix-to-category rules evaluated in order. */
const PREFIX_CATEGORY: readonly (readonly [string, string])[] = [
  ['MSG_IDT_', 'state_indicator'],
  ['MSG_VEHICLE_', 'state_data'],
  ['MSG_CHARGE_', 'state_data'],
  ['MSG_CAST_', 'state_data'],
  ['MSG_KEY_', 'queue_key'],
  ['MSG_PAGE_', 'queue_page'],
  ['MSG_SYS_', 'queue_sys'],
  ['MSG_USER_', 'reserved'],
]

/** ID partition bases referenced by explicit enum values. */
const ID_BASE: Readonly<Record<string, number>> = {
  MSG_STATE_BASE: 0x0000,
  MSG_QUEUE_BASE: 0x8000,
  MSG_USER_STATE_BASE: 0x1000,
  MSG_USER_QUEUE_BASE: 0x9000,
}

/** Suffixes ignored as partition bases or aliases rather than bindable IDs. */
const IGNORE_SUFFIX = ['_BASE', '_MAX', 'IS_STATE', 'IS_QUEUE'] as const

/** Line pattern inside a `typedef enum` body. */
const LINE_RE = /^\s*(MSG_[A-Z0-9_]+)\s*(?:=\s*([A-Za-z0-9_]+))?\s*,?\s*(?:\/\*.*?\*\/)?\s*$/

/** One message ID entry. */
export class MsgId {
  /** Enum name. */
  readonly name: string
  /** Hex value string, or empty when unresolved. */
  readonly value: string
  /** Message category derived from exact or prefix rules. */
  readonly category: string
  /** Synonym concept indices matched by the enum name. */
  readonly concepts: Set<number>

  /**
   * Create a message-ID record.
   * @param name - enum name.
   * @param value - hex value string.
   * @param category - message category.
   */
  constructor(name: string, value: string, category: string) {
    this.name = name
    this.value = value
    this.category = category
    this.concepts = conceptsOf(name)
  }

  /**
   * Serialize the record for reports.
   * @returns name, value, category, and concept head names.
   */
  asDict(): { name: string; value: string; category: string; concepts: string[] } {
    return {
      name: this.name,
      value: this.value,
      category: this.category,
      concepts: conceptNames(this.concepts),
    }
  }
}

/**
 * Classify an enum name by exact override, then by prefix, else `other`.
 * @param name - enum name.
 * @returns message category.
 */
export function categoryOf(name: string): string {
  const exact = EXACT_CATEGORY[name]
  if (exact !== undefined) return exact
  for (const [prefix, category] of PREFIX_CATEGORY) {
    if (name.startsWith(prefix)) return category
  }
  return 'other'
}

/**
 * Parse a `msg_ids.h` file into its enum-name index.
 * @param path - header path.
 * @returns enum name to message-ID record; empty when the file is missing.
 */
export function load(path: string): Record<string, MsgId> {
  if (!path || !isFile(path)) return {}
  const text = readFileSync(path, 'utf8')
  const out: Record<string, MsgId> = {}
  const enumRe = /typedef\s+enum\s*\{([\s\S]*?)\}\s*\w+\s*;/g
  for (const enumMatch of text.matchAll(enumRe)) {
    const body = enumMatch[1] ?? ''
    let counter: number | null = null
    for (const line of body.split(/\r\n|\r|\n/)) {
      const match = LINE_RE.exec(line)
      if (match === null) continue
      const name = match[1] ?? ''
      const literal = match[2]
      if (IGNORE_SUFFIX.some(suffix => name.endsWith(suffix))) continue
      if (literal !== undefined && literal !== '') {
        const low = literal.toLowerCase()
        if (low.startsWith('0x') || /^[0-9]+$/.test(literal)) {
          counter = low.startsWith('0x')
            ? Number.parseInt(literal, 16)
            : Number.parseInt(literal, 10)
        } else if (Object.hasOwn(ID_BASE, literal)) {
          counter = ID_BASE[literal] ?? null
        }
      } else if (counter !== null) {
        counter += 1
      }
      const value = counter !== null ? `0x${counter.toString(16)}` : ''
      out[name] = new MsgId(name, value, categoryOf(name))
    }
  }
  return out
}

/** Count shared concept indices between two sets. */
function overlapSize(left: ReadonlySet<number>, right: ReadonlySet<number>): number {
  let count = 0
  for (const value of left) {
    if (right.has(value)) count += 1
  }
  return count
}

/**
 * Ranking key for a message-ID hit: `[-overlap, modifier, conceptCount]`.
 * @param message - message-ID record.
 * @param concepts - query concept indices.
 * @returns ranking tuple.
 */
export function rankKey(message: MsgId, concepts: ReadonlySet<number>): readonly [number, number, number] {
  const overlap = overlapSize(message.concepts, concepts)
  const modifier = splitIdentifier(message.name)
    .some(token => MODIFIER_TOKENS.has(token.toUpperCase())) ? 1 : 0
  return [-overlap, modifier, message.concepts.size]
}

/** Compare two ranking keys element-wise. */
function compareRank(
  left: readonly [number, number, number],
  right: readonly [number, number, number],
): number {
  for (let index = 0; index < 3; index += 1) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

/**
 * Match message IDs by concept intersection and binding-class category.
 * @param index - message-ID index from {@link load}.
 * @param concepts - query concept indices.
 * @param bindingClass - binding class constraining categories.
 * @returns matching records sorted by rank key and name.
 */
export function match(
  index: Readonly<Record<string, MsgId>>,
  concepts: ReadonlySet<number>,
  bindingClass: string,
): MsgId[] {
  const allowed = CLASS_CATEGORY[bindingClass]
  if (allowed === undefined || allowed.size === 0 || concepts.size === 0) return []
  const hits = Object.values(index).filter(message =>
    allowed.has(message.category) && overlapSize(message.concepts, concepts) > 0)
  hits.sort((left, right) =>
    compareRank(rankKey(left, concepts), rankKey(right, concepts))
    || compareStrings(left.name, right.name))
  return hits
}

/** Code-point comparison for deterministic names. */
function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

/**
 * Decide whether hits have a unique top rank or a tie.
 * @param hits - matched message IDs in ranked order.
 * @param concepts - query concept indices.
 * @returns `unique`/`ambiguous`/`none` and the tied top records.
 */
export function best(
  hits: readonly MsgId[],
  concepts: ReadonlySet<number>,
): readonly ['unique' | 'ambiguous' | 'none', MsgId[]] {
  const first = hits[0]
  if (first === undefined) return ['none', []]
  const topKey = rankKey(first, concepts)
  const tied = hits.filter(hit => compareRank(rankKey(hit, concepts), topKey) === 0)
  return [tied.length === 1 ? 'unique' : 'ambiguous', tied]
}

/**
 * Return the category-to-binding-class map with sorted category lists.
 * @returns binding class to sorted allowed categories.
 */
export function describe(): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  for (const [key, values] of Object.entries(CLASS_CATEGORY)) {
    out[key] = [...values].sort()
  }
  return out
}

/** Whether a path names an existing regular file. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (_error) {
    // Missing or unreadable paths are not files.
    return false
  }
}
