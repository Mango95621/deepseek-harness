/**
 * Converted SQT DEF lifecycle helper: updates SQT-DR markdown status, CI
 * regression state, requirement impact, next-step recommendations, and index
 * summaries from repair and regression evidence.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/sqt-defect-feedback/sqt-defect-lifecycle
 */

import { statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import {
  asRecord,
  errorMessage,
  formatDateTime,
  formatFixedPy,
  globUnder,
  isDir,
  isFile,
  isRecord,
  pathExists,
  pyInt,
  pyRepr,
  pyStr,
  pyTruthy,
  readText,
  readTextStrict,
  relativePosix,
  resolveAgainst,
  splitLines,
  withFileLock,
  writeTextAtomic,
  type JsonRecord,
} from './helpers.ts'
import { dump as dumpYaml, safeLoad } from './fm-yaml.ts'

/** Valid DEF lifecycle statuses. */
export const VALID_DEF_STATUSES = [
  'open', 'assigned', 'fixing', 'fixed', 'verified', 'closed', 'reopened',
] as const

/** Valid lifecycle events. */
export const VALID_DEF_EVENTS = [
  'fix_start', 'fix_pass', 'fix_fail', 'triage_pass', 'regression_pass',
  'regression_fail', 'close_confirm', 'backfill_evidence',
] as const

/** Valid CI regression statuses. */
export const VALID_CI_STATUSES = [
  'planned', 'active', 'verified', 'enforced', 'reopened', 'retired', 'skipped',
] as const

const COLUMN_ALIASES: Record<string, readonly string[]> = {
  '缺陷id': ['缺陷ID', 'def-id', 'DEF-ID', 'DEF列表', 'def列表'],
  'def-id': ['缺陷id', '缺陷ID', 'DEF-ID'],
  '来源def': ['来源 DEF', '来源 DEF-ID', '来源def-id', '来源 def', 'source_def_id'],
  'def列表': ['DEF列表', '缺陷id', '缺陷ID', 'def-id', 'DEF-ID'],
  'def报告位置': ['DEF报告位置', '报告位置', 'report_path'],
  '修复组': ['FIX-GRP', 'fix-grp', 'fix group', 'fix_group'],
  'tc-id': ['TC-ID', 'tc id', 'TC ID', '回归用例', '发现用例'],
  '缺陷优先级': ['优先级', '缺陷优先级', 'def_priority', 'DEF优先级'],
  'ci 状态': ['CI 状态', 'CI状态', 'ci状态', '状态'],
  'ci 要求': ['CI 要求', 'CI要求', 'ci要求'],
  'kpi': ['KPI'],
  'ci': ['CI'],
}

const ALLOWED_DEF_TRANSITIONS = new Set<string>([
  'open->fixing',
  'assigned->fixing',
  'reopened->fixing',
  'assigned->fixed',
  'fixing->fixed',
  'reopened->fixed',
  'fixing->assigned',
  'fixed->verified',
  'fixed->reopened',
  'verified->reopened',
  'closed->reopened',
  'verified->closed',
  'open->verified',
])

const VALID_RESP_CN = new Set(['测试环境', '待确定', '测试用例', '测试脚本', '编码修复', 'UF阻塞'])
const ENG_TO_CN_RESP: Record<string, string> = {
  test_env: '测试环境',
  environment: '测试环境',
  uncertain: '待确定',
  test_case: '测试用例',
  test_script: '测试脚本',
  app_code: '编码修复',
  blocked_by_uf: 'UF阻塞',
}
const STAGE_CMD_OVERRIDES: Record<string, string> = {
  sys_elicitation: '/yxspec:prd-analysis',
}
const TC_ID_PREFIX_PATTERNS = [
  /^sqt-tc-\d{4}-\d{3}-/i,
  /^tlc25-\d{4}-/i,
]

const LIFECYCLE_COMMANDS = [
  'status', 'update', 'close', 'backfill', 'validate', 'sync-index',
] as const

/** Model-facing description of the SQT DEF lifecycle operations. */
export const description = 'Run one SQT DEF lifecycle command (status, update, close, backfill, '
  + 'validate, or sync-index) against a sqt-dr markdown file and report the result.'

/** Operation parameters mirroring the original `sqt_defect_lifecycle.py` CLI. */
export const parameters = {
  command: {
    type: 'string',
    required: true,
    enum: LIFECYCLE_COMMANDS,
    description: 'Lifecycle subcommand.',
  },
  defId: {
    type: 'string',
    description: 'Source def-id or sqt-dr def-id (required for status/update/close/backfill).',
  },
  sqtDr: {
    type: 'string',
    description: 'sqt-dr path; defaults to newest project/specs/sqt-dr/sqt-dr-*.md.',
  },
  ciRegressionSet: {
    type: 'string',
    description: 'Deprecated; CI regression plan is read from sqt-dr section 6.',
  },
  tcId: {
    type: 'string',
    description: 'Override regression tc id.',
  },
  report: {
    type: 'array',
    items: { type: 'string' },
    description: 'Retest defect-report batch directories.',
  },
  log: {
    type: 'array',
    items: { type: 'string' },
    description: 'Log evidence paths.',
  },
  evidenceFile: {
    type: 'array',
    items: { type: 'string' },
    description: 'Evidence file paths.',
  },
  evidenceDir: {
    type: 'array',
    items: { type: 'string' },
    description: 'Evidence directories (bounded shallow scan).',
  },
  failureSignature: {
    type: 'string',
    description: 'Failure signature override for evidence matching.',
  },
  commit: {
    type: 'string',
    description: 'Fix commit ID.',
  },
  buildResult: {
    type: 'string',
    enum: ['pass', 'fail', 'assumed_pass'],
    description: 'Build result for fix evidence.',
  },
  buildLog: {
    type: 'string',
    description: 'Build log path or assumed marker.',
  },
  summary: {
    type: 'string',
    default: '',
    description: 'Evidence summary.',
  },
  assume: {
    type: 'boolean',
    description: 'Mark evidence as assumed rather than real.',
  },
  runJson: {
    type: 'string',
    description: 'Latest retest run.json path for the LOOP-014 PASS gate.',
  },
  retestStability: {
    type: 'integer',
    default: 2,
    description: 'Accepted for CLI parity (LOOP-014 stability setting).',
  },
  reclass: {
    type: 'string',
    description: 'Reclassification responsibility class.',
  },
  dryRun: {
    type: 'boolean',
    description: 'Print planned update without writing files.',
  },
  event: {
    type: 'string',
    enum: ['close_confirm', 'fix_fail', 'fix_pass', 'fix_start', 'regression_fail', 'regression_pass', 'triage_pass'],
    description: 'Lifecycle event for update.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Column map from header names and aliases to zero-based positions. */
type ColMap = Map<string, number>

/** Parsed markdown table location and header metadata. */
interface TableInfo {
  headerIdx: number
  sectionEnd: number
  header: string[]
  colmap: ColMap
}

/** Current time formatted for SQT-DR audit rows. */
function now(): string {
  return formatDateTime()
}

/** Read a value from a record with Python `dict.get(key, default)` semantics. */
function getOr(record: JsonRecord, key: string, fallback: unknown): unknown {
  return Object.hasOwn(record, key) ? record[key] : fallback
}

/** Resolve a caller-supplied path against cwd, with fallback default. */
function resolvePathInput(pathText: string | undefined, fallback: string | null, cwd: string): string {
  if (pathText) return resolveAgainst(cwd, pathText)
  if (fallback === null) throw new Error('path is required')
  return fallback
}

/** Relative posix display path for messages. */
function relRef(path: string, cwd: string): string {
  return relativePosix(path, cwd, cwd)
}

/**
 * Find the newest SQT-DR index path, or null when none exists.
 * @param cwd - cwd input.
 * @returns The result.
 */
export function defaultSqtDrIndexPath(cwd: string): string | null {
  const dirRaw = resolve(cwd, 'project', 'specs', 'sqt-dr')
  const files = globUnder(dirRaw, 'sqt-dr-index-*.md', cwd)
  if (files.length === 0) return null
  let latest = files[0] ?? ''
  let latestTime = -Infinity
  for (const file of files) {
    try {
      const mtime = statMtime(file)
      if (mtime > latestTime) {
        latestTime = mtime
        latest = file
      }
    } catch (_error) {
      // Unreadable candidates cannot be selected.
      void _error
    }
  }
  return latest
}

/** Read modification time in milliseconds for candidate selection. */
function statMtime(path: string): number {
  return statSync(path).mtimeMs
}

/**
 * Find the newest per-domain or legacy SQT-DR path, excluding index files.
 * @param cwd - workspace root.
 * @returns newest sqt-dr path.
 */
export function defaultSqtDrPath(cwd: string): string {
  const dirRaw = resolve(cwd, 'project', 'specs', 'sqt-dr')
  const files = globUnder(dirRaw, '**/sqt-dr-*.md', cwd)
  const perDomain = files.filter(file => !basename(file).includes('index-'))
  if (perDomain.length === 0) {
    throw new Error('no sqt-dr found under project/specs/sqt-dr (excluding index)')
  }
  let latest = perDomain[0] ?? ''
  let latestTime = -Infinity
  for (const file of perDomain) {
    try {
      const mtime = statMtime(file)
      if (mtime > latestTime) {
        latestTime = mtime
        latest = file
      }
    } catch (_error) {
      // Unreadable candidates cannot be selected.
      void _error
    }
  }
  return latest
}

/**
 * Parse the frontmatter of an index and return batch entries with resolved DR paths.
 * @param indexPath - index markdown path.
 * @param cwd - workspace root.
 * @returns normalized batch records.
 */
export function resolveDomainDrsFromIndex(indexPath: string, cwd: string): JsonRecord[] {
  const text = readText(resolveAgainst(cwd, indexPath))
  const match = /^---\s*\n([\s\S]*?)\n---/.exec(text)
  if (match === null) return []
  const yamlText = match[1] ?? ''
  let batches: JsonRecord[] = []
  try {
    const data = safeLoad(yamlText)
    const batchesRaw = isRecord(data) && Array.isArray(data['batches']) ? data['batches'] : []
    for (const raw of batchesRaw) {
      if (!isRecord(raw)) continue
      const entry: JsonRecord = {
        imei: pyStr(getOr(raw, 'imei', '')),
        run_id: pyStr(getOr(raw, 'run_id', '')),
        domain: pyStr(getOr(raw, 'domain', 'unknown')),
        dr_path: pyStr(getOr(raw, 'dr_path', '')),
        task_path: pyStr(getOr(raw, 'task_path', '')),
        def_total: pyInt(getOr(raw, 'def_total', 0)),
        def_open: pyInt(getOr(raw, 'def_open', 0)),
        def_assigned: pyInt(getOr(raw, 'def_assigned', 0)),
        def_fixing: pyInt(getOr(raw, 'def_fixing', 0)),
        def_fixed: pyInt(getOr(raw, 'def_fixed', 0)),
        def_verified: pyInt(getOr(raw, 'def_verified', 0)),
        def_closed: pyInt(getOr(raw, 'def_closed', 0)),
        def_reopened: pyInt(getOr(raw, 'def_reopened', 0)),
        ci_status: pyStr(getOr(raw, 'ci_status', 'planned')),
        ci_required: pyInt(getOr(raw, 'ci_required', 0)),
        ci_active: pyInt(getOr(raw, 'ci_active', 0)),
        ci_verified: pyInt(getOr(raw, 'ci_verified', 0)),
        ci_enforced: pyInt(getOr(raw, 'ci_enforced', 0)),
        ci_skipped: pyInt(getOr(raw, 'ci_skipped', 0)),
        review_status: pyStr(getOr(raw, 'review_status', 'pending')),
      }
      const drPath = typeof entry['dr_path'] === 'string' ? entry['dr_path'] : ''
      if (drPath && !drPath.startsWith('/')) {
        const absPath = resolve(cwd, drPath)
        if (isFile(absPath)) entry['_abs_dr_path'] = absPath
      }
      batches.push(entry)
    }
    return batches
  } catch (_error) {
    // Fall through to the legacy line-by-line parser.
    void _error
  }

  batches = []
  let currentBatch: JsonRecord | null = null
  let inFixGroups = false
  for (const line of splitLines(yamlText)) {
    const batchMatch = /^\s+-\s+imei:/.exec(line)
    if (batchMatch !== null) {
      if (currentBatch !== null) batches.push(currentBatch)
      currentBatch = {}
      inFixGroups = false
      const imeiMatch = /imei:\s*"([^"]*)"/.exec(line)
      if (imeiMatch !== null) currentBatch['imei'] = imeiMatch[1] ?? ''
      continue
    }
    if (currentBatch === null) continue
    if (line.trim().startsWith('fix_groups:')) {
      inFixGroups = true
      continue
    }
    if (inFixGroups) continue
    const stringKeys = ['domain', 'run_id', 'dr_path', 'task_path', 'ci_status', 'review_status']
    let matchedString = false
    for (const key of stringKeys) {
      const keyMatch = new RegExp(`${key}:\\s*(.+)`).exec(line)
      if (keyMatch !== null) {
        currentBatch[key] = (keyMatch[1] ?? '').trim().replace(/^"|"$/g, '')
        matchedString = true
        break
      }
    }
    void matchedString
    const numericKeys = [
      'def_total', 'def_open', 'def_assigned', 'def_fixing', 'def_fixed',
      'def_verified', 'def_closed', 'def_reopened',
      'ci_required', 'ci_active', 'ci_verified', 'ci_enforced', 'ci_skipped',
    ]
    for (const key of numericKeys) {
      const keyMatch = new RegExp(`${key}:\\s*(\\d+)`).exec(line)
      if (keyMatch !== null) {
        currentBatch[key] = Number.parseInt(keyMatch[1] ?? '0', 10)
        break
      }
    }
  }
  if (currentBatch !== null) batches.push(currentBatch)
  for (const batch of batches) {
    const drPath = typeof batch['dr_path'] === 'string' ? batch['dr_path'] : ''
    if (drPath && !drPath.startsWith('/')) {
      const absPath = resolve(cwd, drPath)
      if (isFile(absPath)) batch['_abs_dr_path'] = absPath
    }
  }
  return batches
}

/**
 * Build the complete YAML frontmatter for a SQT-DR index.
 * @param batches - batch summary entries.
 * @param specId - project spec id.
 * @param filterStr - run_id filter text.
 * @param nowText - generation time text.
 * @returns frontmatter string including both `---` delimiters.
 */
export function buildIndexYaml(
  batches: JsonRecord[],
  specId: string,
  filterStr: string,
  nowText: string,
): string {
  const totalDefs = batches.reduce((sum, batch) => sum + pyNumber(getOr(batch, 'def_total', 0)), 0)
  const entries: JsonRecord[] = []
  for (const batch of batches) {
    const entry: JsonRecord = {
      imei: getOr(batch, 'imei', ''),
      run_id: getOr(batch, 'run_id', ''),
      domain: getOr(batch, 'domain', 'unknown'),
      dr_path: getOr(batch, 'dr_path', ''),
      task_path: getOr(batch, 'task_path', ''),
      def_total: getOr(batch, 'def_total', 0),
      def_open: getOr(batch, 'def_open', 0),
      def_assigned: getOr(batch, 'def_assigned', 0),
      def_fixing: getOr(batch, 'def_fixing', 0),
      def_fixed: getOr(batch, 'def_fixed', 0),
      def_verified: getOr(batch, 'def_verified', 0),
      def_closed: getOr(batch, 'def_closed', 0),
      def_reopened: getOr(batch, 'def_reopened', 0),
      ci_status: getOr(batch, 'ci_status', 'planned'),
      ci_required: getOr(batch, 'ci_required', 0),
      ci_active: getOr(batch, 'ci_active', 0),
      ci_verified: getOr(batch, 'ci_verified', 0),
      ci_enforced: getOr(batch, 'ci_enforced', 0),
      ci_skipped: getOr(batch, 'ci_skipped', 0),
      review_status: getOr(batch, 'review_status', 'pending'),
    }
    const fixGroups = getOr(batch, 'fix_groups', null)
    if (pyTruthy(fixGroups)) entry['fix_groups'] = fixGroups
    entries.push(entry)
  }
  const top: JsonRecord = {
    schema: 'sqt-dr-index/v1',
    spec_id: specId,
    generated_at: nowText,
    filter: filterStr || '(all)',
    batch_count: batches.length,
    total_defs: totalDefs,
    batches: entries,
  }
  return `---\n${dumpYaml(top, true, false, false).trimEnd()}\n---`
}

/** Numeric coercion matching safe arithmetic on JSON counts. */
function pyNumber(value: unknown): number {
  if (typeof value === 'number') return value
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'string' && value.trim() !== '') return Number(value)
  return 0
}

