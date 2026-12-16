# Architecture decision records (ADR)

English | [中文](README.zh.md)

This directory records the architecture decisions `dsh-git-panel` has already made.

These decisions were previously scattered across `AGENTS.md`, `README.md`, code comments, test assertions, and commit messages: the rules remain, but **the reasons get lost**. The argument in a commit message (for example why the host is never minified, or why e2e must not chain commands with `&&`) is visible only by digging through history, while an ADR pins it inside the repository. This migration reflects the code and documentation as they stood on 2026-10-18; it records no new decisions.

## Conventions

- One ADR records one decision; the file name is `NNNN-kebab-title.md`, and numbers increase monotonically and are **never reused**.
- Status values: `Accepted` (in force), `Superseded by ADR-XXXX` (replaced, with the body kept), `Deprecated` (no longer applicable).
- When a decision is overturned, **do not rewrite history**: write a new ADR, mark the old one Superseded, and link the two, so the whole decision chain stays visible.
- The structure is fixed at Context (the constraints and alternatives at the time) → Decision (what we do) → Consequences (the costs and the follow-up), one to two pages.
- **Division of labor with `AGENTS.md`**: `AGENTS.md` is the operating manual (how to write code, where to change it, which gates to run), while an ADR explains **why** those rules exist and what was given up at the time. Change both places together when a rule changes, never only one.

## Index

| Number | Decision | Area |
| --- | --- | --- |
| [ADR-0001](0001-two-halves-and-rpc-boundary.md) | Two-half architecture and the typert RPC boundary | Architecture |
| [ADR-0002](0002-wire-types-single-source.md) | Wire types have a single source, with backward compatibility | Contract |
| [ADR-0003](0003-committed-artifacts-and-install-identity.md) | Zero build at install time, no install-time scripts, and install identity | Distribution |
| [ADR-0004](0004-build-shape.md) | Build shape: a per-module unminified host, one client bundle, and lazily loaded chunks | Build |
| [ADR-0005](0005-git-execution-contract.md) | Git execution contract: argv, no shell, the repository root as cwd, and bounded output | Security |
| [ADR-0006](0006-trust-boundary-validation.md) | Single-place validation at the trust boundary and `--end-of-options` | Security |
| [ADR-0007](0007-write-operations-stay-in-bounds.md) | Write operations stay in bounds: push / pull / publish / checkout | Security |
| [ADR-0008](0008-untracked-discard-boundary.md) | The boundary for discarding untracked entries | Security |
| [ADR-0009](0009-snapshot-single-source.md) | One snapshot source, with business state and refresh kept apart | Data flow |
| [ADR-0010](0010-visibility-gating-and-on-demand-queries.md) | Visibility gating and on-demand queries | Data flow |
| [ADR-0011](0011-merge-commits-first-parent.md) | Merge commits take all three readings from one first-parent source | Correctness |
| [ADR-0012](0012-large-repository-limits.md) | Rate limiting and bounded expansion in large repositories | Performance |
| [ADR-0013](0013-incomplete-data-is-never-silent.md) | Incomplete data is never silent | Correctness |
| [ADR-0014](0014-suggest-language-and-budget.md) | Language, budget, custom rules, and prompt preview for AI commit-message generation | AI |
| [ADR-0015](0015-rendering-security-boundary.md) | Rendering security boundary: HTML / Markdown images / Mermaid | Security |
| [ADR-0016](0016-client-rendering-performance.md) | Client rendering performance conventions | Performance |
| [ADR-0017](0017-test-and-gate-strategy.md) | Test and gate strategy | Engineering |
| [ADR-0018](0018-distribution-channels.md) | Distribution channels and where artifacts come from (stable npm plus Release assets; prereleases go through GitHub only) | Distribution |
| [ADR-0019](0019-release-process.md) | Release process and release notes | Distribution |
| [ADR-0020](0020-html-preview-asset-packing.md) | HTML preview: an interactive preview in a separate process from a `blob:` URL, with relative assets inlined as data: (static preview optional) | Security |
| [ADR-0021](0021-release-notes-record-stable-only.md) | The release-notes archive takes stable versions only (rc pages are still written, just not archived) | Distribution |
| [ADR-0022](0022-panel-placement-and-sidebar.md) | Placement configuration for the Git panel's entry points and its hookup as a right sidebar | UI |
| [ADR-0023](0023-sidebar-three-mode-layout.md) | Three-mode sidebar layout (wide / stacked / compact) | UI |
| [ADR-0024](0024-workspace-file-edit-boundary.md) | The boundary for editing workspace files: allowlist, 2 MiB, compare-then-write, and atomic replacement | Security |
| [ADR-0025](0025-editor-codemirror-lazy-chunk.md) | The editor loads as a CodeMirror 6 lazy chunk | Build |
| [ADR-0026](0026-history-path-search-contract.md) | History file / path search: a controlled pathspec and response capability gating | Contract |
| [ADR-0027](0027-changes-list-two-views.md) | The changes list has a flat and a tree view | UI |
| [ADR-0028](0028-context-menu-ownership.md) | Context menu: its own target family, borrowed platform actions, and panel-instance ownership | UI |
| [ADR-0029](0029-unique-service-key-and-idempotent-mount.md) | The service key and the RPC / locale namespace are made unique, and a repeat mount stays dormant | Architecture |
| [ADR-0030](0030-external-roots-from-code-workspace.md) | Repository roots outside the workspace are authenticated by a `.code-workspace` file | Security |
| [ADR-0031](0031-host-wire-contract-src-reflection.md) | Host endpoints are published through typert SRC reflection, and the parameter name is the wire key name | Contract |
| [ADR-0032](0032-client-inject-lists-package-rows-only.md) | `dsh.client.inject` declares client package edges only; platform seeds are not in this table | Contract |
| [ADR-0033](0033-commit-row-column-widths.md) | Commit-history column widths are measured per locale and list width | UI |
| [ADR-0034](0034-java-package-folding.md) | The file browser folds package paths and projects source roots by Java/Kotlin convention | UI |
| [ADR-0035](0035-code-workspace-discoverability.md) | Discoverability of the workspace file and the option to use worktrees outside the cwd | Security |
| [ADR-0036](0036-diverged-merge-sync.md) | Merge-style sync for a diverged state (fetch + merge the upstream + an ordinary push) | Security |
| [ADR-0037](0037-git-flow-operations.md) | Git Flow runs by branch-name convention, and its write operations reuse the run endpoint | Security |
| [ADR-0038](0038-repo-pick-tab-persistence.md) | The repository choice persists per tab and is deleted only on a definite refusal | Data flow |
| [ADR-0039](0039-diff-review-quotes.md) | An inline diff comment is written into the composer as a quote, formatted like the platform's Local Changes tab | UI |
| [ADR-0040](0040-commit-and-push-composition.md) | Commit and push = commit + an ordinary push, folding in no remote write that needs confirmation | Security |
| [ADR-0041](0041-follow-session-worktree.md) | Follow the session's live working directory, switching only between checkouts of the same repository | Data flow |
| [ADR-0042](0042-unified-change-blocks.md) | A unified diff runs deletions before insertions in a contiguous change block, with the shading covering the whole block | UI |
| [ADR-0043](0043-word-emphasis-heuristic.md) | Word-level emphasis uses a conservative 60% heuristic | UI |
| [ADR-0044](0044-marker-appearances.md) | Four composer marker appearances distinguished only by CSS class, with legacy config migrated through a schema that declares no default | UI |
| [ADR-0045](0045-files-git-status-decoration.md) | The files browser's Git status decoration reads the shared snapshot only and adds no status query | UI |
| [ADR-0046](0046-file-source-line-changes.md) | A read-only marker beside a file's source lines for the net change against HEAD | Data flow |
| [ADR-0047](0047-explicit-single-tag-push.md) | Push a single tag explicitly from the tag row, independent of branch state | Security |
| [ADR-0048](0048-project-configured-repository-roots.md) | The repository roots a Session's project declares are a fourth certified source | Security |

