/**
 * Filtered-graph tests: projecting the loaded DAG onto the visible commits —
 * direct links stay solid, links across hidden commits are indirect, and a
 * parent the topology cannot resolve becomes a boundary stub.
 */
import { expect, it } from 'vitest'

import { layoutFilteredGraph, layoutGraph, graphWidth } from '../src/client/testkit.ts'
import type { GraphRow } from '../src/client/git-graph.ts'
import type { GitGraphNode, GraphCommit, GraphStyle } from '../src/types.ts'

/** One topology entry: a commit hash and its raw parents. */
type TopoEntry = readonly [string, readonly string[]]

function commit(hash: string, parents: readonly string[]): GraphCommit {
  return { hash, shortHash: hash.slice(0, 7), subject: hash, author: 'A', dateIso: 'D', parents, refs: [] }
}

function topo(entries: readonly TopoEntry[]): GitGraphNode[] {
  return entries.map(([hash, parents]) => ({ hash, parents }))
}

const STYLES: readonly GraphStyle[] = ['compact', 'parallel']

/** The row of one commit: every case below looks it up by the hash it passed in. */
function rowOf (rows: readonly GraphRow[], hash: string): GraphRow {
  const row = rows.find(r => r.commit.hash === hash)
  if (row === undefined) throw new Error(`no row for ${hash}`)
  return row
}

it('a fully visible window lays out exactly like the unfiltered graph', () => {
  const commits = [commit('m', ['a', 'b']), commit('b', ['a']), commit('a', [])]
  const topology = topo([['m', ['a', 'b']], ['b', ['a']], ['a', []]])
  for (const style of STYLES) {
    const rows = layoutFilteredGraph(commits, topology, style)
    expect(rows, `${style}: same rows as the unfiltered layout`).toEqual(layoutGraph(commits, style))
    expect(rows.some(r => r.edges.some(e => e.indirect === true)), `${style}: nothing is dashed`).toBe(false)
    expect(rows.some(r => r.boundary === true), `${style}: nothing dangles`).toBe(false)
  }
})

it('an edge across hidden commits is indirect and holds no lane in between', () => {
  const commits = [commit('d', ['c']), commit('a', [])]
  const topology = topo([['d', ['c']], ['c', ['b']], ['b', ['a']], ['a', []]])
  for (const style of STYLES) {
    const rows = layoutFilteredGraph(commits, topology, style)
    expect(rows.length).toBe(2)
    const out = rows[0]!.edges.filter(e => e.kind === 'out')
    expect(out.length, `${style}: one outgoing line`).toBe(1)
    expect(out[0]!.indirect, `${style}: it is dashed`).toBe(true)
    expect(rows[1]!.edges.filter(e => e.kind === 'into' && e.indirect === true).length, `${style}: it lands dashed`).toBe(1)
    expect(rows[0]!.boundary).toBe(undefined)
    expect(rows[1]!.boundary).toBe(undefined)
    expect(graphWidth(rows), `${style}: the hidden chain adds no column`).toBe(1)
  }
})

it('a hidden merge projects onto several ancestors', () => {
  const commits = [commit('m', ['h1', 'h2']), commit('x', []), commit('y', [])]
  const topology = topo([['m', ['h1', 'h2']], ['h1', ['x']], ['h2', ['y']], ['x', []], ['y', []]])
  const rows = layoutFilteredGraph(commits, topology, 'compact')
  const m = rows[0]!
  expect(m.merge).toBe(true)
  expect(m.edges.filter(e => e.kind === 'out').length, 'both ancestors get a line').toBe(2)
  expect(m.edges.filter(e => e.kind === 'out').every(e => e.indirect === true)).toBe(true)
  expect(graphWidth(rows)).toBe(2)
})

