// @vitest-environment jsdom
/**
 * useImageDiff: the second query stage behind an image comparison.
 *
 * The hook turns one target (path + base) into one `image-diff` query, keeps the
 * answer keyed by that target so a switch never paints the previous file's
 * pictures, and reports a failed read as a state the pane can render rather than
 * as a rejected promise. It is a second stage, so it obeys the same visibility
 * gate as the text diff: a hidden pane issues nothing.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, renderHook, waitFor } from '@testing-library/react'
import { useImageDiff } from '../src/client/image-diff-hook.ts'
import type { GitPanelRemote } from '../src/client/rpc.ts'
import type { DiffBase } from '../src/client/views/diff/diff-types.ts'
import type { GitQueryRequest, GitQueryResponse } from '../src/client/types.ts'

type ImageReply = Extract<Extract<GitQueryResponse, { ok: true }>['value'], { kind: 'image-diff' }>

const image = (path: string, extra: Partial<ImageReply> = {}): GitQueryResponse =>
  ({ ok: true, value: { kind: 'image-diff', path, mime: 'image/png', old: 'old', new: 'new', ...extra } })

interface Inputs {
  readonly sessionId?: string | undefined
  readonly path?: string | undefined
  readonly base?: DiffBase | undefined
  readonly commit?: string | undefined
  readonly rev?: string | undefined
  readonly visible?: boolean
}

/** A remote recording every query and answering from a script. */
function remoteOf (answer: (request: GitQueryRequest) => Promise<GitQueryResponse>): { remote: GitPanelRemote; asked: GitQueryRequest[] } {
  const asked: GitQueryRequest[] = []
  const unused = (): never => { throw new Error('the image stage only queries') }
  return {
    asked,
    remote: {
      snapshot: unused, run: unused, suggest: unused, version: unused, openFile: unused, writeFile: unused,
      query: (request) => { asked.push(request); return answer(request) },
    },
  }
}

/** Absent means the caller passed nothing; a present  is the case under test. */
const field = <K extends keyof Inputs>(inputs: Inputs, key: K, fallback: Inputs[K]): Inputs[K] => (key in inputs ? inputs[key] : fallback)

const mount = (remote: GitPanelRemote | undefined, inputs: Inputs) =>
  renderHook((props: { readonly inputs: Inputs }) => useImageDiff(
    remote,
    field(props.inputs, 'sessionId', 's1'),
    field(props.inputs, 'path', 'logo.png'),
    field(props.inputs, 'base', 'worktree'),
    props.inputs.commit,
    props.inputs.rev,
    field(props.inputs, 'visible', true) === true,
  ), { initialProps: { inputs } })

afterEach(() => { cleanup() })

