---
kind: upgrade-guide
description: "Every project-scoped yxspec surface now reads the project a call names — the Remote namespace by its first argument, the project-scoped plugins from the calling Session's working directory."
---

# The yxspec surfaces read the project a call names

English | [中文](guide.zh.md)

## Change

The `yxspec` Remote namespace served one project — the root the deployment's `yxspec` row named, or `process.cwd()`. The plugins acting on a tool call had the same single subject: they enforced the deployment's process however many projects it served. Three changes make the caller's project the subject:

- **The project is the first argument.** `status`, `informationItems`, `declaredArtifacts`, `declaredArtifactsOf`, `adopt`, `collect`, `unadopt`, `metadataRequest`, and `conformMetadata` take the Workspace id of the project they are about. `undefined` keeps the previous behaviour — the deployment's own root — which is what a single-project deployment and the wizard's pre-project calls pass. `documents` already took one.
- **The process lives in the project's tree.** A project states where its process is by carrying `yxspec.json`: at the root it was registered with, or in the documentation tree beside it (`YX_Docs`). The service used to look only at the registered root, so a project whose deliveries live under `YX_Docs` had every declared artifact reported missing however much the Session produced. Both trees are now consulted, in that order, for the model, the identity, and every declared path.
- **Every hook resolves the calling agent's project** through the `yxspecProjects` service [`dsh-yxspec-artifact`](../../../../packages/yxspec/yxspec-artifact/README.md) now provides: the gate, the freeze guard, the step driver, and the dispatcher read the directory the Session works in, mount that project's own domain and ledger there, and enforce it. A call with no agent — a deployment-wide read — keeps the deployment's root, and the mounted pair keeps the deployment's stage model, which is the process it enforces.

`YxspecDispatcher.render` takes the caller's working directory first, and `yxspec-gate`, `yxspec-freeze`, and `yxspec-step` declare `workingDirectory` in their inject list. `localStorage` keys, Session events, tools, and prompts are untouched.

## Migration

1. A client calling the `yxspec` namespace passes the project with each project-scoped call. A deployment mounting [`dsh-client-ui-yxspec`](../../../../packages/client/ui-yxspec/README.md) already does; a hand-written caller passes the Workspace id it addressed the project by, or `undefined` for the deployment's root.
2. A deployment that served several projects through one `workspaceRoot` no longer needs it for that: point the row at the repository holding the projects' trees, or leave the root unset and let each call name its project.
3. A caller of `render(workingDirectory, role, workerId, parameters)` passes the directory it works in, or `undefined` for the deployment's root. Mounting `dsh-working-directory` is what lets the guards resolve a Session's project.
4. A project whose process tree is not the root it was registered with needs its `yxspec.json` where the process is, and nothing else.
5. Confirm the migration by opening a project that keeps its tree under `YX_Docs`, running one step, and reading the stage's card: the artifact the Session produced is no longer listed as missing.
