import { expect, it, onTestFinished } from 'vitest'

import { CheckoutController, GitController, selectedRepo, selectRepo, hasRepoPick, PICKS_KEY, parsePicks } from '../src/client/testkit.ts'
import type { GitQueryRequest, GitQueryResponse, GitRepoEntry, GitRepoList, GitSnapshot } from '../src/types.ts'
import type { GitPanelRemote } from '../src/client/rpc.ts'
import type { GitQuerySignal, GitView } from '../src/client/controller.ts'
import type { VisibilitySource } from '../src/client/visibility.ts'

const drain = async () => { for (let i = 0; i < 30; i++) await Promise.resolve() }
let nextId = 0

/** The global object as the storage cleanup needs it: nothing is deleted unless the fixture installed it. */
const globalSession: { sessionStorage?: unknown } = globalThis

/** A repository row as the host lists it; `extra` carries the fields a case varies. */
function row (path: string, root: string, role: GitRepoEntry['role'] = 'linked', extra: Partial<GitRepoEntry> = {}): GitRepoEntry {
  return { path, root, role, name: root.split('/').at(-1)!, kind: path === '' ? 'workspace' : 'nested', ...extra }
}
const MAIN = row('', '/repo', 'main')
const A = row('.agents/worktrees/a', '/repo/.agents/worktrees/a')
const B = row('.agents/worktrees/b', '/repo/.agents/worktrees/b')
const C = row('.agents/worktrees/c', '/repo/.agents/worktrees/c')
const D = row('.agents/worktrees/d', '/repo/.agents/worktrees/d')
const SITE = row('site', '/repo/site', 'repo')
const ROWS = [MAIN, A, B, SITE]
/** A project's declared root that no relative selector reaches: the row states
 * its own absolute path, and a pick of it anchors the list there (ADR-0048). */
const UNC = String.raw`\\10.10.30.6\work\app`
const FAR = row(UNC, UNC, 'repo', { kind: 'external', certifiedBy: 'project' })

/** The list fields a case varies on top of what `listed` fills in. */
type RepoListExtra = Pick<GitRepoList, 'codeWorkspace' | 'worktrees' | 'worktreesTruncated'>

/** A successful `repo-list` reply carrying `repos`. */
const listed = (repos: readonly GitRepoEntry[] = ROWS, extra: RepoListExtra = {}): GitQueryResponse =>
  ({ ok: true, value: { kind: 'repo-list', cwd: MAIN.root, repos, worktrees: 'ok', ...extra } })

/** The snapshot fields a case varies: the ones the coordinator reads. */
type SnapshotConfig = Partial<Pick<GitSnapshot, 'checkedAt' | 'detectCheckouts' | 'repoLimit' | 'followSessionCheckout'>>

/** A ready sample carrying every field the wire requires. */
function snapshot (overrides: Partial<GitSnapshot> = {}): GitSnapshot {
  return {
    root: MAIN.root, branch: 'main', head: 'abc123', unborn: false, dirty: false, staged: 0, modified: 0,
    untracked: 0, ahead: 0, behind: 0, hasUpstream: false, remote: null, lastCommit: null, changes: [],
    stats: {
      fileCount: 0, staged: 0, modified: 0, untracked: 0, insertions: 0, deletions: 0,
      lastChangeAt: null, headCommittedAt: null, partial: false,
    },
    truncated: false, refreshIntervalMs: 0, showInputPill: false, defaultDiffView: 'unified',
    graphStyle: 'compact', fontDelta: 0, suggestEnabled: false, checkedAt: 0,
    ...overrides,
  }
}

/** One discovery read a case answers (or fails) once it is in flight. */
interface PendingQuery {
  readonly request: GitQueryRequest
  readonly signal: AbortSignal
  readonly resolve: (value: WireReply) => void
  readonly reject: (reason: unknown) => void
}

/** What one read may answer. A broken wire's transport code is a reply the RPC
 * layer produces and `GitQueryResponse` cannot name, so the double carries the
 * envelope `rpc.ts` holds before narrowing. */
type WireReply = GitQueryResponse | { readonly ok: false; readonly error: { readonly code: 'transport'; readonly message?: string } }

/** The scripted git state a case drives; the double below only forwards to it. */
interface ScriptedGitState {
  view: GitView
  signal: GitQuerySignal
  repo: string
  sampled: string
  readonly listeners: Set<() => void>
  readonly queryListeners: Set<() => void>
  readonly switches: string[]
}

/** A page that never changes: the double samples nothing of its own. */
const alwaysVisible: VisibilitySource = { isVisible: () => true, subscribe: () => () => {} }

/**
 * The coordinator takes the concrete controller, so its double is one: every
 * method a case exercises forwards to {@link ScriptedGitState}, and the real
 * sampling (and its timers) is never reached.
 */
class ScriptedGit extends GitController {
  constructor (private readonly scripted: ScriptedGitState, remote: GitPanelRemote, sessionId: string) {
    // '' keeps the base's own repo field off the session's pick store.
    super(remote, sessionId, alwaysVisible, '')
  }

  override subscribe (listener: () => void): () => void {
    this.scripted.listeners.add(listener)
    return () => { this.scripted.listeners.delete(listener) }
  }

  override subscribeQueries (listener: () => void): () => void {
    this.scripted.queryListeners.add(listener)
    return () => { this.scripted.queryListeners.delete(listener) }
  }

