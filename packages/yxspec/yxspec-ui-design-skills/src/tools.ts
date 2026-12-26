/**
 * Tool registrations for the YXSpec yxspec-ui-design-skills package.
 * @module @deepseek-ai/dsh-yxspec-ui-design-skills/src/tools
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool, type InferArgs, type ParameterSchemaSpec, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { sessionDeclaresYxspecProcess } from '@deepseek-ai/dsh-yxspec/project'
import { JSON_TOOL_OUTPUT } from '@deepseek-ai/dsh-yxspec/tool-output'
import type {} from '@deepseek-ai/dsh-working-directory'
import type {} from '@deepseek-ai/dsh-workspace'
import type { ScriptContext, ScriptResult } from './types.ts'
import * as ScriptsLvglProDesignReplicaApproxIngest from './scripts/lvgl-pro-design-replica/approx-ingest.ts'
import * as ScriptsLvglProDesignReplicaContactSheet from './scripts/lvgl-pro-design-replica/contact-sheet.ts'
import * as ScriptsLvglProDesignReplicaDiffregions from './scripts/lvgl-pro-design-replica/diffregions.ts'
import * as ScriptsLvglProDesignReplicaDownscale2x from './scripts/lvgl-pro-design-replica/downscale-2x.ts'
import * as ScriptsLvglProDesignReplicaFindImage from './scripts/lvgl-pro-design-replica/find-image.ts'
import * as ScriptsLvglProDesignReplicaInkBoxes from './scripts/lvgl-pro-design-replica/ink-boxes.ts'
import * as ScriptsLvglProDesignReplicaLabelFit from './scripts/lvgl-pro-design-replica/label-fit.ts'
import * as ScriptsLvglProDesignReplicaNormalizeSlices from './scripts/lvgl-pro-design-replica/normalize-slices.ts'
import * as ScriptsLvglProDesignReplicaPostfixSemanticNames from './scripts/lvgl-pro-design-replica/postfix-semantic-names.ts'
import * as ScriptsLvglProDesignReplicaRefcheck from './scripts/lvgl-pro-design-replica/refcheck.ts'
import * as ScriptsUiAssetDedupeDedupe from './scripts/ui-asset-dedupe/dedupe.ts'
import * as ScriptsUiFamilyFamily from './scripts/ui-family/family.ts'
import * as ScriptsUiLvglBindingRegistryAnchor from './scripts/ui-lvgl/binding-registry-anchor.ts'
import * as ScriptsUiLvglFreshnessStaleReport from './scripts/ui-lvgl/freshness-stale-report.ts'
import * as ScriptsUiLvglGatecheckNineGates from './scripts/ui-lvgl/gatecheck-nine-gates.ts'
import * as ScriptsUiLvglMatchEvidence from './scripts/ui-lvgl/match-evidence.ts'
import * as ScriptsUiLvglProbeDesignerCaps from './scripts/ui-lvgl/probe-designer-caps.ts'
import * as ScriptsUiLvglTriggersExtract from './scripts/ui-lvgl/triggers-extract.ts'
import * as ScriptsUiVisualBoard from './scripts/ui-visual/board.ts'
import * as ScriptsUiVisualEezProject from './scripts/ui-visual/eez-project.ts'
import * as ScriptsUiVisualSimulator from './scripts/ui-visual/simulator.ts'

/** Contract every converted package CLI module implements. */
export interface PkgSkillModule<S extends ParameterSchemaSpec = ParameterSchemaSpec> {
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
 * Register one converted operation as a host tool.
 * @param ctx - registrant context.
 * @param when - activation condition.
 * @param name - tool name.
 * @param module - converted script module.
 */
function registerPkgTool<S extends ParameterSchemaSpec>(
  ctx: Context,
  when: (context: { agent: Agent }) => boolean,
  name: string,
  module: PkgSkillModule<S>,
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
 * Register every converted tool on the context.
 * @param ctx - the registrant context.
 */
export function registerYxspecUiDesignSkillsTools(ctx: Context): void {
  const when = whenYxspecProject(ctx)
  registerPkgTool(ctx, when, 'yxspec_ui_design_approx_ingest', ScriptsLvglProDesignReplicaApproxIngest)
  registerPkgTool(ctx, when, 'yxspec_ui_design_contact_sheet', ScriptsLvglProDesignReplicaContactSheet)
  registerPkgTool(ctx, when, 'yxspec_ui_design_diffregions', ScriptsLvglProDesignReplicaDiffregions)
  registerPkgTool(ctx, when, 'yxspec_ui_design_downscale_2x', ScriptsLvglProDesignReplicaDownscale2x)
  registerPkgTool(ctx, when, 'yxspec_ui_design_find_image', ScriptsLvglProDesignReplicaFindImage)
  registerPkgTool(ctx, when, 'yxspec_ui_design_ink_boxes', ScriptsLvglProDesignReplicaInkBoxes)
  registerPkgTool(ctx, when, 'yxspec_ui_design_label_fit', ScriptsLvglProDesignReplicaLabelFit)
  registerPkgTool(ctx, when, 'yxspec_ui_design_normalize_slices', ScriptsLvglProDesignReplicaNormalizeSlices)
  registerPkgTool(ctx, when, 'yxspec_ui_design_postfix_semantic_names', ScriptsLvglProDesignReplicaPostfixSemanticNames)
  registerPkgTool(ctx, when, 'yxspec_ui_design_refcheck', ScriptsLvglProDesignReplicaRefcheck)
  registerPkgTool(ctx, when, 'yxspec_ui_design_dedupe', ScriptsUiAssetDedupeDedupe)
  registerPkgTool(ctx, when, 'yxspec_ui_design_family', ScriptsUiFamilyFamily)
  registerPkgTool(ctx, when, 'yxspec_ui_design_binding_registry_anchor', ScriptsUiLvglBindingRegistryAnchor)
  registerPkgTool(ctx, when, 'yxspec_ui_design_freshness_stale_report', ScriptsUiLvglFreshnessStaleReport)
  registerPkgTool(ctx, when, 'yxspec_ui_design_gatecheck_nine_gates', ScriptsUiLvglGatecheckNineGates)
  registerPkgTool(ctx, when, 'yxspec_ui_design_match_evidence', ScriptsUiLvglMatchEvidence)
  registerPkgTool(ctx, when, 'yxspec_ui_design_probe_designer_caps', ScriptsUiLvglProbeDesignerCaps)
  registerPkgTool(ctx, when, 'yxspec_ui_design_triggers_extract', ScriptsUiLvglTriggersExtract)
  registerPkgTool(ctx, when, 'yxspec_ui_design_board', ScriptsUiVisualBoard)
  registerPkgTool(ctx, when, 'yxspec_ui_design_eez_project', ScriptsUiVisualEezProject)
  registerPkgTool(ctx, when, 'yxspec_ui_design_simulator', ScriptsUiVisualSimulator)
}
