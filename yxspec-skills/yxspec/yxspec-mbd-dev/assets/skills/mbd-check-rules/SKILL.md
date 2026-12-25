---
name: mbd-check-rules
description: MBD 模型合规检查规则库（MAB/JMAAB）—— 109 条规则目录（rules/mab-rules.yaml，91 条提取：强制要求 16 / 强烈建议 53 / 建议 22 + 18 条补录：Simulink Check 内嵌 17 + db_0133；35 条带 checkid 可直连 ModelAdvisor.run），Stateflow 专项检查，模型校核（G5）执行入口。来源：`simlink建模规范/Simulink_Stateflow建模规范.md`（Skill 化，MBD 计划 G3/G5）。模型校核（MBD-013）与 Gate-2 前必须加载；mbd-gate-skill 引用本 skill 的检查项。
---

# mbd-check-rules：MAB/JMAAB 模型合规检查规则库

## 概述

本 skill 承载 MBD 模型**静态合规检查**的全部规则（MAB/JMAAB 体系），对应 MBD 计划缺口 G3（规则 Skill 化）与 G5（模型级校核的静态部分）。

**规则目录**：`rules/mab-rules.yaml`（109 条 = 91 条程序化提取自 `Simulink_Stateflow建模规范.md`（2026-08-18 MBD-005）+ 18 条补录：17 条 Simulink Check 内嵌 JMAAB 检查（jc_0009/jc_0602/jc_0624/jc_0626/jc_0627/jc_0630/jc_0702/jc_0723/jc_0733/jc_0736/jc_0738/jc_0773/jc_0774/jc_0792/jc_0797/jc_0804/na_0020，2026-08-19 三方映射校验） + db_0133 补漏）：

| 维度 | 数量 |
|------|------|
| 强制要求 | 16（ar_0001/0002、jc_0301~0341、jm_0001/0002、na_0002/0003、db_0081/0126/0127/0137、jc_0511） |
| 强烈建议 | 53 |
| 建议 | 22 |
| 检查（Simulink Check 内嵌） | 17 |
| 体系 | MAAB 70 / J-MAAB 13 / NA-MAAB 8 |

**CheckID 映射**：35 条规则带 `checkid` 字段（基名格式，执行时拼 `mathworks.jmaab.<id>` 调 `ModelAdvisor.run`，见 §4 有 MATLAB 路径）；无 checkid 的规则走 AI 侧 XML 解析自查。规则 ↔ 规范大全（`00-Simulink建模规范大全.md`）↔ CheckID 三方映射校验 2026-08-19 完成。

**调用契约**：模型校核（MBD-013）与 Gate-2 前必须加载；`mbd-modeling-skill` §8 的 M1~M10 为结构性检查，本 skill 为规则级检查，二者叠加执行。

---

## 1. 检查优先级（硬性分级）

1. **强制要求（16 条）必须全过**：任一 FAIL → 模型不通过，回退修改（禁止带病进入仿真校核/交付）。
2. **强烈建议（53 条）**：目标全过；覆盖率统计口径 =（通过 + 豁免）/ 总数。
3. **建议（22 条）**：尽力达成，记录偏离项及理由。
4. **覆盖率门槛（Gate-2）**：规则覆盖率 ≥80%（MBD 计划 §5 验证方式），强制要求 100%。

## 2. 检查维度（按规则族）

| 规则族 | 覆盖 | 示例 |
|--------|------|------|
| `na_*` | 软件环境/通用 | na_0026 一致环境、na_0027 标准库子集、na_0002/0003 强制项 |
| `ar_*` | 文件/目录命名 | ar_0001 文件名、ar_0002 目录名（强制） |
| `jc_*` | 模型结构/命名/布局 | jc_0201 子系统名、jc_0301~0341 强制命名/结构、jc_0221 信号线名 |
| `db_*` | 块使用/配置 | db_0081 强制块约束、db_0126/0127/0137 强制项、db_014x 信号/端口 |
| `jm_*` | J-MAAB 专项 | jm_0001/0002 强制项、jm_0010 |
| `hd_*` | 硬件/代码生成衔接 | hd_0001 |

