// @vitest-environment jsdom
/**
 * useTimeColumnWidth: the measured width of the history list's relative-time
 * track.
 *
 * The column must fit the longest label the active locale can print, in the font
 * the date cell inherits, so these cases pin what the hook is responsible for:
 * the width comes from measuring the locale's own labels (in the element's font,
 * at the unzoomed size the grid track is written in), every reason the
 * measurement cannot be trusted — no scroller, no 2d context, no inherited font,
 * a font string the canvas rejects, a locale with nothing to measure — keeps the
 * widest track rather than collapsing the column, and the measurement is redone
 * when the scroller remounts.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook } from '@testing-library/react'
import { useTimeColumnWidth } from '../src/client/use-time-column.ts'
import { fitTimeColumnWidth, TIME_COLUMN_MAX, TIME_COLUMN_MIN, TIME_FONT_PX, timeColumnLabels } from '../src/client/time-column.ts'
import type { GitKey } from '../src/client/locales.ts'

type T = (key: GitKey, params?: Record<string, string | number>) => string

/** A locale whose labels are long enough to be told apart from the fallback. */
const labels: T = (key, params) => params === undefined ? key : `${key}#${String(params.n)}`

/** A locale that prints nothing: there is no label to size the track from. */
const silent: T = () => ''

/**
 * The canvas members the hook uses. A font string the canvas cannot parse is
 * dropped silently by the platform, which is why the hook reads it back.
 */
class FakeContext {
  font = ''
  readonly measured: string[] = []
  constructor (private readonly perChar: number) {}
  measureText (text: string): { width: number } {
    this.measured.push(text)
    return { width: text.length * this.perChar }
  }
}

/** Stand-in for a canvas that refuses the font string: it reports its default. */
class RejectingContext {
  constructor (private readonly reported: string) {}
  get font (): string { return this.reported }
  set font (_value: string) { /* the platform drops a font string it cannot parse */ }
  measureText (text: string): { width: number } { return { width: text.length * 4 } }
}

const asContext = (context: object): CanvasRenderingContext2D => context as CanvasRenderingContext2D

/** Give every created canvas the same 2d context. */
function stubCanvas (context: CanvasRenderingContext2D | null): void {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => context)
}

/** The scroller whose computed font the date cell inherits. */
function scroller (): HTMLElement {
  const el = document.createElement('div')
  document.body.append(el)
  return el
}

const mountWidth = (t: T, el: HTMLElement | null) =>
  renderHook(({ listEl }: { listEl: HTMLElement | null }) => useTimeColumnWidth(t, listEl), { initialProps: { listEl: el } })

