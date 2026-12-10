/**
 * Path bindings: the declared artifact paths a project keeps under names of its own.
 *
 * The shipped model names the products a flow passes between its steps, and a project whose
 * files are named its own way had no way to say so — the paths that carry no information item
 * cannot be adopted. A binding is that statement, and what this module pins is what it does
 * and does not claim: it moves where the artifact is read and written for every reader, on the
 * inputs and the products alike, it composes with an adoption over the same model, and it
 * claims nothing about the artifact existing. A binding naming a path the model does not
 * declare, or one that is malformed, fails loud rather than leaving the flow on the path the
 * project meant to replace.
 * @module
 */

import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import YxspecService from '../src/index.ts'
import type { YxspecStage } from '../src/index.ts'
import { YxspecArtifactLedger } from '@deepseek-ai/dsh-yxspec-artifact'

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup()
  cleanups.length = 0
})

/** The model's name for a flow-internal product, and the one the project keeps it under. */
const DECLARED = 'project/inputs/extracted/swe-it/derive-inventory.json'
const MINE = 'project/inputs/extracted/swe-it/module-inventory.json'
/** A per-module batch, declared as a pattern, kept under another one. */
const DECLARED_BATCH = 'project/inputs/extracted/swe-it/sw-it-brief-*.md'
const MY_BATCH = 'project/inputs/extracted/swe-it/briefs/mod-*.md'
/** The one artifact of the fixture that carries an information item, for the adoption case. */
const ITEM_DOC = 'project/specs/ts-it-*.md'

/** A stage whose step both reads and writes the declared path, and owes one item. */
function stage(): YxspecStage {
  return {
    id: 'swe-integration-verify',
    title: '集成验证',
    aspice: 'SWE.5',
    group: 'verification',
    steps: [
      {
        id: 'grouping',
        cell: '03.md',
        title: '集成分组确认',
        frozen: false,
        consumes: [{ path: DECLARED }],
        produces: [
          { path: DECLARED },
          { path: DECLARED_BATCH },
          { item: '软件集成验证报告', path: ITEM_DOC },
        ],
      },
    ],
  }
}

/** The one step of the mounted model. */
function stepOf(service: YxspecService) {
  return service.stages()[0]!.steps[0]!
}

/**
 * Mount the domain service and the ledger over a throwaway workspace, with an optional project
 * declaration.
 * @param declared - the project's own `yxspec.json`, written when given.
 * @returns the mounted services.
 */
async function mount(declared?: unknown): Promise<{ service: YxspecService; ledger: YxspecArtifactLedger }> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-yxspec-binding-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  if (declared !== undefined) {
    await writeFile(join(root, 'yxspec.json'), JSON.stringify(declared), 'utf8')
  }
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  const domain = await ctx.plugin(YxspecService, { workspaceRoot: root, stages: [stage()] })
  cleanups.push(() => domain.dispose())
  const ledgerFiber = await ctx.plugin(YxspecArtifactLedger)
  cleanups.push(() => ledgerFiber.dispose())
  return { service: ctx.yxspec, ledger: ctx.yxspecArtifacts }
}

/** The declared paths of one artifact list. */
function paths(artifacts: readonly { readonly path: string }[]): string[] {
  return artifacts.map(artifact => artifact.path)
}

describe('declared bindings', () => {
  it('keeps the model as declared when the project binds nothing', async () => {
    const { service } = await mount()
    const step = stepOf(service)
    expect(paths(step.consumes)).toEqual([DECLARED])
    expect(paths(step.produces)).toEqual([DECLARED, DECLARED_BATCH, ITEM_DOC])
  })

  it('reads and writes the path the project bound, on the inputs and the products alike', async () => {
    const { service } = await mount({ bindings: [{ from: DECLARED, to: MINE }] })
    const step = stepOf(service)
    expect(paths(step.consumes)).toEqual([MINE])
    expect(paths(step.produces)).toEqual([MINE, DECLARED_BATCH, ITEM_DOC])
  })

  it('binds a per-shard pattern like any other path', async () => {
    const { service } = await mount({ bindings: [{ from: DECLARED_BATCH, to: MY_BATCH }] })
    expect(paths(stepOf(service).produces)).toEqual([DECLARED, MY_BATCH, ITEM_DOC])
  })

  it('composes with an adoption, which still decides where its item is looked for', async () => {
    // The two mechanisms address different artifacts — a binding a path, an adoption an item —
    // so a project may declare both and neither shadows the other.
    const { service } = await mount({
      bindings: [{ from: DECLARED, to: MINE }],
      adopted: [{ item: '软件集成验证报告', path: 'project/legacy/it-report.md' }],
    })
    expect(paths(stepOf(service).produces)).toEqual([MINE, DECLARED_BATCH, 'project/legacy/it-report.md'])
  })

  it('claims nothing about the artifact existing, so the ledger still reads the bound path as missing', async () => {
    const { service, ledger } = await mount({ bindings: [{ from: DECLARED, to: MINE }] })
    // A binding is a rename, not an adoption: nothing was written at either path.
    expect(await ledger.landed(MINE)).toBe(false)
    expect(await ledger.missingOf(paths(stepOf(service).produces))).toEqual([MINE, DECLARED_BATCH, ITEM_DOC])
  })

  it('refuses a binding that names a path the model does not declare', async () => {
    await expect(mount({ bindings: [{ from: 'project/nothing/declared.json', to: MINE }] }))
      .rejects.toThrow(/没有声明它/)
  })

  it('refuses a malformed binding rather than reading it as none', async () => {
    await expect(mount({ bindings: [{ from: DECLARED }] })).rejects.toThrow(/同时给出 from 与 to/)
    await expect(mount({ bindings: 'project/a.json' })).rejects.toThrow(/必须是数组/)
  })
})
