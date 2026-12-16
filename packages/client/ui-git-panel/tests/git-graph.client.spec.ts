/**
 * Commit-graph layout tests: lane assignment and width for linear and
 * branching histories.
 */
import { expect, it } from 'vitest'

import { layoutGraph, graphWidth } from '../src/client/testkit.ts'
import type { GraphRow } from '../src/client/git-graph.ts'
import type { GraphCommit, GraphStyle } from '../src/types.ts'

function commit (hash: string, parents: readonly string[]): GraphCommit {
  return { hash, shortHash: hash.slice(0, 7), subject: hash, author: 'A', dateIso: 'D', parents, refs: [] }
}

/** The row for one commit; every case names hashes the layout was given. */
function rowOf (rows: readonly GraphRow[], hash: string): GraphRow {
  const row = rows.find(r => r.commit.hash === hash)
  if (row === undefined) throw new Error(`the graph has no row for ${hash}`)
  return row
}

const STYLES: readonly GraphStyle[] = ['compact', 'parallel']

it('linear history stays in one lane', () => {
  const rows = layoutGraph([
    commit('c', ['b']),
    commit('b', ['a']),
    commit('a', []),
  ], 'compact')
  expect(rows.length).toBe(3)
  expect(rows.every(r => r.lane === 0)).toBeTruthy()
  expect(graphWidth(rows)).toBe(1)
})

it('the newest commit (a tip) draws no incoming stub above its node', () => {
  // The first row has no child above it: its lane carries an `out` edge down to
  // the parent but must never draw an `into` edge over its own node.
  for (const style of STYLES) {
    const rows = layoutGraph([
      commit('c', ['b']),
      commit('b', ['a']),
      commit('a', []),
    ], style)
    const tip = rows[0]!
    expect(tip.edges.some(e => e.kind === 'into' && e.toLane === tip.lane), `${style}: tip has no into-edge`).toBe(false)
    expect(tip.edges.some(e => e.kind === 'out'), `${style}: tip has an out-edge`).toBe(true)
    expect(rows[1]!.edges.some(e => e.kind === 'into' && e.toLane === rows[1]!.lane), `${style}: a continued commit keeps its into-edge`).toBe(true)
  }
})

it('a merge commit is flagged and opens a second lane', () => {
  // m merges a and b; then b then a as roots.
  const rows = layoutGraph([
    commit('m', ['a', 'b']),
    commit('b', []),
    commit('a', []),
  ], 'compact')
  const merge = rowOf(rows, 'm')
  expect(merge.merge).toBe(true)
  expect(graphWidth(rows) >= 2, 'branching widens the graph to >=2 lanes').toBeTruthy()
})

it('every row carries edges array', () => {
  const rows = layoutGraph([commit('b', ['a']), commit('a', [])], 'compact')
  expect(Array.isArray(rows[0]!.edges)).toBeTruthy()
})

it('issue #9: a second child of an already-awaited parent adds no phantom lane or per-row hooks', () => {
  // Real topology from ivanant/dsh-simple-remote: the root has two children
  // (Finish 1.0.0 merges [root, Finish init]; Finish init merges [root, side]),
  // then a linear side chain back into the root. Before the fix the root was
  // double-booked onto two lanes, widening the graph to 3 and painting a
  // spurious hook on every row until the root landed.
  const rows = layoutGraph([
    commit('m1', ['root', 'fi']),
    commit('fi', ['root', 'c1']),
    commit('c1', ['c2']),
    commit('c2', ['c3']),
    commit('c3', ['c4']),
    commit('c4', ['c5']),
    commit('c5', ['root']),
    commit('root', []),
  ], 'compact')
  expect(graphWidth(rows), 'matches `git log --graph` (2 lanes, not 3)').toBe(2)
  expect(rows.map(r => r.lane)).toEqual([0, 1, 1, 1, 1, 1, 1, 0])
  // The side chain's end converges once into the root lane…
  const converge = rowOf(rows, 'c5')
  expect(converge.edges.some(e => e.fromLane === 1 && e.toLane === 0), 'chain end converges into lane 0').toBeTruthy()
  // …and no identical non-straight edge repeats across consecutive rows
  // (empty signatures are gaps, not repeats).
  let prev = ''
  for (const r of rows) {
    const sig = r.edges.filter(e => e.fromLane !== e.toLane).map(e => `${e.fromLane}→${e.toLane}·${e.color}`).sort().join(',')
    if (sig !== '') expect(sig, `repeated hook signature on row ${r.commit.hash}`).not.toBe(prev)
    prev = sig
  }
})

it('a linear chain is a single lane color (no per-commit recolor)', () => {
  const rows = layoutGraph([commit('c', ['b']), commit('b', ['a']), commit('a', [])], 'compact')
  const colors = new Set(rows.map(r => r.color))
  expect(colors.size, 'one continuous line keeps one color').toBe(1)
  // Every edge on the chain also carries that one color.
  const edgeColors = new Set(rows.flatMap(r => r.edges.map(e => e.color)))
  expect(edgeColors.size).toBe(1)
})

