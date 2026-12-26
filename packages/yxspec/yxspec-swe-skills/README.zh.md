---
description: "YXSpec SWE 技能：把分析、架构、编码与验证脚本操作暴露为宿主工具。"
kind: "package-reference"
---

# @deepseek-ai/dsh-yxspec-swe-skills

[English](README.md) | 中文

## 概述

用 `dsh-yxspec-swe-skills` 以宿主工具执行 YXSpec SWE 技能的确定性操作，而不再在各 skill 中携带 Python 脚本：PRD 与软件需求分析、SW-ARCH 与 SW-IF 架构校验、编码计划与编码执行状态、单元与集成验证，以及 MBD 开发门禁。各工具保留原脚本的参数、文件、消息与退出码行为，并以 JSON 返回。这些工具只在项目声明了 YXSpec 流程的会话中激活。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

把插件挂载到领域服务旁边，声明了 YXSpec 流程的项目的会话就能使用 SWE 技能工具。

### 何时选用

任何运行 YXSpec SWE 分析、架构、编码、验证或 MBD 开发技能的部署都应选用它，因为这些 skill 的步骤 cell 调用这些工具，而不再在每个技能包中携带 Python 脚本。不运行这些技能的部署无需安装。

### 最小配置

```yaml
- id: yxspec-swe-skills
  name: '@deepseek-ai/dsh-yxspec-swe-skills'
```

插件不接受配置字段。路径相对调用 agent 的工作目录解析。

### 工具

每个工具对应一个已转换 CLI 脚本或合并后的脚本族，并返回 `{ exitCode, output, data }`。

| 分组 | 工具 |
|---|---|
| 核心共享辅助 | `yxspec_swe_coding_batch` `yxspec_swe_coding_review` `yxspec_swe_gate_check` `yxspec_swe_implicit_coverage` `yxspec_swe_pipeline_state` `yxspec_swe_plan_io` `yxspec_swe_probe_interfaces` `yxspec_swe_probe_module_state` `yxspec_swe_protocol_extractor` `yxspec_swe_resolve_workspace` `yxspec_swe_scan_arch` `yxspec_swe_scan_changes` `yxspec_swe_shared_file_groups` `yxspec_swe_srs_lookup` `yxspec_swe_submodule_commit` `yxspec_swe_track_env` `yxspec_swe_transition` `yxspec_swe_yxspec_naming` |
| 需求分析 | `yxspec_swe_brief_domain_brief` `yxspec_swe_config_from_prd` `yxspec_swe_config_inject_implicit` `yxspec_swe_config_inject_ue` `yxspec_swe_config_split_tracks` `yxspec_swe_cross_track_gate` `yxspec_swe_dispatch_domain_parallel` `yxspec_swe_display_api_closure` `yxspec_swe_gen_signal_binding` `yxspec_swe_index_doc_anchor` `yxspec_swe_index_prd_parse` `yxspec_swe_merge_swr_merge` `yxspec_swe_shard_from_config` `yxspec_swe_uiue_fact_extract` `yxspec_swe_uiue_link_brief` `yxspec_swe_uiue_link_merge` `yxspec_swe_verify_swr_audit` |
| 架构 | `yxspec_swe_arch_brief_build` `yxspec_swe_arch_clq_gate` `yxspec_swe_arch_consistency_gate` `yxspec_swe_arch_freeze_stamp` `yxspec_swe_arch_impl_writeback` `yxspec_swe_arch_track_cfg` `yxspec_swe_contract_cross_module` `yxspec_swe_cr_stub_refill` `yxspec_swe_docgen_generate` `yxspec_swe_freeze_user_confirm` `yxspec_swe_gen_sw_arch` `yxspec_swe_if_contract_assert` `yxspec_swe_judge_needs_review` `yxspec_swe_mapping_shard_build` `yxspec_swe_mapping_shard_merge` `yxspec_swe_mapping_shard_parallel` |
| 架构接口 | `yxspec_swe_gen_if_mod_template` `yxspec_swe_if_index_aggregate` `yxspec_swe_if_index_check` `yxspec_swe_if_zone_assert` `yxspec_swe_ifmod_delta_parallel` `yxspec_swe_index_types_aggregate` `yxspec_swe_plan_shard_merge` `yxspec_swe_plan_shard_parallel` `yxspec_swe_registry_five_source` `yxspec_swe_uiue_api_extract` `yxspec_swe_uiue_mount_audit` `yxspec_swe_uiue_srs_align` |
| 编码计划 | | `yxspec_swe_assemble_plan` `yxspec_swe_auto_resolve` `yxspec_swe_blocking_split` `yxspec_swe_check_irreversible` `yxspec_swe_check_params_schema` `yxspec_swe_collect_check` `yxspec_swe_dispatch_sliding_window` `yxspec_swe_init_index` `yxspec_swe_parse_confirmed_modules` `yxspec_swe_resolution_dialog` `yxspec_swe_resolution_group` `yxspec_swe_resolve_zero_block` `yxspec_swe_slice_registry_slice` |
| 编码执行 | `yxspec_swe_build_check` `yxspec_swe_build_failure_records` `yxspec_swe_build_mcu_check` `yxspec_swe_build_size_report` `yxspec_swe_calc_max_tasks` `yxspec_swe_check_types` `yxspec_swe_check_undeclared_symbols` `yxspec_swe_freeze_interface_freeze` `yxspec_swe_freeze_interfaces` `yxspec_swe_inject_infra_slice` `yxspec_swe_remote_diag` `yxspec_swe_uiue_port` `yxspec_swe_validate_result` `yxspec_swe_wsl_toolchain_sync` |
| 编码验证 | `yxspec_swe_verify_sequence` |
| PC 验证 | `yxspec_swe_build_pc_build_check` `yxspec_swe_check_imei_idle` `yxspec_swe_gate_coding_verify` `yxspec_swe_mqtt_classify` `yxspec_swe_pc_env_manager` `yxspec_swe_restore_close_out` `yxspec_swe_vp_plan_spawn` |
| 集成验证 | `yxspec_swe_integration_brief_io` `yxspec_swe_integration_check` `yxspec_swe_integration_plan` `yxspec_swe_integration_scan` |
| 单元验证 | `yxspec_swe_lcov_gate` `yxspec_swe_scope_scan` |
| MBD 开发 | `yxspec_swe_check_build_coverage` `yxspec_swe_check_mbd_ready` `yxspec_swe_check_mbd_scope` `yxspec_swe_check_port_bridge` `yxspec_swe_gen_chart_table` `yxspec_swe_gen_chart_units` `yxspec_swe_gen_layout_units` `yxspec_swe_gen_rte_contract` `yxspec_swe_gen_rte_stub` `yxspec_swe_init_workspace` `yxspec_swe_matlab_lock` `yxspec_swe_mbd_arch` `yxspec_swe_mbd_gate` `yxspec_swe_mbd_slices` `yxspec_swe_plan_from_arch_gen_layout_units` `yxspec_swe_plan_from_arch_init_workspace` `yxspec_swe_plan_from_arch_slx_layout` `yxspec_swe_plan_from_arch_verify_lock` `yxspec_swe_slx_layout` `yxspec_swe_verify_lock` `yxspec_swe_verify_pc_mbd` |

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节 — 点击展开</summary>

