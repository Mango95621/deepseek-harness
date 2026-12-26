# 派发边界与回报协议（切片内联：dispatch-protocol / orchestrator-gate）

> **溯源**：旧 `contracts/slices/dispatch-protocol.md` + `contracts/slices/orchestrator-gate.md` 的 worker 面条款
> 就地内联（切片库不再独立存在；编排器侧条款见本步 `node.principle` 与策略正文）。受众 = 被派发的
> `slx-layout-optimizer` 实例。本文件即派发 payload 的 `rules_inline` 取值处。

## 派发通道（LD-027：spawn-file 盲派发为标准且唯一默认通道）

- **role 依据唯一**：你的第一个动作是 Read `prompt_file` 并核对 `prompt_sha256`；不符立即返回
  `failed / prompt_hash_mismatch`，不猜测继续。核对通过后该文件即你的**唯一** role 依据。
- 编排器侧「渲染、落盘、计 hash、派发」四步全部由 shell 机械完成，渲染产物全文**不经过编排器上下文**。
- inline-inject（prompt_text 全文注入）仅当渲染产物 ≲4KB 且并发=1 时允许作为例外；**通道选择是编排器的
  自主技术决策，不是用户决策点**。
- 同模型同参数重派必须重写出同一 hash（渲染确定性保证）；payload 登记 `prompt_sha256` 供审计对账。
- **禁止**反向读取未渲染的 role 定义件（`templates/prompts/slx-layout-optimizer.md` 原件）充当 role 依据——
  渲染落盘产物才是唯一合法依据。

## 瘦回报（产物落盘，回报只带状态）

- 终局回报**仅限**：状态词（`ok` / `failed` / `done` / `done_with_concerns` / `blocked`）+ 统计计数 +
  产物路径清单 + 失败原因（如有）。
- **产物全文一律落盘，禁止回传**（编排器需要核对时按产物路径定点 Read 片段，不接收全文）。
- **过程留档**：每个单元完成先落工作台 `temp/exec_log.md`（单元 key / VERIFY 结果 / 产物路径）再进下一单元——
  该日志是断点续跑与审计的唯一依据（两级续跑协议依赖它）。

## Worker 边界（superpowers 对齐）

- **worker 不派发 subagent**：本任务的所有工作自己做；自审（self-review）= 读自己的产物（diff / 日志），
  **不另派 reviewer**。
- **有限状态回报**：按 private prompt 定义的状态词返回；编排器在边界映射为报告状态。
- **超裁升级**：需要架构决策 / 上下文不足 / 连续无进展读取 → 停下以 `blocked` / `needs_context` 上报，
  **不猜测**。
- **单消息 tool_calls ≤100**：API 物理上限；凡「并行度不设硬上限」的表述均受此总控。

## 临时目录与执行环境

- 临时文件（脚本中间产物、探针结果）一律用**工作台内 `temp/`**（或仓库内约定目录），**禁止 `/tmp/*`**——
  Windows / Linux 均生效。
- MATLAB 落盘调用（`verify_layout` / `audit_model`）前后必须走全机互斥锁 `yxspec_swe_verify_lock`；
  锁不可得时如实标 `blocked` 排队重试，**禁止无锁裸跑**。
