/**
 * Deterministic batch scheduling: classify parsed documents, split large
 * files, detect pure data tables, and emit batch-plan.yaml.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/prd-analysis/batch-plan
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, normalize as pathNormalize, relative, resolve } from 'node:path'
import {
  asArray,
  asRecord,
  isRecord,
  jsonDumps,
  nowTimestamp,
  pyRound,
  pyStr,
  pyTruthy,
  readUtf8,
  type JsonRecord,
} from './py-compat.ts'
import { dumpYaml, loadYaml, YamlError } from './yaml-io.ts'
import { loadAnchorTemplates } from './anchor-index.ts'
import { loadParseSummary, nowTs } from './partial-io.ts'

const VERSION_PATTERNS: RegExp[] = [
  /V(\d+(?:\.\d+)*)/i,
  /A(\d+(?:\.\d+)*)/i,
  /GB[ _](\d{4})/,
  /Q\/[A-Z]+ \d+-(\d{4})/,
  /(\d{4})(\d{2})(\d{2})/,
  /(\d{4})-(\d{2})-(\d{2})/,
]

/**
 * Extract a document version token from a filename.
 * @param filename - source filename.
 * @returns version text or empty string.
 */
export function extractVersion(filename: string): string {
  for (const pat of VERSION_PATTERNS.slice(0, 4)) {
    const m = pat.exec(filename)
    if (m !== null) return (m[0] ?? '').replaceAll('_', '')
  }
  return ''
}

/**
 * Extract a normalized date token from a filename.
 * @param filename - source filename.
 * @returns `YYYY-MM-DD` text or empty string.
 */
export function extractDate(filename: string): string {
  for (const pat of VERSION_PATTERNS.slice(4)) {
    const m = pat.exec(filename)
    if (m !== null) {
      const groups = m.slice(1)
      if (groups.length === 3) return `${groups[0]}-${groups[1]}-${groups[2]}`
      if (groups.length === 1) return groups[0] ?? ''
    }
  }
  return ''
}

function countLines(filePath: string): number {
  try {
    const text = readUtf8(filePath, true)
    if (text.length === 0) return 0
    let count = 0
    for (const _ of text.matchAll(/\n/g)) count += 1
    if (!text.endsWith('\n')) count += 1
    return count
  } catch (_error) {
    return 0
  }
}

function fnmatchCase(name: string, pattern: string): boolean {
  let regex = '^'
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i] ?? ''
    if (ch === '*') regex += '.*'
    else if (ch === '?') regex += '.'
    else if (ch === '[') {
      const end = pattern.indexOf(']', i + 1)
      if (end > i) {
        let cls = pattern.slice(i + 1, end)
        if (cls.startsWith('!')) cls = `^${cls.slice(1)}`
        regex += `[${cls}]`
        i = end
      } else {
        regex += '\\['
      }
    } else {
      regex += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&')
    }
  }
  regex += '$'
  return new RegExp(regex, process.platform === 'win32' ? 'i' : '').test(name)
}

/**
 * Classify a document path into source type and value authority.
 * @param filePath - document path.
 * @param sourceCatalog - optional project source-catalog mapping.
 * @returns source type and value authority.
 */
export function classifySource(
  filePath: string,
  sourceCatalog: JsonRecord | null = null,
): [string, string] {
  const pathNorm = filePath.replaceAll('\\', '/')
  const pathLower = pathNorm.toLowerCase()
  if (isRecord(sourceCatalog)) {
    for (const entRaw of asArray(sourceCatalog.source_priority_order)) {
      const ent = asRecord(entRaw)
      for (const gRaw of asArray(ent.globs)) {
        const gNorm = pyStr(gRaw).replaceAll('\\', '/')
        if (gNorm.length > 0
          && (pathNorm.includes(gNorm)
            || fnmatchCase(pathNorm, `*${gNorm}`)
            || fnmatchCase(basename(pathNorm), gNorm))) {
          return [pyStr(ent.type ?? 'unknown'), pyStr(ent.value_authority ?? 'UNKNOWN')]
        }
      }
    }
  }
  if (['gb_', 'gb/', 'gb17761', 'gb/t', '法规', '标准/q'].some(kw => pathLower.includes(kw))) {
    return ['regulatory', 'DEFINITIVE']
  }
  if (['产品规格书', '技术规格书', 'specification'].some(kw => pathLower.includes(kw))) {
    return ['customer_spec', 'PRIMARY']
  }
  if (['协议', 'protocol'].some(kw => pathLower.includes(kw))) {
    return ['development_agreement', 'SECONDARY']
  }
  if (pathLower.includes('企业标准')) return ['enterprise_standard', 'PRIMARY']
  return ['unknown', 'UNKNOWN']
}