it('issue #9: main line stays leftmost in lane 0 and the side chain is one color', () => {
  // Real dsh-simple-remote topology: HEAD merges [root, side-head]; a second
  // merge does the same; the side chain rejoins root at the bottom.
  const rows = layoutGraph([
    commit('m1', ['root', 'fi']),
    commit('fi', ['root', 'c1']),
    commit('c1', ['c2']),
    commit('c2', ['c3']),
    commit('c3', ['c4']),
    commit('c4', ['c5']),
    commit('c5', ['root']),
    commit('root', []),
  ], 'compact')
  // Main line (first-parent chain of HEAD) stays in lane 0 at top and bottom.
  expect(rowOf(rows, 'm1').lane).toBe(0)
  expect(rowOf(rows, 'root').lane).toBe(0)
  // Lane 0 is one color end to end; the side chain is a single, different color.
  expect(rowOf(rows, 'm1').color, 'main line keeps one color').toBe(rowOf(rows, 'root').color)
  const chain = ['fi', 'c1', 'c2', 'c3', 'c4', 'c5']
  const chainColors = new Set(chain.map(h => rowOf(rows, h).color))
  expect(chainColors.size, 'side chain keeps one color').toBe(1)
  expect([...chainColors][0], 'main and side differ').not.toBe(rowOf(rows, 'root').color)
  // Exactly two colors across the whole graph (not a per-commit rainbow).
  expect(new Set(rows.map(r => r.color)).size).toBe(2)
})

it('parallel style keeps each merge first-parent in its own lane, converging at the ancestor (VSCode)', () => {
  // Same dsh-simple-remote topology. In parallel style the shared root is NOT
  // merged early: both merges' first-parent lines and the chain's tail run as
  // parallel columns and converge only at the root node.
  const rows = layoutGraph([
    commit('m1', ['root', 'fi']),
    commit('fi', ['root', 'c1']),
    commit('c1', ['c2']),
    commit('c2', ['c3']),
    commit('c3', ['c4']),
    commit('c4', ['c5']),
    commit('c5', ['root']),
    commit('root', []),
  ], 'parallel')
  // Three parallel columns (vs two in compact): main + two merge-ancestor lines.
  expect(graphWidth(rows)).toBe(3)
  expect(rows.map(r => r.lane)).toEqual([0, 1, 2, 2, 2, 2, 2, 0])
  // The root node collects an into-edge from every lane that was heading to it.
  const rootEdges = rowOf(rows, 'root').edges.filter(e => e.kind === 'into')
  expect(rootEdges.length, 'three parallel lines converge at the root').toBe(3)
  // Each parallel line is its own color; three lanes → three colors.
  expect(new Set(rows.map(r => r.color)).size).toBe(3)
  // Main line still leftmost (lane 0) at top and bottom.
  expect(rowOf(rows, 'm1').lane).toBe(0)
  expect(rowOf(rows, 'root').lane).toBe(0)
})

it('octopus merge (3+ parents) opens a lane per extra parent in both styles', () => {
  // o merges three roots a/b/c. The two extra parents each open a lane; the
  // first parent continues o's lane. Holds under both styles.
  for (const style of [...STYLES].reverse()) {
    const rows = layoutGraph([
      commit('o', ['a', 'b', 'c']),
      commit('c', []),
      commit('b', []),
      commit('a', []),
    ], style)
    const o = rowOf(rows, 'o')
    expect(o.merge).toBe(true)
    expect(o.edges.filter(e => e.kind === 'out').length, `three out-edges in ${style}`).toBe(3)
    expect(graphWidth(rows), `three lanes in ${style}`).toBe(3)
  }
})

it('date-order input (parent listed before child) still yields one lane per chain', () => {
  // A parent appearing above its child must not strand the child on a new
  // lane forever: the child reuses the lane already awaiting it.
  const rows = layoutGraph([
    commit('p', []),
    commit('c', ['p']),
  ], 'compact')
  expect(graphWidth(rows)).toBe(1)
})

it('edge kinds anchor at the node: into targets the row lane, out originates from it', () => {
  // The renderer draws into edges top→node, out edges node→bottom and pass
  // edges full-height; the anchors are what keep a lane's stub from trailing
  // below its last commit (the "tail protrusion").
  const rows = layoutGraph([
    commit('m', ['a', 'b']),
    commit('b', ['a']),
    commit('a', []),
  ], 'compact')
  for (const r of rows) {
    for (const e of r.edges) {
      if (e.kind === 'into') expect(e.toLane, `into edge must end at the node on ${r.commit.hash}`).toBe(r.lane)
      if (e.kind === 'out') expect(e.fromLane, `out edge must start at the node on ${r.commit.hash}`).toBe(r.lane)
    }
  }
  // The chain tail (b, whose parent sits on the merge's lane) converges with
  // a single out edge instead of a full-height cross.
  const tail = rowOf(rows, 'b')
  const conv = tail.edges.find(e => e.fromLane === 1 && e.toLane === 0)
  expect(conv?.kind).toBe('out')
})
