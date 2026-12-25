/**
 * Render per-TC review result JSON into markdown reports and rollups.
 * @module @deepseek-ai/dsh-yxspec-common-skills/src/scripts/render-json2md
 */

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  displayPosix,
  emitJson,
  isRecord,
  joinPathDisplay,
  pyFixed,
  pyStrList,
  pyText,
  pyTruthy,
  walkFiles,
} from './score-tr-engine.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** A JSON object record. */
type JsonRecord = Record<string, unknown>

/** Dimension metadata keyed by dimension number. */
type DimMap = Record<string, JsonRecord>

/** Loaded dimension metadata. */
interface Dimensions {
  dims: DimMap
  order: string[]
  grade_scores: unknown
  conclusion_order: string[]
}

/** One rendered file entry. */
interface WrittenFile {
  source_rel: string
  rendered: string
  results: string
  tc_count: number
}

/** One row in the cross-file rollup. */
interface RollupRow {
  source_rel: string
  tc_count: number
  dim_avg_mean: number
  score_mean: number
  dist: Record<string, number>
  conclusion_order: string[]
}

/** Result of rendering every file. */
interface RenderResult {
  file_count: number
  rendered_count: number
  tc_count: number
  files: WrittenFile[]
  rollup: string
  mismatch_count: number
  errors: string[]
}

const CHK: Record<string, string> = {
  ref: '1 引用存在性',
  domain: '2 值域合法',
  pre: '3 前置完整',
  reverse: '4 反向覆盖',
  iface: "4' 接口完整(IF)",
  dut: '5 DUT锚定',
  value: '6 数值口径',
  self: '7 注入-断言自洽',
  tr: '8 TR 对照',
}

const NORM: Record<string, string> = {
  pass: '✅',
  '✅': '✅',
  check: '⚠️',
  '⚠️': '⚠️',
  fail: '❌',
  '❌': '❌',
  'n/a': '—',
  'N/A': '—',
  '不适用': '—',
  na: '—',
}

/** Model-facing description of the review report renderer. */
export const description = 'Render per-TC review result JSON into markdown reports, '
  + 'aggregate per-file dimension tables, and write the cross-file rollup and log entry.'

