// @vitest-environment jsdom
/**
 * The SVG commit-graph row: lane geometry, edge curvature by edge kind, the
 * dashed indirect stroke, the merge/boundary markers, and HEAD's ring + mask.
 * Asserted on the emitted SVG attributes, which are the drawing itself.
 */
import { cleanup, render } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { CommitGraph, GRAPH_LANE_W } from '../src/client/CommitGraph.tsx'
import type { GraphRow } from '../src/client/git-graph.ts'

afterEach(cleanup)

const COMMIT = { hash: 'a'.repeat(40), shortHash: 'aaaaaaa', parents: [], subject: 's', author: 'a', dateIso: '2020-01-01', refs: [] }

function row(overrides: Partial<GraphRow> = {}): GraphRow {
  return { commit: COMMIT, lane: 0, color: 0, edges: [], merge: false, ...overrides }
}

it('sizes the canvas to the widest occupied lane and centers lanes inside the strip', () => {
  const { container } = render(<CommitGraph row={row({ lane: 2 })} laneCount={3} rowH={28} current={false} />)
  const svg = container.querySelector('svg')
  expect(svg?.getAttribute('width')).toBe(String(3 * GRAPH_LANE_W))
  // Lane 2 center = 2 * W + W/2.
  const node = container.querySelector('.gp-graph-node')
  expect(node?.getAttribute('cx')).toBe(String(2 * GRAPH_LANE_W + GRAPH_LANE_W / 2))
  expect(node?.getAttribute('cy')).toBe('14')
})

it('never draws narrower than one lane', () => {
  const { container } = render(<CommitGraph row={row()} laneCount={0} rowH={28} current={false} />)
  expect(container.querySelector('svg')?.getAttribute('width')).toBe(String(GRAPH_LANE_W))
})

it('curves an into edge from the row top and an out edge to the row bottom', () => {
  const row28 = row({
    edges: [
      { fromLane: 0, toLane: 1, color: 1, kind: 'out' },
      { fromLane: 1, toLane: 0, color: 2, kind: 'into' },
      { fromLane: 0, toLane: 0, color: 3, kind: 'pass' },
    ],
  })
  const { container } = render(<CommitGraph row={row28} laneCount={2} rowH={28} current={false} />)
  const paths = [...container.querySelectorAll('.gp-graph-edge')].map(p => p.getAttribute('d'))
  // out: starts at the mid line; pass: full height; into: ends at the mid line.
  expect(paths[0]?.startsWith('M 7 14 C')).toBe(true)
  expect(paths[0]?.endsWith('21 28')).toBe(true)
  expect(paths[1]?.startsWith('M 21 0')).toBe(true)
  expect(paths[1]?.endsWith('7 14')).toBe(true)
  expect(paths[2]?.startsWith('M 7 0')).toBe(true)
  expect(paths[2]?.endsWith('7 28')).toBe(true)
})

it('dashes an indirect edge and marks it for styling', () => {
  const { container } = render(<CommitGraph
    row={row({ edges: [{ fromLane: 0, toLane: 0, color: 0, kind: 'pass', indirect: true }] })}
    laneCount={1} rowH={28} current={false}
  />)
  const edge = container.querySelector('.gp-graph-edge')
  expect(edge?.getAttribute('stroke-dasharray')).toBe('7 5')
  expect(edge?.getAttribute('data-indirect')).toBe('true')
})

it('draws the boundary stub off the node lane and shortens it near the row bottom', () => {
  const { container } = render(<CommitGraph
    row={row({ lane: 1, boundary: true, edges: [{ fromLane: 1, toLane: 1, color: 0, kind: 'out' }] })}
    laneCount={2} rowH={28} current={false}
  />)
  const boundary = container.querySelector('.gp-graph-boundary')
  // endX shifts 5px right when an out edge shares the node.
  expect(boundary?.getAttribute('d')).toBe('M 21 14 L 26 21 V 25')
})

it('closes the boundary stub on the lane when no out edge shares it', () => {
  const { container } = render(<CommitGraph
    row={row({ lane: 1, boundary: true })} laneCount={2} rowH={28} current={false}
  />)
  expect(container.querySelector('.gp-graph-boundary')?.getAttribute('d')).toBe('M 21 14 L 21 21 V 25')
})

it('widens a merge node and shrinks a plain one', () => {
  const { container: plain } = render(<CommitGraph row={row()} laneCount={1} rowH={28} current={false} />)
  expect(plain.querySelector('.gp-graph-node')?.getAttribute('r')).toBe('3.2')
  cleanup()
  const { container: merge } = render(<CommitGraph row={row({ merge: true })} laneCount={1} rowH={28} current={false} />)
  expect(merge.querySelector('.gp-graph-node')?.getAttribute('r')).toBe('4')
})

it('rings HEAD with a mask, a hollow node and a filled center dot', () => {
  const { container } = render(<CommitGraph row={row()} laneCount={1} rowH={28} current />)
  const node = container.querySelector('.gp-graph-node')
  expect(node?.getAttribute('class')).toContain('gp-graph-node--current')
  expect(node?.getAttribute('r')).toBe('5.2')
  expect(node?.getAttribute('fill')).toBe('none')
  expect(container.querySelector('.gp-graph-node__dot')).not.toBeNull()
  // The edge group is masked; the mask punches a hole over the ring.
  expect(container.querySelector('g')?.getAttribute('mask')).toMatch(/^url\(#/)
  expect(container.querySelector('defs mask circle')?.getAttribute('fill')).toBe('black')
})

it('cycles the palette by color index', () => {
  const { container } = render(<CommitGraph row={row({ color: 8 })} laneCount={1} rowH={28} current={false} />)
  // 8 % 8 === 0 → first palette entry, same as color 0.
  expect(container.querySelector('.gp-graph-node')?.getAttribute('fill')).toBe('#4e9bff')
})
