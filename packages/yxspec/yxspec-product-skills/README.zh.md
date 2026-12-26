---
description: "YXSpec 产品技能：把 PRD 分析、澄清、初始化、评审、变更与产品迁移脚本操作暴露为宿主工具。"
kind: "package-reference"
---

# @deepseek-ai/dsh-yxspec-product-skills

[English](README.md) | 中文

## 概述

用 `dsh-yxspec-product-skills` 以宿主工具执行 YXSpec 产品技能的确定性操作，而不再在各 skill 中携带 Python 脚本：PRD 解析与覆盖检查、澄清问答摄取与渲染、项目初始化、评审裁决与计划检查、系统分析与架构门禁、变更影响与索引重建、反馈登记与产品迁移。各工具保留原脚本的参数、文件、消息与退出码行为，并以 JSON 返回。这些工具只在项目声明了 YXSpec 流程的会话中激活。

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

任何运行 YXSpec 产品分析、初始化、澄清、评审、变更或迁移技能的部署都应选用它，因为这些 skill 的步骤 cell 调用这些工具，而不再在每个技能包中携带 Python 脚本。不运行这些技能的部署无需安装。

### 最小配置

```yaml
- id: yxspec-product-skills
  name: '@deepseek-ai/dsh-yxspec-product-skills'
```

插件不接受配置字段。路径相对调用 agent 的工作目录解析。

### 工具

每个工具对应一个已转换 CLI 脚本或合并后的脚本族，并返回 `{ exitCode, output, data }`。

| 分组 | 工具 |
|---|---|
| 核心共享辅助 | `yxspec_product_scan_changes` |
| PRD 分析 | `yxspec_product_config_completeness` `yxspec_product_pipeline` `yxspec_product_pre_extract_gap_scan` `yxspec_product_recall_check` |
| 初始化 | `yxspec_product_audio_index` `yxspec_product_bucket_volume_greedy` `yxspec_product_dispatch_sliding_window` `yxspec_product_init_copy_native` `yxspec_product_init_manifest_scan` `yxspec_product_init_summary_gen` `yxspec_product_merge_amb` |
| 扫描清单初始化 | `yxspec_product_init_scan_manifest_copy_native` `yxspec_product_init_scan_manifest_manifest_scan` `yxspec_product_init_scan_manifest_summary_gen` |
| 澄清 | `yxspec_product_apply_back` `yxspec_product_export_decisions` `yxspec_product_gen_rules` `yxspec_product_import_batch` `yxspec_product_ingest_clq` `yxspec_product_log_gen` `yxspec_product_template_gen` |
| 系统澄清 | `yxspec_product_answer_collect` `yxspec_product_binding_consolidate` `yxspec_product_matrix_three_phase` `yxspec_product_render_prompt` `yxspec_product_rules_parity_check` `yxspec_product_writeback_prd_index` |
| 系统分析 | `yxspec_product_batching_domain_greedy` `yxspec_product_quality_cross_phase` `yxspec_product_sys_analysis_impact_stub_refill` |
| 系统架构 | `yxspec_product_arch_worker_single_worker` `yxspec_product_brief_consolidated` `yxspec_product_quality_gate_four_state` `yxspec_product_sys_arch_impact_stub_refill` |
| 评审 | `yxspec_product_plan_lint` `yxspec_product_stage_router_matrix` `yxspec_product_verdict_auto` |
| 变更管理 | `yxspec_product_crdoc_assemble` `yxspec_product_diff_rule_based` `yxspec_product_index_rebuild` `yxspec_product_infer_cascade` `yxspec_product_stub_per_stage` |
| 反馈 | `yxspec_product_create_uf_register` `yxspec_product_feedback_ops` `yxspec_product_fix_dispatch_scoped_subagent` `yxspec_product_verify_close_scoped_subagent` |
| 上游反馈 | `yxspec_product_candidate_build` `yxspec_product_cause_classify` |
| 流程迁移 | `yxspec_product_hash_baseline` `yxspec_product_validate_migration_package` |
| 流程迁移载体 | `yxspec_product_prd_config` `yxspec_product_prd_coverage` `yxspec_product_prd_lease` `yxspec_product_prd_retry` `yxspec_product_prd_signoff` `yxspec_product_prd_state` `yxspec_product_prd_watchdog` `yxspec_product_ut_report` |
| 产品迁移 | `yxspec_product_yxspec_to_product` |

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