## Validity

An ADR records **the decision and how long it holds**, not a snapshot of the current implementation. As the implementation evolves as planned, an old ADR is neither deleted nor rewritten; instead it is marked with its new status and links its successor:

- **ADR-0003**'s stable invariants (zero build at install time, no install-time scripts, install identity consistent in three places, an artifact freshness gate) remain in force; its "`lib/` committed" clause has been retired and is superseded by **ADR-0018** (`lib/` has left main).
- **ADR-0018** is in force: `lib/` is no longer committed to main, and a GitHub install goes through the Release asset tgz.
- **ADR-0001**'s two-half boundary and endpoint semantics remain in force; its namespace name and endpoint count were updated by **ADR-0029** and by the implementation (`dbGitPanel`; six endpoints, after the standalone version check left with the package's own version row).
- **ADR-0022**'s "platform package dependency" decision remains in force; its gloss of `dsh.client.inject` as the platform seed packages was clarified by **ADR-0032** (seeds are not declared in that table).
- **ADR-0007**'s clause that neither push nor pull is offered while diverged is superseded by **ADR-0036** (2026-11-19): a merge-style sync is offered while diverged. Its other bounds (never forcing, `pull-ff` fast-forwarding only, fixed literals for remote references) remain in force.

## Adding an ADR

Copy the skeleton below into `NNNN-title.md` (number it one above the largest in the index), then add a row to the table above:

```markdown
# ADR-000N：一句话说清的决定

- 状态：Accepted（YYYY-MM-DD）
- 相关：issue / PR / 代码位置

## Context

当时面对什么约束、有哪些备选、为什么它们不够好。写事实，不写立场。

## Decision

我们做什么。用完整句子、主动语态；能被后来的人照着判断「这个改动违不违反它」。

## Consequences

正面、负面、中性后果都要写：代价是什么、后续必须跟着做什么、什么情况下该回来重新评估。
```