const DEFAULT_EXTRACTION_MODE_RULES: Array<{ pattern_keywords: string[]; mode: string }> = [
  { pattern_keywords: ['协议', 'protocol'], mode: 'protocol_behavioral' },
  { pattern_keywords: ['法规', 'gb_', 'gb/t', '标准'], mode: 'regulatory_exact' },
]

/**
 * Select an extraction mode based on project or default keyword rules.
 * @param filePath - document path.
 * @param modeRules - optional project mode rules.
 * @returns extraction mode name.
 */
export function classifyExtractionMode(
  filePath: string,
  modeRules: readonly JsonRecord[] | null = null,
): string {
  const pathLower = filePath.replaceAll('\\', '/').toLowerCase()
  for (const rulesRaw of asArray(modeRules)) {
    const rules = asRecord(rulesRaw)
    for (const kw of asArray(rules.pattern_keywords)) {
      if (pathLower.includes(pyStr(kw).toLowerCase())) {
        return pyStr(rules.mode ?? 'spec_full')
      }
    }
  }
  for (const rules of DEFAULT_EXTRACTION_MODE_RULES) {
    for (const kw of rules.pattern_keywords) {
      if (pathLower.includes(kw)) return rules.mode
    }
  }
  return 'spec_full'
}

function dedupAndSplitDuplicates(
  batches: JsonRecord[],
  maxLinesPerBatch = 1500,
): void {
  const fileIndex = new Map<string, number[]>()
  batches.forEach((b, i) => {
    const fp = pyStr(b.file_path ?? '')
    if (fp) {
      const list = fileIndex.get(fp) ?? []
      list.push(i)
      fileIndex.set(fp, list)
    }
  })
  const replacements = new Map<number, JsonRecord[]>()
  const removeIndices = new Set<number>()
  for (const [fp, indices] of fileIndex) {
    if (indices.length <= 1) continue
    const allFull = indices.every(i => (batches[i]?.line_range ?? null) === null)
    if (!allFull) continue
    const fileName = basename(fp)
    const isProtocol = ['协议', 'MQTT', 'protocol'].some(kw => fileName.includes(kw))
    const first = batches[indices[0] ?? 0] ?? {}
    const totalLines = Number(first.total_lines ?? 0)
    if (isProtocol && totalLines > maxLinesPerBatch) {
      const chunkSize = maxLinesPerBatch
      const newChunks: JsonRecord[] = []
      let prevBid: string | null = null
      for (let start = 1; start <= totalLines; start += chunkSize) {
        const end = Math.min(start + chunkSize - 1, totalLines)
        newChunks.push({
          batch_id: '',
          file_path: fp,
          line_range: `L${start}-${end}`,
          size_kb: pyRound(Number(first.size_kb ?? 0) * (end - start + 1) / totalLines, 1),
          total_lines: end - start + 1,
          prev_batch: prevBid,
          source_type: first.source_type ?? null,
          value_authority: first.value_authority ?? null,
          doc_version: first.doc_version ?? '',
          doc_date: first.doc_date ?? '',
        })
        prevBid = null
      }
      for (const idx of indices.slice(1)) removeIndices.add(idx)
      replacements.set(indices[0] ?? 0, newChunks)
    } else {
      for (const idx of indices.slice(1)) removeIndices.add(idx)
    }
  }
  if (replacements.size === 0 && removeIndices.size === 0) return
  const result: JsonRecord[] = []
  batches.forEach((b, i) => {
    if (removeIndices.has(i)) return
    result.push(b)
    const replacement = replacements.get(i)
    if (replacement !== undefined) result.push(...replacement)
  })
  result.forEach((b, idx) => {
    b.batch_id = String(idx + 1).padStart(2, '0')
  })
  batches.splice(0, batches.length, ...result)
}

