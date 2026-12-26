/**
 * Python-compatibility helpers shared by the LVGL Pro design replica scripts.
 * @module @deepseek-ai/dsh-yxspec-ui-design-skills/src/scripts/lvgl-pro-design-replica/script-utils
 */

/**
 * Extract a message from an unknown thrown value.
 * @param error - caught error value.
 * @returns human-readable message.
 */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Round a number using Python's round-half-even rule.
 * @param value - number to round.
 * @param digits - decimal digits to keep (default 0).
 * @returns rounded number.
 */
export function pyRound(value: number, digits = 0): number {
  if (!Number.isFinite(value)) return value
  const factor = 10 ** digits
  const scaled = value * factor
  const lower = Math.floor(scaled)
  const diff = scaled - lower
  if (Math.abs(diff - 0.5) < 1e-9) {
    const rounded = lower % 2 === 0 ? lower : lower + 1
    return rounded / factor
  }
  return Math.round(scaled) / factor
}

/**
 * Format a number like Python `f"{value:.{digits}f}"`.
 * @param value - number to format.
 * @param digits - decimal digits to keep.
 * @returns fixed-point text.
 */
export function pyFixed(value: number, digits: number): string {
  return pyRound(value, digits).toFixed(digits)
}

/**
 * Format an integer tuple like Python `str((a, b, c))`.
 * @param values - tuple members.
 * @returns parenthesized comma-separated text.
 */
export function formatIntTuple(values: readonly number[]): string {
  return `(${values.join(', ')})`
}

/** Format a JSON scalar or string as Python `json.dumps` would with `ensure_ascii=False`. */
function pyJsonScalar(value: unknown): string {
  if (value === null) return 'null'
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return 'NaN'
    if (value === Infinity) return 'Infinity'
    if (value === -Infinity) return '-Infinity'
    return JSON.stringify(value)
  }
  if (typeof value === 'string') return JSON.stringify(value)
  return JSON.stringify(value)
}

/** Recursively serialize compact JSON with Python's default separators. */
function compactJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(item => compactJson(item)).join(', ')}]`
  }
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>
    const parts = Object.keys(record).map(key => `${JSON.stringify(key)}: ${compactJson(record[key])}`)
    return `{${parts.join(', ')}}`
  }
  return pyJsonScalar(value)
}

/**
 * Serialize JSON like Python `json.dumps(value, ensure_ascii=False)`.
 * @param value - value to serialize.
 * @returns compact JSON text with Python's default key/value spacing.
 */
export function pyJsonCompact(value: unknown): string {
  return compactJson(value)
}

/** Recursively serialize indented JSON with Python's separators and indentation. */
function indentedJson(value: unknown, level: number, indent: number): string {
  const pad = (depth: number): string => ' '.repeat(indent * depth)
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]'
    const inner = value.map(item => `${pad(level + 1)}${indentedJson(item, level + 1, indent)}`)
    return `[\n${inner.join(',\n')}\n${pad(level)}]`
  }
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>
    const keys = Object.keys(record)
    if (keys.length === 0) return '{}'
    const inner = keys.map((key) => {
      const child = indentedJson(record[key], level + 1, indent)
      return `${pad(level + 1)}${JSON.stringify(key)}: ${child}`
    })
    return `{\n${inner.join(',\n')}\n${pad(level)}}`
  }
  return pyJsonScalar(value)
}

/**
 * Serialize JSON like Python `json.dumps(value, ensure_ascii=False, indent=1)`.
 * @param value - value to serialize.
 * @param indent - spaces per level (default 1).
 * @returns indented JSON text without a trailing newline.
 */
export function pyJsonIndented(value: unknown, indent = 1): string {
  return indentedJson(value, 0, indent)
}

/** Represent a string as Python `repr` for simple dictionary output. */
function pyStringRepr(value: string): string {
  const escaped = value.replaceAll('\\', '\\\\').replaceAll("'", "\\'")
  return `'${escaped}'`
}

/**
 * Format a string-to-number counter like Python `str(dict(counter))`.
 * @param counts - ordered counter entries.
 * @returns Python dictionary text.
 */
export function formatCountDict(counts: ReadonlyMap<string, number>): string {
  const parts = [...counts.entries()].map(([key, value]) => `${pyStringRepr(key)}: ${value}`)
  return `{${parts.join(', ')}}`
}
