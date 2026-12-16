# Agent Note: The commit-message suggestion is a declared request outside the Session log

Status: implemented

English | [中文](2026-12-16-commit-suggestion-outside-the-session-log.zh.md)

## Problem

[Model-visible means logged](../../../../docs/architecture.md): every model request must be reconstructable from the Session log, and a new model-visible input requires a session event. The Git panel's commit-message suggestion is a model request no session event carries. `runSuggest` reads the work tree through the host's own git commands, frames the diff, calls `ctx.llm.stream(...)` through the panel's structural `LlmFace`, and returns the text to the browser. The package declares no `SessionEventMap` member, and its host services read a Session's live cwd, its persisted metadata, and its model selection — nothing else. Nothing in the log names the prompt, the route, the bound, or the answer.

Left unstated, that is a hole rather than a decision. A reader replaying a Session sees a commit whose message the panel produced and cannot see what the model was asked; the next change that tightens the logged-request rule has no record of what this request was allowed to skip or why.

## Decision

**The suggestion is an operator gesture, not a step of the Session's work, and it is logged nowhere.** One press is one bounded request (`suggestMaxBytes`, `suggestMaxOutputTokens`, `suggestTimeoutMs`); the operator is present and reads the draft before anything is committed; the answer is text in a message box, never a fact the Session or a tool acts on. That is the exception, stated here rather than left to be inferred from the absence of an append.

**The request stays out of the Session in both directions.** No session event, no Session message, no prompt section, no tool schema, no message projection: the panel neither reads the transcript nor writes it. This is what makes the "no effect on a Session's cached prefix" claim in the package README true — a logged or message-shaped request would have to enter the prefix, and a Session's cache would pay for a UI gesture.

**The route is resolved per request and never frozen.** `suggestProvider`/`suggestModel`/`suggestReasoningEffort` win, else the Session's durable model selection (a read, never a write), else the agent default. `GenerateOptions.sessionId` is set only for the routes whose adapter requires it: OpenCode rejects a request without its routing header, while elsewhere the field is optional attribution, so a one-shot suggestion leaves it off instead of decorating every provider's request with session metadata. That choice is about the transport, not the log.

**What a service seam would have to do.** Making this request logged is not an extra `append` in `suggest.ts`: a seam that owns auxiliary model requests must (a) hold the Session, not a `sessionId` string, because the log's writer is the Session; (b) append a log-only pre-dispatch event carrying the route, the system prompt, the messages, and the token bound — the shape `session/title-llm-request` and `web/deepseek-search-llm-request` already use; (c) have that event type admitted to the session vocabulary (`KNOWN_SESSION_EVENT_TYPES` is generated from `SessionEventMap`) and state how an older reader resumes over it, since a reader that cannot skip an unknown required event refuses the log; and (d) keep the event out of the model's own context, which is what the exception exists for. Only then can the panel's endpoint become a consumer of the seam instead of the requester.

## Alternatives considered

**Route the suggestion through the agent loop.** It would make the request logged for free, and it loses on every other axis: the prompt and the answer would enter the transcript and the cached prefix, the gesture would cost a turn, and a UI draft would be recorded as work the agent did.

**Call the provider's HTTP API directly from the panel's host half.** Rejected: it duplicates the deployment's route resolution, credentials, retry and error mapping, and model catalog that `ctx.llm` owns, and it hard-codes an adapter surface the deployment may not compose.

**Ask the model from the browser.** Rejected: the browser holds no credentials, and the two-half boundary (ADR-0001) allows the client to reach the host and nothing else.

**Append a log-only event from the panel anyway.** The framework's own shape for an auxiliary request — the title seam appends `session/title-llm-request` before it dispatches, and the search seam does the same — and it is the seam this note names as the successor. It is not a local edit: the event has to be owned by a Session-holding writer, admitted to the vocabulary, and given reader-compatibility behavior, and the panel's host face today is a subprocess and session-lookup adapter rather than a Session operation. Writing the event without that owner would put a request in a Session's durable record that no Session operation made.

## Consequences

The Session log does not contain what the suggestion asked the model, so replay, export, and compaction see a commit message with no request behind it. The panel's answer is the only evidence, and it is not durable: the draft lives in the composer.

The panel owns the whole request — framing, bounds, route, failure mapping, and the `llm-unavailable` degradation when the deployment composes no `llm` service — and must keep owning them; the config fields exist for that, not as tunables a future loop would take over.

The exception is narrow by construction. If the suggestion ever leaves the operator's hand — an agent- or tool-invoked suggestion, a scheduled or background one, an auto-committed message, or any path where the Session or a tool acts on the result — the request has become a Session operation and belongs behind the logged seam above.

## Testing

The request side is pinned without a Session: `tests/suggest.host.spec.ts` drives framing, the untracked fold-in, path filtering, route resolution (config override, Session selection, agent default), the finish-reason mapping, the timeout, and `llm-unavailable`; `tests/suggest-edges.host.spec.ts` adds the partial and lossy reads; `tests/suggest-prompt.host.spec.ts` and `tests/suggest-prompt-config.host.spec.ts` pin the prompt builder and its configuration. Nothing asserts an absence of session writes, because the package has no session write to assert against: no `SessionEventMap` member, no `session.append`, and no `@deepseek-ai/dsh-session` dependency.
