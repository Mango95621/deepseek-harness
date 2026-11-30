---
kind: upgrade-guide
description: "`@deepseek-ai/dsh-yxspec` 的过程模型迁移到 ASPICE 4.0：过程目录、默认阶段模型，以及所有以阶段为作用域的查询都随之改变。"
---

# YXSpec 过程模型迁移到 ASPICE 4.0

[English](guide.md) | 中文

## 变更

`@deepseek-ai/dsh-yxspec` 现在以 ASPICE 4.0 模型描述过程。五处对外可见的变化：

- **过程目录。**`ASPICE_PROCESS_CATALOG` 列出该模型的 32 个过程及其过程组、中英文名称、适用范围与 Basic Scope 归属。`ASPICE_PROCESSES` 仍列出过程编号，而 `AspiceProcess` 现为 4.0 编号的联合类型：新增 `SWE.6`、`SUP.9`、`SUP.11`、`HWE.1`–`HWE.4`、`MLE.1`–`MLE.4`、`VAL.1`、`MAN.3`、`MAN.5`、`MAN.6`、`PIM.3`、`REU.2`，`SYS.4` 与 `SWE.5` 改用其 4.0 名称。
- **默认阶段模型。**`DEFAULT_STAGES` 即随发行版提供的 `yxspec-*` 技能所实现的十阶段全链，从 ACQ.4 资料解析到 SYS.5 系统验证。每个步骤都指向真实的 cell 文件，因此 `swe-analysis`、`swe-coding-plan`、`swe-unit-verify`、`swe-integration-verify` 的步骤清单发生变化，旧步骤 id 会被拒绝。
- **配置校验。**`Config.stages` 由结构化 schema 校验，其 `aspice` 字段只接受目录中的编号，因此命名了其他过程的阶段会在组合装载时失败，而不是作为未知过程渲染出来。
- **以阶段为作用域的查询。**`setActiveStep(agent, stageId, stepId)` 取代 `setActiveStep(agent, stepId)`，`clearActiveStep(agent)` 取代其 `undefined` 形式，`isFrozenStep(stageId, stepId)` 取代 `isFrozenStep(stepId)`。由于模型在多个阶段重复步骤 id（`report`、`verify`、`brief-gen`），精确解析一步需用 `stageStep(stageId, stepId)`。
- **步骤双向声明产物。**`YxspecStep.requiredInputs` 已移除。`consumes` 持有该步所需，`produces` 持有它写出的，二者都是 `{ item?, path }` 记录，`path` 可含 `*`。步骤的完成度现在读自 `produces`，因此不声明任何输入的步骤不再被当作已完成。线上视图 `YxspecStepView` 以 `consumes` 与 `produces` 两条路径数组取代 `requiredInputs`，`declaredArtifacts`/`declaredArtifactsOf` 同时返回两个方向。

挂载该包且未声明 `stages` 的部署会看到新模型；调用上述方法或读取 `ASPICE_PROCESSES` 的插件，以及命名了目录之外编号的阶段模型，都会受影响。

## 迁移

1. 把 `setActiveStep(agent, stepId)` 改为 `setActiveStep(agent, stageId, stepId)`，把 `setActiveStep(agent, undefined)` 改为 `clearActiveStep(agent)`。
2. 把 `isFrozenStep(stepId)` 改为 `isFrozenStep(stageId, stepId)`；需要步骤记录本身时改读 `stageStep(stageId, stepId)?.step.frozen`。
3. 用 `ASPICE_PROCESS_CATALOG` 核对 `stages` 配置中的每个 `aspice` 取值；`SWE.9` 之类编号现在会导致装载失败，而不再原样通过。
4. 未声明 `stages` 配置的部署应预期十阶段模型：确认 `yxspec_status` 列出新阶段，并重跑 `swe-analysis`、`swe-coding-plan`、`swe-unit-verify`、`swe-integration-verify` 中 id 已变化的步骤。
5. 在 `stages` 配置里，把每个步骤的 `requiredInputs: ['a']` 拆成 `consumes: [{ path: 'a' }]` 与 `produces: [{ path: 'b' }]`，后者写明该步产出什么；不写文件的步骤声明 `produces: []`。
6. 验证迁移：装载一个带目录未收录 `aspice` 编号的组合并确认装载失败，然后对声明了 YXSpec 流程的项目调用 `yxspec_next`，读取其上报的阶段清单。
