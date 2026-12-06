---
kind: upgrade-guide
description: "yxspec 的每处项目级表面现在都读取调用所点名的项目——Remote 命名空间靠它的第一个参数，项目级插件靠调用会话的工作目录。"
---

# yxspec 的各处表面读取调用所点名的项目

[English](guide.md) | 中文

## 变更

`yxspec` Remote 命名空间过去只服务一个项目——部署里 `yxspec` 那一行配置的根，没配置时就是 `process.cwd()`。作用于工具调用的插件也只有一个主语：阶段闸门、冻结检查、步骤驱动器与派发器，无论部署服务多少个项目，执行的都是部署自己的流程。三处改动让调用方的项目成为主语：

- **项目成为第一个参数。** `status`、`informationItems`、`declaredArtifacts`、`declaredArtifactsOf`、`adopt`、`collect`、`unadopt`、`metadataRequest`、`conformMetadata` 现在接收它们所问项目的工作区 id。传 `undefined` 保持旧行为——部署自己的根——这正是单项目部署与向导在项目存在之前的调用所要的。`documents` 本来就已经接收项目。
- **流程住在项目的树里。** 项目用是否携带 `yxspec.json` 表明它的流程在哪里：注册时的根，或它旁边的文档树（`YX_Docs`）。服务过去只看注册根，于是把交付物放在 `YX_Docs` 下的项目，无论会话产出多少，声明的产物一律报缺失。现在两棵树都会按此顺序被查找：模型、身份，以及每一条声明路径。
- **每个钩子都解析调用智能体所属的项目**，用的是 [`dsh-yxspec-artifact`](../../../../packages/yxspec/yxspec-artifact/README.zh.md) 现在提供的 `yxspecProjects` 服务：闸门、冻结守卫、步骤驱动器与派发器读取会话的工作目录，在那里挂载该项目自己的领域服务与台账，并以之执行。没有智能体的调用——部署级读取——仍用部署自己的根，且挂载出的那一对保留部署的阶段模型，因为那个模型就是它执行的流程。

`YxspecDispatcher.render` 现在把调用方的工作目录作为第一个参数，`yxspec-gate`、`yxspec-freeze`、`yxspec-step` 也在各自的 inject 列表里声明 `workingDirectory`。`localStorage` 键、会话事件、工具与提示词都没有动。

## 迁移

1. 调用 `yxspec` 命名空间的客户端，在每个项目级调用里带上项目。挂载了 [`dsh-client-ui-yxspec`](../../../../packages/client/ui-yxspec/README.zh.md) 的部署已经这样做了；手写调用方传入它寻址该项目所用的工作区 id，或传 `undefined` 表示部署的根。
2. 过去靠一个 `workspaceRoot` 服务多个项目的部署，不再需要为此配置它：把该行指向包含各项目树的仓库，或干脆不设根，让每个调用自己点名项目。
3. 调用 `render(workingDirectory, role, workerId, parameters)` 的一方传入它工作的目录，或传 `undefined` 表示按部署的根渲染。挂载 `dsh-working-directory` 才是守卫能解析会话所属项目的前提。
4. 流程树不在注册根上的项目，只需把 `yxspec.json` 放在流程所在处，别的都不用做。
5. 迁移自检：打开一个把树放在 `YX_Docs` 下的项目，跑完一步，再读该阶段的卡片：会话产出的产物不再被列为缺失。
