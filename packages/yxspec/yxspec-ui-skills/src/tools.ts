/**
 * Tool registrations for the YXSpec UI-toolchain skills.
 * @module @deepseek-ai/dsh-yxspec-ui-skills/src/tools
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool, type InferArgs, type ParameterSchemaSpec, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { sessionDeclaresYxspecProcess } from '@deepseek-ai/dsh-yxspec/project'
import { JSON_TOOL_OUTPUT } from '@deepseek-ai/dsh-yxspec/tool-output'
import type {} from '@deepseek-ai/dsh-working-directory'
import type {} from '@deepseek-ai/dsh-workspace'
import type { ScriptContext, ScriptResult } from './types.ts'
import * as AssetImportMcp from './scripts/asset-import-mcp.ts'
import * as AssetDedupCluster from './scripts/asset-dedup-cluster.ts'
import * as AssetDedupCross from './scripts/asset-dedup-cross.ts'
import * as AssetDedupPlan from './scripts/asset-dedup-plan.ts'
import * as AssetDedupScan from './scripts/asset-dedup-scan.ts'
import * as AssetDedupUsage from './scripts/asset-dedup-usage.ts'
import * as AssetIndexRegen from './scripts/asset-index-regen.ts'
import * as BulkV4 from './scripts/bulk-v4.ts'
import * as CoverageGapAudit from './scripts/coverage-gap-audit.ts'
import * as DedupLibraryChain from './scripts/dedup-library-chain.ts'
import * as DocgateHardGates from './scripts/docgate-hard-gates.ts'
import * as DocgenManifestIo from './scripts/docgen-manifest-io.ts'
import * as DocverifyUiue from './scripts/docverify-uiue.ts'
import * as ElementAuditFiveChecks from './scripts/element-audit-five-checks.ts'
import * as ElementGeometryAudit from './scripts/element-geometry-audit.ts'
import * as ElementOffsetAudit from './scripts/element-offset-audit.ts'
import * as GenMappingTable from './scripts/gen-mapping-table.ts'
import * as GenTransitionIndex from './scripts/gen-transition-index.ts'
import * as GenUiLvglHandoff from './scripts/gen-ui-lvgl-handoff.ts'
import * as GenUiMd from './scripts/gen-ui-md.ts'
import * as InkDiff from './scripts/ink-diff.ts'
import * as MappingTableGen from './scripts/mapping-table-gen.ts'
import * as McpImportRecord from './scripts/mcp-import-record.ts'
import * as PageBuildMcpBatch from './scripts/page-build-mcp-batch.ts'
import * as PageBuildRecord from './scripts/page-build-record.ts'
import * as RebuildV4 from './scripts/rebuild-v4.ts'
import * as RedundancyAudit from './scripts/redundancy-audit.ts'
import * as RenderDiffComposite from './scripts/render-diff-composite.ts'
import * as ScreenDedup from './scripts/screen-dedup.ts'
import * as StageMastergoAssets from './scripts/stage-mastergo-assets.ts'
import * as StagingMastergo from './scripts/staging-mastergo.ts'
import * as StateVisibilityAudit from './scripts/state-visibility-audit.ts'
import * as UiueGate from './scripts/uiue-gate.ts'
import * as UiueGateScan from './scripts/uiue-gate-scan.ts'
import * as UiueVerify from './scripts/uiue-verify.ts'
import * as VerifyRender from './scripts/verify-render.ts'
import * as AutotuneClosedLoop from './scripts/autotune-closed-loop.ts'
import * as SpecgenMultiChannel from './scripts/specgen-multi-channel.ts'
import * as UiPosDetect from './scripts/ui-pos-detect.ts'
import * as UiPosDiff from './scripts/ui-pos-diff.ts'
import * as UiPosFix from './scripts/ui-pos-fix.ts'
import * as UiPosSpec from './scripts/ui-pos-spec.ts'

/** Contract every converted UI-toolchain CLI module implements. */
export interface UiSkillModule<S extends ParameterSchemaSpec = ParameterSchemaSpec> {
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
 * Register one UI-skill operation as a host tool.
 * @param ctx - registrant context.
 * @param when - activation condition.
 * @param name - tool name.
 * @param module - converted script module.
 */
function registerUiTool<S extends ParameterSchemaSpec>(
  ctx: Context,
  when: (context: { agent: Agent }) => boolean,
  name: string,
  module: UiSkillModule<S>,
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
 * Register every UI-toolchain skill tool on the context.
 * @param ctx - the registrant context.
 */
export function registerUiSkillsTools(ctx: Context): void {
  const when = whenYxspecProject(ctx)
  registerUiTool(ctx, when, 'yxspec_mastergo_asset_import_mcp', AssetImportMcp)
  registerUiTool(ctx, when, 'yxspec_mastergo_asset_dedup_cluster', AssetDedupCluster)
  registerUiTool(ctx, when, 'yxspec_mastergo_asset_dedup_cross', AssetDedupCross)
  registerUiTool(ctx, when, 'yxspec_mastergo_asset_dedup_plan', AssetDedupPlan)
  registerUiTool(ctx, when, 'yxspec_mastergo_asset_dedup_scan', AssetDedupScan)
  registerUiTool(ctx, when, 'yxspec_mastergo_asset_dedup_usage', AssetDedupUsage)
  registerUiTool(ctx, when, 'yxspec_mastergo_asset_index_regen', AssetIndexRegen)
  registerUiTool(ctx, when, 'yxspec_mastergo_bulk_v4', BulkV4)
  registerUiTool(ctx, when, 'yxspec_mastergo_coverage_gap_audit', CoverageGapAudit)
  registerUiTool(ctx, when, 'yxspec_mastergo_dedup_library_chain', DedupLibraryChain)
  registerUiTool(ctx, when, 'yxspec_mastergo_docgate_hard_gates', DocgateHardGates)
  registerUiTool(ctx, when, 'yxspec_mastergo_docgen_manifest_io', DocgenManifestIo)
  registerUiTool(ctx, when, 'yxspec_mastergo_docverify_uiue', DocverifyUiue)
  registerUiTool(ctx, when, 'yxspec_mastergo_element_audit_five_checks', ElementAuditFiveChecks)
  registerUiTool(ctx, when, 'yxspec_mastergo_element_geometry_audit', ElementGeometryAudit)
  registerUiTool(ctx, when, 'yxspec_mastergo_element_offset_audit', ElementOffsetAudit)
  registerUiTool(ctx, when, 'yxspec_mastergo_gen_mapping_table', GenMappingTable)
  registerUiTool(ctx, when, 'yxspec_mastergo_gen_transition_index', GenTransitionIndex)
  registerUiTool(ctx, when, 'yxspec_mastergo_gen_ui_lvgl_handoff', GenUiLvglHandoff)
  registerUiTool(ctx, when, 'yxspec_mastergo_gen_ui_md', GenUiMd)
  registerUiTool(ctx, when, 'yxspec_mastergo_ink_diff', InkDiff)
  registerUiTool(ctx, when, 'yxspec_mastergo_mapping_table_gen', MappingTableGen)
  registerUiTool(ctx, when, 'yxspec_mastergo_mcp_import_record', McpImportRecord)
  registerUiTool(ctx, when, 'yxspec_mastergo_page_build_mcp_batch', PageBuildMcpBatch)
  registerUiTool(ctx, when, 'yxspec_mastergo_page_build_record', PageBuildRecord)
  registerUiTool(ctx, when, 'yxspec_mastergo_rebuild_v4', RebuildV4)
  registerUiTool(ctx, when, 'yxspec_mastergo_redundancy_audit', RedundancyAudit)
  registerUiTool(ctx, when, 'yxspec_mastergo_render_diff_composite', RenderDiffComposite)
  registerUiTool(ctx, when, 'yxspec_mastergo_screen_dedup', ScreenDedup)
  registerUiTool(ctx, when, 'yxspec_mastergo_stage_mastergo_assets', StageMastergoAssets)
  registerUiTool(ctx, when, 'yxspec_mastergo_staging_mastergo', StagingMastergo)
  registerUiTool(ctx, when, 'yxspec_mastergo_state_visibility_audit', StateVisibilityAudit)
  registerUiTool(ctx, when, 'yxspec_mastergo_uiue_gate', UiueGate)
  registerUiTool(ctx, when, 'yxspec_mastergo_uiue_gate_scan', UiueGateScan)
  registerUiTool(ctx, when, 'yxspec_mastergo_uiue_verify', UiueVerify)
  registerUiTool(ctx, when, 'yxspec_mastergo_verify_render', VerifyRender)
  registerUiTool(ctx, when, 'yxspec_autotune_closed_loop', AutotuneClosedLoop)
  registerUiTool(ctx, when, 'yxspec_autotune_specgen_multi_channel', SpecgenMultiChannel)
  registerUiTool(ctx, when, 'yxspec_autotune_ui_pos_detect', UiPosDetect)
  registerUiTool(ctx, when, 'yxspec_autotune_ui_pos_diff', UiPosDiff)
  registerUiTool(ctx, when, 'yxspec_autotune_ui_pos_fix', UiPosFix)
  registerUiTool(ctx, when, 'yxspec_autotune_ui_pos_spec', UiPosSpec)
}
