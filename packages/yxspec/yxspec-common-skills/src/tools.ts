/**
 * Tool registrations for the YXSpec common-skill operations.
 * @module @deepseek-ai/dsh-yxspec-common-skills/src/tools
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool, type InferArgs, type ParameterSchemaSpec, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { sessionDeclaresYxspecProcess } from '@deepseek-ai/dsh-yxspec/project'
import { JSON_TOOL_OUTPUT } from '@deepseek-ai/dsh-yxspec/tool-output'
import type {} from '@deepseek-ai/dsh-working-directory'
import type {} from '@deepseek-ai/dsh-workspace'
import type { ScriptContext, ScriptResult } from './types.ts'
import * as applyEnhancementPatches from './scripts/apply-enhancement-patches.ts'
import * as buildDefContext from './scripts/build-def-context.ts'
import * as contextBuild from './scripts/context-build.ts'
import * as enhancePatches from './scripts/enhance-patches.ts'
import * as findModuleCandidates from './scripts/find-module-candidates.ts'
import * as generateDefectReports from './scripts/generate-defect-reports.ts'
import * as generateEnhancementPatches from './scripts/generate-enhancement-patches.ts'
import * as reportRender from './scripts/report-render.ts'
import * as verifyDefectEnhancement from './scripts/verify-defect-enhancement.ts'
import * as gatesSqtTp from './scripts/gates-sqt-tp.ts'
import * as scoreWeighted from './scripts/score-weighted.ts'
import * as blocksRegexSplit from './scripts/blocks-regex-split.ts'
import * as renderJson2md from './scripts/render-json2md.ts'
import * as sourcesMap from './scripts/sources-map.ts'
import * as scoreEngine from './scripts/score-engine.ts'
import * as scoreTrEngine from './scripts/score-tr-engine.ts'
import * as targetScan from './scripts/target-scan.ts'
import * as verdictCounts from './scripts/verdict-counts.ts'
import * as writebackInline from './scripts/writeback-inline.ts'
import * as checkStructure from './scripts/check-structure.ts'
import * as collectCheck from './scripts/collect-check.ts'
import * as collectCheckPrd from './scripts/collect-check-prd.ts'
import * as renderPrompt from './scripts/render-prompt.ts'
import * as scanSrs from './scripts/scan-srs.ts'
import * as submoduleCommit from './scripts/submodule-commit.ts'

/** Contract every converted common-skill CLI module implements. */
export interface CommonScriptModule<S extends ParameterSchemaSpec = ParameterSchemaSpec> {
  /** Model-facing description of the operation. */
  readonly description: string
  /** Operation parameters, matching the original script's CLI flags. */
  readonly parameters: S
  /**
   * Run the operation.
   * @param args - validated parameters.
   * @param ctx - workspace root and cancellation for the run.
   * @returns exit code, log lines, and optional structured data.
   */
  run(args: InferArgs<S>, ctx: ScriptContext): Promise<ScriptResult>
}

/** First-party tools belong to a workspace declaring a YXSpec process only. */
function whenYxspecProject(ctx: Context) {
  return ({ agent }: { agent: Agent }): boolean =>
    sessionDeclaresYxspecProcess(ctx, agent.session)
}

/** The working directory of the calling agent, or undefined without one. */
function directoryOf(ctx: Context, exec: ToolRunContext): string | undefined {
  const agent = exec.agent
  if (agent === undefined) return undefined
  return ctx.workingDirectory.get(agent.session as never)
}

/**
 * Register one common-skill operation as a host tool.
 * @param ctx - registrant context.
 * @param when - activation condition.
 * @param name - tool name.
 * @param module - converted script module.
 */
function registerCommonTool<S extends ParameterSchemaSpec>(
  ctx: Context,
  when: (context: { agent: Agent }) => boolean,
  name: string,
  module: CommonScriptModule<S>,
): void {
  ctx.tools.register(defineTool({
    name,
    description: module.description,
    parameters: module.parameters,
    output: JSON_TOOL_OUTPUT,
    async execute(args, exec) {
      const cwd = directoryOf(ctx, exec) ?? process.cwd()
      const result = await module.run(args, { cwd, signal: exec.signal })
      return { exitCode: result.exitCode, output: result.output, data: result.data ?? null } as never
    },
  }), { when })
}

/**
 * Register every common-skill tool on the context.
 * @param ctx - the registrant context.
 */
export function registerCommonTools(ctx: Context): void {
  const when = whenYxspecProject(ctx)
  registerCommonTool(ctx, when, 'yxspec_apply_enhancement_patches', applyEnhancementPatches)
  registerCommonTool(ctx, when, 'yxspec_build_def_context', buildDefContext)
  registerCommonTool(ctx, when, 'yxspec_context_build', contextBuild)
  registerCommonTool(ctx, when, 'yxspec_enhance_patches', enhancePatches)
  registerCommonTool(ctx, when, 'yxspec_find_module_candidates', findModuleCandidates)
  registerCommonTool(ctx, when, 'yxspec_generate_defect_reports', generateDefectReports)
  registerCommonTool(ctx, when, 'yxspec_generate_enhancement_patches', generateEnhancementPatches)
  registerCommonTool(ctx, when, 'yxspec_report_render', reportRender)
  registerCommonTool(ctx, when, 'yxspec_verify_defect_enhancement', verifyDefectEnhancement)
  registerCommonTool(ctx, when, 'yxspec_gates_sqt_tp', gatesSqtTp)
  registerCommonTool(ctx, when, 'yxspec_score_weighted', scoreWeighted)
  registerCommonTool(ctx, when, 'yxspec_blocks_regex_split', blocksRegexSplit)
  registerCommonTool(ctx, when, 'yxspec_render_json2md', renderJson2md)
  registerCommonTool(ctx, when, 'yxspec_sources_map', sourcesMap)
  registerCommonTool(ctx, when, 'yxspec_score_engine', scoreEngine)
  registerCommonTool(ctx, when, 'yxspec_score_tr_engine', scoreTrEngine)
  registerCommonTool(ctx, when, 'yxspec_target_scan', targetScan)
  registerCommonTool(ctx, when, 'yxspec_verdict_counts', verdictCounts)
  registerCommonTool(ctx, when, 'yxspec_writeback_inline', writebackInline)
  registerCommonTool(ctx, when, 'yxspec_bootstrap_check_structure', checkStructure)
  registerCommonTool(ctx, when, 'yxspec_bootstrap_collect_check', collectCheck)
  registerCommonTool(ctx, when, 'yxspec_bootstrap_collect_check_prd', collectCheckPrd)
  registerCommonTool(ctx, when, 'yxspec_bootstrap_render_prompt', renderPrompt)
  registerCommonTool(ctx, when, 'yxspec_bootstrap_scan_srs', scanSrs)
  registerCommonTool(ctx, when, 'yxspec_submodule_commit', submoduleCommit)
}
