import { expect, it, onTestFinished } from 'vitest'

import { mount, type HookDriver } from './hook-harness.ts'
import { useChangesData } from '../src/client/hookkit.ts'
import type { GitPanelRemote } from '../src/client/rpc.ts'
import type { GitQuery, GitQueryRequest, GitQueryResponse, GitSnapshot, StashEntry } from '../src/types.ts'

/** The hook driver these cases read their loaded diff and stashes from. */
type ChangesHook = HookDriver<ReturnType<typeof useChangesData>>

/** A complete snapshot; the cases here read only `changes` and the tick's fields. */
function snapshotFixture (overrides: Partial<GitSnapshot> = {}): GitSnapshot {
  return {
    root: '/fixture',
    branch: 'main',
    head: 'aaaaaaa',
    unborn: false,
    dirty: true,
    staged: 0,
    modified: 2,
    untracked: 0,
    ahead: 0,
    behind: 0,
    hasUpstream: true,
    remote: null,
    lastCommit: null,
    changes: [
      { path: 'a.txt', status: 'modified', staged: false, isDirectory: false },
      { path: 'b.txt', status: 'modified', staged: false, isDirectory: false },
    ],
    stats: {
      fileCount: 2, staged: 0, modified: 2, untracked: 0, insertions: 0, deletions: 0,
      lastChangeAt: null, headCommittedAt: null, partial: false,
    },
    truncated: false,
    refreshIntervalMs: 30_000,
    showInputPill: true,
    defaultDiffView: 'unified',
    graphStyle: 'compact',
    fontDelta: 0,
    suggestEnabled: true,
    checkedAt: 1,
    ...overrides,
  }
}

const initial = snapshotFixture()
const fail = (): never => expect.fail('unexpected stash failure')

function deferred<T> (): { promise: Promise<T>; resolve: (value: T) => void } {
  let settle: ((value: T) => void) | undefined
  const promise = new Promise<T>((resolve) => { settle = resolve })
  return {
    promise,
    resolve: (value: T): void => {
      if (settle === undefined) throw new Error('the promise executor did not run')
      settle(value)
    },
  }
}

/** A diff reply carrying `text`; the hook reads its text and new-side line count only. */
function diff (text: string): GitQueryResponse { return { ok: true, value: { kind: 'diff', path: '', text, newLines: 10 } } }

/** One stash entry; the cases here read the list length and the top message. */
function stashEntry (index: number, message = `stash ${index}`): StashEntry {
  return { index, sha: 'a'.repeat(40), message, branch: 'main', relTime: 'now' }
}

/** Only `query` is exercised; the hook's other endpoints never run here. */
function remoteFixture (respond: (query: GitQuery) => GitQueryResponse | Promise<GitQueryResponse> = q => q.kind === 'diff' ? diff(q.path) : { ok: true, value: { kind: 'stash-list', entries: [] } }): GitPanelRemote & { readonly calls: GitQuery[] } {
  const calls: GitQuery[] = []
  const unused = (): never => { throw new Error('unexpected remote call') }
  return {
    calls,
    query: async ({ query: q }: GitQueryRequest) => { calls.push(q); return respond(q) },
    snapshot: unused,
    run: unused,
    suggest: unused,
    version: unused,
    openFile: unused,
    writeFile: unused,
  }
}

/** The text of the loaded diff; every read here asserts one was loaded first. */
function diffText (h: ChangesHook): string {
  const data = h.value.diffData
  if (data === null) throw new Error('expected a loaded diff')
  return data.text
}

/** The top stash entry's message; every read here asserts one was loaded first. */
function stashMessage (h: ChangesHook): string {
  const entry = h.value.stashes[0]
  if (entry === undefined) throw new Error('expected a loaded stash entry')
  return entry.message
}

/** The open diff's base side; every read here asserts a file was opened first. */
function diffBase (h: ChangesHook): 'worktree' | 'staged' {
  const target = h.value.diffPath
  if (target === null) throw new Error('expected an open diff')
  return target.base
}

