---
description: "YXSpec 技能运行时：把共享的步骤台账、快照、故障埋点与步骤派发操作暴露为宿主工具。"
kind: "package-reference"
---

# @deepseek-ai/dsh-yxspec-skill-runtime

[English](README.md) | 中文

## 概述

用 `dsh-yxspec-skill-runtime` 以宿主工具执行 YXSpec 技能的共享步骤协议操作，而不再在每个 skill 中携带多份 Python 副本：步骤指标记录、项目配置引导、命令报告生成、git 快照、故障埋点与报告，以及步骤派发。各工具保留原脚本的参数、文件、消息与退出码行为，并以 JSON 返回。这些工具只在项目声明了 YXSpec 流程的会话中激活。本包同时提供转换后的技能脚本所引用的 TypeScript 共享 helper 模块。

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

把插件挂载到领域服务旁边，声明了 YXSpec 流程的项目的会话就能使用这些共享协议工具。

### 何时选用

任何运行 YXSpec skill 的部署都应选用它，因为这些 skill 的步骤 cell 调用这些工具，而不再在每个技能包中复制六份协议脚本。不运行 YXSpec skill 的部署无需安装。

### 最小配置

```yaml
- id: yxspec-skill-runtime
  name: '@deepseek-ai/dsh-yxspec-skill-runtime'
```

插件不接受配置字段。路径相对调用 agent 的工作目录解析。

### 工具

每个工具对应一个协议脚本，并返回 `{ exitCode, output, data }`。

| 工具 | 覆盖范围 |
|---|---|
| `yxspec_ledger_step` | 向本次 run 台账追加一条结构化步骤指标 |
| `yxspec_ledger_command` | 命令开始前确保 `project/config/yxspec.json` 存在 |
| `yxspec_ledger_report` | 汇总 trace 与 metrics JSONL 生成 `run-report.md` |
| `yxspec_snapshot_checkpoint` | 提交本步产物、给 run 打 tag，并追加快照表行 |
| `yxspec_fault_record` | 向本次 run 的故障台账记一条步骤失败 |
| `yxspec_fault_report` | 把故障汇总成 `bug-report.md` |
| `yxspec_skill_inject` | 按游标派发当前或下一步的 skill 步骤正文 |

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节 — 点击展开</summary>

插件声明 `inject = ['tools', 'workingDirectory', 'workspaceRegistry']`，并按与 `yxspec-step` 相同的 YXSpec 项目守卫，为每个协议操作注册一个 `defineTool` 定义。每个工具解析调用 agent 的工作目录，并委派给 `src/protocol/` 下的模块。

运行态位于 `project/traceability/<stage>/runs/<RUN-ID>/`，当前 run 取字典序最新的 `RUN-*` 目录。步骤派发器从工作区解析技能包、渲染步骤正文、维护游标与元数据文件，并修复技能资产目录在工作区挂载区的链接。`src/helpers/` 下的共享 helper 为转换后的技能脚本提供原子写、冻结退出码、模块 ID 校验、旁置文件锁和带超时的子进程执行。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 插件身份、注入与 `apply` 入口 |
| [`src/tools.ts`](src/tools.ts) | 工具注册与工作目录解析 |
| [`src/protocol/`](src/protocol/) | 共享步骤协议操作与 43 个 skill 的 flow 表 |
| [`src/helpers/`](src/helpers/) | 转换后技能脚本共享的 TypeScript helper 库 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [YXSpec 子系统](../../../docs/subsystems/yxspec.zh.md) — 这些技能所属的阶段模型。
- [步骤驱动](../yxspec-step/README.zh.md) — 推进受控流程的工具。
- [UIUE 解析工具](../yxspec-uiue-parse/README.zh.md) — 某个 skill 的已转换操作包。
- [工具子系统](../../../docs/subsystems/tools.zh.md) — 这些工具经过的注册与执行管线。

-----

<a id="model-experience"></a>
## 模型体验

### YXSpec 技能运行时工具结果

#### 模型看到什么

每次调用返回一个 JSON 对象 `{ exitCode, output, data }`：`exitCode` 保留原脚本的进程式退出码（`0` 成功），`output` 承载打印文本，`data` 对这些工具为 `null`。步骤派发器在 `output` 中返回选中的步骤正文。

#### Token 影响

调用前不占 token。每次调用追加一个 JSON 结果；步骤正文与所选步骤文档等大，台账或报告调用只返回简短确认。

#### KV Cache 影响

仅追加。每个结果都是 Session 日志的普通新增，既不改写系统提示词，也不改写任何先前消息，因此对话已产生的 provider 缓存可继续复用。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **业务技能脚本仍是 Python** — 本包只转换共享步骤协议并提供 helper 库；业务脚本在后续阶段迁移。
- **挂载链接使用平台符号链接** — Windows 上步骤派发器创建目录 junction；失败只报警告，不阻断步骤派发。
- **故障包内副本需要显式根路径** — 可选的 `skillRoot` 参数恢复包内故障副本写入；不传时故障只写入 trace 台账。
- **派发 flow 表是静态的** — 43 个 skill 的 flow 对应生成的 `inject.py` 常量，技能步骤拓扑变更时需要重新生成。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文 — 点击展开</summary>

无。

</details>
