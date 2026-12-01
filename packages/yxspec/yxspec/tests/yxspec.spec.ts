/**
 * The YXSpec domain service, which every enforcement plugin gates on: identity
 * resolution order, the declared stage model, per-agent active-step ownership,
 * and the two deployment files it reads.
 *
 * The service owns no enforcement, so these specs assert what it *answers* —
 * never what it refuses. Identity is the one place a deployment restates state
 * that may also live in the project's own `yxspec.json`, so the precedence
 * between the two is pinned here rather than inferred from the constructor.
 * @module
 */

import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import YxspecService from '../src/index.ts'
import {
  ASPICE_INFORMATION_ITEMS,
  ASPICE_PROCESS_CATALOG,
  aspiceProcessDefinition,
  informationItemByTitle,
  informationItemsByCode,
  informationItemsOf,
  isAspiceProcess,
} from '../src/index.ts'
import type { YxspecArtifact, YxspecSpecIdentity, YxspecStage, YxspecStep } from '../src/index.ts'
import { sessionDeclaresYxspecProcess } from '../src/project.ts'
import type { ProjectScope } from '../src/project.ts'
import { JSON_TOOL_OUTPUT } from '../src/tool-output.ts'

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup()
  cleanups.length = 0
})

/** A throwaway workspace root, removed with the test that made it. */
async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-yxspec-domain-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  return root
}

/** Write a JSON fixture at an absolute path, creating its parents. */
async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, JSON.stringify(value), 'utf8')
}

/** Deployment configuration shape, restated because the package does not export `Config`. */
interface ConfigShape {
  workspaceRoot?: string
  identity?: YxspecSpecIdentity
  trackMapPath?: string
  projectConfigPath?: string
  stages?: YxspecStage[]
}

/** Mount the service over a fresh context and hand back both. */
async function mount(root: string, config: ConfigShape = {}) {
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  const fiber = await ctx.plugin(YxspecService, { workspaceRoot: root, ...config })
  cleanups.push(() => fiber.dispose())
  return { ctx, service: ctx.yxspec }
}

/** One step with the fields a test does not care about filled in. */
function step(id: string, overrides: Partial<YxspecStep> = {}): YxspecStep {
  return { id, cell: `${id}.md`, title: id, frozen: false, consumes: [], produces: [], ...overrides }
}

/** One artifact of a flow that carries no standard information item. */
function at(path: string): YxspecArtifact {
  return { path }
}

/**
 * A two-step stage whose second step is a ❄ point. The first produces the artifact the
 * second consumes, so the walk has something to read the first step's completion from.
 */
function twoStepStage(): YxspecStage {
  return {
    id: 'swe-arch',
    title: '软件架构设计',
    aspice: 'SWE.2',
    group: 'design',
    steps: [
      step('mapping', { produces: [at('project/inputs/mapping.json')] }),
      step('freeze', {
        frozen: true,
        consumes: [at('project/inputs/mapping.json')],
        produces: [at('project/inputs/frozen.json')],
      }),
    ],
  }
}

/** A landed predicate answering from a fixed set of present paths. */
function landedAmong(present: readonly string[]): (path: string) => Promise<boolean> {
  return async (path: string) => present.includes(path)
}

