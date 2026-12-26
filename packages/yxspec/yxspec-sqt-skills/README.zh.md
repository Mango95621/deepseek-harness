---
description: "YXSpec SQT 技能：把自动化测试、用例设计、追溯、策略、脚手架、缺陷反馈与 PC 验证脚本操作暴露为宿主工具。"
kind: "package-reference"
---

# @deepseek-ai/dsh-yxspec-sqt-skills

[English](README.md) | 中文

## 概述

用 `dsh-yxspec-sqt-skills` 以宿主工具执行 YXSpec SQT 技能的确定性操作，而不再在各 skill 中携带 Python 脚本：自动化测试范围选择、设备 profile、稳定性与长稳采集、用例设计门禁、TR 分析、策略审计、脚本生成、缺陷反馈检查、脚手架与 PC 端运行验证。各工具保留原脚本的参数、文件、消息与退出码行为，并以 JSON 返回。这些工具只在项目声明了 YXSpec 流程的会话中激活。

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

把插件挂载到领域服务旁边，声明了 YXSpec 流程的项目的会话就能使用该技能工具。

### 何时选用

任何运行 YXSpec SQT 自动化测试、用例设计、追溯、策略、缺陷反馈、脚手架或 PC 验证技能的部署都应选用它，因为这些 skill 的步骤 cell 调用这些工具，而不再在每个技能包中携带 Python 脚本。不运行这些技能的部署无需安装。

### 最小配置

```yaml
- id: yxspec-sqt-skills
  name: '@deepseek-ai/dsh-yxspec-sqt-skills'
```

插件不接受配置字段。路径相对调用 agent 的工作目录解析。

### 工具

每个工具对应一个已转换 CLI 脚本或合并后的脚本族，并返回 `{ exitCode, output, data }`。

| 分组 | 工具 |
|---|---|
| 核心共享辅助 | `yxspec_sqt_scan_changes` `yxspec_sqt_yxspec_naming` |
| SQT 自动化测试 | `yxspec_sqt_cat_log` `yxspec_sqt_commit` `yxspec_sqt_defect_host_skill_check` `yxspec_sqt_diagnose_reset` `yxspec_sqt_flash_device` `yxspec_sqt_ota_flash` `yxspec_sqt_parallel_sliding_window` `yxspec_sqt_profile_yaml_lite_profile` `yxspec_sqt_run_selector_route` `yxspec_sqt_search_log` `yxspec_sqt_soak_resident_collect` `yxspec_sqt_sqt_auto_test_check` `yxspec_sqt_test_stability_check` `yxspec_sqt_verify_fields` `yxspec_sqt_verify_sequence` |
| SQT 用例设计 | `yxspec_sqt_arch_ctx_load` `yxspec_sqt_collect_check` `yxspec_sqt_coverage_gate` `yxspec_sqt_dispatch_batch_dispatch` `yxspec_sqt_frame_check` `yxspec_sqt_index_check` `yxspec_sqt_sqt_case_design_cr_stub_refill` `yxspec_sqt_sqt_case_design_gate` `yxspec_sqt_sqt_case_design_guard` |
| SQT TR 分析 | `yxspec_sqt_load_gate_load_gate` `yxspec_sqt_quantify_tr_metrics` `yxspec_sqt_rollup` `yxspec_sqt_sqt_tr_analysis_check` `yxspec_sqt_sqt_tr_analysis_cr_stub_refill` `yxspec_sqt_sqt_tr_analysis_gate` `yxspec_sqt_sqt_tr_analysis_guard` |
| SQT 策略 | `yxspec_sqt_audit` `yxspec_sqt_sqt_strategy_cr_stub_refill` `yxspec_sqt_sqt_strategy_gate` `yxspec_sqt_sqt_strategy_guard` |
| SQT 脚本生成 | `yxspec_sqt_cap_run` `yxspec_sqt_diff_run` `yxspec_sqt_freeze_run` `yxspec_sqt_gen_run` `yxspec_sqt_sqt_script_gen_gate` `yxspec_sqt_tc_run` |
| SQT 缺陷反馈 | `yxspec_sqt_checker` `yxspec_sqt_generate_sqt_dr` `yxspec_sqt_sqt_defect_feedback_gate` `yxspec_sqt_sqt_defect_lifecycle` |
| SQT 脚手架 | `yxspec_sqt_pairing_scaffold` `yxspec_sqt_promote_apply` `yxspec_sqt_readiness_scan` `yxspec_sqt_scope_resolve` |
| PC 验证 | `yxspec_sqt_check_params_compat` `yxspec_sqt_pc_build_check` `yxspec_sqt_pc_gate_tour` `yxspec_sqt_pc_gate_visualize` `yxspec_sqt_pc_log_search` `yxspec_sqt_pc_migrate_check` `yxspec_sqt_pc_pos_gate` `yxspec_sqt_pc_req_trace` `yxspec_sqt_pc_run` `yxspec_sqt_pc_smoke_run` `yxspec_sqt_pc_snapshot_run` `yxspec_sqt_pc_visual_check` `yxspec_sqt_pc_visual_diff` |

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
- [工具子系统](../../../docs/subsystems/tools.zh.md) — 这些工具经过的注册与执行管线。

-----

<a id="model-experience"></a>
## 模型体验

### YXSpec 技能工具结果

#### 模型看到什么

每次调用返回一个 JSON 对象 `{ exitCode, output, data }`：`exitCode` 保留原脚本的进程式退出码（`0` 成功），`output` 承载打印文本，`data` 在脚本产出结构化 JSON 时承载该数据。

#### Token 影响

调用前不占 token。每次调用追加一个 JSON 结果；大多数工具只打印简短摘要，分析、评审与审计报告占满生成报告的大小。

#### KV Cache 影响

仅追加。每个结果都是 Session 日志的普通新增，既不改写系统提示词，也不改写任何先前消息，因此对话已产生的 provider 缓存可继续复用。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **已转换脚本正文不纳入逐文件覆盖率** — 本包的注册与执行路由受门禁约束，脚本与核心正文保留覆盖率豁免。
- **Python 子进程包装器已退役** — 已转换模块在进程内运行，旧 `*_subprocess.py` 入口没有宿主工具对应项。
- **外部工具链仍属外部依赖** — 构建、设备、仿真器与可视化操作仍需原脚本调用的本地工具。
- **部分 Python 重复辅助已移除** — 共享辅助与重复脚本副本已由 `src/core/` 下的共享核心模块取代。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文 — 点击展开</summary>

无。

</details>
