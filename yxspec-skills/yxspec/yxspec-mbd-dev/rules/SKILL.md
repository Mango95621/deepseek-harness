---
name: slx-layout-optimizer
description: 优化 Simulink .slx 模型的布局与布线。规则正文在 references/SKILL-LAY-001-simulink-canvas.md（Simulink 子系统画布规范，含生产惯例附录）与 references/SKILL-LAY-002-stateflow-chart.md（Stateflow 图表规范），递归全部层级、跳过 Model Reference 内部，仅改画布外观不动逻辑。解压 .slx → XML 级几何变换 → 重打包 → MATLAB 验证（加载/仿真一致性/正交性）。模板工程（BodyCtrl.slx）在技能包 assets/。
---

# Simulink & Stateflow 模型画布布局规范化（技能总纲）

> **包内路径基准（yxspec-mbd-dev 随包分发形态）**：本总纲与规则正文（SKILL-LAY-001/002、MULTI-PROJECT-CONCURRENCY-A.md）同位于 `<本包>/rules/stages/slx-layout-optimizer/`；可执行工具与模板工程在 `<本包>/scripts/stages/slx-layout-optimizer/`（`scripts/` 引擎与工具、`scripts/audit/` 审计集、`assets/BodyCtrl.slx`）。下文 `references/`＝本目录规则正文、`docs/`＝本目录 MULTI-PROJECT 文档、`assets/` / `scripts/` / `<技能包>`＝`<本包>/scripts/stages/slx-layout-optimizer/`。工作台运行形态（`yxspec_swe_init_workspace` 在工作台内实体化 `.claude/skills/slx-layout-optimizer/`）与此源形态一一对应。

- **规范正文（执行前必读）**（与本总纲同目录，见顶部「包内路径基准」）：
  - `SKILL-LAY-001-simulink-canvas.md` —— Simulink 子系统画布规范（含附录 A：生产模型实测惯例 规则 A/B/C、结点使用规则、反模式清单）
  - `SKILL-LAY-002-stateflow-chart.md` —— Stateflow 图表通用布局 & 编码规范
- **模板工程**：`assets/BodyCtrl.slx`（＝`<本包>/scripts/stages/slx-layout-optimizer/assets/BodyCtrl.slx`）—— 生产模型学习样本（仅作技术实现参考，**不可修改**）
- **本文（SKILL.md）为总纲**：分层模型（§1）、红线摘要（§2）、核心原理（§3）、标准工作流（§4）、工具文件与工程适配（§5）。
- **适用范围**：汽车 MBD 建模，适配 MAAB 建模规范，用于 AI 模型布局优化、人工建模评审、自动化脚本开发
- **优先级**：强烈建议
- **前提**：不修改算法逻辑、模块参数、端口、信号连接，**仅调整画布外观：模块位置、尺寸、信号线、状态块、转移线、标签位置**；递归遍历模型树全部层级；跳过 Model-Reference 外部引用模型内部。
- **无状态运行**：技能不保存、不依赖任何历史运行产物（旧版本布局、历史验证结论、上次的解包目录/端口实测）。每次运行从解包开始**全量重算**布局与验证结论（唯一输入 = 本技能包 references 规范 + scripts 数据表）——"全量重算"指结论不缓存、不增量复用，**不等于一次变换全部层级**：执行方式默认按**逐单元**（`--only=<key>`）形成累进产物链，需要时也可一次全量（不传 `--only`）。

---

## 1 分层模型（先扫描模型树，后分层执行优化）

**执行思想（与 agent 定义 §0"分层读法"一致）**：每次优化**先扫描模型树**（§4.2 阶段 0），产出分层单元清单（`LAYOUT_UNITS`），**后续按层执行**——本单元是哪一层，就只深读哪一层规则、跑哪一层检查器。

| 层 | 对象（XML） | 规则文件 | 检查器权威 |
|---|---|---|---|
| **Simulink 画布层** | `system_*.xml`（根层/子系统/接口外壳画布） | `SKILL-LAY-001` | `verify_systems`（布局工具站内预检）+ `verify_layout.m`（MATLAB 实测，本层终检） |
| **Stateflow 图表层** | `chart_*.xml`（状态机/流程图内部） | `SKILL-LAY-002` | `verify_charts`（布局工具，**本层唯一权威**） |
| **数据层（不做布局优化）** | Stateflow 宿主**包装画布**（Inport→SFunction(sf_sfun)→Outport 桥接 + Demux/Terminator） | 不适用 | 判定：`find_system(<host=SubSystem>)` 返回空且 `Stateflow.Chart.Path` 指向该块（SKILL-LAY-001 适用边界 001:9）；UI 不可见，仅数据层，**无可见优化对象** |

