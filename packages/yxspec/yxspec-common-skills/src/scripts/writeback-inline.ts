/**
 * Back up reviewed TR files and verify inline writeback invariants.
 * @module @deepseek-ai/dsh-yxspec-common-skills/src/scripts/writeback-inline
 */

import { chmodSync, copyFileSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  displayPosix,
  emitJson,
  isFile,
  isRecord,
  joinPathDisplay,
  pyText,
  pyTruthy,
  readText,
  splitRow,
} from './score-tr-engine.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** A JSON object record. */
type JsonRecord = Record<string, unknown>

/** One backup manifest entry. */
interface BackupRow {
  path: string
  backup: string
  bytes: number
  table_tr_count: number
}

/** Resolved targets and dated backup root for one action. */
interface PreparedTargets {
  targets: string[]
  destRootAbs: string
  destRootDisplay: string
}

const TRID_RE = /^TR-[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*-\d+/
const ANNOT_RE = /^>\s*\*\*(TR-[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*-\d+)\s*[—-]/
const SEC4_RE = /^###\s*4\.\d+/
const SEC6_RE = /^##\s*6[.\s]/

/** Model-facing description of the inline writeback helper. */
export const description = 'Back up reviewed TR files into a dated directory and verify that '
  + 'inline annotation writeback preserved table rows, TR coverage, headings, and trace matrix counts.'

/** Operation parameters mirroring the original `writeback-inline.py` CLI flags. */
export const parameters = {
  action: {
    type: 'string',
    enum: ['backup', 'verify'],
    required: true,
    description: 'Writeback mechanical action.',
  },
  scope: {
    type: 'string',
    required: true,
    description: 'Review scope manifest scope.json.',
  },
  backupDir: {
    type: 'string',
    required: true,
    description: 'Backup root directory.',
  },
  date: {
    type: 'string',
    required: true,
    description: 'Backup directory date stamp (yyyy-mm-dd).',
  },
  verdict: {
    type: 'string',
    description: 'verdict.json path used by verify check c.',
  },
  out: {
    type: 'string',
    description: 'writeback.json output path (required for verify).',
  },
  rcVerifyFailed: {
    type: 'integer',
    default: 5,
    description: 'Exit code when verify checks fail.',
  },
  json: {
    type: 'boolean',
    description: 'Emit indented JSON (stdout is always JSON).',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Collect deduplicated TR-IDs from every markdown table with a TR-ID header. */
function tableTrIds(text: string): string[] {
  const lines = text.split('\n')
  const ids: string[] = []
  let index = 0
  while (index < lines.length) {
    if (!(lines[index] ?? '').trim().startsWith('|')) {
      index += 1
      continue
    }
    const block: string[] = []
    while (index < lines.length && (lines[index] ?? '').trim().startsWith('|')) {
      block.push(lines[index] ?? '')
      index += 1
    }
    let headerAt: number | null = null
    for (let cursor = 0; cursor < block.length; cursor += 1) {
      if (splitRow(block[cursor] ?? '').some(cell => cell.toLowerCase().includes('tr-id'))) {
        headerAt = cursor
        break
      }
    }
    if (headerAt === null) continue
    for (const raw of block.slice(headerAt + 1)) {
      const cells = splitRow(raw)
      if (cells.length > 0 && TRID_RE.test(cells[0] ?? '')) ids.push(cells[0] ?? '')
    }
  }
  const seen = new Set<string>()
  return ids.filter((id) => {
    if (seen.has(id)) return false
    seen.add(id)
    return true
  })
}

/** Collect deduplicated TR-IDs from annotation block lines. */
function annotTrIds(text: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const line of text.split('\n')) {
    const match = ANNOT_RE.exec(line)
    if (match !== null) {
      const id = match[1] ?? ''
      if (!seen.has(id)) {
        seen.add(id)
        out.push(id)
      }
    }
  }
  return out
}

/** Count `### 4.x` subsection headings. */
function countSec4Headings(text: string): number {
  return text.split('\n').filter(line => SEC4_RE.test(line)).length
}

/** Count table rows inside section 6. */
function countSec6Rows(text: string): number {
  let count = 0
  let inside = false
  for (const line of text.split('\n')) {
    if (SEC6_RE.test(line)) {
      inside = true
      continue
    }
    if (inside && /^##\s*\d/.test(line)) break
    if (inside && line.trim().startsWith('|')) count += 1
  }
  return count
}

/** Load target paths from scope.json. */
function loadTargets(scopeAbs: string): string[] {
  const parsed: unknown = JSON.parse(readFileSync(scopeAbs, 'utf8'))
  const scope: JsonRecord = isRecord(parsed) ? parsed : {}
  const targetsRaw = scope.targets
  const out: string[] = []
  if (!Array.isArray(targetsRaw)) return out
  for (const target of targetsRaw) {
    if (!isRecord(target)) continue
    if (pyTruthy(target.path)) out.push(pyText(target.path))
  }
  return out
}

/** Load targets and resolve the dated backup root for one writeback action. */
function prepareTargets(args: Args, ctx: ScriptContext, jsonOut: boolean): PreparedTargets | ScriptResult {
  const targets = loadTargets(resolve(ctx.cwd, args.scope))
  if (targets.length === 0) return emitJson({ ok: false, error: 'no_targets_in_scope' }, jsonOut, 2)
  return {
    targets,
    destRootAbs: resolve(ctx.cwd, args.backupDir, `backup-${args.date}`),
    destRootDisplay: joinPathDisplay(args.backupDir, `backup-${args.date}`),
  }
}

/** Copy reviewed files into the dated backup directory and write the manifest. */
function doBackup(args: Args, ctx: ScriptContext, jsonOut: boolean): ScriptResult {
  const prepared = prepareTargets(args, ctx, jsonOut)
  if (!('targets' in prepared)) return prepared
  const { targets, destRootAbs, destRootDisplay } = prepared
  const rows: BackupRow[] = []
  for (const rel of targets) {
    const srcAbs = resolve(ctx.cwd, rel)
    if (!isFile(srcAbs)) {
      return emitJson({ ok: false, error: 'target_not_found', path: rel }, jsonOut, 3)
    }
    const dstAbs = resolve(destRootAbs, rel)
    const dstDisplay = joinPathDisplay(destRootDisplay, rel)
    mkdirSync(dirname(dstAbs), { recursive: true })
    copyFileSync(srcAbs, dstAbs)
    const sourceStat = statSync(srcAbs)
    chmodSync(dstAbs, sourceStat.mode & 0o777)
    utimesSync(dstAbs, sourceStat.atime, sourceStat.mtime)
    rows.push({
      path: rel,
      backup: dstDisplay,
      bytes: statSync(dstAbs).size,
      table_tr_count: tableTrIds(readText(srcAbs)).length,
    })
  }
  const manifest = { backup_version: '1.0', date: args.date, files: rows }
  mkdirSync(destRootAbs, { recursive: true })
  writeFileSync(resolve(destRootAbs, 'backup-manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')
  return emitJson({
    ok: true,
    action: 'backup',
    backup_root: destRootDisplay,
    file_count: rows.length,
    manifest: joinPathDisplay(destRootDisplay, 'backup-manifest.json'),
  }, jsonOut, 0)
}

/** Verify inline writeback invariants against the dated backup. */
function doVerify(args: Args, ctx: ScriptContext, jsonOut: boolean): ScriptResult {
  const prepared = prepareTargets(args, ctx, jsonOut)
  if (!('targets' in prepared)) return prepared
  const { targets, destRootAbs, destRootDisplay } = prepared
  const perFile: JsonRecord[] = []
  let allPass = true
  for (const rel of targets) {
    const curAbs = resolve(ctx.cwd, rel)
    const oldAbs = resolve(destRootAbs, rel)
    if (!isFile(curAbs) || !isFile(oldAbs)) {
      perFile.push({ path: rel, ok: false, error: 'current_or_backup_missing' })
      allPass = false
      continue
    }
    const curText = readText(curAbs)
    const oldText = readText(oldAbs)
    const curTbl = tableTrIds(curText)
    const oldTbl = tableTrIds(oldText)
    const ann = annotTrIds(curText)
    const a = {
      name: 'a_§4表格数据行数不变',
      expected: oldTbl.length,
      actual: curTbl.length,
      pass: curTbl.length === oldTbl.length,
    }
    const curTblSet = new Set(curTbl)
    const annSet = new Set(ann)
    const missing = [...curTblSet].filter(id => !annSet.has(id)).sort()
    const extra = [...annSet].filter(id => !curTblSet.has(id)).sort()
    const b = {
      name: 'b_标注TR集合==表格TR集合',
      expected: curTbl.length,
      actual: ann.length,
      pass: missing.length === 0 && extra.length === 0,
      missing: missing.slice(0, 20),
      extra: extra.slice(0, 20),
    }
    const oldSec4 = countSec4Headings(oldText)
    const curSec4 = countSec4Headings(curText)
    const d1 = {
      name: 'd1_§4.x小节标题数不变',
      expected: oldSec4,
      actual: curSec4,
      pass: curSec4 === oldSec4,
    }
    const oldSec6 = countSec6Rows(oldText)
    const curSec6 = countSec6Rows(curText)
    const d2 = {
      name: 'd2_§6追溯矩阵行数不变',
      expected: oldSec6,
      actual: curSec6,
      pass: curSec6 === oldSec6,
    }
    const ok = a.pass && b.pass && d1.pass && d2.pass
    allPass = allPass && ok
    perFile.push({
      path: rel,
      ok,
      checks: [a, b, d1, d2],
      annotated_tr_count: ann.length,
      table_tr_count: curTbl.length,
    })
  }

  const c: { name: string; pass: boolean; source: string; failed_items?: string[] } = {
    name: 'c_§8计数校验通过',
    pass: true,
    source: 'verdict.counts_check',
  }
  const verdictPath = args.verdict
  if (verdictPath !== undefined && verdictPath.length > 0) {
    const verdictAbs = resolve(ctx.cwd, verdictPath)
    if (isFile(verdictAbs)) {
      const parsed: unknown = JSON.parse(readFileSync(verdictAbs, 'utf8'))
      const verdict: JsonRecord = isRecord(parsed) ? parsed : {}
      const countsCheckRaw = verdict.counts_check
      const countsCheck: JsonRecord = isRecord(countsCheckRaw) ? countsCheckRaw : {}
      c.pass = pyTruthy(countsCheck.converged)
      const items = Array.isArray(countsCheck.items) ? countsCheck.items : []
      c.failed_items = items
        .filter(item => isRecord(item) && !pyTruthy(item.pass))
        .map(item => (isRecord(item) ? pyText(item.name) : ''))
    } else {
      c.pass = false
      c.source = 'verdict.json 缺失（未收敛不可写回）'
    }
  } else {
    c.pass = false
    c.source = 'verdict.json 缺失（未收敛不可写回）'
  }
  allPass = allPass && c.pass

  let annotatedTotal = 0
  for (const file of perFile) {
    const value = file.annotated_tr_count
    if (typeof value === 'number') annotatedTotal += value
  }
  const record = {
    writeback_version: '1.0',
    action: 'verify',
    date: args.date,
    backup_root: destRootDisplay,
    files: perFile,
    counts_check: c,
    annotated_tr_total: annotatedTotal,
    all_pass: allPass,
  }
  const outAbs = resolve(ctx.cwd, args.out ?? '')
  mkdirSync(dirname(outAbs), { recursive: true })
  writeFileSync(outAbs, JSON.stringify(record, null, 2), 'utf8')
  const failed = perFile.filter(file => !pyTruthy(file.ok)).map(file => pyText(file.path))
  if (!c.pass) failed.push('counts_check')
  return emitJson({
    ok: allPass,
    action: 'verify',
    writeback_record: displayPosix(args.out ?? ''),
    file_count: perFile.length,
    annotated_tr_total: annotatedTotal,
    all_pass: allPass,
    failed,
  }, jsonOut, allPass ? 0 : (args.rcVerifyFailed ?? 5))
}

/**
 * Run the inline writeback helper.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured result.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const jsonOut = args.json === true
  if (args.action === 'backup') return doBackup(args, ctx, jsonOut)
  if (args.out === undefined || args.out.length === 0) {
    return emitJson({ ok: false, error: '--out required for verify' }, jsonOut, 1)
  }
  return doVerify(args, ctx, jsonOut)
}
