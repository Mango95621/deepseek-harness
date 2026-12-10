/**
 * The toolchain caliber: the artifacts of a template the project does not work in, dropped
 * from the model it reads.
 *
 * The shipped stage model carries the C template's paths — its source tree, its CMake files,
 * its coverage format — beside the paths every project owes. A project declares its own
 * caliber in `yxspec.json`, and what this module pins is the reading that follows: the
 * artifacts of another caliber leave both the inputs a step gates on and the products it owes,
 * the project's own caliber keeps them, and an adopted item survives either way because a
 * document the project already holds is the answer the caliber was asking for.
 * @module
 */

import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import YxspecService from '../src/index.ts'
import type { YxspecStage } from '../src/index.ts'

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup()
  cleanups.length = 0
})

/** The C template's test tree, and the path every caliber owes. */
const C_PATH = 'project/tests/unit'
const NEUTRAL_PATH = 'project/tasks'
const COVERAGE = 'project/tests/reports/coverage/*.info'

/** A stage whose step reads one caliber-neutral tree and one C-tagged one. */
function stage(): YxspecStage {
  return {
    id: 'swe-unit-verify',
    title: '单元验证',
    aspice: 'SWE.4',
    group: 'verification',
    steps: [
      {
        id: 'build-coverage-gate',
        cell: '06.md',
        title: '编译覆盖率门',
        frozen: false,
        consumes: [
          { path: NEUTRAL_PATH },
          { caliber: 'c', path: C_PATH },
        ],
        produces: [
          { caliber: 'c', item: '覆盖率报告', path: COVERAGE },
          { path: 'project/tests/reports/sw-ut-mod-*.md' },
        ],
      },
    ],
  }
}

/**
 * Mount the domain service over a throwaway workspace, with an optional project declaration.
 * @param declared - the project's own `yxspec.json`, written when given.
 * @returns the mounted service.
 */
async function mount(declared?: unknown): Promise<YxspecService> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-yxspec-caliber-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  if (declared !== undefined) {
    await writeFile(join(root, 'yxspec.json'), JSON.stringify(declared), 'utf8')
  }
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  const fiber = await ctx.plugin(YxspecService, { workspaceRoot: root, stages: [stage()] })
  cleanups.push(() => fiber.dispose())
  return ctx.yxspec
}

/** The one step of the mounted model. */
function step(service: YxspecService) {
  return service.stages()[0]!.steps[0]!
}

/** The declared paths of one artifact list, in model order. */
function paths(artifacts: readonly { readonly path: string }[]): string[] {
  return artifacts.map(artifact => artifact.path)
}

describe('declared caliber', () => {
  it('keeps every artifact when the project declares none', async () => {
    const service = await mount()
    const declared = step(service)
    expect(paths(declared.consumes)).toEqual([NEUTRAL_PATH, C_PATH])
    expect(paths(declared.produces)).toEqual([COVERAGE, 'project/tests/reports/sw-ut-mod-*.md'])
  })

  it('drops the artifacts of another caliber from the inputs and the products alike', async () => {
    const service = await mount({ caliber: 'python' })
    const declared = step(service)
    // The step no longer gates on the C test tree, and no longer owes the C coverage report.
    expect(paths(declared.consumes)).toEqual([NEUTRAL_PATH])
    expect(paths(declared.produces)).toEqual(['project/tests/reports/sw-ut-mod-*.md'])
  })

  it('keeps them for the project that declares that caliber', async () => {
    const service = await mount({ caliber: 'c' })
    const declared = step(service)
    expect(paths(declared.consumes)).toEqual([NEUTRAL_PATH, C_PATH])
    expect(paths(declared.produces)).toEqual([COVERAGE, 'project/tests/reports/sw-ut-mod-*.md'])
  })

  it('keeps an adopted item whatever its caliber, because holding it answers the question', async () => {
    const service = await mount({
      caliber: 'python',
      adopted: [{ item: '覆盖率报告', path: 'project/coverage/report.md' }],
    })
    // The item the project holds in another form stays, bound where the project keeps it.
    expect(paths(step(service).produces)).toEqual(['project/coverage/report.md', 'project/tests/reports/sw-ut-mod-*.md'])
  })

  it('refuses a declared caliber that is not a string rather than reading it as none', async () => {
    // Reading it as "none declared" would enforce exactly the paths the project meant to exclude.
    await expect(mount({ caliber: 3 })).rejects.toThrow(/caliber 必须是非空字符串/)
  })
})
