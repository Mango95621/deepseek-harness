/**
 * Purge elements that are hidden in MasterGo but present in legacy parsed_ui_ue artifacts.
 * @module @deepseek-ai/dsh-yxspec-uiue-parse/src/scripts/mg-purge-hidden
 */

import { globSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from './types.ts'

/** Whether a value is a plain JSON object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Whether a value counts as truthy in the Python sense. */
function truthy(value: unknown): boolean {
  if (value === undefined || value === null || value === false || value === 0) return false
  if (typeof value === 'string' || Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/** Python-style `str` for a value. */
function pyStr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  return ''
}

/** Whether a path names an existing file. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (error) {
    // Missing or unreadable paths count as absent.
    void error
    return false
  }
}

/** Normalize a path for use inside a glob pattern. */
function globPath(path: string): string {
  return path.replaceAll('\\', '/')
}

/** Read a UTF-8 text file with Python-style universal newline translation. */
function readText(path: string): string {
  return readFileSync(path, 'utf8').replace(/\r\n?/g, '\n')
}

/**
 * Load one JSON file.
 * @param path - file path.
 * @returns the parsed JSON value.
 */
function loadJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8'))
}

/**
 * Write one JSON file with the original two-space-equivalent indent of 1.
 * @param path - output path.
 * @param value - JSON value to write.
 */
function dumpJson(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value, null, 1), 'utf8')
}

/**
 * Collect hidden node ids from a new export's per-screen metadata.
 * @param directory - export directory.
 * @param lines - output lines that receive unreadable-file warnings.
 * @returns hidden entries keyed by node id.
 */
function hiddenFromExport(directory: string, lines: string[]): Map<string, Record<string, unknown>> {
  const hidden = new Map<string, Record<string, unknown>>()
  const pattern = `${globPath(directory)}/*/elements*.json`
  for (const path of globSync(pattern)) {
    try {
      const parsed = loadJson(path)
      if (!isRecord(parsed)) continue
      const skipped: unknown[] = Array.isArray(parsed.skippedHidden) ? parsed.skippedHidden : []
      for (const item of skipped) {
        if (!isRecord(item)) continue
        hidden.set(pyStr(item.nodeId), item)
      }
    } catch (error) {
      // Unreadable or malformed export metadata is skipped with a warning.
      void error
      lines.push(`[warn] 读不了 ${path}`)
    }
  }
  return hidden
}

/** Model-facing description of the hidden-element purge operation. */
export const description = 'Purge hidden MasterGo elements from legacy parsed_ui_ue artifacts by nodeId, '
  + 'removing manifest entries, slice files, export index records, and markdown rows, and report remaining references.'

