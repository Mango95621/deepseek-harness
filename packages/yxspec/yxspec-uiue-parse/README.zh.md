---
description: "UIUE 解析工具：把 UIUE 解析 skill 的确定性 MasterGo 枚举、导出与 UI/UE 产物操作暴露为宿主工具。"
kind: "package-reference"
---

# @deepseek-ai/dsh-yxspec-uiue-parse

[English](README.md) | 中文

## 概述

用 `dsh-yxspec-uiue-parse` 以宿主工具执行 UIUE 解析 skill 的确定性操作，而不再调用 Python 与 Node 脚本：通过 Chrome DevTools Protocol 做 MasterGo 树枚举、导出与拓扑探测，以及面向 `project/inputs/parsed_ui_ue` 与 `project/runtime/uiue-parse` 的索引、定名、审计、澄清回填与完成状态卡操作。每个工具都保留原脚本的参数、输出文件、消息与退出码语义，并以 JSON 返回。这些工具只在项目声明了 YXSpec 流程的会话中激活。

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

把插件挂载到领域服务旁边，声明了 YXSpec 流程的项目的会话就能使用这些工具。

### 何时选用

任何运行 UIUE 解析 skill 的部署都应选用它，因为该 skill 的步骤单元调用这些工具，而不是检出原始脚本。工具读写的工作区文件与原脚本相同：经本机 Chrome 调试端口做 MasterGo 枚举与导出，以及在项目树下读写 UI/UE 语料、索引、澄清与完成状态；因此一次运行在磁盘上留下的产物不变。从不运行 UIUE 解析 skill 的部署不需要它。

### 最小配置

```yaml
- id: yxspec-uiue-parse
  name: '@deepseek-ai/dsh-yxspec-uiue-parse'
```

该插件不接受配置字段。路径相对调用方智能体的工作目录解析，与原脚本相对其运行目录解析一致。

### 工具

每个工具对应 UIUE 解析 skill 的一个脚本，返回 `{ exitCode, output, data }`：脚本原本会返回的退出码、脚本原本打印的文本行，以及存在时结构化 JSON 载荷。

| 工具 | 对应操作 |
|---|---|
| `uiue_enum_prefix_tree` | 经 CDP 把 MasterGo 容器树枚举为 `prefix_tree.json` |
| `uiue_naming` | 推导交付名与节点数基准，并写出三个胶水文件 |
| `uiue_corpus_rebuild` | 在覆盖铁律闸后从导出根重建 UI/UE 语料与骨架树 |
| `uiue_export_api` | 经 CDP 导出每屏的元素、切片与效果图 |
| `uiue_reconcile` | 把导出计数与树基准对账，并运行完整性门禁 |
| `uiue_topo_qa` | 运行只读拓扑探针并推导搬迁清单 |
| `uiue_topo_fix` | 经 CDP 执行拓扑搬迁清单，未置 `apply` 时只做 dry-run |
| `uiue_domain_doc` | 写出大仓级 `_大仓说明.md` 文档 |
| `uiue_index_rebuild` | 按磁盘语料重建 `总览.md` 与 README 计数 |
| `uiue_rename_apply` | 执行交付名搬迁清单 |
| `uiue_verify_live` | 经 CDP 采集 MasterGo 现场真值快照 |
| `uiue_fix_coords` | 把已答坐标写回语料 |
| `uiue_fix_residue` | 重建残留并修复屏级遗留 |
| `uiue_doc_normalize` | 规范化生成的 UI/UE 文档 |
| `uiue_doc_sync` | 复验六方一致并写出回填报告 |
| `uiue_verify_ui` | 把语料与本轮枚举树做差集复验 |
| `uiue_final_audit` | 用现场真值快照对语料做终审 |
| `uiue_complete` | 校验完成门禁并写出 `.uiue_state.json` |
| `uiue_state_card` | 运行复验并写出完成状态卡 |
| `uiue_nn_name` | `uiue_naming` 背后的底层定名操作 |
| `uiue_rebuild_ui` | `uiue_corpus_rebuild` 背后的底层语料重建 |
| `uiue_check_complete` | 校验导出元素完整性 |
| `uiue_recheck` | 复检屏外多余元素与缺失切片 |
| `uiue_topo_check` | `uiue_topo_qa` 背后的只读拓扑探针 |
| `uiue_cdp_browser` | 通过 CDP 检查或驱动 MasterGo 浏览器 |
| `uiue_credential_pat_link` | 从 MasterGo 文件链接与 PAT 获取凭证 |
| `uiue_font_note_backfill` | 把字体备注回填到语料 |
| `uiue_gatecheck_toolchain` | 运行 UIUE 解析工具链门禁检查 |
| `uiue_export_variants` | 通过 CDP 导出变体帧 |
| `uiue_purge_hidden` | 从解析语料中清除隐藏项 |
| `uiue_migrate_zh_dirs` | 迁移中文大仓目录名 |
| `uiue_note_join` | 把屏旁备注汇入交付元数据 |
| `uiue_parsed_supplement` | 应用解析语料补充 |
| `uiue_supplement_reverse_check` | 对照逆向设计检查补充覆盖 |
| `uiue_supplement_apply` | 把补充更新应用到语料 |
| `uiue_ue_coverage_report` | 生成 UE 覆盖报告 |
| `uiue_ue_slim_migrate` | 把 UE 文档迁移到精简结构 |
| `uiue_ue_variant_asset_coverage` | 报告 UE 文档的变体资产覆盖 |
| `uiue_ue_wave_accept` | 接受一轮 UE 波次迁移 |
| `uiue_vnext_build` | 构建 vNext UE 骨架 |
| `uiue_variants_link` | 把变体资产链接进语料 |

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节 — 点击展开</summary>

