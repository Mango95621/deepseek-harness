// @vitest-environment jsdom
/**
 * The two flow drawings: the per-operation change preview a dialog shows above
 * its form (branch chain, one arrow per edge, the remote branches under their
 * local branch, publish tags and the error note) and the static `What is Git
 * Flow` figure. Asserted on the rendered chain geometry and the localized edge
 * labels, which are what the operator reads before submitting.
 */
import { cleanup, render, screen, within } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { FlowAboutDiagram, FlowPreviewDiagram } from '../src/client/flow-diagram.tsx'
import { en } from '../src/client/locales.ts'
import type { GitKey } from '../src/client/locales.ts'
import type { FlowLane, FlowNodeState, FlowPreview, FlowPreviewAction, FlowPreviewOp } from '../src/client/flow.ts'
import type { OpT } from '../src/client/ops-modals.tsx'

afterEach(cleanup)

const t: OpT = (key: GitKey, params?: Record<string, string | number>) => {
  const template = en[key]
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (whole, name: string) =>
    params[name] === undefined ? whole : String(params[name]))
}

function node(name: string, lane: FlowLane, state: FlowNodeState) {
  return { name, lane, state }
}

function preview(routes: FlowPreview['routes'], ops: FlowPreviewOp[] = []): FlowPreview {
  return { routes, ops, createsDevelop: false }
}

/** One edge of the chain: `from --action--> to`. */
function edge(from: string, to: string, action: FlowPreviewAction | null, tag?: string) {
  return {
    from: node(from, 'other', 'existing' as const),
    to: node(to, 'other', 'created' as const),
    action,
    ...(tag === undefined ? {} : { tag }),
  }
}

function draw(props: Partial<Parameters<typeof FlowPreviewDiagram>[0]> = {}): HTMLElement {
  const { container } = render(<FlowPreviewDiagram preview={preview([edge('develop', 'feature/login', 'checkout')])} t={t} {...props} />)
  return container
}

it('draws one column per branch and one arrow per edge, left to right', () => {
  const container = draw({
    preview: preview([
      edge('release/1.2.0', 'main', 'merge', '1.2.0'),
      { from: node('main', 'main', 'existing'), to: node('develop', 'develop', 'existing'), action: 'backMerge' },
    ]),
  })
  const group = screen.getByRole('group', { name: en['flow.preview.title'] })
  expect(within(group).getByText(en['flow.preview.title'])).toBeTruthy()
  // Two edges → three columns, in reading order.
  expect([...container.querySelectorAll('.gp-flow-map__name')].map(n => n.textContent))
    .toEqual(['release/1.2.0', 'main', 'develop'])
  expect(container.querySelector('.gp-flow-chain')?.className).toContain('gp-flow-chain--3')
  expect([...container.querySelectorAll('.gp-flow-chain__h')].map(n => n.getAttribute('data-action')))
    .toEqual(['merge', 'backMerge'])
  expect(within(group).getByText(en['flow.preview.backMerge'])).toBeTruthy()
  // The tag of a route labels the branch it lands on, one column to the right.
  const tagged = screen.getByTitle(en['flow.preview.keyTag'])
  expect(tagged.textContent).toBe(`${en['flow.preview.keyTag']} #1.2.0`)
})

it('labels a merge edge with the caller-supplied strategy wording when given one', () => {
  draw({ preview: preview([edge('feature/login', 'develop', 'merge')]), mergeLabel: 'Squash into develop' })
  expect(screen.getByText('Squash into develop')).toBeTruthy()
})

