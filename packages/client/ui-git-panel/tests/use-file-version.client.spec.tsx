// @vitest-environment jsdom
/**
 * useFileVersion: the commit dialog's version read as the file view and the
 * copy action drive it.
 *
 * The promises pinned here: the open view reads its target once and paints the
 * body with its size, a target the view has moved past neither paints nor
 * caches, re-entering the view reuses the loaded answer instead of asking
 * again, a failed read is retried by the next load, and copy writes the
 * complete body — reading it first when nothing is loaded — or reports which
 * version state made the copy impossible instead of writing a truncated body.
 */
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import type { GitPanelRemote } from '../src/client/rpc.ts'
import type { GitKey } from '../src/client/locales.ts'
import type { GitQueryRequest, GitQueryResponse, GitQueryResult } from '../src/client/types.ts'
import type { FileVersionTarget } from '../src/client/file-version.ts'
import { useFileVersion } from '../src/client/use-file-version.ts'

afterEach(cleanup)

type FileVersionResult = Extract<GitQueryResult, { kind: 'file-version' }>

/** One read the test settles by hand. */
interface Gate<T> {
  readonly promise: Promise<T>
  resolve(value: T): void
}

function deferred<T> (): Gate<T> {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((settle) => { resolve = settle })
  return { promise, resolve }
}

/** The host clipboard, recording every write the hook accepts. */
function stubClipboard (): { readonly writes: string[] } {
  const writes: string[] = []
  const descriptor = Object.getOwnPropertyDescriptor(window.navigator, 'clipboard')
  Object.defineProperty(window.navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async (text: string) => { writes.push(text) } },
  })
  onTestFinished(() => {
    if (descriptor === undefined) Reflect.deleteProperty(window.navigator, 'clipboard')
    else Object.defineProperty(window.navigator, 'clipboard', descriptor)
  })
  return { writes }
}

/** A remote whose reads the test scripts; no other method is reachable. */
function remoteOf (query: GitPanelRemote['query']): GitPanelRemote {
  const unused = async (): Promise<never> => { throw new Error('the version read only queries') }
  return { snapshot: unused, run: unused, query, suggest: unused, version: unused, openFile: unused, writeFile: unused }
}

/**
 * The query face with one hand-settled gate per call, so a reply lands exactly
 * when the test says — a target switch can then be staged mid-read.
 */
function scripted () {
  const pending: Array<{ readonly path: string; readonly gate: Gate<GitQueryResponse> }> = []
  const query = vi.fn((request: GitQueryRequest): Promise<GitQueryResponse> => {
    const gate = deferred<GitQueryResponse>()
    pending.push({ path: request.query.kind === 'file-version' ? request.query.path : '', gate })
    return gate.promise
  })
  const answer = (path: string, response: GitQueryResponse): void => {
    const index = pending.findIndex(entry => entry.path === path)
    if (index === -1) throw new Error(`nothing has read ${path} yet`)
    pending.splice(index, 1)[0]!.gate.resolve(response)
  }
  return { query, answer, remote: remoteOf(query) }
}

const ok = (value: FileVersionResult): GitQueryResponse => ({ ok: true, value })
const text = (content: string, size = content.length): FileVersionResult => ({ kind: 'file-version', path: 'a.ts', variant: 'text', content, size })

interface Props {
  readonly remote: GitPanelRemote
  readonly sessionId: string
  readonly target: FileVersionTarget | null
  readonly active: boolean
}

const mount = (initial: Props): ReturnType<typeof renderHook<ReturnType<typeof useFileVersion>, Props>> =>
  renderHook((props: Props) => useFileVersion(props.remote, props.sessionId, props.target, props.active), { initialProps: initial })

const targetA: FileVersionTarget = { path: 'a.ts', base: 'worktree' }
const targetB: FileVersionTarget = { path: 'b.ts', base: 'staged' }

/** Let every queued microtask — and the render it triggers — run. */
async function settle (): Promise<void> {
  await act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve() })
}

it('the open view reads its target once and paints the body with its size', async () => {
  const { query, answer, remote } = scripted()
  const { result } = mount({ remote, sessionId: 'sess', target: targetA, active: true })

  expect(query.mock.calls[0]?.[0], 'the read names the session and the full target').toEqual({
    sessionId: 'sess',
    query: { kind: 'file-version', path: 'a.ts', base: 'worktree' },
  })
  expect(result.current.state, 'nothing is painted before the answer').toEqual({ kind: 'idle' })

  answer('a.ts', ok(text('body\n')))
  await settle()
  expect(result.current.state, 'a text reply carries its body and size').toEqual({ kind: 'ready', content: 'body\n', size: 5 })
  expect(result.current.busy, 'a load is not a clipboard copy').toBe(false)
  expect(result.current.failure).toBe(null)
})

it('a closed view reads nothing until it opens, then reuses the loaded answer', async () => {
  const { query, answer, remote } = scripted()
  const props: Props = { remote, sessionId: 'sess', target: targetA, active: false }
  const { result, rerender } = mount(props)
  expect(query, 'a closed view never reaches the host').not.toHaveBeenCalled()

  act(() => { rerender({ ...props, active: true }) })
  answer('a.ts', ok(text('body\n')))
  await settle()
  expect(result.current.state).toEqual({ kind: 'ready', content: 'body\n', size: 5 })

  // Leaving and re-entering the file view is not a new read: the pipeline
  // answers from the body it already holds.
  act(() => { rerender({ ...props, active: false }) })
  act(() => { rerender({ ...props, active: true }) })
  await settle()
  expect(query, 're-entering the view does not refetch').toHaveBeenCalledTimes(1)
  expect(result.current.state, 'the loaded body is still on screen').toEqual({ kind: 'ready', content: 'body\n', size: 5 })
})