describe('identity resolution', () => {
  it('prefers the deployment config over the project file', async () => {
    const root = await workspace()
    await writeJson(join(root, 'yxspec.json'), {
      spec_id: 'from-file',
      project_name: 'File Project',
      customer: 'File Customer',
      product_type: 'file-type',
    })
    const { service } = await mount(root, {
      identity: {
        specId: 'from-config',
        projectName: 'Config Project',
        customer: 'Config Customer',
        productType: 'config-type',
      },
    })

    expect(service.spec).toEqual({
      specId: 'from-config',
      projectName: 'Config Project',
      customer: 'Config Customer',
      productType: 'config-type',
    })
  })

  it('falls back to the project file, field by field', async () => {
    const root = await workspace()
    // A numeric `spec_id` is not text, so that one field alone must fall through
    // to the placeholder while its neighbours come from the file.
    await writeJson(join(root, 'yxspec.json'), {
      spec_id: 5,
      project_name: 'File Project',
      customer: 'File Customer',
      product_type: 'ivi',
    })
    const { service } = await mount(root)

    expect(service.spec).toEqual({
      specId: 'unspecified',
      projectName: 'File Project',
      customer: 'File Customer',
      productType: 'ivi',
    })
  })

  it('seeds identity from the declaration under the older nested location', async () => {
    // A project written before the file moved still states its identity; the seed has to
    // find it, or a migratable project would silently report the placeholder set.
    const root = await workspace()
    await writeJson(join(root, 'project', 'config', 'yxspec.json'), { spec_id: 'nested' })
    const { service } = await mount(root)
    expect(service.spec.specId).toBe('nested')
  })

  it('prefers the root-level declaration over the nested one', async () => {
    // Both present is the mid-migration state, and the primary location is what the
    // deployment is moving toward: reading the stale copy would pin the old answer.
    const root = await workspace()
    await writeJson(join(root, 'yxspec.json'), { spec_id: 'at-root' })
    await writeJson(join(root, 'project', 'config', 'yxspec.json'), { spec_id: 'nested' })
    const { service } = await mount(root)
    expect(service.spec.specId).toBe('at-root')
  })

  it('treats an empty file field as absent rather than as a name', async () => {
    const root = await workspace()
    await writeJson(join(root, 'yxspec.json'), {
      project_name: '',
      customer: 'File Customer',
    })
    const { service } = await mount(root)

    expect(service.spec.projectName).toBe('unspecified')
    expect(service.spec.customer).toBe('File Customer')
  })

  it('reports the placeholder identity for a workspace with no project file', async () => {
    const { service } = await mount(await workspace())
    expect(service.spec).toEqual({
      specId: 'unspecified',
      projectName: 'unspecified',
      customer: 'unspecified',
      productType: 'unspecified',
    })
  })

  it('ignores a project file that is not JSON', async () => {
    const root = await workspace()
    const path = join(root, 'yxspec.json')
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, 'not json at all', 'utf8')
    const { service } = await mount(root)
    expect(service.spec.specId).toBe('unspecified')
  })

  it('ignores a project file that declares nothing recognisable', async () => {
    const root = await workspace()
    await writeJson(join(root, 'yxspec.json'), { unrelated: true })
    const { service } = await mount(root)
    expect(service.spec.specId).toBe('unspecified')
  })

  it('reads the project file from a configured path instead of any default', async () => {
    const root = await workspace()
    // An explicit path is honored verbatim: the candidate search must not run underneath it,
    // so a root-level file present beside the configured one is not consulted.
    await writeJson(join(root, 'custom', 'identity.json'), { spec_id: 'custom-path' })
    await writeJson(join(root, 'yxspec.json'), { spec_id: 'root-file' })
    const { service } = await mount(root, { projectConfigPath: 'custom/identity.json' })
    expect(service.spec.specId).toBe('custom-path')
  })
})