/** Python `str.format` of one decimal percentage used by the index body. */
function pctOne(part: number, total: number): string {
  return total ? `${formatFixedPy(part / total * 100, 1)}%` : 'N/A'
}

/**
 * Rebuild the markdown body tables for a SQT-DR index.
 * @param batches - batch summary entries.
 * @returns markdown body from the title through section 4.
 */
export function rebuildIndexBody(batches: JsonRecord[]): string {
  const lines: string[] = ['']
  lines.push('# SQT-DR 索引报告 — {{SPEC_ID}}')
  lines.push('')
  const totalDefs = batches.reduce((sum, batch) => sum + pyNumber(getOr(batch, 'def_total', 0)), 0)
  lines.push(`> 生成时间：{DATETIME}　|　筛选条件：\`{FILTER}\`　|　批次总数：${batches.length}　|　DEF 总数：${totalDefs}`)
  lines.push('> 本报告为批量模式自动生成的跨域索引。每个域独立 SQT-DR 位于对应子目录中。')
  lines.push('> 当某域所有 DEF 均已关闭，该域在 ## 1 批次总览中标记为 `closed`。')
  lines.push('> **注意**：本文件所有数据由 `sync-index` 从 per-domain DR 派生，无独立状态。')
  lines.push('> DEF 状态（open/assigned/fixing/fixed/verified/closed/reopened）与 ci 状态取值域权威见 `_sqt-constants.md §0.22 / §0.23`；状态机与生命周期操作速查见 sqt-defect-feedback 命令「缺陷生命周期状态机与操作参考」节。')
  lines.push('')
  lines.push('---')
  lines.push('')
  lines.push('## 1. 批次总览')
  lines.push('')
  lines.push('| 域 | 设备IMEI | Run ID | DEF总数 | 未修复 | 已修复 | 已验证 | 已关闭 | CI状态 | Review |')
  lines.push('|---|---------|--------|---------|--------|--------|--------|--------|--------|--------|')
  for (const batch of batches) {
    const total = pyNumber(getOr(batch, 'def_total', 0))
    const fixed = pyNumber(getOr(batch, 'def_fixed', 0))
    const verified = pyNumber(getOr(batch, 'def_verified', 0))
    const closed = pyNumber(getOr(batch, 'def_closed', 0))
    const openCount = pyNumber(
      getOr(batch, 'def_open', total - fixed - verified - closed),
    )
    lines.push(
      `| ${pyStr(getOr(batch, 'domain', '?'))} | ${pyStr(getOr(batch, 'imei', '?'))} | ${pyStr(getOr(batch, 'run_id', '?'))} | ${total} | `
      + `${openCount} | ${fixed} | ${verified} | ${closed} | `
      + `${pyStr(getOr(batch, 'ci_status', 'planned'))} | ${pyStr(getOr(batch, 'review_status', 'pending'))} |`,
    )
  }
  lines.push('')
  lines.push('---')
  lines.push('')
  lines.push('## 2. 各域 Fix Group 汇总')
  lines.push('')
  for (const batch of batches) {
    lines.push(`### ${pyStr(getOr(batch, 'domain', '?'))} 域`)
    lines.push('')
    lines.push(
      `- **设备**: ${pyStr(getOr(batch, 'imei', '?'))}　|　**Run**: ${pyStr(getOr(batch, 'run_id', '?'))}　|　`
      + `**DEF**: ${pyNumber(getOr(batch, 'def_total', 0))} (已修复 ${pyNumber(getOr(batch, 'def_fixed', 0))} / `
      + `已验证 ${pyNumber(getOr(batch, 'def_verified', 0))} / 已关闭 ${pyNumber(getOr(batch, 'def_closed', 0))})`,
    )
    const drPath = pyStr(getOr(batch, 'dr_path', ''))
    lines.push(`- **报告**: [${drPath}](${drPath})`)
    lines.push('')
    const fixGroups = getOr(batch, 'fix_groups', null)
    if (pyTruthy(fixGroups) && Array.isArray(fixGroups)) {
      lines.push('| Fix Group | 责任分类 | DEF数 | 缺陷优先级 |')
      lines.push('|-----------|----------|-------|--------|')
      for (const fg of fixGroups) {
        if (!isRecord(fg)) continue
        lines.push(
          `| ${pyStr(getOr(fg, 'id', '?'))} | ${pyStr(getOr(fg, 'responsibility', '?'))} | `
          + `${pyNumber(getOr(fg, 'def_count', 0))} | ${pyStr(getOr(fg, 'priority', '?'))} |`,
        )
      }
    } else {
      lines.push('无 Fix Group')
    }
    lines.push('')
  }
  lines.push('---')
  lines.push('')
  lines.push('## 3. 跨域 CI 回归总览')
  lines.push('')
  lines.push('| 域 | DEF数 | CI需要 | CI已激活 | CI已验证 | CI已强制执行 | CI跳过 |')
  lines.push('|----|-------|--------|---------|---------|-------------|--------|')
  for (const batch of batches) {
    lines.push(
      `| ${pyStr(getOr(batch, 'domain', '?'))} | ${pyNumber(getOr(batch, 'def_total', 0))} | ${pyNumber(getOr(batch, 'ci_required', 0))} | `
      + `${pyNumber(getOr(batch, 'ci_active', 0))} | ${pyNumber(getOr(batch, 'ci_verified', 0))} | `
      + `${pyNumber(getOr(batch, 'ci_enforced', 0))} | ${pyNumber(getOr(batch, 'ci_skipped', 0))} |`,
    )
  }
  lines.push('')
  lines.push('---')
  lines.push('')
  lines.push('## 4. 闭环进度看板')
  lines.push('')
  lines.push('| 域 | open | assigned | fixing | fixed | verified | closed | reopened | 闭环率 |')
  lines.push('|----|------|----------|--------|-------|----------|--------|----------|--------|')
  for (const batch of batches) {
    const total = pyNumber(getOr(batch, 'def_total', 0))
    const rate = total ? pctOne(pyNumber(getOr(batch, 'def_closed', 0)), total) : 'N/A'
    lines.push(
      `| ${pyStr(getOr(batch, 'domain', '?'))} | ${pyNumber(getOr(batch, 'def_open', 0))} | ${pyNumber(getOr(batch, 'def_assigned', 0))} | `
      + `${pyNumber(getOr(batch, 'def_fixing', 0))} | ${pyNumber(getOr(batch, 'def_fixed', 0))} | ${pyNumber(getOr(batch, 'def_verified', 0))} | `
      + `${pyNumber(getOr(batch, 'def_closed', 0))} | ${pyNumber(getOr(batch, 'def_reopened', 0))} | ${rate} |`,
    )
  }
  lines.push('')
  lines.push('> 闭环率 = closed / def_total × 100%。所有域闭环率达到 100% 后方可关闭本批次。')
  lines.push('')
  return lines.join('\n')
}

/**
 * Count DEF statuses from §2 detail tables in a per-domain SQT-DR.
 * @param drText - dr text input.
 * @returns The result.
 */
export function countDefStatusesInDr(drText: string): Record<string, number> {
  const counts: Record<string, number> = {
    total: 0, open: 0, assigned: 0, fixing: 0,
    fixed: 0, verified: 0, closed: 0, reopened: 0,
  }
  let inDetail = false
  for (const line of splitLines(drText)) {
    if (line.startsWith('### 2.') && !line.includes('分类统计')) {
      inDetail = true
      continue
    }
    if (line.startsWith('### 2.') && line.includes('分类统计')) {
      inDetail = false
      continue
    }
    if (!inDetail) continue
    const stripped = line.trim()
    if (!stripped.startsWith('| def-')) continue
    const cells = splitMdRow(stripped)
    if (cells.length >= 6) {
      const status = (cells[5] ?? '').toLowerCase()
      counts['total'] = (counts['total'] ?? 0) + 1
      if (Object.hasOwn(counts, status)) counts[status] = (counts[status] ?? 0) + 1
    }
  }
  return counts
}

/**
 * Count CI statuses from the §6 CI regression plan table in a per-domain SQT-DR.
 * @param drText - dr text input.
 * @returns The result.
 */
export function countCiStatusesInDr(drText: string): Record<string, number> {
  const counts: Record<string, number> = {}
  let inSection = false
  for (const line of splitLines(drText)) {
    if (line.startsWith('## 6. ci 回归计划') || line.startsWith('## 6. CI 回归计划')) {
      inSection = true
      continue
    }
    if (inSection && line.startsWith('## ')) break
    if (!inSection) continue
    const stripped = line.trim()
    if (!stripped.startsWith('| ') || stripped.includes('缺陷id')) continue
    const cells = splitMdRow(stripped)
    if (cells.length >= 3) {
      const status = (cells[2] ?? '').toLowerCase()
      counts[status] = (counts[status] ?? 0) + 1
    }
  }
  return counts
}

/**
 * Synchronize an index file from referenced per-domain DRs under a lock.
 * @param indexPath - index markdown path.
 * @param dryRun - report without writing when true.
 * @param cwd - workspace root.
 * @param log - optional output line sink.
 * @returns number of updated batches.
 */
export function syncIndexFromDomainDrs(
  indexPath: string,
  dryRun: boolean,
  cwd: string,
  log: (line: string) => void = () => {},
): number {
  const lockPath = `${resolveAgainst(cwd, indexPath)}.lock`
  return withFileLock(lockPath, () => syncIndexImpl(indexPath, dryRun, cwd, log))
}

