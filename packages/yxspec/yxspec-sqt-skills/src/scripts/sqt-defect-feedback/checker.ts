/**
 * Converted supplement-strategy mechanical checker: validates DEF counts, route
 * vocabularies, section 8.1 mutual exclusion, and uncertain DEF lists.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/sqt-defect-feedback/checker
 */

import { mkdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import {
  errorMessage,
  formatDateTime,
  globPaths,
  globUnder,
  isDir,
  isRecord,
  mtimeSeconds,
  posixPath,
  pyJsonDumps,
  readText,
  splitLines,
  type JsonRecord,
} from './helpers.ts'

const RESP_CN = ['测试环境', '待确定', '测试用例', '测试脚本', '编码修复', 'UF阻塞'] as const
const NEXT_CN = [
  '已知失败挂起', 'UF阻塞挂起', '环境修复后复测', '测试用例评审', '测试脚本修复',
  '本地编码修复', '阻断性补证据确认', '回归验证', '关闭确认',
] as const
const ROOT_CN = ['协议/字段问题', '业务逻辑问题', '测试环境问题', '需求/协议歧义'] as const

/** Model-facing description of the supplement mechanical checker. */
export const description = 'Run the defect-feedback supplement mechanical checks (C1-C5) against the '
  + 'latest SQT-DR and def-ctx evidence, write ai-review-status.json, and return the pretty JSON result.'

/** Operation parameters mirroring the original `checker.py` flags. */
export const parameters = {
  drGlob: {
    type: 'string',
    required: true,
    description: 'Target SQT-DR glob (sqt-dr-*.md excluding index).',
  },
  indexMarker: {
    type: 'string',
    required: true,
    description: 'Filename marker excluding index files.',
  },
  defectReports: {
    type: 'string',
    required: true,
    description: 'Defect batch root containing def-ctx.json (C1 evidence).',
  },
  drAuthority: {
    type: 'string',
    required: true,
    description: 'Controlled vocabulary authority file path (recorded).',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Check trace JSON output path (ai-review-status.json).',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Split a markdown table row into trimmed cells. */
function splitCells(line: string): string[] {
  return line.trim().replace(/^\|+|\|+$/g, '').split('|').map(cell => cell.trim())
}

/** Whether all cells form a markdown separator row. */
function isSeparator(cells: readonly string[]): boolean {
  return cells.length > 0 && cells.every(cell => /^:?-+:?$/.test(cell))
}

/** Pick the newest DR file from a glob, excluding index files. */
function pickDr(pattern: string, indexMarker: string, cwd: string): string | null {
  const hits = globPaths(pattern, cwd).filter(
    hit => !posixPath(hit).split('/').at(-1)?.includes(indexMarker),
  )
  if (hits.length === 0) return null
  let best = hits[0] ?? ''
  let bestTime = -Infinity
  for (const hit of hits) {
    try {
      const time = statSync(resolve(cwd, hit)).mtimeMs
      if (time > bestTime) {
        bestTime = time
        best = hit
      }
    } catch (_error) {
      // Unreadable candidates cannot be selected.
      void _error
    }
  }
  return best
}

/**
 * Extract §2 detail rows with their table headers.
 * @param text - text input.
 * @returns The result.
 */
export function detailRows(text: string): JsonRecord[] {
  const rows: JsonRecord[] = []
  let inDetail = false
  let header: string[] = []
  for (const line of splitLines(text)) {
    const stripped = line.trim()
    if (stripped.startsWith('### 2.') && !stripped.includes('分类统计')) {
      inDetail = true
      header = []
      continue
    }
    if (stripped.startsWith('### 2.') && stripped.includes('分类统计')) {
      inDetail = false
      continue
    }
    if (!inDetail || !stripped.startsWith('|')) continue
    const cells = splitCells(stripped)
    if (header.length === 0) {
      if (cells.includes('缺陷id') || cells.includes('状态')) header = cells
      continue
    }
    if (isSeparator(cells)) continue
    if (cells.length === header.length) {
      const row: JsonRecord = {}
      for (let index = 0; index < header.length; index += 1) {
        row[header[index] ?? ''] = cells[index] ?? ''
      }
      rows.push(row)
    }
  }
  return rows
}

/** Read a cell value as text with a fallback like `r.get("key", "?")`. */
function cellText(row: JsonRecord, key: string, fallback = ''): string {
  const value = row[key]
  return typeof value === 'string' ? value : fallback
}

/**
 * Run the supplement mechanical checks.
 * @param args - validated operation parameters.
 * @param cwd - workspace root used for all relative paths.
 * @returns check result payload with rc 0 or 1.
 */
export function runCheck(args: Args, cwd: string): Record<string, unknown> {
  const issues: string[] = []
  const stats: Record<string, unknown> = {}

  const dr = pickDr(args.drGlob, args.indexMarker, cwd)
  stats['target_dr'] = dr !== null ? posixPath(dr) : null
  if (dr === null) {
    return {
      ok: false,
      rc: 1,
      stats,
      issues: ['审核对象缺失：' + args.drGlob + ' 无命中（先跑 generate-dr 步）'],
      checked_at: formatDateTime(),
    }
  }
  const text = readText(resolve(cwd, dr), true)

  let ctxPath: string | null = null
  if (isDir(resolve(cwd, args.defectReports))) {
    const candidates = globUnder(args.defectReports, '**/def-ctx.json', cwd)
      .map(path => ({ path, mtime: mtimeSeconds(resolve(cwd, path)) }))
      .sort((left, right) => right.mtime - left.mtime)
    ctxPath = candidates[0]?.path ?? null
  }
  stats['ctx'] = ctxPath !== null ? posixPath(ctxPath) : null

  const rows = detailRows(text)
  stats['detail_rows'] = rows.length

  let expected: number | null = null
  if (ctxPath !== null) {
    try {
      const parsed: unknown = JSON.parse(readText(resolve(cwd, ctxPath), true))
      const root = isRecord(parsed) ? parsed : {}
      const run = isRecord(root['run']) ? root['run'] : {}
      const failed = run['failed']
      const errored = run['errored']
      const failedCount = typeof failed === 'number' ? failed : 0
      const erroredCount = typeof errored === 'number' ? errored : 0
      expected = failedCount + erroredCount
    } catch (_error) {
      // Unparsable ctx leaves the count contract unchecked.
      expected = null
    }
  }
  stats['expected_def'] = expected
  if (expected !== null && rows.length !== expected) {
    issues.push(`C1 DEF 数量契约失败：明细 ${rows.length} ≠ failed+errored ${expected}（回 generate-dr 重生成）`)
  }

  stats['r0_suspended'] = rows.filter(row => cellText(row, '下一步') === '已知失败挂起').length

  const respValues = new Set(rows.map(row => cellText(row, '责任分类')))
  const nextValues = new Set(rows.map(row => cellText(row, '下一步')))
  const rootValues = new Set(rows.map(row => cellText(row, 'target_root_cause')))
  const diffValues = (values: Set<string>, allowed: readonly string[]): string[] =>
    [...values].filter(value => value !== '' && !allowed.includes(value)).sort()
  const badResp = diffValues(respValues, RESP_CN)
  const badNext = diffValues(nextValues, NEXT_CN)
  const badRoot = diffValues(rootValues, ROOT_CN)
  const badEnum = { responsibility: badResp, next_action: badNext, root_cause: badRoot }
  stats['bad_enum'] = badEnum
  if (badResp.length > 0 || badNext.length > 0 || badRoot.length > 0) {
    issues.push(
      `C3 受控值越界（权威 ${posixPath(args.drAuthority)}）: ${pyJsonDumps(badEnum)}`,
    )
  }

  const appIds = new Set(
    rows.filter(row => cellText(row, '下一步') === '本地编码修复')
      .map(row => cellText(row, '缺陷id')),
  )
  const ovStart = text.indexOf('## 2. 开发定位视图')
  let ovBody = ''
  if (ovStart >= 0) {
    const foundEnd = text.indexOf('### 2.1', ovStart)
    ovBody = text.slice(ovStart, foundEnd === -1 ? text.length - 1 : foundEnd)
  }
  if (ovBody) {
    let ovHeader: string[] = []
    for (const line of splitLines(ovBody)) {
      const stripped = line.trim()
      if (!stripped.startsWith('|')) {
        if (ovHeader.length > 0 && !stripped.startsWith('###')) break
        continue
      }
      const cells = splitCells(stripped)
      if (ovHeader.length === 0) {
        if (cells.includes('修复组') && cells.includes('责任分类')) ovHeader = cells
        continue
      }
      if (isSeparator(cells)) continue
      if (cells.length !== ovHeader.length) continue
      const row: JsonRecord = {}
      for (let index = 0; index < ovHeader.length; index += 1) {
        row[ovHeader[index] ?? ''] = cells[index] ?? ''
      }
      if (cellText(row, '责任分类') === '编码修复') {
        for (const raw of cellText(row, 'def列表').split(',')) {
          const value = raw.trim()
          if (value) appIds.add(value)
        }
      }
    }
  }
  let sec81 = ''
  const match = /### 8\.1 上游反馈候选命令([\s\S]*?)(?=### 8\.2 |(?![\s\S]))/.exec(text)
  if (match !== null) sec81 = match[1] ?? ''
  const leak = [...appIds].filter(id => id && sec81.includes(id)).sort()
  stats['app_code_defs'] = appIds.size
  stats['mutual_exclusion_leak'] = leak
  if (leak.length > 0) {
    issues.push(`C4 互斥违反：编码修复类 DEF 出现在 §8.1（${leak.join(', ')}）——上下游深挖交由 app-coding 闭环`)
  }

  const uncertain = rows.filter(row => cellText(row, '责任分类') === '待确定')
    .map(row => cellText(row, '缺陷id', '?'))
  stats['uncertain_defs'] = uncertain

  const rc = issues.length > 0 ? 1 : 0
  return {
    ok: rc === 0,
    rc,
    stats,
    issues,
    checked_at: formatDateTime(),
  }
}

/**
 * Run the supplement mechanical checker and write ai-review-status.json.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, pretty JSON output, and result payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  try {
    const result = runCheck(args, ctx.cwd)
    const outPath = resolve(ctx.cwd, args.out)
    mkdirSync(dirname(outPath), { recursive: true })
    const text = JSON.stringify(result, null, 2)
    writeFileSync(outPath, text, 'utf8')
    const rc = typeof result['rc'] === 'number' ? result['rc'] : 1
    return { exitCode: rc, output: text, data: result }
  } catch (error) {
    return { exitCode: 1, output: errorMessage(error) }
  }
}
