/**
 * A projected link that would run backwards. The filtered layout only ever
 * draws a target BELOW its source: a window loaded across a rebase or a
 * truncated topology can name a "parent" that already sits above the row being
 * laid out, and drawing it would fabricate a back edge into a line the reader
 * has already passed. The row keeps its node and closes with a boundary stub.
 */
import { expect, it } from 'vitest'

import { layoutFilteredGraph } from '../src/client/testkit.ts'
import type { GitGraphNode, GraphCommit, GraphStyle } from '../src/types.ts'

const STYLES: readonly GraphStyle[] = ['compact', 'parallel']

function commit(hash: string, parents: readonly string[]): GraphCommit {
  return { hash, shortHash: hash.slice(0, 7), subject: hash, author: 'A', dateIso: 'D', parents, refs: [] }
}

function topo(entries: readonly (readonly [string, readonly string[]])[]): GitGraphNode[] {
  return entries.map(([hash, parents]) => ({ hash, parents }))
}

it('a hidden ancestor reached across a rewrite is a stub, not a back edge', () => {
  // `h` is hidden and its parent `a` is a VISIBLE commit that already sits
  // above `b`'s row. The nearest visible ancestor of `b` is therefore a row
  // that was drawn earlier, which no line may point back to.
  const commits = [commit('a', []), commit('b', ['h'])]
  const topology = topo([['a', []], ['b', ['h']], ['h', ['a']]])
  for (const style of STYLES) {
    const rows = layoutFilteredGraph(commits, topology, style)
    const b = rows.find(row => row.commit.hash === 'b')!
    expect(b.boundary, `${style}: the row cannot dangle`).toBe(true)
    expect(b.edges.filter(edge => edge.kind === 'out'), `${style}: no line leaves it`).toEqual([])
    // The row above is untouched: it dangles at nothing.
    expect(rows.find(row => row.commit.hash === 'a')!.boundary, `${style}: the unrelated row is not marked`).toBe(undefined)
  }
})

it('a hidden ancestor that may not close the gap still stubs when a sibling target is valid', () => {
  // `b` has two visible ancestors through hidden commits: `z` below it (a real
  // link) and `a` above it (a back edge). The stub is recorded for the row and
  // the valid link is still drawn.
  const commits = [commit('a', []), commit('b', ['h1', 'h2']), commit('z', [])]
  const topology = topo([['a', []], ['b', ['h1', 'h2']], ['h1', ['a']], ['h2', ['z']], ['z', []]])
  for (const style of STYLES) {
    const rows = layoutFilteredGraph(commits, topology, style)
    const b = rows.find(row => row.commit.hash === 'b')!
    expect(b.boundary, `${style}: one of the two targets is unreachable`).toBe(true)
    expect(b.edges.filter(edge => edge.kind === 'out').length, `${style}: the valid link survives`).toBe(1)
    expect(rows.find(row => row.commit.hash === 'z')!.edges.some(edge => edge.kind === 'into'), `${style}: it lands on z`).toBe(true)
  }
})
