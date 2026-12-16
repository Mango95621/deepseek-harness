/**
 * The auxiliary ancestry walk behind a filtered history page.
 *
 * The walk is best effort by contract: a filtered page must never be lost to
 * the command that only decorates it, so every failure resolves to a graph the
 * caller can tell apart from a complete one. `parseGraphNodes` is the other
 * half — it answers null for any capture that cannot be trusted as a whole
 * ancestry, so a cut read is never presented as a root.
 */
import { expect, it } from 'vitest'
import { HISTORY_TOPOLOGY_LIMIT, HISTORY_TOPOLOGY_MAX_BYTES, parseGraphNodes, walkHistoryTopology } from '../src/host/history-topology.ts'
import type { GitRunner, GitRunResult } from '../src/host/git.ts'

const A = 'a'.repeat(40)
const B = 'b'.repeat(40)
const C = 'c'.repeat(64)

/** A runner that answers one scripted result, or rejects, and records the argv. */
function scripted (answer: Partial<GitRunResult> | Error): { readonly argv: string[][]; readonly runner: GitRunner } {
  const argv: string[][] = []
  return {
    argv,
    runner: {
      run: async (next) => {
        argv.push([...next])
        if (answer instanceof Error) throw answer
        return { exitCode: 0, stdout: '', stderr: '', timedOut: false, cancelled: false, stdoutLossy: false, ...answer }
      },
    },
  }
}

it('walks nothing when no seed is a full object id', async () => {
  const { argv, runner } = scripted({})
  expect(await walkHistoryTopology(runner, '/repo', ['HEAD', 'abc', ''])).toEqual([])
  expect(argv, 'no git command runs for seeds it would have dropped').toEqual([])
})

it('asks git for the page’s own ancestry, and only for the seeds it can pass', async () => {
  const { argv, runner } = scripted({ stdout: `${A} ${B}\n` })
  expect(await walkHistoryTopology(runner, '/repo', ['HEAD', A])).toEqual([{ hash: A, parents: [B] }])
  expect(argv[0]).toEqual(['git', 'rev-list', '--parents', `--max-count=${HISTORY_TOPOLOGY_LIMIT}`, '--end-of-options', A])
})

it('degrades to an incomplete graph when the walk cannot answer', async () => {
  for (const answer of [
    { cancelled: true },
    { timedOut: true },
    { exitCode: 128 },
    { stdoutLossy: true },
    { stdout: `${A}\n`, exitCode: 1 },
  ]) {
    const { runner } = scripted(answer)
    expect(await walkHistoryTopology(runner, '/repo', [A]), JSON.stringify(answer)).toEqual([])
  }
  expect(await walkHistoryTopology(scripted(new Error('git is gone')).runner, '/repo', [A])).toEqual([])
})

it('treats a successful read the parser cannot trust as an empty walk', async () => {
  // git terminated no line, so the capture may be a fragment: the walk reports
  // an incomplete graph rather than the fragment it holds.
  const { runner } = scripted({ stdout: `${A} ${B}` })
  expect(await walkHistoryTopology(runner, '/repo', [A])).toEqual([])
})

it('refuses a capture past the walk’s byte budget', async () => {
  const { runner } = scripted({ stdout: `${A}\n${'x'.repeat(HISTORY_TOPOLOGY_MAX_BYTES)}` })
  expect(await walkHistoryTopology(runner, '/repo', [A])).toEqual([])
  // The same budget applies to a direct consumer of the parser.
  expect(parseGraphNodes(`${A}\n${'x'.repeat(HISTORY_TOPOLOGY_MAX_BYTES)}`)).toBeNull()
})

it('parses a complete capture, skipping blank lines and repeated ids', () => {
  expect(parseGraphNodes('')).toEqual([])
  expect(parseGraphNodes(`${A} ${B} ${C}\n\n${A}\n${B}\n`)).toEqual([
    { hash: A, parents: [B, C] },
    { hash: B, parents: [] },
  ])
  // A sha256 repository reports 64-character ids.
  expect(parseGraphNodes(`${C}\n`)).toEqual([{ hash: C, parents: [] }])
})

it('refuses a capture that could have been cut short', () => {
  // git terminates every line, so a missing newline means the read stopped
  // mid-stream — and the last hash may itself be a fragment.
  expect(parseGraphNodes(`${A} ${B}`)).toBeNull()
  // A line above the walk's own cap means the output did not honour it.
  const tooMany = `${A}\n`.repeat(HISTORY_TOPOLOGY_LIMIT + 1)
  expect(parseGraphNodes(tooMany)).toBeNull()
  expect(parseGraphNodes(`${tooMany.slice(0, -1)}`), 'a cut capture is refused too').toBeNull()
})

it('refuses a capture with any malformed line or parent', () => {
  expect(parseGraphNodes('not-a-hash\n')).toBeNull()
  expect(parseGraphNodes(`${A} not-a-hash\n`)).toBeNull()
  expect(parseGraphNodes(`${A}\nshort\n`)).toBeNull()
})
