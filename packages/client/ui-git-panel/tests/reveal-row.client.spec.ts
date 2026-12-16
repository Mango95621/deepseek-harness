import { expect, it, onTestFinished } from 'vitest'

import { mount } from './hook-harness.ts'
import { useRevealRow } from '../src/client/hookkit.ts'

/** The reveal hook reads `getClientRects().length` off a mark and calls
 * `scrollIntoView`; no other part of the element is observable here. */
interface RevealMark {
  getClientRects (): { readonly length: number }
  scrollIntoView (): void
}

function fixture({ ignoreCancel = false }: { ignoreCancel?: boolean } = {}) {
  const pending = new Map<number, FrameRequestCallback>()
  let nextId = 0
  const saved = { raf: globalThis.requestAnimationFrame, caf: globalThis.cancelAnimationFrame }
  globalThis.requestAnimationFrame = (cb: FrameRequestCallback): number => { const id = ++nextId; pending.set(id, cb); return id }
  // Test an already queued callback as well as ordinary cancellation.
  globalThis.cancelAnimationFrame = (id: number): void => { if (!ignoreCancel) pending.delete(id) }
  const scrolls: string[] = []
  const state: { request: { readonly row: number } | null; visible: boolean; hasRects: boolean } =
    { request: { row: 40 }, visible: true, hasRects: true }
  const mark = (name: string): RevealMark => ({
    getClientRects: () => state.hasRects ? [1] : [],
    scrollIntoView: () => { scrolls.push(name) },
  })
  // The hook takes a real element ref; a mark stands in for one, exposed as the
  // element type the hook's signature names.
  const ref = { current: mark('first') as HTMLElement }
  const d = mount(() => useRevealRow(state.request, state.visible, ref))
  onTestFinished(() => {
    d.unmount()
    globalThis.requestAnimationFrame = saved.raf
    globalThis.cancelAnimationFrame = saved.caf
  })
  return {
    d, state, scrolls, pending,
    select(row: number, name: string) {
      state.request = { row }
      ref.current = mark(name) as HTMLElement
      d.rerender()
    },
    frame() {
      const callbacks = [...pending.values()]
      expect(callbacks.length > 0, 'a frame was queued').toBeTruthy()
      pending.clear()
      for (const cb of callbacks) cb(0)
      d.rerender()
    },
  }
}

it('reveal holds its window until the frame after scrolling; ordinary renders do not jump again', () => {
  const { d, frame, scrolls, pending } = fixture()
  expect(d.value).toBe(40)
  expect(scrolls).toEqual([])
  frame()
  expect(scrolls).toEqual(['first'])
  expect(d.value).toBe(40)
  frame()
  expect(d.value).toBe(null)
  d.rerender()
  expect(pending.size).toBe(0)
  expect(scrolls).toEqual(['first'])
})

it('a superseded scroll frame cannot scroll the new mark, even when its row is unchanged', () => {
  const { d, frame, select, scrolls } = fixture({ ignoreCancel: true })
  select(40, 'second')
  frame()
  expect(scrolls).toEqual(['second'])
  expect(d.value).toBe(40)
  frame()
  expect(d.value).toBe(null)
})

it('a superseded release cannot consume a different match on the same row', () => {
  const { d, frame, select, scrolls } = fixture({ ignoreCancel: true })
  frame()
  select(40, 'second')
  frame()
  expect(scrolls).toEqual(['first', 'second'])
  expect(d.value, 'the second reveal still owns the window').toBe(40)
  frame()
  expect(d.value).toBe(null)
})

for (const alreadyScrolled of [false, true]) {
  it(`closing Find ${alreadyScrolled ? 'before release' : 'before scrolling'} cancels the frame and permits reopening`, () => {
    const { d, state, frame, pending, select, scrolls } = fixture()
    if (alreadyScrolled) frame()
    state.request = null
    d.rerender()
    expect(d.value, 'the closed render does not use the old window').toBe(null)
    expect(pending.size).toBe(0)
    expect(scrolls).toEqual(alreadyScrolled ? ['first'] : [])
    select(40, 'reopened')
    expect(d.value).toBe(40)
    frame()
    expect(scrolls.at(-1)).toBe('reopened')
    frame()
    expect(d.value).toBe(null)
  })
}

it('a new projection never renders the preceding row, and a hidden mark does not scroll', () => {
  const { d, state, frame, select, scrolls } = fixture()
  state.hasRects = false
  select(2, 'short projection')
  expect(d.value).toBe(2)
  frame()
  expect(scrolls).toEqual([])
  frame()
  expect(d.value).toBe(null)
})

for (const alreadyScrolled of [false, true]) {
  it(`hiding ${alreadyScrolled ? 'before release' : 'before scrolling'} pauses the request until visible`, () => {
    const { d, state, frame, pending, scrolls } = fixture()
    if (alreadyScrolled) frame()
    state.visible = false
    d.rerender()
    expect(d.value).toBe(null)
    expect(pending.size).toBe(0)
    expect(scrolls).toEqual(alreadyScrolled ? ['first'] : [])
    state.visible = true
    d.rerender()
    expect(d.value).toBe(40)
    frame()
    frame()
    state.visible = false
    d.rerender()
    state.visible = true
    d.rerender()
    expect(d.value, 'a completed jump is not replayed on return').toBe(null)
    expect(pending.size).toBe(0)
    expect(scrolls).toEqual(alreadyScrolled ? ['first', 'first'] : ['first'])
  })
}
