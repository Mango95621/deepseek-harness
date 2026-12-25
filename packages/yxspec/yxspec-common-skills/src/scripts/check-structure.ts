/**
 * Validate code-to-arch document structure against a chapter plan: kept and dropped
 * sections, placeholder/comment grep gates, MACHINE fence pairing, and mermaid
 * stateDiagram labels.
 * @module @deepseek-ai/dsh-yxspec-common-skills/src/scripts/check-structure
 */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  countOccurrences,
  osErrorText,
  pyList,
  splitLines,
} from './commit-helpers.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** Chapter-plan verdict for one row. */
type PlanVerdict = 'keep' | 'fold' | 'drop'

/** One chapter-plan adjudication row. */
interface PlanEntry {
  name: string
  verdict: PlanVerdict
}

/** Model-facing description of the structure check. */
export const description = 'Validate a generated architecture document or trimmed template against '
  + 'the chapter plan: kept/dropped sections, placeholder and comment gates, MACHINE fences, '
  + 'and mermaid stateDiagram labels.'

/** Operation parameters mirroring the original `check_structure.py` CLI flags. */
export const parameters = {
  plan: {
    type: 'string',
    required: true,
    description: 'Path to the chapter-plan Markdown table.',
  },
  doc: {
    type: 'string',
    description: 'Generated architecture document to validate.',
  },
  tpl: {
    type: 'string',
    description: 'Trimmed template to check for leftover VARIANT blocks.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Extract chapter verdicts from a chapter-plan table. */
function parsePlanText(text: string): PlanEntry[] {
  const entries: PlanEntry[] = []
  for (const line of splitLines(text)) {
    const match = /^\s*\|([^|]+)\|([^|]+)\|/.exec(line)
    if (match === null) continue
    const name = (match[1] ?? '').trim()
    const verdict = (match[2] ?? '').trim()
    if (verdict.startsWith('保留') || verdict.startsWith('keep')) {
      entries.push({ name, verdict: 'keep' })
    } else if (verdict.startsWith('降级') || verdict.startsWith('fold')) {
      entries.push({ name, verdict: 'fold' })
    } else if (verdict.startsWith('删除') || verdict.startsWith('drop') || verdict.startsWith('N/A')) {
      entries.push({ name, verdict: 'drop' })
    }
  }
  return entries
}

/** Read a UTF-8 document, returning the Python-compatible error line on failure. */
function loadText(path: string, cwd: string): { ok: true; text: string } | { ok: false; line: string } {
  try {
    return { ok: true, text: readFileSync(resolve(cwd, path), 'utf8') }
  } catch (error) {
    return { ok: false, line: `[file] 无法读取 ${path}: ${osErrorText(error, path)}` }
  }
}

/**
 * Run the structure validation.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and printed diagnostic lines.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const lines: string[] = []
  if (!args.doc && !args.tpl) {
    lines.push('--doc 与 --tpl 至少给一个')
    return { exitCode: 4, output: lines.join('\n') }
  }

  let planText: string
  try {
    planText = readFileSync(resolve(ctx.cwd, args.plan), 'utf8')
  } catch (error) {
    lines.push(`[plan] 无法读取: ${osErrorText(error, args.plan)}`)
    return { exitCode: 4, output: lines.join('\n') }
  }
  const plan = parsePlanText(planText)
  if (plan.length === 0) {
    lines.push('[plan] 未解析到任何章节裁定行（检查表格格式：| 章节 | 保留/降级/删除 | ...）')
    return { exitCode: 4, output: lines.join('\n') }
  }

  let doc = ''
  if (args.doc) {
    const loaded = loadText(args.doc, ctx.cwd)
    if (!loaded.ok) return { exitCode: 4, output: loaded.line }
    doc = loaded.text
  }
  let tpl = ''
  if (args.tpl) {
    const loaded = loadText(args.tpl, ctx.cwd)
    if (!loaded.ok) return { exitCode: 4, output: loaded.line }
    tpl = loaded.text
  }
  const target = doc.length > 0 ? doc : tpl
  let rc = 0

  if (args.doc) {
    const missing: string[] = []
    const leaked: string[] = []
    for (const { name, verdict } of plan) {
      const parts = name.split(/\s+/).filter(part => part.length > 0)
      const key = parts.length > 0 ? (parts[0] ?? name) : name
      const probe = key.replace(/^[#§]+/, '').trim()
      const hit = probe.length > 0 && doc.includes(probe)
      if (verdict === 'keep' && !hit) missing.push(name)
      if (verdict === 'drop' && hit) leaked.push(name)
    }
    if (missing.length > 0) {
      lines.push(`[结构] plan 标记保留但文档缺失章节: ${pyList(missing)}`)
      rc = Math.max(rc, 1)
    }
    if (leaked.length > 0) {
      lines.push(`[结构] plan 标记删除但文档仍含章节关键词: ${pyList(leaked)}`)
      rc = Math.max(rc, 1)
    }
  }

  if (args.doc) {
    for (const [pattern, label] of [['{{', '占位符 {{'], ['<!--', '注释标记 <!--']] as const) {
      const count = countOccurrences(doc, pattern)
      if (count > 0) {
        lines.push(`[grep] doc 中 ${label} 残留 ${count} 处`)
        rc = Math.max(rc, 2)
      }
    }
  }
  if (args.tpl) {
    const count = countOccurrences(tpl, 'VARIANT(')
    if (count > 0) {
      lines.push(`[grep] tpl 中 VARIANT( 残留 ${count} 处（剪裁不彻底）`)
      rc = Math.max(rc, 2)
    }
  }

  for (const [label, text] of [['doc', doc], ['tpl', tpl]] as const) {
    if (text.length === 0) continue
    const begins = [...text.matchAll(/<!--\s*MACHINE:[\p{L}\p{N}_-]+[:\s]BEGIN\s*-->/gu)].length
    const ends = [...text.matchAll(/<!--\s*MACHINE:[\p{L}\p{N}_-]+[:\s]END\s*-->/gu)].length
    if (begins !== ends) {
      lines.push(`[围栏] ${label} MACHINE BEGIN(${begins})/END(${ends}) 不配对`)
      rc = Math.max(rc, 3)
    }
  }

  if (args.doc) {
    const bad: string[] = []
    let inBlock = false
    let isStateDiagram = false
    for (const line of splitLines(target)) {
      const trimmed = line.trim()
      if (trimmed.startsWith('```mermaid')) {
        inBlock = true
        isStateDiagram = false
        continue
      }
      if (inBlock && trimmed.startsWith('```')) {
        inBlock = false
        continue
      }
      if (!inBlock) continue
      if (trimmed.startsWith('stateDiagram')) {
        isStateDiagram = true
        continue
      }
      if (!isStateDiagram || trimmed.length === 0) continue
      const arrow = trimmed.indexOf('-->')
      const core = arrow === -1 ? trimmed : trimmed.slice(arrow + 3)
      const colon = core.indexOf(':')
      const label = colon === -1 ? '' : core.slice(colon + 1)
      if (countOccurrences(core, ':') > 1 || /[();{}\[\]]/.test(label)) bad.push(trimmed)
    }
    if (bad.length > 0) {
      for (const item of bad.slice(0, 3)) {
        lines.push(`[mermaid] stateDiagram 标签违规（证据应放图外）: ${item.slice(0, 60)}`)
      }
      if (bad.length > 3) lines.push(`[mermaid] ...共 ${bad.length} 处`)
      rc = Math.max(rc, 1)
    }
  }

  if (rc === 0) lines.push('[OK] 结构校验全部通过')
  return { exitCode: rc, output: lines.join('\n') }
}
