---
kind: upgrade-guide
description: "`@deepseek-ai/dsh-yxspec` moves its process model to ASPICE 4.0, so the process catalog, the default stage model, and every stage-scoped lookup change."
---

# The YXSpec process model moves to ASPICE 4.0

English | [中文](guide.zh.md)

## Change

`@deepseek-ai/dsh-yxspec` now describes processes with the ASPICE 4.0 model. Five surfaces change:

- **Process catalog.** `ASPICE_PROCESS_CATALOG` lists the 32 processes of the model with their group, Chinese and English names, scope, and Basic Scope membership. `ASPICE_PROCESSES` still lists the codes, and `AspiceProcess` is now the union of the 4.0 codes: `SWE.6`, `SUP.9`, `SUP.11`, `HWE.1`–`HWE.4`, `MLE.1`–`MLE.4`, `VAL.1`, `MAN.3`, `MAN.5`, `MAN.6`, `PIM.3`, and `REU.2` join it, and `SYS.4` and `SWE.5` carry their 4.0 names.
- **Default stage model.** `DEFAULT_STAGES` is the ten-stage chain the shipped `yxspec-*` skills implement, from ACQ.4 intake to SYS.5 system verification. Every step names its real cell file, so the `swe-analysis`, `swe-coding-plan`, `swe-unit-verify`, and `swe-integration-verify` step lists change and an old step id is refused.
- **Config validation.** `Config.stages` is validated by a structural schema whose `aspice` field accepts only catalog codes, so a stage naming another process fails when the composition loads rather than rendering as an unknown process.
- **Stage-scoped lookups.** `setActiveStep(agent, stageId, stepId)` replaces `setActiveStep(agent, stepId)`, `clearActiveStep(agent)` replaces its `undefined` form, and `isFrozenStep(stageId, stepId)` replaces `isFrozenStep(stepId)`. `stageStep(stageId, stepId)` resolves one step exactly, because the model repeats step ids (`report`, `verify`, `brief-gen`) across stages.
- **Steps declare artifacts, in two directions.** `YxspecStep.requiredInputs` is gone. `consumes` holds what the step needs and `produces` holds what it writes, each a `{ item?, path }` record; `path` may contain `*`. A step's completion is now read from `produces`, so a stage no longer counts a step with no declared inputs as done. The wire view `YxspecStepView` carries `consumes` and `produces` path arrays in place of `requiredInputs`, and `declaredArtifacts`/`declaredArtifactsOf` return both directions.

A deployment that mounts the package without a `stages` config sees the new model; plugins that call the changed methods or read `ASPICE_PROCESSES`, and stage models naming codes outside the catalog, are affected.

## Migration

1. Replace `setActiveStep(agent, stepId)` with `setActiveStep(agent, stageId, stepId)`, and `setActiveStep(agent, undefined)` with `clearActiveStep(agent)`.
2. Replace `isFrozenStep(stepId)` with `isFrozenStep(stageId, stepId)`, or read `stageStep(stageId, stepId)?.step.frozen` when the step record itself is wanted.
3. Check every `aspice` value in a `stages` config against `ASPICE_PROCESS_CATALOG`; a code such as `SWE.9` now fails the load instead of passing through.
4. Where no `stages` config was declared, expect the ten-stage model: confirm `yxspec_status` lists the new stages, and re-run any step from `swe-analysis`, `swe-coding-plan`, `swe-unit-verify`, or `swe-integration-verify`, whose ids changed.
5. In a `stages` config, split each step's `requiredInputs: ['a']` into `consumes: [{ path: 'a' }]` and `produces: [{ path: 'b' }]`, naming what the step writes. A step that writes nothing declares `produces: []`.
6. Confirm the migration by loading one composition with an `aspice` code the catalog omits and seeing the load fail, then calling `yxspec_next` on a project that declares a YXSpec process and reading the stage list it reports.
