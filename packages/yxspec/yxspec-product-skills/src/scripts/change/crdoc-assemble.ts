/**
 * Change cr-doc: assemble the data-driven CR document (frontmatter, §1, §2, §4)
 * from diff-report and impact JSON, and verify an existing CR document.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/change/crdoc-assemble
 */

import { mkdirSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  errorMessage,
  failureResult,
  getDefault,
  isFile,
  isRecord,
  nowStamp,
  pyList,
  pyStr,
  pyTruthy,
  readText,
  splitLines,
  stripQuotes,
  writeText,
} from '../sys-arch/helpers.ts'
import type { JsonRecord } from '../sys-arch/helpers.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

const FM_KEY_RE = /^([A-Za-z_][\w-]*):(.*)$/

/** Return the `files` array of a report/impact document, or an empty array. */
function filesOf(document: JsonRecord): JsonRecord[] {
  const files = document.files
  return Array.isArray(files) ? files.filter(isRecord) : []
}

/** Build the CR title from impact categories and report file count. */
function titleFromReport(report: JsonRecord, impact: JsonRecord): string {
  const categories = new Set<string>()
  for (const file of filesOf(impact)) {
    if (pyTruthy(file.category_label)) categories.add(pyStr(file.category_label))
  }
  const scope = [...categories].sort().join('/') || '变更源'
  return `${scope} 变更（input ${filesOf(report).length} 文件，diff 驱动）`
}

/** Render §4 affected-stage table rows from impact entries. */
function affectedLines(impact: JsonRecord): string[] {
  const rows: string[] = []
  const seen = new Set<string>()
  for (const file of filesOf(impact)) {
    const entry = pyTruthy(file.entry) ? pyStr(file.entry) : ''
    const chainRaw = Array.isArray(file.cascade) ? file.cascade : []
    const stages = [entry, ...chainRaw.filter(item => pyTruthy(item)).map(item => pyStr(item))]
      .filter(stage => pyTruthy(stage))
    if (stages.length === 0) continue
    const matched = getDefault(file, 'matched', '')
    const reasonRaw = pyTruthy(file.cascade_reason) ? file.cascade_reason : matched
    const reason = pyStr(reasonRaw)
    const note = pyTruthy(file.note) ? `；${pyStr(file.note)}` : ''
    const crDirRaw = getDefault(impact, 'cr_dir', 'cr-{id}')
    const folder = basename(pyStr(crDirRaw))
    if (pyTruthy(file.specs_stub)) {
      for (const stage of stages) {
        if (seen.has(stage)) continue
        seen.add(stage)
        const kind = stage === entry ? '入口' : '级联'
        rows.push(`| ${stage} | ${reason} | ${kind} | — | specs/${stage}/${folder}/${folder}-impact.md |`)
      }
    } else {
      rows.push(`| —（非 specs，仅本行登记${note}） | ${reason} | 无 specs 入口 | — | — |`)
    }
  }
  return rows
}

