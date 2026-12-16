// @vitest-environment jsdom
/**
 * The edit store's page-unload prompt and mount lifetime.
 *
 * The store arms a `beforeunload` prompt while any draft anywhere is unsaved,
 * and disarms it again when the last one is saved, discarded or parked clean —
 * a prompt that outlives the draft blocks a page the user has nothing to lose
 * on, and one that never arms loses their text. It is a page-level listener, so
 * it must be added once and removed once, no matter how many editors mount.
 *
 * The mount handle is likewise an owner: releasing it, or releasing it twice,
 * must not let a late `setDirty` from the torn-down editor re-arm anything.
 */
import { expect, it, onTestFinished, vi } from 'vitest'

import {
  discardUnsavedEdit, hasStashedUnsavedEdit, hasUnsavedEdit,
  registerEditMount, resetEditStore, restoreStashedDraft, stashDraft, takeStashedDraft,
} from '../src/client/testkit.ts'
import { newDraftId, type EditDraft } from '../src/client/edit-store.ts'
import type { GitPanelRemote } from '../src/client/rpc.ts'

/** A draft of `a.md`; the store only reads `path` and `dirty`. */
function draft(dirty: boolean, path = 'a.md'): EditDraft {
  return {
    id: newDraftId(), path, dirty, text: '', baseline: '', baseSha256: 'sha', eol: 'lf', bom: false,
    rootKey: '', rootPath: null, remote: {} as GitPanelRemote,
  }
}

/** Record the page's beforeunload listener, so arming is observable. */
function watchUnload(): { armed(): ((event: BeforeUnloadEvent) => void) | undefined; readonly added: number; readonly removed: number } {
  let listener: ((event: BeforeUnloadEvent) => void) | undefined
  const add = vi.spyOn(window, 'addEventListener').mockImplementation((type, handler) => {
    if (type === 'beforeunload') listener = handler as (event: BeforeUnloadEvent) => void
  })
  const remove = vi.spyOn(window, 'removeEventListener').mockImplementation((type) => {
    if (type === 'beforeunload') listener = undefined
  })
  onTestFinished(() => { add.mockRestore(); remove.mockRestore(); resetEditStore() })
  return { armed: () => listener, get added() { return add.mock.calls.filter(([type]) => type === 'beforeunload').length }, get removed() { return remove.mock.calls.filter(([type]) => type === 'beforeunload').length } }
}

it('the prompt is armed while a mounted editor is dirty and disarmed when it is not', () => {
  resetEditStore()
  const unload = watchUnload()
  const mount = registerEditMount('unload-mount', () => undefined)
  expect(unload.armed(), 'a clean editor has nothing to lose').toBe(undefined)

  mount.setDirty(true)
  const listener = unload.armed()
  expect(listener, 'an unsaved draft arms the prompt').toBeTypeOf('function')
  mount.setDirty(true)
  expect(unload.added, 'reporting the same state again does not re-arm').toBe(1)

  // A cancelable event, which is what a browser raises for beforeunload.
  const event = new Event('beforeunload', { cancelable: true }) as BeforeUnloadEvent
  const preventDefault = vi.spyOn(event, 'preventDefault')
  listener!(event)
  expect(preventDefault, 'the browser is told to keep the page').toHaveBeenCalledTimes(1)
  expect(event.defaultPrevented).toBe(true)

  mount.setDirty(false)
  expect(unload.armed(), 'saving the draft disarms the prompt').toBe(undefined)
  expect(unload.removed).toBe(1)
})

it('clearing the prompt is not repeated once it is already clear', () => {
  resetEditStore()
  const unload = watchUnload()
  const mount = registerEditMount('unload-once', () => undefined)
  mount.setDirty(true)
  mount.setDirty(false)
  mount.setDirty(false)
  expect(unload.added).toBe(1)
  expect(unload.removed, 'one add, one remove').toBe(1)
})

