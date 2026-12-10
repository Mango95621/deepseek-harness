---
description: "YXSpec 能力 seam：ASPICE 阶段模型、双轨（MCU/MPU）领域映射，以及宿主强制执行的各道流程门禁所读取的规格标识。"
kind: "package-reference"
---

# @deepseek-ai/dsh-yxspec

[English](README.md) | 中文

## 概述

把 `dsh-yxspec` 当作一条 YXSpec 流程的唯一声明处：ASPICE 4.0 阶段、各阶段内的步骤、步骤运行前必须已有的产物、需要人工介入的冻结 ❄ 点，以及"哪个文档满足哪一个信息项"——在项目文件里声明，或通过宿主记录。它还持有规格标识与 MCU/MPU 双轨映射。门禁、冻结、步骤驱动与台账都注入 `ctx.yxspec`，浏览器面板读取的也是同一份模型。该服务自身不施加任何约束：它只回答问题。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

挂载该服务并声明你的阶段模型；各强制执行包会读取它。

### 何时选用

凡运行受控 YXSpec 流程的部署都应选用它，因为它是各强制执行包所注入的 seam——缺少它，那些包会一直处于 pending，任何规则都不会生效。其默认阶段模型即随发行版提供的 `yxspec-*` 技能所实现的 ASPICE 4.0 全链——ACQ.4 资料解析、SYS.1–SYS.3 系统过程、SWE.1–SWE.5，直至 SYS.5 系统验证——因此遵循该布局的项目完全不需要 `stages` 配置。运行其他流程的部署整体替换该清单；带 `yxspec.json` 的工作区则从项目自有文件取规格标识，而不必在组合中重述。

### 最小配置

```yaml
- name: '@deepseek-ai/dsh-yxspec'
  config:
    workspaceRoot: .
    projectConfigPath: yxspec.json
```

| 字段 | 默认值 | 含义 |
|---|---|---|
| `workspaceRoot` | cwd | 流程所处的工作区根；相对路径按 cwd 解析 |
| `identity` | 取自 `yxspec.json` | 要报告的规格标识；显式取值优先于文件 |
| `trackMapPath` | `swe-track-map.json` | 工作区相对的双轨映射；文件缺失时得到空领域清单而非失败 |
| `projectConfigPath` | 见下 | 项目自有的 `yxspec.json`，其标识字段为 `identity` 提供种子 |
| `stages` | `DEFAULT_STAGES` | 已声明的阶段模型；替换它即让部署运行自己的流程 |

省略 `projectConfigPath` 时，服务在 `workspaceRoot` 下依次查找 `yxspec.json`（项目根）与 `project/config/yxspec.json`（旧布局），取第一个存在者。根文件优先，因此迁移只需新增文件而非删除旧文件；只写过旧路径的部署继续可用。

生成的[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-yxspec)是全部可接受字段的完整来源。

### 项目把文档放在哪里

项目在自己的 `yxspec.json` 里用 `mode` 声明产物从何而来：`greenfield`（默认）表示产物是本系统的输出，`brownfield` 表示项目带着文档进来。两种模式下，一次采纳都把某个信息项绑定到项目已有的文档，服务随即把该信息项的产物指向绑定路径，于是台账、门禁与步骤驱动读到的都是项目持有的那份文档，而它们都不需要知道"采纳"这个概念。采纳只说明文档在，从不说明它合规。

项目还用 `caliber` 键声明自己所处的工具链——`c` 即随发行版模型所依据的那套模板。产物在属于某一模板的目录布局时带口径标记，而项目读到的模型会丢掉其他口径的产物：该步骤不再以 `project/source/app_src/app/app_main.c` 为输入，也不再欠 `project/tests/reports/coverage/*.info`，于是永远不会持有 C 目录树的项目不会被一个点名要它的步骤挡住。未声明口径的项目保留全部产物，模型未标口径时同样如此；而项目已采纳的产物无论口径如何都保留，因为项目持有那份文档正是口径问题要问的答案。

