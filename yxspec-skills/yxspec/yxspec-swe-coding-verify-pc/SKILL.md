---
name: yxspec-swe-coding-verify-pc
description: >-
  SWE.4 PC 端编码验证（六组超集版，单 controller）。用户手动调用入口（user-only controller）。
disable-model-invocation: true
metadata:
  opencode/autoinvoke: false
---

# yxspec-swe-coding-verify-pc

> 迁移说明：本 skill 为旧入口（legacy baseline，路径见 migration-records 审计档案）的忠实控制流承接（Phase 3 全新 authoring，基线 b0c730f1）。旧入口保留为 legacy baseline（LD-011）；本包运行时零旧世界引用（LD-014）。

## Preserved flow

| phase | 名称 | 执行者 | 输入 | 输出 | gate | 完成条件 |
|---|---|---|---|---|---|---|
| phase-1 | source 控制流（source 事实） | controller | source 定义的输入 | source 定义的产物 | source 事实 | source 定义完成条件 |

## Dispatch 与控制面纪律（内联片）

本 controller 无 worker 派发（script-only/controller-only）。控制面纪律内联登记：

  - slice_id: orchestrator-gate
  - slice_id: dispatch-protocol


# yxspec:swe-coding-verify-pc — PC 编码验证薄编排（六组超集版）

> **取代 v1 `swe-coding-verify-pc`**：本版为 pc-verify 六组架构（G0/G1/G2/G3/S1/V/Req-Trace）唯一编排入口；
> 规则在各 skill references/；阶段顺序由 `gate_coding_verify.py` 前置门禁保证（`--flow verify-pc --gate <stage>`，rc=2 即停）。
> 脚本路径**唯一承载体**：`PCV_ROOT`（见「路径注入契约」）。SKILL 层禁止定义/硬编码任何 pc-verify 脚本路径。
>
> 📜 **全链修复纪律（贯穿三阶段，2026-09-07 嵌入）**：任何失败进入修复前，先到真理源确认正确行为——
> PRD/需求规格（`project/inputs/baselines/产品需求规格书*/`）> 协议契约（`project/specs/protocols/`）>
> UI/UE 设计坐标 > 实现现状；**修复 = 改代码符合真理源，禁止假通过**（改期望值/放宽阈值/跳用例/
> mock 被测路径/静默改 spec）。详见 run skill 顶部「需求驱动的根因修复」与 coding-fix-loop「修复纪律」。

## 参数
`--platform=win|linux`（默认 win） / `--path=<工程路径>` / `--keep-env`
→ 透传给阶段 skill（plan 消费 --path；run 消费全部；report 消费 --keep-env 与 INDEX 终态）。

## 路径注入契约（唯一权威，teamai 拍平布局）
- **`PCV_ROOT` = 已安装 `pc-verify` 技能的 `scripts/` 目录**（teamai 拍平分发唯一权威载体），由本编排器在进入 run 阶段前解析并注入
  （`export PCV_ROOT=...` 写入环境；run skill 及其内部调用的所有脚本一律经 `${PCV_ROOT}/<script>` 引用）。
- **解析顺序**：优先 `.claude/skills/pc-verify/scripts`（claude harness）→ `.agents/skills/pc-verify/scripts`（agents harness）→ 兜底环境变量 `PCV_ROOT` 已存在则沿用。
- **包内脚本（LD-037 自包含）**：`gate_coding_verify.py` / `coding_batch.py` 在本包 `scripts/`（coding_batch.py 已从 v1 包 vendor 同步）；`$SHARED_SCRIPTS*` 宿主注入已退役，运行时按包内路径解析。
- **禁止**：任何 skill / worker / 脚本内硬编码 yxspec 仓根 `tools/pc-verify/` 相对路径或沿用旧镜像路径（漂移会直接执行错版本）。
- **兼容**：`{effective_path}`（pc-env 注入的项目根）与 `PCV_ROOT` 是两个独立维度——前者是**被测项目**根，后者是**共享工具链**根。

