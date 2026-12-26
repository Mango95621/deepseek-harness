/**
 * Replayable post-processing of approximate-ingested slices: rename Chinese names and radio state variants,
 * then synchronize mapping tables and the global ingest manifest.
 * @module @deepseek-ai/dsh-yxspec-ui-design-skills/src/scripts/lvgl-pro-design-replica/postfix-semantic-names
 */

import { existsSync, readFileSync, readdirSync, renameSync, unlinkSync, copyFileSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { errorMessage, pyJsonIndented } from './script-utils.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Default images directory when `UIUE_IMG_DIR` is unset. */
const DEFAULT_IMG = 'project/inputs/parsed_ui_ue/ui/images'

/** Default manifest path when `UIUE_MANIFEST` is unset. */
const DEFAULT_MANIFEST = 'project/inputs/parsed_ui_ue/ui/ingest-manifest.json'

/** Default mapping-table directory. */
const DEFAULT_MAPDIR = 'project/runtime/uiue-parse/lvgl-pro'

/** Rename pairs applied to slice files, mapping tables, and the manifest. */
export const RENAMES: ReadonlyArray<readonly [string, string]> = [
  ['qt_矩形', 'qt_ac_rect_pop'],
  ['qt_radio_FM_btn', 'qt_radio_FM_btn_on'],
  ['qt_radio_FM_btn_v2', 'qt_radio_FM_btn_off'],
  ['qt_radio_AM_btn', 'qt_radio_AM_btn_off'],
  ['qt_radio_AM_btn_v2', 'qt_radio_AM_btn_on'],
  ['qt_radio_btn_collect', 'qt_radio_btn_collect_on'],
  ['qt_radio_btn_collect_v2', 'qt_radio_btn_collect_off'],
]

/** A JSON object record. */
type JsonRecord = Record<string, unknown>

/** Whether a value is a plain JSON object. */
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Move a file, falling back to copy/unlink across devices like `shutil.move`. */
function moveFile(source: string, destination: string): void {
  try {
    renameSync(source, destination)
    return
  } catch (error) {
    const code = isRecord(error) && typeof error.code === 'string' ? error.code : ''
    if (code !== 'EXDEV') throw error
  }
  copyFileSync(source, destination)
  unlinkSync(source)
}

/** Model-facing description of the semantic-name post-processor. */
export const description = 'Rename approximate-ingested slice files to semantic names and synchronize '
  + 'LVGL mapping tables and the global ingest manifest.'

/** Operation parameters mirroring the original script environment configuration. */
export const parameters = {
  imgDir: {
    type: 'string',
    description: 'Images directory; defaults to UIUE_IMG_DIR or project/inputs/parsed_ui_ue/ui/images.',
  },
  manifest: {
    type: 'string',
    description: 'Ingest manifest path; defaults to UIUE_MANIFEST or project/inputs/parsed_ui_ue/ui/ingest-manifest.json.',
  },
  mapDir: {
    type: 'string',
    description: 'Mapping-table directory; defaults to project/runtime/uiue-parse/lvgl-pro.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run semantic-name post-processing.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, report lines, and renamed/synchronized file lists.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const lines: string[] = []
  const renamed: string[] = []
  const syncedMaps: string[] = []
  try {
    const imgArg = args.imgDir !== undefined
      ? args.imgDir
      : (process.env.UIUE_IMG_DIR ?? DEFAULT_IMG)
    const manifestArg = args.manifest !== undefined
      ? args.manifest
      : (process.env.UIUE_MANIFEST ?? DEFAULT_MANIFEST)
    const mapArg = args.mapDir !== undefined ? args.mapDir : DEFAULT_MAPDIR
    const imgDir = resolve(ctx.cwd, imgArg)
    const manifestPath = resolve(ctx.cwd, manifestArg)
    const mapDir = resolve(ctx.cwd, mapArg)

    for (const [oldName, newName] of RENAMES) {
      const source = join(imgDir, `${oldName}.png`)
      const destination = join(imgDir, `${newName}.png`)
      if (existsSync(source) && !existsSync(destination)) {
        moveFile(source, destination)
        renamed.push(oldName)
        lines.push(`改名: ${oldName} -> ${newName}`)
      }
    }

    let mapEntries: string[] = []
    try {
      mapEntries = readdirSync(mapDir)
        .filter(name => !name.startsWith('.') && name.endsWith('_map.json'))
        .sort()
    } catch (_error) {
      // Missing mapping directories contribute no mapping tables.
      mapEntries = []
    }
    for (const entry of mapEntries) {
      const mapFile = join(mapDir, entry)
      const parsed: unknown = JSON.parse(readFileSync(mapFile, 'utf8'))
      if (!isRecord(parsed)) throw new Error(`invalid mapping table: ${entry}`)
      const mappingRaw = parsed.mapping
      const clustersRaw = parsed.clusters
      if (!isRecord(mappingRaw) || !isRecord(clustersRaw)) {
        throw new Error(`invalid mapping table: ${entry}`)
      }
      let changed = false
      for (const [key, value] of Object.entries(mappingRaw)) {
        for (const [oldName, newName] of RENAMES) {
          if (value === oldName) {
            mappingRaw[key] = newName
            changed = true
          }
        }
      }
      for (const [key, value] of Object.entries(clustersRaw)) {
        if (typeof value !== 'string') continue
        const base = basename(value).slice(0, -4)
        for (const [oldName, newName] of RENAMES) {
          if (base === oldName) {
            clustersRaw[key] = value.replaceAll(`${oldName}.png`, `${newName}.png`)
            changed = true
          }
        }
      }
      if (changed) {
        writeFileSync(mapFile, pyJsonIndented(parsed), 'utf8')
        syncedMaps.push(entry)
        lines.push(`映射表同步: ${basename(mapFile)}`)
      }
    }

    if (existsSync(manifestPath)) {
      const parsed: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'))
      if (!isRecord(parsed)) throw new Error(`invalid manifest: ${manifestArg}`)
      for (const [oldName, newName] of RENAMES) {
        if (Object.hasOwn(parsed, oldName) && !Object.hasOwn(parsed, newName)) {
          const entry = parsed[oldName]
          if (!isRecord(entry)) throw new Error(`invalid manifest entry: ${oldName}`)
          parsed[newName] = entry
          entry.kept = newName
        }
      }
      writeFileSync(manifestPath, pyJsonIndented(parsed), 'utf8')
    }
    lines.push('done')
    return {
      exitCode: 0,
      output: lines.join('\n'),
      data: { renamed, syncedMaps, manifest: manifestPath },
    }
  } catch (error) {
    const message = errorMessage(error)
    lines.push(message)
    return {
      exitCode: 1,
      output: lines.join('\n'),
      data: { ok: false, error: message, renamed, syncedMaps },
    }
  }
}