  override getSnapshot (): GitView { return this.scripted.view }

  override getQuerySignal (): GitQuerySignal { return this.scripted.signal }

  override getRepo (): string { return this.scripted.repo }

  override sampledRepo (): string { return this.scripted.sampled }

  override setRepo (path: string): Promise<void> {
    this.scripted.repo = path
    this.scripted.switches.push(path)
    return Promise.resolve()
  }
}

/** Deliberately lets an aborted request reply, to test the owner's generation guard. */
function setup (config: SnapshotConfig = {}, { installStorage = true, signalReady = true } = {}) {
  const sessionId = `checkout-controller-${++nextId}`
  const storageDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')
  const stored = new Map<string, string>()
  const storage = {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => { stored.set(key, value) },
    removeItem: (key: string) => { stored.delete(key) },
  }
  if (installStorage) Object.defineProperty(globalThis, 'sessionStorage', { value: storage, configurable: true })
  let sample = snapshot({ checkedAt: 1, detectCheckouts: true, repoLimit: 50, followSessionCheckout: true, ...config })
  const scripted: ScriptedGitState = {
    view: { state: 'ready', snapshot: sample },
    signal: { ready: signalReady, tick: 1, root: sample.root, sampledAt: sample.checkedAt },
    repo: '', sampled: '', listeners: new Set(), queryListeners: new Set(), switches: [],
  }
  const requests: PendingQuery[] = []
  // Discovery is the one endpoint these cases reach; every other one refuses.
  const unused = async (): Promise<never> => { throw new Error('this spec only reaches query') }
  const remote: GitPanelRemote = {
    query (request: GitQueryRequest, signal: AbortSignal): Promise<GitQueryResponse> {
      // Discovery is session-scoped. A relative selection adds nothing to it —
      // the one list already covers every checkout that selection can name —
      // and a row no relative selector reaches adds the root it is anchored at.
      expect(request.sessionId).toBe(sessionId)
      expect(request.query).toEqual({ kind: 'repo-list' })
      expect(request.repo, 'the discovery read is never tagged with a relative selector').toBe(undefined)
      return new Promise<GitQueryResponse>((resolve, reject) => {
        // See WireReply: rpc.ts asserts its own transport failures through this face too.
        requests.push({ request, signal, resolve: answer => resolve(answer as GitQueryResponse), reject })
      })
    },
    snapshot: unused, run: unused, suggest: unused, version: unused, openFile: unused, writeFile: unused,
  }
  const git = new ScriptedGit(scripted, remote, sessionId)
  const checkout = new CheckoutController(remote, sessionId, git)
  onTestFinished(() => {
    checkout.dispose()
    if (installStorage) {
      if (storageDescriptor === undefined) delete globalSession.sessionStorage
      else Object.defineProperty(globalThis, 'sessionStorage', storageDescriptor)
    }
  })
  const publish = (next: GitView, selector: string = scripted.repo, fresh = true) => {
    scripted.view = next
    scripted.sampled = selector
    const ready = fresh && next.state === 'ready' && next.stale !== true
    scripted.signal = {
      ready, tick: scripted.signal.tick + (ready ? 1 : 0),
      root: next.state === 'ready' ? next.snapshot.root : null,
      sampledAt: next.state === 'ready' ? next.snapshot.checkedAt : 0,
    }
    for (const listener of [...scripted.listeners]) listener()
    for (const listener of [...scripted.queryListeners]) listener()
  }
  return {
    sessionId, checkout, git, requests, switches: scripted.switches, storage,
    observe: (owner: symbol, directory: string | null, active = true, discover = true) =>
      checkout.observe(owner, active, directory, discover),
    pick: (path: string) => selectRepo(sessionId, path),
    get selected () { return selectedRepo(sessionId) },
    get record () { return parsePicks(storage.getItem(PICKS_KEY)).get(sessionId) },
    publish,
    config (next: SnapshotConfig) {
      sample = snapshot({ ...sample, checkedAt: sample.checkedAt + 1, ...next })
      publish({ state: 'ready', snapshot: sample })
    },
    async answer (index: number, repos: readonly GitRepoEntry[] = ROWS, extra: RepoListExtra = {}) {
      await drain()
      requests[index]!.resolve(listed(repos, extra))
      await drain()
    },
  }
}

it('pill and multiple panels share one initial list and repeated views do not rescan', async () => {
  const f = setup()
  const pill = Symbol('pill'), panel = Symbol('panel'), sidebar = Symbol('sidebar')
  const seenPill: (GitRepoList | null)[] = [], seenPanel: (GitRepoList | null)[] = []
  onTestFinished(f.checkout.subscribe(() => { if (f.checkout.getSnapshot().ready) seenPill.push(f.checkout.getSnapshot().list) }))
  onTestFinished(f.checkout.subscribe(() => { if (f.checkout.getSnapshot().ready) seenPanel.push(f.checkout.getSnapshot().list) }))
  f.observe(pill, A.root, true, false)
  f.observe(panel, A.root)
  f.observe(sidebar, A.root)
  await drain()
  expect(f.requests.length, 'all surfaces join the initial scan').toBe(1)
  await f.answer(0)
  expect(f.selected).toBe(A.path)
  expect(f.switches, 'one owner applies the follow, not one per observer').toEqual([A.path])
  expect(seenPill.length).toBe(1)
  expect(seenPanel.length).toBe(1)
  expect(seenPill[0], 'every consumer receives the same list instance').toBe(seenPanel[0])
  const list = f.checkout.getSnapshot().list
  for (let i = 0; i < 6; i++) {
    f.config({})
    f.observe(panel, A.root)
    f.observe(sidebar, A.root)
  }
  await drain()
  expect(f.requests.length, 'checkedAt and new view identities are not discovery keys').toBe(1)
  expect(f.checkout.getSnapshot().list).toBe(list)
  expect(hasRepoPick(f.sessionId), 'automatic following is not a manual pick').toBe(false)
  expect(f.record, 'following never writes the tab record').toBe(undefined)
})

