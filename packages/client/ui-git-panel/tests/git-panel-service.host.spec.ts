/**
 * The `dbGitPanel` service's seven wire endpoints, entered through the mounted
 * plugin rather than through the free functions behind them.
 *
 * The endpoint bodies are what a remote caller actually reaches: each one
 * narrows the request, folds the optional abort signal into the dependency
 * face, re-reads the live config, and turns a thrown failure into a coded
 * result instead of a rejected RPC. This suite runs them on a host with no
 * repository, which is the shape every refusal below shares — no git runs, so
 * the subprocess stub throws if it is ever reached.
 */
import { expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'

import * as plugin from '../src/host/index.ts'
import type { GitPanelService } from '../src/host/index.ts'

/** The cordis service key `src/host/index.ts` registers the service under. */
const SERVICE_KEY = 'dbGitPanel'

const SID = 'service-session'

/** A mounted host half plus the teardown that unregisters it. */
interface Mounted {
  readonly service: GitPanelService
  readonly dispose: () => Promise<void>
}

/**
 * Mount the host half on a context whose services answer nothing: the session
 * has no cwd, so every endpoint that needs a repository refuses before a git
 * command is built.
 * @param config - raw profile config, as cordis delivers it.
 * @returns the registered service and the teardown for this mount.
 */
async function mount (config: Parameters<typeof plugin.Config>[0] = {}): Promise<Mounted> {
  const ctx = new Context()
  ctx.provide('subprocess', {
    spawn () {
      throw new Error('this suite must not spawn git')
    },
  })
  ctx.provide('sessions', { get: () => undefined })
  ctx.provide('sessionPersistence', { stat: async () => undefined })
  const fiber = ctx.plugin(plugin, config)
  await fiber
  const service = ctx.get(SERVICE_KEY) as GitPanelService | undefined
  if (service === undefined) throw new Error('the mount registers the service')
  return { service, dispose: async () => { await fiber.dispose() } }
}

it('snapshot reports the missing cwd instead of rejecting the call', async () => {
  const { service, dispose } = await mount()
  const result = await service.snapshot({ sessionId: SID })
  expect(result.ok).toBe(false)
  expect(!result.ok && result.error.code).toBe('cwd-unavailable')
  await dispose()
})

it('snapshot accepts an abort signal and a full change list request', async () => {
  const { service, dispose } = await mount()
  const result = await service.snapshot({ sessionId: SID, fullChanges: true }, new AbortController().signal)
  expect(result.ok).toBe(false)
  expect(!result.ok && result.error.code).toBe('cwd-unavailable')
  await dispose()
})

it('run dispatches a plain action and a Git Flow action through one endpoint', async () => {
  const { service, dispose } = await mount()
  const plain = await service.run({ sessionId: SID, action: { kind: 'branch-create', name: 'feature/x', start: 'main' } })
  expect(plain.ok).toBe(false)
  const flow = await service.run({
    sessionId: SID,
    action: { kind: 'flow-start', flow: 'feature', branch: 'feature/x', base: 'main' },
  })
  expect(flow.ok).toBe(false)
  await dispose()
})

it('query answers a workspace-free read', async () => {
  const { service, dispose } = await mount()
  const result = await service.query({ sessionId: SID, query: { kind: 'model-catalog' } })
  expect(result.ok).toBe(true)
  expect(result.ok && result.value).toEqual({ kind: 'model-catalog', groups: [], failures: [] })
  await dispose()
})

it('suggest reports the absent model route rather than failing the call', async () => {
  const { service, dispose } = await mount()
  const result = await service.suggest({ sessionId: SID, paths: [] })
  expect(result.ok).toBe(false)
  await dispose()
})

it('version answers locally, and checks the registry only when asked', async () => {
  const { service, dispose } = await mount()
  const local = await service.version({})
  expect(local.current).not.toBe('0.0.0')
  expect(local.checkedRemote).toBe(false)

  // The remote check is the only endpoint that leaves the process; answer it
  // here so the case stays offline and deterministic.
  vi.stubGlobal('fetch', async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      tag_name: 'v99.0.0',
      html_url: 'https://github.com/deepseek-ai/deepseek-harness/releases/tag/v99.0.0',
    }),
  }))
  try {
    const remote = await service.version({ check: true })
    expect(remote.checkedRemote).toBe(true)
    expect(remote.latest).toBe('99.0.0')
    expect(remote.updateAvailable).toBe(true)
  } finally {
    vi.unstubAllGlobals()
  }
  await dispose()
})

it('openFile refuses when the session has no browse root', async () => {
  const { service, dispose } = await mount()
  const result = await service.openFile({ sessionId: SID, path: 'index.html' })
  expect(result.ok).toBe(false)
  await dispose()
})

it('writeFile refuses when the session has no browse root', async () => {
  const { service, dispose } = await mount()
  const result = await service.writeFile({ sessionId: SID, path: 'notes.md', content: 'x', baseSha256: 'a'.repeat(64) })
  expect(result.ok).toBe(false)
  await dispose()
})

it('writeFile refuses outright when the profile disables editing', async () => {
  const { service, dispose } = await mount({ allowFileEdit: false })
  const result = await service.writeFile({ sessionId: SID, path: 'notes.md', content: 'x', baseSha256: 'a'.repeat(64) })
  expect(result.ok).toBe(false)
  expect(!result.ok && result.error.code).toBe('edit-disabled')
  await dispose()
})

it('a mounted service carries the profile marker style onto a failure', async () => {
  const { service, dispose } = await mount({ markerStyle: 'pill' })
  const result = await service.snapshot({ sessionId: SID })
  expect(!result.ok && result.markerStyle).toBe('pill')
  await dispose()
})
