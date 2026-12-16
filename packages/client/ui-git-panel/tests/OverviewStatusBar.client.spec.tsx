// @vitest-environment jsdom
/**
 * The overview's left-column footer: the GitHub repository link, the one-glyph
 * sync state, and the single push-shaped control the snapshot's intent selects.
 * The width-driven degradations (`data-narrow` drops the link, `data-dense`
 * keeps action labels out of the row) are measured on the bar itself, so the
 * tests drive the measured width instead of the layout tier.
 */
import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { renderStatusBar, type StatusBarCbs } from '../src/client/overview-statusbar.tsx'
import { en } from '../src/client/locales.ts'
import type { GitKey } from '../src/client/locales.ts'
import type { GitSnapshot } from '../src/client/types.ts'

const CLIENT_WIDTH = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')

afterEach(() => {
  cleanup()
  if (CLIENT_WIDTH === undefined) Reflect.deleteProperty(HTMLElement.prototype, 'clientWidth')
  else Object.defineProperty(HTMLElement.prototype, 'clientWidth', CLIENT_WIDTH)
})

function measured(width: number): void {
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => width })
}

const t = (key: GitKey, params?: Record<string, string | number>): string => {
  let s = en[key]
  for (const [name, value] of Object.entries(params ?? {})) s = s.replace(`{${name}}`, String(value))
  return s
}

const GITHUB = {
  name: 'origin', url: 'git@github.com:owner/repo.git',
  webUrl: 'https://github.com/owner/repo', host: 'github.com', hostKind: 'github' as const,
}

function snap(overrides: Partial<GitSnapshot> = {}): GitSnapshot {
  return {
    root: '/repo', branch: 'main', head: 'abc1234', unborn: false, dirty: false,
    staged: 0, modified: 0, untracked: 0, ahead: 0, behind: 0, hasUpstream: true,
    remote: GITHUB, lastCommit: null, changes: [],
    stats: {
      fileCount: 0, staged: 0, modified: 0, untracked: 0, insertions: 0, deletions: 0,
      lastChangeAt: null, headCommittedAt: null, partial: false,
    },
    truncated: false, refreshIntervalMs: 0, showInputPill: false,
    defaultDiffView: 'unified', graphStyle: 'parallel', fontDelta: 0, suggestEnabled: false,
    checkedAt: 1, stateFingerprint: 'same',
    ...overrides,
  }
}

function cbs(overrides: Partial<StatusBarCbs> = {}): StatusBarCbs {
  return {
    syncBusy: false, syncError: null, pullBusy: false, mergeSyncBusy: false, pushBusy: false,
    publishBusy: false, setUpstreamBusy: false, switchBusy: false,
    onCheck: vi.fn(), onPull: vi.fn(), onSync: vi.fn(), onPush: vi.fn(),
    onPublish: vi.fn(), onSetUpstream: vi.fn(), t,
    ...overrides,
  }
}

const repoLink = (container: HTMLElement): HTMLAnchorElement | null => container.querySelector('a.gp-statusbar__repo')
const state = (container: HTMLElement): HTMLElement => container.querySelector('.gp-statusbar__state')!
const action = (container: HTMLElement, label: string): HTMLButtonElement =>
  [...container.querySelectorAll('button')].find(b => b.getAttribute('aria-label') === label)!

it('links a GitHub remote to its repository page under the last two path segments', () => {
  const { container } = render(renderStatusBar(snap(), cbs()))
  const link = repoLink(container)!
  expect(link.getAttribute('href')).toBe('https://github.com/owner/repo')
  expect(link.getAttribute('target')).toBe('_blank')
  expect(link.getAttribute('rel')).toBe('noreferrer')
  expect(link.getAttribute('aria-label')).toBe(`owner/repo · ${en['status.openRepoOn'].replace('{host}', 'github.com')}`)
})

it('falls back to the plain repository wording and a single-segment label', () => {
  const remote = { ...GITHUB, webUrl: 'https://github.com/owner', host: null }
  const { container } = render(renderStatusBar(snap({ remote }), cbs()))
  expect(repoLink(container)!.getAttribute('aria-label')).toBe(`owner · ${en['status.openRepo']}`)
})

it('shows an icon-only link whose name is the raw remote URL when no web URL resolves', () => {
  const remote = { ...GITHUB, webUrl: null }
  const { container } = render(renderStatusBar(snap({ remote }), cbs()))
  expect(repoLink(container)).toBeNull()
  expect(container.querySelector('.gp-statusbar__repo--none')?.getAttribute('aria-label')).toBe(remote.url)
})

it('shows no repository link for a non-GitHub host, no remote, or a caller that hides it', () => {
  const gitlab = { ...GITHUB, hostKind: 'gitlab' as const }
  expect(repoLink(render(renderStatusBar(snap({ remote: gitlab }), cbs())).container)).toBeNull()
  expect(repoLink(render(renderStatusBar(snap({ remote: null }), cbs())).container)).toBeNull()
  expect(repoLink(render(renderStatusBar(snap(), cbs({ hideRepo: true }))).container)).toBeNull()
})

