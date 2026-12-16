/**
 * Repository selection: the per-session map and the request-tagging face.
 *
 * The switcher's correctness rests on two properties that are cheap to pin and
 * expensive to lose: a session's pick never leaks into another session, and the
 * wrapper only ever adds `repo` to the requests that the host resolves per
 * repository. A version lookup must stay host-scoped — tagging it would make an
 * older host reject the call for an unknown field.
 */
import { expect, it } from 'vitest'

import type { GitPanelRemote } from '../src/client/rpc.ts'
import type {
  GitActionRequest, GitActionResult, GitOpenFileRequest, GitOpenFileResult, GitQueryRequest, GitQueryResponse,
  GitSnapshotRequest, GitSnapshotResult, GitSuggestRequest, GitSuggestResult, GitVersionInfo, GitVersionRequest,
  GitWriteFileResult,
} from '../src/types.ts'
import { repoPickRevision, subscribeRepoSelection, selectedRepo, selectRepo, followRepo, hasRepoPick, clearRepoPick, filesRootSelector, filesRootPick, pickFilesRoot, resumeFilesRootFollow, resetFilesRootPicks, syncFilesFollowConfig, knownFilesFollowConfig, pinnedFilesRoot, clearFilesRootPin, withRepo } from '../src/client/testkit.ts'

/** One request carrying every field the repository-scoped endpoints require;
 * the wrapper only adds `repo` (or `repoRoot`), so one object can be sent to
 * all of them. */
type TaggedRequest = GitSnapshotRequest & GitActionRequest & GitQueryRequest & GitSuggestRequest & GitOpenFileRequest

/** A request as the double recorded it: the session it belonged to and the
 * repository field the wrapper added. `check` keeps a host-scoped version
 * request assignable here — that endpoint is recorded too, and carries no
 * session. */
interface RecordedRequest {
  readonly sessionId?: string
  readonly repo?: string
  readonly repoRoot?: string
  readonly check?: boolean
}

/** One recorded call: the method, the request it received, and its signal. */
interface RecordedCall {
  readonly kind: string
  readonly request: RecordedRequest
  readonly signal: AbortSignal | undefined
}

/** What every recorded call answers: a cancellation no test here reads. */
const CANCELLED = { ok: false as const, error: { code: 'cancelled' as const } }

/** A remote that records what reached it, keyed by method. */
function recordingRemote (): { calls: RecordedCall[]; remote: GitPanelRemote } {
  const calls: RecordedCall[] = []
  const answer = <R>(kind: string, value: R) => async (request: RecordedRequest, signal?: AbortSignal): Promise<R> => {
    calls.push({ kind, request, signal })
    return value
  }
  return {
    calls,
    remote: {
      snapshot: answer('snapshot', CANCELLED satisfies GitSnapshotResult),
      run: answer('run', CANCELLED satisfies GitActionResult),
      query: answer('query', CANCELLED satisfies GitQueryResponse),
      suggest: answer('suggest', CANCELLED satisfies GitSuggestResult),
      version: answer('version', CANCELLED satisfies GitVersionInfo | { ok: false; error: { code: string; message?: string } }),
      openFile: answer('openFile', CANCELLED satisfies GitOpenFileResult),
      writeFile: answer('writeFile', CANCELLED satisfies GitWriteFileResult),
    },
  }
}

it('a session starts on the cwd repository and can be pointed elsewhere', () => {
  expect(selectedRepo('s1'), 'no selection means the cwd repository').toBe('')
  selectRepo('s1', 'site')
  expect(selectedRepo('s1')).toBe('site')
  selectRepo('s1', '')
  expect(selectedRepo('s1'), "'' resets to the cwd repository").toBe('')
  selectRepo('s1', 'nested/deep')
  selectRepo('s1', '')
  expect(selectedRepo('s1'), "'' forgets the pick").toBe('')
})

it('one session\'s pick never leaks into another', () => {
  selectRepo('a', 'one')
  selectRepo('b', 'two')
  expect(selectedRepo('a')).toBe('one')
  expect(selectedRepo('b')).toBe('two')
  expect(selectedRepo('untouched')).toBe('')
  selectRepo('a', '')
  selectRepo('b', '')
})

