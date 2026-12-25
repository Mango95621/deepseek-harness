/**
 * Check SWR/SRS-to-PRD worker results: watchdog, decision schema, fragment markers,
 * parameter files, and PRD layer-leak candidates.
 * @module @deepseek-ai/dsh-yxspec-common-skills/src/scripts/collect-check-prd
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  checkDecisionFile,
  dispatchGroupCheck,
  emitJson,
  errorMessage,
  isFile,
  isRecord,
  loadBoundaryRules,
  normalizePath,
  pyJsonDumps,
  pyLenOrZero,
  readCheckJsonFile,
  readFragmentBlocks,
  requireStringList,
  splitLines,
} from './commit-helpers.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

const DECISION_FIELDS = ['group_id', 'status', 'f_count', 'nfr_count', 'fragment_file'] as const
const PARAMS_FIELDS = [
  'group_id',
  'group_name',
  'spec_id',
  'fc_list',
  'srs_sections',
  'temp_id_prefix',
] as const
const ROW_RE = /^\|\s*(?:D\d+-PRD-|REQ-)[A-Z]/
const DESC_COL_INDEX = 3

/** One PRD description-column leak candidate. */
interface LeakFinding {
  line: number
  req_id: string
  desc: string
  hit_patterns: string[]
}

/** Model-facing description of the SWR/SRS-to-PRD collect check. */
export const description = 'Check SWR/SRS-to-PRD worker results for one group: watchdog timeout, '
  + 'decision JSON schema, fragment markers, parameter fields, or PRD description-column leaks.'