afterEach(() => {
  cleanup()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

describe('useTimeColumnWidth measurement', () => {
  it('keeps the widest track while there is no history list to measure', () => {
    stubCanvas(asContext(new FakeContext(4)))
    vi.spyOn(window, 'getComputedStyle').mockReturnValue({ fontFamily: 'Inter' } as CSSStyleDeclaration)
    const { result } = mountWidth(labels, null)
    expect(result.current).toBe(TIME_COLUMN_MAX)
  })

  it('sizes the track from the locale\'s labels in the cell\'s own font', () => {
    const context = new FakeContext(4)
    stubCanvas(asContext(context))
    vi.spyOn(window, 'getComputedStyle').mockReturnValue({ fontFamily: 'Inter, sans-serif' } as CSSStyleDeclaration)
    const list = scroller()
    const { result } = mountWidth(labels, list)
    const expected = fitTimeColumnWidth(timeColumnLabels(labels), text => text.length * 4)
    // A width strictly between the floor and the ceiling is what proves the
    // published number was measured rather than defaulted.
    expect(expected).toBeGreaterThan(TIME_COLUMN_MIN)
    expect(expected).toBeLessThan(TIME_COLUMN_MAX)
    expect(result.current).toBe(expected)
    expect(context.font, 'the canvas must be set to the cell\'s inherited font').toBe(`${TIME_FONT_PX}px Inter, sans-serif`)
    expect(context.measured).toEqual(timeColumnLabels(labels))
  })

  it('clamps a short locale up to the column floor', () => {
    stubCanvas(asContext(new FakeContext(0.1)))
    vi.spyOn(window, 'getComputedStyle').mockReturnValue({ fontFamily: 'Inter' } as CSSStyleDeclaration)
    const { result } = mountWidth(labels, scroller())
    expect(result.current).toBe(TIME_COLUMN_MIN)
  })

  it('clamps a long locale down to the column ceiling', () => {
    stubCanvas(asContext(new FakeContext(40)))
    vi.spyOn(window, 'getComputedStyle').mockReturnValue({ fontFamily: 'Inter' } as CSSStyleDeclaration)
    expect(mountWidth(labels, scroller()).result.current).toBe(TIME_COLUMN_MAX)
  })

  it('measures with the unzoomed CSS size, whatever the panel\'s zoom is', () => {
    // The canvas reports unzoomed pixels and the grid track is written in them,
    // so the panel's font step must not enter the request.
    const context = new FakeContext(4)
    stubCanvas(asContext(context))
    vi.spyOn(window, 'getComputedStyle').mockReturnValue({ fontFamily: 'Inter' } as CSSStyleDeclaration)
    mountWidth(labels, scroller())
    expect(context.font.endsWith(`${TIME_FONT_PX}px Inter`)).toBe(true)
  })
})

describe('useTimeColumnWidth fallbacks', () => {
  it('keeps the widest track when the platform offers no 2d context', () => {
    stubCanvas(null)
    vi.spyOn(window, 'getComputedStyle').mockReturnValue({ fontFamily: 'Inter' } as CSSStyleDeclaration)
    expect(mountWidth(labels, scroller()).result.current).toBe(TIME_COLUMN_MAX)
  })

  it('keeps the widest track when the element names no font family', () => {
    stubCanvas(asContext(new FakeContext(4)))
    vi.spyOn(window, 'getComputedStyle').mockReturnValue({ fontFamily: '' } as CSSStyleDeclaration)
    expect(mountWidth(labels, scroller()).result.current).toBe(TIME_COLUMN_MAX)
  })

  it('keeps the widest track when the canvas rejects the font string', () => {
    stubCanvas(asContext(new RejectingContext('')))
    vi.spyOn(window, 'getComputedStyle').mockReturnValue({ fontFamily: '404Font' } as CSSStyleDeclaration)
    expect(mountWidth(labels, scroller()).result.current).toBe(TIME_COLUMN_MAX)
  })

  it('keeps the widest track when the canvas keeps its default font', () => {
    stubCanvas(asContext(new RejectingContext('10px sans-serif')))
    vi.spyOn(window, 'getComputedStyle').mockReturnValue({ fontFamily: '404Font' } as CSSStyleDeclaration)
    expect(mountWidth(labels, scroller()).result.current).toBe(TIME_COLUMN_MAX)
  })

  it('keeps the widest track when the locale prints no label at all', () => {
    // Every label is the empty string, so no measurement can be > 0 and the
    // column keeps the width it had instead of collapsing to its floor.
    const context = new FakeContext(4)
    stubCanvas(asContext(context))
    vi.spyOn(window, 'getComputedStyle').mockReturnValue({ fontFamily: 'Inter' } as CSSStyleDeclaration)
    const { result } = mountWidth(silent, scroller())
    expect(result.current).toBe(TIME_COLUMN_MAX)
    expect(context.measured).toEqual(['', '', '', ''])
  })
})

describe('useTimeColumnWidth remount', () => {
  it('re-measures when the history list comes back', () => {
    // A compact pane swap unmounts the scroller and mounts it again, possibly
    // after a language switch the panel never saw: the new element is the signal.
    const context = new FakeContext(4)
    stubCanvas(asContext(context))
    vi.spyOn(window, 'getComputedStyle').mockReturnValue({ fontFamily: 'Inter' } as CSSStyleDeclaration)
    const { result, rerender } = mountWidth(labels, null)
    expect(result.current).toBe(TIME_COLUMN_MAX)
    rerender({ listEl: scroller() })
    expect(result.current).toBe(fitTimeColumnWidth(timeColumnLabels(labels), text => text.length * 4))
  })

  it('measures again for a locale whose labels changed', () => {
    stubCanvas(asContext(new FakeContext(4)))
    vi.spyOn(window, 'getComputedStyle').mockReturnValue({ fontFamily: 'Inter' } as CSSStyleDeclaration)
    const list = scroller()
    let language: T = labels
    const { result, rerender } = renderHook(() => useTimeColumnWidth(language, list))
    expect(result.current).toBe(fitTimeColumnWidth(timeColumnLabels(labels), text => text.length * 4))
    language = (key, params) => params === undefined ? key : `${key}#${String(params.n)}!`
    act(() => { rerender() })
    expect(result.current).toBe(fitTimeColumnWidth(timeColumnLabels(language), text => text.length * 4))
  })
})
