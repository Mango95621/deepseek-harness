/**
 * The `yxspec` Remote namespace: the process state the desktop client renders.
 *
 * The controller is a projection and owns no rules — every value it returns
 * comes from `ctx.yxspec` and `ctx.yxspecArtifacts`, the same seams the gate and
 * freeze plugins consume. These specs pin that: the projection's shape, the
 * re-stat on every query, and the actionable failure when a seam is not mounted.
 * @module
 */

import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import WebRuntime from '@deepseek-ai/dsh-web'
import type { WebFetchProvider } from '@deepseek-ai/dsh-web'
import { MemoryMediaPool, MemoryStorageBackend } from '../../../storage/storage-domain/tests/helpers/memory-backend.ts'
import { remoteErrorOf, remoteMethods } from '@deepseek-ai/dsh-typert-protocol'
import YxspecService from '@deepseek-ai/dsh-yxspec'
import type { YxspecStage } from '@deepseek-ai/dsh-yxspec'
import { YxspecArtifactLedger, YxspecProjects } from '@deepseek-ai/dsh-yxspec-artifact'
import YxspecController from '../src/index.ts'
// Type-only: `remote.ts` carries the `ctx.yxspecRemoteController` Context merge.
import type {} from '../src/remote.ts'

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup()
  cleanups.length = 0
})

const MAPPING = 'project/inputs/extracted/swe-arch/mod-swr-mapping.json'
const SYMBOLS = 'project\\inputs\\extracted\\swe-arch\\swr-impl-symbols.json'

/** One two-step stage: `mapping` declares nothing, `freeze` declares both inputs. */
const STAGES: YxspecStage[] = [{
  id: 'swe-arch',
  title: '软件架构设计',
  aspice: 'SWE.2',
  group: 'design',
  steps: [
    {
      id: 'mapping', cell: '01-mapping.md', title: 'SWR→模块映射', frozen: false,
      consumes: [],
      produces: [{ item: '软件架构设计说明书', path: MAPPING }],
    },
    {
      id: 'freeze', cell: '02-freeze.md', title: '❄ 映射冻结', frozen: true,
      consumes: [
        { path: MAPPING },
        { path: SYMBOLS },
      ],
      produces: [{ path: SYMBOLS }],
      gateScript: 'scripts/freeze-user-confirm.py',
    },
  ],
}]

/** A fresh scratch workspace, removed after the test. */
async function scratch(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-yxspec-api-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  return root
}

/** Write one file under `root`, creating parents. */
async function seed(root: string, rel: string, body = '{}'): Promise<void> {
  const absolute = join(root, ...rel.split('/'))
  await mkdir(join(absolute, '..'), { recursive: true })
  await writeFile(absolute, body, 'utf8')
}

/** Boot the domain storage a deployment that records adoptions has: hub, backend, facility. */
async function bootDomainStorage(ctx: Context): Promise<void> {
  await ctx.plugin(Storage)
  ctx.storage.backend.register('memory', new MemoryStorageBackend(new MemoryMediaPool()))
  const facility = new DomainFacility(ctx, { backend: 'memory', routes: {} })
  ctx.storage.mount('domain', facility)
  ctx.provide('storageDomain', facility)
}

/** A fetch provider that serves one body for every URL the web service asks it for. */
function fetchServing(content: string): WebFetchProvider {
  return {
    id: 'test-fetch',
    available: () => true,
    fetch: request => Promise.resolve({
      url: request.url,
      statusCode: 200,
      body: { kind: 'text', content },
      truncated: false,
    }),
  }
}

/**
 * Mount the domain service, the ledger, and the controller the deployment names.
 * @param root - workspace root.
 * @param present - workspace-relative files to seed before mounting.
 * @param options - `domainStorage` boots the domain facility the recording surface needs, and
 *   `web` the fetch provider a URL collection reaches.
 */
async function boot(
  root: string,
  present: readonly string[] = [],
  options: { domainStorage?: boolean; web?: WebFetchProvider } = {},
) {
  for (const rel of present) await seed(root, rel)
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  if (options.domainStorage === true) await bootDomainStorage(ctx)
  if (options.web !== undefined) {
    await ctx.plugin(WebRuntime, {})
    ctx.web.registerFetchProvider(options.web)
  }
  await ctx.plugin(YxspecService, { workspaceRoot: root, stages: STAGES })
  const ledger = await ctx.plugin(YxspecArtifactLedger)
  cleanups.push(() => ledger.dispose())
  // The deployment mounts what resolves a project's services beside them: the same service the
  // tool guards and the Remote owner read, so a spec exercises the shipped resolution.
  const projects = await ctx.plugin(YxspecProjects)
  cleanups.push(() => projects.dispose())
  const fiber = await ctx.plugin(YxspecController)
  cleanups.push(() => fiber.dispose())
  return { ctx, controller: ctx.yxspecController }
}

