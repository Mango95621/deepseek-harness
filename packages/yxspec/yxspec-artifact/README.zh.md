---
description: "YXSpec 产物台账：以磁盘上的存在性作为某一步是否完成的判据，取代智能体的自述。"
kind: "package-reference"
---

# @deepseek-ai/dsh-yxspec-artifact

[English](README.md) | 中文

## 概述

把 `dsh-yxspec-artifact` 当作流程询问"这一步的工作真的发生了吗"的唯一位置：它针对阶段模型声明的工作区相对路径回答存在性查询——文件需有内容才算落盘、目录按存在计数，含 `*` 的路径按目录项逐条匹配——且每次查询都重新读取文件系统。因为答案来自磁盘而非智能体的一面之词，产物从未落盘的步骤无法推进，而带外删除文件会让对应步骤退回门禁失败。它可选地在每次观察到的写入上发出一个事件。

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

把台账挂在领域服务旁边，让各道门禁去问它什么已落盘。

### 何时选用

凡流程受控的场合都应选用它，因为它是唯一依据真实状态判定完成的组件——[步骤驱动](../yxspec-step/README.zh.md)、[阶段门禁](../yxspec-gate/README.zh.md)与 [Remote owner](../yxspec-api/README.zh.md)都消费它。只想渲染阶段模型而不要任何门禁的部署则不需要它。台账没有需要预热的累积状态，因此挂载它在启动时不产生开销。

### 最小配置

```yaml
- name: '@deepseek-ai/dsh-yxspec-artifact'
  config:
    emitIntervalMs: 0
```

| 字段 | 默认值 | 含义 |
|---|---|---|
| `emitIntervalMs` | `0` | `yxspec/artifact-write` 事件的发出间隔；为零时关闭发出而查询照常工作 |

生成的[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-yxspec-artifact)是全部可接受字段的完整来源。

### 询问什么已落盘

`landed(rel)` 回答单个路径，`landedOf(rels)` 与 `missingOf(rels)` 按输入顺序回答一批。两个批量方法都对每一项调用单路径检查而非发起一次目录遍历，因为阶段声明的路径不一定同属一个目录，而部分答案比更慢的答案更糟。不含 `*` 的路径即一项：文件需有内容才算落盘，目录则按存在计数，因为单元声明目录是为了在后续步骤中在里面工作。含 `*` 的路径先按字面段下降而不列目录，其余段再按同样的规则与目录项匹配，并以条目预算为界，使一个匹配不到任何东西的模式不必读完整个目录树才能得知这一点。

`isDeclared(rel)` 报告是否有任何阶段步骤把该路径列为必需输入，这正是部署得以区分"流程在意的产物"与"一次普通文件写入"的依据。`observe(rel)` 记录一次写入并对外公开，因此带外监视器也能喂给台账；插件自身的钩子会为宿主执行的写入调用它。

### 读取一次调用所属的项目

`YxspecProjects`（`yxspecProjects` 服务）回答调用方在哪个项目里工作，并以读取该项目的领域服务与台账一对给出；`agentProject(ctx, workingDirectory)` 则是流程中其余插件为此调用的辅助函数。部署服务多个项目却只挂载一个领域服务与一个台账，因此手里持有智能体的插件——闸门、冻结检查、步骤驱动器——必须先解析该智能体所属的项目，否则它执行的会是部署自己的流程，却拿另一个项目的路径去比对。

| 方法 | 解析出 |
|---|---|
| `forWorkspace(workspaceId)` | 工作区注册表里该工作区 id 所声明的项目 |
| `forDirectory(workingDirectory)` | 根包含该目录的已声明项目；该项目不声明流程时为 `undefined` |
| `deployment()` | 部署自身挂载的那一对，位于其配置点名的根 |

项目的解析方式与向导、工具守卫一致：解析到携带 `yxspec.json` 的那棵树——注册根，或它旁边的文档树。该树的一对在首次使用时挂载于隔离的 `yxspec` / `yxspecArtifacts` 作用域，保留部署的阶段模型，并在服务生命周期内留存，因此关于同一项目的两次调用共用一个台账。`agentProject` 对项目不声明流程的目录、以及对完全没有智能体的钩子调用，都回落到部署自身的那一对——单项目部署一直运行的就是它。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

`YxspecArtifactLedger` 在 `yxspecArtifacts` 键下扩展 Cordis `Service`，并从 `ctx.yxspec.root` 解析其根，因此它回答的每条路径都与各门禁做相对化时所用的基准相同。`landed` 在 `try` 内执行一次 `stat`，对任何失败返回 `false`，从而把"不存在"与"不可读"并成一个诚实的答案：门禁想知道的是产物是否在那里可被读取，而这两者都意味着不是。找到的文件随后还要看大小，因此空文件同样读作未落盘——`touch` 留下的占位并不是某步骤声明的产物。

该类刻意不保存任何已观察写入的集合。累积集合会依据历史作答，把已删除的文件报为存在，因此 `landed` 每次调用都重新 stat，而 `observe` 只为那个可选事件以及它返回的字节数而存在。`emitIntervalMs` 是正整数设置，因为该事件是诊断取样口而非正确性机制；台账在取零时表现完全相同。

`YxspecProjects` 挂载每个项目的那一对时，是在同时隔离两个服务名的上下文上实例化领域服务与台账，而不是自行构造它们：这样那一对的行为与部署挂载的那一对完全一致，隔离作用域内的服务名也不会互相歧义。正是这层上下文隔离，让一个进程能持有多个在部署自身作用域里是单例的服务实例。

### 源码映射

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 台账服务、其存在性查询、可选观察事件，以及按项目解析器 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [YXSpec 子系统](../../../docs/subsystems/yxspec.zh.md)——台账的词汇与 `yxspec/*` 事件。
- [领域服务](../yxspec/README.zh.md)——台账为其已声明输入作答的阶段模型。
- [步骤驱动](../yxspec-step/README.zh.md)——在产物缺失时拒绝推进的消费方。
- [阶段门禁](../yxspec-gate/README.zh.md)——在某步输入缺失期间拒绝调用的钩子。
- [文件系统子系统](../../../docs/subsystems/filesystem.zh.md)——观察钩子所跟随的宿主 seam。

-----

<a id="model-experience"></a>
## 模型体验

无，因为台账为其消费方回答存在性查询，并发出一个仅写日志、没有模型请求读取的观察事件。

#### KV Cache 影响

这里的内容不会进入模型请求，因此不影响提供方缓存复用。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **对文件而言，大小就是全部判据** — 台账读的是字节而非含义：只要有内容，无论多陈旧、多不对都算数。目录则只按存在判定，因此建出来却是空的目录树也算落盘。
- **批量检查每条路径一次 stat** — `landedOf` 与 `missingOf` 对每一项调用单路径检查，因此声明许多输入的阶段每次调用都要付出相应次数的 stat，而 Remote 的 `status` 路由会对每个被请求阶段重复这一过程。
- **观察钩子只看到宿主写入** — `yxspec/artifact-write` 只为宿主执行的写入触发，因此带外进程创建的文件对 `landed` 可见，却从不产生事件。要从监视器喂事件需要直接调用 `observe`。
- **目录缺失与文件缺失无法区分** — 根不存在会使它下面每条路径都被读作不存在，因此配置错误的 `workspaceRoot` 看起来与"什么都没产出的项目"一模一样。
- **事件是选择加入且不批处理的** — `emitIntervalMs` 为正时台账对每次观察到的写入发出一个事件且不合并，因此批量写入会产生一阵突发。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