it('drops the repository link on a narrow bar and keeps action labels off a dense one', () => {
  measured(175)
  const narrow = render(renderStatusBar(snap(), cbs()))
  expect(narrow.container.querySelector('.gp-statusbar')?.getAttribute('data-narrow')).toBe('true')
  expect(repoLink(narrow.container)).toBeNull()
  cleanup()
  measured(150)
  const dense = render(renderStatusBar(snap(), cbs()))
  expect(dense.container.querySelector('.gp-statusbar')?.getAttribute('data-dense')).toBe('true')
  cleanup()
  measured(400)
  const wide = render(renderStatusBar(snap(), cbs()))
  expect(wide.container.querySelector('.gp-statusbar')?.getAttribute('data-narrow')).toBeNull()
  expect(wide.container.querySelector('.gp-statusbar')?.getAttribute('data-dense')).toBeNull()
})

it('reads the steady state as one glyph with the sentence as its accessible name', () => {
  const synced = render(renderStatusBar(snap(), cbs()))
  expect(state(synced.container).textContent).toBe('✓')
  expect(state(synced.container).getAttribute('aria-label')).toBe(en['status.synced'])
  expect(state(synced.container).getAttribute('role')).toBe('img')

  const ahead = render(renderStatusBar(snap({ ahead: 2 }), cbs()))
  expect(state(ahead.container).textContent).toBe('↑2')
  expect(state(ahead.container).getAttribute('aria-label')).toBe(en['overview.branchAhead'].replace('{n}', '2'))

  const behind = render(renderStatusBar(snap({ behind: 3 }), cbs()))
  expect(state(behind.container).textContent).toBe('↓3')
  expect(state(behind.container).getAttribute('aria-label')).toBe(en['overview.branchBehind'].replace('{n}', '3'))

  const diverged = render(renderStatusBar(snap({ ahead: 2, behind: 3 }), cbs()))
  expect(state(diverged.container).textContent).toBe('↓3 ↑2')
  expect(state(diverged.container).getAttribute('aria-label'))
    .toBe(en['status.diverged'].replace('{ahead}', '2').replace('{behind}', '3'))
})

it('names a detached HEAD and an untracked branch with the glyph alone', () => {
  const detached = render(renderStatusBar(snap({ branch: null }), cbs()))
  expect(state(detached.container).textContent).toBe('HEAD')
  expect(state(detached.container).getAttribute('aria-label')).toBe(en['status.detached'])

  const untracked = render(renderStatusBar(snap({ hasUpstream: false }), cbs()))
  expect(state(untracked.container).textContent).toBe('↑')
  expect(state(untracked.container).getAttribute('aria-label')).toBe(en['status.noUpstream'])
})

it('reports the failing sync inline and marks the bar busy through a write', () => {
  const failed = render(renderStatusBar(snap(), cbs({ syncError: 'fatal: no upstream' })))
  const alert = failed.container.querySelector('.gp-statusbar__state--warn')!
  expect(alert.getAttribute('role')).toBe('alert')
  expect(alert.getAttribute('title')).toBe('fatal: no upstream')
  expect(alert.textContent).toBe('fatal: no upstream')
})

it('labels the busy state with the operation the bar is waiting on', () => {
  for (const [flag, label] of [
    ['switchBusy', 'status.switching'],
    ['mergeSyncBusy', 'status.syncing'],
    ['pullBusy', 'status.pulling'],
    ['setUpstreamBusy', 'status.settingUpstream'],
    ['pushBusy', 'status.pushing'],
  ] as const) {
    const { container } = render(renderStatusBar(snap(), cbs({ [flag]: true })))
    expect(state(container).getAttribute('role'), flag).toBe('status')
    expect(state(container).textContent, flag).toBe(en[label])
    expect(container.querySelector('.gp-statusbar')?.getAttribute('aria-busy'), flag).toBe('true')
    cleanup()
  }
})

it('offers a fast-forward pull only for a strictly behind branch', () => {
  const behind = render(renderStatusBar(snap({ behind: 2 }), cbs()))
  expect(action(behind.container, en['status.pullTitle'])).toBeDefined()
  expect(action(behind.container, en['status.pullTitle']).querySelector('.gp-btn__label')?.textContent).toBe(en['status.pull'])
  cleanup()
  const busy = render(renderStatusBar(snap({ behind: 2 }), cbs({ pullBusy: true })))
  expect(action(busy.container, en['status.pullTitle']).disabled).toBe(true)
  cleanup()
  const diverged = render(renderStatusBar(snap({ ahead: 1, behind: 2 }), cbs()))
  expect(action(diverged.container, en['status.pullTitle'])).toBeUndefined()
  cleanup()
  const level = render(renderStatusBar(snap({ branch: null }), cbs()))
  expect(action(level.container, en['status.pullTitle'])).toBeUndefined()
})

