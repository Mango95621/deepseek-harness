# Agent Note: Deleting a project deletes the sessions it accounts for

Status: implemented

English | [中文](2026-12-02-deleting-a-project-deletes-its-sessions.zh.md)

## Problem

Deleting a project removed its registration and nothing else. Its sessions survived under the ungrouped bucket, so an operator who deleted a project to be rid of it had to archive them one at a time, and the dialog promised that outcome in as many words. Two answers were possible: keep ungrouping, or let the deletion mean what an operator expects it to mean.

## Decision

The deletion takes the sessions with it. `ctx.workspaceRegistry.delete(id)` removes every session the project accounts for, and their durable records go with them through a new `SessionPersistence.remove(id)`. Sessions are removed before the registration, so a failure between the two is retried by repeating the call — removing a record that is already gone is not a failure. Any session an activity listener reports active refuses the whole call before anything is written, which is the gate archiving already used. The project's own directory is never touched: a registration is a statement about a folder, not a claim on it.

The reason the two are one operation is what a session is. It is this host's durable record of work performed against that project — the log the transcript, the exports, and every derived view read. A project with no sessions has nothing to lose by being ungrouped; a project whose sessions exist is a project somebody worked in, and an operator deleting it is saying that work is disposable. Leaving the records behind preserved them for nobody: they were already unreachable except through the bucket that exists to hold orphans.

The seam answers per provider. The JSONL provider removes the directory the session's id owns — log, generations, and lock — and refuses while this process still holds the session open. The segment provider refuses outright and names itself: its frames are append-only by database trigger, so removal is a capability it does not have. The default on the seam refuses too, so a provider that never considered the question fails loudly instead of appearing to delete.

## Alternatives considered

**Cascade to archiving instead.** The ungrouped bucket would empty and nothing would be lost, and it is the smaller change — it reuses `archiveSession`, which already exists. It was rejected because it answers a different request: an operator deleting a project is not asking for its sessions to be hidden somewhere else, and a second action would still be needed to be rid of them.

**Keep ungrouping, and make the dialog clearer.** Honest, and free, but it leaves the cost where it was: the sessions stay, and the only way to remove one is to first find it.

**Delete sessions through a session-level command rather than the project.** That is a larger surface — a per-session destructive action with its own confirmation — and the operator's intent in this flow is about the project, not about a session they have not opened.

## Consequences

- The deletion is irreversible, and the confirmation says so, how many sessions it destroys, and that the folder survives.
- A deployment whose persistence provider refuses removal cannot delete a project that holds sessions; the refusal names the provider rather than removing part of what the call named.
- The session a client is *viewing* is not necessarily *active*: an inactive but open session's record can be removed, and the client drops it when it releases the binding. A session with work in flight is refused, which is the case the gate exists for.
- The archived note [Workspace registration deletion](../../archived/feature/2026-07-27-workspace-registration-deletion.md) is superseded for sessions: folder removal is still absent, and the registry now deletes the work records it accounted for.