it('picking a root no relative selector reaches reads the list it anchors', async () => {
  // The anchored view is a different tree, not another row of the same one: the
  // switcher has to offer the repositories below that root, so the read follows
  // the selection (ADR-0048). A relative switch does not: the one scan already
  // covers every checkout such a selector can name.
  const f = setup(), panel = Symbol('panel')
  f.observe(panel, MAIN.root)
  await f.answer(0, [...ROWS, FAR])
  expect(f.requests.length, 'the first read is the session view').toBe(1)
  f.pick(FAR.path)
  await drain()
  expect(f.requests.length, 'the anchored view needs a list of its own').toBeGreaterThan(1)
  expect(f.requests.at(-1)!.request.repoRoot, 'and it carries the root the row states').toBe(UNC)
  expect(f.requests.every(call => call.request.repo === undefined), 'never as a relative selector').toBe(true)
  // The anchored rows are addressed absolutely in turn, so picking one of them
  // is a new anchor and reads again.
  const inner = row(`${UNC}\\site`, `${UNC}\\site`, 'repo', { kind: 'nested' })
  await f.answer(f.requests.length - 1, [D, inner, SITE])
  f.pick(inner.path)
  await drain()
  expect(f.requests.at(-1)!.request.repoRoot).toBe(inner.path)
  // Leaving the anchored tree for a relative selector is a move back to the
  // session's own view, so it reads that list again.
  f.pick(SITE.path)
  await drain()
  expect(f.requests.at(-1)!.request.repoRoot, 'back to the session view, so no root').toBe(undefined)
  await f.answer(f.requests.length - 1)
  // A relative pick inside that view keeps the rows on screen: the tree is the
  // same one, so a second scan would only repeat it.
  const reads = f.requests.length
  f.pick(A.path)
  await drain()
  expect(f.requests.length, 'a relative pick does not move the anchor').toBe(reads)
})

it('exact known checkout enter and exit change selectors without rescanning', async () => {
  const f = setup(), pill = Symbol('pill')
  f.observe(pill, MAIN.root, true, false)
  await f.answer(0)
  for (const target of [A, B, MAIN, A, MAIN]) {
    f.observe(pill, target.root, true, false)
    expect(f.selected).toBe(target.path)
    expect(f.git.getRepo()).toBe(target.path)
  }
  await drain()
  expect(f.requests.length, 'projection updates do not release/reacquire discovery').toBe(1)
  expect(f.switches).toEqual([A.path, B.path, '', A.path, ''])
})

it('a session created in a linked checkout follows the main selector and returns to its own empty selector', async () => {
  const f = setup(), pill = Symbol('pill')
  const own = row('', A.root, 'linked')
  const main = row('../../..', MAIN.root, 'main')
  f.observe(pill, own.root, true, false)
  await f.answer(0, [own, main])
  f.observe(pill, main.root, true, false)
  expect(f.selected).toBe(main.path)
  f.observe(pill, own.root, true, false)
  expect(f.selected).toBe('')
  expect(f.switches).toEqual([main.path, ''])
  await drain()
  expect(f.requests.length).toBe(1)
})

it('a missing nested target gates the old parent rows until one fresh list answers', async () => {
  const f = setup(), pill = Symbol('pill')
  f.observe(pill, A.root, true, false)
  await f.answer(0)
  f.observe(pill, C.root, true, false)
  await drain()
  expect(f.requests.length).toBe(2)
  expect(f.selected, 'the main row is not followed before checking for the new worktree').toBe(A.path)
  expect(f.checkout.getSnapshot().ready, 'a new scan suspends the cached list verdict').toBe(false)
  f.config({}); f.observe(pill, C.root, true, false)
  await drain()
  expect(f.requests.length, 'repeated views join the missing-target scan').toBe(2)
  expect(f.switches).toEqual([A.path])
  await f.answer(1, [...ROWS, C])
  expect(f.selected).toBe(C.path)
  expect(f.switches, 'there is no transient switch through the enclosing main checkout').toEqual([A.path, C.path])
})

it('rapid missing directories only follow the latest projection, with one scan at a time', async () => {
  const f = setup(), pill = Symbol('pill')
  f.observe(pill, A.root, true, false)
  await f.answer(0)
  f.observe(pill, C.root, true, false)
  f.observe(pill, D.root, true, false)
  await drain()
  expect(f.requests.length).toBe(2)
  await f.answer(1, [...ROWS, C])
  expect(f.selected, 'the answer for C cannot follow C or its parent after moving to D').toBe(A.path)
  await drain()
  expect(f.requests.length, 'the latest missing directory gets its own bounded check').toBe(3)
  await f.answer(2, [...ROWS, C, D])
  expect(f.selected).toBe(D.path)
  expect(f.switches).toEqual([A.path, D.path])
  f.config({}); f.observe(pill, D.root, true, false)
  await drain()
  expect(f.requests.length).toBe(3)
})

