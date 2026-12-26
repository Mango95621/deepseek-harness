> [yxspec 资产化] 复制自旧仓 `.claude/skills/swe-coding-do-spawn/references/worker-contract.md`——逐字保留（仅加本溯源行），
> 随所属策略 cell 资产化；归位/退役随主会话统一裁决。
# spawn 阶段 worker 契约（swe-coding-do-spawn·下沉知识）

> 规则，非执行步骤。对应原 swe-coding-do 命令 Step 7.1/7.3/7.5/7.6 的接口消费约定与编码约束速查。
> ⚠ 编码约束的**唯一权威源**是 编码规则 skill 与 yxspec-coding-worker agent；本页仅编排侧速查，
> 与 worker 内 编码规则 加载内容冲突时以 编码规则 为准。

## 步骤 7.1：plan frontmatter 信号字段（spawn 前对每候选模块读取）

- `task_count` / `swr_count` / `api_count` / `msg_count`：复杂度信号
- `protocol_related` / `protocol_docs`：协议加固上下文
- `source_files`：透传 worker
- `swrs[]`（含 srs_anchor / role）：转 swrs_anchors 透传
- `upstream_apis[]`：可信白名单透传
- `unresolved[]` / `resolution[]`：决议链路透传
- `tasks[]`：worker 自读，编排器只透传 plan 路径
- `repo_interfaces_file`：补登白名单 JSON 路径

> `arch_file` / `srs_file` 从 **INDEX frontmatter** 读取（freeze 阶段步骤 2 已加载到 $ARCH_FILE/$SRS_FILE），所有 MOD 共享，不在 MOD plan 重复写入。

## 步骤 7.3：spawn 附加参数表

| 触发条件 | spawn 附加参数 |
|---|---|
| 全部模块 | `max_tasks` 由步骤 7.2 动态计算填入 |
| `protocol_related == true` | 附加 `protocol_context: {docs: [...]}` |
| 含 `blocking_for_TASK-*` unresolved | 附加 `task_blockers: {TASK-XXX: [U-AAA, ...]}`（仅未决议项，见下） |

## task_blockers 派生（步骤 6，仅未决议项强制）

对每候选模块调 `yxspec_swe_plan_io { command: 'read-resolution', planFile: '<plan_file>' }` 取 `unresolved_pending[]`（plan_io 已实现 severity≠resolved ∧ id∉resolution[] 的闭合语义），仅从 **pending** 项收集 severity 形如 `blocking_for_TASK-XXX` 的项，构造 `task_blockers={TASK-XXX:[U-AAA,...]}` 透传 worker。

> **已决议项一律不透传**：resolution[] 已闭合的 U 项（read-resolution 不在 unresolved_pending 中）即使 severity 仍是 blocking_for_TASK-XXX 也**不计入** task_blockers——其 decision 经 context pack resolution[] 字段传 worker 按 decision 落地实现，对应 TASK 正常编码、不跳过。把已决议项当 blocker 透传会导致 worker 跳过本该按 decision 实现的 TASK。

## 接口消费约定（spawn 前对每候选模块读 if_file/if_dir 后分层消费）

- **retain / evolve API**：禁止 Read IF-MOD / INDEX，签名与设计意图均以既有 `.h` Doxygen 为准（防人读文档漂移）
- **new API**：`<module>_if.h` 由 freeze 从 IF-MOD 机械生成、仅含函数声明（Doxygen 未随迁），实现时若 stub `.h` 缺 `@param`/`@note`/`@pre` 等设计意图，允许按 API 名锚点 Read IF-MOD 对应 `### <api>` 段（窗口模式，禁全文）补齐参数语义 / 调用约束 / 错误码业务含义
- **签名权威**：仍为 `.h` + plan `upstream_apis[]`，不得据 IF-MOD 推导或修改签名

> **SW-IF evidence 缺失处理**：若 plan frontmatter 中的 `if_file` 不存在，仅报告 warning，不阻断 do 阶段。do 阶段以已冻结的 `upstream_apis[]`、`resolution[]`、`repo_interfaces_file` 为准，禁止重新从 SW-IF 推导或修改 API 签名。

## 步骤 7.6 worker prompt 字段优先级

若 worker 收到的 prompt 中同时存在 `context_pack` 和 `upstream_apis` 字段，优先使用 `context_pack`，忽略直接传递的字段。

## 编码约束速查（编排侧，权威在 编码规则 skill / yxspec-coding-worker agent）

| 规则 | 说明 |
|------|------|
| 读 plan + SW-SRS 窗口 | 按 swrs_anchors 局部读取，禁全文读 SW-SRS / SW-ARCH |
| 日志接口优先 | 编码前先 grep 项目日志宏，有则用，无则降级 printf |
| 日志场景（强制） | init 开始/成功/失败、uninit、入参异常、外部调用失败、状态机切换、关键配置参数 |
| 日志等级规范 | `[ERR]` 错误路径；`[INF]` 关键状态；`[DBG]` 周期/高频（须降频或 ifdef） |
| 增量修改 | evolve 模块先读现有文件，只改差异部分 |
| 头文件先写 | 先 .h 后 .c，保持签名一致 |
| **SWR-REF 标注** | 公共函数必须标 `@note SWR-REF: SWR-FUN-XXXX`；co-impl 标 `(co-impl, primary=MOD-NNN)` |
| **upstream_apis 信任** | plan 已 grep 校验，worker 直接使用；遇缺失走 search-first 工作流 |
| **task_blockers 单 TASK 跳过** | 仅跳该 TASK，模块其它 TASK 继续；blocked 状态不计 executed_count |
| **resolution 落地** | 已决议 unresolved 按 resolution.decision/action 实现；followup_arch_update 注释含 TODO-ARCH-UPDATE 前缀 |
| **文件最少化** | simple 模块（api≤5 且 swr≤3）仅产出 .h + .c 两个文件 |
| **禁止空壳** | 无状态模块 init/uninit 精简为仅 return RTN_OK，不写日志/状态管理代码 |
| **禁止过度封装** | 单实现不拆接口层；不创建无校验的 getter/setter；不写仅转发的包装函数 |
| **精简注释** | 简单函数（≤1 参数、≤2 返回码）可用单行 `/* SWR-REF: xxx */` 替代完整 Doxygen |