describe('stage model', () => {
  it('ships the 4.0 chain from requirement intake to system verification when none is declared', async () => {
    const { service } = await mount(await workspace())
    expect(service.stages().map(stage => stage.aspice)).toEqual([
      'ACQ.4', 'SYS.1', 'SYS.2', 'SYS.3', 'SWE.1', 'SWE.2', 'SWE.3', 'SWE.4', 'SWE.5', 'SYS.5',
    ])
  })

  it('names a cell file for every default step', async () => {
    const { service } = await mount(await workspace())
    for (const stage of service.stages()) {
      expect(stage.steps.length).toBeGreaterThan(0)
      for (const declared of stage.steps) {
        expect(declared.cell).toMatch(/^\d+[a-z]?-.*\.md$/)
      }
    }
  })

  it('uses the deployment stage model when one is declared', async () => {
    const { service } = await mount(await workspace(), { stages: [twoStepStage()] })
    expect(service.stages()).toHaveLength(1)
    expect(service.stages()[0]?.id).toBe('swe-arch')
  })

  it('resolves a stage by id, and reports an unknown one as absent', async () => {
    const { service } = await mount(await workspace(), { stages: [twoStepStage()] })
    expect(service.stage('swe-arch')?.title).toBe('软件架构设计')
    expect(service.stage('no-such-stage')).toBeUndefined()
  })

  it('resolves a step across the whole model, with its owning stage', async () => {
    const { service } = await mount(await workspace(), { stages: [twoStepStage()] })
    const found = service.step('freeze')
    expect(found?.stage.id).toBe('swe-arch')
    expect(found?.step.frozen).toBe(true)
    // The scan crosses every stage, so a step id no stage declares ends absent.
    expect(service.step('ghost')).toBeUndefined()
  })

  it('answers frozen-ness, and treats an unknown stage or step as not frozen', async () => {
    const { service } = await mount(await workspace(), { stages: [twoStepStage()] })
    expect(service.isFrozenStep('swe-arch', 'freeze')).toBe(true)
    expect(service.isFrozenStep('swe-arch', 'mapping')).toBe(false)
    expect(service.isFrozenStep('swe-arch', 'ghost')).toBe(false)
    expect(service.isFrozenStep('no-such-stage', 'freeze')).toBe(false)
  })

  it('answers status for only the stages it is asked about', async () => {
    const { service } = await mount(await workspace(), { stages: [twoStepStage()] })
    const status = await service.status('ghost', landedAmong([]))
    expect(status).toEqual({ stage: 'ghost', currentStep: undefined, complete: false })
  })

  it('walks a stage as far as the artifacts its steps produced', async () => {
    const { service } = await mount(await workspace(), { stages: [twoStepStage()] })
    const first = await service.status('swe-arch', landedAmong(['project/inputs/mapping.json']))
    expect(first.currentStep).toBe('mapping')
    expect(first.complete).toBe(false)

    const both = await service.status(
      'swe-arch',
      landedAmong(['project/inputs/mapping.json', 'project/inputs/frozen.json']),
    )
    expect(both.currentStep).toBe('freeze')
    expect(both.complete).toBe(true)

    const none = await service.status('swe-arch', landedAmong([]))
    expect(none.currentStep).toBeUndefined()
    expect(none.complete).toBe(false)
  })

  it('reads completion from what a step produced, not from what it consumes', async () => {
    const { service } = await mount(await workspace(), { stages: [twoStepStage()] })
    // The second step's inputs are all present, and it has still produced nothing, so the
    // walk cannot call the stage complete on them.
    const consuming = await service.status(
      'swe-arch',
      landedAmong(['project/inputs/mapping.json']),
    )
    expect(consuming.complete).toBe(false)
  })

  it('treats a step that writes nothing as complete exactly when the next one is', async () => {
    const review: YxspecStage = {
      id: 'swe-arch', title: '软件架构设计', aspice: 'SWE.2', group: 'design',
      steps: [
        step('mapping', { produces: [at('project/inputs/mapping.json')] }),
        step('review'),
        step('docgen', { produces: [at('project/specs/sw-arch/sw-arch-a.md')] }),
      ],
    }
    const { service } = await mount(await workspace(), { stages: [review] })

    // `review` produces nothing, so it is not a completion point: it is complete only once
    // `docgen` has landed its own artifact.
    const started = await service.status('swe-arch', landedAmong(['project/inputs/mapping.json']))
    expect(started.currentStep).toBe('mapping')

    const documented = await service.status(
      'swe-arch',
      landedAmong(['project/inputs/mapping.json', 'project/specs/sw-arch/sw-arch-a.md']),
    )
    expect(documented.currentStep).toBe('docgen')
    expect(documented.complete).toBe(true)
  })

  it('completes a stage whose last step writes nothing once the one before it landed', async () => {
    const trailing: YxspecStage = {
      id: 'swe-arch', title: '软件架构设计', aspice: 'SWE.2', group: 'design',
      steps: [
        step('mapping', { produces: [at('project/inputs/mapping.json')] }),
        step('report'),
      ],
    }
    const { service } = await mount(await workspace(), { stages: [trailing] })
    const status = await service.status('swe-arch', landedAmong(['project/inputs/mapping.json']))
    expect(status.currentStep).toBe('report')
    expect(status.complete).toBe(true)
  })

  it('treats a step consuming nothing as satisfied, and one with a miss as not', async () => {
    const { service } = await mount(await workspace())
    expect(await service.inputsLanded(step('open'), landedAmong([]))).toBe(true)
    expect(await service.inputsLanded(step('gated', { consumes: [at('a')] }), landedAmong(['a']))).toBe(true)
    expect(await service.inputsLanded(step('gated', { consumes: [at('a')] }), landedAmong([]))).toBe(false)
  })

  it('answers whether a step produced everything it declared', async () => {
    const { service } = await mount(await workspace())
    expect(await service.producedLanded(step('open'), landedAmong([]))).toBe(true)
    expect(await service.producedLanded(step('p', { produces: [at('a'), at('b')] }), landedAmong(['a', 'b']))).toBe(true)
    expect(await service.producedLanded(step('p', { produces: [at('a'), at('b')] }), landedAmong(['a']))).toBe(false)
  })

  it('names the information item behind the shipped model’s main documents', async () => {
    const { service } = await mount(await workspace())
    const tagged = service.stages().flatMap(stage => stage.steps.flatMap(step =>
      [...step.consumes, ...step.produces]
        .filter(artifact => artifact.item !== undefined)
        .map(artifact => `${stage.aspice}/${artifact.item}`),
    ))
    // The mapping is deliberately partial: a flow also passes internal products no process
    // owns, and only the documents an assessment reads carry an item.
    expect(tagged).toContain('SWE.1/软件需求规格书')
    expect(tagged).toContain('SWE.2/软件架构设计说明书')
    expect(tagged).toContain('SWE.4/覆盖率报告')
    expect(tagged).toContain('SYS.5/系统验证规范')
    for (const entry of tagged) {
      const [process, title] = entry.split('/')
      expect(informationItemByTitle(process as never, title as string)).toBeDefined()
    }
  })

  it('refuses an artifact naming an item its process does not own', async () => {
    const root = await workspace()
    const wrongItem = {
      ...twoStepStage(),
      steps: [
        step('mapping', { produces: [{ item: '软件需求规格书', path: 'project/specs/sw-srs' }] }),
        step('freeze', { frozen: true }),
      ],
    }
    // `swe-arch` realizes SWE.2, which owns no requirement document.
    await expect(mount(root, { stages: [wrongItem] })).rejects.toThrow()
  })

  it('refuses a stage whose process the catalog does not define', async () => {
    const root = await workspace()
    const outsideTheModel = { ...twoStepStage(), aspice: 'SWE.9' }
    await expect(mount(root, { stages: [outsideTheModel as never] })).rejects.toThrow()
  })
})

