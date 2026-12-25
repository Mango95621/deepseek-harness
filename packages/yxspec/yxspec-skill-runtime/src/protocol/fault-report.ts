/**
 * Aggregate fault records into the bug-report Markdown for a command.
 * @module @deepseek-ai/dsh-yxspec-skill-runtime/src/protocol/fault-report
 */

import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { isRecord } from './shared.ts'
import type { JsonRecord } from './shared.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** Model-facing description of the fault-report generator. */
export const description = 'Aggregate faults.jsonl into bug-report.md grouped by node and '
  + 'category with priority, recent run, and suspected-fixed sections.'

/** Operation parameters mirroring the original `fault-capture.py report` flags. */
export const parameters = {
  faults: {
    type: 'string',
    required: true,
    description: 'Path to faults.jsonl, or a faults/ directory of per-run *.jsonl files.',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Output path for bug-report.md.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Read JSONL records from one file or every `*.jsonl` file directly in a directory. */
function readFaults(path: string): JsonRecord[] {
  let files: string[]
  try {
    files = statSync(path).isDirectory()
      ? readdirSync(path).filter(name => name.endsWith('.jsonl')).sort().map(name => join(path, name))
      : [path]
  } catch (_error) {
    // Unreadable paths are treated as absent, matching the script.
    files = [path]
  }
  const rows: JsonRecord[] = []
  for (const file of files) {
    let text: string
    try {
      text = readFileSync(file, 'utf8')
    } catch (_error) {
      // Missing files contribute no rows.
      continue
    }
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1)
    const label = file.split(/[\\/]/).at(-1) ?? file
    for (const [index, raw] of text.split(/\r?\n/).entries()) {
      const line = raw.trim()
      if (line.length === 0) continue
      try {
        const parsed: unknown = JSON.parse(line)
        if (isRecord(parsed)) rows.push(parsed)
      } catch (_error) {
        // Malformed JSONL lines are skipped with a diagnostic.
        process.stderr.write(`[fault] 跳过坏行 ${label}:${index + 1}\n`)
      }
    }
  }
  return rows
}

/** Priority weight: block=10, warn=2, multiplied by occurrences. */
function weight(records: readonly JsonRecord[]): number {
  return records.reduce((sum, item) => sum + (item.severity === 'block' ? 10 : 2), 0)
}

/** Stringify a fault field for display. */
function text(value: unknown): string {
  return value === undefined || value === null ? '?' : String(value)
}

/** Build the bug-report Markdown. */
function buildReport(faults: JsonRecord[]): string {
  if (faults.length === 0) return '# bug-report\n\n（faults.jsonl 无记录——本轮零失败）\n'
  const runs: string[] = []
  const byRun = new Map<string, JsonRecord[]>()
  for (const fault of faults) {
    const run = text(fault.run === undefined ? 'unknown' : fault.run)
    if (!byRun.has(run)) {
      runs.push(run)
      byRun.set(run, [])
    }
    byRun.get(run)?.push(fault)
  }
  const lastRun = runs.at(-1) ?? 'unknown'

  const groups = new Map<string, { node: string; category: string; items: JsonRecord[] }>()
  for (const fault of faults) {
    const node = text(fault.node ?? '?')
    const category = text(fault.category ?? 'other')
    const key = `${node}\u0000${category}`
    let group = groups.get(key)
    if (group === undefined) {
      group = { node, category, items: [] }
      groups.set(key, group)
    }
    group.items.push(fault)
  }
  const ordered = [...groups.values()].sort((a, b) => weight(b.items) - weight(a.items))

  const lines = ['# bug-report — 运行失败汇总（修复优先级 = 次数 × 严重度）', '']
  lines.push(`- 累计 fault ${faults.length} 条，涉及 ${groups.size} 个（node × category）分组，`
    + `跨 ${runs.length} 个 run；最近 run：\`${lastRun}\``)
  lines.push('', '| 优先级 | node | category | 次数 | block/warn | 最近出现 | run 分布 |', '|---|---|---|---:|---|---|---|')
  for (const group of ordered) {
    const seen = [...new Set(group.items.map(item => text(item.run ?? '?')))].sort().join(', ')
    const blocks = group.items.filter(item => item.severity === 'block').length
    const lastTs = group.items.map(item => String(item.ts ?? '')).reduce((a, b) => (b > a ? b : a), '')
    lines.push(`| ${weight(group.items)} | ${group.node} | ${group.category} | ${group.items.length} `
      + `| ${blocks}/${group.items.length - blocks} | ${lastTs} | ${seen} |`)
  }
  lines.push('', '## 明细（按分组，含复现命令与初判）')
  for (const group of ordered) {
    lines.push('', `### ${group.node} · ${group.category}`)
    for (const item of group.items) {
      lines.push(`- \`${text(item.ts)}｜run ${text(item.run)}｜${text(item.severity)}｜phase=${text(item.phase)}`
        + `｜rc=${text(item.rc)}\``)
      if (item.repro !== undefined && item.repro !== null && String(item.repro).length > 0) {
        lines.push(`  - 复现：\`${String(item.repro)}\``)
      }
      if (item.evidence !== undefined && item.evidence !== null && String(item.evidence).length > 0) {
        const first = String(item.evidence).slice(0, 200).split(/\r?\n/)[0] ?? ''
        lines.push(`  - 证据：${first}`)
      }
      if (item.guess !== undefined && item.guess !== null && String(item.guess).length > 0) {
        lines.push(`  - 初判：${String(item.guess)}`)
      }
    }
  }
  const recent = new Set((byRun.get(lastRun) ?? []).map(item => `${text(item.node ?? '?')}|${text(item.category ?? 'other')}`))
  const healed = ordered.filter(group => !recent.has(`${group.node}|${group.category}`))
  if (healed.length > 0) {
    lines.push('', `## 疑似已修复（最近 run \`${lastRun}\` 未再现）`)
    for (const group of healed) {
      lines.push(`- \`${group.node} · ${group.category}\`：历史 ${group.items.length} 次，最近 run 零出现——确认修复后可归档`)
    }
  }
  lines.push('', '（原始数据：faults.jsonl；时机/耗时上下文见 trace.jsonl；正常指标见 metrics.jsonl）')
  return `${lines.join('\n')}\n`
}

/**
 * Run the fault-report generator.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and the printed line.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const faults = readFaults(resolve(ctx.cwd, args.faults))
  const out = resolve(ctx.cwd, args.out)
  if (faults.length === 0) {
    mkdirSync(dirname(out), { recursive: true })
    writeFileSync(out, '# bug-report\n\n（faults.jsonl 无记录——本轮零失败）\n', 'utf8')
    return { exitCode: 0, output: `bug-report 已生成（零失败）：${out}` }
  }
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, buildReport(faults), 'utf8')
  const groups = new Set(faults.map(f => `${text(f.node ?? '?')}|${text(f.category ?? 'other')}`)).size
  return {
    exitCode: 0,
    output: `bug-report 已生成：${out}（${faults.length} 条 fault，${groups} 分组）`,
  }
}