// Intent, not just the value: '' both clears the selection and means "the cwd
// repository", so without a separate marker a deliberate return to the root
// would look like "never picked" — and the panel's first-sub-repository
// default would fight the user who chose it.
it('a deliberate root pick counts as a choice, a repair does not', () => {
  expect(hasRepoPick('intent-1'), 'a fresh session never picked anything').toBe(false)
  selectRepo('intent-1', 'site')
  expect(hasRepoPick('intent-1'), 'a checkout pick records intent').toBe(true)
  selectRepo('intent-1', '')
  expect(selectedRepo('intent-1'), "'' resets the selection").toBe('')
  expect(hasRepoPick('intent-1'), 'but the deliberate return to the root stays a choice').toBe(true)
  selectRepo('intent-1', 'other')
  expect(hasRepoPick('intent-1'), 'picking again keeps the session in the picked state').toBe(true)
  clearRepoPick('intent-1')
  expect(selectedRepo('intent-1'), 'a repair forgets the pick').toBe('')
  expect(hasRepoPick('intent-1'), 'and never records it as a root choice').toBe(false)
  expect(hasRepoPick('intent-2'), 'intent never leaks across sessions').toBe(false)
})

it('an empty selection returns the original remote instead of a wrapper', () => {
  const { remote } = recordingRemote()
  expect(withRepo(remote, '')).toBe(remote)
})

it('the wrapper tags every repository-scoped request and leaves the caller\'s object alone', async () => {
  const { calls, remote } = recordingRemote()
  const tagged = withRepo(remote, 'site')
  const request: TaggedRequest = { sessionId: 's', action: { kind: 'fetch' }, query: { kind: 'branches' }, path: 'a.txt' }
  const signal = new AbortController().signal

  await tagged.snapshot(request, signal)
  await tagged.run(request, signal)
  await tagged.query(request, signal)
  await tagged.suggest(request, signal)
  await tagged.openFile(request, signal)

  expect(calls.map(c => c.kind)).toEqual(['snapshot', 'run', 'query', 'suggest', 'openFile'])
  for (const call of calls) {
    expect(call.request.repo, `${call.kind} carries the repository`).toBe('site')
    expect(call.request.sessionId, `${call.kind} keeps the session`).toBe('s')
  }
  expect(request.repo, 'the caller\'s request object is not mutated').toBe(undefined)
  expect(request.sessionId).toBe('s')
})

it('a row no relative selector reaches is tagged with its absolute root', async () => {
  const { calls, remote } = recordingRemote()
  // A UNC share and a directory on another Windows drive: neither has a
  // relative spelling, so the row is addressed by its own absolute path — sent
  // as `repoRoot`, the one field the host admits an absolute path in.
  for (const root of ['\\\\10.10.30.6\\work\\app', 'D:\\work\\app']) {
    calls.length = 0
    const tagged = withRepo(remote, root)
    const request: TaggedRequest = { sessionId: 's', action: { kind: 'fetch' }, query: { kind: 'branches' }, path: 'a.txt' }
    await tagged.snapshot(request)
    await tagged.run(request)
    await tagged.query(request)
    await tagged.openFile(request)
    expect(calls.map(c => c.kind)).toEqual(['snapshot', 'run', 'query', 'openFile'])
    for (const call of calls) {
      expect(call.request.repoRoot, `${call.kind} carries the absolute root`).toBe(root)
      expect(call.request.repo, `${call.kind} must not send an absolute path as a relative selector`).toBe(undefined)
    }
  }
})

it('a version lookup is host-scoped and is never tagged', async () => {
  const { calls, remote } = recordingRemote()
  const tagged = withRepo(remote, 'site')
  const signal = new AbortController().signal
  const request: GitVersionRequest & { sessionId: string } = { sessionId: 's' }
  await tagged.version(request, signal)
  // The signal rides through the wrapper for every method, including this one.
  expect(calls.map(c => c.kind)).toEqual(['version'])
  expect(calls[0]!.request.repo, 'version must not carry a repository field').toBe(undefined)
  expect(calls[0]!.signal).toBe(signal)
})

