/**
 * Quoting into the session's composer: the probe, the insert, and the two
 * failure shapes (a host without the conversation package, a session whose
 * scope is not retained). The composer surface is declared structurally, so
 * these fixtures stand in for it exactly — a shape change upstream has to break
 * a test here rather than a user's menu.
 */
import { expect, it } from 'vitest'

import type { ClientCtx } from '../src/client/rpc.ts'
import type { ReviewSample } from '../src/client/review-view.ts'
import { insertSessionQuote, quoteAvailable, commitQuote, sessionDraft, reviewViewAvailable, openReviewView } from '../src/client/testkit.ts'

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

/** What one `sessions` stand-in is built from. */
interface SessionsStubOptions {
  insert?: (text: string) => boolean
  throwOnScope?: boolean
  withConversation?: boolean
  draft?: string
}

/** A sessions service whose scope answers a conversation with one input face. */
function fakeSessions ({ insert = () => true, throwOnScope = false, withConversation = true, draft }: SessionsStubOptions = {}) {
  const calls: { inserted: string[]; summaries: unknown[][]; focused: number } = { inserted: [], summaries: [], focused: 0 }
  const input = {
    insertQuote: (text: string, ...rest: unknown[]) => { calls.inserted.push(text); calls.summaries.push(rest); return insert(text) },
    focus: () => { calls.focused += 1 },
    ...(draft === undefined ? {} : { state: { getSnapshot: () => ({ draft }) } }),
  }
  const scope = {
    get: (key: string) => (withConversation && key === 'conversation' ? { input: { for: () => input } } : undefined),
  }
  return {
    calls,
    service: {
      scope: () => {
        if (throwOnScope) throw new Error('not retained')
        return scope
      },
    },
  }
}

it('a quote lands in the composer and hands the keyboard back', () => {
  const { service, calls } = fakeSessions()
  expect(insertSessionQuote(ctxWith(service), 's', 'README.md')).toBe(true)
  expect(calls.inserted).toEqual(['README.md'])
  expect(calls.focused, 'the draft is editable right away').toBe(1)
})

it('a composer that refuses the quote reports false and takes no focus', () => {
  const { service, calls } = fakeSessions({ insert: () => false })
  expect(insertSessionQuote(ctxWith(service), 's', 'x')).toBe(false)
  expect(calls.focused).toBe(0)
})

it('an absent sessions service, scope or conversation resolves to false', () => {
  expect(insertSessionQuote(ctxWith(undefined), 's', 'x')).toBe(false)
  expect(insertSessionQuote(ctxWith(fakeSessions({ throwOnScope: true }).service), 's', 'x')).toBe(false)
  expect(insertSessionQuote(ctxWith(fakeSessions({ withConversation: false }).service), 's', 'x')).toBe(false)
  expect(insertSessionQuote(ctxOf(() => undefined), 's', 'x')).toBe(false)
})

it('blank text and a missing session never reach the composer', () => {
  const { service, calls } = fakeSessions()
  expect(insertSessionQuote(ctxWith(service), undefined, 'x')).toBe(false)
  expect(insertSessionQuote(ctxWith(service), '', 'x')).toBe(false)
  expect(insertSessionQuote(ctxWith(service), 's', '   ')).toBe(false)
  expect(calls.inserted).toEqual([])
})

it('the probe answers whether the menu may offer the entry at all', () => {
  expect(quoteAvailable(ctxWith(fakeSessions().service), 's')).toBe(true)
  expect(quoteAvailable(ctxWith(fakeSessions({ throwOnScope: true }).service), 's')).toBe(false)
  expect(quoteAvailable(ctxWith(fakeSessions({ withConversation: false }).service), 's')).toBe(false)
  expect(quoteAvailable(ctxWith(undefined), 's')).toBe(false)
  expect(quoteAvailable(ctxWith(fakeSessions().service), undefined)).toBe(false)
})

it('a commit quotes its short hash and subject', () => {
  expect(commitQuote('a1b2c3d', 'fix: the thing')).toBe('a1b2c3d fix: the thing')
  expect(commitQuote('a1b2c3d', '  '), 'an empty subject leaves only the hash').toBe('a1b2c3d')
})

it('a review quote passes its composer display; a plain quote passes none', () => {
  const { service, calls } = fakeSessions()
  const summary = { label: 'a.ts R2', title: 'src/a.ts', detail: 'R2', body: 'x' }
  expect(insertSessionQuote(ctxWith(service), 's', '## User Comment 1', summary)).toBe(true)
  expect(insertSessionQuote(ctxWith(service), 's', 'README.md')).toBe(true)
  expect(calls.summaries, 'an older composer never sees an undefined second argument').toEqual([[summary], []])
})

it('the draft is read for numbering, and an unreadable one is undefined', () => {
  expect(sessionDraft(ctxWith(fakeSessions({ draft: '> ## User Comment 2' }).service), 's')).toBe('> ## User Comment 2')
  expect(sessionDraft(ctxWith(fakeSessions().service), 's'), 'a composer without a store').toBe(undefined)
  expect(sessionDraft(ctxWith(fakeSessions({ throwOnScope: true }).service), 's')).toBe(undefined)
  expect(sessionDraft(ctxWith(fakeSessions({ draft: 'x' }).service), undefined)).toBe(undefined)
})

/** What one `forgeChanges` stand-in is built from. */
interface ForgeStubOptions {
  face?: boolean
  throws?: boolean
  directory?: string | null
}

