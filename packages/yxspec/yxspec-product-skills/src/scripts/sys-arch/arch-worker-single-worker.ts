/**
 * SYS.3 arch-spawn support: build and validate the single-worker dispatch payload
 * or evaluate the four-state spawn status from the architecture artifact.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/sys-arch/arch-worker-single-worker
 */

import { existsSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  errorMessage,
  failureResult,
  findAnchorTemplate,
  globPaths,
  pyList,
  pyStr,
  readSpecIdConfig,
  readText,
} from './helpers.ts'
import type { JsonRecord } from './helpers.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Appendix quality-gate heading that anchors status rating lookup. */
export const GATE_HEADING = '质量门'
/** Required briefing-pack frontmatter fields. */
export const BRIEF_FIELDS = ['spec_id:', 'generated_at:', 'worker_role:', 'sr_total:', 'clq_matrix:',
  'binding:', 'anchor_template:', 'binding_warning:', 'retry_note:'] as const

/** Escape a literal for use inside a regular expression. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Extract the overall quality-gate rating from report text. */
function gateRating(text: string): string {
  const match = /^\s*(?:综合评级|overall|status)\s*[:：]\s*(\S+)/m.exec(text)
    ?? /^\|\s*\**(?:综合评级|overall|status)[^|]*\|\s*\**([A-Za-z_]+)/m.exec(text)
  const word = (match?.[1] ?? '').toUpperCase()
  if (word.includes('ESCALATED') || (word.includes('BLOCKED') && !word.includes('WARN'))) return 'escalated'
  if (word.includes('GREEN') || (word.includes('COMPLETED') && !word.includes('WARN'))) return 'GREEN'
  if (word.includes('YELLOW') || word.includes('WARN')) return 'YELLOW'
  if (word.includes('RED')) return 'RED'
  if (/\bRED\b/.test(text)) return 'RED'
  if (/escalated|人工介入/i.test(text)) return 'escalated'
  return ''
}

