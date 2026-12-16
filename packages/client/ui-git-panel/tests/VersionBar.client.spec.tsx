// @vitest-environment jsdom
/**
 * The trailing version cluster: the local version on mount, the manual update
 * check and its three outcomes (checking, new release, up to date), each
 * remote-side failure the host reports, and the repository star link.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { VersionBar } from '../src/client/version-bar.tsx'
import { en } from '../src/client/locales.ts'
import type { GitKey } from '../src/client/locales.ts'
import type { GitPanelRemote } from '../src/client/rpc.ts'
import type { GitVersionInfo } from '../src/client/types.ts'

afterEach(cleanup)

function t(key: GitKey, params?: Record<string, string | number>): string {
  let s: string = en[key] ?? key
  for (const [name, value] of Object.entries(params ?? {})) s = s.split(`{${name}}`).join(String(value))
  return s
}

type VersionResult = GitVersionInfo | { ok: false; error: { code: string } }

/** Every endpoint stubbed; each case overrides the ones it drives. */
function remoteStub(overrides: Partial<GitPanelRemote> = {}): GitPanelRemote {
  return {
    snapshot: vi.fn(), run: vi.fn(), query: vi.fn(), suggest: vi.fn(),
    version: vi.fn(), openFile: vi.fn(), writeFile: vi.fn(), ...overrides,
  }
}

function remoteReturning(local: VersionResult = LOCAL, checked: VersionResult = OFFLINE): {
  readonly remote: GitPanelRemote
  readonly calls: boolean[]
} {
  const calls: boolean[] = []
  const remote = remoteStub({
    version: (request) => {
      calls.push(request.check === true)
      return Promise.resolve(request.check === true ? checked : local)
    },
  })
  return { remote, calls }
}

const LOCAL: GitVersionInfo = { current: '0.2.2', updateAvailable: false, checkedRemote: false }
const OFFLINE: VersionResult = { ok: false, error: { code: 'offline' } }

it('shows the installed version from the local read, with no remote state', async () => {
  const { remote } = remoteReturning(LOCAL)
  const { container } = render(<VersionBar remote={remote} t={t} />)
  await waitFor(() => { expect(container.querySelector('.gp-verbar__tag')?.textContent).toBe('v0.2.2') })
  expect(container.querySelector('.gp-verbar__status')).toBeNull()
})

it('drops the tag when the host refuses the local read', async () => {
  const { remote } = remoteReturning({ ok: false, error: { code: 'nope' } })
  const { container } = render(<VersionBar remote={remote} t={t} />)
  await waitFor(() => { expect(container.querySelector('.gp-verbar__tag')).toBeNull() })
  expect(container.querySelector('.gp-verbar__btn')?.hasAttribute('disabled')).toBe(false)
})

it('reports a checked remote that is up to date', async () => {
  const { remote } = remoteReturning(LOCAL, { current: '0.2.2', updateAvailable: false, checkedRemote: true })
  const { container } = render(<VersionBar remote={remote} t={t} />)
  fireEvent.click(screen.getByRole('button', { name: /Check for updates/ }))
  await waitFor(() => { expect(container.querySelector('.gp-verbar__status--ok')).not.toBeNull() })
  expect(container.querySelector('.gp-verbar__status--ok')?.textContent).toContain('0.2.2')
})

it('offers the release link for an available update', async () => {
  const { remote } = remoteReturning(LOCAL, {
    current: '0.2.2', latest: '0.3.0', updateAvailable: true, checkedRemote: true,
    releaseUrl: 'https://example.test/releases/0.3.0',
  })
  const { container } = render(<VersionBar remote={remote} t={t} />)
  fireEvent.click(screen.getByRole('button', { name: /Check for updates/ }))
  await waitFor(() => { expect(container.querySelector('.gp-verbar__link')).not.toBeNull() })
  expect(container.querySelector('.gp-verbar__link')?.getAttribute('href')).toBe('https://example.test/releases/0.3.0')
})

