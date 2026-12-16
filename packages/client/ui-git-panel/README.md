---
description: "An IDE-style Git panel inside the Web GUI: branch and commit history, staging, commit and amend of uncommitted changes, diff review, and the commit-message suggestion the panel asks the model for."
kind: "package-bundle"
---

# @deepseek-ai/dsh-client-ui-git-panel

English | [中文](README.zh.md)

## Summary

Use `dsh-client-ui-git-panel` to work a project's Git history from the conversation instead of a terminal: a panel with the commit graph and the uncommitted changes (stage, commit, amend, discard, push), a diff view over any commit or reference pair, worktree and Git Flow operations, and a branch marker on the composer. It ships with the `web` profile, mounts as a conversation tab, a right-sidebar panel, or both, and drafts a commit message through the model on request. Commands run through the host's subprocess and Session services; the editor and diagram chunks load on first use.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Start `dsh --profile web` and open the Git tab: the panel reads the repositories of the Session's working directory, and its first read needs no configuration.

Where the deployment composes the harness workspace registry, the repositories of the Session's **project** join that list too: a project declares the directories it spans, and a Session working at or anywhere below one of them — a package directory, a checkout the model moved into — can switch to any other repository of that project without a `.code-workspace` file. When several projects cover the directory, the nearest declared root wins. That list is the project's own durable record, not a plugin setting — there is no config field for repository paths — so a deployment without the registry (headless, acp) sees exactly the repositories of the working directory. Expect a longer list than before on a session that works inside a multi-repository project: those rows are the project's other repositories, which the panel previously did not read.

A declared root that no relative path can express — a directory on another Windows drive, or a UNC share — is offered like any other row and reached by its **absolute path**. Picking one moves the panel to that root: the repository list is then computed from it, so the checkouts below it (nested repositories and `git worktree` checkouts) are listed in turn, while the Session's own repository and the project's other roots stay in the list as the way back. The host admits such a path only when it lies inside one of the project's declared roots and is a work-tree top, so a client can never make the panel read a directory the project does not declare; every other repository request keeps its path relative to the Session's working directory.

The list has two sections. The first holds the roots it switches between: the Session's own checkout (tagged `Session`), the root the panel is anchored at, and every root the project or a `.code-workspace` file declares. The second holds what the selected root carries: the repositories a scan found inside it and its `git worktree` checkouts. A project root is therefore one click away instead of two, and the section a root sits in does not change when it becomes the selected one. A heading is drawn only when both sections have rows. The browse-root menu in the Files tab's status bar splits its rows the same way, so both places that change the panel's root say the same thing about where a root lives.

### When to choose it

Choose it when the operator commits, reviews, and pushes from the harness rather than a separate terminal, and when a delivery's checkouts are known to the Session. A deployment that keeps Git entirely in the operator's own tools loses nothing by removing the bundle from its profile; the agent's own `bash` tool still runs Git.

### Minimal configuration

```yaml
- id: git-panel
  config:
    placement: sidebar
```

| Field | Default | Meaning |
|---|---|---|
| `placement` | `all` | Show the panel as a conversation tab, a right-sidebar panel, or both. |
| `markerStyle` | — | Appearance of the composer's branch marker; absent means the profile never chose one. |
| `hideComposer` | `false` | Hide the composer under the conversation's Git tab, giving the panel the height. |
| `defaultDiffView` | `unified` | Diff layout the panel opens with: unified or split. |
| `changesView` | — | Group uncommitted changes flat or as a directory tree. |
| `graphStyle` | — | Commit-graph drawing style. |
| `detectCheckouts` | `true` | Look for checkouts other than the working directory (Android-style trees, worktrees). |
| `followSessionCheckout` | `true` | Follow the Session's working directory as it changes. |
| `repoLimit` | — | Bound on the repositories one panel reads. |
| `filesFollowRepo`, `collapseReposOnPick` | `false` | Whether the file list follows the selected repository, and whether picking one collapses the rest. |
| `allowFileEdit` | `true` | Permit editing a file in the panel's editor. |
| `codeWorkspace`, `compactPackages` | `off`, `true` | VS Code workspace-file handling and the compact package view. |
| `flowEnabled` | `true` | Offer the Git Flow entry in the branch menu. |
| `suggestEnabled` | `true` | Whether the commit-message suggestion control is offered. |
| `suggestLanguage`, `suggestPrompt` | — | Language the suggestion is written in, and the operator's own writing rules. |
| `suggestProvider`, `suggestModel`, `suggestReasoningEffort` | — | Route the suggestion to a fixed provider, model, and reasoning effort instead of the Session's default. |
| `suggestMaxBytes`, `suggestMaxOutputTokens`, `suggestTimeoutMs` | — | Bounds on the suggestion's diff input, its output, and the call. |