it('one raw parent crossing a hidden merge shows several lines without a merge glyph', () => {
  const commits = [commit('s', ['h']), commit('x', []), commit('y', [])]
  const topology = topo([['s', ['h']], ['h', ['x', 'y']], ['x', []], ['y', []]])
  const rows = layoutFilteredGraph(commits, topology, 'compact')
  const s = rows[0]!
  expect(s.merge, 'merge is a property of the raw parents').toBe(false)
  expect(s.edges.filter(e => e.kind === 'out').length, 'the displayed fork still shows').toBe(2)
  expect(s.edges.filter(e => e.kind === 'out').every(e => e.indirect === true)).toBe(true)
})

it('a target reached directly and across hidden commits keeps one solid link', () => {
  // h resolves to v, which is also s's own second parent: one link, direct wins.
  const commits = [commit('s', ['h', 'v']), commit('q', []), commit('v', [])]
  const topology = topo([['s', ['h', 'v']], ['h', ['v']], ['v', []], ['q', []]])
  const rows = layoutFilteredGraph(commits, topology, 'compact')
  const out = rows[0]!.edges.filter(e => e.kind === 'out')
  expect(out.length, 'the duplicate target collapses to one line').toBe(1)
  expect(out[0]!.indirect, 'and the direct link wins').toBe(undefined)
  expect(rows[0]!.boundary).toBe(undefined)
  // Same result when the direct parent is listed first.
  const commits2 = [commit('s2', ['v', 'h2']), commit('q', []), commit('v', [])]
  const topology2 = topo([['s2', ['v', 'h2']], ['h2', ['v']], ['v', []], ['q', []]])
  const rows2 = layoutFilteredGraph(commits2, topology2, 'compact')
  expect(rows2[0]!.edges.filter(e => e.kind === 'out').length).toBe(1)
  expect(rows2[0]!.edges.filter(e => e.kind === 'out')[0]!.indirect).toBe(undefined)
})

it('an unknown parent becomes a boundary stub and never widens the graph', () => {
  const commits = [commit('m', ['a', 'zzz']), commit('a', [])]
  const topology = topo([['m', ['a', 'zzz']], ['a', []]])
  const rows = layoutFilteredGraph(commits, topology, 'compact')
  expect(rows[0]!.boundary, 'the missing parent is flagged').toBe(true)
  expect(rows[0]!.edges.filter(e => e.kind === 'out').length, 'only the known parent draws').toBe(1)
  expect(graphWidth(rows), 'the stub does not open a lane').toBe(1)
})

it('a hidden chain that ends outside the shown commits is a stub too', () => {
  const commits = [commit('a', ['b'])], topology = topo([['a', ['b']], ['b', ['c']], ['c', []]])
  const rows = layoutFilteredGraph(commits, topology, 'compact')
  expect(rows[0]!.boundary).toBe(true)
  expect(rows[0]!.edges.length).toBe(0)
  expect(graphWidth(rows)).toBe(1)
})

it('a 10k hidden chain resolves without recursion and without holding a lane', () => {
  const chain: TopoEntry[] = [['top', ['h0']]]
  for (let i = 0; i < 9999; i++) chain.push([`h${i}`, [`h${i + 1}`]])
  chain.push(['h9999', ['root']], ['root', []])
  const commits = [commit('top', ['h0']), commit('root', [])]
  const rows = layoutFilteredGraph(commits, topo(chain), 'compact')
  expect(rows.length).toBe(2)
  const out = rows[0]!.edges.filter(e => e.kind === 'out')
  expect(out.length).toBe(1)
  expect(out[0]!.indirect).toBe(true)
  expect(rows[1]!.edges.some(e => e.kind === 'into' && e.indirect === true)).toBe(true)
  expect(graphWidth(rows)).toBe(1)
})

