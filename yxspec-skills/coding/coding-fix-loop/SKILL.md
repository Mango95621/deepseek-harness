---
name: coding-fix-loop
description: 统一 swe-coding-do Step 11（编译错误，hard_cap 3）+ yxspec-swe-coding-verify §6（验证错误，hard_cap 默认 8）的失败修复循环。包含 fix_context 构造、spawn fix-worker、mark-fix-round、三元组卡死检测、同 failure_type 连续 2 轮 abort、回调上游 revalidator。由命令编排器调用，不直接面向用户。
---

# coding-fix-loop — 统一失败修复循环

## 修复纪律（fix-worker 强制，2026-09-07 嵌入）

所有 fix-worker 在动手改代码前必须遵守**需求驱动的根因修复**：

1. **先查真理源，再改代码**：修复依据按优先级取
   **PRD/需求规格**（`project/inputs/baselines/产品需求规格书*/`、`project/knowledge/concepts/`）
   > **协议契约**（`project/specs/protocols/*.json`；双轨跨处理器行为 = 协议 V2.0 原文 `project/inputs/parsed/03_功能规范与通信协议/多媒体屏_协处理器与主处理器通信协议V2.0(260814)(1).md`）> **UI/UE 设计坐标**（ui-lvgl / uiue specs 源头，仅MPU 轨挂 UIUE 双树）> 实现现状（无权威性）。failure_record 里没有需求依据的修复方案 = 瞎猜，禁止开工。
2. **fix-worker 必须按 编码规则 §0 功能域路由落码**：MPU C++ 工程（`project/source/mpu/app` / `.cpp`）加载 cpp-mpu 域文档；MCU 协处理器工程（`project/source/mcu/app` / 协处理器轨）加载 c-mcu 域文档（X-Macro 注册表 / toolbox / printf_com / Keil 构建——禁止按 C 工程 MODULE_DECLARE/utils 口径修MCU 代码）。修复 = 改代码使行为符合真理源，禁止以下**假通过**形态：
   - 改断言期望值 / 放宽 tolerance / 改 timeout 让 FAIL 变 PASS；
   - 跳过、注释、删除失败用例或断言行；
   - mock/stub 被测路径、伪造 cache/日志输出让断言空转；
   - 只消报错信息（如加大缓冲、吞异常）不治根因；
   - 禁止骨架化（TODO/空函数/`return 0` 桩）。
3. **spec/断言与代码冲突**：先裁决谁是真理源——实现错→修代码；需求真的变了→
   受控 spec 变更（引用需求条目编号 + 变更依据 + 留痕，需 review）。
   **静默改 spec 期望 = 假通过的另一形态**。
4. worker self_check 必须附**需求依据**（条目编号/协议字段/设计坐标来源），
   无依据的 self_check=passed 不予采信（process-results 侧抽查）。

## 入口

fix_loop.py 提供双 action 模式，由编排器在修复循环中分步调用：

### 1. 生成 Worker spawn 参数

```bash
python3 .agents/skills/coding-fix-loop/scripts/fix_loop.py \
  --action build-spawn-params \
  --mode {build_fix|verify_fix} \
  --failure-records-json <path> \
  --round <N> \
  --result-dir project/tasks/coding-{do|verify}/
```

输出: spawn 参数 JSON 数组（每项含 module_id / subagent_type / description / prompt_params）

### 2. 处理本轮 Worker 结果

```bash
python3 .agents/skills/coding-fix-loop/scripts/fix_loop.py \
  --action process-results \
  --mode {build_fix|verify_fix} \
  --failure-records-json <path> \
  --worker-results-json <path> \
  --round <N> \
  --result-dir project/tasks/coding-{do|verify}/
```

输出: `{passed_modules, failed_modules, stuck_modules, next_action, errors_json_path}`

### 编排器典型调用序列

```
1. 构造 failure_records JSON → 调 build-spawn-params → 得 spawn 参数列表
2. 按滑动窗口并行 spawn fix-workers（Agent 工具，sliding-window 并发上限 5）
3. 收集 worker results → 调 process-results → 得 next_action
4. next_action=continue → round+1, 回到步骤 1
   next_action=all_passed → 退出修复循环
   next_action=halt_stuck / halt_max_rounds → 写报告退出
```

## 重试上限

| mode | hard_cap | 默认 confidence | 触发命令 |
|------|----------|----------------|----------|
| build_fix | 3 | high (compile error 多数 high) | swe-coding-do Step 11 |
| verify_fix | 8（可授权放宽） | 按 failure_type 表 | swe-coding-verify §6 |

## failure_records JSON Schema

详见 build_fix_context.py `FAILURE_TYPE_SCHEMA`（唯一权威，共 10 种）：
- compile_error / reset_detected / g1_missing / g2_missing
- c4_broken / c4_partial / boot_loop / s1_unstable / static_contract_missed
- protocol_compliance（协议契约合规失败：F5 字段契约失配 / E1 激励注入用例失败；case_id/field/expected/actual/protocol_anchor/retest_k 走 extra_context，仅 candidate_modules 结构必填）

> 注意：旧文档中的 ui_pos_missing / ui_pos_shifted_unfixable 在当前基线无生产者（U 门禁引擎未随迁），已从清单移除；新增类型必须同步登记 FAILURE_TYPE_SCHEMA，禁止文档先行。

## 与其他 skill 的边界

- 状态写入走包内 vendor 的 `transition.py`（`scripts/coding-state-transition/scripts/`，subprocess 调用；LD-037 自包含）
- 不直接读写 INDEX；不直接 git commit
- spawn worker 通过 Agent() 工具（在调用方上下文中执行）

## 定位优先 CodeGraph

spawn 的 fix-worker（`yxspec-coding-worker`）定位修复点时**先 CodeGraph 再 grep**（worker agent Step 0a-5 + 编码规则「CodeGraph 定位优先」段）。`build_fix_context.py` 已在每份 `fix_hint` 尾部注入 CodeGraph 探针指令（`codegraph explore/callers/impact -p <app_src>`）；索引建在**目标工程源根** `.codegraph`（按 plan/工程定位：C 工程=`project/source/app_src/.codegraph`；MPU=`project/source/mpu/app/.codegraph`；MCU=`project/source/mcu/app/.codegraph`——源码仓未检出时跳过 CodeGraph 直接 grep 基线接口文档），只建目标工程。

## 重复失败 → 升级根因重调度（非纯 halt）

同 (file, symbol, failure_type) 三元组 / 同 failure_type「连续 2 轮未消除」时，**不要直接停留**在「再打一个表面补丁」：本 skill 中止条件仍触发，但下一条 failure_record 应**升级为根因重调**——fix_hint 改为「重做根因调查（codegraph 追溯调用链到源头），怀疑上游契约/架构，必要时 yxspec-upstream-feedback」而非第 3 次同型修补。防止表面补丁级联（code-debug 3+ failures → 质疑架构原则）。

## 中止条件

- 任一模块连续 2 轮同 (file, symbol, category) 三元组 → verify_stuck，写报告退出
- 同 failure_type 连续 2 轮未消除 → halt_stuck_same_type，写报告退出
- 所有模块 self_check passed → 退出
- 达 hard_cap（verify_fix 默认 8，可经 authorize-override 放宽）→ 写报告退出
