/**
 * PRD Analysis unified CLI: deterministic pipeline subcommands for gate,
 * anchor index, batch planning, briefs, merge, splice, verify, sign-off, and
 * supporting gates.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/prd-analysis/pipeline
 */

import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import {
  asArray,
  asRecord,
  errorMessage,
  isRecord,
  jsonDumps,
  normalizePath,
  nowTimestamp,
  posixBasename,
  pyLen,
  pyPercent,
  pyRepr,
  pyStr,
  pyTruthy,
  rawDecodeJson,
  readUtf8,
  toInt,
  type JsonRecord,
} from './py-compat.ts'
import { loadYaml } from './yaml-io.ts'
import * as cfgMod from './config.ts'
import * as anchorIndexMod from './anchor-index.ts'
import * as partialIo from './partial-io.ts'
import * as domainsMod from './domains.ts'
import * as batchPlanMod from './batch-plan.ts'
import * as briefGenMod from './brief-gen.ts'
import * as mergerMod from './merger.ts'
import * as workerPromptMod from './worker-prompt.ts'
import * as verifierMod from './verifier.ts'
import * as coverageCheckMod from './coverage-check.ts'
import * as recallCheckMod from './recall-check.ts'
import * as adjudicateMod from './adjudicate.ts'
import * as anchorGenMod from './anchor-gen.ts'
import * as sourceLoopMod from './source-loop.ts'
import * as preExtractGapScanMod from './pre-extract-gap-scan.ts'
import * as renderBlocksMod from './render-blocks.ts'
import * as nfrVerifyMod from './nfr-verify.ts'
import * as gapRegistryMod from './gap-registry.ts'
import * as configGenMod from './config-gen.ts'
import * as configCompletenessMod from './config-completeness.ts'
import * as sourceRecallGateMod from './source-recall-gate.ts'

/** Model-facing description of the unified pipeline CLI. */
export const description = 'PRD Analysis Pipeline — deterministic pipeline subcommands (gate, batch planning, briefs, merge, splice, verify, sign-off, and quality gates).'

/** Operation parameters mirroring the original `pipeline.py` subcommand flags. */
export const parameters = {
  command: {
    type: 'string',
    required: true,
    enum: [
      'gate', 'build-anchor-index', 'gen-batch-plan', 'gen-briefs', 'merge',
      'supplement-plan', 'validate-config', 'gen-config', 'gen-worker-prompts',
      'splice-prd', 'coverage-check', 'source-loop-check', 'judge-prep',
      'pre-gate', 'anchor-gen-prep', 'anchor-gen-apply', 'judge-apply', 'verify',
      'extract-file', 'sign-off', 'verify-partials', 'extract-quality-check',
      'validate-workflow-args', 'diff', 'source-recall-gate', 'recall-check',
      'config-completeness',
    ],
    description: 'Subcommand to execute.',
  },
  config: { type: 'string', description: 'Pipeline configuration path.' },
  out: { type: 'string', description: 'Output path.' },
  batchPlan: { type: 'string', description: 'batch-plan.yaml path.' },
  outDir: { type: 'string', description: 'Output directory.' },
  partialDir: { type: 'string', description: 'Partial extract directory.' },
  outDrift: { type: 'string', description: 'Merge drift report output path.' },
  anchorIndex: { type: 'string', description: 'anchor_index.json path.' },
  merged: { type: 'string', description: 'prd-merged.md path.' },
  prd: { type: 'string', description: 'PRD markdown path.' },
  claims: { type: 'string', description: 'Golden claims YAML path.' },
  report: { type: 'string', description: 'Report JSON path.' },
  mode: { type: 'string', description: 'Operation mode.' },
  plan: { type: 'string', description: 'Supplement plan JSON path.' },
  partial: { type: 'string', description: 'Partial extract file path.' },
  json: { type: 'boolean', description: 'Emit machine-readable JSON.' },
  strict: { type: 'boolean', description: 'Enable strict mode.' },
  waiver: { type: 'string', description: 'Waiver YAML path.' },
  splitOut: { type: 'string', description: 'Judge slice split output directory.' },
  adjudication: { type: 'string', description: 'Adjudication decisions JSON path.' },
  audit: { type: 'string', description: 'Audit output path.' },
  noStrict: { type: 'boolean', description: 'Do not fail on non-blocking issues.' },
  decisions: { type: 'string', description: 'Anchor decisions JSON path.' },
  overlay: { type: 'string', description: 'Project overlay YAML path.' },
  log: { type: 'string', description: 'Audit log path.' },
  base: { type: 'string', description: 'Framework baseline YAML path.' },
  root: { type: 'string', description: 'Project root path.' },
  apply: { type: 'boolean', description: 'Apply generated defaults to disk.' },
  write: { type: 'boolean', description: 'Write the generated config file.' },
  acceptDefaults: { type: 'boolean', description: 'Allow rebuilding config from framework defaults.' },
  renderMode: { type: 'string', enum: ['scripted', 'worker'], description: 'Table rendering mode.' },
  workflowArgs: { type: 'string', description: 'Workflow args JSON path.' },
  staleMinutes: { type: 'integer', description: 'Workflow args staleness threshold in minutes.' },
  baseline: { type: 'string', description: 'Baseline PRD path.' },
  saveBaseline: { type: 'string', description: 'Save the current PRD as a new baseline.' },
  parsedDir: { type: 'string', description: 'Parsed source directory.' },
  workerReports: { type: 'string', description: 'Worker reports JSON path.' },
  override: { type: 'string', description: 'Manual override reason.' },
  rerun: { type: 'boolean', description: 'Rerun verify once when gates fail.' },
  check: { type: 'boolean', description: 'Check configuration drift only.' },
  anchorTemplates: { type: 'string', description: 'Anchor template directory.' },
  outReport: { type: 'string', description: 'Optional output report path.' },
  noEnumRow: { type: 'boolean', description: 'Disable function enum-row scanning.' },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Loose internal argument record shared by command handlers. */
type PipelineArgs = Args

type Out = string[]

function safeAnchor(aid: unknown): boolean {
  return !aid || ['UNANCHORED', 'UNMATCHED'].includes(pyStr(aid).trim())
}

function entryAnchor(e: unknown): string {
  const r = asRecord(e)
  return pyStr(r.anchor_id || r.fingerprint || '').trim()
}

function prdFullPath(config: JsonRecord, projectId: string | null = null): string {
  const pid = projectId || pyStr(config._project_id || '') || pyStr(config.spec_id ?? '')
  return join(pyStr(config.extracted_dir ?? 'project/inputs/extracted/prd'), `prd-${pid}.full.md`)
}

function prdAppendixPath(config: JsonRecord, projectId: string | null = null): string {
  const pid = projectId || pyStr(config._project_id || '') || pyStr(config.spec_id ?? '')
  const specs = pyTruthy(config.specs_dir) ? pyStr(config.specs_dir) : 'project/specs/prd'
  return join(specs, `prd-${pid}-appendix.md`)
}

function cmdGate(args: PipelineArgs, cwd: string, out: Out): number {
  out.push('='.repeat(60))
  out.push('PRD Analysis -- Gate Check')
  out.push('='.repeat(60))
  const errors: string[] = []
  let config: JsonRecord
  try {
    config = cfgMod.loadConfig(args.config || null, cwd)
  } catch (error) {
    out.push(`[FAIL] ${errorMessage(error)}`)
    return 1
  }
  const ps = resolve(cwd, pyStr(config.parse_summary ?? ''))
  if (!existsSync(ps)) errors.push(`parse-summary missing: ${pyStr(config.parse_summary ?? '')}`)
  else out.push(`[PASS] parse-summary: ${pyStr(config.parse_summary ?? '')}`)
  const parsedDir = resolve(cwd, pyStr(config.parsed_dir ?? ''))
  const mdFiles = existsSync(parsedDir) && statSync(parsedDir).isDirectory() ? walkFiles(parsedDir).filter(f => f.endsWith('.md')) : []
  if (mdFiles.length === 0) errors.push(`parsed/ directory has no .md files: ${pyStr(config.parsed_dir ?? '')}`)
  else out.push(`[PASS] parsed/: ${mdFiles.length} .md files`)
  const atRaw = pyStr(config.anchor_templates ?? '')
  const at = resolve(cwd, atRaw)
  if (!existsSync(at)) {
    errors.push(`anchor templates dir missing: ${atRaw}`)
  } else {
    out.push(`[PASS] anchor_templates: ${atRaw}`)
    let pt = ''
    try {
      pt = cfgMod.resolveProductType(config)
    } catch (error) {
      errors.push(errorMessage(error))
    }
    if (pt) {
      const func = join(at, anchorIndexMod.FUNCTION_TEMPLATE_FMT.replace('{product_type}', pt))
      if (!existsSync(func)) errors.push(`function anchor template missing: ${func}（product_type=${pt}）`)
      else out.push(`[PASS] function template: ${basename(func)}（product_type=${pt}）`)
    }
  }
  if (errors.length === 0) {
    try {
      const [ai, , doms, meta] = anchorIndexMod.loadAnchorTemplates(at, cfgMod.resolveProductType(config))
      out.push(`[PASS] anchor load: ${Object.keys(ai).length} anchors / ${doms.length} categories / form_excluded ${meta.form_excluded.length}`)
      out.push(`[INFO] form_factor: ${meta.form_factor}（product_type=${meta.product_type}，NFR applies_to 裁剪用）`)
    } catch (error) {
      errors.push(`anchor templates load failed: ${errorMessage(error)}`)
    }
  }
  try {
    const sid = cfgMod.deriveSpecId(cwd)
    out.push(`[PASS] spec_id: ${sid}`)
  } catch (error) {
    errors.push(`spec_id derivation failed: ${errorMessage(error)}`)
  }
  for (const cf of asArray(config.constraint_files)) {
    const cfs = pyStr(cf)
    if (!existsSync(resolve(cwd, cfs))) errors.push(`constraint file missing: ${cfs}`)
    else out.push(`[PASS] constraint_file: ${cfs}`)
  }
  if (pyTruthy(Object.hasOwn(config, 'enable_f0_gap_scan') ? config.enable_f0_gap_scan : true)) {
    try {
      const f0Result = preExtractGapScanMod.runGapScan(
        pyStr(config.parsed_dir ?? ''),
        pyStr(config.anchor_templates ?? ''),
        cfgMod.resolveProductType(config),
        null,
        pyTruthy(Object.hasOwn(config, 'enable_enum_row_scan') ? config.enable_enum_row_scan : true),
        Object.hasOwn(asRecord(config.f0), 'enum_row_exclude_files') ? asArray(asRecord(config.f0).enum_row_exclude_files).map(pyStr) : null,
        false,
        pyTruthy(config.extracted_dir) ? pyStr(config.extracted_dir) : null,
        cwd,
      )
      const unmatched = asArray(f0Result.unmatched).map(asRecord)
      const weak = asArray(f0Result.weak_matches).map(asRecord)
      const zeroHit = asArray(f0Result.zero_hit_categories).map(asRecord)
      if (unmatched.length > 0) {
        out.push(`\n  [WARN] [F0] ${unmatched.length} SOR sections have NO matching template domain:`)
        for (const g of unmatched.slice(0, 5)) out.push(`    - ${pyStr(g.section).slice(0, 80)}`)
        if (unmatched.length > 5) out.push(`    ... and ${unmatched.length - 5} more`)
        out.push('  → Consider adding anchors before Extract to prevent UNMATCHED drift')
      }
      if (weak.length > 0) out.push(`  [INFO] [F0] ${weak.length} SOR sections have WEAK template match (score < 0.30)`)
      if (zeroHit.length > 0) {
        out.push(`\n  [WARN] [F0][ZERO-HIT] ${zeroHit.length} template categories have ZERO effective match across all SOR docs:`)
        for (const g of zeroHit.slice(0, 8)) out.push(`    - ${pyStr(g.type_code)}:${pyStr(g.domain_code)} ${pyStr(g.name)}`)
        if (zeroHit.length > 8) out.push(`    ... and ${zeroHit.length - 8} more`)
        out.push('  → 人工二选一：确认本项目不含该域 / 补 keywords 或登记 golden-claims 必保断言')
      }
    } catch (error) {
      out.push(`  [WARN] [F0] gap scan skipped: ${errorMessage(error)}`)
    }
  }
  for (const name of ['extracted_dir', 'specs_dir']) {
    const d = pyTruthy(config[name]) ? pyStr(config[name]) : null
    const dAbs = d === null ? null : resolve(cwd, d)
    if (dAbs === null || !existsSync(dAbs) || !statSync(dAbs).isDirectory()) {
      out.push(`  [WARN] [P-5] ${name} 目录不存在: ${d ?? ''}（首次运行可忽略）`)
      continue
    }
    const files = walkFiles(dAbs)
      .filter(p => ['.md', '.json', '.yaml', '.yml'].includes(p.slice(p.lastIndexOf('.')).toLowerCase()))
      .sort(compareStrings)
    if (files.length === 0) {
      out.push(`  [WARN] [P-5] ${name} 目录为空: ${d}`)
      continue
    }
    const hash = createHash('sha256')
    for (const f of files) {
      hash.update(normalizePath(relative(dAbs, f)))
      try {
        hash.update(readFileSync(f))
      } catch (_error) {
        // Unreadable files are skipped in the digest.
      }
    }
    out.push(`  [PASS] [P-5] ${name}: ${files.length} files, sha256=${hash.digest('hex').slice(0, 16)}`)
  }
  if (!existsSync(resolve(cwd, '.git'))) {
    out.push('  [WARN] [P-5] 当前目录非 git 仓库（产出无版本控制，丢失后不可回退）')
    out.push('         → 建议脚手架启用 git init；或定期人工备份 extracted/specs 产出')
  }
  try {
    const aidx9Path = resolve(cwd, join(pyStr(config.extracted_dir ?? ''), 'anchor_index.json'))
    let anchorN = 0
    if (existsSync(aidx9Path)) {
      const aidx9 = asRecord(JSON.parse(readUtf8(aidx9Path)))
      const ta = toInt(aidx9.total_anchors ?? 0, 0)
      anchorN = ta || Object.keys(asRecord(aidx9.entries)).length
    }
    const pid9 = pyStr(config._project_id ?? '')
    const hasHistory = pid9
      ? existsSync(resolve(cwd, join(pyStr(config.extracted_dir ?? ''), `verify-${pid9}.json`)))
      : false
    const anchorThreshold = toInt(asRecord(config.cold_start).min_anchors ?? 100, 100)
    const cold = (anchorN > 0 && anchorN < anchorThreshold) || !hasHistory
    const gateDir = resolve(cwd, join(pyStr(config.extracted_dir ?? ''), verifierMod.GATE_RESULTS_DIRNAME))
    mkdirSync(gateDir, { recursive: true })
    const cs = {
      generated_at: partialIo.nowTs(),
      cold_start: cold,
      anchor_count: anchorN,
      min_anchors: anchorThreshold,
      has_run_history: hasHistory,
    }
    const tmpCs = join(gateDir, 'cold-start.json.tmp')
    writeFileSync(tmpCs, jsonDumps(cs, 2), 'utf8')
    writeFileSync(join(gateDir, 'cold-start.json'), jsonDumps(cs, 2), 'utf8')
    try {
      unlinkSync(tmpCs)
    } catch (_error) {
      // Temp cleanup failure is ignored.
    }
    if (cold) {
      out.push(`\n  !!! [W9][COLD-START] 锚点线冷启动（anchors=${anchorN} < ${anchorThreshold} 或无运行历史）`)
      out.push('      预期 GAP/UNANCHORED 高企，verify PASS 不代表召回合格。')
      out.push('      → 建议先跑 recall-check 建 golden set 抽样断言（W8），A.2 待归类项需人工消化。')
    }
  } catch (error) {
    out.push(`  [WARN] [W9] cold-start 检测跳过: ${errorMessage(error)}`)
  }
  if (errors.length > 0) {
    out.push(`\n[FAIL] GATE FAILED -- ${errors.length} errors:`)
    for (const e of errors) out.push(`  - ${e}`)
    return 1
  }
  out.push('\n[PASS] GATE PASSED')
  return 0
}

function walkFiles(dir: string): string[] {
  const result: string[] = []
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) result.push(full)
    }
  }
  walk(dir)
  return result
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function cmdBuildAnchorIndex(args: PipelineArgs, cwd: string, out: Out): number {
  const config = cfgMod.loadConfig(args.config || null, cwd)
  const outPath = args.out || join(pyStr(config.extracted_dir ?? ''), 'anchor_index.json')
  out.push(`构建锚点索引: ${pyStr(config.anchor_templates ?? '')}（product_type=${pyStr(config.product_type ?? '')}）`)
  const result = anchorIndexMod.buildAnchorIndexFile(
    resolve(cwd, pyStr(config.anchor_templates ?? '')),
    resolve(cwd, outPath),
    cfgMod.resolveProductType(config),
    pyStr(config.form_factor || ''),
    pyStr(config.anchor_overlay || ''),
  )
  out.push(`  Total anchors:   ${pyStr(result.total_anchors)}`)
  if (pyTruthy(result.overlay_added)) out.push(`  [K-AG] overlay 并入: ${pyStr(result.overlay_added)} 个 auto-anchor`)
  out.push(`  Total domains:   ${pyStr(result.total_domains)}`)
  out.push(`  FORM-EXCLUDED:   ${pyStr(result.total_excluded)}（form_factor=${pyStr(result.form_factor)}）`)
  for (const [tc, tsRaw] of Object.entries(asRecord(result.type_summary)).sort(([a], [b]) => compareStrings(a, b))) {
    const ts = asRecord(tsRaw)
    out.push(`  ${tc}: ${pyStr(ts.domains)} categories, ${pyStr(ts.anchors)} anchors (${pyStr(ts.mandatory_anchors)} mandatory)`)
  }
  out.push(`\n[PASS] anchor_index.json -> ${outPath}`)
  return 0
}

const JUDGE_SLICE_GROUPS: Record<string, string[]> = {
  A: ['manual_review_dups', 'semantic_divergence_groups', 'cross_anchor_same_values', 'cross_domain_dups'],
  B: ['unmatched_high_confidence'],
  C: ['cross_source_conflicts'],
  D: ['anchor_dups'],
}
const JUDGE_SLICE_MAX_BYTES = 20 * 1024

function splitJudgePrep(prepPath: string, splitDir: string, cwd: string): JsonRecord {
  const prep = asRecord(JSON.parse(readUtf8(resolve(cwd, prepPath))))
  const base = { adjudication_priority_hint: prep.adjudication_priority_hint ?? '', group: '' }
  const splitAbs = resolve(cwd, splitDir)
  mkdirSync(splitAbs, { recursive: true })
  const rendered = (items: unknown[], gname: string): number => {
    const doc = { ...base, group: gname, slice_index: 1, slice_total: 1, items }
    return Buffer.byteLength(jsonDumps(doc, 2), 'utf8')
  }
  const groupsOut: JsonRecord[] = []
  let totalSlices = 0
  let totalItems = 0
  for (const [gname, keys] of Object.entries(JUDGE_SLICE_GROUPS)) {
    const items: JsonRecord[] = []
    for (const k of keys) {
      for (const it of asArray(prep[k])) items.push({ category: k, item: it })
    }
    if (items.length === 0) {
      groupsOut.push({ group: gname, slices: [], items: 0 })
      continue
    }
    const slices: JsonRecord[][] = []
    let cur: JsonRecord[] = []
    for (const it of items) {
      if (cur.length > 0 && rendered([...cur, it], gname) > JUDGE_SLICE_MAX_BYTES) {
        slices.push(cur)
        cur = []
      }
      cur.push(it)
    }
    if (cur.length > 0) slices.push(cur)
    const names: JsonRecord[] = []
    slices.forEach((sl, idx) => {
      const i = idx + 1
      const doc = { ...base, group: gname, slice_index: i, slice_total: slices.length, items: sl }
      const display = join(splitDir, `slice-${gname}-${String(i).padStart(2, '0')}.json`)
      writeFileSync(resolve(cwd, display), jsonDumps(doc, 2), 'utf8')
      names.push({ file: normalizePath(display), items: sl.length, bytes: statSync(resolve(cwd, display)).size })
    })
    groupsOut.push({ group: gname, slices: names, items: items.length })
    totalSlices += slices.length
    totalItems += items.length
  }
  const manifest = {
    groups: groupsOut,
    total_slices: totalSlices,
    total_items: totalItems,
    max_bytes: JUDGE_SLICE_MAX_BYTES,
    counts: prep.counts ?? {},
  }
  writeFileSync(join(splitAbs, 'manifest.json'), jsonDumps(manifest, 2), 'utf8')
  return manifest
}

function cmdJudgePrep(args: PipelineArgs, cwd: string, out: Out): number {
  const config = cfgMod.loadConfig(args.config || null, cwd)
  const merged = args.merged || join(pyStr(config.extracted_dir ?? ''), 'prd-merged.md')
  const outPath = args.out || join(pyStr(config.extracted_dir ?? ''), 'adjudicate-prep.json')
  if (!existsSync(resolve(cwd, merged)) || !statSync(resolve(cwd, merged)).isFile()) {
    out.push(`[FAIL][K-15] merged 不存在: ${merged}`)
    return 2
  }
  const s = adjudicateMod.prepCandidates(
    resolve(cwd, merged), resolve(cwd, outPath), 0.70,
    resolve(cwd, join(pyStr(config.extracted_dir ?? ''), 'merge-drift-report.md')),
    resolve(cwd, join(pyStr(config.extracted_dir ?? ''), 'anchor_index.json')),
    pyStr(asRecord(config.merge).adjudication_priority ?? ''),
  )
  out.push(`[K-15] 裁决候选: 跨锚点同值组 ${pyStr(s.cross_anchor)}｜语义分歧组 ${pyStr(s.divergence)}｜高置信 UNMATCHED ${pyStr(s.unmatched_high)}`)
  out.push(`[UNIF-06] 新增切片: manual_review ${pyStr(s.manual_review)}｜auto_merge ${pyStr(s.auto_merge)}｜anchor_dups ${pyStr(s.anchor_dups)}(entries ${pyStr(s.anchor_dup_entries)})｜cross_source ${pyStr(s.cross_source)}｜cross_domain ${pyStr(s.cross_domain)} → ${outPath}`)
  const splitOut = args.splitOut || ''
  if (splitOut) {
    const mf = splitJudgePrep(outPath, splitOut, cwd)
    out.push(`[F-17] 分片包: ${pyStr(mf.total_slices)} 片 / ${pyStr(mf.total_items)} 条 → ${splitOut}`)
    const over: Array<[unknown, unknown]> = []
    for (const gRaw of asArray(mf.groups)) {
      const g = asRecord(gRaw)
      for (const xRaw of asArray(g.slices)) {
        const x = asRecord(xRaw)
        if (Number(x.bytes ?? 0) > Number(mf.max_bytes ?? 0)) over.push([x.file, x.bytes])
      }
    }
    if (over.length > 0) out.push(`  [WARN] ${over.length} 片超 ${pyStr(mf.max_bytes)}B（单条本身过大，无法再切）`)
    for (const gRaw of asArray(mf.groups)) {
      const g = asRecord(gRaw)
      out.push(`  组 ${pyStr(g.group)}: ${pyStr(g.items)} 条 → ${asArray(g.slices).length} 片`)
    }
  }
  return 0
}

function cmdPreGate(args: PipelineArgs, cwd: string, out: Out): number {
  const config = cfgMod.loadConfig(args.config || null, cwd)
  const merged = args.merged || join(pyStr(config.extracted_dir ?? ''), 'prd-merged.md')
  const waiver = args.waiver || join('project', 'config', 'source-loop-waiver.yaml')
  const reportOut = args.out || join(pyStr(config.extracted_dir ?? ''), 'pre-gate-report.json')
  if (!existsSync(resolve(cwd, merged)) || !statSync(resolve(cwd, merged)).isFile()) {
    out.push(`[FAIL][UNIF-09] merged 不存在: ${merged}`)
    return 2
  }
  out.push('='.repeat(60))
  out.push('Pre-Gate (L0) -- source_loop(AC) / RQ-8 / GQ-8')
  out.push('='.repeat(60))
  const gate: JsonRecord = { generated_at: nowTimestamp(), passed: true, sections: {} }
  const sections = asRecord(gate.sections)
  const sl = sourceLoopMod.runCheck(cwd, resolve(cwd, merged), resolve(cwd, waiver))
  sections.source_loop = {
    total: sl.total,
    ok: sl.ok,
    values_checked: sl.values_checked,
    loop_fail_rate: sl.loop_fail_rate,
    ac_fail_entries: asArray(sl.loop_fail).filter((fRaw) => {
      const f = asRecord(fRaw)
      return asArray(f.loop_fail).some(xRaw => pyStr(asRecord(xRaw).param ?? '').startsWith('ac::'))
    }).length,
    fails: asArray(sl.loop_fail).slice(0, 40).map((fRaw) => {
      const f = asRecord(fRaw)
      return {
        req_id: f.req_id,
        items: asArray(f.loop_fail).slice(0, 6).map((xRaw) => {
          const x = asRecord(xRaw)
          return { param: x.param, value: x.value }
        }),
      }
    }),
  }
  out.push(`  source_loop: ${pyStr(sl.ok)}/${pyStr(sl.total)} ok, loop_fail_rate=${pyStr(sl.loop_fail_rate)}`)
  let rq8Items: Array<[string, unknown]> = []
  let mergedData: JsonRecord = {}
  try {
    const text = readUtf8(resolve(cwd, merged))
    const i = text.indexOf('{')
    const [obj] = rawDecodeJson(text, i)
    mergedData = asRecord(obj)
    rq8Items = verifierMod._check_rq8_hallucination(mergedData, config, cwd)
  } catch (error) {
    sections.rq8_error = errorMessage(error)
  }
  sections.rq8_self_created_params = {
    count: rq8Items.length,
    items: rq8Items.slice(0, 40).map(s => ({ req_id: pyStr(s[0]), param: pyStr(s[1]) })),
  }
  out.push(`  RQ-8 自创 param: ${rq8Items.length}`)
  const gq8Items: JsonRecord[] = []
  try {
    const schemas = verifierMod._load_slot_schemas(config, cwd)
    for (const eRaw of asArray(mergedData.entries)) {
      if (!isRecord(eRaw)) continue
      const aid = pyStr(eRaw.anchor_id || '')
      if (!Object.hasOwn(schemas, aid)) continue
      const pv = asRecord(eRaw.params)
      for (const need of [...(schemas[aid] ?? [])].sort(compareStrings)) {
        const valRaw = pv[need]
        const val = pyStr(isRecord(valRaw) ? (valRaw.value ?? '') : (valRaw || ''))
        if (!val.trim() || verifierMod.PLACEHOLDER_PATTERNS.some(p => new RegExp(p).test(val))) {
          gq8Items.push({ req_id: eRaw.req_id ?? '', anchor_id: aid, param: need })
        }
      }
    }
  } catch (error) {
    sections.gq8_error = errorMessage(error)
  }
  sections.gq8_missing_required = { count: gq8Items.length, items: gq8Items.slice(0, 40) }
  out.push(`  GQ-8 必填缺失: ${gq8Items.length}`)
  const slBad = Number(sl.loop_fail_rate ?? 0) > 0 && args.noStrict !== true
  if (slBad || (rq8Items.length > 0 && args.noStrict !== true)) gate.passed = false
  if (!pyTruthy(gate.passed)) out.push('  [FAIL] 前置闸门未过——FAIL 项打回对应 partial 修复（详见 pre-gate-report.json）')
  const reportAbs = resolve(cwd, reportOut)
  mkdirSync(dirname(reportAbs), { recursive: true })
  writeFileSync(reportAbs, jsonDumps(gate, 1), 'utf8')
  out.push(`  -> ${reportOut}  (${pyTruthy(gate.passed) ? 'PASS' : 'FAIL'})`)
  return pyTruthy(gate.passed) ? 0 : 1
}