describe('useImageDiff', () => {
  it('reads the working file against the index by default', async () => {
    const { remote, asked } = remoteOf(() => Promise.resolve(image('logo.png')))
    const { result } = mount(remote, {})
    await waitFor(() => { expect(result.current.kind).toBe('ready') })
    expect(asked).toEqual([{ sessionId: 's1', query: { kind: 'image-diff', path: 'logo.png', base: 'worktree' } }])
    expect(result.current.kind === 'ready' && result.current.res.mime).toBe('image/png')
  })

  it('reads the staged side against HEAD', async () => {
    const { remote, asked } = remoteOf(() => Promise.resolve(image('logo.png')))
    const { result } = mount(remote, { base: 'staged' })
    await waitFor(() => { expect(result.current.kind).toBe('ready') })
    expect(asked[0]?.query).toEqual({ kind: 'image-diff', path: 'logo.png', base: 'staged' })
  })

  it('names the commit when comparing against one', async () => {
    const { remote, asked } = remoteOf(() => Promise.resolve(image('logo.png')))
    const { result } = mount(remote, { base: 'commit', commit: 'abc1234' })
    await waitFor(() => { expect(result.current.kind).toBe('ready') })
    expect(asked[0]?.query).toEqual({ kind: 'image-diff', path: 'logo.png', base: 'commit', commit: 'abc1234' })
  })

  it('names the revision when comparing against one', async () => {
    const { remote, asked } = remoteOf(() => Promise.resolve(image('logo.png')))
    const { result } = mount(remote, { base: 'rev', rev: 'v1.0.0' })
    await waitFor(() => { expect(result.current.kind).toBe('ready') })
    expect(asked[0]?.query).toEqual({ kind: 'image-diff', path: 'logo.png', base: 'rev', rev: 'v1.0.0' })
  })

  it('reads the work tree when a commit or revision comparison names neither', async () => {
    const { remote, asked } = remoteOf(() => Promise.resolve(image('logo.png')))
    const { result } = mount(remote, { base: 'commit' })
    await waitFor(() => { expect(result.current.kind).toBe('ready') })
    expect(asked[0]?.query).toEqual({ kind: 'image-diff', path: 'logo.png', base: 'worktree' })
  })

  it('reports a host answer that is not an image as a failure', async () => {
    const { remote } = remoteOf(() => Promise.resolve({ ok: false, error: { code: 'git-error' } }))
    const { result } = mount(remote, {})
    await waitFor(() => { expect(result.current.kind).toBe('failed') })
  })

  it('reports a broken transport as a failure', async () => {
    const { remote } = remoteOf(() => Promise.reject(new Error('connection refused')))
    const { result } = mount(remote, {})
    await waitFor(() => { expect(result.current.kind).toBe('failed') })
  })

  it('drops a reply for a file the pane has already left', async () => {
    const pending: Array<{ request: GitQueryRequest; resolve: (reply: GitQueryResponse) => void }> = []
    const { remote } = remoteOf(request => new Promise((resolve) => { pending.push({ request, resolve }) }))
    const view = mount(remote, {})
    await waitFor(() => { expect(pending).toHaveLength(1) })

    view.rerender({ inputs: { path: 'banner.png' } })
    await waitFor(() => { expect(pending).toHaveLength(2) })
    // The first file answers late; the pane is showing the second one now.
    pending[0]?.resolve(image('logo.png'))
    await waitFor(() => { expect(view.result.current.kind).toBe('loading') })
    pending[1]?.resolve(image('banner.png'))
    await waitFor(() => { expect(view.result.current.kind).toBe('ready') })
    expect(view.result.current.kind === 'ready' && view.result.current.res.path).toBe('banner.png')
  })

  it('keeps the picture it already has when the pane becomes visible again', async () => {
    const { remote, asked } = remoteOf(() => Promise.resolve(image('logo.png')))
    const view = mount(remote, {})
    await waitFor(() => { expect(view.result.current.kind).toBe('ready') })

    view.rerender({ inputs: { visible: false } })
    view.rerender({ inputs: { visible: true } })
    // The same target is re-read, and the pane never flashes an empty state.
    await waitFor(() => { expect(asked).toHaveLength(2) })
    expect(view.result.current.kind).toBe('ready')
  })

  it('asks nothing while the pane is hidden', () => {
    const { remote, asked } = remoteOf(() => Promise.resolve(image('logo.png')))
    const { result } = mount(remote, { visible: false })
    expect(result.current.kind).toBe('idle')
    expect(asked).toEqual([])
  })

  it('asks nothing without a target to read', () => {
    const { remote, asked } = remoteOf(() => Promise.resolve(image('logo.png')))
    mount(remote, { path: undefined })
    expect(asked).toEqual([])
  })

  it('asks nothing without a session', () => {
    const { remote, asked } = remoteOf(() => Promise.resolve(image('logo.png')))
    mount(remote, { sessionId: undefined })
    expect(asked).toEqual([])
  })

  it('asks nothing without a remote', () => {
    const { remote } = remoteOf(() => Promise.resolve(image('logo.png')))
    const { result } = mount(undefined, {})
    expect(result.current.kind).toBe('idle')
    expect(remote).toBeDefined()
  })
})