it('a stashed unsaved draft keeps the prompt armed after its panel unmounts', () => {
  resetEditStore()
  const unload = watchUnload()
  const mount = registerEditMount('unload-stash', () => undefined)
  mount.setDirty(true)
  mount.release()
  expect(hasUnsavedEdit('unload-stash'), 'an unmounted panel keeps nothing of its own').toBe(false)
  expect(unload.armed(), 'so the prompt is clear again').toBe(undefined)

  stashDraft('unload-stash', draft(true))
  expect(hasStashedUnsavedEdit('unload-stash')).toBe(true)
  expect(unload.armed(), 'the parked draft is still the user text').toBeTypeOf('function')
  expect(takeStashedDraft('unload-stash')?.dirty).toBe(true)
  expect(unload.armed(), 'taking the parked draft leaves nothing unsaved').toBe(undefined)
  expect(unload.added).toBe(2)
  expect(unload.removed).toBe(2)
})

it('a released mount cannot report dirtiness again, and releasing twice is a no-op', () => {
  resetEditStore()
  const unload = watchUnload()
  const mount = registerEditMount('unload-release', () => undefined)
  mount.setDirty(true)
  mount.setDirty(false)
  mount.release()
  mount.release()
  expect(unload.removed, 'the listener is removed once, not once per release').toBe(1)

  mount.setDirty(true)
  expect(hasUnsavedEdit('unload-release'), 'a torn-down editor owns no draft').toBe(false)
  expect(unload.added, 'a late report from a torn-down editor cannot re-arm the prompt').toBe(1)
  expect(unload.armed()).toBe(undefined)
})

it('a discard clears every mount of the session and the parked draft, and clears the prompt', () => {
  resetEditStore()
  const unload = watchUnload()
  const dropped: string[] = []
  const first = registerEditMount('unload-discard', () => dropped.push('first'))
  registerEditMount('unload-discard', () => dropped.push('second'))
  first.setDirty(true)
  stashDraft('unload-discard', draft(true))
  expect(unload.armed()).toBeTypeOf('function')
  discardUnsavedEdit('unload-discard')
  expect(dropped).toEqual(['first', 'second'])
  expect(hasUnsavedEdit('unload-discard')).toBe(false)
  expect(hasStashedUnsavedEdit('unload-discard')).toBe(false)
  expect(unload.armed(), 'nothing unsaved is left to warn about').toBe(undefined)
})

it('a parked dirty draft is restored only onto its own selection', () => {
  resetEditStore()
  stashDraft('unload-restore', draft(true, 'a.md'))
  expect(restoreStashedDraft('unload-restore', 'other.md'), 'a moved selection takes nothing').toBe(null)
  expect(hasStashedUnsavedEdit('unload-restore'), 'the dirty draft stays parked for its own file').toBe(true)
  expect(restoreStashedDraft('unload-restore', 'a.md')?.path).toBe('a.md')
  expect(takeStashedDraft('unload-restore'), 'taken once for real').toBe(null)
})

it('parking nothing drops a clean draft and leaves an unsaved one parked', () => {
  resetEditStore()
  // A clean draft no mount wants is dropped rather than kept.
  stashDraft('unload-null', draft(false))
  stashDraft('unload-null', null)
  expect(takeStashedDraft('unload-null'), 'nothing is left parked').toBe(null)
  // The other panel of the same session parking nothing cannot discard text.
  stashDraft('unload-keep', draft(true))
  stashDraft('unload-keep', null)
  expect(takeStashedDraft('unload-keep')?.dirty).toBe(true)
  expect(restoreStashedDraft('unload-empty', 'a.md'), 'a session with nothing parked restores nothing').toBe(null)
})

it('the draft ids are unique per started edit', () => {
  const ids = [newDraftId(), newDraftId(), newDraftId()]
  expect(new Set(ids).size).toBe(3)
  expect(ids[1]!).toBeGreaterThan(ids[0]!)
})