function cmdJudgeApply(args: PipelineArgs, cwd: string, out: Out): number {
  const config = cfgMod.loadConfig(args.config || null, cwd)
  const merged = args.merged || join(pyStr(config.extracted_dir ?? ''), 'prd-merged.md')
  if (!args.adjudication || !existsSync(resolve(cwd, merged)) || !existsSync(resolve(cwd, args.adjudication))) {
    out.push('[FAIL][K-15] merged 或 adjudication 文件不存在')
    return 2
  }
  const auditDisplay = args.audit || join(pyStr(config.extracted_dir ?? ''), 'adjudicate-audit.json')
  const s = adjudicateMod.applyAdjudication(
    resolve(cwd, merged), resolve(cwd, args.adjudication),
    resolve(cwd, args.out || merged), resolve(cwd, auditDisplay),
  )
  out.push(`[K-15] 裁决执行: ${pyStr(s.applied)}｜决策总数 ${pyStr(s.total_decisions)}｜合并后条目 ${pyStr(s.entries_after)}`)
  out.push(`  audit -> ${auditDisplay}`)
  return 0
}

function cmdAnchorGenPrep(args: PipelineArgs, cwd: string, out: Out): number {
  const config = cfgMod.loadConfig(args.config || null, cwd)
  const merged = args.merged || join(pyStr(config.extracted_dir ?? ''), 'prd-merged.md')
  const outPath = args.out || join(pyStr(config.extracted_dir ?? ''), 'anchor-gen-candidates.json')
  const ag = asRecord(config.anchor_gen)
  const s = anchorGenMod.prepClusters(
    resolve(cwd, merged), resolve(cwd, outPath),
    resolve(cwd, join(pyStr(config.extracted_dir ?? ''), 'domain_judge_results')),
    toInt(ag.min_cluster ?? 2, 2),
  )
  out.push(`[K-AG] PENDING ${pyStr(s.pending)} 条 → 簇 ${pyStr(s.clusters)}（≥min_cluster）｜单条 ${pyStr(s.singletons)} → ${outPath}`)
  return 0
}

function cmdAnchorGenApply(args: PipelineArgs, cwd: string, out: Out): number {
  const config = cfgMod.loadConfig(args.config || null, cwd)
  const merged = args.merged || join(pyStr(config.extracted_dir ?? ''), 'prd-merged.md')
  const aidx = args.anchorIndex || join(pyStr(config.extracted_dir ?? ''), 'anchor_index.json')
  const overlay = args.overlay || pyStr(config.anchor_overlay ?? '')
  if (!overlay) {
    out.push('[FAIL][K-AG] config 缺 anchor_overlay 路径')
    return 2
  }
  if (!args.decisions) {
    out.push('[FAIL][K-AG] decisions 未提供')
    return 2
  }
  const ag = asRecord(config.anchor_gen)
  const idxDoc = asRecord(JSON.parse(readUtf8(resolve(cwd, aidx))))
  const entries = asRecord(idxDoc.entries)
  const wl = [...new Set(Object.values(entries).filter(isRecord).map(e => `${pyStr(e.type_code)}:${pyStr(e.domain)}`))].sort(compareStrings)
  const v = anchorGenMod.validateAndAllocate(
    resolve(cwd, args.decisions), resolve(cwd, aidx), resolve(cwd, overlay), wl,
    Number(ag.sim_max_jaccard ?? 0.5),
  )
  out.push(`[K-AG] 校验通过 ${asArray(v.valid).length}｜驳回 ${asArray(v.errors).length}`)
  for (const e of asArray(v.errors).slice(0, 5)) out.push(`  - 驳回: ${pyStr(asRecord(e).error)}`)
  const logPath = args.log || join(pyStr(config.extracted_dir ?? ''), 'anchor-gen-log.jsonl')
  const r = anchorGenMod.applyDecisions(v, resolve(cwd, merged), resolve(cwd, overlay), resolve(cwd, logPath))
  out.push(`[K-AG] overlay 新增 ${pyStr(r.overlay_added)}｜回填 ${pyStr(r.assigned)}｜驳回累计 ${pyStr(r.errors)}`)
  out.push('  提示：重跑 build-anchor-index 使 overlay 并入索引')
  return 0
}

function cmdSourceLoopCheck(args: PipelineArgs, cwd: string, out: Out): number {
  const config = cfgMod.loadConfig(args.config || null, cwd)
  const merged = args.merged || join(pyStr(config.extracted_dir ?? ''), 'prd-merged.md')
  const waiver = args.waiver || join('project', 'config', 'source-loop-waiver.yaml')
  const reportOut = args.out || join(pyStr(config.extracted_dir ?? ''), 'source-loop-report.json')
  if (!existsSync(resolve(cwd, merged)) || !statSync(resolve(cwd, merged)).isFile()) {
    out.push(`[FAIL][K-23] merged 不存在: ${merged}`)
    return 2
  }
  const summary = sourceLoopMod.runCheck(cwd, resolve(cwd, merged), resolve(cwd, waiver), args.strict === true, resolve(cwd, reportOut))
  out.push(`[K-23] 来源回环校验: 条目 ${pyStr(summary.total)}｜参数值 ${pyStr(summary.values_checked)}｜ok ${pyStr(summary.ok)}｜waived ${pyStr(summary.waived)}｜loop_fail ${asArray(summary.loop_fail).length}｜no_source ${asArray(summary.no_source).length}`)
  for (const rRaw of asArray(summary.loop_fail).slice(0, 8)) {
    const r = asRecord(rRaw)
    const fails = asArray(r.loop_fail).slice(0, 3).map((fRaw) => {
      const f = asRecord(fRaw)
      return `${pyStr(f.param)}=${pyStr(f.value).slice(0, 40)}`
    }).join('; ')
    out.push(`  - 失环 ${pyStr(r.req_id)} (${pyStr(r.anchor_id)}): ${fails}`)
  }
  if (asArray(summary.no_source).length > 0) out.push(`  [WARN] ${asArray(summary.no_source).length} 条无 derived_from（需补来源或豁免）`)
  out.push(`[K-23] 失环率 = ${(Number(summary.loop_fail_rate ?? 0) * 100).toFixed(2)}%｜报告 -> ${reportOut}`)
  if (asArray(summary.loop_fail).length > 0 || (args.strict === true && asArray(summary.no_source).length > 0)) {
    out.push('[FAIL][K-23] 来源回环门未通过——禁止进入 sign-off/splice（修复来源或登记白名单）')
    return 3
  }
  out.push('[PASS][K-23] 来源回环门通过')
  return 0
}

function cmdGenBatchPlan(args: PipelineArgs, cwd: string, out: Out): number {
  const config = cfgMod.loadConfig(args.config || null, cwd)
  const outPath = args.out || join(pyStr(config.extracted_dir ?? ''), 'batch-plan.yaml')
  out.push('生成分批计划...')
  out.push(`  parse-summary: ${pyStr(config.parse_summary ?? '')}`)
  out.push(`  parsed_dir:    ${pyStr(config.parsed_dir ?? '')}`)
  out.push(`  max_lines:     ${pyStr(asRecord(config.extract).max_lines_per_batch)}`)
  const plan = batchPlanMod.genBatchPlan(
    pyStr(config.parse_summary ?? ''),
    pyStr(config.anchor_templates ?? ''),
    cfgMod.resolveProductType(config),
    pyStr(config.parsed_dir ?? ''),
    outPath,
    toInt(asRecord(config.extract).max_lines_per_batch ?? 1500, 1500),
    pyTruthy(config.source_catalog) ? pyStr(config.source_catalog) : null,
    pyTruthy(asRecord(config.extract).skip_data_tables) ?? false,
    Object.hasOwn(asRecord(config.extract), 'extraction_mode_rules')
      ? asArray(asRecord(config.extract).extraction_mode_rules).map(x => x as JsonRecord)
      : null,
    cwd,
    out,
  )
  out.push(`  Files:       ${pyStr(plan.total_files)}`)
  out.push(`  Batches:     ${pyStr(plan.total_batches)}`)
  out.push(`  Estimated:   ${pyStr(plan.total_estimated)} entries`)
  for (const [tc, tsRaw] of Object.entries(asRecord(plan.type_summary))) {
    const ts = asRecord(tsRaw)
    out.push(`  ${tc}: ${pyStr(ts.domains)} categories, ${pyStr(ts.anchors)} anchors → ~${pyStr(ts.estimated)} entries`)
  }
  const skipped = asArray(plan.skipped_files)
  const missing = asArray(plan.missing_from_batch)
  const relocated = asArray(plan.relocated_files)
  for (const rRaw of relocated) {
    const r = asRecord(rRaw)
    out.push(`  [WARN][K-01] 路径重定位: ${pyStr(r.registered_path)} -> ${pyStr(r.actual_path)}`)
  }
  if (skipped.length > 0 || missing.length > 0) {
    out.push(`\n[FAIL][K-01] 批次文件缺口：skipped=${skipped.length} missing_from_batch=${missing.length}`)
    for (const sRaw of skipped) {
      const s = asRecord(sRaw)
      out.push(`  - skipped: ${pyStr(s.parsed_path)}（${pyStr(s.reason)}）`)
    }
    for (const m of missing) out.push(`  - missing: ${pyStr(m)}`)
    out.push('  处置：核对 parse-summary 登记路径与 parsed/ 实际布局后重跑；禁止带缺口进入 briefs/extract。')
    return 2
  }
  if (relocated.length > 0) out.push(`  [INFO][K-01] ${relocated.length} 个文件经重定位入批（详见 batch-plan.yaml relocated_files）`)
  out.push(`\n[PASS] batch-plan.yaml -> ${outPath}`)
  return 0
}

function cmdGenBriefs(args: PipelineArgs, cwd: string, out: Out): number {
  const config = cfgMod.loadConfig(args.config || null, cwd)
  if (!args.batchPlan) {
    out.push('[FAIL] --batch-plan required')
    return 2
  }
  const batchPlanPath = args.batchPlan
  const outDir = args.outDir || join(pyStr(config.extracted_dir ?? ''), 'briefs')
  const specId = pyStr(config._spec_id ?? '')
  const disabledDomains = asArray(asRecord(config.domain_filter).exclude).filter(pyTruthy).map(pyStr)
  out.push('生成 Extract Worker briefs...')
  if (disabledDomains.length > 0) out.push(`  [P0 G1] 项目禁用域过滤: ${pyRepr(disabledDomains)}`)
  const l1Det = pyTruthy(asRecord(config.extract).l1_deterministic)
  if (l1Det) out.push('  [A1] L1 确定性引擎: ON（hit-map 任务清单模式）')
  const workerParams = asRecord(asRecord(config.extract).worker_params)
  const l1Capture = asRecord(config.l1_capture)
  const s23 = toInt(l1Capture.s2_3_max_items ?? 100, 100)
  const unmatchedCap = toInt(l1Capture.unmatched_req_cap ?? 500, 500)
  const briefs = briefGenMod.genAllBriefs(
    resolve(cwd, batchPlanPath),
    pyStr(config.anchor_templates ?? ''),
    cfgMod.resolveProductType(config),
    specId,
    outDir,
    disabledDomains,
    pyStr(asRecord(config.extract).mandatory_hint_extra ?? ''),
    l1Det,
    workerParams,
    s23,
    unmatchedCap,
    cwd,
    out,
  )
  out.push(`  Brief 文件数: ${briefs.length}`)
  for (const bp of briefs.slice(0, 5)) out.push(`  - ${bp}`)
  if (briefs.length > 5) out.push(`  ... 共 ${briefs.length} 个`)
  if (l1Det) {
    const weak: string[] = []
    for (const bp of briefs) {
      const stem = posixBasename(bp).replace(/\.[^.]+$/, '')
      const hm = join(dirname(bp), `${stem.replace('brief-', 'l1-hitmap-')}.json`)
      const hmAbs = resolve(cwd, hm)
      if (existsSync(hmAbs)) {
        try {
          const st = asRecord(asRecord(JSON.parse(readUtf8(hmAbs))).stats)
          const hr = Number(st.hit_rate ?? 0)
          if (hr < 0.30 && Number(st.candidate_anchor_count ?? 0) >= 20) weak.push(`${posixBasename(bp)}(hit_rate=${hr.toFixed(2)})`)
        } catch (_error) {
          // Unreadable hit maps are skipped from the weak-area summary.
          void _error
        }
      }
    }
    if (weak.length > 0) {
      out.push(`  [配套-1][WARN] 词典薄弱区候选（hit_rate<30%）: ${weak.join(', ')} — 建议人工补锚点 keywords 后重跑 gen-briefs`)
    }
  }
  out.push(`\n[PASS] briefs -> ${outDir}/`)
  return 0
}

function cmdMerge(args: PipelineArgs, cwd: string, out: Out): number {
  const config = cfgMod.loadConfig(args.config || null, cwd)
  const partialDir = args.partialDir || join(pyStr(config.extracted_dir ?? ''), 'partial')
  const outPath = args.out || join(pyStr(config.extracted_dir ?? ''), 'prd-merged.md')
  const outDrift = args.outDrift || join(dirname(resolve(cwd, outPath)), 'merge-drift-report.md')
  out.push('确定性合并...')
  out.push(`  partial_dir: ${partialDir}`)
  out.push(`  batch_plan:  ${pyStr(args.batchPlan ?? '')}`)
  if (!args.batchPlan) {
    out.push('[FAIL] --batch-plan required')
    return 2
  }
  const result = mergerMod.merge(
    partialDir,
    args.batchPlan,
    pyStr(config.anchor_templates ?? ''),
    cfgMod.resolveProductType(config),
    outPath,
    outDrift,
    asArray(asRecord(config.merge).domain_dup_exemptions).filter(Array.isArray).map(x => asArray(x).map(pyStr)),
    cwd,
    out,
  )
  out.push(`  Extract:    ${pyStr(result.extract_count)} entries`)
  out.push(`  Merged:     ${pyStr(result.merged_count)} entries`)
  out.push(`  Dedup:      ${pyStr(result.dedup_count)} merges`)
  out.push(`  UNANCHORED: ${pyStr(result.unmatched_count)} entries`)
  out.push(`  Retention:  ${pyStr(result.retention_rate)}%`)
  out.push(`  [W2] FP-DUP: ${Object.keys(asRecord(result.fp_uniqueness_violations)).length} / SEMANTIC-DIVERGENCE: ${asArray(result.semantic_divergences).length}`)
  out.push(`  [W3] CROSS-TYPE-ABSORPTION: ${asArray(result.cross_type_absorptions).length}`)
  out.push(`  [W6] DOMAIN-DUP: ${asArray(result.cross_domain_dups).length}`)
  out.push(`  POTENTIAL-DUP: ${pyStr(result.potential_dup_count ?? 0)}`)
  out.push(`    → auto_merge      ${pyStr(result.dup_auto_merge_count ?? 0)}`)
  out.push(`    → manual_review   ${pyStr(result.dup_manual_review_count ?? 0)}`)
  out.push('    （裁决明细见 merge-drift-report.md 的 dup_resolutions）')
  out.push(`\n[PASS] prd-merged.md -> ${outPath}`)
  out.push(`[PASS] merge-drift-report.md -> ${outDrift}`)
  return 0
}

const PARSE_INDEX_CACHE = new Map<string, Array<[string, string]>>()

function loadParsedIndex(parsedDir: string, cwd: string): Array<[string, string]> {
  const cached = PARSE_INDEX_CACHE.get(parsedDir)
  if (cached !== undefined) return cached
  const idx: Array<[string, string]> = []
  try {
    const abs = resolve(cwd, parsedDir)
    if (existsSync(abs) && statSync(abs).isDirectory()) {
      for (const fp of walkFiles(abs)) {
        if (!fp.toLowerCase().endsWith('.md')) continue
        try {
          idx.push([normalizePath(relative(abs, fp)), readUtf8(fp, true).toLowerCase()])
        } catch (_error) {
          continue
        }
      }
    }
  } catch (_error) {
    // Missing parsed directories yield an empty index.
    void _error
  }
  PARSE_INDEX_CACHE.set(parsedDir, idx)
  return idx
}

function scanSourceHints(config: JsonRecord, keywords: readonly unknown[], cwd: string, limit = 4): string[] {
  const parsedDir = pyStr(config.parsed_dir ?? 'project/inputs/parsed')
  const idx = loadParsedIndex(parsedDir, cwd)
  const hits: Array<[string, number, string]> = []
  for (const [rel, low] of idx) {
    for (const kw of keywords) {
      const raw = pyStr(kw)
      const k = raw.trim().toLowerCase()
      if (!k) continue
      const pos = low.indexOf(k)
      if (pos >= 0) {
        const lineNo = (low.slice(0, pos).match(/\n/g) ?? []).length + 1
        hits.push([rel, lineNo, raw])
      }
    }
  }
  hits.sort((a, b) => compareStrings(a[0], b[0]) || a[1] - b[1])
  const seen = new Set<string>()
  const result: string[] = []
  for (const [rel, ln, kw] of hits) {
    const key = `${rel}\u0000${ln}`
    if (seen.has(key)) continue
    seen.add(key)
    result.push(`${rel} L${ln}（${kw}）`)
    if (result.length >= limit) break
  }
  return result
}

function cmdSupplementPlan(args: PipelineArgs, cwd: string, out: Out): number {
  const config = cfgMod.loadConfig(args.config || null, cwd)
  const anchorIndexPath = args.anchorIndex || join(pyStr(config.extracted_dir ?? ''), 'anchor_index.json')
  const partialDir = args.partialDir || join(pyStr(config.extracted_dir ?? ''), 'partial')
  const outPath = args.out || join(pyStr(config.extracted_dir ?? ''), 'supplement_plan.json')
  const aidxDoc = asRecord(JSON.parse(readUtf8(resolve(cwd, anchorIndexPath))))
  const entries = asRecord(aidxDoc.entries)
  const covered = new Set<string>()
  const partialAbs = resolve(cwd, partialDir)
  const partialFiles = existsSync(partialAbs) && statSync(partialAbs).isDirectory()
    ? walkFiles(partialAbs).filter(f => /(?:^|[\\/])partial-extract-[^\\/]*\.md$/.test(f)).sort(compareStrings)
    : []
  const aidRe = /^\s*-?\s*anchor_id:\s*"?([A-Z]-\d{2}-\d{3})"?/gm
  for (const pf of partialFiles) {
    let txt: string
    try {
      txt = readUtf8(pf)
    } catch (_error) {
      continue
    }
    for (const m of txt.matchAll(aidRe)) covered.add(m[1] ?? '')
  }
  const hitAids = new Set<string>()
  const briefsDir = resolve(cwd, join(pyStr(config.extracted_dir ?? ''), 'briefs'))
  if (existsSync(briefsDir) && statSync(briefsDir).isDirectory()) {
    for (const hm of readdirSync(briefsDir).filter(n => n.startsWith('l1-hitmap-') && n.endsWith('.json')).sort(compareStrings)) {
      try {
        const hmj = asRecord(JSON.parse(readUtf8(join(briefsDir, hm))))
        for (const [aid, hlRaw] of Object.entries(asRecord(hmj.hits))) {
          if (asArray(hlRaw).some((hRaw) => {
            const h = asRecord(hRaw)
            return pyTruthy(h.strong) && (h.req ?? true)
          })) hitAids.add(aid)
        }
      } catch (_error) {
        continue
      }
    }
  }
  const missing = new Map<string, JsonRecord>()
  for (const aid of [...hitAids].filter(a => !covered.has(a)).sort(compareStrings)) {
    const entry = entries[aid]
    if (isRecord(entry)) missing.set(aid, entry)
  }
  let claims: JsonRecord[] = []
  const claimsPathRaw = args.claims || config.golden_claims || 'project/config/golden-claims.yaml'
  if (Array.isArray(claimsPathRaw)) {
    claims = claimsPathRaw.filter(isRecord)
  } else if (claimsPathRaw && existsSync(resolve(cwd, pyStr(claimsPathRaw)))) {
    try {
      const clDoc = loadYaml(readUtf8(resolve(cwd, pyStr(claimsPathRaw))))
      const rawClaims = isRecord(clDoc) ? (Object.hasOwn(clDoc, 'claims') ? clDoc.claims : clDoc) : clDoc
      claims = asArray(rawClaims).filter(isRecord)
    } catch (_error) {
      claims = []
    }
  }
  const entryTexts: string[] = []
  for (const pf of partialFiles) {
    let doc: unknown
    try {
      doc = loadYaml(readUtf8(pf))
    } catch (_error) {
      continue
    }
    if (!isRecord(doc)) continue
    for (const eRaw of asArray(doc.entries)) {
      if (!isRecord(eRaw)) continue
      entryTexts.push(['title', 'name', 'description', 'source_text'].map(k => pyStr(eRaw[k] || '')).join(' '))
    }
  }
  const claimsMissing: JsonRecord[] = []
  for (const c of claims) {
    if (pyTruthy(c.waived)) continue
    const kwAny = asArray(c.expect_keywords_any).map(pyStr)
    const kwAll = asArray(c.expect_keywords_all).map(pyStr)
    if (kwAny.length === 0 && kwAll.length === 0) continue
    const kws = kwAny.length > 0 ? kwAny : kwAll
    const hits = kws.filter(kw => entryTexts.some(t => t.toLowerCase().includes(kw.toLowerCase()))).length
    const need = kwAll.length > 0 ? kwAll.length : 1
    if (hits < need) {
      claimsMissing.push({
        claim_id: pyStr(c.id ?? '?'),
        desc: pyStr(c.desc ?? ''),
        expect_keywords: kws,
        keyword_hits: hits,
        severity: pyStr(c.severity ?? 'P2'),
        source: 'golden-claims',
        verdict: 'force_backfill',
        backfill_directive: '项目必保断言（golden-claims）在产物条目中无关键词命中——'
          + '按 expect_keywords 反查全部源文档提取；若源文确无该内容，'
          + '人工在 golden-claims 中 waived: true 豁免留痕',
      })
    }
  }
  const allSkips = new Map<string, JsonRecord[]>()
  const allEntryAids = new Set<string>(covered)
  for (const pf of partialFiles) {
    let doc: unknown
    try {
      doc = loadYaml(readUtf8(pf))
    } catch (_error) {
      continue
    }
    if (!isRecord(doc)) continue
    for (const eRaw of asArray(doc.entries)) {
      if (!isRecord(eRaw)) continue
      const aid = pyStr(eRaw.anchor_id || '')
      if (aid && !aid.startsWith('UNMATCHED')) allEntryAids.add(aid)
    }
    for (const skRaw of asArray(asRecord(doc._meta).l1_task_skips)) {
      if (isRecord(skRaw) && pyTruthy(skRaw.anchor)) {
        const list = allSkips.get(pyStr(skRaw.anchor)) ?? []
        list.push(skRaw)
        allSkips.set(pyStr(skRaw.anchor), list)
      }
    }
  }
  const NA_MIN_EVIDENCE = 20
  const waived: JsonRecord[] = []
  const missingList: JsonRecord[] = []
  const supplementCfg = asRecord(config.supplement)
  const bases = asArray(Object.hasOwn(supplementCfg, 'bases')
    ? supplementCfg.bases
    : ['strong_hit', 'golden_claims', 'req_sentence']).map(pyStr)
  let reqMissing: JsonRecord[] = []
  if (bases.includes('req_sentence')) {
    const briefsDirS = join(pyStr(config.extracted_dir ?? ''), 'briefs')
    if (existsSync(resolve(cwd, briefsDirS)) && statSync(resolve(cwd, briefsDirS)).isDirectory()) {
      const srSup = verifierMod.checkSourceRecall(briefsDirS, partialDir, 0, 0, false, cwd)
      reqMissing = asArray(srSup.unresolved_strong).map((uRaw) => {
        const u = asRecord(uRaw)
        return {
          batch: u.batch, line_no: u.line_no, sentence: u.sentence,
          source: 'req-sentence', verdict: 'force_backfill',
          directive: '零锚点命中 Strong 需求句：补提取产条目，或以 table_row_skips/l1_task_skips 结构化登记并给 reason——禁止静默',
        }
      })
      if (pyTruthy(Object.hasOwn(supplementCfg, 'register_base') ? supplementCfg.register_base : true)) {
        const lrr = verifierMod.checkLineRegisterRecall(briefsDirS, partialDir, 0, cwd)
        reqMissing.push(...asArray(lrr.unresolved_candidates).map((uRaw) => {
          const u = asRecord(uRaw)
          return {
            batch: u.batch, line_no: u.line_no, sentence: u.sentence,
            source: 'line-register', verdict: 'force_backfill',
            directive: '零锚点 line_register 候选行：补提取产条目，或以 table_row_skips/unmatched_capture 登记并给 reason——禁止静默',
          }
        }))
      }
    }
  }
  const coveredExemptions: JsonRecord[] = []
  const skipConflicts: string[] = []
  for (const [aid, d] of [...missing.entries()].sort(([a], [b]) => compareStrings(a, b))) {
    const keywords = asArray(d.keywords).slice(0, 10)
    const item: JsonRecord = {
      anchor_id: aid,
      name: d.name ?? '',
      domain: d.domain ?? '',
      type_code: d.type_code ?? '',
      keywords,
      has_source_signal: hitAids.has(aid),
      source_hints: scanSourceHints(config, keywords, cwd),
    }
    const skList = allSkips.get(aid) ?? []
    item.one_round_skips = skList.map(sk => ({
      reason_class: sk.reason_class ?? '?',
      covered_by: pyStr(sk.covered_by || ''),
    }))
    const covBy = new Set(skList.filter(sk => pyTruthy(sk.covered_by) && pyStr(sk.covered_by).includes('-')).map(sk => pyStr(sk.covered_by)))
    const validCov = new Set([...covBy].filter(cb => allEntryAids.has(cb)))
    let naEvidence = ''
    for (const sk of skList) {
      if (pyStr(sk.reason_class ?? '') === 'not_applicable') {
        const ev = pyStr(pyTruthy(sk.evidence) ? sk.evidence : (sk.reason || '')).trim()
        if (pyLen(ev) >= NA_MIN_EVIDENCE) {
          naEvidence = ev
          break
        }
      }
    }
    if (naEvidence) {
      item.verdict = 'waive_not_applicable'
      item.waive_evidence = naEvidence
      if (validCov.size > 0) item.covered_evidence = [...validCov].sort(compareStrings)
      waived.push(item)
    } else if (validCov.size > 0) {
      item.verdict = 'covered_exemption'
      item.covered_evidence = [...validCov].sort(compareStrings)
      coveredExemptions.push(item)
    } else {
      item.verdict = 'force_backfill'
      item.backfill_directive = '一轮全员 skip 且无有效 covered_by——本轮须产出条目，或给出指向'
        + '具体覆盖条目 anchor_id 的 duplicate_covered（covered_by 会被机器核验），'
        + '禁止再以 weak_signal/out_of_scope 兜底'
      missingList.push(item)
    }
    if (skList.some(sk => pyStr(sk.reason_class ?? '') === 'weak_signal')) skipConflicts.push(aid)
  }
  const plan: JsonRecord = {
    basis: 'evidence_driven（FB-PRD-MAND-001 + UNIF-05 三重基准：强命中未覆盖 ∪ golden-claims miss ∪ Strong 需求句未处置，模板 mandatory 字段不参与判定）',
    bases,
    total_strong_hit: hitAids.size,
    covered: covered.size,
    missing_count: missingList.length,
    missing: missingList,
    covered_exemptions: coveredExemptions,
    waived_not_applicable: waived,
    waived_count: waived.length,
    skip_conflicts: skipConflicts,
    claims_missing: claimsMissing,
    claims_checked: claims.length,
    req_sentence_missing: reqMissing,
  }
  const outAbs = resolve(cwd, outPath)
  mkdirSync(dirname(outAbs), { recursive: true })
  writeFileSync(outAbs, jsonDumps(plan, 2), 'utf8')
  out.push(`[PASS] supplement-plan -> ${outPath}`)
  out.push(`  强命中锚点: ${hitAids.size} / covered: ${covered.size}`)
  out.push(`  ① 强命中未覆盖→强制补提（skip 无效/无 covered_by）: ${missingList.length}`)
  out.push(`  ② golden-claims miss（项目必保无命中）: ${claimsMissing.length} / checked ${claims.length}`)
  out.push(`  ③ Strong 需求句未处置（静默漏提，UNIF-05）: ${reqMissing.length} / bases=${pyRepr(bases)}`)
  out.push(`  真覆盖豁免（covered_by 核验通过）: ${coveredExemptions.length}`)
  const dual = waived.filter(w => pyTruthy(w.covered_evidence)).length
  out.push(`  形态不适用豁免（waive_not_applicable，evidence 已核）: ${waived.length}`
    + (dual ? `（其中 ${dual} 条同时携机器核验通过的 covered_by，已双写 covered_evidence 供审计）` : ''))
  for (const w of waived) {
    out.push(`    - ${pyStr(w.anchor_id)}（${pyStr(w.type_code ?? '')}:${pyStr(w.domain ?? '')}） ${pyStr(w.name ?? '')}｜依据: ${pyStr(w.waive_evidence ?? '').slice(0, 60)}`)
  }
  out.push(`  skip_conflict（强命中却 weak_signal skip，补提优先）: ${skipConflicts.length}`)
  if (missingList.length > 0 || claimsMissing.length > 0) {
    out.push('  → 编排器：按 backfill_directive spawn 对抗性补提取 worker')
    out.push('  → 产出 partial-extract-supplement-*.md → 重 merge → 重 verify（P-4 闭环）')
  }
  if (coveredExemptions.length > 0) out.push('  → 豁免清单落 A.2/waive 记录（证据链: covered_evidence 字段）')
  return 0
}

