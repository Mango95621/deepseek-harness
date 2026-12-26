/**
 * uiue-link step 4: machine-check attachment results, resolve duplicates and
 * owner domains, and render the attachment matrix JSON/Markdown.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/analysis/uiue-link-merge
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import * as uiueLink from './uiue-link.ts'
import { loadIndex } from './signal-index.ts'
import type { SignalIndex } from './signal-index.ts'
import {
  asArray,
  asRecord,
  errorMessage,
  isRecord,
  loadYamlSubset,
  pyJsonCompact,
  pyRepr,
  pyStrValue,
  pyTruthy,
  sliceChars,
} from './partial-io.ts'
import type { JsonRecord } from './partial-io.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

const DISPOSITIONS = ['link', 'duplicate', 'prd_gap', 'visual_only'] as const
const SEGMENTS = ['trigger', 'local', 'peer_effect', 'feedback'] as const

/** Model-facing description of the link-merge checker. */
export const description = 'Check UIUE attachment results (M1-M5), resolve duplicate chains '
  + 'and owner domains, render the attachment matrix JSON/Markdown, and resolve single tokens.'

/** Operation parameters mirroring the original `uiue-link-merge.py` CLI flags. */
export const parameters = {
  resolve: {
    type: 'string',
    description: 'Single-token preflight mode.',
  },
  facts: {
    type: 'string',
    description: 'uiue_facts.json path.',
  },
  tasks: {
    type: 'string',
    description: 'uiue-link/tasks.json path.',
  },
  prdIndex: {
    type: 'string',
    description: 'Track prd_index.json path.',
  },
  outJson: {
    type: 'string',
    description: 'Attachment matrix JSON output path.',
  },
  outMd: {
    type: 'string',
    description: 'Attachment matrix Markdown output path.',
  },
  title: {
    type: 'string',
    default: '',
    description: 'Matrix title suffix (e.g. spec_id + track).',
  },
  config: {
    type: 'string',
    description: 'Track swe-swr-config.yaml (owner_domain via prd_ids).',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

function cell(value: unknown, limit = 160): string {
  const text = pyStrValue(pyTruthy(value) ? value : '')
    .replaceAll('|', '／')
    .replaceAll('\n', ' ')
  return Array.from(text).length <= limit
    ? text
    : `${sliceChars(text, limit)}…`
}

function chainTxt(chain: JsonRecord): string {
  const channels = asArray(chain.channel).map(item => `\`${pyStrValue(item)}\``).join('、')
  return `①${cell(chain.trigger, 80)} ②${cell(chain.local, 100)} `
    + `③${channels} `
    + `④${cell(chain.peer_effect, 80)} ⑤${cell(chain.feedback, 100)}`
    + (pyTruthy(chain.exception) ? ` ⚠${cell(chain.exception, 80)}` : '')
}

function checkTokens(
  tokens: unknown,
  sigIdx: SignalIndex,
  where: string,
  issues: string[],
  tbd: string[],
): void {
  for (const raw of asArray(tokens)) {
    const token = pyStrValue(raw).trim()
    if (!token) continue
    if (token.toUpperCase().startsWith('TBD')) {
      tbd.push(`${where}: ${token}`)
      continue
    }
    const [ok, why] = uiueLink.resolveChannel(token, sigIdx)
    if (!ok) issues.push(`${where}: token \`${token}\` 不可解析 — ${why}`)
  }
}

function counter(values: readonly string[]): Record<string, number> {
  const out: Record<string, number> = {}
  for (const value of values) out[value] = (out[value] ?? 0) + 1
  return out
}

function renderMd(
  pathAbs: string,
  title: string,
  rows: Map<string, JsonRecord>,
  stats: JsonRecord,
  unlinkedPrd: JsonRecord[],
  prdById: Map<unknown, JsonRecord>,
  taskIssues: Map<string, string[]>,
): void {
  const byDom = new Map<unknown, Array<[string, JsonRecord]>>()
  for (const [uid, row] of rows) {
    if (row.disposition === 'link' || row.disposition === 'prd_gap') {
      const key = row.owner_domain
      const list = byDom.get(key) ?? []
      byDom.set(key, list)
      list.push([uid, row])
    }
  }
  const redispatch = asArray(stats.redispatch)
  const lines: string[] = [
    `# UIUE 需求挂接矩阵${title ? ` — ${title}` : ''}`,
    '',
    '> **人工过目用**。每行 = 一个交互单元（UXU：跨屏同一交互已合并），挂到 PRD 真实需求，并给出实际通道链路'
      + '（①触发 ②本侧处理 ③通道 token ④对端效果 ⑤界面反馈 ⚠异常）。SWR Worker 按本矩阵逐条承接，verify V43~V45 机检闭环。',
    '> 过目重点：① PRD 挂得对不对 ② 通道/字段/取值是不是真的 ③ PRD 缺口与 TBD 是否需要上游澄清 ④ 纯视觉判定是否误杀。',
    '',
    '## 总览',
    '',
    `- 交互单元 ${pyStrValue(stats.units)}，已合并 ${pyStrValue(stats.merged)}；处置分布 ${pyRepr(stats.by_disposition)}`,
    `- 归属域分布（link + prd_gap）：${pyRepr(stats.by_owner_domain)}`,
    `- TBD 链段 ${pyStrValue(stats.tbd)}；PRD 条目未被任何 UXU 挂接 ${unlinkedPrd.length} 条（见文末，供判断是否有界面遗漏）`,
    `- 待重派任务：${redispatch.length > 0 ? pyRepr(redispatch) : '无'}`,
    '',
  ]
  if (taskIssues.size > 0) {
    lines.push('## 机检未通过（须重派后重跑 merge）', '')
    for (const [task, issues] of taskIssues) {
      lines.push(
        `- **${task}**：`
        + issues.slice(0, 6).map(issue => cell(issue, 200)).join('；')
        + (issues.length > 6 ? ` …共 ${issues.length} 项` : ''),
      )
    }
    lines.push('')
  }
  for (const [domain, items] of byDom) {
    lines.push(
      `## ${pyStrValue(domain)}（${items.length}）`,
      '',
      '| UXU | 类型 | 交互 | 屏 | PRD | 交互链 | 处置/备注 |',
      '| --- | --- | --- | --- | --- | --- | --- |',
    )
    for (const [uid, row] of items) {
      const prdTxt = asArray(row.prd).map((prdId) => {
        const entry = prdById.get(prdId)
        const titleText = entry === undefined ? '' : pyStrValue(pyTruthy(entry.title) ? entry.title : '')
        return `${pyStrValue(prdId)} ${cell(titleText, 30)}`
      }).join('<br>') || '—'
      const chains = asArray(row.chains).map(item => chainTxt(asRecord(item))).join('<br>') || '—'
      const frames = asArray(row.frames).map(pyStrValue)
      const firstFrame = frames[0] ?? ''
      const slash = firstFrame.indexOf('/')
      const frameText = slash >= 0 ? firstFrame.slice(slash + 1) : firstFrame
      const fr = `${frameText}${frames.length > 1 ? ` 等${frames.length}帧` : ''}`
      const aliases = asArray(row.aliases).map(pyStrValue)
      const alias = aliases.length > 0 ? `（并入 ${aliases.join('、')}）` : ''
      const tbd = asArray(row.tbd)
      const pending = asArray(row.pending)
      const memo = pyStrValue(row.disposition) + alias
        + (tbd.length > 0 ? `；TBD：${cell(tbd.map(pyStrValue).join('；'), 120)}` : '')
        + (pyTruthy(row.note) ? `；${cell(row.note, 120)}` : '')
        + (pending.length > 0 ? '；〔待确认〕' : '')
      const kindLabel = uiueLink.KINDS[pyStrValue(row.kind)]?.label ?? ''
      lines.push(
        `| ${uid} | ${kindLabel} | ${cell(row.title, 90)} | ${fr} | `
        + `${prdTxt} | ${chains} | ${memo} |`,
      )
    }
    lines.push('')
  }
  const gaps = [...rows.entries()].filter(([, row]) => row.disposition === 'prd_gap')
  lines.push(
    '## PRD 缺口（界面有、PRD 无 → 上游反馈候选）',
    '',
    '| UXU | 交互 | 说明 |',
    '| --- | --- | --- |',
  )
  lines.push(...(gaps.length > 0
    ? gaps.map(([uid, row]) => `| ${uid} | ${cell(row.title, 100)} | ${cell(row.note, 160)} |`)
    : ['| — | 无 | — |']))
  const tb = [...rows.entries()].filter(([, row]) => asArray(row.tbd).length > 0)
  lines.push('', '## TBD 清单（协议/取值/UE 待确认缺口）', '', '| UXU | TBD |', '| --- | --- |')
  lines.push(...(tb.length > 0
    ? tb.map(([uid, row]) => `| ${uid} | ${cell(asArray(row.tbd).map(pyStrValue).join('；'), 240)} |`)
    : ['| — | 无 |']))
  const vo = [...rows.entries()].filter(([, row]) => row.disposition === 'visual_only')
  lines.push('', '## 纯视觉判定（请抽查是否误杀）', '', '| UXU | 交互 | 理由 |', '| --- | --- | --- |')
  lines.push(...(vo.length > 0
    ? vo.map(([uid, row]) => `| ${uid} | ${cell(row.title, 100)} | ${cell(row.note, 120)} |`)
    : ['| — | 无 | — |']))
  const dup = [...rows.entries()].filter(([, row]) => row.disposition === 'duplicate')
  lines.push('', `## 重复合并（${dup.length}）`, '', '| UXU | 并入 | 理由 |', '| --- | --- | --- |')
  lines.push(...(dup.length > 0
    ? dup.map(([uid, row]) => {
      const canonical = pyTruthy(row.canonical) ? row.canonical : row.duplicate_of
      return `| ${uid} | ${pyStrValue(canonical)} | ${cell(row.note, 120)} |`
    })
    : ['| — | — | — |']))
  lines.push(
    '',
    '## PRD 条目未被任何 UXU 挂接（非错误：纯协议/后台需求正常；界面类需求出现在此处请复核是否漏挂）',
    '',
    '| REQ-ID | 域 | 名称 |',
    '| --- | --- | --- |',
  )
  lines.push(...(unlinkedPrd.length > 0
    ? unlinkedPrd.map(entry =>
      `| ${pyStrValue(entry.prd_id)} | ${pyStrValue(entry.domain_name ?? '')} | ${cell(pyTruthy(entry.title) ? entry.title : '', 60)} |`)
    : ['| — | — | — |']))
  mkdirSync(resolve(pathAbs, '..'), { recursive: true })
  writeFileSync(pathAbs, `${lines.join('\n')}\n`, 'utf8')
}

/**
 * Run the attachment-result checker and matrix renderer.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON summary (or token resolution), and payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const cwd = ctx.cwd
  const sigIdx = loadIndex(null, cwd)
  if (pyTruthy(args.resolve)) {
    const token = pyStrValue(args.resolve)
    const [ok, why] = uiueLink.resolveChannel(token, sigIdx)
    const payload = { token, ok, why }
    return {
      exitCode: ok ? 0 : 1,
      output: pyJsonCompact(payload),
      data: payload,
    }
  }
  if (!args.facts || !args.tasks || !args.prdIndex || !args.outJson || !args.outMd) {
    const message = '非 --resolve 模式需 --facts --tasks --prd-index --out-json --out-md'
    return { exitCode: 2, output: message, data: { ok: false, error: message } }
  }
  let facts: JsonRecord
  let tasks: JsonRecord[]
  let prd: JsonRecord
  try {
    const factsParsed: unknown = JSON.parse(readFileSync(resolve(cwd, args.facts), 'utf8'))
    const tasksParsed: unknown = JSON.parse(readFileSync(resolve(cwd, args.tasks), 'utf8'))
    const prdParsed: unknown = JSON.parse(readFileSync(resolve(cwd, args.prdIndex), 'utf8'))
    if (!isRecord(factsParsed) || !isRecord(tasksParsed) || !isRecord(prdParsed)) {
      throw new Error('input root is not an object')
    }
    if (!Array.isArray(tasksParsed.tasks)) throw new Error('\'tasks\'')
    facts = factsParsed
    tasks = tasksParsed.tasks.filter((item): item is JsonRecord => isRecord(item))
    prd = prdParsed
  } catch (error) {
    const payload = { ok: false, error: errorMessage(error) }
    return { exitCode: 2, output: pyJsonCompact(payload), data: payload }
  }
  try {
    const prdById = new Map<unknown, JsonRecord>()
    for (const raw of asArray(prd.entries)) {
      if (!isRecord(raw)) continue
      prdById.set(raw.prd_id, raw)
    }
    const unitById = new Map<unknown, JsonRecord>()
    for (const raw of asArray(facts.units)) {
      if (!isRecord(raw)) continue
      unitById.set(raw.id, raw)
    }
    const rows = new Map<string, JsonRecord>()
    const redispatch: string[] = []
    const taskIssues = new Map<string, string[]>()
    const tbdAll: string[] = []

    for (const task of tasks) {
      const issues: string[] = []
      const outputDisplay = pyStrValue(task.output)
      const outputAbs = resolve(cwd, outputDisplay)
      if (!existsSync(outputAbs)) {
        redispatch.push(pyStrValue(task.task))
        taskIssues.set(pyStrValue(task.task), ['输出文件不存在（未派发或 worker 未写盘）'])
        continue
      }
      let got: JsonRecord
      try {
        const parsed: unknown = JSON.parse(readFileSync(outputAbs, 'utf8'))
        if (!isRecord(parsed)) throw new Error('output JSON root is not an object')
        got = parsed
      } catch (error) {
        redispatch.push(pyStrValue(task.task))
        taskIssues.set(pyStrValue(task.task), [`输出不是合法 JSON: ${errorMessage(error)}`])
        continue
      }
      const taskUnitIds = asArray(task.units).map(pyStrValue)
      const seen = new Map<string, number>()
      for (const raw of asArray(got.units)) {
        if (!isRecord(raw)) continue
        const unitKey = pyStrValue(raw.unit)
        seen.set(unitKey, (seen.get(unitKey) ?? 0) + 1)
      }
      for (const uid of taskUnitIds) {
        const count = seen.get(uid) ?? 0
        if (count !== 1) issues.push(`${uid}: 出现 ${count} 次（须恰好 1 次）`)
      }
      for (const extra of seen.keys()) {
        if (!taskUnitIds.includes(extra)) issues.push(`${extra}: 不属于本任务`)
      }
      for (const raw of asArray(got.units)) {
        if (!isRecord(raw)) continue
        const uid = pyStrValue(raw.unit)
        if (!taskUnitIds.includes(uid)) {
          continue
        }
        const disposition = raw.disposition
        const where = uid
        if (typeof disposition !== 'string'
          || !(DISPOSITIONS as readonly string[]).includes(disposition)) {
          issues.push(`${where}: disposition \`${pyStrValue(disposition)}\` 非法`)
          continue
        }
        const tbd = asArray(raw.tbd).map(item => `${uid}: ${pyStrValue(item)}`)
        if (disposition === 'link' || disposition === 'prd_gap') {
          for (const prdId of asArray(raw.prd)) {
            if (!prdById.has(prdId)) {
              issues.push(`${where}: PRD \`${pyStrValue(prdId)}\` 不在本轨 prd_index`)
            }
          }
        }
        if (disposition === 'link') {
          if (!pyTruthy(raw.prd)) issues.push(`${where}: link 须挂 ≥1 条 PRD`)
          if (!pyTruthy(raw.chains)) issues.push(`${where}: link 须写 ≥1 条交互链`)
        }
        const chains = asArray(raw.chains)
        for (let ci = 0; ci < chains.length; ci += 1) {
          const chain = asRecord(chains[ci])
          for (const segment of SEGMENTS) {
            const value = pyTruthy(chain[segment]) ? pyStrValue(chain[segment]) : ''
            if (value.trim() === '') issues.push(`${where} 链${ci + 1}: \`${segment}\` 为空`)
          }
          if (disposition === 'link' && !pyTruthy(chain.channel)) {
            issues.push(
              `${where} 链${ci + 1}: channel 至少 1 个 token（无协议写 LOCAL/NAV/UI/TIMER 或 TBD:）`,
            )
          }
          checkTokens(chain.channel, sigIdx, `${where} 链${ci + 1} channel`, issues, tbd)
          checkTokens(chain.feedback_tokens, sigIdx, `${where} 链${ci + 1} feedback`, issues, tbd)
        }
        if (disposition === 'duplicate') {
          const target = raw.duplicate_of ?? null
          if (!unitById.has(target) || target === uid) {
            issues.push(`${where}: duplicate_of \`${pyStrValue(target)}\` 无效`)
          }
        }
        if (disposition === 'prd_gap' || disposition === 'visual_only' || disposition === 'duplicate') {
          const note = pyTruthy(raw.note) ? pyStrValue(raw.note) : ''
          if (note.trim() === '') issues.push(`${where}: ${disposition} 须写 note`)
        }
        tbdAll.push(...tbd)
        const unit = unitById.get(uid) ?? {}
        rows.set(uid, {
          kind: unit.kind,
          title: unit.title,
          frames: unit.frames,
          facts: unit.facts,
          elements: unit.elements,
          pending: unit.pending,
          source: unit.source,
          task: task.task,
          task_domain: task.domain,
          disposition,
          prd: asArray(raw.prd).slice(),
          chains: pyTruthy(raw.chains) ? raw.chains : [],
          tbd: asArray(raw.tbd).slice(),
          duplicate_of: raw.duplicate_of === undefined ? null : raw.duplicate_of,
          evidence: pyTruthy(raw.evidence) ? pyStrValue(raw.evidence) : '',
          note: pyTruthy(raw.note) ? pyStrValue(raw.note) : '',
        })
      }
      if (issues.length > 0) {
        redispatch.push(pyStrValue(task.task))
        taskIssues.set(pyStrValue(task.task), issues)
      }
    }

    const canonicalOf = (uid: string): unknown => {
      let hops = 0
      let current: unknown = uid
      while (hops < 10 && typeof current === 'string') {
        const row = rows.get(current)
        if (row === undefined || row.disposition !== 'duplicate') break
        const next = row.duplicate_of
        current = next === undefined ? null : next
        hops += 1
      }
      return current
    }
    for (const [uid, row] of rows) {
      if (row.disposition !== 'duplicate') continue
      const canonical = canonicalOf(uid)
      const endpointDuplicate = typeof canonical === 'string'
        && rows.get(canonical)?.disposition === 'duplicate'
      if (canonical === uid || endpointDuplicate) {
        const taskName = pyStrValue(row.task)
        redispatch.push(taskName)
        const existing = taskIssues.get(taskName) ?? []
        existing.push(`${uid}: duplicate 成环或终点仍是 duplicate`)
        taskIssues.set(taskName, existing)
      }
      row.canonical = typeof canonical === 'string' ? canonical : null
    }
    const cfgDom = new Map<unknown, unknown>()
    if (pyTruthy(args.config)) {
      const cfg = loadYamlSubset(pyStrValue(args.config), cwd)
      for (const domain of asArray(cfg.domains)) {
        if (!isRecord(domain)) continue
        for (const prdId of asArray(domain.prd_ids)) {
          if (!cfgDom.has(prdId)) cfgDom.set(prdId, domain.name)
        }
      }
    }
    const owner = (source: JsonRecord): unknown => {
      for (const prdId of asArray(source.prd)) {
        let dom: unknown = cfgDom.get(prdId)
        if (!pyTruthy(dom)) dom = prdById.get(prdId)?.domain_name
        if (pyTruthy(dom)) return dom
      }
      return source.task_domain
    }
    for (const [uid, row] of rows) {
      const target = typeof row.canonical === 'string' && row.canonical !== '' ? row.canonical : uid
      const source = rows.get(target) ?? row
      row.owner_domain = owner(source)
    }
    for (const [uid, row] of rows) {
      if (row.disposition === 'duplicate'
        && typeof row.canonical === 'string'
        && rows.has(row.canonical)) {
        const target = rows.get(row.canonical)
        if (target !== undefined) {
          const aliases = asArray(target.aliases)
          target.aliases = aliases
          aliases.push(uid)
        }
      }
    }

    const stats: JsonRecord = {
      units: unitById.size,
      merged: rows.size,
      by_disposition: counter([...rows.values()].map(row => pyStrValue(row.disposition))),
      by_owner_domain: counter(
        [...rows.values()]
          .filter(row => row.disposition === 'link' || row.disposition === 'prd_gap')
          .map(row => pyStrValue(row.owner_domain ?? null)),
      ),
      tbd: tbdAll.length,
      redispatch: [...new Set(redispatch)].sort(),
    }
    const linkedPrd = new Set<unknown>()
    for (const row of rows.values()) {
      for (const prdId of asArray(row.prd)) linkedPrd.add(prdId)
    }
    const unlinkedPrd = asArray(prd.entries)
      .filter((item): item is JsonRecord => isRecord(item) && !linkedPrd.has(item.prd_id))
    const matrix = {
      schema: 'uiue-link-matrix/v1',
      facts: args.facts,
      stats,
      units: Object.fromEntries(rows),
      prd_unlinked: unlinkedPrd.map(entry => entry.prd_id ?? null),
    }
    const outJsonAbs = resolve(cwd, args.outJson)
    mkdirSync(resolve(outJsonAbs, '..'), { recursive: true })
    writeFileSync(outJsonAbs, `${JSON.stringify(matrix, null, 1)}\n`, 'utf8')
    renderMd(resolve(cwd, args.outMd), args.title ?? '', rows, stats, unlinkedPrd, prdById, taskIssues)

    const issuesSample: Record<string, string[]> = {}
    for (const [task, issues] of [...taskIssues.entries()].slice(0, 8)) {
      issuesSample[task] = issues.slice(0, 5)
    }
    const result = {
      ok: redispatch.length === 0,
      ...stats,
      matrix_json: args.outJson,
      matrix_md: args.outMd,
      issues_sample: issuesSample,
    }
    return {
      exitCode: redispatch.length === 0 ? 0 : 1,
      output: JSON.stringify(result, null, 2),
      data: result,
    }
  } catch (error) {
    return { exitCode: 1, output: errorMessage(error) }
  }
}