it('a manual pick during the missing-target scan wins when its answer arrives', async () => {
  const f = setup(), panel = Symbol('panel')
  f.observe(panel, A.root)
  await f.answer(0)
  f.observe(panel, C.root)
  f.pick(SITE.path)
  expect(f.git.getRepo(), 'manual intent aligns the snapshot owner while discovery is pending').toBe(SITE.path)
  await f.answer(1, [...ROWS, C])
  f.config({}); f.observe(panel, C.root)
  expect(f.selected).toBe(SITE.path)
  expect(hasRepoPick(f.sessionId)).toBe(true)
  expect(f.record!.repo).toBe(SITE.path)
  expect(f.switches).toEqual([A.path, SITE.path])
  f.observe(panel, B.root)
  expect(f.selected, 'a later real directory change rearms follow').toBe(B.path)
  expect(f.record!.repo, 'the automatic rearm does not overwrite the manual record').toBe(SITE.path)
})

it('a manual pick after a rapid projection change is not overwritten by a pending scan', async () => {
  const f = setup(), pill = Symbol('pill')
  f.observe(pill, MAIN.root, true, false)
  await f.answer(0)
  f.observe(pill, C.root, true, false)
  f.observe(pill, B.root, true, false)
  f.pick(SITE.path)
  expect(f.git.getRepo()).toBe(SITE.path)
  await f.answer(1, [...ROWS, C])
  expect(f.selected, 'the click happened after the last actual directory change').toBe(SITE.path)
  expect(hasRepoPick(f.sessionId)).toBe(true)
  expect(f.record!.repo).toBe(SITE.path)
  expect(f.switches, 'the held scan cannot reinterpret the later click as old intent').toEqual([SITE.path])
  f.config({}); f.observe(pill, B.root, true, false)
  expect(f.selected).toBe(SITE.path)
  f.observe(pill, A.root, true, false)
  expect(f.selected, 'only a subsequent directory change releases the manual pick').toBe(A.path)
})

it('a post-move manual pick can deliberately return to the selector released by that move', async () => {
  const f = setup(), panel = Symbol('panel')
  f.pick(SITE.path)
  f.observe(panel, MAIN.root)
  await f.answer(0)
  expect(f.selected, 'the initial mount protects the older manual pick').toBe(SITE.path)
  f.observe(panel, C.root)
  await drain()
  expect(f.requests.length).toBe(2)
  f.pick('')
  f.pick(SITE.path)
  expect(f.selected).toBe(SITE.path)
  await f.answer(1, [...ROWS, C])
  expect(f.selected, 'returning to the same selector is fresh post-move intent, not the released older pick').toBe(SITE.path)
  expect(f.git.getRepo()).toBe(SITE.path)
  expect(hasRepoPick(f.sessionId)).toBe(true)
  expect(f.record!.repo).toBe(SITE.path)
  expect(f.switches).toEqual([SITE.path, '', SITE.path])
  f.config({}); f.observe(panel, C.root)
  expect(f.selected).toBe(SITE.path)
})

it('failed missing-target reads do not use the cached parent as evidence', async () => {
  const failures: readonly (readonly [string, (request: PendingQuery) => void])[] = [
    ['transport', request => request.resolve({ ok: false, error: { code: 'transport' } })],
    ['business failure', request => request.resolve({ ok: false, error: { code: 'timeout' } })],
    ['wrong query kind', request => request.resolve({ ok: true, value: { kind: 'branches', current: null, defaultBranch: null, local: [], remote: [] } })],
    ['rejection', request => request.reject(new Error('disconnected'))],
  ]
  for (const [, fail] of failures) {
    await (async () => {
      const f = setup(), pill = Symbol('pill')
      f.observe(pill, A.root, true, false)
      await f.answer(0)
      const previous = f.checkout.getSnapshot().list
      f.observe(pill, C.root, true, false)
      await drain()
      fail(f.requests[1]!); await drain()
      expect(f.checkout.getSnapshot().list, 'a failed query leaves the published list intact').toBe(previous)
      expect(f.checkout.getSnapshot().ready, 'cached rows are visible but no longer authoritative').toBe(false)
      expect(f.selected, 'failure does not confirm the enclosing parent checkout').toBe(A.path)
      f.config({}); f.observe(pill, C.root, true, false)
      expect(f.selected, 'a repeated view cannot convert failure into evidence').toBe(A.path)
      await drain()
      expect(f.requests.length, 'failure does not spin a retry loop').toBe(2)
      f.checkout.refetch()
      await f.answer(2, [...ROWS, C])
      expect(f.selected, 'explicit recovery can complete the still-pending follow').toBe(C.path)
      expect(f.switches).toEqual([A.path, C.path])
    })()
  }
})

