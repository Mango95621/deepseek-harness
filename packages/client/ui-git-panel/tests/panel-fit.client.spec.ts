/**
 * isCramped: the combined width+height gate for height-saving UI, and
 * panelMode: which of the three pane arrangements the box gets.
 *
 * The panel trades content away (the commit editor folds, the change timestamps
 * are dropped) only when both axes are scarce. Width alone decides the layout
 * mode; height alone never triggers anything. These cases pin that separation —
 * a squeezed desktop column and a large phone must keep the full UI, which is
 * the whole point of judging both dimensions together.
 */
import { expect, it } from 'vitest'

import { isCramped, isPhoneScreen, panelMode, COMPACT_BP, PHONE_SCREEN_BP, SHORT_BP, SIDEBAR_WIDE_BP, STACKED_TIGHT_BP } from '../src/client/testkit.ts'
import type { PanelLayout, PanelMode } from '../src/client/panel-fit.ts'

const layout = (compact: boolean, short: boolean, width = 900, phone?: boolean): PanelLayout =>
  ({ compact, short, width, ...(phone === undefined ? {} : { phone }) })

it('cramped only when the panel is narrow and short at the same time', () => {
  expect(isCramped(layout(true, true))).toBe(true)
  expect(isCramped(layout(true, false)), 'narrow but tall keeps the full UI').toBe(false)
  expect(isCramped(layout(false, true)), 'short but wide keeps the full UI').toBe(false)
  expect(isCramped(layout(false, false))).toBe(false)
})

it('a desktop column squeezed by a sidebar is narrow yet tall: not cramped', () => {
  // 400px wide (compact) in a 900px-tall panel: the case this rule exists for.
  expect(isCramped(layout(400 <= COMPACT_BP, 900 <= SHORT_BP))).toBe(false)
})

it('a landscape phone window is narrow and short: cramped', () => {
  // 390px wide, 420px tall panel: genuinely no room, so the fold is correct.
  expect(isCramped(layout(390 <= COMPACT_BP, 420 <= SHORT_BP))).toBe(true)
})

it('a portrait phone panel is narrow but tall enough to keep the editor', () => {
  // 390x690 panel: the change list can afford the editor and the timestamps.
  expect(isCramped(layout(390 <= COMPACT_BP, 690 <= SHORT_BP))).toBe(false)
})

it('a wide desktop panel is never cramped, however short', () => {
  expect(isCramped(layout(1200 <= COMPACT_BP, 300 <= SHORT_BP)), 'the wide layout has its own structure').toBe(false)
})

it('the breakpoints keep the documented relationship', () => {
  // Both are container measures and both are positive; the exact values are a
  // product decision, so only their ordering contract is pinned here.
  expect(COMPACT_BP > 0 && SHORT_BP > 0).toBeTruthy()
  expect(COMPACT_BP).toBe(620)
  expect(SHORT_BP).toBe(520)
  expect(SIDEBAR_WIDE_BP).toBe(760)
  expect(SIDEBAR_WIDE_BP > COMPACT_BP, 'the stacked→wide flip sits above the compact bar').toBeTruthy()
  expect(STACKED_TIGHT_BP).toBe(380)
  expect(STACKED_TIGHT_BP < 420, 'the default sidebar width keeps the full tab bar').toBeTruthy()
  expect(STACKED_TIGHT_BP > 320, 'a minimum-width (~320px) sidebar lands inside the tight mode').toBeTruthy()
})

it('panelMode: wide whenever the conversation panel has width', () => {
  expect(panelMode(layout(false, false, 900), 'conversation')).toBe('wide')
  expect(panelMode(layout(false, true, 900), 'conversation')).toBe('wide')
  expect(panelMode(layout(false, false, 700), 'conversation'), 'the sidebar threshold does not apply to conversations').toBe('wide')
  expect(panelMode(layout(true, false, 400), 'conversation')).toBe('compact')
  expect(panelMode(layout(true, true, 400), 'conversation')).toBe('compact')
})

it('panelMode: a tall narrow sidebar stacks instead of drilling', () => {
  expect(panelMode(layout(true, false, 420), 'sidebar')).toBe('stacked')
})

it('panelMode: narrow and short sidebar falls back to drill-in', () => {
  expect(panelMode(layout(true, true, 420), 'sidebar')).toBe('compact')
})

it('panelMode: a sidebar stays stacked until it clears SIDEBAR_WIDE_BP', () => {
  // The three-column layout only becomes comfortable above the raised bar;
  // at COMPACT_BP..SIDEBAR_WIDE_BP a sidebar keeps the stacked arrangement.
  expect(panelMode(layout(false, false, 700), 'sidebar')).toBe('stacked')
  expect(panelMode(layout(false, false, SIDEBAR_WIDE_BP), 'sidebar'), 'the threshold is exclusive').toBe('stacked')
  expect(panelMode(layout(false, false, SIDEBAR_WIDE_BP + 1), 'sidebar')).toBe('wide')
  expect(panelMode(layout(false, true, 900), 'sidebar'), 'width, not height, decides above the bar').toBe('wide')
})

it('panelMode: an unmeasured sidebar starts stacked, never flashes wide', () => {
  // width 0 = the first render before useLayoutEffect measures: the
  // three-column layout must not paint for a frame.
  expect(panelMode(layout(false, false, 0), 'sidebar')).toBe('stacked')
})