/** Build the CR document text and its structured metadata. */
function buildDoc(
  report: JsonRecord,
  impact: JsonRecord,
  template: string,
  affectedKey: string,
): { doc: string; meta: JsonRecord } {
  void template
  const now = nowStamp()
  const folder = basename(pyStr(getDefault(impact, 'cr_dir', '')))
  const crId = folder.toUpperCase()
  const files = filesOf(report)
  const nNew = files.filter(file => file.classification === 'new').length
  const nMod = files.filter(file => file.classification === 'modified' || file.classification === 'ambiguous').length
  const changeType = nMod === 0
    ? 'source_ingestion'
    : (nNew === 0 ? 'source_modification' : 'mixed')
  const stagesRaw = impact.affected_stages
  const stages = Array.isArray(stagesRaw) ? stagesRaw : []

  const fm = '---\n'
    + `cr_id: "${crId}"\n`
    + `title: "${titleFromReport(report, impact)}"\n`
    + `date: "${now}"\n`
    + '# status: open / in_progress / closed（注释行——索引器轻量解析不剥行内注释，值行必须干净）\n'
    + 'status: "open"\n'
    + 'aspice_process: "SUP.10"\n'
    + '# change_type: source_ingestion（全是新增源）/ source_modification（含修改源）/ mixed\n'
    + `change_type: "${changeType}"\n`
    + `# ${affectedKey}: 受影响 specs-owning 阶段 token（stage-infer 推导，scan_changes 读此维护索引）\n`
    + `${affectedKey}:\n`
    + stages.map(stage => `  - ${pyStr(stage)}\n`).join('')
    + '---\n'

  const sec2 = [
    '| input 文件 | 比对结果 | raw 基线路径 | 差异摘要 |',
    '|------------|----------|-------------|----------|',
  ]
  for (const file of files) {
    const base = pyTruthy(file.raw_baseline) ? pyStr(file.raw_baseline) : '—（raw 无同名）'
    const rawClass = getDefault(file, 'classification', '—')
    let cls: string
    if (rawClass === 'new') cls = '新增源'
    else if (rawClass === 'modified') cls = '修改源'
    else if (rawClass === 'ambiguous') cls = '修改源（多候选待裁决）'
    else cls = pyStr(rawClass)
    const summaryRaw = pyTruthy(file.summary) ? pyStr(file.summary) : '—'
    const summary = summaryRaw.replaceAll('\n', ' ').replaceAll('|', '\\|')
    sec2.push(`| ${pyStr(getDefault(file, 'input', '—'))} | ${cls} | ${base} | ${summary} |`)
  }

  const sec4 = [
    '| 阶段（stage token） | 触发原因 | 入口/级联 | 影响产物 | specs stub 路径 |',
    '|---------------------|----------|-----------|----------|-----------------|',
    ...(affectedLines(impact).length > 0
      ? affectedLines(impact)
      : ['| —（仅 §4 登记，见上） | — | — | — | — |']),
  ]

  const body = [
    `# 变更请求 ${crId}`, '',
    '> 本文档由 change 命令在 diff 驱动方式下生成（cr-doc 步）。',
    '> 受影响阶段的状态跟踪下沉到各 `specs/{stage}/cr-{id}/cr-{id}-impact.md` stub，',
    '> 本文档只记录**差异**与**受影响范围**，不做 stale 标记 / 重跑计划（精简决策 D3）。', '',
    '## 1. 基本信息', '',
    '| 字段 | 值 |', '|------|-----|',
    `| 变更编号 | ${crId} |`, '| 申请人 | |', `| 申请日期 | ${now} |`,
    '| 优先级 | |', `| 变更类型 | ${changeType} |`, '| 影响范围概述 | |', '',
    '## 2. 变更源清单（input → raw 比对）', '', ...sec2, '',
    '## 3. 差异分析（逐文件）', '',
    '<!-- 由主 agent 从 diff-report 逐文件补写：新增点/修改点/删除点；详细 delta 落 '
      + 'project/inputs/extracted/change/<cr-id>-delta-<n>.md 后引用 -->', '',
    '## 4. 受影响阶段与产物', '', ...sec4, '',
    '> 非 specs 阶段（编码 SWE.4 / UT / IT）受影响时仅在此登记，不建独立 stub（决策 D5）。', '',
    '## 5. 备注 / 发现项', '', '- （无）', '',
    '## 6. 关联', '',
    '- **Upstream Feedback**：若本 CR 由 UF 修复引发范围变化，登记 `UF-...`；完成后回填 UF 的 `fix.related_cr_id`。',
    '- **审批记录**（按需）：申请人 / 技术评审 / 项目经理 / 质量负责人。', '',
  ]
  return {
    doc: fm + body.join('\n'),
    meta: {
      cr_id: crId,
      folder,
      change_type: changeType,
      stages,
      sec2_rows: files.length,
      sec4_rows: affectedLines(impact).length,
    },
  }
}

/** Parse affected stages from CR frontmatter (block list or inline list). */
function parseAffected(docText: string, key: string): string[] {
  if (!docText.startsWith('---')) return []
  const end = docText.indexOf('\n---', 3)
  const fm = end > 0 ? docText.slice(3, end) : docText
  const items: string[] = []
  let inBlock = false
  for (const line of splitLines(fm)) {
    const match = FM_KEY_RE.exec(line)
    if (match !== null) {
      inBlock = match[1] === key
      const inline = (match[2] ?? '').trim()
      if (inline.startsWith('[') && inline.endsWith(']')) {
        items.length = 0
        for (const part of inline.slice(1, -1).split(',')) {
          const trimmed = part.trim()
          if (trimmed.length > 0) items.push(stripQuotes(trimmed))
        }
        inBlock = false
      }
      continue
    }
    if (inBlock) {
      const listMatch = /^\s*-\s+(.+)$/.exec(line)
      if (listMatch !== null) items.push(stripQuotes((listMatch[1] ?? '').trim()))
    }
  }
  return items
}

/** Model-facing description of the CR document assembly operation. */
export const description = 'Change cr-doc: assemble the CR document from diff-report and impact JSON '
  + 'or verify an existing CR document against those inputs.'

