/**
 * Converted streamlined SQT-DR generator: reads defect-report def-ctx.json,
 * classifies DEFs, builds fix groups, renders SQT-DR markdown, task ledgers,
 * and batch index reports.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/sqt-defect-feedback/generate-sqt-dr
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import {
  asRecord,
  errorMessage,
  formatDateTime,
  formatFixedPy,
  globPaths,
  globUnder,
  isDir,
  isFile,
  isRecord,
  pathExists,
  pathStem,
  posixPath,
  pyJsonCompact,
  pyJsonDumps,
  pyRepr,
  pyStr,
  pyTruthy,
  readText,
  readTextStrict,
  relativePosix,
  resolveAgainst,
  splitLines,
  type JsonRecord,
} from './helpers.ts'
import {
  buildIndexYaml,
  countCiStatusesInDr,
  countDefStatusesInDr,
  rebuildIndexBody,
} from './sqt-defect-lifecycle.ts'

const TBD = 'tbd — 待人工确认'

const DEF_PRIORITY_RANK: Record<string, number> = {
  'P1-Immediate': 4,
  'P2-High': 3,
  'P3-Medium': 2,
  'P4-Low': 1,
}

const VALID_ROOT = new Set(['协议/字段问题', '业务逻辑问题', '测试环境问题', '需求/协议歧义'])
const VALID_IMPACT = new Set(['none', 'stale', 'review_required'])
const VALID_RESP = new Set(['测试用例', '测试脚本', '测试环境', '编码修复', '待确定', 'UF阻塞'])

const SQT_DR_TEMPLATE_SECTIONS = [
  '## 1. 批次概览',
  '## 2. 开发定位视图（fix group）',
  '## 3. 缺陷密度分析',
  '## 4. 需求影响状态表',
  '## 5. 追溯矩阵',
  '## 6. ci 回归计划',
  '## 7. kpi 汇总',
  '## 8. 下一步推荐修复命令',
]
const SQT_DR_NEXT_STEP_SUBSECTIONS = [
  '### 8.1 上游反馈候选命令',
  '### 8.2 app-coding 推荐入口',
  '### 8.3 缺陷生命周期状态更新命令',
  '### 8.4 测试复测与关闭命令',
  '### 8.5 闭环执行顺序',
]

const REPORT_SECTION_ALIASES: Record<string, readonly string[]> = {
  summary: ['§1 缺陷摘要', '缺陷摘要', 'q1'],
  env_version: ['§2 环境与版本', '§3 环境与版本', '环境与版本', '版本'],
  repro: ['§3 复现步骤', '§4 复现步骤', '复现步骤', 'q3', 'q4'],
  evidence: ['§4 证据摘要', '§6 证据摘要', '§6 日志与报文证据', '证据摘要', '日志与报文证据', 'q4', 'q6'],
  initial_location: ['§5 初步定位', '§9 初步定位', '初步定位', '修复建议', 'q5', 'q9'],
  trace_feedback: ['追溯与反馈字段', 'trace feedback', '反馈字段'],
}

const DOMAIN_KEYWORDS: Record<string, readonly string[]> = {
  BLE: ['bt_app', 'ble'],
  ALM: ['alarm'],
  SIF: ['sif'],
  GNSS: ['gnss'],
  MQTT: ['tsp_mqtt', 'mqtt'],
  TSP: ['tsp_mqtt', 'mqtt'],
  CTL: ['ctl'],
  SEC: ['sec'],
  LED: ['led'],
  PWR: ['pwr'],
  OTA: ['ota'],
  SYS: ['sys'],
  NET: ['net'],
}

const TC_ID_DOMAIN_RE = /TC-(?:FUNC|IF)-([A-Z0-9]+)-/i
const TC_ID_SUFFIX = /TC-([A-Z]+)-([A-Z0-9]+)-(\d{3})/i
const DEF_ID_PATTERN = /def-\d{4}-\d{4}/i
const TC_RANGE_RE = /TC-([A-Z]+)-([A-Z0-9]+)-(\d{3})\s*~\s*(\d{3})/i
const DEF_RANGE_RE = /def-\d{4}-(\d{4})\s*~\s*(\d{4})/i
const ENHANCED_CLASS_RE = /判定:\s*.*?(app_code|test_case|test_script|test_env|uncertain|blocked_by_uf)/
const ENHANCED_CONF_RE = /(?:confidence\s*=\s*|置信度\s*)(high|medium|low)/i
// oxlint-disable-next-line @stylistic/max-len
const ENHANCED_ANCHOR_RE = /<!--\s*enhance:begin\s+id=def\.summary\.responsibility\b[^>]*-->([\s\S]*?)<!--\s*enhance:end\s+id=def\.summary\.responsibility\s*-->/g

const STAGE_CMD_OVERRIDES: Record<string, string> = {
  sys_elicitation: '/yxspec:prd-analysis',
}

/** Model-facing description of the SQT-DR generator. */
export const description = 'Generate streamlined SQT-DR markdown from defect-report def-ctx.json '
  + '(single or batch mode), write task ledgers and batch index reports, and return the printed summary.'

/** Operation parameters mirroring the original `generate_sqt_dr.py` flags. */
export const parameters = {
  ctx: {
    type: 'string',
    description: 'def-ctx.json path (single mode).',
  },
  out: {
    type: 'string',
    description: 'sqt-dr output markdown path (single mode).',
  },
  ctxDir: {
    type: 'string',
    description: 'Directory containing per-batch def-ctx.json files (batch mode).',
  },
  ctxFilter: {
    type: 'string',
    description: 'run_id prefix filter for batch mode.',
  },
  outDir: {
    type: 'string',
    description: 'Output directory for per-domain SQT-DR files (batch mode).',
  },
  ciOut: {
    type: 'string',
    description: 'Deprecated; CI regression plan is embedded in sqt-dr section 6.',
  },
  taskFile: {
    type: 'string',
    required: true,
    description: 'task_sqt_defect_feedback.md output path.',
  },
  config: {
    type: 'string',
    description: 'yxspec config path; default project/config/yxspec.json.',
  },
  sqtTc: {
    type: 'array',
    items: { type: 'string' },
    description: 'SQT-TC markdown paths or comma-separated paths.',
  },
  sqtTp: {
    type: 'array',
    items: { type: 'string' },
    description: 'SQT-TP markdown paths or comma-separated paths.',
  },
  sysReq: {
    type: 'array',
    items: { type: 'string' },
    description: 'SYS-REQ markdown paths or comma-separated paths.',
  },
  summary: {
    type: 'array',
    items: { type: 'string' },
    description: 'Accepted compatibility path list (not consumed).',
  },
  specId: {
    type: 'string',
    description: 'Optional spec_id override checked against project config.',
  },
  allowSpecIdOverride: {
    type: 'boolean',
    description: 'Allow --spec-id to differ from project config.',
  },
  overwrite: {
    type: 'boolean',
    description: 'Overwrite existing SQT-DR outputs.',
  },
  dryRun: {
    type: 'boolean',
    description: 'Compute output without writing files.',
  },
  strict: {
    type: 'boolean',
    description: 'Require input docs and valid controlled fields.',
  },
  lifecycleOps: {
    type: 'string',
    description: 'Accepted compatibility path (in-process lifecycle helpers).',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Error representing Python `raise SystemExit(message)`. */
class GenerateExitError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'GenerateExitError'
  }
}

/** Read a record field with Python `dict.get(key, default)` semantics. */
function getOr(record: JsonRecord, key: string, fallback: unknown): unknown {
  return Object.hasOwn(record, key) ? record[key] : fallback
}

/**
 * Convert a value to display text with a fallback for null/empty values.
 * @param value - value input.
 * @param defaultValue - default value input.
 * @returns The result.
 */
export function txt(value: unknown, defaultValue: string = TBD): string {
  if (value === null || value === undefined) return defaultValue
  if (Array.isArray(value)) {
    return value.length > 0 ? value.map(item => pyStr(item)).join(', ') : defaultValue
  }
  if (isRecord(value)) return pyJsonDumps(value)
  const text = pyStr(value).trim()
  return text.length > 0 ? text : defaultValue
}

/**
 * Lowercase text while preserving uppercase hex digits in `0x...` literals.
 * @param value - value input.
 * @returns The result.
 */
export function lowerPreserveHex(value: unknown): string {
  const text = txt(value, '')
  if (!text) return text
  let out = ''
  let last = 0
  for (const match of text.matchAll(/0x[0-9A-Fa-f]+/g)) {
    out += text.slice(last, match.index).toLowerCase()
    out += `0x${match[0].slice(2).toUpperCase()}`
    last = match.index + match[0].length
  }
  out += text.slice(last).toLowerCase()
  return out
}

/**
 * Display text with lowercased prose while preserving hex case.
 * @param value - value input.
 * @param defaultValue - default value input.
 * @returns The result.
 */
export function disp(value: unknown, defaultValue: string = TBD): string {
  if (value === null || value === undefined) return defaultValue
  if (Array.isArray(value)) {
    return value.length > 0
      ? value.map(item => lowerPreserveHex(item)).join(', ')
      : defaultValue
  }
  if (isRecord(value)) return pyJsonDumps(value).toLowerCase()
  const text = pyStr(value).trim()
  return text.length > 0 ? lowerPreserveHex(text) : defaultValue
}

/** Find the nearest ancestor containing both project/ and core/. */
function workspaceRoot(start: string, cwd: string): string | null {
  const absStart = resolveAgainst(cwd, start)
  let current = isDir(absStart) ? absStart : dirname(absStart)
  for (;;) {
    if (pathExists(join(current, 'project')) && pathExists(join(current, 'core'))) return current
    const parent = dirname(current)
    if (parent === current) return null
    current = parent
  }
}

/** Convert a path to a repo-relative posix path when possible. */
function repoRelativePath(path: string, rootHint: string | undefined, cwd: string): string {
  const hint = rootHint ?? path
  const root = workspaceRoot(hint, cwd) ?? workspaceRoot(cwd, cwd)
  if (root !== null) return relativePosix(path, root, cwd)
  return posixPath(path)
}

/** Format a percentage with one decimal; zero denominators yield 0.0%. */
function pct(numerator: number, denominator: number): string {
  return denominator === 0 ? '0.0%' : `${formatFixedPy(numerator * 100.0 / denominator, 1)}%`
}

/**
 * Density value with three decimals or n/a.
 * @param numerator - numerator input.
 * @param denominator - denominator input.
 * @returns The result.
 */
export function densityValue(numerator: number, denominator: number): string {
  return denominator === 0 ? 'n/a' : formatFixedPy(numerator / denominator, 3)
}

/**
 * Density per hundred with one decimal or n/a.
 * @param numerator - numerator input.
 * @param denominator - denominator input.
 * @returns The result.
 */
export function density100(numerator: number, denominator: number): string {
  return denominator === 0 ? 'n/a' : formatFixedPy(numerator * 100.0 / denominator, 1)
}

/**
 * TC category prefix derived from a TC id.
 * @param item - item input.
 * @returns The result.
 */
export function reqCategory(item: JsonRecord): string {
  const tc = lowerPreserveHex(tcIdOf(item)).toUpperCase()
  if (tc.includes('-TC-FUNC-')) return 'FUNC'
  if (tc.includes('-TC-IF-')) return 'IF'
  if (tc.includes('-TC-PERF-')) return 'PERF'
  if (tc.includes('-TC-SAFE-') || tc.includes('-TC-SAF-')) return 'SAFE'
  if (tc.includes('-TC-ENV-')) return 'ENV'
  if (tc.includes('-TC-REG-')) return 'REG'
  return 'unknown'
}

/** Extract the domain token from a TC id. */
function extractTcDomain(tc: string): string | null {
  const match = TC_ID_DOMAIN_RE.exec(tc)
  return match?.[1] ? match[1].toUpperCase() : null
}

/** Pick the best domain-matching real candidate module. */
function domainPreferredModule(item: JsonRecord, realMods: JsonRecord[]): JsonRecord | null {
  const tc = tcIdOf(item)
  const domain = extractTcDomain(tc)
  if (!domain) return null
  const keywords = DOMAIN_KEYWORDS[domain] ?? []
  if (keywords.length === 0) return null
  let best: JsonRecord | null = null
  let bestScore = -1
  for (const mod of realMods) {
    const name = pyStr(getOr(mod, 'module_name', '') || '').toLowerCase()
    const path = pyStr(getOr(mod, 'module_path', '') || '').toLowerCase()
    const mid = pyStr(getOr(mod, 'module_id', '') || '').toLowerCase()
    let score = 0
    for (const keyword of keywords) {
      if (name.includes(keyword)) score += 3
      if (path.includes(keyword)) score += 2
      if (mid.includes(keyword)) score += 1
    }
    if (score > bestScore) {
      bestScore = score
      best = mod
    }
  }
  return bestScore > 0 ? best : null
}

/**
 * Select the primary candidate module for one DEF item.
 * @param item - item input.
 * @returns The result.
 */
export function moduleOf(item: JsonRecord): JsonRecord {
  const rawMods = item['candidate_modules']
  const mods = Array.isArray(rawMods) ? rawMods.filter(isRecord) : []
  if (mods.length > 0) {
    const realMods = mods.filter(
      mod => pyStr(getOr(mod, 'module_id', '') || '').trim().toLowerCase() !== 'mod-unknown',
    )
    if (realMods.length > 0) {
      const preferred = domainPreferredModule(item, realMods)
      if (preferred !== null) {
        const mod: JsonRecord = { ...preferred }
        if (!Object.hasOwn(mod, 'module_path')) {
          mod['module_path'] = pyTruthy(item['module_path']) ? item['module_path'] : TBD
        }
        return mod
      }
    }
    if (realMods.length > 0) {
      const mod: JsonRecord = { ...(realMods[0] ?? {}) }
      if (!Object.hasOwn(mod, 'module_path')) {
        mod['module_path'] = pyTruthy(item['module_path']) ? item['module_path'] : TBD
      }
      return mod
    }
    const mod: JsonRecord = { ...(mods[0] ?? {}) }
    if (!Object.hasOwn(mod, 'module_path')) {
      mod['module_path'] = pyTruthy(item['module_path']) ? item['module_path'] : TBD
    }
    return mod
  }
  return {
    module_id: 'mod-unknown',
    module_name: txt(null),
    module_path: pyTruthy(item['module_path']) ? item['module_path'] : TBD,
  }
}

/**
 * First TC id of an item with a fallback placeholder.
 * @param item - item input.
 * @returns The result.
 */
export function tcIdOf(item: JsonRecord): string {
  const tcIds = item['tc_ids']
  const list = Array.isArray(tcIds) && tcIds.length > 0
    ? tcIds
    : [item['tc_id'] || txt(null)]
  return pyStr(list[0])
}

/** Collect requirement anchors in priority order. */
function reqsOf(item: JsonRecord): string[] {
  const chain = asRecord(item['trace_chain'])
  const ids: string[] = []
  for (const key of ['prd_id', 'sys_req_ids', 'swr_ids', 'derived_requirements']) {
    if (key === 'prd_id') {
      const prd = pyTruthy(chain[key]) ? chain[key] : item[key]
      if (pyTruthy(prd) && !ids.includes(pyStr(prd))) ids.push(pyStr(prd))
    } else {
      const fromChain = chain[key]
      const fromItem = item[key]
      const raw = pyTruthy(fromChain) ? fromChain : (pyTruthy(fromItem) ? fromItem : [])
      if (!Array.isArray(raw)) continue
      for (const rid of raw) {
        if (pyTruthy(rid) && !ids.includes(pyStr(rid))) ids.push(pyStr(rid))
      }
    }
  }
  return ids
}

/**
 * Legacy root-cause token for one Chinese root cause.
 * @param target - target input.
 * @returns The result.
 */
export function legacyFor(target: string): string {
  return {
    业务逻辑问题: 'code',
    '协议/字段问题': 'code',
    测试环境问题: 'environment',
    '需求/协议歧义': 'requirement',
  }[target] ?? 'code'
}