it('a diamond ladder is resolved per node, not per path', () => {
  // 40 levels of two hidden nodes sharing both parents: a path walk would have
  // 2^40 routes to the root, the memo folds each node once.
  const depth = 40
  const nodes: TopoEntry[] = []
  for (let i = 0; i < depth; i++) {
    nodes.push([`A${i}`, [`A${i + 1}`, `B${i + 1}`]], [`B${i}`, [`A${i + 1}`, `B${i + 1}`]])
  }
  nodes.push([`A${depth}`, ['root']], [`B${depth}`, ['root']], ['root', []])
  const commits = [commit('top', ['A0']), commit('root', [])]
  const rows = layoutFilteredGraph(commits, topo(nodes), 'compact')
  const out = rows[0]!.edges.filter(e => e.kind === 'out')
  expect(out.length, 'one nearest visible ancestor').toBe(1)
  expect(out[0]!.indirect).toBe(true)
  expect(graphWidth(rows)).toBe(1)
})

it('a hidden ancestor queued through redundant parents is folded once', () => {
  // h queues b, then expands a, which queues b again before its first expansion.
  // Both routes reach the same root and must reuse one memo-budget allocation.
  const commits = [commit('top', ['h']), commit('root', [])]
  for (const style of STYLES) {
    let parentScans = 0
    const sharedParents: string[] = ['root']
    sharedParents[Symbol.iterator] = function (this: string[]): ArrayIterator<string> {
      parentScans++
      return this.values()
    }
    const topology = topo([['h', ['a', 'b']], ['a', ['b']], ['b', sharedParents]])
    const rows = layoutFilteredGraph(commits, topology, style)
    // One fold scans for a shareable resolution, then collects the visible root.
    // Repeating it charges the memo budget again even though b is already known.
    expect(parentScans <= 2, `${style}: shared parent list is folded at most once (${parentScans} scans)`).toBeTruthy()
    expect(rows[0]!.boundary, `${style}: the complete DAG has no boundary`).toBe(undefined)
    expect(rows[0]!.edges.filter(e => e.kind === 'out' && e.indirect === true).length, `${style}: one dashed link reaches root`).toBe(1)
    expect(rows[1]!.edges.filter(e => e.kind === 'into' && e.indirect === true).length, `${style}: root receives that link`).toBe(1)
  }
})

it('a mixed solid + indirect fork keeps each line dashed for its whole span', () => {
  // m: first parent v (visible → solid) and second parent h (hidden → x, dashed).
  const commits = [commit('m', ['v', 'h']), commit('q', []), commit('v', []), commit('x', [])]
  const topology = topo([['m', ['v', 'h']], ['h', ['x']], ['q', []], ['v', []], ['x', []]])
  for (const style of STYLES) {
    const rows = layoutFilteredGraph(commits, topology, style)
    const out = rowOf(rows, 'm').edges.filter(e => e.kind === 'out')
    expect(out.length, `${style}: two outgoing lines`).toBe(2)
    expect(out.filter(e => e.indirect === true).length, `${style}: exactly one dashed`).toBe(1)
    const dashed = out.find(e => e.indirect === true)!
    // The dashed line stays dashed while it passes the rows in between…
    for (const hash of ['q', 'v']) {
      expect(rowOf(rows, hash).edges.some(e => e.kind === 'pass' && e.indirect === true && e.toLane === dashed.toLane), `${style}: ${hash} keeps the dashed lane`).toBe(true)
    }
    // …lands dashed on its target, while the first-parent line stays solid.
    expect(rowOf(rows, 'x').edges.some(e => e.kind === 'into' && e.indirect === true), `${style}: x receives the dashed line`).toBe(true)
    expect(rowOf(rows, 'v').edges.some(e => e.kind === 'into' && e.indirect === true), `${style}: v is reached solid`).toBe(false)
  }
})

