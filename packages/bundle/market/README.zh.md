---
description: "可视化插件市场作为一个 profile bundle：在 Web 界面里搜索、浏览、一键安装社区插件，而不必把市场装进 profile。"
kind: "package-bundle"
---

# `@deepseek-ai/dsh-market`

[English](README.md) | 中文

## 概述

可视化插件市场作为 `dsh` profile bundle，叠在 [`dsh-base`](../base/README.zh.md) 之上。它的 patch 只插入一行 `dsh-market`，该行的包 `dshmarket` 是本 bundle 清单里声明的 registry 依赖，而不是工作区包：市场保持自己的发布节奏，而命名了这个 bundle 的 profile 不需要往 profile 里安装任何东西就能得到市场。市场会挂载自己的 Host 路由与浏览器半边，于是 Web 的插件页面在"本人安装的 bundle"之外，还提供社区插件的搜索、浏览与一键安装。随程序发布的 `web` profile 已经命名了本 bundle；自定义 profile 只要改自己的 bundle 列表就能加上或去掉它。

## 目录

- [使用本包](#use-this-package)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发说明](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

随程序发布的 `web` profile 已经包含市场：启动 `dsh --profile web`，插件页面就会提供它，既不需要 `dsh plugin` 命令，也不需要往 profile 的 `dependencies` 里写任何东西。不想要它的 profile 把本 bundle 的名字从 `dsh.profile.bundles` 里去掉；想在别的界面旁边用它的 profile 把名字加上。

该行携带市场自己的配置。`profile` 指定市场管理的 profile，默认 `web`；`allowRestart` 允许安装后重启；`maxSnapshots` 限定市场自己的备份数量；`buildEnv` 指定构建环境文件；`findPluginCommand: false` 让 `/find-plugin` 不出现在斜杠菜单里；`policy` 指定一个绝对策略路径。配置该行的 patch 会替换整份 `config`，因此它要重述自己保留的每个键。

本 bundle 自身没有运行时代码，也没有自己的客户端半边：`cordis.patch.yml` 就是它的全部实质，市场的 Host 与浏览器实现都随它所依赖的 `dshmarket` 包一起发布。

<a id="model-experience"></a>
## 模型体验

本 bundle 通过它插入的 `dshmarket` 行间接影响模型：技能提供方与 `/find-plugin` 命令由市场包自己拥有，随之进入模型上下文的内容也由它决定。

#### KV Cache 影响

在市场版本与技能清单固定的情况下保持稳定；在市场里浏览或安装插件会改变 profile 的 bundle 列表，这在下次加载 profile 时生效，而不是在当前 Session 的前缀里生效。

## 已知限制与待办事项

<a id="known-limitations-and-deferred-work"></a>

- **市场是 registry 依赖，不是工作区包** —— 本仓库不构建、不监听、也不类型检查市场；它的 Host 与浏览器半边都以构建产物形式随 `dshmarket` 包发布。因此在源码检出里跑 `pnpm run dev:web` 时，只有升级该依赖才能看到市场的改动。
- **依赖固定到一个市场版本** —— 本 bundle `package.json` 里的版本就是所有命名了它的 profile 加载的版本，因此跟进市场发布是在这里升级依赖，而不是在市场内部更新。
- **无法解析的 bundle 会被跳过，而不是致命错误** —— 安装树里没有 `dshmarket` 时（离线安装、裁剪过的树），程序会不带市场地启动并把该 bundle 报告为已跳过；这也是部署方发现依赖缺失的方式。
- **安装插件会写入 profile** —— 从市场安装的插件落在 profile 自己的包项目里，因此市场这条安装路径要求 profile 目录可写。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作背景——点击展开</summary>

这个 bundle 存在的理由，是让市场不需要逐 profile 安装：命名一个 bundle 是随程序发布的 profile 携带某项能力的唯一途径，而 `verify-default-product-isolation` 要求随程序模板里的 bundle 必须是工作区包，第三方发行版做不到。本 bundle 就是那个工作区包，市场则是它的 registry 依赖。

升级市场只需改一处 `dependencies.dshmarket` 并 `pnpm install`。行的名字（`dshmarket`）就是市场自己的包名，行 id（`dsh-market`）与市场自带 bundle patch 使用的 id 一致，因此同时把市场列为 bundle 的 profile 是覆盖同一行，而不是插入第二行。

</details>