describe('ASPICE 4.0 process catalog', () => {
  it('names each process once, under the group its own id prefix declares', () => {
    const codes = ASPICE_PROCESS_CATALOG.map(process => process.code)
    expect(new Set(codes).size).toBe(codes.length)
    for (const process of ASPICE_PROCESS_CATALOG) {
      expect(process.code.startsWith(`${process.group}.`)).toBe(true)
    }
  })

  it('covers the process groups 4.0 adds to the software process model', () => {
    const groups = new Set(ASPICE_PROCESS_CATALOG.map(process => process.group))
    for (const group of ['HWE', 'MLE', 'VAL', 'MAN', 'SUP', 'SPL', 'ACQ', 'PIM', 'REU']) {
      expect(groups.has(group as never)).toBe(true)
    }
  })

  it('takes the machine-learning processes into scope only conditionally', () => {
    const conditional = ASPICE_PROCESS_CATALOG
      .filter(process => process.inclusion === 'conditional')
      .map(process => process.code)
    expect(conditional).toEqual(['MLE.1', 'MLE.2', 'MLE.3', 'MLE.4', 'SUP.11'])
  })

  it('marks the Basic Scope subset a project cannot tailor away', () => {
    const basic = ASPICE_PROCESS_CATALOG.filter(process => process.basicScope).map(process => process.code)
    expect(basic).toEqual(['MAN.3', 'SUP.1', 'SUP.8', 'SUP.9', 'SUP.10'])
  })

  it('resolves a code to its 4.0 name, and reports an unknown one as absent', () => {
    expect(aspiceProcessDefinition('SWE.5')?.title).toBe('软件组件验证与集成验证')
    expect(aspiceProcessDefinition('SWE.5')?.titleEn)
      .toBe('Software Component Verification and Integration Verification')
    expect(aspiceProcessDefinition('SWE.9')).toBeUndefined()
    expect(isAspiceProcess('SYS.4')).toBe(true)
    expect(isAspiceProcess('SYS.9')).toBe(false)
  })
})