function cmdValidateConfig(args: PipelineArgs, cwd: string, out: Out): number {
  let config: JsonRecord
  try {
    config = cfgMod.loadConfig(args.config || null, cwd)
  } catch (error) {
    out.push(`[FAIL] config load failed: ${errorMessage(error)}`)
    return 1
  }
  const errors = cfgMod.validateConfig(config)
  if (errors.length > 0) {
    out.push(`[FAIL] config validation failed - ${errors.length} errors:`)
    for (const e of errors) out.push(`  - ${e}`)
    return 1
  }
  out.push('[PASS] config validation passed')
  return 0
}

function cmdConfigCompleteness(args: PipelineArgs, cwd: string, out: Out): number {
  const scriptsDir = dirname(fileURLToPath(import.meta.url))
  const basePathRaw = args.base || join(scriptsDir, 'config.base.yaml')
  const basePathVal = resolve(cwd, basePathRaw)
  const rootArg = args.root || '.'
  const configPathRaw = args.config || configGenMod.CONFIG_PATH
  const configPathVal = resolve(cwd, configPathRaw)
  const policies = existsSync(basePathVal) ? configCompletenessMod.parse_meta_policies(readUtf8(basePathVal)) : {}
  const [codeKeys, origins] = configCompletenessMod.collect_code_keys(scriptsDir)
  const effDoc = configCompletenessMod.load_effective_doc(configPathVal)
  const effKeys = configCompletenessMod.leavesOfObject(effDoc)
  const baseKeys = existsSync(basePathVal) ? configCompletenessMod.collect_effective_keys(basePathVal) : new Set<string>()
  const report = configCompletenessMod.build_report(codeKeys, effKeys, origins, policies, null, effDoc, baseKeys)
  const agentBad = configCompletenessMod.check_agent_paths(scriptsDir, resolve(cwd, rootArg))
  const fwBad = existsSync(basePathVal) ? configCompletenessMod.check_framework_defaults(scriptsDir, basePathVal) : []
  report.agent_paths_missing = agentBad
  report.framework_defaults_mismatch = fwBad
  const requiredMissing = asArray(asRecord(report.by_policy).required).map(pyStr)
  if (args.json === true) out.push(jsonDumps(report, 2))
  else out.push(configCompletenessMod.format_report(report, agentBad, fwBad))
  let filled = false
  if (args.apply === true && Number(report.missing_count ?? 0) > 0) {
    out.push('')
    out.push(`[APPLY] 自动补默认值 → ${configPathRaw}`)
    const [rc, text, rep] = configGenMod.generateText(null, configPathRaw, partialIo.nowTs(), false, cwd)
    if (rc === configGenMod.RC_BLOCK || !text) {
      out.push(`  [FAIL] 生成失败 rc=${rc}：${pyRepr(asArray(rep.errors).slice(0, 3))}`)
      return 2
    }
    mkdirSync(dirname(configPathVal), { recursive: true })
    writeFileSync(configPathVal, text, 'utf8')
    out.push(`  已落盘（override 保留 ${asArray(rep.override_keys).length} 键）；请复核 \`@meta auto=fill\` 项是否符合本项目实际。`)
    filled = true
  }
  if (requiredMissing.length > 0) {
    if (args.json !== true) {
      out.push('')
      out.push('[BLOCK] auto=required 键缺失或为空（外部事实，禁止自动填值）：')
      const missingRec = asRecord(report.missing)
      for (const k of requiredMissing) {
        const info = asRecord(missingRec[k])
        const reason = pyStr(info.reason ?? 'undeclared')
        const src = asArray(info.sources).slice(0, 3).map(pyStr).join(',') || '—'
        out.push(`  - ${k}（${reason}；消费点: ${src}）`)
      }
      out.push('  → 请填入真实值后重跑；占位值会触发 RQ-6 [PLACEHOLDER-RESIDUAL] (P0)')
    }
    return 2
  }
  if (filled) return (agentBad.length > 0 || fwBad.length > 0) ? 1 : 0
  return (Number(report.missing_count ?? 0) > 0 || agentBad.length > 0 || fwBad.length > 0) ? 1 : 0
}

function cmdGenConfig(args: PipelineArgs, cwd: string, out: Out): number {
  const doWrite = args.write === true
  const asJson = args.json === true
  const acceptDefaults = args.acceptDefaults === true
  const outArg = args.out || null
  const [rc, report] = configGenMod.check(null, outArg, acceptDefaults, cwd)
  if (asJson) {
    report.rc = rc
    report.action = rc === configGenMod.RC_BLOCK ? 'block' : doWrite ? 'write' : rc === configGenMod.RC_DRIFT ? 'drift' : 'none'
    out.push(jsonDumps(report, 2))
  }
  if (rc === configGenMod.RC_BLOCK) {
    if (!asJson) {
      out.push('[FAIL] gen-config 阻断：')
      for (const e of asArray(report.errors)) out.push(`  - ${pyStr(e)}`)
      for (const k of asArray(report.required_missing)) out.push(`  - 必填键缺失：${pyStr(k)}`)
      if (asArray(report.required_missing).length > 0) {
        out.push('  → 修复来源：prd-pipeline-config.yaml 的 PROJECT OVERRIDE 段'
          + `（项目专有，如 product_type） 或 ${configGenMod.BASE_FILENAME}（框架基线）`)
      }
    }
    const contentLevel = asArray(report.required_missing).length > 0 && pyTruthy(Object.hasOwn(report, 'exists') ? report.exists : true)
    if (args.noStrict === true && contentLevel) {
      out.push('[WARN] --no-strict：内容级阻断降级为告警，放行')
      return 0
    }
    if (doWrite && asArray(report.errors).length === 0 && asArray(report.required_missing).length > 0) {
      const [, text, rep2] = configGenMod.generateText(null, outArg, partialIo.nowTs(), acceptDefaults, cwd)
      if (text) {
        const targetDisplay = outArg ? outArg : configGenMod.CONFIG_PATH
        const targetAbs = resolve(cwd, targetDisplay)
        mkdirSync(dirname(targetAbs), { recursive: true })
        writeFileSync(targetAbs, text, 'utf8')
        out.push(`[WRITE-BOOTSTRAP] 已落盘含空值的配置 → ${targetDisplay}`)
        out.push(`  ⚠ ${pyRepr(report.required_missing)} 仍为空：请在生成文件中填真值后重跑 --check（此时会 rc=2 阻断）`)
      }
      void rep2
    }
    return rc
  }
  if (!doWrite) {
    const ov = asArray(report.override_keys).map(pyStr)
    const drift = asArray(report.drift_keys).map(pyStr)
    if (!asJson) {
      if (rc === configGenMod.RC_OK) out.push(`[PASS] config 与来源一致（项目覆盖键 ${ov.length} 个）`)
      else {
        out.push(`[DRIFT] 检测到漂移 ${drift.length} 项（未写盘）：`)
        for (const k of drift) out.push(`  drift: ${k}`)
        out.push('  → 执行：pipeline.py gen-config --write')
      }
      for (const k of ov) out.push(`  覆盖: ${k}`)
    }
    return rc
  }
  const [rc2, text, report2] = configGenMod.generateText(null, outArg, partialIo.nowTs(), acceptDefaults, cwd)
  if (rc2 !== 0) {
    out.push(`[FAIL] gen-config 生成失败（rc=${rc2}）`)
    for (const e of asArray(report2.errors)) out.push(`  - ${pyStr(e)}`)
    return rc2
  }
  const targetDisplay = outArg ? outArg : join(configGenMod.projectRoot(cwd), configGenMod.CONFIG_PATH)
  const targetAbs = resolve(cwd, targetDisplay)
  mkdirSync(dirname(targetAbs), { recursive: true })
  writeFileSync(targetAbs, text, 'utf8')
  if (!asJson) {
    const drift = asArray(report.drift_keys).map(pyStr)
    out.push(`[OK] config 已生成：${targetDisplay}`)
    if (drift.length > 0) out.push(`  同步漂移键 ${drift.length} 项：${drift.slice(0, 12).join(', ')}${drift.length > 12 ? ' ...' : ''}`)
    const ov = asArray(report2.override_keys).map(pyStr)
    out.push(`  项目覆盖键 ${ov.length} 个${ov.length > 0 ? `：${ov.join(', ')}` : ''}`)
  }
  return 0
}

function writeWorkflowArgs(prompts: readonly JsonRecord[], promptsOutPath: string, mode: string, cwd: string, out: Out): void {
  const sidecar = promptsOutPath.replaceAll('.json', '_workflow_args.json')
  const workflowArgs = {
    _meta: {
      generated_at: nowTimestamp(),
      source: posixBasename(promptsOutPath),
      mode,
      constraint: '编排器必须从此文件读取 args 直接透传给 Workflow({args: <this content>})，禁止手动构造 prompts 数组',
    },
    model: 'sonnet',
    prompts,
  }
  const abs = resolve(cwd, sidecar)
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, jsonDumps(workflowArgs, 2), 'utf8')
  out.push(`  [OK] Workflow args sidecar -> ${sidecar}`)
}

function cmdGenWorkerPrompts(args: PipelineArgs, cwd: string, out: Out): number {
  const config = cfgMod.loadConfig(args.config || null, cwd)
  const mode = pyStr(args.mode ?? '')
  const outDir = join(pyStr(config.extracted_dir ?? ''), 'worker_prompts')
  if (mode === 'extract') {
    const batchPlanPath = args.batchPlan || join(pyStr(config.extracted_dir ?? ''), 'batch-plan.yaml')
    const outPath = args.out || join(outDir, 'worker_prompts_extract.json')
    out.push(`生成 Extract Worker prompts (${batchPlanPath})...`)
    const prompts = workerPromptMod.genExtractPrompts(config, batchPlanPath, outPath, cwd)
    out.push(`  生成 ${prompts.length} 个 prompt`)
    for (const p of prompts.slice(0, 3)) out.push(`  - batch ${pyStr(p.batch_id)}: ${posixBasename(pyStr(p.file_path))}`)
    if (prompts.length > 3) out.push(`  ... 共 ${prompts.length} 个`)
    out.push(`\n[PASS] -> ${outPath}`)
    writeWorkflowArgs(prompts, outPath, 'extract', cwd, out)
  } else if (mode === 'generate') {
    const batchPlanPath = args.batchPlan || join(pyStr(config.extracted_dir ?? ''), 'batch-plan.yaml')
    const mergedPath = args.merged || join(pyStr(config.extracted_dir ?? ''), 'prd-merged.md')
    const outPath = args.out || join(outDir, 'worker_prompts_generate.json')
    out.push('生成 Generate Worker prompts...')
    const prompts = workerPromptMod.genGeneratePrompts(config, batchPlanPath, mergedPath, outPath, cwd)
    for (const p of prompts) {
      out.push(`  - Block ${pyStr(p.block_id)}: ${asArray(p.assigned_f_domains).length} F domains + ${asArray(p.assigned_nfr_types).length} NFR types`)
    }
    out.push(`\n[PASS] -> ${outPath}`)
    writeWorkflowArgs(prompts, outPath, 'generate', cwd, out)
  } else if (mode === 'review') {
    const prdPath = args.prd || prdFullPath(config)
    const mergedPath = args.merged || join(pyStr(config.extracted_dir ?? ''), 'prd-merged.md')
    const outPath = args.out || join(outDir, 'worker_prompts_review.json')
    out.push('生成 Review Worker prompts (pre + post)...')
    const prompts = workerPromptMod.genReviewPrompts(config, prdPath, mergedPath, outPath, cwd)
    for (const p of prompts) out.push(`  - Mode ${pyStr(p.mode)}`)
    out.push(`\n[PASS] -> ${outPath}`)
  } else if (mode === 'domain-judge') {
    domainsMod.initFromAnchorIndex(pyStr(config.anchor_templates || ''), cfgMod.resolveProductType(config))
    const mergedPath = args.merged || join(pyStr(config.extracted_dir ?? ''), 'prd-merged.md')
    const partialDir = args.partialDir || ''
    const anchorIndexPath = args.anchorIndex || join(pyStr(config.extracted_dir ?? ''), 'anchor_index.json')
    const outPath = args.out || join(outDir, 'worker_prompts_domain_judge.json')
    out.push('生成 Domain-Judge Worker prompts...')
    const prompts = workerPromptMod.genDomainJudgePrompts(config, mergedPath, partialDir, anchorIndexPath, outPath, cwd)
    out.push(`  生成 ${prompts.length} 个 prompt`)
    for (const p of prompts) out.push(`  - batch ${pyStr(p.batch_id)}: ${asArray(p.entry_ids).length} entries → ${posixBasename(pyStr(p.output_path))}`)
    out.push(`\n[PASS] -> ${outPath}`)
    writeWorkflowArgs(prompts, outPath, 'domain-judge', cwd, out)
  } else if (mode === 'supplement') {
    const planPath = args.plan || join(pyStr(config.extracted_dir ?? ''), 'supplement_plan.json')
    if (!existsSync(resolve(cwd, planPath)) || !statSync(resolve(cwd, planPath)).isFile()) {
      out.push(`[FAIL][F-14] supplement_plan.json 不存在: ${planPath}（先跑 supplement-plan）`)
      return 2
    }
    const outPath = args.out || join(outDir, 'worker_prompts_supplement.json')
    out.push(`生成 Supplement Worker prompts (${planPath})...`)
    const prompts = workerPromptMod.genSupplementPrompts(config, planPath, outPath, 5, cwd)
    out.push(`  生成 ${prompts.length} 个 prompt`)
    for (const p of prompts) out.push(`  - ${pyStr(p.batch_id)}: ${asArray(p.anchors).length} 锚点 → ${posixBasename(pyStr(p.output_path))}`)
    out.push(`\n[PASS] -> ${outPath}`)
    writeWorkflowArgs(prompts, outPath, 'supplement', cwd, out)
  } else {
    out.push(`[FAIL] unknown mode: ${mode}`)
    return 1
  }
  return 0
}

function genA6YamlSection(
  mergedEntries: readonly JsonRecord[],
  fcMapping: Record<string, string> | null = null,
  domainToFc: Record<string, string> | null = null,
): string {
  const typeOrder: Record<string, number> = { F: 0, P: 1, H: 2, M: 3, T: 4, R: 5 }
  const typeNames: Record<string, string> = { F: '功能需求', P: '性能需求', H: '硬件需求', M: '结构需求', T: '试验要求', R: '法规要求' }
  const mapping = fcMapping ?? {}
  const a6Entries: JsonRecord[] = []
  const stats: Record<string, number> = { F: 0, P: 0, H: 0, M: 0, T: 0, R: 0, UNANCHORED: 0 }
  for (const entry of mergedEntries) {
    const fp = entryAnchor(entry)
    if (safeAnchor(fp)) {
      stats.UNANCHORED = (stats.UNANCHORED ?? 0) + 1
      continue
    }
    let reqId = pyStr(entry.req_id ?? '')
    if (domainToFc && Object.keys(domainToFc).length > 0) {
      const mm = /^MERGED-([FPHMTR])-(\w+)-(\d{3})/.exec(reqId)
      if (mm !== null) {
        const tc = mm[1] ?? ''
        const domain = mm[2] ?? ''
        const seq = Number.parseInt(mm[3] ?? '0', 10)
        if (domain === 'UNANCHORED' || domain === 'UNMATCHED') reqId = mm[0]
        else {
          const fc = domainToFc[`${tc}:${domain}`]
          reqId = fc !== undefined ? `REQ-${tc}-${fc}${String(seq).padStart(4, '0')}` : mm[0]
        }
      }
    } else if (Object.keys(mapping).length > 0) {
      const m = /^(REQ-[FPHMTR]-)(\d{2})(\d{4})/.exec(reqId)
      if (m !== null) {
        const oldFc = m[2] ?? ''
        const newFc = mapping[oldFc] ?? oldFc
        reqId = `${m[1] ?? ''}${newFc}${m[3] ?? ''}`
      }
    }
    const typeCode = pyStr(entry._type_code ?? '?')
    const domain = pyStr(entry._domain ?? 'UNKNOWN')
    const params: JsonRecord = {}
    for (const [k, v] of Object.entries(asRecord(entry.params))) {
      const val = isRecord(v) ? (v.value !== undefined ? v.value : v) : v
      if (val !== null && val !== undefined && val !== '' && !(isRecord(val) && Object.keys(val).length === 0)) params[k] = val
    }
    a6Entries.push({ req_id: reqId, anchor_id: fp, type_code: typeCode, domain, params })
    if (typeCode in stats) stats[typeCode] = (stats[typeCode] ?? 0) + 1
  }
  a6Entries.sort((a, b) => (typeOrder[pyStr(a.type_code)] ?? 99) - (typeOrder[pyStr(b.type_code)] ?? 99)
    || compareStrings(pyStr(a.anchor_id), pyStr(b.anchor_id)))
  const lines: string[] = []
  lines.push('## A.6 知识库参数（锚点映射）')
  lines.push('')
  const totalAnchored = ['F', 'P', 'H', 'M', 'T', 'R'].reduce((acc, t) => acc + (stats[t] ?? 0), 0)
  const uniqueFps = new Set(a6Entries.map(e => pyStr(e.anchor_id))).size
  lines.push('> **生成说明**：本附录从 prd-merged.md 全量遍历 §3~§8 全部条目，'
    + '按 anchor_id 分组展示知识库参数。覆盖 F/P/H/M/T/R 六种 type_code。'
    + `共 ${totalAnchored} 条已锚定需求条目，${stats.UNANCHORED ?? 0} 条 UNANCHORED 条目待归类后补充分类。`)
  lines.push('')
  lines.push('```yaml')
  lines.push('a6_index:')
  let currentType: string | null = null
  for (const entry of a6Entries) {
    const tc = pyStr(entry.type_code)
    if (tc !== currentType) {
      currentType = tc
      lines.push(`  # === ${tc}-type: ${typeNames[tc] ?? tc} ===`)
    }
    lines.push(`  - req_id: "${pyStr(entry.req_id)}"`)
    lines.push(`    anchor_id: "${pyStr(entry.anchor_id)}"`)
    lines.push(`    type_code: "${pyStr(entry.type_code)}"`)
    lines.push(`    domain: "${pyStr(entry.domain)}"`)
    if (isRecord(entry.params) && Object.keys(entry.params).length > 0) {
      lines.push(`    params: ${jsonDumps(entry.params, 0).replace(/^\{/, '{ ').replace(/\}$/, ' }').replaceAll('","', '", "').replaceAll('":', '": ')}`)
    } else lines.push('    params: {}')
  }
  lines.push('```')
  lines.push('')
  lines.push(`> 共 ${totalAnchored + (stats.UNANCHORED ?? 0)} 条需求，${uniqueFps} 个唯一锚点，`
    + `覆盖六种 type_code (F:${stats.F}/P:${stats.P}/H:${stats.H}/M:${stats.M}/T:${stats.T}/R:${stats.R})。`
    + `${stats.UNANCHORED ?? 0} 条 UNANCHORED 条目待归类后补充分类。`)
  return lines.join('\n')
}

function replaceA6Section(fullPrd: string, newA6: string): string {
  const lines = fullPrd.split('\n')
  let start: number | null = null
  let end: number | null = null
  let inCodeBlock = false
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    if (line.startsWith('```')) inCodeBlock = !inCodeBlock
    if (!inCodeBlock && start === null && line.startsWith('## A.6')) start = i
    if (start !== null && !inCodeBlock && i > start && (line.startsWith('## ') || line.startsWith('# '))) {
      end = i
      break
    }
  }
  if (start === null) return fullPrd
  if (end === null) end = lines.length
  return [...lines.slice(0, start), ...newA6.split('\n'), ...lines.slice(end)].join('\n')
}

function buildFcMapping(config: JsonRecord, mergedEntries: readonly JsonRecord[] | null, cwd: string): [Record<string, string>, string[]] {
  const domainFilter = asRecord(config.domain_filter)
  let included = asArray(domainFilter.include).map(pyStr)
  if (included.length === 0 && mergedEntries !== null) {
    const seenF: string[] = []
    for (const e of mergedEntries) {
      const aid = pyStr(e.anchor_id || e.fingerprint || '')
      if (!aid || aid === 'UNANCHORED' || aid === 'UNMATCHED') continue
      const tc = pyStr(e._type_code ?? '')
      const dm = pyStr(e._domain ?? '')
      if (tc === 'F' && dm && !seenF.includes(dm)) seenF.push(dm)
    }
    included = domainsMod.sortFDomains(seenF)
  }
  if (included.length === 0) return [{}, []]
  const aidxPath = resolve(cwd, join(pyStr(config.extracted_dir ?? ''), 'anchor_index.json'))
  const domainOldFc: Record<string, string> = {}
  if (existsSync(aidxPath)) {
    try {
      const idxData = asRecord(JSON.parse(readUtf8(aidxPath)))
      for (const domRaw of asArray(idxData.domains)) {
        const dom = asRecord(domRaw)
        if (dom.type_code !== 'F') continue
        const dc = pyStr(dom.domain_code ?? '')
        if (dc) domainOldFc[dc] = dc.padStart(2, '0')
      }
    } catch (_error) {
      // Missing index leaves the original fc map empty.
      void _error
    }
  }
  const domainsWithEntries = new Set<string>()
  if (mergedEntries !== null) {
    for (const entry of mergedEntries) {
      const aid = pyStr(entry.anchor_id || entry.fingerprint || '')
      if (!aid || aid === 'UNANCHORED' || aid === 'UNMATCHED') continue
      const dom = pyStr(entry._domain ?? '')
      if (dom) domainsWithEntries.add(dom)
    }
  }
  const mapping: Record<string, string> = {}
  const activeIncluded: string[] = []
  let fcIdx = 1
  for (const domain of included) {
    if (mergedEntries !== null && !domainsWithEntries.has(domain)) continue
    const newFc = String(fcIdx).padStart(2, '0')
    fcIdx += 1
    const oldFc = domainOldFc[domain]
    activeIncluded.push(domain)
    if (oldFc && oldFc !== newFc) mapping[oldFc] = newFc
  }
  return [mapping, activeIncluded]
}

function assignFinalReqIds(
  fullPrd: string,
  domainToFc: Record<string, string>,
  fcMapping: Record<string, string> | null,
  out: Out,
): string {
  let result = fullPrd.replace(/MERGED-([FPHMTR])-(\w+)-(\d{3})/g, (match, tc: string, domain: string, seqStr: string) => {
    if (domain === 'UNANCHORED') return `MERGED-${tc}-UNANCHORED-${seqStr}`
    const fc = domainToFc[`${tc}:${domain}`]
    if (fc === undefined) {
      out.push(`  [WARN] [N32/U-03] domain_to_fc 未注册 (type=${tc}, domain=${domain}, seq=${seqStr})`
        + ' → 保持 MERGED 占位（不分配正文编号），请检查锚点索引/merged 域或经 domain-judge 归类')
      return match
    }
    const seq = Number.parseInt(seqStr, 10)
    return `REQ-${tc}-${fc}${String(seq).padStart(4, '0')}`
  })
  if (fcMapping && Object.keys(fcMapping).length > 0) {
    const sortedMapping = Object.entries(fcMapping).sort((a, b) => b[0].length - a[0].length)
    const lines = result.split('\n')
    let inSection31 = false
    const outLines: string[] = []
    for (let line of lines) {
      if (line.includes('## 3.1')) {
        inSection31 = true
        outLines.push(line)
        continue
      }
      if (inSection31 && (line.startsWith('## ') || line.startsWith('# '))) {
        inSection31 = false
        outLines.push(line)
        continue
      }
      if (inSection31) {
        for (const [oldFc, newFc] of sortedMapping) {
          if (oldFc === newFc) continue
          line = line.replace(new RegExp(`\\bF-${oldFc}\\b`, 'g'), `F-${newFc}`)
        }
      }
      outLines.push(line)
    }
    result = outLines.join('\n')
  }
  return result
}

