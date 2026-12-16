// @vitest-environment jsdom
/**
 * Click-to-copy feedback for a path control.
 *
 * The hook owns one promise: what the user sees belongs to the file they are
 * looking at now. So the outcome is stored with the path it was produced for
 * and derived on render (a switch can never paint the previous file's
 * confirmation for a frame), a write that resolves after the user moved on is
 * dropped, and the confirmation decays on its own after 1.6 s.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook } from '@testing-library/react'
import { useCopyFeedback } from '../src/client/copy-feedback.ts'

const calls = vi.hoisted(() => ({
  writes: [] as Array<{ text: string; settle: (ok: boolean) => void }>,
}))

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  writeClipboard: (text: string) => new Promise<boolean>((resolve) => {
    calls.writes.push({ text, settle: resolve })
  }),
}))

/** Settle the most recent clipboard write and let the hook observe it. */
async function settle(ok: boolean): Promise<void> {
  const write = calls.writes.at(-1)
  if (write === undefined) throw new Error('no clipboard write was issued')
  await act(async () => { write.settle(ok) })
}

const mount = (path: string | null) =>
  renderHook((props: { path: string | null }) => useCopyFeedback(props.path), { initialProps: { path } })

beforeEach(() => {
  calls.writes.length = 0
  vi.useFakeTimers()
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('useCopyFeedback', () => {
  it('starts idle and writes the watched path', async () => {
    const hook = mount('/repo/a.txt')
    expect(hook.result.current.feedback).toBe('idle')
    act(() => { hook.result.current.copy() })
    expect(calls.writes.map(w => w.text)).toEqual(['/repo/a.txt'])
  })

  it('confirms an accepted write, then decays back to idle', async () => {
    const hook = mount('/repo/a.txt')
    act(() => { hook.result.current.copy() })
    await settle(true)
    expect(hook.result.current.feedback).toBe('copied')

    act(() => { vi.advanceTimersByTime(1600) })
    expect(hook.result.current.feedback, 'the confirmation is a hint, not a state').toBe('idle')
  })

  it('reports a refused write as an error rather than as success', async () => {
    const hook = mount('/repo/a.txt')
    act(() => { hook.result.current.copy() })
    await settle(false)
    expect(hook.result.current.feedback).toBe('error')
  })

  it('writes a caller-supplied string that still identifies the watched entry', async () => {
    const hook = mount('/repo/a.txt')
    act(() => { hook.result.current.copy('/abs/repo/a.txt') })
    expect(calls.writes.map(w => w.text), 'the properties dialog copies the absolute path').toEqual(['/abs/repo/a.txt'])
    await settle(true)
    expect(hook.result.current.feedback).toBe('copied')
  })

  it('does nothing for a control with no entry to copy', () => {
    const hook = mount(null)
    act(() => { hook.result.current.copy() })
    expect(calls.writes, 'a null path has no payload to write').toEqual([])
  })

  it('restarts the decay for a second copy', async () => {
    const hook = mount('/repo/a.txt')
    act(() => { hook.result.current.copy() })
    await settle(true)
    act(() => { vi.advanceTimersByTime(1000) })
    act(() => { hook.result.current.copy() })
    await settle(true)
    act(() => { vi.advanceTimersByTime(1000) })
    expect(hook.result.current.feedback, 'the second confirmation restarts its own period').toBe('copied')
    act(() => { vi.advanceTimersByTime(600) })
    expect(hook.result.current.feedback).toBe('idle')
  })

  it('drops a write that resolves after the user moved to another path', async () => {
    const hook = mount('/repo/a.txt')
    act(() => { hook.result.current.copy() })
    hook.rerender({ path: '/repo/b.txt' })
    expect(hook.result.current.feedback, 'the previous file\'s outcome is never painted for this one').toBe('idle')

    await settle(true)
    expect(hook.result.current.feedback, 'a late write cannot confirm the file the user left').toBe('idle')
  })

  it('clears a shown confirmation the moment the path changes', async () => {
    const hook = mount('/repo/a.txt')
    act(() => { hook.result.current.copy() })
    await settle(true)
    expect(hook.result.current.feedback).toBe('copied')

    hook.rerender({ path: '/repo/b.txt' })
    expect(hook.result.current.feedback).toBe('idle')
    hook.rerender({ path: '/repo/a.txt' })
    expect(hook.result.current.feedback, 'returning to the file does not resurrect the confirmation').toBe('idle')
  })

  it('cancels the pending decay when the control unmounts', async () => {
    const hook = mount('/repo/a.txt')
    act(() => { hook.result.current.copy() })
    await settle(true)
    hook.unmount()
    expect(() => { act(() => { vi.advanceTimersByTime(1600) }) }, 'a stale timer must not fire into an unmounted control').not.toThrow()
  })
})
