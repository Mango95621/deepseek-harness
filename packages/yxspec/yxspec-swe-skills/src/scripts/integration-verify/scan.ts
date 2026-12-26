/**
 * Deterministically extract the SW-ARCH module list, SW-IF interface inventory, and
 * sandbox pick-log scope, and merge LLM grouping evidence into the confirmed proposal table.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/integration-verify/scan
 */

import { existsSync, globSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** A JSON object record. */
export type JsonRecord = Record<string, unknown>

/** Error carrying the argparse flag name of a missing required option. */
class UsageError extends Error {
  readonly flag: string

  constructor(flag: string) {
    super(`the following arguments are required: ${flag}`)
    this.name = 'UsageError'
    this.flag = flag
  }
}

const TABLE_ROW_RE = /^\s*\|(.+)\|\s*$/

/** Column aliases mapped to their canonical group field. */
const PROPOSAL_COLUMN_FIELDS: Readonly<Record<string, string>> = {
  group_id: 'group_id',
  level: 'level',
  group_name: 'group_name',
  参与模块: 'participating_modules',
  被测接口: 'covered_interfaces',
  理由: 'reason',
}

/** JSON payload printed by the scan operation. */
interface ScanPayload {
  ok: boolean
  stats: JsonRecord
  issues: string[]
}

/** Model-facing description of the grouping inventory scan. */
export const description = 'Extract SW-ARCH modules, SW-IF interfaces, and sandbox pick-log scope into '
  + 'derive-inventory.json (`extract`), or validate derive-*.yaml evidence and write '
  + 'it-grouping-proposal.md (`merge`).'

/** Operation parameters mirroring the original `scan.py` CLI flags and subcommands. */
export const parameters = {
  command: {
    type: 'string',
    enum: ['extract', 'merge'],
    required: true,
    description: 'Subcommand to run.',
  },
  swArchGlob: {
    type: 'string',
    description: 'SW-ARCH glob (extract).',
  },
  swIfGlobs: {
    type: 'string',
    description: 'Comma-separated SW-IF globs; any hit supplies interface ids (extract).',
  },
  metaJson: {
    type: 'string',
    description: 'Sandbox metadata JSON path (extract).',
  },
  out: {
    type: 'string',
    description: 'Output path: derive-inventory.json (extract) or it-grouping-proposal.md (merge).',
  },
  inventory: {
    type: 'string',
    description: 'Scope inventory JSON produced by extract (merge).',
  },
  deriveGlob: {
    type: 'string',
    description: 'Glob of LLM derive-*.yaml evidence files (merge).',
  },
  levels: {
    type: 'string',
    description: 'Comma-separated level order (merge).',
  },
  idSeqWidth: {
    type: 'integer',
    description: 'Zero-padding width for generated group ids (merge).',
  },
  proposalColumns: {
    type: 'string',
    description: 'Comma-separated proposal table columns (merge).',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Whether a value is a JSON object record.
 * @param value - value to inspect.
 * @returns true for a non-array object.
 */
export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Message text from an unknown thrown value.
 * @param error - thrown value.
 * @returns the message text.
 */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/* jscpd:ignore-start -- Python-compat scalar helpers intentionally mirror the other converted script modules. */

/**
 * Python-style truthiness for JSON values.
 * @param value - value to inspect.
 * @returns true for truthy values.
 */
export function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false
  if (value === 0 || value === '') return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/**
 * Python-style repr of a string, list, or scalar value.
 * @param value - value to repr.
 * @returns the Python-style repr text.
 */
export function pyRepr(value: unknown): string {
  if (typeof value === 'string') {
    const quote = value.includes("'") && !value.includes('"') ? '"' : "'"
    const escaped = value.replaceAll('\\', '\\\\').replaceAll(quote, `\\${quote}`)
      .replaceAll('\n', '\\n').replaceAll('\r', '\\r').replaceAll('\t', '\\t')
    return `${quote}${escaped}${quote}`
  }
  if (Array.isArray(value)) return `[${value.map(item => pyRepr(item)).join(', ')}]`
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (typeof value === 'symbol') return value.toString()
  if (typeof value === 'function') return `<function ${value.name.length > 0 ? value.name : '<lambda>'}>`
  const entries: string[] = []
  for (const key of Object.keys(value)) {
    const item: unknown = (value as JsonRecord)[key]
    entries.push(`${pyRepr(key)}: ${pyRepr(item)}`)
  }
  return `{${entries.join(', ')}}`
}

/**
 * Python-style join of a string list's repr.
 * @param items - list items.
 * @returns the bracketed repr text.
 */
export function pyList(items: readonly string[]): string {
  return `[${items.map(item => pyRepr(item)).join(', ')}]`
}

/**
 * Python-style `str()` for JSON values.
 * @param value - value to stringify.
 * @returns the Python-style text.
 */
export function pyStr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (typeof value === 'symbol') return value.toString()
  if (typeof value === 'function') return `<function ${value.name.length > 0 ? value.name : '<lambda>'}>`
  return pyRepr(value)
}

/**
 * Split text using Python `str.splitlines()` rules.
 * @param text - text to split.
 * @returns lines without terminators.
 */
export function splitLines(text: string): string[] {
  if (text.length === 0) return []
  const lines = text.split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/)
  if (lines.at(-1) === '') lines.pop()
  return lines
}

/* jscpd:ignore-end */

/** Reformat Node glob matches to preserve the literal prefix separators Python keeps. */
function pythonGlobPaths(pattern: string, matches: readonly string[]): string[] {
  const tokens = pattern.split(/([\\/])/)
  const literalSegments: string[] = []
  let prefixText = ''
  let foundMagic = false
  for (let index = 0; index < tokens.length; index += 2) {
    const segment = tokens[index] ?? ''
    if (/[*?[]/.test(segment)) {
      foundMagic = true
      break
    }
    if (prefixText.length > 0 || index > 0) prefixText += tokens[index - 1] ?? ''
    prefixText += segment
    literalSegments.push(segment)
  }
  if (!foundMagic) return [...matches]
  const normalized: string[] = []
  for (const segment of literalSegments) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') normalized.pop()
    else normalized.push(segment)
  }
  let prefix = prefixText.replace(/[\\/]+$/, '')
  if (prefix.length === 0 && /^[\\/]/.test(prefixText)) prefix = process.platform === 'win32' ? '\\' : '/'
  const sep = process.platform === 'win32' ? '\\' : '/'
  return matches.map((match) => {
    const segments = match.split(/[\\/]+/).filter(segment => segment.length > 0)
    const remainder = segments.slice(normalized.length)
    if (prefix.length === 0) return remainder.length === segments.length ? match : remainder.join(sep)
    return remainder.length > 0 ? `${prefix}${sep}${remainder.join(sep)}` : prefix
  }).sort()
}

/**
 * Match a glob pattern relative to a workspace, mirroring Python `glob.glob`.
 * @param pattern - glob pattern, relative to cwd or absolute.
 * @param recursive - whether `**` recurses; false treats `**` as one segment.
 * @param cwd - workspace root for relative patterns.
 * @returns matching paths in Python order-compatible form.
 */
export function globMatches(pattern: string, recursive: boolean, cwd: string): string[] {
  if (pattern.length === 0) return []
  if (!/[*?[]/.test(pattern)) return existsSync(resolve(cwd, pattern)) ? [pattern] : []
  const effective = recursive ? pattern : pattern.replace(/(^|[\\/])\*\*(?=$|[\\/])/g, '$1*')
  try {
    const found: string[] = globSync(effective, { cwd })
    return pythonGlobPaths(pattern, found)
  } catch (_error) {
    // Invalid or inaccessible patterns match nothing.
    return []
  }
}

/** Return a record field, preserving null when the key exists. */
function getDefault(record: JsonRecord, key: string, fallback: unknown): unknown {
  return Object.hasOwn(record, key) ? record[key] : fallback
}

/** Parse a hand-written line-oriented derive-*.yaml subset into group records. */
function loadDeriveYaml(path: string): { groups: JsonRecord[] } {
  const groups: JsonRecord[] = []
  let inGroups = false
  let current: JsonRecord | null = null
  for (const raw of splitLines(readFileSync(path, 'utf8'))) {
    const line = raw.trimEnd()
    if (line.trim().length === 0 || line.trim().startsWith('#')) continue
    if (line.startsWith(' ') || line.startsWith('-')) {
      if (!inGroups) continue
      let text = line.trim()
      if (text.startsWith('- ')) {
        if (current !== null && Object.keys(current).length > 0) groups.push(current)
        current = {}
        text = text.slice(2).trim()
      }
      if (current === null) continue
      const colon = text.indexOf(':')
      if (colon >= 0) {
        const key = text.slice(0, colon).trim()
        const value = text.slice(colon + 1).trim().replace(/^['"]+|['"]+$/g, '')
        current[key] = value
      }
      continue
    }
    const colon = line.indexOf(':')
    const key = colon >= 0 ? line.slice(0, colon) : line
    inGroups = key.trim() === 'groups'
  }
  if (current !== null && Object.keys(current).length > 0) groups.push(current)
  return { groups }
}

/** Run the `extract` subcommand. */
function cmdExtract(args: Args, cwd: string): { result: JsonRecord; issues: string[] } {
  const swArchGlob = requireString(args.swArchGlob, '--sw-arch-glob')
  const swIfGlobs = requireString(args.swIfGlobs, '--sw-if-globs')
  const metaJson = requireString(args.metaJson, '--meta-json')
  const outArg = requireString(args.out, '--out')

  const issues: string[] = []
  const inv: JsonRecord = { modules: [], interfaces: [], sandbox_modules: [], in_scope_interfaces: [] }

  const swArchFiles = globMatches(swArchGlob, false, cwd).sort()
  if (swArchFiles.length === 0) {
    issues.push(`SW-ARCH 未命中: ${swArchGlob}`)
  } else {
    for (const file of swArchFiles) {
      for (const line of splitLines(readFileSync(resolve(cwd, file), 'utf8'))) {
        const match = TABLE_ROW_RE.exec(line)
        if (match === null) continue
        const cells = (match[1] ?? '').split('|').map(cell => cell.trim())
        if (cells.length > 0 && /^MOD-\d+$/.test(cells[0] ?? '')) {
          const modules = inv.modules as JsonRecord[]
          modules.push({ module_id: cells[0], row: cells })
        }
      }
    }
  }

  const swIfFiles: string[] = []
  for (const pattern of swIfGlobs.split(',').map(item => item.trim()).filter(item => item.length > 0)) {
    swIfFiles.push(...globMatches(pattern, false, cwd).sort())
  }
  if (swIfFiles.length === 0) {
    issues.push(`SW-IF 未命中: ${swIfGlobs}`)
  } else {
    const interfaces = inv.interfaces as string[]
    for (const file of swIfFiles) {
      for (const line of splitLines(readFileSync(resolve(cwd, file), 'utf8'))) {
        const match = TABLE_ROW_RE.exec(line)
        if (match === null) continue
        for (const cell of (match[1] ?? '').split('|').map(item => item.trim())) {
          for (const ifid of cell.match(/IF-[A-Z0-9_-]+/g) ?? []) {
            if (!interfaces.includes(ifid)) interfaces.push(ifid)
          }
        }
      }
    }
  }

  const metaPath = resolve(cwd, metaJson)
  if (!existsSync(metaPath)) {
    issues.push(`沙盒元信息缺失: ${metaJson}（先完成 sandbox-prepare 步）`)
  } else {
    let meta: unknown
    try {
      meta = JSON.parse(readFileSync(metaPath, 'utf8'))
    } catch (error) {
      return { result: inv, issues: [`沙盒元信息解析失败: ${errorMessage(error)}`] }
    }
    if (!isRecord(meta)) throw new Error('sandbox metadata root is not a JSON object')
    inv.sandbox_commit = pyStr(getDefault(meta, 'sandbox_commit', ''))
    inv.source_branch = pyStr(getDefault(meta, 'source_branch', ''))
    const rawPickLog = getDefault(meta, 'pick_log', null)
    const pickLog: unknown = pyTruthy(rawPickLog) ? rawPickLog : []
    inv.pick_log = pickLog
    const mods: string[] = []
    if (Array.isArray(pickLog)) {
      for (const entry of pickLog) {
        if (!isRecord(entry)) continue
        const subject = pyStr(getDefault(entry, 'subject', ''))
        for (const mod of subject.match(/MOD-\d+/g) ?? []) {
          if (!mods.includes(mod)) mods.push(mod)
        }
      }
    }
    inv.sandbox_modules = mods
    const manualPrep = Array.isArray(pickLog)
      && pickLog.some(entry => isRecord(entry) && pyStr(getDefault(entry, 'strategy', '')) === 'manual_prep')
    if (manualPrep) {
      inv.scope_mode = 'manual_prep_full'
    } else if (mods.length === 0) {
      issues.push('pick_log 未识别出任何 MOD-*（subject 缺模块标识？范围过滤将无候选）')
    }
  }

  const outPath = resolve(cwd, outArg)
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, JSON.stringify(inv, null, 2), 'utf8')
  return { result: inv, issues }
}

/** Run the `merge` subcommand. */
function cmdMerge(args: Args, cwd: string): { result: JsonRecord; issues: string[] } {
  const inventoryArg = requireString(args.inventory, '--inventory')
  const deriveGlob = requireString(args.deriveGlob, '--derive-glob')
  const outArg = requireString(args.out, '--out')
  const levelsArg = requireString(args.levels, '--levels')
  const width = requireNumber(args.idSeqWidth, '--id-seq-width')
  const columnsArg = requireString(args.proposalColumns, '--proposal-columns')

  const issues: string[] = []
  const parsedInv: unknown = JSON.parse(readFileSync(resolve(cwd, inventoryArg), 'utf8'))
  if (!isRecord(parsedInv)) throw new Error('inventory root is not a JSON object')
  const inv = parsedInv
  const levels = levelsArg.split(',').map(item => item.trim()).filter(item => item.length > 0)
  const columns = columnsArg.split(',').map(item => item.trim()).filter(item => item.length > 0)

  const groups: JsonRecord[] = []
  const deriveFiles = globMatches(deriveGlob, false, cwd).sort()
  if (deriveFiles.length === 0) {
    issues.push(`无推导证据文件: ${deriveGlob}（LLM 按 references/rules/grouping-rules.md 推导后回填）`)
  }
  for (const file of deriveFiles) {
    groups.push(...loadDeriveYaml(resolve(cwd, file)).groups)
  }
  if (groups.length === 0) {
    issues.push('推导证据零分组——先按 grouping-rules.md 完成推导再 merge')
  }

  const seq = new Map<string, number>()
  const seenNames = new Set<string>()
  for (const group of groups) {
    const lvl = pyStr(getDefault(group, 'level', '')).trim()
    if (!levels.includes(lvl)) {
      issues.push(`分组 level 非法: ${pyRepr(lvl)}（允许 ${pyList(levels)}）`)
      continue
    }
    const next = (seq.get(lvl) ?? 0) + 1
    seq.set(lvl, next)
    const rawId = pyStr(getDefault(group, 'group_id', '')).trim()
    const gid = rawId.length > 0 ? rawId : `${lvl}-${String(next).padStart(width, '0')}`
    group.group_id = gid
    const name = pyStr(getDefault(group, 'group_name', '')).trim()
    if (name.length === 0) {
      issues.push(`分组 ${gid} 缺 group_name`)
    } else if (seenNames.has(name)) {
      issues.push(`group_name 重复: ${name}`)
    }
    seenNames.add(name)
    if (pyStr(getDefault(group, 'participating_modules', '')).trim().length === 0) {
      issues.push(`分组 ${gid} 缺参与模块`)
    }
    if (pyStr(getDefault(group, 'covered_interfaces', '')).trim().length === 0) {
      issues.push(`分组 ${gid} 缺被测接口`)
    }
    if (pyStr(getDefault(group, 'reason', '')).trim().length === 0) {
      issues.push(`分组 ${gid} 缺理由`)
    }
  }

  const rows = groups.map(group => '| '
    + columns.map((column) => {
      const field = PROPOSAL_COLUMN_FIELDS[column] ?? column
      return pyStr(getDefault(group, field, '')).trim()
    }).join(' | ')
    + ' |').join('\n')
  const header = '| ' + columns.join(' | ') + ' |'
  const divider = '|' + Array.from({ length: columns.length }, () => '----------').join('|') + '|'
  const table = rows.length > 0 ? [header, divider, rows].join('\n') : [header, divider].join('\n')
  const counts = Object.fromEntries(
    levels.map(lvl => [lvl, groups.filter(group => getDefault(group, 'level', null) === lvl).length]),
  )
  const sourceBranch = pyStr(getDefault(inv, 'source_branch', ''))
  const sandboxCommit = pyStr(getDefault(inv, 'sandbox_commit', ''))
  const doc = '# 集成测试分组提案（it-grouping-proposal）\n\n'
    + '> 推导依据：references/rules/grouping-rules.md（L1/L2/L3 判据）；范围 = sandbox pick_log 实际入仓模块。\n'
    + `> 分组计数：L1 ${String(counts.L1 ?? 0)} / L2 ${String(counts.L2 ?? 0)} / L3 ${String(counts.L3 ?? 0)}`
    + `（共 ${groups.length} 个）。\n`
    + `> source_branch: ${sourceBranch} · sandbox_commit: ${sandboxCommit}\n\n`
    + `${table}\n`
  const outPath = resolve(cwd, outArg)
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, doc, 'utf8')

  const stats: JsonRecord = { group_total: groups.length, by_level: counts, proposal: outArg }
  return { result: stats, issues }
}

/** Require a string option for one subcommand. */
function requireString(value: string | undefined, flag: string): string {
  if (value === undefined) throw new UsageError(flag)
  return value
}

/** Require a numeric option for one subcommand. */
function requireNumber(value: number | undefined, flag: string): number {
  if (value === undefined) throw new UsageError(flag)
  return value
}

/** Print CLI-style usage failure for a missing option. */
function usageFailure(flag: string): ScriptResult {
  return {
    exitCode: 2,
    output: `usage: scan.py {extract,merge} ...\nerror: the following arguments are required: ${flag}`,
  }
}

/**
 * Run the grouping extract or merge operation.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  try {
    let outcome: { result: JsonRecord; issues: string[] }
    const command: string = args.command
    if (command === 'extract') {
      outcome = cmdExtract(args, ctx.cwd)
    } else if (command === 'merge') {
      outcome = cmdMerge(args, ctx.cwd)
    } else {
      return {
        exitCode: 2,
        output: 'usage: scan.py {extract,merge} ...\nerror: argument command: '
          + `invalid choice: ${pyRepr(command)}`,
      }
    }
    const payload: ScanPayload = {
      ok: outcome.issues.length === 0,
      stats: outcome.result,
      issues: outcome.issues,
    }
    return {
      exitCode: payload.ok ? 0 : 1,
      output: JSON.stringify(payload, null, 2),
      data: payload,
    }
  } catch (error) {
    if (error instanceof UsageError) return usageFailure(error.flag)
    return { exitCode: 1, output: errorMessage(error) }
  }
}
