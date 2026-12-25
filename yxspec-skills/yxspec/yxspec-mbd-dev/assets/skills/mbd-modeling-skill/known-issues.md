# MBD 实测已知问题与约束（框架补充）

> 来源：MBD-019~014 试点实测（2026-08-18），供后续建模 worker / 同事直接复用，避免重踩。
> 位置：本文件由 mbd-modeling-skill / mbd-gate-skill 引用；发现新问题在此追加。

## 1. XML 直写 slx 的硬性规则（踩坑汇总）

| # | 问题 | 规则 |
|---|------|------|
| 1 | XML 属性大小写敏感 | Stateflow chart XML 必须 `<P Name="...">`（大写 N），小写 `name` 导致 "Unexpected parameter" 解析警告 |
| 2 | `&&` / `<` 需 XML 转义 | guard 表达式 `evt_poweron[75V_ACC_OUT && StartReqCom]` 必须写 `&amp;&amp;`；`<` 写 `&lt;`（`||` 的 `|` 无需转义） |
| 3 | 数字开头标识符非法 | C 标识符禁止数字开头（`75V_ACC_OUT` → 结构体字段加 `in_` 前缀）；slx 端口名/XML 元素名不受限 |
| 4 | Stateflow `position` 格式 | `[x y w h]`（x/y/宽/高），**不同于** Simulink 块 `[x1 y1 x2 y2]` |
| 5 | Stateflow `src`/`dst` 是子元素 | `<src><P Name="SSID">N</P></src>`（非 P 属性）；对象引用用 **SSID**（非 SID） |
| 6 | 迁移布局字段 | `midPoint`/`intersection`/`labelPosition`/`dataLimits` 全可程序化（**布局 skill 已挂接：`slx-layout-optimizer`**，见 mbd-modeling-skill §7.3） |
| 7 | 子系统嵌套 | `BlockType="SubSystem"` + `<System Ref="system_N"/>` → 独立 `system_N.xml` + `_rels` 关联 |
| 8 | 拐点 Points 是相对偏移 | `[60, 0; 0, -10; 90, 0]`（dx,dy 累加），`autorouting on` 才生成 |

## 2. 环境限制（本发行版，2026-08-18 实测）

| # | 限制 | 影响与降级 |
|---|------|-----------|
| 1 | ~~`Stateflow.Chart` 编程 API 类缺失~~（**§10.20 勘误：R2025b 本无此类，非缺失**） | GUI/库块路径（`add_block('sflib/Chart')`）可用；Stateflow 编程走 `sfroot` 引擎 API（find/Path/LabelString，实测可用）；建模走库块 + XML 直写 |
| 2 | ~~`checkModel` / `ModelAdvisor.ModelAdvisor` 不可用~~（**§10.20 勘误：过时 API 名，非环境问题**） | 实际可用：`ModelAdvisor.run(Systems, CheckIDList)`，CheckID `mathworks.jmaab.<rule>`（如 `mathworks.jmaab.ar_0001`，实测跑通）；jmaab 120 检查在 `toolbox/slcheck/styleguide/+slcheck/+jmaab/`；MAB 校核应升级为真实 Simulink Check，AI 侧 XML 解析（§4）仅作辅助 |
| 3 | System Composer 程序化 API 变化 | `getArchitecture()`→`model.Architecture`；`addPort` 等长 cell + 小写 'in'/'out'；`connect` 是自由函数；边界端口接线受限（详见 mbd011 架构文档 §4） |
| 4 | `-batch` 下文件名禁 `_` 前缀 | 脚本命名 `mbd0xx_*.m`（勿用 `_tmp_*`） |

## 3. 流程衔接说明

- MBD 产物路径约定见 编码规则 §8.11（模型产物 `project/mbd/`、生成代码 `mbd_gen/`、架构模型 `project/specs/mbd/`）
- `module_source=mbd` 全链路接线（SW-ARCH 标注 → plan/do/verify）已生效（yxspec 子模块 82bc0db3）
- Simulink Check 自动化对接 Model Advisor 为 Phase 1 收尾项（规则导出）

> 追加规范：新问题发现后在本文件追加（编号递增），并同步改造记录。
