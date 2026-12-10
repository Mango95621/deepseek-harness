/**
 * Input documents: the specifications one project runs its process for, one tree each.
 *
 * A delivery holds several documents a process is performed against, and each of them owes the
 * whole chain rather than a slice of a shared one. What this module pins is the reading: the
 * declaration reaches the snapshot every reader uses, entries keep their order, and a
 * malformed or duplicated entry fails at load rather than leaving an input half-declared.
 * @module
 */

import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import YxspecService from '../src/index.ts'

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup()
  cleanups.length = 0
})

/** One declared input, named the way a project's file names one. */
function input(id: string) {
  return { id, title: `规范 ${id}`, document: `project/specification/${id}.doc`, tree: `YX_Docs/specs/${id}` }
}

/**
 * Mount the domain service over a throwaway workspace, with an optional project declaration.
 * @param declared - the project's own `yxspec.json`, written when given.
 * @returns the mounted service.
 */
async function mount(declared?: unknown): Promise<YxspecService> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-yxspec-input-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  if (declared !== undefined) {
    await writeFile(join(root, 'yxspec.json'), JSON.stringify(declared), 'utf8')
  }
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  const fiber = await ctx.plugin(YxspecService, { workspaceRoot: root })
  cleanups.push(() => fiber.dispose())
  return ctx.yxspec
}

describe('declared inputs', () => {
  it('has none when the project declares none', async () => {
    const service = await mount()
    expect(service.inputs()).toEqual([])
    expect((await service.snapshot()).inputs).toEqual([])
  })

  it('reads the declared inputs in order, and reports them in the snapshot', async () => {
    const service = await mount({ inputs: [input('hicar'), input('platform')] })
    expect(service.inputs().map(entry => entry.id)).toEqual(['hicar', 'platform'])
    expect((await service.snapshot()).inputs).toEqual([input('hicar'), input('platform')])
  })

  it('refuses a malformed entry rather than reading it as none', async () => {
    await expect(mount({ inputs: [{ id: 'a', title: 'A' }] })).rejects.toThrow(/同时给出 id、title、document 与 tree/)
    await expect(mount({ inputs: 'a.doc' })).rejects.toThrow(/必须是数组/)
  })

  it('refuses a repeated id, because the id addresses the input everywhere it is read', async () => {
    await expect(mount({ inputs: [input('hicar'), input('hicar')] })).rejects.toThrow(/id「hicar」重复/)
  })
})