describe('inputs', () => {
  it('records and names through a declared project, which is the path the pages take', async () => {
    // A declared project mounts on its own scope, and the two defects this pins only appear
    // there: a scope that could not see the deployment's storage, and a domain the deployment's
    // own service had already opened. Both were met by an operator clicking on the page.
    const host = await scratch()
    const tree = join(host, 'YX_Docs')
    await seed(tree, 'project/specification/hicar.doc', 'spec')
    await seed(tree, 'yxspec.json')
    const { ctx, controller } = await boot(host, [], { domainStorage: true })
    ctx.provide('workspaceRegistry', {
      list: () => [{ id: 'ws-1', roots: [tree], title: 'ivi', path: tree }],
      get: (id: string) => (id === 'ws-1' ? { id, roots: [tree], title: 'ivi', path: tree } : undefined),
    } as never)

    const added = await controller.addInput({
      workspaceId: 'ws-1', id: 'hicar', title: '音乐', document: 'project/specification/hicar.doc',
    })
    expect(added.map(view => [view.id, view.title])).toEqual([['hicar', '音乐']])

    const named = await controller.setOwnInput({
      workspaceId: 'ws-1', title: 'HiCar', document: 'project/specification/hicar.doc',
    })
    expect(named.map(view => [view.id, view.title])).toEqual([['.', 'HiCar'], ['hicar', '音乐']])
    // The document the operator stated is what the row carries, not a candidate the host found.
    expect(named[0]?.document).toBe('project/specification/hicar.doc')
  })

  it('lists a declared input with the progress its own tree reached', async () => {
    const root = await scratch()
    // The project declares one input; the input's own tree carries its own declaration and its
    // own products, which is why nothing in the model or the ledger had to learn about inputs.
    await seed(root, 'yxspec.json', JSON.stringify({
      inputs: [{ id: 'hicar', title: 'HiCar 规范', document: 'project/specification/hicar.doc', tree: 'instances/hicar' }],
    }))
    await seed(root, 'instances/hicar/yxspec.json', '{}')
    await seed(root, `instances/hicar/${MAPPING}`)
    const { controller } = await boot(root)

    const [view] = await controller.inputs()
    expect(view?.id).toBe('hicar')
    expect(view?.title).toBe('HiCar 规范')
    expect(view?.treeReady).toBe(true)
    expect(view?.stages).toBe(1)
    expect(view?.completedStages).toBe(0)
    expect(view?.complete).toBe(false)
    expect(view?.currentStage).toBe('swe-arch')
    // `freeze` is the step the tree stands after (`mapping` landed its product) and it owes the
    // one product only it declares.
    expect(view?.currentStep).toBe('mapping')
    expect(view?.missing).toEqual([SYMBOLS])
  })

  it('reports an input whose tree is not there yet as not started, without failing the list', async () => {
    const root = await scratch()
    await seed(root, 'yxspec.json', JSON.stringify({
      inputs: [{ id: 'platform', title: '平台规范', document: 'project/specification/platform.pdf', tree: 'instances/platform' }],
    }))
    const { controller } = await boot(root)

    const [view] = await controller.inputs()
    expect(view).toMatchObject({ id: 'platform', treeReady: false, stages: 0, complete: false, missing: [] })
  })

  it('reports nothing for a project that declares no input', async () => {
    const root = await scratch()
    const { controller } = await boot(root)
    expect(await controller.inputs()).toEqual([])
  })

  it('reads one input\'s own stage detail, through its tree rather than a registration', async () => {
    const root = await scratch()
    await seed(root, 'yxspec.json', JSON.stringify({
      inputs: [{ id: 'hicar', title: 'HiCar 规范', document: 'project/specification/hicar.doc', tree: 'instances/hicar' }],
    }))
    await seed(root, 'instances/hicar/yxspec.json', '{}')
    await seed(root, `instances/hicar/${MAPPING}`)
    const { controller } = await boot(root)

    const status = await controller.inputStatus({ id: 'hicar' })
    expect(status.root).toBe(join(root, 'instances', 'hicar'))
    expect(status.stages).toHaveLength(1)
    expect(status.stages[0]).toMatchObject({ id: 'swe-arch', landed: false, completedSteps: 1 })
    expect(status.stages[0]?.missing).toEqual([SYMBOLS])
  })

  it('refuses an input the project does not declare', async () => {
    const root = await scratch()
    const { controller } = await boot(root)
    await expect(controller.inputStatus({ id: 'ghost' })).rejects.toThrow(/ghost/)
  })

  it('creates an input\'s tree, seeds its declaration, copies the document in, and lists it', async () => {
    const root = await scratch()
    await seed(root, 'yxspec.json', JSON.stringify({ caliber: 'kotlin' }))
    await seed(root, 'project/specification/hicar.doc', 'the specification')
    const { controller } = await boot(root, [], { domainStorage: true })

    const views = await controller.addInput({
      id: 'hicar',
      title: 'HiCar 规范',
      document: 'project/specification/hicar.doc',
    })

    const [view] = views
    expect(view).toMatchObject({ id: 'hicar', title: 'HiCar 规范', treeReady: true, stages: 1, complete: false })
    expect(view?.tree).toBe(join(root, 'specs', 'hicar'))
    // The instance is self-contained: the document is copied in where its own declaration says
    // specifications live, and the declaration carries the project's settings with no inputs of
    // its own — an instance performs the process rather than owning further inputs.
    expect(await readFile(join(root, 'specs', 'hicar', 'project', 'specification', 'hicar.doc'), 'utf8')).toBe('the specification')
    const seeded = JSON.parse(await readFile(join(root, 'specs', 'hicar', 'yxspec.json'), 'utf8')) as Record<string, unknown>
    expect(seeded).toMatchObject({ caliber: 'kotlin', inputs: [] })
    expect(view?.document).toBe('project/specification/hicar.doc')
  })

  it('refuses a document the project does not hold, and never leaves a half-created instance', async () => {
    const root = await scratch()
    const { controller } = await boot(root, [], { domainStorage: true })
    await expect(controller.addInput({ id: 'ghost', title: '无', document: 'project/specification/ghost.doc' }))
      .rejects.toThrow(/project\/specification\/ghost.doc/)
    expect(await controller.inputs()).toEqual([])
  })

  it('drops only the statement on remove, leaving the instance and its products alone', async () => {
    const root = await scratch()
    await seed(root, 'project/specification/hicar.doc', 'the specification')
    const { controller } = await boot(root, [], { domainStorage: true })
    await controller.addInput({ id: 'hicar', title: 'HiCar 规范', document: 'project/specification/hicar.doc' })
    await seed(root, 'specs/hicar/project/specs/landed.md', '# a product')

    expect(await controller.removeInput({ id: 'hicar' })).toEqual([])
    // The evidence stays: an input that was run is not destroyed by unlisting it.
    expect(await readFile(join(root, 'specs', 'hicar', 'project', 'specs', 'landed.md'), 'utf8')).toBe('# a product')
    const declaration = JSON.parse(await readFile(join(root, 'specs', 'hicar', 'yxspec.json'), 'utf8')) as Record<string, unknown>
    expect(declaration.inputs).toEqual([])
  })
})

