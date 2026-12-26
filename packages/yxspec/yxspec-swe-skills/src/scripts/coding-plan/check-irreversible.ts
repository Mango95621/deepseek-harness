/**
 * Determine whether source anchors hit an irreversible entity using deterministic
 * regex rules from the project storage-anchors config.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/coding-plan/check-irreversible
 */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { isFile, isRecord, parseYamlSubset, pyStr } from '../../core/plan-io.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Default project anchors config path. */
const DEFAULT_ANCHORS_FILE = 'project/config/storage_anchors.yaml'

/** One parsed irreversible-anchor rule. */
export interface AnchorRule {
  id: unknown
  match: string
  file: string
  level: unknown
}

/** One rule hit against a source anchor. */
export interface IrreversibleHit {
  anchor: string
  rule_id: unknown
  level: unknown
  matched_by: 'match' | 'file'
}

/**
 * Load irreversible-anchor rules from the YAML config.
 * @param yamlPath - resolved config path.
 * @returns rule list, or null when the file is missing.
 */
export function loadRules(yamlPath: string): AnchorRule[] | null {
  if (!isFile(yamlPath)) return null
  const parsed = parseYamlSubset(readFileSync(yamlPath, 'utf8'))
  const data = isRecord(parsed) ? parsed : {}
  const rawRules = data.irreversible_anchors
  const rules: AnchorRule[] = []
  if (!Array.isArray(rawRules)) return rules
  for (const raw of rawRules) {
    if (!isRecord(raw)) continue
    const matchRaw = raw.match
    const match = typeof matchRaw === 'string' ? matchRaw.trim() : ''
    if (!match) continue
    const fileRaw = raw.file
    rules.push({
      id: Object.hasOwn(raw, 'id') ? raw.id : '',
      match,
      file: typeof fileRaw === 'string' ? fileRaw.trim() : '',
      level: Object.hasOwn(raw, 'level') ? raw.level : '',
    })
  }
  return rules
}

/**
 * Match every anchor against the rules in order, recording the first hit.
 * @param rules - parsed rules.
 * @param anchors - source anchors to test.
 * @returns one hit per matching anchor.
 */
export function check(rules: readonly AnchorRule[], anchors: readonly string[]): IrreversibleHit[] {
  const compiled: Array<{ rxm: RegExp; rxf: RegExp | null; rule: AnchorRule }> = []
  for (const rule of rules) {
    let rxm: RegExp
    try {
      rxm = new RegExp(rule.match)
    } catch (_error) {
      // An invalid match regex skips the whole rule, matching the original script.
      continue
    }
    let rxf: RegExp | null = null
    if (rule.file) {
      try {
        rxf = new RegExp(rule.file)
      } catch (_error) {
        // An invalid file regex disables only the file channel.
        rxf = null
      }
    }
    compiled.push({ rxm, rxf, rule })
  }
  const hits: IrreversibleHit[] = []
  for (const anchor of anchors) {
    for (const { rxm, rxf, rule } of compiled) {
      const matchHit = rxm.test(anchor)
      const fileHit = rxf !== null && rxf.test(anchor)
      if (matchHit || fileHit) {
        hits.push({
          anchor,
          rule_id: rule.id,
          level: rule.level,
          matched_by: matchHit ? 'match' : 'file',
        })
        break
      }
    }
  }
  return hits
}

/** Model-facing description of the irreversible-anchor checker. */
export const description = 'Check whether source_anchors match irreversible entities defined in '
  + 'project/config/storage_anchors.yaml; prints a JSON verdict and always exits 0 when the config is readable.'

/** Operation parameters mirroring the original `check_irreversible.py` CLI flags. */
export const parameters = {
  anchorsFile: {
    type: 'string',
    description: 'Storage anchors config path (default project/config/storage_anchors.yaml).',
  },
  anchor: {
    type: 'array',
    items: { type: 'string' },
    description: 'Single source anchor; may be repeated.',
  },
  anchorsJsonFile: {
    type: 'string',
    description: 'JSON file containing a source_anchor string array, merged with anchor.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Check anchors against the irreversible-entity config.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured verdict.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const anchors = [...(args.anchor ?? [])]
  if (args.anchorsJsonFile) {
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(resolve(ctx.cwd, args.anchorsJsonFile), 'utf8'))
    } catch (error) {
      return {
        exitCode: 1,
        output: `anchors JSON 读取失败: ${error instanceof Error ? error.message : String(error)}`,
      }
    }
    if (Array.isArray(parsed)) {
      for (const item of parsed) anchors.push(pyStr(item))
    }
  }

  const anchorsFile = resolve(ctx.cwd, args.anchorsFile ?? DEFAULT_ANCHORS_FILE)
  let rules: AnchorRule[] | null
  try {
    rules = loadRules(anchorsFile)
  } catch (error) {
    return {
      exitCode: 1,
      output: `anchors config 读取失败: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  if (rules === null) {
    const payload = {
      configured: false,
      checked: anchors.length,
      hits: [],
      has_irreversible: false,
      note: 'anchors config not found; defer to LLM heuristic',
    }
    return { exitCode: 0, output: JSON.stringify(payload, null, 2), data: payload }
  }
  const hits = check(rules, anchors)
  const payload = {
    configured: true,
    rules_count: rules.length,
    checked: anchors.length,
    hits,
    has_irreversible: hits.length > 0,
  }
  return { exitCode: 0, output: JSON.stringify(payload, null, 2), data: payload }
}