it('names every route action, and the develop-creation step as a new branch', () => {
  const cases: readonly (readonly [FlowPreviewAction | null, string])[] = [
    ['checkout', en['flow.preview.checkout']],
    ['merge', en['flow.preview.actionMerge']],
    ['squash', en['flow.preview.actionSquash']],
    ['rebase', en['flow.preview.actionRebase']],
    ['backMerge', en['flow.preview.backMerge']],
    [null, en['flow.preview.keyCreated']],
  ]
  for (const [action, label] of cases) {
    const container = draw({ preview: preview([edge('develop', 'feature/login', action)]) })
    const strip = container.querySelector('.gp-flow-chain__h')
    expect(strip?.getAttribute('data-action'), `action ${String(action)}`).toBe(action ?? 'create')
    expect(strip?.textContent).toBe(label)
    cleanup()
  }
})

it('marks a created branch new, a deleted one gone, and leaves an existing one plain', () => {
  const container = draw({
    preview: preview([
      { from: node('develop', 'develop', 'existing'), to: node('feature/login', 'feature', 'created'), action: 'checkout' },
      { from: node('feature/login', 'feature', 'deleted'), to: node('develop', 'develop', 'existing'), action: 'squash' },
    ]),
  })
  const names = [...container.querySelectorAll('.gp-flow-map__node')].map(n => n.className)
  expect(names[0]).toContain('gp-flow-map__node--develop')
  expect(names[0]).not.toContain('--new')
  expect(names[1]).toContain('gp-flow-map__node--feature')
  expect(names[1]).toContain('gp-flow-map__node--new')
  cleanup()
  // A finish draws the branch it consumes first, so the gone marker sits there.
  const finished = draw({ preview: preview([{
    from: node('feature/login', 'feature', 'deleted'), to: node('develop', 'develop', 'existing'), action: 'squash',
  }]) })
  expect(finished.querySelector('.gp-flow-map__node')?.className).toContain('gp-flow-map__node--gone')
})

it('states whether a deleted branch is removed plainly or forced', () => {
  const branch = { from: node('develop', 'develop', 'existing'), to: node('feature/login', 'feature', 'deleted'), action: 'squash' as const }
  const plain = draw({ preview: preview([branch], [{ kind: 'delete' }]) })
  expect(plain.querySelector('.gp-flow-map__delete')?.textContent).toBe(en['flow.preview.opDelete'])
  cleanup()
  const forced = draw({ preview: preview([branch], [{ kind: 'delete', force: true }]) })
  expect(forced.querySelector('.gp-flow-map__delete')?.textContent).toBe(en['flow.preview.opDeleteForce'])
})

it('hangs a pushed remote branch under its local branch, marked as one that exists', () => {
  const container = draw({
    preview: preview([edge('develop', 'feature/login', 'checkout')], [{ kind: 'push', refs: ['origin/develop'] }]),
    remoteName: 'origin',
    remoteBranches: ['origin/develop'],
  })
  const remote = container.querySelector('.gp-flow-chain__remote')
  expect(remote?.textContent).toContain(en['flow.preview.opPush'])
  expect(remote?.querySelector('.gp-flow-chain__v')?.className).not.toContain('--del')
  // `origin/develop` is already on the remote: the node is not a new branch.
  expect(remote?.querySelector('.gp-flow-map__node')?.className).toContain('gp-flow-map__node--remote')
  expect(remote?.querySelector('.gp-flow-map__node')?.className).not.toContain('--new')
  expect(container.querySelector('.gp-flow-map__name')?.textContent).toBe('develop')
})

it('marks a remote branch the push creates as new', () => {
  const container = draw({
    preview: preview([edge('develop', 'feature/login', 'checkout')], [{ kind: 'push', refs: ['origin/feature/login'] }]),
    remoteName: 'origin',
  })
  expect(container.querySelector('.gp-flow-chain__remote .gp-flow-map__node')?.className).toContain('gp-flow-map__node--new')
})

it('draws a remote deletion as a struck-through edge on a gone branch', () => {
  const container = draw({
    preview: preview([edge('develop', 'develop', 'checkout')], [{ kind: 'deleteRemote', branch: 'develop', refs: ['origin/develop'] }]),
    remoteName: 'origin',
  })
  expect(container.querySelector('.gp-flow-chain__v')?.className).toContain('gp-flow-chain__v--del')
  expect(container.querySelector('.gp-flow-chain__remote')?.textContent).toContain(en['flow.preview.opDeleteRemote'])
  expect(container.querySelector('.gp-flow-chain__remote .gp-flow-map__node')?.className).toContain('gp-flow-map__node--gone')
})