it('an initial failed query cannot prune a remembered manual pick', async () => {
  const f = setup(), panel = Symbol('panel')
  f.pick(SITE.path)
  f.observe(panel, A.root)
  await drain()
  f.requests[0]!.reject(new Error('offline')); await drain()
  expect(f.checkout.getSnapshot().list).toBe(null)
  expect(f.selected).toBe(SITE.path)
  expect(f.git.getRepo()).toBe(SITE.path)
  expect(f.record!.repo).toBe(SITE.path)
  expect(hasRepoPick(f.sessionId)).toBe(true)
})

it('failed worktree probing neither follows a covering parent nor prunes manual intent', async () => {
  const f = setup(), panel = Symbol('panel')
  f.observe(panel, A.root)
  await f.answer(0)
  f.observe(panel, C.root)
  await f.answer(1, [MAIN, A], { worktrees: 'failed' })
  expect(f.selected, 'incomplete probing is not proof that C belongs to MAIN').toBe(A.path)
  f.pick(SITE.path)
  f.config({})
  expect(f.selected, 'a manual row missing from an incomplete list stays selected').toBe(SITE.path)
  expect(f.record!.repo).toBe(SITE.path)
  f.checkout.refetch()
  await f.answer(2, [...ROWS, C])
  expect(f.selected, 'successful recovery still respects the intervening pick').toBe(SITE.path)
  f.observe(panel, B.root)
  expect(f.selected).toBe(B.path)
})

for (const order of ['snapshot-first', 'list-first']) {
  it(`partial list and an unverified refusal fall back for this load without forgetting (${order})`, async () => {
    const f = setup(), panel = Symbol('panel')
    f.pick(SITE.path)
    f.observe(panel, A.root)
    const fail = () => f.publish({ state: 'error', error: { code: 'invalid-repo', unverified: true } }, SITE.path)
    if (order === 'snapshot-first') fail()
    await f.answer(0, [MAIN, A], { codeWorkspace: { state: 'applied', roots: 1, partial: true } })
    if (order === 'list-first') fail()
    expect(f.selected, 'an unverified refusal falls back for this load').not.toBe(SITE.path)
    expect(f.record!.repo, 'the record survives for the next load').toBe(SITE.path)
    for (let i = 0; i < 5; i++) f.observe(panel, A.root)
    await drain()
    expect(f.requests.length, 'neither answer starts a retry loop').toBe(1)
    f.checkout.refetch()
    await f.answer(1, [MAIN, A], { codeWorkspace: { state: 'applied', roots: 1 } })
    expect(f.requests.length, 'only the explicit retry reads the list again').toBe(2)
  })
}

it('partial workspace discovery cannot follow a covering parent and explicit retry restores the target', async () => {
  const f = setup(), panel = Symbol('panel')
  f.observe(panel, A.root)
  await f.answer(0)
  f.observe(panel, C.root)
  await f.answer(1, [MAIN, A], { codeWorkspace: { state: 'applied', roots: 0, partial: true } })
  expect(f.selected, 'unconfirmed directories cannot be attributed to their parent').toBe(A.path)
  await drain()
  expect(f.requests.length, 'partial discovery creates no retry loop').toBe(2)
  f.checkout.refetch()
  await f.answer(2, [...ROWS, C], { codeWorkspace: { state: 'applied', roots: 1 } })
  expect(f.selected, 'one explicit shared refetch completes recovery').toBe(C.path)
})

it('adopting the first configuration sample does not repeat the discovery', async () => {
  // A visible panel reads the list before the first snapshot can tell it the host's
  // detectCheckouts / repoLimit. The host applied its own setting to that scan, so
  // learning the value afterwards is not a flip and must not scan again.
  const f = setup( { detectCheckouts: false }, { signalReady: false })
  const panel = Symbol('panel')
  f.observe(panel, A.root)
  await drain()
  expect(f.requests.length, 'discovery starts while the configuration is still unknown').toBe(1)
  f.config({})
  await drain()
  expect(f.requests.length, 'the first observation adopts the value without rescanning').toBe(1)
  f.config({ detectCheckouts: true })
  await drain()
  expect(f.requests.length, 'a genuine change re-answers the list').toBe(2)
})

it('a pill alone waits for the configuration before its first scan', async () => {
  const f = setup( {}, { signalReady: false })
  const pill = Symbol('pill')
  f.observe(pill, A.root, true, false)
  await drain()
  expect(f.requests.length, 'no follow setting, no scan').toBe(0)
  f.config({})
  await drain()
  expect(f.requests.length, 'the known setting starts exactly one scan').toBe(1)
  await f.answer(0)
  expect(f.selected).toBe(A.path)
})

