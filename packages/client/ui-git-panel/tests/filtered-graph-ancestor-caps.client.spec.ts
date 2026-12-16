/**
 * Hidden-ancestor resolution beyond the straight cases: one hidden parent
 * shared by several visible rows (resolved once and reused), a topology that
 * loops among hidden commits (a hole, not a crash), and a hidden node with more
 * nearest visible ancestors than the layout is willing to hold — past the cap
 * the row draws a boundary stub instead of a link, so the graph stays linear.
 */
import { expect, it } from 'vitest'

import { layoutFilteredGraph } from '../src/client/testkit.ts'
import type { GitGraphNode, GraphCommit } from '../src/types.ts'

function commit(hash: string, parents: readonly string[]): GraphCommit {
  return { hash, shortHash: hash, subject: hash, author: 'A', dateIso: 'D', parents, refs: [] }
}

function topo(entries: readonly (readonly [string, readonly string[]])[]): GitGraphNode[] {
  return entries.map(([hash, parents]) => ({ hash, parents }))
}

it('one hidden parent shared by two visible rows is resolved once', () => {
  // Both rows reach the same hidden commit, so the second lookup has to come
  // from the memo — a fresh walk per row would make a wide window quadratic.
  const commits = [commit('a', ['h']), commit('b', ['h']), commit('c', [])]
  const topology = topo([['a', ['h']], ['b', ['h']], ['h', ['c']], ['c', []]])
  const rows = layoutFilteredGraph(commits, topology, 'compact')

  for (const hash of ['a', 'b']) {
    const row = rows.find(candidate => candidate.commit.hash === hash)!
    expect(row.boundary, `${hash}: the hidden parent resolves to a visible row`).toBe(undefined)
    const out = row.edges.filter(edge => edge.kind === 'out')
    expect(out, `${hash}: one line down to the resolved ancestor`).toHaveLength(1)
    expect(out[0]!.indirect, `${hash}: drawn dashed, across a hidden commit`).toBe(true)
  }
})

it('a loop among hidden commits is a hole, not an unbounded walk', () => {
  // h1 -> h2 -> h1 with a visible parent above the loop: the resolution folds
  // each node once, marks the hole, and the row that needs it draws a stub.
  const commits = [commit('a', ['h3']), commit('c', [])]
  const topology = topo([['a', ['h3']], ['h3', ['c', 'h1']], ['h1', ['h2']], ['h2', ['h1']], ['c', []]])
  const rows = layoutFilteredGraph(commits, topology, 'compact')

  const row = rows.find(candidate => candidate.commit.hash === 'a')!
  expect(row.boundary, 'the loop is a hole in the topology').toBe(true)
  // The visible ancestor it did reach is still drawn.
  expect(row.edges.filter(edge => edge.kind === 'out' && edge.indirect === true)).toHaveLength(1)
})

it('a hidden node with more visible ancestors than the cap keeps the graph linear', () => {
  // One hidden commit parents every other visible row (more than the display
  // cap allows). The first rows link, the rest report "something was omitted",
  // and the reader gets a boundary stub rather than thousands of lanes.
  const visible = Array.from({ length: 4098 }, (_value, index) => commit(`v${index}`, []))
  const hub = visible.slice(1).map(entry => entry.hash)
  const commits = [commit('a', ['h']), ...visible]
  const topology = topo([['a', ['h']], ['h', hub], ...visible.map(entry => [entry.hash, []] as const)])

  const rows = layoutFilteredGraph(commits, topology, 'compact')
  const row = rows[0]!
  expect(row.commit.hash).toBe('a')
  expect(row.boundary, 'the omitted ancestors are reported as a boundary').toBe(true)
  const out = row.edges.filter(edge => edge.kind === 'out')
  expect(out.length, 'the drawn edges stay far below the ancestor count').toBeGreaterThan(0)
  expect(out.length).toBeLessThan(1000)
  expect(rows).toHaveLength(commits.length)
})
