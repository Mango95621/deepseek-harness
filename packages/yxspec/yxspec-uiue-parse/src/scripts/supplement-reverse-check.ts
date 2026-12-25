/**
 * Machine-check the supplement-from-reverse red line: every touched UE document
 * must belong to the existing parsed_ui_ue screen set.
 * @module @deepseek-ai/dsh-yxspec-uiue-parse/src/scripts/supplement-reverse-check
 */

import { readdirSync, statSync } from 'node:fs'
import { join, normalize, resolve, sep } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from './types.ts'

/** Whether a path names an existing directory. */
function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch (error) {
    // Missing or unreadable paths count as absent.
    void error
    return false
  }
}

/** Build a stable key for one (domain, screen) pair. */
function screenKey(domain: string, name: string): string {
  return `${domain}\u0000${name}`
}

/**
 * Enumerate the screens already present under parsed_ui_ue/ue.
 * @param parsed - parsed_ui_ue root.
 * @returns keys for every non-underscore UE markdown document.
 */
function screensOf(parsed: string): Set<string> {
  const known = new Set<string>()
  const ue = join(parsed, 'ue')
  if (!isDir(ue)) return known
  for (const domain of readdirSync(ue).sort()) {
    const domainDir = join(ue, domain)
    if (!isDir(domainDir)) continue
    for (const file of readdirSync(domainDir)) {
      if (file.endsWith('.md') && !file.startsWith('_')) {
        known.add(screenKey(domain, file.slice(0, -3)))
      }
    }
  }
  return known
}

/** Model-facing description of the supplement reverse boundary check. */
export const description = 'Check that every touched parsed_ui_ue UE document belongs to the existing screen '
  + 'set, reporting out-of-bounds screens as red-line violations.'

/** Operation parameters mirroring the original `supplement-reverse-check.py` CLI flags. */
export const parameters = {
  parsed: {
    type: 'string',
    required: true,
    description: 'Path to the parsed_ui_ue product root.',
  },
  reverse: {
    type: 'string',
    required: true,
    description: 'Reverse-semantics root (accepted for CLI compatibility; not read by the boundary check).',
  },
  nameMap: {
    type: 'string',
    description: 'Name map path (accepted for CLI compatibility; not read by the boundary check).',
  },
  touched: {
    type: 'string',
    description: 'Comma-separated UE document paths modified in this round.',
  },
  json: {
    type: 'boolean',
    description: 'Return the JSON payload instead of the summary lines.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the boundary check.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, log lines, and the structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const lines: string[] = []
  try {
    const parsed = resolve(ctx.cwd, args.parsed)
    const known = screensOf(parsed)
    const touched = (args.touched ?? '').split(',').filter(item => item.trim().length > 0)
    const out = {
      ok: true,
      known_screens: known.size,
      touched: 0,
      violations: [] as string[],
    }
    for (const raw of touched) {
      const normalized = normalize(raw)
      const parts = normalized.split(sep)
      if (!parts.includes('ue')) continue
      let index = parts.length - 1
      while (index >= 0 && parts[index] !== 'ue') index -= 1
      if (index >= 0 && parts.length - index >= 3) {
        const domain = parts[index + 1] ?? ''
        const rawName = parts[index + 2] ?? ''
        const name = rawName.endsWith('.md') ? rawName.slice(0, -3) : rawName
        if (!known.has(screenKey(domain, name))) {
          out.violations.push(`${normalized}: 不在 parsed_ui_ue 屏集（红线：禁止新增设计稿外屏）`)
        }
        out.touched += 1
      }
    }
    out.ok = out.violations.length === 0
    if (args.json === true) {
      lines.push(JSON.stringify(out, null, 1))
    } else {
      lines.push(`已知屏 ${out.known_screens} / 触及 ${out.touched} / 越界 ${out.violations.length}`)
      for (const violation of out.violations) {
        lines.push(`VIOLATION: ${violation}`)
      }
    }
    return { exitCode: out.ok ? 0 : 2, output: lines.join('\n'), data: out }
  } catch (error) {
    lines.push(error instanceof Error ? error.message : String(error))
    return { exitCode: 1, output: lines.join('\n') }
  }
}