describe('ASPICE 4.0 information-item catalog', () => {
  it('names each item once, under a process the process catalog defines', () => {
    const seen = new Set<string>()
    for (const item of ASPICE_INFORMATION_ITEMS) {
      expect(isAspiceProcess(item.process)).toBe(true)
      const key = `${item.process}/${item.code ?? ''}/${item.title}`
      expect(seen.has(key)).toBe(false)
      seen.add(key)
    }
  })

  it('carries the VDA category code on every engineering item', () => {
    const engineering = ASPICE_INFORMATION_ITEMS.filter(item => /^(SYS|SWE|HWE|MLE|VAL)\./.test(item.process))
    expect(engineering.length).toBeGreaterThan(0)
    for (const item of engineering) expect(item.code).toBeDefined()
  })

  it('codes what the standard classifies and leaves the rest uncoded', () => {
    for (const item of ASPICE_INFORMATION_ITEMS) {
      if (item.code !== undefined) expect(item.code).toMatch(/^\d{2}-\d{2}$/)
    }
    // SUP.11 is the one process that is both: its data-management plan carries the
    // standard's `08-60` category while its compliance record carries none.
    expect(ASPICE_INFORMATION_ITEMS.filter(item => item.process === 'SUP.11').map(item => item.code))
      .toEqual(['08-60', undefined])
    // The management, release, and improvement processes are uncoded throughout.
    for (const process of ['MAN.3', 'MAN.5', 'MAN.6', 'SUP.1', 'SUP.8', 'SUP.9', 'SUP.10'] as const) {
      expect(informationItemsOf(process).every(item => item.code === undefined)).toBe(true)
    }
    expect(informationItemsOf('SPL.2')).toHaveLength(3)
  })

  it('answers the items one process owns', () => {
    expect(informationItemsOf('SWE.4').map(item => item.title)).toEqual([
      '软件单元验证规范与用例', '软件单元验证结果记录', '覆盖率报告', '代码评审记录',
    ])
    expect(informationItemsOf('REU.2')).toHaveLength(1)
    expect(informationItemsOf('SWE.9' as never)).toEqual([])
  })

  it('needs the owning process to resolve a code, because a code is not unique', () => {
    expect(informationItemsByCode('SWE.1', '17-00').map(item => item.title)).toEqual(['软件需求规格书'])
    expect(informationItemsByCode('SYS.2', '17-00').map(item => item.title)).toEqual(['系统需求规格书'])
    // SYS.3 owns two design items under the same code, so a code alone cannot name one.
    expect(informationItemsByCode('SYS.3', '04-06')).toHaveLength(2)
    expect(informationItemsByCode('SWE.1', undefined).map(item => item.title)).toEqual([])
  })
})

describe('active step ownership', () => {
  it('is undefined until a step is set, and follows the step the agent was given', async () => {
    const { service } = await mount(await workspace(), { stages: [twoStepStage()] })
    const agent = {}
    expect(service.activeStep(agent)).toBeUndefined()

    expect(service.setActiveStep(agent, 'swe-arch', 'mapping')).toBe(true)
    expect(service.activeStep(agent)?.step.id).toBe('mapping')
  })

  it('clears the active step', async () => {
    const { service } = await mount(await workspace(), { stages: [twoStepStage()] })
    const agent = {}
    service.setActiveStep(agent, 'swe-arch', 'mapping')
    service.clearActiveStep(agent)
    expect(service.activeStep(agent)).toBeUndefined()
  })

  it('refuses a step id the model does not declare', async () => {
    const { service } = await mount(await workspace(), { stages: [twoStepStage()] })
    expect(service.setActiveStep({}, 'swe-arch', 'ghost')).toBe(false)
  })

  it('refuses a stage the model does not declare', async () => {
    const { service } = await mount(await workspace(), { stages: [twoStepStage()] })
    expect(service.setActiveStep({}, 'no-such-stage', 'mapping')).toBe(false)
  })

  it('resolves a step id repeated across stages to the stage that was named', async () => {
    const { service } = await mount(await workspace())
    const agent = {}
    // `report` closes three of the default model's stages; only the named one may answer.
    expect(service.setActiveStep(agent, 'swe-unit-verify', 'report')).toBe(true)
    expect(service.activeStep(agent)?.stage.id).toBe('swe-unit-verify')
    expect(service.step('report')?.stage.id).toBe('swe-coding-plan')
  })

  it('keys progress per agent, so a fan-out does not gate on a sibling', async () => {
    const { service } = await mount(await workspace(), { stages: [twoStepStage()] })
    const first = {}
    const second = {}
    service.setActiveStep(first, 'swe-arch', 'mapping')
    service.setActiveStep(second, 'swe-arch', 'freeze')
    expect(service.activeStep(first)?.step.id).toBe('mapping')
    expect(service.activeStep(second)?.step.id).toBe('freeze')
    // Re-reading the same agent reuses the minted key rather than minting another.
    expect(service.activeStep(first)?.step.id).toBe('mapping')
    service.clearActiveStep(first)
    expect(service.activeStep(second)?.step.id).toBe('freeze')
  })
})

