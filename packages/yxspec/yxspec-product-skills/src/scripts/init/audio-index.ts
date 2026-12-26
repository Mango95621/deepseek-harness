/**
 * Audio resource index CLI: generate the mapping skeleton, build
 * `audio-index.md`/`audio-index.json`, or verify them against raw audio and
 * the product specification sound-alert table.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/init/audio-index
 */

import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import { errorMessage } from '../../core/yxspec-common.ts'
import {
  DEFAULT_AUDIO_DIR,
  DEFAULT_CONFIG_MAP,
  DEFAULT_OUT_JSON,
  DEFAULT_OUT_MD,
  DEFAULT_PRD_SPEC,
  runGenMap,
  runIndex,
  runVerify,
} from './audio-index-lib.ts'

/** Model-facing description of the audio resource index operation. */
export const description = 'Generate or verify the audio resource index: build the mapping '
  + 'skeleton, render audio-index.md/json from raw audio and the specification sound-alert '
  + 'table, or gate-check coverage and parameter passthrough.'

/** Operation parameters mirroring the original `audio-index.py` CLI flags and subcommands. */
export const parameters = {
  command: {
    type: 'string',
    enum: ['gen-map', 'index', 'verify'],
    required: true,
    description: 'Subcommand to run: gen-map, index, or verify.',
  },
  audioDir: {
    type: 'string',
    description: 'Audio resource directory relative to the workspace root (default project/inputs/raw/05_audio).',
  },
  prdSpec: {
    type: 'string',
    description: 'Product specification markdown document (default project/inputs/raw/01_产品需求/产品功能规范.md).',
  },
  map: {
    type: 'string',
    description: 'Spec-name to filename mapping YAML path (default project/config/audio_source_map.yaml).',
  },
  outMd: {
    type: 'string',
    description: 'Markdown index output path for index/verify (default project/inputs/parsed/05_audio/audio-index.md).',
  },
  outJson: {
    type: 'string',
    description: 'JSON index output path for index/verify (default project/inputs/extracted/init/audio/audio-index.json).',
  },
  json: {
    type: 'boolean',
    description: 'Pretty-print the emitted JSON payload when true.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the audio resource index subcommand.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  try {
    const audioDir = args.audioDir ?? DEFAULT_AUDIO_DIR
    const prdSpec = args.prdSpec ?? DEFAULT_PRD_SPEC
    const mapPath = args.map ?? DEFAULT_CONFIG_MAP
    const outMd = args.outMd ?? DEFAULT_OUT_MD
    const outJson = args.outJson ?? DEFAULT_OUT_JSON
    const asJson = args.json === true
    if (args.command === 'gen-map') {
      return runGenMap(audioDir, prdSpec, mapPath, asJson, ctx.cwd)
    }
    if (args.command === 'index') {
      return runIndex(audioDir, prdSpec, mapPath, outMd, outJson, asJson, ctx.cwd)
    }
    return runVerify(audioDir, prdSpec, mapPath, outMd, outJson, asJson, ctx.cwd)
  } catch (error) {
    return { exitCode: 1, output: errorMessage(error) }
  }
}
