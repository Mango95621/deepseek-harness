/**
 * Tool registrations for the UIUE parse operations.
 * @module @deepseek-ai/dsh-yxspec-uiue-parse/tools
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool, type InferArgs, type ParameterSchemaSpec, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { sessionDeclaresYxspecProcess } from '@deepseek-ai/dsh-yxspec/project'
import { JSON_TOOL_OUTPUT } from '@deepseek-ai/dsh-yxspec/tool-output'
import type {} from '@deepseek-ai/dsh-working-directory'
import type {} from '@deepseek-ai/dsh-workspace'
import type { ScriptContext, ScriptResult } from './scripts/types.ts'
import * as mgIndexRebuild from './scripts/mg-index-rebuild.ts'
import * as mgRenameApply from './scripts/mg-rename-apply.ts'
import * as mgDomainDoc from './scripts/mg-domain-doc.ts'
import * as uiueRebuild from './scripts/uiue-rebuild.ts'
import * as mgFinalAudit from './scripts/mg-final-audit.ts'
import * as mgUiueComplete from './scripts/mg-uiue-complete.ts'
import * as mgVerifyUi from './scripts/mg-verify-ui.ts'
import * as mgCheckcomplete from './scripts/mg-checkcomplete.ts'
import * as mgRecheck from './scripts/mg-recheck.ts'
import * as mgDocNormalize from './scripts/mg-doc-normalize.ts'
import * as mgDocSync from './scripts/mg-doc-sync.ts'
import * as mgFixCoords from './scripts/mg-fix-coords.ts'
import * as mgFixResidue from './scripts/mg-fix-residue.ts'
import * as uiueNnName from './scripts/uiue-nn-name.ts'
import * as mgVerifyLive from './scripts/mg-verify-live.ts'
import * as mgExportApi from './scripts/mg-export-api.ts'
import * as mgEnumPrefixTree from './scripts/mg-enum-prefix-tree.ts'
import * as mgTopoCheck from './scripts/mg-topo-check.ts'
import * as mgTopoFix from './scripts/mg-topo-fix.ts'
import * as namingNnName from './scripts/naming-nn-name.ts'
import * as topologyQaOneToOne from './scripts/topology-qa-one-to-one.ts'
import * as reconcileCountDiff from './scripts/reconcile-count-diff.ts'
import * as readinessStateCard from './scripts/readiness-state-card.ts'
import * as corpusUiRebuild from './scripts/corpus-ui-rebuild.ts'
import * as cdpBrowser from './scripts/cdp-browser.ts'
import * as credentialPatLink from './scripts/credential-pat-link.ts'
import * as fontNoteBackfill from './scripts/font-note-backfill.ts'
import * as gatecheckToolchain from './scripts/gatecheck-toolchain.ts'
import * as mgExportVariants from './scripts/mg-export-variants.ts'
import * as mgPurgeHidden from './scripts/mg-purge-hidden.ts'
import * as migrateZhDirs from './scripts/migrate-zh-dirs.ts'
import * as noteJoin from './scripts/note-join.ts'
import * as parsedSupplement from './scripts/parsed-supplement.ts'
import * as supplementReverseCheck from './scripts/supplement-reverse-check.ts'
import * as supplementApply from './scripts/supplement-apply.ts'
import * as ueCoverageReport from './scripts/ue-coverage-report.ts'
import * as ueSlimMigrate from './scripts/ue-slim-migrate.ts'
import * as ueVariantAssetCoverage from './scripts/ue-variant-asset-coverage.ts'
import * as ueWaveAccept from './scripts/ue-wave-accept.ts'
import * as uiueVnextBuild from './scripts/uiue-vnext-build.ts'
import * as variantsLink from './scripts/variants-link.ts'

/** Contract every converted UIUE parse script module implements. */
export interface UiueScriptModule<S extends ParameterSchemaSpec = ParameterSchemaSpec> {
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
 * Register one converted script as a host tool.
 * @param ctx - registrant context.
 * @param when - activation condition.
 * @param name - tool name.
 * @param module - converted script module.
 */
function registerScriptTool<S extends ParameterSchemaSpec>(
  ctx: Context,
  when: (context: { agent: Agent }) => boolean,
  name: string,
  module: UiueScriptModule<S>,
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
 * Register every UIUE parse tool on the context.
 * @param ctx - the registrant context.
 */
export function registerUiueTools(ctx: Context): void {
  const when = whenYxspecProject(ctx)
  registerScriptTool(ctx, when, 'uiue_index_rebuild', mgIndexRebuild)
  registerScriptTool(ctx, when, 'uiue_rename_apply', mgRenameApply)
  registerScriptTool(ctx, when, 'uiue_domain_doc', mgDomainDoc)
  registerScriptTool(ctx, when, 'uiue_rebuild_ui', uiueRebuild)
  registerScriptTool(ctx, when, 'uiue_final_audit', mgFinalAudit)
  registerScriptTool(ctx, when, 'uiue_complete', mgUiueComplete)
  registerScriptTool(ctx, when, 'uiue_verify_ui', mgVerifyUi)
  registerScriptTool(ctx, when, 'uiue_check_complete', mgCheckcomplete)
  registerScriptTool(ctx, when, 'uiue_recheck', mgRecheck)
  registerScriptTool(ctx, when, 'uiue_doc_normalize', mgDocNormalize)
  registerScriptTool(ctx, when, 'uiue_doc_sync', mgDocSync)
  registerScriptTool(ctx, when, 'uiue_fix_coords', mgFixCoords)
  registerScriptTool(ctx, when, 'uiue_fix_residue', mgFixResidue)
  registerScriptTool(ctx, when, 'uiue_nn_name', uiueNnName)
  registerScriptTool(ctx, when, 'uiue_naming', namingNnName)
  registerScriptTool(ctx, when, 'uiue_topo_qa', topologyQaOneToOne)
  registerScriptTool(ctx, when, 'uiue_reconcile', reconcileCountDiff)
  registerScriptTool(ctx, when, 'uiue_state_card', readinessStateCard)
  registerScriptTool(ctx, when, 'uiue_corpus_rebuild', corpusUiRebuild)
  registerScriptTool(ctx, when, 'uiue_verify_live', mgVerifyLive)
  registerScriptTool(ctx, when, 'uiue_export_api', mgExportApi)
  registerScriptTool(ctx, when, 'uiue_enum_prefix_tree', mgEnumPrefixTree)
  registerScriptTool(ctx, when, 'uiue_topo_check', mgTopoCheck)
  registerScriptTool(ctx, when, 'uiue_topo_fix', mgTopoFix)
  registerScriptTool(ctx, when, 'uiue_cdp_browser', cdpBrowser)
  registerScriptTool(ctx, when, 'uiue_credential_pat_link', credentialPatLink)
  registerScriptTool(ctx, when, 'uiue_font_note_backfill', fontNoteBackfill)
  registerScriptTool(ctx, when, 'uiue_gatecheck_toolchain', gatecheckToolchain)
  registerScriptTool(ctx, when, 'uiue_export_variants', mgExportVariants)
  registerScriptTool(ctx, when, 'uiue_purge_hidden', mgPurgeHidden)
  registerScriptTool(ctx, when, 'uiue_migrate_zh_dirs', migrateZhDirs)
  registerScriptTool(ctx, when, 'uiue_note_join', noteJoin)
  registerScriptTool(ctx, when, 'uiue_parsed_supplement', parsedSupplement)
  registerScriptTool(ctx, when, 'uiue_supplement_reverse_check', supplementReverseCheck)
  registerScriptTool(ctx, when, 'uiue_supplement_apply', supplementApply)
  registerScriptTool(ctx, when, 'uiue_ue_coverage_report', ueCoverageReport)
  registerScriptTool(ctx, when, 'uiue_ue_slim_migrate', ueSlimMigrate)
  registerScriptTool(ctx, when, 'uiue_ue_variant_asset_coverage', ueVariantAssetCoverage)
  registerScriptTool(ctx, when, 'uiue_ue_wave_accept', ueWaveAccept)
  registerScriptTool(ctx, when, 'uiue_vnext_build', uiueVnextBuild)
  registerScriptTool(ctx, when, 'uiue_variants_link', variantsLink)
}
