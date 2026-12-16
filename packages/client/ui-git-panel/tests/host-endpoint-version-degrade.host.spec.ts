/**
 * The `dbGitPanel/version` endpoint's degradation contract.
 *
 * The local view reads this package's own package.json and the remote check
 * reaches GitHub; a missing or corrupt manifest, or a read that fails for any
 * other reason, must come back as a typed `0.0.0` answer carrying the message
 * rather than rejecting the RPC. Both underlying reads are replaced here so the
 * throw is what the endpoint sees — the real manifest in the checkout is valid,
 * which is the one input that cannot produce this arm.
 */
import { expect, it, vi } from 'vitest'

import { Context } from '@deepseek-ai/cordis'

/** What the replaced manifest reads throw for the current case. */
const versionState = vi.hoisted((): { failure: unknown } => ({ failure: undefined }))

vi.mock('../src/host/version.ts', async (importOriginal): Promise<unknown> => {
  const actual = await importOriginal<Record<string, unknown>>()
  const refuse = async (): Promise<never> => { throw versionState.failure }
  return { ...actual, readVersionInfo: refuse, checkLatestVersion: refuse }
})

import * as plugin from '../src/host/index.ts'
import type { GitPanelService } from '../src/host/index.ts'

/** A mounted host half plus the teardown that unregisters it. */
interface Mounted {
  readonly service: GitPanelService
  readonly dispose: () => Promise<void>
}

/**
 * Mount the host half with services the version endpoint never touches.
 * @returns the registered service and the teardown for this mount.
 */
async function mount (): Promise<Mounted> {
  const ctx = new Context()
  ctx.provide('subprocess', { spawn (): never { throw new Error('version must not spawn') } })
  ctx.provide('sessions', { get: () => undefined })
  ctx.provide('sessionPersistence', { stat: async () => undefined })
  const fiber = ctx.plugin(plugin, {})
  await fiber
  const service = ctx.get('dbGitPanel') as GitPanelService | undefined
  if (service === undefined) throw new Error('the mount registers the service')
  return { service, dispose: async () => { await fiber.dispose() } }
}

it('an unreadable manifest degrades the local view to 0.0.0 with the message', async () => {
  versionState.failure = new Error('manifest unreadable')
  const { service, dispose } = await mount()
  const info = await service.version({})
  expect(info.current).toBe('0.0.0')
  expect(info.updateAvailable).toBe(false)
  expect(info.checkedRemote).toBe(false)
  expect(info.error).toBe('manifest unreadable')
  await dispose()
})

it('a read that fails without an Error degrades to a generic message', async () => {
  versionState.failure = 'the registry refused'
  const { service, dispose } = await mount()
  const info = await service.version({})
  expect(info.current).toBe('0.0.0')
  expect(info.error).toBe('version unavailable')
  await dispose()
})

it('the remote check degrades the same way', async () => {
  versionState.failure = new Error('manifest unreadable')
  const { service, dispose } = await mount()
  const info = await service.version({ check: true })
  expect(info.current).toBe('0.0.0')
  expect(info.checkedRemote).toBe(false)
  expect(info.error).toBe('manifest unreadable')
  await dispose()
})