/** Short requirement summary text for diagnostic reasons. */
function reqSummary(item: JsonRecord, limit = 3): string {
  const ids = reqsOf(item)
  if (ids.length === 0) return '未定位到需求锚点（PRD/SYS-REQ/SWR）'
  return ids.slice(0, limit).join(', ')
}

/**
 * Effective requirement impact action for one item.
 * @param item - item input.
 * @returns The result.
 */
export function impactAction(item: JsonRecord): string {
  const trace = pyStr(item['trace_status'] || 'missing')
  const gap = pyStr(item['trace_gap_reason'] || '').trim()
  const target = pyStr(item['target_root_cause'] || '业务逻辑问题')
  const resp = responsibilityOf(item)
  const action = pyStr(asRecord(item['requirement_impact'])['action'] || 'none')
  if (trace === 'partial' || trace === 'missing' || (gap !== '' && gap !== 'n/a')) {
    return 'review_required'
  }
  if (target === '需求/协议歧义') return 'review_required'
  if (resp === '测试用例') return 'review_required'
  return VALID_IMPACT.has(action) ? action : 'none'
}

/**
 * Human-readable reason for one requirement impact action.
 * @param item - item input.
 * @param action - action input.
 * @returns The result.
 */
export function impactReason(item: JsonRecord, action: string): string {
  const impact = asRecord(item['requirement_impact'])
  const rawReason = pyStr(impact['reason'] || '').trim()
  const trace = pyStr(item['trace_status'] || 'missing')
  const gap = pyStr(item['trace_gap_reason'] || '').trim()
  const target = pyStr(item['target_root_cause'] || '业务逻辑问题')
  const resp = responsibilityOf(item)
  const reqText = reqSummary(item)
  if (action === 'stale') {
    return rawReason && !rawReason.includes('未识别')
      ? rawReason
      : `已追溯到 ${reqText}，但证据提示需求/协议/测试期望存在版本漂移或冲突，需上游裁定。`
  }
  if (action === 'review_required') {
    if (trace === 'partial' || trace === 'missing' || (gap !== '' && gap !== 'n/a')) {
      return `需求追溯未完整闭合（trace_status=${trace}，gap=${gap || 'n/a'}），需补齐需求锚点（PRD/TR）后再判定责任。`
    }
    if (target === '需求/协议歧义') {
      return `已追溯到 ${reqText}，但 target_root_cause=需求/协议歧义，需求/协议/验收口径存在歧义，需上游评审。`
    }
    if (resp === '测试用例') {
      return `已追溯到 ${reqText}，但责任分类为 测试用例，需复核 TC 期望、前置条件或验收口径是否与需求一致。`
    }
    return rawReason && !rawReason.includes('未识别')
      ? rawReason
      : `已追溯到 ${reqText}，但证据需要进一步需求/测试口径评审。`
  }
  return `关联需求锚点：${reqText}；trace_status=${trace}。当前失败归类为 ${target}/${resp}，证据指向实现、测试环境或脚本闭环，未触发需求缺失、过期、冲突或验收口径歧义。`
}

/** Whether any candidate path belongs to the app_src tree. */
function hasAppSrcModulePath(item: JsonRecord): boolean {
  const candidates: unknown[] = [item['module_path'], asRecord(item['trace_chain'])['module_path']]
  for (const mod of Array.isArray(item['candidate_modules']) ? item['candidate_modules'] : []) {
    if (isRecord(mod)) candidates.push(mod['module_path'])
  }
  candidates.push(modulePathOf(item))
  return candidates.some(candidate => pyStr(candidate || '').startsWith('project/source/app_src/'))
}

/**
 * Effective responsibility class for one item.
 * @param item - item input.
 * @returns The result.
 */
export function responsibilityOf(item: JsonRecord): string {
  const raw = item['responsibility_class'] || '待确定'
  let value = VALID_RESP.has(pyStr(raw)) ? pyStr(raw) : '待确定'
  if (value === '待确定') {
    if (
      hasAppSrcModulePath(item)
      && !hasRetestBlockingEvidenceGap(item)
      && !isPlatformStateInconsistent(item)
    ) {
      value = '编码修复'
    }
  }
  return value
}

/**
 * Resolve the primary app_src module path for one item.
 * @param item - item input.
 * @returns The result.
 */
export function modulePathOf(item: JsonRecord): string {
  const real = (value: unknown): string | null => {
    const text = pyStr(value || '').trim()
    return text.startsWith('project/source/app_src/') ? text : null
  }
  const bestMod = moduleOf(item)
  let found = real(bestMod['module_path'])
  if (found !== null) return found
  found = real(item['module_path'])
  if (found !== null) return found
  found = real(asRecord(item['trace_chain'])['module_path'])
  if (found !== null) return found
  return TBD
}

/**
 * Display path relative to the workspace root when possible.
 * @param value - value input.
 * @param cwd - cwd input.
 * @returns The result.
 */
export function displayPath(value: unknown, cwd: string): string {
  const raw = txt(value)
  if (raw === TBD) return raw
  return repoRelativePath(raw, cwd, cwd)
}

/** Read spec_id from the project config, throwing on missing values. */
function loadConfigSpecId(configPath: string, cwd: string): string {
  const resolved = resolveAgainst(cwd, configPath)
  if (!isFile(resolved)) {
    throw new GenerateExitError(
      `yxspec config missing: ${configPath} — 请先执行 /yxspec:init 初始化项目配置（spec_id）`,
    )
  }
  const parsed: unknown = JSON.parse(readText(resolved))
  const data = asRecord(parsed)
  const specId = pyStr(data['spec_id'] || '').trim()
  if (!specId) throw new GenerateExitError(`spec_id missing in yxspec config: ${configPath}`)
  return specId
}

/** Validate an optional spec_id override against the config value. */
function validateSpecId(configSpecId: string, cliSpecId: string | undefined, allowOverride: boolean): string {
  if (!cliSpecId) return configSpecId
  const cli = cliSpecId.trim()
  if (cli !== configSpecId && !allowOverride) {
    throw new GenerateExitError(
      `--spec-id (${cli}) differs from project config spec_id (${configSpecId}); `
      + 'use --allow-spec-id-override only for reviewed legacy SQT-DR numbering',
    )
  }
  return cli
}

/** Default config path under the workspace root. */
function defaultConfigPath(outPath: string, cwd: string): string {
  const root = workspaceRoot(outPath, cwd) ?? workspaceRoot(cwd, cwd) ?? cwd
  return join(root, 'project', 'config', 'yxspec.json')
}

/** Default input doc glob under project/specs. */
function defaultDocGlob(outPath: string, subdir: string, pattern: string, cwd: string): string[] {
  const root = workspaceRoot(outPath, cwd) ?? workspaceRoot(cwd, cwd) ?? cwd
  const base = join(root, 'project', 'specs', subdir)
  return globUnder(base, pattern, cwd)
}

