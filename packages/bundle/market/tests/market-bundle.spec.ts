/**
 * The bundle's substance is its patch file: the `dsh.bundle.patch` manifest
 * field must name a real, parseable patch list, and the market row it inserts
 * must resolve — the row names a registry dependency of this bundle, so the
 * package.json entry is what puts the market in a profile that names it.
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseEntryYaml } from '@deepseek-ai/cordis-plugin-include'

const root = fileURLToPath(new URL('..', import.meta.url))

interface EntryYaml {
  readonly insert?: readonly { readonly id?: string; readonly name?: string }[]
}

const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as {
  dependencies?: Record<string, string>
  dsh?: { bundle?: { patch?: string | readonly string[] } }
}

const patchFiles = (): readonly string[] => {
  const patch = manifest.dsh?.bundle?.patch
  return typeof patch === 'string' ? [patch] : patch ?? []
}

describe('dsh-market-bundle', () => {
  it('declares a parseable patch list through the dsh.bundle.patch manifest field', () => {
    expect(patchFiles()).toEqual(['./cordis.patch.yml'])
    for (const file of patchFiles()) {
      expect(parseEntryYaml(readFileSync(resolve(root, file), 'utf8'))).toBeDefined()
    }
  })

  it('inserts the market row, naming a package this bundle depends on', () => {
    const entries = parseEntryYaml(
      readFileSync(resolve(root, 'cordis.patch.yml'), 'utf8'),
    ) as readonly EntryYaml[]
    const rows = entries.flatMap(entry => entry.insert ?? [])
    expect(rows).toEqual([{ id: 'dsh-market', name: 'dshmarket' }])
    expect(manifest.dependencies?.dshmarket).toBeDefined()
  })
})
