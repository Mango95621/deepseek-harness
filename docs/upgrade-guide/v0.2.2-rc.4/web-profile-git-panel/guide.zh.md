---
kind: upgrade-guide
description: "Web profile 现在从安装包加载 Git 面板，因此自己装过 @xbzbing/dsh-git-panel 的 profile 会有两个 bundle 声明同一行。"
---

# Web profile 自带 Git 面板

[English](guide.md) | 中文

## 变更

以前，Web 部署只有在 profile 自己装了面板时才会提供它：`dsh plugin --profile web add @xbzbing/dsh-git-panel` 会把该包写进 `$DSH_HOME/profiles/web/package.json`，既写 `dependencies` 也写 `dsh.profile.bundles`；没跑过这条命令的 profile 就没有面板。

现在面板是官方包 `@deepseek-ai/dsh-client-ui-git-panel`，它既是 `dsh` 安装包的运行时依赖，也被 `web` profile 模板命名。由该模板创建的 profile 无需安装、也无需在 profile 里声明依赖，就会组合出 `git-panel` 这一行（见[该包](../../../../packages/client/ui-git-panel/README.zh.md)）。加载时，若某 profile 的 `dsh.profile.bundles` 恰好是 `["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"]`，该列表会被改写为模板，于是未改动的 Web profile 在下次启动时获得面板；带有任何其它 bundle 的列表保持原样。

自己装过 `@xbzbing/dsh-git-panel` 的 profile 现在有两个 bundle 以同一个行 id `git-panel` 声明面板：后一层覆盖前一层，面板照常工作，只是来源变了。旧包保留着已有设置——新包读取同一个设置命名空间——但 profile 不该再携带它。

独立插件有一处能力没有随移植一起过来。它尾部的版本条——版本名、「检查新版本」按钮与仓库星标——已经移除，其背后的 `version` 端点也一并删除：本包不再读自己的 `package.json`，也不再访问任何远端注册表，因此从旧包迁移过来的 profile 会失去这一行。标签栏尾部保留下来的是字号步进器。

## 迁移

1. 启动 `dsh --profile web` 并打开对话区的 Git 标签页：profile 的 `dependencies` 里没有任何条目，面板也在。
2. 定制过 `dsh.profile.bundles` 的 profile（列表里已有任何其它 bundle，例如市场）：模板只在列表恰好是 `["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"]` 时才改写它，因此请在 `$DSH_HOME/profiles/web/package.json` 的该列表中补上 `@deepseek-ai/dsh-client-ui-git-panel`，然后重启 Web 应用（bundle 列表在启动时组合，刷新页面无效）。模板不会替你写这一行，因为一个被定制过的列表属于操作者。
3. 自己装过面板的 profile：在 `$DSH_HOME/profiles/web/package.json` 里把 `dsh.profile.bundles` 中的 `@xbzbing/dsh-git-panel` 替换为 `@deepseek-ai/dsh-client-ui-git-panel`，并从 `dependencies` 中删除旧条目。运行 `dsh plugin --profile web install`，让 profile 的包项目与改后的清单一致。
4. 不允许提供面板的部署：从该 profile 的 `dsh.profile.bundles` 中删除 `@deepseek-ai/dsh-client-ui-git-panel`。模板只在 profile 初始化或迁移时写入列表，因此该改动会保留。
5. 确认：profile 里列的是 `@deepseek-ai/dsh-client-ui-git-panel`、没有 `@xbzbing/dsh-git-panel`，Git 标签页只出现一次。
