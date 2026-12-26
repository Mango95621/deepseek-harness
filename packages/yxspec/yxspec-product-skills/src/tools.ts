/**
 * Tool registrations for the YXSpec yxspec-product-skills package.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/tools
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool, type InferArgs, type ParameterSchemaSpec, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { sessionDeclaresYxspecProcess } from '@deepseek-ai/dsh-yxspec/project'
import { JSON_TOOL_OUTPUT } from '@deepseek-ai/dsh-yxspec/tool-output'
import type {} from '@deepseek-ai/dsh-working-directory'
import type {} from '@deepseek-ai/dsh-workspace'
import type { ScriptContext, ScriptResult } from './types.ts'
import * as CoreScanChanges from './core/scan-changes.ts'
import * as ScriptsChangeCrdocAssemble from './scripts/change/crdoc-assemble.ts'
import * as ScriptsChangeDiffRuleBased from './scripts/change/diff-rule-based.ts'
import * as ScriptsChangeIndexRebuild from './scripts/change/index-rebuild.ts'
import * as ScriptsChangeInferCascade from './scripts/change/infer-cascade.ts'
import * as ScriptsChangeStubPerStage from './scripts/change/stub-per-stage.ts'
import * as ScriptsClarifyApplyBack from './scripts/clarify/apply-back.ts'
import * as ScriptsClarifyExportDecisions from './scripts/clarify/export-decisions.ts'
import * as ScriptsClarifyGenRules from './scripts/clarify/gen-rules.ts'
import * as ScriptsClarifyImportBatch from './scripts/clarify/import-batch.ts'
import * as ScriptsClarifyIngestClq from './scripts/clarify/ingest-clq.ts'
import * as ScriptsClarifyLogGen from './scripts/clarify/log-gen.ts'
import * as ScriptsClarifyTemplateGen from './scripts/clarify/template-gen.ts'
import * as ScriptsFeedbackCreateUfRegister from './scripts/feedback/create-uf-register.ts'
import * as ScriptsFeedbackFeedbackOps from './scripts/feedback/feedback-ops.ts'
import * as ScriptsFeedbackFixDispatchScopedSubagent from './scripts/feedback/fix-dispatch-scoped-subagent.ts'
import * as ScriptsFeedbackVerifyCloseScopedSubagent from './scripts/feedback/verify-close-scoped-subagent.ts'
import * as ScriptsFlowMigrationAssetsPrdConfig from './scripts/flow-migration-assets/prd-config.ts'
import * as ScriptsFlowMigrationAssetsPrdCoverage from './scripts/flow-migration-assets/prd-coverage.ts'
import * as ScriptsFlowMigrationAssetsPrdLease from './scripts/flow-migration-assets/prd-lease.ts'
import * as ScriptsFlowMigrationAssetsPrdRetry from './scripts/flow-migration-assets/prd-retry.ts'
import * as ScriptsFlowMigrationAssetsPrdSignoff from './scripts/flow-migration-assets/prd-signoff.ts'
import * as ScriptsFlowMigrationAssetsPrdState from './scripts/flow-migration-assets/prd-state.ts'
import * as ScriptsFlowMigrationAssetsPrdWatchdog from './scripts/flow-migration-assets/prd-watchdog.ts'
import * as ScriptsFlowMigrationAssetsUtReport from './scripts/flow-migration-assets/ut-report.ts'
import * as ScriptsFlowMigrationHashBaseline from './scripts/flow-migration/hash-baseline.ts'
import * as ScriptsFlowMigrationValidateMigrationPackage from './scripts/flow-migration/validate-migration-package.ts'
import * as ScriptsInitScanManifestCopyNative from './scripts/init-scan-manifest/copy-native.ts'
import * as ScriptsInitScanManifestManifestScan from './scripts/init-scan-manifest/manifest-scan.ts'
import * as ScriptsInitScanManifestSummaryGen from './scripts/init-scan-manifest/summary-gen.ts'
import * as ScriptsInitAudioIndex from './scripts/init/audio-index.ts'
import * as ScriptsInitBucketVolumeGreedy from './scripts/init/bucket-volume-greedy.ts'
import * as ScriptsInitCopyNative from './scripts/init/copy-native.ts'
import * as ScriptsInitDispatchSlidingWindow from './scripts/init/dispatch-sliding-window.ts'
import * as ScriptsInitManifestScan from './scripts/init/manifest-scan.ts'
import * as ScriptsInitMergeAmb from './scripts/init/merge-amb.ts'
import * as ScriptsInitSummaryGen from './scripts/init/summary-gen.ts'
import * as ScriptsPrdAnalysisConfigCompleteness from './scripts/prd-analysis/config-completeness.ts'
import * as ScriptsPrdAnalysisPipeline from './scripts/prd-analysis/pipeline.ts'
import * as ScriptsPrdAnalysisPreExtractGapScan from './scripts/prd-analysis/pre-extract-gap-scan.ts'
import * as ScriptsPrdAnalysisRecallCheck from './scripts/prd-analysis/recall-check.ts'
import * as ScriptsProductMigrateYxspecToProduct from './scripts/product-migrate/yxspec-to-product.ts'
import * as ScriptsReviewPlanLint from './scripts/review/plan-lint.ts'
import * as ScriptsReviewStageRouterMatrix from './scripts/review/stage-router-matrix.ts'
import * as ScriptsReviewVerdictAuto from './scripts/review/verdict-auto.ts'
import * as ScriptsSysAnalysisBatchingDomainGreedy from './scripts/sys-analysis/batching-domain-greedy.ts'
import * as ScriptsSysAnalysisImpactStubRefill from './scripts/sys-analysis/impact-stub-refill.ts'
import * as ScriptsSysAnalysisQualityCrossPhase from './scripts/sys-analysis/quality-cross-phase.ts'
import * as ScriptsSysArchArchWorkerSingleWorker from './scripts/sys-arch/arch-worker-single-worker.ts'
import * as ScriptsSysArchBriefConsolidated from './scripts/sys-arch/brief-consolidated.ts'
import * as ScriptsSysArchImpactStubRefill from './scripts/sys-arch/impact-stub-refill.ts'
import * as ScriptsSysArchQualityGateFourState from './scripts/sys-arch/quality-gate-four-state.ts'
import * as ScriptsSysClarifyAnswerCollect from './scripts/sys-clarify/answer-collect.ts'
import * as ScriptsSysClarifyBindingConsolidate from './scripts/sys-clarify/binding-consolidate.ts'
import * as ScriptsSysClarifyMatrixThreePhase from './scripts/sys-clarify/matrix-three-phase.ts'
import * as ScriptsSysClarifyRenderPrompt from './scripts/sys-clarify/render-prompt.ts'
import * as ScriptsSysClarifyRulesParityCheck from './scripts/sys-clarify/rules-parity-check.ts'
import * as ScriptsSysClarifyWritebackPrdIndex from './scripts/sys-clarify/writeback-prd-index.ts'
import * as ScriptsUpstreamFeedbackCandidateBuild from './scripts/upstream-feedback/candidate-build.ts'
import * as ScriptsUpstreamFeedbackCauseClassify from './scripts/upstream-feedback/cause-classify.ts'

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
export function registerYxspecProductSkillsTools(ctx: Context): void {
  const when = whenYxspecProject(ctx)
  registerPkgTool(ctx, when, 'yxspec_product_scan_changes', CoreScanChanges)
  registerPkgTool(ctx, when, 'yxspec_product_crdoc_assemble', ScriptsChangeCrdocAssemble)
  registerPkgTool(ctx, when, 'yxspec_product_diff_rule_based', ScriptsChangeDiffRuleBased)
  registerPkgTool(ctx, when, 'yxspec_product_index_rebuild', ScriptsChangeIndexRebuild)
  registerPkgTool(ctx, when, 'yxspec_product_infer_cascade', ScriptsChangeInferCascade)
  registerPkgTool(ctx, when, 'yxspec_product_stub_per_stage', ScriptsChangeStubPerStage)
  registerPkgTool(ctx, when, 'yxspec_product_apply_back', ScriptsClarifyApplyBack)
  registerPkgTool(ctx, when, 'yxspec_product_export_decisions', ScriptsClarifyExportDecisions)
  registerPkgTool(ctx, when, 'yxspec_product_gen_rules', ScriptsClarifyGenRules)
  registerPkgTool(ctx, when, 'yxspec_product_import_batch', ScriptsClarifyImportBatch)
  registerPkgTool(ctx, when, 'yxspec_product_ingest_clq', ScriptsClarifyIngestClq)
  registerPkgTool(ctx, when, 'yxspec_product_log_gen', ScriptsClarifyLogGen)
  registerPkgTool(ctx, when, 'yxspec_product_template_gen', ScriptsClarifyTemplateGen)
  registerPkgTool(ctx, when, 'yxspec_product_create_uf_register', ScriptsFeedbackCreateUfRegister)
  registerPkgTool(ctx, when, 'yxspec_product_feedback_ops', ScriptsFeedbackFeedbackOps)
  registerPkgTool(ctx, when, 'yxspec_product_fix_dispatch_scoped_subagent', ScriptsFeedbackFixDispatchScopedSubagent)
  registerPkgTool(ctx, when, 'yxspec_product_verify_close_scoped_subagent', ScriptsFeedbackVerifyCloseScopedSubagent)
  registerPkgTool(ctx, when, 'yxspec_product_prd_config', ScriptsFlowMigrationAssetsPrdConfig)
  registerPkgTool(ctx, when, 'yxspec_product_prd_coverage', ScriptsFlowMigrationAssetsPrdCoverage)
  registerPkgTool(ctx, when, 'yxspec_product_prd_lease', ScriptsFlowMigrationAssetsPrdLease)
  registerPkgTool(ctx, when, 'yxspec_product_prd_retry', ScriptsFlowMigrationAssetsPrdRetry)
  registerPkgTool(ctx, when, 'yxspec_product_prd_signoff', ScriptsFlowMigrationAssetsPrdSignoff)
  registerPkgTool(ctx, when, 'yxspec_product_prd_state', ScriptsFlowMigrationAssetsPrdState)
  registerPkgTool(ctx, when, 'yxspec_product_prd_watchdog', ScriptsFlowMigrationAssetsPrdWatchdog)
  registerPkgTool(ctx, when, 'yxspec_product_ut_report', ScriptsFlowMigrationAssetsUtReport)
  registerPkgTool(ctx, when, 'yxspec_product_hash_baseline', ScriptsFlowMigrationHashBaseline)
  registerPkgTool(ctx, when, 'yxspec_product_validate_migration_package', ScriptsFlowMigrationValidateMigrationPackage)
  registerPkgTool(ctx, when, 'yxspec_product_init_scan_manifest_copy_native', ScriptsInitScanManifestCopyNative)
  registerPkgTool(ctx, when, 'yxspec_product_init_scan_manifest_manifest_scan', ScriptsInitScanManifestManifestScan)
  registerPkgTool(ctx, when, 'yxspec_product_init_scan_manifest_summary_gen', ScriptsInitScanManifestSummaryGen)
  registerPkgTool(ctx, when, 'yxspec_product_audio_index', ScriptsInitAudioIndex)
  registerPkgTool(ctx, when, 'yxspec_product_bucket_volume_greedy', ScriptsInitBucketVolumeGreedy)
  registerPkgTool(ctx, when, 'yxspec_product_init_copy_native', ScriptsInitCopyNative)
  registerPkgTool(ctx, when, 'yxspec_product_dispatch_sliding_window', ScriptsInitDispatchSlidingWindow)
  registerPkgTool(ctx, when, 'yxspec_product_init_manifest_scan', ScriptsInitManifestScan)
  registerPkgTool(ctx, when, 'yxspec_product_merge_amb', ScriptsInitMergeAmb)
  registerPkgTool(ctx, when, 'yxspec_product_init_summary_gen', ScriptsInitSummaryGen)
  registerPkgTool(ctx, when, 'yxspec_product_config_completeness', ScriptsPrdAnalysisConfigCompleteness)
  registerPkgTool(ctx, when, 'yxspec_product_pipeline', ScriptsPrdAnalysisPipeline)
  registerPkgTool(ctx, when, 'yxspec_product_pre_extract_gap_scan', ScriptsPrdAnalysisPreExtractGapScan)
  registerPkgTool(ctx, when, 'yxspec_product_recall_check', ScriptsPrdAnalysisRecallCheck)
  registerPkgTool(ctx, when, 'yxspec_product_yxspec_to_product', ScriptsProductMigrateYxspecToProduct)
  registerPkgTool(ctx, when, 'yxspec_product_plan_lint', ScriptsReviewPlanLint)
  registerPkgTool(ctx, when, 'yxspec_product_stage_router_matrix', ScriptsReviewStageRouterMatrix)
  registerPkgTool(ctx, when, 'yxspec_product_verdict_auto', ScriptsReviewVerdictAuto)
  registerPkgTool(ctx, when, 'yxspec_product_batching_domain_greedy', ScriptsSysAnalysisBatchingDomainGreedy)
  registerPkgTool(ctx, when, 'yxspec_product_sys_analysis_impact_stub_refill', ScriptsSysAnalysisImpactStubRefill)
  registerPkgTool(ctx, when, 'yxspec_product_quality_cross_phase', ScriptsSysAnalysisQualityCrossPhase)
  registerPkgTool(ctx, when, 'yxspec_product_arch_worker_single_worker', ScriptsSysArchArchWorkerSingleWorker)
  registerPkgTool(ctx, when, 'yxspec_product_brief_consolidated', ScriptsSysArchBriefConsolidated)
  registerPkgTool(ctx, when, 'yxspec_product_sys_arch_impact_stub_refill', ScriptsSysArchImpactStubRefill)
  registerPkgTool(ctx, when, 'yxspec_product_quality_gate_four_state', ScriptsSysArchQualityGateFourState)
  registerPkgTool(ctx, when, 'yxspec_product_answer_collect', ScriptsSysClarifyAnswerCollect)
  registerPkgTool(ctx, when, 'yxspec_product_binding_consolidate', ScriptsSysClarifyBindingConsolidate)
  registerPkgTool(ctx, when, 'yxspec_product_matrix_three_phase', ScriptsSysClarifyMatrixThreePhase)
  registerPkgTool(ctx, when, 'yxspec_product_render_prompt', ScriptsSysClarifyRenderPrompt)
  registerPkgTool(ctx, when, 'yxspec_product_rules_parity_check', ScriptsSysClarifyRulesParityCheck)
  registerPkgTool(ctx, when, 'yxspec_product_writeback_prd_index', ScriptsSysClarifyWritebackPrdIndex)
  registerPkgTool(ctx, when, 'yxspec_product_candidate_build', ScriptsUpstreamFeedbackCandidateBuild)
  registerPkgTool(ctx, when, 'yxspec_product_cause_classify', ScriptsUpstreamFeedbackCauseClassify)
}
