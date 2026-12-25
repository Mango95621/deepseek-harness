---
name: mbd-arch-skill
description: MBD 架构设计硬约束（System Composer）—— 一功能一 subsystem、接口=需求软件接口变量（缺失即中断）、布局布线规则（网格坐标+有向线）、程序化建模（arrangeSystem/routeLine / slx XML 直写）。来源：`simlink建模规范/02架构设计.md`（Skill 化，MBD 计划 G2/G3）。在 MBD 试点建模 / 模型审查场景由 mbd-gate-skill / 试点 worker 引用，建模前必须加载。
---

# mbd-arch-skill：System Composer 架构设计规则

## 概述

本 skill 是 MBD 架构设计环节的**唯一规则源**（来源 `02架构设计.md`，Skill 化落地，对应 MBD 计划缺口 G2「架构层无 System Composer 语义」）。

**调用契约**：试点模块建模（MBD-011）与模型审查（L3 Hook）前必须加载本 skill；`mbd-gate-skill` 的架构合规检查项引用本 skill §6。

**本 skill 的边界**：
- ✅ 装：架构结构 / 接口契约 / 布局布线 / 程序化建模 / 合规检查
- ❌ 不装：模型搭建细节（块类型/信号对象，归 `mbd-modeling-skill`）、Stateflow 规则（归 `mbd-check-rules`）、命名规范（归 `mbd-naming-skill`）

---

## 1. 工具与产物

1. **必须使用原生 System Composer** 进行架构设计，输出 `.slx` 文件（禁止用非原生工具仿制架构图）。
2. 架构产物 = 合规 slx（可被 MATLAB 打开、可仿真校核、可进代码生成）。

## 2. 结构硬约束（一功能一 subsystem）

1. **一功能一 subsystem**：每个功能域（按需求条目粒度）一个顶级 subsystem，禁止多个功能混在一个 subsystem。
2. **子功能内部架构**：功能内部的子功能在 subsystem 内部继续做架构分解（嵌套 subsystem），层级与需求分解层级一致。
3. **接口清晰**：subsystem 的输入/输出端口必须全部有明确语义，禁止裸端口/未命名信号。

## 3. 接口契约（SW-IF 变量绑定）

1. **接口变量来源 = 需求开发中的软件接口变量**（SW-IF 清单），模型接口必须与 SW-IF 变量一一对应。
2. **变量定义缺失 → 中断**：建模时若发现需求侧缺少所需软件接口变量定义，**立即中断并提示完善需求**（输出缺失变量清单），禁止自行发明接口名或静默绕过。
3. **命名衔接**：接口变量命名按 `mbd-naming-skill`（`<模块名> <单位类型> <标识符> _ <扩展说明>`），与 SW-IF 信号名一致（G4）。

## 4. 布局布线规则

1. **先布局后连线**：建模先摆放全部模块，完成一个 subsystem 内所有模块布局后，再进行连线。
2. **网格坐标分配**：模块 Position 对齐规范网格（100/60px，见 `mbd-modeling-skill` §网格），禁止随意坐标。
3. **有向线连接**：连线必须是有向线（源→目标端口），禁止无方向/反向。
4. **自动布局布线**：布局布线符合 MATLAB 自动布局布线规则（学习官方文档：`Simulink.BlockDiagram.arrangeSystem` / `routeLine`），目标：无交叉、无斜线、间距统一。
5. **执行工具链**：架构/模型几何的布局布线程序化实现与验证统一走 `slx-layout-optimizer` 工具链（<本包>/scripts/stages/slx-layout-optimizer/，XML 级几何变换 + verify + MATLAB 验证；规则基准文档在本包 rules/stages/slx-layout-optimizer/）；本 §布局布线规则 = 其规则基准（铁律：末段同行/每弯折 1 结点/端口实测/Stateflow 三点共线直线，见 mbd-modeling-skill §7.3）；执行代理 `<本包>/agents/slx-layout-optimizer.md`（门控协议/累进产物链，2026-08-24 融入）。

## 5. 程序化建模（AI 一等用户入口）

1. **程序化优先**：试点建模优先走程序化路径（可复现、布局精确可控）：
   - **路径 B（slx XML 直写）**：直接写 `simulink/systems/system_root.xml`，`Position` 直写实现网格对齐、`Line` 有向线（`Src/Dst` = `SID#端口`）、拐点 `Points` 相对偏移序列（schema 见 MBD 计划 §3.3）。
   - **辅助 API**：`Simulink.BlockDiagram.arrangeSystem` / `routeLine` 用于自动布局/布线兜底。
2. **产出合规性**：任一路径产出必须通过 MAB 静态检查 + 仿真校核（Gate-2 前）；slx 须在 MATLAB 打开验证可加载、可仿真、布局符合网格规则。
3. **生成代码边界**：架构 slx 只承载结构/接口，不承载算法细节（算法归模型搭建）；生成代码只读、wrapper 集成（继承 编码规则 §8.11）。

## 6. 合规检查清单（verify）

| # | 检查项 | 判据 | 方式 |
|---|--------|------|------|
| A1 | 一功能一 subsystem | 功能↔subsystem 映射 1:1，无混用 | XML/架构文件解析 |
| A2 | 接口完整性 | subsystem 接口 ⊆ SW-IF 变量集；**缺失即 FAIL 并输出缺失清单** | 接口清单比对 |
| A3 | 接口命名一致 | 模型接口名 = SW-IF 变量名（mbd-naming-skill 规则） | 命名 check |
| A4 | 布局网格合规 | Position 对齐 100/60 网格（容差≤1px） | XML Position 解析 |
| A5 | 布线合规 | 有向线；无交叉/无斜线；Points 拐点相对偏移合法 | XML Line 解析 |
| A6 | 可加载可仿真 | MATLAB LOAD_OK + 仿真校核通过 | MATLAB 验证（有环境时） |

**判定**：A1~A5 任一 FAIL → 架构不通过，回退修改（禁止带病进入模型搭建）；A6 在 MATLAB 环境就绪后执行（MBD 计划 §6.1 已放行）。

## 7. 与流程衔接

- **阶段**：SYS.3 / SWE.2 架构 → 试点模块 MBD-011（System Composer 架构）。
- **门控**：架构产出过 Gate-2 前必须过 A1~A5；模型级校核（G5）承接 A6。
- **试点锚点**：试点模块 = 钥匙电源设防状态机（MBD 计划 §6.4b）；接口变量以 REQ-F-030001~004 + SW-IF 为准。
- **追溯**：subsystem ↔ 需求条目绑定锚点（G1），架构文件记录 `derived_from`。