/** Operation parameters mirroring the original `mg_purge_hidden.py` CLI flags. */
export const parameters = {
  root: {
    type: 'string',
    required: true,
    description: 'Path to the parsed_ui_ue root.',
  },
  export: {
    type: 'string',
    description: 'New export directory whose per-screen elements*.json skippedHidden lists supply hidden node ids.',
  },
  hiddenList: {
    type: 'string',
    description: 'JSON array of {nodeId, name} hidden entries from another source.',
  },
  apply: {
    type: 'boolean',
    description: 'When true, write the purged artifacts; otherwise run a dry-run report.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the hidden-element purge.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and log lines.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const lines: string[] = []
  try {
    const root = resolve(ctx.cwd, args.root)
    const exportArg = args.export ?? ''
    const hiddenListArg = args.hiddenList ?? ''
    const exportDir = exportArg.length > 0 ? resolve(ctx.cwd, exportArg) : ''
    const hiddenListPath = hiddenListArg.length > 0 ? resolve(ctx.cwd, hiddenListArg) : ''
    const apply = args.apply === true

    const hidden = new Map<string, Record<string, unknown>>()
    if (exportDir.length > 0) {
      for (const [key, value] of hiddenFromExport(exportDir, lines)) hidden.set(key, value)
    }
    if (hiddenListPath.length > 0) {
      const loaded = loadJson(hiddenListPath)
      if (!Array.isArray(loaded)) throw new TypeError('hidden list must be a JSON array')
      const items: unknown[] = loaded
      for (const item of items) {
        if (!isRecord(item)) continue
        hidden.set(pyStr(item.nodeId), item)
      }
    }
    if (hidden.size === 0) {
      lines.push('隐藏名单为空：未给 --export/--hidden-list，或导出里 skippedHidden 全空。无需清理。')
      return { exitCode: 0, output: lines.join('\n') }
    }
    lines.push(`隐藏名单 ${hidden.size} 个 nodeId；模式=${apply ? 'APPLY' : 'DRY-RUN'}`)

    let hitTotal = 0
    const names = new Set<unknown>()
    const manifestPattern = `${globPath(root)}/ui/**/manifest.json`
    for (const manifestPath of globSync(manifestPattern).sort()) {
      const manifest = loadJson(manifestPath)
      if (!isRecord(manifest)) throw new TypeError(`manifest is not an object: ${manifestPath}`)
      const elements: unknown[] = Array.isArray(manifest.elements) ? manifest.elements : []
      const hit = elements.filter((element): element is Record<string, unknown> =>
        isRecord(element) && hidden.has(pyStr(element.nodeId)))
      if (hit.length === 0) continue

      const screenDir = dirname(manifestPath)
      const deliverable = basename(screenDir)
      const relativeDir = relative(root, screenDir)
      lines.push(`- ${relativeDir}: 命中 ${hit.length} → ${hit.map(element => `\`${pyStr(element.name)}\``).join(', ')}`)
      hitTotal += hit.length
      for (const element of hit) names.add(element.name)
      if (!apply) continue

      const files = new Set<unknown>()
      for (const element of hit) {
        if (truthy(element.file)) files.add(element.file)
      }
      manifest.elements = elements.filter(element => !(isRecord(element) && hidden.has(pyStr(element.nodeId))))
      const skipped: unknown[] = Array.isArray(manifest.skippedHidden) ? manifest.skippedHidden : []
      const already = new Set<string>()
      for (const entry of skipped) {
        if (isRecord(entry)) already.add(pyStr(entry.nodeId))
      }
      for (const element of hit) {
        if (already.has(pyStr(element.nodeId))) continue
        skipped.push({
          name: element.name ?? null,
          type: element.type ?? null,
          nodeId: element.nodeId ?? null,
          via: 'purged-from-legacy-export',
          purged: true,
        })
      }
      manifest.skippedHidden = skipped
      if (manifest.qtCount !== null && manifest.qtCount !== undefined) {
        const qtCount = Number(manifest.qtCount)
        if (!Number.isFinite(qtCount)) throw new TypeError(`qtCount is not numeric: ${manifestPath}`)
        manifest.qtCount = Math.max(0, Math.trunc(qtCount) - hit.length)
      }
      dumpJson(manifestPath, manifest)

      const imageDir = join(screenDir, '图片')
      for (const fileName of files) {
        if (typeof fileName !== 'string') continue
        const filePath = join(imageDir, fileName)
        if (isFile(filePath)) unlinkSync(filePath)
      }
      const exportIndexPath = join(imageDir, '.export.json')
      if (isFile(exportIndexPath)) {
        const loadedIndex = loadJson(exportIndexPath)
        if (!Array.isArray(loadedIndex)) throw new TypeError(`export index is not an array: ${exportIndexPath}`)
        const indexEntries: unknown[] = loadedIndex
        dumpJson(exportIndexPath, indexEntries.filter(entry => isRecord(entry) && !files.has(entry.file)))
      }
      const markdownPath = join(screenDir, `${deliverable}.md`)
      if (isFile(markdownPath)) {
        const markdownLines = readText(markdownPath).split('\n')
        const dropPrefixes = hit.map(element => `| ${pyStr(element.name)} |`)
        const kept = markdownLines.filter(line => !dropPrefixes.some(prefix => line.startsWith(prefix)))
        writeFileSync(markdownPath, kept.join('\n'), 'utf8')
      }
    }

    lines.push('')
    lines.push(`合计命中 ${hitTotal} 个元素条目（跨屏）。${apply ? '已落盘。' : '（dry-run，未改动；加 --apply 落盘）'}`)

    const refs = new Map<unknown, string[]>()
    for (const sub of ['ue', '澄清']) {
      const pattern = `${globPath(root)}/${sub}/**/*.md`
      for (const docPath of globSync(pattern).sort()) {
        let text: string
        try {
          text = readText(docPath)
        } catch (error) {
          // Unreadable reference documents are skipped.
          void error
          continue
        }
        for (const name of names) {
          if (typeof name === 'string' && name.length > 0 && text.includes(name)) {
            const bucket = refs.get(name)
            if (bucket === undefined) refs.set(name, [relative(root, docPath)])
            else bucket.push(relative(root, docPath))
          }
        }
      }
    }
    if (refs.size > 0) {
      lines.push('')
      lines.push('以下 ue/澄清 文档仍引用这些元素（只报告，需人工/澄清流程判定，本脚本不改）：')
      for (const [name, paths] of refs) {
        lines.push(`  \`${pyStr(name)}\`：${paths.length} 份，如 ${paths[0] ?? ''}`)
      }
    }
    return { exitCode: 0, output: lines.join('\n') }
  } catch (error) {
    lines.push(error instanceof Error ? error.message : String(error))
    return { exitCode: 1, output: lines.join('\n') }
  }
}