采纳有两个来源，服务把两者合并。其一是项目自己的文件在 `adopted` 下声明的——`[{ "item": "软件需求规格书", "path": "project/legacy/…" }]`——这样这句声明随它所描述的代码树一起走。其二由操作者通过宿主记录：`recordAdoption(item, path)` 绑定工作区里已有的文档，`collectAdoption(item, url)` 则从 URL 取回文档，落到流程为该信息项声明的路径上。记录保存在 `yxspec_adoption` 领域里，而不是写回该文件：那个文件是手工维护的，读-改-写会重排它的键，写失败还会留下半截文件。同一信息项上，记录压过文件里的声明，因为记录是更晚的动作；`forgetAdoption(item)` 撤销记录而保留声明——声明属于项目，由项目自己改。

采纳来的文档也正是标准「报告」那一半的落点，而 `metadataRequestOf(item)` 就是那份提议的形态：由信息项本身确定的字段（名称、所属过程、类别编号），以及只有项目能声明的字段，后者由表单来问。`migrateMetadata(item, values)` 把结果作为侧车写在文档旁边，并且拒绝写入一份仍不符合标准的结果。文档正文一个字节都不动。

### 4.0 词汇表的两半

`ASPICE_PROCESS_CATALOG` 命名阶段可实现的过程；`ASPICE_INFORMATION_ITEMS` 命名标准对这些过程所要求的工作产品——它们各自携带的 VDA 类别编号（`17-00` 需求、`04-06` 架构设计、`08-50` 验证规范、`13-50` 验证结果）、文档类别，以及标准是否将其列为必需。`informationItemsOf(process)` 与 `informationItemsByCode(process, code)` 读取它；单凭编号无法识别一个信息项，因为多个过程都拥有同一类别的信息项。

### 按智能体划分的步骤归属

`ctx.yxspec.activeStep(agent)` 读取某个智能体所处步骤，而[步骤驱动](../yxspec-step/README.zh.md)是唯一的写入方。归属按智能体而非全局，因为扇出工作流中的 worker 不得以彼此进度为准：处于不同步骤的两个 worker 各自强制自己的输入契约。没有当前步骤的门禁钩子则完全不施加步骤门禁。写入方同时给出阶段与步骤，因为模型在多个阶段声明同一步骤 id，只给 id 会以扫描到的首个阶段为准。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

该服务在 `yxspec` 键下扩展 Cordis `Service`，持有三样状态：解析后的阶段模型、解析后的标识，以及按智能体的当前步骤映射。`Config.stages` 由结构化 schema 校验，其中 `aspice` 字段只接受 [`ASPICE_PROCESS_CATALOG`](src/types.ts) 定义的过程编号，因此缺少产物契约、或命名了标准未定义过程的阶段会在组合装载时即被拒绝；数组为空时使用默认清单，因此误写的 `stages: []` 表现得像未给键，而不是静默声明"没有流程"。

`snapshot()` 每次调用都从 `trackMapPath` 读取双轨映射，并把不可读文件视为空领域清单，因此尚未声明功能域的工作区仍能解析出自己的阶段模型。标识字段按优先级解析：显式 `Config.identity` 取值，其次项目 `yxspec.json`，最后默认值。`status()` 是唯一接收落盘谓词而非自行读取文件系统的方法——这一反转使本包不依赖台账的 I/O，也让部署可以用 stat 之外的方式计算落盘。

### 源码映射

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 服务本体、其配置，以及默认 ASPICE 4.0 阶段模型 |
| [`src/spec.ts`](src/spec.ts) | 保存已记录采纳的 `yxspec_adoption` 领域声明 |
| [`src/conformance.ts`](src/conformance.ts) | 宿主可执行的标准规则：文档元数据、需求条目、测试用例 |
| [`src/types.ts`](src/types.ts) | ASPICE 4.0 过程目录，以及消费方所读的阶段、步骤、标识、领域与状态词汇表 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [YXSpec 子系统](../../../docs/subsystems/yxspec.zh.md)——各门禁的契约与 `yxspec/*` 事件。
- [产物台账](../yxspec-artifact/README.zh.md)——`status()` 所依据的落盘谓词。
- [步骤驱动](../yxspec-step/README.zh.md)——按智能体当前步骤的唯一写入方。
- [阶段门禁](../yxspec-gate/README.zh.md)——把这份模型变成拦截的钩子。
- [流程面板](../../client/ui-yxspec/README.zh.md)——这份模型在浏览器中的视图。
- [新增包](../../../docs/cookbook/adding-a-package.zh.md)——本包所遵循的 seam/提供方/消费方拓扑。

