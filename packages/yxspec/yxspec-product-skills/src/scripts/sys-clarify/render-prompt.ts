/**
 * Deterministically render a worker prompt template by longest-anchor-first replacement
 * through a NUL-delimited sentinel channel.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/sys-clarify/render-prompt
 */

import { readFileSync } from 'node:fs'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import {
  countOccurrences,
  displayPath,
  errorMessage,
  osErrorText,
  pyJsonDumps,
  pyRepr,
  resolvePath,
} from '../clarify/yxspec-common.ts'

const EXIT_USAGE = 2
const EXIT_REQUIRE = 3
const EXIT_IO = 4
const START = '\x00R:'
const END = ':R\x00'

/** Model-facing description of the prompt renderer. */
export const description = 'Render a prompt template by deterministic anchor replacement: '
  + 'longest anchors first through a sentinel channel, with optional required-anchor checks.'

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

/** Rendered prompt text and per-anchor replacement counts. */
export interface RenderResult {
  /** Rendered prompt text. */
  rendered: string
  /** Occurrence counts for each replaced anchor. */
  counts: Record<string, number>
}

/**
 * Parse `ANCHOR=VALUE` pairs, rejecting malformed or duplicate anchors.
 * @param raw - raw map entries.
 * @returns the anchor/value map.
 */
export function parseAnchorPairs(raw: readonly string[]): Map<string, string> {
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

/**
 * Replace every anchor once via sentinel tokens, longest anchor first.
 * @param text - template text.
 * @param pairs - anchor/value pairs.
 * @returns rendered text and replacement counts.
 */
export function renderPromptText(text: string, pairs: ReadonlyMap<string, string>): RenderResult {
  const order = [...pairs.keys()].sort((left, right) => right.length - left.length)
  let carried = text
  const counts: Record<string, number> = {}
  for (const [rank, anchor] of order.entries()) {
    const token = `${START}${rank}${END}`
    const found = countOccurrences(carried, anchor)
    if (found > 0) counts[anchor] = found
    carried = carried.replaceAll(anchor, token)
  }
  for (const [rank, anchor] of order.entries()) {
    const value = pairs.get(anchor) ?? ''
    carried = carried.replaceAll(`${START}${rank}${END}`, () => value)
  }
  return { rendered: carried, counts }
}

/**
 * Render a prompt template by deterministic anchor replacement.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, rendered prompt or error JSON, and diagnostic data.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  let pairs: Map<string, string>
  try {
    pairs = parseAnchorPairs(args.map ?? [])
  } catch (error) {
    const payload = { ok: false, error: errorMessage(error) }
    return {
      exitCode: EXIT_USAGE,
      output: pyJsonDumps(payload, { ensureAscii: true }),
      data: payload,
    }
  }

  let text: string
  try {
    text = readFileSync(resolvePath(ctx.cwd, args.prompt), 'utf8')
  } catch (error) {
    const payload = { ok: false, error: `read failed: ${osErrorText(error, args.prompt)}` }
    return {
      exitCode: EXIT_IO,
      output: pyJsonDumps(payload, { ensureAscii: true }),
      data: payload,
    }
  }

  const { rendered, counts } = renderPromptText(text, pairs)
  const missing = (args.require ?? []).filter(anchor => (counts[anchor] ?? 0) === 0)
  if (missing.length > 0) {
    const payload = { ok: false, error: 'REQUIRED_ANCHOR_MISSING', missing }
    return {
      exitCode: EXIT_REQUIRE,
      output: pyJsonDumps(payload, { ensureAscii: true }),
      data: payload,
    }
  }

  const diagnostic = {
    ok: true,
    prompt: displayPath(args.prompt),
    replacements: counts,
    declared: [...pairs.keys()].sort(),
  }
  return { exitCode: 0, output: rendered, data: diagnostic }
}