it('compact keeps lines of different indirect state apart until the target', () => {
  // a reaches p across hidden h (dashed); c reaches p directly (solid). Compact
  // must not fold c into a's lane early, or the shared trunk could not show both.
  const commits = [commit('a', ['h']), commit('c', ['p']), commit('p', [])]
  const topology = topo([['a', ['h']], ['h', ['p']], ['c', ['p']], ['p', []]])
  for (const style of STYLES) {
    const rows = layoutFilteredGraph(commits, topology, style)
    expect(rowOf(rows, 'c').lane, `${style}: c keeps its own column`).not.toBe(rowOf(rows, 'a').lane)
    const into = rowOf(rows, 'p').edges.filter(e => e.kind === 'into')
    expect(into.length, `${style}: both lines converge at the real target`).toBe(2)
    expect(into.filter(e => e.indirect === true).length, `${style}: one stays dashed`).toBe(1)
    expect(into.filter(e => e.indirect !== true).length, `${style}: one stays solid`).toBe(1)
  }
})

it('loading another page recomputes against the new visible set', () => {
  const topology = topo([['a', ['b']], ['b', ['c']], ['c', []]])
  const first = layoutFilteredGraph([commit('a', ['b'])], topology, 'compact')
  expect(first[0]!.boundary, 'b is still hidden: nothing to draw to').toBe(true)
  const second = layoutFilteredGraph([commit('a', ['b']), commit('b', ['c'])], topology, 'compact')
  expect(second[0]!.boundary, 'b is visible now: a solid link').toBe(undefined)
  expect(second[0]!.edges.some(e => e.kind === 'out' && e.indirect !== true)).toBe(true)
  expect(second[1]!.boundary, 'c is still hidden: a stub').toBe(true)
})

it('an empty topology still links visible parents directly', () => {
  const commits = [commit('c', ['b']), commit('b', ['a']), commit('a', [])]
  const rows = layoutFilteredGraph(commits, [], 'compact')
  expect(rows[0]!.edges.some(e => e.kind === 'out' && e.indirect !== true)).toBe(true)
  expect(rows.some(r => r.edges.some(e => e.indirect === true))).toBe(false)
  expect(rows.some(r => r.boundary === true)).toBe(false)
})

it('rows keep the original commit objects and the raw merge flags', () => {
  const commits = [commit('m', ['h1', 'h2']), commit('x', []), commit('y', [])]
  const topology = topo([['m', ['h1', 'h2']], ['h1', ['x']], ['h2', ['y']], ['x', []], ['y', []]])
  const rows = layoutFilteredGraph(commits, topology, 'parallel')
  rows.forEach((row, i) => expect(row.commit, 'the original object is preserved').toBe(commits[i]))
  expect(rows[0]!.merge).toBe(true)
  expect(rows[1]!.merge).toBe(false)
})

it('empty inputs yield an empty layout', () => {
  expect(layoutFilteredGraph([], [], 'compact')).toEqual([])
  expect(layoutFilteredGraph([], topo([['a', []]]), 'parallel')).toEqual([])
})

/** Visible rows plus the hidden nodes the projection has to walk through. */
function graph (visible: readonly TopoEntry[], hidden: readonly TopoEntry[] = []): { commits: GraphCommit[]; topology: GitGraphNode[] } {
  return { commits: visible.map(([hash, parents]) => commit(hash, parents)), topology: topo([...visible, ...hidden]) }
}

/** The dashed X-link and the solid X-link must keep their own style end to end. */
function assertDistinctStyles (rows: readonly GraphRow[], dashedFrom: string, solidFrom: string, filler: string, target: string): void {
  expect(rowOf(rows, dashedFrom).edges.filter(e => e.kind === 'out' && e.indirect === true).length, 'the dashed source keeps one dashed link').toBe(1)
  const solidOut = rowOf(rows, solidFrom).edges.filter(e => e.kind === 'out')
  expect(solidOut.length, 'the solid source keeps both links').toBe(2)
  expect(solidOut.filter(e => e.indirect === true).length, 'and neither inherits the dashed lane').toBe(0)
  const into = rowOf(rows, target).edges.filter(e => e.kind === 'into')
  expect(into.length, 'both lines converge at the target').toBe(2)
  const dashedInto = into.find(e => e.indirect === true)
  const solidInto = into.find(e => e.indirect !== true)
  expect(dashedInto !== undefined && solidInto !== undefined, 'one dashed and one solid into-edge').toBeTruthy()
  const passes = rowOf(rows, filler).edges.filter(e => e.kind === 'pass')
  expect(passes.some(e => e.toLane === dashedInto!.fromLane && e.indirect === true), 'the dashed lane stays dashed across the filler row').toBe(true)
  expect(passes.some(e => e.toLane === solidInto!.fromLane && e.indirect !== true), 'the solid lane stays solid across the filler row').toBe(true)
}

