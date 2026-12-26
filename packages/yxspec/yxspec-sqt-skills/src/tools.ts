/**
 * Tool registrations for the YXSpec yxspec-sqt-skills package.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/tools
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
import * as CoreYxspecNaming from './core/yxspec-naming.ts'
import * as ScriptsPcVerifyCheckParamsCompat from './scripts/pc-verify/check-params-compat.ts'
import * as ScriptsPcVerifyPcBuildCheck from './scripts/pc-verify/pc-build-check.ts'
import * as ScriptsPcVerifyPcGateTour from './scripts/pc-verify/pc-gate-tour.ts'
import * as ScriptsPcVerifyPcGateVisualize from './scripts/pc-verify/pc-gate-visualize.ts'
import * as ScriptsPcVerifyPcLogSearch from './scripts/pc-verify/pc-log-search.ts'
import * as ScriptsPcVerifyPcMigrateCheck from './scripts/pc-verify/pc-migrate-check.ts'
import * as ScriptsPcVerifyPcPosGate from './scripts/pc-verify/pc-pos-gate.ts'
import * as ScriptsPcVerifyPcReqTrace from './scripts/pc-verify/pc-req-trace.ts'
import * as ScriptsPcVerifyPcRun from './scripts/pc-verify/pc-run.ts'
import * as ScriptsPcVerifyPcSmokeRun from './scripts/pc-verify/pc-smoke-run.ts'
import * as ScriptsPcVerifyPcSnapshotRun from './scripts/pc-verify/pc-snapshot-run.ts'
import * as ScriptsPcVerifyPcVisualCheck from './scripts/pc-verify/pc-visual-check.ts'
import * as ScriptsPcVerifyPcVisualDiff from './scripts/pc-verify/pc-visual-diff.ts'
import * as ScriptsSqtAutoTestCatLog from './scripts/sqt-auto-test/cat-log.ts'
import * as ScriptsSqtAutoTestCheck from './scripts/sqt-auto-test/check.ts'
import * as ScriptsSqtAutoTestCommit from './scripts/sqt-auto-test/commit.ts'
import * as ScriptsSqtAutoTestDefectHostSkillCheck from './scripts/sqt-auto-test/defect-host-skill-check.ts'
import * as ScriptsSqtAutoTestDiagnoseReset from './scripts/sqt-auto-test/diagnose-reset.ts'
import * as ScriptsSqtAutoTestFlashDevice from './scripts/sqt-auto-test/flash-device.ts'
import * as ScriptsSqtAutoTestOtaFlash from './scripts/sqt-auto-test/ota-flash.ts'
import * as ScriptsSqtAutoTestParallelSlidingWindow from './scripts/sqt-auto-test/parallel-sliding-window.ts'
import * as ScriptsSqtAutoTestProfileYamlLiteProfile from './scripts/sqt-auto-test/profile-yaml-lite-profile.ts'
import * as ScriptsSqtAutoTestRunSelectorRoute from './scripts/sqt-auto-test/run-selector-route.ts'
import * as ScriptsSqtAutoTestSearchLog from './scripts/sqt-auto-test/search-log.ts'
import * as ScriptsSqtAutoTestSoakResidentCollect from './scripts/sqt-auto-test/soak-resident-collect.ts'
import * as ScriptsSqtAutoTestTestStabilityCheck from './scripts/sqt-auto-test/test-stability-check.ts'
import * as ScriptsSqtAutoTestVerifyFields from './scripts/sqt-auto-test/verify-fields.ts'
import * as ScriptsSqtAutoTestVerifySequence from './scripts/sqt-auto-test/verify-sequence.ts'
import * as ScriptsSqtCaseDesignArchCtxLoad from './scripts/sqt-case-design/arch-ctx-load.ts'
import * as ScriptsSqtCaseDesignCollectCheck from './scripts/sqt-case-design/collect_check.ts'
import * as ScriptsSqtCaseDesignCoverageGate from './scripts/sqt-case-design/coverage_gate.ts'
import * as ScriptsSqtCaseDesignCrStubRefill from './scripts/sqt-case-design/cr-stub-refill.ts'
import * as ScriptsSqtCaseDesignDispatchBatchDispatch from './scripts/sqt-case-design/dispatch-batch-dispatch.ts'
import * as ScriptsSqtCaseDesignFrameCheck from './scripts/sqt-case-design/frame_check.ts'
import * as ScriptsSqtCaseDesignGate from './scripts/sqt-case-design/gate.ts'
import * as ScriptsSqtCaseDesignGuard from './scripts/sqt-case-design/guard.ts'
import * as ScriptsSqtCaseDesignIndexCheck from './scripts/sqt-case-design/index_check.ts'
import * as ScriptsSqtDefectFeedbackChecker from './scripts/sqt-defect-feedback/checker.ts'
import * as ScriptsSqtDefectFeedbackGate from './scripts/sqt-defect-feedback/gate.ts'
import * as ScriptsSqtDefectFeedbackGenerateSqtDr from './scripts/sqt-defect-feedback/generate-sqt-dr.ts'
import * as ScriptsSqtDefectFeedbackSqtDefectLifecycle from './scripts/sqt-defect-feedback/sqt-defect-lifecycle.ts'
import * as ScriptsSqtScaffoldPairingScaffold from './scripts/sqt-scaffold/pairing-scaffold.ts'
import * as ScriptsSqtScaffoldPromoteApply from './scripts/sqt-scaffold/promote-apply.ts'
import * as ScriptsSqtScaffoldReadinessScan from './scripts/sqt-scaffold/readiness-scan.ts'
import * as ScriptsSqtScaffoldScopeResolve from './scripts/sqt-scaffold/scope-resolve.ts'
import * as ScriptsSqtScriptGenCapRun from './scripts/sqt-script-gen/cap-run.ts'
import * as ScriptsSqtScriptGenDiffRun from './scripts/sqt-script-gen/diff-run.ts'
import * as ScriptsSqtScriptGenFreezeRun from './scripts/sqt-script-gen/freeze-run.ts'
import * as ScriptsSqtScriptGenGate from './scripts/sqt-script-gen/gate.ts'
import * as ScriptsSqtScriptGenGenRun from './scripts/sqt-script-gen/gen-run.ts'
import * as ScriptsSqtScriptGenTcRun from './scripts/sqt-script-gen/tc-run.ts'
import * as ScriptsSqtStrategyAudit from './scripts/sqt-strategy/audit.ts'
import * as ScriptsSqtStrategyCrStubRefill from './scripts/sqt-strategy/cr-stub-refill.ts'
import * as ScriptsSqtStrategyGate from './scripts/sqt-strategy/gate.ts'
import * as ScriptsSqtStrategyGuard from './scripts/sqt-strategy/guard.ts'
import * as ScriptsSqtTrAnalysisCheck from './scripts/sqt-tr-analysis/check.ts'
import * as ScriptsSqtTrAnalysisCrStubRefill from './scripts/sqt-tr-analysis/cr-stub-refill.ts'
import * as ScriptsSqtTrAnalysisGate from './scripts/sqt-tr-analysis/gate.ts'
import * as ScriptsSqtTrAnalysisGuard from './scripts/sqt-tr-analysis/guard.ts'
import * as ScriptsSqtTrAnalysisLoadGateLoadGate from './scripts/sqt-tr-analysis/load_gate_load_gate.ts'
import * as ScriptsSqtTrAnalysisQuantifyTrMetrics from './scripts/sqt-tr-analysis/quantify-tr-metrics.ts'
import * as ScriptsSqtTrAnalysisRollup from './scripts/sqt-tr-analysis/rollup.ts'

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
export function registerYxspecSqtSkillsTools(ctx: Context): void {
  const when = whenYxspecProject(ctx)
  registerPkgTool(ctx, when, 'yxspec_sqt_scan_changes', CoreScanChanges)
  registerPkgTool(ctx, when, 'yxspec_sqt_yxspec_naming', CoreYxspecNaming)
  registerPkgTool(ctx, when, 'yxspec_sqt_check_params_compat', ScriptsPcVerifyCheckParamsCompat)
  registerPkgTool(ctx, when, 'yxspec_sqt_pc_build_check', ScriptsPcVerifyPcBuildCheck)
  registerPkgTool(ctx, when, 'yxspec_sqt_pc_gate_tour', ScriptsPcVerifyPcGateTour)
  registerPkgTool(ctx, when, 'yxspec_sqt_pc_gate_visualize', ScriptsPcVerifyPcGateVisualize)
  registerPkgTool(ctx, when, 'yxspec_sqt_pc_log_search', ScriptsPcVerifyPcLogSearch)
  registerPkgTool(ctx, when, 'yxspec_sqt_pc_migrate_check', ScriptsPcVerifyPcMigrateCheck)
  registerPkgTool(ctx, when, 'yxspec_sqt_pc_pos_gate', ScriptsPcVerifyPcPosGate)
  registerPkgTool(ctx, when, 'yxspec_sqt_pc_req_trace', ScriptsPcVerifyPcReqTrace)
  registerPkgTool(ctx, when, 'yxspec_sqt_pc_run', ScriptsPcVerifyPcRun)
  registerPkgTool(ctx, when, 'yxspec_sqt_pc_smoke_run', ScriptsPcVerifyPcSmokeRun)
  registerPkgTool(ctx, when, 'yxspec_sqt_pc_snapshot_run', ScriptsPcVerifyPcSnapshotRun)
  registerPkgTool(ctx, when, 'yxspec_sqt_pc_visual_check', ScriptsPcVerifyPcVisualCheck)
  registerPkgTool(ctx, when, 'yxspec_sqt_pc_visual_diff', ScriptsPcVerifyPcVisualDiff)
  registerPkgTool(ctx, when, 'yxspec_sqt_cat_log', ScriptsSqtAutoTestCatLog)
  registerPkgTool(ctx, when, 'yxspec_sqt_sqt_auto_test_check', ScriptsSqtAutoTestCheck)
  registerPkgTool(ctx, when, 'yxspec_sqt_commit', ScriptsSqtAutoTestCommit)
  registerPkgTool(ctx, when, 'yxspec_sqt_defect_host_skill_check', ScriptsSqtAutoTestDefectHostSkillCheck)
  registerPkgTool(ctx, when, 'yxspec_sqt_diagnose_reset', ScriptsSqtAutoTestDiagnoseReset)
  registerPkgTool(ctx, when, 'yxspec_sqt_flash_device', ScriptsSqtAutoTestFlashDevice)
  registerPkgTool(ctx, when, 'yxspec_sqt_ota_flash', ScriptsSqtAutoTestOtaFlash)
  registerPkgTool(ctx, when, 'yxspec_sqt_parallel_sliding_window', ScriptsSqtAutoTestParallelSlidingWindow)
  registerPkgTool(ctx, when, 'yxspec_sqt_profile_yaml_lite_profile', ScriptsSqtAutoTestProfileYamlLiteProfile)
  registerPkgTool(ctx, when, 'yxspec_sqt_run_selector_route', ScriptsSqtAutoTestRunSelectorRoute)
  registerPkgTool(ctx, when, 'yxspec_sqt_search_log', ScriptsSqtAutoTestSearchLog)
  registerPkgTool(ctx, when, 'yxspec_sqt_soak_resident_collect', ScriptsSqtAutoTestSoakResidentCollect)
  registerPkgTool(ctx, when, 'yxspec_sqt_test_stability_check', ScriptsSqtAutoTestTestStabilityCheck)
  registerPkgTool(ctx, when, 'yxspec_sqt_verify_fields', ScriptsSqtAutoTestVerifyFields)
  registerPkgTool(ctx, when, 'yxspec_sqt_verify_sequence', ScriptsSqtAutoTestVerifySequence)
  registerPkgTool(ctx, when, 'yxspec_sqt_arch_ctx_load', ScriptsSqtCaseDesignArchCtxLoad)
  registerPkgTool(ctx, when, 'yxspec_sqt_collect_check', ScriptsSqtCaseDesignCollectCheck)
  registerPkgTool(ctx, when, 'yxspec_sqt_coverage_gate', ScriptsSqtCaseDesignCoverageGate)
  registerPkgTool(ctx, when, 'yxspec_sqt_sqt_case_design_cr_stub_refill', ScriptsSqtCaseDesignCrStubRefill)
  registerPkgTool(ctx, when, 'yxspec_sqt_dispatch_batch_dispatch', ScriptsSqtCaseDesignDispatchBatchDispatch)
  registerPkgTool(ctx, when, 'yxspec_sqt_frame_check', ScriptsSqtCaseDesignFrameCheck)
  registerPkgTool(ctx, when, 'yxspec_sqt_sqt_case_design_gate', ScriptsSqtCaseDesignGate)
  registerPkgTool(ctx, when, 'yxspec_sqt_sqt_case_design_guard', ScriptsSqtCaseDesignGuard)
  registerPkgTool(ctx, when, 'yxspec_sqt_index_check', ScriptsSqtCaseDesignIndexCheck)
  registerPkgTool(ctx, when, 'yxspec_sqt_checker', ScriptsSqtDefectFeedbackChecker)
  registerPkgTool(ctx, when, 'yxspec_sqt_sqt_defect_feedback_gate', ScriptsSqtDefectFeedbackGate)
  registerPkgTool(ctx, when, 'yxspec_sqt_generate_sqt_dr', ScriptsSqtDefectFeedbackGenerateSqtDr)
  registerPkgTool(ctx, when, 'yxspec_sqt_sqt_defect_lifecycle', ScriptsSqtDefectFeedbackSqtDefectLifecycle)
  registerPkgTool(ctx, when, 'yxspec_sqt_pairing_scaffold', ScriptsSqtScaffoldPairingScaffold)
  registerPkgTool(ctx, when, 'yxspec_sqt_promote_apply', ScriptsSqtScaffoldPromoteApply)
  registerPkgTool(ctx, when, 'yxspec_sqt_readiness_scan', ScriptsSqtScaffoldReadinessScan)
  registerPkgTool(ctx, when, 'yxspec_sqt_scope_resolve', ScriptsSqtScaffoldScopeResolve)
  registerPkgTool(ctx, when, 'yxspec_sqt_cap_run', ScriptsSqtScriptGenCapRun)
  registerPkgTool(ctx, when, 'yxspec_sqt_diff_run', ScriptsSqtScriptGenDiffRun)
  registerPkgTool(ctx, when, 'yxspec_sqt_freeze_run', ScriptsSqtScriptGenFreezeRun)
  registerPkgTool(ctx, when, 'yxspec_sqt_sqt_script_gen_gate', ScriptsSqtScriptGenGate)
  registerPkgTool(ctx, when, 'yxspec_sqt_gen_run', ScriptsSqtScriptGenGenRun)
  registerPkgTool(ctx, when, 'yxspec_sqt_tc_run', ScriptsSqtScriptGenTcRun)
  registerPkgTool(ctx, when, 'yxspec_sqt_audit', ScriptsSqtStrategyAudit)
  registerPkgTool(ctx, when, 'yxspec_sqt_sqt_strategy_cr_stub_refill', ScriptsSqtStrategyCrStubRefill)
  registerPkgTool(ctx, when, 'yxspec_sqt_sqt_strategy_gate', ScriptsSqtStrategyGate)
  registerPkgTool(ctx, when, 'yxspec_sqt_sqt_strategy_guard', ScriptsSqtStrategyGuard)
  registerPkgTool(ctx, when, 'yxspec_sqt_sqt_tr_analysis_check', ScriptsSqtTrAnalysisCheck)
  registerPkgTool(ctx, when, 'yxspec_sqt_sqt_tr_analysis_cr_stub_refill', ScriptsSqtTrAnalysisCrStubRefill)
  registerPkgTool(ctx, when, 'yxspec_sqt_sqt_tr_analysis_gate', ScriptsSqtTrAnalysisGate)
  registerPkgTool(ctx, when, 'yxspec_sqt_sqt_tr_analysis_guard', ScriptsSqtTrAnalysisGuard)
  registerPkgTool(ctx, when, 'yxspec_sqt_load_gate_load_gate', ScriptsSqtTrAnalysisLoadGateLoadGate)
  registerPkgTool(ctx, when, 'yxspec_sqt_quantify_tr_metrics', ScriptsSqtTrAnalysisQuantifyTrMetrics)
  registerPkgTool(ctx, when, 'yxspec_sqt_rollup', ScriptsSqtTrAnalysisRollup)
}