> **层级关系**：一个模型树节点可能含两层——Stateflow 状态图（用户可视角，`chart_*.xml`）与其接口外壳画布（`system_*.xml`）：节点内**状态图优先于接口外壳**执行。模型树扫描（ZIP XML canvas 清单）可能把包装画布误列为画布单元——**执行前必须经 MATLAB 层可见性/宿主性核验**（001:9）。所有单元的 key/xmlpath/模型树路径以 `tools/bcm_layout.py` 的 `LAYOUT_UNITS` 为准（阶段 0 产出）。

---

## 2 红线摘要（全规则唯一前提）

> **权威声明**：红线唯一权威 = `SKILL-LAY-001 §1`（Simulink 画布层）+ `SKILL-LAY-002 §1`（Stateflow 图表层），**本摘要仅快速索引作用，与规则文件冲突时以规则文件为准**；执行时按层读对应文件（agent 定义 §0"分层读法"）。规则文件内（001/002 的 §1）仍保留完整红线条文。

- **只改几何**：块 `Position`、线 `Points`/`Branch Points`、状态 `position`、迁移 `intersection`/`midPoint`/`dataLimits`/`labelPosition`、标签位置；
- **一字不改**：模块参数、端口顺序、信号连接、labelString、条件/动作代码、子系统属性（虚拟/原子/触发/使能）、名称文本、`[Content_Types].xml`、thumbnail、configSet；
- **递归全部层级，跳过 Model Reference 内部**（只排外层位置）；

---

## 3 核心原理（经 MATLAB 探针实验确证）

1. **.slx 是 ZIP 包**。布局数据在 `simulink/systems/system_*.xml`（块 Position、线 Points）与 `simulink/stateflow/chart_*.xml`（Stateflow 状态/迁移/标签几何）。
   - **重打包必须保留原压缩方法**：原生 `.slx` 的 XML 条目多为 `ZIP_STORED`（不压缩），重打包时须逐条目沿用原 `compress_type`（只重写修改过的条目，且沿用其原始压缩方法），**禁止整包统一 DEFLATE 重压**——否则产物文件体积骤减（如 132KB→46KB）而解压内容等价，造成 diff/看管工具噪音并误判"新模型内容变少/丢失"。由 `yxspec_swe_slx_layout` 的 `repack()` 实现，规则即代码。
