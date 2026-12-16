/**
 * The client's small pure formatters and element builders: relative and
 * absolute time, the last path segment, repository-tip text, the segmented
 * control's button row, the inert attribute for the React in use, and the
 * review glyph's fallback.
 *
 * Every one of these is a rule a caller depends on rather than a pass-through:
 * an unparseable timestamp must render as nothing instead of "NaN", a future
 * timestamp must not read as "-3m ago", the inert attribute must be the shape
 * the running React understands (a string on 18, a boolean on 19), and the
 * review entry must still have a glyph on a shell that does not export the
 * platform's own.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

import { timeAgo, absoluteTime, absoluteDateTime } from '../src/client/time.ts'
import { baseName } from '../src/client/path-name.ts'
import { repoTipText } from '../src/client/repo-tip.ts'
import { segButtons } from '../src/client/seg.ts'
import { inertAttr } from '../src/client/inert.ts'
import { REVIEW_GLYPH } from '../src/client/review-glyph.ts'
import type { GitKey } from '../src/client/locales.ts'

/** A dictionary stand-in: the key plus the params it was called with. */
const t = (key: GitKey, params?: Record<string, string | number>): string =>
  params === undefined ? key : `${key}(${JSON.stringify(params)})`

/** A fixed "now" (2024-06-01T12:00:00Z) so no assertion depends on the clock. */
const NOW = Date.parse('2024-06-01T12:00:00.000Z')
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

describe('timeAgo', () => {
  it('renders nothing for a missing or unparseable timestamp', () => {
    expect(timeAgo(null, NOW, t)).toBe('')
    expect(timeAgo('not a date', NOW, t)).toBe('')
    expect(timeAgo(Number.NaN, NOW, t)).toBe('')
  })

  it('picks the unit by elapsed time, not by rounding', () => {
    expect(timeAgo(NOW, NOW, t)).toBe('time.justNow')
    expect(timeAgo(NOW - 59_999, NOW, t), 'under a minute is still "just now"').toBe('time.justNow')
    expect(timeAgo(NOW - MINUTE, NOW, t)).toBe('time.minutesAgo({"n":1})')
    expect(timeAgo(NOW - 59 * MINUTE, NOW, t)).toBe('time.minutesAgo({"n":59})')
    expect(timeAgo(NOW - HOUR, NOW, t), 'a full hour is no longer minutes').toBe('time.hoursAgo({"n":1})')
    expect(timeAgo(NOW - 23 * HOUR, NOW, t)).toBe('time.hoursAgo({"n":23})')
    expect(timeAgo(NOW - DAY, NOW, t)).toBe('time.daysAgo({"n":1})')
    expect(timeAgo(NOW - 9 * DAY, NOW, t)).toBe('time.daysAgo({"n":9})')
  })

  it('accepts an epoch millisecond number as well as an ISO string', () => {
    expect(timeAgo(NOW - 2 * HOUR, NOW, t)).toBe(timeAgo(new Date(NOW - 2 * HOUR).toISOString(), NOW, t))
  })

  it('clamps a clock skew to "just now" rather than reporting a negative age', () => {
    // A commit timestamp ahead of the local clock is a skew, not the future:
    // "-4m ago" would be a bug the user cannot act on.
    expect(timeAgo(NOW + 4 * MINUTE, NOW, t)).toBe('time.justNow')
  })
})

describe('absoluteTime / absoluteDateTime', () => {
  it('renders nothing for a missing or unparseable timestamp', () => {
    expect(absoluteTime(null)).toBe('')
    expect(absoluteTime('nonsense')).toBe('')
    expect(absoluteDateTime(null)).toBe('')
    expect(absoluteDateTime('nonsense')).toBe('')
  })

  it('renders zero-padded local time, with seconds only for the detail form', () => {
    const d = new Date(2024, 0, 5, 9, 7, 3)
    const pad = (n: number): string => String(n).padStart(2, '0')
    const head = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
    expect(absoluteTime(d.getTime())).toBe(`${head} ${pad(d.getHours())}:${pad(d.getMinutes())}`)
    expect(absoluteTime(d.toISOString())).toBe(`${head} ${pad(d.getHours())}:${pad(d.getMinutes())}`)
    expect(absoluteDateTime(d.getTime())).toBe(`${head} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`)
    expect(absoluteDateTime(d.toISOString())).toBe(`${head} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`)
  })
})

