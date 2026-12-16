// @vitest-environment jsdom
/**
 * The panel/sub-tab focus relay (`jump.ts`), in two halves.
 *
 * The relay half is module state, not a component: the pill records a request
 * per session and a mounted panel takes it, live when one is mounted and
 * pending when it is not. Which sub-tab the input-bar marker follows is a
 * separate record per mount surface, because one session is on screen twice
 * (view tab + right sidebar) and a remount must not steal the marker.
 *
 * The DOM half is the shell's view-tab row: the Git tab is clicked by its
 * localized label, reached through the "more views" menu when the row has no
 * room for it, and scoped to the pane the caller came from so a multi-pane
 * shell cannot match another conversation's tab row.
 */
import { beforeEach, expect, it, vi } from 'vitest'

import {
  activateGitTab, clearShownSubTab, isGitTabActive, publishShownSubTab,
  requestSubTab, returnToConversation, shownSubTab, subscribeShownSubTab,
  subscribeSubTab, takeSubTab,
} from '../src/client/jump.ts'

/** Every click in the shell, recorded on the body so menu items added after a
 * trigger's click are recorded too. One listener for the file: the body element
 * outlives each test's markup. */
const clicks: string[] = []

document.body.addEventListener('click', (event) => {
  clicks.push((event.target as HTMLElement).textContent ?? '')
})

beforeEach(() => {
  document.body.innerHTML = ''
  clicks.length = 0
})

/**
 * Build a shell: one conversation pane (`data-phase`) holding a view-tab row,
 * optionally beside a "more views" trigger.
 * @param labels - the tab labels, in order.
 * @param selected - the label rendered as the current view.
 * @param options.more - render the row's "more views" trigger.
 */
function shellDom(labels: readonly string[], selected: string | null, options: { more?: boolean } = {}): void {
  const tabs = labels
    .map(label => `<button role="tab" aria-selected="${String(label === selected)}">${label}</button>`)
    .join('')
  document.body.innerHTML = '<main data-phase="conversation"><div class="row">'
    + `<div data-conversation-tabs>${tabs}</div>`
    + `${options.more === true ? '<button aria-haspopup="menu" aria-expanded="false">more</button>' : ''}`
    + '</div></main>'
}

/** The "more views" trigger of the shell built by `shellDom`. */
function moreTrigger(): HTMLElement {
  const trigger = document.querySelector<HTMLElement>('button[aria-haspopup="menu"]')
  if (trigger === null) throw new Error('expected a more-views trigger')
  return trigger
}

it('a sub-tab request reaches every mounted panel of the session', () => {
  const seen: string[][] = [[], []]
  const stops = [
    subscribeSubTab('relay-fanout', tab => seen[0]!.push(tab)),
    subscribeSubTab('relay-fanout', tab => seen[1]!.push(tab)),
  ]
  requestSubTab('relay-fanout', 'files')
  expect(seen).toEqual([['files'], ['files']])
  expect(takeSubTab('relay-fanout'), 'a delivered request is not also held pending').toBe(null)
  for (const stop of stops) stop()
})

it('a request with no mounted panel waits, and the later click wins', () => {
  requestSubTab('relay-pending', 'overview')
  requestSubTab('relay-pending', 'changes')
  expect(takeSubTab('relay-pending')).toBe('changes')
  expect(takeSubTab('relay-pending'), 'taking it is one-shot').toBe(null)
  expect(takeSubTab('relay-never-asked'), 'a session that never asked holds nothing').toBe(null)
})

it('a stopped subscription hears nothing and lets the request wait again', () => {
  const seen: string[] = []
  const stop = subscribeSubTab('relay-release', tab => seen.push(tab))
  stop()
  stop() // the session's subscriber set is already gone
  requestSubTab('relay-release', 'files')
  expect(seen, 'the unmounted panel is not called').toEqual([])
  expect(takeSubTab('relay-release'), 'so the next mount takes it').toBe('files')
})

it('a partial unsubscribe leaves the other panel subscribed', () => {
  const seen: string[][] = [[], []]
  const first = subscribeSubTab('relay-partial', tab => seen[0]!.push(tab))
  const second = subscribeSubTab('relay-partial', tab => seen[1]!.push(tab))
  first()
  requestSubTab('relay-partial', 'changes')
  expect(seen).toEqual([[], ['changes']])
  second()
})

it('the marker follows the surface that last changed its sub-tab', () => {
  const notes: number[] = []
  const stop = subscribeShownSubTab('shown-follow', () => notes.push(1))
  expect(shownSubTab('shown-follow'), 'no panel has shown a sub-tab yet').toBe(null)
  publishShownSubTab('shown-follow', 'conversation', 'changes')
  expect(shownSubTab('shown-follow')).toBe('changes')
  expect(notes.length).toBe(1)
  publishShownSubTab('shown-follow', 'conversation', 'changes')
  expect(notes.length, 'an unchanged value is a re-render, not news').toBe(1)
  publishShownSubTab('shown-follow', 'sidebar', 'files')
  expect(shownSubTab('shown-follow'), 'the sidebar is now the surface that moved').toBe('files')
  expect(notes.length).toBe(2)
  stop()
})

