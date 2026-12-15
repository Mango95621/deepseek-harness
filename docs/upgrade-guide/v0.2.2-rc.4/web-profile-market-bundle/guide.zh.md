---
kind: upgrade-guide
description: "Web profile 现在从安装包加载插件市场，因此自己装过 dshmarket 的 profile 会有两个 bundle 声明同一行。"
---

# Web profile 自带插件市场

[English](guide.md) | 中文

## 变更

以前，Web 部署只有在 profile 自己装了市场时才会提供它：`dsh plugin --profile web add dshmarket` 会把 `dshmarket` 写进 `$DSH_HOME/profiles/web/package.json`，既写 `dependencies` 也写 `dsh.profile.bundles`；没跑过这条命令的 profile 就没有市场。

现在 `@deepseek-ai/dsh-market` 是 `dsh` 安装包的运行时依赖，`web` profile 模板也命名了它，因此由该模板创建的 profile 无需安装、也无需在 profile 里声明依赖，就会组合出 `dsh-market` 这一行（见[该 bundle](../../../../packages/bundle/market/README.zh.md)）。加载时，若某 profile 的 `dsh.profile.bundles` 恰好是 `["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"]`，该列表会被改写为模板，于是未改动的 Web profile 在下次启动时获得市场；带有任何其它 bundle 的列表保持原样。

受影响的读者有两类。自己装过 `dshmarket` 的 profile 现在有两个 bundle 声明同一行 id——组合结果仍然只有一行 `dsh-market`，市场照常工作，只是来源变了；以及不允许提供市场的部署，需要去掉该 bundle 名。

## 迁移

1. 启动 `dsh --profile web` 并打开插件页面：profile 的 `dependencies` 里没有任何条目，市场也在。
2. 自己装过 `dshmarket` 的 profile：在 `$DSH_HOME/profiles/web/package.json` 里把 `dsh.profile.bundles` 中的 `dshmarket` 替换为 `@deepseek-ai/dsh-market`，并从 `dependencies` 中删除 `"dshmarket"` 条目。运行 `dsh plugin --profile web install`，让 profile 的包项目与改后的清单一致。
3. 不允许加载市场的部署：从该 profile 的 `dsh.profile.bundles` 中删除 `@deepseek-ai/dsh-market`。模板只在 profile 初始化或迁移时写入列表，因此该改动会保留。
4. 确认：profile 里列的是 `@deepseek-ai/dsh-market`、`dependencies` 中没有 `dshmarket`，插件页面只提供一次市场。
