---
kind: upgrade-guide
description: "Deleting a project now deletes its sessions and their stored records, where it previously only removed the registration and left them under the ungrouped bucket."
---

# Deleting a project takes its sessions with it

English | [中文](guide.zh.md)

## Change

Deleting a project used to end its grouping and nothing else: its sessions stayed, filed under the ungrouped bucket, and an operator who deleted a project to be rid of it had to archive them one by one. A project's sessions are this host's record of work performed against it, so deleting the project now says that record is disposable:

- **The registry removes them.** `ctx.workspaceRegistry.delete(id)` removes each session the project accounts for, then the registration. Sessions are removed first, so a failure between the two is retried by repeating the call; removing a record that is already gone is not a failure.
- **An active session refuses the whole deletion.** Any session a `workspace/session-activity` listener reports active throws `WorkspaceActiveSessionError` before anything is written, naming what must stop. The error now carries the verb that was refused (`'archive'` or `'delete'`), so its message reads `cannot delete session …`.
- **The persistence seam gains `remove(id)`.** `SessionPersistence.remove` removes a session's durable record and answers `false` when none was there. The JSONL provider removes the directory the session id owns — its log, generations, and lock — and refuses while this process still holds the session open. The segment (SQLite) provider refuses outright, naming itself: its frames are append-only by database trigger, so removal is a capability it does not have. The seam's default refuses for any other provider that has not implemented it.
- **The confirmation states it.** The delete dialog says how many sessions the project holds and that its folder survives, instead of promising that the sessions are kept.
- **The project's directory is still untouched.** Deleting a project is a statement about the registration, not about the operator's files.

A deployment whose session persistence provider does not implement `remove` cannot delete a project that holds sessions; the refusal names the provider.

## Migration

1. To keep a project's sessions across deleting the project, archive them first (`归档会话` in the session menu, `workspace/archiveSession` on the wire). Archived sessions keep their workspace accounting, so they stay listed — under the ungrouped bucket when their project is gone — and deleting the project then has nothing left to remove.
2. A client that mounts its own `SessionPersistence` provider implements `remove(id)` or inherits the refusing default; a deployment on the segment provider sees the refusal and keeps the sessions.
3. Where a caller deleted a project expecting its sessions to remain, either archive them in the same operation or stop deleting the project.
4. Confirm the migration by deleting a project whose only session is archived: the session stays listed, and no record was removed. Then delete one whose session is not archived: the session and its stored record are gone.