/** Synchronize an index without acquiring the lock. */
function syncIndexImpl(
  indexPath: string,
  dryRun: boolean,
  cwd: string,
  log: (line: string) => void,
): number {
  const batches = resolveDomainDrsFromIndex(indexPath, cwd)
  if (batches.length === 0) {
    log(`no domain DRs found in index: ${indexPath}`)
    return 0
  }
  const nowText = now()
  const text = readText(resolveAgainst(cwd, indexPath))
  let updated = 0
  for (const batch of batches) {
    const drPath = batch['_abs_dr_path']
    if (typeof drPath !== 'string' || !drPath) continue
    let drText: string
    try {
      drText = readText(drPath)
    } catch (_error) {
      continue
    }
    const defCounts = countDefStatusesInDr(drText)
    const ciCounts = countCiStatusesInDr(drText)
    const totalNew = defCounts['total'] ?? 0
    const openNew = defCounts['open'] ?? 0
    const assignedNew = defCounts['assigned'] ?? 0
    const fixingNew = defCounts['fixing'] ?? 0
    const fixedNew = defCounts['fixed'] ?? 0
    const verifiedNew = defCounts['verified'] ?? 0
    const closedNew = defCounts['closed'] ?? 0
    const reopenedNew = defCounts['reopened'] ?? 0
    const changed = batch['def_total'] !== totalNew
      || batch['def_open'] !== openNew
      || batch['def_assigned'] !== assignedNew
      || batch['def_fixing'] !== fixingNew
      || batch['def_fixed'] !== fixedNew
      || batch['def_verified'] !== verifiedNew
      || batch['def_closed'] !== closedNew
      || batch['def_reopened'] !== reopenedNew
      || batch['ci_required'] !== (ciCounts['required'] ?? 0)
      || batch['ci_active'] !== (ciCounts['active'] ?? 0)
      || batch['ci_verified'] !== (ciCounts['verified'] ?? 0)
      || batch['ci_enforced'] !== (ciCounts['enforced'] ?? 0)
      || batch['ci_skipped'] !== (ciCounts['skipped'] ?? 0)
    if (!changed) continue
    batch['def_total'] = totalNew
    batch['def_open'] = openNew
    batch['def_assigned'] = assignedNew
    batch['def_fixing'] = fixingNew
    batch['def_fixed'] = fixedNew
    batch['def_verified'] = verifiedNew
    batch['def_closed'] = closedNew
    batch['def_reopened'] = reopenedNew
    batch['ci_required'] = ciCounts['required'] ?? 0
    batch['ci_active'] = ciCounts['active'] ?? 0
    batch['ci_verified'] = ciCounts['verified'] ?? 0
    batch['ci_enforced'] = ciCounts['enforced'] ?? 0
    batch['ci_skipped'] = ciCounts['skipped'] ?? 0
    const enforced = ciCounts['enforced'] ?? 0
    const verifiedCount = ciCounts['verified'] ?? 0
    const active = ciCounts['active'] ?? 0
    if (enforced >= totalNew) batch['ci_status'] = 'enforced'
    else if (enforced > 0) batch['ci_status'] = 'enforced'
    else if (verifiedCount > 0) batch['ci_status'] = 'verified'
    else if (active > 0) batch['ci_status'] = 'active'
    else batch['ci_status'] = 'planned'
    updated += 1
    const domain = pyStr(getOr(batch, 'domain', 'unknown'))
    log(
      `SYNC-INDEX [${domain}]: total=${totalNew} open=${openNew} `
      + `assigned=${assignedNew} fixing=${fixingNew} fixed=${fixedNew} `
      + `verified=${verifiedNew} closed=${closedNew} reopened=${reopenedNew} `
      + `ci=${pyStr(batch['ci_status'])}`,
    )
  }
  if (updated === 0) {
    log('index up-to-date (no changes detected)')
    return 0
  }
  let specId = 'unknown'
  let filterStr = ''
  const match = /^---\s*\n([\s\S]*?)\n---/.exec(text)
  if (match !== null) {
    try {
      const top = safeLoad(match[1] ?? '')
      if (isRecord(top)) {
        specId = pyStr(getOr(top, 'spec_id', 'unknown'))
        filterStr = pyStr(getOr(top, 'filter', ''))
      }
    } catch (_error) {
      // Unreadable frontmatter keeps the default spec id and filter.
      specId = 'unknown'
      filterStr = ''
    }
  }
  const newYaml = buildIndexYaml(batches, specId, filterStr, nowText)
  let newBody = rebuildIndexBody(batches)
  newBody = newBody.replaceAll('{{SPEC_ID}}', specId)
  newBody = newBody.replaceAll('{{DATETIME}}', nowText)
  newBody = newBody.replaceAll('{{FILTER}}', filterStr || '(all)')
  const yamlEnd = text.indexOf('---', 3) + 3
  let outputText = text
  if (yamlEnd > 3) outputText = newYaml + newBody + '\n'
  if (!dryRun) {
    writeTextAtomic(resolveAgainst(cwd, indexPath), outputText)
    log(`index synced: ${updated} domain(s) updated in ${relRef(indexPath, cwd)}`)
  } else {
    log(`[dry-run] index would sync ${updated} domain(s)`)
  }
  return updated
}

/**
 * Convert a source or SQT-DR DEF id to the compact `def-YYYY-XXXX` form.
 * @param defId - def id input.
 * @returns The result.
 */
export function sourceDefFromAny(defId: string): string {
  const sqtMatch = /sqt-dr-(\d{4})-\d{3}-def-(\d{4})$/i.exec(defId || '')
  if (sqtMatch !== null) return `def-${sqtMatch[1] ?? ''}-${sqtMatch[2] ?? ''}`
  const direct = /(def-\d{4}-\d{4})$/i.exec(defId || '')
  return direct !== null ? (direct[1] ?? '').toLowerCase() : defId
}

/**
 * Normalize a DEF id to compact key form.
 * @param defId - def id input.
 * @returns The result.
 */
export function normalizeDefKey(defId: string): string {
  return sourceDefFromAny(defId)
}

/**
 * Normalize a TC id by stripping known SQT prefixes and lowercasing.
 * @param tcId - raw TC id.
 * @returns normalized lowercase TC id.
 */
export function normalizeTcId(tcId: string): string {
  if (!tcId) return ''
  let value = tcId.trim()
  for (const pattern of TC_ID_PREFIX_PATTERNS) value = value.replace(pattern, '')
  return value.toLowerCase()
}

/** Detail payload from the LOOP-014 target-TC pass check. */
export interface TargetTcCheck {
  /** Map of requested TC id to matched case statuses. */
  matched: Record<string, string[]>
  /** Requested TC ids with no matching case. */
  unmatched: string[]
  /** The run.json path supplied by the caller. */
  run_json: string
  /** Optional failure reason. */
  error?: string
}

/**
 * Check whether every requested TC id has all matching run.json cases passed.
 * @param runJsonPath - path to run.json.
 * @param tcIds - requested TC ids.
 * @param cwd - workspace root for relative paths.
 * @returns pass flag and per-TC detail.
 */
export function allTargetTcPassed(
  runJsonPath: string,
  tcIds: readonly string[],
  cwd: string,
): [boolean, TargetTcCheck] {
  const detail: TargetTcCheck = { matched: {}, unmatched: [], run_json: runJsonPath }
  if (!runJsonPath) {
    detail.error = 'run_json path empty'
    return [false, detail]
  }
  const resolved = resolveAgainst(cwd, runJsonPath)
  if (!isFile(resolved)) {
    detail.error = `run.json not found: ${runJsonPath}`
    return [false, detail]
  }
  let data: unknown
  try {
    data = JSON.parse(readText(resolved))
  } catch (error) {
    detail.error = `run.json parse failed: ${errorMessage(error)}`
    return [false, detail]
  }
  const root = asRecord(data)
  const casesRaw = root['cases'] ?? []
  if (!Array.isArray(casesRaw)) {
    detail.error = 'run.json has no cases[]'
    return [false, detail]
  }
  const normMap = new Map<string, JsonRecord[]>()
  for (const rawCase of casesRaw) {
    if (!isRecord(rawCase)) continue
    const ctc = rawCase['tc_id'] || rawCase['case_id'] || ''
    const nkey = normalizeTcId(pyStr(ctc))
    if (nkey) {
      const list = normMap.get(nkey) ?? []
      list.push(rawCase)
      normMap.set(nkey, list)
    }
  }
  let allPass = true
  for (const tc of tcIds) {
    const nkey = normalizeTcId(pyStr(tc))
    if (!nkey) {
      detail.unmatched.push(tc)
      allPass = false
      continue
    }
    const matchedCases = normMap.get(nkey)
    if (matchedCases === undefined || matchedCases.length === 0) {
      detail.unmatched.push(tc)
      allPass = false
      continue
    }
    const statuses = matchedCases.map((caseRecord) => {
      const status = Object.hasOwn(caseRecord, 'status') ? pyStr(caseRecord['status']) : ''
      return status.toLowerCase()
    })
    detail.matched[tc] = statuses
    if (statuses.some(status => status !== 'passed')) allPass = false
  }
  return [allPass, detail]
}

/** Return canonical column name plus aliases. */
function columnNames(name: string): string[] {
  const aliases = COLUMN_ALIASES[name]
  return aliases ? [name, ...aliases] : [name]
}

/** Build the column-name lookup table from a markdown header row. */
function buildColmap(header: readonly string[]): ColMap {
  const colmap: ColMap = new Map()
  for (let pos = 0; pos < header.length; pos += 1) {
    colmap.set(header[pos] ?? '', pos)
  }
  for (let pos = 0; pos < header.length; pos += 1) {
    const name = header[pos] ?? ''
    if (!colmap.has(name.toLowerCase())) colmap.set(name.toLowerCase(), pos)
    for (const [canonical, aliases] of Object.entries(COLUMN_ALIASES)) {
      const names = [canonical, ...aliases]
      const lowered = new Set(names.map(item => item.toLowerCase()))
      if (names.includes(name) || lowered.has(name.toLowerCase())) {
        for (const alias of names) {
          if (!colmap.has(alias)) colmap.set(alias, pos)
          if (!colmap.has(alias.toLowerCase())) colmap.set(alias.toLowerCase(), pos)
        }
      }
    }
  }
  return colmap
}

/** Whether a key exists in a column map (case-insensitive). */
function hasCol(colmap: ColMap, candidate: string): boolean {
  if (colmap.has(candidate)) return true
  const lower = candidate.toLowerCase()
  for (const key of colmap.keys()) {
    if (key.toLowerCase() === lower) return true
  }
  return false
}

/** Compare table key cells with column-specific case sensitivity. */
function rowKeyEqual(left: string, right: string, keyColumn: string): boolean {
  const leftValue = (left || '').trim()
  const rightValue = (right || '').trim()
  const insensitive = new Set([
    '缺陷id', '缺陷ID', 'def-id', 'DEF-ID', '来源def', '来源 DEF',
    'def列表', 'DEF列表', '修复组', 'FIX-GRP', 'fix-grp',
  ])
  const lowered = new Set([...insensitive].map(item => item.toLowerCase()))
  if (insensitive.has(keyColumn) || lowered.has(keyColumn.toLowerCase())) {
    return leftValue.toLowerCase() === rightValue.toLowerCase()
  }
  return leftValue === rightValue
}

/** Split one markdown table row into trimmed cells. */
function splitMdRow(line: string): string[] {
  return line.trim().replace(/^\|+|\|+$/g, '').split('|').map(cell => cell.trim())
}

/** Join cells into one markdown table row. */
function joinMdRow(cells: readonly string[]): string {
  return `| ${cells.join(' | ')} |`
}

/** Find the next section header line index at or after a start index. */
function findSectionEnd(lines: readonly string[], start: number): number {
  for (let idx = start + 1; idx < lines.length; idx += 1) {
    if ((lines[idx] ?? '').startsWith('## ')) return idx
  }
  return lines.length
}

/** Locate the table containing a required column within a section. */
function findTable(
  lines: readonly string[],
  sectionTitle: string,
  requiredColumn: string,
  preferColumns: readonly string[] = [],
): TableInfo {
  let sectionStart = -1
  for (let idx = 0; idx < lines.length; idx += 1) {
    const trimmed = (lines[idx] ?? '').trim()
    if (trimmed === sectionTitle || trimmed.toLowerCase() === sectionTitle.toLowerCase()) {
      sectionStart = idx
      break
    }
  }
  if (sectionStart < 0) throw new Error(`section not found: ${sectionTitle}`)
  const sectionEnd = findSectionEnd(lines, sectionStart)
  const candidateTables: Array<{ idx: number; header: string[]; colmap: ColMap }> = []
  for (let idx = sectionStart + 1; idx < sectionEnd; idx += 1) {
    const line = lines[idx] ?? ''
    if (!line.replace(/^\s+/, '').startsWith('|')) continue
    const header = splitMdRow(line)
    candidateTables.push({ idx, header, colmap: buildColmap(header) })
  }
  if (preferColumns.length > 0) {
    for (const table of candidateTables) {
      if (
        hasCol(table.colmap, requiredColumn)
        && preferColumns.every(column => hasCol(table.colmap, column))
      ) {
        return { headerIdx: table.idx, sectionEnd, header: table.header, colmap: table.colmap }
      }
    }
  }
  for (const table of candidateTables) {
    if (hasCol(table.colmap, requiredColumn)) {
      return { headerIdx: table.idx, sectionEnd, header: table.header, colmap: table.colmap }
    }
  }
  const requiredNames = columnNames(requiredColumn)
  for (const table of candidateTables) {
    if (requiredNames.some(name => table.colmap.has(name))) {
      return { headerIdx: table.idx, sectionEnd, header: table.header, colmap: table.colmap }
    }
  }
  throw new Error(`table with column ${requiredColumn} not found in ${sectionTitle}`)
}

/** Align a table row's cell count to the header width like the Python helper. */
function alignMdCells(header: readonly string[], cells: readonly string[]): string[] {
  if (cells.length === header.length) return [...cells]
  if (cells.length < header.length) {
    return [...cells, ...Array.from({ length: header.length - cells.length }, () => '')]
  }
  const headCount = cells.length - header.length + 1
  const merged = cells.slice(0, headCount).join(' / ')
  return [merged, ...cells.slice(headCount)]
}

/** Find the end of a markdown table body starting two lines after its header. */
function tableBodyEnd(lines: readonly string[], headerIdx: number, sectionEnd: number): number {
  let idx = headerIdx + 2
  while (idx < sectionEnd && (lines[idx] ?? '').replace(/^\s+/, '').startsWith('|')) idx += 1
  return idx
}

/** Whether a row is an unfilled placeholder row. */
function isPlaceholderRow(cells: readonly string[]): boolean {
  const text = cells.join(' | ')
  return text.includes('<!-- AI_FILL') || text.includes('{{') || text.includes('}}')
}

/** Update one table row identified by key column/value. */
function updateTableRow(
  lines: string[],
  sectionTitle: string,
  keyColumn: string,
  keyValue: string,
  updates: Record<string, string>,
  preferColumns: readonly string[] = [],
): boolean {
  const table = findTable(lines, sectionTitle, keyColumn, preferColumns)
  const keyIdx = table.colmap.get(keyColumn)
  if (keyIdx === undefined) throw new Error(`column not found in ${sectionTitle}: ${keyColumn}`)
  const rowIndices: number[] = []
  for (let idx = table.headerIdx + 2; idx < table.sectionEnd; idx += 1) {
    const line = lines[idx] ?? ''
    if (!line.replace(/^\s+/, '').startsWith('|')) continue
    const cells = alignMdCells(table.header, splitMdRow(line))
    if (cells.length !== table.header.length) continue
    if (rowKeyEqual(cells[keyIdx] ?? '', keyValue, keyColumn)) rowIndices.push(idx)
  }
  if (rowIndices.length !== 1) {
    throw new Error(`expected one row for ${keyValue} in ${sectionTitle}, found ${rowIndices.length}`)
  }
  const rowIndex = rowIndices[0] ?? 0
  const cells = alignMdCells(table.header, splitMdRow(lines[rowIndex] ?? ''))
  for (const [column, value] of Object.entries(updates)) {
    const columnIdx = table.colmap.get(column)
    if (columnIdx === undefined) throw new Error(`column not found in ${sectionTitle}: ${column}`)
    cells[columnIdx] = value
  }
  lines[rowIndex] = joinMdRow(cells)
  return true
}

