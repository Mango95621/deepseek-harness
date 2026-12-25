/**
 * Record hidden variants, tolerated-prefix elements, and empty screens in UI/UE artifacts.
 * @module @deepseek-ai/dsh-yxspec-uiue-parse/src/scripts/mg-fix-residue
 */

import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from './types.ts'

const MARK_INV = '<!-- uiue:invisible-residue -->'
const MARK_EMPTY = '<!-- uiue:empty-screen -->'
const MARK_TOL = '<!-- uiue:tolerated-prefix -->'
const TOL_PREFIX = ['kmqt_', 'wb_']

interface TreeScreen {
  domain: Record<string, unknown>
  screen: Record<string, unknown>
  byId: Map<string, Record<string, unknown>>
}

/** Model-facing description of the residue backfill operation. */
export const description = 'Record hidden variants, tolerated-prefix elements, and empty screens in UI/UE artifacts.'

/** Operation parameters mirroring the original CLI flags. */
export const parameters = {
  tree: {
    type: 'string',
    required: true,
    description: 'Path of the prefix tree JSON.',
  },
  nameMap: {
    type: 'string',
    required: true,
    description: 'Path of the name map JSON produced by extraction.',
  },
  export: {
    type: 'string',
    required: true,
    description: 'Root directory of the raw export.',
  },
  root: {
    type: 'string',
    required: true,
    description: 'UIUE artifact root directory.',
  },
  apply: {
    type: 'boolean',
    description: 'When true, write updated manifests and markdown notes; when false, report only.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Read a UTF-8 file with Python-style universal newline translation. */
function readText(path: string): string {
  return readFileSync(path, 'utf8').replace(/\r\n?/g, '\n')
}

/** Whether a path names an existing file. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (_error) {
    // Missing or unreadable paths count as absent, matching Python's os.path.isfile.
    return false
  }
}

/** Whether a value is a plain JSON object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Return a JSON object, throwing when the value is not one. */
function asRecord(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new TypeError('expected JSON object')
  return value
}

/** Return an array field, treating absent or non-array values as empty. */
function arrayOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

/** Load and parse a JSON file. */
function loadJson(path: string): unknown {
  const parsed: unknown = JSON.parse(readText(path))
  return parsed
}

/** Write pretty-printed JSON with the original encoding and indentation. */
function dumpJson(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value, null, 1), 'utf8')
}

/** Format a value the way Python's str and f-string formatting do. */
function pyText(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (value === true) return 'True'
  if (value === false) return 'False'
  return String(value)
}

/** Compare two strings by code point, matching Python sorting. */
function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

/** Whether a required argument is absent. */
function isMissing(value: unknown): boolean {
  return value === undefined || value === null
}

/** Escape a string for use inside a regular expression. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Strip trailing whitespace like Python's rstrip(). */
function rstripWhitespace(value: string): string {
  return value.replace(/\s+$/, '')
}

/** Strip trailing newlines like Python's rstrip("\n"). */
function rstripNewlines(value: string): string {
  return value.replace(/\n+$/, '')
}

/** Compare two JSON values by value, matching Python dictionary and list equality. */
function deepEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
    return left.every((item, index) => deepEqual(item, right[index]))
  }
  if (isRecord(left) && isRecord(right)) {
    const leftKeys = Object.keys(left)
    const rightKeys = Object.keys(right)
    if (leftKeys.length !== rightKeys.length) return false
    return leftKeys.every(key => Object.hasOwn(right, key) && deepEqual(left[key], right[key]))
  }
  return false
}

/** Index screens by screen node id with their elements keyed by node id. */
function treeIndex(tree: unknown): Map<string, TreeScreen> {
  const out = new Map<string, TreeScreen>()
  if (!isRecord(tree)) return out
  for (const domainRaw of arrayOf(tree.domains)) {
    const domain = asRecord(domainRaw)
    for (const screenRaw of arrayOf(domain.screens)) {
      const screen = asRecord(screenRaw)
      const byId = new Map<string, Record<string, unknown>>()
      for (const elementRaw of arrayOf(screen.elements)) {
        const element = asRecord(elementRaw)
        byId.set(pyText(element.nodeId), element)
      }
      out.set(pyText(screen.nodeId), { domain, screen, byId })
    }
  }
  return out
}