/** Operation parameters mirroring the original `render-json2md.py` CLI flags. */
export const parameters = {
  blocksDir: {
    type: 'string',
    required: true,
    description: 'Block-index directory (index.json + <stem>_blocks.json).',
  },
  resultsDir: {
    type: 'string',
    required: true,
    description: 'Per-TC result directory (<stem>.json).',
  },
  outDir: {
    type: 'string',
    required: true,
    description: 'Rendered output directory (<stem>_rendered.md plus rollup).',
  },
  dimensions: {
    type: 'string',
    required: true,
    description: 'Dimension, weight, grade-score, and conclusion metadata JSON path.',
  },
  rollupName: {
    type: 'string',
    default: 'tc-review-summary.md',
    description: 'Cross-file rollup filename.',
  },
  rollupMinFiles: {
    type: 'integer',
    default: 2,
    description: 'Minimum rendered files before writing the rollup.',
  },
  selfCheck: {
    type: 'integer',
    default: 1,
    description: '1 = run post-render self-checks and exit 2 on mismatch.',
  },
  logFile: {
    type: 'string',
    default: '',
    description: 'JSON log file receiving the render section.',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Get an own field or `undefined`. */
function own(obj: JsonRecord, key: string): unknown {
  return Object.hasOwn(obj, key) ? obj[key] : undefined
}

/** Get an own field formatted like Python `.get(key, fallback)`. */
function fieldText(obj: JsonRecord, key: string, fallback: string): string {
  return Object.hasOwn(obj, key) ? pyText(obj[key]) : fallback
}

/** Load dimension metadata from its JSON source. */
function loadDimensions(path: string): Dimensions {
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
  const data: JsonRecord = isRecord(parsed) ? parsed : {}
  const dims: DimMap = {}
  const rawDims = Array.isArray(data.dims) ? data.dims : []
  for (const item of rawDims) {
    if (!isRecord(item)) continue
    const id = own(item, 'id')
    if (id === undefined || id === null) continue
    dims[pyText(id)] = item
  }
  const order = Object.keys(dims).sort((a, b) => Number(a) - Number(b))
  return {
    dims,
    order,
    grade_scores: own(data, 'grade_scores') ?? {},
    conclusion_order: Array.isArray(data.conclusion_order)
      ? data.conclusion_order.map(item => pyText(item))
      : [],
  }
}

/** Render one TC result block. */
function renderTcBlock(tc: JsonRecord, dims: DimMap, order: string[]): string {
  const lines: string[] = []
  lines.push(`### ${fieldText(tc, 'tc_id', 'TC-?')}\n`)
  const traceRaw = own(tc, 'trace')
  if (pyTruthy(traceRaw)) {
    const trace: JsonRecord = isRecord(traceRaw) ? traceRaw : {}
    lines.push('**原始溯源审查：**')
    lines.push(`**匹配来源**：${fieldText(trace, 'source', '-')}`)
    lines.push(`**原始文档片段**：> ${fieldText(trace, 'location', '-')}：\`${fieldText(trace, 'quote', '-')}\``)
    lines.push(`**判定**：${fieldText(trace, 'verdict', '-')}`)
    lines.push(`**说明**：${fieldText(trace, 'note', '-')}\n`)
  }
  lines.push('**强制检查清单：**\n')
  lines.push('| 检查项 | 结果 |')
  lines.push('|---|---|')
  const checklistRaw = own(tc, 'checklist')
  const checklist: JsonRecord = isRecord(checklistRaw) ? checklistRaw : {}
  for (const [key, name] of Object.entries(CHK)) {
    const value = Object.hasOwn(checklist, key) ? checklist[key] : 'n/a'
    const mark = typeof value === 'string' && Object.hasOwn(NORM, value) ? (NORM[value] ?? '?') : '?'
    lines.push(`| ${name} | ${mark} |`)
  }
  let applicable = 0
  let npass = 0
  for (const key of Object.keys(CHK)) {
    const value = Object.hasOwn(checklist, key) ? checklist[key] : 'n/a'
    const excluded = value === 'n/a' || value === 'N/A' || value === '不适用' || value === 'na'
    if (!excluded) applicable += 1
    if (value === 'pass' || value === '✅') npass += 1
  }
  lines.push(`**检查结论**：${npass}/${applicable} 通过\n`)
  lines.push('**多维度合理性评判（10 维 + 量化评分）：**\n')
  lines.push('| # | 维度 | 等级 | 维度得分 | 依据 | risk_flag |')
  lines.push('|---|---|---|---|---|---|')
  const dimsRaw = own(tc, 'dims')
  const tcDims: JsonRecord = isRecord(dimsRaw) ? dimsRaw : {}
  for (const key of order) {
    const dRaw = Object.hasOwn(tcDims, key) ? tcDims[key] : {}
    const d: JsonRecord = isRecord(dRaw) ? dRaw : {}
    const dim = dims[key]
    const flag = own(d, 'flag')
    lines.push(
      `| ${key} | ${pyText(dim?.name)} | ${fieldText(d, 'grade', '-')} | ${fieldText(d, 'score', '-')} | `
      + `${fieldText(d, 'evidence', '-')} | ${pyTruthy(flag) ? pyText(flag) : '-'} |`,
    )
  }
  const scoreRaw = Object.hasOwn(tc, 'score') ? tc.score : 0
  lines.push(`\n**用例总评分** = ${pyFixed(Number(scoreRaw), 2)} / 100`)
  lines.push(`**质量结论**：${fieldText(tc, 'conclusion', '-')}`)
  const flagsRaw = own(tc, 'risk_flags')
  const flags = Array.isArray(flagsRaw) ? flagsRaw.map(item => pyText(item)) : []
  lines.push(`**测试价值**：${fieldText(tc, 'test_value', '-')} | **risk_flags**：${flags.length > 0 ? flags.join(', ') : '-'}`)
  const issuesRaw = own(tc, 'issues')
  if (pyTruthy(issuesRaw) && Array.isArray(issuesRaw)) {
    lines.push('**问题/缺口**：')
    for (const item of issuesRaw) {
      const issue: JsonRecord = isRecord(item) ? item : {}
      lines.push(`- ${fieldText(issue, 'type', '')}：${fieldText(issue, 'evidence', '')} → ${fieldText(issue, 'fix', '')}`)
    }
  }
  return `${lines.join('\n')}\n`
}

/** Render the per-file aggregate table and conclusion distribution. */
function aggregate(tcs: JsonRecord[], dims: DimMap, order: string[]): string {
  const n = tcs.length
  const dimSum: Record<string, number> = {}
  for (const key of order) dimSum[key] = 0
  for (const tc of tcs) {
    const dimsRaw = own(tc, 'dims')
    const tcDims: JsonRecord = isRecord(dimsRaw) ? dimsRaw : {}
    for (const key of order) {
      const dRaw = Object.hasOwn(tcDims, key) ? tcDims[key] : {}
      const d: JsonRecord = isRecord(dRaw) ? dRaw : {}
      const scoreRaw = Object.hasOwn(d, 'score') ? d.score : 0
      dimSum[key] = (dimSum[key] ?? 0) + (pyTruthy(scoreRaw) ? Number(scoreRaw) : 0)
    }
  }
  let scoreSum = 0
  for (const tc of tcs) {
    const scoreRaw = Object.hasOwn(tc, 'score') ? tc.score : 0
    scoreSum += pyTruthy(scoreRaw) ? Number(scoreRaw) : 0
  }
  const total = n > 0 ? scoreSum / n : 0
  const dist = new Map<string, number>()
  for (const tc of tcs) {
    const conclusion = Object.hasOwn(tc, 'conclusion') ? tc.conclusion : '-'
    const key = pyText(conclusion)
    dist.set(key, (dist.get(key) ?? 0) + 1)
  }
  const lines: string[] = [
    `# 核定清单汇总（本文件 ${n} 条 TC）\n`,
    '| # | 维度 | 权重 wᵢ | 平均分 | 满分 |',
    '|---|---|---|---|---|',
  ]
  for (const key of order) {
    const dim = dims[key]
    const weight = Number(dim?.weight)
    lines.push(
      `| ${key} | ${pyText(dim?.name)} | ${pyFixed(weight, 4)} | `
      + `${pyFixed(n > 0 ? (dimSum[key] ?? 0) / n : 0, 1)} | 100 |`,
    )
  }
  lines.push(`| 合计 | 总平均分 | 1.0000 | **${pyFixed(total, 2)}** | 100 |\n`)
  lines.push(`**质量结论分布**：${[...dist.entries()].map(([key, count]) => `${key} ${count}条`).join(' · ')}`)
  return `${lines.join('\n')}\n`
}

/** Compute the mean of per-dimension average scores for one file. */
function dimAvgMean(tcs: JsonRecord[], order: string[]): number {
  if (tcs.length === 0) return 0
  const perDim: number[] = []
  for (const key of order) {
    let sum = 0
    for (const tc of tcs) {
      const dimsRaw = own(tc, 'dims')
      const tcDims: JsonRecord = isRecord(dimsRaw) ? dimsRaw : {}
      const dRaw = Object.hasOwn(tcDims, key) ? tcDims[key] : {}
      const d: JsonRecord = isRecord(dRaw) ? dRaw : {}
      const scoreRaw = Object.hasOwn(d, 'score') ? d.score : 0
      sum += pyTruthy(scoreRaw) ? Number(scoreRaw) : 0
    }
    perDim.push(sum / tcs.length)
  }
  if (perDim.length === 0) return 0
  return perDim.reduce((sum, value) => sum + value, 0) / perDim.length
}

/** Render the cross-file rollup table. */
function rollup(rows: RollupRow[]): string {
  const totalN = rows.reduce((sum, row) => sum + row.tc_count, 0)
  const order = rows[0]?.conclusion_order ?? []
  const lines: string[] = [
    `# 全部用例质量评分总汇总（共 ${rows.length} 个文件，${totalN} 条 TC）\n`,
    `| 文件 | TC 数 | 平均分 | 总平均分 | ${order.join(' | ')} |`,
    `|---|---|---|---|${'---|'.repeat(order.length)}`,
  ]
  for (const row of rows) {
    const counts = order.map(key => String(row.dist[key] ?? 0)).join(' | ')
    lines.push(
      `| ${row.source_rel} | ${row.tc_count} | ${pyFixed(row.dim_avg_mean, 1)} | `
      + `${pyFixed(row.score_mean, 2)} | ${counts} |`,
    )
  }
  const gScore = totalN > 0
    ? rows.reduce((sum, row) => sum + row.score_mean * row.tc_count, 0) / totalN
    : 0
  const gDim = rows.length > 0
    ? rows.reduce((sum, row) => sum + row.dim_avg_mean, 0) / rows.length
    : 0
  const gCounts = order
    .map(key => String(rows.reduce((sum, row) => sum + (row.dist[key] ?? 0), 0)))
    .join(' | ')
  lines.push(`| 合计 | ${totalN} | ${pyFixed(gDim, 1)} | **${pyFixed(gScore, 2)}** | ${gCounts} |`)
  return `${lines.join('\n')}\n`
}

/** Load block-index file entries, falling back to a recursive scan. */
function loadIndex(blocksDirArg: string, blocksDirAbs: string): Array<{ source_rel: string; blocks_file: string }> {
  const indexAbs = join(blocksDirAbs, 'index.json')
  if (existsSync(indexAbs)) {
    const parsed: unknown = JSON.parse(readFileSync(indexAbs, 'utf8'))
    const data: JsonRecord = isRecord(parsed) ? parsed : {}
    const files = Array.isArray(data.files) ? data.files : []
    return files.filter(isRecord).map((entry) => {
      const sourceRel = own(entry, 'source_rel')
      const blocksFile = own(entry, 'blocks_file')
      return {
        source_rel: pyText(sourceRel),
        blocks_file: pyText(blocksFile),
      }
    })
  }
  const files = walkFiles(blocksDirAbs).filter(file => file.rel.endsWith('_blocks.json'))
  return files.map(file => ({
    source_rel: `${file.rel.slice(0, -'_blocks.json'.length)}.md`,
    blocks_file: joinPathDisplay(blocksDirArg, file.rel),
  }))
}

/** Render every file result and write outputs. */
function renderAll(
  cwd: string,
  blocksDirArg: string,
  resultsDirArg: string,
  outDirArg: string,
  dims: Dimensions,
  rollupName: string,
  rollupMinFiles: number,
  selfCheck: boolean,
): RenderResult {
  const order = dims.order
  const blocksDirAbs = resolve(cwd, blocksDirArg)
  const resultsDirAbs = resolve(cwd, resultsDirArg)
  const outDirAbs = resolve(cwd, outDirArg)
  const files = loadIndex(blocksDirArg, blocksDirAbs)
  const errors: string[] = []
  const written: WrittenFile[] = []
  const rows: RollupRow[] = []
  for (const entry of files) {
    const blocksAbs = resolve(cwd, entry.blocks_file)
    const sourceRel = entry.source_rel
    const relDir = dirname(sourceRel)
    const stem = basename(sourceRel, extname(sourceRel))
    if (!existsSync(blocksAbs)) {
      errors.push(`块索引缺失: ${displayPosix(entry.blocks_file)}`)
      continue
    }
    const payloadRaw: unknown = JSON.parse(readFileSync(blocksAbs, 'utf8'))
    const payload: JsonRecord = isRecord(payloadRaw) ? payloadRaw : {}
    const expectRaw = Object.hasOwn(payload, 'tc_count')
      ? payload.tc_count
      : (Array.isArray(payload.blocks) ? payload.blocks.length : 0)
    const expect = Math.trunc(Number(expectRaw))
    const resRel = relDir === '.' ? `${stem}.json` : `${relDir}/${stem}.json`
    const resAbs = resolve(resultsDirAbs, resRel)
    const resDisplay = joinPathDisplay(resultsDirArg, resRel)
    if (!existsSync(resAbs)) {
      errors.push(`结果文件缺失: ${resDisplay}（该文件 ${expect} 条 TC 未判）`)
      continue
    }
    const tcsRaw: unknown = JSON.parse(readFileSync(resAbs, 'utf8'))
    let tcsList: unknown[]
    if (Array.isArray(tcsRaw)) tcsList = tcsRaw
    else if (isRecord(tcsRaw) && Array.isArray(tcsRaw.results)) tcsList = tcsRaw.results
    else tcsList = []
    const tcs: JsonRecord[] = tcsList.map(item => (isRecord(item) ? item : {}))
    if (tcs.length !== expect) {
      errors.push(`计数不符: ${resDisplay} 有 ${tcs.length} 条 TC，块索引期望 ${expect}`)
    }
    for (const tc of tcs) {
      const dimsRaw = own(tc, 'dims')
      const tcDims: JsonRecord = isRecord(dimsRaw) ? dimsRaw : {}
      const missing = order.filter(key => !pyTruthy(tcDims[key]))
      if (missing.length > 0) {
        const tcId = Object.hasOwn(tc, 'tc_id') ? pyText(tc.tc_id) : '?'
        errors.push(`${tcId}: 10 维不齐（缺 ${pyStrList(missing)}）`)
      }
    }
    const body = tcs.map(tc => renderTcBlock(tc, dims.dims, order)).join('\n')
    const text = `${body}\n${aggregate(tcs, dims.dims, order)}`
    if (selfCheck) {
      const nTrace = text.split('**原始溯源审查：**').length - 1
      const nAgg = text.split('# 核定清单汇总（本文件 ').length - 1
      if (nTrace !== tcs.length) {
        errors.push(`${resDisplay}: 溯源审查块 ${nTrace} 个 ≠ TC ${tcs.length} 条`)
      }
      if (nAgg !== 1) {
        errors.push(`${resDisplay}: 汇总多维评分表 ${nAgg} 张 ≠ 1 张`)
      }
    }
    const dstRel = `${relDir === '.' ? '' : `${relDir}/`}${stem}_rendered.md`
    const dstAbs = resolve(outDirAbs, dstRel)
    const dstDisplay = joinPathDisplay(outDirArg, dstRel)
    mkdirSync(dirname(dstAbs), { recursive: true })
    writeFileSync(dstAbs, text, 'utf8')
    written.push({
      source_rel: sourceRel,
      rendered: dstDisplay,
      results: resDisplay,
      tc_count: tcs.length,
    })
    let scoreSum = 0
    for (const tc of tcs) {
      const scoreRaw = Object.hasOwn(tc, 'score') ? tc.score : 0
      scoreSum += pyTruthy(scoreRaw) ? Number(scoreRaw) : 0
    }
    const distMap = new Map<string, number>()
    for (const tc of tcs) {
      const conclusion = Object.hasOwn(tc, 'conclusion') ? tc.conclusion : '-'
      const key = pyText(conclusion)
      distMap.set(key, (distMap.get(key) ?? 0) + 1)
    }
    rows.push({
      source_rel: sourceRel,
      tc_count: tcs.length,
      dim_avg_mean: dimAvgMean(tcs, order),
      score_mean: tcs.length > 0 ? scoreSum / tcs.length : 0,
      dist: Object.fromEntries(distMap),
      conclusion_order: dims.conclusion_order,
    })
  }
  let rollupFile = ''
  if (rows.length >= Math.max(2, rollupMinFiles)) {
    const rollupAbs = resolve(outDirAbs, rollupName)
    writeFileSync(rollupAbs, rollup(rows), 'utf8')
    rollupFile = joinPathDisplay(outDirArg, rollupName)
  }
  return {
    file_count: files.length,
    rendered_count: written.length,
    tc_count: written.reduce((sum, file) => sum + file.tc_count, 0),
    files: written,
    rollup: rollupFile,
    mismatch_count: errors.length,
    errors,
  }
}

/**
 * Run the TC review report renderer.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured result.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const blocksAbs = resolve(ctx.cwd, args.blocksDir)
  if (!existsSync(blocksAbs) || !statSync(blocksAbs).isDirectory()) {
    return emitJson({ ok: false, error: `blocks_dir not found: ${args.blocksDir}` }, false, 1)
  }
  const resultsAbs = resolve(ctx.cwd, args.resultsDir)
  if (!existsSync(resultsAbs) || !statSync(resultsAbs).isDirectory()) {
    return emitJson({ ok: false, error: `results_dir not found: ${args.resultsDir}` }, false, 1)
  }
  const dimAbs = resolve(ctx.cwd, args.dimensions)
  if (!existsSync(dimAbs)) {
    return emitJson({ ok: false, error: `dimensions not found: ${args.dimensions}` }, false, 1)
  }
  const dims = loadDimensions(dimAbs)
  const outAbs = resolve(ctx.cwd, args.outDir)
  mkdirSync(outAbs, { recursive: true })
  const res = renderAll(
    ctx.cwd,
    args.blocksDir,
    args.resultsDir,
    args.outDir,
    dims,
    args.rollupName ?? 'tc-review-summary.md',
    args.rollupMinFiles ?? 2,
    (args.selfCheck ?? 1) !== 0,
  )
  if (args.logFile !== undefined && args.logFile.length > 0) {
    const logAbs = resolve(ctx.cwd, args.logFile)
    mkdirSync(dirname(logAbs), { recursive: true })
    let log: JsonRecord = {}
    if (existsSync(logAbs)) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(logAbs, 'utf8'))
        if (isRecord(parsed)) log = parsed
      } catch (error) {
        // Malformed or unreadable log files reset to an empty record.
        void error
        log = {}
      }
    }
    log.render = {
      file_count: res.file_count,
      rendered_count: res.rendered_count,
      tc_count: res.tc_count,
      rollup: res.rollup,
      mismatch_count: res.mismatch_count,
      errors: res.errors,
      files: res.files,
    }
    writeFileSync(logAbs, JSON.stringify(log, null, 2), 'utf8')
  }
  const payload: JsonRecord = {
    ok: res.mismatch_count === 0,
    out_dir: displayPosix(args.outDir),
    file_count: res.file_count,
    rendered_count: res.rendered_count,
    tc_count: res.tc_count,
    rollup: res.rollup,
    mismatch_count: res.mismatch_count,
  }
  if (res.errors.length > 0) payload.errors = res.errors.slice(0, 20)
  return emitJson(payload, true, res.mismatch_count > 0 ? 2 : 0)
}