const STRUCT_HDR_TOKENS = new Set([
  '字段', '字段名', '名称', '参数', '长度', '字节数', '偏移', '起始字节', '字节', '位', '比特',
  '取值', '取值范围', '值', '说明', '备注', '描述', '单位', '最小', '最大', '分辨率', '系数',
  '偏移量', '精度', '数据类型', '类型', '枚举', '默认值', '序号', '数据长度', '报文',
  'name', 'len', 'length', 'offset', 'byte', 'bit', 'value', 'desc', 'min', 'max',
  'unit', 'scale', 'data', 'type', 'size', 'range', 'default',
])

const BEHAVIOR_WORDS = [
  'SHALL', 'shall', '须', '应', '禁止', '不得', '必须', '支持', '上报', '发送', '接收',
  '处理', '执行', 'TBOX', '终端', '模块', '触发', '告警', '报警', '响应', '请求', '检测',
]

function hdrIsStructural(hdrCells: readonly string[]): boolean {
  const cells = hdrCells.map(c => c.trim().toLowerCase()).filter(c => c.length > 0)
  if (cells.length === 0) return false
  return cells.every(c => [...STRUCT_HDR_TOKENS].some(tok => tok === c || tok.includes(c) || c.includes(tok)))
}

/**
 * Detect pure data-table blocks with structural headers and no behavior verbs.
 * @param lines - document lines.
 * @param minRows - minimum body row count.
 * @returns table block ranges (1-based, inclusive).
 */
export function detectPureDataTables(lines: readonly string[], minRows = 8): JsonRecord[] {
  const skips: JsonRecord[] = []
  let i = 0
  const n = lines.length
  while (i < n) {
    if ((lines[i] ?? '').trimStart().startsWith('|')) {
      let j = i
      while (j < n && (lines[j] ?? '').trimStart().startsWith('|')) j += 1
      const block = lines.slice(i, j)
      const body = block.length > 2 ? block.slice(2) : []
      if (body.length >= minRows && block.length >= 3) {
        const hdrCells = (block[0] ?? '').trim().replace(/^\|+/, '').replace(/\|+$/, '').split('|')
        if (hdrIsStructural(hdrCells)) {
          const blob = body.join('\n')
          if (!BEHAVIOR_WORDS.some(w => blob.includes(w))) {
            skips.push({
              start: i + 1,
              end: j,
              header: (block[0] ?? '').trim().slice(0, 60),
              rows: body.length,
            })
          }
        }
      }
      i = j
    } else {
      i += 1
    }
  }
  return skips
}

function sha256Of(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function listFilesRecursive(dir: string): string[] {
  const out: string[] = []
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) out.push(full)
    }
  }
  walk(dir)
  return out
}

/**
 * Relocate a parsed file whose registered path no longer exists, by filename
 * and optional sha256 match.
 * @param parsedDir - parsed directory.
 * @param entry - parsed summary row.
 * @param cwd - workspace root for relative paths.
 * @returns existing path in the same relative/absolute form, or null.
 */
export function relocateParsedFile(
  parsedDir: string,
  entry: JsonRecord,
  cwd = '.',
): string | null {
  const fname = basename(pyStr(entry.parsed_path || ''))
  if (!fname) return null
  const baseAbs = resolve(cwd, parsedDir)
  if (!existsSync(baseAbs) || !statSync(baseAbs).isDirectory()) return null
  const hits = listFilesRecursive(baseAbs).filter(p => basename(p) === fname).sort()
  if (hits.length === 0) return null
  const display = (p: string): string => (isAbsolute(parsedDir) ? p : relative(cwd, p))
  if (hits.length === 1) return display(hits[0] ?? '')
  const sha = pyStr(entry.sha256 || '').toLowerCase()
  if (sha) {
    for (const p of hits) {
      try {
        if (sha256Of(p).toLowerCase() === sha) return display(p)
      } catch (_error) {
        continue
      }
    }
  }
  return null
}