Every field is live-editable from the plugin's detail page except the operational limits, which stay profile-only ([configuration catalog](../../../docs/config-catalog.md)).

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The host half is one cordis row: `GitPanelService` binds the `dbGitPanel` typert Remote namespace with seven endpoints — `snapshot`, `run`, `query`, `suggest`, `version`, `openFile`, and `writeFile` — and adapts the host's `subprocess`, `sessions`, and `sessionPersistence` services into a structural `SnapshotDeps` face. Git itself runs as ordinary subprocess commands; nothing is written to the repository except the operations the operator asks for (`run` takes a planned action, and every plan passes the path, revision, branch, and remote guards in `src/host/validate.ts`).

The planning layer is split from execution: `src/host/actions.ts` and `src/host/flow-ops.ts` decide what to run, `src/host/action-ops.ts` runs it, and the parsers in `src/host/parser.ts` turn porcelain output into the wire types `src/types.ts` declares. The browser half registers three slots — the conversation view, the composer marker, and the plugin detail page's own config form — and keeps its copy in the locale dictionaries under the `dbGitPanel` namespace. The editor (CodeMirror) and diagram previews (Mermaid) are package-local chunks the bundle compiler emits beside `lib/client.js` and the browser fetches through `require.async` on first use.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Subprocess](../../subprocess/subprocess/README.md) — the service every Git command runs through.
- [Typert protocol](../../typert/protocol/README.md) — the Remote seam the panel's host half binds.
- [Client slots](../ui-slots/README.md) — where the panel's three registrations land.

-----

<a id="model-experience"></a>
## Model Experience

### Commit-message suggestion

#### What the model sees

The panel's suggestion control is the only model request this package makes, and it runs on the operator's gesture rather than in the agent loop: one request whose system prompt is the task and language wrapper plus the operator's own writing rules (`suggestPrompt`), and whose single user message carries the diff frame. `suggestProvider`, `suggestModel`, and `suggestReasoningEffort` pick the route; the Session's default route is used when they are unset.

#### Token effect

The diff input is bounded by `suggestMaxBytes` and the output by `suggestMaxOutputTokens`, so one suggestion costs the wrapper plus at most that input, once per press.

#### KV Cache effect

No effect on a Session's cached prefix: the request is not part of a Session round, and the panel never adds a prompt section or tool schema to one.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Git runs as subprocess commands, one plan at a time** — the panel is not a Git library binding: each gesture plans commands and runs them, so a repository whose state changes between the read and the write is reported rather than merged.
- **The panel's repositories come from the Session** — its working directory's own repository, the repositories `detectCheckouts` scans below it, the roots the Session's project declares, and the folders a `.code-workspace` file names. Nothing else is offered, and a declared root that is not a work-tree top or no longer exists yields no row.
- **A project is resolved by directory, not by Session ownership** — the Session's working directory must sit at or below one of the project's declared roots; a directory outside every root keeps the single-repository behaviour, and a Session that was moved into a directory no project spans does not follow the project it started in.
- **A checkout no declaration covers stays unchoosable** — a `git worktree` checkout that lies outside every road a Session can take (a directory on another drive that no project root contains, and no relative path reaches) is listed with its reason rather than offered; only a tree the project or the `.code-workspace` file declares is reachable by absolute path.
- **The suggestion is outside the agent loop** — its request and answer are not part of a Session's transcript; the panel shows the draft it received.
- **Editor and diagram chunks load on demand** — the CodeMirror editor and the Mermaid previews are separate chunks, so a first use costs a fetch before it renders.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

The package is a port of the standalone `@xbzbing/dsh-git-panel` plugin, which this repository now owns as its single source ([migration note](../../../docs/upgrade-guide/v0.2.2-rc.4/web-profile-git-panel/guide.md)). The port kept the upstream module boundaries, renamed the entry to this repository's plugin protocol (named `name`/`inject`/`Config`/`apply`, no default export), moved the wire types to `src/types.ts` so typert can publish them from a non-root subpath, and replaced the upstream esbuild build with this repository's client bundle preset.

</details>
