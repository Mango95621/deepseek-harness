/**
 * Recorded adoptions: the items a project satisfies with a document it already holds, as an
 * operator records them through the host rather than as the project's own `yxspec.json`
 * declares them.
 *
 * What is under test is the binding and its durability — that a record rebinds the artifact
 * every consumer reads, that it outranks the file's declaration of the same item, that a
 * refused recording leaves the model exactly as it was, and that one workspace never reads
 * another's records. The storage stack is the in-memory backend, so a durability failure is
 * injectable rather than waited for.
 * @module
 */

import { afterEach, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import {
  MemoryMediaPool,
  MemoryStorageBackend,
} from '../../../storage/storage-domain/tests/helpers/memory-backend.ts'
import YxspecService from '../src/index.ts'
import type { YxspecStage } from '../src/index.ts'

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup()
  cleanups.length = 0
})

/** A throwaway workspace root, removed with the test that made it. */
async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-yxspec-adoption-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  return root
}

/** Write one document into a workspace, creating its parents. */
async function document(root: string, path: string): Promise<void> {
  const absolute = resolve(root, path)
  await mkdir(dirname(absolute), { recursive: true })
  await writeFile(absolute, 'held document\n', 'utf8')
}

/** Write the project's own declaration, creating the root if the test has not. */
async function declaration(root: string, value: unknown): Promise<void> {
  await writeFile(join(root, 'yxspec.json'), JSON.stringify(value), 'utf8')
}

/** A two-step stage whose artifacts realize two information items of one process. */
function declaringStage(): YxspecStage {
  return {
    id: 'swe-analysis',
    title: '软件需求分析',
    aspice: 'SWE.1',
    group: 'requirements',
    steps: [
      {
        id: 'merge',
        cell: 'merge.md',
        title: '合并需求',
        frozen: false,
        consumes: [],
        produces: [{ item: '软件需求规格书', path: 'project/specs/sw-srs/sw-srs-a.md' }],
      },
      {
        id: 'attributes',
        cell: 'attributes.md',
        title: '需求属性表',
        frozen: false,
        consumes: [],
        produces: [{ item: '软件需求属性与非功能需求表', path: 'project/specs/sw-srs/attributes.md' }],
      },
    ],
  }
}

/** Boot the storage stack a host with adopted records has: hub, backend, domain facility. */
async function bootStorage(ctx: Context, pool: MemoryMediaPool): Promise<void> {
  await ctx.plugin(Storage)
  ctx.storage.backend.register('memory', new MemoryStorageBackend(pool))
  const facility = new DomainFacility(ctx, { backend: 'memory', routes: {} })
  ctx.storage.mount('domain', facility)
  ctx.provide('storageDomain', facility)
}

/** One mounted test host. */
interface Harness {
  readonly ctx: Context
  readonly service: YxspecService
  readonly pool: MemoryMediaPool
}

/** Mount the domain service over one workspace of an already-booted host. */
async function mountService(ctx: Context, root: string): Promise<YxspecService> {
  const fiber = await ctx.plugin(YxspecService, { workspaceRoot: root, stages: [declaringStage()] })
  cleanups.push(() => fiber.dispose())
  return ctx.yxspec
}

/**
 * Mount the domain service over a throwaway workspace.
 * @param root - the workspace root to mount over.
 * @param storage - `before` boots the domain facility first (the shipped order), `after`
 *   supplies it once the service is already mounted, and `none` mounts no storage at all.
 * @returns the context, the service, and the media pool a failure can be injected through.
 */
async function mount(
  root: string,
  storage: 'before' | 'after' | 'none' = 'before',
): Promise<Harness> {
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  const pool = new MemoryMediaPool()
  if (storage === 'before') await bootStorage(ctx, pool)
  const service = await mountService(ctx, root)
  if (storage === 'after') {
    await bootStorage(ctx, pool)
    // The child fiber that reads the facility opens the store asynchronously; a recording that
    // lands is proof it did.
    await expect.poll(
      async () => await service.recordAdoption('软件需求规格书', 'project/legacy/srs.md')
        .then(() => true, () => false),
    ).toBe(true)
  }
  return { ctx, service, pool }
}