const PIPELINE_CONFIG_PATH = 'project/inputs/clarify/prd/prd-pipeline-config.yaml'

function loadPipelineConfig(cwd: string): JsonRecord {
  const p = resolve(cwd, PIPELINE_CONFIG_PATH)
  if (!existsSync(p)) return {}
  try {
    const parsed = loadYaml(readUtf8(p))
    return parsed ? asRecord(parsed) : {}
  } catch (_error) {
    return {}
  }
}

function tryProjectId(cwd: string): unknown {
  try {
    const data = asRecord(JSON.parse(readUtf8(resolve(cwd, 'project/config/yxspec.json'))))
    return Object.hasOwn(data, 'spec_id') ? data.spec_id : 'PRJ-PENDING'
  } catch (_error) {
    return 'PRJ-PENDING'
  }
}

function tryCustomerName(cwd: string): unknown {
  const v = loadPipelineConfig(cwd).customer_name
  return pyTruthy(v) ? v : '[CUSTOMER-PENDING]'
}

function tryProductName(cwd: string): unknown {
  const v = loadPipelineConfig(cwd).project_name
  return pyTruthy(v) ? v : '[NAME-PENDING]'
}

function tryProductModel(cwd: string): unknown {
  const cfg = loadPipelineConfig(cwd)
  const v = pyTruthy(cfg.product_model) ? cfg.product_model : cfg.product_type
  return pyTruthy(v) ? v : '[MODEL-PENDING]'
}

