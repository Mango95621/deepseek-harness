---
kind: upgrade-guide
description: "yxspec 的每个项目级 Remote 方法现在把项目作为第一个参数，且流程服务在该项目存放流程的那棵树上读取它。"
---

# yxspec Remote 命名空间读取调用所点名的项目

[English](guide.md) | 中文

## 变更

`yxspec` Remote 命名空间过去只服务一个项目——部署里 `yxspec` 那一行配置的那个根，没配置时就是 `process.cwd()`。因此服务多个项目的部署对每个客户端都只回答其中一个，而打开着某个项目的客户端读到的是另一棵树的阶段。两处改动让调用带上它问的对象：

- **项目成为第一个参数。** `status`、`informationItems`、`declaredArtifacts`、`declaredArtifactsOf`、`adopt`、`collect`、`unadopt`、`metadataRequest`、`conformMetadata` 现在接收它们所问项目的工作区 id。传 `undefined` 保持旧行为——部署自己的根——这正是单项目部署与引导向导在项目存在之前的调用所要的。`documents` 本来就已经接收项目。
- **流程住在项目的树里。** 项目用是否携带 `yxspec.json` 表明它的流程在哪里：注册时的根，或它旁边的文档树（`YX_Docs`）。服务过去只看注册根，于是把交付物放在 `YX_Docs` 下的项目，无论会话产出多少，声明的产物一律报缺失。现在两棵树都会按此顺序被查找：模型、身份，以及每一条声明路径——产物台账、工具守卫与向导的枚举都与之一致。

新增的内容不属于本次变更：`localStorage` 键、会话事件、工具与提示词都没有动。

## 迁移

1. 调用 `yxspec` 命名空间的客户端，在每个项目级调用里带上项目。挂载了 [`dsh-client-ui-yxspec`](../../../packages/client/ui-yxspec/README.md) 的部署已经这样做了；手写调用方传入它寻址该项目所用的工作区 id，或传 `undefined` 表示部署配置的根。
2. 过去靠一个 `workspaceRoot` 服务多个项目的部署，不再需要为此配置它：把该行指向包含各项目树的仓库，或干脆不设根，让每个调用自己点名项目。
3. 流程树不在注册根上的项目，只需把 `yxspec.json` 放在流程所在处——也就是它今天的交付形态——别的都不用做：那棵树由该文件推导，而不是靠配置。
4. 迁移自检：打开一个把树放在 `YX_Docs` 下的项目，跑完一步，再读该阶段的卡片：会话产出的产物不再被列为缺失。