/** Split CLI path lists on comma/semicolon and expand globs. */
function splitCliPaths(values: readonly string[] | undefined, cwd: string): string[] {
  const paths: string[] = []
  for (const value of values ?? []) {
    for (const part of value.split(/[,;]/)) {
      const trimmed = part.trim()
      if (!trimmed) continue
      const expanded = /[*?\[]/.test(trimmed) ? globPaths(trimmed, cwd) : []
      if (expanded.length > 0) paths.push(...expanded.sort())
      else paths.push(trimmed)
    }
  }
  return paths
}

/** Validate input documents and return their workspace-relative summary. */
function validateInputDocs(
  outPath: string,
  sqtTcDocs: readonly string[],
  sqtTpDocs: readonly string[],
  sysReqDocs: readonly string[],
  strict: boolean,
  cwd: string,
): JsonRecord {
  const docs: Record<string, readonly string[]> = {
    sqt_tc: sqtTcDocs.length > 0 ? sqtTcDocs : defaultDocGlob(outPath, 'sqt-tc', 'sqt-tc-*.md', cwd),
    sqt_tp: sqtTpDocs.length > 0 ? sqtTpDocs : defaultDocGlob(outPath, 'sqt-tp', 'sqt-tp-*.md', cwd),
    sys_req: sysReqDocs.length > 0 ? sysReqDocs : defaultDocGlob(outPath, 'sys', 'sys-req-*.md', cwd),
  }
  const summary: JsonRecord = {}
  for (const [key, paths] of Object.entries(docs)) {
    const existing = paths.filter(path => isFile(resolveAgainst(cwd, path)))
    summary[key] = existing.map(path => repoRelativePath(path, outPath, cwd))
    if (strict && existing.length === 0) {
      throw new GenerateExitError(`required ${key} docs missing for sqt-dr generation`)
    }
  }
  return summary
}

/** Apply missing-input-doc fallbacks to loaded items. */
function enhanceItemsFromInputDocs(items: JsonRecord[], inputDocs: JsonRecord): void {
  const count = (key: string): number => {
    const value = inputDocs[key]
    return Array.isArray(value) ? value.length : 0
  }
  const sqtTcCount = count('sqt_tc')
  const sqtTpCount = count('sqt_tp')
  const sysReqCount = count('sys_req')
  for (const item of items) {
    if (!Object.hasOwn(item, 'sqt_dr_input_docs')) item['sqt_dr_input_docs'] = inputDocs
    if (sysReqCount === 0 && item['trace_status'] === 'complete') {
      item['trace_status'] = 'partial'
      item['trace_gap_reason'] = 'SYS-REQ 文档未提供（TRC-01 注：SQT 链锚定 PRD，SYS-REQ 为历史兼容检查；现役追溯链 = TC→TR.prd_id）'
    }
    if (sqtTcCount === 0) {
      if (!Object.hasOwn(item, 'requirement_impact')) item['requirement_impact'] = {}
      const impact = asRecord(item['requirement_impact'])
      impact['action'] = 'review_required'
      impact['reason'] = 'SQT-TC 文档未提供，无法复核失败 TC 的预期/实际/验收口径'
    }
    if (sqtTpCount === 0 && item['responsibility_class'] === '测试环境') {
      if (!Object.hasOwn(item, 'requirement_impact')) item['requirement_impact'] = {}
      const impact = asRecord(item['requirement_impact'])
      impact['action'] = 'review_required'
      impact['upstream_stage'] = 'sqt_strategy'
      impact['reason'] = 'SQT-TP 文档未提供，无法复核测试策略、退出准则和环境前置条件'
    }
  }
}

/** Normalize any TC id variant to compact uppercase form. */
function normalizeTcIdForUf(tc: string): string {
  const match = TC_ID_SUFFIX.exec(tc)
  if (match === null) return tc.toUpperCase()
  return `TC-${match[1] ?? ''}-${match[2] ?? ''}-${match[3] ?? ''}`.toUpperCase()
}

/** Extract and expand TC ids from free text. */
function extractTcIdsFromText(text: string): Set<string> {
  const ids = new Set<string>()
  for (const match of text.matchAll(new RegExp(TC_RANGE_RE.source, 'gi'))) {
    const category = match[1] ?? ''
    const mod = match[2] ?? ''
    const start = Number.parseInt(match[3] ?? '0', 10)
    const end = Number.parseInt(match[4] ?? '0', 10)
    for (let seq = start; seq <= end; seq += 1) {
      ids.add(`TC-${category}-${mod}-${String(seq).padStart(3, '0')}`.toUpperCase())
    }
  }
  for (const match of text.matchAll(new RegExp(TC_ID_SUFFIX.source, 'gi'))) {
    ids.add(`TC-${match[1] ?? ''}-${match[2] ?? ''}-${match[3] ?? ''}`.toUpperCase())
  }
  return ids
}

/** Extract and expand DEF ids from free text. */
function extractDefIdsFromText(text: string): Set<string> {
  const ids = new Set<string>()
  for (const match of text.matchAll(new RegExp(DEF_RANGE_RE.source, 'gi'))) {
    const start = Number.parseInt(match[1] ?? '0', 10)
    const end = Number.parseInt(match[2] ?? '0', 10)
    for (let seq = start; seq <= end; seq += 1) {
      ids.add(`def-2026-${String(seq).padStart(4, '0')}`)
    }
  }
  for (const match of text.matchAll(new RegExp(DEF_ID_PATTERN.source, 'gi'))) {
    ids.add(match[0].toLowerCase())
  }
  return ids
}

/** Mark DEFs covered by open UFs blocking swe_coding as UF阻塞. */
function applyUfBlocks(
  items: JsonRecord[],
  projectRoot: string | undefined,
  cwd: string,
  log: (line: string) => void,
): number {
  const root = projectRoot
    ? resolveAgainst(cwd, projectRoot)
    : (workspaceRoot(cwd, cwd) ?? cwd)
  const fbDir = join(root, 'project', 'feedback')
  const fbIndex = join(fbDir, 'feedback-index.json')
  if (!isFile(fbIndex)) return 0
  let parsed: unknown
  try {
    parsed = JSON.parse(readText(fbIndex))
  } catch (_error) {
    return 0
  }
  const fb = asRecord(parsed)
  const blockedFiles: string[] = []
  const fbItems = Array.isArray(fb['items']) ? fb['items'] : []
  for (const rawUf of fbItems) {
    if (!isRecord(rawUf)) continue
    const status = rawUf['status']
    if (!['open', 'fixed', 'verify_failed'].includes(pyStr(status))) continue
    const blockedStages = Array.isArray(rawUf['blocked_stages']) ? rawUf['blocked_stages'] : []
    if (!blockedStages.includes('swe_coding')) continue
    const ufId = pyStr(rawUf['feedback_id'] || '')
    const ufFile = pyStr(rawUf['file'] || '')
    const ufPath = ufFile ? resolve(root, ufFile) : join(fbDir, `${ufId}.md`)
    if (isFile(ufPath)) blockedFiles.push(ufPath)
    log(`UF block source: ${ufId} (${pyStr(status)})`)
  }
  if (blockedFiles.length === 0) return 0
  const coveredTcIds = new Set<string>()
  const coveredDefIds = new Set<string>()
  const ufMap = new Map<string, string>()
  for (const ufPath of blockedFiles) {
    let text: string
    try {
      text = readTextStrict(ufPath)
      if (text.startsWith('\uFEFF')) text = text.slice(1)
    } catch (_error) {
      continue
    }
    const ufId = pathStem(ufPath)
    for (const tc of extractTcIdsFromText(text)) {
      coveredTcIds.add(tc)
      ufMap.set(tc, ufId)
    }
    for (const did of extractDefIdsFromText(text)) {
      coveredDefIds.add(did)
      ufMap.set(did, ufId)
    }
  }
  let changed = 0
  for (const item of items) {
    const tc = tcIdOf(item)
    const tcCompact = normalizeTcIdForUf(tc)
    const did = lowerPreserveHex(getOr(item, 'def_id', ''))
    let ufHit: string | undefined
    if (coveredTcIds.has(tcCompact)) ufHit = ufMap.get(tcCompact)
    else if (coveredTcIds.has(tc.toUpperCase())) ufHit = ufMap.get(tc.toUpperCase())
    else if (coveredDefIds.has(did)) ufHit = ufMap.get(did)
    if (ufHit !== undefined && item['responsibility_class'] === '编码修复') {
      const old = pyStr(item['responsibility_class'])
      item['responsibility_class'] = 'UF阻塞'
      item['responsibility_confidence'] = 'high'
      item['responsibility_reason'] = (
        `被 ${ufHit} 阻塞: UF 未关闭前该 DEF 的修复缺少上游需求/协议/接口权威依据，`
        + `先关闭 UF 再进入 app-coding。原分类=${old}`
      )
      changed += 1
    }
  }
  if (changed > 0) {
    log(`UF block: ${changed} DEF(s) marked blocked_by_uf (${blockedFiles.length} blocking UFs)`)
  }
  return changed
}

/** Compute the DEF report path relative to the context directory. */
function defReportPath(item: JsonRecord, ctxDir: string, cwd: string): string {
  for (const key of ['def_report_path', 'report_path', 'report_file']) {
    const value = item[key]
    if (pyTruthy(value)) {
      const path = pyStr(value)
      if (pathExists(resolveAgainst(cwd, path))) return repoRelativePath(path, ctxDir, cwd)
    }
  }
  const defDir = item['def_dir'] || item['defect_dir']
  if (pyTruthy(defDir)) {
    const path = join(pyStr(defDir), 'report.md')
    if (pathExists(resolveAgainst(cwd, path))) return repoRelativePath(path, ctxDir, cwd)
  }
  const did = lowerPreserveHex(getOr(item, 'def_id', ''))
  if (did) {
    const direct = globUnder(ctxDir, `${did}_*/report.md`, cwd)
    const matches = direct.length > 0 ? direct : globUnder(ctxDir, `**/${did}_*/report.md`, cwd)
    if (matches.length > 0) return repoRelativePath(matches[0] ?? '', ctxDir, cwd)
  }
  return 'MISSING_REPORT_PATH'
}

/** Resolve a report path against cwd, workspace root, then context dir. */
function resolveReportPath(value: string, ctxDir: string, cwd: string): string | null {
  if (!value || value === 'MISSING_REPORT_PATH') return null
  if (isFile(resolveAgainst(cwd, value))) return value
  const workspace = workspaceRoot(ctxDir, cwd) ?? workspaceRoot(cwd, cwd)
  if (workspace !== null) {
    const candidate = join(workspace, value)
    if (isFile(candidate)) return candidate
  }
  const candidate = join(ctxDir, value)
  return isFile(candidate) ? candidate : null
}

/** Map a report heading to its canonical section key. */
function sectionKey(title: string): string | null {
  const titleLower = title.toLowerCase()
  for (const [key, aliases] of Object.entries(REPORT_SECTION_ALIASES)) {
    if (aliases.some(alias => titleLower.includes(alias.toLowerCase()))) return key
  }
  return null
}

/** Read and classify sections of one DEF report.md. */
function readDefReportSections(path: string | null, cwd: string): JsonRecord {
  if (!path || !isFile(resolveAgainst(cwd, path))) {
    return { available: false, path: 'MISSING_REPORT_PATH' }
  }
  let text: string
  try {
    text = readText(resolveAgainst(cwd, path))
  } catch (_error) {
    return {
      available: false,
      path: posixPath(path),
      reason: 'report.md 读取失败',
    }
  }
  const sections: Record<string, string> = {}
  for (const key of Object.keys(REPORT_SECTION_ALIASES)) sections[key] = ''
  let current: string | null = null
  let buffer: string[] = []
  for (const line of splitLines(text)) {
    if (line.startsWith('##')) {
      if (current !== null && buffer.length > 0) sections[current] = buffer.join('\n').trim()
      current = sectionKey(line)
      buffer = []
      continue
    }
    if (current !== null) buffer.push(line)
  }
  if (current !== null && buffer.length > 0) sections[current] = buffer.join('\n').trim()
  const relevant = Object.values(sections).join('\n') || text
  const textLower = relevant.toLowerCase()
  const hints = {
    mentions_app_code: [
      'app_code', 'app_src', '应用侧', 'app 侧', '命令分发', '业务响应触发',
      'mqtt 上报', '上报组包', '未触发上报', 'n_set_getinfo 上报', '目标 msg_type 上报',
    ].some(token => textLower.includes(token)),
    mentions_test_env: [
      'test_env', 'http 400', 'http 500', '设备未连接', '设备离线', 'offline',
      '平台状态不一致', '下行未发出', '连接态异常',
    ].some(token => textLower.includes(token)),
    mentions_device_online: [
      '设备在线', 'device_info', 'online', '前置条件',
    ].some(token => textLower.includes(token)),
    mentions_downlink_sent: [
      'downlink_sent', 'downlink_result', '下行已发送', '下行已发出', '平台已下发',
      'mcp 已下发', 'param_query', 'n_set_get 已下发', '发送下行指令',
    ].some(token => textLower.includes(token)),
    mentions_no_target_upload: [
      '未收到目标上报', '等待设备上报', 'timeout', '超时', 'no valid', 'reply_msg_type',
      'reply_raw_hex', 'n_set_getinfo', '目标响应', '目标日志为空',
    ].some(token => textLower.includes(token)),
  }
  return {
    ...sections,
    available: true,
    path: posixPath(path),
    classification_hints: hints,
  }
}

/** Wrap a value in markdown inline code. */
function mdCode(value: unknown): string {
  return `\`${txt(value)}\``
}

/**
 * Join values with `<br>` and an optional limit.
 * @param values - values input.
 * @param limit - limit input.
 * @returns The result.
 */
export function joinBr(values: readonly string[], limit?: number): string {
  let filtered = values.filter(value => pyTruthy(value))
  if (limit !== undefined) filtered = filtered.slice(0, limit)
  return filtered.length > 0 ? filtered.join('<br>') : '-'
}

/**
 * Classify the deterministic route rule for one item.
 * @param item - item input.
 * @returns The result.
 */
export function classifyRouteRule(item: JsonRecord): [string, string] {
  if (pyTruthy(item['expected_failure'])) {
    return ['R0_KNOWN_FAIL', '@known-fail 预期失败，关联已知缺陷，不进编码/脚本/环境修复']
  }
  if (item['responsibility_class'] === 'UF阻塞') {
    return ['R0_UF_BLOCKED', '该 DEF 被开放 UF 阻塞，上游需求/接口未冻结，不得进入编码修复']
  }
  if (isPlatformStateInconsistent(item)) {
    return ['R0_PLATFORM_STATE_INCONSISTENT', '平台在线态/连接态自相矛盾，先按测试环境复测']
  }
  if (hasRetestBlockingEvidenceGap(item)) {
    return ['R1_DOWNLINK_OR_EVIDENCE_BLOCKED', 'DEF 级 API/断言缺失或证明下行未发出/设备未连接']
  }
  if (['测试脚本', '测试用例', '测试环境'].includes(responsibilityOf(item))) {
    return ['R2_NON_APP_BLOCKING_ROUTE', '已有明确测试脚本/用例/环境责任分类，禁止因 app_src 模块路径默认进入编码修复']
  }
  if (
    hasAppSrcModulePath(item)
    && !hasRetestBlockingEvidenceGap(item)
    && !isPlatformStateInconsistent(item)
  ) {
    return ['R3_APP_SRC_DEFAULT_ROUTE', '存在 app_src 模块且无环境/脚本/用例/需求阻断，进入编码修复']
  }
  if (hasAppCodeNoUploadEvidence(item)) {
    return ['R3_NO_TARGET_UPLOAD_APP_CODE', '设备在线且下行成功但未产生目标上报，进入编码修复']
  }
  if (hasTimeoutWithoutPayload(item)) {
    return ['R4_TIMEOUT_NEEDS_EVIDENCE', '无 payload timeout 且缺少 app_src 最小输入，阻断性补证据']
  }
  return ['R5_FALLBACK_BY_RESPONSIBILITY', '按 def-ctx responsibility_class 和 target_root_cause 路由']
}

/**
 * Compute route recommendation fields for one DEF item.
 * @param item - item input.
 * @param specPath - spec path input.
 * @returns The result.
 */
export function routeOf(
  item: JsonRecord,
  specPath: string,
): [string, string, string, string, string] {
  const resp = responsibilityOf(item)
  const [ruleId, ruleReason] = classifyRouteRule(item)
  const safeSpec = posixPath(specPath)
  if (pyTruthy(item['expected_failure'])) {
    const did = lowerPreserveHex(getOr(item, 'def_id', '')) || 'DEF-UNKNOWN'
    return [
      '已知失败挂起',
      `/yxspec:sqt-defect-feedback backfill --def ${did}  # @known-fail 预期失败，关联已知缺陷，待缺陷修复复测或 @known-fail 移除后重新判定`,
      'R0_KNOWN_FAIL: @known-fail 预期失败，不进阻塞修复',
      'expected_failure',
      '关联的已知缺陷修复并复测通过，或 @known-fail 标签移除后重新跑 sqt-defect-feedback 判定',
    ]
  }
  if (resp === 'UF阻塞') {
    const id = ruleReason ? `R0_UF_BLOCKED: ${ruleReason}` : 'R0_UF_BLOCKED'
    return [
      'UF阻塞挂起',
      '/yxspec:feedback fix UF-<UF-ID>  # 先关闭阻塞该 DEF 的 UF，再重新生成 SQT-DR 分流',
      id,
      'UF阻塞',
      'UF 关闭后重新跑 sqt-defect-feedback 生成新 SQT-DR，届时再判定修复路径',
    ]
  }
  const tc = tcIdOf(item)
  const did = lowerPreserveHex(getOr(item, 'def_id', '')) || 'DEF-UNKNOWN'
  const mod = moduleOf(item)
  const mpath = modulePathOf(item)
  const desc = txt(item['title'], '自动化测试失败')
  if (resp === '测试环境') {
    return [
      '环境修复后复测',
      `修复测试环境/平台在线态/broker 连接态后执行 /yxspec:sqt-auto-test --retest-tc=${tc}`,
      `${ruleId}: ${ruleReason}`,
      'env_unavailable',
      '环境修复证据闭合且关联 TC 复测通过；若复测后下行成功但目标不上报，则转入 app_code',
    ]
  }
  if (resp === '测试用例') {
    return [
      '测试用例评审',
      `/yxspec:feedback create --from sqt_defect_feedback --to sqt_case_design --severity major --issue-type contract_gap --title "${did} 测试用例口径问题" --origin-command /yxspec:sqt-defect-feedback --origin-artifact ${safeSpec} --evidence "def=${did}; tc=${tc}"`,
      `${ruleId}: ${ruleReason}`,
      'test_case_pending',
      'TC 更新并重新生成/同步测试脚本后复测通过',
    ]
  }
  if (resp === '测试脚本') {
    return [
      '测试脚本修复',
      `/yxspec:feedback create --from sqt_defect_feedback --to sqt_script_gen --severity major --issue-type other --title "${did} 测试脚本字段解析/断言问题" --origin-command /yxspec:sqt-defect-feedback --origin-artifact ${safeSpec} --evidence "def=${did}; tc=${tc}; action=sqt_script_gen/test_script_fix"`,
      `${ruleId}: ${ruleReason}`,
      'test_script_pending',
      '测试脚本更新后原 DEF 不再复现',
    ]
  }
  if (resp === '编码修复') {
    const cmd = (
      `/app-coding 基于 ${safeSpec}，修复 ${did}。责任分类：编码问题。`
      + `关联用例：${tc}。责任模块：${lowerPreserveHex(mod['module_id'])} ${pyStr(getOr(mod, 'module_name', null))}。模块路径：${mpath}。`
      + `现象：${desc}。请定位协议/逻辑解析、换算、状态和上报链路，完成最小代码修复，并编译验证。`
    )
    return [
      '本地编码修复',
      cmd,
      `${ruleId}: ${ruleReason}`,
      'none',
      '修复提交存在，编译通过，关联 TC 回归通过',
    ]
  }
  return [
    '阻断性补证据确认',
    `/yxspec:sqt-defect-feedback backfill --def ${did} --evidence-file <补充证据>`,
    `${ruleId}: ${ruleReason}`,
    'evidence_missing',
    '补齐日志/报文/脚本/环境证据并重新分类',
  ]
}

/**
 * Return why-analysis fields for one item.
 * @param item - item input.
 * @returns The result.
 */
export function whyFields(item: JsonRecord): [string, string, string, string, string] {
  const ev = asRecord(item['evidence'])
  const fail = txt(
    item['error'] || ev['failing_step_name'],
    '自动化断言失败',
  )
  const mod = moduleOf(item)['module_id']
  const resp = responsibilityOf(item)
  return [
    `用例断言失败：${fail}`,
    `初步责任分类为 ${resp}，候选模块/资产为 ${pyStr(mod)}`,
    `target_root_cause=${pyStr(item['target_root_cause'] || 'logic')}，需按分类路径闭合证据`,
    '阶段评审需确认责任分类是否准确，避免误路由修复',
    '将该 DEF 纳入 ci 回归/闭环证据，防止同类问题重复引入',
  ]
}

/**
 * Concatenate failure evidence text used by classification heuristics.
 * @param item - item input.
 * @returns The result.
 */
export function failureText(item: JsonRecord): string {
  const ev = asRecord(item['evidence'])
  const report = asRecord(item['def_report_sections'] || ev['def_report_sections'] || {})
  const parts: unknown[] = [
    item['title'],
    item['error'],
    item['error_signature'],
    ev['failing_step_name'],
    txt(ev['protocol_check'], ''),
    report['summary'],
    report['repro'],
    report['evidence'],
    report['initial_location'],
    report['fix_suggestion'],
    report['trace_feedback'],
  ]
  return parts.filter(part => pyTruthy(part)).map(part => pyStr(part)).join('\n')
}

/**
 * Whether an item has a timeout without any target payload evidence.
 * @param item - item input.
 * @returns The result.
 */
export function hasTimeoutWithoutPayload(item: JsonRecord): boolean {
  const text = failureText(item).toLowerCase()
  const ev = asRecord(item['evidence'])
  const signals = asRecord(item['root_cause_signals'])
  if (signals['downlink_only_no_reply'] === true || signals['param_query_no_reply'] === true) {
    return true
  }
  if (signals['target_payload_received'] === true) return false
  const replyMsg = pyTruthy(ev['reply_msg_type']) ? ev['reply_msg_type'] : item['reply_msg_type']
  const replyRaw = pyTruthy(ev['reply_raw_hex']) ? ev['reply_raw_hex'] : item['reply_raw_hex']
  const dataNullReason = pyStr(
    ev['data_null_reason'] || item['data_null_reason'] || '',
  ).toLowerCase()
  const timeoutText = ['timeout', 'no valid', '等待设备上报', 'timeout_no_msg', '未收到']
    .some(token => text.includes(token))
  const noReply = (
    ['', 'none', 'null'].includes(pyStr(replyMsg).toLowerCase())
    && ['', 'none', 'null'].includes(pyStr(replyRaw).toLowerCase())
  ) || dataNullReason === 'timeout'
  const noLogs = signals['wait_msg_expectation_observed'] === true
  return timeoutText && (noReply || noLogs)
}

/**
 * Whether evidence is missing or proves the downlink never went out.
 * @param item - item input.
 * @returns The result.
 */
export function hasRetestBlockingEvidenceGap(item: JsonRecord): boolean {
  const signals = asRecord(item['root_cause_signals'])
  if (signals['evidence_gap_requires_retest'] === true) return true
  if (signals['target_payload_received'] === true || signals['device_side_receive_proven'] === true) {
    return false
  }
  const ev = asRecord(item['evidence'])
  const apiCallsRaw = ev['api_calls']
  const apiCalls = Array.isArray(apiCallsRaw) ? apiCallsRaw : []
  if (apiCalls.length === 0) return true
  for (const rawCall of apiCalls) {
    if (!isRecord(rawCall)) continue
    const path = pyStr(rawCall['path'] || '').toLowerCase()
    const req = asRecord(rawCall['req'])
    if (!(
      path.includes('/cmd')
      || path.includes('param_query')
      || pyTruthy(req['cmd_hex'])
      || pyTruthy(req['expected_msg_type'])
    )) continue
    const data: JsonRecord = isRecord(rawCall['resp_data']) ? rawCall['resp_data'] : {}
    const downlinkResult: JsonRecord = isRecord(data['downlink_result']) ? data['downlink_result'] : {}
    if (downlinkResult['success'] === true || data['downlink_sent'] === true) continue
    const msg = pyJsonDumps({
      message: rawCall['resp_message'],
      data,
      success: rawCall['resp_success'],
    }).toLowerCase()
    if (
      typeof rawCall['http_status'] === 'number'
      && Number.isInteger(rawCall['http_status'])
      && rawCall['http_status'] >= 400
    ) {
      return true
    }
    if (
      rawCall['resp_success'] === false
      && [
        '设备未连接', 'device not connected', 'device offline', 'not online',
        'connect failed', '下行发送失败',
      ].some(term => msg.includes(term))
    ) {
      return true
    }
  }
  return false
}

/**
 * Whether platform online/connection states contradict each other.
 * @param item - item input.
 * @returns The result.
 */
export function isPlatformStateInconsistent(item: JsonRecord): boolean {
  const text = failureText(item).toLowerCase()
  const signals = asRecord(item['root_cause_signals'])
  return signals['device_info_disconnect_inconsistent'] === true
    || ['设备未连接', 'not connected', 'http 400', '强制断开'].some(token => text.includes(token))
}

/**
 * Whether any API call returned an HTTP error status.
 * @param item - item input.
 * @returns The result.
 */
export function hasHttpError(item: JsonRecord): boolean {
  const ev = asRecord(item['evidence'])
  const calls = Array.isArray(ev['api_calls']) ? ev['api_calls'] : []
  for (const call of calls) {
    if (!isRecord(call)) continue
    if (
      typeof call['http_status'] === 'number'
      && Number.isInteger(call['http_status'])
      && call['http_status'] >= 400
    ) return true
  }
  return false
}

/**
 * Whether any API call shows a successful downlink.
 * @param item - item input.
 * @returns The result.
 */
export function hasSuccessfulDownlink(item: JsonRecord): boolean {
  const ev = asRecord(item['evidence'])
  const calls = Array.isArray(ev['api_calls']) ? ev['api_calls'] : []
  for (const call of calls) {
    if (!isRecord(call)) continue
    const path = pyStr(call['path'] || '').toLowerCase()
    const req = asRecord(call['req'])
    if (!(
      path.includes('/cmd')
      || path.includes('param_query')
      || pyTruthy(req['cmd_hex'])
      || pyTruthy(req['expected_msg_type'])
    )) continue
    const data: JsonRecord = isRecord(call['resp_data']) ? call['resp_data'] : {}
    const downlinkResult: JsonRecord = isRecord(data['downlink_result']) ? data['downlink_result'] : {}
    if (data['downlink_sent'] === true || downlinkResult['success'] === true) return true
    if (path.includes('param_query') && call['resp_success'] === true) return true
  }
  return false
}

/**
 * Whether evidence shows device online + downlink sent + no target upload.
 * @param item - item input.
 * @returns The result.
 */
export function hasAppCodeNoUploadEvidence(item: JsonRecord): boolean {
  const signals = asRecord(item['root_cause_signals'])
  const hints = asRecord(asRecord(item['def_report_sections'])['classification_hints'])
  const deviceOnline = signals['device_online_confirmed'] === true
    || hints['mentions_device_online'] === true
  const downlinkSent = signals['downlink_command_observed'] === true
    || hasSuccessfulDownlink(item)
    || hints['mentions_downlink_sent'] === true
  const noTargetUpload = hasTimeoutWithoutPayload(item)
    || hints['mentions_no_target_upload'] === true
  const platformOk = !(
    signals['failed_downlink_api'] === true
    || signals['transport_failure_observed'] === true
    || hasHttpError(item)
    || isPlatformStateInconsistent(item)
    || hints['mentions_test_env'] === true
  )
  return deviceOnline && downlinkSent && noTargetUpload && platformOk
    && hints['mentions_app_code'] === true
}

/**
 * Apply deterministic classification overrides to one item.
 * @param item - item input.
 */
export function normalizeItemClassification(item: JsonRecord): void {
  const text = failureText(item).toLowerCase()
  const signals = asRecord(item['root_cause_signals'])
  const deviceOnline = signals['device_online_confirmed'] === true
  const protocolReady = signals['downlink_command_observed'] === true
    || signals['wait_msg_expectation_observed'] === true
    || signals['cmd_hex_present'] === true
  const transportFailed = signals['transport_failure_observed'] === true
  const payloadAssertion = signals['value_assertion_observed'] === true
    || [
      '缺少字段', 'missing field', 'actual fields', '实际字段', '不在 [',
      'expected=', 'regex', '正则',
    ].some(token => text.includes(token))

  if (isPlatformStateInconsistent(item)) {
    item['target_root_cause'] = '测试环境问题'
    item['responsibility_class'] = '测试环境'
    item['responsibility_confidence'] = 'high'
    item['responsibility_reason'] = 'feature 未执行到重连后下行和目标上报验证；device_info 与 disconnect_device/broker 连接状态存在不一致，先按测试环境/平台状态问题复测'
    item['recommended_next_action'] = '环境复测：校准平台设备目录在线状态、broker client_id、last_seen/new message 时间差'
    return
  }
  if (hasRetestBlockingEvidenceGap(item)) {
    item['target_root_cause'] = '测试环境问题'
    item['responsibility_class'] = '测试环境'
    item['responsibility_confidence'] = signals['failed_downlink_api'] === true ? 'high' : 'medium'
    item['responsibility_reason'] = 'def 级 api_calls/assertions 缺失，或 API 证据证明下行未发出/设备未连接；当前只能判为测试环境/证据链问题，需补本 def 证据后复测'
    item['recommended_next_action'] = '环境复测：补齐本 def 的 api_calls.jsonl、assertions.json 和下行失败原因；全量 device_asr/console/protocol_check 仅作辅助定位'
    return
  }
  const payloadReceived = signals['target_payload_received'] === true
    || item['payload_status'] === 'received'
  const deviceProven = signals['device_side_receive_proven'] === true
    || signals['platform_observed_device_output'] === true
    || ['device_receive_proven', 'platform_output_observed'].includes(pyStr(item['device_proof_status']))
  if (signals['test_script_field_alias_mismatch'] === true) {
    item['target_root_cause'] = '协议/字段问题'
    item['responsibility_class'] = '测试脚本'
    item['responsibility_confidence'] = 'high'
    item['responsibility_reason'] = '已收到目标 payload，但 BDD 断言字段与 TL_MQTT/协议解析字段命中业务别名不一致；按测试脚本字段映射修复，不进入 app-coding'
    item['recommended_next_action'] = '创建 sqt_script_gen 上游反馈或修复测试脚本字段别名，随后原 TC 复测'
    return
  }
  if (hasAppCodeNoUploadEvidence(item)) {
    item['target_root_cause'] = '协议/字段问题'
    item['responsibility_class'] = '编码修复'
    item['responsibility_confidence'] = text.includes('app_src') ? 'high' : 'medium'
    item['responsibility_reason'] = '设备在线且 MCP/平台下行已发出或成功，但目标 msg_type/N_SET_GETINFO 未上报；def report §5/trace feedback 指向 app 侧命令处理或上报链路，进入编码修复'
    item['recommended_next_action'] = '进入 app-coding：检查 MQTT 下行解析、命令分发、业务响应触发和目标 msg_type/N_SET_GETINFO 上报组包'
    item['classification_basis'] = txt(item['classification_basis'], '')
      + '；def report §5/trace feedback 指向 app 侧命令处理或上报链路未产生目标输出'
    return
  }
  if (hasTimeoutWithoutPayload(item)) {
    item['target_root_cause'] = '协议/字段问题'
    if (
      hasAppSrcModulePath(item)
      && !hasRetestBlockingEvidenceGap(item)
      && !isPlatformStateInconsistent(item)
    ) {
      item['responsibility_class'] = '编码修复'
      item['responsibility_confidence'] = 'medium'
      item['responsibility_reason'] = '已有 app_src module_path，且无环境/需求/脚本阻断；按 sqt-defect-feedback 默认路由进入 app-coding，由编码阶段继续确认设备收包、命令分发和目标上报链路'
      item['recommended_next_action'] = '进入 app-coding：扫描代码、需求、协议与 DEF report，定位 MQTT 下行解析、命令分发、业务响应触发和目标上报链路'
    } else {
      item['responsibility_class'] = '待确定'
      item['responsibility_confidence'] = 'medium'
      item['responsibility_reason'] = '平台已下发或已进入等待目标 msg_type，但缺少 app_src module_path 或存在阻断性证据缺口，需补证后再分流'
      item['recommended_next_action'] = '补证据：设备侧 MQTT 收包、命令分发、业务处理和目标 msg_type 上报日志'
    }
    return
  }
  if (
    deviceOnline && protocolReady && payloadAssertion && !transportFailed
    && payloadReceived && deviceProven
  ) {
    item['target_root_cause'] = '协议/字段问题'
    item['responsibility_class'] = '编码修复'
    item['responsibility_confidence'] = 'high'
    item['responsibility_reason'] = '已收到目标 payload 或设备侧证据，且字段存在性、枚举范围、单位换算或数值范围断言失败，进入 app 代码定位'
    item['recommended_next_action'] = '进入 app-coding：检查协议字段映射、业务数据模型和 MQTT 上报组包'
  }
}

/**
 * Group key used to bucket DEFs into fix groups.
 * @param item - item input.
 * @returns The result.
 */
export function groupKey(item: JsonRecord): string {
  const resp = responsibilityOf(item)
  const text = failureText(item).toLowerCase()
  if (resp === 'UF阻塞') return 'UF阻塞'
  if (resp === '测试脚本') {
    if (['keepalive', '心跳', 'mqtt_config', '正则', 'pattern'].some(token => text.includes(token))) {
      return 'test_script_log_extract'
    }
    return 'test_script_assert_parse'
  }
  if (resp === '测试环境') {
    if (['设备未连接', 'not connected', 'offline', 'http 400', '强制断开'].some(token => text.includes(token))) {
      return 'test_env_device_link'
    }
    return 'test_env_retest'
  }
  if (resp === '测试用例') return 'test_case_review'
  if (resp === '编码修复') {
    if (text.includes('guarded') || text.includes('设防') || text.includes('撤防')) return 'app_guard_state'
    if (text.includes('设置参数') || text.includes('配置参数') || text.includes('param_set')) return 'app_config_set_get'
    if (['soc', 'voltage', 'bms', 'batt_code', 'bms_serialinfo', '0.5%', '低总压', '0x01', '0x3c'].some(token => text.includes(token))) {
      return 'app_bms_sif_value_convert'
    }
    if (['no valid', 'iot_ability', 'set_getinfo', 'tpms', 'direct_cmd', '0x0a'].some(token => text.includes(token))) {
      return 'app_downlink_response'
    }
    return 'app_protocol_logic'
  }
  if (resp === '待确定') {
    if (hasTimeoutWithoutPayload(item)) {
      if (text.includes('bms')) return 'uncertain_bms_timeout'
      if (['domain_name', 'port', 'n_set_getinfo', '参数查询响应不包含', 'param_query', 'set_getinfo'].some(token => text.includes(token))) {
        return 'uncertain_param_query_timeout'
      }
      return 'uncertain_downlink_timeout'
    }
    return 'uncertain_triage'
  }
  return 'uncertain_triage'
}

/**
 * Profile tuple (mode, evidence, chain, handling) for one fix-group key.
 * @param key - key input.
 * @returns The result.
 */
export function groupProfile(key: string): [string, string, string, string] {
  const profiles: Record<string, [string, string, string, string]> = {
    'UF阻塞': [
      '被开放 UF 阻塞，暂不进入编码修复',
      '该 DEF 关联的功能/接口/协议被一条或多条 open UF 阻塞，上游需求或接口未冻结前修复无效',
      'UF → upstream stage → 需求/架构/接口权威产物',
      '先关闭阻塞 UF，重新生成 SQT-DR 后再分流到 app-coding / test_case / test_script',
    ],
    test_script_log_extract: [
      '日志/字段提取脚本未匹配到期望证据',
      'ASR/console 日志匹配超时、正则 pattern 未命中、提取值为空',
      'auto_test step/regex/parser → 日志时间窗 → 断言字段映射',
      '修复测试脚本提取规则或日志窗口；先不修改 app 代码',
    ],
    test_script_assert_parse: [
      '测试脚本断言或解析口径异常',
      '字段提取、等待 msg_type 或断言口径与实际日志不一致',
      'auto_test parser/assertion → feature step → 期望字段',
      '修复脚本解析/断言后复测原 TC',
    ],
    test_env_device_link: [
      '平台在线状态与 broker 连接状态不一致',
      '各 def 的 api_calls/assertions 显示：前置 device_info/在线断言通过，但 disconnect_device 返回设备未连接或 HTTP 400；失败停在强制断开步骤，后续重连等待、下行指令和目标上报断言未执行',
      '平台设备目录状态 → broker client_id 连接状态 → MQTT 连接/断开接口 → 设备在线日志',
      '先修复平台在线状态、broker client_id、last_seen/new message 时间差、设备目录一致性后复测；复测后若证明设备在线且下行成功但目标不上报，则转 app_code',
    ],
    test_env_retest: [
      '测试环境/DEF证据链不完整，需复测',
      '本 def 的 api_calls.jsonl/assertions.json 缺失，或 API 证据证明下行未发出/设备未连接；全量 device_asr/console/protocol_check 仅作辅助定位',
      'def 级 api_calls/assertions → 平台下行接口 → broker/client_id → 设备侧收包证据',
      '先补齐本 def 证据或修复平台下行前置后复测；若复测证明设备在线且下行成功但目标不上报，则按 report §5/trace feedback 转 app_code',
    ],
    app_bms_sif_value_convert: [
      'BMS/SIF 数据解析或换算异常',
      '已收到 BMS/SIF 目标 payload 且字段值、枚举、单位换算或字段存在性断言失败',
      'SIF/BMS 原始报文解析 → 内部 BMS 数据模型 → MQTT STATUS/BMS/BMS_SERIALINFO payload 组包',
      '优先检查 BMS 原始字段换算、字段命名映射、默认值覆盖、缓存刷新和 MQTT 组包字段来源',
    ],
    app_downlink_response: [
      '下行查询/控制后未产生目标上报',
      '设备在线且平台/MCP 下行已发出或成功，但未收到目标 msg_type/N_SET_GETINFO 上报；def report §5/trace feedback 指向 app 侧处理或上报链路',
      'MQTT 下行命令解析 → 命令分发 → 业务响应触发 → MQTT 上行组包',
      '检查 0x0Axx/参数查询命令路由、响应 msg_type/N_SET_GETINFO、触发条件和 MQTT 上报组包',
    ],
    app_guard_state: [
      '设防/撤防状态上报不一致',
      'guarded expected/actual 不一致，状态缓存或上报字段可能未同步',
      '下行设防撤防命令 → 车辆/安防状态更新 → STATUS 上报字段',
      '检查 guarded 状态更新、缓存刷新和 STATUS payload 字段来源',
    ],
    app_config_set_get: [
      '配置设置后未形成预期回读/上报',
      '设置参数已下发但未匹配到 N_SET_GETINFO 或回读确认',
      '参数下发解析 → 配置存储/生效 → SET_GETINFO 回读/上报',
      '检查参数设置响应、持久化和回读触发链路',
    ],
    app_protocol_logic: [
      '协议/业务逻辑异常',
      '输入和期望相对明确，但输出字段、状态或时序不符合预期',
      '协议解析 → 业务状态 → MQTT 上报组包',
      '按 DEF 证据定位最小业务链路并修复',
    ],
    test_case_review: [
      '测试用例期望或前置条件需复核',
      '责任分类为 test_case，需确认 TC 期望是否与需求/协议一致',
      'SQT-TC 期望 → PRD(REQ-F) → 协议/策略口径',
      '反馈 sqt_case_design 修订 TC 后同步脚本并复测',
    ],
    uncertain_bms_timeout: [
      'BMS 目标上报未产生/未观测到',
      '等待 BMS 超时，reply_msg_type/reply_raw_hex 为空，未形成可做字段断言的 payload',
      'MQTT 下行业务指令 → 设备侧收包证据 → BMS 响应触发 → MQTT BMS 上行组包',
      '先补设备侧 MQTT 收包、命令分发、BMS 上报触发日志；确认收到下行后仍不上报再转 app_code',
    ],
    uncertain_downlink_timeout: [
      '下行查询/控制后未收到目标上报',
      '平台已下发或已进入等待目标 msg_type，但未观测到 reply_msg_type/reply_raw_hex/目标日志，目标 payload 未形成',
      'MQTT 下行命令 → 设备侧收包日志 → 命令分发 → 业务响应触发 → MQTT 上行观测',
      '补齐设备侧 MQTT 收包/命令分发/目标上报证据；若确认设备收到下行但未触发上报，再升级为 app_code 定位',
    ],
    uncertain_param_query_timeout: [
      '参数查询后未收到 N_SET_GETINFO/目标响应',
      '平台已下发参数查询，但未观测到 reply_msg_type/reply_raw_hex/N_SET_GETINFO 目标日志；当前不是字段缺失或字段映射错误',
      'param_query 下行 → 设备侧参数查询处理 → N_SET_GETINFO/参数响应上行 → 字段断言',
      '与普通下行 timeout 使用同一 no-payload 口径，先补设备侧收包和参数处理证据，不直接进入 app-coding',
    ],
    uncertain_triage: [
      '证据不足，需人工 triage',
      '当前证据不足以稳定区分测试资产、环境或 app 代码问题',
      '补充日志/报文/API 调用 → 重新责任分类',
      '先补证据，不直接进入 app-coding',
    ],
  }
  return profiles[key] ?? profiles['uncertain_triage'] ?? ['', '', '', '']
}

/**
 * Build the three DEF density table body rows.
 * @param ctx - ctx input.
 * @param items - items input.
 * @param cwd - cwd input.
 * @returns The result.
 */
export function buildDensityTables(
  ctx: JsonRecord,
  items: JsonRecord[],
  cwd: string,
): [string, string, string] {
  const run = asRecord(ctx['run'])
  const executedTotal = pyIntValue(run['total'] || 0)
  const failedTotal = pyIntValue(run['failed'] || 0) + pyIntValue(run['errored'] || 0)
  const overallRow = `| ${executedTotal} | ${failedTotal} | ${pct(failedTotal, executedTotal)} |`

  const itemModulePaths = new Map<string, string>()
  for (const item of items) {
    const mid = txt(getOr(moduleOf(item), 'module_id', null), 'unknown')
    const mpath = modulePathOf(item)
    if (mpath.startsWith('project/source/app_src/')) itemModulePaths.set(mid, mpath)
  }

  const moduleTotal: Record<string, number> = {}
  const moduleFailed: Record<string, number> = {}
  let cases: unknown[] = []
  if (Array.isArray(ctx['executed_cases']) && ctx['executed_cases'].length > 0) {
    cases = ctx['executed_cases']
  } else if (Array.isArray(ctx['tested_cases']) && ctx['tested_cases'].length > 0) {
    cases = ctx['tested_cases']
  }
  if (cases.length === 0) {
    const ctxPath = ctx['_ctx_path']
    const runJson = typeof ctxPath === 'string' && ctxPath
      ? join(dirname(dirname(dirname(resolveAgainst(cwd, ctxPath)))), 'auto_test', 'logs', 'run.json')
      : resolve(cwd, 'project', 'tests', 'auto_test', 'logs', 'run.json')
    if (isFile(runJson)) {
      try {
        const parsed = asRecord(JSON.parse(readText(runJson)))
        cases = Array.isArray(parsed['cases']) ? parsed['cases'] : []
      } catch (_error) {
        cases = []
      }
    }
  }
  for (const rawCase of cases) {
    if (!isRecord(rawCase)) continue
    const caseTc = pyStr(rawCase['tc_id'] || rawCase['id'] || rawCase['case_id'] || '')
    if (!caseTc) continue
    let moduleKey = pyStr(rawCase['module_id'] || rawCase['module'] || '').trim()
    if (!moduleKey) {
      const match = /-TC-[A-Z]+-([A-Z0-9]+)-/.exec(caseTc)
      moduleKey = match?.[1] ?? 'unknown'
    }
    moduleTotal[moduleKey] = (moduleTotal[moduleKey] ?? 0) + 1
    const status = pyStr(rawCase['status'] || rawCase['result'] || '').toLowerCase()
    if (['failed', 'fail', 'error', 'errored'].includes(status)) {
      moduleFailed[moduleKey] = (moduleFailed[moduleKey] ?? 0) + 1
    }
  }
  if (Object.keys(moduleTotal).length === 0) {
    for (const item of items) {
      const mid = txt(getOr(moduleOf(item), 'module_id', null), 'unknown')
      moduleTotal[mid] = (moduleTotal[mid] ?? 0) + 1
      moduleFailed[mid] = (moduleFailed[mid] ?? 0) + 1
      if (!itemModulePaths.has(mid)) {
        const mpath = modulePathOf(item)
        if (mpath.startsWith('project/source/app_src/')) itemModulePaths.set(mid, mpath)
      }
    }
  }
  const moduleRows: string[] = []
  for (const moduleKey of Object.keys(moduleTotal).sort()) {
    const totalCount = moduleTotal[moduleKey] ?? 0
    const failedCount = moduleFailed[moduleKey] ?? 0
    const modPath = itemModulePaths.get(moduleKey) ?? TBD
    moduleRows.push(
      `| ${moduleKey} | ${modPath} | ${totalCount} | ${failedCount} | ${pct(failedCount, totalCount)} |`,
    )
  }
  const testedModuleCount = Object.keys(moduleTotal).length
  const failedModuleCount = Object.keys(moduleTotal)
    .filter(key => (moduleFailed[key] ?? 0) > 0).length
  const candidateModules = Array.isArray(ctx['candidate_modules']) ? ctx['candidate_modules'].length : 0
  const projectModuleCount = candidateModules || testedModuleCount
  const moduleRateRow = `| ${projectModuleCount} | ${testedModuleCount} | ${failedModuleCount} | ${pct(failedModuleCount, projectModuleCount)} |`
  return [
    overallRow,
    moduleRows.length > 0 ? moduleRows.join('\n') : '| 无 | - | 0 | 0 | 0.0% |',
    moduleRateRow,
  ]
}

/** Coerce a JSON count with Python int(x or 0) semantics. */
function pyIntValue(value: unknown): number {
  if (!pyTruthy(value)) return 0
  if (typeof value === 'number') return Math.trunc(value)
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'string') {
    const parsed = Number.parseInt(value.trim(), 10)
    return Number.isNaN(parsed) ? 0 : parsed
  }
  return 0
}

