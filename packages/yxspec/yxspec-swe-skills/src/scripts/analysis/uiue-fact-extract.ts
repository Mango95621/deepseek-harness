/**
 * uiue-link step 1: extract interaction facts and clustered UXUs from the parsed
 * UIUE tree, attach as-built evidence, and write `uiue_facts.json`.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/analysis/uiue-fact-extract
 */

import { mkdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import * as uiueLink from './uiue-link.ts'
import { frameDomains, loadDomains } from './uiue-screen-map.ts'
import {
  asArray,
  errorMessage,
  isRecord,
  loadYamlSubset,
  normalizePath,
  posixPath,
  pyJsonCompact,
} from './partial-io.ts'
import type { JsonRecord } from './partial-io.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Default as-built UI tree path. */
export const DEFAULT_TREE = 'project/inputs/raw/06_ui_ue界面树/uiue-tree.json'

/** Candidate parsed UIUE roots in probe order. */
const PARSED_ROOT_CANDIDATES = [
  'project/inputs/parsed_ui_ue',
  'project/specs/parsed_ui_ue',
] as const

/** Model-facing description of the fact-extraction operation. */
export const description = 'Extract UIUE interaction facts (UXF) and clustered interaction units '
  + '(UXU) from parsed_ui_ue/ue/**.md, attribute domains via the screen map, include as-built '
  + 'evidence, and write uiue_facts.json.'

/** Operation parameters mirroring the original `uiue-fact-extract.py` CLI flags. */
export const parameters = {
  config: {
    type: 'string',
    required: true,
    description: 'Track swe-swr-config.yaml (provides the functional-domain list).',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Output path for uiue_facts.json.',
  },
  parsedRoot: {
    type: 'string',
    description: 'Parsed UIUE root (default probes project/inputs/parsed_ui_ue then project/specs/parsed_ui_ue).',
  },
  tree: {
    type: 'string',
    default: DEFAULT_TREE,
    description: 'As-built UI tree uiue-tree.json path (optional file).',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch (_error) {
    return false
  }
}

function counter(values: readonly string[]): Record<string, number> {
  const out: Record<string, number> = {}
  for (const value of values) out[value] = (out[value] ?? 0) + 1
  return out
}

/**
 * Run UIUE fact extraction.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON summary, and the extracted payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const cwd = ctx.cwd
  try {
    let rootDisplay: string
    if (args.parsedRoot) {
      rootDisplay = args.parsedRoot
    } else {
      const found = PARSED_ROOT_CANDIDATES.find(candidate => isDirectory(resolve(cwd, candidate)))
      rootDisplay = found ?? PARSED_ROOT_CANDIDATES[0]
    }
    let cfg: JsonRecord
    try {
      cfg = loadYamlSubset(args.config, cwd)
    } catch (error) {
      const payload = { ok: false, error: `config_load_failed: ${errorMessage(error)}` }
      return { exitCode: 2, output: pyJsonCompact(payload), data: payload }
    }
    const domainNames = new Set<string>()
    for (const domain of asArray(cfg.domains)) {
      if (isRecord(domain) && typeof domain.name === 'string') domainNames.add(domain.name)
    }
    let screenMap: Record<string, string[]>
    let mapSource: string
    try {
      const loaded = loadDomains(cwd)
      screenMap = loaded[0]
      mapSource = loaded[1]
    } catch (error) {
      const payload = { ok: false, error: `screen_map: ${errorMessage(error)}` }
      return { exitCode: 2, output: pyJsonCompact(payload), data: payload }
    }
    const trackMap: Record<string, string[]> = {}
    for (const [key, value] of Object.entries(screenMap)) {
      if (domainNames.has(key)) trackMap[key] = value
    }

    const facts = uiueLink.extractFacts(resolve(cwd, rootDisplay))
    const units = uiueLink.clusterUnits(facts, trackMap, frameDomains)
    const treeDisplay = args.tree && args.tree !== '' ? args.tree : DEFAULT_TREE
    const asbuilt = uiueLink.loadAsbuilt(resolve(cwd, treeDisplay))
    const unassigned = units.filter(unit => unit.domains.length === 0).map(unit => unit.id)

    const stats = {
      facts: facts.length,
      units: units.length,
      facts_by_kind: counter(facts.map(fact => fact.kind)),
      units_by_kind: counter(units.map(unit => unit.kind)),
      units_by_domain: counter(units.flatMap(unit => unit.domains)),
      pending_units: units.filter(unit => unit.pending.length > 0).length,
      unassigned_units: unassigned.length,
      asbuilt_frames: Object.keys(asbuilt).length,
    }
    const out = {
      schema: 'uiue-facts/v1',
      parsed_root: posixPath(rootDisplay),
      screen_map_source: normalizePath(mapSource),
      asbuilt_source: Object.keys(asbuilt).length > 0 ? treeDisplay : null,
      stats,
      units,
      facts,
      asbuilt,
    }
    const outAbs = resolve(cwd, args.out)
    mkdirSync(dirname(outAbs), { recursive: true })
    writeFileSync(outAbs, `${JSON.stringify(out, null, 1)}\n`, 'utf8')
    const result = {
      ok: unassigned.length === 0,
      out: posixPath(args.out),
      ...stats,
      unassigned_sample: unassigned.slice(0, 10),
    }
    return {
      exitCode: unassigned.length === 0 ? 0 : 1,
      output: JSON.stringify(result, null, 2),
      data: result,
    }
  } catch (error) {
    return { exitCode: 1, output: errorMessage(error) }
  }
}
