---
description: "The visual plugin market as a profile bundle: search, browse, and install community plugins from the Web surface without installing the market into the profile."
kind: "package-bundle"
---

# `@deepseek-ai/dsh-market`

English | [中文](README.zh.md)

## Summary

The visual plugin market as a `dsh` profile bundle over [`dsh-base`](../base/README.md). Its patch inserts one row, `dsh-market`, whose package `dshmarket` is a registry dependency of this bundle rather than a workspace package, so the market keeps its own release cadence and a profile that names this bundle needs no install. The market mounts its Host routes and its browser half, so the Web Plugins page offers searching, browsing, and one-click installation of community plugins. The shipped `web` profile includes it; a custom profile adds or drops the bundle name in its own list.

## Table of Contents

- [Use this package](#use-this-package)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

The shipped `web` profile already includes the market: start `dsh --profile web` and the Plugins page offers it, with no `dsh plugin` command and no entry in the profile's `dependencies`. A profile that does not want it drops this bundle's name from `dsh.profile.bundles`; one that wants it beside a different surface adds the name.

The row carries the market's own configuration. `profile` names the profile the market manages, defaulting to `web`; `allowRestart` permits a restart after an install, `maxSnapshots` bounds the market's own backups, `buildEnv` names a build environment file, `findPluginCommand: false` keeps `/find-plugin` out of the slash menu, and `policy` names an absolute policy path. A patch that configures the row replaces the row's whole `config`, so it restates every key it keeps.

The bundle carries no runtime code and no client half of its own: `cordis.patch.yml` is its substance, and the market's Host and browser implementations ship inside the `dshmarket` package this bundle depends on.

<a id="model-experience"></a>
## Model Experience

Indirectly, through the `dshmarket` row this bundle inserts: the market package owns the skill provider and the `/find-plugin` command, and whatever model context follows them.

#### KV Cache effect

Stable for a fixed market release and skill roster; browsing or installing a plugin changes the profile's bundles, which takes effect on the next profile load rather than inside the current Session's prefix.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **The market is a registry dependency, not a workspace package** — this repository does not build, watch, or type-check the market; its Host and browser halves ship prebuilt in the `dshmarket` package. A checkout running `pnpm run dev:web` therefore sees market changes only by bumping that dependency.
- **The dependency is pinned to one market release** — the version in this bundle's `package.json` is what every profile that names the bundle loads, so picking up a market release is a dependency bump here rather than an update inside the market.
- **An unresolvable bundle is skipped, not fatal** — an installation whose tree lacks `dshmarket` (an offline install, a pruned tree) boots without the market and reports the bundle as skipped, which is also how a deployment discovers the dependency is missing.
- **Installing a plugin writes to the profile** — a plugin the market installs lands in the profile's own package project, so the profile directory has to be writable for the market's install path to work.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

The bundle exists so the market needs no per-profile install: naming a bundle is the only way a shipped profile carries a capability, and `verify-default-product-isolation` requires that a shipped template's bundle be a workspace package, which a third-party release cannot be. This bundle is the workspace package; the market is its registry dependency.

Bumping the market is one edit to `dependencies.dshmarket` plus `pnpm install`. The row name (`dshmarket`) is the market's own package name, and the row id (`dsh-market`) matches the id its own bundle patch uses, so a profile that also lists the market as a bundle overrides the same row rather than inserting a second one.

</details>
