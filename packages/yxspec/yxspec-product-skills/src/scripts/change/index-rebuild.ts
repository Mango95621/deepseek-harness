/**
 * Change index-rebuild: verify cr_index.md and changes-index.json coverage,
 * reconcile pending stubs with disk, and run CR frontmatter validation.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/change/index-rebuild
 */

import { readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { validateChanges } from '../../core/scan-changes.ts'
import {
  errorMessage,
  failureResult,
  getDefault,
  isDir,
  isFile,
  isRecord,
  pyList,
  pyRepr,
  pyStr,
  readText,
  splitLines,
} from '../sys-arch/helpers.ts'
import type { JsonRecord } from '../sys-arch/helpers.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** List CR folder names in a changes directory. */
function crFolders(changesDir: string, cwd: string): string[] {
  const abs = resolve(cwd, changesDir)
  if (!isDir(abs)) return []
  try {
    return readdirSync(abs, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && entry.name.length === 15 && entry.name.startsWith('cr-'))
      .map(entry => entry.name)
      .sort()
  } catch (_error) {
    // Unreadable changes directories have no CR folders.
    return []
  }
}

/** Model-facing description of the index-rebuild verification. */
export const description = 'Change index-rebuild: verify cr_index.md and changes-index.json contain the CR, '
  + 'reconcile pending stubs with disk, and run scan-changes frontmatter validation.'

/** Operation parameters mirroring the original `index-rebuild.py` CLI flags. */
export const parameters = {
  changesDir: {
    type: 'string',
    required: true,
    description: 'Changes directory.',
  },
  specsDir: {
    type: 'string',
    required: true,
    description: 'Specs directory.',
  },
  scanner: {
    type: 'string',
    required: true,
    description: 'scan_changes path (accepted for CLI parity; validation runs in-process).',
  },
  schema: {
    type: 'string',
    required: true,
    description: 'Expected changes-index.json schema string.',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Verify the rebuilt CR index and stubs.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  try {
    const cwd = ctx.cwd
    const issues: string[] = []
    const stats: JsonRecord = {}
    const changesAbs = resolve(cwd, args.changesDir)
    const specsAbs = resolve(cwd, args.specsDir)
    const indexMd = join(args.changesDir, 'cr_index.md')
    const indexJson = join(args.changesDir, 'changes-index.json')
    if (!isFile(resolve(cwd, indexMd))) issues.push(`cr_index.md 未生成: ${indexMd}`)
    if (!isFile(resolve(cwd, indexJson))) issues.push(`changes-index.json 未生成: ${indexJson}`)
    if (issues.length > 0) return failureResult({ ok: false, issues })

    const folders = crFolders(args.changesDir, cwd)
    let data: unknown
    try {
      data = JSON.parse(readText(resolve(cwd, indexJson)))
    } catch (error) {
      return failureResult({ ok: false, issues: [`changes-index.json 解析失败: ${errorMessage(error)}`] })
    }
    const dataObj: JsonRecord = isRecord(data) ? data : {}
    const schemaValue = getDefault(dataObj, 'schema', null)
    if (pyStr(schemaValue) !== args.schema) {
      issues.push(`schema 漂移: ${pyRepr(schemaValue)} ≠ ${pyRepr(args.schema)}（逐字保持红线）`)
    }
    const items = new Map<string, JsonRecord>()
    const rawItems = Array.isArray(dataObj.items) ? dataObj.items : []
    for (const item of rawItems) {
      if (!isRecord(item)) continue
      items.set(pyStr(getDefault(item, 'folder', null)), item)
    }
    stats.indexed_cr = items.size
    const mdText = readText(resolve(cwd, indexMd))
    for (const folder of folders) {
      const crId = folder.toUpperCase()
      if (!mdText.includes(folder) && !mdText.includes(crId)) {
        issues.push(`cr_index.md 不含本 CR 行: ${crId}`)
      }
      const item = items.get(folder)
      if (item === undefined) {
        issues.push(`changes-index.json 缺本 CR 条目: ${folder}`)
        continue
      }
      const diskPending: string[] = []
      if (isDir(specsAbs)) {
        let stageDirs: string[]
        try {
          stageDirs = readdirSync(specsAbs, { withFileTypes: true })
            .filter(entry => entry.isDirectory())
            .map(entry => entry.name)
            .sort()
        } catch (_error) {
          stageDirs = []
        }
        for (const stageName of stageDirs) {
          const stubDisplay = join(args.specsDir, stageName, folder, `${folder}-impact.md`)
          if (!isFile(resolve(cwd, stubDisplay))) continue
          const head = readText(resolve(cwd, stubDisplay)).slice(0, 400)
          if (head.includes('status:')) {
            const after = head.slice(head.indexOf('status:') + 'status:'.length)
            const firstLine = splitLines(after)[0] ?? ''
            if (!firstLine.includes('done')) diskPending.push(stageName)
          }
        }
      }
      const rawPending = item.pending_stubs
      const idxPending = (Array.isArray(rawPending) ? rawPending : [])
        .map(entry => isRecord(entry) ? pyStr(getDefault(entry, 'stage', null)) : '')
        .sort()
      const sortedDisk = [...diskPending].sort()
      if (JSON.stringify(sortedDisk) !== JSON.stringify(idxPending)) {
        issues.push(`pending_stubs 与磁盘不一致: 索引=${pyList(idxPending)} 磁盘=${pyList(sortedDisk)}`)
      }
      stats[folder] = {
        pending_stubs: idxPending,
        status: getDefault(item, 'status', null),
      }
    }

    const validateResult = validateChanges(changesAbs, specsAbs, cwd)
    stats.validate_rc = validateResult.exitCode
    if (validateResult.exitCode !== 0) {
      const detail = (validateResult.stderr || validateResult.stdout).trim()
      issues.push(`scan_changes validate rc=${validateResult.exitCode}: ${detail}`)
    }

    const payload = { ok: issues.length === 0, stats, issues }
    return {
      exitCode: issues.length === 0 ? 0 : 1,
      output: JSON.stringify(payload, null, 2),
      data: payload,
    }
  } catch (error) {
    return failureResult({ ok: false, issues: [errorMessage(error)] })
  }
}
