/**
 * Tool registrations for the YXSpec coding-skill operations.
 * @module @deepseek-ai/dsh-yxspec-coding-skills/src/tools
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool, type InferArgs, type ParameterSchemaSpec, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { sessionDeclaresYxspecProcess } from '@deepseek-ai/dsh-yxspec/project'
import { JSON_TOOL_OUTPUT } from '@deepseek-ai/dsh-yxspec/tool-output'
import type {} from '@deepseek-ai/dsh-working-directory'
import type {} from '@deepseek-ai/dsh-workspace'
import type { ScriptContext, ScriptResult } from './types.ts'
import * as fixLoop from './scripts/fix-loop.ts'
import * as buildFixContext from './scripts/build-fix-context.ts'
import * as versionState from './scripts/version-state.ts'
import * as versionBumpMacro from './scripts/version-bump-macro.ts'
import * as releasePack from './scripts/release-pack.ts'
import * as versionPromoteMacro from './scripts/version-promote-macro.ts'
import * as versionMacroSync from './scripts/version-macro-sync.ts'
import * as tagBsp from './scripts/tag-bsp.ts'
import * as stateWriteback from './scripts/state-writeback.ts'
import * as misra from './scripts/misra.ts'
import * as issueParser from './scripts/issue-parser.ts'
import * as runner from './scripts/runner.ts'
import * as translator from './scripts/translator.ts'
import * as briefCheck from './scripts/brief-check.ts'
import * as collectCheck from './scripts/collect-check.ts'
import * as depScan from './scripts/dep-scan.ts'
import * as gateCheck from './scripts/gate-check.ts'
import * as renderPrompt from './scripts/render-prompt.ts'
import * as reportCheck from './scripts/report-check.ts'
import * as scenarioCheck from './scripts/scenario-check.ts'
import * as scopeScan from './scripts/scope-scan.ts'
import * as utReport from './scripts/ut-report.ts'

/** Contract every converted coding-skill CLI module implements. */
export interface CodingScriptModule<S extends ParameterSchemaSpec = ParameterSchemaSpec> {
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
 * Register one coding-skill operation as a host tool.
 * @param ctx - registrant context.
 * @param when - activation condition.
 * @param name - tool name.
 * @param module - converted script module.
 */
function registerCodingTool<S extends ParameterSchemaSpec>(
  ctx: Context,
  when: (context: { agent: Agent }) => boolean,
  name: string,
  module: CodingScriptModule<S>,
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
 * Register every coding-skill tool on the context.
 * @param ctx - the registrant context.
 */
export function registerCodingTools(ctx: Context): void {
  const when = whenYxspecProject(ctx)
  registerCodingTool(ctx, when, 'yxspec_fix_loop', fixLoop)
  registerCodingTool(ctx, when, 'yxspec_build_fix_context', buildFixContext)
  registerCodingTool(ctx, when, 'yxspec_version_state', versionState)
  registerCodingTool(ctx, when, 'yxspec_version_bump_macro', versionBumpMacro)
  registerCodingTool(ctx, when, 'yxspec_release_pack', releasePack)
  registerCodingTool(ctx, when, 'yxspec_version_promote_macro', versionPromoteMacro)
  registerCodingTool(ctx, when, 'yxspec_version_macro_sync', versionMacroSync)
  registerCodingTool(ctx, when, 'yxspec_tag_bsp', tagBsp)
  registerCodingTool(ctx, when, 'yxspec_state_writeback', stateWriteback)
  registerCodingTool(ctx, when, 'yxspec_misra', misra)
  registerCodingTool(ctx, when, 'yxspec_issue_parser', issueParser)
  registerCodingTool(ctx, when, 'yxspec_runner', runner)
  registerCodingTool(ctx, when, 'yxspec_translator', translator)
  registerCodingTool(ctx, when, 'yxspec_brief_check', briefCheck)
  registerCodingTool(ctx, when, 'yxspec_collect_check', collectCheck)
  registerCodingTool(ctx, when, 'yxspec_dep_scan', depScan)
  registerCodingTool(ctx, when, 'yxspec_gate_check', gateCheck)
  registerCodingTool(ctx, when, 'yxspec_render_prompt', renderPrompt)
  registerCodingTool(ctx, when, 'yxspec_report_check', reportCheck)
  registerCodingTool(ctx, when, 'yxspec_scenario_check', scenarioCheck)
  registerCodingTool(ctx, when, 'yxspec_scope_scan', scopeScan)
  registerCodingTool(ctx, when, 'yxspec_ut_report', utReport)
}