function tryParentDoc(cwd: string): unknown {
  const v = loadPipelineConfig(cwd).parent_doc
  return pyTruthy(v) ? v : '[PARENT-DOC-PENDING]'
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * Deterministically generate batch-plan.yaml from parse-summary.md.
 * @param parseSummaryPath - parse-summary.md path.
 * @param anchorTemplatesDir - anchor template directory.
 * @param productType - product form family.
 * @param parsedDir - parsed directory.
 * @param outPath - output batch-plan.yaml path.
 * @param maxLinesPerBatch - maximum lines per batch.
 * @param sourceCatalogPath - optional source-catalog path.
 * @param skipDataTables - enable pure data-table pre-skipping.
 * @param modeRules - optional extraction-mode rules.
 * @param cwd - workspace root for relative paths.
 * @param outputLines - optional collector for printed output.
 * @returns batch-plan document.
 */
export function genBatchPlan(
  parseSummaryPath: string,
  anchorTemplatesDir: string,
  productType: string,
  parsedDir: string,
  outPath: string,
  maxLinesPerBatch = 1500,
  sourceCatalogPath: string | null = null,
  skipDataTables = false,
  modeRules: readonly JsonRecord[] | null = null,
  cwd = '.',
  outputLines: string[] | null = null,
): JsonRecord {
  const [anchorIdx, , domains] = loadAnchorTemplates(resolve(cwd, anchorTemplatesDir), productType)
  const files = loadParseSummary(resolve(cwd, parseSummaryPath))
  if (files.length === 0) throw new Error(`parse-summary 无有效 .md 文件：${parseSummaryPath}`)

  let sourceCatalog: JsonRecord | null = null
  if (sourceCatalogPath && existsSync(resolve(cwd, sourceCatalogPath))) {
    try {
      sourceCatalog = asRecord(loadYaml(readUtf8(resolve(cwd, sourceCatalogPath))))
    } catch (error) {
      if (error instanceof YamlError) sourceCatalog = null
      else throw error
    }
  }

  const batches: JsonRecord[] = []
  let batchId = 1
  const relocatedFiles: JsonRecord[] = []
  const skippedFiles: JsonRecord[] = []
  const resolvedPaths: string[] = []

  const sortedFiles = [...files].sort((a, b) => Number(b.size_kb ?? 0) - Number(a.size_kb ?? 0))
  for (const f of sortedFiles) {
    let parsedFull = join(parsedDir, pyStr(f.parsed_path ?? ''))
    if (!existsSync(resolve(cwd, parsedFull))) {
      const relocated = relocateParsedFile(parsedDir, f, cwd)
      if (relocated !== null) {
        relocatedFiles.push({
          registered_path: f.parsed_path ?? '',
          actual_path: relocated,
          file_name: basename(pyStr(f.parsed_path ?? '')),
        })
        parsedFull = relocated
      } else {
        skippedFiles.push({
          raw_path: f.raw_path ?? '',
          parsed_path: f.parsed_path ?? '',
          sha256: f.sha256 ?? '',
          reason: 'path-not-found-and-relocate-failed',
        })
        continue
      }
    }
    const totalLines = countLines(resolve(cwd, parsedFull))
    resolvedPaths.push(pathNormalize(parsedFull))
    const fileName = basename(pyStr(f.parsed_path ?? ''))
    const [sourceType, valueAuthority] = classifySource(parsedFull, sourceCatalog)
    const extractionMode = classifyExtractionMode(parsedFull, modeRules)
    const docVersion = extractVersion(fileName)
    const docDate = extractDate(fileName)
    if (totalLines <= maxLinesPerBatch) {
      batches.push({
        batch_id: pad2(batchId),
        file_path: parsedFull,
        line_range: null,
        size_kb: f.size_kb ?? null,
        total_lines: totalLines,
        prev_batch: null,
        source_type: sourceType,
        extraction_mode: extractionMode,
        value_authority: valueAuthority,
        doc_version: docVersion,
        doc_date: docDate,
      })
      batchId += 1
    } else {
      let prevBid: string | null = null
      for (let start = 1; start <= totalLines; start += maxLinesPerBatch) {
        const end = Math.min(start + maxLinesPerBatch - 1, totalLines)
        const curBid = pad2(batchId)
        batches.push({
          batch_id: curBid,
          file_path: parsedFull,
          line_range: `L${start}-${end}`,
          size_kb: pyRound(Number(f.size_kb ?? 0) * (end - start + 1) / totalLines, 1),
          total_lines: end - start + 1,
          prev_batch: prevBid,
          source_type: sourceType,
          extraction_mode: extractionMode,
          value_authority: valueAuthority,
          doc_version: docVersion,
          doc_date: docDate,
        })
        prevBid = curBid
        batchId += 1
      }
    }
  }

  dedupAndSplitDuplicates(batches, maxLinesPerBatch)

  const numbering: Record<string, Record<string, JsonRecord>> = {}
  const typeOrder = ['F', 'P', 'H', 'M', 'T', 'R']
  for (const tc of typeOrder) {
    const tcDomains = domains.filter(d => d.type_code === tc)
    if (tcDomains.length === 0) continue
    numbering[tc] = {}
    const sorted = [...tcDomains].sort((a, b) => compareStrings(pyStr(a.domain_code), pyStr(b.domain_code)))
    for (const d of sorted) {
      const fc = pyStr(d.domain_code)
      const anchorsCount = Object.values(anchorIdx)
        .filter(e => e.type_code === tc && e.domain === d.domain_code).length
      const est = Math.max(1, Math.trunc(anchorsCount * 0.8))
      numbering[tc][`${pyStr(d.domain_code)}(fc=${fc})`] = {
        anchors_count: anchorsCount,
        estimated: est,
        range: `REQ-${tc}-${fc}0001~${String(est).padStart(4, '0')}`,
      }
    }
  }
  let totalEstimated = 0
  for (const tcData of Object.values(numbering)) {
    for (const v of Object.values(tcData)) totalEstimated += Number(v.estimated ?? 0)
  }

  const lines = outputLines ?? []
  if (skipDataTables) {
    for (const b of batches) {
      try {
        const fileLines = readUtf8(resolve(cwd, pyStr(b.file_path ?? '')), true).split('\n')
        let lo = 1
        let hi = fileLines.length
        const range = pyStr(b.line_range ?? '')
        if (range) {
          const m = /^L(\d+)-(\d+)/.exec(range)
          if (m !== null) {
            lo = Number.parseInt(m[1] ?? '0', 10)
            hi = Number.parseInt(m[2] ?? '0', 10)
          }
        }
        const skips = detectPureDataTables(fileLines)
          .filter(s => !(Number(s.end) < lo || Number(s.start) > hi))
        if (skips.length > 0) {
          b.skip_ranges = skips.map(s => `L${pyStr(s.start)}-L${pyStr(s.end)}`)
        }
      } catch (_error) {
        continue
      }
    }
    const skippedReport = batches.filter(b => asArray(b.skip_ranges).length > 0).map(b => ({
      file: b.file_path,
      batch: b.batch_id,
      skip_ranges: b.skip_ranges ?? [],
    }))
    const skPath = join(dirname(outPath), 'extraction_skipped.json')
    mkdirSync(dirname(resolve(cwd, outPath)), { recursive: true })
    writeFileSync(resolve(cwd, skPath), jsonDumps({
      generated_at: nowTs(),
      note: 'R10④ 纯数据表前置剔除清单（可审计；判定=结构字段表头+无行为动词+≥8行）',
      files: skippedReport,
    }, 2), 'utf8')
    lines.push(`  [R10-4] skip_data_tables=ON: ${skippedReport.length}/${batches.length} 批次含剔除段`
      + ` -> ${basename(skPath)}`)
  }

  const batchedPaths = new Set(batches.map(b => pathNormalize(pyStr(b.file_path ?? ''))))
  const missingFromBatch = resolvedPaths.filter(p => !batchedPaths.has(p)).sort(compareStrings)

  const typeSummary: Record<string, JsonRecord> = {}
  for (const tc of typeOrder) {
    if (!(tc in numbering)) continue
    const tcData = numbering[tc] ?? {}
    typeSummary[tc] = {
      domains: Object.keys(tcData).length,
      anchors: Object.values(tcData).reduce((acc, v) => acc + Number(v.anchors_count ?? 0), 0),
      estimated: Object.values(tcData).reduce((acc, v) => acc + Number(v.estimated ?? 0), 0),
    }
  }

  const batchPlan: JsonRecord = {
    anchor_templates: anchorTemplatesDir,
    product_type: productType,
    total_files: files.length,
    batched_file_count: batchedPaths.size,
    relocated_files: relocatedFiles,
    skipped_files: skippedFiles,
    missing_from_batch: missingFromBatch,
    total_batches: batches.length,
    total_estimated: totalEstimated,
    project_meta: {
      customer_name: tryCustomerName(cwd),
      product_name: tryProductName(cwd),
      product_model: tryProductModel(cwd),
      project_id: tryProjectId(cwd),
      author: 'YXSpec PRD V1 Pipeline',
      parent_doc: tryParentDoc(cwd),
    },
    batches,
    numbering,
    type_summary: typeSummary,
    _meta: {
      plan_gate: {
        passed: true,
        checks: {},
        warnings: [],
      },
    },
  }

  const yamlText = dumpYaml(batchPlan, { sortKeys: false })
  const outAbs = resolve(cwd, outPath)
  mkdirSync(dirname(outAbs), { recursive: true })
  writeFileSync(
    outAbs,
    '# PRD Extract Worker 分批调度计划\n'
    + `# 生成时间: ${nowTs()}\n`
    + `# 锚点模板: ${anchorTemplatesDir}（product_type=${productType}）\n\n`
    + yamlText,
    'utf8',
  )
  return batchPlan
}

/** Alias of {@link extractVersion} using the original script name. */
export const _extract_version = extractVersion

/** Alias of {@link extractDate} using the original script name. */
export const _extract_date = extractDate

/** Alias of {@link classifySource} using the original script name. */
export const _classify_source = classifySource

/** Alias of {@link classifyExtractionMode} using the original script name. */
export const _classify_extraction_mode = classifyExtractionMode

/** Alias of {@link detectPureDataTables} using the original script name. */
export const detect_pure_data_tables = detectPureDataTables

/** Alias of {@link genBatchPlan} using the original script name. */
export const gen_batch_plan = genBatchPlan

/**
 * Exported line counter for focused tests.
 * @param filePath - file to count.
 * @returns number of lines in the file.
 */
export function countFileLines(filePath: string): number {
  return countLines(filePath)
}

/** Exposed timestamp helper for sibling modules. */
export const batchNowTimestamp = nowTimestamp