/** Replace or insert a marked markdown note block. */
function replaceMarked(
  path: string,
  marker: string,
  payload: string,
  apply: boolean,
  stats: Record<string, number>,
  key: string,
): void {
  if (!isFile(path)) return
  const text = readText(path)
  const block = `${marker}\n${rstripWhitespace(payload)}\n`
  if (text.includes(marker)) {
    const pattern = new RegExp(`${escapeRegExp(marker)}.*?(?=\\n\\n|\\n#|$)`, 's')
    const updated = text.replace(pattern, () => rstripNewlines(block))
    if (updated !== text) {
      if (apply) writeFileSync(path, updated, 'utf8')
      stats[key] = (stats[key] ?? 0) + 1
    }
    return
  }
  const lines = text.split('\n')
  let insertAt = 0
  for (let i = 0; i < lines.length; i += 1) {
    if ((lines[i] ?? '').startsWith('>')) insertAt = i + 1
  }
  lines.splice(insertAt, 0, `\n${rstripNewlines(block)}`)
  if (apply) writeFileSync(path, lines.join('\n'), 'utf8')
  stats[key] = (stats[key] ?? 0) + 1
}

/**
 * Run the residue backfill operation.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and log lines.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const missing: string[] = []
  if (isMissing(args.tree)) missing.push('--tree')
  if (isMissing(args.nameMap)) missing.push('--name-map')
  if (isMissing(args.export)) missing.push('--export')
  if (isMissing(args.root)) missing.push('--root')
  if (missing.length > 0) {
    return {
      exitCode: 2,
      output: [
        'usage: mg_fix_residue.py [-h] --tree TREE --name-map NM --export EXPORT --root',
        '                         ROOT [--apply]',
        `mg_fix_residue.py: error: the following arguments are required: ${missing.join(', ')}`,
      ].join('\n'),
    }
  }
  const lines: string[] = []
  try {
    const tree = treeIndex(loadJson(resolve(ctx.cwd, args.tree)))
    const nameMapRaw = asRecord(loadJson(resolve(ctx.cwd, args.nameMap)))
    const nameMap = new Map<string, Record<string, unknown>>()
    for (const screenRaw of arrayOf(nameMapRaw.screens)) {
      const screen = asRecord(screenRaw)
      nameMap.set(pyText(screen.screen_nodeId), screen)
    }
    const exportRoot = resolve(ctx.cwd, args.export)
    const root = resolve(ctx.cwd, args.root)
    const apply = args.apply ?? false
    const stats: Record<string, number> = {}
    let invisibleTotal = 0
    let toleratedTotal = 0
    let emptyTotal = 0

    // Sections 1 and 3: hidden variants and empty screens.
    for (const [screenNodeId, record] of nameMap) {
      const dirName = screenNodeId.replaceAll(':', '_')
      const elementsPath = join(exportRoot, dirName, 'elements.json')
      if (!isFile(elementsPath)) continue
      const exported = asRecord(loadJson(elementsPath))
      const deliv = pyText(record.deliverable)
      const domainCode = pyText(record.domain_code)
      const screenDir = join(root, 'ui', domainCode, deliv)
      const manifestPath = join(screenDir, 'manifest.json')
      const mdPath = join(screenDir, `${deliv}.md`)
      const ueMdPath = join(root, 'ue', domainCode, `${deliv}.md`)
      const treeScreen = tree.get(screenNodeId)
      const screenInfo = treeScreen?.screen ?? {}
      const sx = screenInfo.x || 0
      const sy = screenInfo.y || 0
      const byId = treeScreen?.byId ?? new Map<string, Record<string, unknown>>()

      const manifest: Record<string, unknown> | null = isFile(manifestPath)
        ? asRecord(loadJson(manifestPath))
        : null

      // Reconciliation: qtCount comes from the export; tolerated prefixes are counted separately.
      if (manifest !== null) {
        const exportedIds = new Set<string>()
        for (const raw of arrayOf(exported.elements)) exportedIds.add(pyText(asRecord(raw).nodeId))
        for (const raw of arrayOf(exported.invisible)) exportedIds.add(pyText(asRecord(raw).nodeId))
        const toleratedIds: string[] = []
        for (const raw of arrayOf(manifest.elements)) {
          const nodeId = pyText(asRecord(raw).nodeId)
          if (!exportedIds.has(nodeId)) toleratedIds.push(nodeId)
        }
        const wantedQt = Math.trunc(Number(exported.qtCount || 0))
        const currentTolerated = Math.trunc(Number(manifest.toleratedCount || 0))
        if (manifest.qtCount !== wantedQt || currentTolerated !== toleratedIds.length) {
          manifest.qtCount = wantedQt
          manifest.toleratedCount = toleratedIds.length
          manifest.tolerated = toleratedIds
          if (apply) dumpJson(manifestPath, manifest)
          stats.manifest_reconcile = (stats.manifest_reconcile ?? 0) + 1
        }
      }

      // Section 0b: pass through hidden-layer traces skipped by the exporter.
      const skippedHidden = exported.skippedHidden
      if (manifest !== null && skippedHidden !== undefined && skippedHidden !== null
        && !deepEqual(manifest.skippedHidden, skippedHidden)) {
        manifest.skippedHidden = skippedHidden
        if (apply) dumpJson(manifestPath, manifest)
        stats.manifest_skipped_hidden = (stats.manifest_skipped_hidden ?? 0) + 1
      }

      // Section 1: hidden variants.
      const invisible = arrayOf(exported.invisible)
      if (invisible.length > 0) {
        const entries: Record<string, unknown>[] = []
        for (const raw of invisible) {
          const item = asRecord(raw)
          const treeElement = byId.get(pyText(item.nodeId))
          const entry: Record<string, unknown> = {
            name: item.name ?? null,
            type: item.type ?? null,
            nodeId: item.nodeId ?? null,
            invisible: true,
            file: null,
          }
          if (treeElement !== undefined && Object.keys(treeElement).length > 0) {
            entry.x = Math.trunc(Number(treeElement.x)) - Math.trunc(Number(sx))
            entry.y = Math.trunc(Number(treeElement.y)) - Math.trunc(Number(sy))
            entry.w = Math.trunc(Number(treeElement.w))
            entry.h = Math.trunc(Number(treeElement.h))
          }
          entries.push(entry)
        }
        if (isFile(manifestPath)) {
          const current = asRecord(loadJson(manifestPath))
          if (!deepEqual(current.invisible, entries)) {
            current.invisible = entries
            if (apply) dumpJson(manifestPath, current)
            stats.manifest_invisible = (stats.manifest_invisible ?? 0) + 1
          }
        }
        const names = entries.slice(0, 8).map(entry => `\`${pyText(entry.name)}\``).join(', ')
        const more = entries.length > 8 ? ` 等 ${entries.length} 个` : ''
        const payload = `> **隐藏变体 ${entries.length} 个**（设计稿隐藏态；导出抛 \`transparent or invisible\`，无切片、不进表行）：${names}${more}\n> 明细见 \`manifest.json\` 的 \`invisible\` 数组（含屏内相对坐标）。`
        replaceMarked(mdPath, MARK_INV, payload, apply, stats, 'ui_md_invisible')
        invisibleTotal += entries.length
      }

      // Section 3: screens without any qt_ element.
      if (Math.trunc(Number(exported.qtCount || 0)) === 0) {
        const payload = `> **本屏无 \`qt_\` 元素**（\`qtCount = 0\`；其 ${pyText(exported.unprefixedCount)} 个子层均无前缀，依规则丢弃）。属**设计侧缺口**：该屏需要补 \`qt_\` 前缀标注才能进入产物。`
        replaceMarked(mdPath, MARK_EMPTY, payload, apply, stats, 'ui_md_empty')
        if (isFile(ueMdPath)) {
          replaceMarked(ueMdPath, MARK_EMPTY, payload, apply, stats, 'ue_md_empty')
        }
        emptyTotal += 1
      }
    }

    // Section 2: tolerated-prefix elements.
    for (const [screenNodeId, treeScreen] of tree) {
      const record = nameMap.get(screenNodeId)
      if (record === undefined || Object.keys(record).length === 0) continue
      const tolerated = arrayOf(treeScreen.screen.elements).filter((raw) => {
        if (!isRecord(raw)) return false
        const name = pyText(raw.name ?? null)
        return TOL_PREFIX.some(prefix => name.startsWith(prefix))
      })
      if (tolerated.length === 0) continue
      const deliv = pyText(record.deliverable)
      const domainCode = pyText(record.domain_code)
      const screenDir = join(root, 'ui', domainCode, deliv)
      const manifestPath = join(screenDir, 'manifest.json')
      if (!isFile(manifestPath)) continue
      const manifest = asRecord(loadJson(manifestPath))
      const have = new Set<string>()
      for (const raw of arrayOf(manifest.elements)) have.add(pyText(asRecord(raw).nodeId))
      const sx = treeScreen.screen.x || 0
      const sy = treeScreen.screen.y || 0
      const added: Record<string, unknown>[] = []
      let manifestElements: unknown[] | undefined
      for (const raw of tolerated) {
        const element = asRecord(raw)
        if (have.has(pyText(element.nodeId))) continue
        const type = element.type
        const entry: Record<string, unknown> = {
          name: element.name ?? null,
          type: type ?? null,
          x: Math.trunc(Number(element.x)) - Math.trunc(Number(sx)),
          y: Math.trunc(Number(element.y)) - Math.trunc(Number(sy)),
          w: Math.trunc(Number(element.w)),
          h: Math.trunc(Number(element.h)),
          z: 0,
          nodeId: element.nodeId ?? null,
          file: type === 'TEXT' ? '' : null,
          toleratedPrefix: true,
        }
        if (type === 'TEXT') {
          entry.text = element.text || ''
          entry.font = element.font || {}
        }
        if (manifestElements === undefined) {
          manifestElements = Array.isArray(manifest.elements) ? manifest.elements : []
          manifest.elements = manifestElements
        }
        manifestElements.push(entry)
        added.push(entry)
      }
      if (added.length > 0) {
        manifest.toleratedCount = added.length
        manifest.tolerated = added.map(entry => entry.nodeId)
        if (apply) dumpJson(manifestPath, manifest)
        stats.manifest_tolerated = (stats.manifest_tolerated ?? 0) + added.length
        toleratedTotal += added.length
        const names = added.map(entry => `\`${pyText(entry.name)}\``).join(', ')
        const payload = `> **容错前缀元素 ${added.length} 个**（设计侧笔误前缀，如 \`kmqt_\`，按 \`qt_\` 同等待遇保留）：${names}`
        replaceMarked(join(screenDir, `${deliv}.md`), MARK_TOL, payload, apply, stats, 'ui_md_tol')
        replaceMarked(join(root, 'ue', domainCode, `${deliv}.md`), MARK_TOL, payload, apply, stats, 'ue_md_tol')
      }
    }

    lines.push(`[mg_fix_residue] mode=${apply ? 'APPLY' : 'DRY-RUN'}`)
    lines.push(`[mg_fix_residue] 隐藏变体留痕条数 = ${invisibleTotal}`)
    lines.push(`[mg_fix_residue] 容错前缀补入元素 = ${toleratedTotal}`)
    lines.push(`[mg_fix_residue] 空屏留痕屏数 = ${emptyTotal}`)
    for (const [key, value] of Object.entries(stats).sort(([left], [right]) => compareText(left, right))) {
      lines.push(`[mg_fix_residue]   ${key} = ${value}`)
    }
    return { exitCode: 0, output: lines.join('\n') }
  } catch (error) {
    lines.push(error instanceof Error ? error.message : String(error))
    return { exitCode: 1, output: lines.join('\n') }
  }
}
