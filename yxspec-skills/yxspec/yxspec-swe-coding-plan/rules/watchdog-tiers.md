# watchdog 分档与运行时变量（swe-coding-plan-spawn·下沉知识）

> watchdog 分档 + 运行时变量实际机制（按磁盘实况，非文档表照抄）。

## watchdog 阈值表（步骤 8a，按 module_type 分档）

| module_type | 默认阈值（秒） | 说明 |
|-------------|---------------|------|
| `plain_logic` | 600 | 纯逻辑模块，无协议交互，10min |
| `pp_user` | 600 | PP 用户模块，10min |
| `mixed` | 1500 | 业务 + 协议混合，25min 覆盖 SWR×7~10 + DSC/msgbus |
| `protocol` | 2400 | 纯协议模块，40min 覆盖复杂帧解析 + 状态机 |

判定逻辑（`yxspec_swe_collect_check { check: 'watchdog', moduleId: '...', spawnDir: '...' }`）：
- start_ts 取自 `worker_timeouts.jsonl`（该 module_id 最后一条）
- module_type 取自 `project/traceability/spawn/{module_id}.params.json`
- 超时 = `start_ts > 0 且 (now_ts - start_ts) > threshold`

**环境变量覆盖**：`YXSPEC_PLAN_WATCHDOG_OVERRIDE`，格式 `plain_logic=900,mixed=1800,protocol=2700`，
缺失值回落上表。优先级高于默认表。

> 阈值是经验值。如典型 worker 超出阈值 >20%，先排查 worker 内部卡点（SW-ARCH 大文件解析、协议字段深查），
> 再考虑上调。

## 运行时变量实际机制（按磁盘实况，非 §A.1 文档表）

⚠️ 旧命令 §A.1 表声称 `last_run_state.json` 由 `yxspec_swe_plan_io write-last-run` 写、`worker_runtime.jsonl`
由 `yxspec_swe_plan_io append-worker-runtime` 写——**经核实 `yxspec_swe_plan_io` 无此子命令**（文档漂移）。实际机制：

| 文件 | 实际写入方 | 实际读取方 |
|------|-----------|-----------|
| `worker_runtime.jsonl` | 编排器 inline `echo >>` 追加（步骤 6 start + 步骤 8 end） | 人工诊断（无脚本 reader） |
| `worker_timeouts.jsonl` | 编排器 inline `echo >>` 追加（步骤 6 start_ts） | `yxspec_swe_collect_check { check: 'watchdog', ... }` |
| `last_run_state.json` | **从未落盘**（`yxspec_swe_plan_io` 无该子命令） | 续跑判定改用**产物存在性**（见编排命令步骤 0） |
| `project/traceability/spawn/{module_id}.params.json` | `yxspec_swe_scan_arch { command: 'contract-slice', ... }`（步骤 4） | worker + assemble-plan |
| `project/traceability/spawn/{module_id}.decision.json` | worker W0~W7 完成后自落盘 | 步骤 8 收口 + assemble-plan |

> 失效策略：worker_runtime.jsonl / worker_timeouts.jsonl session 内有效、结束冻结；
> params / decision 在 plan session 内有效、assemble 后冻结。
