/**
 * Post-generation structural audit for SQT-TP: required sections, placeholder
 * leaks, FD mapping table rows, authoritative assets, and IF-blocked registration.
 * Converted from `audit.py`.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/sqt-strategy/structure-check
 */

import { globSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/* jscpd:ignore-start -- Python-compatible path, glob, text, and formatting helpers. */

/** Convert paths to forward slashes. */
function toPosix(path: string): string {
  return path.replaceAll('\\', '/')
}

/** Join paths with Python `os.path.join` semantics and POSIX separators. */
function joinPath(...parts: string[]): string {
  const last = parts[parts.length - 1] ?? ''
  if (isAbsolute(last)) return toPosix(last)
  return toPosix(join(...parts))
}

/** List one glob pattern sorted and POSIX-normalized. */
function listGlob(cwd: string, pattern: string): string[] {
  return globSync(toPosix(pattern), { cwd }).map(toPosix).sort()
}

/** Read text with universal newline normalization. */
function readText(path: string): string {
  return readFileSync(path, 'utf8').replace(/\r\n?/g, '\n')
}

/** Read a path resolved against the workspace root. */
function readAt(cwd: string, path: string): string {
  return readText(resolve(cwd, path))
}

/** Whether a path is a file relative to the workspace root. */
function isFileAt(cwd: string, path: string): boolean {
  try {
    return statSync(resolve(cwd, path)).isFile()
  } catch (_error) {
    // Missing or unreadable paths are not files.
    return false
  }
}

/** File size in bytes, or zero when unreadable. */
function fileSizeAt(cwd: string, path: string): number {
  try {
    return statSync(resolve(cwd, path)).size
  } catch (_error) {
    // Unreadable files count as empty.
    return 0
  }
}

/** Split text into lines like Python `str.splitlines()`. */
function splitLines(text: string): string[] {
  if (text.length === 0) return []
  const lines = text.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
}

/** Split text with a maximum number of splits, keeping the remainder intact. */
function splitMax(text: string, separator: string, maxSplits: number): string[] {
  const parts: string[] = []
  let start = 0
  for (let index = 0; index < maxSplits; index += 1) {
    const found = text.indexOf(separator, start)
    if (found < 0) break
    parts.push(text.slice(start, found))
    start = found + separator.length
  }
  parts.push(text.slice(start))
  return parts
}

/** Escape one literal string for use in a regular expression. */
function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Python truthiness for parsed JSON values. */
function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false
  if (value === 0 || value === '') return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/** Format a value the way Python `str()` does for common JSON values. */
function pyStr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (value === true) return 'True'
  if (value === false) return 'False'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (typeof value === 'object') return JSON.stringify(value)
  if (typeof value === 'symbol') return value.toString()
  return 'None'
}

