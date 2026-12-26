/**
 * swe-analysis merge strategy: deterministic partial SWR merge into the SW-SRS
 * plus id-map/TBD/not-implemented artifacts; also exposes TBD workbench modes.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/analysis/merge-swr-merge
 */

import { mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import { merge, type MergeSummary } from './merger.ts'
import { applyTbd, extractTbd } from './tbd-workbench.ts'
import {
  asArray,
  asRecord,
  errorMessage,
  existsAt,
  jsonPretty,
  loadConfig,
  normalizePath,
  pyListRepr,
  type JsonRecord,
} from './swr-io.ts'

/** Model-facing description of the merge operation. */
export const description = 'swe-analysis merge（旧 merge 子命令；维护模式 extract-tbd / apply-tbd）'

/** Operation parameters mirroring the original CLI flags. */
export const parameters = {
  mode: {
    type: 'string',
    enum: ['merge', 'extract-tbd', 'apply-tbd'],
    default: 'merge',
    description: '默认 merge（流程内）；extract-tbd/apply-tbd = TBD 澄清工作面（维护模式）',
  },
  config: {
    type: 'string',
    description: 'swe-swr-config.yaml 路径（= io.inputs.config；merge / extract-tbd 必填）',
  },
  prdIndex: {
    type: 'string',
    description: 'prd_index.json 路径（= io.inputs.prd_index；--mode merge 必填）',
  },
  partialDir: {
    type: 'string',
    description: 'partial 目录（= io.inputs.partial_dir，含 swe-swr-partial-*.md；--mode merge 必填）',
  },
  out: {
    type: 'string',
    description: 'SW-SRS 主文档输出路径（= io.outputs.srs；--mode merge 必填）',
  },
  output: {
    type: 'string',
    description: '既有 SW-SRS 主文档路径（--mode extract-tbd / apply-tbd 必填，就地改写）',
  },
  tbd: {
    type: 'string',
    description: 'TBD 工作面文件（--mode apply-tbd 必填；--mode extract-tbd 为可选输出路径）',
  },
  updateSrs: {
    type: 'boolean',
    description: 'extract-tbd：同时把主文档 §7 收薄为指针（与 merge 后格式一致）',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Build the JSON result shared by the merge and TBD workbench modes. */
function finishScript(
  result: { ok: boolean; stats: Record<string, unknown>; issues: string[] },
  exitCode: number,
): ScriptResult {
  return { exitCode, output: jsonPretty(result), data: result }
}

function runTbdWorkbench(args: Args, cwd: string): ScriptResult {
  const result: { ok: boolean; stats: Record<string, unknown>; issues: string[] } = {
    ok: false,
    stats: {},
    issues: [],
  }
  if (args.mode === 'extract-tbd') {
    if (!args.config || !args.output) {
      result.issues.push('--mode extract-tbd 需要 --config 与 --output（SW-SRS 主文档路径）')
      return finishScript(result, 1)
    }
    try {
      const res = extractTbd(
        args.config,
        args.output,
        args.tbd ?? null,
        args.updateSrs === true,
        cwd,
      )
      result.stats = res
      result.ok = true
      return finishScript(result, 0)
    } catch (error) {
      result.issues.push(`extract-tbd 失败: ${errorMessage(error)}`)
      return finishScript(result, 1)
    }
  }

  if (!args.tbd || !args.output) {
    result.issues.push('--mode apply-tbd 需要 --tbd 与 --output（SW-SRS 主文档路径）')
    return finishScript(result, 1)
  }
  const res = applyTbd(args.tbd, args.output, cwd)
  result.issues = [...res.errors]
  const stats: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(res)) {
    if (key !== 'errors') stats[key] = value
  }
  result.stats = stats
  result.ok = res.pass === true
  return finishScript(result, result.ok ? 0 : 1)
}

/**
 * Merge partials into the SW-SRS, or run the TBD workbench maintenance modes.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed JSON, and the result payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const cwd = ctx.cwd
  const mode = args.mode ?? 'merge'
  if (mode === 'extract-tbd' || mode === 'apply-tbd') {
    return runTbdWorkbench({ ...args, mode }, cwd)
  }

  const required: Array<[string, string | undefined, string]> = [
    ['config', args.config, '--config'],
    ['prdIndex', args.prdIndex, '--prd-index'],
    ['partialDir', args.partialDir, '--partial-dir'],
    ['out', args.out, '--out'],
  ]
  const missingArgs = required.filter(([, value]) => !value)
  if (missingArgs.length > 0) {
    const payload = {
      ok: false,
      stats: {},
      issues: [`--mode merge 缺少必填参数: ${missingArgs.map(([, , flag]) => flag).join(', ')}`],
    }
    return { exitCode: 1, output: jsonPretty(payload), data: payload }
  }

  const result: { ok: boolean; stats: Record<string, unknown>; issues: string[] } = {
    ok: false,
    stats: {},
    issues: [],
  }
  let cfg: JsonRecord
  try {
    cfg = loadConfig(args.config ?? '', cwd)
  } catch (error) {
    result.issues.push(`config 装载失败: ${errorMessage(error)}`)
    return finishScript(result, 1)
  }
  const domains = asArray(cfg.domains).map(asRecord)
  if (domains.length === 0) {
    result.issues.push('config 无 domains——无 partial 可合并')
    return finishScript(result, 1)
  }

  const partialDir = normalizePath(args.partialDir ?? '')
  const missing: string[] = []
  for (const dom of domains) {
    const id = typeof dom.id === 'string' ? dom.id : String(dom.id ?? '')
    if (!existsAt(cwd, join(partialDir, `swe-swr-partial-${id}.md`))) missing.push(id)
  }
  if (missing.length > 0) {
    result.issues.push(
      `partial 缺失 ${missing.length} 个域: ${pyListRepr(missing.slice(0, 5))}（worker-spawn 步产物）`,
    )
    return finishScript(result, 1)
  }

  const out = normalizePath(args.out ?? '')
  mkdirSync(resolve(cwd, dirname(out)), { recursive: true })
  let summary: MergeSummary
  try {
    summary = merge(
      String(cfg.spec_id ?? ''),
      partialDir,
      cfg,
      args.prdIndex ?? '',
      out,
      cwd,
    )
  } catch (error) {
    result.issues.push(`merge 失败: ${errorMessage(error)}`)
    return finishScript(result, 1)
  }

  const allowed = new Set([
    'output', 'id_map', 'tbd_output', 'tbd_count', 'swr_total',
    'by_cat', 'residual_temp_ids', 'prd_id_pattern',
    'reclassified_res_to_fun', 'protocol_anchor_links_injected',
    'cross_refs_auto_inlined', 'swr_not_implemented',
  ])
  for (const [key, value] of Object.entries(summary)) {
    if (allowed.has(key)) result.stats[key] = value
  }
  if (summary.residual_temp_ids > 0) {
    result.issues.push(
      `residual_temp_ids=${summary.residual_temp_ids} —— id_map 不完整，`
      + "grep -E '^### [Dd]' 检查 partial 中非标准临时编号",
    )
  }
  result.ok = result.issues.length === 0
  return finishScript(result, result.ok ? 0 : 1)
}