describe('informationItems', () => {
  /** The sidecar that describes the fixture's tagged document. */
  const SIDECAR = 'project/inputs/extracted/swe-arch/mod-swr-mapping.meta.json'

  /** The metadata the standard's example carries. */
  function sidecar(overrides: Record<string, unknown> = {}): string {
    return JSON.stringify({
      doc_id: 'SWE2-SAD-001', doc_name: '软件架构设计说明书', process: 'SWE.2', info_item: '04-06',
      version: '1.0', status: 'baselined', owner: '软件架构师', reviewers: [],
      approved_by: '项目经理', upstream: [], downstream: [], baseline_date: '2027-02-01',
      ...overrides,
    })
  }

  it('reports the document behind each item the model places', async () => {
    const root = await scratch()
    await seed(root, MAPPING)
    const { controller } = await boot(root)
    expect(await controller.informationItems(undefined)).toEqual([
      {
        item: '软件架构设计说明书',
        process: 'SWE.2',
        path: MAPPING,
        landed: true,
        findings: [],
      },
    ])
  })

  it('reports what a document departs from the standard on', async () => {
    const root = await scratch()
    await seed(root, MAPPING)
    await seed(root, SIDECAR, sidecar({ status: 'signed', doc_id: undefined }))
    const { controller } = await boot(root)
    const [entry] = await controller.informationItems(undefined)
    const rules = entry?.findings.map(finding => finding.rule) ?? []
    expect(rules).toContain('status')
    expect(rules).toContain('doc_id')
  })

  it('reports a document as not landed without calling that a finding', async () => {
    const root = await scratch()
    const { controller } = await boot(root)
    const [entry] = await controller.informationItems(undefined)
    expect(entry).toMatchObject({ landed: false, findings: [] })
  })

  it('marks the document a project adopted', async () => {
    const root = await scratch()
    await seed(root, MAPPING)
    await seed(root, 'yxspec.json', JSON.stringify({
      mode: 'brownfield',
      adopted: [{ item: '软件架构设计说明书', path: MAPPING }],
    }))
    const { controller } = await boot(root)
    expect((await controller.informationItems(undefined))[0])
      .toMatchObject({ adoption: 'declared', landed: true })
  })
})