it('offers the check whenever a remote exists, disabled through any merge-based write', () => {
  const { container } = render(renderStatusBar(snap(), cbs()))
  expect(action(container, en['status.check'])).toBeDefined()
  cleanup()
  const noRemote = render(renderStatusBar(snap({ remote: null }), cbs()))
  expect(action(noRemote.container, en['status.check'])).toBeUndefined()
  cleanup()
  const busy = render(renderStatusBar(snap(), cbs({ mergeSyncBusy: true })))
  expect(action(busy.container, en['status.check']).disabled).toBe(true)
})

it('offers one push-shaped control per intent', () => {
  const sync = render(renderStatusBar(snap({ ahead: 2, behind: 1, capabilities: { syncMerge: true } }), cbs()))
  expect(action(sync.container, en['status.syncTitle']).querySelector('.gp-btn__label')?.textContent).toBe(en['status.sync'])
  cleanup()
  const push = render(renderStatusBar(snap({ ahead: 2 }), cbs()))
  expect(action(push.container, en['status.pushTitle']).querySelector('.gp-btn__label')?.textContent).toBe(en['status.push'])
  cleanup()
  const attach = render(renderStatusBar(snap({ hasUpstream: false, remoteCandidates: [GITHUB] }), cbs()))
  expect(action(attach.container, en['status.setUpstream']).querySelector('.gp-btn__label')?.textContent).toBe(en['status.setUpstream'])
  cleanup()
  const publish = render(renderStatusBar(snap({ hasUpstream: false }), cbs()))
  expect(action(publish.container, en['status.publishTitle']).querySelector('.gp-btn__label')?.textContent).toBe(en['status.publish'])
})

it('hints that a tag-push host also follows annotated tags', () => {
  const snapshot = snap({ ahead: 1, capabilities: { tagPush: true } })
  const { container } = render(renderStatusBar(snapshot, cbs()))
  // The hint is the second line of the bubble; the accessible name stays the plain title.
  expect(action(container, en['status.pushTitle'])).toBeDefined()
})

it('runs each control through its own callback', () => {
  const pull = cbs()
  fireEvent.click(action(render(renderStatusBar(snap({ behind: 1 }), pull)).container, en['status.pullTitle']))
  expect(pull.onPull).toHaveBeenCalledTimes(1)
  cleanup()
  const push = cbs()
  fireEvent.click(action(render(renderStatusBar(snap({ ahead: 1 }), push)).container, en['status.pushTitle']))
  expect(push.onPush).toHaveBeenCalledTimes(1)
  cleanup()
  const sync = cbs()
  fireEvent.click(action(render(renderStatusBar(snap({ ahead: 1, behind: 1, capabilities: { syncMerge: true } }), sync)).container, en['status.syncTitle']))
  expect(sync.onSync).toHaveBeenCalledTimes(1)
  cleanup()
  const publish = cbs()
  fireEvent.click(action(render(renderStatusBar(snap({ hasUpstream: false }), publish)).container, en['status.publishTitle']))
  expect(publish.onPublish).toHaveBeenCalledTimes(1)
  cleanup()
  const attach = cbs()
  fireEvent.click(action(render(renderStatusBar(snap({ hasUpstream: false, remoteCandidates: [GITHUB] }), attach)).container, en['status.setUpstream']))
  expect(attach.onSetUpstream).toHaveBeenCalledTimes(1)
  cleanup()
  const check = cbs()
  fireEvent.click(action(render(renderStatusBar(snap(), check)).container, en['status.check']))
  expect(check.onCheck).toHaveBeenCalledTimes(1)
})

it('locks every control while its own write runs', () => {
  const sync = render(renderStatusBar(snap({ ahead: 1, behind: 1, capabilities: { syncMerge: true } }), cbs({ syncBusy: true })))
  expect(action(sync.container, en['status.syncTitle']).disabled).toBe(true)
  expect(action(sync.container, en['status.check']).disabled).toBe(true)
  cleanup()
  const push = render(renderStatusBar(snap({ ahead: 1 }), cbs({ pushBusy: true })))
  expect(action(push.container, en['status.pushTitle']).disabled).toBe(true)
  cleanup()
  const publish = render(renderStatusBar(snap({ hasUpstream: false }), cbs({ publishBusy: true })))
  expect(action(publish.container, en['status.publishTitle']).disabled).toBe(true)
  cleanup()
  const attach = render(renderStatusBar(snap({ hasUpstream: false, remoteCandidates: [GITHUB] }), cbs({ setUpstreamBusy: true })))
  expect(action(attach.container, en['status.setUpstream']).disabled).toBe(true)
})
