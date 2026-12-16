// @vitest-environment jsdom
/**
 * The changes tab on a Mac: the commit-and-push accelerator is spelled with the
 * platform's own modifier, and its `aria-keyshortcuts` uses the WAI-ARIA token
 * for the same chord. The modifier is read once when the module loads, so this
 * spec re-imports the module under a Mac user agent.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { en } from '../src/client/locales.ts'
import type { GitKey } from '../src/client/locales.ts'
import type { GitSnapshot } from '../src/client/types.ts'
import type { GitPanelRemote } from '../src/client/rpc.ts'

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.resetModules() })

const t = (key: GitKey, params?: Record<string, string | number>): string => {
  let s = en[key]
  for (const [name, value] of Object.entries(params ?? {})) s = s.replace(`{${name}}`, String(value))
  return s
}

function snap(): GitSnapshot {
  return {
    root: '/repo', checkedAt: 0, branch: 'main', head: 'abc1234', unborn: false, dirty: true,
    staged: 0, modified: 1, untracked: 0, ahead: 1, behind: 0, hasUpstream: true,
    remote: null, lastCommit: null, changes: [{ path: 'src/a.ts', status: 'modified', staged: false, isDirectory: false }],
    stats: {
      fileCount: 1, staged: 0, modified: 1, untracked: 0, insertions: 1, deletions: 0,
      lastChangeAt: null, headCommittedAt: null, partial: false,
    },
    truncated: false, refreshIntervalMs: 0, showInputPill: false,
    defaultDiffView: 'unified', graphStyle: 'parallel', fontDelta: 0, suggestEnabled: false, changesView: 'flat',
  }
}

/** The tab is mounted hidden here, so the host face is never reached. */
function unusedRemote(): GitPanelRemote {
  const unused = async (): Promise<never> => { throw new Error('the shortcuts spec mounts the tab hidden') }
  return { snapshot: unused, run: unused, query: unused, suggest: unused, version: unused, openFile: unused, writeFile: unused }
}

it('spells the accelerator with the command key on a Mac', async () => {
  // The re-imported module graph is large; the assertion itself is synchronous.
  vi.stubGlobal('navigator', { platform: 'MacIntel', clipboard: { writeText: async () => {} } })
  vi.resetModules()
  // A fresh module load reads the platform once, which is when the chord is
  // spelled; the component itself is the shipped one.
  const { ChangesTab } = await import('../src/client/ChangesTab.tsx')
  const { disposeAll } = await import('../src/client/registry.ts')
  const view = render(<ChangesTab
    remote={unusedRemote()}
    sessionId="mac" visible={false} snapshot={snap()}
    onAction={vi.fn(async () => ({ ok: true }))} onRefresh={vi.fn(async () => {})}
    onSetFullChanges={vi.fn(async () => {})} onSetChangesView={vi.fn(async () => true)}
    compact={false} stacked={false} cramped={false} t={t}
  />)
  fireEvent.click(view.container.querySelector('.gp-commit-split__caret') as Element)
  const item = await screen.findByRole('menuitem', { name: new RegExp(en['commit.commitPush']) })
  // The row carries the chord the platform actually uses.
  expect(item.textContent).toContain('⌘')
  expect(item.textContent).toContain('⌥')
  disposeAll()
}, 60_000)
