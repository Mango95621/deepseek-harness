/**
 * The structural composer probe, one hop at a time. Every hop in
 * `ctx.sessions.scope(id)?.get('conversation')?.input.for(scope)` is optional on
 * a real host (an older build, a session that is not retained, a composer that
 * never mounted), so a quote must be refused — never half-written — when any
 * hop is missing, and a probe must report "no composer" rather than offering an
 * entry that would do nothing.
 */
import { expect, it } from 'vitest'

import type { ClientCtx } from '../src/client/rpc.ts'
import { insertSessionQuote, quoteAvailable, sessionDraft } from '../src/client/testkit.ts'

/** A client context whose only interesting part is the service store. */
function ctxOf (get: (key: string) => unknown): ClientCtx {
  return {
    get,
    effect: () => {},
    on: () => () => {},
    inject: () => {},
    slots: { inject: () => undefined, register: () => undefined },
    locale: { register: () => undefined, bind: () => () => '' },
  }
}

/** A client ctx exposing one `sessions` service (or none). */
function ctxWith (service: unknown): ClientCtx {
  return ctxOf(key => (key === 'sessions' ? service : undefined))
}

/** A composer face that records what it was handed. */
function face(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    insertQuote: () => true,
    focus: () => {},
    ...overrides,
  }
}

/** A `sessions` service whose scope hands back `conversation` from `get`. */
function sessionsWith(conversation: unknown, scopeGet = true): unknown {
  const scope = scopeGet ? { get: (key: string) => (key === 'conversation' ? conversation : undefined) } : {}
  return { scope: () => scope }
}

it('a quote with no session id, no text, or only blanks is refused', () => {
  const ctx = ctxWith(sessionsWith({ input: { for: () => face() } }))
  expect(insertSessionQuote(ctx, undefined, 'x')).toBe(false)
  expect(insertSessionQuote(ctx, '', 'x')).toBe(false)
  expect(insertSessionQuote(ctx, 's1', '   ')).toBe(false)
  // The blank test must not run the probe at all: a throwing service is fine here.
  const throwing = { scope: () => { throw new Error('not retained') } }
  expect(insertSessionQuote(ctxWith(throwing), 's1', '\n\t ')).toBe(false)
})

it('a missing sessions service, scope or composer face reads as "no composer"', () => {
  const refused = ctxWith(undefined)
  expect(insertSessionQuote(refused, 's1', 'quote')).toBe(false)
  expect(quoteAvailable(refused, 's1')).toBe(false)
  // A service whose `scope` is not callable (a partial mock, an older host).
  expect(insertSessionQuote(ctxWith({}), 's1', 'quote')).toBe(false)
  expect(quoteAvailable(ctxWith({}), 's1')).toBe(false)
  // `scope()` answering with nothing means the session is not retained.
  expect(insertSessionQuote(ctxWith({ scope: () => undefined }), 's1', 'quote')).toBe(false)
  expect(quoteAvailable(ctxWith({ scope: () => undefined }), 's1')).toBe(false)
  // A scope without a callable `get` cannot carry a conversation.
  expect(insertSessionQuote(ctxWith({ scope: () => ({}) }), 's1', 'quote')).toBe(false)
  expect(quoteAvailable(ctxWith({ scope: () => ({}) }), 's1')).toBe(false)
})

it('a scope without a conversation input registry is refused at every missing hop', () => {
  const noConversation = ctxWith(sessionsWith(undefined))
  expect(insertSessionQuote(noConversation, 's1', 'quote')).toBe(false)
  expect(quoteAvailable(noConversation, 's1')).toBe(false)
  // A conversation service without an `input` registry.
  const noInput = ctxWith(sessionsWith({}))
  expect(insertSessionQuote(noInput, 's1', 'quote')).toBe(false)
  expect(quoteAvailable(noInput, 's1')).toBe(false)
  // An `input` that is not callable.
  const notCallable = ctxWith(sessionsWith({ input: {} }))
  expect(insertSessionQuote(notCallable, 's1', 'quote')).toBe(false)
  expect(quoteAvailable(notCallable, 's1')).toBe(false)
})

