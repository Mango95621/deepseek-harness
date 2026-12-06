---
kind: upgrade-guide
description: "Every project-scoped yxspec Remote method now takes the project as its first argument, and the process service reads that project on the tree the project keeps its process in."
---

# The yxspec Remote namespace reads the project a call names

English | [中文](guide.zh.md)

## Change

The `yxspec` Remote namespace served one project — whichever root the deployment's `yxspec` row was configured with, and `process.cwd()` when it configured none. A deployment serving several projects therefore answered every client about one of them, and a client reading the process of the project it had open was shown another tree's stages. Two changes make the call carry its subject:

- **The project is the first argument.** `status`, `informationItems`, `declaredArtifacts`, `declaredArtifactsOf`, `adopt`, `collect`, `unadopt`, `metadataRequest`, and `conformMetadata` take the Workspace id of the project they are about. `undefined` keeps the previous behaviour — the deployment's own root — which is what a single-project deployment and the onboarding wizard's pre-project calls pass. `documents` already took one.
- **The process lives in the project's tree.** A project states where its process is by carrying `yxspec.json`: at the root it was registered with, or in the documentation tree beside it (`YX_Docs`). The service used to look only at the registered root, so a project whose deliveries live under `YX_Docs` had every declared artifact reported missing however much the Session produced. Both trees are now consulted, in that order, for the model, the identity, and every declared path — and the artifact ledger, the tool guard, and the wizard's enumeration agree with them.

The additions are not part of the change: `localStorage` keys, Session events, tools, and prompts are untouched.

## Migration

1. A client calling the `yxspec` namespace passes the project with each project-scoped call. A deployment mounting [`dsh-client-ui-yxspec`](../../../packages/client/ui-yxspec/README.md) already does; a hand-written caller passes the Workspace id it addressed the project by, or `undefined` for the deployment's configured root.
2. A deployment that served several projects through one configured `workspaceRoot` no longer needs it for that purpose: point the row at the repository containing the projects' trees, or leave the root unset, and let each call name its project.
3. A project whose process tree is not the root it was registered with needs its `yxspec.json` where the process is — as delivered today — and nothing else: the tree is discovered from that file, not configured.
4. Confirm the migration by opening a project that keeps its tree under `YX_Docs`, running one step, and reading the stage's card: the artifact the Session produced is no longer listed as missing.
