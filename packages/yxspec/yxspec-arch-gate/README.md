---
description: "Host-level interception for a project's architecture standard: deny a source write that would make a lower layer depend on a higher one."
kind: "package-reference"
---

# @deepseek-ai/dsh-yxspec-arch-gate

English | [中文](README.zh.md)

## Summary

Use `dsh-yxspec-arch-gate` to make a project's architecture standard real: a write that would make a lower layer depend on a higher one is denied, with the written file, both layers, and the reference named, and the operator can allow that one dependency through `ctx.approval`. The standards this package ships were distilled from the codebases they govern, and each is recognized by the tree rather than by a path on a machine, so it holds for every checkout of that project. The check runs as a `tools/pre-execute` hook and reads the file each call writes.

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

Register the hook; a write then passes through the standard that governs the project it lands in.

### When to choose it

Choose it for any project whose architecture is stated as layers and whose dependency direction matters more than a reviewer's diligence. It is the consumer that turns a layer table into interception, so leaving it out leaves the standard's prose as the only rule. The two standards below ship with the package and need no configuration; a deployment of another architecture declares its own, and a tree holding no standard's markers is gated by nothing.

### Minimal configuration

Nothing to configure: the shipped standards govern the projects they were read out of. A deployment of another architecture replaces them with its own.

```yaml
- name: '@deepseek-ai/dsh-yxspec-arch-gate'
  config:
    profiles:
      - id: my-platform
        detect:
          markers: ['platform/core', 'platform/libs']
        layers:
          - { name: core, rank: 1, paths: ['platform/core'] }
          - { name: libs, rank: 2, paths: ['platform/libs'] }
```

| Field | Default | Meaning |
|---|---|---|
| `writeTools` | `write`, `edit`, `multi_edit`, `apply_patch`, `str_replace` | Tools whose calls may write a file, and therefore may write a dependency |
| `profiles` | the two standards below | The architecture standards in force; a declared list replaces them |
| `indexEntryBudget` | `20000` | The most directory entries one layer walk may visit while resolving a header |
| `agentSkill` | `false` | Whether to register the architecture skill an Agent reads, which carries each standard's module layout, capability channels, and landing rules |

A standard declares the markers that identify the project it governs and the layers inside it. Every marker is a workspace-relative path the project holds — the style of the tree, not a path on a machine — and the nearest ancestor of the Session's own directory that holds all of them is the project: a Session working deep inside its project is still governed, and the same standard holds for a clone on another machine, a second checkout, and the copy a platform tree vendors. Nothing about a standard is absolute, so nothing about it has to exist anywhere but the project.

A layer carries a name, a rank, and the workspace-relative directories it owns. A smaller rank is an upper layer: the entry point and the business modules carry the smallest rank, and the libraries they build on carry larger ones. Nested directories are declared as their own layers, as the coprocessor tree's SDK layer is, because the deepest declared directory a path falls under is the layer that owns it. A declared directory a particular checkout does not hold is judged like any other; it simply never matches a file. A deployment with a custom writer adds its name to `writeTools`, and one whose upper layers are large raises `indexEntryBudget` rather than accepting the denial a bounded walk produces.

A layer may also state more than its position, when its project does. `onlyFrom` names the layers allowed to depend on it, which is how a standard refuses a reference the direction would otherwise allow — an SDK directory only its adaptation layer may include, with every layer the list leaves out refused, so a layer added later stays refused until the standard says otherwise. A layer always reaches itself, because the standards that state these lists say in the same breath that modules of one layer may call each other. `freeze` names the tier a layer's directories are held at: `closed` is a tier the project replaces as a whole rather than edits, and `review` is one whose changes go through the project's own review. Either way a direct write stops on the operator, who is the only party the gate can reach that can say the change belongs to the project's process.

### Shipped standards