## 3. Stateflow 专项检查

状态机建模必须额外检查（结合 `mbd-modeling-skill` §5.2 与规范 Stateflow 章节）：

1. 状态/迁移命名符合命名规则（jc_ 族）；计时逻辑用 Stateflow 而非离散逻辑堆叠（03 规范 10）。
2. 状态迁移完整：无悬空状态、无不可达迁移、事件/条件覆盖明确（对照需求状态机）。
3. 状态图与需求状态机（如五态设防）逐态核对，禁止需求外新状态（防漂移，MBD 计划 §3.2）。
4. Stateflow chart 的 XML（`stateflow/chart_*.xml`）可纳入 diff 审查（版本/变更追溯）。

**硬失败条款（不可豁免，2026-09-02 UF 实证收紧）**：
- **空状态框 FAIL**：每个 state 必须有语义动作（entry/during/exit 至少一项）或承载互斥状态语义且被迁移引用；无动作且无迁移引用的空壳状态 = 建模缺陷，**不得以「已知偏离」「设计申明」登记豁免**（校核报告的偏离登记通道仅适用于 MAB 建议级偏离与工具缺陷代偿，不适用于结构性缺陷）。
- **不可达状态 FAIL**：每个 state 必须从默认转移可达（含经由无条件初始化迁移链）。MATLAB「无法通过任何有效的转移路径到达状态 X」告警 = **硬失败信号**，必须修模型（初始化态以「默认转移 → 定义项 → 无条件迁移 → 安全态」链承接），不得登记绕过。
- 反面教训（UF-20260902-001）：pwr_setup_fsm_vb1 首版 undefined_state 为空壳不可达态，以"设计申明"登记绕过硬失败——定性为执行漏洞（建模缺陷）+ 校验漏洞（偏离登记通道被滥用为豁免通道）。修正：默认转移入驻 + t00 无条件收敛，规则与校验双向收紧。

## 4. 检查执行方式

| 场景 | 方式 |
|------|------|
| **无 MATLAB（AI 侧）** | 解析 slx 内 XML（`simulink/systems/system_*.xml` + `stateflow/chart_*.xml`），按规则目录做确定性检查（命名/结构/布局/信号对象），输出检查报告 |
| **有 MATLAB（模型侧）** | `ModelAdvisor.run(Systems, CheckIDList)` 对接规则清单（CheckID 格式 `mathworks.jmaab.<rule>`，如 `mathworks.jmaab.ar_0001`；jmaab 120 检查位于 `toolbox/slcheck/styleguide/+slcheck/+jmaab/`，R2025b 实测可用），+ 仿真校核（G5 动态部分）。⚠️ **互斥约定（2026-08-27 C 方案）**：ModelAdvisor.run 为 MATLAB 落盘调用，执行前后必须走跨技能互斥锁 `python3 <script_dir>/matlab_lock.py`（`matlab_locked()` 上下文或 CLI probe 自检）——与 verify_layout / audit_model / run_mil_batch 同一把全机锁；锁不可得时如实标 BLOCKED 排队重试，禁止无锁裸跑 |
| **人工复核** | 理由/参见类规则（需判断的）由 review 复核 |

**检查报告格式**：`#` 规则ID、`判定`（PASS/FAIL/WAIVED）、`依据`（XML 位置/截图）、`偏离理由`（WAIVED 必填）。

## 5. 与流程衔接

- **阶段**：模型校核（MBD-013，G5 静态部分）→ 仿真校核（G5 动态）→ wrapper 集成（MBD-014）。
- **门控**：Gate-2 前强制要求 100% + 覆盖率 ≥80%；不达标冻结模型、触发整改闭环（MBD 计划 §3.2 量化门槛）。
- **追溯**：检查报告挂模型版本与需求条目（G1/G7），作为模型级验证证据。
- **对接**：后续将规则清单导出为 Model Advisor 可执行配置（Phase 1 收尾项）。