/** A ctx whose `forgeChanges` face records opens (or throws). */
function forgeCtx ({ face = true, throws = false, directory = '/work/repo' }: ForgeStubOptions = {}) {
  const opened: Array<[unknown, unknown]> = []
  const forge = { open: (target: unknown, params: unknown) => { if (throws) throw new Error('not shown'); opened.push([target, params]) } }
  const listeners = new Set<() => void>()
  const source = { getSnapshot: () => directory, subscribe: (fn: () => void) => { listeners.add(fn); return () => listeners.delete(fn) } }
  const sessions = { binding: (id: string) => id === 's' ? { session: { projections: { faceOf: () => source } } } : undefined }
  return { opened, source, setDirectory: (next: string | null) => { directory = next; for (const fn of listeners) fn() },
    ctx: ctxOf(key => (key === 'sessions' ? sessions : key === 'forgeChanges' && face ? forge : undefined)) }
}

/** A fresh aligned sample at one root. */
const at = (root: string): ReviewSample => ({ root, fresh: true })

it('the local-changes tab is offered only for the session checkout and only when installed', () => {
  const first = forgeCtx()
  expect(reviewViewAvailable(first.ctx, 's', at('/work/repo'), first.source)).toBe(true)
  expect(reviewViewAvailable(first.ctx, 's', at('/work/repo/other'), first.source), 'another checkout').toBe(false)
  expect(reviewViewAvailable(first.ctx, 's', { root: '/work/repo', fresh: false }, first.source), 'a stale sample waits for a fresh read').toBe(false)
  const noFace = forgeCtx({ face: false })
  expect(reviewViewAvailable(noFace.ctx, 's', at('/work/repo'), noFace.source), 'bundle not enabled').toBe(false)
  expect(reviewViewAvailable(first.ctx, undefined, at('/work/repo'), first.source)).toBe(false)
  expect(reviewViewAvailable(first.ctx, 's', null, first.source), 'not aligned yet').toBe(false)
  expect(reviewViewAvailable(first.ctx, 's', at('/work/repo'), undefined), 'no projection face is not a match').toBe(false)
  expect(reviewViewAvailable(ctxOf(() => { throw new Error('no') }), 's', at('/work/repo'), first.source)).toBe(false)
})

it('opening names the session\'s local changes and the file, and reports a refusal', () => {
  const { ctx, opened, source } = forgeCtx()
  expect(openReviewView(ctx, 's', 'src/a.ts', at('/work/repo'), source)).toBe(true)
  expect(opened).toEqual([[{ sessionId: 's', source: { kind: 'local' } }, { path: 'src/a.ts' }]])
  const throws = forgeCtx({ throws: true })
  expect(openReviewView(throws.ctx, 's', 'a', at('/work/repo'), throws.source)).toBe(false)
  const noFace = forgeCtx({ face: false })
  expect(openReviewView(noFace.ctx, 's', 'a', at('/work/repo'), noFace.source)).toBe(false)
  const stale = { ctx, opened, source }
  expect(openReviewView(stale.ctx, 's', 'a', { root: '/work/repo', fresh: false }, stale.source), 'a stale click is refused').toBe(false)
  expect(stale.opened.length).toBe(1)
})

it('review navigation rechecks the live directory, without header or containing-root fallback', () => {
  const fixture = forgeCtx()
  expect(reviewViewAvailable(fixture.ctx, 's', at('/work/repo/'), fixture.source)).toBe(true)
  fixture.setDirectory('/work/repo/.agents/worktrees/feature')
  expect(openReviewView(fixture.ctx, 's', 'a', at('/work/repo'), fixture.source)).toBe(false)
  expect(reviewViewAvailable(fixture.ctx, 's', at('/work/repo/.agents/worktrees/feature'), fixture.source), 'a matching linked checkout is accepted').toBe(true)
  fixture.setDirectory('/work/repo/subdir')
  expect(reviewViewAvailable(fixture.ctx, 's', at('/work/repo'), fixture.source), 'containment does not prove Git top-level').toBe(false)
  fixture.setDirectory(null)
  expect(reviewViewAvailable(fixture.ctx, 's', at('/work/repo'), fixture.source)).toBe(false)
  expect(reviewViewAvailable(ctxOf(key => (key === 'forgeChanges' ? { open() {} } : undefined)), 's', at('/work/repo'), fixture.source)).toBe(false)
  expect(fixture.opened).toEqual([])
  const caseOnly = forgeCtx({ directory: '/Work/repo' })
  expect(reviewViewAvailable(caseOnly.ctx, 's', at('/work/repo'), caseOnly.source), 'POSIX is case-sensitive').toBe(false)
  const nested = forgeCtx({ directory: '/work/repo/nested' })
  expect(reviewViewAvailable(nested.ctx, 's', at('/work/repo\\nested'), nested.source), 'POSIX backslash and slash cannot alias two checkouts').toBe(false)
  const literalBackslash = forgeCtx({ directory: '/work/repo\\nested' })
  expect(reviewViewAvailable(literalBackslash.ctx, 's', at('/work/repo\\nested'), literalBackslash.source)).toBe(true)
  const windows = forgeCtx({ directory: 'c:\\WORK\\repo\\' })
  expect(reviewViewAvailable(windows.ctx, 's', at('C:/work/repo'), windows.source)).toBe(true)
})