| Profile | Project | Layers | Read out of |
|---|---|---|---|
| `yx-os-app` | the车机 application matrix | app → workcenter → common → sdk → framework-libs | the project's framework design §2.2, with the app layer taken from the modules that actually declare `yaxon.android.application` |
| `yx-os-mcu` | the project's MCU architecture — one architecture, every tree that carries it | source/app → source/dal → source/hal → source/hal/aclib | the architecture's own registration, `docs/structure.md` §1, with the direction rule from the coding-rules coprocessor reference §2 |
| `yx-os-app-src` | the project's firmware architecture, the C engineering tree its coding rules are written for | app → features → common → al/api → al/c → osdrv | the project's coding-rules §1; stated from the document alone, with no checkout of it on the machine it was written on |

Each table was checked against the tree it governs, except the firmware one, because the document and the tree can disagree: the application matrix's document tabulates 13 business modules while the code declares 15, and the copy of that project inside a platform tree holds no `YX_SDK` directory at all — which is why the SDK layer is declared there and simply never matches.

Two of the standards state more than the direction, because their projects do. The MCU architecture holds its board and interface layers at a reviewed tier, its SDK at a closed one, and lets the chip SDK be reached only from the interface layer and the board above it; the firmware architecture is the same shape — `osdrv` is read-only and only `al/c` reaches it, and `features` reaches neither `al/c` nor the SDK — so both rules come from the project's own documents rather than from this package.

The MCU standard is stated once and holds for every tree of that architecture: its layers are the architecture's own paths, so the coprocessor application tree and its boot tree are each recognized at their own root, wherever those trees sit and under whatever parent directories they were checked out. A change to the architecture is a change to this one table.

The teams that review these standards read them as documents rather than as configuration: `pnpm run gen-arch-standards-doc --out <dir>` renders each standard — its layer table, its rules, and what its project's documents say about modules and capabilities all come from this package, so an architecture changed here reaches the documents on the next run — into a directory outside the repository, of which the repository keeps no copy.

An agent works to the standard rather than only being refused by it when `skill` is on: the plugin then registers a bundled skill carrying the same text, which a deployment opts into because a bundled skill adds its name to every Session's catalog and spends context whether or not the Session is in one of those projects. With it off — the default — the standards are enforced and nothing is added to anyone's context.

### What the check does

The standard is chosen first: the hook walks up from the Session's directory to the nearest ancestor holding a standard's markers, and a tree that holds none is not judged at all. The written file's layer is then the deepest declared directory under that project root, and the references the call writes are read by file kind. A Gradle build script names projects by path — `project(":A:B")` and the type-safe accessor `projects.a.b` — and a reference resolves against the profiles by its leading segments, folded for case and separators so `projects.yxsdk.yxCoreSDK.core` names the `YX_SDK` directory. A C or C++ source names headers by `#include`, and a header resolves by its file name over the directories of the layers above the written file. A file of any other kind carries no dependency this check can read.

A write is also asked what tier it lands in, before its references are read, because a tier stop is about the file rather than about what it depends on: a layer held `closed` or `review` stops the write whatever it would contain.

Only the layers a reference must not reach are resolved against, because only they can carry a finding: a dependency the standard allows is never looked up, so a write into the uppermost layer of a standard that names no callers costs no filesystem work at all. That set is the layers ranked above the written file's own, plus the layers that state their callers and leave its layer out — the exclusive rule reaches downward as readily as it reaches up, which is what makes an SDK directory's own callers enforceable. A reference that resolves into one of those layers is denied. Every finding is reported in one denial, because an agent that reads one at a time pays a request per round.

The denial ends in `ctx.approval`, and a deployment that composes no approval service denies the call and keeps the rest of the check, as one where nobody answers does: an unattended flow must not sign off its own architecture. A grant covers the edges the operator saw, keyed by the written file and the reference, so the agent completes that work without being asked again for the same edge while a later distinct edge asks again.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The plugin declares `inject = ['tools', 'workingDirectory']` and registers one `tools/pre-execute` listener in `apply`.