it('the config is only the default: an explicit pick applies in both modes', () => {
  selectRepo('fr-1', 'site')
  pickFilesRoot('fr-1', 'nested')
  expect(filesRootSelector('fr-1', false), 'follow off still honours the manual pick').toBe('nested')
  expect(filesRootPick('fr-1', false), 'and the dropdown marks it').toBe('nested')
  expect(filesRootSelector('fr-1', true), 'follow on returns to the manual pick').toBe('nested')
  resumeFilesRootFollow('fr-1')
  clearRepoPick('fr-1')
  expect(filesRootPick('fr-1', true), 'resuming drops the pick').toBe(null)
  expect(filesRootSelector('fr-1', true), 'and the browser follows the panel again').toBe('')
})

it('with no override the config default decides', () => {
  selectRepo('fr-6', 'alpha')
  expect(filesRootSelector('fr-6', false), 'follow off parks at the project root').toBe('')
  expect(filesRootPick('fr-6', false), 'the dropdown marks the project row for it').toBe('')
  expect(filesRootSelector('fr-6', true), 'follow on tracks the repository').toBe('alpha')
  expect(filesRootPick('fr-6', true), 'the follow row is the source').toBe(null)
})

it('the follow row opts a session in even while the config is off', () => {
  selectRepo('fr-2', 'alpha')
  expect(filesRootSelector('fr-2', false), 'follow off parks at the project root').toBe('')
  resumeFilesRootFollow('fr-2')
  expect(filesRootSelector('fr-2', false), 'the opt-in tracks the repository anyway').toBe('alpha')
  expect(filesRootPick('fr-2', false), 'the follow row marks the source').toBe(null)
  selectRepo('fr-2', 'beta')
  expect(filesRootSelector('fr-2', false), 'and follows repository switches').toBe('beta')
  pickFilesRoot('fr-2', 'site')
  expect(filesRootSelector('fr-2', false), 'picking a root ends the opt-in').toBe('site')
  expect(filesRootPick('fr-2', false)).toBe('site')
})

it("'' is a deliberate project-root pick, not the absence of one", () => {
  selectRepo('fr-3', 'alpha')
  pickFilesRoot('fr-3', '')
  expect(filesRootPick('fr-3', true), "'' marks the pick itself").toBe('')
  selectRepo('fr-3', 'gamma')
  expect(filesRootSelector('fr-3', true), 'the project-root pick also sticks').toBe('')
  resumeFilesRootFollow('fr-3')
  expect(filesRootSelector('fr-3', true), 'back to following').toBe('gamma')
})

it('a config flip drops every override at once', () => {
  pickFilesRoot('fr-4a', 'site')
  resumeFilesRootFollow('fr-4b')
  pickFilesRoot('fr-4c', '')
  resetFilesRootPicks()
  expect(filesRootPick('fr-4a', true), 'the flip is global — the setting is').toBe(null)
  expect(filesRootPick('fr-4b', true), 'the follow opt-in is cleared with the rest').toBe(null)
  expect(filesRootSelector('fr-4b', false), 'and the session parks on the new default').toBe('')
  expect(filesRootPick('fr-4c', true)).toBe(null)
  pickFilesRoot('fr-4a', 'site')
  expect(filesRootSelector('fr-4a', true), 'picking works again after the reset').toBe('site')
  resumeFilesRootFollow('fr-4a')
})

it('only a newer sample carrying another value is a config flip', () => {
  // The first sighting records the value: a panel mounting cold is no flip.
  expect(knownFilesFollowConfig(), 'nothing read yet').toBe(undefined)
  pickFilesRoot('fr-5', '')
  expect(syncFilesFollowConfig(true, 100)).toBe(false)
  expect(knownFilesFollowConfig(), 'the value is shared for panels without a sample of their own').toBe(true)
  expect(filesRootPick('fr-5', true), 'the override survives the first sighting').toBe('')
  // The same value again (a second panel instance, a later poll) changes nothing.
  expect(syncFilesFollowConfig(true, 120)).toBe(false)
  expect(filesRootPick('fr-5', true)).toBe('')
  // An older sample with another value — a cached view of a hidden session —
  // must not flip the setting back.
  expect(syncFilesFollowConfig(false, 110)).toBe(false)
  expect(knownFilesFollowConfig()).toBe(true)
  expect(filesRootPick('fr-5', true)).toBe('')
  // A newer sample carrying a new value is the flip: every override goes.
  expect(syncFilesFollowConfig(false, 130)).toBe(true)
  expect(filesRootPick('fr-5', false), 'back on the default: off parks at the project root').toBe('')
  pickFilesRoot('fr-5', 'site')
  expect(syncFilesFollowConfig(true, 140)).toBe(true)
  expect(filesRootPick('fr-5', true), 'the pick made under the old setting is dropped').toBe(null)
})

