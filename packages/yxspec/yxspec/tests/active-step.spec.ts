/**
 * The step a Session is working, remembered across a restart.
 *
 * The in-memory step is what governs a running process, and it dies with it: a Host restart
 * rebuilds every agent and mints each a new identity, so a gate that read only the memory would
 * silently stop applying — the deadlock the gate's own repair stop exists to end. The record is
 * therefore keyed by the Session, and what this module pins is exactly that: a step taken before
 * the restart is read after it, an agent of that Session is the one it applies to, and a
 * deployment that mounts no domain storage keeps the in-memory behaviour it had.
 * @module
 */

import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { MemoryMediaPool, MemoryStorageBackend } from '../../../storage/storage-domain/tests/helpers/memory-backend.ts'
import YxspecService from '../src/index.ts'
import type { YxspecStage } from '../src/index.ts'

const cleanups: Array<() => unknown> = []
/** The service the last mount left running, disposed by the next one. */
let current: { dispose: () => unknown } | undefined
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup()
  cleanups.length = 0
})

/** One stage, so a step id resolves. */
const STAGES: YxspecStage[] = [{
  id: 'swe-arch',
  title: '软件架构设计',
  aspice: 'SWE.2',
  group: 'design',
  steps: [
    { id: 'mapping', cell: '01.md', title: 'SWR→模块映射', frozen: false, consumes: [], produces: [] },
  ],
}]

/** An agent as the pipeline hands one over: an identity and the Session it works in. */
function agent(id: string, session = 's1'): object {
  return { id, session: { id: session } }
}

/**
 * Mount the service over a throwaway workspace, optionally with the domain storage a deployment
 * that remembers steps has.
 * @param root - the workspace root to mount over.
 * @param storage - `undefined` mounts the domain facility first, `'none'` mounts none.
 * @returns the mounted service.
 */
async function host(storage: 'yes' | 'none' = 'yes'): Promise<Context> {
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  if (storage === 'yes') {
    await ctx.plugin(Storage)
    ctx.storage.backend.register('memory', new MemoryStorageBackend(new MemoryMediaPool()))
    ctx.provide('storageDomain', new DomainFacility(ctx, { backend: 'memory', routes: {} }))
  }
  return ctx
}

/**
 * Mount one service over , replacing the one before it: the second mount is what a restart
 * amounts to for this seam, and the host's storage is what outlives it.
 */
async function mount(ctx: Context, root: string): Promise<YxspecService> {
  await current?.dispose()
  const fiber = await ctx.plugin(YxspecService, { workspaceRoot: root, stages: STAGES })
  current = fiber
  cleanups.push(() => fiber.dispose())
  if (ctx.yxspec === undefined) throw new Error('the service did not register')
  return ctx.yxspec
}

/** A throwaway workspace root, removed with the test that made it. */
async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-yxspec-active-step-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  return root
}

describe('the recorded step', () => {
  it('is read after a restart by an agent of the Session that took it', async () => {
    const root = await workspace()
    // The host's storage outlives the service, which is what a restart leaves behind.
    const ctx = await host()
    const before = await mount(ctx, root)
    expect(before.setActiveStep(agent('first'), 'swe-arch', 'mapping')).toBe(true)
    // The write lands behind the call, so the restart is rehearsed by mounting again until the
    // record is what the new process reads — which is also what fails if it is never written.
    // The store opens asynchronously, so the step is taken again on each attempt: the poll is what
    // makes this deterministic without a sleep, and it still fails when no record is ever written.
    await expect.poll(async () => {
      // Each attempt is its own running process: it takes the step and the next one reads it.
      const live = await mount(ctx, root)
      live.setActiveStep(agent('first'), 'swe-arch', 'mapping')
      return (await mount(ctx, root)).activeStep(agent('second'))?.step.id
    }).toBe('mapping')
    // A Session that never took a step is not armed by another Session's record.
    expect((await mount(ctx, root)).activeStep(agent('third', 'other-session'))).toBeUndefined()
  })

  it('stops applying once the step is cleared, for the record as well as the memory', async () => {
    const root = await workspace()
    const ctx = await host()
    const before = await mount(ctx, root)
    before.setActiveStep(agent('first'), 'swe-arch', 'mapping')
    await expect.poll(async () => {
      const live = await mount(ctx, root)
      live.setActiveStep(agent('first'), 'swe-arch', 'mapping')
      return (await mount(ctx, root)).activeStep(agent('second'))?.stage.id
    }).toBe('swe-arch')
    // The removal is written behind the call, so a later restart stops reading the step.
    await expect.poll(async () => {
      const live = await mount(ctx, root)
      live.clearActiveStep(agent('second'))
      return (await mount(ctx, root)).activeStep(agent('fourth')) === undefined
    }).toBe(true)
  })

  it('keeps the in-memory behaviour when the deployment mounts no domain storage', async () => {
    const root = await workspace()
    const ctx = await host('none')
    const service = await mount(ctx, root)
    expect(service.setActiveStep(agent('first'), 'swe-arch', 'mapping')).toBe(true)
    expect(service.activeStep(agent('first'))?.step.id).toBe('mapping')
    // Nothing is recorded, so a process that rebuilt its agents has no step to read.
    expect((await mount(ctx, root)).activeStep(agent('second'))).toBeUndefined()
  })

  it('refuses a step the stage model does not declare, and records nothing', async () => {
    const root = await workspace()
    const service = await mount(await host(), root)
    expect(service.setActiveStep(agent('first'), 'swe-arch', 'no-such-step')).toBe(false)
    expect(service.activeStep(agent('first'))).toBeUndefined()
  })
})