/** Read one table row identified by key column/value. */
function getTableRow(
  lines: readonly string[],
  sectionTitle: string,
  keyColumn: string,
  keyValue: string,
  preferColumns: readonly string[] = [],
): Record<string, string> {
  const table = findTable(lines, sectionTitle, keyColumn, preferColumns)
  const keyIdx = table.colmap.get(keyColumn)
  if (keyIdx === undefined) throw new Error(`column not found in ${sectionTitle}: ${keyColumn}`)
  const found: Record<string, string>[] = []
  for (let idx = table.headerIdx + 2; idx < table.sectionEnd; idx += 1) {
    const line = lines[idx] ?? ''
    if (!line.replace(/^\s+/, '').startsWith('|')) continue
    const cells = alignMdCells(table.header, splitMdRow(line))
    if (cells.length !== table.header.length) continue
    if (rowKeyEqual(cells[keyIdx] ?? '', keyValue, keyColumn)) {
      const row: Record<string, string> = {}
      for (let pos = 0; pos < table.header.length; pos += 1) {
        row[table.header[pos] ?? ''] = cells[pos] ?? ''
      }
      found.push(row)
    }
  }
  if (found.length !== 1) {
    throw new Error(`expected one row for ${keyValue} in ${sectionTitle}, found ${found.length}`)
  }
  return found[0] ?? {}
}

/** Update only columns that already exist in the target table. */
function updateTableRowExisting(
  lines: string[],
  sectionTitle: string,
  keyColumn: string,
  keyValue: string,
  updates: Record<string, string>,
  preferColumns: readonly string[] = [],
): boolean {
  const table = findTable(lines, sectionTitle, keyColumn, preferColumns)
  const filtered: Record<string, string> = {}
  for (const [key, value] of Object.entries(updates)) {
    if (table.colmap.has(key)) filtered[key] = value
  }
  if (Object.keys(filtered).length === 0) return false
  return updateTableRow(lines, sectionTitle, keyColumn, keyValue, filtered, preferColumns)
}

/** Locate one DEF row across the SQT-DR section candidates. */
function findDefRow(
  lines: readonly string[],
  defId: string,
  sourceDefId: string,
): { section: string; keyColumn: string; row: Record<string, string> } {
  const candidates: Array<[string, string, string]> = [
    ['## 2. 开发定位视图（fix group）', '缺陷id', defId],
    ['## 2. 开发定位视图（fix group）', '来源def', sourceDefId],
    ['## 2. 开发定位视图（fix group）', 'def列表', sourceDefId],
    ['## 4. 需求影响状态表', '缺陷id', defId],
    ['## 5. 追溯矩阵', '缺陷id', defId],
    ['## 6. 缺陷清单', '缺陷id', defId],
    ['## 6. 缺陷清单', '来源def', sourceDefId],
  ]
  let lastError: unknown = null
  for (const [section, keyColumn, keyValue] of candidates) {
    if (!keyValue) continue
    try {
      const prefer = section.startsWith('## 2') ? ['状态'] : []
      return {
        section,
        keyColumn,
        row: getTableRow(lines, section, keyColumn, keyValue, prefer),
      }
    } catch (error) {
      lastError = error
    }
  }
  throw new Error(
    `DEF not found in sqt-dr: ${defId || sourceDefId}; last_error=${errorMessage(lastError)}`,
  )
}

/** Locate the legacy route row section and key column. */
function findRouteKey(
  lines: readonly string[],
  sqtDrDefId: string,
): { section: string; keyColumn: string } {
  for (const keyColumn of ['def-id', '缺陷id']) {
    for (const section of ['## 4. 缺陷闭环路由表', '## 17. 缺陷闭环路由表']) {
      try {
        getTableRow(lines, section, keyColumn, sqtDrDefId)
        return { section, keyColumn }
      } catch (_error) {
        // Try the next section/key combination.
        void _error
      }
    }
  }
  throw new Error(`route row not found: ${sqtDrDefId}`)
}

/** Locate the CI regression table section and key column. */
function findCiKey(
  lines: readonly string[],
  sqtDrDefId: string,
): { section: string; keyColumn: string } {
  const sections = [
    '## 6. ci 回归计划', '## 6. CI 回归计划', '## 7. ci 回归计划',
    '## 4. ci 回归计划', '## 5. ci 回归计划', '## 14. ci 回归集更新计划',
    '## 9. 回归测试追踪',
  ]
  for (const section of sections) {
    for (const keyColumn of ['def-id', '缺陷id']) {
      try {
        getTableRow(lines, section, keyColumn, sqtDrDefId)
        return { section, keyColumn }
      } catch (_error) {
        // Try the next key column or section.
        void _error
      }
    }
  }
  throw new Error(`ci row not found: ${sqtDrDefId}`)
}

/** Read a value by trying canonical names and aliases. */
function getRowValue(
  row: Record<string, string>,
  names: readonly string[],
  defaultValue = '',
): string {
  const lowered = new Map<string, string>()
  for (const [key, value] of Object.entries(row)) lowered.set(key.toLowerCase(), value)
  for (const name of names) {
    for (const candidate of columnNames(name)) {
      const direct = row[candidate]
      const value = pyTruthy(direct) ? direct : lowered.get(candidate.toLowerCase())
      if (pyTruthy(value) && typeof value === 'string') return value
    }
  }
  return defaultValue
}

/**
 * Normalize responsibility class tokens to canonical Chinese values.
 * @param value - value input.
 * @returns The result.
 */
export function normalizeResponsibilityClass(value: string): string {
  const normalized = (value || '').trim()
  if (VALID_RESP_CN.has(normalized)) return normalized
  return ENG_TO_CN_RESP[normalized]
    ?? ENG_TO_CN_RESP[normalized.toLowerCase()]
    ?? normalized.toLowerCase()
}

/**
 * Normalize a `--reclass` value or throw for invalid choices.
 * @param value - value input.
 * @returns The result.
 */
export function reclassDisplayValue(value: string): string {
  const token = normalizeResponsibilityClass(value)
  if (!VALID_RESP_CN.has(token)) {
    throw new Error(
      `invalid --reclass value: ${pyRepr(value)} (allowed: ${[...VALID_RESP_CN].sort().join('/')})`,
    )
  }
  return token
}

/** Resolve responsibility class from §2 fix-group overview membership. */
function findResponsibilityForDef(
  lines: readonly string[],
  sqtDrDefId: string,
  sourceDefId: string,
): string {
  let table: TableInfo
  try {
    table = findTable(lines, '## 2. 开发定位视图（fix group）', '修复组')
  } catch (_error) {
    return ''
  }
  const defIdx = table.colmap.get('def列表') ?? table.colmap.get('DEF列表')
  const respIdx = table.colmap.get('责任分类') ?? table.colmap.get('responsibility_class')
  if (defIdx === undefined || respIdx === undefined) return ''
  const sourceKey = normalizeDefKey(sourceDefId)
  const sqtKey = normalizeDefKey(sqtDrDefId)
  for (let idx = table.headerIdx + 2; idx < table.sectionEnd; idx += 1) {
    const line = lines[idx] ?? ''
    if (!line.replace(/^\s+/, '').startsWith('|')) continue
    const cells = alignMdCells(table.header, splitMdRow(line))
    if (cells.length !== table.header.length || isPlaceholderRow(cells)) continue
    const defsText = cells[defIdx] ?? ''
    const groupDefs = new Set(
      defsText.split(/[,，;；\s]+/).filter(part => part.trim().length > 0).map(normalizeDefKey),
    )
    if (groupDefs.has(sourceKey) || groupDefs.has(sqtKey)) {
      return normalizeResponsibilityClass(cells[respIdx] ?? '')
    }
  }
  return ''
}

/** Build §4 requirement-impact updates for verified/closed lifecycle events. */
function lifecycleRequirementImpactUpdate(
  lines: readonly string[],
  sqtDrDefId: string,
  sourceDefId: string,
  targetStatus: string,
  event: string,
  evidenceRef: string,
): Record<string, string> {
  if (!['verified', 'closed'].includes(targetStatus)) return {}
  if (!['regression_pass', 'close_confirm'].includes(event)) return {}
  const resp = findResponsibilityForDef(lines, sqtDrDefId, sourceDefId)
  if (!['测试脚本', '测试环境', '编码修复'].includes(resp)) return {}
  const reason = (
    `生命周期事件 ${event} 已完成，DEF 状态=${targetStatus}；`
    + `责任分类=${resp}，闭环证据=${evidenceRef || '已记录'}。`
    + '未触发需求缺失、过期、冲突或验收口径歧义，无需上游需求变更。'
  )
  return {
    'requirement_impact.action': 'none',
    '判定理由': reason,
    'upstream_stage': 'none',
  }
}

/** Count total and verified/closed DEFs from the detail table. */
function countDefClosure(lines: readonly string[]): [number, number, number] {
  const candidates: Array<[string, string]> = [
    ['## 2. 开发定位视图（fix group）', '缺陷id'],
    ['## 6. 追溯矩阵', '缺陷id'],
    ['## 6. 缺陷清单', '缺陷id'],
  ]
  let table: TableInfo | undefined
  for (const [section, keyColumn] of candidates) {
    try {
      const prefer = section.startsWith('## 2') ? ['状态'] : []
      table = findTable(lines, section, keyColumn, prefer)
      break
    } catch (_error) {
      // Try the next candidate table.
      void _error
    }
  }
  if (table === undefined) throw new Error('sqt-dr defect table not found')
  const statusIdx = table.colmap.get('状态')
  if (statusIdx === undefined) throw new Error('状态 column missing in sqt-dr defect table')
  let total = 0
  let closedOrVerified = 0
  for (let idx = table.headerIdx + 2; idx < table.sectionEnd; idx += 1) {
    const line = lines[idx] ?? ''
    if (!line.replace(/^\s+/, '').startsWith('|')) continue
    const cells = alignMdCells(table.header, splitMdRow(line))
    if (cells.length !== table.header.length) continue
    total += 1
    if (['verified', 'closed'].includes(cells[statusIdx] ?? '')) closedOrVerified += 1
  }
  return [total, closedOrVerified, total - closedOrVerified]
}

/** Replace one KPI table row's current value and status. */
function replaceKpiRow(
  lines: string[],
  kpiName: string,
  currentValue: string,
  status: string,
  dataSource: string,
): boolean {
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx] ?? ''
    if (!line.startsWith(`| ${kpiName} |`)) continue
    const cells = splitMdRow(line)
    if (cells.length >= 6) {
      cells[2] = currentValue
      cells[4] = status
      cells[5] = dataSource
    } else if (cells.length >= 4) {
      cells[1] = currentValue
      cells[3] = status
    } else {
      return false
    }
    lines[idx] = joinMdRow(cells)
    return true
  }
  return false
}

/** Whether CI requirements mark a commit as required. */
function ciRequiredOnCommit(value: string): boolean {
  const normalized = (value || '').trim().toLowerCase()
  return [
    'required', 'true', 'yes', 'y', '1', '必跑', '需要', 'required_on_commit',
  ].includes(normalized)
}

/** Split comma/semicolon/newline separated TC ids. */
function splitTcIds(value: string): string[] {
  return (value || '').split(/[,，;；\n]+/).map(item => item.trim())
    .filter(item => item.length > 0)
}

/**
 * Load the CI regression plan from an SQT-DR markdown table.
 * @param lines - lines input.
 * @param sqtDrPath - sqt dr path input.
 * @param cwd - cwd input.
 * @returns The result.
 */
export function loadCiRegressionPlanFromSqtDr(
  lines: readonly string[],
  sqtDrPath: string,
  cwd: string,
): JsonRecord {
  let keyColumn = '缺陷id'
  const sections = [
    '## 6. ci 回归计划', '## 6. CI 回归计划', '## 7. ci 回归计划',
    '## 4. ci 回归计划', '## 5. ci 回归计划',
  ]
  let table: TableInfo | undefined
  let section = sections[sections.length - 1] ?? ''
  let lastError: unknown = null
  for (const candidate of sections) {
    try {
      table = findTable(lines, candidate, keyColumn)
      section = candidate
      break
    } catch (error) {
      lastError = error
    }
  }
  if (table === undefined) {
    section = sections[sections.length - 1] ?? ''
    keyColumn = 'def-id'
    try {
      table = findTable(lines, section, keyColumn)
    } catch (_error) {
      throw lastError instanceof Error
        ? lastError
        : new Error(`sqt-dr ci 回归计划 section not found: ${relRef(sqtDrPath, cwd)}`)
    }
  }
  if (table === undefined) throw new Error('sqt-dr ci 回归计划 section not found')
  const tcIdx = table.colmap.get('tc-id') ?? table.colmap.get('tc id')
    ?? table.colmap.get('回归用例') ?? table.colmap.get('发现用例')
  if (tcIdx === undefined) {
    throw new Error(`sqt-dr ${section} 缺少 tc-id/回归用例列: ${relRef(sqtDrPath, cwd)}`)
  }
  const statusIdx = table.colmap.get('ci 状态') ?? table.colmap.get('状态')
  const requiredIdx = table.colmap.get('ci 要求')
  const keyIdx = table.colmap.get(keyColumn)
  if (keyIdx === undefined) throw new Error(`column not found in ${section}: ${keyColumn}`)
  const entries: JsonRecord[] = []
  for (let idx = table.headerIdx + 2; idx < table.sectionEnd; idx += 1) {
    const line = lines[idx] ?? ''
    if (!line.replace(/^\s+/, '').startsWith('|')) continue
    const cells = alignMdCells(table.header, splitMdRow(line))
    if (cells.length !== table.header.length) continue
    const defectId = (cells[keyIdx] ?? '').trim()
    if (!defectId || /^-+$/.test(defectId)) continue
    const status = statusIdx !== undefined ? (cells[statusIdx] ?? '').trim() : 'planned'
    const required = requiredIdx !== undefined
      ? ciRequiredOnCommit(cells[requiredIdx] ?? '')
      : true
    for (const tcId of splitTcIds(cells[tcIdx] ?? '')) {
      entries.push({
        defect_id: defectId,
        source_def_id: sourceDefFromAny(defectId),
        tc_id: tcId,
        status: status || 'planned',
        required_on_commit: required,
        source: relRef(sqtDrPath, cwd),
      })
    }
  }
  if (entries.length === 0) {
    throw new Error(`sqt-dr ${section} 无可解析数据行: ${relRef(sqtDrPath, cwd)}`)
  }
  return {
    schema_version: 'markdown-sqt-dr-v1',
    generated_from: relRef(sqtDrPath, cwd),
    section,
    entries,
    updated_at: now(),
  }
}