Each call resolves its own standard, because a Session's project is what decides which one applies: `locate` walks up from the Session's recorded directory and stops at the nearest ancestor holding a standard's markers, statting as it goes and reading nothing else. The outcome is not cached, so a project that appears mid-Session is governed from the moment it exists. A call with no agent reports no directory, and a tree no standard recognizes reports no standard, so both are left alone rather than guessed at against the host process's own directory.

The array and number defaults are materialized in the schemastery `Config` rather than left to a read-site fallback, because schemastery resolves a bare `z.array(z.string())` to `[]` and a fallback would be unreachable. Every `??` in `apply` still carries its own default for the host that calls `apply` directly with no schema pass behind it, which is the same posture the sibling stage gate takes; the shipped standards are that default for `profiles`.

`headerOwner` walks the upper layers breadth-first from each declared directory and stops at the first header it finds, so the common include of a header the uppermost layer owns is answered without reading the rest of that layer. Its budget bounds the walk; a walk that runs out reports the dependency as unresolved, and an unresolved dependency is denied, because a header the walk never reached is not proof that the edge is legal. A declared directory that is not on disk holds no header, which the walk answers rather than fails on. Crossing the budget is the one cost a large upper layer imposes, and `indexEntryBudget` is where a deployment answers for it.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | The pre-execute hook, the standard and layer resolution, the per-kind reference readers, the bounded header walk, and the operator stop |
| [`src/standards.ts`](src/standards.ts) | The two standards this package enforces, each with the markers that identify its project and the document and tree it was read out of |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [YXSpec subsystem](../../../docs/subsystems/yxspec.md) — the vocabulary this gate's siblings share.
- [Stage gate](../yxspec-gate/README.md) — the sibling hook that enforces the process's own rules on the same seam.
- [Tools subsystem](../../../docs/subsystems/tools.md) — the guarded execution pipeline the hook runs inside.

-----

<a id="model-experience"></a>
## Model Experience

### Tool-call denial

#### What the model sees

A denied call becomes the failed call's content, carrying this package's reason verbatim. The reason names the profile, the one rule, and every edge the call would write, each as the written file and its layer, the layer the reference reaches, and the reference itself.

##### Reverse-dependency denial

```markdown
gate: 架构分层拦截（yx-os-app）：依赖只能向下（rank 越大越靠下，上层不得被下层依赖），且只允许规范写明的调用方引用下层。 YX_CommonLib/build.gradle.kts（层 common#3） → app#1 层的 :YX_LauncherApp（YX_LauncherApp）。请按规范改归属或依赖；确需保留时请让操作者就这几条放行。
```

##### Tier stop

```markdown
gate: 架构分层拦截（yx-os-mcu）：依赖只能向下（rank 越大越靠下，上层不得被下层依赖），且只允许规范写明的调用方引用下层。 source/hal/driver/gpio.c（层 hal 是受控冻结层，改动须评审与登记）。请按规范改归属或依赖；确需保留时请让操作者就这几条放行。
```

##### An exclusive reference in the same denial

```markdown
gate: 架构分层拦截（yx-os-app-src）：依赖只能向下（rank 越大越靠下，上层不得被下层依赖），且只允许规范写明的调用方引用下层。 features/mod/task.c（层 features#2） → al/c#5 层的 adapter.h（al/c/include/adapter.h）；该层只允许 app、common、al/api 引用。请按规范改归属或依赖；确需保留时请让操作者就这几条放行。
```

##### Unresolved dependency in the same denial

```markdown
gate: 架构分层拦截（yx-os-mcu）：依赖只能向下（rank 越大越靠下，上层不得被下层依赖），且只允许规范写明的调用方引用下层。 source/dal/gpio.c（层 dal#2） → app#1 层的 app_main.h（source/app/include/app_main.h）；该依赖未能判定，按不通过处理。请按规范改归属或依赖；确需保留时请让操作者就这几条放行。
```

#### Token effect