function sortSec32Blocks(fullPrd: string, domainToFc: Record<string, string>, out: Out): string {
  const segments = fullPrd.split(/(?<=^)(?=#{1,3} )/m)
  const sec32Indices: number[] = []
  segments.forEach((s, i) => {
    if (/^### 3\.2\.(?:\d+|X) /.test(s)) sec32Indices.push(i)
  })
  if (sec32Indices.length >= 2) {
    const blocks = sec32Indices.map((i) => {
      const seg = segments[i] ?? ''
      const hm = /^### 3\.2\.(\d+|X) (.*)/.exec(seg)
      let dom = ''
      const fcm = /REQ-F-(\d{2})\d{4}/.exec(seg)
      if (fcm !== null) {
        for (const [key, v] of Object.entries(domainToFc)) {
          if (key.startsWith('F:') && v === fcm[1]) {
            dom = key.slice(2)
            break
          }
        }
      }
      return { num: hm?.[1] ?? '', title: (hm?.[2] ?? '').trim(), content: seg, dom, _orig: i }
    })
    const ordered = domainsMod.sortFDomains(blocks.map(b => b.dom).filter(Boolean))
    const rank = new Map(ordered.map((d, i) => [d, i]))
    blocks.sort((a, b) => (rank.get(a.dom) ?? 10 ** 9) - (rank.get(b.dom) ?? 10 ** 9) || a._orig - b._orig)
    blocks.forEach((b, idx) => {
      const slot = sec32Indices[idx]
      if (slot !== undefined) segments[slot] = b.content.replace(/^### 3\.2\.(?:\d+|X) /, `### 3.2.${idx + 1} `)
    })
    fullPrd = segments.join('')
    out.push(`  [N22] §3.2 章节按规范域序排序: ${blocks.length} 章节（fc 升序：`
      + blocks.map(b => b.dom || b.title.slice(0, 8)).join(',') + '）')
  }
  return fullPrd
}

function checkBlockReadiness(
  blocks: Record<string, string>,
  cwd: string,
  stableSec = 3,
  now: number | null = null,
): [boolean, string[]] {
  const nowMs = now !== null ? now * 1000 : Date.now()
  const messages: string[] = []
  for (const [bid, p] of Object.entries(blocks)) {
    let sz: number
    let age: number
    try {
      const st = statSync(resolve(cwd, p))
      sz = st.size
      age = (nowMs - st.mtimeMs) / 1000
    } catch (error) {
      messages.push(`[FAIL][R-02] Block ${bid} 状态读取失败：${errorMessage(error)}`)
      return [false, messages]
    }
    if (sz === 0) {
      messages.push(`[FAIL][R-02] Block ${bid} 空文件（generate worker 未写出内容）：${p}`)
      return [false, messages]
    }
    if (age < stableSec) {
      messages.push(`[WARN][R-02] Block ${bid} mtime 距今 ${age.toFixed(1)}s < ${stableSec}s，`
        + '可能仍在写入（编排器应以 mtime 稳定 + _done 标记为完成权威信号）')
    }
  }
  return [true, messages]
}

function oiCategory(row: string): string {
  const p = row.split('|').map(x => x.trim())
  const src = (p[3] ?? '').toLowerCase()
  const desc = p[2] ?? ''
  const blob = `${desc} ${src}`.toLowerCase()
  if (['范围排除', '范围外', '项目范围外', 'scope-excluded', 'scope excluded', 'sco-excluded'].some(k => blob.includes(k))) {
    return '范围排除（scope-excluded）'
  }
  if (blob.includes('unanchored') || blob.includes('new-leaf') || src === 'extract') return '新锚点候选（UNANCHORED）'
  if (desc.includes('跨类') || src === 'f4' || blob.includes('cross-type')) return '跨类（同标题跨 type 重复）'
  if (desc.includes('跨源') || src === 'f3' || blob.includes('cross-source') || blob.includes('value-conflict')) return '源冲突（跨源取值差异）'
  return '其他（F1 漂移/待合并）'
}

function f3PairClass(mainVal: string, altVal: string): string {
  const strip = (s: string): string => pyStr(s || '').replace(/\(来自[^)]*\)/g, '').trim()
  const main = strip(mainVal)
  const alt = strip(altVal)
  const fam: Record<string, string> = {
    v: 'V', mv: 'V', kv: 'V', a: 'A', ma: 'A', ua: 'A',
    s: 'T', ms: 'T', us: 'T', min: 'T', h: 'T',
    '%': 'P', '℃': 'C', c: 'C', hz: 'F', khz: 'F', mhz: 'F',
    w: 'W', kw: 'W', m: 'L', mm: 'L', cm: 'L', km: 'L',
  }
  const sets = (s: string): Array<[string, string]> => {
    const out: Array<[string, string]> = []
    for (const m of pyStr(s).matchAll(/(-?\d+(?:\.\d+)?)\s*([a-zA-ZΩ%℃]{1,4})/g)) {
      const u = (m[2] ?? '').toLowerCase()
      out.push([m[1] ?? '', fam[u] ?? u])
    }
    return out
  }
  if (mergerMod._is_empty_param_value(alt)) return 'EMPTY'
  const sm = sets(main)
  const sa = sets(alt)
  if (sm.length > 0 && sa.length > 0) {
    const key = (arr: Array<[string, string]>): string => JSON.stringify([...arr].sort((a, b) => compareStrings(`${a[0]}:${a[1]}`, `${b[0]}:${b[1]}`)))
    if (key(sm) === key(sa)) return 'SAME_VALUE'
    const fm = new Set(sm.map(x => x[1]))
    const fa = new Set(sa.map(x => x[1]))
    if ([...fm].some(x => fa.has(x))) return 'CONFLICT'
    return 'HETERO'
  }
  if (sm.length > 0 || sa.length > 0) return 'HETERO'
  return 'TEXT'
}

function ensureA5Skeleton(fullPrd: string, config: JsonRecord, out: Out): string {
  const a5s = fullPrd.indexOf('## A.5')
  if (a5s < 0) return fullPrd
  let a5e = fullPrd.indexOf('### GQ-14', a5s)
  if (a5e < 0) a5e = fullPrd.indexOf('## A.6', a5s)
  if (a5e < 0) a5e = fullPrd.length
  const seg = fullPrd.slice(a5s, a5e)
  if (seg.includes('| 完整性 |') || seg.includes('| 完整性|')) return fullPrd
  const gates = asRecord(config.quality_gates)
  const wRaw = Object.hasOwn(gates, 'gq5_weights') ? gates.gq5_weights : { CMP: 0.20, VER: 0.20, CON: 0.20, TRC: 0.20, CLR: 0.15, PRI: 0.05 }
  const w = isRecord(wRaw) ? wRaw : {}
  const rows: Array<[string, string]> = [
    ['完整性', 'CMP'], ['可验证性', 'VER'], ['一致性', 'CON'],
    ['追溯性', 'TRC'], ['明确性', 'CLR'], ['优先级', 'PRI'],
  ]
  const lbl: Record<string, string> = {
    CMP: '覆盖度/占位符/锚点等', VER: '模糊词/性能量化等', CON: '逻辑矛盾/优先级等',
    TRC: '无源项/Must来源等', CLR: '术语/缩写等', PRI: '优先级分布合理性等',
  }
  const lines = [
    '## A.5 六维自评', '',
    '> **生成说明**：GQ-5 评分体系，加权平均 ≥75 分方可通过。得分由 Verifier 阶段 N23 回填。', '',
    '| 维度 | ID | 权重 | 得分(0-100) | 说明 |',
    '|:---|:---:|:---:|:---:|:---|',
  ]
  for (const [zh, cid] of rows) {
    lines.push(`| ${zh} | ${cid} | ${Number(w[cid] ?? 0).toFixed(2)} | <!-- AI_FILL --> | <!-- AI_FILL: ${lbl[cid] ?? ''} --> |`)
  }
  lines.push('| **加权总分** | | **1.00** | **<!-- AI_FILL -->** | **≥75 PASS / <75 FAIL** |')
  lines.push('')
  out.push('  [P0-4] A.5 骨架表已注入（7 行，AI_FILL 待 verify N23 回填）')
  return fullPrd.slice(0, a5s) + lines.join('\n') + fullPrd.slice(a5e)
}

function p6ReviewFreshness(reviewFiles: readonly string[], prdPath: string, cwd: string): [boolean, string] {
  if (reviewFiles.length === 0 || !prdPath || !existsSync(resolve(cwd, prdPath))) return [true, '']
  const rvMt = Math.max(...reviewFiles.map(f => statSync(resolve(cwd, f)).mtimeMs))
  const prdMt = statSync(resolve(cwd, prdPath)).mtimeMs
  if (rvMt < prdMt) {
    const fmt = (ts: number): string => {
      const d = new Date(ts)
      const pad = (n: number): string => String(n).padStart(2, '0')
      return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
    }
    return [false, `时效失败：review ${fmt(rvMt)} 落后于 PRD ${fmt(prdMt)}`
      + '（重拼后未重跑 review，结论已失效——请重跑 post-review）']
  }
  return [true, '']
}

function enrichA2OiRows(
  fullPrd: string,
  mergedEntries: readonly JsonRecord[] | null,
  config: JsonRecord,
  out: Out,
): string {
  const owner = pyTruthy(config.oi_owner_default) ? pyStr(config.oi_owner_default) : '—'
  const date = pyTruthy(config.oi_date_default) ? pyStr(config.oi_date_default) : '—'
  const idxFp = new Map<string, JsonRecord[]>()
  const idxUnanch = new Map<string, JsonRecord>()
  for (const e of mergedEntries ?? []) {
    if (!isRecord(e)) continue
    const fp = entryAnchor(e)
    if (fp && !safeAnchor(fp)) {
      const list = idxFp.get(fp) ?? []
      list.push(e)
      idxFp.set(fp, list)
    } else if (safeAnchor(fp)) {
      idxUnanch.set(pyStr(e.req_id ?? ''), e)
    }
  }
  const valPair = (e: JsonRecord): string => {
    for (const [k, pv] of Object.entries(asRecord(e.params))) {
      if (!(isRecord(pv) && asArray(pv._value_alternatives).length > 0)) continue
      const main = `${pyStr(pv.value ?? '')}${pyStr(pv.unit ?? '')}`.slice(0, 80)
      const alts: string[] = []
      for (const a of asArray(pv._value_alternatives).slice(0, 2)) {
        if (isRecord(a)) alts.push(`${`${pyStr(a.value ?? '')}${pyStr(a.unit ?? '')}`.slice(0, 60)}(来自${pyStr(a._from ?? '?')})`)
      }
      if (alts.length > 0) return `｜冲突值对: ${k} 主值[${main}] vs 备选[${alts.join(' / ')}]`
    }
    return ''
  }
  const outLines: string[] = []
  let enriched = 0
  let droppedNoise = 0
  for (const line of fullPrd.split('\n')) {
    if (!line.startsWith('| OI-') || !line.slice(5).includes('|')) {
      outLines.push(line)
      continue
    }
    const cols = line.split('|').map(c => c.trim())
    if (cols.length < 8) {
      outLines.push(line)
      continue
    }
    const desc = cols[2] ?? ''
    let add = ''
    let drop = false
    const mFp = /(F:[A-Z0-9_\-]+)/.exec(desc)
    if (desc.includes('CROSS-SOURCE') && mFp !== null && !desc.includes('冲突值对')) {
      const hits = idxFp.get(mFp[1] ?? '') ?? []
      if (hits.length > 0) {
        const h = hits[0] ?? {}
        add = valPair(h)
        add += `｜关联 ${pyStr(h.req_id ?? '?')}`
      }
    } else if (desc.includes('[UNANCHORED]') && !desc.includes('完整描述')) {
      const mRid = /(MERGED-F-UNANCHORED-\d+)/.exec(desc)
      const e = mRid !== null ? idxUnanch.get(mRid[1] ?? '') : undefined
      if (e !== undefined) {
        const d = pyStr(e.description ?? '').slice(0, 300).replaceAll('|', '/')
        const src = pyStr(e._source_file || '')
        const sf = src ? posixBasename(src).slice(0, 40) : ''
        const dom = pyStr(e._anchor_suggested_domain || '').trim()
        add = `｜完整描述: ${d}`
        if (dom) add += `｜建议归属: ${dom}`
        if (sf) add += `｜来源: ${sf}`
      }
    } else if (desc.includes('[FP-DUP]') && !desc.includes('同指纹条目') && mFp !== null) {
      const hits = idxFp.get(mFp[1] ?? '') ?? []
      if (hits.length >= 2) {
        const parts: string[] = []
        for (const h of hits.slice(0, 3)) {
          let df = h.derived_from
          if (isRecord(df)) df = [df]
          const dfList = Array.isArray(df) ? df : []
          const first = dfList.length > 0 ? asRecord(dfList[0]) : {}
          const f = dfList.length > 0 ? posixBasename(pyStr(first.file ?? '')).slice(0, 24) : '?'
          parts.push(`${pyStr(h.req_id ?? '?')}「${pyStr(h.title || '').slice(0, 20)}」(${f})`)
        }
        add = `｜同指纹条目: ${parts.join('；')}`
      }
    }
    if (add) {
      cols[2] = desc + add
      enriched += 1
    }
    if ((cols[2] ?? '').includes('CROSS-SOURCE')) {
      const clsDone = /【(CONFLICT|HETERO|TEXT)[^】]*】/.exec(cols[2] ?? '')
      const altM = /vs 备选\[([^\]]*)\]/.exec(cols[2] ?? '')
      if (clsDone === null && altM !== null) {
        const mainM = /主值\[([^\]]*)\]/.exec(cols[2] ?? '')
        const mainV = mainM !== null ? (mainM[1] ?? '') : (cols[2] ?? '')
        const cls = f3PairClass(mainV, altM[1] ?? '')
        const labels: Record<string, string> = {
          CONFLICT: '【CONFLICT-真冲突：同量纲不同值，请按权威等级裁决取信】',
          HETERO: '【HETERO-异构值：语义层不同，建议拆参数槽（slot params）而非裁决】',
          TEXT: '【TEXT-需语义判：同一机制两种表述可并，不同机制需拆槽】',
        }
        if (cls === 'EMPTY' || cls === 'SAME_VALUE') {
          drop = true
          droppedNoise += 1
        } else if (labels[cls]) cols[2] = `${labels[cls] ?? ''}${cols[2] ?? ''}`
      }
    }
    if (drop) continue
    if (cols[6] === '—' && owner !== '—') cols[6] = owner
    if (cols[7] === '—' && date !== '—') cols[7] = date
    outLines.push(`| ${cols.slice(1, 8).join(' | ')} |`)
  }
  if (enriched > 0 || droppedNoise > 0) {
    out.push(`  [A2-增强] OI 行富化: ${enriched} 行附证据；F3-Fix3 分类标签已打，剔除误报行（空值/同值）: ${droppedNoise}`)
  }
  return outLines.join('\n')
}

function regroupA2Ois(fullPrd: string, out: Out): string {
  const a2s = fullPrd.indexOf('## A.2')
  if (a2s < 0) return fullPrd
  let a2e = fullPrd.indexOf('## A.3', a2s)
  if (a2e < 0) a2e = fullPrd.length
  const a2Lines = fullPrd.slice(a2s, a2e).split('\n')
  const oi = a2Lines.filter((ln) => {
    const s = ln.trim()
    if (!s.startsWith('| OI-')) return false
    const c6 = s.slice(5, 6)
    return /\d/.test(c6) || s.slice(5, 9) === 'GAP-'
  })
  if (oi.length === 0) return fullPrd
  const hdr = a2Lines.find(ln => ln.trim().startsWith('|') && (ln.includes('OI-ID') || ln.includes('问题编号')))
    ?? '| OI-ID | 描述 | 来源 | 严重度 | 状态 | 责任人 | 期望解决日期 |'
  const sep = a2Lines.find(ln => /^\|[\s:\-|]+\|$/.test(ln.trim())) ?? '|---|---|---|---|---|---|---|'
  const cats = new Map<string, string[]>()
  for (const r of oi) {
    const c = oiCategory(r)
    const list = cats.get(c) ?? []
    list.push(r)
    cats.set(c, list)
  }
  const sortKey = (row: string): [number, string, number, string] => {
    const mFp = /(F:[A-Z0-9_\-]+)/.exec(row)
    const fp = mFp !== null ? (mFp[1] ?? '') : ''
    const mU = /UNANCHORED-(\d+)/.exec(row)
    const useq = mU !== null ? Number.parseInt(mU[1] ?? '0', 10) : (fp ? 0 : 10 ** 9)
    const mO = /\|\s*(OI-(?:GAP-)?\d+)/.exec(row)
    const oid = mO !== null ? (mO[1] ?? '') : ''
    return [fp ? 0 : 1, fp || oid, useq, oid]
  }
  const order = ['源冲突（跨源取值差异）', '跨类（同标题跨 type 重复）', '新锚点候选（UNANCHORED）', '范围排除（scope-excluded）', '其他（F1 漂移/待合并）']
  const res = [a2Lines[0] ?? '', '',
    '> 按 5 类分组（R10-1 + scope-excluded）：源冲突 / 跨类 / 新锚点候选 / 范围排除 / 其他。空组省略。组内按锚点聚簇 / UNANCHORED 序号排序（确定性）。', '']
  let n = 0
  for (const c of order) {
    const rows = cats.get(c)
    if (!rows || rows.length === 0) continue
    n += 1
    const sortedRows = [...rows].sort((a, b) => {
      const ka = sortKey(a)
      const kb = sortKey(b)
      return ka[0] - kb[0] || compareStrings(ka[1], kb[1]) || ka[2] - kb[2] || compareStrings(ka[3], kb[3])
    })
    res.push(`### A.2.${n} ${c}（${sortedRows.length} 条）`, '', hdr, sep, ...sortedRows, '')
  }
  const counts: Record<string, number> = {}
  for (const [k, v] of cats) counts[k] = v.length
  out.push(`  [splice] A.2 OI 4 类分组+组内排序: ${pyRepr(counts)}`)
  return fullPrd.slice(0, a2s) + res.join('\n') + fullPrd.slice(a2e)
}

function postprocessSplice(fullPrd: string, config: JsonRecord, cwd: string, out: Out): string {
  let auditTs = ''
  try {
    const auditMd = partialIo.loadPrdMerged(resolve(cwd, join(pyStr(config.extracted_dir ?? ''), 'prd-merged.md')))
    auditTs = pyStr(asRecord(auditMd._meta).generated_at ?? '').trim()
  } catch (_error) {
    auditTs = ''
  }
  const headings = new Map<string, string>()
  for (const m of fullPrd.matchAll(/^### 3\.2\.(\d+) (.*)$/gm)) headings.set(m[1] ?? '', (m[2] ?? '').trim())
  if (headings.size > 0) {
    const lines = fullPrd.split('\n')
    let in31 = false
    let fixed = 0
    lines.forEach((line, i) => {
      if (line.includes('## 3.1')) {
        in31 = true
        return
      }
      if (in31 && (line.startsWith('## ') || line.startsWith('# '))) in31 = false
      if (!in31) return
      const fm = /^\|\s*F-\d{2}\s*\|\s*([^|]+)\|.*\|\s*见§3\.2\.\d+\s*\|$/.exec(line)
      if (fm !== null) {
        const name = (fm[1] ?? '').trim()
        let matched: string | null = null
        for (const [sn, st] of headings) {
          if (name && (st.startsWith(name) || st.includes(name))) {
            matched = sn
            break
          }
        }
        if (matched !== null) {
          const newLine = line.replace(/见§3\.2\.\d+/g, `见§3.2.${matched}`)
          if (newLine !== line) {
            lines[i] = newLine
            fixed += 1
          }
        }
      }
    })
    if (fixed > 0) {
      fullPrd = lines.join('\n')
      out.push(`  [N22] §3.1 功能清单引用重写: ${fixed} 处（按域名匹配实际章节号）`)
    }
  }
  let n23Fixed = 0
  try {
    const va = verifierMod.auditValueAnchorsStats(config, fullPrd, cwd)
    const a3Total = Number(va.total ?? 0)
    const a3Concl = a3Total === 0
      ? 'WARNING（无可审计项：A.6 无 slot 必填参数 / A.6 解析失败）'
      : (Number(va.fail ?? 0) === 0 ? 'PASS' : `WARNING（${pyStr(va.fail)} 项必填参数未填充）`)
    const a3Labels: Record<string, string> = {
      总锚点数: 'total', 'fidelity_check=pass': 'pass', 'fidelity_check=fail': 'fail',
      'ARCH-SHIFT（已记录ADL）': 'arch_logged', 'ARCH-SHIFT（未记录ADL）': 'arch_unlogged',
      审计日期: 'date', 结论: 'conclusion',
    }
    const a3Vals: Record<string, unknown[]> = {
      total: [a3Total], pass: [va.pass], fail: [va.fail],
      arch_logged: [0], arch_unlogged: [0],
      date: [auditTs], conclusion: [a3Concl],
    }
    const [a3New, a3Repl] = partialIo.fillTableCells(fullPrd, '### 审计汇总', a3Labels, 1, [2], a3Vals)
    if (a3Repl > 0) {
      fullPrd = a3New
      n23Fixed += a3Repl
    }
    if (a3Total === 0) {
      const a3Body = fullPrd.replace(/^\|\s*<!-- AI_FILL: 从value_anchors生成 -->.*\|$/gm, '| — | 无 value_anchors 声明（数据驱动，GQ-8 审计为空） | — | — | — | — | — |')
      if (a3Body !== fullPrd) {
        fullPrd = a3Body
        n23Fixed += 1
      }
    }
  } catch (error) {
    out.push(`  [WARN][N23] A.3 审计汇总回填失败: ${errorMessage(error)}`)
  }
  const beforeN23 = fullPrd
  fullPrd = fullPrd.replaceAll('[CUSTOMER-PENDING]', '[CUSTOMER-REVIEW]').replaceAll('[MODEL-PENDING]', '[MODEL-REVIEW]')
  if (fullPrd !== beforeN23) n23Fixed += 1
  if (n23Fixed > 0) out.push(`  [N23] splice 占位符确定性填充: ${n23Fixed} 处（A.3 GQ-8 审计汇总 / OI PENDING→REVIEW）`)
  let n24Done = 0
  try {
    const bodyAll = [...(fullPrd.split('## A.1')[0] ?? '').matchAll(/^\|\s*(REQ-[FPHMTR]-\d+)\s*\|/gm)].map(m => m[1] ?? '')
    const bodyCnt: Record<string, number> = { F: 0, P: 0, H: 0, M: 0, T: 0, R: 0 }
    for (const t of ['F', 'P', 'H', 'M', 'T', 'R']) {
      bodyCnt[t] = new Set(bodyAll.filter(r => r.split('-')[1] === t)).size
    }
    const merged = partialIo.loadPrdMerged(resolve(cwd, join(pyStr(config.extracted_dir ?? ''), 'prd-merged.md')))
    const a6Cnt: Record<string, number> = { F: 0, P: 0, H: 0, M: 0, T: 0, R: 0 }
    let unanchoredN = 0
    for (const eRaw of asArray(merged.entries)) {
      const e = asRecord(eRaw)
      const fp = entryAnchor(e)
      if (safeAnchor(fp)) {
        unanchoredN += 1
        continue
      }
      const tc = pyStr(e._type_code ?? '')
      if (tc in a6Cnt) a6Cnt[tc] = (a6Cnt[tc] ?? 0) + 1
    }
    const typeRowLabel: Record<string, string> = {
      '功能需求数(F)': 'F', '性能指标数(P)': 'P', '硬件规格数(H)': 'H',
      '结构特性(M)': 'M', '试验验证项(T)': 'T', '法规认证项(R)': 'R',
    }
    const a1Lines = fullPrd.split('\n')
    a1Lines.forEach((line, i) => {
      if (!line.startsWith('|')) return
      const parts = line.split('|')
      if (parts.length < 3) return
      const label = (parts[1] ?? '').trim().replace(/^\*+|\*+$/g, '')
      if (Object.hasOwn(typeRowLabel, label)) {
        const t = typeRowLabel[label] ?? ''
        const b = bodyCnt[t] ?? 0
        const a = a6Cnt[t] ?? 0
        const cell = a > b ? `${b}（正文）/ ${a}（A.6 含 ${a - b} 条 supplement）` : String(b)
        const bold = (parts[1] ?? '').includes('**')
        parts[2] = bold ? ` **${cell}** ` : ` ${cell} `
        a1Lines[i] = parts.join('|')
        n24Done += 1
      } else if (label === '总计') {
        const sumB = Object.values(bodyCnt).reduce((x, y) => x + y, 0)
        const sumA = Object.values(a6Cnt).reduce((x, y) => x + y, 0)
        parts[2] = ` **${sumB}（正文）/ ${sumA}（A.6）** `
        a1Lines[i] = parts.join('|')
        n24Done += 1
      }
    })
    if (n24Done > 0) {
      fullPrd = a1Lines.join('\n')
      out.push(`  [N24] A.1 双层统计口径回填: ${n24Done} 行（正文 vs A.6；另 ${unanchoredN} 条 UNANCHORED 见 A.2）`)
    }
  } catch (error) {
    out.push(`  [WARN][N24] A.1 统计回填失败: ${errorMessage(error)}`)
  }
  const brokenOi = [...fullPrd.matchAll(/^\|\s*OI-[\w-]+\s*\|$/gm)].length
  if (brokenOi > 0) {
    fullPrd = fullPrd.replace(/^\|\s*OI-[\w-]+\s*\|$/gm, '')
    out.push(`  [N22] 清除破损 OI 行: ${brokenOi} 条（仅编号无内容）`)
  }
  const beforeHdr = fullPrd
  fullPrd = fullPrd.replace(/<!-- PRD Block [A-N]:[^\n]*\n(?:<!--[^\n]*\n)*/g, '').replace(/^\n+/, '')
  if (fullPrd !== beforeHdr) out.push('  [N22] 清理 partial 头部注释块')
  let g4Syn = 0
  try {
    void fullPrd
    const bodyPart = fullPrd.split('## A.1')[0] ?? ''
    const bodyAll = [...bodyPart.matchAll(/^\|\s*(REQ-[FPHMTR]-\d+)\s*\|/gm)].map(m => m[1] ?? '')
    const bodyCnt: Record<string, number> = { F: 0, P: 0, H: 0, M: 0, T: 0, R: 0 }
    for (const t of ['F', 'P', 'H', 'M', 'T', 'R']) bodyCnt[t] = new Set(bodyAll.filter(r => r.split('-')[1] === t)).size
    const merged = partialIo.loadPrdMerged(resolve(cwd, join(pyStr(config.extracted_dir ?? ''), 'prd-merged.md')))
    const a6Cnt: Record<string, number> = { F: 0, P: 0, H: 0, M: 0, T: 0, R: 0 }
    let unanchoredN = 0
    for (const eRaw of asArray(merged.entries)) {
      const e = asRecord(eRaw)
      const fp = entryAnchor(e)
      if (safeAnchor(fp)) {
        unanchoredN += 1
        continue
      }
      const tc = pyStr(e._type_code ?? '')
      if (tc in a6Cnt) a6Cnt[tc] = (a6Cnt[tc] ?? 0) + 1
    }
    const a1Rows = [
      '| 需求类别 | 正文渲染数 | A.6合计 | 说明 |',
      '|---|---|---|---|',
      `| 功能需求(F) | ${bodyCnt.F ?? 0} | ${a6Cnt.F ?? 0} | §3 |`,
      `| 性能指标(P) | ${bodyCnt.P ?? 0} | ${a6Cnt.P ?? 0} | §4 |`,
      `| 硬件规格(H) | ${bodyCnt.H ?? 0} | ${a6Cnt.H ?? 0} | §5 |`,
      `| 结构特性(M) | ${bodyCnt.M ?? 0} | ${a6Cnt.M ?? 0} | §6 |`,
      `| 试验验证(T) | ${bodyCnt.T ?? 0} | ${a6Cnt.T ?? 0} | §7 |`,
      `| 法规认证(R) | ${bodyCnt.R ?? 0} | ${a6Cnt.R ?? 0} | §8 |`,
      `| **总计** | **${Object.values(bodyCnt).reduce((x, y) => x + y, 0)}** | **${Object.values(a6Cnt).reduce((x, y) => x + y, 0)}** | — |`,
    ]
    if (unanchoredN > 0) a1Rows.push(`\n> 另有 ${unanchoredN} 条 UNANCHORED 条目见 A.2（待人工归类）`)
    const a1Table = a1Rows.join('\n')
    let matches = 0
    fullPrd = fullPrd.replace(
      // oxlint-disable-next-line @stylistic/max-len
      /(## A\.1[^\n]*\n\n)(?:<!-- [^>\n]*A\.1[^>\n]*(?:placeholder|by pipeline|由 pipeline)[^>\n]*-->|<!-- 由 pipeline splice-prd 确定性生成 -->)\n(?:>[^\n]*\n)?/g,
      (_m0, g1: string) => {
        matches += 1
        return g1 + a1Table + '\n'
      },
    )
    g4Syn += matches
    const va = verifierMod.auditValueAnchorsStats(config, fullPrd, cwd)
    const a3Concl = Number(va.total ?? 0) === 0
      ? 'WARNING（无可审计项：A.6 无 slot 必填参数）'
      : (Number(va.fail ?? 0) === 0 ? 'PASS' : `WARNING（${pyStr(va.fail)} 项必填参数未填充）`)
    const a3Rows = [
      '| 指标 | 值 |',
      '|---|---|',
      `| 总锚点数 | ${pyStr(va.total)} |`,
      `| fidelity_check=pass | ${pyStr(va.pass)} |`,
      `| fidelity_check=fail | ${pyStr(va.fail)} |`,
      '| ARCH-SHIFT（已记录ADL） | 0 |',
      '| ARCH-SHIFT（未记录ADL） | 0 |',
      `| 审计日期 | ${auditTs} |`,
      `| 结论 | ${a3Concl} |`,
    ]
    const a3Table = a3Rows.join('\n')
    matches = 0
    fullPrd = fullPrd.replace(
      // oxlint-disable-next-line @stylistic/max-len
      /(## A\.3[^\n]*\n\n)(?:<!-- [^>\n]*A\.3[^>\n]*(?:placeholder|by pipeline|由 pipeline)[^>\n]*-->|<!-- 由 pipeline GQ-8 阶段生成 -->)\n(?:>[^\n]*\n)?/g,
      (_m0, g1: string) => {
        matches += 1
        return g1 + a3Table + '\n'
      },
    )
    g4Syn += matches
    if (g4Syn > 0) out.push(`  [G4] A.1/A.3 表合成: ${g4Syn} 处（确定性填充，8-07 B4 闭环）`)
  } catch (error) {
    out.push(`  [WARN][G4] A.1/A.3 表合成失败: ${errorMessage(error)}`)
  }
  try {
    const a2Lines = fullPrd.split('\n')
    let a2Fixed = 0
    a2Lines.forEach((l, i) => {
      if (!/^\|\s*OI(-GAP)?-\d+\s*\|/.test(l)) return
      const pipes = l.split('|').length - 1
      if (pipes > 8) {
        const parts = l.split('|', 8)
        a2Lines[i] = `${parts.slice(0, 8).join('|')}|`
        a2Fixed += 1
      }
    })
    if (a2Fixed > 0) {
      fullPrd = a2Lines.join('\n')
      out.push(`  [G4] A.2 合并行修复: ${a2Fixed} 条（截断拼接尾，恢复 7 列）`)
    }
  } catch (error) {
    out.push(`  [WARN][G4] A.2 合并行修复失败: ${errorMessage(error)}`)
  }
  return fullPrd
}

function cmdSplicePrd(args: PipelineArgs, cwd: string, out: Out): number {
  const config = cfgMod.loadConfig(args.config || null, cwd)
  domainsMod.initFromAnchorIndex(
    pyStr(config.anchor_templates || ''),
    cfgMod.resolveProductType(config),
    pyStr(config.anchor_overlay || ''),
  )
  const partialDir = args.partialDir || join(pyStr(config.extracted_dir ?? ''), 'partial')
  const projectId = pyStr(config._project_id ?? '')
  const prdPath = args.out || join(pyStr(config.specs_dir ?? ''), `prd-${projectId}.md`)
  out.push('拼接 PRD Block...')
  out.push(`  partial_dir: ${partialDir}`)
  let renderMode = args.renderMode ?? pyStr(asRecord(config.generate).render_mode ?? '') ?? ''
  if (!renderMode) renderMode = 'scripted'
  if (renderMode === 'worker') {
    out.push('  [WARN][K-17] render_mode=worker（legacy A/B/C/D）已退役——generate-worker 不再支持 legacy 模式，建议改用 scripted')
  }
  out.push(`  render_mode: ${renderMode}`)
  const blockIds = renderMode === 'scripted' ? ['N'] : ['A', 'B', 'C', 'D']
  const blocks: Record<string, string> = {}
  const partialAbs = resolve(cwd, partialDir)
  for (const bid of blockIds) {
    const canonical = join(partialDir, `partial-prd-block-${bid}.md`)
    if (existsSync(resolve(cwd, canonical))) {
      blocks[bid] = canonical
      continue
    }
    if (existsSync(partialAbs) && statSync(partialAbs).isDirectory()) {
      const fallback = readdirSync(partialAbs).filter(n => n.endsWith(`-block-${bid}.md`)).sort(compareStrings)
      if (fallback.length > 0) {
        const f = fallback[0] ?? ''
        blocks[bid] = join(partialDir, f)
        out.push(`  [WARN][S-3] Block ${bid} fallback: ${basename(f)}（规范名应为 partial-prd-block-${bid}.md，请检查 generate worker 命名）`)
      }
    }
  }
  const required = renderMode === 'scripted' ? ['N'] : ['A', 'B', 'C']
  const missing = required.filter(b => !Object.hasOwn(blocks, b))
  if (missing.length > 0) {
    out.push(`[FAIL] 缺失 Block 文件: ${pyRepr(missing)}（partial_dir=${partialDir}, render_mode=${renderMode}）`)
    return 1
  }
  const [ok, msgs] = checkBlockReadiness(blocks, cwd)
  for (const m of msgs) out.push(m)
  if (!ok) return 1
  const contents: Record<string, string> = {}
  for (const [k, v] of Object.entries(blocks)) {
    try {
      contents[k] = readUtf8(resolve(cwd, v))
    } catch (error) {
      out.push(`[FAIL] 读取 Block ${k} 失败: ${errorMessage(error)}`)
      return 1
    }
  }
  let fullPrd = ''
  if (renderMode === 'scripted') {
    fullPrd = contents.N ?? ''
    const mergedPathR = join(pyStr(config.extracted_dir ?? ''), 'prd-merged.md')
    const mdR = partialIo.loadPrdMerged(resolve(cwd, mergedPathR))
    const mergedEntriesR = asArray(mdR.entries).filter(isRecord)
    const aidxR = args.anchorIndex || join(pyStr(config.extracted_dir ?? ''), 'anchor_index.json')
    const anchorTplDirR = resolve(cwd, pyStr(config.anchor_templates || ''))
    const nameMapR = renderBlocksMod.buildDomainNameMap(resolve(cwd, aidxR))
    const specTplR = renderBlocksMod.buildSpecTplMap(resolve(cwd, aidxR))
    const paramZhR = renderBlocksMod.buildParamZhMap(anchorTplDirR)
    const sec32R = renderBlocksMod.renderSec32F(mergedEntriesR, null, nameMapR, specTplR, paramZhR)
    let nfrR = renderBlocksMod.renderNfrSections(mergedEntriesR, nameMapR, specTplR, paramZhR)
    const blockDPath = resolve(cwd, join(partialDir, 'partial-prd-block-D.md'))
    if (existsSync(blockDPath) && statSync(blockDPath).isFile()) {
      try {
        const bdText = readUtf8(blockDPath)
        const [mergedNfr, k16] = nfrVerifyMod.verifyAndMergeBlockD(bdText, mergedEntriesR, nfrR)
        nfrR = mergedNfr
        out.push(`  [K-16] Block D 回验: NFR 总数 ${k16.total}｜worker 行 ${k16.worker_rows}`
          + `｜通过 ${k16.verified}｜回退 ${k16.fallback.length}｜缺失 ${k16.missing.length}`)
        for (const fb of k16.fallback.slice(0, 5)) out.push(`    - 回退 ${fb.req_id}: ${fb.reason}`)
      } catch (error) {
        out.push(`  [WARN][K-16] Block D 回验异常（整体回退 scripted）: ${errorMessage(error)}`)
      }
    }
    const S32 = '<!-- SCRIPTED: §3.2 -->'
    const SNFR = '<!-- SCRIPTED: §4-8 -->'
    if (!fullPrd.includes(S32)) out.push(`  [WARN][scripted] Block N 未含 ${S32} → §3.2 缺失`)
    if (!fullPrd.includes(SNFR)) out.push(`  [WARN][scripted] Block N 未含 ${SNFR} → §4~§8 缺失`)
    fullPrd = fullPrd.replace(S32, sec32R).replace(SNFR, nfrR)
    out.push(`  [scripted] sentinel-stitch: §3.2(${sec32R.length} chars) + §4~§8(${nfrR.length} chars)`)
    const a7R = renderBlocksMod.renderRComplianceMatrix(mergedEntriesR, nameMapR)
    const rN = mergedEntriesR.filter(e => e._type_code === 'R').length
    if (fullPrd.includes('## A.6')) fullPrd = fullPrd.replace('## A.6', `${a7R}\n## A.6`)
    else fullPrd += `\n\n${a7R}`
    out.push(`  [scripted] §A.7 法规合规矩阵注入(${rN} R 条)`)
  } else {
    let appendix = ''
    let blockAMain = contents.A ?? ''
    for (const pattern of ['\n# 附录A', '\n# 附录 A', '\n## 附录A', '\n## 附录 A']) {
      const idx = blockAMain.indexOf(pattern)
      if (idx !== -1) {
        appendix = blockAMain.slice(idx)
        blockAMain = blockAMain.slice(0, idx)
        break
      }
    }
    if (appendix) out.push(`  Block A 附录提取: ${appendix.length} chars`)
    else out.push('  Block A 无附录标记，原文拼接')
    fullPrd = `${blockAMain}\n\n${contents.B ?? ''}\n\n${contents.C ?? ''}`
    if (contents.D !== undefined) fullPrd += `\n\n${contents.D}`
    if (appendix) fullPrd += `\n\n${appendix}`
  }
  const lines0 = fullPrd.split('\n')
  const cleaned: string[] = []
  let removedBlank = 0
  lines0.forEach((line, li) => {
    if (line.trim() === '') {
      let prevTxt = ''
      for (let k = cleaned.length - 1; k >= 0; k -= 1) {
        if ((cleaned[k] ?? '').trim()) {
          prevTxt = (cleaned[k] ?? '').trim()
          break
        }
      }
      let nextTxt = ''
      for (let j = li + 1; j < lines0.length; j += 1) {
        if ((lines0[j] ?? '').trim()) {
          nextTxt = (lines0[j] ?? '').trim()
          break
        }
      }
      if (prevTxt.startsWith('|') && nextTxt.startsWith('|')) {
        removedBlank += 1
        return
      }
    }
    cleaned.push(line)
  })
  fullPrd = cleaned.join('\n')
  if (removedBlank > 0) out.push(`  [FIX B-1] 清理表格间空行: ${removedBlank} 处`)
  const mergedPathForFc = join(pyStr(config.extracted_dir ?? ''), 'prd-merged.md')
  let mergedEntriesForFc: JsonRecord[] | null = null
  if (existsSync(resolve(cwd, mergedPathForFc))) {
    try {
      mergedEntriesForFc = asArray(partialIo.loadPrdMerged(resolve(cwd, mergedPathForFc)).entries).filter(isRecord)
    } catch (_error) {
      mergedEntriesForFc = null
    }
  }
  const [fcMapping, includedDomains] = buildFcMapping(config, mergedEntriesForFc, cwd)
  if (Object.keys(fcMapping).length > 0) {
    out.push(`  FC mapping: ${Object.keys(fcMapping).length} changes (${includedDomains.length} active domains)`)
    for (const [oldFc, newFc] of Object.entries(fcMapping).sort(([a], [b]) => compareStrings(a, b))) out.push(`    fc ${oldFc} → ${newFc}`)
  }
  const domainToFc: Record<string, string> = {}
  includedDomains.forEach((fdom, idx) => {
    domainToFc[`F:${fdom}`] = String(idx + 1).padStart(2, '0')
  })
  const aidxFcPath = resolve(cwd, join(pyStr(config.extracted_dir ?? ''), 'anchor_index.json'))
  if (existsSync(aidxFcPath)) {
    try {
      const idxData = asRecord(JSON.parse(readUtf8(aidxFcPath)))
      for (const domRaw of asArray(idxData.domains)) {
        const dom = asRecord(domRaw)
        const dc = pyStr(dom.domain_code ?? '')
        const tc = pyStr(dom.type_code ?? '')
        const origFc = dc ? dc.padStart(2, '0') : ''
        if (!dc || !origFc) continue
        if (tc === 'F' && includedDomains.includes(dc)) continue
        if (!Object.hasOwn(domainToFc, `${tc}:${dc}`)) domainToFc[`${tc}:${dc}`] = origFc
      }
    } catch (_error) {
      // Missing index leaves non-F domains unmapped.
      void _error
    }
  }
  const usedByTc = new Map<string, Set<number>>()
  for (const [key, fc] of Object.entries(domainToFc)) {
    const tc = key.split(':')[0] ?? ''
    if (tc === 'F') continue
    const set = usedByTc.get(tc) ?? new Set<number>()
    set.add(Number.parseInt(fc, 10))
    usedByTc.set(tc, set)
  }
  const seenFc = new Map<string, string>()
  const sortedDomainEntries = Object.entries(domainToFc).sort((a, b) => {
    const [ta = '', da = ''] = a[0].split(':')
    const [tb = '', db = ''] = b[0].split(':')
    return compareStrings(ta, tb) || Number(a[1]) - Number(b[1]) || compareStrings(da, db)
  })
  for (const [key, fc] of sortedDomainEntries) {
    const [tc = '', dc = ''] = key.split(':')
    if (tc === 'F') continue
    const k = `${tc}:${fc}`
    if (seenFc.has(k)) {
      const used = usedByTc.get(tc) ?? new Set<number>()
      let n = 1
      while (used.has(n)) n += 1
      domainToFc[key] = String(n).padStart(2, '0')
      used.add(n)
      usedByTc.set(tc, used)
    } else seenFc.set(k, dc)
  }
  if (mergedEntriesForFc) {
    const byType: Record<string, string[]> = {}
    for (const e of mergedEntriesForFc) {
      const aid = pyStr(e.anchor_id || e.fingerprint || '')
      const tc = pyStr(e._type_code ?? '')
      const dm = pyStr(e._domain ?? '')
      if (!aid || aid === 'UNANCHORED' || aid === 'UNMATCHED' || !tc || !dm) continue
      if (Object.hasOwn(domainToFc, `${tc}:${dm}`)) continue
      const list = byType[tc] ?? []
      if (!list.includes(dm)) list.push(dm)
      byType[tc] = list
    }
    for (const [tc, dms] of Object.entries(byType)) {
      const used = new Set<number>()
      for (const [key, fc] of Object.entries(domainToFc)) {
        if (key.startsWith(`${tc}:`)) used.add(Number.parseInt(fc, 10))
      }
      let n = 1
      for (const dm of dms) {
        while (used.has(n)) n += 1
        domainToFc[`${tc}:${dm}`] = String(n).padStart(2, '0')
        used.add(n)
        n += 1
      }
    }
  }
  out.push(`  domain_to_fc: ${Object.keys(domainToFc).length} domains mapped`)
  if (mergedEntriesForFc) {
    const mergedTotal = mergedEntriesForFc.length
    const renderedRows = [...fullPrd.matchAll(/^\|\s*MERGED-/gm)].length
    const gap = mergedTotal - renderedRows
    if (gap > 0) {
      out.push(`  [WARN] [N13] body 渲染缺口: merged ${mergedTotal} 条 / body 渲染 ${renderedRows} 条（缺 ${gap}）`)
      out.push('         → 多为 supplement 补提取未进 body（仅 §A.6）。请重渲染受影响 Block，')
      out.push('           或人工确认缺口为 meta/占位条目（Block A 元信息不计入 body 表格行）。')
    }
  }
  fullPrd = assignFinalReqIds(fullPrd, domainToFc, Object.keys(fcMapping).length > 0 ? fcMapping : null, out)
  fullPrd = sortSec32Blocks(fullPrd, domainToFc, out)
  let headings = [...fullPrd.matchAll(/^(### 3\.2\.)(\d+)( .*)$/gm)].map(m => [m[1] ?? '', m[2] ?? '', m[3] ?? ''])
  if (headings.length > 0) {
    headings.forEach(([prefix, oldNum, suffix], i) => {
      const oldS = `${prefix}${oldNum}${suffix}`
      const newS = `${prefix}${i + 1}${suffix}`
      fullPrd = fullPrd.replace(oldS, newS)
    })
    const oldToNew = new Map(headings.map(([, oldNum], i) => [Number(oldNum), i + 1]))
    fullPrd = fullPrd.replace(/§3\.2\.(\d+)/g, (m0, old: string) => {
      const n = oldToNew.get(Number(old))
      return n !== undefined ? `§3.2.${n}` : m0
    })
    out.push(`  Chapter renumber: ${headings.length} headings → 3.2.1~3.2.${headings.length}`)
    const activeNewFcs = new Set<string>()
    if (mergedEntriesForFc) {
      for (const e of mergedEntriesForFc) {
        const fp = entryAnchor(e)
        if (safeAnchor(fp)) continue
        const rid = pyStr(e.req_id ?? '')
        const m = /^REQ-F-(\d{2})\d{4}/.exec(rid)
        if (m !== null) {
          const oldFc = m[1] ?? ''
          activeNewFcs.add(fcMapping[oldFc] ?? oldFc)
        }
      }
      for (const e of mergedEntriesForFc) {
        const fp = entryAnchor(e)
        if (safeAnchor(fp)) continue
        const dom = pyStr(e._domain ?? '')
        if (includedDomains.includes(dom)) activeNewFcs.add(String(includedDomains.indexOf(dom) + 1).padStart(2, '0'))
      }
    }
    const lines31 = fullPrd.split('\n')
    const res31: string[] = []
    let in31 = false
    for (const line of lines31) {
      if (line.includes('## 3.1')) {
        in31 = true
        res31.push(line)
        continue
      }
      if (in31 && (line.startsWith('## ') || line.startsWith('# '))) {
        in31 = false
        res31.push(line)
        continue
      }
      if (in31) {
        const m = /^\| F-(\d{2}) \|/.exec(line)
        if (m !== null && !activeNewFcs.has(m[1] ?? '')) continue
        if (line.includes('本域暂无独立需求条目')) continue
        res31.push(line)
      } else res31.push(line)
    }
    fullPrd = res31.join('\n')
  } else {
    out.push('  Chapter renumber: no §3.2.x headings found')
  }
  // §3.1 deterministic fallback generation
  const sec31Lines = fullPrd.split('\n')
  let sec31Start: number | null = null
  let sec31End: number | null = null
  sec31Lines.forEach((l, i) => {
    if (l.includes('## 3.1')) sec31Start = i
    else if (sec31Start !== null && sec31End === null && (l.startsWith('## ') || l.startsWith('# ')) && !l.includes('## 3.1')) sec31End = i
  })
  if (sec31Start !== null && sec31End === null) sec31End = sec31Lines.length
  if (sec31Start !== null) {
    const sec31Slice = sec31Lines.slice(sec31Start, sec31End ?? sec31Lines.length)
    const targetDomains = includedDomains.length > 0 ? includedDomains : domainsMod.sortFDomains(Object.keys(domainsMod.F_DOMAIN_NAMES))
    const needFc = new Set(targetDomains.map((_, i) => String(i + 1).padStart(2, '0')))
    const existingFc = new Set([...sec31Slice.join('\n').matchAll(/^\|\s*F-(\d{2})\s*\|/gm)].map(m => m[1] ?? ''))
    const incomplete = existingFc.size === 0 || [...existingFc].sort().join(',') !== [...needFc].sort().join(',')
    if (incomplete) {
      const sec31Headings = new Map<string, string>()
      for (const h of fullPrd.matchAll(/^(### 3\.2\.)(\d+)( .*)$/gm)) sec31Headings.set(h[2] ?? '', (h[3] ?? '').trim())
      const domStats = new Map<string, { count: number; must: number }>()
      const domainNames = domainsMod.F_DOMAIN_NAMES
      const domainDesc = domainsMod.F_DOMAIN_DESC
      if (mergedEntriesForFc) {
        for (const e of mergedEntriesForFc) {
          if (pyStr(e._type_code ?? '') !== 'F') continue
          if (safeAnchor(entryAnchor(e))) continue
          const dp = pyStr(e._domain || '')
          if (!dp) continue
          const st = domStats.get(dp) ?? { count: 0, must: 0 }
          st.count += 1
          if (pyStr(e.priority ?? '').toLowerCase() === 'must') st.must += 1
          domStats.set(dp, st)
        }
      }
      const fcOrder = includedDomains.length > 0 ? includedDomains : domainsMod.sortFDomains(Object.keys(domainNames))
      const genRows: string[] = []
      fcOrder.forEach((dom, idx) => {
        const fc = String(idx + 1).padStart(2, '0')
        const st = domStats.get(dom) ?? { count: 0, must: 0 }
        const ratio = st.count > 0 ? st.must / st.count : 0
        const pri = ratio > 0.5 ? 'MUST' : 'SHOULD'
        const name = Object.hasOwn(domainNames, dom) ? (domainNames[dom] ?? dom) : dom
        const desc = Object.hasOwn(domainDesc, dom) ? (domainDesc[dom] ?? '') : ''
        const note = st.count > 0 ? `${st.count}条` : '空域'
        let secRef = `见§3.2.${Number(fc)}`
        const matchName = name.split('（')[0]?.trim() ?? ''
        for (const [sn, stTitle] of sec31Headings) {
          const clean = stTitle.trim()
          if (matchName && (clean.startsWith(matchName) || clean.includes(matchName))) {
            secRef = `见§3.2.${sn}`
            break
          }
        }
        genRows.push(`| F-${fc} | ${name} | ${desc}（${note}） | ${pri} | F类功能 | ${secRef} |`)
      })
      if (genRows.length > 0) {
        const new31: string[] = [...sec31Lines.slice(0, sec31Start)]
        let inserted = false
        let skipNextSep = false
        for (const l of sec31Slice) {
          if (skipNextSep && /^\|[\s\-:|]+\|$/.test(l.trim()) && l.includes('---')) {
            skipNextSep = false
            continue
          }
          if (/^\|\s*功能编号\s*\|/.test(l) && !inserted) {
            new31.push(l, '|---|---|---|---|---|---|', ...genRows)
            inserted = true
            skipNextSep = true
          } else {
            if (/^\|\s*F-\d{2}\s*\|/.test(l)) continue
            new31.push(l)
          }
        }
        new31.push(...sec31Lines.slice(sec31End ?? sec31Lines.length))
        fullPrd = new31.join('\n')
        if (inserted) out.push(`  [FIX B-2] §3.1 功能清单确定性生成: ${genRows.length} 行`)
        else {
          const ph31 = '<!-- §3.1 by pipeline FIX B-2 -->'
          const tbl31 = ['| 功能编号 | 功能域 | 功能简述 | 优先级 | 类型 | 详细章节 |', '|---|---|---|---|---|---|', ...genRows].join('\n')
          if (fullPrd.includes(ph31)) {
            fullPrd = fullPrd.replace(ph31, tbl31)
            out.push(`  [FIX B-2] §3.1 功能清单整表生成（占位符替换）: ${genRows.length} 行`)
          } else {
            const m31 = /^(## 3\.1[^\n]*)$/m.exec(fullPrd)
            if (m31 !== null) {
              const endPos = (m31.index ?? 0) + m31[0].length
              fullPrd = `${fullPrd.slice(0, endPos)}\n\n${tbl31}${fullPrd.slice(endPos)}`
              out.push(`  [FIX B-2] §3.1 功能清单整表生成（标题后插入）: ${genRows.length} 行`)
            } else out.push(`  [WARN][FIX B-2] §3.1 未找到表头/占位符/标题，${genRows.length} 行未注入`)
          }
        }
      }
    }
  }
  if (Object.keys(fcMapping).length === 0 && headings.length === 0) {
    const included2 = asArray(asRecord(config.domain_filter).include).map(pyStr)
    const fcDomainMap: Record<number, string> = {}
    const aidxFc2 = resolve(cwd, join(pyStr(config.extracted_dir ?? ''), 'anchor_index.json'))
    if (existsSync(aidxFc2)) {
      try {
        const aidxData2 = asRecord(JSON.parse(readUtf8(aidxFc2)))
        for (const domRaw of asArray(aidxData2.domains)) {
          const dom2 = asRecord(domRaw)
          if (dom2.type_code === 'F' && pyTruthy(dom2.domain_code)) {
            fcDomainMap[Number.parseInt(pyStr(dom2.domain_code).padStart(2, '0'), 10)] = pyStr(dom2.domain_code)
          }
        }
      } catch (_error) {
        // Missing index leaves the legacy fc map empty.
        void _error
      }
    }
    if (included2.length > 0 && Object.keys(fcDomainMap).length > 0) {
      headings = [...fullPrd.matchAll(/^(### 3\.2\.)(\d+)( .*)$/gm)].map(m => [m[1] ?? '', m[2] ?? '', m[3] ?? ''])
      if (headings.length > 0) {
        headings.forEach(([prefix, oldNum, suffix], i) => {
          fullPrd = fullPrd.replace(`${prefix}${oldNum}${suffix}`, `${prefix}${i + 1}${suffix}`)
        })
        const oldToNew = new Map(headings.map(([, oldNum], i) => [Number(oldNum), i + 1]))
        fullPrd = fullPrd.replace(/§3\.2\.(\d+)/g, (m0, old: string) => {
          const n = oldToNew.get(Number(old))
          return n !== undefined ? `§3.2.${n}` : m0
        })
        out.push(`  Chapter renumber: ${headings.length} headings → 3.2.1~3.2.${headings.length}`)
      }
    }
  }
  const sourceAliases = asRecord(config.source_aliases)
  if (Object.keys(sourceAliases).length > 0) {
    let aliasCount = 0
    for (const [fullName, aliasInfo] of Object.entries(sourceAliases)) {
      const short = typeof aliasInfo === 'string' ? aliasInfo : pyStr(asRecord(aliasInfo).short ?? fullName)
      const escaped = fullName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      fullPrd = fullPrd.replace(new RegExp(`\\[${escaped}(\\s*§[^\\]]*)?\\]\\(([^)]+)\\)`, 'g'), (_m, sec: string, path: string) => `[${short}${sec ?? ''}](${path})`)
      aliasCount += 1
    }
    if (aliasCount > 0) out.push(`  Source aliases: ${aliasCount} files shortened`)
  }
  const linkCount = [...fullPrd.matchAll(/\[.+?\]\(.+?\)/g)].length
  out.push(`  Hyperlinks: ${linkCount}`)
  const mergedPath = join(pyStr(config.extracted_dir ?? ''), 'prd-merged.md')
  if (existsSync(resolve(cwd, mergedPath))) {
    const mergedData = partialIo.loadPrdMerged(resolve(cwd, mergedPath))
    const mergedEntries = asArray(mergedData.entries).filter(isRecord)
    const unanch = mergedEntries.filter(e => safeAnchor(entryAnchor(e)))
    if (unanch.length > 0) {
      const existingTitles = new Set<string>()
      const existingRids = new Set<string>()
      for (const m of fullPrd.matchAll(/\|\s*(OI-[\w-]+)\s*\|(.+?)\|/g)) {
        existingTitles.add((m[2] ?? '').trim().slice(0, 80))
        existingRids.add(m[1] ?? '')
      }
      let maxOi = 0
      for (const o of existingRids) {
        const tail = o.split('-').at(-1) ?? ''
        if (/^\d+$/.test(tail)) maxOi = Math.max(maxOi, Number.parseInt(tail, 10))
      }
      const newRows: string[] = []
      let injected = 0
      for (const e of unanch) {
        const title = pyStr(Object.hasOwn(e, 'title') ? e.title : (e.name ?? '')).slice(0, 80)
        const titleKey = title.slice(0, 60)
        const rid = pyStr(e.req_id ?? '')
        if (titleKey && [...existingTitles].some(t => t.includes(titleKey))) continue
        if (rid && existingRids.has(rid)) continue
        const oiId = `OI-${String(maxOi + injected + 1).padStart(3, '0')}`
        let desc = pyStr(Object.hasOwn(e, 'description') ? e.description : (e.source_text ?? '')).slice(0, 300)
        desc = desc.replaceAll('\n', ' ').replaceAll('|', '/')
        const src = pyStr(e._source_file ?? '')
        const srcShort = src ? posixBasename(src).slice(0, 40) : 'unknown'
        const tag = '[NEW-ANCHOR-CANDIDATE]'
        let descFull = `${tag} ${title}: ${desc}`
        if (rid) descFull += `（关联 ${rid}）`
        const sugDom = pyStr(e._anchor_suggested_domain || '').trim()
        if (sugDom) descFull += `（建议归属: ${sugDom}）`
        descFull += `（锚点索引未覆盖，来源: ${srcShort}）`
        descFull = descFull.replaceAll('|', '/')
        const oiOwner = pyTruthy(config.oi_owner_default) ? pyStr(config.oi_owner_default) : '—'
        const oiDate = pyTruthy(config.oi_date_default) ? pyStr(config.oi_date_default) : '—'
        newRows.push(`| ${oiId} | ${descFull} | Extract | P2 | 待确认 | ${oiOwner} | ${oiDate} |`)
        injected += 1
      }
      if (newRows.length > 0) {
        let a2Pos = fullPrd.indexOf('## A.2')
        if (a2Pos < 0) a2Pos = fullPrd.indexOf('A.2 ')
        if (a2Pos >= 0) {
          const canonicalHdr = '| OI-ID | 描述 | 来源 | 严重度 | 状态 | 责任人 | 期望解决日期 |'
          let a3Pos = fullPrd.indexOf('\n## A.3', a2Pos)
          if (a3Pos < 0) a3Pos = fullPrd.length
          const hdrM = /\n(\|[^\n]*(?:问题编号|OI-ID)[^\n]*\|)\n/.exec(fullPrd.slice(a2Pos, a3Pos))
          if (hdrM !== null && (hdrM[1] ?? '').trim() !== canonicalHdr) {
            fullPrd = fullPrd.slice(0, a2Pos)
              + fullPrd.slice(a2Pos, a3Pos).replace(hdrM[1] ?? '', `\n${canonicalHdr}\n`)
              + fullPrd.slice(a3Pos)
            out.push('  [splice] A.2 表头规范化 → 规范列名（OI-ID…）')
          }
          const a2Segment = fullPrd.slice(a2Pos)
          let lastOiEnd: number | null = null
          for (const m of a2Segment.matchAll(/\|\s*OI-[\w-]+\s*\|/g)) lastOiEnd = (m.index ?? 0) + m[0].length
          if (lastOiEnd !== null) {
            const lineEnd = fullPrd.indexOf('\n', a2Pos + lastOiEnd)
            const insertAt = lineEnd >= 0 ? lineEnd + 1 : a2Pos + lastOiEnd
            fullPrd = fullPrd.slice(0, insertAt) + `${newRows.join('\n')}\n` + fullPrd.slice(insertAt)
          } else {
            const sep = /\n\|[\s:\-|]+\|\n/.exec(a2Segment)
            if (sep !== null) {
              const insertAt = a2Pos + (sep.index ?? 0) + sep[0].length
              fullPrd = fullPrd.slice(0, insertAt) + `${newRows.join('\n')}\n` + fullPrd.slice(insertAt)
            } else {
              const hdrEnd = a2Segment.indexOf('\n')
              if (hdrEnd > 0) {
                const insertAt = a2Pos + hdrEnd + 1
                fullPrd = fullPrd.slice(0, insertAt) + `\n${newRows.join('\n')}\n` + fullPrd.slice(insertAt)
              }
            }
          }
          out.push(`  UNANCHORED->OI: ${injected}/${unanch.length} entries injected `
            + `(OI-${String(maxOi + 1).padStart(3, '0')}~OI-${String(maxOi + injected).padStart(3, '0')}, `
            + `${unanch.length - injected} deduplicated)`)
        }
      }
    }
  }
  const gapRegistryPath = resolve(cwd, join(pyStr(config.extracted_dir ?? ''), 'gap_registry.json'))
  if (existsSync(gapRegistryPath)) {
    try {
      const allGaps = gapRegistryMod.getGapsForOi(gapRegistryPath)
      const gapOis = allGaps.filter(g => !['F0', 'F1', 'F4'].includes(pyStr(g.source ?? '')))
      const filteredF0 = allGaps.length - gapOis.length
      if (gapOis.length > 0) {
        const allExisting = new Set<string>()
        for (const m of fullPrd.matchAll(/\|\s*(OI-[\w-]+)\s*\|(.+?)\|/g)) allExisting.add((m[2] ?? '').trim().slice(0, 80))
        const existingOiIds = [...fullPrd.matchAll(/\|\s*(OI-[\w-]+)\s*\|/g)].map(m => m[1] ?? '')
        let maxOiNum = 0
        for (const o of existingOiIds) {
          for (const p of o.split('-').reverse()) {
            if (/^\d+$/.test(p)) {
              maxOiNum = Math.max(maxOiNum, Number.parseInt(p, 10))
              break
            }
          }
        }
        const newRows: string[] = []
        const oiMergedIndex = new Map<string, JsonRecord>()
        if (mergedEntriesForFc) {
          for (const e of mergedEntriesForFc) {
            const fpE = entryAnchor(e)
            if (fpE && !safeAnchor(fpE) && !oiMergedIndex.has(fpE)) oiMergedIndex.set(fpE, e)
          }
        }
        for (const g of gapOis) {
          const oiId = `OI-GAP-${String(maxOiNum + newRows.length + 1).padStart(3, '0')}`
          const title = pyStr(g.title ?? '').slice(0, 80).replaceAll('|', '/')
          const descRaw = pyStr(g.description ?? '').split(/\s*来源\s*:/)[0] ?? ''
          let desc = descRaw.slice(0, 400).replaceAll('\n', ' ').replaceAll('|', '/').trim()
          const relFp = pyStr(g.related_fingerprint || '')
          if (pyStr(g.source ?? '') === 'F3' && relFp && oiMergedIndex.size > 0) {
            const me = oiMergedIndex.get(relFp)
            if (me !== undefined) {
              const ridM = pyStr(me.req_id ?? '')
              const vals: string[] = []
              for (const [pk, pv] of Object.entries(asRecord(me.params))) {
                if (!(isRecord(pv) && asArray(pv._value_alternatives).length > 0)) continue
                const main = `${pyStr(pv.value ?? '')}${pyStr(pv.unit ?? '')}`.slice(0, 80)
                for (const alt of asArray(pv._value_alternatives).slice(0, 2)) {
                  if (isRecord(alt)) {
                    const av = `${pyStr(alt.value ?? '')}${pyStr(alt.unit ?? '')}`.slice(0, 80)
                    vals.push(`${pk}: 主值[${main}] vs 备选[${av}](来自${pyStr(alt._from ?? '?')})`)
                  }
                }
                if (vals.length > 0) break
              }
              if (vals.length > 0) desc += `｜冲突值对: ${vals.join('；')}｜关联 ${ridM}`
            }
          }
          const gapKey = `${title}${desc}`.slice(0, 100)
          if ([...allExisting].some(t => t.includes(gapKey.slice(0, 60)))) continue
          const severity = pyStr(g.severity ?? 'P2')
          const source = pyStr(g.source ?? 'UNKNOWN')
          const rid = pyStr(g.req_id ?? '')
          const suggestion = pyStr(g.suggestion ?? '').slice(0, 80).replaceAll('|', '/')
          let descFull = `${title}: ${desc}`
          if (rid) descFull += `（关联 ${rid}）`
          if (suggestion) descFull += ` 建议:${suggestion}`
          descFull = descFull.replaceAll('|', '/')
          const oiOwner = pyTruthy(config.oi_owner_default) ? pyStr(config.oi_owner_default) : '—'
          const oiDate = pyTruthy(config.oi_date_default) ? pyStr(config.oi_date_default) : '—'
          newRows.push(`| ${oiId} | ${descFull} | ${source} | ${severity} | 待确认 | ${oiOwner} | ${oiDate} |`)
        }
        if (newRows.length > 0) {
          let a2Pos = fullPrd.indexOf('## A.2')
          if (a2Pos < 0) a2Pos = fullPrd.indexOf('A.2 ')
          if (a2Pos >= 0) {
            const a2Segment = fullPrd.slice(a2Pos)
            let lastOiEnd: number | null = null
            for (const m of a2Segment.matchAll(/\|\s*OI-[\w-]+\s*\|/g)) lastOiEnd = (m.index ?? 0) + m[0].length
            if (lastOiEnd !== null) {
              const lineEnd = fullPrd.indexOf('\n', a2Pos + lastOiEnd)
              const insertAt = lineEnd >= 0 ? lineEnd + 1 : a2Pos + lastOiEnd
              fullPrd = fullPrd.slice(0, insertAt) + `${newRows.join('\n')}\n` + fullPrd.slice(insertAt)
            } else {
              const hdrEnd = a2Segment.indexOf('\n')
              if (hdrEnd > 0) {
                const insertAt = a2Pos + hdrEnd + 1
                fullPrd = fullPrd.slice(0, insertAt) + `\n${newRows.join('\n')}\n` + fullPrd.slice(insertAt)
              }
            }
          }
        }
        const gapSummary = gapRegistryMod.getSummary(gapRegistryPath)
        const sourcesStr: Record<string, unknown> = {}
        for (const [k, v] of Object.entries(asRecord(gapSummary.by_source))) if (k !== 'F0') sourcesStr[k] = v
        out.push(`  Gap->OI: ${newRows.length}/${gapOis.length} non-F0 gaps injected into A.2 `
          + `(sources: ${pyRepr(sourcesStr)}, ${gapOis.length - newRows.length} deduplicated`
          + `${filteredF0 ? `, F0:${filteredF0} filtered` : ''})`)
      }
    } catch (error) {
      out.push(`  Gap->OI: skipped (${errorMessage(error)})`)
    }
  }
  fullPrd = enrichA2OiRows(fullPrd, mergedEntriesForFc, config, out)
  fullPrd = ensureA5Skeleton(fullPrd, config, out)
  fullPrd = regroupA2Ois(fullPrd, out)
  if (existsSync(resolve(cwd, mergedPath))) {
    const mergedData = partialIo.loadPrdMerged(resolve(cwd, mergedPath))
    const mergedEntries = asArray(mergedData.entries).filter(isRecord)
    if (mergedEntries.length > 0) {
      const newA6 = genA6YamlSection(mergedEntries, Object.keys(fcMapping).length > 0 ? fcMapping : null, domainToFc)
      fullPrd = replaceA6Section(fullPrd, newA6)
      const bodyIds = new Set([...(fullPrd.split('## A.1')[0] ?? '').matchAll(/^\|\s*(REQ-[FPHMTR]-\d+)\s*\|/gm)].map(m => m[1] ?? ''))
      const a6Ids = new Set([...newA6.matchAll(/-\s*req_id:\s*"(REQ-[FPHMTR]-\d+)"/g)].map(m => m[1] ?? ''))
      const supp = [...a6Ids].filter(x => !bodyIds.has(x)).sort((a, b) => compareStrings(a[4] ?? '', b[4] ?? '') || Number.parseInt(a.slice(6), 10) - Number.parseInt(b.slice(6), 10))
      if (supp.length > 0) {
        const marker = '\n> ⚠️ **supplement 影子需求（UNRENDERED）标注**：以下 '
          + `${supp.length} 条需求已分配正式 REQ-ID 并录入本 A.6 指纹映射，但未渲染进正文 `
          + '§3.2/§4~§8 表格（补充提取/跨源变体，正文渲染缺口）：'
          + `${supp.join('、')}。待人工确认归属后补渲染或归入 OI。\n`
        const a6Pos = fullPrd.indexOf('## A.6')
        if (a6Pos >= 0) {
          const nl = fullPrd.indexOf('\n', a6Pos)
          const insertAt = nl >= 0 ? nl + 1 : a6Pos
          fullPrd = fullPrd.slice(0, insertAt) + marker + fullPrd.slice(insertAt)
        }
        out.push(`  [N23] A.6 supplement 影子标注: ${supp.length} 条`)
      }
      const anchored = mergedEntries.filter(e => !safeAnchor(entryAnchor(e))).length
      const uniqueFp = new Set(mergedEntries.filter(e => !safeAnchor(entryAnchor(e))).map(entryAnchor)).size
      out.push(`  A.6 regenerated: ${anchored} anchored entries, ${uniqueFp} unique anchors`)
    }
  }
  fullPrd = postprocessSplice(fullPrd, config, cwd, out)
  if (mergedEntriesForFc) {
    const r07Rows = [...fullPrd.matchAll(/^\| REQ-[FPHMTR]-\d{6}/gm)].length
    const r07Merged = mergedEntriesForFc.length
    if (r07Merged > 0 && r07Rows < r07Merged * 0.80) {
      out.push(`[WARN][R-07] REQ 行数(${r07Rows}) 显著少于 merged 条目(${r07Merged})，疑似 generate 漏渲染（口径：正文 REQ 行 vs merged 全量；阈值 80%）`)
    } else out.push(`  [R-07] 对账 OK：REQ 行 ${r07Rows} / merged ${r07Merged}`)
  }
  const fullPath = prdFullPath(config, projectId)
  const fullAbs = resolve(cwd, fullPath)
  mkdirSync(dirname(fullAbs), { recursive: true })
  writeFileSync(fullAbs, `<!-- HYPERLINK-COUNT: ${linkCount} -->\n${fullPrd}`, 'utf8')
  const prdSha = createHash('sha256').update(readFileSync(fullAbs)).digest('hex')
  writeFileSync(`${fullAbs}.sha256`, `${prdSha}\n`, 'utf8')
  out.push(`  [N1] PRD 全量稿 sha256: ${prdSha.slice(0, 16)}（review 基准，记录到 ${posixBasename(fullPath)}.sha256）`)
  const splitM = /^#\s*附录\s*A\s*$/m.exec(fullPrd) ?? /^##\s*A\.1\b/m.exec(fullPrd)
  const bodyText = splitM !== null ? `${fullPrd.slice(0, splitM.index ?? 0).trimEnd()}\n` : `${fullPrd.trimEnd()}\n`
  const appText = splitM !== null ? `${fullPrd.slice(splitM.index ?? 0).trimEnd()}\n` : ''
  const prdAbs = resolve(cwd, prdPath)
  mkdirSync(dirname(prdAbs), { recursive: true })
  const ptr = '\n---\n'
    + '> 本文档为 PRD 正文视图（供需求分析/人工阅读，不含 OI 台账与锚点映射等附录）。\n'
    + `> 附录（A.1 统计摘要 / A.2 开放问题 / A.3 关键参数 / A.4 ADL / A.5 自评 / A.6 知识库参数）见 [\`prd-${projectId}-appendix.md\`](prd-${projectId}-appendix.md)；\n`
    + `> 完整验证版（正文+附录）为过程数据 \`${fullPath}\`。\n`
  writeFileSync(prdAbs, bodyText + ptr, 'utf8')
  out.push(`\n[PASS] PRD 正文 -> ${prdPath}`)
  if (appText) {
    const appPath = prdAppendixPath(config, projectId)
    const appAbs = resolve(cwd, appPath)
    mkdirSync(dirname(appAbs), { recursive: true })
    const appHead = `> 本文档为 [\`prd-${projectId}.md\`](prd-${projectId}.md) 的单独附录（同源数据，全量验证版见 \`${fullPath}\`）。正文需求以正文文档为准；本附录用于 OI 裁决 / 参数核对 / 审计留档。\n\n`
    writeFileSync(appAbs, appHead + appText, 'utf8')
    out.push(`[PASS] PRD 附录 -> ${appPath}`)
  }
  return 0
}

function cmdValidateWorkflowArgs(args: PipelineArgs, cwd: string, out: Out): number {
  const wfPath = args.workflowArgs || ''
  const staleMinutes = args.staleMinutes ? Number(args.staleMinutes) : 30
  if (!existsSync(resolve(cwd, wfPath))) {
    out.push(`[FAIL] workflow_args file not found: ${wfPath}`)
    out.push(`  → 请先运行: pipeline.py gen-worker-prompts --mode ${args.mode || '<mode>'}`)
    return 1
  }
  let data: JsonRecord
  try {
    data = asRecord(JSON.parse(readUtf8(resolve(cwd, wfPath))))
  } catch (error) {
    out.push(`[FAIL] 无法解析 ${wfPath}: ${errorMessage(error)}`)
    return 1
  }
  const meta = asRecord(data._meta)
  const prompts = asArray(data.prompts)
  const generatedAt = pyStr(meta.generated_at ?? '')
  if (generatedAt) {
    const dt = new Date(generatedAt.replace(' ', 'T'))
    if (!Number.isNaN(dt.getTime())) {
      const age = (Date.now() - dt.getTime()) / 1000
      if (age > staleMinutes * 60) {
        out.push(`[WARN] workflow_args 文件已过期: generated_at=${generatedAt} (${Math.trunc(age / 60)} 分钟前，阈值 ${staleMinutes} 分钟)`)
        out.push(`  → 建议重新运行: pipeline.py gen-worker-prompts --mode ${pyStr(meta.mode ?? '<mode>')}`)
      } else out.push(`[PASS] 时效性: generated_at=${generatedAt} (${Math.trunc(age / 60)} 分钟前)`)
    } else out.push(`[WARN] 无法解析 generated_at: ${generatedAt}`)
  } else out.push('[WARN] workflow_args 缺少 _meta.generated_at 字段，无法校验时效性')
  if (!Array.isArray(data.prompts) || prompts.length === 0) {
    out.push(`[FAIL] prompts 为空或非数组 (length=${Array.isArray(data.prompts) ? prompts.length : 'N/A'})`)
    out.push('  → workflow_args 文件可能已损坏，请重新运行 gen-worker-prompts')
    return 1
  }
  const requiredFields: Record<string, string[]> = {
    extract: ['batch_id', 'file_path', 'brief_path', 'output_path', 'prompt'],
    generate: ['block_id', 'assigned_f_domains', 'assigned_nfr_types', 'prompt'],
    'domain-judge': ['batch_id', 'entry_ids', 'output_path', 'prompt'],
  }
  const mode = pyStr(meta.mode ?? (args.mode || 'extract'))
  const fields = requiredFields[mode] ?? requiredFields.extract ?? []
  const missing: string[] = []
  prompts.forEach((pRaw, i) => {
    const p = asRecord(pRaw)
    for (const fld of fields) if (!Object.hasOwn(p, fld)) missing.push(`prompts[${i}].${fld}`)
  })
  if (missing.length > 0) {
    out.push(`[FAIL] ${missing.length} 个缺失字段:`)
    for (const m of missing.slice(0, 10)) out.push(`  - ${m}`)
    if (missing.length > 10) out.push(`  ... 共 ${missing.length} 个`)
    return 1
  }
  out.push(`[PASS] 结构完整性: ${prompts.length} prompts, 所有必需字段齐全`)
  const emptyPrompts = prompts.map((pRaw, i) => (pyStr(asRecord(pRaw).prompt ?? '').trim() ? -1 : i)).filter(i => i >= 0)
  if (emptyPrompts.length > 0) {
    out.push(`[FAIL] ${emptyPrompts.length} prompts 内容为空: indices ${pyRepr(emptyPrompts)}`)
    return 1
  }
  const totalLen = prompts.reduce((acc: number, pRaw) => acc + pyLen(pyStr(asRecord(pRaw).prompt ?? '')), 0)
  out.push(`[PASS] 内容校验: ${prompts.length} prompts, 总长度 ${totalLen} chars`)
  if (mode === 'extract') {
    const batchIds = prompts.map(pRaw => asRecord(pRaw).batch_id)
    if (batchIds.length !== new Set(batchIds).size) {
      const counts = new Map<unknown, number>()
      for (const b of batchIds) counts.set(b, (counts.get(b) ?? 0) + 1)
      const dupes = [...counts.entries()].filter(([, c]) => c > 1).map(([b]) => b)
      out.push(`[FAIL] 重复 batch_id: ${pyRepr(dupes)}`)
      return 1
    }
    out.push('[PASS] 一致性: batch_ids 无重复')
  }
  out.push('\n[PASS] VALIDATE-WORKFLOW-ARGS PASSED — 可安全透传给 Workflow')
  return 0
}

function cmdRecallCheck(args: PipelineArgs, cwd: string, out: Out): number {
  const config = cfgMod.loadConfig(args.config || null, cwd)
  const projectId = pyStr(config._project_id ?? '')
  const prdPath = args.prd || prdFullPath(config, projectId)
  const claimsPath = args.claims || pyStr(config.golden_claims ?? '') || 'project/config/golden-claims.yaml'
  const reportPath = args.report || join(pyStr(config.extracted_dir ?? ''), 'recall-report.json')
  const summary = recallCheckMod.runRecallCheck(prdPath, claimsPath, reportPath, cwd, out)
  const gateDir = resolve(cwd, join(pyStr(config.extracted_dir ?? ''), verifierMod.GATE_RESULTS_DIRNAME))
  mkdirSync(gateDir, { recursive: true })
  const envelope = {
    generated_at: partialIo.nowTs(),
    passed: Number(summary.miss ?? 0) === 0,
    claims_total: summary.claims_total,
    hit: summary.hit,
    miss: summary.miss,
    waived: summary.waived,
    recall_rate: summary.recall_rate,
    misses: summary.misses,
    prd_path: prdPath,
    claims_path: claimsPath,
  }
  const envDisplay = join(pyStr(config.extracted_dir ?? ''), verifierMod.GATE_RESULTS_DIRNAME, 'recall.json')
  writeFileSync(resolve(cwd, envDisplay), jsonDumps(envelope, 2), 'utf8')
  out.push('  → gate-results/recall.json 已保存（供 sign-off P3 消费）')
  if (Number(summary.miss ?? 0) > 0 && args.noStrict !== true) return 1
  return 0
}

function cmdSourceRecallGate(args: PipelineArgs, cwd: string, out: Out): number {
  const config = cfgMod.loadConfig(args.config || null, cwd)
  const projectId = pyStr(config._project_id ?? '')
  const prdPath = args.prd || prdFullPath(config, projectId)
  const reportPath = args.report || join(pyStr(config.extracted_dir ?? ''), 'source-recall-gate.json')
  if (!existsSync(resolve(cwd, prdPath)) || !statSync(resolve(cwd, prdPath)).isFile()) {
    out.push(`[FAIL][U-10] PRD 不存在: ${prdPath}`)
    return 2
  }
  out.push('='.repeat(60))
  out.push('Source Recall Gate (U-10) -- 源文需求句 → PRD 正向覆盖 + 描述雷同检测')
  out.push('='.repeat(60))
  const parsedDir = args.parsedDir || pyStr(config.parsed_dir ?? '')
  const r = sourceRecallGateMod.runSourceRecallGate(
    config, resolve(cwd, prdPath), resolve(cwd, reportPath), resolve(cwd, parsedDir), args.noStrict !== true,
  )
  out.push(`  源文需求句: ${pyStr(r.total_sentences)} | 已覆盖: ${pyStr(r.covered)} | 未覆盖: ${pyStr(r.uncovered_count)} | 描述雷同组: ${pyStr(r.dup_desc_count)}`)
  for (const uRaw of asArray(r.uncovered_sample).slice(0, 8)) {
    const u = asRecord(uRaw)
    out.push(`    [漏] ${pyStr(u.sid)}: ${pyStr(u.text).slice(0, 60)} ← 缺 ${pyRepr(asArray(u.miss_tokens).slice(0, 3))}`)
  }
  for (const dRaw of asArray(r.dup_desc_sample).slice(0, 5)) {
    const d = asRecord(dRaw)
    out.push(`    [雷同] ${pyStr(d.base_id)}: ${pyStr(d.rows)} 行同描述`)
  }
  out.push(`  -> ${reportPath}`)
  const gatePass = pyTruthy(r.passed_strict) || args.noStrict === true
  if (args.noStrict === true && !pyTruthy(r.passed_strict)) out.push('  [--no-strict] 降级 WARNING（不阻断）')
  out.push(`  [${gatePass ? 'PASS' : 'FAIL'}]`)
  return gatePass ? 0 : 1
}

function cmdDiff(args: PipelineArgs, cwd: string, out: Out): number {
  const config = cfgMod.loadConfig(args.config || null, cwd)
  const baseline = args.baseline || pyStr(config.prd_baseline ?? '')
  const prd = args.prd || prdFullPath(config)
  out.push('='.repeat(60))
  out.push('PRD Analysis -- Diff (PRD vs Baseline)')
  out.push('='.repeat(60))
  out.push(`  PRD:      ${prd}`)
  out.push(`  Baseline: ${baseline || '(未配置 prd_baseline, 跳过)'}`)
  if (!baseline || !existsSync(resolve(cwd, baseline))) {
    out.push('\n[WARN] 未配置或找不到基线快照 — 建议: 定版后保存 prd_baseline 供下次差分。')
    out.push('       配置 config.prd_baseline 指向上次定版 PRD（如 prd-xxx.md.bak）。')
    return 0
  }
  const prdText = readUtf8(resolve(cwd, prd), true)
  const result = verifierMod._gq14_baseline_diff(prdText, baseline, cwd)
  out.push(`\n  基线存在: ${pyStr(result.has_baseline)}`)
  out.push(`  DRIFT(条目数差):       ${pyStr(result.DRIFT)}`)
  out.push(`  MISSING(基线有新版无):  ${pyStr(result.MISSING)}`)
  out.push(`  VALUE-SHIFT(同ID值变): ${pyStr(result.VALUE_SHIFT)} ${pyRepr(result._shift_ids ?? [])}`)
  const saveSnap = (): void => {
    const snapshotDisplay = args.saveBaseline || baseline
    const snapshotAbs = resolve(cwd, snapshotDisplay)
    mkdirSync(dirname(snapshotAbs), { recursive: true })
    copyFileSync(resolve(cwd, prd), snapshotAbs)
    out.push(`\n[SAVE] 已将当前 PRD 保存为新基线: ${snapshotDisplay}`)
  }
  if (Number(result.MISSING ?? 0) > 0 || Number(result.VALUE_SHIFT ?? 0) > 0) {
    out.push('\n[GATE] 存在条目删减或值变化 — 定版前需人工确认以下变更是否预期:')
    out.push('       确认后回填 A.4 ADL 或走变更管理。')
    out.push('       确认完成可用 `--save-baseline` 将当前 PRD 保存为新基线。')
    if (args.saveBaseline) saveSnap()
    return 1
  }
  if (args.saveBaseline) saveSnap()
  out.push('\n[PASS] 与基线无条目删减/值变化差异')
  return 0
}

function checkDisabledScope(prdPath: string, mergedPath: string, disabledDomains: ReadonlySet<string>, cwd: string): string[] {
  const issues: string[] = []
  for (const path of [mergedPath, prdPath]) {
    const p = resolve(cwd, path)
    if (!existsSync(p)) continue
    let text: string
    try {
      text = readUtf8(p)
    } catch (_error) {
      continue
    }
    const seen = new Set<string>()
    for (const m of text.matchAll(/fingerprint:\s*"?(F:([A-Z0-9]+))/g)) {
      const fp = m[1] ?? ''
      const domain = m[2] ?? ''
      if (disabledDomains.has(domain) && !seen.has(fp)) {
        seen.add(fp)
        issues.push(`[scope] disabled 域 ${fp} 出现在 ${posixBasename(path)}（项目 scope 禁用，见 yxspec.json）`)
      }
    }
  }
  return issues
}

function checkRequirementSource(
  prdPath: string,
  sourceCatalogPath: string,
  sourceTypes: readonly string[],
  cwd: string,
): string[] {
  let cat: unknown = null
  try {
    if (sourceCatalogPath && existsSync(resolve(cwd, sourceCatalogPath))) cat = loadYaml(readUtf8(resolve(cwd, sourceCatalogPath)))
  } catch (_error) {
    cat = null
  }
  const reqTokens: string[] = []
  if (isRecord(cat)) {
    for (const entRaw of asArray(cat.source_priority_order)) {
      const ent = asRecord(entRaw)
      if (sourceTypes.includes(pyStr(ent.type ?? ''))) {
        for (const g of asArray(ent.globs)) {
          const tok = pyStr(g).replaceAll('*', '').trim()
          if (tok) reqTokens.push(tok)
        }
      }
    }
  }
  if (reqTokens.length === 0) return []
  const p = resolve(cwd, prdPath)
  if (!existsSync(p)) return []
  let text: string
  try {
    text = readUtf8(p)
  } catch (_error) {
    return []
  }
  const issues: string[] = []
  for (const line of text.split(/\r?\n/)) {
    const m = /^\|\s*(REQ-[FPHMTR]-\d+)\s*\|/.exec(line)
    if (m === null) continue
    if (!reqTokens.some(tok => line.includes(tok))) {
      issues.push(`[scope] ${m[1] ?? ''} 无需求源背书（仅协议/内部资料来源；须裁决：映射到需求源要求→降为其细节，映射不上→CLQ/OI）`)
    }
  }
  return issues
}

function checkEnumAuthority(prdPath: string, sourceCatalogPath: string, cwd: string): string[] {
  let cat: unknown = null
  try {
    if (sourceCatalogPath && existsSync(resolve(cwd, sourceCatalogPath))) cat = loadYaml(readUtf8(resolve(cwd, sourceCatalogPath)))
  } catch (_error) {
    cat = null
  }
  const doms = isRecord(cat) ? cat.enum_authority : null
  if (!pyTruthy(doms)) return []
  const p = resolve(cwd, prdPath)
  if (!existsSync(p)) return []
  let text: string
  try {
    text = readUtf8(p)
  } catch (_error) {
    return []
  }
  const sentinels = new Set(['FFFFFFFF', 'FFFFFFFE', 'FFFFFFFD'])
  const issues: string[] = []
  for (const domRaw of asArray(doms)) {
    const dom = asRecord(domRaw)
    const dname = pyStr(dom.domain ?? '?')
    const auth = pyStr(dom.authority ?? '')
    for (const tokRaw of asArray(dom.forbidden_tokens)) {
      const tok = pyStr(tokRaw)
      const n = text.split(tok).length - 1
      if (n > 0) issues.push(`[scope] 枚举越界：${dname} 出现非权威项「${tok}」×${n}（权威=${auth}）`)
    }
    const allow = new Set(asArray(dom.authority_codes).map(c => pyStr(c).toUpperCase()))
    if (allow.size > 0) {
      for (const m of text.matchAll(/\bF[0-9A-F]{7}\b/g)) {
        const code = m[0].toUpperCase()
        if (allow.has(code) || sentinels.has(code)) continue
        issues.push(`[scope] 枚举越界：${dname} 出现非权威故障码 ${code}（权威=${auth}）`)
      }
    }
  }
  return [...new Set(issues)]
}

function cmdExtractFile(args: PipelineArgs, cwd: string, out: Out): number {
  const config = cfgMod.loadConfig(args.config || null, cwd)
  const aidx = args.anchorIndex || join(pyStr(config.extracted_dir ?? ''), 'anchor_index.json')
  let hm = ''
  const partialName = posixBasename(args.partial || '')
  const mBid = /partial-extract-(\d+)/.exec(partialName)
  if (mBid !== null) {
    const parentDir = dirname(resolve(cwd, args.partial || ''))
    const hmCandidate = join(dirname(parentDir), 'briefs', `l1-hitmap-${mBid[1] ?? ''}.json`)
    if (existsSync(hmCandidate)) hm = hmCandidate
  }
  let hmRequired = pyTruthy(asRecord(config.verify).l1_hitmap_required)
  if (partialName.includes('-supplement-')) hmRequired = false
  const result = verifierMod.g5Check(args.partial || '', aidx, hm, hmRequired, cwd)
  if (args.json === true) out.push(jsonDumps(result, 2))
  else {
    out.push(pyTruthy(result.passed) ? 'PASS' : 'FAIL')
    for (const err of asArray(result.errors)) out.push(`  - ${pyStr(err)}`)
    const counts = asRecord(result.counts)
    out.push(`  entries=${pyStr(counts.entries)} f_entries=${pyStr(counts.f_entries)} unanchored=${pyStr(counts.unanchored)}`)
    if (pyTruthy(counts.l1_tasks)) {
      out.push(`  l1_tasks=${pyStr(counts.l1_tasks)} l1_skip_rate=${pyStr(counts.l1_skip_rate)}${hm ? '' : '  (hit-map 缺失, C-G5-7 跳过)'}`)
    }
  }
  return pyTruthy(result.passed) ? 0 : 1
}

function cmdVerify(args: PipelineArgs, cwd: string, out: Out): number {
  const config = cfgMod.loadConfig(args.config || null, cwd)
  const projectId = pyStr(config._project_id ?? '')
  const prdPath = args.prd || prdFullPath(config, projectId)
  const mergedPath = args.merged || join(pyStr(config.extracted_dir ?? ''), 'prd-merged.md')
  const reportPath = args.report || join(pyStr(config.extracted_dir ?? ''), `verify-${projectId}.json`)
  out.push('='.repeat(60))
  out.push('PRD Analysis -- Unified Verify (EQ/MQ/GQ/RQ)')
  out.push('='.repeat(60))
  out.push(`  PRD:    ${prdPath}`)
  out.push(`  Merged: ${mergedPath}`)
  const report = verifierMod.verifyAll(config, prdPath, mergedPath, reportPath, cwd, out)
  const disabledDomains = new Set(asArray(asRecord(config.domain_filter).exclude).filter(pyTruthy).map(pyStr))
  if (disabledDomains.size > 0) {
    const width = dirname(resolve(cwd, prdPath)).length + 1
    let mergedForScope = mergedPath
    if (isAbsolute(prdPath)) {
      const relDir = dirname(prdPath).slice(width)
      mergedForScope = join(relDir, basename(mergedPath))
    }
    void mergedForScope
    const scopeIssues = checkDisabledScope(prdPath, mergedPath, disabledDomains, cwd)
    if (scopeIssues.length > 0) {
      const issues = asArray(report.issues)
      report.issues = [...issues, ...scopeIssues]
      const layers = asRecord(report.layers)
      const rq = asRecord(layers.RQ ?? { passed: true, issues: 0, warnings: 0 })
      layers.RQ = rq
      rq.issues = Number(rq.issues ?? 0) + scopeIssues.length
      rq.passed = false
      const summary = asRecord(report.summary)
      summary.total_issues = Number(summary.total_issues ?? 0) + scopeIssues.length
      report.passed = false
      out.push(`  [P0 G1] scope 校验: 发现 ${scopeIssues.length} 个 disabled 域 REQ（项目 scope 禁用）`)
    }
  }
  const sc = asRecord(config.source_corroboration)
  if (pyTruthy(sc.enabled)) {
    const srcIssues = checkRequirementSource(
      prdPath, pyStr(config.source_catalog ?? ''),
      asArray(sc.source_types).length > 0 ? asArray(sc.source_types).map(pyStr) : ['regulatory', 'customer_spec'],
      cwd,
    )
    if (srcIssues.length > 0) {
      const lvl = pyStr(sc.level ?? 'issue').toLowerCase()
      const isWarn = lvl === 'warning'
      const bucket = isWarn ? 'warnings' : 'issues'
      const existing = asArray(report[bucket])
      report[bucket] = [...existing, ...srcIssues]
      const layers = asRecord(report.layers)
      const rq = asRecord(layers.RQ ?? { passed: true, issues: 0, warnings: 0 })
      layers.RQ = rq
      rq[bucket] = Number(rq[bucket] ?? 0) + srcIssues.length
      const summary = asRecord(report.summary)
      const skey = isWarn ? 'total_warnings' : 'total_issues'
      summary[skey] = Number(summary[skey] ?? 0) + srcIssues.length
      if (!isWarn) {
        rq.passed = false
        report.passed = false
      }
      out.push(`  [${isWarn ? 'WARN' : 'P0'}] 来源回指: ${srcIssues.length} 条 REQ 无需求源背书（source_corroboration）`)
    }
  }
  if (pyTruthy(sc.enabled)) {
    const enumIssues = checkEnumAuthority(prdPath, pyStr(config.source_catalog ?? ''), cwd)
    if (enumIssues.length > 0) {
      report.issues = [...asArray(report.issues), ...enumIssues]
      const layers = asRecord(report.layers)
      const rq = asRecord(layers.RQ ?? { passed: true, issues: 0, warnings: 0 })
      layers.RQ = rq
      rq.issues = Number(rq.issues ?? 0) + enumIssues.length
      rq.passed = false
      const summary = asRecord(report.summary)
      summary.total_issues = Number(summary.total_issues ?? 0) + enumIssues.length
      report.passed = false
      out.push(`  [P0] 枚举权威: ${enumIssues.length} 处非权威枚举项（enum_authority）`)
    }
  }
  const extractedDir = pyStr(config.extracted_dir ?? '')
  const partialDir = join(extractedDir, 'partial')
  const briefsDir = join(extractedDir, 'briefs')
  let nLedger = 0
  const partialAbs = resolve(cwd, partialDir)
  if (existsSync(partialAbs) && statSync(partialAbs).isDirectory()) {
    for (const fname of readdirSync(partialAbs).filter(n => n.startsWith('partial-extract-') && n.endsWith('.md')).sort(compareStrings)) {
      const led = verifierMod.collectChannelLedger(resolve(partialAbs, fname))
      const bid = /^partial-extract-(\d+)/.exec(fname)
      if (bid === null) continue
      const skDir = resolve(cwd, join(extractedDir, 'skips'))
      const clqDir = resolve(cwd, join(extractedDir, 'clq'))
      mkdirSync(skDir, { recursive: true })
      mkdirSync(clqDir, { recursive: true })
      writeFileSync(join(skDir, `${bid[1] ?? ''}.json`), jsonDumps({ l1_task_skips: led.l1_task_skips, marginal_match: led.marginal_match }, 1), 'utf8')
      writeFileSync(join(clqDir, `${bid[1] ?? ''}.json`), jsonDumps({ table_row_skips: led.table_row_skips }, 1), 'utf8')
      nLedger += 1
    }
    out.push(`  [UNIF-04] 三通道总账落盘: ${nLedger} 批 -> skips/ + clq/`)
  }
  if (existsSync(resolve(cwd, briefsDir)) && statSync(resolve(cwd, briefsDir)).isDirectory()) {
    const srCfg = asRecord(config.verify)
    const srTh = srCfg.source_recall_threshold !== undefined ? Number(srCfg.source_recall_threshold) : 0.85
    const sr = verifierMod.checkSourceRecall(briefsDir, partialDir, srTh, 50, pyTruthy(srCfg.l1_hitmap_required), cwd)
    const srPath = join(extractedDir, 'source-recall-report.json')
    writeFileSync(resolve(cwd, srPath), jsonDumps(sr, 1), 'utf8')
    const layers = asRecord(report.layers)
    const gq = asRecord(layers.GQ ?? { passed: true, issues: 0, warnings: 0, stats: {} })
    layers.GQ = gq
    const statsGq = asRecord(gq.stats)
    gq.stats = statsGq
    statsGq.source_recall_strong = sr.source_recall_strong
    statsGq.source_recall_all = sr.source_recall_all
    statsGq.source_recall_counts = sr.counts
    statsGq.source_recall_threshold = srTh
    out.push(`  [UNIF-09] source_recall: strong=${pyStr(sr.source_recall_strong)} (threshold=${pyStr(srTh)}, counts=${pyRepr(sr.counts)}) -> ${srPath}`)
    if (!pyTruthy(sr.passed)) {
      const counts = asRecord(sr.counts)
      const msg = `[SRC-RECALL] Strong 需求句召回率 ${pyStr(sr.source_recall_strong)} < ${pyStr(srTh)}`
        + `（处置 ${pyStr(counts.strong_ok)}/${pyStr(counts.strong)}；`
        + '缺口见 source-recall-report.json unresolved_strong）——静默漏提未清零'
      report.warnings = [...asArray(report.warnings), msg]
      gq.warnings = Number(gq.warnings ?? 0) + 1
      const summary = asRecord(report.summary)
      report.summary = summary
      summary.total_warnings = Number(summary.total_warnings ?? 0) + 1
      if (pyTruthy(srCfg.source_recall_fail)) {
        report.issues = [...asArray(report.issues), msg]
        gq.issues = Number(gq.issues ?? 0) + 1
        gq.passed = false
        report.passed = false
        summary.total_issues = Number(summary.total_issues ?? 0) + 1
      }
    }
  }
  const srgCfg = asRecord(asRecord(config.verify).source_recall_gate)
  if (pyTruthy(Object.hasOwn(srgCfg, 'enabled') ? srgCfg.enabled : true)) {
    try {
      const srgStrict = pyTruthy(srgCfg.strict)
      const srgPrd = pyTruthy(srgCfg.prd_path) ? pyStr(srgCfg.prd_path) : (args.prd || '')
      if (srgPrd && existsSync(resolve(cwd, srgPrd)) && statSync(resolve(cwd, srgPrd)).isFile()) {
        const srgConfig: JsonRecord = {
          ...config,
          parsed_dir: resolve(cwd, pyTruthy(config.parsed_dir) ? pyStr(config.parsed_dir) : 'project/inputs/parsed'),
          extracted_dir: resolve(cwd, extractedDir || 'project/inputs/extracted/prd'),
        }
        const srgRes = sourceRecallGateMod.runSourceRecallGate(srgConfig, resolve(cwd, srgPrd), '', '', srgStrict)
        const layers = asRecord(report.layers)
        const gq = asRecord(layers.GQ ?? { passed: true, issues: 0, warnings: 0, stats: {} })
        layers.GQ = gq
        const statsGq = asRecord(gq.stats)
        gq.stats = statsGq
        const uncovered = Number(srgRes.uncovered_count ?? asArray(srgRes.uncovered).length)
        const dup = Number(srgRes.dup_desc_count ?? 0)
        statsGq.source_recall_gate_uncovered = uncovered
        statsGq.source_recall_gate_dup = dup
        statsGq.source_recall_gate_total = srgRes.total_sentences ?? 0
        out.push(`  [U-10] source-recall-gate: total=${pyStr(srgRes.total_sentences ?? 0)} uncovered=${uncovered} dup=${dup} strict=${pyRepr(srgStrict)}`)
        const msgs: string[] = []
        if (uncovered > 0) msgs.push(`[SRC-RECALL-GATE] 源文需求句 ${uncovered} 条未在 PRD 找到覆盖证据（全源文句子级正向召回；清单见 source-recall-gate.json）——静默漏提`)
        if (dup > 0) msgs.push(`[SRC-RECALL-GATE] ${dup} 组同 base ID 描述雷同（-S/N 复制变体拦截，见 source-recall-gate.json dup_desc_sample）`)
        const summary = asRecord(report.summary)
        report.summary = summary
        for (const srgMsg of msgs) {
          if (srgStrict) {
            report.issues = [...asArray(report.issues), srgMsg]
            gq.issues = Number(gq.issues ?? 0) + 1
            gq.passed = false
            report.passed = false
            summary.total_issues = Number(summary.total_issues ?? 0) + 1
          } else {
            report.warnings = [...asArray(report.warnings), srgMsg]
            gq.warnings = Number(gq.warnings ?? 0) + 1
            summary.total_warnings = Number(summary.total_warnings ?? 0) + 1
          }
        }
      }
    } catch (error) {
      report.warnings = [...asArray(report.warnings), `[SRC-RECALL-GATE] 未执行: ${errorMessage(error)}`]
      const summary = asRecord(report.summary)
      report.summary = summary
      summary.total_warnings = Number(summary.total_warnings ?? 0) + 1
    }
  }
  const layersObj = asRecord(report.layers)
  const summaryObj = asRecord(report.summary)
  for (const layerName of ['EQ', 'MQ', 'GQ', 'RQ']) {
    const layer = asRecord(layersObj[layerName])
    const status = pyTruthy(layer.passed) ? '[PASS]' : '[FAIL]'
    out.push(`  ${layerName}: ${status} (issues=${pyStr(layer.issues ?? 0)}, warnings=${pyStr(layer.warnings ?? 0)})`)
  }
  out.push(`\n  总计: ${pyStr(summaryObj.passed)}/${Object.keys(layersObj).length} 层通过, ${pyStr(summaryObj.total_issues)} issues, ${pyStr(summaryObj.total_warnings)} warnings`)
  const envPaths = verifierMod.persistVerifyEnvelopes(report, config, args.config || '', prdPath, mergedPath, [], cwd, out)
  if (envPaths.length > 0) out.push(`  gate-results 信封: ${envPaths.length} 个 -> ${join(extractedDir, 'gate-results')}/`)
  if (pyTruthy(report.passed)) out.push('\n[PASS] VERIFY ALL PASSED')
  else {
    out.push('\n[FAIL] VERIFY FAILED -- 见报告:')
    const issues = asArray(report.issues)
    if (issues.length > 0) {
      for (const issue of issues.slice(0, 10)) out.push(`  - ${pyStr(issue)}`)
      if (issues.length > 10) out.push(`  ... 共 ${issues.length} 个 issues`)
    }
  }
  out.push(`\n  详细报告: ${reportPath}`)
  return pyTruthy(report.passed) ? 0 : 1
}

function cmdSignOff(args: PipelineArgs, cwd: string, out: Out): number {
  const config = cfgMod.loadConfig(args.config || null, cwd)
  const projectId = pyStr(config._project_id ?? '')
  const extractedDir = pyStr(config.extracted_dir ?? '')
  const specsDir = pyTruthy(config.specs_dir) ? pyStr(config.specs_dir) : 'project/specs/prd'
  const gateDir = join(extractedDir, verifierMod.GATE_RESULTS_DIRNAME)
  const prdPath = args.prd || prdFullPath(config, projectId)
  const reportPath = args.report || join(extractedDir, `verify-${projectId}.json`)
  out.push('='.repeat(60))
  out.push('PRD Analysis -- Sign-off Preconditions (P1/P2/P6)')
  out.push('='.repeat(60))
  const loadEnvelope = (gate: string): JsonRecord | null => {
    const p = resolve(cwd, join(gateDir, `${gate}.json`))
    if (!existsSync(p)) return null
    try {
      return asRecord(JSON.parse(readUtf8(p)))
    } catch (error) {
      return { _unreadable: errorMessage(error), path: join(gateDir, `${gate}.json`) }
    }
  }
  const runP1P2 = (): JsonRecord => {
    const gateStates: Record<string, JsonRecord> = {}
    const p1Fail: string[] = []
    const p2Fail: string[] = []
    for (const layer of verifierMod.VERIFY_GATE_LAYERS) {
      const gate = `verify-${layer.toLowerCase()}`
      const env = loadEnvelope(gate)
      if (env === null) {
        gateStates[gate] = { present: false, passed: false, stale_reasons: ['信封缺失（先跑 pipeline.py verify）'] }
        p1Fail.push(gate)
        p2Fail.push(gate)
        continue
      }
      if (pyTruthy(env._unreadable)) {
        gateStates[gate] = { present: true, passed: false, stale_reasons: [`信封不可读: ${pyStr(env._unreadable)}`] }
        p1Fail.push(gate)
        p2Fail.push(gate)
        continue
      }
      const stale = verifierMod.gateStaleReasons(env, config, cwd)
      gateStates[gate] = { present: true, passed: pyTruthy(env.passed), stale_reasons: stale, generated_at: env.generated_at ?? '' }
      if (stale.length > 0) p1Fail.push(gate)
      if (!pyTruthy(env.passed)) p2Fail.push(gate)
    }
    return { gates: gateStates, p1_fail: p1Fail, p2_fail: p2Fail }
  }
  let checks = runP1P2()
  let degraded = false
  if (args.rerun === true && (asArray(checks.p1_fail).length > 0 || asArray(checks.p2_fail).length > 0)) {
    out.push('  [--rerun] 检出失败门，自动重跑 verify（上限 1 次）...')
    const rerunArgs: PipelineArgs = { ...args }
    delete rerunArgs.merged
    delete rerunArgs.report
    cmdVerify(rerunArgs, cwd, [])
    checks = runP1P2()
  }
  let overallOk = false
  let overallNote = '总报告缺失'
  if (existsSync(resolve(cwd, reportPath))) {
    try {
      const ov = asRecord(JSON.parse(readUtf8(resolve(cwd, reportPath))))
      overallOk = pyTruthy(ov.passed)
      overallNote = `passed=${overallOk}`
    } catch (error) {
      overallNote = `总报告不可读: ${errorMessage(error)}`
    }
  }
  if (!overallOk) asArray(checks.p2_fail).push('verify-report')
  const specsAbs = resolve(cwd, specsDir)
  const reviewFiles: string[] = []
  if (existsSync(specsAbs) && statSync(specsAbs).isDirectory()) {
    for (const pat of verifierMod.REVIEW_REPORT_GLOBS) {
      const prefix = pat.replace('*', '')
      const rx = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace('.*', '.*')}$`)
      for (const name of readdirSync(specsAbs)) {
        if (pat.includes('*')) {
          const before = pat.slice(0, pat.indexOf('*'))
          const after = pat.slice(pat.indexOf('*') + 1)
          if (name.startsWith(before) && name.endsWith(after)) reviewFiles.push(join(specsDir, name))
        } else if (rx.test(name)) reviewFiles.push(join(specsDir, name))
      }
    }
  }
  reviewFiles.sort(compareStrings)
  let p6Ok = reviewFiles.length > 0
  let p6Note = reviewFiles.length > 0
    ? `${reviewFiles.length} 份（最新: ${posixBasename(reviewFiles.at(-1) ?? '')}）`
    : `未找到 ${verifierMod.REVIEW_REPORT_GLOBS.join(' / ')}（跑 yxspec-review，stage=sys_elicitation）`
  const [freshOk, freshNote] = p6ReviewFreshness(reviewFiles, prdPath, cwd)
  if (reviewFiles.length > 0 && !freshOk) {
    p6Ok = false
    p6Note += `；${freshNote}`
  }
  const soCfg = asRecord(config.sign_off)
  const qbCfg = asRecord(soCfg.quality_blockers)
  const qbMode = pyStr(qbCfg.mode ?? 'warn').toLowerCase()
  const thresholds = {
    gap_p1p2: toInt(qbCfg.gap_p1p2_max ?? 0, 0),
    unanchored_p1p2: toInt(qbCfg.unanchored_p1p2_max ?? 0, 0),
    suppressed_suspect: toInt(qbCfg.suppressed_suspect_max ?? 0, 0),
    fp_unique: toInt(qbCfg.fp_unique_max ?? 0, 0),
    recall_miss: toInt(qbCfg.recall_miss_max ?? 0, 0),
    fidelity_fail: toInt(qbCfg.fidelity_fail_max ?? 10, 10),
  }
  const p3Blockers: Record<string, string> = {}
  const p3Detail: Record<string, number> = {}
  const gapCounts: Record<string, number> = { P1: 0, P2: 0 }
  try {
    const g = asRecord(JSON.parse(readUtf8(resolve(cwd, join(extractedDir, 'gap_registry.json')))))
    for (const gRaw of asArray(g.gaps)) {
      const sev = pyStr(asRecord(gRaw).severity ?? '')
      if (sev in gapCounts) gapCounts[sev] = (gapCounts[sev] ?? 0) + 1
    }
  } catch (_error) {
    // Missing gap registry counts as zero gaps.
    void _error
  }
  p3Detail.gap_p1p2 = (gapCounts.P1 ?? 0) + (gapCounts.P2 ?? 0)
  if (p3Detail.gap_p1p2 > thresholds.gap_p1p2) p3Blockers.gap_p1p2 = `${p3Detail.gap_p1p2} > ${thresholds.gap_p1p2} (P1=${gapCounts.P1},P2=${gapCounts.P2})`
  const suppressedN = 0
  const suspectAppliedN = 0
  p3Detail.suppressed_suspect = suppressedN
  p3Detail.suspect_applied_legacy = suspectAppliedN
  if (suppressedN > thresholds.suppressed_suspect) p3Blockers.suppressed_suspect = `${suppressedN} > ${thresholds.suppressed_suspect}`
  let fpDupN = 0
  let semDivN = 0
  try {
    const driftP = join(extractedDir, 'merge-drift-report.md')
    if (existsSync(resolve(cwd, driftP))) {
      const d = asRecord(loadYaml(readUtf8(resolve(cwd, driftP))))
      fpDupN = Object.keys(asRecord(d.fp_uniqueness_violations)).length
      semDivN = asArray(d.semantic_divergences).length
    }
  } catch (_error) {
    // Unreadable drift reports count as zero.
    void _error
  }
  p3Detail.fp_unique = fpDupN
  p3Detail.semantic_divergence = semDivN
  if (fpDupN > thresholds.fp_unique) p3Blockers.fp_unique = `${fpDupN} > ${thresholds.fp_unique}`
  let recallMiss = 0
  let recallNote = '无报告（跑 pipeline.py recall-check）'
  try {
    const rc = asRecord(JSON.parse(readUtf8(resolve(cwd, join(gateDir, 'recall.json')))))
    recallMiss = toInt(rc.miss ?? 0, 0)
    recallNote = `recall ${pyStr(rc.recall_rate ?? '?')}% (${pyStr(rc.hit ?? '?')}/${pyStr(rc.claims_total ?? '?')})`
  } catch (_error) {
    // Missing recall report counts as zero misses.
    void _error
  }
  p3Detail.recall_miss = recallMiss
  if (recallMiss > thresholds.recall_miss) p3Blockers.recall_miss = `${recallMiss} > ${thresholds.recall_miss} (${recallNote})`
  let fidelityFail = 0
  try {
    if (existsSync(resolve(cwd, prdPath))) {
      const pt = readUtf8(resolve(cwd, prdPath), true)
      const m = /\|\s*fidelity_check=fail\s*\|\s*(\d+)\s*\|/.exec(pt)
      if (m !== null) fidelityFail = Number.parseInt(m[1] ?? '0', 10)
    }
  } catch (_error) {
    // Missing PRD counts as zero fidelity failures.
  }
  p3Detail.fidelity_fail = fidelityFail
  if (fidelityFail > thresholds.fidelity_fail) p3Blockers.fidelity_fail = `${fidelityFail} > ${thresholds.fidelity_fail}`
  const p3 = { blockers: p3Blockers, detail: p3Detail, thresholds, mode: qbMode }
  const p3Hard = qbMode === 'block' ? Object.keys(p3Blockers).map(k => `p3:${k}`) : []
  if (qbMode === 'block' && Object.keys(p3Blockers).length > 0) out.push(`  [P3][BLOCK] 质量报告超标: ${pyRepr(p3Blockers)}`)
  else if (Object.keys(p3Blockers).length > 0) out.push(`  [P3][WARN] 质量报告超标（warn 模式不阻断，回标阈值后转 block）: ${pyRepr(p3Blockers)}`)
  let p7Escalated = 0
  let p7Note = '无 review 报告'
  if (reviewFiles.length > 0) {
    try {
      const rv = readUtf8(resolve(cwd, reviewFiles.at(-1) ?? ''), true)
      const m = /escalated[^\d]{0,20}(\d+)/i.exec(rv)
      p7Escalated = m !== null ? Number.parseInt(m[1] ?? '0', 10) : 0
      p7Note = `escalated=${p7Escalated}（${posixBasename(reviewFiles.at(-1) ?? '')}）`
    } catch (error) {
      p7Note = `escalated 解析失败: ${errorMessage(error)}`
    }
  }
  const p7Block = p7Escalated > 0
  if (p7Block) out.push(`  [P7][BLOCK] review escalated 未清零：${p7Note}——阻止定稿（U-14，override 不豁免）`)
  const hard = [...new Set([...asArray(checks.p1_fail).map(pyStr), ...asArray(checks.p2_fail).map(pyStr)])].sort(compareStrings)
  if (!p6Ok) hard.push('review-report')
  hard.push(...p3Hard)
  if (p7Block) hard.push('p7:escalated')
  const overridable = hard.filter(h => h !== 'p7:escalated')
  let verdict = hard.length === 0 ? 'ready' : 'blocked'
  if (overridable.length > 0 && args.override && !p7Block) {
    verdict = 'ready-override'
    degraded = true
  }
  const result: JsonRecord = {
    schema: verifierMod.SIGN_OFF_SCHEMA,
    generated_at: partialIo.nowTs(),
    spec_id: projectId,
    checks: {
      p1_input_hash: { passed: asArray(checks.p1_fail).length === 0, failed_gates: checks.p1_fail, gates: checks.gates },
      p2_green: {
        passed: asArray(checks.p2_fail).length === 0, failed_gates: checks.p2_fail,
        verify_report: reportPath, verify_report_note: overallNote,
      },
      p6_review: { passed: p6Ok, note: p6Note, review_reports: reviewFiles.map(f => posixBasename(f)) },
      p7_escalated: { passed: !p7Block, escalated_count: p7Escalated, note: p7Note },
      p3_quality_reports: {
        passed: Object.keys(p3Blockers).length === 0, mode: p3.mode, thresholds: p3.thresholds,
        metrics: p3.detail, blockers: p3.blockers, blocking_enabled: qbMode === 'block',
      },
    },
    verdict,
    degraded,
    override_reason: args.override || '',
    script_sha: verifierMod._script_sha(),
  }
  const outDisplay = join(extractedDir, verifierMod.GATE_RESULTS_DIRNAME, 'sign-off-preconditions.json')
  try {
    const outAbs = resolve(cwd, outDisplay)
    mkdirSync(dirname(outAbs), { recursive: true })
    writeFileSync(outAbs, jsonDumps(result, 2), 'utf8')
  } catch (error) {
    out.push(`[FAIL] sign-off 结果写入失败: ${errorMessage(error)}`)
    return 2
  }
  const p1 = asArray(checks.p1_fail).map(pyStr)
  const p2 = asArray(checks.p2_fail).map(pyStr)
  out.push(`  P1 inputs_hash 自洽: ${p1.length === 0 ? '[PASS]' : `[FAIL] ${p1.join(',')}`}`)
  out.push(`  P2 门禁全绿:        ${p2.length === 0 ? '[PASS]' : `[FAIL] ${p2.join(',')}`} (${overallNote})`)
  out.push(`  P6 审查报告存在:    ${p6Ok ? '[PASS]' : '[FAIL]'} ${p6Note}`)
  for (const [gate, stRaw] of Object.entries(asRecord(checks.gates))) {
    const st = asRecord(stRaw)
    if (asArray(st.stale_reasons).length > 0) out.push(`    - ${gate}: ${asArray(st.stale_reasons).map(pyStr).join('; ')}`)
  }
  if (args.override) out.push(`  [OVERRIDE] ${args.override}`)
  out.push(`\n  verdict: ${verdict}${degraded ? ' (degraded)' : ''}`)
  out.push(`  明细: ${outDisplay}`)
  return verdict === 'ready' || verdict === 'ready-override' ? 0 : 1
}

function extractCheckDomainConsistency(entries: readonly JsonRecord[], anchorUniverse: Record<string, unknown>): string[] {
  const domKws = new Map<string, Set<string>>()
  for (const entRaw of Object.values(anchorUniverse ?? {})) {
    const ent = asRecord(entRaw)
    if (!isRecord(entRaw) || pyTruthy(ent.form_excluded)) continue
    const key = `${pyStr(ent.type_code || '')}\u0000${pyStr(ent.domain || '')}`
    const set = domKws.get(key) ?? new Set<string>()
    for (const k of asArray(ent.keywords)) {
      const s = pyStr(k).trim().toLowerCase()
      if (s) set.add(s)
    }
    domKws.set(key, set)
  }
  const warnings: string[] = []
  for (const e of entries) {
    const aid = entryAnchor(e)
    if (safeAnchor(aid)) continue
    const ent = asRecord(anchorUniverse[aid])
    const tc = pyStr(e._type_code || '') || pyStr(ent.type_code || '')
    const assigned = pyStr(e._domain || '') || pyStr(ent.domain || '')
    if (!tc || !assigned) continue
    const text = `${pyStr(e.title ?? '')} ${pyStr(e.description ?? '')} ${pyStr(e.source_text ?? '')}`.toLowerCase()
    const hits: Array<[string, string, number]> = []
    for (const [key, kws] of domKws) {
      let n = 0
      for (const kw of kws) if (kw && text.includes(kw)) n += 1
      if (n > 0) {
        const [ktc = '', kd = ''] = key.split('\u0000')
        hits.push([ktc, kd, n])
      }
    }
    if (hits.length === 0) continue
    let best: [string, string, number] = hits[0] ?? ['', '', 0]
    for (const h of hits) if (h[2] > best[2]) best = h
    const ownHits = hits.find(h => h[0] === tc && h[1] === assigned)?.[2] ?? 0
    if (ownHits === 0 && best[2] >= 3 && !(best[1] === assigned && best[0] === tc)) {
      warnings.push(`[SUSPECT-MISEXTRACT] ${pyStr(Object.hasOwn(e, 'temp_id') ? e.temp_id : (e.req_id ?? '?'))} anchor=${aid} 域=${assigned} 文本0命中, 但 top域=${best[1]}(${best[2]}) — 疑似泛词误配, 建议人工复核`)
    }
  }
  return warnings
}

function extractCheckValueSources(entries: readonly JsonRecord[], cwd: string): string[] {
  const warnings: string[] = []
  const srcCache = new Map<string, string>()
  for (const e of entries) {
    let df: unknown = e.derived_from ?? []
    if (isRecord(df)) df = [df]
    const srcPaths = asArray(df).filter(isRecord).map(d => pyStr(d.source_path ?? '')).filter(Boolean)
    if (srcPaths.length === 0) continue
    for (const [k, vRaw] of Object.entries(asRecord(e.params))) {
      const val = isRecord(vRaw) ? (vRaw.value ?? '') : vRaw
      const sval = pyStr(val).trim()
      if (!sval || /^[<\[]/.test(sval) || !/\d/.test(sval)) continue
      if (/[\u4e00-\u9fff]/.test(sval) || pyLen(sval) > 20) continue
      let found = false
      for (const sp of srcPaths) {
        if (!srcCache.has(sp)) {
          const p = isAbsolute(sp) || sp.startsWith('project') ? sp : join('project/inputs', sp)
          try {
            srcCache.set(sp, readUtf8(resolve(cwd, p), true).toLowerCase())
          } catch (_error) {
            srcCache.set(sp, '')
          }
        }
        if ((srcCache.get(sp) ?? '').includes(sval.toLowerCase())) {
          found = true
          break
        }
      }
      if (!found) {
        warnings.push(`[INFERENCE] ${pyStr(Object.hasOwn(e, 'temp_id') ? e.temp_id : (e.req_id ?? '?'))} param=${k} value=${sval.slice(0, 25)} 未在 cited 源 ${posixBasename(srcPaths[0] ?? '')} 找到 — 疑似推断/误引, 建议人工复核`)
      }
    }
  }
  return warnings
}

function extractCheckBriefAlignment(partialDir: string, briefsDir: string, cwd: string): string[] {
  const warnings: string[] = []
  if (!existsSync(resolve(cwd, briefsDir)) || !statSync(resolve(cwd, briefsDir)).isDirectory()) return warnings
  const partialDomains = new Map<string, Set<string>>()
  const pAbs = resolve(cwd, partialDir)
  const pFiles = existsSync(pAbs) && statSync(pAbs).isDirectory()
    ? readdirSync(pAbs).filter(n => n.startsWith('partial-extract-') && n.endsWith('.md')).sort(compareStrings)
    : []
  for (const f of pFiles) {
    const bidM = /partial-extract-(\d+)-/.exec(f)
    const bid = bidM !== null ? (bidM[1] ?? '?') : '?'
    const ds = new Set<string>()
    for (const e of partialIo.loadPartialEntries(join(pAbs, f))) {
      const fp = entryAnchor(e)
      if (safeAnchor(fp)) continue
      const mAid = /^[A-Z]-(\d{2})-\d{3}$/.exec(fp)
      if (mAid !== null) ds.add(mAid[1] ?? '')
      else if (fp.includes(':') && fp !== 'UNANCHORED') ds.add(fp.split(':')[1]?.split('-')[0] ?? '')
    }
    const existing = partialDomains.get(bid) ?? new Set<string>()
    for (const d of ds) existing.add(d)
    partialDomains.set(bid, existing)
  }
  const briefDomains = new Map<string, Set<string>>()
  const bAbs = resolve(cwd, briefsDir)
  for (const bf of readdirSync(bAbs).filter(n => n.startsWith('brief-batch-') && n.endsWith('.md')).sort(compareStrings)) {
    const bidM = /brief-batch-(\d+)/.exec(bf)
    const bid = bidM !== null ? (bidM[1] ?? '?') : '?'
    const ds = new Set<string>()
    try {
      for (const line of readUtf8(join(bAbs, bf)).split(/\r?\n/)) {
        const m = /^\|\s*([FPHMTR]):(\d{2})\s*[—-]/.exec(line)
        if (m !== null) ds.add(m[2] ?? '')
        else {
          const m2 = /^\|\s*([FPHMTR]):([A-Z]+)\s*[—-]/.exec(line)
          if (m2 !== null) ds.add(m2[2] ?? '')
        }
      }
    } catch (_error) {
      // Unreadable briefs contribute no predicted domains.
    }
    briefDomains.set(bid, ds)
  }
  for (const [bid, pds] of partialDomains) {
    const bds = briefDomains.get(bid) ?? new Set<string>()
    const extra = [...pds].filter(d => !bds.has(d)).sort(compareStrings)
    if (extra.length > 0) {
      warnings.push(`[BRIEF-DIVERGE] batch ${bid}: partial 提取了 ${extra.length} 个 brief §S2 未预测的域 ${pyRepr(extra)} — L1预筛漏 or worker发现新域, 建议复核`)
    }
  }
  return warnings
}

function extractCheckFNfrMix(entries: readonly JsonRecord[], aidType: Record<string, string> | null = null): string[] {
  const perfKw = ['电压', '电流', '温度', '功耗', '功率', '容量', '阻抗', '灵敏度', '频段']
  const warnings: string[] = []
  for (const e of entries) {
    const aid = entryAnchor(e)
    if ((aidType ?? {})[aid] !== 'F') continue
    const text = `${pyStr(e.title ?? '')} ${pyStr(e.description ?? '')}`
    if (perfKw.some(kw => text.includes(kw)) && /\d/.test(text)) {
      warnings.push(`[F-NFR-REVIEW] ${pyStr(Object.hasOwn(e, 'temp_id') ? e.temp_id : (e.req_id ?? '?'))} anchor=${aid} 含性能语义(电压/电流/温度/功耗+数值) — 可能 P/H 型被误配 F, 建议复核`)
    }
  }
  return warnings
}

function g5ExtractGate(partialDir: string, anchorIndexPath: string, cwd: string): [string[], JsonRecord] {
  const fpSet = new Set<string>()
  const aidxAbs = resolve(cwd, anchorIndexPath)
  if (anchorIndexPath && existsSync(aidxAbs)) {
    try {
      const fpd = asRecord(JSON.parse(readUtf8(aidxAbs)))
      const ents = fpd.entries
      if (isRecord(ents)) for (const k of Object.keys(ents)) fpSet.add(k)
    } catch (_error) {
      // Unreadable anchor index disables membership checks.
      void _error
    }
  }
  const issues: string[] = []
  const stats: JsonRecord = { files: 0, entries: 0, membership_violations: 0, numeric_values: 0, placeholders: 0 }
  const ph = /<[A-Za-z_][A-Za-z0-9_]*>/
  const pAbs = resolve(cwd, partialDir)
  const files = existsSync(pAbs) && statSync(pAbs).isDirectory()
    ? readdirSync(pAbs).filter(n => n.startsWith('partial-extract-') && n.endsWith('.md')).sort(compareStrings)
    : []
  for (const fname of files) {
    let d: unknown
    try {
      d = loadYaml(readUtf8(join(pAbs, fname)))
    } catch (_error) {
      continue
    }
    if (!isRecord(d)) continue
    const entries = asArray(d.entries)
    stats.files = Number(stats.files ?? 0) + 1
    stats.entries = Number(stats.entries ?? 0) + entries.length
    entries.forEach((eRaw, i) => {
      if (!isRecord(eRaw)) return
      const fp = entryAnchor(eRaw)
      if (!safeAnchor(fp) && fpSet.size > 0 && !fpSet.has(fp)) {
        issues.push(`${fname} entries[${i}] '${fp}' 自创锚点（G5-2 非锚点索引成员）`)
        stats.membership_violations = Number(stats.membership_violations ?? 0) + 1
      }
      const params = eRaw.params || {}
      if (isRecord(params)) {
        if (Object.hasOwn(params, 'numeric_values')) {
          issues.push(`${fname} entries[${i}] '${fp}' 含 numeric_values（G5-3 RAW dump）`)
          stats.numeric_values = Number(stats.numeric_values ?? 0) + 1
        }
        for (const [pk, pv] of Object.entries(params)) {
          if (isRecord(pv) && ph.test(pyStr(pv.value ?? ''))) {
            issues.push(`${fname} entries[${i}] '${fp}'.params.${pk} 占位符（G5-4）`)
            stats.placeholders = Number(stats.placeholders ?? 0) + 1
          }
        }
      }
    })
  }
  return [issues, stats]
}

function batchCoverageCheck(args: PipelineArgs, cwd: string, out: Out): JsonRecord | null {
  try {
    const partialDir = args.partialDir
    if (!partialDir || !existsSync(resolve(cwd, partialDir)) || !statSync(resolve(cwd, partialDir)).isDirectory()) return null
    const extractedSources = new Set<string>()
    for (const fname of readdirSync(resolve(cwd, partialDir))) {
      if (!fname.startsWith('partial-extract-') || !fname.endsWith('.md') || fname.includes('-supplement-')) continue
      try {
        const content = readUtf8(join(resolve(cwd, partialDir), fname)).slice(0, 8192)
        for (const m of content.matchAll(/(?:source_file|source_path):\s*"?([^"\n]+)"?\s*$/gm)) extractedSources.add((m[1] ?? '').trim())
        for (const m of content.matchAll(/derived_from:\s*"?([^"\n]+)"?\s*$/gm)) extractedSources.add((m[1] ?? '').trim())
      } catch (_error) {
        continue
      }
    }
    let batchPlanPath = args.batchPlan || ''
    if (!batchPlanPath) {
      const config = cfgMod.loadConfig(args.config || null, cwd)
      batchPlanPath = join(pyStr(config.extracted_dir ?? ''), 'batch-plan.yaml')
    }
    if (!existsSync(resolve(cwd, batchPlanPath))) return null
    const plan = asRecord(loadYaml(readUtf8(resolve(cwd, batchPlanPath))))
    const planned = asArray(plan.batches).map((bRaw) => {
      const b = asRecord(bRaw)
      return { batch_id: b.batch_id ?? '', file_path: pyStr(b.file_path ?? '') }
    })
    const missing = planned.filter(p => ![...extractedSources].some(
      es => es.includes(p.file_path) || es.includes(posixBasename(p.file_path)),
    ))
    const plannedNames = new Set(planned.map(p => posixBasename(p.file_path)))
    const extra: string[] = []
    for (const es of extractedSources) {
      const bn = posixBasename(es)
      if (!plannedNames.has(bn) && ![...plannedNames].some(pp => es.includes(pp))) {
        if (!bn.includes('partial-extract')) extra.push(es)
      }
    }
    return {
      expected_count: planned.length,
      extracted_sources: [...extractedSources].sort(compareStrings),
      missing_sources: missing,
      extra_sources: extra,
    }
  } catch (error) {
    out.push(`  [WARN] [F1] batch-coverage check error: ${errorMessage(error)}`)
    return null
  }
}

function cmdExtractQualityCheck(args: PipelineArgs, cwd: string, out: Out): number {
  const config = cfgMod.loadConfig(args.config || null, cwd)
  let anchorUniverse: Record<string, unknown> = {}
  const aidxQ = resolve(cwd, join(pyStr(config.extracted_dir ?? ''), 'anchor_index.json'))
  if (existsSync(aidxQ)) {
    try {
      anchorUniverse = asRecord(asRecord(JSON.parse(readUtf8(aidxQ))).entries)
    } catch (_error) {
      anchorUniverse = {}
    }
  }
  const aidType: Record<string, string> = {}
  for (const [aid, ent] of Object.entries(anchorUniverse)) if (isRecord(ent)) aidType[aid] = pyStr(ent.type_code || '')
  const partialDir = join(pyStr(config.extracted_dir ?? ''), 'partial')
  const briefsDir = join(pyStr(config.extracted_dir ?? ''), 'briefs')
  const entries: JsonRecord[] = []
  const pAbs = resolve(cwd, partialDir)
  const files = existsSync(pAbs) && statSync(pAbs).isDirectory()
    ? readdirSync(pAbs).filter(n => n.startsWith('partial-extract-') && n.endsWith('.md')).sort(compareStrings)
    : []
  for (const f of files) entries.push(...partialIo.loadPartialEntries(join(pAbs, f)))
  out.push('=== Extract 质量后置检查（advisory，只告警不阻断）===')
  out.push(`  partial 条目: ${entries.length}`)
  const a1 = extractCheckDomainConsistency(entries, anchorUniverse)
  const b = extractCheckValueSources(entries, cwd)
  const d = extractCheckBriefAlignment(partialDir, briefsDir, cwd)
  const ee = extractCheckFNfrMix(entries, aidType)
  for (const w of [...a1, ...b, ...d, ...ee]) out.push(`  ${w}`)
  out.push(`  小结: SUSPECT-MISEXTRACT=${a1.length} | INFERENCE=${b.length} | BRIEF-DIVERGE=${d.length} | F-NFR-REVIEW=${ee.length}`)
  out.push('[PASS] extract-quality-check 完成（advisory）')
  return 0
}

function cmdVerifyPartials(args: PipelineArgs, cwd: string, out: Out): number {
  let workerReports: unknown = null
  if (args.workerReports && existsSync(resolve(cwd, args.workerReports))) {
    try {
      workerReports = JSON.parse(readUtf8(resolve(cwd, args.workerReports)))
    } catch (error) {
      out.push(`[FAIL] worker reports unreadable: ${errorMessage(error)}`)
      return 1
    }
  }
  if (isRecord(workerReports)) {
    let unwrapped: unknown = null
    for (const k of ['results', 'reports', 'blocks', 'data', 'items']) {
      if (Array.isArray(workerReports[k])) {
        unwrapped = workerReports[k]
        break
      }
    }
    if (unwrapped !== null) workerReports = unwrapped
    else {
      out.push('[WARN] worker_reports shape unrecognized: dict without known list key, wrapping as single report')
      workerReports = [workerReports]
    }
  }
  const reports = Array.isArray(workerReports) ? workerReports.filter(isRecord) : null
  const mode = pyStr(args.mode ?? '')
  let result: JsonRecord
  if (mode === 'extract') {
    result = verifierMod.verifyExtractPartials(args.partialDir || '', reports, cwd)
    const stats = asRecord(result.stats)
    out.push(`Extract Partials: files=${pyStr(stats.files ?? 0)}, entries=${pyStr(stats.entries ?? 0)}, unanchored=${pyStr(stats.unanchored ?? 0)}, anchored_rate=${pyPercent(Number(stats.anchored_rate ?? 0), 1)}`)
    for (const w of asArray(result.warnings)) out.push(`\n  [WARN] ${pyStr(w)}`)
    for (const m of asArray(result.mismatch_batches)) out.push(`  MISMATCH: ${pyStr(m)}`)
    const f1 = batchCoverageCheck(args, cwd, out)
    if (f1 !== null) {
      const missing = asArray(f1.missing_sources)
      const extra = asArray(f1.extra_sources)
      if (missing.length > 0) {
        out.push(`\n  [WARN] [F1] ${missing.length} batch-plan source(s) NOT covered by any extract output:`)
        for (const mRaw of missing) {
          const m = asRecord(mRaw)
          out.push(`    - batch ${pyStr(m.batch_id)}: ${posixBasename(pyStr(m.file_path))}`)
        }
        out.push('  → These sources may have ZERO requirement coverage in the final PRD.')
        out.push('  → 建议: 检查对应 Extract Worker 是否被正确派发/参数是否正确。')
        out.push('  → 本检查为 WARNING，不阻塞流程。人工确认后可继续。')
      }
      if (extra.length > 0) {
        out.push(`\n  [INFO] [F1] ${extra.length} extract output(s) have NO matching batch-plan entry:`)
        for (const e of extra) out.push(`    - ${posixBasename(pyStr(e))}`)
      }
      if (missing.length === 0 && extra.length === 0) {
        out.push(`\n  [OK] [F1] batch-coverage: all ${pyStr(f1.expected_count ?? 0)} planned sources covered`)
      }
    }
    const partialDirNorm = (args.partialDir || '').replace(/[\\/]+$/, '') || '.'
    const aidxV = join(dirname(resolve(cwd, partialDirNorm)), 'anchor_index.json')
    const [g5Issues, g5Stats] = g5ExtractGate(args.partialDir || '', aidxV, cwd)
    out.push(`\n  [G5] 确定性门控: files=${pyStr(g5Stats.files)}, entries=${pyStr(g5Stats.entries)} | 自创锚点=${pyStr(g5Stats.membership_violations)}, numeric_values=${pyStr(g5Stats.numeric_values)}, 占位符=${pyStr(g5Stats.placeholders)}`)
    if (g5Issues.length > 0) {
      for (const gi of g5Issues.slice(0, 15)) out.push(`    - ${gi}`)
      if (g5Issues.length > 15) out.push(`    ... 及其余 ${g5Issues.length - 15} 条`)
      out.push('  → G5-2/3/4 违规为 WARNING（自创锚点由 domain-judge 兜底再分类）')
    }
  } else {
    result = verifierMod.verifyGeneratePartials(args.partialDir || '', reports, cwd)
    const stats = asRecord(result.stats)
    out.push(`Generate Partials: blocks=${pyStr(stats.blocks ?? 0)}, rendered=${pyStr(stats.rendered ?? 0)}`)
    for (const e of asArray(result.empty_blocks)) out.push(`  EMPTY: ${pyStr(e)}`)
  }
  const passed = pyTruthy(result.passed)
  out.push(`\n${passed ? '[PASS]' : '[FAIL]'} P5-1 Independent Verification ${passed ? 'PASSED' : 'FAILED'}`)
  if (!passed) {
    for (const issue of asArray(result.issues)) out.push(`  - ${pyStr(issue)}`)
    return 1
  }
  return 0
}

/**
 * Run one PRD pipeline subcommand.
 * @param args - validated subcommand and flags.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const out: string[] = []
  const cwd = ctx.cwd
  let rc = 0
  try {
    switch (args.command) {
      case 'gate': rc = cmdGate(args, cwd, out); break
      case 'build-anchor-index': rc = cmdBuildAnchorIndex(args, cwd, out); break
      case 'gen-batch-plan': rc = cmdGenBatchPlan(args, cwd, out); break
      case 'gen-briefs': rc = cmdGenBriefs(args, cwd, out); break
      case 'merge': rc = cmdMerge(args, cwd, out); break
      case 'supplement-plan': rc = cmdSupplementPlan(args, cwd, out); break
      case 'validate-config': rc = cmdValidateConfig(args, cwd, out); break
      case 'gen-config': rc = cmdGenConfig(args, cwd, out); break
      case 'gen-worker-prompts': rc = cmdGenWorkerPrompts(args, cwd, out); break
      case 'splice-prd': rc = cmdSplicePrd(args, cwd, out); break
      case 'coverage-check':
        rc = coverageCheckMod.cmdCoverageCheck({
          config: args.config ?? null,
          strict: args.strict === true,
          out: args.out ?? null,
        }, cwd, out)
        break
      case 'source-loop-check': rc = cmdSourceLoopCheck(args, cwd, out); break
      case 'judge-prep': rc = cmdJudgePrep(args, cwd, out); break
      case 'pre-gate': rc = cmdPreGate(args, cwd, out); break
      case 'anchor-gen-prep': rc = cmdAnchorGenPrep(args, cwd, out); break
      case 'anchor-gen-apply': rc = cmdAnchorGenApply(args, cwd, out); break
      case 'judge-apply': rc = cmdJudgeApply(args, cwd, out); break
      case 'verify': rc = cmdVerify(args, cwd, out); break
      case 'extract-file': rc = cmdExtractFile(args, cwd, out); break
      case 'sign-off': rc = cmdSignOff(args, cwd, out); break
      case 'verify-partials': rc = cmdVerifyPartials(args, cwd, out); break
      case 'extract-quality-check': rc = cmdExtractQualityCheck(args, cwd, out); break
      case 'validate-workflow-args': rc = cmdValidateWorkflowArgs(args, cwd, out); break
      case 'diff': rc = cmdDiff(args, cwd, out); break
      case 'source-recall-gate': rc = cmdSourceRecallGate(args, cwd, out); break
      case 'recall-check': rc = cmdRecallCheck(args, cwd, out); break
      case 'config-completeness': rc = cmdConfigCompleteness(args, cwd, out); break
      default:
        out.push(`未知子命令: ${pyStr(args.command)}`)
        rc = 1
    }
  } catch (error) {
    out.push(`[ERROR] 命令 '${pyStr(args.command)}' 执行异常: ${errorMessage(error)}`)
    return { exitCode: 1, output: `${out.join('\n')}\n` }
  }
  return { exitCode: rc, output: out.length > 0 ? `${out.join('\n')}\n` : '' }
}

/** Alias of {@link cmdGate} using the original script name. */
export const cmd_gate = cmdGate
/** Alias of {@link cmdBuildAnchorIndex} using the original script name. */
export const cmd_build_anchor_index = cmdBuildAnchorIndex
/** Alias of {@link cmdGenBatchPlan} using the original script name. */
export const cmd_gen_batch_plan = cmdGenBatchPlan
/** Alias of {@link cmdGenBriefs} using the original script name. */
export const cmd_gen_briefs = cmdGenBriefs
/** Alias of {@link cmdMerge} using the original script name. */
export const cmd_merge = cmdMerge
/** Alias of {@link cmdSupplementPlan} using the original script name. */
export const cmd_supplement_plan = cmdSupplementPlan
/** Alias of {@link cmdValidateConfig} using the original script name. */
export const cmd_validate_config = cmdValidateConfig
/** Alias of {@link cmdGenConfig} using the original script name. */
export const cmd_gen_config = cmdGenConfig
/** Alias of {@link cmdGenWorkerPrompts} using the original script name. */
export const cmd_gen_worker_prompts = cmdGenWorkerPrompts
/** Alias of {@link cmdSplicePrd} using the original script name. */
export const cmd_splice_prd = cmdSplicePrd
/** Alias of {@link cmdSourceLoopCheck} using the original script name. */
export const cmd_source_loop_check = cmdSourceLoopCheck
/** Alias of {@link cmdJudgePrep} using the original script name. */
export const cmd_judge_prep = cmdJudgePrep
/** Alias of {@link cmdPreGate} using the original script name. */
export const cmd_pre_gate = cmdPreGate
/** Alias of {@link cmdJudgeApply} using the original script name. */
export const cmd_judge_apply = cmdJudgeApply
/** Alias of {@link cmdAnchorGenPrep} using the original script name. */
export const cmd_anchor_gen_prep = cmdAnchorGenPrep
/** Alias of {@link cmdAnchorGenApply} using the original script name. */
export const cmd_anchor_gen_apply = cmdAnchorGenApply
/** Alias of {@link cmdVerify} using the original script name. */
export const cmd_verify = cmdVerify
/** Alias of {@link cmdExtractFile} using the original script name. */
export const cmd_extract_file = cmdExtractFile
/** Alias of {@link cmdSignOff} using the original script name. */
export const cmd_sign_off = cmdSignOff
/** Alias of {@link cmdVerifyPartials} using the original script name. */
export const cmd_verify_partials = cmdVerifyPartials
/** Alias of {@link cmdExtractQualityCheck} using the original script name. */
export const cmd_extract_quality_check = cmdExtractQualityCheck
/** Alias of {@link cmdValidateWorkflowArgs} using the original script name. */
export const cmd_validate_workflow_args = cmdValidateWorkflowArgs
/** Alias of {@link cmdDiff} using the original script name. */
export const cmd_diff = cmdDiff
/** Alias of {@link cmdSourceRecallGate} using the original script name. */
export const cmd_source_recall_gate = cmdSourceRecallGate
/** Alias of {@link cmdRecallCheck} using the original script name. */
export const cmd_recall_check = cmdRecallCheck
/** Alias of {@link cmdConfigCompleteness} using the original script name. */
export const cmd_config_completeness = cmdConfigCompleteness
/** Alias of {@link genA6YamlSection} using the original script name. */
export const _gen_a6_yaml_section = genA6YamlSection
/** Alias of {@link replaceA6Section} using the original script name. */
export const _replace_a6_section = replaceA6Section
/** Alias of {@link buildFcMapping} using the original script name. */
export const _build_fc_mapping = buildFcMapping
/** Alias of {@link assignFinalReqIds} using the original script name. */
export const _assign_final_req_ids = assignFinalReqIds
/** Alias of {@link sortSec32Blocks} using the original script name. */
export const _sort_sec32_blocks = sortSec32Blocks
/** Alias of {@link checkBlockReadiness} using the original script name. */
export const _check_block_readiness = checkBlockReadiness
/** Alias of {@link postprocessSplice} using the original script name. */
export const _postprocess_splice = postprocessSplice