/** Find one CI regression entry by source or SQT-DR DEF id. */
function findCiEntry(
  data: JsonRecord,
  defId: string,
): [JsonRecord | null, string] {
  const sourceDef = sourceDefFromAny(defId)
  const entries = Array.isArray(data['entries']) ? data['entries'] : []
  for (const entry of entries) {
    if (!isRecord(entry)) continue
    if (entry['source_def_id'] === sourceDef || entry['defect_id'] === defId) {
      return [entry, sourceDef]
    }
  }
  return [null, sourceDef]
}

/** Load def-ctx.json from a batch directory, returning {} when absent. */
function loadDefCtx(batchDir: string): JsonRecord {
  const path = join(batchDir, 'def-ctx.json')
  if (!pathExists(path)) return {}
  const parsed: unknown = JSON.parse(readText(path))
  return asRecord(parsed)
}

/** Find matching DEF entries in a def-ctx by source DEF id or TC id. */
function findDefInCtx(
  ctx: JsonRecord,
  sourceDefId?: string,
  tcId?: string,
): JsonRecord[] {
  const items: JsonRecord[] = []
  for (const key of ['defects', 'failures']) {
    const raw = ctx[key]
    const list = Array.isArray(raw) ? raw : []
    for (const entry of list) {
      if (!isRecord(entry)) continue
      const matchesDef = Boolean(sourceDefId && entry['def_id'] === sourceDefId)
      const matchesTc = Boolean(tcId && (entry['tc_id'] === tcId
        || (Array.isArray(entry['tc_ids']) && entry['tc_ids'].includes(tcId))))
      if (matchesDef || matchesTc) items.push(entry)
    }
  }
  return items
}

/** Summarize evidence files inside one retest batch directory. */
function summarizeReportDir(batchDir: string, cwd: string): string[] {
  const evidence: string[] = []
  if (isFile(join(batchDir, 'def-ctx.json'))) evidence.push(relRef(join(batchDir, 'def-ctx.json'), cwd))
  for (const pattern of [
    'defect-summary-*.md', 'DEFECT-SUMMARY-*.md', 'def-*/report.md',
    'DEF-*/report.md', 'def-*.md', 'DEF-*.md',
  ]) {
    for (const path of globUnder(batchDir, pattern, cwd)) {
      evidence.push(relRef(path, cwd))
    }
  }
  return evidence.slice(0, 20)
}

/** Collect evidence file references and marker booleans. */
function collectFileRefs(
  paths: readonly string[] | undefined,
  kind: string,
  cwd: string,
): [JsonRecord[], string[]] {
  const items: JsonRecord[] = []
  const refs: string[] = []
  for (const raw of paths ?? []) {
    const path = resolveAgainst(cwd, raw)
    const item: JsonRecord = { path: raw, exists: pathExists(path), kind }
    if (pathExists(path) && isFile(path)) {
      const ref = relRef(path, cwd)
      item['ref'] = ref
      refs.push(ref)
      try {
        const text = readTextStrict(path).slice(0, 4096)
        item['has_failure_marker'] = /FAIL|FAILED|Traceback|Error|ASSERT|断言失败/i.test(text)
        item['has_pass_marker'] = /PASS|PASSED|通过|success/i.test(text)
      } catch (_error) {
        item['binary'] = true
      }
    }
    items.push(item)
  }
  return [items, refs]
}

/** Collect evidence directory references with bounded scans. */
function collectEvidenceDirs(
  paths: readonly string[] | undefined,
  cwd: string,
): [JsonRecord[], string[]] {
  const items: JsonRecord[] = []
  let refs: string[] = []
  const patterns = [
    '*.md', '*.json', '*.log', '*.txt', 'defect-summary-*.md',
    'DEFECT-SUMMARY-*.md', 'def-*/report.md', 'DEF-*/report.md',
  ]
  for (const raw of paths ?? []) {
    const root = resolveAgainst(cwd, raw)
    const item: JsonRecord = { path: raw, exists: pathExists(root), kind: 'evidence_dir' }
    if (pathExists(root) && isDir(root)) {
      const found: string[] = []
      for (const pattern of patterns) {
        const matches = globUnder(root, pattern, cwd).slice(0, 20)
        for (const path of matches) {
          if (isFile(path)) {
            const ref = relRef(path, cwd)
            found.push(ref)
            refs.push(ref)
          }
        }
      }
      item['refs'] = found.slice(0, 50)
    }
    items.push(item)
  }
  refs = refs.slice(0, 50)
  return [items, refs]
}

/** Evidence collected for one lifecycle event. */
export interface RetestEvidence {
  /** Retest batch report records. */
  reports: JsonRecord[]
  /** DEFs matching the source DEF id. */
  matching_failures: JsonRecord[]
  /** DEFs matching the same TC id. */
  same_tc_failures: JsonRecord[]
  /** Collected evidence references. */
  evidence_refs: string[]
  /** Log file records. */
  logs: JsonRecord[]
  /** Evidence file records. */
  evidence_files: JsonRecord[]
  /** Evidence directory records. */
  evidence_dirs: JsonRecord[]
  /** Target TC id used for run.json validation. */
  tc_id: string
  /** Cached LOOP-014 run.json check result. */
  run_json_target_pass: unknown
  /** Missing evidence inputs. */
  missing_inputs: string[]
  /** Whether the caller assumed evidence. */
  assumed: boolean
  /** Whether real evidence references exist. */
  has_real_evidence?: boolean
}

/** Collect all retest evidence described by lifecycle args. */
function collectRetestEvidence(
  args: Args,
  sourceDefId: string,
  tcId: string,
  cwd: string,
): RetestEvidence {
  const collected: RetestEvidence = {
    reports: [],
    matching_failures: [],
    same_tc_failures: [],
    evidence_refs: [],
    logs: [],
    evidence_files: [],
    evidence_dirs: [],
    tc_id: tcId || '',
    run_json_target_pass: null,
    missing_inputs: [],
    assumed: args.assume === true,
  }
  for (const reportDir of args.report ?? []) {
    const batchDir = resolveAgainst(cwd, reportDir)
    const item: JsonRecord = { batch_dir: batchDir, exists: pathExists(batchDir) }
    if (!pathExists(batchDir)) {
      collected.reports.push(item)
      collected.missing_inputs.push(reportDir)
      continue
    }
    const ctx = loadDefCtx(batchDir)
    item['has_def_ctx'] = pyTruthy(ctx)
    item['run'] = pyTruthy(ctx) ? asRecord(ctx['run']) : {}
    const matching = pyTruthy(ctx) ? findDefInCtx(ctx, sourceDefId) : []
    const sameTc = pyTruthy(ctx) && tcId ? findDefInCtx(ctx, undefined, tcId) : []
    collected.matching_failures.push(...matching)
    collected.same_tc_failures.push(...sameTc)
    collected.evidence_refs.push(...summarizeReportDir(batchDir, cwd))
    collected.reports.push(item)
  }
  const [logItems, logRefs] = collectFileRefs(args.log, 'log', cwd)
  const [fileItems, fileRefs] = collectFileRefs(args.evidenceFile, 'evidence_file', cwd)
  const [dirItems, dirRefs] = collectEvidenceDirs(args.evidenceDir, cwd)
  collected.logs = logItems
  collected.evidence_files = fileItems
  collected.evidence_dirs = dirItems
  collected.evidence_refs.push(...logRefs, ...fileRefs, ...dirRefs)
  for (const item of [...logItems, ...fileItems, ...dirItems]) {
    if (!item['exists']) collected.missing_inputs.push(pyStr(item['path']))
  }
  collected.has_real_evidence = collected.evidence_refs.length > 0
  return collected
}

/** Validate one DEF status transition. */
function validateDefTransition(oldStatus: string, newStatus: string, event: string): void {
  if (!(VALID_DEF_STATUSES as readonly string[]).includes(oldStatus)) {
    throw new Error(`invalid current DEF status: ${oldStatus}`)
  }
  if (!(VALID_DEF_STATUSES as readonly string[]).includes(newStatus)) {
    throw new Error(`invalid target DEF status: ${newStatus}`)
  }
  if (event === 'backfill_evidence' || oldStatus === newStatus) return
  if (!ALLOWED_DEF_TRANSITIONS.has(`${oldStatus}->${newStatus}`)) {
    throw new Error(`illegal DEF status transition: ${oldStatus} -> ${newStatus} for event ${event}`)
  }
  if (oldStatus === 'open' && newStatus === 'verified' && event !== 'triage_pass') {
    throw new Error(`transition open -> verified is only legal for triage_pass, not ${event}`)
  }
}

/** Target DEF status for one lifecycle event. */
function eventTargetStatus(event: string, oldStatus: string): string {
  if (event === 'fix_start') return 'fixing'
  if (event === 'fix_pass') return 'fixed'
  if (event === 'fix_fail') {
    return ['reopened', 'fixed', 'verified', 'closed'].includes(oldStatus) ? 'reopened' : 'assigned'
  }
  if (event === 'regression_pass') return 'verified'
  if (event === 'triage_pass') return 'verified'
  if (event === 'regression_fail') return 'reopened'
  if (event === 'close_confirm') return 'closed'
  if (event === 'backfill_evidence') return oldStatus
  throw new Error(`unsupported defect event: ${event}`)
}

/** Target CI status for one lifecycle event. */
function eventCiStatus(
  event: string,
  targetDefStatus: string,
  currentCiStatus?: string | null,
): string {
  void targetDefStatus
  if (event === 'fix_start') return currentCiStatus || 'planned'
  if (event === 'fix_pass') return 'active'
  if (event === 'fix_fail') {
    return currentCiStatus && ['active', 'enforced', 'verified'].includes(currentCiStatus)
      ? 'active'
      : 'planned'
  }
  if (event === 'regression_pass') return 'verified'
  if (event === 'triage_pass') return 'verified'
  if (event === 'regression_fail') return 'reopened'
  if (event === 'close_confirm') return 'enforced'
  if (event === 'backfill_evidence') return currentCiStatus || 'planned'
  return currentCiStatus || 'planned'
}

/** Validate evidence and LOOP-014 run.json requirements for one event. */
function validateEventEvidence(
  event: string,
  args: Args,
  evidence: RetestEvidence,
  cwd: string,
): void {
  const assume = args.assume === true
  if (evidence.missing_inputs.length > 0 && !assume) {
    throw new Error('evidence input missing: ' + evidence.missing_inputs.slice(0, 5).join(', '))
  }
  if (
    event === 'fix_pass'
    && ![args.commit, args.buildResult, args.buildLog, args.summary, assume].some(value => pyTruthy(value))
  ) {
    throw new Error('fix_pass requires commit/build-result/build-log/summary or --assume')
  }
  if (event === 'regression_pass' && !assume) {
    if (!evidence.has_real_evidence) {
      throw new Error('regression_pass requires --report/--log/--evidence-file/--evidence-dir or --assume')
    }
    if (evidence.matching_failures.length > 0 || evidence.same_tc_failures.length > 0) {
      throw new Error('regression_pass evidence still contains matching DEF/TC failures')
    }
  }
  if (event === 'triage_pass' && !assume) {
    if (!evidence.has_real_evidence) {
      throw new Error('triage_pass requires --report/--log/--evidence-file/--evidence-dir or --assume')
    }
    if (evidence.matching_failures.length > 0 || evidence.same_tc_failures.length > 0) {
      throw new Error('triage_pass evidence still contains matching DEF/TC failures')
    }
  }
  if (event === 'regression_fail' && !assume) {
    if (
      evidence.matching_failures.length === 0
      && evidence.same_tc_failures.length === 0
      && !pyTruthy(args.failureSignature)
      && !pyTruthy(args.summary)
    ) {
      throw new Error('regression_fail requires matching failure evidence, --failure-signature, --summary, or --assume')
    }
  }
  if (event === 'close_confirm' && !assume && !evidence.has_real_evidence && !pyTruthy(args.summary)) {
    throw new Error('close_confirm requires closure evidence/summary or --assume')
  }
  const runJsonPassEvents = ['fix_pass', 'regression_pass', 'triage_pass', 'close_confirm']
  if (runJsonPassEvents.includes(event) && !assume) {
    const runJson = args.runJson
    const tcId = evidence.tc_id || ''
    const tcIds = tcId.replaceAll('，', ',').split(',').map(item => item.trim())
      .filter(item => item.length > 0)
    if (!runJson) {
      throw new Error(
        `${event} requires --run-json (LOOP-014 实机 PASS 门槛，或加 --assume 人工兜底)`,
      )
    }
    if (tcIds.length > 0) {
      const [passed, detail] = allTargetTcPassed(runJson, tcIds, cwd)
      evidence.run_json_target_pass = { passed, detail }
      if (!passed) {
        throw new Error(
          `${event}: 目标 TC 在 run.json 未全 passed (LOOP-014): `
          + `unmatched=${pyRepr(detail.unmatched)}, matched=${pyRepr(detail.matched)}, `
          + `error=${pyStr(detail.error)}`,
        )
      }
    }
  }
}

