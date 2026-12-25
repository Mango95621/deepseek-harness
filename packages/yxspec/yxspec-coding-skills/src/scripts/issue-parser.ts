/**
 * Parse a raw Cppcheck XML report, filter issues, and write a fix plan JSON.
 * @module @deepseek-ai/dsh-yxspec-coding-skills/src/scripts/issue-parser
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../types.ts'
import { fnmatch, parseXmlFile } from './cppcheckdata.ts'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const PACKAGE_ROOT = resolve(SCRIPT_DIR, '..', '..')

/** Model-facing description of the fix-plan generator. */
export const description = '解析 cppcheck XML，生成修复计划'

/** Operation parameters mirroring the original CLI flags. */
export const parameters = {
  xml: {
    type: 'string',
    required: true,
    description: 'analysis.xml 路径',
  },
  fixTypes: {
    type: 'string',
    description: '要修复的 severity，逗号分隔（error/warning/style/performance/portability），默认 error,warning',
  },
  fixRules: {
    type: 'string',
    description: '要修复的规则，逗号分隔，支持 * 通配符，默认 *',
  },
  excludeRules: {
    type: 'string',
    description: '从修复中排除的规则，逗号分隔',
  },
  config: {
    type: 'string',
    description: 'fix_rules.json 路径（含 always_exclude_rules 和 fix_guidance）',
  },
  src: {
    type: 'string',
    description: '原始源码目录，逗号分隔（用于还原 .tmp/ 路径为原始路径）',
  },
  round: {
    type: 'integer',
    description: '当前轮次编号（用于生成 FIX-ID 前缀），默认 1',
  },
  output: {
    type: 'string',
    required: true,
    description: '输出 fix-plan.json 路径',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** One parsed Cppcheck error entry. */
interface XmlError {
  rule: string
  severity: string
  message: string
  verbose: string
  file: string
  line: number
  column: number
}

/** One fixable issue written into the plan. */
interface FixIssue {
  id: string
  line: number
  column: number
  severity: string
  rule: string
  message: string
  fix_guidance: string
}

/** Issues grouped under one source file. */
interface FileIssues {
  issue_count: number
  issues: FixIssue[]
}

/** Aggregate plan counters. */
interface PlanStats {
  total_issues: number
  fixable_count: number
  skip_count: number
  files_affected: number
}

/** Output fix-plan.json structure. */
interface FixPlan {
  round: number
  xml_source: string
  scan_time: string
  fix_types: string[]
  fix_rules: string[]
  exclude_rules: string[]
  stats: PlanStats
  issues_by_file: Record<string, FileIssues>
}

/** Split a comma-separated argument list, trimming empty entries. */
function splitList(value: string): string[] {
  return value.split(',').map(item => item.trim()).filter(item => item.length > 0)
}

/** Convert a numeric attribute string to an integer. */
function parseIntOrZero(value: string | undefined): number {
  if (value === undefined) return 0
  const parsed = Number.parseInt(value.trim(), 10)
  return Number.isFinite(parsed) ? parsed : 0
}

/** Pick the first existing config candidate, or the primary default path. */
function defaultConfigPath(cwd: string): string {
  const candidates = [
    resolve(PACKAGE_ROOT, 'configs', 'fix_rules.json'),
    resolve(cwd, 'configs', 'fix_rules.json'),
    resolve(cwd, 'project', 'traceability', 'mounts', 'assets', 'fixplan-xml-filter', 'fix_rules.json'),
    resolve(cwd, 'yxspec-skills', 'yxspec', 'yxspec-swe-static-verify', 'assets', 'fixplan-xml-filter', 'fix_rules.json'),
    resolve(cwd, 'assets', 'fixplan-xml-filter', 'fix_rules.json'),
  ]
  return candidates.find(candidate => existsSync(candidate)) ?? candidates[0] ?? ''
}

/** Load fix_rules.json and return always-excluded rules plus guidance. */
function loadFixConfig(
  configPath: string,
  displayPath: string,
  lines: string[],
): { alwaysExclude: string[]; fixGuidance: Record<string, string> } {
  if (!existsSync(configPath)) {
    lines.push(`警告: fix_rules.json 不存在 (${displayPath})，使用空配置`)
    return { alwaysExclude: [], fixGuidance: {} }
  }
  const parsed: unknown = JSON.parse(readFileSync(configPath, 'utf8'))
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('fix_rules.json 顶层必须是 JSON 对象')
  }
  const config = parsed as Record<string, unknown>
  const alwaysRaw = config.always_exclude_rules
  const alwaysExclude = Array.isArray(alwaysRaw)
    ? alwaysRaw.filter((value): value is string => typeof value === 'string')
    : []
  const guidanceRaw = config.fix_guidance
  const fixGuidance: Record<string, string> = {}
  if (typeof guidanceRaw === 'object' && guidanceRaw !== null && !Array.isArray(guidanceRaw)) {
    for (const [rule, guidance] of Object.entries(guidanceRaw)) {
      if (typeof guidance === 'string') fixGuidance[rule] = guidance
    }
  }
  return { alwaysExclude, fixGuidance }
}

/** Whether a rule id matches any wildcard pattern; empty or `*` matches all. */
function ruleMatches(ruleId: string, patterns: string[]): boolean {
  if (patterns.length === 0 || (patterns.length === 1 && patterns[0] === '*')) return true
  return patterns.some(pattern => fnmatch(ruleId, pattern))
}

/** Look up fix guidance by exact id, then wildcard pattern, then default. */
function getFixGuidance(ruleId: string, guidanceMap: Record<string, string>): string {
  const direct = guidanceMap[ruleId]
  if (direct !== undefined) return direct
  for (const [pattern, guidance] of Object.entries(guidanceMap)) {
    if (pattern !== 'default' && fnmatch(ruleId, pattern)) return guidance
  }
  return guidanceMap.default ?? '根据 cppcheck 提示修复该问题'
}

/** Parse every error element in a Cppcheck XML report. */
function parseXmlErrors(xmlPath: string): XmlError[] {
  const root = parseXmlFile(xmlPath)
  const errors: XmlError[] = []
  for (const error of root.iter('error')) {
    const rule = error.get('id') ?? ''
    const severity = error.get('severity') ?? ''
    const message = error.get('msg') ?? ''
    const verbose = error.get('verbose') ?? message
    const location = error.findall('location')[0]
    if (location === undefined) {
      errors.push({ rule, severity, message, verbose, file: '', line: 0, column: 0 })
      continue
    }
    errors.push({
      rule,
      severity,
      message,
      verbose,
      file: location.get('file') ?? '',
      line: parseIntOrZero(location.get('line')),
      column: parseIntOrZero(location.get('column')),
    })
  }
  return errors
}

/** Split a POSIX path into parts, keeping a leading `/` for absolute paths. */
function posixParts(path: string): string[] {
  const normalized = path.replace(/\\/g, '/')
  if (normalized.length === 0) return []
  const absolute = normalized.startsWith('/')
  const parts: string[] = []
  for (const segment of normalized.split('/')) {
    if (segment.length === 0 || segment === '.') continue
    parts.push(segment)
  }
  if (absolute) parts.unshift('/')
  return parts
}

/** Whether a path contains a `.tmp` segment. */
function isTmpPath(filePath: string): boolean {
  return posixParts(filePath).includes('.tmp')
}

/** Restore a `.tmp/` copy path to its original source path. */
function normalizeOriginalPath(filePath: string, srcDirs: string[]): string | null {
  const parts = posixParts(filePath)
  const tmpIndex = parts.indexOf('.tmp')
  if (tmpIndex === -1) return filePath
  if (tmpIndex + 1 >= parts.length) return null
  const srcDirName = parts[tmpIndex + 1]
  if (srcDirName === undefined) return null
  const relativeParts = parts.slice(tmpIndex + 2)
  for (const srcDir of srcDirs) {
    if (basename(srcDir) === srcDirName) {
      const original = relativeParts.length > 0 ? join(srcDir, ...relativeParts) : srcDir
      return original.replaceAll('\\', '/')
    }
  }
  if (relativeParts.length > 0) return relativeParts.join('/')
  return null
}

/** Filter errors and group fixable issues by source file. */
function buildFixPlan(
  errors: XmlError[],
  fixTypes: string[],
  fixRules: string[],
  excludeRules: string[],
  alwaysExclude: string[],
  fixGuidanceMap: Record<string, string>,
  srcDirs: string[],
  roundNum: number,
): { issuesByFile: Record<string, FileIssues>; stats: PlanStats } {
  const fixTypesSet = new Set(fixTypes)
  const excludePatterns = [...alwaysExclude, ...excludeRules]
  const grouped = new Map<string, FileIssues>()
  let total = 0
  let fixable = 0
  let skip = 0
  let fixIdCounter = 1

  for (const error of errors) {
    total += 1
    const ruleId = error.rule
    const severity = error.severity
    let filePath = error.file
    if (ruleMatches(ruleId, excludePatterns)) {
      skip += 1
      continue
    }
    if (!fixTypesSet.has(severity)) {
      skip += 1
      continue
    }
    if (!ruleMatches(ruleId, fixRules)) {
      skip += 1
      continue
    }
    if (filePath.length === 0) {
      skip += 1
      continue
    }
    if (isTmpPath(filePath)) {
      const original = normalizeOriginalPath(filePath, srcDirs)
      if (original === null) {
        skip += 1
        continue
      }
      filePath = original
    }
    fixable += 1
    const fixId = `FIX-R${roundNum}-${String(fixIdCounter).padStart(3, '0')}`
    fixIdCounter += 1
    let entry = grouped.get(filePath)
    if (entry === undefined) {
      entry = { issue_count: 0, issues: [] }
      grouped.set(filePath, entry)
    }
    entry.issues.push({
      id: fixId,
      line: error.line,
      column: error.column,
      severity,
      rule: ruleId,
      message: error.message,
      fix_guidance: getFixGuidance(ruleId, fixGuidanceMap),
    })
    entry.issue_count += 1
  }

  const entries = [...grouped.entries()].sort((a, b) => b[1].issue_count - a[1].issue_count)
  const issuesByFile: Record<string, FileIssues> = Object.fromEntries(entries)
  return {
    issuesByFile,
    stats: {
      total_issues: total,
      fixable_count: fixable,
      skip_count: skip,
      files_affected: entries.length,
    },
  }
}

/** Append the standard parse lines and human-readable summary to output. */
function appendSummary(stats: PlanStats, issuesByFile: Record<string, FileIssues>, lines: string[]): void {
  lines.push('PARSE_OK=true')
  lines.push(`FIXABLE=${stats.fixable_count}`)
  lines.push(`SKIP=${stats.skip_count}`)
  lines.push(`TOTAL=${stats.total_issues}`)
  lines.push(`FILES=${stats.files_affected}`)
  if (stats.fixable_count > 0) {
    lines.push('')
    lines.push('--- 修复计划摘要（按文件） ---')
    const fileHeader = '文件'.padEnd(50, ' ')
    const countHeader = '问题数'.padStart(6, ' ')
    lines.push(`${fileHeader} ${countHeader}  主要规则`)
    lines.push('-'.repeat(80))
    for (const [filePath, data] of Object.entries(issuesByFile)) {
      const ruleCounts = new Map<string, number>()
      for (const issue of data.issues) {
        ruleCounts.set(issue.rule, (ruleCounts.get(issue.rule) ?? 0) + 1)
      }
      const topRules = [...ruleCounts.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([rule, count]) => `${rule}(${count})`)
        .join(', ')
      const shortPath = basename(filePath)
      lines.push(`${shortPath.padEnd(50, ' ')} ${String(data.issue_count).padStart(6, ' ')}  ${topRules}`)
    }
    lines.push('-'.repeat(80))
    lines.push(`合计: ${stats.fixable_count} 个可修复问题，涉及 ${stats.files_affected} 个文件`)
  } else {
    lines.push('')
    lines.push('无可修复问题（当前 fix-types/fix-rules 配置下）')
  }
}

/** Format local time as `%Y-%m-%d %H:%M:%S`. */
function formatScanTime(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    + ` ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/**
 * Generate a fix plan from a Cppcheck XML report.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, output lines, and the written plan.
 */
export function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const lines: string[] = []
  try {
    const xmlAbs = resolve(ctx.cwd, args.xml)
    const xmlDisplay = args.xml
    if (!existsSync(xmlAbs)) {
      lines.push(`错误: XML 文件不存在: ${xmlDisplay}`)
      return Promise.resolve({ exitCode: 1, output: lines.join('\n') })
    }

    let configAbs: string
    let configDisplay: string
    if (args.config !== undefined && args.config.length > 0) {
      configAbs = resolve(ctx.cwd, args.config)
      configDisplay = args.config
    } else {
      configAbs = defaultConfigPath(ctx.cwd)
      configDisplay = configAbs
    }
    const { alwaysExclude, fixGuidance } = loadFixConfig(configAbs, configDisplay, lines)

    const fixTypes = splitList(args.fixTypes ?? 'error,warning')
    const fixRulesRaw = splitList(args.fixRules ?? '*')
    const fixRules = fixRulesRaw.length > 0 ? fixRulesRaw : ['*']
    const excludeRules = splitList(args.excludeRules ?? '')
    const srcDirs = splitList(args.src ?? '')
    const roundNum = args.round ?? 1

    lines.push(`解析 XML: ${xmlDisplay}`)
    let errors: XmlError[]
    try {
      errors = parseXmlErrors(xmlAbs)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      lines.push(`错误: XML 解析失败: ${detail}`)
      return Promise.resolve({ exitCode: 1, output: lines.join('\n') })
    }
    lines.push(`共解析 ${errors.length} 个问题条目`)

    const { issuesByFile, stats } = buildFixPlan(
      errors, fixTypes, fixRules, excludeRules, alwaysExclude, fixGuidance, srcDirs, roundNum,
    )

    const outputAbs = resolve(ctx.cwd, args.output)
    mkdirSync(dirname(outputAbs), { recursive: true })
    const plan: FixPlan = {
      round: roundNum,
      xml_source: xmlDisplay,
      scan_time: formatScanTime(new Date()),
      fix_types: fixTypes,
      fix_rules: fixRules,
      exclude_rules: [...excludeRules, ...alwaysExclude],
      stats,
      issues_by_file: issuesByFile,
    }
    writeFileSync(outputAbs, JSON.stringify(plan, null, 2), 'utf8')
    lines.push('')
    lines.push(`修复计划已写入: ${args.output}`)
    appendSummary(stats, issuesByFile, lines)
    return Promise.resolve({ exitCode: 0, output: lines.join('\n'), data: plan })
  } catch (error) {
    lines.push(error instanceof Error ? error.message : String(error))
    return Promise.resolve({ exitCode: 1, output: lines.join('\n') })
  }
}