2. **Line Points 是相对偏移序列**：第 1 点相对源端口，后续点相对前一点累加；末点之后由 Simulink 连到目标端口。写 XML 时**末点必须与目标端口同行**（铁律，探针确证：同列垂直末段被加载重连成斜线；同行末段被吸收/过冲也保持水平正交），否则 Simulink 加载时重新规范化端口附近路径产生小斜段。
3. **Branch 的 Points 相对父线的分支点**（父 Line 的末点）；有分支的父 Line 无 Dst。
4. **端口位置无法可靠预测**（块端口 x1−15、子系统端口 re-spaced、S-Function 端口行非等距、±2-5px 图标偏差）——**一律实测**：MATLAB 读所有 PortHandles → ports.json → 布局脚本用实测值覆盖公式端口。首次全量重跑无 ports.json 时先用公式端口，MATLAB 验证实测后收敛（见 §4.4 阶段 2 · 端口收敛）。
5. **Stateflow 几何**：状态 position、迁移 intersection/midPoint/dataLimits、标签 labelPosition 均为独立几何字段，可显式写；labelString（代码）绝不触碰。
6. **控制能力边界**：Simulink 线是"绘图对象"（任意多点正交折线）；Stateflow 迁移是"逻辑对象"（src→mid→dst 三点，引擎渲染曲线）——**直线优先：能对齐成直线的转移一律三点共线直线（L 形违规）；无法自然对齐的用正交折线（单结点/折线路由）兜底；自由曲线 MIRROR_SLIDE 非推荐（仅引擎编译拒绝折线时作记录在案的兜底，优先重排状态布局消除）**（见 SKILL-LAY-002 §2.1-5 与 §3）。验证标准必须分层（见 SKILL-LAY-002 第 3 节技术实现）。
7. **线渲染机制（探针确证）**：无存点线按"源→目标直线"渲染（行错位即斜线），**加载/移动块不重路由无存点线**（内存路由只在建线当时生效）；`autorouting` 建线会存单点 `[dx,0]`；存点线 = 存点序列 + 目标端口正交短桩。生产模型"对齐→零存点直线"即此机制的规模化应用（均据 BodyCtrl 样本实测：root 43/43、LightCtrl_10ms 9/9+18/18、LightCtrl 14/14，diff=0；反例 TurnLiProc 16/20 斜线）。
8. **端口→端口直连必须是单段直线（铁律：零容差收紧）**：源/目标端口行**严格相等（dy==0，严禁任何容差）**才允许 L0 零存点水平直线，**禁止在水平直连中间打任何纵向台阶**。旧 `ROW_TOLERANCE=2px` 已废除。两条配套落地：
   - 路由：`dy==0` 才归零为 L0 单段直线（零存点）；几何上确实错行时通过**移动端口所属块对齐行高 或 调整状态框尺寸**（只改 `Position`/状态尺寸，属红线内）来实现齐行，而不是在线里打台阶——台阶即便正交也会被验证器单独判"直连锯齿"。
   - 验证（`verify_layout.m`）：「斜线=0」只拦对角段，拦不住正交台阶 → 必须再查**直连锯齿**：源目标同行但线上任一点 y 相对该行偏差 **>0px 即违规**（零容差），计入斜线桶。加载器会把零存点直线自动填充成 2 点，判据用「同行动 + 点最大纵向偏差」而非「存点数」，避免误报。

---

## 4 标准工作流（扫描 → 分层执行 → 验证 → 交付）

**流程大纲**：§4.1 执行节奏与产物链（逐单元）→ §4.2 阶段 0 扫描 → §4.3 阶段 1 变换 → §4.4 阶段 2 MATLAB 验收 → §4.5 阶段 3 交付闸门。命令环境、目录职责、工具文件见 §5。

### 4.1 执行节奏与产物链（逐单元；无人工门控）

需要执行的 .slx 默认**逐层、逐子系统/图表逐个**优化（便于定位问题、逐层核验），**无需逐单元人工确认**。要点：

1. **优化单元** = `tools/bcm_layout.py` 的 `LAYOUT_UNITS`（阶段 0 扫描产出的分层单元清单，含模型树路径；一个节点可能含两层——Stateflow 状态图（用户可视角）与接口外壳画布，节点内**状态图优先、接口外壳在后**）。
2. **每单元执行**：告知用户「哪一层/哪一个/模型树位置 + 该节点包含哪几层、本单元动哪一层 + 改动摘要」→ 带 `--only=<key>` 直接执行；用户明确要求一次全量时可不传 `--only`。
3. **每层完成立即打包 .slx（单一当前产物，门控取消后精简）**：每单元 `src=temp/<模型>_cur.slx → dst=temp/<模型>_cur_new.slx` 后 mv 替换（首单元 src=`temp/<模型>_baseline.slx`；全部完成后 cur → 工程根最终产物）→ 告知当前产物路径。
4. **单元失败处置**：工具校验失败 → 修 `tools/bcm_layout.py` 数据表 → 重跑该单元 → 再验；不暂停等待人工确认。
5. **全部单元完成后**：再做整包 MATLAB 验证（§4.4）与最终交付。

### 4.2 阶段 0：模型树扫描 → 分层单元清单（每个模型必做）