-----

<a id="model-experience"></a>
## 模型体验

无，因为领域服务为其消费方回答阶段、步骤与状态查询，不注册任何工具、prompt 段落或 Session 事件。

#### KV Cache 影响

这里的内容不会进入模型请求，因此不影响提供方缓存复用。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **声明的 cell 不与工作区核对** — schema 校验步骤的结构与其所属阶段的过程编号，但不校验 `.agents/skills/yxspec-<stage>/steps/<cell>` 是否存在，因此与技能脱节的阶段模型会在步骤交给智能体时才失败，而非在装载时失败。
- **产物路径不做展开** — 声明的路径除 `*` 外都是字面量，因此位置由 cell 依据当前轨道、批次号或分片号计算的产物，统一声明为"未选中轨道时"解析出的那条路径；cell 从不落位到确定位置的产物则完全不声明。
- **信息项映射是部分的** — 只有当标准确实要求该步骤产出的文档时，流程产物才带 `item`。步骤之间传递的中间产物不属于任何过程；cell 写出的文档若不在目录中，该步骤就只声明路径。因此项目欠标准哪些信息项只有映射存在的地方才能从模型读出。
- **口径放松的是路径，不是单元** — 丢掉其他口径的产物不会改动该步骤的 cell、其中的命令与门脚本，因为那些属于部署或技能。因此验证工具链不同的项目仍会照原样跑这些单元，想要不同工作的项目应提供自己的 `stages`；口径只让流程不再索要项目不可能有的文件。
- **匹配不到任何产物的口径什么都不丢** — 该值只与各产物的标记比较，从不与任何目录校验，因此拼错的口径读起来等同于"没有声明模型命名过的任何口径"。声明属于项目自己，模型的标记才是它需要对齐的对象。
- **不写文件的步骤不可观测** — 评审、纯门控，或在对话中给出报告的聚合步骤不声明任何产出，因此台账把它读作"与后一步同时完成"。它自身是否执行过，磁盘上永远看不出来。
- **门脚本只取技能自带的那些** — 随发行版提供的模型只在 `yxspec-*` 技能自己拥有脚本时才声明 gateScript。流程自有的追溯引擎属于另一个独立产品而非本仓库，因此这里不会声明指向本 checkout 无法携带的路径。
- **双轨映射按快照读取** — `snapshot()` 每次调用都重读 `trackMapPath`，而不可读或畸形的文件得到空领域清单而非诊断，因此映射里的笔误与"工作区尚未产出映射"无法区分。
- **当前步骤只存在内存中** — 按智能体的步骤归属不持久化，因此宿主重启会忘记每个智能体走到哪里。台账仍是"什么已落盘"的事实来源，驱动会在下次调用时从磁盘重新推导位置。
- **标识优先级不被报告** — 解析后的标识不记录各字段来自哪个来源，因此要排查意外规格 id 的组合必须分别检查项目文件与配置。
- **记录采纳需要领域存储** — 部署挂载了 `storageDomain` 时服务才会打开 `yxspec_adoption` 领域；未挂载的部署只保留项目文件里的声明。在那里记录会明确报错，但"没有存储"这件事本身不会在加载时报告：没有消费方会问，而文件里的 `adopted` 仍能作答。
- **URL 收集需要一个已声明的路径和一份可读的正文** — 取回的文档落在流程为该信息项声明的路径上，因此没有任何步骤放置的信息项根本无法收集，未挂载 `web` 服务的部署同样无法收集。提供方无法解码的正文、被截断的正文，以及非 2xx 应答都不会被存下，而已有文档的路径也绝不会被覆盖。
- **`step()` 对重复步骤 id 是有歧义的** — 随发行版提供的模型在多个阶段声明 `report`、`verify`、`brief-gen`，全模型扫描取首个匹配而非报错。持有阶段的调用方应改用 `stageStep()`；按智能体的归属会记下阶段，因此该歧义只影响传裸步骤 id 的调用方。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