it('panelMode: the drill-in→stacked flip sits exactly at COMPACT_BP, and only height can still take it back', () => {
  // The caller derives `compact` from the measured width, so spell that out:
  // the boundary cases are the ones a refactor would get wrong.
  const at = (width: number, short: boolean): PanelMode => panelMode({ width, compact: width <= COMPACT_BP, short }, 'sidebar')
  expect(at(COMPACT_BP - 1, false), '619px, tall: merely narrow stacks').toBe('stacked')
  expect(at(COMPACT_BP - 1, true), '619px and short: both axes scarce → drill in').toBe('compact')
  expect(at(COMPACT_BP, false), '620px is still outside the wide bar').toBe('stacked')
  expect(at(COMPACT_BP, true), '620px and short: the compact bar is inclusive').toBe('compact')
  expect(at(COMPACT_BP + 1, false), '621px: past the bar but under 760 → stacked').toBe('stacked')
  expect(at(COMPACT_BP + 1, true), '621px and short still stacks — the two-band split absorbs a short window').toBe('stacked')
})

it('panelMode: 621–760 stacks for every height, short included', () => {
  const at = (width: number, short: boolean): PanelMode => panelMode({ width, compact: width <= COMPACT_BP, short }, 'sidebar')
  for (const width of [COMPACT_BP + 1, 690, SIDEBAR_WIDE_BP - 1]) {
    expect(at(width, false), `${width}px tall stays stacked`).toBe('stacked')
    expect(at(width, true), `${width}px short stays stacked too — height never flips this band`).toBe('stacked')
  }
  expect(at(SIDEBAR_WIDE_BP, true), '760px itself is still stacked — the bar is exclusive').toBe('stacked')
  expect(at(SIDEBAR_WIDE_BP + 1, true), 'above the bar width alone decides, height is moot').toBe('wide')
})

it('panelMode: a phone screen drills in on the sidebar too — stacked is desktop-only', () => {
  // The device screen, not the panel box, decides: a tall narrow sidebar on a
  // phone must drill in exactly like the conversation panel.
  expect(panelMode(layout(true, false, 402, true), 'sidebar'), 'tall narrow sidebar on a phone still drills in').toBe('compact')
  expect(panelMode(layout(true, true, 402, true), 'sidebar')).toBe('compact')
  // 600px: above the tight bar, under COMPACT_BP — the band where a desktop
  // sidebar would stack. A phone must drill in here instead.
  expect(panelMode(layout(true, false, 600, true), 'sidebar'), 'a phone never gets the two-band split').toBe('compact')
  // Past COMPACT_BP the phone follows the same width rule as everyone else: what
  // it never gets is the stacked arrangement, not the three columns.
  expect(panelMode(layout(false, false, 900, true), 'sidebar'), 'a wide box is three columns even on a phone — only stacked is withheld').toBe('wide')
})

it('panelMode: an unmeasured phone panel drills in instead of flashing three columns', () => {
  // keepMounted sidebar panes stay mounted at 0×0 while another tab is selected.
  expect(panelMode(layout(false, false, 0, true), 'sidebar'), 'width 0 on a phone is compact, not wide').toBe('compact')
  expect(panelMode(layout(false, false, 0, true), 'conversation')).toBe('compact')
  expect(panelMode(layout(false, false, 0, false), 'sidebar'), 'a desktop sidebar keeps its width-0 stacked fallback').toBe('stacked')
})

it('isPhoneScreen: a phone-sized screen only counts with a coarse pointer', () => {
  expect(isPhoneScreen({ width: 390, height: 844 }, true), 'a portrait phone is a phone').toBe(true)
  expect(isPhoneScreen({ width: 844, height: 390 }, true), 'and stays one in landscape (shorter edge)').toBe(true)
  expect(isPhoneScreen({ width: 390, height: 844 }, false), 'a squeezed desktop window is not a phone').toBe(false)
  // The regression this predicate exists for: `screen` is reported in CSS px, so
  // an OS-scaled desktop lands under the bar on size alone.
  expect(isPhoneScreen({ width: 1093, height: 614 }, false), '1366×768 at 125% is a desktop (614 short edge)').toBe(false)
  expect(isPhoneScreen({ width: 1093, height: 614 }, true), 'a real touch device that size still counts').toBe(true)
  expect(isPhoneScreen({ width: 1024, height: 768 }, true), 'a tablet short edge (768) clears the bar').toBe(false)
  expect(isPhoneScreen({ width: 0, height: 0 }, true), 'an unreadable screen is not a phone').toBe(false)
})

it('panelMode: the same narrow sidebar stacks once the screen is desktop-sized', () => {
  expect(panelMode(layout(true, false, 402, false), 'sidebar')).toBe('stacked')
  expect(panelMode(layout(true, false, 402, undefined), 'sidebar'), 'an unknown screen keeps the desktop behavior').toBe('stacked')
})

it('the phone screen bar sits between the largest phone and the smallest tablet', () => {
  // Phones (landscape included) clear it; tablets (768 short edge) do not.
  expect(PHONE_SCREEN_BP).toBe(640)
  expect(PHONE_SCREEN_BP > 430, 'the largest phone short edge (430) is a phone').toBeTruthy()
  expect(PHONE_SCREEN_BP < 768, 'a tablet short edge (768) counts as desktop').toBeTruthy()
})