it('clearing a surface that is not the marker owner leaves the marker alone', () => {
  const notes: number[] = []
  const stop = subscribeShownSubTab('shown-other-owner', () => notes.push(1))
  publishShownSubTab('shown-other-owner', 'conversation', 'changes')
  publishShownSubTab('shown-other-owner', 'sidebar', 'files')
  notes.length = 0
  clearShownSubTab('shown-other-owner', 'missing-owner')
  expect(notes, 'an unknown surface is not a change').toEqual([])
  clearShownSubTab('shown-other-owner', 'conversation')
  expect(shownSubTab('shown-other-owner'), 'the sidebar still owns the marker').toBe('files')
  expect(notes.length, 'the live set changed even though the marker did not').toBe(1)
  stop()
})

it('the last surface leaving drops the session record', () => {
  const notes: number[] = []
  const stop = subscribeShownSubTab('shown-last', () => notes.push(1))
  clearShownSubTab('shown-last', 'conversation')
  expect(notes, 'a session with no record changes nothing').toEqual([])
  publishShownSubTab('shown-last', 'conversation', 'changes')
  notes.length = 0
  clearShownSubTab('shown-last', 'conversation')
  expect(shownSubTab('shown-last')).toBe(null)
  expect(notes.length).toBe(1)
  stop()
})

it('the marker is handed to another live panel when its owner unmounts', () => {
  const notes: number[] = []
  const stop = subscribeShownSubTab('shown-handoff', () => notes.push(1))
  publishShownSubTab('shown-handoff', 'sidebar', 'files')
  publishShownSubTab('shown-handoff', 'conversation', 'changes')
  notes.length = 0
  clearShownSubTab('shown-handoff', 'conversation')
  expect(shownSubTab('shown-handoff'), 'the sidebar takes the marker over').toBe('files')
  expect(notes.length).toBe(1)
  stop()
})

it('a shown-subscription stops hearing changes once it is dropped', () => {
  let first = 0
  let second = 0
  const stopFirst = subscribeShownSubTab('shown-stop', () => { first += 1 })
  const stopSecond = subscribeShownSubTab('shown-stop', () => { second += 1 })
  publishShownSubTab('shown-stop', 'conversation', 'changes')
  expect([first, second]).toEqual([1, 1])
  stopFirst()
  publishShownSubTab('shown-stop', 'conversation', 'files')
  expect([first, second]).toEqual([1, 2])
  stopSecond()
  stopFirst() // the session's subscriber set is gone by now
  publishShownSubTab('shown-stop', 'conversation', 'overview')
  expect([first, second]).toEqual([1, 2])
})

it('activating the Git view clicks the tab that is not already selected', () => {
  shellDom(['Chat', 'Git'], 'Chat')
  expect(activateGitTab('Git')).toBe(true)
  expect(clicks).toEqual(['Git'])
})

it('activating the Git view that is already selected is a no-op', () => {
  shellDom(['Chat', 'Git'], 'Git')
  expect(activateGitTab('Git')).toBe(true)
  expect(clicks, 'the shell is already showing it').toEqual([])
})

it('a Git view behind the more-views menu is picked from the open menu', () => {
  shellDom(['Chat'], 'Chat', { more: true })
  moreTrigger().setAttribute('aria-expanded', 'true')
  document.body.insertAdjacentHTML('beforeend', '<div role="menu"><button role="menuitem">Git</button></div>')
  expect(activateGitTab('Git')).toBe(true)
  expect(clicks, 'an already-open menu is not re-toggled').toEqual(['Git'])
})

it('the more-views menu is opened and then polled until the item renders', () => {
  const frames: FrameRequestCallback[] = []
  const real = globalThis.requestAnimationFrame
  globalThis.requestAnimationFrame = (callback) => { frames.push(callback); return frames.length }
  try {
    shellDom(['Chat'], 'Chat', { more: true })
    expect(activateGitTab('Git')).toBe(true)
    expect(clicks, 'the trigger opens the menu').toEqual(['more'])
    expect(frames.length, 'the item is polled for, because the menu is portaled').toBe(1)
    frames.shift()!(0)
    expect(frames.length, 'nothing rendered yet, so another frame is awaited').toBe(1)
    document.body.insertAdjacentHTML('beforeend', '<div role="menu"><button role="menuitem">Git</button></div>')
    frames.shift()!(0)
    expect(clicks).toEqual(['more', 'Git'])
    expect(frames.length, 'the poll stops once the item is clicked').toBe(0)
  } finally {
    globalThis.requestAnimationFrame = real
  }
})

