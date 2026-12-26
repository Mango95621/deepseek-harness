# 宿主依赖清单（host_supply=off，teamai 样式）

worker 提词已收编进包（prompts/）；以下为真外部依赖，
工作区按名自备（步骤首段依赖门缺失即停）：

- `工程编码规则文档`
- 宿主技能 `pc-verify`（`SKILL.md` / `references/sim-contract.md` 及其运行能力：`pc_build_check` / `pc_run` / `pc_pos_gate` / `pc_smoke_run` / `pc_snapshot_run` / `pc_visual_check` / `pc_visual_diff` / `pc_req_trace` / `pc_assert_audit` / `pc_gate_tour` / `pc_gate_visualize` / `pc_log_search` / `pc_migrate_check` / `check_params_compat` / `crash_signature` / `spec_loader`）
- 宿主技能 `pc-env` / `mqtt-check`（按阶段实际调用）