/**
 * Load and normalize DEF items from one def-ctx.json.
 * @param ctx - ctx input.
 * @param ctxDir - ctx dir input.
 * @param cwd - cwd input.
 * @param log - log input.
 * @returns The result.
 */
export function loadItems(
  ctx: JsonRecord,
  ctxDir: string,
  cwd: string,
  log: (line: string) => void = () => {},
): JsonRecord[] {
  const byDef = new Map<unknown, JsonRecord>()
  const failures = Array.isArray(ctx['failures']) ? ctx['failures'] : []
  for (const failure of failures) {
    if (!isRecord(failure)) continue
    byDef.set(failure['def_id'], failure)
  }
  const raw = Array.isArray(ctx['defects']) && ctx['defects'].length > 0
    ? ctx['defects']
    : (Array.isArray(ctx['failures']) ? ctx['failures'] : [])
  const items: JsonRecord[] = []
  for (const rawDefect of raw) {
    if (!isRecord(rawDefect)) continue
    const base = byDef.get(rawDefect['def_id'])
    const item: JsonRecord = { ...(base ?? {}), ...rawDefect }
    if (!pyTruthy(item['tc_ids']) && pyTruthy(item['tc_id'])) item['tc_ids'] = [item['tc_id']]
    item['def_report_path'] = defReportPath(item, ctxDir, cwd)
    item['def_report_sections'] = readDefReportSections(
      resolveReportPath(pyStr(item['def_report_path'] || ''), ctxDir, cwd),
      cwd,
    )
    if (!Object.hasOwn(item, 'evidence')) item['evidence'] = {}
    const evidence = asRecord(item['evidence'])
    item['evidence'] = evidence
    evidence['def_report_sections'] = item['def_report_sections']
    normalizeItemClassification(item)
    if (!Object.hasOwn(item, 'responsibility_class')) item['responsibility_class'] = '待确定'
    if (!Object.hasOwn(item, 'responsibility_confidence')) item['responsibility_confidence'] = 'low'
    if (!Object.hasOwn(item, 'responsibility_reason')) item['responsibility_reason'] = '旧上下文缺少责任分类，默认需补证据'
    if (!Object.hasOwn(item, 'expected_failure')) item['expected_failure'] = false
    if (!Object.hasOwn(item, 'manual_excluded')) item['manual_excluded'] = false
    item['module_path'] = modulePathOf(item)
    const mpathResolved = pyStr(item['module_path'] || '')
    if (
      mpathResolved.startsWith('project/source/app_src/')
      && item['trace_status'] === 'partial'
      && pyStr(item['trace_gap_reason'] || '').includes('未定位到')
    ) {
      item['trace_status'] = 'complete'
      item['trace_gap_reason'] = 'n/a'
    }
    if (!Object.hasOwn(item, 'requirement_impact')) item['requirement_impact'] = {}
    const impact = asRecord(item['requirement_impact'])
    const action = impactAction(item)
    impact['action'] = action
    impact['reason'] = impactReason(item, action)
    items.push(item)
  }
  applyEnhancedClassifications(items, ctxDir, cwd, log)
  return items
}

