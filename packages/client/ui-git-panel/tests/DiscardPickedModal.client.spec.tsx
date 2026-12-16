// @vitest-environment jsdom
/**
 * The batch-discard confirmation: it names the counts and the two ways the
 * request is narrower than the selection — index-side picks that are not
 * discarded, and untracked targets that are deleted from disk — without ever
 * listing a file. Asserted on the rendered lines and the confirm/close wiring.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { DiscardPickedModal } from '../src/client/DiscardPickedModal.tsx'
import { en } from '../src/client/locales.ts'
import type { GitKey } from '../src/client/locales.ts'
import type { GitChange, GitSnapshot, GitChangeStatus } from '../src/client/types.ts'
import type { OpT } from '../src/client/ops-modals.tsx'

afterEach(cleanup)

const t: OpT = (key: GitKey, params?: Record<string, string | number>) => {
  const template = en[key]
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (whole, name: string) =>
    params[name] === undefined ? whole : String(params[name]))
}

function change(path: string, status: GitChangeStatus): GitChange {
  return { path, status, staged: status === 'added', isDirectory: false }
}

function snapshot(changes: readonly GitChange[] = []): GitSnapshot {
  return {
    root: '/work/repo',
    branch: 'main',
    head: 'a'.repeat(40),
    unborn: false,
    dirty: changes.length > 0,
    staged: 0,
    modified: 0,
    untracked: 0,
    ahead: 0,
    behind: 0,
    hasUpstream: true,
    remote: null,
    lastCommit: null,
    changes,
    stats: {
      fileCount: changes.length, staged: 0, modified: 0, untracked: 0,
      insertions: 0, deletions: 0, lastChangeAt: null, headCommittedAt: null, partial: false,
    },
    truncated: false,
    refreshIntervalMs: 30_000,
    showInputPill: true,
    defaultDiffView: 'unified',
    graphStyle: 'parallel',
    fontDelta: 0,
    suggestEnabled: true,
    checkedAt: 1,
  }
}

interface Bench { onConfirm: ReturnType<typeof vi.fn>; onClose: ReturnType<typeof vi.fn> }

function open(props: Partial<Parameters<typeof DiscardPickedModal>[0]> = {}): Bench {
  const onConfirm = vi.fn()
  const onClose = vi.fn()
  render(<DiscardPickedModal
    paths={['a.ts']} stagedOnly={[]} snapshot={snapshot()} busy={false} error={null}
    onConfirm={onConfirm} onClose={onClose} t={t} {...props}
  />)
  return { onConfirm, onClose }
}

function confirm(): HTMLButtonElement {
  return screen.getByRole('button', { name: en['changes.discard'] }) as HTMLButtonElement
}

it('counts the discarded paths and names nothing else', () => {
  open({ paths: ['a.ts', 'b.ts'] })
  expect(screen.getByRole('dialog', { name: en['changes.discardPickedTitle'] })).toBeTruthy()
  expect(document.querySelector('.gp-modal__confirmtext')?.textContent)
    .toBe(en['changes.discardPickedBody'].replace('{count}', '2'))
  expect(confirm().className).toContain('gp-btn--danger')
})

it('reports index-side picks as unaffected', () => {
  open({ stagedOnly: ['c.ts', 'd.ts'] })
  const lines = [...document.querySelectorAll('.gp-modal__confirmtext')].map(n => n.textContent)
  expect(lines[1]).toBe(en['changes.discardPickedStaged'].replace('{count}', '2'))
  expect(lines).toHaveLength(2)
})

it('reports the untracked targets that are deleted from disk, counting only the requested paths', () => {
  open({
    paths: ['new.ts', 'a.ts'],
    snapshot: snapshot([
      change('new.ts', 'untracked'),
      // Out of scope: the selection did not name it.
      change('elsewhere.ts', 'untracked'),
      // In scope by path, but tracked: `git restore --` keeps the file.
      change('a.ts', 'modified'),
    ]),
  })
  const lines = [...document.querySelectorAll('.gp-modal__confirmtext')].map(n => n.textContent)
  expect(lines[1]).toBe(en['changes.discardPickedUntracked'].replace('{count}', '1'))
})

it('names both shortfalls on their own lines when both apply', () => {
  open({ paths: ['new.ts'], stagedOnly: ['c.ts'], snapshot: snapshot([change('new.ts', 'untracked')]) })
  const lines = [...document.querySelectorAll('.gp-modal__confirmtext')].map(n => n.textContent)
  expect(lines).toEqual([
    en['changes.discardPickedBody'].replace('{count}', '1'),
    en['changes.discardPickedStaged'].replace('{count}', '1'),
    en['changes.discardPickedUntracked'].replace('{count}', '1'),
  ])
})

it('lets a directory scope name itself as the subject', () => {
  open({ title: 'Discard changes in src/' })
  expect(screen.getByRole('dialog', { name: 'Discard changes in src/' })).toBeTruthy()
  expect(screen.queryByRole('dialog', { name: en['changes.discardPickedTitle'] })).toBeNull()
})

it('submits the request and reports a refusal in place', () => {
  const { onConfirm, onClose } = open({ error: 'the index is busy' })
  expect(document.querySelector('.gp-feedback')?.textContent).toBe('the index is busy')
  fireEvent.click(confirm())
  expect(onConfirm).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole('button', { name: en['common.cancel'] }))
  expect(onClose).toHaveBeenCalledTimes(1)
})

it('holds the dialog open under a busy overlay while the discard runs', () => {
  open({ busy: true })
  expect(confirm().disabled).toBe(true)
  expect(document.querySelector('.gp-modal__overlay-label')?.textContent).toBe(en['changes.discarding'])
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(screen.queryByRole('dialog')).not.toBeNull()
})
