---
name: mbd-modeling-skill
description: MBD 模型搭建硬约束（Simulink/MBDLibrary，MAB 规范）—— 库优先/Root=subsystem/分层呈现、变量=软件需求变量、布局（网格 100/60、统一间距、信号流从左到右至上而下）、布线（无交叉/无斜线/端口顺序优先/反馈绕行/Goto-From 约束）、块约束（Switch 上下分流、运算块≤2 输入、Stateflow 优先计时逻辑）、信号对象关联、程序化建模（arrangeSystem/routeLine / slx XML 直写）。来源：`simlink建模规范/03模型搭建.md`（Skill 化，MBD 计划 G3）。Agent 建模前必须加载本 skill，禁止「先生成再修」。
---

# mbd-modeling-skill：Simulink 模型搭建规则

## 概述

本 skill 是 MBD 模型搭建环节的**唯一规则源**（来源 `03模型搭建.md`，24 条规则 Skill 化，对应 MBD 计划缺口 G3「MAB/JMAAB 建模规范未 Skill 化」）。

**调用契约**：试点模块建模（MBD-012）、模型校核（MBD-013）与 L3 Hook 审查前必须加载；`mbd-gate-skill` 的模型合规检查引用本 skill §8。**Agent 必须先掌握本 skill 全部规则再执行建模任务，禁止「先生成再修」**（规范 14/15）。

**边界**：
- ✅ 装：库/分层/布局/布线/块约束/信号对象/程序化建模/检查清单
- ❌ 不装：架构结构（归 `mbd-arch-skill`）、Stateflow 规则细节（归 `mbd-check-rules`）、命名规范（归 `mbd-naming-skill`）

---

## 1. 库与分层

1. **MBDLibrary 优先**：模型搭建优先使用 MBDLibrary 库模型（企业基线库），禁止随意从基础库取用可替代块。
2. **Root 层 = 子系统**：Root 层模型是一个子系统模块（不直接铺算法逻辑）。
3. **分层呈现**：Subsystem 模块与具体算法逻辑**不在同一层呈现**（MAB 建模规范）：顶层=结构/接口，算法在子系统内部。
4. **模块尺寸**：Simulink/MBDLibrary 库中的模块**不轻易修改大小**；仅在逻辑搭建后需要再次封装 subsystem 时才调整，调整原则=能合理呈现所有端口并便于连线走线。

## 2. 变量与命名

1. **变量 = 软件需求变量**：建模使用软件需求中的变量命名（禁止自造变量名）。
2. 接口/信号命名按 `mbd-naming-skill`（`<模块名> <单位类型> <标识符> _ <扩展说明>`），与 SW-IF 一致（G4）。

## 3. 布局规则

1. **先布局后连线**：布局完一个子系统内所有模块后，先做**网格坐标分配布局**，再进行**有向线连接**（规范 12）。
2. **网格对齐**：开启 Show Grid + Snap to Grid；块位置锚定标准网格（**水平 100px / 垂直 60px**）（规范 17）。
3. **统一间距**：同列水平间距一致、同行垂直间距一致；透明块（Gain/Delay/Conversion）高度统一（规范 18）。
4. **留白不重叠**：基础模块库之后的布局要留出走线空间，保证模块不重叠（规范 8）。
5. **信号流方向**：模块放置与连线遵循**算法从左到右、至上而下**的信号流（规范 8）。

## 4. 布线规则

1. **最小化交叉**：连线通畅不交叉（规范 7）；**优先调整端口顺序**解决交叉，而非绕线（规范 7/20）。
2. **禁止斜线段**：布线无斜线、消除不必要弯折；分支从主干引出（规范 19）。
3. **端口排序**：子系统端口顺序与外部信号顺序一致；Inport/Outport 位置规则按 MAB 检查项（规范 20）。
4. **Goto/From 约束**：仅跨页/长距离使用；**同一可见区域禁止** Goto/From；Tag 必须有意义（规范 21）。
5. **反馈回路**：反馈信号绕行、标注延迟、**不与前向路径交叉**（规范 23）。
6. **Switch 多路信号流**：涉及 switch 多路信号流输入时，逻辑信号流走向**上下布局分开，不能交叉**（规范 9）。

## 5. 块使用约束

1. **运算块 ≤2 输入**：加减乘除等多输入端口**不再增加输入口，最多两个输入**，输入连线从左到右引入，保证连线工整（规范 11）。
2. **Stateflow 优先**：计时逻辑、逻辑状态功能**优先使用 Stateflow 实现**（规范 10；Stateflow 规则见 `mbd-check-rules`）。
3. **子系统自适应尺寸**：根据端口数自动调整高度，避免端口拥挤或大量空白（规范 22）。

## 6. 信号对象关联

1. **Root 层输入线必须添加信号变量**，并进行信号与数据对象关联：设置 **Signal name must resolve to Simulink signal object**（规范 24）。
2. 信号对象属性（数据类型/初值/存储类）与 SW-IF 契约一致。