describe('recorded adoptions', () => {
  it('binds a recorded item where the operator pointed', async () => {
    const root = await workspace()
    await document(root, 'project/legacy/已维护的软件需求.md')
    const { service } = await mount(root)
    expect(await service.recordAdoption('软件需求规格书', 'project/legacy/已维护的软件需求.md'))
      .toEqual({ item: '软件需求规格书', path: 'project/legacy/已维护的软件需求.md', source: 'local' })
    expect(service.isAdopted('软件需求规格书')).toBe(true)
    expect(service.adoptionOf('软件需求规格书')).toEqual({
      item: '软件需求规格书',
      path: 'project/legacy/已维护的软件需求.md',
      source: 'local',
    })
    // The declared path a greenfield project would have generated is gone for that item.
    expect(service.stages()[0]?.steps[0]?.produces).toEqual([
      { item: '软件需求规格书', path: 'project/legacy/已维护的软件需求.md' },
    ])
    expect((await service.snapshot()).adoptions).toEqual([{
      item: '软件需求规格书',
      path: 'project/legacy/已维护的软件需求.md',
      source: 'local',
    }])
  })

  it('holds every record of the workspace, named in order', async () => {
    const root = await workspace()
    await document(root, 'project/legacy/srs.md')
    await document(root, 'project/legacy/attributes.md')
    const { service } = await mount(root)
    await service.recordAdoption('软件需求规格书', 'project/legacy/srs.md')
    await service.recordAdoption('软件需求属性与非功能需求表', 'project/legacy/attributes.md')
    // Ordered by name, so the report does not depend on the order a backend hands rows back in.
    expect((await service.snapshot()).adoptions).toEqual([
      { item: '软件需求属性与非功能需求表', path: 'project/legacy/attributes.md', source: 'local' },
      { item: '软件需求规格书', path: 'project/legacy/srs.md', source: 'local' },
    ])
  })

  it('answers for an item nothing adopted', async () => {
    const root = await workspace()
    const { service } = await mount(root)
    expect(service.isAdopted('软件需求规格书')).toBe(false)
    expect(service.adoptionOf('软件需求规格书')).toBeUndefined()
  })

  it('stores an absolute path inside the workspace relative', async () => {
    const root = await workspace()
    await document(root, 'project/legacy/srs.md')
    const { service } = await mount(root)
    const adoption = await service.recordAdoption(
      '软件需求规格书',
      resolve(root, 'project', 'legacy', 'srs.md'),
    )
    expect(adoption.path).toBe('project/legacy/srs.md')
  })

  it('lets a record decide over the file’s own declaration', async () => {
    const root = await workspace()
    await document(root, 'project/legacy/srs.md')
    await declaration(root, {
      mode: 'brownfield',
      adopted: [{ item: '软件需求规格书', path: 'project/legacy/declared.md' }],
    })
    const { service } = await mount(root)
    await service.recordAdoption('软件需求规格书', 'project/legacy/srs.md')
    // Recording is the later act, and the operator who made it saw the declaration it replaces.
    expect(service.stages()[0]?.steps[0]?.produces).toEqual([
      { item: '软件需求规格书', path: 'project/legacy/srs.md' },
    ])
    expect((await service.snapshot()).adoptions).toEqual([
      { item: '软件需求规格书', path: 'project/legacy/declared.md', source: 'declared' },
      { item: '软件需求规格书', path: 'project/legacy/srs.md', source: 'local' },
    ])
  })

  it('refuses an item the standard does not define', async () => {
    const root = await workspace()
    await document(root, 'project/legacy/srs.md')
    const { service } = await mount(root)
    await expect(service.recordAdoption('并不存在的信息项', 'project/legacy/srs.md'))
      .rejects.toThrow('标准目录中没有信息项')
  })

  it('refuses a document outside the workspace', async () => {
    const root = await workspace()
    const { service } = await mount(root)
    for (const outside of [resolve(root, '..', 'elsewhere.md'), '..', '.']) {
      await expect(service.recordAdoption('软件需求规格书', outside))
        .rejects.toThrow('必须是本工作区内的文件')
    }
  })

  it('refuses a path that names no file in the workspace', async () => {
    const root = await workspace()
    await document(root, 'project/legacy/srs.md')
    const { service } = await mount(root)
    await expect(service.recordAdoption('软件需求规格书', 'project/legacy/absent.md'))
      .rejects.toThrow('没有可采纳的文件')
    await expect(service.recordAdoption('软件需求规格书', 'project/legacy'))
      .rejects.toThrow('没有可采纳的文件')
  })

  it('leaves the model alone when the record does not reach the medium', async () => {
    const root = await workspace()
    await document(root, 'project/legacy/srs.md')
    const { service, pool } = await mount(root)
    pool.failNextWrites = 1
    await expect(service.recordAdoption('软件需求规格书', 'project/legacy/srs.md')).rejects.toThrow()
    expect(service.isAdopted('软件需求规格书')).toBe(false)
    expect(service.stages()[0]?.steps[0]?.produces).toEqual([
      { item: '软件需求规格书', path: 'project/specs/sw-srs/sw-srs-a.md' },
    ])
  })

  it('drops a record without touching the file’s declaration', async () => {
    const root = await workspace()
    await document(root, 'project/legacy/srs.md')
    await declaration(root, {
      adopted: [{ item: '软件需求规格书', path: 'project/legacy/declared.md' }],
    })
    const { service } = await mount(root)
    await service.recordAdoption('软件需求规格书', 'project/legacy/srs.md')
    expect(await service.forgetAdoption('软件需求规格书')).toBe(true)
    // The declaration belongs to the project; the operator who wants it gone edits the file.
    expect((await service.snapshot()).adoptions).toEqual([
      { item: '软件需求规格书', path: 'project/legacy/declared.md', source: 'declared' },
    ])
    expect(service.stages()[0]?.steps[0]?.produces).toEqual([
      { item: '软件需求规格书', path: 'project/legacy/declared.md' },
    ])
    expect(await service.forgetAdoption('软件需求规格书')).toBe(false)
  })

  it('reads only the records its own workspace holds', async () => {
    const root = await workspace()
    const mine = await workspace()
    await document(root, 'project/legacy/srs.md')
    const { service, pool } = await mount(root)
    await service.recordAdoption('软件需求规格书', 'project/legacy/srs.md')
    // A second host over the same medium, pointed at another workspace: the row is the first
    // root's, and one project's adoption is not another's.
    const otherCtx = new Context()
    cleanups.push(() => otherCtx.fiber.dispose())
    await bootStorage(otherCtx, pool)
    const other = await mountService(otherCtx, mine)
    expect(service.isAdopted('软件需求规格书')).toBe(true)
    expect(other.isAdopted('软件需求规格书')).toBe(false)
  })

  it('opens the store for a facility mounted after the service', async () => {
    const root = await workspace()
    await document(root, 'project/legacy/srs.md')
    const { service } = await mount(root, 'after')
    expect(service.isAdopted('软件需求规格书')).toBe(true)
  })

  it('refuses to record on a deployment that mounts no domain storage', async () => {
    const root = await workspace()
    await document(root, 'project/legacy/srs.md')
    const { service } = await mount(root, 'none')
    await expect(service.recordAdoption('软件需求规格书', 'project/legacy/srs.md'))
      .rejects.toThrow('未挂载领域存储')
    await expect(service.forgetAdoption('软件需求规格书')).rejects.toThrow('未挂载领域存储')
  })
})
