/**
 * Build the human-readable command report from trace and metrics JSONL.
 * @module @deepseek-ai/dsh-yxspec-skill-runtime/src/protocol/ledger-report
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { readJsonl } from './shared.ts'
import type { JsonRecord } from './shared.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** Model-facing description of the command report generator. */
export const description = 'Aggregate trace.jsonl and metrics.jsonl into the human-readable '
  + 'run-report.md for the most recent run.'

/** Operation parameters mirroring the original `ledger-report.py` CLI flags. */
export const parameters = {
  trace: {
    type: 'string',
    required: true,
    description: 'Path to trace.jsonl (step progress telemetry).',
  },
  metrics: {
    type: 'string',
    required: true,
    description: 'Path to metrics.jsonl (per-step structured metrics).',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Output path for run-report.md.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Python-style `None`-aware stringification for report cells. */
function pyStr(value: unknown): string {
  return value === undefined || value === null ? 'None' : String(value)
}

/** Format a millisecond duration. */
function fmtMs(ms: unknown): string {
  if (ms === undefined || ms === null) return '-'
  const value = Number(ms)
  return value >= 1000 ? `${(value / 1000).toFixed(1)}s` : `${value}ms`
}

/** Format a metric field with `-` for missing values. */
function metric(m: JsonRecord, key: string): string {
  const value = m[key]
  return value === undefined || value === null ? '-' : String(value)
}

/** Append the optimization-candidate and decision-trail sections. */
function signalSections(lines: string[], items: [string, JsonRecord][]): void {
  const candidates = items.filter(([, m]) => {
    const signal = m.optimization_signal
    return signal !== undefined && signal !== null && signal !== 'none' && signal !== '-'
  })
  if (candidates.length > 0) {
    lines.push('', '**优化候选**（signal ≠ none）：')
    for (const [node, m] of candidates) {
      const why = m.note !== undefined && m.note !== null && m.note !== ''
        ? String(m.note)
        : m.decision_reason !== undefined && m.decision_reason !== null && m.decision_reason !== ''
          ? String(m.decision_reason)
          : ''
      lines.push(`- \`${node}\`：${String(m.optimization_signal)}${why.length > 0 ? `（${why}）` : ''}`)
    }
  }
  const decisions = items.filter(([, m]) => m.decision !== undefined && m.decision !== null && m.decision !== '')
  if (decisions.length > 0) {
    lines.push('', '**决策留痕**：')
    for (const [node, m] of decisions) {
      const reason = m.decision_reason !== undefined && m.decision_reason !== null && m.decision_reason !== ''
        ? ` —— ${String(m.decision_reason)}`
        : ''
      lines.push(`- \`${node}\`：${String(m.decision)}${reason}`)
    }
  }
}

/** Build the metrics-only degraded report. */
function metricsOnly(stage: string, runId: string, byNode: [string, JsonRecord][]): string {
  const lines = [`# run-report — ${stage} / ${runId}`, '']
  lines.push('（本执行模式未产生步进遥测（trace.jsonl 无 step 事件）——按各步指标台账（metrics.jsonl）汇总；开始/耗时列不适用）')
  lines.push('', '| node | in | out | skip | retry | err | signal | 摘要 |', '|---|---:|---:|---:|---:|---:|---|---|')
  for (const [node, m] of byNode) {
    lines.push(`| ${node} | ${metric(m, 'input_count')} | ${metric(m, 'output_count')} `
      + `| ${metric(m, 'skipped')} | ${metric(m, 'retry')} | ${metric(m, 'error')} `
      + `| ${metric(m, 'optimization_signal')} | ${metric(m, 'event_summary')} |`)
  }
  signalSections(lines, byNode)
  lines.push('', '（原始数据：metrics.jsonl；命令级人工决策见 master.md）')
  return `${lines.join('\n')}\n`
}

interface StepEntry {
  seq: unknown
  node: unknown
  skill: unknown
  openTs: unknown
  closeTs: unknown
  durationMs: unknown
}

/**
 * Build the Markdown report for the latest run in the trace.
 * @param trace - parsed trace.jsonl records.
 * @param metrics - parsed metrics.jsonl records.
 * @returns the rendered Markdown report.
 */
export function buildReport(trace: JsonRecord[], metrics: JsonRecord[]): string {
  let startIdx = -1
  for (const [index, row] of trace.entries()) {
    if (row.event === 'run_start') startIdx = index
  }
  const attempt = startIdx >= 0 ? trace.slice(startIdx) : []
  if (attempt.length === 0) {
    if (metrics.length > 0) {
      let runId = 'unknown'
      for (const m of [...metrics].reverse()) {
        if (m.run !== undefined && m.run !== null && m.run !== '') {
          runId = String(m.run)
          break
        }
      }
      const rows = runId !== 'unknown' ? metrics.filter(m => m.run === runId) : metrics
      const byNode = new Map<string, JsonRecord>()
      for (const m of rows) byNode.set(pyStr(m.node ?? '?'), m)
      return metricsOnly('?', runId, [...byNode.entries()])
    }
    return '# run-report\n\n（无 run_start 记录——尚未跑过或 trace.jsonl 缺失）\n'
  }
  const first = attempt[0] ?? {}
  const runId = first.run !== undefined ? String(first.run) : 'unknown'
  const runStage = first.stage !== undefined ? String(first.stage) : '?'

  const steps = new Map<string, StepEntry>()
  for (const r of attempt) {
    const event = r.event
    const node = r.node
    if (event === 'step_open') {
      const key = pyStr(node)
      steps.set(key, {
        seq: r.seq,
        node,
        skill: r.skill ?? '',
        openTs: r.ts,
        closeTs: null,
        durationMs: null,
      })
    } else if (event === 'step_close' && node !== undefined) {
      const key = pyStr(node)
      const entry = steps.get(key)
      if (entry !== undefined) {
        entry.closeTs = r.ts
        entry.durationMs = r.duration_ms
      }
    }
  }
  let runEnd: JsonRecord | undefined
  for (const r of [...attempt].reverse()) {
    if (r.event === 'run_end') {
      runEnd = r
      break
    }
  }

  const metricsByNode = new Map<string, JsonRecord>()
  for (const m of metrics) {
    if (m.run === runId) metricsByNode.set(pyStr(m.node), m)
  }
  if (steps.size === 0) {
    if (metricsByNode.size > 0) return metricsOnly(runStage, runId, [...metricsByNode.entries()])
    return `# run-report — ${runStage} / ${runId}\n\n（run 已启动但无 step 事件与指标记录）\n`
  }

  const lines = [`# run-report — ${runStage} / ${runId}`, '']
  lines.push(`- 开始：${pyStr(first.ts)}　结束：${runEnd !== undefined ? pyStr(runEnd.ts) : '（未收口）'}`
    + `　总耗时：${runEnd !== undefined ? fmtMs(runEnd.total_ms) : '-'}`
    + `　状态：${runEnd !== undefined ? pyStr(runEnd.status ?? 'running?') : '未完成'}`)
  lines.push('', '| seq | node | 开始 | 耗时 | 耗时/输入 | in | out | skip | retry | err | signal | 摘要 |')
  lines.push('|---|---|---|---|---|---:|---:|---:|---:|---:|---|---|')
  const ordered = [...steps.entries()].sort(([, left], [, right]) => {
    const l = typeof left.seq === 'number' ? left.seq : 999
    const r = typeof right.seq === 'number' ? right.seq : 999
    return l - r
  })
  for (const [node, step] of ordered) {
    const m = metricsByNode.get(node) ?? {}
    const duration = typeof step.durationMs === 'number' ? step.durationMs : undefined
    const input = typeof m.input_count === 'number' && m.input_count !== 0 ? m.input_count : undefined
    const per = duration !== undefined && input !== undefined ? `${(duration / input).toFixed(0)}ms` : '-'
    const openTs = typeof step.openTs === 'string' ? step.openTs : ''
    const time = openTs.split('T').at(-1)?.slice(0, 8) ?? ''
    lines.push(`| ${pyStr(step.seq)} | ${node} | ${time} | ${fmtMs(step.durationMs)} | ${per} `
      + `| ${metric(m, 'input_count')} | ${metric(m, 'output_count')} `
      + `| ${metric(m, 'skipped')} | ${metric(m, 'retry')} | ${metric(m, 'error')} `
      + `| ${metric(m, 'optimization_signal')} | ${metric(m, 'event_summary')} |`)
  }
  const closed = [...steps.entries()]
    .filter(([, step]) => typeof step.durationMs === 'number')
    .map(([node, step]) => [node, step.durationMs as number] as const)
  if (closed.length > 0) {
    const slow = closed.reduce((best, entry) => (entry[1] > best[1] ? entry : best))
    lines.push('', `**最慢节点**：${slow[0]}（${fmtMs(slow[1])}）——下一步优化从这里挑。`)
  }
  signalSections(lines, [...metricsByNode.entries()])
  lines.push('', '（原始数据：trace.jsonl / metrics.jsonl；命令级人工决策见 master.md）')
  return `${lines.join('\n')}\n`
}

/**
 * Run the report generator.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and the printed line.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const trace = readJsonl(resolve(ctx.cwd, args.trace))
  const metrics = readJsonl(resolve(ctx.cwd, args.metrics))
  const out = resolve(ctx.cwd, args.out)
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, buildReport(trace, metrics), 'utf8')
  return { exitCode: 0, output: `run-report 已生成：${out}` }
}