/** Apply AI-enhanced report.md classification overrides. */
function applyEnhancedClassifications(
  items: JsonRecord[],
  ctxDir: string,
  cwd: string,
  log: (line: string) => void,
): number {
  let changed = 0
  for (const item of items) {
    const reportPath = resolveReportPath(pyStr(item['def_report_path'] || ''), ctxDir, cwd)
    if (reportPath === null) continue
    let text: string
    try {
      text = readText(resolveAgainst(cwd, reportPath))
    } catch (_error) {
      continue
    }
    const anchor = ENHANCED_ANCHOR_RE.exec(text)
    if (anchor === null) continue
    const block = anchor[1] ?? ''
    const classMatch = ENHANCED_CLASS_RE.exec(block)
    const confMatch = ENHANCED_CONF_RE.exec(block)
    if (classMatch === null) continue
    const enhancedClass = classMatch[1] ?? ''
    const enhancedConf = confMatch?.[1]?.toLowerCase() ?? 'medium'
    const originalClass = pyStr(getOr(item, 'responsibility_class', '待确定'))
    if (enhancedClass === originalClass) continue
    if (enhancedConf === 'low') continue
    const oldConf = pyStr(getOr(item, 'responsibility_confidence', 'low'))
    item['responsibility_class'] = enhancedClass
    item['responsibility_confidence'] = enhancedConf
    item['responsibility_reason'] = `AI增强覆盖: 机判=${originalClass}(${oldConf}) → 增强=${enhancedClass}(${enhancedConf})`
    changed += 1
  }
  if (changed > 0) {
    log(`AI enhance: ${changed} DEF(s) classification overridden by report.md enhancement`)
  }
  return changed
}

/**
 * Validate DEF count and controlled fields.
 * @param ctx - ctx input.
 * @param items - items input.
 * @param strict - strict input.
 */
export function validateItems(ctx: JsonRecord, items: JsonRecord[], strict: boolean): void {
  const run = asRecord(ctx['run'])
  const expected = pyIntValue(run['failed'] || 0) + pyIntValue(run['errored'] || 0)
  if (expected !== items.length) {
    throw new GenerateExitError(`DEF count contract failed: expected=${expected}, actual=${items.length}`)
  }
  if (!strict) return
  for (const item of items) {
    const required = ['def_id', 'title', 'target_root_cause', 'trace_status', 'responsibility_class', 'module_path']
    const missing = required.filter(key => !pyTruthy(item[key]))
    if (missing.length > 0) {
      throw new GenerateExitError(
        `${lowerPreserveHex(item['def_id'])}: missing required fields ${pyRepr(missing)}`,
      )
    }
    if (!VALID_ROOT.has(pyStr(item['target_root_cause']))) {
      throw new GenerateExitError(
        `${lowerPreserveHex(item['def_id'])}: invalid target_root_cause=${pyStr(item['target_root_cause'])}`,
      )
    }
    if (!VALID_RESP.has(responsibilityOf(item))) {
      throw new GenerateExitError(
        `${lowerPreserveHex(item['def_id'])}: invalid responsibility_class=${pyStr(item['responsibility_class'])}`,
      )
    }
  }
}

/**
 * Extract the trailing domain suffix from a run_id.
 * @param runId - run id input.
 * @returns The result.
 */
export function extractDomainFromRunId(runId: string): string {
  const parts = runId.split(/[_-]/)
  for (const part of [...parts].reverse()) {
    if (/^\p{L}+$/u.test(part) && part.length <= 10) return part.toLowerCase()
  }
  for (const part of [...parts].reverse()) {
    const alphaOnly = part.replace(/[^a-zA-Z]/g, '')
    if (alphaOnly && alphaOnly.length <= 10) return alphaOnly.toLowerCase()
  }
  return 'unknown'
}

/** Normalize a run_id for prefix matching. */
function normalizeForMatch(value: string): string {
  return value.replaceAll('-', '').replaceAll('_', '')
}

/** Derive the batch directory name from imei and run_id. */
function slugImeiTimestamp(imei: string, runId: string): string {
  const safeImei = pyStr(imei || 'unknown_imei').replace(/[^0-9A-Za-z_]+/g, '')
  const safeTs = runId.replaceAll('-', '').replaceAll(':', '').replace(/[^0-9A-Za-z_]+/g, '')
  return `${safeImei}_${safeTs}`
}

/**
 * Build fix groups from blocking DEF items.
 * @param items - items input.
 * @returns The result.
 */
export function buildFixGroups(items: JsonRecord[]): JsonRecord[] {
  const blockingItems = items.filter(item => !pyTruthy(item['expected_failure']))
  const buckets = new Map<string, JsonRecord[]>()
  for (const item of blockingItems) {
    const key = groupKey(item)
    const bucket = buckets.get(key) ?? []
    bucket.push(item)
    buckets.set(key, bucket)
  }
  const ordered = [...buckets.entries()].sort((left, right) => {
    const leftRank = left[0].startsWith('app_') ? 0 : 1
    const rightRank = right[0].startsWith('app_') ? 0 : 1
    if (leftRank !== rightRank) return leftRank - rightRank
    return left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0
  })
  const groups: JsonRecord[] = []
  for (let index = 0; index < ordered.length; index += 1) {
    const [key, members] = ordered[index] ?? ['', []]
    const [mode, _evidence, chain, handling] = groupProfile(key)
    const respSet = [...new Set(members.map(member => responsibilityOf(member)))].sort()
    const primaryResp = respSet.length === 1 ? (respSet[0] ?? '待确定') : '待确定'
    const regTcs = new Set<string>()
    for (const member of members) {
      const rawList = member['regression_tcs']
      const list = Array.isArray(rawList) && rawList.length > 0 ? rawList : [tcIdOf(member)]
      for (const tc of list) {
        if (pyTruthy(tc)) regTcs.add(pyStr(tc))
      }
    }
    groups.push({
      id: `fix-grp-${String(index + 1).padStart(3, '0')}`,
      key,
      source_defs: members.filter(member => pyTruthy(member['def_id']))
        .map(member => lowerPreserveHex(member['def_id'])),
      responsibility: primaryResp,
      priority: bestPriority(members),
      mode,
      chain,
      handling,
      regression_tcs: [...regTcs].sort(),
      done: '同组 DEF 对应 TC 全部复测通过，CI 回归计划状态更新为 active/verified。',
      members,
    })
  }
  return groups
}