describe('mode and adoption', () => {
  /** A one-step stage whose artifact realizes an information item. */
  function declaringStage(): YxspecStage {
    return {
      id: 'swe-analysis', title: '软件需求分析', aspice: 'SWE.1', group: 'requirements',
      steps: [
        step('merge', {
          produces: [{ item: '软件需求规格书', path: 'project/specs/sw-srs/sw-srs-a.md' }],
        }),
      ],
    }
  }

  it('reads a project that says nothing about its documents as greenfield', async () => {
    const root = await workspace()
    const { service } = await mount(root)
    const snapshot = await service.snapshot()
    expect(snapshot.mode).toBe('greenfield')
    expect(snapshot.adoptions).toEqual([])
  })

  it('reads the mode and the adoptions a project declares', async () => {
    const root = await workspace()
    await writeJson(join(root, 'yxspec.json'), {
      mode: 'brownfield',
      adopted: [{ item: '软件需求规格书', path: 'project/legacy/已维护的软件需求.md' }],
    })
    const snapshot = await (await mount(root)).service.snapshot()
    expect(snapshot.mode).toBe('brownfield')
    expect(snapshot.adoptions).toEqual([
      { item: '软件需求规格书', path: 'project/legacy/已维护的软件需求.md', source: 'declared' },
    ])
  })

  it('binds an adopted item’s artifact where the project keeps the document', async () => {
    const root = await workspace()
    await writeJson(join(root, 'yxspec.json'), {
      mode: 'brownfield',
      adopted: [{ item: '软件需求规格书', path: 'project/legacy/已维护的软件需求.md' }],
    })
    const { service } = await mount(root, { stages: [declaringStage()] })
    // The declared path a greenfield project would have generated is gone: a project that
    // already holds the document is not going to produce it again, and a check reading both
    // would pass on whichever landed first.
    expect(service.stages()[0]?.steps[0]?.produces).toEqual([
      { item: '软件需求规格书', path: 'project/legacy/已维护的软件需求.md' },
    ])
  })

  it('leaves the declared path alone when nothing was adopted for the item', async () => {
    const root = await workspace()
    await writeJson(join(root, 'yxspec.json'), {
      mode: 'brownfield',
      adopted: [{ item: '系统验证规范', path: 'project/legacy/tp.md' }],
    })
    const { service } = await mount(root, { stages: [declaringStage()] })
    expect(service.stages()[0]?.steps[0]?.produces).toEqual([
      { item: '软件需求规格书', path: 'project/specs/sw-srs/sw-srs-a.md' },
    ])
  })

  it('refuses a mode the seam does not define', async () => {
    const root = await workspace()
    await writeJson(join(root, 'yxspec.json'), { mode: 'legacy' })
    await expect(mount(root)).rejects.toThrow()
  })

  it('refuses an adoption naming an item the standard does not define', async () => {
    const root = await workspace()
    await writeJson(join(root, 'yxspec.json'), {
      adopted: [{ item: '并不存在的信息项', path: 'project/legacy/x.md' }],
    })
    await expect(mount(root)).rejects.toThrow()
  })

  it('refuses a malformed adoption rather than skipping it', async () => {
    const root = await workspace()
    await writeJson(join(root, 'yxspec.json'), { adopted: [{ item: '软件需求规格书' }] })
    await expect(mount(root)).rejects.toThrow()

    const other = await workspace()
    await writeJson(join(other, 'yxspec.json'), { adopted: '软件需求规格书' })
    await expect(mount(other)).rejects.toThrow()
  })
})

