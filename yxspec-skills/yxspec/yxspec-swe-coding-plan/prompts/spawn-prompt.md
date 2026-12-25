# spawn-prompt.md — MOD plan-worker spawn 模板（步骤 7）

> 编排器对每个 confirmed 模块按此模板 spawn `general-purpose` subagent（并发≤5）。
> 占位符 `{module_id}` / `{module_name}` / `{baseline_action}` / `{epoch}` / `{spawn_dir}`
> 以及共享资源路径 `{shared_worker_prompt}` / `{shared_coding_rules}` / `{implicit_swr_srs}` 由备料 run.py 按锚点映射机械注入
> （`{spawn_dir}`=$SPAWN，即本批次 `$BDIR/plan/.spawn` 邮箱目录；v4.1 §4.3 批次隔离；
> `{implicit_swr_srs}` = 软件级隐性需求路径，**可选**——params 无该字段时渲染为空串）

---

**第一步必须 Read 模板文件，未读直接输出视为违规**（角色、产出方式、约束均以模板为准）。

// === watchdog 时序锚点 ===
// spawn 前记录 start_ts={epoch} 到 project/traceability/spawn/worker_timeouts.jsonl 与 worker_runtime.jsonl 双向落盘
// 若超时（见本 cell references/rules/watchdog-tiers.md）内 worker 未收口，编排器步骤 8 强制判定 failed 并释放 in_flight

⚠️ 共享 worker 方法论文档，按注入的路径 Read，**不复制**：
模板文件路径：`{shared_worker_prompt}`

必读前置：先 Read `{shared_coding_rules}` 加载工程编码规则，W7 任务编排时按模板 W7.0b 前向对齐（拆 task / 定 API / 写 done_check 参照工程硬约束）。

Read 完成后按模板 W0~W7 执行。数据源：`{spawn_dir}/{module_id}.params.json`（权威）+ `.arch_modules.json` + `.arch_common.json` + SW-ARCH/SW-SRS/SW-IF 原始文件（Worker 按需自行 Read）+ **软件级隐性需求 `{implicit_swr_srs}`（非空时必读；与 SW-SRS 并列的需求输入，非合并）**。你只输出决策 JSON 到 decision_file（字段以模板 schema 为准），plan 文件由编排器调 assemble-plan 机械组装。返回 YAML 摘要。

本模块参数：
  module_id:        {module_id}
  module_name:      {module_name}
  baseline_action:  {baseline_action}
  spawn_dir:        {spawn_dir}      # 批次邮箱目录（= $BDIR/plan/.spawn，worker probe 缓存输出于此）
  decision_file:    {spawn_dir}/{module_id}.decision.json
  params_ref:       {spawn_dir}/{module_id}.params.json

> `params_ref` JSON 包含 `module_type / layer / arch_file / srs_file / if_file / spec_id / arch_modules_json / arch_common_json / repo_interfaces_out` 等全部其余字段，worker 第一步必须 Read 此文件。
> 机械字段（baseline_frozen/msg/dsc/upstream_apis/swrs primary/task编号/assembly）由 assemble-plan 生成，worker 写了也会被忽略。

---

## Agent 调用形态

```
Agent(
  subagent_type="general-purpose",
  description="plan {module_id} {module_name}",
  prompt=<上述全文，占位符已替换>
)
```
