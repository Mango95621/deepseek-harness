/**
 * Link exported variant state images back into every screen manifest.
 * @module @deepseek-ai/dsh-yxspec-uiue-parse/src/scripts/variants-link
 */

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { EOL } from 'node:os'
import path from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from './types.ts'

type JsonObject = Record<string, unknown>

/** Model-facing description. */
export const description = 'Link the exported variant state images (variants.json) back into each screen manifest variant records.'

/** Operation parameters. */
export const parameters = {
  root: { type: 'string', description: 'Path to the parsed_ui_ue directory. Defaults to project/inputs/parsed_ui_ue.' },
} as const satisfies ParameterSchemaSpec

/** Validated operation arguments. */
export type Args = InferArgs<typeof parameters>

function isRecord(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asObject(value: unknown): JsonObject {
  return isRecord(value) ? value : {}
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function isDir(target: string): boolean {
  try {
    return statSync(target).isDirectory()
  } catch (error) {
    // Missing paths are not directories.
    void error
    return false
  }
}

function manifestPaths(root: string): string[] {
  const uiDir = path.join(root, 'ui')
  if (!isDir(uiDir)) return []
  const manifests: string[] = []
  const domains = readdirSync(uiDir, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
    .map(entry => entry.name)
    .sort()
  for (const domain of domains) {
    const domainDir = path.join(uiDir, domain)
    let screens: string[]
    try {
      screens = readdirSync(domainDir).filter(name => !name.startsWith('.')).sort()
    } catch (error) {
      // Unreadable domain directories contribute no manifests.
      void error
      continue
    }
    for (const screen of screens) {
      const screenDir = path.join(domainDir, screen)
      if (!isDir(screenDir)) continue
      const manifest = path.join(screenDir, 'manifest.json')
      if (existsSync(manifest)) manifests.push(manifest)
    }
  }
  return manifests
}

function getByKey(record: JsonObject, key: unknown): unknown {
  if (typeof key !== 'string') return undefined
  return Object.hasOwn(record, key) ? record[key] : undefined
}

function platformText(text: string): string {
  return EOL === '\n' ? text : text.replace(/\n/g, EOL)
}

/**
 * Run the variant linking operation.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, log lines, optional structured data.
 */
// oxlint-disable-next-line typescript/require-await -- async is required by the script module contract.
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const rootArg = args.root ?? 'project/inputs/parsed_ui_ue'
  const root = path.resolve(ctx.cwd, rootArg)
  const variantsPath = path.join(root, 'variants', 'variants.json')
  if (!existsSync(variantsPath)) {
    return { exitCode: 2, output: `缺 ${rootArg}${path.sep}variants${path.sep}variants.json` }
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(variantsPath, 'utf8'))
    const sets = asObject(asObject(parsed).sets)
    let linked = 0
    let missing = 0
    let screens = 0
    for (const manifestPath of manifestPaths(root)) {
      const manifest = asObject(JSON.parse(readFileSync(manifestPath, 'utf8')))
      let changed = false
      for (const rawElement of asArray(manifest.elements)) {
        const element = asObject(rawElement)
        const variant = element.variant
        if (!isRecord(variant) || Object.keys(variant).length === 0) continue
        const recValue = getByKey(sets, variant.set)
        if (!isRecord(recValue) || Object.keys(recValue).length === 0) continue
        const rec = recValue
        const states = new Map<string, string>()
        for (const rawState of asArray(rec.states)) {
          const state = asObject(rawState)
          if (typeof state.file === 'string' && state.file !== '' && typeof state.value === 'string') {
            states.set(state.value, state.file)
          }
        }
        const images: Record<string, string> = {}
        const imagesMissing: unknown[] = []
        for (const rawValue of asArray(variant.all)) {
          if (typeof rawValue === 'string' && states.has(rawValue)) {
            images[rawValue] = `variants/${states.get(rawValue) ?? ''}`
          } else {
            imagesMissing.push(rawValue)
          }
        }
        variant.images = images
        variant.images_missing = imagesMissing
        linked += Object.keys(images).length
        missing += imagesMissing.length
        changed = true
      }
      if (changed) {
        writeFileSync(manifestPath, platformText(JSON.stringify(manifest, null, 1)), 'utf8')
        screens += 1
      }
    }
    return {
      exitCode: 0,
      output: `已链接 ${screens} 个屏的 manifest；状态图引用 ${linked} 条；设计稿引用但集合里没有节点的取值 ${missing} 条`,
      data: { screens, linked, missing },
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { exitCode: 1, output: message }
  }
}
