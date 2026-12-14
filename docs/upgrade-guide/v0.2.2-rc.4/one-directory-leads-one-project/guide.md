---
kind: upgrade-guide
description: "A directory may now be the primary root of one project: `create` and the first `addRoot` of a rootless project refuse a directory another project already spans."
---

# One directory leads one project

English | [中文](guide.zh.md)

## Change

A project's first directory is what it is: the working directory its sessions run in, and — once a process has been onboarded over it — the flow that tree carries. The registry accepted two projects over one directory anyway, so a second operator who pointed at a tree their colleague had already onboarded got a second project, a second flow, and a second set of artifacts over the same sources.

`WorkspaceRegistry.create` now refuses a call whose **primary** path another project already declares, and `addRoot` applies the same rule to the first directory appended to a project that has none — which is the shape a client creates when it asks for the project's name before its directories, and therefore the write an onboarding walk performs. Both refuse with the owning project's title:

```
cannot lead a project with '/srv/ivi': project 'ivi' already spans it
```

Only the primary claim is exclusive. A directory appended **behind** a project's own first one may repeat what another project spans, because that is a real arrangement: one delivery unit tracking a firmware tree that a firmware-only project also tracks, and the registry's own bootstrap materializing a project per session directory that a deliberate multi-root project then also spans.

Naming a directory a project *leads* with stays a reuse rather than a refusal: `create` returns that project unchanged, so a second operator pointing at a colleague's project lands on it instead of on a copy.

## Migration

1. A caller that added another project's directory to a project with no directory yet now receives the refusal above instead of a second project. Resolve the owner with `WorkspaceRegistry.resolveByPath`, which answers for any declared root, and address that project — a second project over one tree was never what the caller wanted.
2. A caller that needs its own project over a tree another project merely lists behind its own primary root may still create one: name that tree's own directory first, or append it behind one the caller owns.
3. Existing deployments are unaffected until a write would create the second primary claim. Two projects that already share a directory stay as they are; nothing rewrites them.
4. The onboarding walk reports the refusal where the directory was chosen rather than letting the operator discover it at the last step, and names the project that holds the tree so it can be opened from there.