/** Build the result text stored in the verification column. */
function eventResultText(event: string, args: Args, evidence: RetestEvidence): string {
  const basis = args.assume === true ? 'assumed' : 'recorded'
  const summary = args.summary ?? ''
  if (event === 'fix_start') return `fixing — ${summary || '修复已开始'}`
  if (event === 'fix_pass') {
    const build = args.buildResult || 'pass'
    return `${build} — ${summary || '修复完成'}`
  }
  if (event === 'fix_fail') return `fail — ${summary || '修复或编译失败'}`
  if (event === 'regression_pass') {
    return `pass — ${basis} regression pass；evidence=${evidence.evidence_refs.length} refs`
  }
  if (event === 'triage_pass') {
    return `pass — ${basis} triage 裸复测通过（环境假失败，反分类 test_env，零改码）；evidence=${evidence.evidence_refs.length} refs`
  }
  if (event === 'regression_fail') {
    return `fail — ${basis} regression fail；matching_failures=${evidence.matching_failures.length}`
  }
  if (event === 'close_confirm') return `pass — ${basis} closure confirmed；${summary || '闭环确认'}`
  if (event === 'backfill_evidence') {
    return `backfill — ${basis} evidence appended；evidence=${evidence.evidence_refs.length} refs`
  }
  return summary || event
}

/** Route recommendation fields for a target DEF status. */
function routeForStatus(
  row: Record<string, string>,
  status: string,
  event: string,
): [string, string, string, string, string] {
  void event
  const resp = normalizeResponsibilityClass(
    getRowValue(row, ['责任分类', 'responsibility_class'], '待确定'),
  )
  if (['fixed', 'verified', 'closed'].includes(status)) {
    if (status === 'fixed') {
      return ['回归验证', '`/yxspec:sqt-auto-test --retest-tc <regression_tcs>`', '修复完成，等待回归验证', 'none', '单 TC 回归通过']
    }
    if (status === 'verified') {
      return ['关闭确认', '`/yxspec:sqt-defect-feedback close --def <def-id>`', '回归已通过，等待关闭确认', 'none', 'closure_evidence 完整，CI regression set=enforced']
    }
    return ['关闭确认', '`更新质量趋势与闭环状态`', 'def 已闭环归档', 'none', 'closure_evidence 完整，CI regression set=enforced']
  }
  if (resp === '测试环境') {
    return ['环境修复后复测', '`/yxspec:sqt-auto-test --retest-tc <tc-id>`', '责任分类为测试环境问题，需先恢复环境并复测', 'env_unavailable', '环境证据闭合且关联 TC 复测通过']
  }
  if (resp === '测试用例') {
    return ['测试用例评审', '`/yxspec:feedback create --from sqt_defect_feedback --to sqt_case_design --severity major --issue-type contract_gap --title "<测试用例口径问题>" --origin-command /yxspec:sqt-defect-feedback --origin-artifact <sqt-dr> --evidence "<def-id / tc-id>"`', '责任分类为测试用例问题，需修订 TC 期望/前置条件/验收口径', 'test_case_pending', 'TC 更新并重新生成/同步测试脚本后复测通过']
  }
  if (resp === '测试脚本') {
    return ['测试脚本修复', '`/yxspec:sqt-script-gen --mode=sync-tc --fd=<FD>`', '责任分类为测试脚本问题，需修复提取、等待、断言或解析脚本', 'test_script_pending', '测试脚本更新后原 DEF 不再复现']
  }
  if (resp === '编码修复') {
    return ['本地编码修复', '`/app-coding 基于 <sqt-dr>，修复 <def-id>...`', '责任分类为编码问题，进入 app-coding', 'none', '修复提交存在，编译通过，关联 TC 回归通过']
  }
  return ['阻断性补证据确认', '`/yxspec:sqt-defect-feedback backfill --def <def-id> --evidence-file <补充证据>`', '责任分类为 待确定，证据不足，禁止直接推给 app-coding', 'evidence_missing', '补齐证据并重新分类']
}

/** Update or append one CI entry after a lifecycle event. */
function updateCiEntryForEvent(
  data: JsonRecord,
  defId: string,
  sourceDefId: string,
  sqtDrDefId: string,
  tcId: string,
  ciStatus: string,
  timestamp: string,
  sqtDrPath: string,
  cwd: string,
): void {
  let [entry] = findCiEntry(data, defId)
  if (entry === null) {
    entry = {
      defect_id: sqtDrDefId,
      source_def_id: sourceDefId,
      tc_id: tcId,
      required_on_commit: true,
      source: relRef(sqtDrPath, cwd),
    }
    const entries = Array.isArray(data['entries']) ? data['entries'] : []
    entries.push(entry)
    data['entries'] = entries
  }
  entry['defect_id'] = sqtDrDefId
  entry['source_def_id'] = sourceDefId
  entry['tc_id'] = tcId
  entry['status'] = ciStatus
  data['updated_at'] = timestamp
}

/** Append one audit row to the task ledger under a lock. */
function appendDefectTaskRow(
  defId: string,
  event: string,
  targetStatus: string,
  ciStatus: string,
  timestamp: string,
  dryRun: boolean,
  cwd: string,
): void {
  const taskPath = resolve(cwd, 'project', 'runtime', 'sqt-defect-feedback', 'task_sqt_defect_feedback.md')
  const header = (
    '# task_sqt_defect_feedback\n\n'
    + '| id | name | type | module | action | verify | done | started_at | finished_at | duration |\n'
    + '|----|------|------|--------|--------|--------|------|------------|-------------|----------|\n'
  )
  withFileLock(`${taskPath}.lock`, () => {
    let text = isFile(taskPath) ? readText(taskPath) : header
    if (text.startsWith('# task_sqt_defect_feedback') && !text.includes('## 元数据')) {
      text = text.replace(
        '# task_sqt_defect_feedback\n\n',
        '# task_sqt_defect_feedback\n\n## 元数据\n\n| key | value |\n|-----|-------|\n| stage_status | completed_with_warnings |\n\n## 任务清单\n\n',
      )
    }
    const existingRows = text.match(/\| SQT-DF-DEFECT-\d+ \|/g)?.length ?? 0
    const seq = existingRows + 1
    const row = (
      `| SQT-DF-DEFECT-${String(seq).padStart(3, '0')} | DEF状态同步 | analyse | sqt_defect_feedback | `
      + `/yxspec:sqt-defect-feedback ${event} ${defId} | sqt-dr 状态=${targetStatus}，CI状态=${ciStatus} | `
      + `true | ${timestamp} | ${timestamp} | 0s |`
    )
    const newText = `${text.trimEnd()}\n${row}\n`
    if (!dryRun) writeTextAtomic(taskPath, newText)
  })
}

/** Choose the upstream feedback issue type. */
function issueTypeForFeedback(
  requirementAction: string,
  targetRootCause: string,
  traceStatus: string,
  upstreamStage: string,
): string {
  if (targetRootCause === '需求/协议歧义') return 'ambiguous'
  if (['partial', 'missing'].includes(traceStatus)) return 'trace_gap'
  if (requirementAction === 'stale') return 'stale_input'
  if (upstreamStage === 'sqt_case_design') return 'contract_gap'
  return 'other'
}

/** Map one upstream stage token to its current slash command name. */
function stageCommand(stage: string): string {
  if (Object.hasOwn(STAGE_CMD_OVERRIDES, stage)) return STAGE_CMD_OVERRIDES[stage] ?? ''
  return '/yxspec:' + stage.replaceAll('_', '-')
}

/** Collect upstream feedback candidate commands from a SQT-DR. */
function collectUpstreamFeedbackCandidates(
  lines: readonly string[],
  sqtDrPath: string,
  cwd: string,
): string[] {
  const relSqtDr = relRef(sqtDrPath, cwd)
  const traceByDef: Record<string, Record<string, string>> = {}
  try {
    const table = findTable(lines, '## 5. 追溯矩阵', '缺陷id')
    for (let idx = table.headerIdx + 2; idx < table.sectionEnd; idx += 1) {
      const line = lines[idx] ?? ''
      if (!line.replace(/^\s+/, '').startsWith('|')) continue
      const cells = alignMdCells(table.header, splitMdRow(line))
      if (cells.length !== table.header.length || isPlaceholderRow(cells)) continue
      const row: Record<string, string> = {}
      for (let pos = 0; pos < table.header.length; pos += 1) {
        row[table.header[pos] ?? ''] = cells[pos] ?? ''
      }
      const defectId = getRowValue(row, ['缺陷id', 'def-id'])
      if (defectId) traceByDef[defectId] = row
    }
  } catch (_error) {
    // Missing trace table yields no trace info.
    void _error
  }
  const appCodeDefIds = new Set<string>()
  try {
    const table = findTable(lines, '## 2. 开发定位视图（fix group）', '缺陷id', ['状态'])
    for (let idx = table.headerIdx + 2; idx < table.sectionEnd; idx += 1) {
      const line = lines[idx] ?? ''
      if (!line.replace(/^\s+/, '').startsWith('|')) continue
      const cells = alignMdCells(table.header, splitMdRow(line))
      if (cells.length !== table.header.length || isPlaceholderRow(cells)) continue
      const row: Record<string, string> = {}
      for (let pos = 0; pos < table.header.length; pos += 1) {
        row[table.header[pos] ?? ''] = cells[pos] ?? ''
      }
      const defectId = getRowValue(row, ['缺陷id', 'def-id'])
      const nextAction = getRowValue(row, ['下一步'], '')
      if (defectId && nextAction === '本地编码修复') appCodeDefIds.add(defectId)
    }
  } catch (_error) {
    // Missing fix-group table means no app-code exclusions.
    void _error
  }
  const candidates: string[] = []
  const seen = new Set<string>()
  try {
    const table = findTable(lines, '## 4. 需求影响状态表', '缺陷id')
    for (let idx = table.headerIdx + 2; idx < table.sectionEnd; idx += 1) {
      const line = lines[idx] ?? ''
      if (!line.replace(/^\s+/, '').startsWith('|')) continue
      const cells = alignMdCells(table.header, splitMdRow(line))
      if (cells.length !== table.header.length || isPlaceholderRow(cells)) continue
      const row: Record<string, string> = {}
      for (let pos = 0; pos < table.header.length; pos += 1) {
        row[table.header[pos] ?? ''] = cells[pos] ?? ''
      }
      const defectId = getRowValue(row, ['缺陷id', 'def-id'])
      const tcId = getRowValue(row, ['tc-id', 'tc id'], 'TC-TBD')
      const requirementAction = getRowValue(
        row,
        ['requirement_impact.action', '需求影响状态'],
        'none',
      ).trim()
      const upstreamStage = getRowValue(row, ['upstream_stage'], 'none').trim()
      const targetRootCause = getRowValue(row, ['target_root_cause'], '').trim()
      const traceRow = traceByDef[defectId] ?? {}
      const traceStatus = getRowValue(traceRow, ['trace_status'], '').trim()
      const traceGapReason = getRowValue(traceRow, ['trace_gap_reason'], '')
      if (!defectId || appCodeDefIds.has(defectId)) continue
      if (
        !(
          ['stale', 'review_required'].includes(requirementAction)
          || targetRootCause === '需求/协议歧义'
          || ['partial', 'missing'].includes(traceStatus)
          || !['', 'none', 'n/a', 'N/A'].includes(upstreamStage)
        )
      ) continue
      const toStage = !['', 'none', 'n/a', 'N/A'].includes(upstreamStage)
        ? upstreamStage
        : 'swe_analysis'
      const issueType = issueTypeForFeedback(
        requirementAction,
        targetRootCause,
        traceStatus,
        toStage,
      )
      const title = `${defectId} ${tcId} 需求/追溯反馈`
      const evidence = (
        `def=${defectId}; tc=${tcId}; requirement_impact=${requirementAction}; `
        + `target_root_cause=${targetRootCause}; trace_status=${traceStatus}; `
        + `trace_gap_reason=${traceGapReason || 'N/A'}`
      )
      const command = (
        `/yxspec:feedback create --from sqt_defect_feedback --to ${toStage} --severity major `
        + `--issue-type ${issueType} --title "${title}" --origin-command /yxspec:sqt-defect-feedback `
        + `--origin-artifact ${relSqtDr} --evidence "${evidence}"`
      )
      const payload: JsonRecord = {
        title,
        severity: 'major',
        issue_type: issueType,
        root_cause_layer: 'artifact',
        origin: {
          stage: 'sqt_defect_feedback',
          command: '/yxspec:sqt-defect-feedback',
          artifact: relSqtDr,
          anchors: [`§4 requirement_impact ${defectId}`, '§8.1 上游反馈候选命令'],
          evidence_summary: evidence,
        },
        upstream: {
          stage: toStage,
          command: stageCommand(toStage),
          artifacts: [],
          item_ids: [],
          tooling_targets: [],
        },
        downstream: {
          blocked_stages: ['sqt_defect_feedback'],
          blocked_artifacts: [relSqtDr],
          validation_command: '/yxspec:sqt-defect-feedback update/close + /yxspec:sqt-auto-test',
        },
        covered_defs: [defectId],
        covered_tcs: [tcId],
        why_not_local_fix: '该问题涉及需求/协议/测试口径或追溯权威来源，本阶段只能登记候选，不能绕过上游产物直接修正。',
      }
      const payloadText = JSON.stringify(payload)
      if (!seen.has(command)) {
        seen.add(command)
        candidates.push(
          `- \`${defectId}\`: \`${command}\`；完成条件：上游口径确认后更新相关 DEF 的 requirement_impact / trace_status 并回归 ${tcId}。feedback_candidate: \`${payloadText}\``,
        )
      }
    }
  } catch (_error) {
    return []
  }
  return candidates
}

