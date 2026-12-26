/**
 * uiue-link step 2: group UXUs by primary domain into dispatch chunks and write
 * channel/PRD/as-built catalogs plus per-task briefs and `tasks.json`.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/analysis/uiue-link-brief
 */

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import * as uiueLink from './uiue-link.ts'
import { frameDomains, loadDomains } from './uiue-screen-map.ts'
import { DEFAULT_PROTOCOLS_DIR } from './signal-index.ts'
import {
  asArray,
  asRecord,
  errorMessage,
  isRecord,
  joinDisplay,
  posixPath,
  pyJsonCompact,
  pyStrValue,
  pyTruthy,
  sliceChars,
} from './partial-io.ts'
import type { JsonRecord } from './partial-io.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

const FRAMEWORK_DOMAIN_HINT = ['HMI', '界面框架'] as const

function busOf(filePath: string): string {
  const name = filePath.replaceAll('\\', '/').split('/').at(-1) ?? filePath
  return (name.split('-')[0] ?? '').toUpperCase()
}

/** Model-facing description of the link-brief generator. */
export const description = 'Group UXUs into per-domain attachment tasks, render channel/PRD/'
  + 'as-built catalogs, write brief-<task>.md files and tasks.json.'

/** Operation parameters mirroring the original `uiue-link-brief.py` CLI flags. */
export const parameters = {
  facts: {
    type: 'string',
    required: true,
    description: 'uiue_facts.json produced by step 1.',
  },
  prdIndex: {
    type: 'string',
    required: true,
    description: 'Track prd_index.json.',
  },
  outDir: {
    type: 'string',
    required: true,
    description: 'Dispatch directory (e.g. ${SWR}/uiue-link).',
  },
  chunk: {
    type: 'integer',
    default: 40,
    description: 'Maximum UXUs per task (default 40).',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

function field(record: JsonRecord, key: string, fallback = ''): string {
  const value = record[key]
  return value === undefined ? fallback : pyStrValue(value)
}

function strings(value: unknown): string[] {
  return asArray(value).map(item => pyStrValue(item))
}

function counter(values: readonly string[]): Record<string, number> {
  const out: Record<string, number> = {}
  for (const value of values) out[value] = (out[value] ?? 0) + 1
  return out
}

/**
 * Pick the primary owning domain of a unit (most frame hits; non-framework first).
 * @param unit - unit record with frames and domains.
 * @param screenMap - screen-map domains.
 * @returns primary domain name.
 */
export function primaryDomain(
  unit: { frames: string[]; domains: string[] },
  screenMap: Record<string, string[]>,
): string {
  const hits: Record<string, number> = {}
  for (const frame of unit.frames) {
    for (const domain of frameDomains(screenMap, frame)) {
      if (unit.domains.includes(domain)) hits[domain] = (hits[domain] ?? 0) + 1
    }
  }
  const ranked = [...unit.domains].sort((a, b) => {
    const hitDiff = (hits[b] ?? 0) - (hits[a] ?? 0)
    if (hitDiff !== 0) return hitDiff
    const aFramework = FRAMEWORK_DOMAIN_HINT.some(hint => a.includes(hint)) ? 1 : 0
    const bFramework = FRAMEWORK_DOMAIN_HINT.some(hint => b.includes(hint)) ? 1 : 0
    if (aFramework !== bFramework) return aFramework - bFramework
    return unit.domains.indexOf(a) - unit.domains.indexOf(b)
  })
  return ranked[0] ?? ''
}

/**
 * Render the channel catalog markdown file.
 * @param outAbs - absolute output file path.
 * @param cwd - workspace root for protocol lookup.
 * @returns number of protocol message rows rendered.
 */
export function renderCatalog(outAbs: string, cwd: string): number {
  let names: string[] = []
  try {
    names = readdirSync(resolve(cwd, DEFAULT_PROTOCOLS_DIR))
      .filter(name => name.endsWith('.json'))
      .sort()
  } catch (_error) {
    // Missing protocol directories render an empty catalog.
    names = []
  }
  const lines: string[] = [
    '# 通道目录（挂接矩阵 / 交互链 token 权威清单）', '',
    '> token 写法：`BUS/报文名或ID[/字段][=取值]`；BUS 由协议文件名前缀派生。'
      + '协议总线 token 必须能在下表解析（merge 步机检）。本地通道不查表，但必须写明子系统与动作。',
    '', '## 本地通道类别', '', '| BUS | 用途 | 写法示例 |', '| --- | --- | --- |',
  ]
  const examples: Record<string, string> = {
    LOCAL: '`LOCAL/MediaPlayer/play_next`',
    NAV: '`NAV/qb_空调-吹头吹脚`',
    UI: '`UI/qt_ac_btn_mode_face=_s`',
    TIMER: '`TIMER/popup_autoclose=3s`',
  }
  for (const [bus, desc] of Object.entries(uiueLink.LOCAL_BUSES)) {
    lines.push(`| ${bus} | ${desc} | ${examples[bus] ?? ''} |`)
  }
  let count = 0
  for (const name of names) {
    let data: JsonRecord
    try {
      const parsed: unknown = JSON.parse(readFileSync(resolve(cwd, DEFAULT_PROTOCOLS_DIR, name), 'utf8'))
      if (!isRecord(parsed)) continue
      data = parsed
    } catch (_error) {
      // Unreadable protocol files are skipped from the catalog.
      continue
    }
    const msgs = asArray(data.messages)
    const bus = busOf(name)
    lines.push(
      '',
      `## ${bus}（${name}，${msgs.length} 条）`,
      '',
      '| 报文/命令 ID | 名称 | 方向 | 字段/信号 | 出处 |',
      '| --- | --- | --- | --- | --- |',
    )
    for (const raw of msgs) {
      if (!isRecord(raw)) continue
      const rawSignals = pyTruthy(raw.signals)
        ? raw.signals
        : (pyTruthy(raw.fields) ? raw.fields : [])
      const sigs = asArray(rawSignals)
        .filter((item): item is JsonRecord => isRecord(item) && pyTruthy(item.name))
        .map(item => pyStrValue(item.name))
      const sourceRef = pyTruthy(raw.spec_ref)
        ? pyStrValue(raw.spec_ref)
        : (pyTruthy(raw.section) ? pyStrValue(raw.section) : '')
      lines.push(
        `| \`${field(raw, 'id')}\` | ${field(raw, 'name')} | ${field(raw, 'direction')} | `
        + `${sigs.length > 0 ? sigs.join('、') : '—'} | ${sourceRef} |`,
      )
      count += 1
    }
  }
  writeFileSync(outAbs, `${lines.join('\n')}\n`, 'utf8')
  return count
}

/**
 * Run the link-brief generation.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON summary, and the summary payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const cwd = ctx.cwd
  let facts: JsonRecord
  let prd: JsonRecord
  let screenMap: Record<string, string[]>
  try {
    const factsParsed: unknown = JSON.parse(readFileSync(resolve(cwd, args.facts), 'utf8'))
    const prdParsed: unknown = JSON.parse(readFileSync(resolve(cwd, args.prdIndex), 'utf8'))
    if (!isRecord(factsParsed) || !isRecord(prdParsed)) throw new Error('input root is not an object')
    facts = factsParsed
    prd = prdParsed
    screenMap = loadDomains(cwd)[0]
  } catch (error) {
    const payload = { ok: false, error: errorMessage(error) }
    return { exitCode: 2, output: pyJsonCompact(payload), data: payload }
  }
  try {
    const outDir = args.outDir
    const outAbs = resolve(cwd, outDir)
    mkdirSync(outAbs, { recursive: true })
    const nMsgs = renderCatalog(resolve(outAbs, 'channel-catalog.md'), cwd)

    const entries = asArray(prd.entries).filter((item): item is JsonRecord => isRecord(item))
    const domId = new Map<unknown, string>()
    for (const entry of entries) {
      const key = entry.domain_name ?? null
      if (!domId.has(key)) {
        domId.set(key, pyTruthy(entry.domain_id) ? pyStrValue(entry.domain_id).toLowerCase() : 'fd00')
      }
    }
    const prdByDom = new Map<unknown, JsonRecord[]>()
    for (const entry of entries) {
      const key = entry.domain_name ?? null
      const list = prdByDom.get(key) ?? []
      prdByDom.set(key, list)
      list.push(entry)
    }
    const factById = new Map<string, JsonRecord>()
    for (const raw of asArray(facts.facts)) {
      if (!isRecord(raw)) continue
      factById.set(field(raw, 'id'), raw)
    }
    const asbuilt = isRecord(facts.asbuilt) ? facts.asbuilt : {}

    const prdCatalog: string[] = ['# PRD 目录（挂接矩阵 PRD 权威清单，本轨全部 REQ）', '']
    for (const [domain, domainEntries] of prdByDom) {
      prdCatalog.push(
        `## ${pyStrValue(domain)}（${domId.get(domain) ?? ''}，${domainEntries.length} 条）`,
        '',
        '| REQ-ID | 名称 | 摘要 |',
        '| --- | --- | --- |',
      )
      for (const entry of domainEntries) {
        const summaryRaw = pyTruthy(entry.description_summary)
          ? entry.description_summary
          : (pyTruthy(entry.description) ? entry.description : '')
        const summary = sliceChars(pyStrValue(summaryRaw).replaceAll('|', '／'), 220)
        prdCatalog.push(`| ${field(entry, 'prd_id')} | ${field(entry, 'title')} | ${summary} |`)
      }
      prdCatalog.push('')
    }
    writeFileSync(resolve(outAbs, 'prd-catalog.md'), `${prdCatalog.join('\n')}\n`, 'utf8')

    const asbuiltCatalog: string[] = [
      '# as-built 证据目录（uiue-tree.json 代码走查快照，按设计帧号分节；非需求权威）', '',
    ]
    for (const code of Object.keys(asbuilt).sort()) {
      const ab = asRecord(asbuilt[code])
      asbuiltCatalog.push(
        `## 帧 ${code}（${strings(ab.page_ids).join('、')}）`,
        '',
        '### 跳转/动作边',
      )
      const edges = strings(ab.edges)
      asbuiltCatalog.push(...(edges.length > 0 ? edges.map(edge => `- ${edge}`) : ['- 无']))
      asbuiltCatalog.push('', '### 交互控件')
      const controls = strings(ab.controls)
      asbuiltCatalog.push(...(controls.length > 0 ? controls.map(control => `- ${control}`) : ['- 无']))
      asbuiltCatalog.push('')
    }
    writeFileSync(resolve(outAbs, 'asbuilt-catalog.md'), `${asbuiltCatalog.join('\n')}\n`, 'utf8')

    const groups = new Map<string, JsonRecord[]>()
    for (const raw of asArray(facts.units)) {
      if (!isRecord(raw)) continue
      const domains = strings(raw.domains)
      if (domains.length === 0) continue
      const frameList = strings(raw.frames)
      const primary = primaryDomain({ frames: frameList, domains }, screenMap)
      const group = groups.get(primary) ?? []
      groups.set(primary, group)
      group.push(raw)
    }

    const chunkSize = args.chunk ?? 40
    if (chunkSize <= 0) throw new Error('chunk must be positive')
    const tasks: Array<{
      task: string
      domain: string
      units: string[]
      brief: string
      output: string
    }> = []
    for (const [domain, units] of groups) {
      const did = domId.get(domain) ?? 'fd00'
      for (let ci = 0; ci < units.length; ci += chunkSize) {
        const chunk = units.slice(ci, ci + chunkSize)
        const tid = `${did}-${String(Math.floor(ci / chunkSize) + 1).padStart(2, '0')}`
        const briefDisplay = joinDisplay(outDir, `brief-${tid}.md`)
        const outputDisplay = joinDisplay(outDir, `link-${tid}.json`)
        const candidateDomains: string[] = [domain]
        for (const unit of chunk) {
          for (const unitDomain of strings(unit.domains)) {
            if (!candidateDomains.includes(unitDomain)) candidateDomains.push(unitDomain)
          }
        }
        const firstId = field(chunk[0] ?? {}, 'id')
        const lastId = field(chunk.at(-1) ?? {}, 'id')
        const lines: string[] = [
          `# 挂接任务 ${tid}（主归属域：${domain}）`,
          '',
          '## §0 manifest',
          '',
          `- task: \`${tid}\``,
          `- output: \`${outputDisplay}\``,
          `- units: ${chunk.length}（${firstId} ~ ${lastId}）`,
          `- 通道目录: \`${joinDisplay(outDir, 'channel-catalog.md')}\`（${nMsgs} 条报文/命令）`,
          `- PRD 目录: \`${joinDisplay(outDir, 'prd-catalog.md')}\`（本轨全部 REQ，按域分节）`,
          `- as-built 证据: \`${joinDisplay(outDir, 'asbuilt-catalog.md')}\`（按帧号分节，见 §3 帧清单）`,
          '- 协议原文: `project/specs/protocols/*.json`（字段取值/周期/方向以此为准）',
          `- PRD: \`${field(prd, 'prd_file')}\`（需求权威）`,
          '',
          `## §1 主归属域 PRD 条目：${domain}`,
          '',
          '| REQ-ID | 名称 | 摘要 |',
          '| --- | --- | --- |',
        ]
        for (const entry of prdByDom.get(domain) ?? []) {
          const summaryRaw = pyTruthy(entry.description_summary)
            ? entry.description_summary
            : (pyTruthy(entry.description) ? entry.description : '')
          const summary = sliceChars(pyStrValue(summaryRaw).replaceAll('|', '／'), 220)
          lines.push(`| ${field(entry, 'prd_id')} | ${field(entry, 'title')} | ${summary} |`)
        }
        const others = candidateDomains.filter(item => item !== domain)
        lines.push(
          '',
          `> 其他候选域（单元跨域时在 PRD 目录对应分节检索）：${others.join('、') || '无'}。`
            + 'PRD 挂接以语义为准，不受候选域限制——确属其他域的 REQ 照挂。',
          '',
          '## §2 交互单元清单（逐条挂接，禁止遗漏）',
          '',
        )
        const framesUsed: string[] = []
        for (const unit of chunk) {
          const frames = strings(unit.frames)
          const framesShow = frames.slice(0, 6).join('、')
            + (frames.length > 6 ? ` 等 ${frames.length} 帧` : '')
          const unitFactIds = strings(unit.facts)
          const f0 = factById.get(unitFactIds[0] ?? '') ?? {}
          const elements = strings(unit.elements)
          lines.push(
            `### ${field(unit, 'id')} · ${uiueLink.KINDS[field(unit, 'kind')]?.label ?? ''}`,
            `- 交互: ${field(unit, 'title')}`,
            `- 所在屏: ${framesShow}`,
            `- 候选域: ${strings(unit.domains).join('、')}`,
            `- 元素: ${elements.slice(0, 8).join('、') || '—'}`,
            `- 事实原文（${field(f0, 'id')}，${field(f0, 'section')}）: `
              + strings(f0.cells).map(cell => sliceChars(cell, 300)).join(' ‖ '),
            `- UE 出处: \`project/inputs/parsed_ui_ue/${field(unit, 'source')}\``,
          )
          const pending = strings(unit.pending)
          if (pending.length > 0) {
            lines.push(
              `- 〔待确认〕: ${pending.slice(0, 3).map(item => sliceChars(item, 120)).join('；')}`,
            )
          }
          lines.push('')
          for (const frame of frames) {
            const code = uiueLink.frameCode(frame)
            if (Object.hasOwn(asbuilt, code) && !framesUsed.includes(code)) framesUsed.push(code)
          }
        }
        lines.push(
          '## §3 as-built 证据帧清单（uiue-tree.json 代码走查快照；非需求权威，冲突以 PRD+UE 为准）',
          '',
          '按需在 as-built 目录检索 `## 帧 <帧号>` 分节（控件 / 跳转边 / guard / effect / 回调名）：'
            + (framesUsed.join('、') || '本任务无 as-built 帧'),
          '',
        )
        writeFileSync(resolve(cwd, briefDisplay), `${lines.join('\n')}\n`, 'utf8')
        tasks.push({
          task: tid,
          domain,
          units: chunk.map(unit => field(unit, 'id')),
          brief: posixPath(briefDisplay),
          output: posixPath(outputDisplay),
        })
      }
    }
    writeFileSync(
      resolve(outAbs, 'tasks.json'),
      `${JSON.stringify({
        schema: 'uiue-link-tasks/v1',
        facts: args.facts,
        tasks,
      }, null, 1)}\n`,
      'utf8',
    )
    const result = {
      ok: true,
      tasks: tasks.length,
      units: tasks.reduce((sum, task) => sum + task.units.length, 0),
      by_domain: counter(tasks.map(task => task.domain)),
      catalog_messages: nMsgs,
      tasks_file: posixPath(joinDisplay(outDir, 'tasks.json')),
    }
    return { exitCode: 0, output: JSON.stringify(result, null, 2), data: result }
  } catch (error) {
    return { exitCode: 1, output: errorMessage(error) }
  }
}