it('a re-pick of the refused row after its repair is new intent', async () => {
  const f = setup(), pill = Symbol('pill')
  f.observe(pill, A.root, true, false)
  await f.answer(0)
  f.pick(SITE.path)
  expect(f.git.getRepo()).toBe(SITE.path)
  f.observe(pill, C.root, true, false)
  await drain()
  expect(f.requests.length, 'the move releases the pick and asks for the new row').toBe(2)
  // The host refuses SITE, so the repair drops the selection (no new intent).
  f.publish({ state: 'error', error: { code: 'invalid-repo' } }, SITE.path)
  await drain()
  expect(f.selected, 'the refused pick is gone').toBe('')
  // The default checkout samples cleanly again: the refusal no longer describes
  // the published view, so the next click is judged on its own revision.
  f.config({})
  await drain()
  // Clicking the same row again is what the value comparison could not see.
  f.pick(SITE.path)
  expect(f.selected).toBe(SITE.path)
  await f.answer(1, [...ROWS, C])
  expect(f.selected, 'the move\'s answer cannot replay it over the newer click').toBe(SITE.path)
  f.config({}); f.observe(pill, C.root, true, false)
  expect(f.selected).toBe(SITE.path)
  expect(hasRepoPick(f.sessionId)).toBe(true)
})
it('off to on overrides a restored manual pick even when a pill needed no initial scan', async () => {
  const f = setup( { followSessionCheckout: false }), pill = Symbol('pill')
  f.storage.setItem(PICKS_KEY, JSON.stringify({ v: 1, sessions: { [f.sessionId]: { repo: SITE.path, at: 1 } } }))
  f.observe(pill, A.root, true, false)
  await drain()
  expect(f.requests.length, 'follow-off pill does not discover selector rows').toBe(0)
  expect(f.selected, 'mount honours the record').toBe(SITE.path)
  f.config({ followSessionCheckout: true })
  await drain()
  expect(f.requests.length).toBe(1)
  expect(f.selected, 'restored intent is not displaced while the first list is pending').toBe(SITE.path)
  await f.answer(0)
  expect(f.selected, 'the explicit config flip rearms follow after discovery').toBe(A.path)
  expect(hasRepoPick(f.sessionId)).toBe(false)
  expect(f.record!.repo, 'following is memory-only even after a config flip').toBe(SITE.path)
})

it('older and stale cached views cannot undo the newest config or invalidate its list', async () => {
  const f = setup(), panel = Symbol('panel')
  f.observe(panel, A.root)
  await f.answer(0)
  f.config({ checkedAt: 20, followSessionCheckout: false })
  f.observe(panel, B.root)
  expect(f.selected).toBe(A.path)
  f.config({ checkedAt: 10, followSessionCheckout: true, detectCheckouts: false, repoLimit: 1 })
  f.observe(panel, MAIN.root)
  expect(f.selected, 'cached follow-on cannot undo the newer off value').toBe(A.path)
  await drain()
  expect(f.requests.length, 'old detection and limit values cannot invalidate discovery').toBe(1)
  f.publish({ state: 'ready', stale: true, snapshot: snapshot({ checkedAt: 30, followSessionCheckout: true, detectCheckouts: false, repoLimit: 1 }) })
  f.observe(panel, B.root)
  expect(f.selected, 'transport-stale samples carry no config authority').toBe(A.path)
  await drain()
  expect(f.requests.length).toBe(1)
  f.config({ checkedAt: 21, followSessionCheckout: true, detectCheckouts: true, repoLimit: 50 })
  expect(f.selected, 'a genuinely newer config can rearm follow').toBe(B.path)
})

it('the newest host-wide config wins across checkout-controller instances', async () => {
  const first = setup( { checkedAt: 100 })
  const second = setup( { checkedAt: 110 }, { installStorage: false })
  const firstPill = Symbol('first'), secondPill = Symbol('second')
  first.observe(firstPill, A.root, true, false)
  second.observe(secondPill, B.root, true, false)
  await first.answer(0); await second.answer(0)
  expect(first.selected).toBe(A.path)
  expect(second.selected).toBe(B.path)
  first.config({ checkedAt: 200, followSessionCheckout: false })
  second.observe(secondPill, MAIN.root, true, false)
  expect(second.selected, 'another session inherits the newer host-wide off value').toBe(B.path)
  second.config({ checkedAt: 150, followSessionCheckout: true, detectCheckouts: false, repoLimit: 1 })
  first.observe(firstPill, B.root, true, false)
  second.observe(secondPill, MAIN.root, true, false)
  expect(first.selected).toBe(A.path)
  expect(second.selected, 'a different class cannot republish an older on value').toBe(B.path)
  await drain()
  expect(first.requests.length).toBe(1)
  await drain()
  expect(second.requests.length).toBe(1)
  second.config({ checkedAt: 201, followSessionCheckout: true, detectCheckouts: true, repoLimit: 50 })
  first.observe(firstPill, B.root, true, false)
  await drain()
  expect(first.requests.length).toBe(2)
  await drain()
  expect(second.requests.length).toBe(2)
  await first.answer(1); await second.answer(1)
  expect(first.selected, 'the newer cross-session on value rearms the first lifecycle').toBe(B.path)
  expect(second.selected).toBe('')
})

it('a replayed ready view without a fresh query signal has no config authority', async () => {
  const f = setup( { checkedAt: 20, followSessionCheckout: false }), pill = Symbol('pill')
  f.observe(pill, A.root, true, false)
  await drain()
  expect(f.requests.length).toBe(0)
  f.publish({ state: 'ready', snapshot: snapshot({ root: MAIN.root, checkedAt: 999, followSessionCheckout: true, detectCheckouts: false, repoLimit: 1 }) }, '', false)
  f.observe(pill, B.root, true, false)
  await drain()
  expect(f.requests.length, 'a ready view alone cannot turn a pill scan back on').toBe(0)
  expect(f.selected).toBe('')
  f.config({ checkedAt: 21, followSessionCheckout: true })
  await drain()
  expect(f.requests.length, 'the next genuine sample establishes the real config').toBe(1)
  await f.answer(0)
  expect(f.selected).toBe(B.path)
})

