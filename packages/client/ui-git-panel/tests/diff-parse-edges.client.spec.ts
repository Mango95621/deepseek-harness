/**
 * Unified-diff text the parser has to tolerate rather than refuse: a header for
 * the next file inside one stream (a caller may hand the parser a concatenated
 * blob), a hunk header the tolerant regex cannot read, and the
 * `\ No newline at end of file` marker git writes as its own line inside a hunk.
 */
import { expect, it } from 'vitest'

import { buildSideBySide, summarize, extractAddedContent, extractDeletedContent } from '../src/client/testkit.ts'

const STREAM = [
  'diff --git a/one.txt b/one.txt',
  'index 1111111..2222222 100644',
  '--- a/one.txt',
  '+++ b/one.txt',
  '@@ -1,2 +1,2 @@',
  ' keep',
  '-old one',
  '+new one',
  'index 3333333..4444444 100644',
  '@@ -1 +1 @@',
  '-old two',
  '+new two',
  'diff --git a/three.txt b/three.txt',
  'index 5555555..6666666 100644',
  '@@ -1 +1 @@',
  '-old three',
  '+new three',
].join('\n')

it('a header line inside the hunk stream ends the hunk it follows', () => {
  // `diff ` and `index ` lines are not body lines: counting them would report
  // phantom changes, and a `-`/`+` inside a path would count as content.
  expect(summarize(STREAM)).toEqual({ add: 3, del: 3 })
  expect(extractAddedContent(STREAM)).toBe('new one\nnew two\nnew three')
  expect(extractDeletedContent(STREAM)).toBe('old one\nold two\nold three')
})

it('a hunk header the regex cannot read still opens a hunk row', () => {
  const rows = buildSideBySide(['@@ nope @@', ' a', '-b', '+c'].join('\n'), 0)
  // No counters were read from it, so the body below is still parsed (the
  // context line carries the 0/0 the parser had) and the header stays visible
  // to the reader as the text git printed.
  expect(rows[0]).toEqual({
    kind: 'hunk', leftNo: null, rightNo: null, leftText: null, rightText: null, text: '@@ nope @@',
  })
  expect(rows.map(row => row.kind)).toEqual(['hunk', 'context', 'mod'])
})

it('the no-newline marker is dropped instead of becoming a body line', () => {
  const text = ['@@ -1 +1 @@', '-b', '\\ No newline at end of file', '+c', '\\ No newline at end of file'].join('\n')
  const rows = buildSideBySide(text, 0)
  // The marker is metadata about the line above it: no row renders it and it
  // counts as neither an addition nor a deletion.
  expect(rows.map(row => row.kind)).toEqual(['hunk', 'mod'])
  expect(rows[1]).toMatchObject({ leftText: 'b', rightText: 'c' })
  expect(summarize(text)).toEqual({ add: 1, del: 1 })
})
