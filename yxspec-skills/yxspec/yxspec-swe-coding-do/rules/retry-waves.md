> [yxspec 资产化] 复制自旧仓 `.claude/skills/swe-coding-do-spawn/references/retry-waves.md`——逐字保留（仅加本溯源行），
> 随所属策略 cell 资产化；归位/退役随主会话统一裁决。
# spawn 阶段重试波次（swe-coding-do-spawn·下沉知识）

> 步骤 8 主循环异常收尾 + 步骤 9 自动 rebake + 步骤 9.5 依赖解锁二波补码细则。
> 对应原 swe-coding-do 命令 Step 8 / 9 / 9.5。三波共用 spawn 模型（sliding-window ≤5）与收口（步骤 10）。

## 异常收尾（步骤 8）

> 职责：步骤 7 已描述主循环正常路径（7.7 启动期 spawn + 7.8 事件驱动调度）。本节仅处理两类异常收尾。

### 8.1 中断恢复

若主循环中途中断，重新运行时先扫描 `$DO_DIR/coding-result-MOD-*.md`。对每个结果文件先调 `yxspec_swe_validate_result { resultFile: '<result>' }` 校验 schema（不通过视为 failed），通过后再按以下规则判定：

- `self_check: passed` 且 `next_task` 为空/不存在 → 直接更新索引为 `done`
- `self_check: passed` 且 `next_task` 非空 → 更新索引为 `partial_done`，notes 写 `next_task={result.next_task}`，入 pending 队尾待续跑
- 其他状态 → 保持原状态，由步骤 6 重新判定

### 8.2 worker 超时处理

读取其结果文件：
- 结果文件存在且 `self_check: passed` → 走正常收口（含 10.5 partial_done 判定）
- 结果文件存在但 `self_check: failed/partial` → 走 10.4 / 10.5
- 结果文件不存在 → **零阻塞**：`yxspec_swe_transition { module: '<module_id>', to: 'failed', extraField: ['notes=worker 超时无结果'] }`，落 UF 候选（避免回滚 planned 卡中间态，后续可经步骤 9 rebake 一轮）；其余模块继续

## rebake（步骤 9，主循环结束后触发一轮）

### 9.1 收集本轮失败模块

取步骤 6 执行清单中 mode=normal 的模块（本轮首次尝试），筛选最终 `status=failed` 的。**排除 review_failed 粘性模块**（review-gate 拦截属代码质量问题，rebake 同代码无意义，步骤 10.3 已保持 failed + UF，不进 rebake）。

- **优先**：从主路径 `coding-result-{module_id}.md` 读（worker 刚写入但 reconcile 尚未触达）
- **兜底**：主路径无 result（reconcile 已移到归档）→ 扫 `$DO_DIR/archive/coding-result-{module_id}.failed-*.md`，按文件名时间戳降序取最新：`ls -1t $DO_DIR/archive/coding-result-{module_id}.failed-*.md 2>/dev/null | head -1`（失败 result 由 `yxspec_swe_pipeline_state` 归档，每模块保留最近 3 份）
- **排除**：主路径与归档均无 result 的模块（无上下文，无法构造 previous_failures）
- 收集为空 → 直接进步骤 9.5（或 build 阶段）

### 9.2 构造 rebake 参数

读 result 获取失败原因：

| 失败类型 | 判定依据 | previous_failures 来源 |
|---------|---------|-------------------------|
| worker 自检 failed | result.notes 含 fix_hint 或失败描述 | 从 notes 提取文件路径、行号、失败原因 |

rebake spawn 参数：`baseline_action=evolve`、`max_tasks=1`（fix 聚焦语义，重跑单个失败业务 TASK）、`start_task=失败业务 TASK ID`，previous_failures 按上表构造。

> previous_failures 格式约定（与 coding-worker 接收约定对齐）：每条至少含 `.file`（源文件路径）和 `.line`（行号）。worker 据此收窄修改 scope 和 TBD 硬门检测范围。
> new 模块 stub 已在 freeze 阶段落地，故 rebake 统一按 evolve 处理。

### 9.3 并行 spawn rebake worker

滑动窗口并行（并发上限 5，与步骤 7 同模型）。收口走步骤 10 标准序列（读 result→review-gate→写索引→commit→mark-success）。rebake 候选已排除 review_failed 粘性；rebake 中若再次触发 review-gate 失败则按 10.3 保持 failed 不再 rebake。

### 9.4 防死循环（每模块仅 rebake 一次）

每模块只 rebake 一次。rebake 仍 failed → **零阻塞**：保持 failed（notes=rebake 仍失败），落 UF 候选，不再入队；不拖垮全局。

## 二波补码（步骤 9.5，rebake 之后一轮）

> 目的：消除「consumer 先于 provider 完成」导致的**时序性** task_blockers 跳过。主循环并行调度下 consumer 可能先于 provider 完成，其 result `tasks_blocked[]` 引用的上游符号（API/消息 SID）在 provider 后落地后即可补码。
> 适用范围：仅处理 self_check=passed/done_with_blocked_tasks 但有 tasks_blocked 的模块；不处理步骤 9 rebake 候选（self_check failed 走 rebake）。

### 9.5.1 收集可解锁的 blocked TASK

扫本轮所有 result（主路径 `coding-result-{module_id}.md`）的 `tasks_blocked[]`，对每个 blocked TASK：

1. 解析阻塞原因中引用的上游符号（provider 模块的 API 名、消息 SID 宏、跨模块函数名）
2. grep 工程内（`{effective_path}` + 依赖头文件目录）确认该符号**本轮已落地**（非 freeze stub、有真实实现体，非 INTERFACE-FREEZE STUB 标记）
3. 符号已落地 → 该 blocked TASK **可解锁**；符号仍缺失（上游未落地或仍 stub）→ 保持 blocked，不入二波（真实跨模块缺失，走 UF / 变更管理流程）

> 本步 grep + 判定在主线程执行（轻量、结论直接驱动调度，不另起 subagent）。

### 9.5.2 续跑（partial_done 续跑语义）

对含可解锁 blocked TASK 的模块，以续跑模式 spawn 一轮 coding-worker：
- `baseline_action=evolve`、`start_task=可解锁的 blocked TASK ID`、`max_tasks=可解锁 TASK 数`
- worker prompt 附加 previous_failures：原 result 的 blocked 原因 + 上游符号已落地的 grep 证据（文件:行号），让 worker 收窄修改 scope
- sliding-window 并发上限 5，与步骤 7 同模型

### 9.5.3 收口 + 防死循环

收口走步骤 10 标准序列（review-gate→写索引→commit→mark-success）。补码成功的 blocked TASK 转 done；模块全部 TASK done → done，仍有 blocked → done_with_blocked_tasks。

**每模块仅二波补码一次**。补码后仍有 blocked TASK（新发现或仍缺上游）→ 保持现状，落 UF 候选，不再入队；不拖垮全局。

> 二波补码结束后由编排门禁 `--gate build` 放行进入 build 阶段。编译验证覆盖原始 done + rebake 成功 + 二波补码成功的模块。