it('an explicit load retries a read that failed', async () => {
  const { query, answer, remote } = scripted()
  const { result } = mount({ remote, sessionId: 'sess', target: targetA, active: true })
  answer('a.ts', { ok: false, error: { code: 'git-unavailable' } })
  await settle()
  expect(result.current.state, 'a failed read shows as an error').toEqual({ kind: 'error' })

  act(() => { result.current.load() })
  expect(query, 'the retry asks the host again instead of serving the failure').toHaveBeenCalledTimes(2)
  answer('a.ts', ok(text('second\n', 7)))
  await settle()
  expect(result.current.state).toEqual({ kind: 'ready', content: 'second\n', size: 7 })
})

it('a reply for a target the view has left neither paints nor is cached', async () => {
  const { query, answer, remote } = scripted()
  const props: Props = { remote, sessionId: 'sess', target: targetA, active: true }
  const { result, rerender } = mount(props)

  act(() => { rerender({ ...props, target: targetB }) })
  expect(result.current.state, 'another target is not this target').toEqual({ kind: 'idle' })
  answer('a.ts', ok(text('left behind\n')))
  await settle()
  expect(result.current.state, 'the answer for the file the view left is dropped').toEqual({ kind: 'idle' })

  answer('b.ts', ok(text('the new file\n', 13)))
  await settle()
  expect(query, 'the target switch started its own read').toHaveBeenCalledTimes(2)
  expect(result.current.state).toEqual({ kind: 'ready', content: 'the new file\n', size: 13 })
})

it('copy writes the loaded body and reports it through the feedback', async () => {
  const writes = stubClipboard().writes
  const { answer, remote } = scripted()
  const { result } = mount({ remote, sessionId: 'sess', target: targetA, active: true })
  answer('a.ts', ok(text('body\n')))
  await settle()

  act(() => { result.current.copy() })
  await settle()
  expect(writes, 'the complete body reaches the clipboard').toEqual(['body\n'])
  expect(result.current.feedback, 'the control can confirm the write').toBe('copied')
  expect(result.current.failure, 'a written copy reports no version failure').toBe(null)
  expect(result.current.busy, 'the copy is no longer in flight').toBe(false)
})

it('copy reads the version first when the view never loaded it', async () => {
  const writes = stubClipboard().writes
  const { query, answer, remote } = scripted()
  const { result } = mount({ remote, sessionId: 'sess', target: targetA, active: false })

  act(() => { result.current.copy() })
  expect(result.current.busy, 'the copy is reported as in flight').toBe(true)
  expect(query, 'copying an unread version reads it first').toHaveBeenCalledTimes(1)

  answer('a.ts', ok(text('body\n')))
  await settle()
  expect(writes).toEqual(['body\n'])
  expect(result.current.busy).toBe(false)
})

it('a second copy while one is in flight is dropped', async () => {
  const writes = stubClipboard().writes
  const { query, answer, remote } = scripted()
  const { result } = mount({ remote, sessionId: 'sess', target: targetA, active: true })

  act(() => { result.current.copy() })
  expect(result.current.busy).toBe(true)
  act(() => { result.current.copy() })
  answer('a.ts', ok(text('body\n')))
  await settle()
  expect(query).toHaveBeenCalledTimes(1)
  expect(writes, 'the repeated press wrote once').toEqual(['body\n'])
})

it('a copy whose target was left meanwhile writes nothing', async () => {
  const writes = stubClipboard().writes
  const { answer, remote } = scripted()
  const props: Props = { remote, sessionId: 'sess', target: targetA, active: true }
  const { result, rerender } = mount(props)

  act(() => { result.current.copy() })
  act(() => { rerender({ ...props, target: targetB }) })
  answer('a.ts', ok(text('the file the user left\n')))
  await settle()
  expect(writes, 'a landed answer for another file is not written').toEqual([])
  expect(result.current.failure, 'leaving the target is not a copy failure').toBe(null)
  expect(result.current.feedback).toBe('idle')
})

it('copy reports the version state that made the body unavailable', async () => {
  const cases: ReadonlyArray<readonly [FileVersionResult, GitKey]> = [
    [{ kind: 'file-version', path: 'a.ts', variant: 'tooLarge', size: 11 * 1024 * 1024 }, 'diff.versionTooLarge'],
    [{ kind: 'file-version', path: 'a.ts', variant: 'binary', size: 4096 }, 'diff.versionBinary'],
    [{ kind: 'file-version', path: 'a.ts', variant: 'absent' }, 'diff.versionAbsent'],
    // A text reply with no body is an error, not an empty file to copy.
    [{ kind: 'file-version', path: 'a.ts', variant: 'text', size: 9 }, 'files.loadFailed'],
  ]
  const writes = stubClipboard().writes
  for (const [value, expected] of cases) {
    const { answer, remote } = scripted()
    const { result, unmount } = mount({ remote, sessionId: 'sess', target: targetA, active: false })
    act(() => { result.current.copy() })
    answer('a.ts', ok(value))
    await settle()
    expect(result.current.failure, `a ${value.variant} version names why it cannot be copied`).toBe(expected)
    unmount()
  }
  expect(writes, 'nothing typed in the failure cases reaches the clipboard').toEqual([])
})

it('a null target reads nothing, copies nothing and reports no failure', async () => {
  const writes = stubClipboard().writes
  const { query, remote } = scripted()
  const { result } = mount({ remote, sessionId: 'sess', target: null, active: true })

  act(() => { result.current.load() })
  act(() => { result.current.copy() })
  await settle()
  expect(query, 'there is no version to read').not.toHaveBeenCalled()
  expect(writes).toEqual([])
  expect(result.current.state, 'no target is an idle view').toEqual({ kind: 'idle' })
  expect(result.current.failure).toBe(null)
})
