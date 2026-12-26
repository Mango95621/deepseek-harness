/**
 * Tool registrations for the YXSpec SWE skills.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/tools
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool, type InferArgs, type ParameterSchemaSpec, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { sessionDeclaresYxspecProcess } from '@deepseek-ai/dsh-yxspec/project'
import { JSON_TOOL_OUTPUT } from '@deepseek-ai/dsh-yxspec/tool-output'
import type {} from '@deepseek-ai/dsh-working-directory'
import type {} from '@deepseek-ai/dsh-workspace'
import type { ScriptContext, ScriptResult } from './types.ts'
import * as CoreCodingBatch from './core/coding-batch.ts'
import * as CoreCodingReview from './core/coding-review.ts'
import * as CoreGateCheck from './core/gate-check.ts'
import * as CoreImplicitCoverage from './core/implicit-coverage.ts'
import * as CorePipelineState from './core/pipeline-state.ts'
import * as CorePlanIo from './core/plan-io.ts'
import * as CoreProbeInterfaces from './core/probe-interfaces.ts'
import * as CoreProbeModuleState from './core/probe-module-state.ts'
import * as CoreProtocolExtractor from './core/protocol-extractor.ts'
import * as CoreResolveWorkspace from './core/resolve-workspace.ts'
import * as CoreScanArch from './core/scan-arch.ts'
import * as CoreScanChanges from './core/scan-changes.ts'
import * as CoreSharedFileGroups from './core/shared-file-groups.ts'
import * as CoreSrsLookup from './core/srs-lookup.ts'
import * as CoreSubmoduleCommit from './core/submodule-commit.ts'
import * as CoreTrackEnv from './core/track-env.ts'
import * as CoreTransition from './core/transition.ts'
import * as CoreYxspecNaming from './core/yxspec-naming.ts'
import * as ScriptsAnalysisBriefDomainBrief from './scripts/analysis/brief-domain-brief.ts'
import * as ScriptsAnalysisConfigFromPrd from './scripts/analysis/config-from-prd.ts'
import * as ScriptsAnalysisConfigInjectImplicit from './scripts/analysis/config-inject-implicit.ts'
import * as ScriptsAnalysisConfigInjectUe from './scripts/analysis/config-inject-ue.ts'
import * as ScriptsAnalysisConfigSplitTracks from './scripts/analysis/config-split-tracks.ts'
import * as ScriptsAnalysisCrossTrackGate from './scripts/analysis/cross-track-gate.ts'
import * as ScriptsAnalysisDispatchDomainParallel from './scripts/analysis/dispatch-domain-parallel.ts'
import * as ScriptsAnalysisDisplayApiClosure from './scripts/analysis/display-api-closure.ts'
import * as ScriptsAnalysisGenSignalBinding from './scripts/analysis/gen-signal-binding.ts'
import * as ScriptsAnalysisIndexDocAnchor from './scripts/analysis/index-doc-anchor.ts'
import * as ScriptsAnalysisIndexPrdParse from './scripts/analysis/index-prd-parse.ts'
import * as ScriptsAnalysisMergeSwrMerge from './scripts/analysis/merge-swr-merge.ts'
import * as ScriptsAnalysisShardFromConfig from './scripts/analysis/shard-from-config.ts'
import * as ScriptsAnalysisUiueFactExtract from './scripts/analysis/uiue-fact-extract.ts'
import * as ScriptsAnalysisUiueLinkBrief from './scripts/analysis/uiue-link-brief.ts'
import * as ScriptsAnalysisUiueLinkMerge from './scripts/analysis/uiue-link-merge.ts'
import * as ScriptsAnalysisVerifySwrAudit from './scripts/analysis/verify-swr-audit.ts'
import * as ScriptsArchIfGenIfModTemplate from './scripts/arch-if/gen-if-mod-template.ts'
import * as ScriptsArchIfIfIndexAggregate from './scripts/arch-if/if-index-aggregate.ts'
import * as ScriptsArchIfIfIndexCheck from './scripts/arch-if/if-index-check.ts'
import * as ScriptsArchIfIfZoneAssert from './scripts/arch-if/if-zone-assert.ts'
import * as ScriptsArchIfIfmodDeltaParallel from './scripts/arch-if/ifmod-delta-parallel.ts'
import * as ScriptsArchIfIndexTypesAggregate from './scripts/arch-if/index-types-aggregate.ts'
import * as ScriptsArchIfPlanShardMerge from './scripts/arch-if/plan-shard-merge.ts'
import * as ScriptsArchIfPlanShardParallel from './scripts/arch-if/plan-shard-parallel.ts'
import * as ScriptsArchIfRegistryFiveSource from './scripts/arch-if/registry-five-source.ts'
import * as ScriptsArchIfUiueApiExtract from './scripts/arch-if/uiue-api-extract.ts'
import * as ScriptsArchIfUiueMountAudit from './scripts/arch-if/uiue-mount-audit.ts'
import * as ScriptsArchIfUiueSrsAlign from './scripts/arch-if/uiue-srs-align.ts'
import * as ScriptsArchArchBriefBuild from './scripts/arch/arch-brief-build.ts'
import * as ScriptsArchArchClqGate from './scripts/arch/arch-clq-gate.ts'
import * as ScriptsArchArchConsistencyGate from './scripts/arch/arch-consistency-gate.ts'
import * as ScriptsArchArchFreezeStamp from './scripts/arch/arch-freeze-stamp.ts'
import * as ScriptsArchArchImplWriteback from './scripts/arch/arch-impl-writeback.ts'
import * as ScriptsArchArchTrackCfg from './scripts/arch/arch-track-cfg.ts'
import * as ScriptsArchContractCrossModule from './scripts/arch/contract-cross-module.ts'
import * as ScriptsArchCrStubRefill from './scripts/arch/cr-stub-refill.ts'
import * as ScriptsArchDocgenGenerate from './scripts/arch/docgen-generate.ts'
import * as ScriptsArchFreezeUserConfirm from './scripts/arch/freeze-user-confirm.ts'
import * as ScriptsArchGenSwArch from './scripts/arch/gen-sw-arch.ts'
import * as ScriptsArchIfContractAssert from './scripts/arch/if-contract-assert.ts'
import * as ScriptsArchJudgeNeedsReview from './scripts/arch/judge-needs-review.ts'
import * as ScriptsArchMappingShardBuild from './scripts/arch/mapping-shard-build.ts'
import * as ScriptsArchMappingShardMerge from './scripts/arch/mapping-shard-merge.ts'
import * as ScriptsArchMappingShardParallel from './scripts/arch/mapping-shard-parallel.ts'
import * as ScriptsCodingDoBuildCheck from './scripts/coding-do/build-check.ts'
import * as ScriptsCodingDoBuildFailureRecords from './scripts/coding-do/build-failure-records.ts'
import * as ScriptsCodingDoBuildMcuCheck from './scripts/coding-do/build-mcu-check.ts'
import * as ScriptsCodingDoBuildSizeReport from './scripts/coding-do/build-size-report.ts'
import * as ScriptsCodingDoCalcMaxTasks from './scripts/coding-do/calc-max-tasks.ts'
import * as ScriptsCodingDoCheckTypes from './scripts/coding-do/check-types.ts'
import * as ScriptsCodingDoCheckUndeclaredSymbols from './scripts/coding-do/check-undeclared-symbols.ts'
import * as ScriptsCodingDoFreezeInterfaceFreeze from './scripts/coding-do/freeze-interface-freeze.ts'
import * as ScriptsCodingDoFreezeInterfaces from './scripts/coding-do/freeze-interfaces.ts'
import * as ScriptsCodingDoInjectInfraSlice from './scripts/coding-do/inject-infra-slice.ts'
import * as ScriptsCodingDoRemoteDiag from './scripts/coding-do/remote-diag.ts'
import * as ScriptsCodingDoUiuePort from './scripts/coding-do/uiue-port.ts'
import * as ScriptsCodingDoValidateResult from './scripts/coding-do/validate-result.ts'
import * as ScriptsCodingDoWslToolchainSync from './scripts/coding-do/wsl-toolchain-sync.ts'
import * as ScriptsCodingPlanAssemblePlan from './scripts/coding-plan/assemble-plan.ts'
import * as ScriptsCodingPlanAutoResolve from './scripts/coding-plan/auto-resolve.ts'
import * as ScriptsCodingPlanBlockingSplit from './scripts/coding-plan/blocking-split.ts'
import * as ScriptsCodingPlanCheckIrreversible from './scripts/coding-plan/check-irreversible.ts'
import * as ScriptsCodingPlanCheckParamsSchema from './scripts/coding-plan/check-params-schema.ts'
import * as ScriptsCodingPlanCollectCheck from './scripts/coding-plan/collect-check.ts'
import * as ScriptsCodingPlanDispatchSlidingWindow from './scripts/coding-plan/dispatch-sliding-window.ts'
import * as ScriptsCodingPlanInitIndex from './scripts/coding-plan/init-index.ts'
import * as ScriptsCodingPlanParseConfirmedModules from './scripts/coding-plan/parse-confirmed-modules.ts'
import * as ScriptsCodingPlanResolutionDialog from './scripts/coding-plan/resolution-dialog.ts'
import * as ScriptsCodingPlanResolutionGroup from './scripts/coding-plan/resolution-group.ts'
import * as ScriptsCodingPlanResolveZeroBlock from './scripts/coding-plan/resolve-zero-block.ts'
import * as ScriptsCodingPlanSliceRegistrySlice from './scripts/coding-plan/slice-registry-slice.ts'
import * as ScriptsCodingVerifyPcBuildPcBuildCheck from './scripts/coding-verify-pc/build-pc-build-check.ts'
import * as ScriptsCodingVerifyPcCheckImeiIdle from './scripts/coding-verify-pc/check-imei-idle.ts'
import * as ScriptsCodingVerifyPcGateCodingVerify from './scripts/coding-verify-pc/gate-coding-verify.ts'
import * as ScriptsCodingVerifyPcMqttClassify from './scripts/coding-verify-pc/mqtt-classify.ts'
import * as ScriptsCodingVerifyPcPcEnvManager from './scripts/coding-verify-pc/pc-env-manager.ts'
import * as ScriptsCodingVerifyPcRestoreCloseOut from './scripts/coding-verify-pc/restore-close-out.ts'
import * as ScriptsCodingVerifyPcVpPlanSpawn from './scripts/coding-verify-pc/vp-plan-spawn.ts'
import * as ScriptsCodingVerifyVerifySequence from './scripts/coding-verify/verify-sequence.ts'
import * as ScriptsIntegrationVerifyBriefIo from './scripts/integration-verify/brief-io.ts'
import * as ScriptsIntegrationVerifyCheck from './scripts/integration-verify/check.ts'
import * as ScriptsIntegrationVerifyPlan from './scripts/integration-verify/plan.ts'
import * as ScriptsIntegrationVerifyScan from './scripts/integration-verify/scan.ts'
import * as ScriptsMbdDevCheckBuildCoverage from './scripts/mbd-dev/check-build-coverage.ts'
import * as ScriptsMbdDevCheckMbdReady from './scripts/mbd-dev/check-mbd-ready.ts'
import * as ScriptsMbdDevCheckMbdScope from './scripts/mbd-dev/check-mbd-scope.ts'
import * as ScriptsMbdDevCheckPortBridge from './scripts/mbd-dev/check-port-bridge.ts'
import * as ScriptsMbdDevGenChartTable from './scripts/mbd-dev/gen-chart-table.ts'
import * as ScriptsMbdDevGenChartUnits from './scripts/mbd-dev/gen-chart-units.ts'
import * as ScriptsMbdDevGenLayoutUnits from './scripts/mbd-dev/gen-layout-units.ts'
import * as ScriptsMbdDevGenRteContract from './scripts/mbd-dev/gen-rte-contract.ts'
import * as ScriptsMbdDevGenRteStub from './scripts/mbd-dev/gen-rte-stub.ts'
import * as ScriptsMbdDevInitWorkspace from './scripts/mbd-dev/init-workspace.ts'
import * as ScriptsMbdDevMatlabLock from './scripts/mbd-dev/matlab-lock.ts'
import * as ScriptsMbdDevMbdArch from './scripts/mbd-dev/mbd-arch.ts'
import * as ScriptsMbdDevMbdGate from './scripts/mbd-dev/mbd-gate.ts'
import * as ScriptsMbdDevMbdSlices from './scripts/mbd-dev/mbd-slices.ts'
import * as ScriptsMbdDevPlanFromArchGenLayoutUnits from './scripts/mbd-dev/plan-from-arch-gen-layout-units.ts'
import * as ScriptsMbdDevPlanFromArchInitWorkspace from './scripts/mbd-dev/plan-from-arch-init-workspace.ts'
import * as ScriptsMbdDevPlanFromArchSlxLayout from './scripts/mbd-dev/plan-from-arch-slx-layout.ts'
import * as ScriptsMbdDevPlanFromArchVerifyLock from './scripts/mbd-dev/plan-from-arch-verify-lock.ts'
import * as ScriptsMbdDevSlxLayout from './scripts/mbd-dev/slx-layout.ts'
import * as ScriptsMbdDevVerifyLock from './scripts/mbd-dev/verify-lock.ts'
import * as ScriptsMbdDevVerifyPcMbd from './scripts/mbd-dev/verify-pc-mbd.ts'
import * as ScriptsUnitVerifyLcovGate from './scripts/unit-verify/lcov-gate.ts'
import * as ScriptsUnitVerifyScopeScan from './scripts/unit-verify/scope-scan.ts'

/** Contract every converted SWE-skill CLI module implements. */
export interface SweSkillModule<S extends ParameterSchemaSpec = ParameterSchemaSpec> {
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
 * Register one SWE-skill operation as a host tool.
 * @param ctx - registrant context.
 * @param when - activation condition.
 * @param name - tool name.
 * @param module - converted script module.
 */
function registerSweTool<S extends ParameterSchemaSpec>(
  ctx: Context,
  when: (context: { agent: Agent }) => boolean,
  name: string,
  module: SweSkillModule<S>,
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
 * Register every SWE-skill tool on the context.
 * @param ctx - the registrant context.
 */
export function registerSweSkillsTools(ctx: Context): void {
  const when = whenYxspecProject(ctx)
  registerSweTool(ctx, when, 'yxspec_swe_coding_batch', CoreCodingBatch)
  registerSweTool(ctx, when, 'yxspec_swe_coding_review', CoreCodingReview)
  registerSweTool(ctx, when, 'yxspec_swe_gate_check', CoreGateCheck)
  registerSweTool(ctx, when, 'yxspec_swe_implicit_coverage', CoreImplicitCoverage)
  registerSweTool(ctx, when, 'yxspec_swe_pipeline_state', CorePipelineState)
  registerSweTool(ctx, when, 'yxspec_swe_plan_io', CorePlanIo)
  registerSweTool(ctx, when, 'yxspec_swe_probe_interfaces', CoreProbeInterfaces)
  registerSweTool(ctx, when, 'yxspec_swe_probe_module_state', CoreProbeModuleState)
  registerSweTool(ctx, when, 'yxspec_swe_protocol_extractor', CoreProtocolExtractor)
  registerSweTool(ctx, when, 'yxspec_swe_resolve_workspace', CoreResolveWorkspace)
  registerSweTool(ctx, when, 'yxspec_swe_scan_arch', CoreScanArch)
  registerSweTool(ctx, when, 'yxspec_swe_scan_changes', CoreScanChanges)
  registerSweTool(ctx, when, 'yxspec_swe_shared_file_groups', CoreSharedFileGroups)
  registerSweTool(ctx, when, 'yxspec_swe_srs_lookup', CoreSrsLookup)
  registerSweTool(ctx, when, 'yxspec_swe_submodule_commit', CoreSubmoduleCommit)
  registerSweTool(ctx, when, 'yxspec_swe_track_env', CoreTrackEnv)
  registerSweTool(ctx, when, 'yxspec_swe_transition', CoreTransition)
  registerSweTool(ctx, when, 'yxspec_swe_yxspec_naming', CoreYxspecNaming)
  registerSweTool(ctx, when, 'yxspec_swe_brief_domain_brief', ScriptsAnalysisBriefDomainBrief)
  registerSweTool(ctx, when, 'yxspec_swe_config_from_prd', ScriptsAnalysisConfigFromPrd)
  registerSweTool(ctx, when, 'yxspec_swe_config_inject_implicit', ScriptsAnalysisConfigInjectImplicit)
  registerSweTool(ctx, when, 'yxspec_swe_config_inject_ue', ScriptsAnalysisConfigInjectUe)
  registerSweTool(ctx, when, 'yxspec_swe_config_split_tracks', ScriptsAnalysisConfigSplitTracks)
  registerSweTool(ctx, when, 'yxspec_swe_cross_track_gate', ScriptsAnalysisCrossTrackGate)
  registerSweTool(ctx, when, 'yxspec_swe_dispatch_domain_parallel', ScriptsAnalysisDispatchDomainParallel)
  registerSweTool(ctx, when, 'yxspec_swe_display_api_closure', ScriptsAnalysisDisplayApiClosure)
  registerSweTool(ctx, when, 'yxspec_swe_gen_signal_binding', ScriptsAnalysisGenSignalBinding)
  registerSweTool(ctx, when, 'yxspec_swe_index_doc_anchor', ScriptsAnalysisIndexDocAnchor)
  registerSweTool(ctx, when, 'yxspec_swe_index_prd_parse', ScriptsAnalysisIndexPrdParse)
  registerSweTool(ctx, when, 'yxspec_swe_merge_swr_merge', ScriptsAnalysisMergeSwrMerge)
  registerSweTool(ctx, when, 'yxspec_swe_shard_from_config', ScriptsAnalysisShardFromConfig)
  registerSweTool(ctx, when, 'yxspec_swe_uiue_fact_extract', ScriptsAnalysisUiueFactExtract)
  registerSweTool(ctx, when, 'yxspec_swe_uiue_link_brief', ScriptsAnalysisUiueLinkBrief)
  registerSweTool(ctx, when, 'yxspec_swe_uiue_link_merge', ScriptsAnalysisUiueLinkMerge)
  registerSweTool(ctx, when, 'yxspec_swe_verify_swr_audit', ScriptsAnalysisVerifySwrAudit)
  registerSweTool(ctx, when, 'yxspec_swe_gen_if_mod_template', ScriptsArchIfGenIfModTemplate)
  registerSweTool(ctx, when, 'yxspec_swe_if_index_aggregate', ScriptsArchIfIfIndexAggregate)
  registerSweTool(ctx, when, 'yxspec_swe_if_index_check', ScriptsArchIfIfIndexCheck)
  registerSweTool(ctx, when, 'yxspec_swe_if_zone_assert', ScriptsArchIfIfZoneAssert)
  registerSweTool(ctx, when, 'yxspec_swe_ifmod_delta_parallel', ScriptsArchIfIfmodDeltaParallel)
  registerSweTool(ctx, when, 'yxspec_swe_index_types_aggregate', ScriptsArchIfIndexTypesAggregate)
  registerSweTool(ctx, when, 'yxspec_swe_plan_shard_merge', ScriptsArchIfPlanShardMerge)
  registerSweTool(ctx, when, 'yxspec_swe_plan_shard_parallel', ScriptsArchIfPlanShardParallel)
  registerSweTool(ctx, when, 'yxspec_swe_registry_five_source', ScriptsArchIfRegistryFiveSource)
  registerSweTool(ctx, when, 'yxspec_swe_uiue_api_extract', ScriptsArchIfUiueApiExtract)
  registerSweTool(ctx, when, 'yxspec_swe_uiue_mount_audit', ScriptsArchIfUiueMountAudit)
  registerSweTool(ctx, when, 'yxspec_swe_uiue_srs_align', ScriptsArchIfUiueSrsAlign)
  registerSweTool(ctx, when, 'yxspec_swe_arch_brief_build', ScriptsArchArchBriefBuild)
  registerSweTool(ctx, when, 'yxspec_swe_arch_clq_gate', ScriptsArchArchClqGate)
  registerSweTool(ctx, when, 'yxspec_swe_arch_consistency_gate', ScriptsArchArchConsistencyGate)
  registerSweTool(ctx, when, 'yxspec_swe_arch_freeze_stamp', ScriptsArchArchFreezeStamp)
  registerSweTool(ctx, when, 'yxspec_swe_arch_impl_writeback', ScriptsArchArchImplWriteback)
  registerSweTool(ctx, when, 'yxspec_swe_arch_track_cfg', ScriptsArchArchTrackCfg)
  registerSweTool(ctx, when, 'yxspec_swe_contract_cross_module', ScriptsArchContractCrossModule)
  registerSweTool(ctx, when, 'yxspec_swe_cr_stub_refill', ScriptsArchCrStubRefill)
  registerSweTool(ctx, when, 'yxspec_swe_docgen_generate', ScriptsArchDocgenGenerate)
  registerSweTool(ctx, when, 'yxspec_swe_freeze_user_confirm', ScriptsArchFreezeUserConfirm)
  registerSweTool(ctx, when, 'yxspec_swe_gen_sw_arch', ScriptsArchGenSwArch)
  registerSweTool(ctx, when, 'yxspec_swe_if_contract_assert', ScriptsArchIfContractAssert)
  registerSweTool(ctx, when, 'yxspec_swe_judge_needs_review', ScriptsArchJudgeNeedsReview)
  registerSweTool(ctx, when, 'yxspec_swe_mapping_shard_build', ScriptsArchMappingShardBuild)
  registerSweTool(ctx, when, 'yxspec_swe_mapping_shard_merge', ScriptsArchMappingShardMerge)
  registerSweTool(ctx, when, 'yxspec_swe_mapping_shard_parallel', ScriptsArchMappingShardParallel)
  registerSweTool(ctx, when, 'yxspec_swe_build_check', ScriptsCodingDoBuildCheck)
  registerSweTool(ctx, when, 'yxspec_swe_build_failure_records', ScriptsCodingDoBuildFailureRecords)
  registerSweTool(ctx, when, 'yxspec_swe_build_mcu_check', ScriptsCodingDoBuildMcuCheck)
  registerSweTool(ctx, when, 'yxspec_swe_build_size_report', ScriptsCodingDoBuildSizeReport)
  registerSweTool(ctx, when, 'yxspec_swe_calc_max_tasks', ScriptsCodingDoCalcMaxTasks)
  registerSweTool(ctx, when, 'yxspec_swe_check_types', ScriptsCodingDoCheckTypes)
  registerSweTool(ctx, when, 'yxspec_swe_check_undeclared_symbols', ScriptsCodingDoCheckUndeclaredSymbols)
  registerSweTool(ctx, when, 'yxspec_swe_freeze_interface_freeze', ScriptsCodingDoFreezeInterfaceFreeze)
  registerSweTool(ctx, when, 'yxspec_swe_freeze_interfaces', ScriptsCodingDoFreezeInterfaces)
  registerSweTool(ctx, when, 'yxspec_swe_inject_infra_slice', ScriptsCodingDoInjectInfraSlice)
  registerSweTool(ctx, when, 'yxspec_swe_remote_diag', ScriptsCodingDoRemoteDiag)
  registerSweTool(ctx, when, 'yxspec_swe_uiue_port', ScriptsCodingDoUiuePort)
  registerSweTool(ctx, when, 'yxspec_swe_validate_result', ScriptsCodingDoValidateResult)
  registerSweTool(ctx, when, 'yxspec_swe_wsl_toolchain_sync', ScriptsCodingDoWslToolchainSync)
  registerSweTool(ctx, when, 'yxspec_swe_assemble_plan', ScriptsCodingPlanAssemblePlan)
  registerSweTool(ctx, when, 'yxspec_swe_auto_resolve', ScriptsCodingPlanAutoResolve)
  registerSweTool(ctx, when, 'yxspec_swe_blocking_split', ScriptsCodingPlanBlockingSplit)
  registerSweTool(ctx, when, 'yxspec_swe_check_irreversible', ScriptsCodingPlanCheckIrreversible)
  registerSweTool(ctx, when, 'yxspec_swe_check_params_schema', ScriptsCodingPlanCheckParamsSchema)
  registerSweTool(ctx, when, 'yxspec_swe_collect_check', ScriptsCodingPlanCollectCheck)
  registerSweTool(ctx, when, 'yxspec_swe_dispatch_sliding_window', ScriptsCodingPlanDispatchSlidingWindow)
  registerSweTool(ctx, when, 'yxspec_swe_init_index', ScriptsCodingPlanInitIndex)
  registerSweTool(ctx, when, 'yxspec_swe_parse_confirmed_modules', ScriptsCodingPlanParseConfirmedModules)
  registerSweTool(ctx, when, 'yxspec_swe_resolution_dialog', ScriptsCodingPlanResolutionDialog)
  registerSweTool(ctx, when, 'yxspec_swe_resolution_group', ScriptsCodingPlanResolutionGroup)
  registerSweTool(ctx, when, 'yxspec_swe_resolve_zero_block', ScriptsCodingPlanResolveZeroBlock)
  registerSweTool(ctx, when, 'yxspec_swe_slice_registry_slice', ScriptsCodingPlanSliceRegistrySlice)
  registerSweTool(ctx, when, 'yxspec_swe_build_pc_build_check', ScriptsCodingVerifyPcBuildPcBuildCheck)
  registerSweTool(ctx, when, 'yxspec_swe_check_imei_idle', ScriptsCodingVerifyPcCheckImeiIdle)
  registerSweTool(ctx, when, 'yxspec_swe_gate_coding_verify', ScriptsCodingVerifyPcGateCodingVerify)
  registerSweTool(ctx, when, 'yxspec_swe_mqtt_classify', ScriptsCodingVerifyPcMqttClassify)
  registerSweTool(ctx, when, 'yxspec_swe_pc_env_manager', ScriptsCodingVerifyPcPcEnvManager)
  registerSweTool(ctx, when, 'yxspec_swe_restore_close_out', ScriptsCodingVerifyPcRestoreCloseOut)
  registerSweTool(ctx, when, 'yxspec_swe_vp_plan_spawn', ScriptsCodingVerifyPcVpPlanSpawn)
  registerSweTool(ctx, when, 'yxspec_swe_verify_sequence', ScriptsCodingVerifyVerifySequence)
  registerSweTool(ctx, when, 'yxspec_swe_integration_brief_io', ScriptsIntegrationVerifyBriefIo)
  registerSweTool(ctx, when, 'yxspec_swe_integration_check', ScriptsIntegrationVerifyCheck)
  registerSweTool(ctx, when, 'yxspec_swe_integration_plan', ScriptsIntegrationVerifyPlan)
  registerSweTool(ctx, when, 'yxspec_swe_integration_scan', ScriptsIntegrationVerifyScan)
  registerSweTool(ctx, when, 'yxspec_swe_check_build_coverage', ScriptsMbdDevCheckBuildCoverage)
  registerSweTool(ctx, when, 'yxspec_swe_check_mbd_ready', ScriptsMbdDevCheckMbdReady)
  registerSweTool(ctx, when, 'yxspec_swe_check_mbd_scope', ScriptsMbdDevCheckMbdScope)
  registerSweTool(ctx, when, 'yxspec_swe_check_port_bridge', ScriptsMbdDevCheckPortBridge)
  registerSweTool(ctx, when, 'yxspec_swe_gen_chart_table', ScriptsMbdDevGenChartTable)
  registerSweTool(ctx, when, 'yxspec_swe_gen_chart_units', ScriptsMbdDevGenChartUnits)
  registerSweTool(ctx, when, 'yxspec_swe_gen_layout_units', ScriptsMbdDevGenLayoutUnits)
  registerSweTool(ctx, when, 'yxspec_swe_gen_rte_contract', ScriptsMbdDevGenRteContract)
  registerSweTool(ctx, when, 'yxspec_swe_gen_rte_stub', ScriptsMbdDevGenRteStub)
  registerSweTool(ctx, when, 'yxspec_swe_init_workspace', ScriptsMbdDevInitWorkspace)
  registerSweTool(ctx, when, 'yxspec_swe_matlab_lock', ScriptsMbdDevMatlabLock)
  registerSweTool(ctx, when, 'yxspec_swe_mbd_arch', ScriptsMbdDevMbdArch)
  registerSweTool(ctx, when, 'yxspec_swe_mbd_gate', ScriptsMbdDevMbdGate)
  registerSweTool(ctx, when, 'yxspec_swe_mbd_slices', ScriptsMbdDevMbdSlices)
  registerSweTool(ctx, when, 'yxspec_swe_plan_from_arch_gen_layout_units', ScriptsMbdDevPlanFromArchGenLayoutUnits)
  registerSweTool(ctx, when, 'yxspec_swe_plan_from_arch_init_workspace', ScriptsMbdDevPlanFromArchInitWorkspace)
  registerSweTool(ctx, when, 'yxspec_swe_plan_from_arch_slx_layout', ScriptsMbdDevPlanFromArchSlxLayout)
  registerSweTool(ctx, when, 'yxspec_swe_plan_from_arch_verify_lock', ScriptsMbdDevPlanFromArchVerifyLock)
  registerSweTool(ctx, when, 'yxspec_swe_slx_layout', ScriptsMbdDevSlxLayout)
  registerSweTool(ctx, when, 'yxspec_swe_verify_lock', ScriptsMbdDevVerifyLock)
  registerSweTool(ctx, when, 'yxspec_swe_verify_pc_mbd', ScriptsMbdDevVerifyPcMbd)
  registerSweTool(ctx, when, 'yxspec_swe_lcov_gate', ScriptsUnitVerifyLcovGate)
  registerSweTool(ctx, when, 'yxspec_swe_scope_scan', ScriptsUnitVerifyScopeScan)
}