it('checkout invalidation fences discovery until a fresh post-reset query tick', async () => {
  const f = setup(), pill = Symbol('pill')
  f.observe(pill, A.root, true, false)
  await f.answer(0)
  const list = f.checkout.getSnapshot().list
  f.checkout.invalidate()
  expect(f.checkout.getSnapshot().list).toBe(list)
  expect(f.checkout.getSnapshot().ready).toBe(false)
  await drain()
  expect(f.requests.length, 'reset does not immediately query under the old config').toBe(1)
  f.publish({ state: 'ready', snapshot: snapshot({ root: MAIN.root, checkedAt: 1, followSessionCheckout: true }) }, A.path, false)
  f.observe(pill, B.root, true, false)
  await drain()
  expect(f.requests.length, 'cache replay cannot release the reset fence').toBe(1)
  expect(f.selected).toBe(A.path)
  f.config({})
  await drain()
  expect(f.requests.length, 'the next real sample releases exactly one list read').toBe(2)
  await f.answer(1)
  expect(f.selected).toBe(B.path)
})

it('inactive copies and active surfaces without a projection cannot overwrite the active directory', async () => {
  const f = setup(), pill = Symbol('pill'), hidden = Symbol('hidden'), unprojected = Symbol('unprojected')
  f.observe(pill, A.root, true, false)
  f.observe(hidden, B.root, false)
  f.observe(unprojected, null)
  await f.answer(0)
  expect(f.selected).toBe(A.path)
  f.observe(hidden, MAIN.root, false)
  f.config({})
  expect(f.selected).toBe(A.path)
  await drain()
  expect(f.requests.length).toBe(1)
  f.observe(pill, B.root, true, false)
  expect(f.selected).toBe(B.path)
  f.checkout.release(hidden)
  f.checkout.release(unprojected)
  expect(f.selected).toBe(B.path)
})

it('a mounted panel becoming visible invalidates discovery even while its pill stays active', async () => {
  const f = setup(), pill = Symbol('pill'), panel = Symbol('panel')
  f.observe(pill, A.root, true, false)
  f.observe(panel, A.root)
  await f.answer(0)
  f.observe(panel, A.root, false)
  await drain()
  expect(f.requests.length, 'hiding a panel does not start a scan').toBe(1)
  f.observe(panel, A.root)
  await drain()
  expect(f.requests.length, 'returning to the selector refreshes rows independently of pill visibility').toBe(2)
  expect(f.selected).toBe(A.path)
  await f.answer(1, [...ROWS, C])
  expect(f.checkout.getSnapshot().list!.repos.some(entry => entry.path === C.path)).toBe(true)
  f.observe(pill, C.root, true, false)
  expect(f.selected).toBe(C.path)
  await drain()
  expect(f.requests.length, 'the newly discovered exact row needs no further scan').toBe(2)
})

it('released or invisible owners ignore late replies and a replacement owner gets a fresh read', async () => {
  for (const mode of ['release', 'hide']) {
    await (async () => {
      const f = setup(), owner = Symbol('old'), replacement = Symbol('new')
      let publications = 0
      onTestFinished(f.checkout.subscribe(() => { publications++ }))
      f.observe(owner, A.root, true, false)
      await drain()
      if (mode === 'release') f.checkout.release(owner)
      else f.observe(owner, A.root, false, false)
      await drain()
      expect(f.requests[0]!.signal.aborted).toBe(true)
      expect(f.checkout.getSnapshot().working, 'cancelled reads release retry state').toBe(false)
      const beforeLate = publications
      await f.answer(0)
      expect(publications, 'an aborted reply publishes nothing').toBe(beforeLate)
      expect(f.checkout.getSnapshot().list).toBe(null)
      expect(f.selected).toBe('')
      f.observe(replacement, B.root, true, false)
      await drain()
      expect(f.requests.length).toBe(2)
      const beforeAnswer = publications
      await f.answer(1)
      expect(f.selected).toBe(B.path)
      expect(publications, 'one current answer publishes the ready list').toBe(beforeAnswer + 1)
    })()
  }
})

it('disposal ignores late replies, new observations and selection notifications', async () => {
  const f = setup(), pill = Symbol('pill')
  let publications = 0
  f.checkout.subscribe(() => { publications++ })
  f.observe(pill, A.root, true, false)
  await drain()
  f.checkout.dispose()
  await drain()
  expect(f.requests[0]!.signal.aborted).toBe(true)
  const beforeLate = publications
  await f.answer(0)
  f.config({}); f.pick(SITE.path)
  f.observe(Symbol('late'), B.root)
  f.checkout.refetch()
  await drain()
  expect(f.requests.length).toBe(1)
  expect(f.checkout.getSnapshot().list).toBe(null)
  expect(publications, 'disposed owners ignore late replies').toBe(beforeLate)
  expect(f.switches, 'disposed owner no longer aligns or follows selections').toEqual([])
})