/** Whether a value is a plain JSON object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Format the current local time as `YYYY-MM-DD HH:mm:ss`. */
function nowStr(): string {
  const now = new Date()
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} `
    + `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`
}

/* jscpd:ignore-end */

/** Read `spec_id` from JSON or simple flat-YAML config. */
function readSpecId(cwd: string, specConfig: string): string {
  let text: string
  try {
    text = readFileSync(resolve(cwd, specConfig), 'utf8')
  } catch (_error) {
    // Missing or unreadable config yields no spec_id.
    return ''
  }
  try {
    const data: unknown = JSON.parse(text)
    if (isRecord(data)) {
      const sid = data['spec_id']
      return pyTruthy(sid) ? pyStr(sid) : ''
    }
  } catch (_error) {
    // Non-JSON configs fall through to the YAML scalar line parser.
    void _error
  }
  for (const line of splitLines(text)) {
    const match = /^\s*spec_id\s*:\s*(.*)$/.exec(line)
    if (!match) continue
    let value = (match[1] ?? '').trim()
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value[value.length - 1] === value[0]) {
      value = value.slice(1, -1)
    } else {
      value = value.replace(/\s+#.*$/, '').trim()
    }
    if (value.length === 0 || value === 'null' || value === '~') return ''
    return value
  }
  return ''
}

/** Pick the SQT-TP main file by exact spec_id name or glob fallback. */
function pickMain(
  cwd: string,
  sqtTpDir: string,
  tpGlob: string,
  specId: string,
): [string | null, string[]] {
  const exact = joinPath(sqtTpDir, `sqt-tp-${specId}.md`)
  if (isFileAt(cwd, exact)) return [exact, []]
  const hits = listGlob(cwd, tpGlob)
  if (hits.length === 0) return [null, [`SQT-TP 主文件缺失（glob ${tpGlob} 无命中）`]]
  if (hits.length > 1) {
    const last = hits[hits.length - 1] ?? ''
    return [last, [`多份 SQT-TP 主文件命中，取字典序末位 ${last}；请清理历史主文件`]]
  }
  return [hits[0] ?? null, []]
}

/** Model-facing description of the SQT-TP structure audit. */
export const description = 'Audit SQT-TP structure: required sections, placeholder leaks, FD mapping '
  + 'rows, authoritative assets, and IF-blocked §7 registration.'

/** Operation parameters mirroring the original `audit.py` CLI flags. */
export const parameters = {
  sqtTpDir: {
    type: 'string',
    required: true,
    description: 'SQT-TP artifact directory (main file and authoritative assets).',
  },
  tpGlob: {
    type: 'string',
    required: true,
    description: 'Main file glob fallback.',
  },
  specConfig: {
    type: 'string',
    required: true,
    description: 'project/config/yxspec.json (spec_id source).',
  },
  template: {
    type: 'string',
    required: true,
    description: 'SQT-TP template path (accepted for CLI parity).',
  },
  requiredSections: {
    type: 'string',
    required: true,
    description: 'Comma-separated required chapter numbers.',
  },
  fdAnchorSection: {
    type: 'string',
    required: true,
    description: 'Section holding the FD mapping table (for example 11.3).',
  },
  fdEarlySection: {
    type: 'string',
    required: true,
    description: 'Early scope section number (for example 3).',
  },
  assets: {
    type: 'string',
    required: true,
    description: 'Comma-separated authoritative asset filenames.',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Audit trace JSON output path.',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is already JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the SQT-TP structural audit.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured result.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const cwd = ctx.cwd
  const issues: string[] = []
  const warnings: string[] = []
  const stats: Record<string, unknown> = {}
  const requiredSections = args.requiredSections.split(',').map(item => item.trim()).filter(item => item.length > 0)
  const assets = args.assets.split(',').map(item => item.trim()).filter(item => item.length > 0)

  const specId = readSpecId(cwd, args.specConfig)
  if (specId === '') {
    issues.push('spec_id 不可得（无法 exact 命中主文件）')
  }
  const picked = specId !== '' ? pickMain(cwd, args.sqtTpDir, args.tpGlob, specId) : [null, []] as [string | null, string[]]
  const mainPath = picked[0]
  issues.push(...picked[1])

  let result: Record<string, unknown>
  if (mainPath === null) {
    result = {
      ok: false,
      rc: 1,
      stats,
      issues: issues.length > 0 ? issues : ['SQT-TP 主文件缺失'],
      warnings,
      checked_at: nowStr(),
    }
  } else {
    stats['tp_file'] = mainPath
    const text = readAt(cwd, mainPath)

    const present = new Set<string>()
    for (const match of text.matchAll(/^##\s+(\d+)\./gm)) present.add(match[1] ?? '')
    const missing = requiredSections.filter(section => !present.has(section))
    stats['sections_present'] = [...present].sort((left, right) => Number.parseInt(left, 10) - Number.parseInt(right, 10))
    stats['sections_missing'] = missing
    if (missing.length > 0) {
      issues.push(`章节缺失: ${missing.map(section => `§${section}`).join(', ')}（对照模板冻结结构补齐）`)
    }

    const body = text.startsWith('---') ? (splitMax(text, '---', 2).at(-1) ?? '') : text
    const aiFill = [...body.matchAll(/AI_FILL/g)].length
    const brace = [...body.matchAll(/\{\{[^}]*\}\}/g)].length
    stats['ai_fill_leaks'] = aiFill
    stats['brace_leaks'] = brace
    if (aiFill > 0) issues.push(`AI_FILL 提示残留 ${aiFill} 处（生成时须逐处回填）`)
    if (brace > 0) issues.push(`模板占位泄露 ${brace} 处（双花括号占位不应出现在产物正文）`)

    const anchorRe = new RegExp(
      `^#{3,4}\\s+${escapeRegex(args.fdAnchorSection)}\\b[\\s\\S]*?(?=^#{3,4}\\s+\\d|(?![\\s\\S]))`,
      'm',
    )
    const anchorMatch = anchorRe.exec(text)
    let anchorRows = 0
    if (anchorMatch) {
      anchorRows = splitLines(anchorMatch[0]).filter((line) => {
        const stripped = line.trim()
        return stripped.startsWith('|')
          && !/^\|[\s:\-|]+\|$/.test(stripped)
          && !stripped.startsWith('| 功能域')
      }).length
    }
    stats['fd_rows_early_section'] = args.fdEarlySection
    stats['fd_rows_anchor'] = anchorRows
    if (anchorRows === 0) {
      warnings.push(`§${args.fdAnchorSection} 功能域映射表无数据行（禁止硬编码，但行数须与 PRD 实际分组一致——回查生成）`)
    }
    stats['fd_tokens_early'] = []

    const assetsPresent: Record<string, boolean> = {}
    for (const name of assets) {
      const path = joinPath(args.sqtTpDir, name)
      const ok = isFileAt(cwd, path) && fileSizeAt(cwd, path) > 0
      assetsPresent[name] = ok
      if (!ok) issues.push(`跨阶段权威资产骨架缺失/空文件: ${toPosix(path)}`)
    }
    stats['assets_present'] = assetsPresent

    const gateStatus = args.out.replaceAll('tp-structure-audit.json', 'gate-status.json')
    if (isFileAt(cwd, gateStatus)) {
      try {
        const data: unknown = JSON.parse(readAt(cwd, gateStatus))
        if (isRecord(data) && isRecord(data['stats']) && pyTruthy(data['stats']['if_blocked'])) {
          stats['if_blocked'] = true
          const sec7 = /^##\s+7\b[\s\S]*?(?=^##\s+\d|(?![\s\S]))/m.exec(text)
          if (!(sec7 && sec7[0].includes('WARNING'))) {
            issues.push('上游 IF 类 blocked，但产物 §7 无协议输入源缺失登记（WARNING 字样）——补 §7.4.1 阻塞登记')
          } else {
            stats['if_blocked_registered'] = true
          }
        }
      } catch (_error) {
        warnings.push('上游 gate-status.json 不可读，IF 阻塞对账跳过')
      }
    }

    const rc = issues.length > 0 ? 1 : 0
    result = {
      ok: rc === 0,
      rc,
      stats,
      issues,
      warnings,
      checked_at: nowStr(),
    }
  }

  const outPath = resolve(cwd, args.out)
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, JSON.stringify(result, null, 2), 'utf8')
  const ok = result['ok'] === true
  return { exitCode: ok ? 0 : 1, output: JSON.stringify(result, null, 2), data: result }
}
