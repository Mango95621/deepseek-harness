/**
 * Deterministically render a prompt template by longest-anchor-first replacement.
 * @module @deepseek-ai/dsh-yxspec-coding-skills/src/scripts/render-prompt
 */

import { readFileSync } from 'node:fs'
import { normalize, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { errorMessage, pyRepr } from './scope-scan.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

const EXIT_USAGE = 2
const EXIT_REQUIRE = 3
const EXIT_IO = 4
const START = '\x00R:'
const END = ':R\x00'

/** Model-facing description of the prompt renderer. */
export const description = 'Render a prompt template by deterministic anchor replacement, '
  + 'failing when required anchors are missing or mapped anchors remain.'

/** Operation parameters mirroring the original `render_prompt.py` CLI flags. */
export const parameters = {
  prompt: {
    type: 'string',
    required: true,
    description: 'Prompt template file; read-only, never written back.',
  },
  map: {
    type: 'array',
    items: { type: 'string' },
    description: 'Anchor replacement pairs in ANCHOR=VALUE form (repeatable).',
  },
  require: {
    type: 'array',
    items: { type: 'string' },
    description: 'Anchors that must occur at least once; missing anchors exit 3.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Parse ANCHOR=VALUE pairs, rejecting malformed or duplicate anchors. */
function parsePairs(raw: readonly string[]): Map<string, string> {
  const pairs = new Map<string, string>()
  for (const item of raw) {
    const separator = item.indexOf('=')
    if (separator <= 0) throw new Error(`--map expects ANCHOR=VALUE, got: ${pyRepr(item)}`)
    const anchor = item.slice(0, separator)
    const value = item.slice(separator + 1)
    if (pairs.has(anchor)) throw new Error(`duplicate anchor: ${pyRepr(anchor)}`)
    pairs.set(anchor, value)
  }
  return pairs
}

/** Count non-overlapping occurrences of a non-empty needle. */
function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1
}

/** Python-style `json.dumps` string literal, optionally ASCII-escaped. */
function pyJsonString(value: string, ensureAscii: boolean): string {
  const encoded = JSON.stringify(value)
  if (!ensureAscii) return encoded
  return encoded.replace(/[^\x00-\x7F]/g, ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

/** Format an error payload like Python's `json.dumps` with default separators. */
function errorPayload(error: string, ensureAscii: boolean, extra = ''): string {
  return `{"ok": false, "error": ${pyJsonString(error, ensureAscii)}${extra}}`
}

/** Format an OSError like Python's exception text for the raw argument path. */
function osReadError(error: unknown, path: string): string {
  const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : ''
  if (code === 'ENOENT') return `[Errno 2] No such file or directory: ${pyRepr(path)}`
  if (code === 'EACCES' || code === 'EPERM') return `[Errno 13] Permission denied: ${pyRepr(path)}`
  if (code === 'EISDIR') return `[Errno 21] Is a directory: ${pyRepr(path)}`
  return errorMessage(error)
}

/** Replace all anchors once via NUL sentinels, longest anchor first. */
function render(text: string, pairs: Map<string, string>): [string, Map<string, number>] {
  const order = [...pairs.keys()].sort((left, right) => right.length - left.length)
  let carried = text
  const counts = new Map<string, number>()
  for (const [rank, anchor] of order.entries()) {
    const token = `${START}${rank}${END}`
    const found = countOccurrences(carried, anchor)
    if (found > 0) counts.set(anchor, found)
    carried = carried.replaceAll(anchor, token)
  }
  for (const [rank, anchor] of order.entries()) {
    const value = pairs.get(anchor) ?? ''
    carried = carried.replaceAll(`${START}${rank}${END}`, () => value)
  }
  return [carried, counts]
}

/**
 * Run the deterministic prompt renderer.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, rendered prompt or error JSON, and diagnostic data.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  let pairs: Map<string, string>
  try {
    pairs = parsePairs(args.map ?? [])
  } catch (error) {
    const message = errorMessage(error)
    const payload = { ok: false, error: message }
    return { exitCode: EXIT_USAGE, output: errorPayload(message, true), data: payload }
  }
  let text: string
  try {
    text = readFileSync(resolve(ctx.cwd, args.prompt), 'utf8')
  } catch (error) {
    const message = `read failed: ${osReadError(error, args.prompt)}`
    const payload = { ok: false, error: message }
    return { exitCode: EXIT_IO, output: errorPayload(message, true), data: payload }
  }

  const [rendered, counts] = render(text, pairs)
  const missing = (args.require ?? []).filter(anchor => (counts.get(anchor) ?? 0) === 0)
  if (missing.length > 0) {
    const payload = { ok: false, error: 'REQUIRED_ANCHOR_MISSING', missing }
    const list = `[${missing.map(item => pyJsonString(item, false)).join(', ')}]`
    return {
      exitCode: EXIT_REQUIRE,
      output: errorPayload('REQUIRED_ANCHOR_MISSING', false, `, "missing": ${list}`),
      data: payload,
    }
  }

  const residue: Record<string, number> = {}
  for (const anchor of pairs.keys()) {
    const count = countOccurrences(rendered, anchor)
    if (count > 0) residue[anchor] = count
  }
  if (Object.keys(residue).length > 0) {
    const payload = { ok: false, error: 'ANCHOR_RESIDUE', residue }
    const entries = Object.entries(residue)
      .map(([anchor, count]) => `${pyJsonString(anchor, false)}: ${count}`)
      .join(', ')
    return {
      exitCode: EXIT_REQUIRE,
      output: errorPayload('ANCHOR_RESIDUE', false, `, "residue": {${entries}}`),
      data: payload,
    }
  }

  const diagnostic = {
    ok: true,
    prompt: normalize(args.prompt),
    replacements: Object.fromEntries(counts),
    declared: [...pairs.keys()].sort(),
  }
  return { exitCode: 0, output: rendered, data: diagnostic }
}
