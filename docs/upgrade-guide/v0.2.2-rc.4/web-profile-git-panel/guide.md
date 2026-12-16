---
kind: upgrade-guide
description: "The Web profile now ships the Git panel from the installation, so a profile that installed @xbzbing/dsh-git-panel itself carries the panel from two bundles."
---

# The Web profile ships the Git panel

English | [中文](guide.zh.md)

## Change

Before, a Web deployment offered the Git panel only when the profile installed it: `dsh plugin --profile web add @xbzbing/dsh-git-panel` wrote that package into `$DSH_HOME/profiles/web/package.json`, in `dependencies` and in `dsh.profile.bundles` alike, and a profile that had not run that command showed no panel.

Now the panel is an official package, `@deepseek-ai/dsh-client-ui-git-panel`, a runtime dependency of the `dsh` installation that the `web` profile template names. A profile created from that template composes the `git-panel` row with no install and no profile dependency ([package](../../../../packages/client/ui-git-panel/README.md)). Loading a profile whose `dsh.profile.bundles` is exactly `["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"]` rewrites that list to the template, so an unmodified Web profile gains the panel on its next start; a list carrying any other bundle is left as written.

A profile that installed `@xbzbing/dsh-git-panel` itself now composes the panel from two bundles under the same row id `git-panel`: the later layer overrides the earlier, so the panel keeps working and only its source changes. The old package keeps its stored settings — the new package reads the same settings namespace — but it is no longer the package the profile should carry.

One affordance of the standalone plugin does not come with the port. Its trailing version row — the version name, the "check for updates" button, and the repository star — is gone, and with it the `version` endpoint behind it: the package reads no `package.json` of its own and reaches no registry, so a profile that moves off the old package loses that row. What stays in the tab bar's trailing cluster is the font stepper.

## Migration

1. Start `dsh --profile web` and open the conversation's Git tab. The panel is offered with no entry in the profile's `dependencies`.
2. A profile whose `dsh.profile.bundles` was customized (it already lists any other bundle, the market for instance): the template rewrites that list only when it is exactly `["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"]`, so add `@deepseek-ai/dsh-client-ui-git-panel` to it in `$DSH_HOME/profiles/web/package.json` and restart the Web application — the list is composed at startup, so reloading the page does not help. The template will not write this line for you: a customized list belongs to the operator.
3. A profile that installed the panel itself: in `$DSH_HOME/profiles/web/package.json`, replace `@xbzbing/dsh-git-panel` with `@deepseek-ai/dsh-client-ui-git-panel` in `dsh.profile.bundles`, and delete the old entry from `dependencies`. Run `dsh plugin --profile web install` to reconcile the profile's package project with the edited manifest.
4. A deployment that must not offer the panel: delete `@deepseek-ai/dsh-client-ui-git-panel` from that profile's `dsh.profile.bundles`. The template writes a list only when the profile is initialized or migrates, so the edit stays.
5. Confirm: the profile lists `@deepseek-ai/dsh-client-ui-git-panel` and no `@xbzbing/dsh-git-panel`, and the Git tab appears once.