/** DEF priority rank from the four-level defect priority scale. */
function defPriorityRank(value: string): number {
  return DEF_PRIORITY_RANK[value] ?? 0
}

/** Effective defect priority string for an item. */
function priorityValue(item: JsonRecord): string {
  const value = item['sqt_dr_priority'] || item['def_priority'] || 'P3-Medium'
  return pyStr(value)
}

/** Display priority lowercased but preserving hex. */
function rowPriority(item: JsonRecord): string {
  return lowerPreserveHex(priorityValue(item))
}

/** Best priority across members with tie-preserving max. */
function bestPriority(items: JsonRecord[]): string {
  let best = 'P3-Medium'
  let bestRank = -Infinity
  for (const item of items) {
    const value = priorityValue(item)
    const rank = defPriorityRank(value)
    if (rank > bestRank) {
      bestRank = rank
      best = value
    }
  }
  return lowerPreserveHex(best)
}

/** Set sqt_dr_priority on each item from def_priority. */
function applySummaryPriorities(items: JsonRecord[]): void {
  for (const item of items) {
    item['sqt_dr_priority'] = item['def_priority'] || 'P3-Medium'
  }
}

/** Render the §2 fix group overview table body. */
function fixGroupOverviewRows(groups: JsonRecord[]): string {
  if (groups.length === 0) return '| 无 | - | - | - | - | - | - | - | - |'
  return groups.map((group) => {
    const sourceDefs = Array.isArray(group['source_defs']) ? group['source_defs'] : []
    const regTcs = Array.isArray(group['regression_tcs']) ? group['regression_tcs'] : []
    return `| ${pyStr(group['id'])} | ${sourceDefs.map(pyStr).join(', ')} | ${pyStr(group['responsibility'])} | `
      + `${pyStr(group['priority'])} | ${pyStr(group['mode'])} | ${pyStr(group['chain'])} | ${pyStr(group['handling'])} | `
      + `${regTcs.slice(0, 10).map(pyStr).join(', ')} | ${pyStr(group['done'])} |`
  }).join('\n')
}

/** Render the §2 per-group detail sections. */
function fixGroupDetailSections(groups: JsonRecord[]): string {
  if (groups.length === 0) return '### 2.1 无\n\n本批次未生成 fix group。'
  const sections: string[] = []
  for (let sectionIndex = 1; sectionIndex <= groups.length; sectionIndex += 1) {
    const group = groups[sectionIndex - 1] ?? {}
    sections.push(`### 2.${sectionIndex} ${pyStr(group['responsibility'])} — ${pyStr(group['id'])}\n`)
    sections.push(`#### ${pyStr(group['id'])}：${pyStr(group['mode'])}\n`)
    sections.push('\n| def列表 | tc-id | 缺陷id | 缺陷优先级 | 严重度 | 状态 | 现象摘要 | target_root_cause | def报告位置 | 下一步 | 闭环证据 |\n')
    sections.push('|---------|-------|--------|--------|--------|------|----------|-------------------|-------------|--------|----------|\n')
    const members = Array.isArray(group['members']) ? group['members'] : []
    for (const rawItem of members) {
      if (!isRecord(rawItem)) continue
      const item = rawItem
      const [nextAction] = routeOf(item, 'sqt-dr')
      const status = lowerPreserveHex(item['status'] || 'assigned')
      const closureEvidence = asRecord(item['closure_evidence'])
      const closure = txt(closureEvidence['summary'], 'n/a')
      const severity = Object.hasOwn(item, 'severity') ? item['severity'] : 'Minor'
      sections.push(
        `| ${lowerPreserveHex(item['def_id'])} | ${tcIdOf(item)} | `
        + `${lowerPreserveHex(item['sqt_dr_id'] || item['def_id'])} | ${rowPriority(item)} | `
        + `${lowerPreserveHex(severity)} | ${status} | ${txt(item['title'], '自动化测试失败')} | `
        + `${pyStr(item['target_root_cause'] || 'logic')} | ${mdCode(lowerPreserveHex(item['def_report_path']))} | `
        + `${nextAction} | ${closure} |\n`,
      )
    }
    sections.push('\n')
  }
  return sections.join('').trimEnd()
}

/** Render responsibility-class summary rows for §2. */
function classRows(counts: Map<string, number>, items: JsonRecord[]): string {
  const handling: Record<string, string> = {
    'UF阻塞': '等待 UF 关闭后重新分流',
    '测试环境': '环境修复/复测',
    '待确定': '补证据/人工 triage',
    '测试用例': '反馈 SQT-TC / sqt_case_design',
    '测试脚本': '修复测试脚本 / sqt-script-gen',
    '编码修复': 'app-coding 编码修复',
  }
  const rows: string[] = []
  for (const key of ['UF阻塞', '测试环境', '待确定', '测试用例', '测试脚本', '编码修复']) {
    const reps = items.filter(item => responsibilityOf(item) === key)
      .map(item => lowerPreserveHex(item['def_id']))
    const repText = reps.length > 0 ? reps.slice(0, 12).join(', ') : '-'
    rows.push(`| ${key} | ${counts.get(key) ?? 0} | ${repText} | ${handling[key] ?? ''} |`)
  }
  return rows.join('\n')
}

/** Upstream stage for an upstream feedback candidate group. */
function upstreamStageFor(group: JsonRecord, candidates: JsonRecord[]): string {
  if (group['responsibility'] === '测试用例') return 'sqt_case_design'
  if (group['responsibility'] === '测试脚本') return 'sqt_script_gen'
  const first = candidates[0] ?? {}
  const stage = pyStr(asRecord(first['requirement_impact'])['upstream_stage'] || 'swe_analysis')
  return stage === 'none' ? 'swe_analysis' : stage
}

/** Issue type and severity for upstream feedback candidates. */
function issueForCandidates(group: JsonRecord, candidates: JsonRecord[]): [string, string] {
  if (group['responsibility'] === '测试用例') return ['contract_gap', 'major']
  if (group['responsibility'] === '测试脚本') return ['other', 'major']
  if (candidates.some(item => ['partial', 'missing'].includes(pyStr(item['trace_status'])))) {
    return ['trace_gap', 'major']
  }
  if (candidates.some(item => asRecord(item['requirement_impact'])['action'] === 'stale')) {
    return ['stale_input', 'major']
  }
  if (candidates.some(item => item['target_root_cause'] === '需求/协议歧义')) {
    return ['ambiguous', 'major']
  }
  return ['other', 'minor']
}

/** Map one stage token to its slash command name. */
function stageCommand(stage: string): string {
  if (Object.hasOwn(STAGE_CMD_OVERRIDES, stage)) return STAGE_CMD_OVERRIDES[stage] ?? ''
  return '/yxspec:' + stage.replaceAll('_', '-')
}

/** Build one compact feedback candidate payload. */
function feedbackCandidatePayload(
  group: JsonRecord,
  candidates: JsonRecord[],
  outPath: string,
  stage: string,
  issueType: string,
  severity: string,
  title: string,
  evidence: string,
  cwd: string,
): JsonRecord {
  const src = displayPath(outPath, cwd)
  const defs = candidates.map(item => lowerPreserveHex(item['def_id']))
  const tcs = candidates.map(item => tcIdOf(item))
  return {
    title,
    severity,
    issue_type: issueType,
    root_cause_layer: 'artifact',
    origin: {
      stage: 'sqt_defect_feedback',
      command: '/yxspec:sqt-defect-feedback',
      artifact: src,
      anchors: [`§4 requirement_impact / §8.1 ${pyStr(group['id'])}`],
      evidence_summary: evidence,
    },
    upstream: {
      stage,
      command: stageCommand(stage),
      artifacts: [],
      item_ids: [],
      tooling_targets: [],
    },
    downstream: {
      blocked_stages: ['sqt_defect_feedback'],
      blocked_artifacts: [src],
      validation_command: '/yxspec:sqt-defect-feedback update/close + /yxspec:sqt-auto-test',
    },
    covered_defs: defs,
    covered_tcs: tcs,
    why_not_local_fix: '该问题涉及需求/协议/测试口径或追溯权威来源，本阶段只能登记候选，不能绕过上游产物直接修正。',
  }
}

/** Render §8.1 upstream feedback candidate commands. */
function upstreamFeedbackCommands(
  groups: JsonRecord[],
  outPath: string,
  cwd: string,
): string {
  const lines: string[] = []
  const src = displayPath(outPath, cwd)
  for (const group of groups) {
    if (group['responsibility'] === '编码修复') continue
    const candidates: JsonRecord[] = []
    const members = Array.isArray(group['members']) ? group['members'] : []
    for (const rawItem of members) {
      if (!isRecord(rawItem)) continue
      const item = rawItem
      const impact = asRecord(item['requirement_impact'])
      const action = impact['action'] || impactAction(item)
      const upstreamStage = impact['upstream_stage']
      const stageTrigger = !(
        upstreamStage === undefined || upstreamStage === null
        || upstreamStage === '' || upstreamStage === 'none'
      )
      if (
        group['responsibility'] === '测试脚本'
        || ['stale', 'review_required'].includes(pyStr(action))
        || item['target_root_cause'] === '需求/协议歧义'
        || ['partial', 'missing'].includes(pyStr(item['trace_status']))
        || stageTrigger
      ) {
        candidates.push(item)
      }
    }
    if (candidates.length === 0) continue
    const stage = upstreamStageFor(group, candidates)
    const [issueType, severity] = issueForCandidates(group, candidates)
    const defs = candidates.map(item => lowerPreserveHex(item['def_id'])).join(', ')
    const title = `${pyStr(group['id'])} ${pyStr(group['mode'])} 覆盖 DEF: ${defs}`
    const evidence = `覆盖 DEF ${defs}；sqt-dr=${src}；完成条件：上游确认需求/协议/用例口径或补齐追溯锚点。`
    const payload = feedbackCandidatePayload(
      group,
      candidates,
      outPath,
      stage,
      issueType,
      severity,
      title,
      evidence,
      cwd,
    )
    const payloadText = pyJsonCompact(payload)
    lines.push(
      `- \`${pyStr(group['id'])}\`: \`/yxspec:feedback create --from sqt_defect_feedback --to ${stage} --severity ${severity} `
      + `--issue-type ${issueType} --title "${title}" --origin-command /yxspec:sqt-defect-feedback `
      + `--origin-artifact ${src} --evidence "${evidence}"\`；feedback_candidate: \`${payloadText}\``,
    )
  }
  return lines.length > 0 ? lines.join('\n') : '- 无'
}

/** Render §8.2 app-coding recommended entry commands. */
function fixGroupCommands(groups: JsonRecord[], outPath: string, cwd: string): string {
  const lines: string[] = []
  const src = displayPath(resolveAgainst(cwd, outPath), cwd)
  for (const group of groups) {
    const sourceDefs = Array.isArray(group['source_defs']) ? group['source_defs'] : []
    const defs = sourceDefs.map(pyStr).join(', ')
    if (group['responsibility'] === '编码修复') {
      lines.push(
        `- \`${pyStr(group['id'])}\`: \`/app-coding 基于 ${src}，优先修复 ${pyStr(group['id'])}（${defs}）。`
        + `失败模式：${pyStr(group['mode'])}。建议定位链路：${pyStr(group['chain'])}。处理要求：${pyStr(group['handling'])}。`
        + `完成条件：${pyStr(group['done'])}\``,
      )
    } else {
      lines.push(
        `- \`${pyStr(group['id'])}\`: 非 app-coding 入口，责任分类=${pyStr(group['responsibility'])}。`
        + `失败模式：${pyStr(group['mode'])}。推荐处理：${pyStr(group['handling'])}。完成条件：${pyStr(group['done'])}`,
      )
    }
  }
  return lines.length > 0 ? lines.join('\n') : '- 无 app-coding 修复组。'
}

/** CI regression requirement and evidence status for one item. */
function ciRequirement(item: JsonRecord): [string, string] {
  const status = pyStr(item['status'] || 'assigned')
  const resp = responsibilityOf(item)
  const rawList = item['regression_tcs']
  const list = Array.isArray(rawList) && rawList.length > 0 ? rawList : [tcIdOf(item)]
  const regTcs = list.filter(tc => pyTruthy(tc))
  if (regTcs.length === 0) return ['skipped', 'no_regression_tc']
  if (
    ['编码修复', '测试脚本', '测试用例'].includes(resp)
    && ['open', 'assigned', 'fixing', 'fixed', 'verified', 'closed', 'reopened'].includes(status)
  ) {
    return ['required', 'n/a']
  }
  if (resp === '测试环境') return ['skipped', 'env_blocked']
  if (resp === '待确定') return ['skipped', 'evidence_missing']
  return ['skipped', 'not_regression_worthy']
}