describe('track map and snapshot', () => {
  it('reports the default tracks when the workspace has no track map', async () => {
    const { service } = await mount(await workspace())
    expect(await service.domains()).toEqual([])
    expect((await service.snapshot()).tracks).toEqual(['mcu', 'mpu'])
  })

  it('reads domain targets with their evidence', async () => {
    const root = await workspace()
    await writeJson(join(root, 'project', 'config', 'swe-track-map.json'), {
      tracks: ['mcu', 'both'],
      domain_targets: { power: 'mcu', hmi: 'mpu', shared: 'both' },
      domain_targets_evidence: { power: 'PRD §3.1', hmi: '', shared: 42 },
    })
    const { service } = await mount(root)

    expect(await service.domains()).toEqual([
      { domain: 'power', track: 'mcu', evidence: 'PRD §3.1' },
      { domain: 'hmi', track: 'mpu' },
      { domain: 'shared', track: 'both' },
    ])
    expect(await service.trackOf('power')).toBe('mcu')
    // An unmapped domain defaults to both tracks rather than to one of them.
    expect(await service.trackOf('nothing-declared')).toBe('both')
    expect((await service.snapshot()).tracks).toEqual(['mcu', 'both'])
  })

  it('keeps the same domain list across calls, which is what the cache is for', async () => {
    const root = await workspace()
    await writeJson(join(root, 'project', 'config', 'swe-track-map.json'), {
      domain_targets: { power: 'mcu' },
    })
    const { service } = await mount(root)
    const first = await service.domains()
    expect(await service.domains()).toBe(first)
  })

  it('drops track names the closed vocabulary does not contain', async () => {
    const root = await workspace()
    await writeJson(join(root, 'project', 'config', 'swe-track-map.json'), {
      tracks: ['mcu', 'xpu'],
    })
    const { service } = await mount(root)
    expect((await service.snapshot()).tracks).toEqual(['mcu'])
  })

  it('falls back to both tracks when every declared name is unknown', async () => {
    const root = await workspace()
    await writeJson(join(root, 'project', 'config', 'swe-track-map.json'), { tracks: ['xpu'] })
    const { service } = await mount(root)
    expect((await service.snapshot()).tracks).toEqual(['mcu', 'mpu'])
  })

  it('treats a non-array track list as undeclared', async () => {
    const root = await workspace()
    await writeJson(join(root, 'project', 'config', 'swe-track-map.json'), { tracks: 'mcu' })
    const { service } = await mount(root)
    expect((await service.snapshot()).tracks).toEqual(['mcu', 'mpu'])
  })

  it('reports no domains when the target map is absent or not a map', async () => {
    for (const domainTargets of [undefined, null, 'mcu', ['mcu']]) {
      const root = await workspace()
      await writeJson(join(root, 'project', 'config', 'swe-track-map.json'), {
        domain_targets: domainTargets,
      })
      const { service } = await mount(root)
      expect(await service.domains()).toEqual([])
    }
  })

  it('skips a domain whose track is not text or not a known track', async () => {
    const root = await workspace()
    await writeJson(join(root, 'project', 'config', 'swe-track-map.json'), {
      domain_targets: { numeric: 5, unknown: 'xpu', real: 'mpu' },
      domain_targets_evidence: 'not a map',
    })
    const { service } = await mount(root)
    expect(await service.domains()).toEqual([{ domain: 'real', track: 'mpu' }])
  })

  it('ignores a track map that is not JSON, or that is JSON but not an object', async () => {
    for (const body of ['{ not json', '5', 'null']) {
      const root = await workspace()
      const path = join(root, 'project', 'config', 'swe-track-map.json')
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, body, 'utf8')
      const { service } = await mount(root)
      expect(await service.domains()).toEqual([])
      expect((await service.snapshot()).tracks).toEqual(['mcu', 'mpu'])
    }
  })

  it('reads the track map from a configured path instead of the default', async () => {
    const root = await workspace()
    await writeJson(join(root, 'project', 'custom-track-map.json'), {
      domain_targets: { power: 'mcu' },
    })
    const { service } = await mount(root, { trackMapPath: 'project/custom-track-map.json' })
    expect(await service.domains()).toEqual([{ domain: 'power', track: 'mcu' }])
  })

  it('assembles one snapshot from the identity, model, domains, and tracks', async () => {
    const root = await workspace()
    await writeJson(join(root, 'project', 'config', 'swe-track-map.json'), {
      tracks: ['both'],
      domain_targets: { power: 'both' },
    })
    const { service } = await mount(root, { stages: [twoStepStage()] })

    const snapshot = await service.snapshot()
    expect(snapshot.identity.specId).toBe('unspecified')
    expect(snapshot.stages.map(stage => stage.id)).toEqual(['swe-arch'])
    expect(snapshot.domains).toEqual([{ domain: 'power', track: 'both' }])
    expect(snapshot.tracks).toEqual(['both'])
  })
})

