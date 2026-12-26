# 权威源优先级（swe-coding-plan-prepare·下沉知识）

> 权威源优先级 + 工程编码规则参照。规则，非执行步骤。

## 模块清单 / 接口契约 / SWR 归属的唯一机器权威

`sw-contract-registry-{spec}.json`（SWE.3 落版产物）。其余文件按下列优先级作为补充视图：

1. `sw-contract-registry-{spec}.json` — 模块清单 / 接口 / SWR 归属唯一权威
2. `sw-arch-if-contract.json` / `mod-swr-mapping.json` — registry 上游来源，仅在 registry 生成时点参与一致性校验
3. `sw-arch-{spec}.md` / `sw-if-*-index.md` — 人读文档；派生的 `.arch_modules.json` / `.arch_common.json` 仅缓存切片，不作独立权威

派生视图与 registry 不一致时**以 registry 为准并阻断报告**，不得静默取某一份。
具体实现：`yxspec_swe_scan_arch { command: 'registry-consistency-check', ... }` 退出码 5 = module_set 不一致（阻断）；
baseline_action 差异仅 warning 不阻断。

## 软件级隐性需求的位置（需求侧，非契约侧）

`project/inputs/baselines/<track>-implicit-swr_srs.md`（存在即强制承载；缺失才降级）是与**正向 SW-SRS**（`project/specs/sw-srs/<track>/`）
**平行独立**的需求文档——定义 = 正向 SW-SRS 与逆向 SRS 逐域比对产出（口径「**逆向有、正向无**」：
基线已实现/已交付但正向需求未言明的实现级契约），模板与正向 SW-SRS 一致、**不合并、不覆盖**。

- **位置**：属**需求输入**（与 SW-SRS 同级），**不是**契约权威——registry 仍是模块清单/接口/SWR 归属的唯一机器权威。
- **冲突处置**：隐性需求条目与 registry 承载的契约冲突时，**以 registry 为准**；冲突候选进 `unresolved[]`（severity=advisory），
  不静默取舍。隐性条目与正向 SWR 冲突（如正向声明「不实现」而基线仍保留）同办——登记待人工裁决。
- **透传路径**：`params.implicit_swr_srs_file` → spawn-prompt 锚点 `{implicit_swr_srs}` → plan-worker W2b 吸收。
- **承载归属（机械）**：每条 IMP 归哪个模块，以 swe-arch 承载台账 `project/inputs/extracted/swe-arch/<track>/implicit-coverage.json` 的 `carrier` 为唯一依据（映射步 ⑩ 分配）。plan-worker 只决定落在本模块哪个 task，不判断是否属于本模块。
- **硬门**：文档存在时，01-contract-slice 要求台账完整（`yxspec_swe_implicit_coverage { command: 'validate', requireComplete: true }`）；04-report 要求承载条目全部进入承载模块的 `business_tasks[].swr_ids` 且不挂入他模块（`yxspec_swe_implicit_coverage { command: 'check-plan' }`）。两处 rc≠0 均硬停，不记 UF 零阻塞。
- **缺失处置**：文档未产出则 `params.implicit_swr_srs_file` 为空串、`{implicit_swr_srs}` 渲染为空、W2b 整体 skip，
  记 UF(`implicit_swr_srs_missing`)，**零阻塞**，不得因缺失停步。

## ARCH 主文件命名约定（项目级）

`sw-arch-{spec_id}.md` 是唯一主架构文档。**禁止** `ls sw-arch-*.md | head -1` 等模糊匹配。
编排器必须从既有 spec 文件名解析 `spec_id` 后拼装确定路径。

## 工程编码规则参照边界

plan 阶段（plan-worker W7 任务编排）参照 **编码规则** 工程编码规则集（显式跨包引用 `工程编码规则文档`，编码规则 为唯一规则源）。
plan-worker 是规划者不落码；编码规则 全套规则的实际执行在 do 阶段 coding-worker。
plan 阶段只参照与「规划决策」直接相关的维度，以**引用 skill 本体**为准，不抄录条文（避免章节死链）。

## contract-slice 调用权限语义

`contract-slice` 只把 registry 中 `quality.call_permission=allowed` 的 API 放入
`cross_module_api_contract[]`。`provider_only` / `needs_review` 的 API **不得**作为直接调用白名单；
plan-worker 如业务需要这些 API，必须写 unresolved（交 resolve 阶段）。

## 并行安全性

`_build_params_from_registry()` 是纯函数（registry → params dict），无共享状态；
每进程写入独立文件（module_id 唯一），无文件竞争；所有共享输入只读 → 步骤 4 可安全并行。
注意：contract-slice 通过 `--out-dir` 自写输出，**禁止追加 stdout 重定向**（`> target`），
否则 Windows 下 shell 独占 fd 与脚本内部 `os.replace` 冲突触发 PermissionError。