/** Resolve the SQT-DR template path. */
function templatePathFrom(cwd: string): string {
  const candidates: string[] = [
    resolve(cwd, 'project', 'traceability', 'mounts', 'templates', 'sqt-dr.md.tpl'),
    resolve(cwd, 'yxspec-skills', 'yxspec', 'yxspec-sqt-defect-feedback', 'templates', 'sqt-dr.md.tpl'),
    resolve(cwd, 'templates', 'sqt-dr.md.tpl'),
  ]
  const templateRel = join(
    'yxspec-skills', 'yxspec', 'yxspec-sqt-defect-feedback', 'templates', 'sqt-dr.md.tpl',
  )
  const ancestorCandidates: string[] = []
  try {
    let dir = dirname(fileURLToPath(import.meta.url))
    for (let depth = 0; depth < 12; depth += 1) {
      ancestorCandidates.push(join(dir, templateRel))
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  } catch (_error) {
    // import.meta.url fallback is unavailable in some bundled layouts.
    void _error
  }
  let searchDir = resolve(cwd)
  for (let depth = 0; depth < 12; depth += 1) {
    ancestorCandidates.push(join(searchDir, templateRel))
    const parent = dirname(searchDir)
    if (parent === searchDir) break
    searchDir = parent
  }
  const allCandidates = [...candidates, ...ancestorCandidates]
  for (const candidate of allCandidates) {
    if (isFile(candidate)) return candidate
  }
  return allCandidates[0] ?? 'templates/sqt-dr.md.tpl'
}

/** Read and validate the SQT-DR template. */
function readSqtDrTemplate(cwd: string): string {
  const path = templatePathFrom(cwd)
  if (!isFile(path)) throw new GenerateExitError(`SQT-DR template missing: ${path}`)
  const template = readText(path)
  const missing = [...SQT_DR_TEMPLATE_SECTIONS, ...SQT_DR_NEXT_STEP_SUBSECTIONS]
    .filter(section => !template.includes(section))
  if (missing.length > 0) {
    throw new GenerateExitError('SQT-DR template missing required sections: ' + missing.join(', '))
  }
  return template
}

/** Replace one section of the template between two headings. */
function replaceSection(template: string, heading: string, nextHeading: string, content: string): string {
  const start = template.indexOf(heading)
  if (start < 0) throw new Error(`section heading not found: ${heading}`)
  const end = template.indexOf(nextHeading, start)
  if (end < 0) throw new Error(`section heading not found: ${nextHeading}`)
  return template.slice(0, start) + content.trimEnd() + '\n\n' + template.slice(end)
}

/** Extract the four-digit sequence from a DEF id. */
function defSeq(defId: unknown, fallback: number): number {
  const match = /DEF-\d{4}-(\d{4})/i.exec(pyStr(defId || ''))
  return match?.[1] ? Number.parseInt(match[1], 10) : fallback
}

/** Build the spec-scoped SQT-DR DEF id. */
function sqtDefIdOf(specId: string, item: JsonRecord, fallback: number): string {
  return `${lowerPreserveHex(specId)}-def-${String(defSeq(item['def_id'], fallback)).padStart(4, '0')}`
}

/** Primary module record for one item including resolved module path. */
function primaryModule(item: JsonRecord): JsonRecord {
  const mpath = modulePathOf(item)
  const candidates = Array.isArray(item['candidate_modules']) ? item['candidate_modules'] : []
  for (const candidate of candidates) {
    if (isRecord(candidate) && candidate['module_path'] === mpath) return candidate
  }
  let mod = moduleOf(item)
  if (mpath.startsWith('project/source/app_src/')) {
    mod = { ...mod, module_path: mpath }
  }
  return mod
}

/**
 * Extract fix-group summary rows from a rendered per-domain SQT-DR.
 * @param drText - dr text input.
 * @returns The result.
 */
export function extractFixGroupsFromDr(drText: string): JsonRecord[] {
  const groups: JsonRecord[] = []
  let inSection = false
  let inTable = false
  for (const line of splitLines(drText)) {
    if (line.startsWith('## 2. 开发定位视图')) {
      inSection = true
      continue
    }
    if (inSection && line.startsWith('## ')) break
    if (!inSection) continue
    const stripped = line.trim()
    if (stripped.startsWith('|') && stripped.includes('修复组') && stripped.includes('def列表')) {
      inTable = true
      continue
    }
    if (inTable && stripped.startsWith('|---')) continue
    if (inTable && stripped.startsWith('|') && stripped.startsWith('| fix-grp-')) {
      const cells = stripped.replace(/^\|+|\|+$/g, '').split('|').map(cell => cell.trim())
      if (cells.length >= 5) {
        groups.push({
          id: cells[0] ?? '',
          responsibility: cells[2] ?? '',
          def_count: (cells[1] ?? '').trim() !== '-' ? (cells[1] ?? '').split(',').length : 0,
          priority: cells.length > 3 ? (cells[3] ?? 'P3-Medium') : 'P3-Medium',
        })
      }
    }
    if (inTable && stripped === '') inTable = false
  }
  return groups
}

/** Write the consolidated batch task ledger. */
function writeConsolidatedTask(
  taskRows: JsonRecord[],
  taskPathRaw: string,
  filterText: string,
  cwd: string,
  log: (line: string) => void,
): void {
  const nowText = formatDateTime()
  const totalDefs = taskRows.reduce((sum, row) => sum + pyIntValue(row['defects'] || 0), 0)
  const lines: string[] = [
    '# task_sqt_defect_feedback',
    '',
    '## 元数据',
    '',
    '| key | value |',
    '|-----|-------|',
    '| stage_status | completed_with_warnings |',
    `| generated_at | ${nowText} |`,
    `| filter | ${filterText || '(all)'} |`,
    `| batch_count | ${taskRows.length} |`,
    `| total_defs | ${totalDefs} |`,
    '| sqt_dr_index | specs/sqt-dr/sqt-dr-index-tlc25-2026.md |',
    '',
    '## 域概览',
    '',
    '| 域 | DEF数 | SQT-DR |',
    '|----|-------|--------|',
  ]
  for (const row of taskRows) {
    lines.push(`| ${pyStr(row['domain'])} | ${pyIntValue(row['defects'] || 0)} | ${pyStr(row['dr_path'])} |`)
  }
  lines.push(
    '',
    '## 任务清单',
    '',
    '| id | name | type | module | action | verify | done | started_at | finished_at | duration |',
    '|----|------|------|--------|--------|--------|------|------------|-------------|----------|',
  )
  let seq = 1
  for (const row of taskRows) {
    const domain = pyStr(row['domain'])
    const nowValue = pyStr(row['now'])
    lines.push(
      `| SQT-DF-${String(seq).padStart(3, '0')} | Gate Check [${domain}] | analyse | sqt_defect_feedback | `
      + `检查 defect-reports / sqt-tc / sqt-tp / sys-req 输入 [${domain}] | 输入完整可读 | `
      + `true | ${nowValue} | ${nowValue} | 0s |`,
    )
    seq += 1
  }
  for (const row of taskRows) {
    const domain = pyStr(row['domain'])
    const nowValue = pyStr(row['now'])
    lines.push(
      `| SQT-DF-${String(seq).padStart(3, '0')} | 缺陷闭环分析 [${domain}] | analyse | sqt_defect_feedback | `
      + `生成 ${domain} 域 SQT-DR（${pyIntValue(row['defects'] || 0)} DEF） | `
      + `${pyStr(row['dr_path'])} 已生成 | true | ${nowValue} | ${nowValue} | 0s |`,
    )
    seq += 1
  }
  const taskPath = resolveAgainst(cwd, taskPathRaw)
  mkdirSync(dirname(taskPath), { recursive: true })
  writeFileSync(taskPath, lines.join('\n') + '\n', 'utf8')
  log(`Task:  ${taskPathRaw}`)
}

/** Generate the batch index report from per-domain metadata. */
function generateIndex(
  batchesMeta: JsonRecord[],
  indexOutRaw: string,
  specId: string,
  filterText: string,
  cwd: string,
  log: (line: string) => void,
): void {
  const nowText = formatDateTime()
  for (const batch of batchesMeta) {
    if (!Object.hasOwn(batch, 'def_open')) {
      batch['def_open'] = pyIntValue(batch['def_total'] || 0)
        - pyIntValue(batch['def_fixed'] || 0)
        - pyIntValue(batch['def_verified'] || 0)
        - pyIntValue(batch['def_closed'] || 0)
    }
    if (!Object.hasOwn(batch, 'def_assigned')) batch['def_assigned'] = 0
    if (!Object.hasOwn(batch, 'def_fixing')) batch['def_fixing'] = 0
    if (!Object.hasOwn(batch, 'def_reopened')) batch['def_reopened'] = 0
    if (!Object.hasOwn(batch, 'ci_status')) batch['ci_status'] = 'planned'
    if (!Object.hasOwn(batch, 'review_status')) batch['review_status'] = 'pending'
  }
  const yamlStr = buildIndexYaml(batchesMeta, specId, filterText, nowText)
  let bodyStr = rebuildIndexBody(batchesMeta)
  bodyStr = bodyStr.replaceAll('{{SPEC_ID}}', specId)
  bodyStr = bodyStr.replaceAll('{{DATETIME}}', nowText)
  bodyStr = bodyStr.replaceAll('{{FILTER}}', filterText || '(all)')
  const indexOut = resolveAgainst(cwd, indexOutRaw)
  mkdirSync(dirname(indexOut), { recursive: true })
  writeFileSync(indexOut, yamlStr + bodyStr + '\n', 'utf8')
  log(`\nIndex: ${indexOutRaw}`)
}

/** Render the complete SQT-DR markdown document. */
function renderSqtDr(
  ctx: JsonRecord,
  items: JsonRecord[],
  specId: string,
  outPath: string,
  nowText: string,
  inputDocs: JsonRecord,
  cwd: string,
): string {
  const template = readSqtDrTemplate(cwd)
  const run = asRecord(ctx['run'])
  const [overallDensityRow, moduleDensityRows, moduleFailureRateRow] = buildDensityTables(ctx, items, cwd)
  const respCounter = new Map<string, number>()
  const targetCounter = new Map<string, number>()
  const statusCounter = new Map<string, number>()
  for (const item of items) {
    const resp = responsibilityOf(item)
    respCounter.set(resp, (respCounter.get(resp) ?? 0) + 1)
    const target = pyStr(item['target_root_cause'] || '业务逻辑问题')
    targetCounter.set(target, (targetCounter.get(target) ?? 0) + 1)
    const status = pyStr(item['status'] || 'assigned')
    statusCounter.set(status, (statusCounter.get(status) ?? 0) + 1)
  }

  const ciRows: string[] = []
  const traceRows: string[] = []
  const impactRows: string[] = []
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index] ?? {}
    const sid = sqtDefIdOf(specId, item, index + 1)
    item['sqt_dr_id'] = sid
    const did = lowerPreserveHex(item['def_id'])
    const tc = tcIdOf(item)
    const mod = primaryModule(item)
    const mpath = modulePathOf(item)
    const target = pyStr(item['target_root_cause'] || '业务逻辑问题')
    const rawReg = item['regression_tcs']
    const regTcs = Array.isArray(rawReg) && rawReg.length > 0 ? rawReg : [tc]
    const impact = asRecord(item['requirement_impact'])
    const impactValue = pyStr(impact['action'] || impactAction(item))
    const impactReasonText = impactReason(item, impactValue)
    const [ciReq, ciEvidence] = ciRequirement(item)
    const ciStatus = ciReq === 'required' ? 'planned' : 'skipped'
    item['ci_regression_required'] = ciReq
    ciRows.push(
      `| ${sid} | ${regTcs.map(pyStr).join(', ')} | ${ciStatus} | ${ciReq} | ${ciEvidence} |`,
    )
    impactRows.push(
      `| ${sid} | ${tc} | ${impactValue} | ${txt(impactReasonText)} | ${pyTruthy(impact['upstream_stage']) ? pyStr(impact['upstream_stage']) : 'none'} | ${target} |`,
    )
    traceRows.push(
      `| ${did} | ${sid} | ${tc} | ${lowerPreserveHex(mod['module_id'])} | ${mpath} | `
      + `${pyStr(item['trace_status'] || 'missing')} | ${pyStr(item['trace_gap_reason'] || 'n/a')} |`,
    )
  }

  const fixGroups = buildFixGroups(items)
  const total = items.length
  const expectedFailureCount = items.filter(item => pyTruthy(item['expected_failure'])).length
  const complete = items.filter(item => item['trace_status'] === 'complete').length
  const validTarget = items.filter(
    item => VALID_ROOT.has(pyStr(item['target_root_cause'] || '业务逻辑问题')),
  ).length
  const validResp = items.filter(item => VALID_RESP.has(responsibilityOf(item))).length
  const impactMarked = items.filter(
    item => VALID_IMPACT.has(pyStr(asRecord(item['requirement_impact'])['action'])),
  ).length
  const closed = items.filter(
    item => ['verified', 'closed'].includes(pyStr(item['status'] || 'assigned')),
  ).length
  const closedCount = statusCounter.get('closed') ?? 0
  const ciRequiredCount = items.filter(item => item['ci_regression_required'] === 'required').length

  const docId = lowerPreserveHex(specId)
  let md = template
  let sourcePattern = 'project/tests/defect-reports/*/DEF-*/report.md'
  if (pyTruthy(ctx['_ctx_path'])) {
    sourcePattern = displayPath(
      join(dirname(pyStr(ctx['_ctx_path'])), 'DEF-*/report.md'),
      cwd,
    )
  }
  const replacements: Array<[string, string]> = [
    ['sqt-dr-{{YYYY}}-{{NNN}}', docId],
    ['{{SPEC_ID}}', docId],
    ['{{spec_id}}', docId],
    ['{{VERSION}}', '1.0'],
    ['{{DATETIME:YYYY-MM-DD HH:mm:ss}}', nowText],
    ['project/tests/defect-reports/*/DEF-*/report.md', sourcePattern],
  ]
  for (const [oldText, newText] of replacements) md = md.replaceAll(oldText, newText)

  const batchOverview = `## 1. 批次概览

| 指标 | 值 |
|------|-----|
| 文档编号 | ${docId} |
| 生成时间 | ${nowText} |
| run id | ${disp(run['run_id'])} |
| imei | ${disp(run['imei'])} |
| 总用例 / 通过 / 失败 / 错误 / 跳过 | ${pyStr(run['total'])} / ${pyStr(run['passed'])} / ${pyStr(run['failed'])} / ${pyStr(run['errored'])} / ${pyStr(run['skipped'])} |
| def 总数 | ${total} |
| 输入文档 | sqt_tc=${Array.isArray(inputDocs['sqt_tc']) ? inputDocs['sqt_tc'].length : 0}；sqt_tp=${Array.isArray(inputDocs['sqt_tp']) ? inputDocs['sqt_tp'].length : 0}；sys_req=${Array.isArray(inputDocs['sys_req']) ? inputDocs['sys_req'].length : 0} |
| 已关闭 def | ${closedCount} |
| 预期失败 def（@known-fail，不进阻塞修复） | ${expectedFailureCount} |
| 待修复/复测/补证据 def | ${total - closedCount - expectedFailureCount} |`

  const section2 = `## 2. 开发定位视图（fix group）

| 修复组 | def列表 | 责任分类 | 缺陷优先级 | 失败模式 | 建议定位链路 | 推荐处理 | 回归TC | 完成条件 |
|--------|---------|----------|--------|----------|--------------|----------|--------|----------|
${fixGroupOverviewRows(fixGroups)}

${fixGroupDetailSections(fixGroups)}

### 2.${fixGroups.length > 0 ? fixGroups.length + 1 : 2} 分类统计与根因分布

| 责任分类 | 数量 | 代表 def | 处理路径 |
|----------|------|----------|----------|
${classRows(respCounter, items)}

| target_root_cause | 数量 | 占比 |
|-------------------|------|------|
| protocol | ${targetCounter.get('protocol') ?? 0} | ${pct(targetCounter.get('protocol') ?? 0, total)} |
| logic | ${targetCounter.get('logic') ?? 0} | ${pct(targetCounter.get('logic') ?? 0, total)} |
| environment | ${targetCounter.get('environment') ?? 0} | ${pct(targetCounter.get('environment') ?? 0, total)} |
| requirement_ambiguous | ${targetCounter.get('requirement_ambiguous') ?? 0} | ${pct(targetCounter.get('requirement_ambiguous') ?? 0, total)} |

<!-- 禁止：§2 中禁止生成 \`### 2.x app-coding 推荐入口\` 小节；所有 app-coding 推荐唯一合法位置为 §8.2 -->`

  const section3 = `## 3. 缺陷密度分析

### 3.1 总体 TC 失败率

| 总TC数 | 失败TC数 | 失败率 |
|--------|----------|--------|
${overallDensityRow}

### 3.2 模块 TC 失败率

| 模块 | 模块路径 | 模块TC数 | 模块失败TC数 | 模块失败率 |
|------|----------|----------|--------------|------------|
${moduleDensityRows}

### 3.3 失败模块率

| 项目总模块数 | 本轮测试模块数 | 失败模块数 | 失败模块率 |
|--------------|----------------|------------|------------|
${moduleFailureRateRow}`

  const section4 = `## 4. 需求影响状态表

| 缺陷id | tc-id | requirement_impact.action | 判定理由 | upstream_stage | target_root_cause |
|--------|-------|---------------------------|----------|----------------|-------------------|
${impactRows.join('\n')}`

  const section5 = `## 5. 追溯矩阵

| 来源 def | 缺陷id | tc id | 责任模块 | 模块路径(app_src代码模块目录) | trace_status | trace_gap_reason |
|----------|--------|-------|----------|------------------------------|--------------|------------------|
${traceRows.join('\n')}`

  const section6 = `## 6. ci 回归计划

| 缺陷id | tc-id | ci 状态 | ci 要求 | 证据状态 |
|--------|-------|---------|---------|----------|
${ciRows.join('\n')}`

  const section7 = `## 7. kpi 汇总

| KPI | 当前值 | 目标值 | 状态 |
|-----|--------|--------|------|
| def追溯链完整率 | ${pct(complete, total)} | 100% | ${complete === total ? 'pass' : 'fail'} |
| 四类根因分类覆盖率 | ${pct(validTarget, total)} | 100% | ${validTarget === total ? 'pass' : 'fail'} |
| 责任分类覆盖率 | ${pct(validResp, total)} | 100% | ${validResp === total ? 'pass' : 'fail'} |
| 需求影响标记率 | ${pct(impactMarked, total)} | 100% | ${impactMarked === total ? 'pass' : 'fail'} |
| 缺陷闭环率 | ${pct(closed, total)} | ≥95% | ${total > 0 && closed * 100.0 / total >= 95.0 ? 'pass' : 'fail'} |
| ci回归沉淀率 | ${pct(ciRequiredCount, total)} | 100% | ${ciRequiredCount === total ? 'pass' : 'fail'} |`

  const displayOut = displayPath(outPath, cwd)
  const section8 = `## 8. 下一步推荐修复命令

### 8.1 上游反馈候选命令

${upstreamFeedbackCommands(fixGroups, outPath, cwd)}

### 8.2 app-coding 推荐入口

${fixGroupCommands(fixGroups, outPath, cwd)}

### 8.3 缺陷生命周期状态更新命令

开发完成 app-coding 修复后，按 DEF 或 fix group 更新缺陷生命周期状态：

- 修复开始：\`/yxspec:sqt-defect-feedback update --def <DEF-ID> --event fix_start --sqt-dr ${displayOut} --summary "开始修复 <fix-grp-ID>"\`
- 修复完成：\`/yxspec:sqt-defect-feedback update --def <DEF-ID> --event fix_pass --sqt-dr ${displayOut} --commit <commit-id> --build-result pass --build-log <build-log> --run-json <retest run.json> --summary "<fix-grp-ID> 修复完成"\`（LOOP-014：fix_pass 必须带 --run-json 且目标 TC 全 passed，或加 --assume 人工兜底）
- 修复失败：\`/yxspec:sqt-defect-feedback update --def <DEF-ID> --event fix_fail --sqt-dr ${displayOut} --build-result fail --build-log <build-log> --summary "修复失败原因"\`
- 补证据：\`/yxspec:sqt-defect-feedback backfill --def <DEF-ID> --sqt-dr ${displayOut} --evidence-file <补充证据>\`

### 8.4 测试复测与关闭命令

测试人员读取本章最新状态后执行复测：

- 修复状态为 \`fixed\` 且 ci 状态为 \`active\`：\`/yxspec:sqt-auto-test --retest-tc=<TC-ID[,...]> --device=<profile>\`（原子复测，仅跑受影响 TC，多个用逗号）
- 回归通过：\`/yxspec:sqt-defect-feedback update --def <DEF-ID> --event regression_pass --sqt-dr ${displayOut} --report <retest-batch-dir> --run-json <retest run.json> --summary "回归通过"\`（LOOP-014：regression_pass 必须带 --run-json 且目标 TC 全 passed，或加 --assume）
- 回归失败：\`/yxspec:sqt-defect-feedback update --def <DEF-ID> --event regression_fail --sqt-dr ${displayOut} --report <retest-batch-dir> --failure-signature "<失败签名>" --summary "回归失败"\`
- 关闭确认：\`/yxspec:sqt-defect-feedback close --def <DEF-ID> --sqt-dr ${displayOut} --evidence-file <关闭确认记录> --run-json <retest run.json> --summary "缺陷关闭"\`（LOOP-014：close_confirm 必须带 --run-json，或加 --assume）

### 8.5 闭环执行顺序

1. 若 \`8.1 上游反馈候选命令\` 存在候选，负责人先执行对应 \`/yxspec:feedback create\`，明确上游需求/接口/用例口径后再闭环相关 DEF。
2. 开发按 \`8.2 app-coding 推荐入口\` 执行对应 fix-grp 修复。
3. 开发验证编译和基础证据后，按 \`8.3\` 将 DEF 状态更新为 \`fixed\`，同步刷新本章下一步推荐。
4. 测试读取最新 SQT-DR；若 DEF 已 fixed / CI active，按 \`8.4\` 执行 \`/yxspec:sqt-auto-test\` 回归。
5. 测试回归通过后更新为 \`verified\`，项目负责人确认后执行 close，ci 状态进入 \`enforced\`。
6. 若回归失败，状态更新为 \`reopened\`，回到 \`8.2\` 重新派发修复。`

  md = replaceSection(md, '## 1. 批次概览', '## 2. 开发定位视图', batchOverview)
  md = replaceSection(md, '## 2. 开发定位视图', '## 3. 缺陷密度分析', section2)
  md = replaceSection(md, '## 3. 缺陷密度分析', '## 4. 需求影响状态表', section3)
  md = replaceSection(md, '## 4. 需求影响状态表', '## 5. 追溯矩阵', section4)
  md = replaceSection(md, '## 5. 追溯矩阵', '## 6. ci 回归计划', section5)
  md = replaceSection(md, '## 6. ci 回归计划', '## 7. kpi 汇总', section6)
  md = replaceSection(md, '## 7. kpi 汇总', '## 8. 下一步推荐修复命令', section7)
  const start = md.indexOf('## 8. 下一步推荐修复命令')
  md = md.slice(0, start) + section8.trimEnd() + '\n'
  return md
}

