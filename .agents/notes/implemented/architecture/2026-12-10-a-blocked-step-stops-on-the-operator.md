# Agent Note: A blocked step stops on the operator, and a project reads its own caliber

Status: implemented

English | [中文](2026-12-10-a-blocked-step-stops-on-the-operator.zh.md)

## Problem

The stage gate answered a step whose declared inputs were missing by denying every model tool call, including the step driver's own. The flow could not advance, could not leave the step for another, and nothing could create the input — so an operator built placeholder files by hand outside the harness to get moving again, and the discipline the gate exists to keep was satisfied by a `touch`. A deployment whose probability of hitting this is one hundred percent is a deployment whose projects are not laid out the way the shipped model is: SWE.4 and SWE.5 declare `project/source/app_src/app/app_main.c`, `project/tests/CMakeLists.txt`, and the C coverage products, and a project that will never hold them can neither satisfy the gate nor be let through it.

## Decision

A missing input is answered three ways, and the flow always remains movable. The driver's own calls — `yxspec_status` and `yxspec_next`, named once in `YXSPEC_FLOW_TOOLS` and read from that table both by the driver that registers them and by the gate that exempts them — run whatever the step's inputs look like, because a gate that denies the way out of a blocked step is a dead end rather than a discipline. A call that can complete one of the missing inputs stops on `ctx.approval`: a write onto a missing path or inside a missing directory, and a command — `commandTools`, defaulting to `bash` and the reserved `run_code` program transport — because the case that forced operators to create directories by hand was `mkdir`, whose arguments name no path at all, and a Session whose calls are programs has no path-naming call whatsoever. The operator sees the stage, the step, and the paths, and a grant covers that step's work — its commands included, since nothing attributes a command to one input — so the agent completes the inputs under one decision per step instead of the operator completing them by hand. Every other call is denied, with the missing paths and the routes named in the reason. A deployment that composes no approval service, and one where nobody answers at all, denies the completion and keeps the rest of the gate, so nothing about the plugin's composition changed.

What counts as landed moved to the ledger's answer rather than the filesystem's. A file that holds no bytes reads as missing, so the placeholder that the deadlock used to force cannot satisfy the gate that asked for a document; a directory still counts as soon as it exists, because a cell declares a directory to work inside it over the steps that follow.

The second half is why the first was needed at all. An artifact carries the toolchain `caliber` it belongs to, thirteen of the shipped model's paths are tagged `c`, and a project declares its own caliber in `yxspec.json`. The model the project reads drops the artifacts of every other caliber — from the inputs a step gates on and from the products it owes — so a project whose verification is another toolchain is never asked for a C tree. Nothing downstream learns what a caliber is: the gate, the ledger, the step driver, and the Remote view read the resolved model, exactly as they read an adoption's rebinding without knowing what an adoption is. A project that declares no caliber keeps every artifact, which is also what a model naming no calibers does.

Two rules keep the halves honest with each other. An adopted item survives whatever its caliber, because a document the project already holds is the answer the caliber question was asking for — that is how a project of another caliber still owes an information item the C template realizes. And a declared caliber that is not text fails loud rather than reading as "none declared", which would enforce exactly the paths the project meant to exclude.

## Alternatives considered

**Ask the operator for every call, and grant one call at a time.** The tool pipeline's own `ask` decision would have done this without touching the approval service, and it is the narrowest possible grant. It was rejected for a step that needs a directory and several files: the operator would answer the same question repeatedly, and each answer would be about a file rather than about the step they are looking at.

**Let only a path-naming write complete an input, so a command stays denied.** This is what the first cut shipped, and it is the stricter reading of "no fabricated inputs": the gate can see that a write lands on the missing path and cannot see what a command does. It was rejected in use rather than in argument. The shipped steps complete inputs by running things — `mkdir` for a tree, a generator, a build — so the rule left the operator creating directories by the same hand this change exists to replace, and the agent had no call it could propose as the completion. The operator's decision is what keeps the rule honest; which tool carries it is not what makes it honest.

**Let a missing input be repaired without asking.** Simpler, and it automates the placeholder away entirely — but it hands the agent the power to fabricate any declared input, which is the failure the gate exists to prevent. The operator's decision is the point.

**Give each stage model a caliber per artifact and per step.** Tagging steps would let a non-C project omit the C verification steps outright rather than run their cells with fewer inputs. It was rejected as a larger model change than the problem needs: the shipped verification steps are mostly caliber-neutral in their inputs, and the deployment can already supply its own `stages` for a project that wants different work.

**Pin the flow's control plane by tool-name prefix.** Matching `yxspec_*` would have exempted the driver without a shared table. It was rejected because the table is the fact, not the prefix: a deployment that renames its driver should rename it in one place, and a plugin named `yxspec_*` that does real work would have been exempted by accident.

## Consequences

The gate is no longer a wall an unattended flow can be stuck behind, and the ASPICE rule it enforces is now the operator's decision rather than the filesystem's cooperation. What a caliber cannot do is stated where the model is documented: it relaxes paths, never the cells, so a project whose verification is another toolchain still runs the shipped step cells unless it supplies its own model.

`landed` reports an empty file as missing for every caller, not only for the gate, so a step whose declared product was written empty no longer counts as complete either — the rule is the ledger's, stated once, and the driver's advance gate inherits it.

The repair grant is per agent and per step, held in memory by the gate alone. A Host restart forgets it, which costs one more decision rather than a wrong one: the step asks again because nothing on disk records that it was asked.

## Testing

The gate's specs drive the real tool pipeline with a scripted approval answerer, and cover the exemption, the write stop, the command stop, the one-grant-per-step scope, the re-ask on another step, the fail-closed answer, the deployment without an approval service, and the frozen check answering before the operator is asked. The ledger's specs cover the empty file, the empty directory, and a pattern only an empty file fits; the domain's cover the caliber's four readings, including the adopted item and the non-text declaration.
