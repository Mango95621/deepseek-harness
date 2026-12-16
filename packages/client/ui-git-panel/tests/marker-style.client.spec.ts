/**
 * The input-bar marker's appearance (issue #165).
 *
 * Two pieces are pure and worth pinning without a browser: the preference
 * decoder (three callers read it from three different shapes, and one of them
 * may be an older host with only the boolean) and the shown-sub-tab store that
 * picks the text marker's glyph.
 */
import { expect, it } from 'vitest'

import {
  MARKER_STYLES, isMarkerStyle, isTextMarker, readMarkerStyle,
  publishShownSubTab, clearShownSubTab, shownSubTab, subscribeShownSubTab,
} from '../src/client/testkit.ts'

it('the four appearances are the declared ones', () => {
  expect([...MARKER_STYLES]).toEqual(['off', 'pill', 'color', 'plain'])
  // One value list for both halves: the guard accepts exactly the declared set.
  for (const style of MARKER_STYLES) expect(isMarkerStyle(style)).toBe(true)
  for (const junk of [undefined, null, '', 'rainbow', 0, {}, ['pill']]) expect(isMarkerStyle(junk)).toBe(false)
  expect(isTextMarker('color')).toBe(true)
  expect(isTextMarker('plain')).toBe(true)
  expect(isTextMarker('pill')).toBe(false)
  expect(isTextMarker('off')).toBe(false)
})

it('a current host value passes through untouched', () => {
  for (const style of MARKER_STYLES) {
    expect(readMarkerStyle(style, true)).toBe(style)
    expect(readMarkerStyle(style, false), 'an explicit appearance outranks the old switch').toBe(style)
  }
})

it('a host from before #165 falls back to the old boolean', () => {
  expect(readMarkerStyle(undefined, false), 'a profile that turned the marker off stays off').toBe('off')
  expect(readMarkerStyle(undefined, true)).toBe('pill')
  expect(readMarkerStyle(undefined, undefined), 'a fresh profile keeps the capsule').toBe('pill')
})

it('an unknown value does not invent an appearance', () => {
  expect(readMarkerStyle('rainbow', true)).toBe('pill')
  expect(readMarkerStyle('rainbow', false), 'the legacy preference still decides').toBe('off')
  expect(readMarkerStyle(42, undefined)).toBe('pill')
  expect(readMarkerStyle({ get: () => 'off' }, undefined), 'volatile refs are the host schema\'s job, not the wire decoder\'s').toBe('pill')
})

it('the shown sub-tab follows the mount surface whose page changed', () => {
  // Owners are mount surfaces, not component instances: a tab switch remounts
  // the panel, and a fresh instance must not take the marker back onto the page
  // it happened to open on.
  const session = 's-shown'
  expect(shownSubTab(session)).toBe(null)

  publishShownSubTab(session, 'conversation', 'overview')
  expect(shownSubTab(session)).toBe('overview')

  publishShownSubTab(session, 'sidebar', 'files')
  expect(shownSubTab(session), 'the newest page wins').toBe('files')

  // The same surface re-publishing the page it already showed — a re-render, or
  // a remount on the page it left — is not news.
  publishShownSubTab(session, 'conversation', 'overview')
  expect(shownSubTab(session), 'a remount on the same page does not steal the marker').toBe('files')

  // Driving that surface to another page does.
  publishShownSubTab(session, 'conversation', 'changes')
  expect(shownSubTab(session)).toBe('changes')
})

it('the shown sub-tab notifies subscribers and hands over on unmount', () => {
  const session = 's-notify'
  const a = 'conversation'
  const b = 'sidebar'
  let calls = 0
  const off = subscribeShownSubTab(session, () => { calls++ })

  publishShownSubTab(session, a, 'overview')
  expect(calls).toBe(1)
  publishShownSubTab(session, a, 'overview')
  expect(calls, 'an unchanged value does not notify').toBe(1)

  publishShownSubTab(session, b, 'files')
  expect(calls).toBe(2)
  clearShownSubTab(session, b)
  expect(shownSubTab(session), 'the remaining panel keeps the marker').toBe('overview')
  expect(calls).toBe(3)

  // Clearing an owner that is not the current one leaves the record alone.
  clearShownSubTab(session, b)
  expect(calls).toBe(3)
  clearShownSubTab(session, a)
  expect(shownSubTab(session)).toBe(null)
  expect(calls).toBe(4)

  off()
  publishShownSubTab(session, a, 'changes')
  expect(calls, 'an unsubscribed listener is not called').toBe(4)
})