/** Operation parameters mirroring the original `crdoc-assemble.py` CLI flags. */
export const parameters = {
  diffReport: {
    type: 'string',
    required: true,
    description: 'diff-report.json path.',
  },
  impact: {
    type: 'string',
    required: true,
    description: 'impact.json path.',
  },
  changeRoot: {
    type: 'string',
    required: true,
    description: 'Current CR directory (cr-{id}).',
  },
  template: {
    type: 'string',
    required: true,
    description: 'change-request.md.tpl template path.',
  },
  affectedKey: {
    type: 'string',
    required: true,
    description: 'Frontmatter affected-stages key name.',
  },
  verify: {
    type: 'boolean',
    description: 'Verify only; do not rewrite the CR document.',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Assemble or verify the CR document.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  try {
    const cwd = ctx.cwd
    const issues: string[] = []
    for (const input of [args.diffReport, args.impact, args.template]) {
      if (!isFile(resolve(cwd, input))) issues.push(`输入缺失: ${input}`)
    }
    if (issues.length > 0) return failureResult({ ok: false, issues })

    const reportRaw: unknown = JSON.parse(readText(resolve(cwd, args.diffReport)))
    const impactRaw: unknown = JSON.parse(readText(resolve(cwd, args.impact)))
    const report = isRecord(reportRaw) ? reportRaw : {}
    const impact = isRecord(impactRaw) ? impactRaw : {}
    const docDisplay = join(args.changeRoot, `${basename(args.changeRoot)}.md`)

    if (args.verify === true) {
      if (!isFile(resolve(cwd, docDisplay))) {
        return failureResult({ ok: false, issues: [`CR 文档缺失: ${docDisplay}`] })
      }
      const text = readText(resolve(cwd, docDisplay))
      const wantStages = Array.isArray(impact.affected_stages) ? impact.affected_stages : []
      const gotStages = parseAffected(text, args.affectedKey)
      if (JSON.stringify(gotStages) !== JSON.stringify(wantStages)) {
        issues.push(`frontmatter ${args.affectedKey} 不一致: 文档=${pyList(gotStages)} impact=${pyList(wantStages)}`)
      }
      let nSec2 = 0
      if (text.includes('## 2.') && text.includes('## 3.')) {
        const after2 = text.split('## 2.')[1] ?? ''
        const section = after2.split('## 3.')[0] ?? ''
        const lines = splitLines(section).slice(2)
        nSec2 = lines.filter(line => line.startsWith('|')
          && !line.replace(/^\|+/, '').trimStart().startsWith('-')
          && !line.startsWith('| input 文件')).length
      }
      const wantSec2 = filesOf(report).length
      if (nSec2 !== wantSec2) issues.push(`§2 行数不一致: 文档=${nSec2} diff-report=${wantSec2}`)
      if (text.includes('## 3.') && text.includes('## 4.')) {
        const allLines = splitLines(text)
        const i3 = allLines.findIndex(line => line.startsWith('## 3.'))
        const i4 = allLines.findIndex(line => line.startsWith('## 4.'))
        const sec3 = allLines.slice(i3 + 1, i4).join('\n')
        const substantive = splitLines(sec3)
          .map(line => line.trim())
          .filter(line => line.startsWith('### 3.'))
        const have = new Set<string>()
        for (const file of filesOf(report)) {
          const classification = file.classification
          if (classification === 'modified' || classification === 'ambiguous' || classification === 'new') {
            have.add(basename(pyStr(getDefault(file, 'input', ''))))
          }
        }
        const missing = [...have].sort().filter(name => name.length > 0 && !sec3.includes(name))
        if (missing.length > 0) issues.push(`§3 缺差异分析小节: ${pyList(missing)}`)
        if (substantive.length === 0) issues.push('§3 无实质差异分析小节（仅骨架占位，主 agent 未补写）')
      } else {
        issues.push('§3/§4 章节缺失')
      }
      const payload = { ok: issues.length === 0, stats: { cr_doc: docDisplay }, issues }
      return { exitCode: issues.length === 0 ? 0 : 1, output: JSON.stringify(payload, null, 2), data: payload }
    }

    const template = readText(resolve(cwd, args.template))
    if (template.trim() === '') return failureResult({ ok: false, issues: ['CR 模板为空'] })
    const built = buildDoc(report, impact, template, args.affectedKey)
    mkdirSync(resolve(cwd, args.changeRoot), { recursive: true })
    writeText(resolve(cwd, docDisplay), built.doc)
    built.meta.cr_doc = docDisplay
    const payload = { ok: true, stats: built.meta, issues: [] }
    return { exitCode: 0, output: JSON.stringify(payload, null, 2), data: payload }
  } catch (error) {
    return failureResult({ ok: false, issues: [errorMessage(error)] })
  }
}
