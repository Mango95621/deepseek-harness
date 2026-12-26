> [yxspec 资产化] 复制自旧仓 `.claude/skills/swe-coding-do-spawn/templates/worker-prompt.md`——逐字保留（仅加本溯源行），
> 随所属策略 cell 资产化；归位/退役随主会话统一裁决。
# coding-worker spawn prompt 模板（swe-coding-do-spawn·模板）

> 步骤 7.6 构造的 yxspec-coding-worker prompt 骨架。对应原 swe-coding-do 命令 Step 7.6。
> 编排器按本模板填充占位符后 `Agent(subagent_type="yxspec-coding-worker", run_in_background=true)` spawn。
> worker 启动时强制先加载 编码规则 skill（编码红线唯一权威源），并按其 §0 功能域路由判定目标工程域（MPU → cpp-mpu 域文档；MCU → c-mcu 域文档；按 `project_path` 判定）；加载后若 `infra_slice_ref` 文件非空，再 Read 它（该模块用到的基础设施用法明细——红线仍以 编码规则 §5 持久化存储等为准，infra_slice 只提供详细签名 + 踩坑）。

```yaml
module_id: {module_id}
module_name: {module_name}
baseline_action: {new|evolve}
coding_plan_file: {plan_file}      # 编排器用 read-index-module 从 INDEX.plan_file 注入（批次路径，不硬编码）
result_dir: {do_dir}               # 批次 do 目录（coding-result/checkpoint/probe 写入于此，v4.1 §4.3）
arch_file: {ARCH_FILE}            # 从 INDEX frontmatter 读，所有 MOD 共享
srs_file: {SRS_FILE}              # 从 INDEX frontmatter 读，所有 MOD 共享
project_path: {effective_path}
source_files:                     # 必须从 MOD plan frontmatter 读取，不得自行推导
  - project/source/app_src/{features|common|al}/{...}/{module_name}.c    # C 工程
  - project/source/app_src/{features|common|al}/{...}/{module_name}.h
  # MPU C++ 工程：project/source/mpu/app/project/src/app/{HMI|LogicCtrl|McuComm}/{module_name}.cpp / .h
  # MCU 协处理器 C 工程：project/source/mcu/app/source/{app|dal|hal}/.../{module_name}.c / .h
  #   （装配注册点 source/hal/kernal/c/os_reg.c 的 s_msg_tbl_*/s_init_tbl_*、dal/driver 层 .def 声明
  #    属装配 task 的 target_files 范围，见 c-mcu §3）
complexity_hint:                  # worker 自检「单 TASK LoC 是否超量」+ 决定是否提前 partial 截断
  swr_count: {swr_count}
  api_count: {api_count}
  msg_count: {msg_count}
# 引用式传递：context pack（含 upstream_apis / swrs / protocol_context / unresolved / resolution / pp_additions / recsave_additions 等；pp_additions/recsave_additions 为本模块声明的 PP/RECSAVE 持久化配置扩展，coding-worker 据 task target_files 跨 provider 配置文件落码，落点 + 红线以 模块 API 速查 §C / 编码规则 §5 为准）
context_pack: {spawn_dir}/context_{module_id}.json
# 基础设施用法切片（yxspec_swe_inject_infra_slice 据 upstream_apis 从 模块 API 速查 切的 ### 章节；空文件=模块未用已映射基础设施，跳过 Read）
infra_slice_ref: {spawn_dir}/infra_slice_{module_id}.md
# 执行宪法（worker-doc-base 切片）已由渲染阶段内联进本 prompt 正文，不另设 shared_context 引用
# 步骤 7.2 动态计算的 max_tasks
max_tasks: {max_tasks}
# —— 以下为可选字段，仅特定场景附加 ——
# 仅含 blocking_for_TASK 未决议项时附加（步骤 6 派生；已决议项一律不透传）
task_blockers:
  {TASK-XXX}: [{U-AAA}, {U-BBB}]
# 仅步骤 9 rebake / 步骤 9.5 二波补码模式附加
previous_failures:
  - file: {源文件路径}
    line: {行号}
    snippet: "{问题片段}"
    reason: "{失败/blocked 原因，如 tbd_residue: ...}"
```

## 填充注意事项

- `source_files` 必须从 MOD plan frontmatter 读取，不得自行推导
- `arch_file` / `srs_file` 从 INDEX frontmatter 读取（freeze 阶段步骤 2 已加载到 $ARCH_FILE/$SRS_FILE）
- `complexity_hint` 用于 worker 自检「单 TASK LoC 是否超量」以及决定是否提前 partial 截断
- `task_blockers` 由步骤 6 派生（**仅未决议项**：已决议的 blocking_for_TASK 一律不在内——其 decision 经 context_pack `resolution[]` 字段传给 worker 落地实现，对应 TASK 正常编码、不跳过）；worker 收到 task_blockers 后按 coding-worker 的跳过逻辑处理对应 TASK
- `previous_failures` 仅在步骤 9 自动 rebake 模式 / 步骤 9.5 二波补码模式附加（每条至少含 .file 和 .line）

## 字段优先级

若 worker 收到的 prompt 中同时存在 `context_pack` 和 `upstream_apis` 字段，优先使用 `context_pack`，忽略直接传递的字段。
