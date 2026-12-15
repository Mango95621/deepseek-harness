---
kind: upgrade-guide
description: "The Web profile now loads the plugin market from the installation, so a profile that installed dshmarket itself carries the same row from two bundles."
---

# The Web profile ships the plugin market

English | [中文](guide.zh.md)

## Change

Before, a Web deployment offered the plugin market only when the profile installed it: `dsh plugin --profile web add dshmarket` wrote `dshmarket` into `$DSH_HOME/profiles/web/package.json`, in `dependencies` and in `dsh.profile.bundles` alike, and a profile that had not run that command showed no market.

Now `@deepseek-ai/dsh-market` is a runtime dependency of the `dsh` installation and the `web` profile template names it, so a profile created from that template composes the `dsh-market` row with no install and no profile dependency ([bundle](../../../../packages/bundle/market/README.md)). Loading a profile whose `dsh.profile.bundles` is exactly `["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"]` rewrites that list to the template, so an unmodified Web profile gains the market on its next start. A list carrying any other bundle is left as written.

Two readers are affected. A profile that installed `dshmarket` itself now names the row's id from two bundles — the composition still holds one `dsh-market` row, so the market keeps working and only its source changes — and a deployment that must not offer a market has to remove the bundle name.

## Migration

1. Start `dsh --profile web` and open the Plugins page. The market is offered with no entry in the profile's `dependencies`.
2. A profile that installed `dshmarket` itself: in `$DSH_HOME/profiles/web/package.json`, replace `dshmarket` with `@deepseek-ai/dsh-market` in `dsh.profile.bundles`, and delete the `"dshmarket"` entry from `dependencies`. Run `dsh plugin --profile web install` to reconcile the profile's package project with the edited manifest.
3. A deployment that must not load the market: delete `@deepseek-ai/dsh-market` from that profile's `dsh.profile.bundles`. The template writes a list only when the profile is initialized or migrates, so the edit stays.
4. Confirm: the profile lists `@deepseek-ai/dsh-market` and no `dshmarket` dependency, and the Plugins page offers the market once.