1. **机械扫描（每次必做，只读不落盘）**：读 .slx 的 ZIP namelist（宿主 Read/Glob 枚举即可，**不调用 `yxspec_swe_slx_layout`**——它属阶段 1）→ 枚举 `simulink/systems/system_*.xml`（Simulink 画布层对象）+ `simulink/stateflow/chart_*.xml`（Stateflow 图表层对象）——此为"机械候选清单"；
2. **MATLAB 层可见性/宿主性核验**（001:9 适用边界）：对候选对象判定是否 Stateflow 宿主包装画布——`find_system(<host=SubSystem>)` 返回空（仅自身）且 `Stateflow.Chart.Path` 指向该块 → **数据层，剔除**（不做布局优化，仅视为数据层）；其余为可优化对象。**正常情况复用 LAYOUT_UNITS 内的人工核验标注（不重跑 MATLAB）；仅模型树结构变更（增删子系统/图表、新增层）时重做核验**；
3. 按**模型树路径**（根层 → 子系统 → 图表节点 → 接口画布）组织为分层单元清单 → **`tools/bcm_layout.py` 的 `LAYOUT_UNITS`**（`(key, xmlpath, 模型树路径, 说明)`；key 命名如 `root`/`ms5`/`chart89`/`shell58`）；
4. 既有模型**复用** `tools/bcm_layout.py` 中**人工核验**的 LAYOUT_UNITS——它是项目数据表（唯一输入的一部分），**非历史运行产物，不违反无状态运行**（运行期不产生也不缓存核验结论）；模型结构变更时重扫，新单元补充、失效单元剔除。

### 4.3 阶段 1：解包 → 变换 → 布线 → 校验 → 重打包

```
yxspec_swe_slx_layout { src: '<in.slx>', dst: '<out.slx>', config: 'tools/bcm_layout.py', only: '<单元key,...>', ports: 'tools/ports.json' }
```

- `config`：布局数据配置（项目特有，tools/bcm_layout.py）；不传默认取工程根 tools/bcm_layout.py
- `--only`：**逐单元执行**——只变换+校验指定单元（如 `--only=root` / `--only=chart89`，**key 来自阶段 0 扫描清单**；Simulink 层 key 属 `system_*.xml` 类、Stateflow 层 key 属 `chart_*.xml` 类），其余层级不动作；不传 = 全量
- 方括号 `[ ]` 表示可选参数：`ports.json` 存在时传入（实测端口覆盖公式端口），不存在时省略（布局按公式端口生成，阶段 2 实测后收敛）
- 脚本自动：解包 → 按数据表变换（画布/子系统/Stateflow）→ 校验（斜线/重叠/间距/穿块/折线）→ 重打包

### 4.4 阶段 2：MATLAB 实测验证（若本机有 MATLAB）

> **端口收敛**：本阶段即"端口收敛"环节——MATLAB 实测新模型全部块端口 → 写 `tools/ports.json`，下一轮 `--ports=tools/ports.json` 覆盖公式端口（原理 4；仅当实测端口行与布局假设一致即不需再收敛）。检测到侧链：模型加载时即测量端口。

经 `mcp__matlab__run_matlab_file` 执行 `scripts/verify_layout.m`（与 agent 定义 §1 一致：一律走 mcp__matlab__* 工具，不另起 `matlab -batch` 进程；仅当 MCP 不可用时才以 `matlab -batch "run('<技能包>/scripts/verify_layout.m')"` 备选）。

> **多工程并发（A 档）**：多个工程实例共用同一 MATLAB 引擎时，本阶段及任何**落盘 MATLAB 调用**（verify_layout.m、audit_model.m 及模型加载类 evaluate）前后需 `yxspec_swe_verify_lock { command: 'acquire' }` / `{ command: 'release' }` 拿/放跨工程互斥锁（陈旧锁 15 分钟自动接管）；详见 `MULTI-PROJECT-CONCURRENCY-A.md`（本目录）。单工程运行不受影响（锁默认空闲）。**多工作台并行下禁止绕过锁直接调 MATLAB。**
verify_layout.m 自动完成（模型名/路径/波形由 `tools/verify_config.m` 配置，去耦重构）：
- 加载 cfg.newMdl（XML 有效性）
- 测量**所有块**端口 → 写 `tools/ports.json`（供阶段 1 的 --ports 覆盖）
- 检查全部线正交
- **新旧模型同输入仿真对比**（新=cfg.newMdl，旧=cfg.oldMdl）：全部输出最大差必须为 0（逻辑未变）

### 4.5 交付闸门（编排器统一执行）

audit 交付闸门（`scripts/audit/audit_model.m` 双轨复核：structure / lines / semantic / r08 / orientation / ports，任一 fail 即不可交付）**不在本技能执行路径内**——由编排器在汇总各工作台结果后统一调用执行（`addpath('<技能包>/scripts/audit'); r = audit_model('<交付文件>.slx', '<基准文件>.slx')`，锁内）。

---

## 4b 图表几何表生成引擎（`yxspec_swe_gen_chart_table`，P1）