it('a later solid extra parent never reuses a dashed lane for the same target', () => {
  // A's hidden parent resolves to X (dashed); B's own parent is X (solid).
  const { commits, topology } = graph(
    [['A', ['P', 'hA']], ['B', ['Q', 'X']], ['F', []], ['X', []], ['P', []], ['Q', []]],
    [['hA', ['X']]],
  )
  for (const style of STYLES) {
    assertDistinctStyles(layoutFilteredGraph(commits, topology, style), 'A', 'B', 'F', 'X')
  }
})

it('a later indirect extra parent never reuses a solid lane for the same target', () => {
  // A's own parent is X (solid); B's hidden parent resolves to X (dashed).
  const { commits, topology } = graph(
    [['A', ['P', 'X']], ['B', ['Q', 'hB']], ['F', []], ['X', []], ['P', []], ['Q', []]],
    [['hB', ['X']]],
  )
  for (const style of STYLES) {
    assertDistinctStyles(layoutFilteredGraph(commits, topology, style), 'B', 'A', 'F', 'X')
  }
})

it('a visible commit keeps its own parents over a truncated topology entry', () => {
  // Topology claims c is a root; the commit object is authoritative.
  const commits = [commit('c', ['b']), commit('b', [])]
  const rows = layoutFilteredGraph(commits, topo([['c', []], ['b', []]]), 'compact')
  expect(rows[0]!.boundary, 'a real parent is not turned into a fake root').toBe(undefined)
  expect(rows[0]!.edges.some(e => e.kind === 'out' && e.indirect !== true)).toBe(true)
  expect(rows[1]!.edges.some(e => e.kind === 'into')).toBe(true)
})

it('a target that is not below its source is rejected', () => {
  // Partial data across generations: p is shown above its child c — no back edge.
  const rows = layoutFilteredGraph([commit('p', []), commit('c', ['p'])], topo([['p', []], ['c', ['p']]]), 'compact')
  expect(rows[1]!.edges.length, 'nothing is drawn upwards').toBe(0)
  expect(rows[1]!.boundary).toBe(true)
  // A self-link is rejected as well.
  const self = layoutFilteredGraph([commit('s', ['s'])], topo([['s', ['s']]]), 'compact')
  expect(self[0]!.edges.length).toBe(0)
  expect(self[0]!.boundary).toBe(true)
})

it('a long hidden chain feeding many visible roots stays correct', () => {
  // 5k hidden single-parent nodes ending in one hidden merge onto 200 visible
  // roots: the wide ancestor set must be shared, not copied per link.
  const chain = 5000
  const roots = 200
  const visible: TopoEntry[] = [['top', ['h0']]]
  for (let i = 0; i < roots; i++) visible.push([`r${i}`, []])
  const hidden: TopoEntry[] = []
  for (let i = 0; i < chain - 1; i++) hidden.push([`h${i}`, [`h${i + 1}`]])
  hidden.push([`h${chain - 1}`, Array.from({ length: roots }, (_, i) => `r${i}`)])
  const { commits, topology } = graph(visible, hidden)
  const rows = layoutFilteredGraph(commits, topology, 'compact')
  expect(rows.length, 'every commit keeps its row').toBe(visible.length)
  const out = rows[0]!.edges.filter(e => e.kind === 'out')
  expect(out.length, 'each visible root gets its own dashed link').toBe(roots)
  expect(out.every(e => e.indirect === true)).toBe(true)
  expect(rows[0]!.boundary, 'the whole chain is known, so nothing dangles').toBe(undefined)
  for (let i = 1; i <= roots; i++) {
    expect(rows[i]!.edges.filter(e => e.kind === 'into').length, `r${i - 1} is reached once`).toBe(1)
  }
})