describe('recording an adoption', () => {
  /** The document a brownfield project already holds, where it keeps it. */
  const HELD = 'project/legacy/已维护的软件架构设计.md'

  it('binds an item to the document the operator pointed at', async () => {
    const root = await scratch()
    await seed(root, HELD)
    const { controller } = await boot(root, [], { domainStorage: true })
    expect(await controller.adopt(undefined, '软件架构设计说明书', HELD)).toEqual([
      {
        item: '软件架构设计说明书',
        process: 'SWE.2',
        path: HELD,
        adoption: 'local',
        landed: true,
        findings: [],
      },
    ])
  })

  it('withdraws a recorded adoption and leaves the file’s declaration alone', async () => {
    const root = await scratch()
    await seed(root, MAPPING)
    await seed(root, HELD)
    await seed(root, 'yxspec.json', JSON.stringify({
      mode: 'brownfield',
      adopted: [{ item: '软件架构设计说明书', path: MAPPING }],
    }))
    const { controller } = await boot(root, [], { domainStorage: true })
    await controller.adopt(undefined, '软件架构设计说明书', HELD)
    expect((await controller.unadopt(undefined, '软件架构设计说明书'))[0])
      .toMatchObject({ path: MAPPING, adoption: 'declared' })
  })

  it('reports a refused recording with the domain service’s own reason', async () => {
    const root = await scratch()
    const { controller } = await boot(root, [], { domainStorage: true })
    try {
      await controller.adopt(undefined, '软件架构设计说明书', 'project/legacy/absent.md')
      throw new Error('expected the recording to fail')
    } catch (error) {
      expect(remoteErrorOf(error)?.code).toBe('yxspec/record-refused')
      expect(remoteErrorOf(error)?.message).toContain('没有可采纳的文件')
    }
  })

  it('collects the document a URL serves at the item’s declared path', async () => {
    const root = await scratch()
    const { controller } = await boot(root, [], {
      domainStorage: true,
      web: fetchServing('# 软件架构设计说明书\n'),
    })
    expect(await controller.collect(undefined, '软件架构设计说明书', 'https://example.test/sad.md')).toEqual([
      {
        item: '软件架构设计说明书',
        process: 'SWE.2',
        path: MAPPING,
        adoption: 'url',
        landed: true,
        findings: [],
      },
    ])
    expect(await readFile(join(root, ...MAPPING.split('/')), 'utf8'))
      .toBe('# 软件架构设计说明书\n')
  })

  it('offers the metadata an adopted document needs, and answers with the migrated report', async () => {
    const root = await scratch()
    await seed(root, HELD)
    const { controller } = await boot(root, [], { domainStorage: true })
    await controller.adopt(undefined, '软件架构设计说明书', HELD)

    const request = await controller.metadataRequest(undefined, '软件架构设计说明书')
    expect(request).toMatchObject({
      item: '软件架构设计说明书',
      path: HELD,
      sidecar: 'project/legacy/已维护的软件架构设计.meta.json',
      derived: [
        { name: 'doc_name', value: '软件架构设计说明书' },
        { name: 'process', value: 'SWE.2' },
        { name: 'info_item', value: '04-06' },
      ],
    })
    // The document carries no metadata at all, so every field is asked for.
    expect(request.fields.map(field => field.name)).toContain('doc_id')

    const values = Object.fromEntries(request.fields.map(field => [field.name, 'x']))
    const report = await controller.conformMetadata(undefined, '软件架构设计说明书', {
      ...values,
      // The closed sets are the standard's: a status outside them is refused by the host.
      status: 'baselined',
      upstream: '',
      downstream: '',
      reviewers: '',
    })
    expect(report[0]).toMatchObject({ adoption: 'local', landed: true, findings: [] })
  })

  it.each([
    ['reads a request for an item nothing adopted', 'metadataRequest', '软件架构设计说明书'],
    ['refuses a migration that would not conform', 'conformMetadata', '软件架构设计说明书'],
  ] as const)('reports %s with the domain service’s reason', async (_name, method, item) => {
    const root = await scratch()
    await seed(root, HELD)
    const { controller } = await boot(root, [], { domainStorage: true })
    try {
      if (method === 'metadataRequest') await controller.metadataRequest(undefined, item)
      else await controller.conformMetadata(undefined, item, { doc_id: 'x' })
      throw new Error('expected the call to fail')
    } catch (error) {
      expect(remoteErrorOf(error)?.code).toBe('yxspec/record-refused')
    }
  })

  it('refuses to record or withdraw on a deployment that mounts no domain storage', async () => {
    const root = await scratch()
    await seed(root, HELD)
    const { controller } = await boot(root)
    for (const call of [
      async () => await controller.adopt(undefined, '软件架构设计说明书', HELD),
      async () => await controller.collect(undefined, '软件架构设计说明书', 'https://example.test/sad.md'),
      async () => await controller.unadopt(undefined, '软件架构设计说明书'),
    ]) {
      try {
        await call()
        throw new Error('expected the call to fail')
      } catch (error) {
        expect(remoteErrorOf(error)?.code).toBe('yxspec/record-refused')
        expect(remoteErrorOf(error)?.message).toContain('未挂载领域存储')
      }
    }
  })
})