it('hidden Changes accumulates ticks without stash/diff requests and restores only current target', async () => {
  const remote = remoteFixture()
  const props = { visible: false, snapshot: initial, tick: 1 }
  const h = mount(() => useChangesData(remote, 's', props.snapshot, props.visible, fail, [props.tick]))
  h.value.showDiff('a.txt', 'worktree', true)
  await h.settle()
  for (let i = 2; i <= 4; i++) { props.tick = i; h.rerender() }
  await h.settle()
  expect(remote.calls.length).toBe(0)
  props.visible = true; h.rerender(); await h.settle()
  expect(remote.calls.map(q => q.kind).sort()).toEqual(['diff', 'stash-list'])
  const expandedCall = remote.calls.find(q => q.kind === 'diff')
  if (expandedCall === undefined || expandedCall.kind !== 'diff') throw new Error('expected a diff request')
  expect(expandedCall.context).toBe(2000)
  expect(diffText(h)).toBe('a.txt')
  expect(h.value.expanded).toBe(true)
  h.unmount()
})

it('opening or toggling a diff sends exactly one request and polling keeps previous content', async () => {
  const gate = deferred<GitQueryResponse>()
  let diffs = 0
  const remote = remoteFixture(q => q.kind === 'diff'
    ? (++diffs === 3 ? gate.promise : diff('loaded-' + diffs))
    : { ok: true, value: { kind: 'stash-list', entries: [] } })
  let tick = 1
  const h = mount(() => useChangesData(remote, 's', initial, true, fail, [tick]))
  await h.settle()
  h.value.showDiff('a.txt', 'worktree')
  await h.settle()
  expect(diffs).toBe(1)
  h.value.showDiff('a.txt', 'worktree', true)
  await h.settle()
  expect(diffs).toBe(2)
  expect(diffText(h)).toBe('loaded-2')
  tick++; h.rerender()
  expect(diffText(h)).toBe('loaded-2')
  gate.resolve(diff('updated'))
  await h.settle()
  expect(diffs).toBe(3)
  expect(diffText(h)).toBe('updated')
  h.unmount()
})

for (const pending of [false, true]) {
  it(`reopening the same diff ${pending ? 'while pending' : 'after loading'} requests fresh data without a snapshot tick`, async () => {
    const first = deferred<GitQueryResponse>(), second = deferred<GitQueryResponse>()
    let diffs = 0
    const remote = remoteFixture(q => q.kind === 'diff'
      ? (++diffs === 1 ? pending ? first.promise : diff('first') : second.promise)
      : { ok: true, value: { kind: 'stash-list', entries: [] } })
    const h = mount(() => useChangesData(remote, 's', initial, true, fail, [1]))
    onTestFinished(() => h.unmount())
    h.value.showDiff('a.txt', 'worktree'); await h.settle()
    expect(diffs).toBe(1)
    expect(h.value.diffData?.text ?? null).toBe(pending ? null : 'first')
    h.value.showDiff('a.txt', 'worktree'); await h.settle()
    expect(diffs).toBe(2)
    expect(h.value.diffData).toBe(null)
    second.resolve(diff('fresh')); await h.settle()
    expect(diffText(h)).toBe('fresh')
    if (pending) {
      first.resolve(diff('stale')); await h.settle()
      expect(diffText(h)).toBe('fresh')
    }
    expect(remote.calls.filter(q => q.kind === 'stash-list').length).toBe(1)
  })
}

it('old path response cannot replace a newly selected diff', async () => {
  const gate = deferred<GitQueryResponse>()
  const remote = remoteFixture(q => q.kind === 'diff' ? q.path === 'a.txt' ? gate.promise : diff('new-b') : { ok: true, value: { kind: 'stash-list', entries: [] } })
  const h = mount(() => useChangesData(remote, 's', initial, true, fail, [1]))
  h.value.showDiff('a.txt', 'worktree'); h.rerender()
  h.value.showDiff('b.txt', 'staged'); h.rerender()
  await h.settle()
  gate.resolve(diff('old-a'))
  await h.settle()
  expect(diffText(h)).toBe('new-b')
  expect(diffBase(h)).toBe('staged')
  h.unmount()
})

