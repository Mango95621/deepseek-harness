/**
 * Step-flow metadata for the converted skill step-dispenser.
 *
 * Each entry mirrors the constants the generated `inject.py` carries for one
 * skill: its stage, group, cell directory, and ordered step list.
 * @module @deepseek-ai/dsh-yxspec-skill-runtime/src/protocol/flows
 */
export interface StepFlow {
  /** YXSpec stage id. */
  readonly stage: string
  /** YXSpec group id. */
  readonly group: string
  /** Legacy command-cell directory relative to the skill root. */
  readonly cellDir: string
  /** Ordered `[node, bodySuffix]` step pairs. */
  readonly steps: readonly (readonly [string, string])[]
}
/** Step flows keyed by skill name. */
export const STEP_FLOWS: Readonly<Record<string, StepFlow>> = {
  'yxspec-change': {
    stage: 'change',
    group: 'common',
    cellDir: 'steps/commands/common/change/steps',
    steps: [['diff-scan', '01-diff-scan.md'], ['stage-infer', '02-stage-infer.md'], ['cr-doc', '03-cr-doc.md'], ['stub-scaffold', '04-stub-scaffold.md'], ['index-rebuild', '05-index-rebuild.md']],
  },
  'yxspec-clarify': {
    stage: 'clarify',
    group: 'req',
    cellDir: 'steps/commands/req/clarify/steps',
    steps: [['clq-ingest', '01-clq-ingest.md'], ['clq-template', '02-clq-template.md'], ['clq-import', '03-clq-import.md'], ['clq-apply', '04-clq-apply.md'], ['clq-export', '05-clq-export.md'], ['clq-log', '06-clq-log.md']],
  },
  'yxspec-defect-report': {
    stage: 'defect-report',
    group: 'common',
    cellDir: 'steps/commands/common/defect-report/steps',
    steps: [['defect-context', '01-defect-context.md'], ['defect-report-gen', '02-defect-report-gen.md'], ['defect-enhance', '03-defect-enhance.md']],
  },
  'yxspec-feedback': {
    stage: 'feedback',
    group: 'common',
    cellDir: 'steps/commands/common/feedback/steps',
    steps: [['uf-create', '01-uf-create.md'], ['uf-query', '02-uf-query.md'], ['uf-fix', '03-uf-fix.md'], ['uf-verify', '04-uf-verify.md']],
  },
  'yxspec-flow-migration': {
    stage: 'flow-migration',
    group: 'common',
    cellDir: 'steps/commands/common/flow-migration/steps',
    steps: [['inventory-scan', '01-inventory-scan.md'], ['baseline-freeze', '02-baseline-freeze.md'], ['design-checkpoint', '03-design-checkpoint.md'], ['decision-register', '04-decision-register.md'], ['controller-gen', '05-controller-gen.md'], ['prompt-migrate', '06-prompt-migrate.md'], ['resource-migrate', '07-resource-migrate.md'], ['contract-assemble', '08-contract-assemble.md'], ['verify-package', '09-verify-package.md'], ['audit-deliver', '10-audit-deliver.md']],
  },
  'yxspec-init': {
    stage: 'init',
    group: 'req',
    cellDir: 'steps/commands/req/init/steps',
    steps: [['scan-manifest', 'SKILL.md'], ['bucket-plan', 'SKILL.md'], ['pre-copy', 'SKILL.md'], ['worker-spawn', 'SKILL.md'], ['ambiguity-merge', 'SKILL.md'], ['summary-gen', 'SKILL.md'], ['audio-index', 'SKILL.md']],
  },
  'yxspec-init-scan-manifest': {
    stage: 'init',
    group: 'req',
    cellDir: 'steps/commands/req/init/steps',
    steps: [['scan-manifest', '01-scan-manifest.md'], ['bucket-plan', '02-bucket-plan.md'], ['pre-copy', '03-pre-copy.md'], ['worker-spawn', '04-worker-spawn.md'], ['ambiguity-merge', '05-ambiguity-merge.md'], ['summary-gen', '06-summary-gen.md']],
  },
  'yxspec-mastergo-to-lvgl': {
    stage: 'mastergo-to-lvgl',
    group: 'ui-ue',
    cellDir: 'steps/commands/ui-ue/mastergo-to-lvgl/steps',
    steps: [['stage-assets', '01-stage-assets.md'], ['build-doc', '02-build-doc.md'], ['doc-audit', '03-doc-audit.md'], ['doc-gate', '04-doc-gate.md'], ['import-assets', '05-import-assets.md'], ['build-page', '06-build-page.md'], ['verify-render', '07-verify-render.md'], ['asset-refine', '08-asset-refine.md'], ['mapping-table', '09-mapping-table.md']],
  },
  'yxspec-mbd-dev': {
    stage: 'mbd-dev',
    group: 'coding',
    cellDir: 'steps/commands/coding/mbd-dev/steps',
    steps: [['mbd-plan', '01-mbd-plan.md'], ['mbd-model', '02-mbd-model.md'], ['mbd-codegen', '03-mbd-codegen.md'], ['layout-opt', '04-layout-opt.md']],
  },
  'yxspec-next': {
    stage: 'next',
    group: 'common',
    cellDir: 'steps/commands/common/next/steps',
    steps: [['next-report', '01-next-report.md']],
  },
  'yxspec-prd-analysis': {
    stage: 'prd-analysis',
    group: 'req',
    cellDir: 'steps/commands/req/prd-analysis/steps',
    steps: [['session-init', '01-session-init.md'], ['gen-config', '02-gen-config.md'], ['gate', '03-gate.md'], ['build-anchor-index', '04-build-anchor-index.md'], ['gen-batch-plan', '05-gen-batch-plan.md'], ['gen-briefs', '06-gen-briefs.md'], ['extract-spawn', '07-extract-spawn.md'], ['anchor-judge', '08-anchor-judge.md'], ['merge', '09-merge.md'], ['merge-judge', '10-merge-judge.md'], ['pre-gate', '11-pre-gate.md'], ['generate-spawn', '12-generate-spawn.md'], ['review-spawn', '13-review-spawn.md'], ['verify', '14-verify.md'], ['finalize', '15-finalize.md']],
  },
  'yxspec-review': {
    stage: 'review',
    group: 'common',
    cellDir: 'steps/commands/common/review/steps',
    steps: [['stage-router', '01-stage-router.md'], ['artifact-load', '02-artifact-load.md'], ['item-review', '03-item-review.md'], ['verdict-derive', '04-verdict-derive.md'], ['report-gen', '05-report-gen.md'], ['signoff-verify', '06-signoff-verify.md']],
  },
  'yxspec-sqt-auto-test': {
    stage: 'sqt-auto-test',
    group: 'test',
    cellDir: 'steps/commands/test/sqt-auto-test/steps',
    steps: [['device-profile', '01-device-profile.md'], ['run-behave', '02-run-behave.md'], ['gen-defect-reports', '03-gen-defect-reports.md'], ['commit-run', '04-commit-run.md'], ['fix-flash-retest', '05-fix-flash-retest.md'], ['parallel-run', '06-parallel-run.md'], ['soak-run', '07-soak-run.md']],
  },
  'yxspec-sqt-case-design': {
    stage: 'sqt-case-design',
    group: 'test',
    cellDir: 'steps/commands/test/sqt-case-design/steps',
    steps: [['fresh-archive', '01-fresh-archive.md'], ['gate-check', '02-gate-check.md'], ['load-context', '03-load-context.md'], ['brief-pack', '04-brief-pack.md'], ['dispatch-worker', '05-dispatch-worker.md'], ['collect-selfcheck', '06-collect-selfcheck.md'], ['master-index', '07-master-index.md'], ['msg-integrity-gate', '08-msg-integrity-gate.md'], ['coverage-gate', '09-coverage-gate.md'], ['cr-finalize', '10-cr-finalize.md']],
  },
  'yxspec-sqt-defect-feedback': {
    stage: 'sqt-defect-feedback',
    group: 'test',
    cellDir: 'steps/commands/test/sqt-defect-feedback/steps',
    steps: [['gate-check', '01-gate-check.md'], ['generate-dr', '02-generate-dr.md'], ['ai-review', '03-ai-review.md'], ['lifecycle', '04-lifecycle.md']],
  },
  'yxspec-sqt-scaffold': {
    stage: 'sqt-scaffold',
    group: 'test',
    cellDir: 'steps/commands/test/sqt-scaffold/steps',
    steps: [['preflight', '01-preflight.md'], ['inventory-capability', '02-inventory-capability.md'], ['scaffold-capability', '03-scaffold-capability.md'], ['mapping-discovery', '04-mapping-discovery.md'], ['mapping-derive', '05-mapping-derive.md']],
  },
  'yxspec-sqt-script-gen': {
    stage: 'sqt-script-gen',
    group: 'test',
    cellDir: 'steps/commands/test/sqt-script-gen/steps',
    steps: [['gate-check', '01-gate-check.md'], ['sync-api', '02-sync-api.md'], ['sync-capability', '03-sync-capability.md'], ['sync-tc', '04-sync-tc.md'], ['gen-steps', '05-gen-steps.md'], ['release-freeze', '06-release-freeze.md']],
  },
  'yxspec-sqt-strategy': {
    stage: 'sqt-strategy',
    group: 'test',
    cellDir: 'steps/commands/test/sqt-strategy/steps',
    steps: [['fresh-archive', '01-fresh-archive.md'], ['gate-check', '02-gate-check.md'], ['tp-render', '03-tp-render.md'], ['cr-finalize', '04-cr-finalize.md']],
  },
  'yxspec-sqt-tp-review': {
    stage: 'sqt-tp-review',
    group: 'test',
    cellDir: 'steps/commands/test/sqt-tp-review/steps',
    steps: [['gate-scan', '01-gate-scan.md'], ['decision-args', '02-decision-args.md'], ['chk-judge', '03-chk-judge.md'], ['report-gen', '04-report-gen.md'], ['signoff-verify', '05-signoff-verify.md']],
  },
  'yxspec-sqt-tr-analysis': {
    stage: 'sqt-tr-analysis',
    group: 'test',
    cellDir: 'steps/commands/test/sqt-tr-analysis/steps',
    steps: [['fresh-archive', '01-fresh-archive.md'], ['gate-check', '02-gate-check.md'], ['tri-classify', '03-tri-classify.md'], ['quality-diag', '04-quality-diag.md'], ['rollup-d6-d8', '05-rollup-d6-d8.md'], ['coverage-gate', '06-coverage-gate.md'], ['cr-finalize', '07-cr-finalize.md']],
  },
  'yxspec-swe-analysis': {
    stage: 'swe-analysis',
    group: 'design',
    cellDir: 'steps/commands/design/swe-analysis/steps',
    steps: [['gen-config', '01-gen-config.md'], ['parse-prd', '02-parse-prd.md'], ['doc-anchor-index', '03-doc-anchor-index.md'], ['uiue-link', '03a-uiue-link.md'], ['shard-plan', '04-shard-plan.md'], ['brief-gen', '05-brief-gen.md'], ['worker-spawn', '06-worker-spawn.md'], ['merge', '07-merge.md'], ['verify', '08-verify.md'], ['cr-finalize', '09-cr-finalize.md']],
  },
  'yxspec-swe-arch': {
    stage: 'swe-arch',
    group: 'design',
    cellDir: 'steps/commands/design/swe-arch/steps',
    steps: [['mapping', '01-mapping.md'], ['impl-judge', '02-impl-judge.md'], ['freeze', '03-freeze.md'], ['contract', '04-contract.md'], ['docgen', '05-docgen.md'], ['cr-finalize', '06-cr-finalize.md']],
  },
  'yxspec-swe-arch-if': {
    stage: 'swe-arch-if',
    group: 'design',
    cellDir: 'steps/commands/design/swe-arch-if/steps',
    steps: [['if-plan', '01-if-plan.md'], ['ifmod', '02-ifmod.md'], ['index-types', '03-index-types.md'], ['registry', '04-registry.md']],
  },
  'yxspec-swe-coding-do': {
    stage: 'swe-coding-do',
    group: 'coding',
    cellDir: 'steps/commands/coding/swe-coding-do/steps',
    steps: [['freeze', '01-freeze.md'], ['spawn-coding-workers', '02-spawn-coding-workers.md'], ['build-fix-loop', '03-build-fix-loop.md']],
  },
  'yxspec-swe-coding-plan': {
    stage: 'swe-coding-plan',
    group: 'coding',
    cellDir: 'steps/commands/coding/swe-coding-plan/steps',
    steps: [['contract-slice', '01-contract-slice.md'], ['plan-dispatch', '02-plan-dispatch.md'], ['unresolved-resolve', '03-unresolved-resolve.md'], ['report', '04-report.md']],
  },
  'yxspec-swe-coding-verify': {
    stage: 'swe-coding-verify',
    group: 'coding',
    cellDir: 'steps/commands/coding/swe-coding-verify/steps',
    steps: [['verify-plan', '01-verify-plan.md'], ['g0-build', '02-g0-build.md'], ['flash', '03-flash.md'], ['log-verify', '04-log-verify.md'], ['fix-loop', '05-fix-loop.md'], ['report', '06-report.md']],
  },
  'yxspec-swe-coding-verify-pc': {
    stage: 'swe-coding-verify-pc',
    group: 'coding',
    cellDir: 'steps/commands/coding/swe-coding-verify-pc/steps',
    steps: [['pc-plan', '01-pc-plan.md'], ['pc-build', '02-pc-build.md'], ['pc-run-verify', '03-pc-run-verify.md'], ['fix-loop', '04-fix-loop.md'], ['report-restore', '05-report-restore.md']],
  },
  'yxspec-swe-integration-verify': {
    stage: 'swe-integration-verify',
    group: 'coding',
    cellDir: 'steps/commands/coding/swe-integration-verify/steps',
    steps: [['sandbox-prepare', '01-sandbox-prepare.md'], ['gate-check', '02-gate-check.md'], ['grouping', '03-grouping.md'], ['brief-pack', '04-brief-pack.md'], ['spawn-it-workers', '05-spawn-it-workers.md'], ['build-run', '06-build-run.md'], ['report', '07-report.md']],
  },
  'yxspec-swe-release': {
    stage: 'swe-release',
    group: 'coding',
    cellDir: 'steps/commands/coding/swe-release/steps',
    steps: [['bump-macro', '01-bump-macro.md'], ['build', '02-build.md'], ['traceability-report', '03-traceability-report.md'], ['changelog-tag-push', '04-changelog-tag-push.md'], ['pack-state', '05-pack-state.md']],
  },
  'yxspec-swe-release-promote': {
    stage: 'swe-release-promote',
    group: 'coding',
    cellDir: 'steps/commands/coding/swe-release-promote/steps',
    steps: [['promote-macro', '01-promote-macro.md'], ['build', '02-build.md'], ['report', '03-report.md'], ['commit-tag-state', '04-commit-tag-state.md'], ['pack-state', '05-pack-state.md']],
  },
  'yxspec-swe-sdk-release': {
    stage: 'swe-sdk-release',
    group: 'coding',
    cellDir: 'steps/commands/coding/swe-sdk-release/steps',
    steps: [['bsp-tag', '01-bsp-tag.md'], ['macro-sync', '02-macro-sync.md'], ['state-writeback', '03-state-writeback.md']],
  },
  'yxspec-swe-static-verify': {
    stage: 'swe-static-verify',
    group: 'coding',
    cellDir: 'steps/commands/coding/swe-static-verify/steps',
    steps: [['scan', '01-scan.md'], ['translate', '02-translate.md'], ['fixplan', '03-fixplan.md'], ['fix-workers', '04-fix-workers.md'], ['session-report', '05-session-report.md']],
  },
  'yxspec-swe-unit-verify': {
    stage: 'swe-unit-verify',
    group: 'coding',
    cellDir: 'steps/commands/coding/swe-unit-verify/steps',
    steps: [['module-list-confirm', '01-module-list-confirm.md'], ['dep-analysis', '02-dep-analysis.md'], ['scenario-derive', '03-scenario-derive.md'], ['brief-pack', '04-brief-pack.md'], ['spawn-ut-workers', '05-spawn-ut-workers.md'], ['build-coverage-gate', '06-build-coverage-gate.md'], ['report', '07-report.md']],
  },
  'yxspec-swe-ut-pipeline': {
    stage: 'swe-ut-pipeline',
    group: 'coding',
    cellDir: 'steps/commands/coding/swe-ut-pipeline/steps',
    steps: [['plan-confirm', '01-plan-confirm.md'], ['dep-analysis', '02-dep-analysis.md'], ['scenario-derive', '03-scenario-derive.md'], ['brief-pack', '04-brief-pack.md'], ['remote-dispatch', '05-remote-dispatch.md'], ['finding-recover', '06-finding-recover.md'], ['report', '07-report.md']],
  },
  'yxspec-sys-analysis': {
    stage: 'sys-analysis',
    group: 'req',
    cellDir: 'steps/commands/req/sys-analysis/steps',
    steps: [['brief-gen', '01-brief-gen.md'], ['worker-spawn', '02-worker-spawn.md'], ['finalizer-merge', '03-finalizer-merge.md'], ['quality-merge', '04-quality-merge.md'], ['cr-close', '05-cr-close.md']],
  },
  'yxspec-sys-arch': {
    stage: 'sys-arch',
    group: 'design',
    cellDir: 'steps/commands/design/sys-arch/steps',
    steps: [['brief-gen', '01-brief-gen.md'], ['arch-spawn', '02-arch-spawn.md'], ['arch-verify', '03-arch-verify.md'], ['cr-close', '04-cr-close.md']],
  },
  'yxspec-sys-clarify': {
    stage: 'sys-clarify',
    group: 'req',
    cellDir: 'steps/commands/req/sys-clarify/steps',
    steps: [['gen-binding', '01-gen-binding.md'], ['matrix-gen', '02-matrix-gen.md'], ['answer-import', '03-answer-import.md'], ['prd-writeback', '04-prd-writeback.md']],
  },
  'yxspec-tc-review': {
    stage: 'tc-review',
    group: 'test',
    cellDir: 'steps/commands/test/tc-review/steps',
    steps: [['block-index', '01-block-index.md'], ['raw-index', '02-raw-index.md'], ['tc-judge', '03-tc-judge.md'], ['render-report', '04-render-report.md'], ['redteam-review', '05-redteam-review.md'], ['problem-list', '06-problem-list.md']],
  },
  'yxspec-tr-manual-review': {
    stage: 'tr-manual-review',
    group: 'test',
    cellDir: 'steps/commands/test/tr-manual-review/steps',
    steps: [['scan-target', '01-scan-target.md'], ['item-review', '02-item-review.md'], ['verdict-derive', '03-verdict-derive.md'], ['score-derive', '04-score-derive.md'], ['report-gen', '05-report-gen.md'], ['writeback', '06-writeback.md']],
  },
  'yxspec-ui-autotune': {
    stage: 'ui-autotune',
    group: 'ui-ue',
    cellDir: 'steps/commands/ui-ue/ui-autotune/steps',
    steps: [['spec-prep', '01-spec-prep.md'], ['autotune-loop', '02-autotune-loop.md']],
  },
  'yxspec-ui-lvgl': {
    stage: 'ui-lvgl',
    group: 'ui-ue',
    cellDir: 'steps/commands/ui-ue/ui-lvgl/steps',
    steps: [['gate-check', '01-gate-check.md'], ['extract-triggers', '02-extract-triggers.md'], ['match-controls', '03-match-controls.md'], ['dynamic-apply', '04-dynamic-apply.md'], ['bind-registry', '05-bind-registry.md']],
  },
  'yxspec-uiue-parse': {
    stage: 'uiue-parse',
    group: 'ui-ue',
    cellDir: 'steps/commands/ui-ue/uiue-parse/steps',
    steps: [['gate-check', '01-gate-check.md'], ['acquire-credentials', '02-acquire-credentials.md'], ['scan-screens', '03-scan-screens.md'], ['topology-check', '04-topology-check.md'], ['export-frames', '05-export-frames.md'], ['build-ui-corpus', '06-build-ui-corpus.md'], ['build-ue-docs', '07-build-ue-docs.md'], ['supplement-from-reverse', '12-supplement-from-reverse.md'], ['build-index', '10-build-index.md'], ['complete-gate', '11-complete-gate.md']],
  },
  'yxspec-upstream-feedback': {
    stage: 'upstream-feedback',
    group: 'common',
    cellDir: 'steps/commands/common/upstream-feedback/steps',
    steps: [['resolve-cause', '01-resolve-cause.md'], ['build-candidate', '02-build-candidate.md']],
  },
}