/** Process batch mode and generate per-domain SQT-DR files and index. */
function runBatchMode(
  args: Args,
  specId: string,
  cwd: string,
  log: (line: string) => void,
): number {
  const ctxDirRaw = args.ctxDir ?? ''
  if (!isDir(resolveAgainst(cwd, ctxDirRaw))) {
    throw new GenerateExitError(`ctx-dir not found: ${ctxDirRaw}`)
  }
  const ctxFiles = globUnder(ctxDirRaw, '**/def-ctx.json', cwd)
  if (ctxFiles.length === 0) {
    throw new GenerateExitError(`no def-ctx.json files found under ${ctxDirRaw}`)
  }
  const filterKey = args.ctxFilter ? normalizeForMatch(args.ctxFilter) : ''
  const matched: Array<{ path: string; ctx: JsonRecord }> = []
  for (const path of ctxFiles) {
    let parsed: unknown
    try {
      parsed = JSON.parse(readText(resolveAgainst(cwd, path)))
    } catch (error) {
      log(`SKIP ${path}: ${errorMessage(error)}`)
      continue
    }
    const ctx = asRecord(parsed)
    if (filterKey) {
      const runId = pyStr(getOr(asRecord(ctx['run']), 'run_id', ''))
      if (!normalizeForMatch(runId).startsWith(filterKey)) continue
    }
    matched.push({ path, ctx })
    log(`MATCH: ${path}  run_id=${pyStr(getOr(asRecord(ctx['run']), 'run_id', '?'))}`)
  }
  if (matched.length === 0) {
    log(`no def-ctx.json matched filter '${args.ctxFilter ?? ''}'. Available run_ids:`)
    for (const path of ctxFiles) {
      try {
        const ctx = asRecord(JSON.parse(readText(resolveAgainst(cwd, path))))
        log(`  ${pyStr(getOr(asRecord(ctx['run']), 'run_id', '?'))}  <- ${path}`)
      } catch (_error) {
        // Unreadable candidates are skipped in the diagnostic list.
        void _error
      }
    }
    return 1
  }
  const outDirRaw = args.outDir ?? ''
  const results: Array<{ domain: string; outPath: string }> = []
  const taskRows: JsonRecord[] = []
  for (const { path: ctxPath, ctx } of matched) {
    ctx['_ctx_path'] = ctxPath
    const run = asRecord(ctx['run'])
    const runId = pyStr(getOr(run, 'run_id', 'unknown'))
    const imei = pyStr(getOr(run, 'imei', 'unknown_imei'))
    const domain = extractDomainFromRunId(runId)
    const batchDirName = slugImeiTimestamp(imei, runId)
    const batchOutDir = join(outDirRaw, batchDirName)
    const domainOut = join(batchOutDir, `sqt-dr-${specId}-${domain}.md`)
    if (isFile(resolveAgainst(cwd, domainOut)) && !args.overwrite && !args.dryRun) {
      log(`SKIP [${domain}]: output exists ${domainOut} (use --overwrite)`)
      continue
    }
    const inputDocs = validateInputDocs(
      domainOut,
      splitCliPaths(args.sqtTc, cwd),
      splitCliPaths(args.sqtTp, cwd),
      splitCliPaths(args.sysReq, cwd),
      args.strict === true,
      cwd,
    )
    const items = loadItems(ctx, dirname(ctxPath), cwd, log)
    applySummaryPriorities(items)
    enhanceItemsFromInputDocs(items, inputDocs)
    applyUfBlocks(items, undefined, cwd, log)
    validateItems(ctx, items, args.strict === true)
    const nowText = formatDateTime()
    const md = renderSqtDr(ctx, items, specId, domainOut, nowText, inputDocs, cwd)
    log(
      `[${domain}] defects=${items.length} `
      + `trace_complete=${items.filter(item => item['trace_status'] === 'complete').length} `
      + `responsibility_classified=${items.filter(item => VALID_RESP.has(responsibilityOf(item))).length}`,
    )
    if (!args.dryRun) {
      const absOut = resolveAgainst(cwd, domainOut)
      mkdirSync(dirname(absOut), { recursive: true })
      writeFileSync(absOut, md, 'utf8')
    }
    taskRows.push({
      domain,
      defects: items.length,
      dr_path: posixPath(domainOut),
      now: nowText,
    })
    results.push({ domain, outPath: domainOut })
  }
  if (taskRows.length > 0 && !args.dryRun) {
    const taskFile = args.taskFile ?? ''
    writeConsolidatedTask(taskRows, taskFile, args.ctxFilter ?? '', cwd, log)
  }
  log(`\nBatch mode: ${results.length} domain(s) processed`)
  for (const { domain, outPath } of results) log(`  [${domain}] ${outPath}`)
  if (results.length > 0 && !args.dryRun) {
    const batchesMeta: JsonRecord[] = []
    for (const { domain, outPath: domainOut } of results) {
      const batchDir = dirname(domainOut)
      const batchName = basename(batchDir)
      let drText: string
      try {
        drText = readText(resolveAgainst(cwd, domainOut))
      } catch (_error) {
        continue
      }
      const fixGroups = extractFixGroupsFromDr(drText)
      const defCounts = countDefStatusesInDr(drText)
      const ciCounts = countCiStatusesInDr(drText)
      let runInfo: JsonRecord = {}
      for (const candidate of matched) {
        const candidateDomain = extractDomainFromRunId(
          pyStr(getOr(asRecord(candidate.ctx['run']), 'run_id', '')),
        )
        if (candidateDomain === domain) {
          runInfo = asRecord(candidate.ctx['run'])
          break
        }
      }
      batchesMeta.push({
        domain,
        imei: pyStr(getOr(runInfo, 'imei', 'unknown')),
        run_id: pyStr(getOr(runInfo, 'run_id', 'unknown')),
        dr_path: `project/specs/sqt-dr/${batchName}/sqt-dr-${specId}-${domain}.md`,
        task_path: '',
        def_total: defCounts['total'] ?? 0,
        def_open: defCounts['open'] ?? 0,
        def_assigned: defCounts['assigned'] ?? 0,
        def_fixing: defCounts['fixing'] ?? 0,
        def_fixed: defCounts['fixed'] ?? 0,
        def_verified: defCounts['verified'] ?? 0,
        def_closed: defCounts['closed'] ?? 0,
        def_reopened: defCounts['reopened'] ?? 0,
        ci_required: ciCounts['required'] ?? 0,
        ci_active: ciCounts['active'] ?? 0,
        ci_verified: ciCounts['verified'] ?? 0,
        ci_enforced: ciCounts['enforced'] ?? 0,
        ci_skipped: ciCounts['skipped'] ?? 0,
        fix_groups: fixGroups,
      })
    }
    const indexOut = join(outDirRaw, `sqt-dr-index-${specId}.md`)
    generateIndex(batchesMeta, indexOut, specId, args.ctxFilter ?? '', cwd, log)
  }
  return 0
}

/**
 * Run SQT-DR generation in single or batch mode.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and printed summary lines.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const lines: string[] = []
  const log = (line: string): void => {
    lines.push(line)
  }
  const cwd = ctx.cwd
  try {
    if (Boolean(args.ctxDir)) {
      if (!args.outDir) throw new GenerateExitError('--out-dir is required in batch mode (--ctx-dir)')
      const outDir = args.outDir
      const configPath = args.config || defaultConfigPath(outDir, cwd)
      const specId = validateSpecId(
        loadConfigSpecId(configPath, cwd),
        args.specId,
        args.allowSpecIdOverride === true,
      )
      const rc = runBatchMode(args, specId, cwd, log)
      return { exitCode: rc, output: lines.join('\n') }
    }
    if (!args.ctx) throw new GenerateExitError('--ctx is required in single mode (or use --ctx-dir for batch mode)')
    if (!args.out) throw new GenerateExitError('--out is required in single mode (or use --out-dir for batch mode)')
    const ctxPath = resolveAgainst(cwd, args.ctx)
    const outPath = args.out
    const taskPath = args.taskFile ?? ''
    const configPath = args.config || defaultConfigPath(outPath, cwd)
    const specId = validateSpecId(
      loadConfigSpecId(configPath, cwd),
      args.specId,
      args.allowSpecIdOverride === true,
    )
    if (isFile(resolveAgainst(cwd, outPath)) && !args.overwrite && !args.dryRun) {
      throw new GenerateExitError(`output exists: ${outPath} (use --overwrite)`)
    }
    const parsed: unknown = JSON.parse(readText(ctxPath))
    const ctxData = asRecord(parsed)
    ctxData['_ctx_path'] = ctxPath
    const inputDocs = validateInputDocs(
      outPath,
      splitCliPaths(args.sqtTc, cwd),
      splitCliPaths(args.sqtTp, cwd),
      splitCliPaths(args.sysReq, cwd),
      args.strict === true,
      cwd,
    )
    const items = loadItems(ctxData, dirname(ctxPath), cwd, log)
    applySummaryPriorities(items)
    enhanceItemsFromInputDocs(items, inputDocs)
    applyUfBlocks(items, undefined, cwd, log)
    validateItems(ctxData, items, args.strict === true)
    const nowText = formatDateTime()
    const md = renderSqtDr(ctxData, items, specId, outPath, nowText, inputDocs, cwd)
    const taskMd = `# task_sqt_defect_feedback

## 元数据

| key | value |
|-----|-------|
| stage_status | completed_with_warnings |
| sqt_dr_path | ${posixPath(outPath)} |
| generated_at | ${nowText} |
| sqt_tc_docs | ${Array.isArray(inputDocs['sqt_tc']) ? inputDocs['sqt_tc'].length : 0} |
| sqt_tp_docs | ${Array.isArray(inputDocs['sqt_tp']) ? inputDocs['sqt_tp'].length : 0} |
| sys_req_docs | ${Array.isArray(inputDocs['sys_req']) ? inputDocs['sys_req'].length : 0} |

## 任务清单

| id | name | type | module | action | verify | done | started_at | finished_at | duration |
|----|------|------|--------|--------|--------|------|------------|-------------|----------|
| SQT-DF-001 | Gate Check | analyse | sqt_defect_feedback | 检查 defect-reports / sqt-tc / sqt-tp / sys-req 输入 | 输入完整可读；文档计数已写入元数据 | true | ${nowText} | ${nowText} | 0s |
| SQT-DF-002 | 缺陷闭环分析 | analyse | sqt_defect_feedback | 生成精简 sqt-dr、责任分类、路由、KPI、ci 回归计划 | ${posixPath(outPath)} 已生成，ci 回归计划写入 §6 | true | ${nowText} | ${nowText} | 0s |
`
    log(
      `defects=${items.length} trace_complete=${items.filter(item => item['trace_status'] === 'complete').length} `
      + `responsibility_classified=${items.filter(item => VALID_RESP.has(responsibilityOf(item))).length}`,
    )
    if (args.dryRun) return { exitCode: 0, output: lines.join('\n') }
    const absOut = resolveAgainst(cwd, outPath)
    const absTask = resolveAgainst(cwd, taskPath)
    mkdirSync(dirname(absOut), { recursive: true })
    mkdirSync(dirname(absTask), { recursive: true })
    writeFileSync(absOut, md, 'utf8')
    writeFileSync(absTask, taskMd, 'utf8')
    log(outPath)
    log(taskPath)
    return { exitCode: 0, output: lines.join('\n') }
  } catch (error) {
    return { exitCode: 1, output: [...lines, errorMessage(error)].join('\n') }
  }
}