it('a dense merge window stops at the display-link budget', () => {
  // 200 commits, each merging the next 30: ~5.5k display links without the cap.
  const total = 200
  const visible: TopoEntry[] = []
  for (let i = 0; i < total; i++) {
    const parents = []
    for (let k = 1; k <= 30 && i + k < total; k++) parents.push(`c${i + k}`)
    visible.push([`c${i}`, parents])
  }
  for (const style of STYLES) {
    const { commits, topology } = graph(visible)
    const rows = layoutFilteredGraph(commits, topology, style)
    expect(rows.length, `${style}: every commit keeps its row`).toBe(total)
    const out = rows.reduce((n, r) => n + r.edges.filter(e => e.kind === 'out').length, 0)
    expect(out <= 4096, `${style}: out edges stay within the budget (${out})`).toBeTruthy()
    expect(rows.some(r => r.boundary === true), `${style}: the omitted links are flagged`).toBe(true)
    expect(rows.every(r => Number.isInteger(r.lane)), `${style}: every row still has a node`).toBe(true)
  }
})

it('long-span links are bounded by the row-span budget', () => {
  // 1200 rows; the top row links far down the list. Without the span budget the
  // projection would paint ~540k pass edges (one per row each link crosses); with
  // it the tail of those links becomes a boundary stub. The budget is
  // conservative — it does not promise to draw the whole graph.
  const total = 1200
  const visible: TopoEntry[] = []
  for (let i = 0; i < total; i++) {
    const parents = i === 0
      ? ['c1', ...Array.from({ length: total - 600 }, (_, k) => `c${600 + k}`)]
      : i + 1 < total ? [`c${i + 1}`] : []
    visible.push([`c${i}`, parents])
  }
  for (const style of STYLES) {
    const { commits, topology } = graph(visible)
    const rows = layoutFilteredGraph(commits, topology, style)
    expect(rows.length, `${style}: every commit keeps its row`).toBe(total)
    const edges = rows.reduce((n, r) => n + r.edges.length, 0)
    expect(edges <= 110_000, `${style}: total edges stay bounded (${edges})`).toBeTruthy()
    expect(rows[0]!.boundary, `${style}: the links that did not fit are flagged`).toBe(true)
  }
})

it('a compact reroute keeps a pass in a lane of its own nature', () => {
  // A reaches P across hidden H (dashed); B merges [Q, C]; D and C both reach P
  // directly. At C the solid P lane is folded into C's lane, so the pass of the
  // old lane must follow the SOLID P lane — not the dashed one waiting at 0.
  const { commits, topology } = graph(
    [['A', ['H']], ['B', ['Q', 'C']], ['D', ['P']], ['C', ['P']], ['P', []], ['Q', []]],
    [['H', ['P']]],
  )
  for (const style of STYLES) {
    const rows = layoutFilteredGraph(commits, topology, style)
    const into = rowOf(rows, 'P').edges.filter(e => e.kind === 'into')
    expect(into.filter(e => e.indirect === true).length, `${style}: exactly one dashed line reaches P`).toBe(1)
    expect(into.filter(e => e.indirect !== true).length >= 1, `${style}: the direct line stays solid`).toBeTruthy()
    const dashedFrom = into.find(e => e.indirect === true)!.fromLane
    const passes = rowOf(rows, 'C').edges.filter(e => e.kind === 'pass')
    expect(passes.some(e => e.toLane === dashedFrom && e.indirect !== true), `${style}: no solid pass lands in the dashed lane`).toBe(false)
    expect(passes.some(e => e.toLane === dashedFrom && e.indirect === true), `${style}: the dashed line keeps its own lane`).toBe(true)
  }
})