/** Operation parameters mirroring the original `collect_check_prd.py` CLI flags. */
export const parameters = {
  check: {
    type: 'string',
    required: true,
    enum: ['watchdog', 'decision', 'fragment', 'params', 'leak'],
    description: 'Check kind to run.',
  },
  groupId: {
    type: 'string',
    description: 'Worker group id (required for watchdog, decision, and fragment).',
  },
  spawnDir: {
    type: 'string',
    description: 'Spawn directory holding worker outputs.',
  },
  paramsFile: {
    type: 'string',
    description: 'Params JSON file for the params check.',
  },
  prdFile: {
    type: 'string',
    description: 'PRD document or intermediate file for the leak check.',
  },
  outReport: {
    type: 'string',
    description: 'Leak detail report output path.',
  },
  timeout: {
    type: 'integer',
    description: 'Watchdog timeout in seconds (default 1800).',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

// collect_check.py and collect_check_prd.py share the decision and params shells; payloads differ.
/* jscpd:ignore-start */
/** Validate a worker decision JSON file. */
function checkDecision(cwd: string, spawnDir: string, groupId: string): ScriptResult {
  return checkDecisionFile(cwd, spawnDir, groupId, DECISION_FIELDS, (decision, status) => ({
    ok: true,
    group_id: groupId,
    status,
    f_count: Object.hasOwn(decision, 'f_count') ? decision['f_count'] : 0,
    nfr_count: Object.hasOwn(decision, 'nfr_count') ? decision['nfr_count'] : 0,
    oi_count: pyLenOrZero(decision['oi']),
    tbd_count: pyLenOrZero(decision['tbd']),
  }))
}
/* jscpd:ignore-end */

/** Validate a worker fragment's F/NFR markers and table rows. */
function checkFragment(cwd: string, spawnDir: string, groupId: string): ScriptResult {
  const fragment = readFragmentBlocks(cwd, spawnDir, groupId, 'F', 'NFR')
  if (fragment.exitCode !== 0) return emitJson(fragment.error, fragment.exitCode)
  const [fBlock, nfrBlock] = fragment.blocks
  const fRows = splitLines(fBlock).filter(line => ROW_RE.test(line)).length
  const nfrRows = splitLines(nfrBlock).filter(line => ROW_RE.test(line)).length
  if (fRows === 0 && !fBlock.includes('3.2.[FC-')) {
    return emitJson({ ok: false, error: 'fragment_empty', group_id: groupId }, 3)
  }
  if (nfrRows === 0 && !nfrBlock.includes('NFR-EMPTY')) {
    return emitJson({
      ok: false,
      error: 'nfr_block_empty_without_marker',
      hint: 'NFR 块空时须写 <!-- NFR-EMPTY: {TYPE} 类无源 --> 说明行',
    }, 3)
  }
  return emitJson({
    ok: true,
    group_id: groupId,
    f_rows: fRows,
    nfr_rows: nfrRows,
    bytes: Buffer.byteLength(fragment.text, 'utf8'),
  }, 0)
}

/* jscpd:ignore-start */
/** Validate a worker params JSON file. */
function checkParams(cwd: string, paramsFile: string): ScriptResult {
  const loaded = readCheckJsonFile(
    resolve(cwd, paramsFile),
    normalizePath(paramsFile),
    'params_file_not_found',
    'params_invalid_json',
    4,
  )
  if (!loaded.ok) return emitJson(loaded.error, loaded.exitCode)
  const params = loaded.value
  if (!isRecord(params)) {
    return emitJson({
      ok: false,
      error: 'params_missing_fields',
      missing: [...PARAMS_FIELDS, 'fc_list(non-empty list)', 'srs_sections(non-empty list)'],
    }, 4)
  }
  const missing: string[] = PARAMS_FIELDS.filter(field => !Object.hasOwn(params, field))
  const fcList = params['fc_list']
  if (!Array.isArray(fcList) || fcList.length === 0) missing.push('fc_list(non-empty list)')
  const srsSections = params['srs_sections']
  if (!Array.isArray(srsSections) || srsSections.length === 0) {
    missing.push('srs_sections(non-empty list)')
  }
  if (missing.length > 0) {
    return emitJson({ ok: false, error: 'params_missing_fields', missing }, 4)
  }
  return emitJson({
    ok: true,
    group_id: params['group_id'],
    fc_list: Array.isArray(fcList) ? fcList.length : 0,
    srs_sections: Array.isArray(srsSections) ? srsSections.length : 0,
  }, 0)
}
/* jscpd:ignore-end */

/** Report REQ-F description-column tokens matching boundary_rules leak patterns. */
function checkLeak(cwd: string, prdFile: string, outReport: string | undefined): ScriptResult {
  const resolvedPrd = resolve(cwd, prdFile)
  if (!isFile(resolvedPrd)) {
    return emitJson({ ok: false, error: 'prd_file_not_found', path: normalizePath(prdFile) }, 5)
  }
  const rulesLoaded = loadBoundaryRules(cwd)
  if (!rulesLoaded.ok) return emitJson(rulesLoaded.error, rulesLoaded.exitCode)
  const rules = rulesLoaded.rules
  const leakPatterns = rules['leak_patterns']
  if (!isRecord(leakPatterns)) throw new Error('boundary_rules missing leak_patterns')
  const patterns = requireStringList(leakPatterns, 'patterns')
    .map(pattern => ({ pattern, regex: new RegExp(pattern) }))

  const findings: LeakFinding[] = []
  const lines = splitLines(readFileSync(resolvedPrd, 'utf8'))
  for (const [index, line] of lines.entries()) {
    if (!ROW_RE.test(line) || !line.slice(0, 24).includes('-F-')) continue
    const cells = line.split('|')
    if (cells.length <= DESC_COL_INDEX) continue
    const desc = cells[DESC_COL_INDEX] ?? ''
    const hits = [...new Set(patterns.filter(item => item.regex.test(desc)).map(item => item.pattern))].sort()
    if (hits.length > 0) {
      findings.push({
        line: index + 1,
        req_id: (cells[1] ?? '').trim().slice(0, 24),
        desc: desc.trim().slice(0, 60),
        hit_patterns: hits,
      })
    }
  }

  const report = {
    file: normalizePath(prdFile),
    rows_scanned_kind: 'REQ-F',
    candidates: findings,
    candidate_total: findings.length,
    note: '报告型检查：候选由 controller 逐条复核改写（描述列→产品语义/移验收准则列），修正后复跑应归零',
  }
  let reportPath: string | null = null
  if (outReport !== undefined && outReport.length > 0) {
    const resolvedOut = resolve(cwd, outReport)
    mkdirSync(dirname(resolvedOut), { recursive: true })
    writeFileSync(resolvedOut, pyJsonDumps(report, { indent: 1 }), 'utf8')
    reportPath = normalizePath(outReport)
  }
  return emitJson({
    ok: true,
    candidate_total: findings.length,
    report: reportPath,
  }, 0)
}

/* jscpd:ignore-start */
/**
 * Run one collect check selected by `--check`.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, single-line JSON output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  try {
    if (args.check === 'params') {
      if (!args.paramsFile) return emitJson({ ok: false, error: '--params-file required' }, 2)
      return checkParams(ctx.cwd, args.paramsFile)
    }
    if (args.check === 'leak') {
      if (!args.prdFile) return emitJson({ ok: false, error: '--prd-file required' }, 2)
      return checkLeak(ctx.cwd, args.prdFile, args.outReport)
    }
    return dispatchGroupCheck(
      ctx.cwd,
      args.check,
      args.groupId,
      args.spawnDir,
      args.timeout,
      checkDecision,
      checkFragment,
    )
  } catch (error) {
    return emitJson({ ok: false, error: errorMessage(error) }, 1)
  }
}
/* jscpd:ignore-end */