No cost while every call is allowed, and none at all for a write into the layer no other layer sits above. A denial replaces the tool body's result with one reason line, so it costs less than the call it prevented — but the model then changes the reference or asks the operator, and each round pays a full request.

#### KV Cache effect

Append-only; a denial is an ordinary tool result in the Session log and does not rewrite the reusable prefix.

### Operator stop

#### What the model sees

A call whose edges the operator allows once runs as if the rule passed, and the same edges are not asked about again for that agent. A refusal becomes the failed call's content, carrying the same reason plus the outcome.

#### Token effect

One approval question and one answer per call, in place of a denied call and its retry. A granted call costs what the tool body costs.

#### KV Cache effect

Append-only, like any other denial or result.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Only the direction is judged** — an edge onto the same layer and an edge that skips a layer are both allowed, because the standard this implements states one rule, that a dependency runs downward. A project whose standard also fixes same-layer edges needs that rule added here, not read into this one.
- **The shipped standards answer for the projects they were read out of** — a project of another architecture is governed by nothing unless it declares its own standard, and a tree holding none of the markers is judged by nothing at all. The markers are what keeps one project's table from reaching another: they are narrow on purpose.
- **Target and text extraction is key-name based** — the written path is read from `file_path`, `path`, `filePath`, and `target`, at the top of the call and inside each entry of `edits` and `changes`; the new text is read from `content`, `new_string`, `new_str`, and `newText`. A writer holding either under another name is not checked, and a patch-form writer whose payload is a diff is read only for the chunks its own keys carry.
- **A Gradle reference resolves by its leading segments** — the first segments of the reference are matched against the declared directories, folded for case and separators. A profile whose layers share a leading segment, as two layers under one `vendor` tree do, cannot use that reader and needs the layers declared so their segments differ.
- **A header resolves by name alone** — an include carries a file name, not the include path a build resolves it through, so the check looks for a directory under the upper layers that holds that name. A name that several layers hold is answered by whichever the walk reaches first, which is why the walk starts at the uppermost layer.
- **A bounded walk denies** — reaching `indexEntryBudget` reports the dependency as unresolved and denies the call rather than allowing it, because an unfinished lookup is not proof that the edge is legal. An operator can allow the edge once, and the budget is the field that removes the question.
- **A grant is one agent's, per edge** — the approval covers the written file and the reference the operator saw. Another agent asks again, and so does a later distinct reference, so a long session does not collect grants for edges the operator never read.
- **A declared directory a checkout does not hold is not an error** — a layer names the directories its project has, and a checkout without one of them is judged like any other: the layer simply never matches a file there. The standard is therefore not narrowed to the checkouts that happen to hold every directory, at the cost of a write into a directory the project means to have but this clone lacks.
- **A standard that matches nothing says nothing** — a tree holding no markers, or a standard whose layers are empty, leaves every write unjudged rather than refusing the load, so a deployment keeps running when its architecture is not the one this package ships.
- **The firmware standard is stated from its document alone** — no checkout of that tree was on the machine the table was written on, so its layers and its two caller lists are read out of the project's coding rules and have not been checked against a tree the way the other two have. A tree holding its markers is governed by it regardless, so a wrong path there would enforce nothing where it was meant to.
- **A tier stop is the standard's own reading of the tier** — `closed` and `review` both stop on the operator, because the gate's only human channel is the approval seam; the difference is what the reason says the change needs, not whether the write is granted. A project whose full-frozen tier must be impossible to override needs that stricter handling added here rather than assumed from the tier's name.
- **An exclusive layer costs a walk wherever it is** — because the rule reaches downward, a reference from any layer the list leaves out has to be looked up, so a standard that states its callers pays a directory read for each include even from the uppermost layer. A standard that states only ranks pays nothing.
- **AOSP build files are not read** — `Android.bp` names its dependencies as module names in `static_libs` and `shared_libs`, which resolves against a module index this check does not build yet. An AOSP profile governs the Gradle projects inside the tree, and its platform sources are gated by nothing here.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