describe('the yxspec Remote namespace', () => {
  it('publishes the process namespace from its own service key', async () => {
    const { ctx, controller } = await boot(await scratch())
    expect(controller.typertRemote.serviceKey).toBe('yxspecController')
    expect(controller.typertRemote.namespace).toBe('yxspec')
    expect(remoteMethods(controller).map(marker => marker.method)).toEqual([
      'status',
      'inputStatus',
      'documents',
      'inputs',
      'addInput',
      'setOwnInput',
      'removeInput',
      'declaredArtifacts',
      'declaredArtifactsOf',
      'informationItems',
      'adopt',
      'collect',
      'metadataRequest',
      'conformMetadata',
      'unadopt',
    ])
    // The remote surface mounts alongside it, unconditionally; its own data
    // source is the optional half.
    expect(ctx.yxspecRemoteController.typertRemote.namespace).toBe('yxspecRemote')
  })

  it('projects the identity, stage model, and track map in one call', async () => {
    const root = await scratch()
    await seed(root, 'yxspec.json', JSON.stringify({
      spec_id: 'YX-IVI-1',
      project_name: '车载座舱',
      customer: '雅迅',
      product_type: 'IVI',
    }))
    await seed(root, 'project/config/swe-track-map.json', JSON.stringify({
      tracks: ['mcu', 'mpu'],
      domain_targets: { telemetry: 'mcu', media: 'mpu', ghost: 'nope', bad: 7 },
      domain_targets_evidence: { telemetry: 'CAN 总线' },
    }))
    const { controller } = await boot(root)

    const value = await controller.status(undefined)
    expect(value.identity).toEqual({
      specId: 'YX-IVI-1',
      projectName: '车载座舱',
      customer: '雅迅',
      productType: 'IVI',
    })
    expect(value.root).toBe(root)
    expect(value.tracks).toEqual(['mcu', 'mpu'])
    expect(value.domains).toEqual([
      { domain: 'telemetry', track: 'mcu', hasEvidence: true },
      { domain: 'media', track: 'mpu', hasEvidence: false },
    ])
  })

  it('reads the project a call names, in the tree that project keeps its process in', async () => {
    // One deployment, two projects. The first keeps its deliveries under the documentation
    // tree beside the code, the second at its own root — both are ordinary layouts, and a
    // client asking about one must not be answered with the other.
    const deployment = await scratch()
    const nested = await scratch()
    await seed(nested, 'YX_Docs/yxspec.json', JSON.stringify({ spec_id: 'nested-1', project_name: '嵌套树' }))
    await seed(nested, 'YX_Docs/project/inputs/manifest.json')
    const flat = await scratch()
    await seed(flat, 'yxspec.json', JSON.stringify({ spec_id: 'flat-1', project_name: '平铺树' }))
    const { ctx, controller } = await boot(deployment)
    ctx.provide('workspaceRegistry', {
      list: () => [{ id: 'p1', roots: [nested] }, { id: 'p2', roots: [flat] }],
    } as never)

    // The identity, the model's paths, and the filesystem all come from the named project.
    const first = await controller.status('p1')
    expect(first.identity.specId).toBe('nested-1')
    expect(first.root).toBe(join(nested, 'YX_Docs'))
    // The model is the deployment's own — a project does not restate the process it is run
    // under — while the paths inside it are read in the tree the project keeps.
    expect(first.stages.map(stage => stage.id)).toEqual(['swe-arch'])
    expect(first.stages[0]?.landed).toBe(false)
    expect(first.stages[0]?.missing).toHaveLength(2)
    // The artifact the project seeded is not one of them, because the seeded path is not a
    // declared output of the deployment's model.
    expect(first.stages[0]?.missing).not.toContain('project/inputs/manifest.json')

    const second = await controller.status('p2')
    expect(second.identity.specId).toBe('flat-1')
    expect(second.root).toBe(flat)
    expect(second.stages[0]).toMatchObject({ id: 'swe-arch', landed: false })

    // The deployment's own services are untouched by either: they still read the root their
    // configuration named, which is what a single-project deployment relies on.
    expect((await controller.status(undefined)).identity.specId).toBe('unspecified')
  })

  it('refuses a project the deployment does not declare', async () => {
    const { ctx, controller } = await boot(await scratch())
    ctx.provide('workspaceRegistry', { list: () => [] } as never)
    await expect(controller.status('ghost')).rejects.toMatchObject({ code: 'yxspec/project-unknown' })
  })

  it('reports each stage with its declared inputs still missing', async () => {
    const root = await scratch()
    const { controller } = await boot(root)

    const unlanded = await controller.status(undefined)
    // `status` names its parameter as the *stages* to compute landing for, not
    // the artifacts. Landing is read from what the stage's steps produce, which is
    // also what the step views report, so nothing landed means both are missing.
    expect(unlanded.stages[0]).toMatchObject({ id: 'swe-arch', landed: false })
    expect(unlanded.stages[0]?.missing).toEqual([MAPPING, SYMBOLS])
    expect(unlanded.stages[0]?.steps).toEqual([
      {
        id: 'mapping', cell: '01-mapping.md', title: 'SWR→模块映射', frozen: false,
        consumes: [],
        produces: [MAPPING],
        hasGateScript: false,
      },
      {
        id: 'freeze', cell: '02-freeze.md', title: '❄ 映射冻结', frozen: true,
        consumes: [MAPPING, SYMBOLS],
        produces: [SYMBOLS],
        hasGateScript: true,
      },
    ])
  })

  it('counts the steps a stage has completed, in the order the flow runs them', async () => {
    const root = await scratch()
    const { controller } = await boot(root)
    // Nothing landed: the stage stands before its first step.
    expect((await controller.status(undefined)).stages[0]).toMatchObject({ completedSteps: 0 })

    // The first step produces the mapping the second one freezes, so the stage has moved one step
    // and not two — the count is a position, not a tally of what happens to be on disk.
    await seed(root, MAPPING)
    expect((await controller.status(undefined)).stages[0]).toMatchObject({ completedSteps: 1, landed: false })

    await seed(root, SYMBOLS)
    expect((await controller.status(undefined)).stages[0]).toMatchObject({ completedSteps: 2, landed: true })
  })

  it('re-stats on every query, so a file landing between calls is seen', async () => {
    const root = await scratch()
    const { controller } = await boot(root)
    expect((await controller.status(undefined)).stages[0]?.landed).toBe(false)

    // The ledger holds no cache of its own answer: a second call re-stats, which
    // is what lets the client poll a stage's progress.
    await seed(root, MAPPING)
    await seed(root, SYMBOLS)
    const landed = await controller.status(undefined)
    expect(landed.stages[0]?.landed).toBe(true)
    expect(landed.stages[0]?.missing).toEqual([])
  })

  it('omits landing information for a stage the caller did not ask about', async () => {
    const { controller } = await boot(await scratch())

    // The default is every stage; naming a subset keeps the report bounded while
    // the stage model itself is still returned whole.
    const named = await controller.status(undefined, [])
    expect(named.stages).toHaveLength(1)
    expect(named.stages[0]).not.toHaveProperty('landed')
    expect(named.stages[0]).not.toHaveProperty('missing')

    const kept = await controller.status(undefined, ['swe-arch'])
    expect(kept.stages[0]).toHaveProperty('landed')
  })

  it('lists the declared artifacts once each, POSIX-normalized and sorted', async () => {
    const { controller } = await boot(await scratch())

    // `SYMBOLS` is declared with backslashes in the model; the wire carries one
    // spelling so a client matching paths does not need both.
    expect(await controller.declaredArtifacts(undefined)).toEqual([MAPPING, SYMBOLS.replace(/\\/g, '/')])
    expect(await controller.declaredArtifactsOf(undefined, 'swe-arch'))
      .toEqual([MAPPING, SYMBOLS.replace(/\\/g, '/')])
    expect(await controller.declaredArtifactsOf(undefined, 'ghost')).toEqual([])
  })

  it('lists the specification documents a project already holds', async () => {
    const root = await scratch()
    await seed(root, 'project/specs/aspice.pdf')
    const { ctx, controller } = await boot(root)
    ctx.provide('workspaceRegistry', {
      list: () => [{ id: 'p1', roots: [root] }],
    } as never)

    const found = await controller.documents('p1')
    expect(found.documents.map(view => view.path)).toEqual(['project/specs/aspice.pdf'])
    // The report names the directories walked, absolute, so an operator can compare them
    // against a file manager without knowing how the host resolves a project root.
    expect(found.searched).toContain(join(root, 'project'))
    expect(found.truncated).toBe(false)
  })

  it('returns an empty listing rather than failing on an unmounted registry', async () => {
    const { ctx, controller } = await boot(await scratch())
    // No workspace registry in this context: "this project has no inputs yet" is
    // a state the wizard renders, not an error.
    expect(ctx.get('workspaceRegistry')).toBeUndefined()
    await expect(controller.documents('p1')).resolves.toEqual({ documents: [], searched: [], truncated: false })
  })

  it('widens the search onto the directories the caller added', async () => {
    const root = await scratch()
    const added = await scratch()
    await seed(root, 'project/specs/aspice.pdf')
    await seed(added, 'delivered/prd.docx')
    const { ctx, controller } = await boot(root)
    ctx.provide('workspaceRegistry', {
      list: () => [{ id: 'p1', roots: [root] }],
    } as never)

    // The additions arrive as an argument rather than as host state: this controller stays
    // read-only, and where one operator looked is not a property of the project. The operator's own
    // directory outranks the two the deployment walks on its own.
    const found = await controller.documents('p1', [added])
    expect(found.documents.map(view => view.path)).toEqual(['delivered/prd.docx', 'project/specs/aspice.pdf'])
    expect(found.documents[0]?.rootIndex).toBe(1)
    expect(found.searched).toContain(added)

    // Omitting the parameter searches the project's own layout alone.
    const alone = await controller.documents('p1')
    expect(alone.documents.map(view => view.path)).toEqual(['project/specs/aspice.pdf'])
    expect(alone.searched).not.toContain(added)
  })

  it('fails each read with an actionable code once its seam goes away', async () => {
    const root = await scratch()
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    const svc = await ctx.plugin(YxspecService, { workspaceRoot: root, stages: STAGES })
    const ledger = await ctx.plugin(YxspecArtifactLedger)
    const fiber = await ctx.plugin(YxspecController)
    cleanups.push(() => fiber.dispose())
    expect(ctx.get('yxspecController')).toBeDefined()

    // Disposing the domain service is the deployment-side shape of "the seam this
    // controller projects is not mounted": the read path must answer with the code
    // it declares, not with cordis's "cannot get property without inject".
    await svc.dispose()
    expect(ctx.get('yxspec')).toBeUndefined()
    for (const call of [
      () => ctx.yxspecController.status(undefined),
      () => ctx.yxspecController.declaredArtifacts(undefined),
      () => ctx.yxspecController.declaredArtifactsOf(undefined, 'swe-arch'),
    ]) {
      try {
        await call()
        throw new Error('expected the call to fail')
      } catch (error) {
        expect(remoteErrorOf(error)?.code).toBe('yxspec/service-unavailable')
      }
    }

    // The other seam reports itself by name, so an operator can tell the two apart.
    await ledger.dispose()
    await ctx.plugin(YxspecService, { workspaceRoot: root, stages: STAGES })
    try {
      await ctx.yxspecController.status(undefined)
      throw new Error('expected the call to fail')
    } catch (error) {
      expect(remoteErrorOf(error)?.code).toBe('yxspec/ledger-unavailable')
    }
  })

  it('still lists declared artifacts when only the ledger is unmounted', async () => {
    const root = await scratch()
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await ctx.plugin(YxspecService, { workspaceRoot: root, stages: STAGES })
    const fiber = await ctx.plugin(YxspecController)
    cleanups.push(() => fiber.dispose())

    // The namespace is published even with no ledger: `declaredArtifacts` reads
    // only the stage model, and `status` reports the absent seam by name instead
    // of the whole section vanishing.
    expect(ctx.get('yxspecController')).toBeDefined()
    expect(await ctx.yxspecController.declaredArtifacts(undefined)).toHaveLength(2)
    try {
      await ctx.yxspecController.status(undefined)
      throw new Error('expected the call to fail')
    } catch (error) {
      expect(remoteErrorOf(error)?.code).toBe('yxspec/ledger-unavailable')
    }
  })
})