describe('direct construction', () => {
  it('falls back to the working directory when no root is configured', async () => {
    // Restated because the loader always materializes `workspaceRoot`; the field
    // is optional on the class, and a direct mount must still resolve a root.
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    const service = new YxspecService(ctx, {})
    expect(service.root).toBe(resolve(process.cwd()))
    expect(service.stages().length).toBeGreaterThan(0)
  })
})

describe('session project membership', () => {
  /** The two Host reads the predicate answers from, over a fixed cwd. */
  function scope(cwd: string, roots: readonly string[]): ProjectScope<string> {
    return {
      workingDirectory: { get: () => cwd },
      workspaceRegistry: { list: () => roots.length === 0 ? [] : [{ roots }] },
    }
  }

  it('is true when the cwd is a root of a project declaring the process', async () => {
    const root = await workspace()
    await writeJson(join(root, 'yxspec.json'), {})
    expect(sessionDeclaresYxspecProcess(scope(root, [root]), 'session-1')).toBe(true)
  })

  it('is true for a project whose declaration sits under the older nested location', async () => {
    // The move to the project root left projects written before it still declaring the
    // process; a session in one of them must keep seeing the tools it always had.
    const root = await workspace()
    await writeJson(join(root, 'project', 'config', 'yxspec.json'), {})
    expect(sessionDeclaresYxspecProcess(scope(root, [root]), 'session-1')).toBe(true)
  })

  it('is false when the project declares no process', async () => {
    const root = await workspace()
    expect(sessionDeclaresYxspecProcess(scope(root, [root]), 'session-1')).toBe(false)
  })

  it('is false when the cwd belongs to no declared project', async () => {
    const root = await workspace()
    await writeJson(join(root, 'yxspec.json'), {})
    expect(sessionDeclaresYxspecProcess(scope(join(root, 'nested'), [root]), 'session-1')).toBe(false)
  })

  it('is false when no project is declared at all', () => {
    expect(sessionDeclaresYxspecProcess(scope('/tmp/anywhere', []), 'session-1')).toBe(false)
  })

  it('reads the declaration from the project\'s primary root, whichever root the session entered through', async () => {
    // A vehicle program spans several repositories, so a Session may enter
    // through the MCU firmware checkout rather than the primary one. The marker
    // is one project-level fact, so it is read from the project's first root —
    // the canonical place the onboarding wizard writes it — and a secondary
    // root that happens to carry its own copy is not a second declaration.
    const primary = await workspace()
    const secondary = await workspace()
    await writeJson(join(primary, 'yxspec.json'), {})
    await writeJson(join(secondary, 'yxspec.json'), {})
    expect(sessionDeclaresYxspecProcess(scope(secondary, [primary, secondary]), 'session-1')).toBe(true)

    // Without the primary root's marker the answer is false even though the
    // Session's own root carries one: the project, not the checkout, declares.
    await rm(join(primary, 'yxspec.json'))
    expect(sessionDeclaresYxspecProcess(scope(secondary, [primary, secondary]), 'session-1')).toBe(false)
  })
})

describe('shared tool output contract', () => {
  it('declares an open object and renders the value as indented JSON', () => {
    // Pinned here because five tools across two packages depend on this one
    // declaration: the gap the shape leaves (open object, no properties) is what
    // lets each tool return its own record, so a change to it is a change to
    // every YXSpec tool's model-facing output.
    expect(JSON_TOOL_OUTPUT.schema).toEqual({ type: 'object', additionalProperties: true })
    const rendered = JSON_TOOL_OUTPUT.render({ ok: true }, { stage: 'swe-1', steps: [1, 2] })
    expect(rendered).toEqual([{ type: 'text', text: '{\n  "stage": "swe-1",\n  "steps": [\n    1,\n    2\n  ]\n}' }])
  })
})
