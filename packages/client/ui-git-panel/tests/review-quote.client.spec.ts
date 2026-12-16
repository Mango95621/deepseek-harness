/**
 * Diff line comments (ADR-0039): hunk parsing, the picking rules, the quote
 * text and its numbering. The quote shape mirrors the platform's
 * local-changes review tab heading for heading, so these assertions pin the
 * exact text an agent receives.
 */
import { expect, it } from 'vitest'

import {
  parseReviewHunks, reviewHunkIndex, pickReviewLine, reviewRangeHas, reviewSnippet, reviewRangeLabel,
  formatReviewQuote, nextReviewIndex, reviewQuoteSummary, reviewSnippetState,
} from '../src/client/testkit.ts'
import type { ReviewHunk, ReviewLineRange, ReviewSide, ReviewSnippet } from '../src/client/review-quote.ts'

const DIFF = [
  'diff --git a/src/a.ts b/src/a.ts',
  'index 1111111..2222222 100644',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,4 +1,5 @@ export function a() {',
  ' line 1',
  '-old 2',
  '+new 2',
  '+new 3',
  ' line 4',
  ' line 5',
  '@@ -20,2 +21,3 @@',
  ' ctx 20',
  '+add 22',
  ' ctx 21',
  '\\ No newline at end of file',
].join('\n')

const hunks = parseReviewHunks(DIFF)

/**
 * The snippet a case reads back: the reader reports null only for a range
 * neither a hunk nor rendered text carries, and every case here supplies one.
 */
function snippetOf (
  hunks: readonly ReviewHunk[], range: ReviewLineRange,
  lineText: (side: ReviewSide, line: number) => string | undefined,
): ReviewSnippet {
  const snippet = reviewSnippet(hunks, range, lineText)
  if (snippet === null) throw new Error('the reader returned no snippet')
  return snippet
}

it('hunks come from the headers, bodies keep patch marks and the missing-newline line', () => {
  expect(hunks.length).toBe(2)
  expect(hunks.map(h => [h.oldStart, h.oldLines, h.newStart, h.newLines])).toEqual([[1, 4, 1, 5], [20, 2, 21, 3]])
  expect(hunks[1]!.lines).toEqual([' ctx 20', '+add 22', ' ctx 21', '\\ No newline at end of file'])
})

it('a header without counts means one line', () => {
  const [hunk] = parseReviewHunks('@@ -3 +3 @@\n-a\n+b')
  expect([hunk!.oldLines, hunk!.newLines]).toEqual([1, 1])
})

it('a binary or header-less diff has no hunks', () => {
  expect(parseReviewHunks('Binary files a/x.png and b/x.png differ')).toEqual([])
  expect(parseReviewHunks('')).toEqual([])
})

it('lines map to the hunk of their side', () => {
  expect(reviewHunkIndex(hunks, 'R', 1)).toBe(0)
  expect(reviewHunkIndex(hunks, 'R', 5)).toBe(0)
  expect(reviewHunkIndex(hunks, 'R', 6), 'past the first hunk').toBe(-1)
  expect(reviewHunkIndex(hunks, 'R', 23)).toBe(1)
  expect(reviewHunkIndex(hunks, 'L', 21)).toBe(1)
  expect(reviewHunkIndex(hunks, 'L', 22)).toBe(-1)
})

it('Shift grows a range inside one hunk and one side', () => {
  const first = pickReviewLine(null, hunks, 'R', 3, false)
  expect(first).toEqual({ side: 'R', anchor: 3, start: 3, end: 3 })
  const grown = pickReviewLine(first, hunks, 'R', 1, true)
  expect(grown, 'grows upward from the anchor').toEqual({ side: 'R', anchor: 3, start: 1, end: 3 })
  const regrown = pickReviewLine(grown, hunks, 'R', 5, true)
  expect(regrown, 'the anchor stays put').toEqual({ side: 'R', anchor: 3, start: 3, end: 5 })
})

it('a pick across hunks, sides or outside every hunk starts over at the clicked line', () => {
  const first = pickReviewLine(null, hunks, 'R', 3, false)
  expect(pickReviewLine(first, hunks, 'R', 22, true)).toEqual({ side: 'R', anchor: 22, start: 22, end: 22 })
  expect(pickReviewLine(first, hunks, 'L', 2, true)).toEqual({ side: 'L', anchor: 2, start: 2, end: 2 })
  const outside = pickReviewLine(null, hunks, 'R', 10, false)
  expect(pickReviewLine(outside, hunks, 'R', 11, true)).toEqual({ side: 'R', anchor: 11, start: 11, end: 11 })
  expect(pickReviewLine(first, hunks, 'R', 4, false), 'a plain click replaces').toEqual({ side: 'R', anchor: 4, start: 4, end: 4 })
})

it('range membership is per side', () => {
  const range: ReviewLineRange = { side: 'R', anchor: 2, start: 2, end: 4 }
  expect(reviewRangeHas(range, 'R', 3)).toBe(true)
  expect(reviewRangeHas(range, 'L', 3)).toBe(false)
  expect(reviewRangeHas(range, 'R', null)).toBe(false)
  expect(reviewRangeHas(null, 'R', 3)).toBe(false)
})

it('a range quotes its lines with three context lines and a rebuilt header', () => {
  // A whole hunk is wider than the quote: a comment on line 4 of a 20-line
  // hunk drags three lines on each side, not the section the change rewrote.
  const wide = parseReviewHunks([
    '@@ -1,20 +1,20 @@',
    ...Array.from({ length: 20 }, (_, i) => ` line ${i + 1}`),
  ].join('\n'))
  const snippet = snippetOf(wide, { side: 'R', anchor: 10, start: 10, end: 10 }, () => undefined)
  expect(snippet.kind).toBe('hunk')
  expect(snippet.text.split('\n').length, 'header + three lines + pick + three lines').toBe(8)
  expect(snippet.text.split('\n')[0]).toBe('@@ -7,7 +7,7 @@')
  expect(snippet.text).toMatch(/^@@ -7,7 \+7,7 @@\n line 7\n line 8\n line 9\n line 10\n line 11\n line 12\n line 13$/)

  // Neither edge of the hunk can overrun: a pick near its start keeps what exists.
  const head = snippetOf(wide, { side: 'R', anchor: 2, start: 2, end: 2 }, () => undefined)
  expect(head.text.split('\n')[0]).toBe('@@ -1,5 +1,5 @@')

  // Deleted lines count on their own side, so a pick on new-side text keeps the
  // old side's numbers straight.
  const narrow = snippetOf(hunks, { side: 'R', anchor: 2, start: 2, end: 3 }, () => undefined)
  expect(narrow.kind).toBe('hunk')
  expect(narrow.text).toBe(['@@ -1,4 +1,5 @@', ' line 1', '-old 2', '+new 2', '+new 3', ' line 4', ' line 5'].join('\n'))
})

it('a window of pure additions names the line it follows on the untouched side', () => {
  const adds = parseReviewHunks([
    '@@ -2,2 +2,9 @@',
    ' ctx a',
    '+x1',
    '+x2',
    '+x3',
    '+x4',
    '+x5',
    '+x6',
    '+x7',
    ' ctx b',
  ].join('\n'))
  // Seven additions in a row: the window holds no old-side line, so the old
  // side is written the way git writes it — the line the additions follow.
  const snippet = snippetOf(adds, { side: 'R', anchor: 6, start: 6, end: 6 }, () => undefined)
  const [header, ...body] = snippet.text.split('\n')
  expect(header).toBe('@@ -2,0 +3,7 @@')
  expect(body.length).toBe(7)
  expect(body.every(line => line.startsWith('+')), 'only the additions it picked around').toBeTruthy()
})

it('a range this hunk does not actually carry keeps the whole hunk', () => {
  // A header git would not print: old lines promised, none in the body.
  const broken = parseReviewHunks(['@@ -1,2 +1,3 @@', '+a', '+b', '+c'].join('\n'))
  expect(reviewHunkIndex(broken, 'L', 1), 'the header still claims old lines').toBe(0)
  const snippet = snippetOf(broken, { side: 'L', anchor: 1, start: 1, end: 1 }, () => undefined)
  expect(snippet.text).toBe(['@@ -1,2 +1,3 @@', '+a', '+b', '+c'].join('\n'))
})

it('revealed context quotes the picked line as code, and an unknown line quotes nothing', () => {
  const text = (side: ReviewSide, line: number) => (side === 'R' && line === 10 ? 'const ten = 10' : undefined)
  expect(reviewSnippet(hunks, { side: 'R', anchor: 10, start: 10, end: 10 }, text)).toEqual({ kind: 'code', text: 'const ten = 10' })
  expect(reviewSnippet(hunks, { side: 'R', anchor: 11, start: 11, end: 11 }, text)).toBe(null)
})

it('range labels match the platform review tab', () => {
  expect(reviewRangeLabel({ side: 'R', start: 12, end: 12 })).toBe('R12')
  expect(reviewRangeLabel({ side: 'L', start: 3, end: 5 })).toBe('L3\u20135')
})

it('the quote carries repository, file, side, lines, source, hunk and comment', () => {
  const range: ReviewLineRange = { side: 'R', anchor: 2, start: 2, end: 3 }
  const snippet = snippetOf(hunks, range, () => undefined)
  const text = formatReviewQuote({
    repository: '/work/repo', path: 'src/a.ts', range, source: { kind: 'local', scope: 'unstaged' }, snippet,
    body: '  Reuse the existing validator.  ',
  }, 3)
  expect(text).toBe([
    '## User Comment 3',
    'Repository: /work/repo',
    'File: src/a.ts',
    'Side: R',
    'Lines: 2-3',
    'Source: Local (unstaged)',
    'Diff hunk:',
    '```diff',
    snippet.text,
    '```',
    'Comment:',
    'Reuse the existing validator.',
  ].join('\n'))
})

it('commit and revision sources name what was compared', () => {
  const range: ReviewLineRange = { side: 'L', anchor: 2, start: 2, end: 2 }
  const snippet: ReviewSnippet = { kind: 'hunk', text: '@@ -2,1 +2,1 @@\n-a\n+b' }
  const commit = formatReviewQuote({ path: 'a', range, source: { kind: 'commit', hash: 'abc123' }, snippet, body: 'x' }, 1)
  expect(commit).toMatch(/\nSource: Local \(commit\)\nCommit: abc123\n/)
  expect(commit, 'no root, no line').not.toMatch(/Repository:/)
  const rev = formatReviewQuote({ path: 'a', range, source: { kind: 'rev', rev: 'v1.2.0' }, snippet, body: 'x' }, 1)
  expect(rev).toMatch(/\nSource: Local \(working tree\)\nBase: v1\.2\.0\n/)
  expect(rev, 'a single line prints one number').toMatch(/\nLines: 2\n/)
})

it('code outside every hunk is fenced as plain code, and the fence outgrows quoted backticks', () => {
  const range: ReviewLineRange = { side: 'R', anchor: 9, start: 9, end: 9 }
  const text = formatReviewQuote({ path: 'a.md', range, source: { kind: 'local', scope: 'staged' }, snippet: { kind: 'code', text: 'see ```js' }, body: 'x' }, 1)
  expect(text).toMatch(/\nCode:\n````\nsee ```js\n````\nComment:/)
})

it('numbering continues after the comments already in the draft, quoted or not', () => {
  expect(nextReviewIndex(undefined)).toBe(1)
  expect(nextReviewIndex(undefined, 2), 'an unreadable draft numbers on from what this panel added').toBe(3)
  expect(nextReviewIndex('## User Comment 4\n', 9), 'a readable draft decides').toBe(5)
  expect(nextReviewIndex('')).toBe(1)
  expect(nextReviewIndex('> ## User Comment 2\n> File: a\n\nmore\n> ## User Comment 7\n')).toBe(8)
  expect(nextReviewIndex('## User Comment 4\nFile: a')).toBe(5)
  expect(nextReviewIndex('text ## User Comment 9 inline'), 'a heading only counts at a line start').toBe(1)
})

it('the composer chip shows the file name and range, titled by the path', () => {
  expect(reviewQuoteSummary('src/deep/a.ts', { side: 'R', anchor: 4, start: 4, end: 6 }, ' Check this ')).toEqual({
    label: 'a.ts R4\u20136', title: 'src/deep/a.ts', detail: 'R4\u20136', body: 'Check this',
  })
})

it('a refreshed diff keeps a comment current only while its hunk reads the same', () => {
  const range: ReviewLineRange = { side: 'R', anchor: 2, start: 2, end: 2 }
  const snippet = snippetOf(hunks, range, () => undefined)
  expect(reviewSnippetState(snippet, hunks, range, () => undefined)).toBe('current')
  const changed = parseReviewHunks(DIFF.replace('+new 2', '+newer 2'))
  expect(reviewSnippetState(snippet, changed, range, () => undefined)).toBe('changed')
  expect(reviewSnippetState(snippet, [], range, () => undefined), 'the hunk is gone and the line is not rendered').toBe('hidden')
})

it('a side the whole hunk leaves empty keeps its own start in a window', () => {
  // A new file, a deleted file and a zero-context insertion: git already
  // writes that side's start as the line before, so the window must not
  // subtract one again.
  const added = parseReviewHunks(['@@ -0,0 +1,20 @@', ...Array.from({ length: 20 }, (_, i) => `+n${i + 1}`)].join('\n'))
  expect(snippetOf(added, { side: 'R', anchor: 10, start: 10, end: 10 }, () => undefined).text.split('\n')[0]).toBe('@@ -0,0 +7,7 @@')
  expect(snippetOf(added, { side: 'R', anchor: 1, start: 1, end: 1 }, () => undefined).text.split('\n')[0]).toBe('@@ -0,0 +1,4 @@')
  const deleted = parseReviewHunks(['@@ -1,20 +0,0 @@', ...Array.from({ length: 20 }, (_, i) => `-o${i + 1}`)].join('\n'))
  expect(snippetOf(deleted, { side: 'L', anchor: 10, start: 10, end: 10 }, () => undefined).text.split('\n')[0]).toBe('@@ -7,7 +0,0 @@')
  const inserted = parseReviewHunks(['@@ -5,0 +6,12 @@', ...Array.from({ length: 12 }, (_, i) => `+x${i + 1}`)].join('\n'))
  expect(snippetOf(inserted, { side: 'R', anchor: 12, start: 12, end: 12 }, () => undefined).text.split('\n')[0]).toBe('@@ -5,0 +9,7 @@')
})

it('expanded context keeps a comment current while the quoted window reads the same', () => {
  const small = parseReviewHunks(['@@ -1,3 +1,4 @@', ' a1', '+b2', ' c3', ' d4'].join('\n'))
  const range: ReviewLineRange = { side: 'R', anchor: 2, start: 2, end: 2 }
  const snippet = snippetOf(small, range, () => undefined)
  expect(snippet.text.split('\n')[0], 'the whole small hunk, under git\'s header').toBe('@@ -1,3 +1,4 @@')
  const tail = Array.from({ length: 7 }, (_, i) => ` t${i + 5}`)
  const wide = parseReviewHunks(['@@ -1,10 +1,11 @@', ' a1', '+b2', ' c3', ' d4', ...tail].join('\n'))
  expect(reviewSnippetState(snippet, wide, range, () => undefined), 'a wider hunk still holds the window').toBe('current')
  const edited = parseReviewHunks(['@@ -1,10 +1,11 @@', ' a1', '+b2', ' c3-edited', ' d4', ...tail].join('\n'))
  expect(reviewSnippetState(snippet, edited, range, () => undefined), 'a quoted context line changed').toBe('changed')
  const shifted = parseReviewHunks(['@@ -1,11 +1,12 @@', ' z0', ' a1', '+b2', ' c3', ' d4', ...tail].join('\n'))
  expect(reviewSnippetState(snippet, shifted, { ...range, anchor: 3, start: 3, end: 3 }, () => undefined), 'the same text at other numbers').toBe('changed')

  // A rebuilt window survives the hunk growing around it, too.
  const long = parseReviewHunks(['@@ -1,20 +1,20 @@', ...Array.from({ length: 20 }, (_, i) => ` line ${i + 1}`)].join('\n'))
  const mid: ReviewLineRange = { side: 'R', anchor: 10, start: 10, end: 10 }
  const frozen = snippetOf(long, mid, () => undefined)
  const longer = parseReviewHunks(['@@ -1,40 +1,40 @@', ...Array.from({ length: 40 }, (_, i) => ` line ${i + 1}`)].join('\n'))
  expect(reviewSnippetState(frozen, longer, mid, () => undefined)).toBe('current')

  // Revealed context compares the picked lines wherever they are rendered now.
  const code: ReviewSnippet = { kind: 'code', text: 'const ten = 10' }
  const at10: ReviewLineRange = { side: 'R', anchor: 10, start: 10, end: 10 }
  expect(reviewSnippetState(code, longer, at10, (side, line) => (side === 'R' && line === 10 ? 'const ten = 10' : undefined))).toBe('current')
  expect(reviewSnippetState(code, longer, at10, () => 'other')).toBe('changed')
  expect(reviewSnippetState(code, longer, at10, () => undefined), 'no longer rendered').toBe('hidden')
})

it('collapsing the context keeps a comment current, or says its lines are not shown', () => {
  // Expanded: one hunk spans the file. Collapsed: git's three context lines.
  const file = Array.from({ length: 30 }, (_, i) => `l${i + 1}`)
  const expanded = parseReviewHunks(['@@ -1,30 +1,31 @@', ...file.slice(0, 15).map(l => ` ${l}`), '+added', ...file.slice(15).map(l => ` ${l}`)].join('\n'))
  const collapsed = parseReviewHunks(['@@ -13,6 +13,7 @@', ' l13', ' l14', ' l15', '+added', ' l16', ' l17', ' l18'].join('\n'))
  const text = (side: ReviewSide, line: number) => (side === 'R' && line >= 1 && line <= 31 ? (line <= 15 ? `l${line}` : line === 16 ? 'added' : `l${line - 1}`) : undefined)

  // Next to the change: the narrower hunk still holds the picked line, and the
  // frozen context it no longer spans is not compared.
  const near: ReviewLineRange = { side: 'R', anchor: 18, start: 18, end: 18 }
  const nearQuote = snippetOf(expanded, near, () => undefined)
  expect(nearQuote.text.split('\n')[0]).toBe('@@ -15,6 +15,7 @@')
  expect(reviewSnippetState(nearQuote, collapsed, near, () => undefined)).toBe('current')
  const edited = parseReviewHunks(['@@ -13,6 +13,7 @@', ' l13', ' l14', ' l15', '+added', ' l16', ' l17-edited', ' l18'].join('\n'))
  expect(reviewSnippetState(nearQuote, edited, near, () => undefined), 'a frozen line the hunk spans still counts').toBe('changed')

  // Far from it: the line falls into a collapsed gap. Not rendered is not
  // changed; rendered again (the gap revealed) it compares by text.
  const far: ReviewLineRange = { side: 'R', anchor: 5, start: 5, end: 5 }
  const farQuote = snippetOf(expanded, far, () => undefined)
  expect(reviewSnippetState(farQuote, collapsed, far, () => undefined)).toBe('hidden')
  expect(reviewSnippetState(farQuote, collapsed, far, text)).toBe('current')
  expect(reviewSnippetState(farQuote, collapsed, far, () => 'other')).toBe('changed')

  // A range the narrower hunk only half covers is compared by text, too.
  const across: ReviewLineRange = { side: 'R', anchor: 10, start: 10, end: 14 }
  const acrossQuote = snippetOf(expanded, across, () => undefined)
  expect(reviewSnippetState(acrossQuote, collapsed, across, () => undefined)).toBe('hidden')
  expect(reviewSnippetState(acrossQuote, collapsed, across, text)).toBe('current')

  // The other side moving under the same new-side text is a change.
  const shiftedOld = parseReviewHunks(['@@ -14,6 +13,7 @@', ' l13', ' l14', ' l15', '+added', ' l16', ' l17', ' l18'].join('\n'))
  expect(reviewSnippetState(nearQuote, shiftedOld, near, () => undefined)).toBe('changed')
})