it('omits the link when the update has no release page', async () => {
  const { remote } = remoteReturning(LOCAL, { current: '0.2.2', latest: '0.3.0', updateAvailable: true, checkedRemote: true })
  const { container } = render(<VersionBar remote={remote} t={t} />)
  fireEvent.click(screen.getByRole('button', { name: /Check for updates/ }))
  await waitFor(() => { expect(container.querySelector('.gp-verbar__status--new')).not.toBeNull() })
  expect(container.querySelector('.gp-verbar__link')).toBeNull()
})

it('names the missing repository for a not-configured failure', async () => {
  const { remote } = remoteReturning(LOCAL, {
    current: '0.2.2', updateAvailable: false, checkedRemote: true, error: 'repository is not configured',
  })
  const { container } = render(<VersionBar remote={remote} t={t} />)
  fireEvent.click(screen.getByRole('button', { name: /Check for updates/ }))
  await waitFor(() => { expect(container.querySelector('.gp-verbar__status--err')).not.toBeNull() })
  expect(container.querySelector('.gp-verbar__status--err')?.textContent).toBe(en['version.noRepo'])
  expect(container.querySelector('.gp-verbar__status--err')?.getAttribute('title')).toBe('repository is not configured')
})

it('falls back to the generic failure label for a network error', async () => {
  const { remote } = remoteReturning(LOCAL, {
    current: '0.2.2', updateAvailable: false, checkedRemote: true, error: 'ETIMEDOUT',
  })
  const { container } = render(<VersionBar remote={remote} t={t} />)
  fireEvent.click(screen.getByRole('button', { name: /Check for updates/ }))
  await waitFor(() => { expect(container.querySelector('.gp-verbar__status--err')?.textContent).toBe(en['version.error']) })
})

it('reports nothing rather than a stale version when the check is refused', async () => {
  const { remote } = remoteReturning(LOCAL, { ok: false, error: { code: 'cancelled' } })
  const { container } = render(<VersionBar remote={remote} t={t} />)
  await waitFor(() => { expect(container.querySelector('.gp-verbar__tag')).not.toBeNull() })
  fireEvent.click(screen.getByRole('button', { name: /Check for updates/ }))
  // A refused check carries no `current`, so the cluster keeps no version claim.
  await waitFor(() => { expect(container.querySelector('.gp-verbar__tag')).toBeNull() })
  expect(container.querySelector('.gp-verbar__status')).toBeNull()
})

it('holds the check button disabled while the remote answers', async () => {
  let release: ((value: VersionResult) => void) | undefined
  const pending = new Promise<VersionResult>((resolve) => { release = resolve })
  const remote = remoteStub({
    version: request => request.check === true ? pending : Promise.resolve<VersionResult>(LOCAL),
  })
  render(<VersionBar remote={remote} t={t} />)
  fireEvent.click(screen.getByRole('button', { name: /Check for updates/ }))
  await waitFor(() => { expect(screen.getByRole('button', { name: /Check for updates/ }).hasAttribute('disabled')).toBe(true) })
  expect(screen.getByText(en['version.checking'])).toBeTruthy()
  release?.({ current: '0.2.2', updateAvailable: false, checkedRemote: true })
  await waitFor(() => { expect(screen.queryByText(en['version.checking'])).toBeNull() })
})

it('links the starred repository through the platform tip', async () => {
  const { remote } = remoteReturning({ ...LOCAL, repositoryUrl: 'https://example.test/repo' })
  const { container } = render(<VersionBar remote={remote} t={t} />)
  await waitFor(() => { expect(container.querySelector('.gp-verbar__gh')).not.toBeNull() })
  const star = container.querySelector('.gp-verbar__gh')
  expect(star?.getAttribute('href')).toBe('https://example.test/repo')
  expect(star?.getAttribute('aria-label')).toBe(en['version.openRepo'])
})

it('does not update after unmount', async () => {
  let release: ((value: VersionResult) => void) | undefined
  const pending = new Promise<VersionResult>((resolve) => { release = resolve })
  const remote = remoteStub({ version: () => pending })
  const error = vi.spyOn(console, 'error')
  const { unmount } = render(<VersionBar remote={remote} t={t} />)
  unmount()
  release?.({ ok: false, error: { code: 'late' } })
  await Promise.resolve()
  expect(error).not.toHaveBeenCalled()
  error.mockRestore()
})
