/**
 * The preview model's remaining shapes: which refs a remote deletion announces
 * when the branch has no configured upstream, what a push op without refs
 * contributes, how a remote row is named when the deletion carries its own
 * branch, and the finish targets of a main-line list that does not carry the
 * selected branch.
 */
import { expect, it } from 'vitest'

import {
  defaultTagName, finishTargets, finishFlowPreview, flowPreviewRemotes, flowBases,
} from '../src/client/testkit.ts'
import type { FlowPreviewOp } from '../src/client/flow.ts'

it('a tag name that carries no slash is the whole name', () => {
  expect(defaultTagName('1.4.2')).toBe('1.4.2')
  expect(defaultTagName('release/1.4.2')).toBe('1.4.2')
  // A branch with several slashes keeps everything after the first one: the
  // prefix is the flow kind, the rest is the version the user typed.
  expect(defaultTagName('release/1.4/2')).toBe('1.4/2')
})

it('a hotfix whose main-line list does not carry the selected branch still shows it', () => {
  const bases = flowBases(['main', 'develop'], 'main')
  const targets = finishTargets('hotfix', bases, [])
  // Nothing to choose between, but the field still names what the finish will
  // integrate into rather than claiming the flow has no target.
  expect(targets).toEqual({ options: ['main'], selected: 'main', editable: false, backMerge: ['develop'] })
})

it('a remote deletion without a configured upstream falls back to the checkout remote', () => {
  const preview = finishFlowPreview({
    flow: 'hotfix',
    branch: 'hotfix/1.4.3',
    target: 'main',
    backMerge: ['develop'],
    strategy: 'merge',
    tag: '1.4.3',
    deleteBranch: false,
    deleteRemote: true,
    pushRefs: null,
    remoteName: 'origin',
  })
  expect(preview.ops).toEqual([{ kind: 'deleteRemote', branch: 'hotfix/1.4.3', refs: ['origin/hotfix/1.4.3'] }])
})

it('a remote deletion with no remote at all deletes the local branch only', () => {
  // The host resolves the remote-tracking ref itself when the checkout has no
  // remote name to build one from: the preview must not invent a ref.
  const preview = finishFlowPreview({
    flow: 'hotfix',
    branch: 'hotfix/1.4.3',
    target: 'main',
    backMerge: ['develop'],
    strategy: 'merge',
    tag: '1.4.3',
    deleteBranch: false,
    deleteRemote: true,
    pushRefs: null,
    remoteName: null,
  })
  expect(preview.ops).toEqual([{ kind: 'deleteRemote', branch: 'hotfix/1.4.3' }])
})

it('only push and remote-deletion ops carry a remote row, and only through their refs', () => {
  const ops: FlowPreviewOp[] = [
    { kind: 'delete' },
    { kind: 'push' },
    { kind: 'deleteRemote', branch: 'feature/x' },
    { kind: 'deleteRemote', branch: 'feature/x', refs: [] },
    { kind: 'deleteRemote', branch: 'feature/x', refs: ['origin/feature/x'] },
  ]
  expect(flowPreviewRemotes(ops, 'origin')).toEqual([{ ref: 'origin/feature/x', branch: 'feature/x', deleted: true }])
  // No remote name means no remote rows to draw under anything.
  expect(flowPreviewRemotes(ops, null)).toEqual([])
})

it('a remote ref that names nothing deletable is skipped', () => {
  const ops: FlowPreviewOp[] = [
    { kind: 'deleteRemote', branch: 'feature/x', refs: ['', 'refs/tags/v1', 'origin/feature/x'] },
    // A push ref outside the configured remote's namespace is another remote's.
    { kind: 'push', refs: ['origin', 'upstream/other'] },
  ]
  expect(flowPreviewRemotes(ops, 'origin')).toEqual([{ ref: 'origin/feature/x', branch: 'feature/x', deleted: true }])
})

it('a pushed ref is listed under the local branch it publishes', () => {
  const ops: FlowPreviewOp[] = [{ kind: 'push', refs: ['origin/release/1.4.2', 'origin/develop'] }]
  expect(flowPreviewRemotes(ops, 'origin')).toEqual([
    { ref: 'origin/release/1.4.2', branch: 'release/1.4.2', deleted: false },
    { ref: 'origin/develop', branch: 'develop', deleted: false },
  ])
})