it('path removal while hidden prunes diff without querying and ignores the old response', async () => {
  const gate = deferred<GitQueryResponse>()
  const remote = remoteFixture(q => q.kind === 'diff' ? gate.promise : { ok: true, value: { kind: 'stash-list', entries: [] } })
  const props = { snapshot: initial, visible: true, tick: 1 }
  const h = mount(() => useChangesData(remote, 's', props.snapshot, props.visible, fail, [props.tick]))
  h.value.showDiff('a.txt', 'worktree'); h.rerender()
  props.snapshot = { ...initial, checkedAt: 2, changes: [] }; props.visible = false; h.rerender()
  const count = remote.calls.length
  gate.resolve(diff('removed'))
  await h.settle()
  expect(h.value.diffPath).toBe(null)
  expect(h.value.diffData).toBe(null)
  expect(remote.calls.length).toBe(count)
  props.visible = true; h.rerender(); await h.settle()
  expect(remote.calls.filter(q => q.kind === 'diff').length).toBe(1)
  h.unmount()
})

it('stash error preserves previous entries and remains retryable after the next visible tick', async () => {
  let tick = 1, bad = false, errors = 0
  const remote = remoteFixture(() => bad ? { ok: false, error: { code: 'git-error' } } : { ok: true, value: { kind: 'stash-list', entries: [stashEntry(0, 'saved')] } })
  const h = mount(() => useChangesData(remote, 's', initial, true, () => { errors++ }, [tick]))
  await h.settle()
  bad = true; tick++; h.rerender(); await h.settle()
  expect(errors).toBe(1)
  expect(stashMessage(h)).toBe('saved')
  bad = false; tick++; h.rerender(); await h.settle()
  expect(remote.calls.length).toBe(3)
  expect(stashMessage(h)).toBe('saved')
  h.unmount()
})

it('a successful visible tick updates stash even if the worktree contents are unchanged', async () => {
  let entries: StashEntry[] = [stashEntry(0), stashEntry(1)], tick = 1
  const remote = remoteFixture(() => ({ ok: true, value: { kind: 'stash-list', entries } }))
  const h = mount(() => useChangesData(remote, 's', initial, true, fail, [tick]))
  await h.settle()
  entries = [stashEntry(0)]; tick++; h.rerender(); await h.settle()
  expect(h.value.stashes.length).toBe(1)
  expect(remote.calls.length).toBe(2)
  h.unmount()
})

it('toggling the context of the open file keeps its diff until the new text arrives', async () => {
  const gate = deferred<GitQueryResponse>()
  let diffs = 0
  const remote = remoteFixture(q => q.kind === 'diff'
    ? (++diffs === 2 ? gate.promise : diff('plain-' + diffs))
    : { ok: true, value: { kind: 'stash-list', entries: [] } })
  const h = mount(() => useChangesData(remote, 's', initial, true, fail, [1]))
  onTestFinished(() => h.unmount())
  h.value.showDiff('a.txt', 'worktree'); await h.settle()
  expect(diffText(h)).toBe('plain-1')
  // The DiffView (and a comment written on it) stays mounted meanwhile.
  h.value.showDiff('a.txt', 'worktree', true, true); await h.settle()
  expect(diffs).toBe(2)
  expect(h.value.expanded).toBe(true)
  expect(diffText(h), 'the old text stays while the expanded one loads').toBe('plain-1')
  expect(h.value.diffExpanded, 'and is reported as read without expanded context').toBe(false)
  gate.resolve(diff('expanded')); await h.settle()
  expect(diffText(h)).toBe('expanded')
  expect(h.value.diffExpanded).toBe(true)
  // Opening the same file again, expanded or not, starts from loading.
  h.value.showDiff('a.txt', 'worktree'); h.rerender()
  expect(h.value.diffData, 'a reopen from the expanded state clears').toBe(null)
  await h.settle()
  h.value.showDiff('a.txt', 'worktree'); h.rerender()
  expect(h.value.diffData, 'a reopen from the collapsed state clears').toBe(null)
  await h.settle()
  // A context switch names the open file; another one starts from loading.
  h.value.showDiff('a.txt', 'staged', true, true); h.rerender()
  expect(h.value.diffData).toBe(null)
})
