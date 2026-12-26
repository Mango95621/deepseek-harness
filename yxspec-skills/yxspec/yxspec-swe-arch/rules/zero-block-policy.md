# zero-block-policy — 零阻塞降级与重入守卫

## 总原则
门槛不齐即停；门槛通过后全程零阻塞——mapping reject 重走 / 分层违规 / SRS 切片空 / INVALID_ARGS / 基线缺失 / 结构校验 FAIL / 一致性回退等任一问题，均降级为单条 SWR 或单模块局部隔离 + UF 候选，不中断整阶段、不死循环、不等用户。

## 门槛 vs 执行期（本 skill）
| 类别 | 范围 | 非 0 处理 |
|------|------|----------|
| 门槛（硬停） | 任务 1 Gate Check（SW-SRS 存在 + review verdict + layout-check pre + CLQ blocking 未关闭） | exit 1 / 阻断 / 等用户 |
| 执行期（零阻塞） | 任务 2~4 任一 host 工具 rc≠0 / 校验 FAIL / reject 超限 / 分层违规 | 降级：捕获 rc + 诊断 + 单条隔离 + 标 partial·草稿·unknown + 落 UF 留痕 + continue |

## 重入守卫（缺陷 B 修正）
mapping 骨架的 `force: true` 会覆盖已冻结映射。本 skill 第一步硬门禁：`mod-swr-mapping.json` 已存在且 preview 含 `freeze_status: confirmed` → **硬停**，提示走变更管理能力或显式重建授权。host 工具门禁（`yxspec_swe_mapping_shard_parallel { mode: 'entry', ... }` 与 `yxspec_swe_scan_arch { command: 'mapping-build-skeleton', force: true, ... }`，rc=2 阻断）对同一断言二次兜底。

## 本 skill 相关降级点
| 点 | 触发 | 降级动作 | UF 类别 |
|----|------|---------|---------|
| ARCH-B4 | parse-baseline-modules / code-inventory 失败 | 空清单 / 记 UF + continue | baseline_toolchain_error |
| ARCH-B5 | 依赖分层违规 | 跳过依赖条目 + layer_violation_skipped=true + continue | layer_violation_skipped |
| ARCH-B6 | 层级未知 | 兜底 layer=APP + layer_inferred=true | layer_unknown_defaulted_app |
| ARCH-B9 | mapping-validate INVALID_ARGS | 记 UF + 跳过该校验项 + continue（带病入下游，failed_items 标注） | mapping_invalid_args |
| ARCH-B15 | mapping 分片 Worker 失败（retry 1 次仍败）/ merge 报重复归属或覆盖缺失 | 该片 SWR 回退主会话串行填充 + UF + continue（整链不因单片阻塞；主会话补齐后照常进 §4 校验） | mapping_shard_worker_fail |

## 预判式回退（worker 启动前的 brief 质量裁定）

ARCH-B15 处理的是 worker **启动后**失败；预判式回退处理 worker **启动前**编排器判定 brief 不可用（如 catalog duty 大面积为空、用户临场约束无注入通道、SRS 窗口切片空）。此条款补 ARCH-B15 的盲区：编排器**不得**在判定 brief 不可用后静默放弃 worker 路径直接走主会话串行（既不修数据源、也不落 UF）——必须按下列硬流程处置。

**预判式回退硬流程（按序）**：
1. **先尝试当场修数据源**（用户约束 8 / [[yxspec-tooling-fix-onsite]]）。典型：catalog duty 空 → 重跑 `yxspec_swe_scan_arch { variant: 'mapping-shard', command: 'mapping-build-skeleton', ... }`（修复后 `build_module_catalog` 已自动拷基线 duty）；约束无通道 → 用 `constraintsFile` 注入 `user-constraints.json`。`yxspec_swe_mapping_shard_build { requireDuty: true, ... }` rc=13 即此情形的机器信号（duty 空比例 >30%）。
2. 修后重试分片；**仍不可用才回退**主会话串行填充。
3. 回退时**强制落 UF(`mapping_brief_quality_insufficient`)** + continue——禁止静默降级。

> **不要把"用户质量/思维链类约束（如'分层拆解、逐步分析'）"当作回退主会话的依据**：这类约束通过 `orchestrator_constraints[]` 注入 worker 内逐条执行，分片并行不等于浅推理。真正触发预判式回退的是**数据源缺口**（duty/约束通道/SRS 窗口），不是推理深度要求。

## UF 落地边界（硬契约）
编排器调上游反馈闭环能力生成反馈创建命令文本 + payload，展示给用户复制执行；**能力与编排器均不写 UF 文件**，正式落盘走上游反馈闭环 command。`feedback_command_ready=false` 时列 `missing_required_fields` + `blocking_question`，禁止编造命令。