it('a detection config change supersedes in-flight discovery and ignores its late result', async () => {
  const f = setup(), panel = Symbol('panel')
  f.observe(panel, A.root)
  await drain()
  f.config({ detectCheckouts: false })
  await drain()
  expect(f.requests.length).toBe(2)
  await drain()
  expect(f.requests[0]!.signal.aborted).toBe(true)
  await f.answer(0, [MAIN])
  expect(f.checkout.getSnapshot().list).toBe(null)
  expect(f.selected).toBe('')
  await f.answer(1)
  expect(f.selected).toBe(A.path)
  f.config({ repoLimit: 2 })
  await drain()
  expect(f.requests.length, 'limit changes invalidate the shared list too').toBe(3)
  await f.answer(2)
  expect(f.switches).toEqual([A.path])
})

it('an error sampled for a previous selector cannot repair the current manual pick', async () => {
  const f = setup(), panel = Symbol('panel')
  f.observe(panel, A.root)
  await f.answer(0)
  f.pick(SITE.path)
  f.publish({ state: 'error', error: { code: 'invalid-repo' } }, A.path)
  expect(f.selected).toBe(SITE.path)
  expect(f.record!.repo).toBe(SITE.path)
  expect(f.git.getRepo()).toBe(SITE.path)
  f.publish({ state: 'error', error: { code: 'transport' } }, SITE.path)
  expect(f.selected, 'a current transport failure is not selector refusal either').toBe(SITE.path)
  expect(f.record!.repo).toBe(SITE.path)
})

it("another session's pick cannot revive the selection a directory move released", async () => {
  const f = setup(), pill = Symbol('pill')
  f.observe(pill, MAIN.root, true, false)
  await f.answer(0)
  f.pick(SITE.path)
  await drain()
  expect(f.git.getRepo(), 'the manual pick is applied').toBe(SITE.path)
  // The directory moves into a worktree the current list does not name yet: the
  // decision asks for one fresh list and keeps the pick meanwhile.
  f.observe(pill, C.root, true, false)
  await drain()
  expect(f.requests.length, 'the unknown directory asks for one fresh list').toBe(2)
  expect(f.selected, 'the pick stays until the new list lands').toBe(SITE.path)
  // Another session clicks a row while this scan is in flight. The broadcast
  // reaches this controller, the intent does not.
  selectRepo('checkout-controller-other', 'other')
  await drain()
  await f.answer(1, [MAIN, A, B, C, SITE])
  expect(f.selected, "another session's pick cannot keep this session on the released row").toBe(C.path)
  expect(f.git.getRepo(), 'the follow reaches the controller').toBe(C.path)
})

for (const [kind, incomplete, complete] of [
  ['workspace folders', { codeWorkspace: { state: 'applied', roots: 0, partial: true } }, { codeWorkspace: { state: 'applied', roots: 1 } }],
  ['worktree family', { worktrees: 'failed' }, { worktrees: 'ok' }],
] satisfies readonly (readonly [string, RepoListExtra, RepoListExtra])[]) {
  it(`shared retry publishes busy state, coalesces and recovers after failure (${kind})`, async () => {
    const f = setup(), panel = Symbol('panel'), secondPanel = Symbol('second panel')
    f.observe(panel, MAIN.root)
    f.observe(secondPanel, MAIN.root)
    await f.answer(0, [MAIN], incomplete)
    const failedList = f.checkout.getSnapshot().list
    expect(f.checkout.getSnapshot().working).toBe(false)
    f.checkout.refetch()
    f.checkout.refetch()
    expect(f.checkout.getSnapshot().working, 'every display site sees the shared busy state synchronously').toBe(true)
    await drain()
    expect(f.requests.length, 'same-commit invalidations share one read').toBe(2)
    f.requests[1]!.reject(new Error('offline'))
    await drain()
    expect(f.checkout.getSnapshot().working, 'failed reads release the retry button').toBe(false)
    expect(f.checkout.getSnapshot().list, 'failure retains the visible warning and rows').toBe(failedList)
    f.checkout.refetch()
    await f.answer(2, ROWS, complete)
    expect(f.checkout.getSnapshot().working).toBe(false)
    expect(f.checkout.getSnapshot().list!.codeWorkspace?.partial).toBe(undefined)
    expect(f.checkout.getSnapshot().list!.worktrees).not.toBe('failed')
    expect(f.checkout.getSnapshot().ready).toBe(true)
  })
}

it('a list cut at the row ceiling still follows and keeps a missing manual pick', async () => {
  // The two predicates answer different questions (ADR-0035 §3): a truncated list
  // is not a failed probe, so following keeps working; and it is still
  // incomplete, so a pick it does not mention is not pruned. Wiring them the
  // other way round is silent — one disables follow, the other deletes records —
  // so each is pinned here.
  const f = setup(), pill = Symbol('pill')
  f.observe(pill, A.root, true, false)
  await f.answer(0, ROWS, { worktreesTruncated: true })
  expect(f.selected, 'a truncated list still names the checkout the session sits in').toBe(A.path)
  f.pick(SITE.path)
  // A reconcile against the same truncated list: `site` is absent from it, and
  // absence there is not evidence the checkout is gone.
  f.config({})
  expect(f.selected, 'a row beyond the ceiling may still exist, so the pick stays').toBe(SITE.path)
  expect(f.record!.repo, 'and so does the tab record').toBe(SITE.path)
  f.checkout.refetch()
  await f.answer(1, [MAIN, A], { worktreesTruncated: true })
  expect(f.selected, 'the later truncated answer does not retire it either').toBe(SITE.path)
  expect(f.record!.repo).toBe(SITE.path)
})