插件声明 `inject = ['tools', 'workingDirectory', 'workspaceRegistry']`，并按与 `yxspec-step` 相同的 YXSpec 项目守卫，为每个已转换 CLI 操作注册一个 `defineTool` 定义。每个工具解析调用 agent 的工作目录，并委派给 `src/core/` 或 `src/scripts/` 下的模块。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 插件身份、注入与 `apply` 入口 |
| [`src/tools.ts`](src/tools.ts) | 工具注册与工作目录解析 |
| [`src/core/`](src/core/) | 共享转换辅助与合并脚本族 |
| [`src/scripts/`](src/scripts/) | 各 skill 的已转换脚本 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [YXSpec 子系统](../../../docs/subsystems/yxspec.zh.md) — 这些技能所属的阶段模型。
- [技能运行时](../yxspec-skill-runtime/README.zh.md) — 这些技能使用的共享步骤协议工具。
- [编码技能工具](../yxspec-coding-skills/README.zh.md) — 部分流程复用的既有修复循环、发布与静态核查工具。
- [工具子系统](../../../docs/subsystems/tools.zh.md) — 这些工具经过的注册与执行管线。

-----

<a id="model-experience"></a>
## 模型体验

### YXSpec SWE 技能工具结果

#### 模型看到什么

每次调用返回一个 JSON 对象 `{ exitCode, output, data }`：`exitCode` 保留原脚本的进程式退出码（`0` 成功），`output` 承载打印文本，`data` 在脚本产出结构化 JSON 时承载该数据。

#### Token 影响

调用前不占 token。每次调用追加一个 JSON 结果；大多数工具只打印简短摘要，分析、架构与审计报告占满生成报告的大小。

#### KV Cache 影响

仅追加。每个结果都是 Session 日志的普通新增，既不改写系统提示词，也不改写任何先前消息，因此对话已产生的 provider 缓存可继续复用。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **已转换脚本正文不纳入逐文件覆盖率** — 本包的注册与执行路由受门禁约束，脚本与核心正文保留覆盖率豁免。
- **Python 子进程包装器已退役** — 已转换模块在进程内运行，旧 `*_subprocess.py` 入口没有宿主工具对应项。
- **外部工具链仍属外部依赖** — 构建、烧录、仿真器与 MCP 操作仍需原脚本调用的本地工具链。
- **部分 Python 重复辅助已移除** — 共享辅助与重复脚本副本已由 `src/core/` 下的共享核心模块取代。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文 — 点击展开</summary>

无。

</details>