## 步骤 0：续跑检测（产物存在性判定）
- `g1_keywords.txt` 不存在 → 从阶段 1 全新执行
- g1_keywords.txt 存在且 `s1_stability.json` / `run_state.json` 缺失 → 从阶段 2 重入
- run_state.json 终态但无 report → 从阶段 3 重入

## 执行序列（严格顺序，禁止跳步/并行）
每个阶段 skill 调用前必须先跑前置门禁；rc=2 即停，不进该 skill。

1. **前置门禁**：`python3 <本包>/scripts/gate_coding_verify.py --flow verify-pc --gate plan`（coding_batch.py 已 vendor 进本包 scripts/，LD-037 自包含；不再依赖 v1 包或 `$SHARED_SCRIPTS` 注入）
   rc=2 即停，提示先跑 `swe-coding-do 流程（入口以 yxspec-next 权威映射表为准）`。
   **Skill: swe-coding-verify-pc-plan**（阶段 1）。
2. **前置门禁**：`... --gate run`；rc=2 即停，提示阶段 1 未产出 g1_keywords.txt。
   **注入 `PCV_ROOT`**（见「路径注入契约」）。
   **Skill: swe-coding-verify-pc-run**（阶段 2，含 fix loop + 收官门；内部按 params.yaml enabled 位策略跑 7a~7f）。
3. **前置门禁**：`... --gate report`；rc=2 即停，提示阶段 2 未收敛。
   **Skill: swe-coding-verify-pc-report**（阶段 3，含 pc-env 还原）。
4. **确认报告**：阶段 3 已输出 report；建议下一步嵌入式 verify 或 unit-verify，不自动执行。

## params.yaml enabled 位策略（7a~7f 开关，向后兼容）
run 阶段（swe-coding-verify-pc-run）在执行时读取 `project/params.yaml`，按下列开关决定子流程启停：

| 子流程 | 开关（params.yaml） | 默认 | 全 false 时 |
|--------|--------------------|------|------------|
| 7b pos_gate（U） | `pc_pos_gate.enabled` | true | 跳过；U 不过 → G2/G3/V `skipped_precondition_failed`（整段不执行） |
| 7c smoke（G2） | `pc_sim.func_suites.smoke.enabled` | true | 跳过，报告标 n/a |
| 7d assert（G3） | `pc_sim.func_suites.inject_assert.enabled` | true | 跳过，报告标 n/a |
| 7e visual（V） | `pc_visual.enabled` | true | 跳过，报告标 n/a |
| 7f req_trace | `pc_visual.enabled` 且 `pc_visual.trace_3way` | true | 跳过，报告标 n/a；V 前置失败时 `skipped_precondition_failed` |

**全部为 false 时行为与 V3 默认完全一致**（G0/G1/S1 三组）——向后兼容，不破坏现有流程。

**开关开启的载体前置（B' 纪律，2026-09-08 嵌入）**：7b~7f 任一开关置 true 前，对应
用例/期望载体必须已**从真理源实际生成**——G2 冒烟用例 / G3 断言行 / scenes 经
`pc-testcase-gen`（输入 = SWR 需求行号 + 协议原文 + cmd_id_map，产物过 `pc_assert_audit`）；
U/V 期望坐标经 uiue-parse → ui_pos_spec 从 **UI/UE 设计坐标正向生成**（禁止 DUMP 反向）。
**载体缺失或空集时不得置 true**；若已置 true，run 阶段按 config_error 语义停（不进
fix loop），报告指引先走生成期。E 盘成品参考集（仅格式对照，禁直接恢复）：
app_src `pc_sim/test/reference-e-drive-cases-20260908/`。

## 完成条件
- 三阶段产物验证全部通过；不自动执行下一步。

## 中断恢复
任一 skill 失败 → 修复后重新调用本命令；步骤 0 按产物存在性定位重入点。
fix round 中途断：编排只判大阶段，round 内部续跑由 coding-fix-loop `run_state.current_round` 自管。