it('lists the tags a push publishes, once, below the chain', () => {
  const withoutTags = draw({ preview: preview([edge('develop', 'develop', 'checkout')], [{ kind: 'push', refs: ['origin/main'] }]), remoteName: 'origin' })
  expect(withoutTags.querySelector('.gp-flow-map__publish-tags')).toBeNull()
  cleanup()
  const container = draw({
    preview: preview([edge('develop', 'develop', 'checkout')], [
      // A push with no refs names nothing to publish.
      { kind: 'push' },
      { kind: 'push', refs: ['refs/tags/1.2.0', 'refs/tags/1.2.1', 'origin/main'] },
    ]),
    remoteName: 'origin',
  })
  const tags = container.querySelector('.gp-flow-map__publish-tags')
  expect(tags?.textContent).toBe(`${en['flow.preview.opPush']} · ${en['flow.preview.keyTag']}1.2.01.2.1`)
  expect([...container.querySelectorAll('.gp-flow-map__publish-tags code')].map(c => c.textContent)).toEqual(['1.2.0', '1.2.1'])
})

it('reports a refusal above nothing else, as an alert', () => {
  const container = draw({ errorText: 'the branch name is taken' })
  expect(screen.getByRole('alert').textContent).toBe('the branch name is taken')
  expect(container.querySelector('.gp-flow-map__note')).not.toBeNull()
})

it('draws an empty chain for a preview with no routes', () => {
  const container = draw({ preview: preview([]) })
  expect(container.querySelector('.gp-flow-chain')?.className).toContain('gp-flow-chain--0')
  expect(container.querySelectorAll('.gp-flow-chain__col')).toHaveLength(0)
})

it('captions the workflow figure for assistive technology and draws all five lanes', () => {
  const { container } = render(<FlowAboutDiagram t={t} />)
  const figure = container.querySelector('figure')
  expect(figure?.querySelector('figcaption')?.textContent).toBe(en['flow.about.workflow'])
  const svg = figure?.querySelector('svg')
  const captionId = figure?.querySelector('figcaption')?.getAttribute('id')
  expect(svg?.getAttribute('aria-labelledby')).toBe(captionId)
  const descId = svg?.getAttribute('aria-describedby')
  const desc = svg?.querySelector('desc')
  expect(desc?.getAttribute('id')).toBe(descId)
  expect(desc?.textContent).toBe([
    `${en['flow.about.feature']} · develop → feature/* → develop`,
    `${en['flow.about.release']} · develop → release/* → main/master (${en['flow.about.tag']}) → develop`,
    `${en['flow.about.hotfix']} · main/master → hotfix/* → main/master (${en['flow.about.tag']}) → develop`,
  ].join('. '))
  expect([...svg!.querySelectorAll('.gp-flow-about__lane-label')].map(n => n.textContent))
    .toEqual(['hotfix/*', 'main/master', 'release/*', 'develop', 'feature/*'])
  // The two return trips are dashed and named as such in the legend.
  expect(container.querySelectorAll('.gp-flow-about__edge--back')).toHaveLength(2)
  expect(container.querySelector('.gp-flow-about__legend')?.textContent)
    .toBe(`${en['flow.preview.keyTag']}${en['flow.preview.backMerge']}`)
})

it('labels the two published versions on the main lines', () => {
  const { container } = render(<FlowAboutDiagram t={t} />)
  expect([...container.querySelectorAll('.gp-flow-about__version')].map(n => n.textContent)).toEqual(['v1.2.0', 'v1.2.1'])
  // Every example node draws its dot; only the two on the main line carry a tag.
  expect(container.querySelectorAll('.gp-flow-about__dot')).toHaveLength(11)
})