Stateflow chart 层几何表**优先由引擎生成**（agent/人工手搓表保留为 fallback 与 golden 参照）：

```
yxspec_swe_gen_chart_table { input: '<in.slx>', chart: 'chart_<id>.xml', policy: '<工作台>/tools/chart_policy.yaml', out: '<工作台>/temp/chart_table_gen.json' }
# 回归：yxspec_swe_gen_chart_table { selftest: true, golden: 'golden.json', now: 'now.json', ignoreIds: true }
```

- 引擎 = 纯函数(拓扑 XML + policy yaml) → CHARTS 五元组 + 例外清单；硬判据契约 C1~C7 见引擎 docstring（int8 双码系/进入缘码/法向偏移/结点数=段数-1/等分位/SSID 保留段）
- 覆盖域（当前）：default 直线 / fanout 等分扇出 / self 3 结点正交链 / cross 单对左列链；**5+ 态网格多对 cross 未覆盖**（exit 0 但产出需人工审；`--selftest --ignore-ids` 为结构回归口径——jids/tids2 分配序是策略项非几何项）
- 工作台接入：`tools/bcm_layout.py` 的 CHARTS 改挂 `temp/chart_table_gen.json`（单一来源），CHART_EXCEPTIONS 由引擎 exceptions 字段注入
- 覆盖不足处置：引擎产出跑 `yxspec_swe_slx_layout` 站内校验，违规>0 时按"策略修正 ≤2 轮 → 仍未收敛则该模型降级手搓表（半自动）"处置，禁止硬套公式带病交付

## 5 工具文件与工程适配

### 5.1 运行环境与变量

在工程根目录（＝当前工作区根：单模型工作台——每模型一个独立工作台：与源模型文件同级、目录名=`<模型名>_layout_optimizer`，由编排器 / `yxspec_swe_init_workspace` 实例化、路径以实际定制为准；tools/ 为各工作台独立项目数据）执行。布局引擎经宿主 `yxspec_swe_slx_layout` / `yxspec_swe_gen_chart_table` 工具调用；MATLAB 经 `mcp__matlab__*` 工具调用（见 §4.4）。`DATA` 指项目特有数据目录：`DATA=tools`（`tools/bcm_layout.py` 布局数据表、`tools/verify_config.m` 模型对+波形、`tools/ports.json` 实测端口——硬编码去耦重构，非可复用）。

### 5.2 工程目录职责

- `temp/`＝过程文件（解包/工作目录、累进产物链 `step_*.slx`）；
- `tools/`＝项目特有数据（非可复用：布局数据表 `bcm_layout.py`、模型对+波形 `verify_config.m`、实测端口 `ports.json`）。

### 5.3 技能包文件清单

- `references/`＝规则正文（SKILL-LAY-001/002，实际位于 `<本包>/rules/stages/slx-layout-optimizer/` 本目录）；
- `assets/`＝模板工程（`assets/BodyCtrl.slx` 只读参考，实际位于 `<本包>/scripts/stages/slx-layout-optimizer/assets/`）；
- `scripts/`＝仅可复用工程文件（`verify_layout.m`；对应宿主工具：`yxspec_swe_slx_layout` / `yxspec_swe_verify_lock` / `yxspec_swe_gen_layout_units` / `yxspec_swe_init_workspace` / `yxspec_swe_gen_chart_units`）；
- `scripts/audit/`＝可复用审计集（**编排器交付闸门专用**——本技能执行路径不含；任一 fail 不可交付）：`prep_load.m`（清场+哈希加载）/ `audit_structure.m` / `audit_semantic.m` / `audit_lines.m` / `audit_ports.m` / `audit_r08.m` / `audit_orientation.m` / `audit_model.m`（总入口）；全部函数式、阈值/路径参数化、无状态；
- **项目特有数据适配说明**：`LAYOUT_UNITS` 是项目的"扫描结果快照"（tools/ 项目特有数据，非可复用（去耦））——包装画布类单元（shell*）若已核验为数据层，其条目标注"取消/无可见对象"或维持数据层合规，不作为优化执行单元。指定其他模型时按同流程适配（改 tools/ 配置即可）。多工程（模型对）并发 = A 档约定：一工程=一目录=一会话，变换并发、MATLAB 验证串行（`yxspec_swe_verify_lock` 互斥锁），见 `MULTI-PROJECT-CONCURRENCY-A.md`（本目录）。
