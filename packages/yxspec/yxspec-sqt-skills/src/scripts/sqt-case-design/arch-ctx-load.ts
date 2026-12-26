/**
 * Inventory SQT-TR domains, NFR subtotals, IF baseline, non-testable rows, and
 * SQT-TP/SYS-ARCH/step-capability hits into context-inventory.json.
 * Converted from `arch-ctx-load.py`.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/sqt-case-design/arch-ctx-load
 */

import { existsSync, globSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/* jscpd:ignore-start -- Python-compatible path, glob, and text helpers. */

/** Convert paths to forward slashes. */
function toPosix(path: string): string {
  return path.replaceAll('\\', '/')
}

/** Join a base directory and a glob pattern using Python `os.path.join` semantics. */
function joinPattern(base: string, pattern: string): string {
  return isAbsolute(pattern) ? pattern : join(base, pattern)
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

/** Whether a path exists relative to the workspace root. */
function existsAt(cwd: string, path: string): boolean {
  return existsSync(resolve(cwd, path))
}

/** Split text into lines like Python `str.splitlines()`. */
function splitLines(text: string): string[] {
  if (text.length === 0) return []
  const lines = text.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
}

/** Escape one literal string for use in a regular expression. */
function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Count non-overlapping literal occurrences like Python `text.count`. */
function countLiteral(text: string, needle: string): number {
  if (needle.length === 0) return text.length + 1
  let count = 0
  let index = 0
  for (;;) {
    const found = text.indexOf(needle, index)
    if (found < 0) return count
    count += 1
    index = found + needle.length
  }
}

/** Return all matches of a pattern. */
function allMatches(text: string, pattern: RegExp): string[] {
  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`
  return [...text.matchAll(new RegExp(pattern.source, flags))].map(match => match[0])
}

/** Python truthiness for parsed JSON values. */
function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false
  if (value === 0 || value === '') return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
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

/**
 * Extract the fd segment from a split TR filename.
 * @param filename - path or basename.
 * @param prefix - filename prefix before the fd segment.
 * @returns first non-empty segment after the prefix, or the remaining stem.
 */
function fdOf(filename: string, prefix: string): string {
  const base = basename(filename, extname(filename))
  const rest = base.slice(prefix.length).replace(/^-+/, '')
  const parts = rest.split('-').filter(part => part.length > 0)
  return parts[0] ?? rest
}

/** Coarse count of Markdown table data rows after a section heading. */
function tableRows(text: string, sectionPat: string): number {
  const sectionRe = new RegExp(sectionPat)
  let rows = 0
  let inSection = false
  for (const line of splitLines(text)) {
    const stripped = line.trim()
    if (sectionRe.test(stripped)) {
      inSection = true
      continue
    }
    if (inSection && stripped.startsWith('|')) {
      const cell = stripped.replace(/^\|+|\|+$/g, '')
      const probe = `${cell.replaceAll('|', '').trim()}|`
      if (cell.length > 0 && !/^[\s:\-|]+$/.test(probe)) {
        const body = cell.split('|').map(part => part.trim())
        const joined = body.join('')
        const separatorOnly = /^[-: ]*$/.test(joined)
        if (body.some(part => part.length > 0) && !separatorOnly) rows += 1
      }
    } else if (inSection && stripped.startsWith('#')) {
      inSection = false
    }
  }
  return rows
}

/** Read the `if_blocked` flag from an upstream gate-status JSON file. */
function readIfBlocked(cwd: string, gateStatus: string): boolean {
  if (gateStatus === '' || !existsAt(cwd, gateStatus)) return false
  try {
    const data: unknown = JSON.parse(readAt(cwd, gateStatus))
    if (!isRecord(data)) return false
    const stats = isRecord(data['stats']) ? data['stats'] : {}
    return pyTruthy(stats['if_blocked'])
  } catch (_error) {
    // Unreadable or malformed gate status leaves IF unblocked.
    return false
  }
}

/** Model-facing description of the context inventory scan. */
export const description = 'Inventory SQT-TR/SQT-TP/SYS-ARCH context: FUNC domains, NFR subtotals, '
  + 'IF baseline, non-testable rows, section hits, and step-capability domains into context-inventory.json.'

/** Operation parameters mirroring the original `arch-ctx-load.py` CLI flags. */
export const parameters = {
  trDir: {
    type: 'string',
    required: true,
    description: 'SQT-TR split-file directory.',
  },
  sysDir: {
    type: 'string',
    required: true,
    description: 'SYS-ARCH directory (may be absent).',
  },
  tpDir: {
    type: 'string',
    required: true,
    description: 'SQT-TP artifact directory.',
  },
  trFuncGlob: {
    type: 'string',
    required: true,
    description: 'FUNC split-file glob (sole source of functional domains).',
  },
  trNfrGlob: {
    type: 'string',
    required: true,
    description: 'NFR split-file glob.',
  },
  trIfGlob: {
    type: 'string',
    required: true,
    description: 'IF split-file glob.',
  },
  nfrSubtypes: {
    type: 'string',
    required: true,
    description: 'Comma-separated NFR eight subtypes in section order.',
  },
  sysArchGlob: {
    type: 'string',
    required: true,
    description: 'SYS-ARCH glob (may be absent).',
  },
  tpGlob: {
    type: 'string',
    required: true,
    description: 'SQT-TP main-file glob.',
  },
  stepCap: {
    type: 'string',
    required: true,
    description: 'step_capability.md path (sole legal Gherkin step source).',
  },
  stimMap: {
    type: 'string',
    required: true,
    description: 'stimulus_observation_map.md path.',
  },
  trIdPattern: {
    type: 'string',
    required: true,
    description: 'TR-ID recognition regular expression.',
  },
  cmdIdPattern: {
    type: 'string',
    required: true,
    description: 'cmd_id coarse-count regular expression.',
  },
  sysSections: {
    type: 'string',
    required: true,
    description: 'Comma-separated SYS-ARCH section hit words.',
  },
  tpSections: {
    type: 'string',
    required: true,
    description: 'Comma-separated SQT-TP section numbers.',
  },
  gateStatus: {
    type: 'string',
    description: 'Upstream Gate 6 status JSON supplying `if_blocked` (default empty).',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Inventory summary JSON output path.',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the mechanical context inventory.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured result.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const cwd = ctx.cwd
  const issues: string[] = []
  const stats: Record<string, unknown> = {}
  const trRe = new RegExp(args.trIdPattern)
  const nfrSubtypes = args.nfrSubtypes.split(',').map(item => item.trim()).filter(item => item.length > 0)
  const sysSections = args.sysSections.split(',').map(item => item.trim()).filter(item => item.length > 0)
  const tpSections = args.tpSections.split(',').map(item => item.trim()).filter(item => item.length > 0)

  const funcDomains: Record<string, unknown>[] = []
  for (const path of listGlob(cwd, joinPattern(args.trDir, args.trFuncGlob))) {
    const text = readAt(cwd, path)
    const ids = [...new Set(allMatches(text, trRe))].sort()
    const heading = /^#{1,3}\s+(?!.*测试需求条目)(.+)$/m.exec(text)
    const fd = fdOf(path, 'sqt-tr-func')
    const name = heading !== null ? (heading[1] ?? '').trim() : fd
    funcDomains.push({
      fd_code: fd,
      name: name.slice(0, 40),
      tr_anchor: '§4 测试需求条目表',
      tr_id_range: ids.length > 0 ? `${ids[0] ?? ''}~${ids[ids.length - 1] ?? ''}` : '',
      tr_count: ids.length,
      file: toPosix(path),
    })
  }
  stats['func_domains'] = funcDomains
  stats['func_domain_count'] = funcDomains.length
  if (funcDomains.length === 0) {
    issues.push('FUNC 功能域清单为空（tr_func_glob 无命中）——功能域清单唯一来源铁律：无 func_domains 不派 FUNC worker')
  }

  const nfrSubtotal: Record<string, number> = {}
  for (const subtype of nfrSubtypes) nfrSubtotal[subtype] = 0
  const nfrFiles = listGlob(cwd, joinPattern(args.trDir, args.trNfrGlob))
  for (const path of nfrFiles) {
    const ids = new Set(allMatches(readAt(cwd, path), trRe))
    let prefixed = false
    for (const subtype of nfrSubtypes) {
      let count = 0
      const prefix = `TR-NFR-${subtype}-`
      for (const id of ids) {
        if (id.startsWith(prefix)) count += 1
      }
      nfrSubtotal[subtype] = (nfrSubtotal[subtype] ?? 0) + count
      prefixed = prefixed || count > 0
    }
    if (!prefixed) {
      const base = basename(path).toLowerCase()
      for (const subtype of nfrSubtypes) {
        if (base.includes(subtype.toLowerCase())) {
          nfrSubtotal[subtype] = (nfrSubtotal[subtype] ?? 0) + ids.size
          break
        }
      }
    }
  }
  stats['nfr_subtotal'] = nfrSubtotal
  stats['nfr_files'] = nfrFiles.map(toPosix)

  const ifFiles = listGlob(cwd, joinPattern(args.trDir, args.trIfGlob))
  const ifIds = new Set<string>()
  for (const path of ifFiles) {
    for (const id of allMatches(readAt(cwd, path), trRe)) ifIds.add(id)
  }
  stats['if_tr_count'] = ifIds.size
  stats['if_files'] = ifFiles.map(toPosix)
  stats['cmd_id_baseline_note'] = '覆盖基线 = references cmd_id 全集（§0.26 计数口径：只计已定义指令行，'
    + '预留/管理帧/非 cmd_id 下行通道不计）；精计在 brief §4 落表时完成'

  const ifBlocked = readIfBlocked(cwd, args.gateStatus ?? '')
  stats['if_blocked'] = ifBlocked

  const nfrTotal = Object.values(nfrSubtotal).reduce((sum, value) => sum + value, 0)
  const trTotal = funcDomains.reduce((sum, item) => sum + (typeof item['tr_count'] === 'number' ? item['tr_count'] : 0), 0)
    + nfrTotal + ifIds.size
  stats['tr_total'] = trTotal
  const nonTestable: Record<string, unknown>[] = []
  for (const path of listGlob(cwd, joinPattern(args.trDir, 'sqt-tr-*.md'))) {
    for (const line of splitLines(readAt(cwd, path))) {
      if (line.toLowerCase().includes('non-testable') && line.includes('|')) {
        const cells = line.trim().replace(/^\|+|\|+$/g, '').split('|').map(cell => cell.trim())
        nonTestable.push({ file: toPosix(path), row: cells.slice(0, 3) })
      }
    }
  }
  stats['non_testable'] = nonTestable.slice(0, 50)
  stats['non_testable_count'] = nonTestable.length

  const tpHits = listGlob(cwd, args.tpGlob)
  stats['tp_file'] = tpHits.length > 0 ? toPosix(tpHits[tpHits.length - 1] ?? '') : ''
  const tpSectionsHit: Record<string, number> = {}
  if (tpHits.length > 0) {
    const tpText = readAt(cwd, tpHits[tpHits.length - 1] ?? '')
    for (const section of tpSections) {
      const re = new RegExp(`^#{1,4}\\s*${escapeRegex(section)}(?![.\\d])`, 'gm')
      tpSectionsHit[section] = [...tpText.matchAll(re)].length
    }
  }
  stats['tp_sections_hit'] = tpSectionsHit

  let sysHits: string[]
  if (!isAbsolute(args.sysArchGlob) && !args.sysArchGlob.includes('/') && !args.sysArchGlob.includes('*')) {
    sysHits = listGlob(cwd, joinPattern(args.sysDir, basename(args.sysArchGlob)))
  } else {
    sysHits = listGlob(cwd, args.sysArchGlob)
  }
  const sysSectionsHit: Record<string, number> = {}
  for (const name of sysSections) {
    let count = 0
    for (const path of sysHits) count += countLiteral(readAt(cwd, path), name)
    sysSectionsHit[name] = count
  }
  stats['sys_sections_hit'] = sysSectionsHit

  let stepDomains: string[] = []
  if (existsAt(cwd, args.stepCap)) {
    const text = readAt(cwd, args.stepCap)
    const re = /^#{2,4}\s*([0-9A-Za-z][^\n#]{0,60})/gm
    const found = new Set<string>()
    for (const match of text.matchAll(re)) found.add(match[1] ?? '')
    stepDomains = [...found].sort().slice(0, 40)
  }
  stats['step_domains'] = stepDomains
  stats['step_cap_present'] = existsAt(cwd, args.stepCap)
  const stimRows = existsAt(cwd, args.stimMap) ? tableRows(readAt(cwd, args.stimMap), '^#{1,4}\\s') : 0
  stats['stim_map_present'] = existsAt(cwd, args.stimMap)
  stats['stim_rows'] = stimRows
  if (!existsAt(cwd, args.stepCap)) {
    issues.push(`Gherkin step 唯一合法来源缺失: ${args.stepCap}（G1 契约——无 step_capability 不生成用例）`)
  }

  const rc = issues.length > 0 ? 1 : 0
  const result = {
    ok: rc === 0,
    rc,
    stats,
    issues,
    mode: 'inventory',
    checked_at: nowStr(),
  }
  const outPath = resolve(cwd, args.out)
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, JSON.stringify(result, null, 2), 'utf8')
  return { exitCode: rc, output: JSON.stringify(result, null, 2), data: result }
}