it('an input factory that answers with no quote face is refused, not trusted', () => {
  // A primitive, a null, and an object missing the two methods the plugin
  // calls: each is a face this build cannot use.
  for (const answer of [42, null, undefined, {}, { insertQuote: () => true }, { focus: () => {} }]) {
    const ctx = ctxWith(sessionsWith({ input: { for: () => answer } }))
    expect(insertSessionQuote(ctx, 's1', 'quote'), String(answer)).toBe(false)
  }
  // `quoteAvailable` only asks whether the factory exists: it cannot see the
  // answer without calling it, and an entry is offered on that weaker evidence.
  const ctx = ctxWith(sessionsWith({ input: { for: () => null } }))
  expect(quoteAvailable(ctx, 's1')).toBe(true)
})

it('a composer that refuses the insert is reported as nothing written', () => {
  const ctx = ctxWith(sessionsWith({ input: { for: () => face({ insertQuote: () => false }) } }))
  expect(insertSessionQuote(ctx, 's1', 'quote')).toBe(false)
})

it('a failing insert throws before the composer is focused', () => {
  const focused: number[] = []
  const ctx = ctxWith(sessionsWith({
    input: { for: () => face({ insertQuote: () => { throw new Error('editor gone') }, focus: () => focused.push(1) }) },
  }))
  expect(insertSessionQuote(ctx, 's1', 'quote')).toBe(false)
  expect(focused).toEqual([])
})

it('a scope that throws on lookup is caught by both the writer and the probe', () => {
  const ctx = ctxWith({ scope: () => { throw new Error('session not retained') } })
  expect(insertSessionQuote(ctx, 's1', 'quote')).toBe(false)
  expect(quoteAvailable(ctx, 's1')).toBe(false)
  expect(sessionDraft(ctx, 's1')).toBeUndefined()
})

it('a quote carrying a display summary hands both to the composer', () => {
  const calls: unknown[][] = []
  const ctx = ctxWith(sessionsWith({
    input: { for: () => face({ insertQuote: (...args: unknown[]) => { calls.push(args); return true } }) },
  }))
  const summary = { label: 'a.ts', title: 'a.ts:1-3', detail: 'note', body: 'quoted' }
  expect(insertSessionQuote(ctx, 's1', 'quoted', summary)).toBe(true)
  expect(calls).toEqual([['quoted', summary]])
})

it('the draft is read only when the composer store holds a string', () => {
  const draftOf = (draft: unknown): ClientCtx => ctxWith(sessionsWith({
    input: { for: () => face({ state: { getSnapshot: () => ({ draft }) } }) },
  }))
  expect(sessionDraft(draftOf('half a sentence'), 's1')).toBe('half a sentence')
  // A chip-only draft is not text: the caller must not quote "undefined" or a
  // stringified chip object into the placeholder.
  expect(sessionDraft(draftOf(7), 's1')).toBeUndefined()
  expect(sessionDraft(draftOf(undefined), 's1')).toBeUndefined()
})

it('a composer without a draft store, or with a store missing getSnapshot, reads as no draft', () => {
  const noStore = ctxWith(sessionsWith({ input: { for: () => face() } }))
  expect(sessionDraft(noStore, 's1')).toBeUndefined()
  const badStore = ctxWith(sessionsWith({ input: { for: () => face({ state: {} }) } }))
  expect(sessionDraft(badStore, 's1')).toBeUndefined()
  // A composer that is not there at all.
  expect(sessionDraft(ctxWith(undefined), 's1')).toBeUndefined()
  expect(sessionDraft(ctxWith(undefined), undefined)).toBeUndefined()
})

it('a throwing draft read answers "no draft" rather than breaking the caller', () => {
  const ctx = ctxWith(sessionsWith({
    input: { for: () => face({ state: { getSnapshot: () => { throw new Error('store disposed') } } }) },
  }))
  expect(sessionDraft(ctx, 's1')).toBeUndefined()
})

it('quoteAvailable needs a session id and a callable factory', () => {
  const ctx = ctxWith(sessionsWith({ input: { for: () => face() } }))
  expect(quoteAvailable(ctx, undefined)).toBe(false)
  expect(quoteAvailable(ctx, '')).toBe(false)
  expect(quoteAvailable(ctx, 's1')).toBe(true)
})