it('clearing a pin returns the session to the config default and keeps a project-root pick', () => {
  pickFilesRoot('fr-6', 'site')
  expect(pinnedFilesRoot('fr-6')).toBe('site')
  clearFilesRootPin('fr-6')
  expect(pinnedFilesRoot('fr-6')).toBe(undefined)
  expect(filesRootPick('fr-6', false), 'off: back on the project root').toBe('')
  expect(filesRootPick('fr-6', true), 'on: back to following').toBe(null)
  pickFilesRoot('fr-6', '')
  expect(pinnedFilesRoot('fr-6'), 'the project root is no checkout pin').toBe(undefined)
  clearFilesRootPin('fr-6')
  expect(filesRootPick('fr-6', true), 'so the repair never touches it').toBe('')
})

// One session can have two panels mounted (conversation tab + sidebar copy).
// Both render the shared controller's snapshot, so a pick must reach every
// subscriber — a per-instance copy would leave one panel writing to the
// previous checkout (a discard would then land in the wrong work tree).
it('a selection change reaches every subscriber of the shared store', () => {
  const seen: Array<[string, string]> = []
  const stopA = subscribeRepoSelection(() => seen.push(['a', selectedRepo('two-panels')]))
  const stopB = subscribeRepoSelection(() => seen.push(['b', selectedRepo('two-panels')]))
  try {
    selectRepo('two-panels', 'nested/site')
    expect(seen, 'both panels observe the pick').toEqual([['a', 'nested/site'], ['b', 'nested/site']])
    seen.length = 0
    clearRepoPick('two-panels')
    expect(seen, 'a repair drops the pick for both').toEqual([['a', ''], ['b', '']])
    seen.length = 0
    stopB()
    selectRepo('two-panels', 'x')
    expect(seen, 'an unmounted panel stops hearing about it').toEqual([['a', 'x']])
    expect(selectedRepo('two-panels')).toBe('x')
    expect(selectedRepo('inside'), 'another session keeps its own (empty) pick').toBe('')
  } finally {
    stopA()
    stopB()
    clearRepoPick('two-panels')
    clearRepoPick('inside')
  }
})

it('an automatic follow is a selection but not a pick', () => {
  followRepo('auto-1', 'site')
  expect(selectedRepo('auto-1')).toBe('site')
  expect(hasRepoPick('auto-1'), 'the follow is not the user\'s intent').toBe(false)
  selectRepo('auto-1', 'web')
  expect(hasRepoPick('auto-1'), 'a manual pick after it is intent').toBe(true)
})

// The revision is per session. The follow state that remembers "the revision a
// directory move released" is per session too, while selection changes are one
// broadcast to every controller, so a module-wide count would let another
// session's click look like new intent here and stop this session following.
it("one session's pick does not advance another session's revision", () => {
  expect(repoPickRevision('rev-a'), 'a session that never picked has no revision').toBe(0)
  selectRepo('rev-a', 'site')
  const released = repoPickRevision('rev-a')
  selectRepo('rev-b', 'other')
  expect(repoPickRevision('rev-a'), "another session's click is not this session's new intent").toBe(released)
  expect(repoPickRevision('rev-b'), 'the count starts at zero for the clicking session').toBe(1)
  selectRepo('rev-a', 'site')
  expect(repoPickRevision('rev-a'), 're-picking the same row is still a later revision').toBe(released + 1)
  selectRepo('rev-a', 'site', { intent: false })
  expect(repoPickRevision('rev-a'), 'a convenience pick records no intent').toBe(released + 1)
})