/** Rebuild the SQT-DR §8 next-step section. */
function rebuildNextStepSection(
  lines: readonly string[],
  sqtDrPath: string,
  cwd: string,
): string[] {
  const sectionTitle = '## 8. 下一步推荐修复命令'
  let current = [...lines]
  let start = -1
  for (let idx = 0; idx < current.length; idx += 1) {
    if ((current[idx] ?? '').trim() === sectionTitle) {
      start = idx
      break
    }
  }
  if (start >= 0) {
    const end = findSectionEnd(current, start)
    current = [...current.slice(0, start), ...current.slice(end)]
  }
  const appRows: Record<string, string>[] = []
  try {
    const table = findTable(current, '## 2. 开发定位视图（fix group）', '修复组')
    for (let idx = table.headerIdx + 2; idx < table.sectionEnd; idx += 1) {
      const line = current[idx] ?? ''
      if (!line.replace(/^\s+/, '').startsWith('|')) continue
      const cells = alignMdCells(table.header, splitMdRow(line))
      if (cells.length !== table.header.length || isPlaceholderRow(cells)) continue
      const row: Record<string, string> = {}
      for (let pos = 0; pos < table.header.length; pos += 1) {
        row[table.header[pos] ?? ''] = cells[pos] ?? ''
      }
      const resp = normalizeResponsibilityClass(
        getRowValue(row, ['责任分类', 'responsibility_class']),
      )
      if (resp === '编码修复') appRows.push(row)
    }
  } catch (_error) {
    // Missing fix-group table yields no app coding rows.
    void _error
  }
  const relSqtDr = relRef(sqtDrPath, cwd)
  const upstreamCandidates = collectUpstreamFeedbackCandidates(current, sqtDrPath, cwd)
  const section: string[] = [
    sectionTitle,
    '',
    '### 8.1 上游反馈候选命令',
    '',
  ]
  if (upstreamCandidates.length > 0) section.push(...upstreamCandidates)
  else section.push('- 无')
  section.push(
    '',
    '### 8.2 app-coding 推荐入口',
    '',
    '执行约束：app-coding 必须按本节 def-id 列表逐项读取 §2 明细表中 def 报告路径列指向的 `report.md`，并结合同目录 `def-ctx.json`、`api_calls.jsonl`、`assertions.json`、设备日志自行提取单 DEF 的 cmd_hex/msg_type/字段/报文细节；SQT-DR 不重复展开单 DEF 证据字段。',
    '',
  )
  if (appRows.length > 0) {
    for (const row of appRows) {
      const group = getRowValue(row, ['修复组'], 'fix-grp-tbd')
      const defs = getRowValue(row, ['def列表'], 'def-tbd')
      const failure = getRowValue(row, ['失败模式'], 'tbd — 待缺陷分析阶段细化')
      const chain = getRowValue(row, ['建议定位链路'], 'tbd — 待缺陷分析阶段细化')
      const handling = getRowValue(row, ['推荐处理'], '检查协议解析、业务逻辑、缓存刷新和上报组包链路')
      const done = getRowValue(row, ['完成条件'], '同组 DEF 对应 TC 全部复测通过，ci 回归集状态更新为 active/verified')
      section.push(
        `- \`${group}\`: \`/app-coding 基于 ${relSqtDr}，优先修复 ${group}（${defs}）。`
        + `失败模式：${failure}。建议定位链路：${chain}。处理要求：${handling}。`
        + `完成条件：${done}。\``,
      )
    }
  } else {
    section.push('- 无 app_code fix group；若后续复测证明为设备侧实现问题，先更新责任分类后再生成 app-coding 推荐。')
  }
  section.push(
    '',
    '### 8.3 缺陷生命周期状态更新命令',
    '',
    '开发完成 app-coding 修复后，按 def 或 fix group 更新缺陷生命周期状态：',
    '',
    `- 修复开始：\`/yxspec:sqt-defect-feedback update --def <def-id> --event fix_start --sqt-dr ${relSqtDr} --summary "开始修复 <fix-grp-id>"\``,
    `- 修复完成：\`/yxspec:sqt-defect-feedback update --def <def-id> --event fix_pass --sqt-dr ${relSqtDr} --commit <commit-id> --build-result pass --build-log <build-log> --summary "<fix-grp-id> 修复完成"\``,
    `- 修复失败：\`/yxspec:sqt-defect-feedback update --def <def-id> --event fix_fail --sqt-dr ${relSqtDr} --build-result fail --build-log <build-log> --summary "修复失败原因"\``,
    `- 补证据：\`/yxspec:sqt-defect-feedback backfill --def <def-id> --sqt-dr ${relSqtDr} --evidence-file <补充证据>\``,
    '',
    '### 8.4 测试复测与关闭命令',
    '',
    '测试人员读取本章最新状态后执行**原子复测**（仅复测受影响 TC，不整跑 feature）：',
    '',
  )
  const retestLines: string[] = []
  for (const row of appRows) {
    const group = getRowValue(row, ['修复组'], 'fix-grp-tbd')
    const tcsRaw = getRowValue(row, ['回归tc', '回归TC', '回归用例', 'tc-id'], '')
    const tcs = tcsRaw ? splitTcIds(tcsRaw).join(',') : '<regression_tcs>'
    retestLines.push(
      `- \`${group}\` 修复状态为 \`fixed\` 且 ci 状态为 \`active\`：`
      + `\`/yxspec:sqt-auto-test --retest-tc ${tcs}\``,
    )
  }
  if (retestLines.length === 0) {
    retestLines.push('- 修复状态为 `fixed` 且 ci 状态为 `active`：`/yxspec:sqt-auto-test --retest-tc <regression_tcs>`')
  }
  section.push(...retestLines)
  section.push(
    `- 回归通过：\`/yxspec:sqt-defect-feedback update --def <def-id> --event regression_pass --sqt-dr ${relSqtDr} --report <retest-batch-dir> --summary "回归通过"\``,
    `- 回归失败：\`/yxspec:sqt-defect-feedback update --def <def-id> --event regression_fail --sqt-dr ${relSqtDr} --report <retest-batch-dir> --failure-signature "<失败签名>" --summary "回归失败"\``,
    `- 关闭确认：\`/yxspec:sqt-defect-feedback close --def <def-id> --sqt-dr ${relSqtDr} --evidence-file <关闭确认记录> --summary "缺陷关闭"\``,
    '',
    '### 8.5 闭环执行顺序',
    '',
    '1. 若 `8.1 上游反馈候选命令` 存在候选，负责人先执行对应 `/yxspec:feedback create`，明确上游需求/接口/用例口径后再闭环相关 DEF。',
    '2. 开发按 `8.2 app-coding 推荐入口` 执行对应 fix-grp 修复。',
    '3. 开发验证编译和基础证据后，按 `8.3` 将 def 状态更新为 `fixed`，同步刷新本章下一步推荐。',
    '4. 测试读取最新 sqt-dr；若 def 已 fixed / ci active，按 `8.4` 执行 `/yxspec:sqt-auto-test --retest-tc <该组回归TC>` 原子复测回归。',
    '5. 测试回归通过后更新为 `verified`，项目负责人确认后执行 close，ci 状态进入 `enforced`。',
    '6. 若回归失败，状态更新为 `reopened`，回到 `8.2` 重新派发修复。',
  )
  return [...current, ...(current.length > 0 && (current.at(-1) ?? '').trim() ? [''] : []), ...section]
}

/**
 * Validate the structure and controlled fields of one SQT-DR.
 * @param lines - SQT-DR lines.
 * @param sqtDrPath - path used in diagnostic references.
 * @param cwd - workspace root.
 * @returns list of validation errors (empty when valid).
 */
export function validateSqtDrStructure(
  lines: readonly string[],
  sqtDrPath: string,
  cwd: string,
): string[] {
  const errors: string[] = []
  const requiredSections = [
    '## 1. 批次概览',
    '## 2. 开发定位视图（fix group）',
    '## 3. 缺陷密度分析',
    '## 4. 需求影响状态表',
    '## 5. 追溯矩阵',
    '## 6. ci 回归计划',
    '## 7. kpi 汇总',
    '## 8. 下一步推荐修复命令',
  ]
  const lineSet = new Set(lines.map(line => line.trim()))
  for (const section of requiredSections) {
    if (!lineSet.has(section)) errors.push(`missing section: ${section}`)
  }
  for (const subsection of [
    '### 8.1 上游反馈候选命令',
    '### 8.2 app-coding 推荐入口',
    '### 8.3 缺陷生命周期状态更新命令',
    '### 8.4 测试复测与关闭命令',
    '### 8.5 闭环执行顺序',
  ]) {
    if (!lineSet.has(subsection)) errors.push(`missing subsection: ${subsection}`)
  }
  try {
    const table = findTable(lines, '## 2. 开发定位视图（fix group）', '修复组')
    const end = tableBodyEnd(lines, table.headerIdx, table.sectionEnd)
    const expected = ['修复组', 'def列表', '责任分类', '缺陷优先级', '失败模式', '建议定位链路', '推荐处理', '回归TC', '完成条件']
    const missing = expected.filter(column => !table.colmap.has(column))
    if (missing.length > 0) errors.push('fix group overview missing columns: ' + missing.join(', '))
    for (let idx = table.headerIdx + 2; idx < end; idx += 1) {
      const line = lines[idx] ?? ''
      if (!line.replace(/^\s+/, '').startsWith('|')) continue
      const cells = alignMdCells(table.header, splitMdRow(line))
      if (cells.length !== table.header.length || isPlaceholderRow(cells)) continue
      const row: Record<string, string> = {}
      for (let pos = 0; pos < table.header.length; pos += 1) {
        row[table.header[pos] ?? ''] = cells[pos] ?? ''
      }
      const respRaw = getRowValue(row, ['责任分类'])
      const resp = normalizeResponsibilityClass(respRaw)
      if (!VALID_RESP_CN.has(resp)) errors.push(`invalid responsibility_class: ${respRaw}`)
    }
  } catch (error) {
    errors.push(errorMessage(error))
  }
  try {
    const table = findTable(lines, '## 2. 开发定位视图（fix group）', '缺陷id', ['状态'])
    const end = tableBodyEnd(lines, table.headerIdx, table.sectionEnd)
    const expected = ['def列表', 'tc-id', '缺陷id', '缺陷优先级', '严重度', '状态', '现象摘要', 'target_root_cause', 'def报告位置', '下一步', '闭环证据']
    const missing = expected.filter(column => !table.colmap.has(column))
    if (missing.length > 0) errors.push('fix group detail missing columns: ' + missing.join(', '))
    const statusIdx = table.colmap.get('状态')
    const rootIdx = table.colmap.get('target_root_cause')
    const nextIdx = table.colmap.get('下一步')
    for (let idx = table.headerIdx + 2; idx < end; idx += 1) {
      const line = lines[idx] ?? ''
      if (!line.replace(/^\s+/, '').startsWith('|')) continue
      const cells = alignMdCells(table.header, splitMdRow(line))
      if (cells.length !== table.header.length || isPlaceholderRow(cells)) continue
      if (
        statusIdx !== undefined
        && !(VALID_DEF_STATUSES as readonly string[]).includes(cells[statusIdx] ?? '')
      ) {
        errors.push(`invalid DEF status: ${cells[statusIdx] ?? ''}`)
      }
      if (
        rootIdx !== undefined
        && !['协议/字段问题', '业务逻辑问题', '测试环境问题', '需求/协议歧义'].includes(cells[rootIdx] ?? '')
      ) {
        errors.push(`invalid target_root_cause: ${cells[rootIdx] ?? ''}`)
      }
      if (
        nextIdx !== undefined
        && ['本地编码修复', '环境修复后复测', '测试脚本修复', '测试用例评审', '阻断性补证据确认', '回归验证', '关闭确认'].includes(cells[nextIdx] ?? '')
      ) {
        // Valid Chinese next action.
      }
    }
  } catch (error) {
    errors.push(errorMessage(error))
  }
  try {
    const table = findTable(lines, '## 4. 需求影响状态表', '缺陷id')
    const end = tableBodyEnd(lines, table.headerIdx, table.sectionEnd)
    const actionIdx = table.colmap.get('requirement_impact.action')
    const upstreamIdx = table.colmap.get('upstream_stage')
    const rootIdx = table.colmap.get('target_root_cause')
    if (actionIdx === undefined) errors.push('requirement impact table missing requirement_impact.action')
    for (let idx = table.headerIdx + 2; idx < end; idx += 1) {
      const line = lines[idx] ?? ''
      if (!line.replace(/^\s+/, '').startsWith('|')) continue
      const cells = alignMdCells(table.header, splitMdRow(line))
      if (cells.length !== table.header.length || isPlaceholderRow(cells)) continue
      if (
        actionIdx !== undefined
        && !['none', 'stale', 'review_required'].includes(cells[actionIdx] ?? '')
      ) {
        errors.push(`invalid requirement_impact.action: ${cells[actionIdx] ?? ''}`)
      }
      if (
        rootIdx !== undefined
        && !['协议/字段问题', '业务逻辑问题', '测试环境问题', '需求/协议歧义'].includes(cells[rootIdx] ?? '')
      ) {
        errors.push(`invalid §4 target_root_cause: ${cells[rootIdx] ?? ''}`)
      }
      if (upstreamIdx !== undefined && (cells[upstreamIdx] ?? '') === '') {
        errors.push('upstream_stage must be none or a stage name, not empty')
      }
    }
  } catch (error) {
    errors.push(errorMessage(error))
  }
  try {
    findTable(lines, '## 5. 追溯矩阵', 'trace_status')
  } catch (error) {
    errors.push(errorMessage(error))
  }
  try {
    findTable(lines, '## 6. ci 回归计划', 'ci 状态')
  } catch (error) {
    errors.push(errorMessage(error))
  }
  for (const kpi of [
    'def追溯链完整率', '四类根因分类覆盖率', '责任分类覆盖率',
    '需求影响标记率', '缺陷闭环率', 'ci回归沉淀率',
  ]) {
    if (!lines.some(line => line.startsWith(`| ${kpi} |`))) {
      errors.push(`missing KPI row: ${kpi}`)
    }
  }
  const upstreamCandidates = collectUpstreamFeedbackCandidates(lines, sqtDrPath, cwd)
  const sectionText = lines.join('\n')
  if (sectionText.includes('### 8.2 app-coding 推荐入口')) {
    const appStart = sectionText.indexOf('### 8.2 app-coding 推荐入口')
    const appEnd = sectionText.indexOf('### 8.3 缺陷生命周期状态更新命令', appStart)
    const appSection = sectionText.slice(appStart, appEnd >= 0 ? appEnd : sectionText.length)
    if (appSection.includes('def报告位置') || appSection.includes('DEF报告位置')) {
      errors.push('§8.2 must not repeat def报告位置; keep report paths only in §2 fix group detail')
    }
  }
  if (upstreamCandidates.length > 0 && sectionText.includes('### 8.1 上游反馈候选命令')) {
    const start = sectionText.indexOf('### 8.1 上游反馈候选命令')
    const end = sectionText.indexOf('### 8.2 app-coding 推荐入口', start)
    const upstreamSection = sectionText.slice(start, end >= 0 ? end : sectionText.length)
    if (!upstreamSection.includes('/yxspec:feedback create')) {
      errors.push('§8.1 missing /yxspec:feedback create candidate despite upstream trigger')
    }
  }
  return errors
}