插件声明 `inject = ['tools', 'workingDirectory', 'workspaceRegistry']`，并把每个转换后的脚本注册为 `defineTool` 定义，名称即上表的 `uiue_*`。每次注册都带有与 `yxspec-step` 相同的激活守卫：`sessionDeclaresYxspecProcess` 读取项目的 `yxspec.json`，因此在不声明 YXSpec 流程的项目里，会话永远看不到这些 schema。

每个工具通过 `ctx.workingDirectory.get(agent.session)` 解析工作目录，并把它作为 `ScriptContext.cwd` 连同本次调用的取消信号一起传给转换模块。模块只导入 Node 内置模块，保留脚本的输入校验、文件输出、消息文本与退出码映射，并返回三字段结果对象。

与 MasterGo 通信的操作共用同一个 Chrome DevTools Protocol 连接辅助模块：它在调试端口上列出目标、选中 `/file/` 页面、打开其 WebSocket，并对页面侧探针源码求值；页面侧探针保持为纯 JavaScript 字符串，注入时自包含。

### 源码映射

| 文件 | 作用 |
|---|---|
| [`src/index.ts`](src/index.ts) | 插件标识、依赖注入与 `apply` 入口 |
| [`src/tools.ts`](src/tools.ts) | 工具注册、YXSpec 项目守卫与工作目录解析 |
| [`src/scripts/types.ts`](src/scripts/types.ts) | 转换模块共享的 `ScriptContext` 与 `ScriptResult` 约定 |
| [`src/scripts/cdp.ts`](src/scripts/cdp.ts) | CDP 目标发现、WebSocket 求值与响应辅助 |
| [`src/scripts/`](src/scripts/) | 每个转换后的 UIUE 解析操作一个模块 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [YXSpec 子系统](../../../docs/subsystems/yxspec.zh.md) — 这些工具所属 skill 所处的阶段模型。
- [步骤驱动](../yxspec-step/README.zh.md) — 推进受控流程的工具及其他受守卫的 YXSpec 工具。
- [Tools 子系统](../../../docs/subsystems/tools.zh.md) — 这些工具经过的注册与执行管线。
- [UIUE 解析 skill](../../../yxspec-skills/yxspec/yxspec-uiue-parse/SKILL.md) — 调用这些工具的 skill 步骤单元。

-----

<a id="model-experience"></a>
## 模型体验

### UIUE 解析工具结果

#### 模型所见

每次调用返回一个 JSON 对象 `{ exitCode, output, data }`：`exitCode` 是原脚本按进程语义返回的退出码（`0` 表示成功），`output` 是脚本打印的行以换行拼接，`data` 在脚本产出结构化载荷时携带该载荷，否则为 `null`。返回大型 JSON 报告的成功调用在 `data` 中带回该报告；在原脚本写文件之处，同一载荷也会写入磁盘。

#### Token 影响

调用前不占用直接 token。每次调用增加一条 JSON 结果，大小受该操作产出的报告约束；完整导出运行的摘要很小，而语料审计可能返回大型报告。这里的内容不会前置写入请求。

#### KV Cache 影响

仅追加。每条结果都是 Session 日志的普通新增内容，既不重写系统提示词，也不改写任何先前消息，因此此前对话可复用的 provider 缓存前缀仍可复用。重复调用只会新增块，不会修改先前块。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **工具面不按步骤收窄** — 所有已注册工具共用同一个项目守卫，因此声明了 YXSpec 流程的项目的会话会看到全部 UIUE 解析工具，而非仅当前步骤的子集。
- **记录类包装仍是脚本** — 台账、快照与故障埋点步骤仍运行该 skill 自己的脚本；只有确定性的 UIUE 解析操作是宿主工具。
- **CDP 工具需要可到达的调试端口** — 枚举、导出、现场真值采集与拓扑操作需要本机 Chrome 打开 MasterGo `/file/` 页面；没有时返回原脚本的非零退出码与消息。
- **结果一次性返回** — 长时间导出期间打印的进度行会随最终结果一起到达，不会流式输出。
- **工作目录来自会话** — 无智能体会话的工具调用退回宿主进程工作目录，此时相对路径相对部署的启动目录解析。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文 — 点击展开</summary>

无。

</details>