describe('baseName', () => {
  it('takes the last segment of a POSIX or Windows path', () => {
    expect(baseName('/Users/me/repo/README.md')).toBe('README.md')
    expect(baseName('C:\\Users\\me\\repo\\README.md')).toBe('README.md')
    expect(baseName('/Users/me/repo/')).toBe('')
    expect(baseName('/')).toBe('')
  })

  it('leaves a bare name alone', () => {
    expect(baseName('README.md')).toBe('README.md')
    expect(baseName('')).toBe('')
  })
})

describe('repoTipText', () => {
  it('joins the row facts one per line', () => {
    expect(repoTipText([
      { kind: 'branch', text: 'branch: main' },
      { kind: 'path', text: 'ahead 2' },
    ])).toBe('branch: main\nahead 2')
  })

  it('renders an empty tooltip for a row with no facts', () => {
    expect(repoTipText([])).toBe('')
  })
})

describe('segButtons', () => {
  const items = ['a', 'b', 'c'] as const

  it('marks the selected option both visually and programmatically', () => {
    const buttons = segButtons(items, 'b', () => {}, value => value.toUpperCase())
    expect(buttons).toHaveLength(3)
    expect(buttons.map(b => b.props.className)).toEqual([
      'gp-seg__btn', 'gp-seg__btn gp-seg__btn--active', 'gp-seg__btn',
    ])
    expect(buttons.map(b => b.props['aria-pressed'])).toEqual([false, true, false])
    expect(buttons.map(b => b.key)).toEqual(['a', 'b', 'c'])
    expect(buttons.every(b => b.props.type === 'button')).toBe(true)
  })

  it('labels each button from the caller and reports picks by value', () => {
    const picked: string[] = []
    const buttons = segButtons(items, 'a', (value) => { picked.push(value) }, value => value.toUpperCase())
    expect(buttons.map(b => b.props.children)).toEqual(['A', 'B', 'C'])
    buttons[2]!.props.onClick()
    expect(picked).toEqual(['c'])
  })

  it('disables every button together when asked', () => {
    const enabled = segButtons(items, 'a', () => {}, v => v)
    expect(enabled.every(b => 'disabled' in b.props)).toBe(false)
    const disabled = segButtons(items, 'a', () => {}, v => v, true)
    expect(disabled.every(b => b.props.disabled === true)).toBe(true)
  })
})

describe('inertAttr', () => {
  afterEach(() => { vi.doUnmock('react'); vi.resetModules() })

  it('spreads nothing while the element stays interactive', () => {
    expect(inertAttr(false)).toEqual({})
  })

  it('uses the attribute form the running React understands', async () => {
    // React 18 forwards an unknown attribute and wants a string; React 19
    // recognizes a boolean one. The module picks at import time, so each case
    // loads it against the React version it is asserting about.
    vi.resetModules()
    vi.doMock('react', () => ({ version: '19.0.3' }))
    const react19 = await import('../src/client/inert.ts')
    expect(react19.inertAttr(true), 'React 19 takes the boolean').toEqual({ inert: true })
    expect(react19.inertAttr(false)).toEqual({})

    vi.doUnmock('react')
    vi.resetModules()
    vi.doMock('react', () => ({ version: '18.3.1' }))
    const react18 = await import('../src/client/inert.ts')
    expect(react18.inertAttr(true), 'React 18 takes the empty string').toEqual({ inert: '' })
  })
})

describe('REVIEW_GLYPH', () => {
  afterEach(() => { vi.doUnmock('@deepseek-ai/dsh-client-ui-primitives'); vi.resetModules() })

  it('wears the platform glyph where the shell exports one', () => {
    expect(typeof REVIEW_GLYPH).toBe('function')
  })

  it('falls back to the local files +/- mark without a platform export', async () => {
    // Glyph exports and the optional review service are independent: a shell
    // that exports no "Local changes" mark still has to draw the entry.
    vi.resetModules()
    vi.doMock('@deepseek-ai/dsh-client-ui-primitives', () => ({ IconFilesDiffOutlineRegular: undefined }))
    const { REVIEW_GLYPH: fallback } = await import('../src/client/review-glyph.ts')
    const { ReviewFallbackIcon } = await import('../src/client/icons.tsx')
    expect(fallback).toBe(ReviewFallbackIcon)
  })
})