/** Build and validate a dispatch payload for `--mode payload`. */
function cmdPayload(
  ctxCwd: string,
  specConfig: string,
  brief: string,
  sysReqDir: string,
  clqDir: string,
  binding: string,
  baselinesDir: string,
  archTemplate: string,
  aqRules: string,
  anchorDirs: readonly string[],
  anchorPrefix: string,
  attempt: number,
  retryFix: string | null,
): { result: JsonRecord; rc: number } {
  const stats: JsonRecord = {}
  const issues: string[] = []
  const result: JsonRecord = { ok: true, stats, issues, payload: {} }
  const specId = readSpecIdConfig(ctxCwd, specConfig)
  const specIdText = pyStr(specId)

  if (!existsSync(resolve(ctxCwd, brief))) {
    result.ok = false
    issues.push(`briefing pack 缺失: ${brief}（先跑 brief-gen）`)
    return { result, rc: 2 }
  }
  const briefText = readText(resolve(ctxCwd, brief))
  const missing = BRIEF_FIELDS.filter(field =>
    !new RegExp(`^${escapeRegExp(field)}`, 'm').test(briefText))
  if (missing.length > 0) {
    result.ok = false
    issues.push(`briefing pack frontmatter 缺字段: ${pyList(missing)}（重跑 brief-gen --mode brief）`)
    return { result, rc: 2 }
  }
  stats.brief = basename(brief)
  const bindingWarningMatch = /^binding_warning:[ \t]*(.*)$/m.exec(briefText)
  const bindingWarning = (bindingWarningMatch?.[1] ?? '')
    .trim()
    .replace(/^"+/, '')
    .replace(/"+$/, '')

  const exactSysReq = join(sysReqDir, `sys-req-${specIdText}.md`)
  let sysReq: string
  if (existsSync(resolve(ctxCwd, exactSysReq))) {
    sysReq = exactSysReq
  } else {
    const hits = globPaths(join(sysReqDir, 'sys-req-*.md'), ctxCwd)
      .filter(file => !file.includes('.bak'))
    if (hits.length === 0) {
      result.ok = false
      issues.push('I1 sys-req 缺失（阻塞派发）')
      return { result, rc: 2 }
    }
    sysReq = hits.at(-1) ?? ''
    issues.push(`I1 spec_id=${specIdText} 未精确命中，回退: ${basename(sysReq)}`)
  }
  const clqAnswered = globPaths(join(clqDir, 'clq-sys-matrix-*-answered*.md'), ctxCwd)
    .filter(file => !file.includes('.bak'))
    .sort()
  const clq = clqAnswered.length > 0
    ? clqAnswered
    : globPaths(join(clqDir, 'clq-sys-matrix-*.md'), ctxCwd)
      .filter(file => !file.includes('.bak'))
      .sort()
  let clqDegraded = false
  if (clq.length === 0) {
    const clqMatch = /^clq_matrix:\s*(\S+)/m.exec(briefText)
    const clqValue = (clqMatch?.[1] ?? '').toLowerCase()
    clqDegraded = clqMatch !== null
      && ['missing', 'none', 'not_found', '-'].includes(clqValue)
    if (!clqDegraded) {
      result.ok = false
      issues.push('I2 CLQ Matrix 缺失且 brief 未声明 clq_matrix: missing（阻塞派发）')
      return { result, rc: 2 }
    }
    issues.push('I2 CLQ Matrix 缺失——brief 声明 clq_matrix: missing，[CLQ-MISSING] 降级派发（Worker 凭 sys-req/锚点作业）')
  }

  const anchor = findAnchorTemplate(anchorDirs, anchorPrefix, ctxCwd)
  if (anchor === '') {
    result.ok = false
    issues.push(`I3 锚点模板缺失（${anchorDirs.filter(directory => directory).join(' / ')}，阻塞派发）`)
    return { result, rc: 2 }
  }
  if (!existsSync(resolve(ctxCwd, archTemplate))) {
    result.ok = false
    issues.push(`arch_template 缺失: ${archTemplate}`)
    return { result, rc: 2 }
  }
  if (!existsSync(resolve(ctxCwd, aqRules))) {
    result.ok = false
    issues.push(`aq_rules 缺失: ${aqRules}`)
    return { result, rc: 2 }
  }

  const posixReplace = (value: string): string => value.replaceAll('\\', '/')
  const payload = {
    worker_role: 'sys-arch-worker',
    prompt_text: '<templates/prompts/arch-worker.md 全文注入（role prompt 唯一依据）>',
    workspace_root: '<repo 根绝对路径>',
    attempt,
    retry_fix_context: retryFix ?? '',
    run_parameters: {
      spec_id: specId,
      brief: posixReplace(brief),
      sys_req_path: posixReplace(sysReq),
      clq_matrix: clq.length > 0 ? posixReplace(clq.at(-1) ?? '') : '',
      anchor_template_dir: posixReplace(dirname(anchor)),
      baseline_binding: posixReplace(binding),
      baselines_dir: posixReplace(baselinesDir),
      arch_template: posixReplace(archTemplate),
      aq_rules: posixReplace(aqRules),
      binding_warning: bindingWarning,
    },
    output_contract: {
      artifact: `project/specs/sys/sys-arch-${specIdText}.md`,
      sections: '§1~§8 全部章节（严格按 arch_template 结构）',
      self_gate: '附录质量门报告（AQ-00~AQ-29 逐项 + 综合评级 completed/completed_with_warnings/blocked）',
      status: 'GREEN | YELLOW | RED | escalated',
    },
  }
  result.payload = payload
  result.stats = {
    spec_id: specId,
    sys_req: basename(sysReq),
    clq_matrix: clq.length > 0 ? basename(clq.at(-1) ?? '') : 'missing',
    anchor_template: basename(anchor),
    attempt,
  }
  return { result, rc: 0 }
}

/** Evaluate the four-state spawn status for `--mode status`. */
function cmdStatus(
  ctxCwd: string,
  specConfig: string,
  archDocDir: string,
  retryLimit: number,
  attempt: number,
): { result: JsonRecord; rc: number } {
  const stats: JsonRecord = {}
  const issues: string[] = []
  const result: JsonRecord = { ok: true, stats, issues }
  const specId = readSpecIdConfig(ctxCwd, specConfig)
  const specIdText = pyStr(specId)
  const hits = [
    ...globPaths(join(archDocDir, `sys-arch-${specIdText}.md`), ctxCwd).sort(),
    ...globPaths(join(archDocDir, 'sys-arch-*.md'), ctxCwd),
  ].filter(file => !file.includes('.bak'))
  if (hits.length === 0) {
    stats.arch_doc = ''
    stats.attempt = attempt
    result.stop = 'no_artifact'
    return { result, rc: 3 }
  }
  const doc = hits.at(-1) ?? ''
  const text = readText(resolve(ctxCwd, doc))
  let segment = text
  const headingIndex = text.lastIndexOf(GATE_HEADING)
  if (headingIndex >= 0) segment = text.slice(headingIndex)
  const rating = gateRating(segment) || gateRating(text)
  stats.arch_doc = basename(doc)
  stats.attempt = attempt
  stats.gate_rating = rating || 'unparsable'
  if (rating === 'escalated') {
    result.ok = false
    result.stop = 'escalated'
    issues.push('Worker 上报 escalated——停步，输出人工介入点')
    return { result, rc: 4 }
  }
  if (rating === 'RED') {
    if (attempt >= retryLimit) {
      result.ok = false
      result.stop = 'retry_exhausted'
      issues.push(`RED 回退已达上限（${retryLimit} 轮）——标记 escalated，停步人工`)
      return { result, rc: 4 }
    }
    result.ok = false
    result.stop = 'red_retry'
    return { result, rc: 1 }
  }
  if (rating === 'GREEN' || rating === 'YELLOW') {
    stats.stop = attempt <= 1 && text.includes('质量门') && /^\|\s*FINISHED/m.test(text)
      ? 'already_done'
      : 'fresh_pass'
    return { result, rc: 0 }
  }
  result.ok = false
  result.stop = 'rating_unparsable'
  issues.push('质量门评级不可解析——按 RED 处理需人工确认；未确认前不得自报完成')
  return { result, rc: 3 }
}

/** Model-facing description of the arch-spawn worker strategy. */
export const description = 'SYS.3 arch-spawn: assemble and validate the dispatch payload or evaluate '
  + 'the four-state spawn status (GREEN/YELLOW/RED/escalated) from the architecture artifact.'

/** Operation parameters mirroring the original `arch-worker-single-worker.py` CLI flags. */
export const parameters = {
  mode: {
    type: 'string',
    enum: ['payload', 'status'],
    required: true,
    description: 'Operation mode: build the dispatch payload or evaluate spawn status.',
  },
  specConfig: {
    type: 'string',
    required: true,
    description: 'Product config path (project/config/yxspec.json, source of spec_id).',
  },
  brief: {
    type: 'string',
    description: 'Briefing pack path (required for payload mode).',
  },
  sysReqDir: {
    type: 'string',
    default: 'project/specs/sys',
    description: 'Directory holding sys-req documents.',
  },
  clqDir: {
    type: 'string',
    description: 'CLQ Matrix directory (required for payload mode).',
  },
  binding: {
    type: 'string',
    default: '',
    description: 'sys-baseline-binding.md path (missing emits a non-blocking warning).',
  },
  baselinesDir: {
    type: 'string',
    default: 'project/inputs/baselines',
    description: 'Baseline inputs directory.',
  },
  archTemplate: {
    type: 'string',
    description: 'sys-arch.md.tpl path (required for payload mode).',
  },
  aqRules: {
    type: 'string',
    description: 'SYS-AQ-rules.yaml path (required for payload mode).',
  },
  anchorPrefix: {
    type: 'string',
    default: '',
    description: 'Preferred anchor-template filename prefix (empty selects the first sorted hit).',
  },
  anchorDir: {
    type: 'array',
    items: { type: 'string' },
    description: 'Anchor-template discovery directories (repeatable; required for payload mode).',
  },
  archDocDir: {
    type: 'string',
    default: 'project/specs/sys',
    description: 'Architecture output directory (status mode).',
  },
  attempt: {
    type: 'integer',
    default: 1,
    description: 'Current dispatch attempt (increments on RED retries).',
  },
  retryLimit: {
    type: 'integer',
    default: 3,
    description: 'Maximum RED retry dispatches.',
  },
  retryFix: {
    type: 'string',
    default: '',
    description: 'Previous RED item list carried on retry (retry_fix_context).',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the arch-spawn payload or status operation.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  try {
    let outcome: { result: JsonRecord; rc: number }
    if (args.mode === 'payload') {
      const missing: string[] = []
      if (!args.brief) missing.push('brief')
      if (!args.clqDir) missing.push('clq-dir')
      if (!args.archTemplate) missing.push('arch-template')
      if (!args.aqRules) missing.push('aq-rules')
      if (!args.anchorDir || args.anchorDir.length === 0) missing.push('anchor-dir')
      if (missing.length > 0) {
        const error = {
          ok: false,
          error: `--mode payload 缺必填参数: ${pyList(missing)}`,
        }
        return failureResult(error, 2)
      }
      outcome = cmdPayload(
        ctx.cwd,
        args.specConfig,
        args.brief ?? '',
        args.sysReqDir ?? 'project/specs/sys',
        args.clqDir ?? '',
        args.binding ?? '',
        args.baselinesDir ?? 'project/inputs/baselines',
        args.archTemplate ?? '',
        args.aqRules ?? '',
        args.anchorDir ?? [],
        args.anchorPrefix ?? '',
        args.attempt ?? 1,
        args.retryFix || null,
      )
    } else {
      outcome = cmdStatus(
        ctx.cwd,
        args.specConfig,
        args.archDocDir ?? 'project/specs/sys',
        args.retryLimit ?? 3,
        args.attempt ?? 1,
      )
    }
    const output = JSON.stringify(outcome.result, null, 2)
    return { exitCode: outcome.rc, output, data: outcome.result }
  } catch (error) {
    return failureResult({ ok: false, error: errorMessage(error) })
  }
}