it('the more-views poll gives up when the item never renders', () => {
  const frames: FrameRequestCallback[] = []
  const real = globalThis.requestAnimationFrame
  globalThis.requestAnimationFrame = (callback) => { frames.push(callback); return frames.length }
  try {
    shellDom(['Chat'], 'Chat', { more: true })
    expect(activateGitTab('Git')).toBe(true)
    for (let frame = 0; frame < 40 && frames.length > 0; frame++) frames.shift()!(0)
    expect(clicks, 'a menu that never offers the view clicks nothing more').toEqual(['more'])
    expect(frames.length, 'the poll is bounded, not an endless frame loop').toBe(0)
  } finally {
    globalThis.requestAnimationFrame = real
  }
})

it('isGitTabActive reports the tab row state when the Git tab is in the row', () => {
  shellDom(['Chat', 'Git'], 'Git')
  expect(isGitTabActive('Git')).toBe(true)
  shellDom(['Chat', 'Git'], 'Chat')
  expect(isGitTabActive('Git')).toBe(false)
})

it('a Git view behind the more-views menu is active only while the conversation panel is mounted', () => {
  shellDom(['Chat'], 'Chat', { more: true })
  expect(isGitTabActive('Git'), 'a folded tab has no state on screen').toBe(false)
  document.querySelector('[data-phase]')!.insertAdjacentHTML('beforeend', '<div class="gp-panel" data-gp-host="conversation"></div>')
  expect(isGitTabActive('Git'), 'the mounted panel answers for the folded tab').toBe(true)
})

it('without a tab row or a menu there is no shell view to toggle', () => {
  document.body.innerHTML = '<div class="bare"></div>'
  expect(isGitTabActive('Git')).toBe(false)
  expect(activateGitTab('Git')).toBe(false)
})

it('a menu trigger inside the tab list is not the more-views trigger', () => {
  document.body.innerHTML = '<div data-conversation-tabs>'
    + '<button role="tab" aria-selected="true">Chat</button>'
    + '<button aria-haspopup="menu">in-list</button>'
    + '</div>'
  expect(isGitTabActive('Git'), 'the row has no folded views').toBe(false)
  expect(activateGitTab('Git')).toBe(false)
})

it('the pane markers scope the tab row to the caller of a multi-pane shell', () => {
  document.body.innerHTML = '<div data-slot="main.conversation"><div data-conversation-tabs>'
    + '<button role="tab" aria-selected="false">Git</button></div></div>'
    + '<div data-conversation-tabs><button role="tab" aria-selected="true">Git</button></div>'
  const pane = document.querySelector('[data-slot="main.conversation"]')!
  expect(isGitTabActive('Git', pane), 'the other pane is the one showing Git').toBe(false)
  expect(activateGitTab('Git', pane)).toBe(true)
  expect(clicks).toEqual(['Git'])
})

it('an older shell without pane markers is scoped by the nearest tab-row ancestor', () => {
  document.body.innerHTML = '<div id="pane"><button id="origin">pill</button><div data-conversation-tabs>'
    + '<button role="tab" aria-selected="false">Git</button></div></div>'
    + '<div data-conversation-tabs><button role="tab" aria-selected="true">Git</button></div>'
  const origin = document.getElementById('origin')
  expect(isGitTabActive('Git', origin), 'another pane is showing Git').toBe(false)
  expect(activateGitTab('Git', origin)).toBe(true)
  expect(clicks).toEqual(['Git'])
})

it('the sidebar pane marker scopes a pill inside the embedded chat', () => {
  document.body.innerHTML = '<div data-sidebar-chat><div data-conversation-tabs>'
    + '<button role="tab" aria-selected="true">Git</button></div></div>'
  const pane = document.querySelector('[data-sidebar-chat]')!
  expect(isGitTabActive('Git', pane)).toBe(true)
})

it('returnToConversation selects the first non-Git view tab', () => {
  shellDom(['Chat', 'Git'], 'Git')
  expect(returnToConversation('Git')).toBe(true)
  expect(clicks).toEqual(['Chat'])
})

it('returning to the conversation it is already showing is a no-op', () => {
  shellDom(['Chat', 'Git'], 'Chat')
  expect(returnToConversation('Git')).toBe(true)
  expect(clicks).toEqual([])
})

it('a shell whose only view is Git has nowhere to return to', () => {
  shellDom(['Git'], 'Git')
  expect(returnToConversation('Git')).toBe(false)
})

it('every DOM entry point is inert where there is no document', () => {
  vi.stubGlobal('document', undefined)
  try {
    expect(activateGitTab('Git')).toBe(false)
    expect(isGitTabActive('Git')).toBe(false)
    expect(returnToConversation('Git')).toBe(false)
  } finally {
    vi.unstubAllGlobals()
  }
})
