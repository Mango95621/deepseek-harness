/**
 * The session's live working directory, as the review entries read it.
 *
 * The local-changes tab is the platform's, and the projection face it binds is
 * only there for a session the platform still retains: the panel borrows that
 * face (never `header.cwd`, which is a snapshot of where the session started)
 * and gives up on a chain that is missing any link, or on a service that throws
 * while being read. Opening a file of a face that answered the probe and is gone
 * at the click reads as a refusal, not as a crash.
 */
import { expect, it } from 'vitest'

import { openReviewView, reviewViewAvailable, workingDirectorySource } from '../src/client/testkit.ts'
import type { ClientCtx } from '../src/client/rpc.ts'
import type { MenuSnapshot } from '../src/client/menu-types.ts'
import type { ReviewSample } from '../src/client/review-view.ts'

/** A client context whose only interesting part is the service store. */
function ctxOf (get: ClientCtx['get']): ClientCtx {
  return {
    get,
    effect: () => {},
    on: () => () => {},
    inject: () => {},
    slots: { inject: () => undefined, register: () => undefined },
    locale: { register: () => undefined, bind: () => () => '' },
  }
}

/** The observable face the platform publishes for one projection key. */
function face (value: unknown): MenuSnapshot<unknown> {
  return { getSnapshot: () => value, subscribe: () => () => {} }
}

/** A `sessions` service holding one retained session's projection store. What
 * the store holds is probed, never trusted, so a case may publish a face the
 * probe has to refuse. */
function sessionsWith (directory: unknown) {
  return {
    binding: (id: string) => (id === 's'
      ? { session: { projections: { faceOf: (key: string) => (key === 'workingDirectory' ? directory : undefined) } } }
      : undefined),
  }
}

/** The panel's aligned sample, fresh and rooted at `root`. */
const sample = (root: string): ReviewSample => ({ root, fresh: true })

const forge = { open: () => {} }

/** A ctx carrying both faces the review entries need; each is handed to the
 * store as-is, so a case can publish one the probe must refuse. */
function ctxWith (directory: unknown, faceValue: unknown = forge): ClientCtx {
  return ctxOf(key => (key === 'sessions' ? sessionsWith(directory) : key === 'forgeChanges' ? faceValue : undefined))
}

it('no session means no live directory to borrow', () => {
  expect(workingDirectorySource(ctxWith(face('/work/repo')), undefined)).toBe(undefined)
})

it('the retained session\'s own projection face is borrowed as it stands', () => {
  const directory = face('/work/repo')
  expect(workingDirectorySource(ctxWith(directory), 's')).toBe(directory)
})

it('a chain missing any link, or a service that throws, yields no face', () => {
  expect(workingDirectorySource(ctxWith(undefined), 's'), 'the projection key is not published').toBe(undefined)
  expect(workingDirectorySource(ctxOf(() => undefined), 's'), 'no sessions service at all').toBe(undefined)
  expect(workingDirectorySource(ctxOf(key => (key === 'sessions' ? {} : undefined)), 's'), 'a service with no binding').toBe(undefined)
  expect(workingDirectorySource(ctxOf(key => (key === 'sessions' ? { binding: () => undefined } : undefined)), 's'), 'an unretained session').toBe(undefined)
  expect(workingDirectorySource(ctxWith({ getSnapshot: () => '/work/repo' }), 's'), 'a face that cannot be subscribed').toBe(undefined)
  expect(workingDirectorySource(ctxWith({ subscribe: () => () => {} }), 's'), 'a face that cannot be read').toBe(undefined)
  expect(workingDirectorySource(ctxOf(() => { throw new Error('withdrawn') }), 's'), 'a withdrawn service').toBe(undefined)
})

it('a directory face that refuses to be read is not a proven checkout', () => {
  const ctx = ctxWith(face('/work/repo'))
  const refusing = { getSnapshot: () => { throw new Error('the session was dropped') }, subscribe: () => () => {} }
  expect(reviewViewAvailable(ctx, 's', sample('/work/repo'), refusing)).toBe(false)
})

it('a bundle that answers without an open method is not a review face', () => {
  const ctx = ctxWith(face('/work/repo'), { open: 'not a function' })
  expect(reviewViewAvailable(ctx, 's', sample('/work/repo'), face('/work/repo'))).toBe(false)
  expect(reviewViewAvailable(ctxWith(face('/work/repo'), null), 's', sample('/work/repo'), face('/work/repo'))).toBe(false)
})

it('opening with no path names the session and asks for no scroll target', () => {
  const opened: Array<{ target: unknown; params: unknown }> = []
  const ctx = ctxWith(face('/work/repo'), { open: (target: unknown, params: unknown) => { opened.push({ target, params }) } })
  expect(openReviewView(ctx, 's', '', sample('/work/repo'), face('/work/repo'))).toBe(true)
  expect(opened).toEqual([{ target: { sessionId: 's', source: { kind: 'local' } }, params: undefined }])
})

it('a face this bundle answers with is opened at the row\'s path', () => {
  const opened: Array<{ target: unknown; params: unknown }> = []
  const ctx = ctxWith(face('/work/repo'), { open: (target: unknown, params: unknown) => { opened.push({ target, params }) } })
  expect(openReviewView(ctx, 's', 'src/a.ts', sample('/work/repo'), face('/work/repo'))).toBe(true)
  const first = opened[0]
  if (first === undefined) throw new Error('expected the tab to be opened')
  expect(first.params).toEqual({ path: 'src/a.ts' })
})

it('a face withdrawn between the probe and the click is refused, not thrown through', () => {
  // Both reads go through the same service store, so a bundle that unloads in
  // between answers the first and not the second.
  let reads = 0
  const directory = face('/work/repo')
  const ctx = ctxOf((key) => {
    if (key === 'sessions') return sessionsWith(directory)
    if (key !== 'forgeChanges') return undefined
    reads += 1
    // The probe reads it once; the click reads it again.
    return reads < 2 ? forge : undefined
  })
  expect(openReviewView(ctx, 's', 'src/a.ts', sample('/work/repo'), directory)).toBe(false)
})