/** Outcome of one lifecycle command with optional structured payload. */
interface CommandOutcome {
  rc: number
  data?: unknown
}

/** Run the validate subcommand. */
function cmdValidateSqtDr(args: Args, cwd: string, log: (line: string) => void): CommandOutcome {
  const sqtDrPath = resolvePathInput(
    args.sqtDr,
    args.sqtDr ? null : defaultSqtDrPath(cwd),
    cwd,
  )
  const lines = splitLines(readText(sqtDrPath))
  const errors = validateSqtDrStructure(lines, sqtDrPath, cwd)
  if (errors.length > 0) {
    log('FAIL validate sqt-dr')
    const payload = { sqt_dr: relRef(sqtDrPath, cwd), errors }
    log(JSON.stringify(payload, null, 2))
    return { rc: 1, data: payload }
  }
  log(`OK validate sqt-dr: ${relRef(sqtDrPath, cwd)}`)
  return { rc: 0 }
}

/** Run status/update/close/backfill subcommands. */
function cmdLifecycle(args: Args, cwd: string, log: (line: string) => void): CommandOutcome {
  const action = args.command
  const sqtDrPath = resolvePathInput(
    args.sqtDr,
    args.sqtDr ? null : defaultSqtDrPath(cwd),
    cwd,
  )
  const lines = splitLines(readText(sqtDrPath))
  const ciData = loadCiRegressionPlanFromSqtDr(lines, sqtDrPath, cwd)
  const inputDefId = args.defId ?? ''
  const [ciEntry, sourceDefLookup] = findCiEntry(ciData, inputDefId)
  let sourceDefId = sourceDefLookup
  let sqtDrDefId = inputDefId.toLowerCase().startsWith('sqt-dr-') ? inputDefId : ''
  if (!sqtDrDefId && ciEntry !== null && ciEntry['defect_id']) {
    sqtDrDefId = pyStr(ciEntry['defect_id'])
  }
  const foundRow = findDefRow(lines, sqtDrDefId, sourceDefId)
  const { section: rowSection, keyColumn: rowKeyCol, row } = foundRow
  sqtDrDefId = getRowValue(row, ['缺陷id', 'def-id'], sqtDrDefId)
  if (!sqtDrDefId) throw new Error(`DEF ID missing in sqt-dr row: ${inputDefId}`)

  sourceDefId = getRowValue(row, ['来源def'], sourceDefId)
  const tcId = args.tcId
    || (ciEntry !== null && pyTruthy(ciEntry['tc_id']) ? pyStr(ciEntry['tc_id']) : '')
    || getRowValue(row, ['发现用例', 'tc-id', 'tc id', '回归用例'])
  const oldStatus = row['状态'] ?? ''

  if (action === 'status') {
    const out: JsonRecord = {
      source_def_id: sourceDefId,
      defect_id: sqtDrDefId,
      tc_id: tcId,
      status: oldStatus,
      ci_entry: ciEntry,
      sqt_dr: relRef(sqtDrPath, cwd),
      ci_regression_plan: `${relRef(sqtDrPath, cwd)} §6 ci 回归计划`,
    }
    log(JSON.stringify(out, null, 2))
    return { rc: 0, data: out }
  }

  const event = action === 'close'
    ? 'close_confirm'
    : action === 'backfill'
      ? 'backfill_evidence'
      : (args.event ?? '')
  if (!(VALID_DEF_EVENTS as readonly string[]).includes(event)) {
    throw new Error(`unsupported defect event: ${event}`)
  }
  const evidence = collectRetestEvidence(args, sourceDefId, tcId || '', cwd)
  validateEventEvidence(event, args, evidence, cwd)
  const targetStatus = eventTargetStatus(event, oldStatus)
  validateDefTransition(oldStatus, targetStatus, event)
  const ciCurrentStatus = ciEntry !== null && typeof ciEntry['status'] === 'string'
    ? ciEntry['status']
    : null
  const ciStatus = eventCiStatus(event, targetStatus, ciCurrentStatus)
  if (!(VALID_CI_STATUSES as readonly string[]).includes(ciStatus)) {
    throw new Error(`invalid CI status: ${ciStatus}`)
  }
  const timestamp = now()
  const resultText = eventResultText(event, args, evidence)
  const summaryParts: string[] = []
  if (args.assume) summaryParts.push('assumed evidence')
  if (args.summary) summaryParts.push(args.summary)
  if (args.commit) summaryParts.push(`commit: ${args.commit}`)
  if (args.buildResult) summaryParts.push(`build: ${args.buildResult}`)
  if (args.buildLog) summaryParts.push(`build_log: ${args.buildLog}`)
  if (args.failureSignature) summaryParts.push(`failure_signature: ${args.failureSignature}`)
  if (evidence.evidence_refs.length > 0) {
    summaryParts.push('evidence: ' + evidence.evidence_refs.slice(0, 5).join(', '))
  }
  const basis = summaryParts.length > 0 ? summaryParts.join('；') : resultText
  const closure = row['闭环证据'] ?? ''
  let closureSuffix = `；${event}@${timestamp}: ${basis}`
  let reclassDisplay: string | null = null
  if (args.reclass) {
    reclassDisplay = reclassDisplayValue(args.reclass)
  } else if (event === 'triage_pass') {
    reclassDisplay = '测试环境'
  }
  if (reclassDisplay !== null) {
    const oldResp = getRowValue(row, ['责任分类', 'responsibility_class'], '')
    if (normalizeResponsibilityClass(oldResp) !== normalizeResponsibilityClass(reclassDisplay)) {
      closureSuffix += `；reclass@${timestamp}: ${oldResp || '?'} → ${reclassDisplay}（实证反分类）`
    }
  }
  const [nextActionValue, command, reason, blockedBy, doneCondition] = routeForStatus(
    row,
    targetStatus,
    event,
  )
  const rowPrefer = rowSection.startsWith('## 2') ? ['状态'] : []
  const rowKeyValue = rowKeyCol === '缺陷id' || rowKeyCol === 'def-id'
    ? sqtDrDefId
    : sourceDefId
  if (action !== 'backfill') {
    const rowUpdates: Record<string, string> = {
      验证结果: resultText,
      状态: targetStatus,
      闭环证据: closure ? closure + closureSuffix : closureSuffix.replace(/^；+/, ''),
    }
    if (reclassDisplay !== null) rowUpdates['责任分类'] = reclassDisplay
    updateTableRowExisting(lines, rowSection, rowKeyCol, rowKeyValue, rowUpdates, rowPrefer)
    if (event === 'fix_pass' || event === 'fix_fail') {
      updateTableRowExisting(
        lines,
        rowSection,
        rowKeyCol,
        rowKeyValue,
        { 修复日期: timestamp },
        rowPrefer,
      )
    }
  } else {
    const backfillUpdates: Record<string, string> = {
      闭环证据: closure ? closure + closureSuffix : closureSuffix.replace(/^；+/, ''),
    }
    if (reclassDisplay !== null) backfillUpdates['责任分类'] = reclassDisplay
    updateTableRowExisting(lines, rowSection, rowKeyCol, rowKeyValue, backfillUpdates, rowPrefer)
  }

  const evidencePath = evidence.evidence_refs.slice(0, 3).join(', ') || basis
  if (tcId) {
    const regressionResult = ['triage_pass', 'regression_pass', 'close_confirm'].includes(event)
      ? 'pass'
      : event === 'regression_fail'
        ? 'fail'
        : resultText
    try {
      const { section: ciSection, keyColumn: ciKey } = findCiKey(lines, sqtDrDefId)
      updateTableRowExisting(
        lines,
        ciSection,
        ciKey,
        sqtDrDefId,
        {
          回归结果: regressionResult,
          验证日期: timestamp,
          证据路径: evidencePath,
          'ci 状态': ciStatus,
          状态: ciStatus,
          证据状态: evidencePath,
        },
      )
    } catch (_error) {
      // Missing CI table is skipped by design.
      void _error
    }
  }
  const impactUpdates = lifecycleRequirementImpactUpdate(
    lines,
    sqtDrDefId,
    sourceDefId,
    targetStatus,
    event,
    evidencePath,
  )
  if (Object.keys(impactUpdates).length > 0) {
    updateTableRowExisting(lines, '## 4. 需求影响状态表', '缺陷id', sqtDrDefId, impactUpdates)
  }
  try {
    const { section: routeSection, keyColumn: routeKey } = findRouteKey(lines, sqtDrDefId)
    updateTableRowExisting(
      lines,
      routeSection,
      routeKey,
      sqtDrDefId,
      {
        next_action: nextActionValue,
        recommended_command: command,
        routing_reason: reason,
        blocked_by: blockedBy,
        done_condition: doneCondition,
      },
    )
  } catch (_error) {
    // Legacy route tables are optional.
    void _error
  }

  const [total, closedOrVerified] = countDefClosure(lines)
  const closedRate = total
    ? `${formatFixedPy(closedOrVerified / total * 100, 1)}% (${closedOrVerified}/${total})`
    : 'N/A'
  replaceKpiRow(
    lines,
    '缺陷闭环率',
    closedRate,
    total > 0 && closedOrVerified === total ? 'pass' : 'fail',
    '§6；由 /yxspec:sqt-defect-feedback 更新',
  )
  const entries = Array.isArray(ciData['entries']) ? ciData['entries'] : []
  const verifiedEntries = entries.filter(
    entry => isRecord(entry) && ['verified', 'enforced'].includes(pyStr(entry['status'])),
  )
  const enforcedEntries = entries.filter(
    entry => isRecord(entry) && pyStr(entry['status']) === 'enforced',
  )
  let ciRate = 'N/A'
  let ciRateStatus = 'N/A'
  if (verifiedEntries.length > 0) {
    ciRate = `${formatFixedPy(enforcedEntries.length / verifiedEntries.length * 100, 1)}% (${enforcedEntries.length}/${verifiedEntries.length})`
    ciRateStatus = enforcedEntries.length === verifiedEntries.length ? 'pass' : 'fail'
  }
  replaceKpiRow(
    lines,
    'ci回归沉淀率',
    ciRate,
    ciRateStatus,
    '§6 ci 回归计划；由 /yxspec:sqt-defect-feedback 更新',
  )
  const updatedLines = rebuildNextStepSection(lines, sqtDrPath, cwd)
  updateCiEntryForEvent(
    ciData,
    inputDefId,
    sourceDefId,
    sqtDrDefId,
    tcId || '',
    ciStatus,
    timestamp,
    sqtDrPath,
    cwd,
  )
  if (args.dryRun) {
    const out: JsonRecord = {
      dry_run: true,
      source_def_id: sourceDefId,
      defect_id: sqtDrDefId,
      tc_id: tcId,
      event,
      old_status: oldStatus,
      target_status: targetStatus,
      ci_status: ciStatus,
      evidence,
    }
    log(JSON.stringify(out, null, 2))
    return { rc: 0, data: out }
  }
  writeTextAtomic(sqtDrPath, `${updatedLines.join('\n')}\n`)
  appendDefectTaskRow(sqtDrDefId, event, targetStatus, ciStatus, timestamp, false, cwd)
  autoSyncIndexForDr(sqtDrPath, false, cwd)
  log(`OK ${sqtDrDefId}: ${oldStatus} -> ${targetStatus}; ci=${ciStatus}`)
  return { rc: 0 }
}

/** Auto-sync the index when the DR lives in a per-domain directory. */
function autoSyncIndexForDr(sqtDrPath: string, dryRun: boolean, cwd: string): number {
  const parent = dirname(sqtDrPath)
  const grandparent = dirname(parent)
  if (basename(grandparent) !== 'sqt-dr') return 0
  const index = defaultSqtDrIndexPath(cwd)
  if (index === null) return 0
  return syncIndexFromDomainDrs(index, dryRun, cwd)
}

/** Run the sync-index subcommand. */
function cmdSyncIndex(args: Args, cwd: string, log: (line: string) => void): CommandOutcome {
  const fallback = args.sqtDr ? null : defaultSqtDrIndexPath(cwd)
  const index = resolvePathInput(args.sqtDr, fallback, cwd)
  return { rc: syncIndexFromDomainDrs(index, args.dryRun === true, cwd, log) }
}

/**
 * Run one SQT DEF lifecycle command.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed lines, and optional structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const lines: string[] = []
  const log = (line: string): void => {
    lines.push(line)
  }
  try {
    if (args.command === 'validate') {
      const outcome = cmdValidateSqtDr(args, ctx.cwd, log)
      return { exitCode: outcome.rc, output: lines.join('\n'), ...(outcome.data !== undefined ? { data: outcome.data } : {}) }
    }
    if (args.command === 'sync-index') {
      const outcome = cmdSyncIndex(args, ctx.cwd, log)
      return { exitCode: outcome.rc, output: lines.join('\n'), ...(outcome.data !== undefined ? { data: outcome.data } : {}) }
    }
    if (!args.defId) {
      return { exitCode: 2, output: 'ERROR: the following arguments are required: --def' }
    }
    if (args.command === 'update' && !args.event) {
      return { exitCode: 2, output: 'ERROR: the following arguments are required: --event' }
    }
    const outcome = cmdLifecycle(args, ctx.cwd, log)
    return { exitCode: outcome.rc, output: lines.join('\n'), ...(outcome.data !== undefined ? { data: outcome.data } : {}) }
  } catch (error) {
    return { exitCode: 1, output: [...lines, `error: ${errorMessage(error)}`].join('\n') }
  }
}