## 7. 程序化建模（AI 一等用户入口）

1. **程序化优先**（可复现、布局精确可控）：
   - **slx XML 直写**：`Position` 直写实现网格对齐（100/60）、`Line` 有向线（`Src/Dst` = `SID#端口`）、拐点 `Points` 相对偏移、`Signal name must resolve` 属性直写（schema 见 MBD 计划 §3.3）。
   - **辅助 API**：`Simulink.BlockDiagram.arrangeSystem` / `routeLine`（官方程序化建模指南，规范 13）。
2. **产出合规性**：任一路径产出必须通过 MAB 静态检查 + 仿真校核（Gate-2 前）；slx 在 MATLAB 打开验证可加载、可仿真、布局符合网格规则。
3. **布局优化工具链（`slx-layout-optimizer` skill）**：布局/布线/Stateflow 迁移几何的**执行细则与验证工具**由 `slx-layout-optimizer`（<本包>/scripts/stages/slx-layout-optimizer/，规则基准文档在本包 rules/stages/slx-layout-optimizer/）统一承载——slx 解包 → XML 级几何变换（Position/Points/迁移 intersection/midPoint/labelPosition）→ 重打包 → MATLAB 验证（加载/正交/仿真 maxdiff=0）→ audit 交付闸门。关键铁律（实测确证，XML 直写前必读）：**末段同行**（末点与目标端口同行，垂直末段加载被重连成斜线）、**每弯折 1 结点**、**端口位置一律实测**（ports.json 覆盖公式端口）、**Stateflow 迁移只允许三点共线直线**（画布内禁止 connective junction，L 形已废除）。仅改几何，模块参数/端口/连接/代码一字不改。本 skill §3/§4 布局布线规则 = 该工具链的规则基准；工具链是其程序化实现 + 验证器。**2026-08-27 V2.0 移植对齐**：执行代理 `<本包>/agents/slx-layout-optimizer.md`（逐层逐单元直接执行/单一 cur 产物+SHA256 自检/`yxspec_swe_verify_lock` 互斥/audit 机器闸门，人工门控已取消）；宿主工具 `yxspec_swe_slx_layout` + verify_layout.m（逐单元 `only` 粒度）+ scripts/audit/ 审计集。
4. **学习转化**：所有学习内容必须转化为 Skill / 检查规则 / 约束，禁止停留在文本（规范 15）；基础规范用 Skill、企业特有用 RAG、行为模式用微调，禁止混在一个 Prompt（规范 16）；学习 satk 建模经验（规范 6）。

## 8. 合规检查清单（MAB 检查项，verify）

| # | 检查项 | 判据 | 方式 |
|---|--------|------|------|
| M1 | 库来源 | 块来自 MBDLibrary/基础库白名单，无自造块 | XML BlockType 比对 |
| M2 | Root=subsystem | Root 层为单个 subsystem，无散落算法块 | XML 结构解析 |
| M3 | 网格对齐 | Position 锚定 100/60 网格（容差≤1px） | XML Position 解析 |
| M4 | 间距统一 | 同列水平/同行垂直间距一致；透明块高度统一 | XML Position 比对 |
| M5 | 布线合规 | 无交叉/无斜线/最小弯折；分支从主干引出；端口顺序与外部一致 | XML Line 解析 |
| M6 | Goto/From | 仅跨页/长距离；同可见区域无 Goto/From；Tag 有意义 | XML 扫描 |
| M7 | 运算块输入 | 加/减/乘/除 ≤2 输入口，连线从左到右 | XML 端口计数 |
| M8 | Switch 分流 | switch 多路输入上下布局不交叉 | XML 布局检查 |
| M9 | 信号对象 | Root 输入线有信号变量 + Signal name must resolve 已设 | XML 属性检查 |
| M10 | Stateflow 优先 | 计时/逻辑状态用 Stateflow 而非离散逻辑堆叠 | 人工/规则审查 |

**判定**：M1~M9 任一 FAIL → 模型不通过，回退修改；M10 为审查项（review 人工确认）。全过 → 进 MAB 静态检查（Model Advisor）+ 仿真校核（G5）。

## 9. 与流程衔接

- **阶段**：SWE.4 模型实现（试点 MBD-012）→ 模型级校核（MBD-013，G5）→ wrapper 集成（MBD-014）。
- **门控**：模型产出过 Gate-2 前必须过 M1~M10 + MAB 静态 + 仿真校核。
- **试点锚点**：试点模块 = 钥匙电源设防状态机（MBD 计划 §6.4b）；Root 输入=3 类唤醒源，输出=龙头锁/休眠，计时/状态逻辑走 Stateflow。
- **追溯**：模型元素 ↔ 需求条目绑定锚点（G1），模型文件记录 `derived_from`。
