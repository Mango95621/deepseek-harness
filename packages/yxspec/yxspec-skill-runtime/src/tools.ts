/**
 * Tool registrations for the shared YXSpec skill runtime.
 * @module @deepseek-ai/dsh-yxspec-skill-runtime/src/tools
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool, type InferArgs, type ParameterSchemaSpec, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { sessionDeclaresYxspecProcess } from '@deepseek-ai/dsh-yxspec/project'
import { JSON_TOOL_OUTPUT } from '@deepseek-ai/dsh-yxspec/tool-output'
import type {} from '@deepseek-ai/dsh-working-directory'
import type {} from '@deepseek-ai/dsh-workspace'
import type { ScriptContext, ScriptResult } from './types.ts'
import * as ledgerStep from './protocol/ledger-step.ts'
import * as ledgerCommand from './protocol/ledger-command.ts'
import * as ledgerReport from './protocol/ledger-report.ts'
import * as snapshotCheckpoint from './protocol/snapshot-checkpoint.ts'
import * as faultRecord from './protocol/fault-record.ts'
import * as faultReport from './protocol/fault-report.ts'
import * as skillInject from './protocol/inject.ts'

/** Contract every converted skill-runtime module implements. */
export interface SkillRuntimeModule<S extends ParameterSchemaSpec = ParameterSchemaSpec> {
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
 * Register one runtime operation as a host tool.
 * @param ctx - registrant context.
 * @param when - activation condition.
 * @param name - tool name.
 * @param module - converted runtime module.
 */
function registerRuntimeTool<S extends ParameterSchemaSpec>(
  ctx: Context,
  when: (context: { agent: Agent }) => boolean,
  name: string,
  module: SkillRuntimeModule<S>,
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
 * Register every shared skill-runtime tool on the context.
 * @param ctx - the registrant context.
 */
export function registerSkillRuntimeTools(ctx: Context): void {
  const when = whenYxspecProject(ctx)
  registerRuntimeTool(ctx, when, 'yxspec_ledger_step', ledgerStep)
  registerRuntimeTool(ctx, when, 'yxspec_ledger_command', ledgerCommand)
  registerRuntimeTool(ctx, when, 'yxspec_ledger_report', ledgerReport)
  registerRuntimeTool(ctx, when, 'yxspec_snapshot_checkpoint', snapshotCheckpoint)
  registerRuntimeTool(ctx, when, 'yxspec_fault_record', faultRecord)
  registerRuntimeTool(ctx, when, 'yxspec_fault_report', faultReport)
  registerRuntimeTool(ctx, when, 'yxspec_skill_inject', skillInject)
}
