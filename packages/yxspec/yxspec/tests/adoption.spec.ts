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
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import WebRuntime from '@deepseek-ai/dsh-web'
import type { WebFetchProvider } from '@deepseek-ai/dsh-web'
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

/** A three-step stage whose artifacts realize three information items of one process. */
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
        // Declared the way the shipped model declares several of its items: a pattern, which is
        // what the ledger matches a generated batch against and what a collection cannot write to.
        id: 'attributes',
        cell: 'attributes.md',
        title: '需求属性表',
        frozen: false,
        consumes: [],
        produces: [{ item: '软件需求属性与非功能需求表', path: 'project/specs/sw-srs/attributes-*.md' }],
      },
      {
        // The item this step only reads is placed by a `consumes` entry, which is the only
        // path a collection has to land on when no step declares it as a product.
        id: 'review',
        cell: 'review.md',
        title: '需求评审',
        frozen: false,
        consumes: [{ item: '软件需求分析结果', path: 'project/specs/sw-srs/analysis.md' }],
        produces: [],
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

/** What the fetch double answers one URL with. */
interface Answer {
  /** HTTP status; defaults to 200. */
  readonly statusCode?: number
  /** Decoded body; defaults to a one-line document. */
  readonly content?: string
  /** Whether the provider capped the body. */
  readonly truncated?: boolean
  /** When set, the retrieval fails with this message instead of answering. */
  readonly failure?: string
}

/** A fetch provider answering from a script, recording every URL it was asked for. */
function fetchScript(script: Record<string, Answer>, asked: string[] = []): WebFetchProvider {
  return {
    id: 'test-fetch',
    available: () => true,
    fetch: (request) => {
      asked.push(request.url)
      const answer = script[request.url] ?? {}
      if (answer.failure !== undefined) return Promise.reject(new Error(answer.failure))
      return Promise.resolve({
        url: request.url,
        statusCode: answer.statusCode ?? 200,
        body: { kind: 'text', content: answer.content ?? 'collected document\n' },
        truncated: answer.truncated ?? false,
      })
    },
  }
}

/**
 * Mount a host that can record an adoption and reach the web.
 * @param root - the workspace root to mount over.
 * @param provider - the fetch provider the web service selects.
 * @returns the context, the service, and the URLs the provider was asked for.
 */
async function mountCollecting(root: string, provider: WebFetchProvider): Promise<{
  readonly ctx: Context
  readonly service: YxspecService
}> {
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await bootStorage(ctx, new MemoryMediaPool())
  await ctx.plugin(WebRuntime, {})
  ctx.web.registerFetchProvider(provider)
  return { ctx, service: await mountService(ctx, root) }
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

  it('waits for a store that is still opening instead of reporting it missing', async () => {
    // The first write can arrive between the facility landing and its tables being readable — the
    // effect that opens the store is asynchronous — and an operator who adopts a document in that
    // window must not be told the deployment has nowhere to keep it.
    const root = await workspace()
    await document(root, 'project/legacy/srs.md')
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    const service = await mountService(ctx, root)
    await ctx.plugin(Storage)
    ctx.storage.backend.register('memory', new MemoryStorageBackend(new MemoryMediaPool()))
    const facility = new DomainFacility(ctx, { backend: 'memory', routes: {} })
    let release: () => void = () => {}
    const held = new Promise<void>((resolve) => { release = resolve })
    ctx.provide('storageDomain', {
      get: (name: string) => facility.get(name),
      open: async (spec: unknown) => { await held; return facility.open(spec as never) },
    } as never)
    // Let the injection layer reach the open it is now waiting on, which is the state the write
    // below arrives in.
    await new Promise((resolve) => { setTimeout(resolve, 0) })
    const writing = service.recordAdoption('软件需求规格书', 'project/legacy/srs.md')
    release()
    await expect(writing).resolves.toBeTruthy()
    expect(service.isAdopted('软件需求规格书')).toBe(true)
  })

  it('reports a store that failed to open rather than one that was never mounted', async () => {
    // Two different problems, and the operator acts on them differently: a deployment with no
    // storage seam at all, and one whose medium holds a version this domain cannot read.
    const root = await workspace()
    await document(root, 'project/legacy/srs.md')
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    const service = await mountService(ctx, root)
    const pool = new MemoryMediaPool()
    pool.versions.set('yxspec_adoption', 7)
    await bootStorage(ctx, pool)
    await expect(service.recordAdoption('软件需求规格书', 'project/legacy/srs.md'))
      .rejects.toThrow(/采纳记录存储未能打开/)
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

describe('collecting a document from a URL', () => {
  /** The path the stage model declares for the item under test. */
  const DECLARED = 'project/specs/sw-srs/sw-srs-a.md'
  const URL = 'https://example.test/srs.md'

  it('lands the served document where the item is declared, and records the adoption', async () => {
    const root = await workspace()
    const asked: string[] = []
    const { service } = await mountCollecting(root, fetchScript({
      [URL]: { content: '# 软件需求规格书\n' },
    }, asked))
    expect(await service.collectAdoption('软件需求规格书', URL))
      .toEqual({ item: '软件需求规格书', path: DECLARED, source: 'url' })
    expect(asked).toEqual([URL])
    expect(await readFile(resolve(root, DECLARED), 'utf8')).toBe('# 软件需求规格书\n')
    // The binding is where the document landed, so every consumer reads the collected file.
    expect(service.stages()[0]?.steps[0]?.produces).toEqual([
      { item: '软件需求规格书', path: DECLARED },
    ])
  })

  it('collects at the path a step declares as an input when no step produces it', async () => {
    const root = await workspace()
    const url = 'https://example.test/analysis.md'
    const { service } = await mountCollecting(root, fetchScript({ [url]: {} }))
    expect(await service.collectAdoption('软件需求分析结果', url))
      .toMatchObject({ path: 'project/specs/sw-srs/analysis.md', source: 'url' })
    expect(await readFile(resolve(root, 'project/specs/sw-srs/analysis.md'), 'utf8'))
      .toBe('collected document\n')
  })

  it('refuses a URL that answers with no usable document', async () => {
    const root = await workspace()
    const script = {
      'https://example.test/missing.md': { statusCode: 404 },
      'https://example.test/capped.md': { truncated: true },
      'https://example.test/empty.md': { content: '' },
    }
    const { service } = await mountCollecting(root, fetchScript(script))
    await expect(service.collectAdoption('软件需求规格书', 'https://example.test/missing.md'))
      .rejects.toThrow('应答 HTTP 404')
    await expect(service.collectAdoption('软件需求规格书', 'https://example.test/capped.md'))
      .rejects.toThrow('被截断')
    await expect(service.collectAdoption('软件需求规格书', 'https://example.test/empty.md'))
      .rejects.toThrow('没有返回正文')
    expect(service.isAdopted('软件需求规格书')).toBe(false)
    await expect(readFile(resolve(root, DECLARED), 'utf8')).rejects.toThrow()
  })

  it('reports a failed retrieval with the URL it tried', async () => {
    const root = await workspace()
    const { service } = await mountCollecting(root, fetchScript({
      [URL]: { failure: 'WEB_PROVIDER_UNAVAILABLE' },
    }))
    await expect(service.collectAdoption('软件需求规格书', URL))
      .rejects.toThrow(`收集 ${URL} 失败：WEB_PROVIDER_UNAVAILABLE`)
  })

  it('refuses to collect over a document the workspace already holds', async () => {
    const root = await workspace()
    await document(root, DECLARED)
    const { service } = await mountCollecting(root, fetchScript({ [URL]: {} }))
    await expect(service.collectAdoption('软件需求规格书', URL))
      .rejects.toThrow('不再用 URL 收集覆盖它')
    expect(await readFile(resolve(root, DECLARED), 'utf8')).toBe('held document\n')
  })

  it('leaves nothing behind when the document cannot be written', async () => {
    const root = await workspace()
    // `project/specs` is a file, so the declared document has no directory to land in.
    await document(root, 'project/specs')
    const { service } = await mountCollecting(root, fetchScript({ [URL]: {} }))
    await expect(service.collectAdoption('软件需求规格书', URL)).rejects.toThrow()
    expect(service.isAdopted('软件需求规格书')).toBe(false)
  })

  it('refuses an item the standard does not define, and one the model does not place', async () => {
    const root = await workspace()
    const { service } = await mountCollecting(root, fetchScript({ [URL]: {} }))
    await expect(service.collectAdoption('并不存在的信息项', URL))
      .rejects.toThrow('标准目录中没有信息项')
    await expect(service.collectAdoption('系统需求规格书', URL))
      .rejects.toThrow('没有为信息项')
  })

  it('refuses to collect into a declared path pattern', async () => {
    // The shipped model declares several items at `…-*.md`, where the asterisk is what the ledger
    // matches generated files against. Writing there would land a document whose name carries the
    // `*` itself, so those items are bound locally instead.
    const root = await workspace()
    const { service } = await mountCollecting(root, fetchScript({ [URL]: {} }))
    await expect(service.collectAdoption('软件需求属性与非功能需求表', URL))
      .rejects.toThrow('声明的是路径模式')
    expect(service.isAdopted('软件需求属性与非功能需求表')).toBe(false)
  })

  it('refuses to collect on a deployment that mounts no web service', async () => {
    const root = await workspace()
    const { service } = await mount(root)
    await expect(service.collectAdoption('软件需求规格书', URL)).rejects.toThrow('未挂载 web')
  })
})

describe('migrating an adopted document’s metadata', () => {
  /** The document the project holds, and the sidecar that states what it is. */
  const HELD = 'project/legacy/已维护的软件需求.md'
  const SIDECAR = 'project/legacy/已维护的软件需求.meta.json'

  /** Write one sidecar beside a document the test adopted. */
  async function sidecar(root: string, metadata: unknown): Promise<void> {
    const absolute = resolve(root, SIDECAR)
    await mkdir(join(absolute, '..'), { recursive: true })
    await writeFile(absolute, JSON.stringify(metadata), 'utf8')
  }

  /** Adopt the held document, so the migration has something to bring to standard. */
  async function adopted(root: string) {
    await document(root, HELD)
    const { service } = await mount(root)
    await service.recordAdoption('软件需求规格书', HELD)
    return service
  }

  it('asks for the fields the document does not state, and derives the ones the item does', async () => {
    const root = await workspace()
    const service = await adopted(root)
    const request = await service.metadataRequestOf('软件需求规格书')
    expect(request).toMatchObject({
      item: '软件需求规格书',
      path: HELD,
      sidecar: SIDECAR,
      derived: [
        { name: 'doc_name', value: '软件需求规格书' },
        { name: 'process', value: 'SWE.1' },
        { name: 'info_item', value: '17-00' },
      ],
    })
    // Every field the standard lists and the document does not carry, and nothing else.
    expect(request.fields.map(field => field.name)).toEqual([
      'doc_id', 'version', 'status', 'owner', 'reviewers', 'approved_by',
      'upstream', 'downstream', 'baseline_date',
    ])
    expect(request.fields.find(field => field.name === 'status')?.choices)
      .toEqual(['draft', 'in_review', 'approved', 'baselined', 'obsolete'])
  })

  it('asks only for the fields the document does not satisfy, and keeps the rest', async () => {
    const root = await workspace()
    await document(root, HELD)
    await sidecar(root, { doc_id: 'SWE1-SRS-001', status: 'signed', upstream: ['SYS2-SYRS-001'] })
    const { service } = await mount(root)
    await service.recordAdoption('软件需求规格书', HELD)
    const request = await service.metadataRequestOf('软件需求规格书')
    const byName = new Map(request.fields.map(field => [field.name, field]))
    // A field the document already states to standard is not asked about at all...
    expect(byName.has('doc_id')).toBe(false)
    expect(byName.has('upstream')).toBe(false)
    expect(byName.has('doc_name')).toBe(false)
    // ...while one that departs from the standard is, with what the document holds as the
    // starting point: the migration corrects it rather than keeping it.
    expect(byName.get('status')).toMatchObject({ value: 'signed' })
    // What the document keeps is still there once the migration has run.
    const written = await service.migrateMetadata('软件需求规格书', {
      version: '1.0',
      status: 'approved',
      owner: '系统工程师',
      reviewers: '',
      approved_by: '项目经理',
      downstream: '',
      baseline_date: '2027-02-01',
    })
    expect(written).toMatchObject({
      doc_id: 'SWE1-SRS-001',
      upstream: ['SYS2-SYRS-001'],
      status: 'approved',
    })
  })

  it('writes a sidecar that meets the standard, and leaves the document itself alone', async () => {
    const root = await workspace()
    const service = await adopted(root)
    const written = await service.migrateMetadata('软件需求规格书', {
      doc_id: 'SWE1-SRS-001',
      version: '1.0',
      status: 'baselined',
      owner: '系统工程师',
      reviewers: '张三, 李四',
      approved_by: '项目经理',
      upstream: '',
      downstream: '',
      baseline_date: '2027-02-01',
    })
    expect(written).toMatchObject({
      doc_id: 'SWE1-SRS-001',
      doc_name: '软件需求规格书',
      process: 'SWE.1',
      info_item: '17-00',
      status: 'baselined',
      // A list the operator left empty is written as an empty list, not dropped: the standard's
      // reader asks whether a document has references, and "none" is an answer.
      upstream: [],
      downstream: [],
      reviewers: ['张三', '李四'],
    })
    expect(JSON.parse(await readFile(resolve(root, SIDECAR), 'utf8'))).toEqual(written)
    // The document the project maintains is the document the project maintains.
    expect(await readFile(resolve(root, HELD), 'utf8')).toBe('held document\n')
    // And the request is answered: nothing is left to ask for.
    expect((await service.metadataRequestOf('软件需求规格书')).fields).toEqual([])
  })

  it('refuses a migration that would leave the document short of the standard', async () => {
    const root = await workspace()
    const service = await adopted(root)
    await expect(service.migrateMetadata('软件需求规格书', { doc_id: 'SWE1-SRS-001' }))
      .rejects.toThrow('元数据仍需填写字段「version」')
    await expect(service.migrateMetadata('软件需求规格书', {
      doc_id: 'SWE1-SRS-001',
      version: '1.0',
      status: 'signed',
      owner: '系统工程师',
      reviewers: '',
      approved_by: '项目经理',
      upstream: '',
      downstream: '',
      baseline_date: '2027-02-01',
    })).rejects.toThrow('迁移后的元数据仍不符合标准')
    // Neither refusal wrote anything: the document still carries no sidecar.
    await expect(readFile(resolve(root, SIDECAR), 'utf8')).rejects.toThrow()
  })

  it('refuses to migrate an item that is not adopted, or one whose path is not a document', async () => {
    const root = await workspace()
    const service = await adopted(root)
    await expect(service.metadataRequestOf('软件需求属性与非功能需求表'))
      .rejects.toThrow('没有被采纳')
    await service.recordAdoption('软件需求分析结果', HELD)
    // The step declares this item at a directory-style path with no extension, which carries no
    // sidecar a migration could write.
    const directory = 'project/specs/sw-srs'
    await mkdir(resolve(root, directory), { recursive: true })
    await writeFile(resolve(root, `${directory}/entry`), 'x', 'utf8')
    const other = await mount(root)
    await other.service.recordAdoption('软件需求分析结果', `${directory}/entry`)
    await expect(other.service.metadataRequestOf('软件需求分析结果'))
      .rejects.toThrow('不是一个文档文件')
  })

  it('refuses to read a sidecar that is not a JSON object', async () => {
    const root = await workspace()
    await document(root, HELD)
    await sidecar(root, ['not', 'an', 'object'])
    const { service } = await mount(root)
    await service.recordAdoption('软件需求规格书', HELD)
    await expect(service.metadataRequestOf('软件需求规格书')).rejects.toThrow('不是 JSON 对象')
    await writeFile(resolve(root, SIDECAR), '{ not json', 'utf8')
    await expect(service.metadataRequestOf('软件需求规格书')).rejects.toThrow('不是合法 JSON')
  })
})