describe('the yxspecRemote Remote namespace', () => {
  it('publishes the build-server namespace from its own service key', async () => {
    const { ctx } = await boot(await scratch())
    expect(ctx.yxspecRemoteController.typertRemote.serviceKey).toBe('yxspecRemoteController')
    expect(ctx.yxspecRemoteController.typertRemote.namespace).toBe('yxspecRemote')
    expect(remoteMethods(ctx.yxspecRemoteController).map(marker => marker.method))
      .toEqual(['servers', 'browseServer', 'probeServer', 'declareServer'])
  })

  it('projects a declaration to what the browser actually renders', async () => {
    const { ctx } = await boot(await scratch())
    ctx.provide('yxspecRemote', {
      list: async () => [
        {
          serverId: 'build-01',
          title: '构建机',
          destination: 'ci@build.internal',
          projectDirectory: '/srv/yx',
          transport: 'ssh',
          recipes: { compile: { command: 'make' }, unitTest: { command: 'make test' } },
          timeoutMs: 900_000,
          declaredAt: '2026-01-02T03:04:05.000Z',
          lastProbeAt: '2026-01-03T00:00:00.000Z',
          lastPlatform: 'linux',
          lastProbeError: 'Connection refused',
        },
        {
          serverId: 'build-02',
          title: '未探测',
          destination: 'ci@other',
          projectDirectory: '/srv/y2',
          transport: 'ssh',
          recipes: {},
          timeoutMs: 900_000,
          declaredAt: '2026-01-04T00:00:00.000Z',
        },
      ],
    } as never)

    const servers = await ctx.yxspecRemoteController.servers('p1')
    expect(servers).toEqual([
      {
        serverId: 'build-01',
        title: '构建机',
        destination: 'ci@build.internal',
        projectDirectory: '/srv/yx',
        transport: 'ssh',
        recipes: [{ id: 'compile', command: 'make' }, { id: 'unitTest', command: 'make test' }],
        timeoutMs: 900_000,
        declaredAt: '2026-01-02T03:04:05.000Z',
        lastProbeAt: '2026-01-03T00:00:00.000Z',
        lastPlatform: 'linux',
        lastProbeError: 'Connection refused',
      },
      {
        // A server nothing has probed carries none of the probe's fields, and one that
        // declares no recipe carries an empty list rather than nothing.
        serverId: 'build-02',
        title: '未探测',
        destination: 'ci@other',
        projectDirectory: '/srv/y2',
        transport: 'ssh',
        recipes: [],
        timeoutMs: 900_000,
        declaredAt: '2026-01-04T00:00:00.000Z',
      },
    ])
  })

  it('reports an empty list on a deployment that mounts no remote plugin', async () => {
    const { ctx } = await boot(await scratch())
    // A browser-only deployment has no OpenSSH client and no storage domain, so
    // the wizard shows "no server declared yet" instead of failing to load.
    expect(ctx.get('yxspecRemote')).toBeUndefined()
    await expect(ctx.yxspecRemoteController.servers('p1')).resolves.toEqual([])
  })

  it('refuses a server list when no project was named', async () => {
    const { ctx } = await boot(await scratch())
    try {
      await ctx.yxspecRemoteController.servers('')
      throw new Error('expected the call to fail')
    } catch (error) {
      expect(remoteErrorOf(error)?.code).toBe('yxspecRemote/no-project')
    }
  })

  it('declares a server through the service that owns the record', async () => {
    const { ctx } = await boot(await scratch())
    const declared: unknown[] = []
    ctx.provide('yxspecRemote', {
      declare: async (_workspaceId: string, server: unknown) => {
        declared.push(server)
        return {
          workspaceId: 'p1',
          ...server as Record<string, unknown>,
          serverId: (server as { id: string }).id,
          projectDirectory: '/srv/yx',
          declaredAt: '2026-02-03T04:05:06.000Z',
        }
      },
    } as never)

    const view = await ctx.yxspecRemoteController.declareServer('p1', {
      serverId: 'build-01',
      destination: 'ci@build.internal',
      projectDirectory: '/srv/yx/',
      recipes: [
        { id: 'compile', command: 'cmake --build .', outputDirectory: '/srv/yx/out' },
        { id: 'unit', command: 'ctest' },
      ],
    })

    // The draft's optional fields are filled by the host: the label falls back to the id, the
    // timeout to the declared default, and an absent ssh client stays absent rather than
    // becoming an empty string the run would then try to execute.
    expect(declared).toEqual([{
      id: 'build-01',
      title: 'build-01',
      destination: 'ci@build.internal',
      projectDirectory: '/srv/yx/',
      transport: 'ssh',
      recipes: {
        compile: { command: 'cmake --build .', outputDirectory: '/srv/yx/out' },
        unit: { command: 'ctest' },
      },
      timeoutMs: 900_000,
    }])
    expect(view).toEqual({
      serverId: 'build-01',
      title: 'build-01',
      destination: 'ci@build.internal',
      projectDirectory: '/srv/yx',
      transport: 'ssh',
      // The recipes travel with their commands and their own products directories: a
      // re-declaration sends back what the form read, so the record is what the browser holds.
      recipes: [
        { id: 'compile', command: 'cmake --build .', outputDirectory: '/srv/yx/out' },
        { id: 'unit', command: 'ctest' },
      ],
      timeoutMs: 900_000,
      declaredAt: '2026-02-03T04:05:06.000Z',
    })
  })

  it('carries the operator’s optional values through instead of the defaults', async () => {
    const { ctx } = await boot(await scratch())
    const declared: unknown[] = []
    ctx.provide('yxspecRemote', {
      declare: async (_workspaceId: string, server: unknown) => {
        declared.push(server)
        return {
          workspaceId: 'p1',
          ...server as Record<string, unknown>,
          serverId: (server as { id: string }).id,
          declaredAt: '2026-02-03T04:05:06.000Z',
        }
      },
    } as never)

    await ctx.yxspecRemoteController.declareServer('p1', {
      serverId: 'aosp',
      title: '  构建机  ',
      destination: 'ci@aosp',
      projectDirectory: '/srv/aosp',
      captureRevision: true,
      recipes: [{ id: 'ninja', command: 'ninja -C {cwd} OUT={out}', outputDirectory: '/srv/aosp-out' }],
      timeoutMs: 60_000,
      sshExecutable: '/usr/bin/ssh',
    })

    expect(declared).toEqual([{
      id: 'aosp',
      title: '构建机',
      destination: 'ci@aosp',
      projectDirectory: '/srv/aosp',
      captureRevision: true,
      transport: 'ssh',
      recipes: { ninja: { command: 'ninja -C {cwd} OUT={out}', outputDirectory: '/srv/aosp-out' } },
      sshExecutable: '/usr/bin/ssh',
      timeoutMs: 60_000,
    }])
  })

  it('fails loudly when the deployment mounts no build-server service', async () => {
    const { ctx } = await boot(await scratch())
    // Unlike the list, which answers "none declared", a declaration that landed nowhere would
    // look to the operator exactly like one that landed and was not shown.
    try {
      await ctx.yxspecRemoteController.declareServer('p1', {
        serverId: 'build-01',
        destination: 'ci@build.internal',
        projectDirectory: '/srv/yx',
        recipes: [{ id: 'compile', command: 'make' }],
      })
      throw new Error('expected the call to fail')
    } catch (error) {
      expect(remoteErrorOf(error)?.code).toBe('yxspecRemote/service-unavailable')
    }
  })

  it('reports the service’s own reason for refusing a declaration', async () => {
    const { ctx } = await boot(await scratch())
    ctx.provide('yxspecRemote', {
      declare: async () => {
        throw new Error("server 'build-01' projectDirectory must be an absolute server path")
      },
    } as never)

    try {
      await ctx.yxspecRemoteController.declareServer('p1', {
        serverId: 'build-01',
        destination: 'ci@build.internal',
        projectDirectory: 'srv/yx',
        recipes: [{ id: 'compile', command: 'make' }],
      })
      throw new Error('expected the call to fail')
    } catch (error) {
      expect(remoteErrorOf(error)?.code).toBe('yxspecRemote/rejected')
      // The message is the operator's only account of what to fix, so it survives the hop.
      expect((error as Error).message).toContain('projectDirectory must be an absolute server path')
    }
  })

  it('reports what a probe of a declared server found', async () => {
    const { ctx } = await boot(await scratch())
    const asked: string[] = []
    ctx.provide('yxspecRemote', {
      probe: async (workspaceId: string, serverId: string) => {
        asked.push(`${workspaceId}:${serverId}`)
        return { serverId, reachable: true, outputPresent: false, platform: 'Linux' }
      },
    } as never)

    await expect(ctx.yxspecRemoteController.probeServer('p1', 'build-01')).resolves.toEqual({
      serverId: 'build-01', reachable: true, outputPresent: false, platform: 'Linux',
    })
    expect(asked).toEqual(['p1:build-01'])
  })

  it('carries a directory listing back from the host, with no project involved', async () => {
    // The one call here that names a destination rather than a declaration: the operator browses
    // before the declaration exists, so there is no project id to require.
    const { ctx } = await boot(await scratch())
    const asked: unknown[] = []
    ctx.provide('yxspecRemote', {
      browse: async (request: unknown) => {
        asked.push(request)
        return {
          directory: '/users/builder',
          parent: '/users',
          entries: ['projects', 'projects/aosp'],
          depth: 2,
          truncated: false,
        }
      },
    } as never)

    await expect(ctx.yxspecRemoteController.browseServer({ destination: 'builder@farm' })).resolves.toEqual({
      directory: '/users/builder',
      parent: '/users',
      entries: ['projects', 'projects/aosp'],
      depth: 2,
      truncated: false,
    })
    expect(asked).toEqual([{ destination: 'builder@farm' }])
  })

  it('reports a host that refused a listing, rather than an empty directory', async () => {
    const { ctx } = await boot(await scratch())
    ctx.provide('yxspecRemote', {
      browse: async () => { throw new Error("browse directory must be an absolute server path, got 'srv/x'") },
    } as never)

    try {
      await ctx.yxspecRemoteController.browseServer({ destination: 'builder@farm', directory: 'srv/x' })
      throw new Error('expected the call to fail')
    } catch (error) {
      expect(remoteErrorOf(error)?.code).toBe('yxspecRemote/rejected')
      expect((error as Error).message).toContain('must be an absolute server path')
    }
  })

  it('fails loudly when a deployment mounts no build-server service to browse', async () => {
    const { ctx } = await boot(await scratch())
    try {
      await ctx.yxspecRemoteController.browseServer({ destination: 'builder@farm' })
      throw new Error('expected the call to fail')
    } catch (error) {
      expect(remoteErrorOf(error)?.code).toBe('yxspecRemote/service-unavailable')
    }
  })

  it('fails loudly when a deployment mounts no build-server service to probe', async () => {
    const { ctx } = await boot(await scratch())
    try {
      await ctx.yxspecRemoteController.probeServer('p1', 'build-01')
      throw new Error('expected the call to fail')
    } catch (error) {
      expect(remoteErrorOf(error)?.code).toBe('yxspecRemote/service-unavailable')
    }
  })

  it('carries the service\'s own words when it refuses to probe an unknown server', async () => {
    const { ctx } = await boot(await scratch())
    ctx.provide('yxspecRemote', {
      probe: async () => {
        throw new Error("project 'p1' declares no build server 'ghost'; known: build-01")
      },
    } as never)

    try {
      await ctx.yxspecRemoteController.probeServer('p1', 'ghost')
      throw new Error('expected the call to fail')
    } catch (error) {
      expect(remoteErrorOf(error)?.code).toBe('yxspecRemote/rejected')
      expect((error as Error).message).toContain("declares no build server 'ghost'")
    }
  })

  it('refuses a probe when no project was named', async () => {
    const { ctx } = await boot(await scratch())
    try {
      await ctx.yxspecRemoteController.probeServer('', 'build-01')
      throw new Error('expected the call to fail')
    } catch (error) {
      expect(remoteErrorOf(error)?.code).toBe('yxspecRemote/no-project')
    }
  })

  it('refuses a declaration when no project was named', async () => {
    const { ctx } = await boot(await scratch())
    try {
      await ctx.yxspecRemoteController.declareServer('', {
        serverId: 'build-01',
        destination: 'ci@build.internal',
        projectDirectory: '/srv/yx',
        recipes: [{ id: 'compile', command: 'make' }],
      })
      throw new Error('expected the call to fail')
    } catch (error) {
      expect(remoteErrorOf(error)?.code).toBe('yxspecRemote/no-project')
    }
  })
})
