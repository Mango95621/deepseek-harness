/**
 * Diff tests: unified-diff → side-by-side rows, summary, and file-kind guards.
 */
import { expect, it } from 'vitest'

import type { SideRow } from '../src/client/diff.ts'
import { buildSideBySide, retargetTrailingGap, summarize, isBinaryDiff, extractAddedContent, extractDeletedContent, isImagePath, isSvgPath, intraLineDiff, spliceGap, contextRowsFromLines, flattenToUnified, gutterWidth, GAP_STEP } from '../src/client/testkit.ts'

const MODIFY = `diff --git a/a.txt b/a.txt
index a29bdeb..c0d0fb4 100644
--- a/a.txt
+++ b/a.txt
@@ -1,2 +1,2 @@
 line1
-old
+new
`

const NEWFILE = `diff --git a/d.txt b/d.txt
new file mode 100644
index 0000000..5a72eb2
--- /dev/null
+++ b/d.txt
@@ -0,0 +1,2 @@
+alpha
+beta
`

const DELFILE = `diff --git a/gone.txt b/gone.txt
deleted file mode 100644
index 5a72eb2..0000000
--- a/gone.txt
+++ /dev/null
@@ -1,2 +0,0 @@
-alpha
-beta
`

const BINARY = `diff --git a/img.png b/img.png
Binary files a/img.png and b/img.png differ
`

it('summarize counts additions and deletions', () => {
  expect(summarize(MODIFY)).toEqual({ add: 1, del: 1 })
  expect(summarize(NEWFILE)).toEqual({ add: 2, del: 0 })
  expect(summarize(DELFILE)).toEqual({ add: 0, del: 2 })
})

it('buildSideBySide pairs a deletion with the following addition', () => {
  const rows = buildSideBySide(MODIFY, 2)
  const hunk = rows.find(r => r.kind === 'hunk')
  expect(hunk, 'a hunk header row is present').toBeTruthy()
  // context line1 present on both sides
  const ctx = rows.find(r => r.leftText === 'line1' && r.rightText === 'line1')
  expect(ctx).toBeTruthy()
  // old→new paired into one modification row (left old, right new)
  const paired = rows.find(r => r.leftText === 'old' && r.rightText === 'new')
  expect(paired, 'deletion and addition align on one row').toBeTruthy()
  expect(paired!.kind, 'a both-sided pair is a modification row').toBe('mod')
})

it('intraLineDiff isolates the changed middle after common prefix/suffix', () => {
  // "DateTime" → "DateTimeZone": shared prefix, appended suffix.
  const a = intraLineDiff('import org.joda.time.DateTime;', 'import org.joda.time.DateTimeZone;')
  expect(a).toBeTruthy()
  expect('import org.joda.time.DateTime;'.slice(a!.left[0], a!.left[1])).toBe('')
  expect('import org.joda.time.DateTimeZone;'.slice(a!.right[0], a!.right[1])).toBe('Zone')
  // Mid-token change.
  const b = intraLineDiff('const x = 1', 'const x = 2')
  expect([b!.left, b!.right]).toEqual([[10, 11], [10, 11]])
  // Whole line differs → no useful word range.
  expect(intraLineDiff('abc', 'xyz')).toBe(null)
  // Identical → empty middle both sides.
  const c = intraLineDiff('same', 'same')
  expect([c!.left, c!.right]).toEqual([[4, 4], [4, 4]])
})

it('modification rows carry word-level change ranges', () => {
  const rows = buildSideBySide(MODIFY, 2)
  const mod = rows.find(r => r.kind === 'mod')
  expect(mod).toBeTruthy()
  // "old" vs "new": no shared prefix/suffix → whole line, so no word range.
  expect(mod!.leftWord).toBe(undefined)
})

it('flattenToUnified splits a mod row into del above add, keeping word ranges', () => {
  // A mid-token edit so the mod row carries word ranges on both sides.
  const src = `diff --git a/x b/x
index 1..2 100644
--- a/x
+++ b/x
@@ -1,1 +1,1 @@
-const x = 1
+const x = 2
`
  const rows = buildSideBySide(src, 1)
  const mod = rows.find(r => r.kind === 'mod')
  expect(mod, 'a mod row exists in split layout').toBeTruthy()
  expect(mod!.leftWord && mod!.rightWord, 'mod carries word ranges').toBeTruthy()
  const uni = flattenToUnified(rows)
  const di = uni.findIndex(r => r.kind === 'del' && r.leftText === 'const x = 1')
  expect(di >= 0, 'deletion present').toBeTruthy()
  expect(uni[di + 1]!.kind, 'addition immediately follows its deletion').toBe('add')
  expect(uni[di + 1]!.rightText).toBe('const x = 2')
  // Word ranges survive onto the single-sided rows.
  expect(uni[di]!.leftWord).toEqual(mod!.leftWord)
  expect(uni[di + 1]!.rightWord).toEqual(mod!.rightWord)
  // No mod rows remain in the flattened sequence.
  expect(!uni.some(r => r.kind === 'mod')).toBeTruthy()
})

it('flattenToUnified passes context/add/del/hunk/gap rows through', () => {
  const rows = buildSideBySide(GAPPED, 32)
  const uni = flattenToUnified(rows)
  expect(uni.some(r => r.kind === 'hunk')).toBeTruthy()
  expect(uni.some(r => r.kind === 'gap')).toBeTruthy()
  expect(uni.some(r => r.kind === 'context')).toBeTruthy()
  // GAPPED's single change is a mod (old31/new31) → becomes del + add.
  expect(uni.some(r => r.kind === 'del' && r.leftText === 'old31')).toBeTruthy()
  expect(uni.some(r => r.kind === 'add' && r.rightText === 'new31')).toBeTruthy()
})

// Issue #156: a multi-line rewrite used to alternate `-` / `+` lines because
// each positional pair split on its own. A change block now reads as git
// printed it — the whole old block, then the whole new block.
it('flattenToUnified emits a change block as all deletions, then all additions', () => {
  const src = `diff --git a/x b/x
--- a/x
+++ b/x
@@ -1,6 +1,7 @@
 keep
-o1
-o2
-o3
+n1
+n2
+n3
+n4
 mid
-o5
+n6
`
  const uni = flattenToUnified(buildSideBySide(src, 7)).filter(r => r.kind !== 'gap')
  const shape = uni.map(r => r.kind === 'hunk' ? '@' : r.kind === 'context' ? ` ${r.leftText}`
    : r.kind === 'del' ? `-${r.leftText}` : `+${r.rightText}`)
  expect(shape, 'context ends a block; inside a block every deletion precedes every addition').toEqual(['@', ' keep', '-o1', '-o2', '-o3', '+n1', '+n2', '+n3', '+n4', ' mid', '-o5', '+n6'])
  // Line numbers stay monotonic per side across the regrouping.
  const left = uni.filter(r => r.leftNo !== null && r.kind !== 'context').map(r => r.leftNo)
  const right = uni.filter(r => r.rightNo !== null && r.kind !== 'context').map(r => r.rightNo)
  expect(left).toEqual([2, 3, 4, 6])
  expect(right).toEqual([2, 3, 4, 5, 7])
})

it('flattenToUnified keeps a deletion-heavy block in old-line order', () => {
  const src = `diff --git a/x b/x
--- a/x
+++ b/x
@@ -1,4 +1,2 @@
-a1
-a2
-a3
-a4
+b1
+b2
`
  const uni = flattenToUnified(buildSideBySide(src, 2))
  const body = uni.filter(r => r.kind === 'del' || r.kind === 'add')
  expect(body.map(r => r.leftText ?? r.rightText)).toEqual(['a1', 'a2', 'a3', 'a4', 'b1', 'b2'])
})

it('intraLineDiff drops emphasis when only indentation is shared', () => {
  // The screenshot in #156: two unrelated lines at the same depth.
  expect(intraLineDiff('    for (const [label, before, expected] of [', '    // `after` is what the chain reads; `before` only answers the amend question.')).toBe(null)
  expect(intraLineDiff('\tfoo()\t', '\tbar\t'), 'trailing whitespace is not common ground either').toBe(null)
})

it('intraLineDiff drops emphasis when the changed middle swamps both lines', () => {
  const a = "test('a pre-commit blocker skips the push without even trying it', async () => {"
  const b = "test('the post-commit snapshot names the reason, so a reason the commit cleared is not kept', async () => {"
  expect(intraLineDiff(a, b), 'sharing only `test(` and the tail is not an edit').toBe(null)
})

it('intraLineDiff applies the 60% boundary to content, not edge whitespace', () => {
  expect(intraLineDiff('abXYZ', 'abUVW'), 'exactly 60% still highlights').toBeTruthy()
  expect(intraLineDiff('aXYZ', 'aUVW'), '75% on both sides is suppressed').toBe(null)
  expect(intraLineDiff('abXYZ  ', 'abUVW\t\t'), 'different trailing whitespace does not inflate the changed share').toBeTruthy()
  expect(intraLineDiff('  abXYZ', '  abUVW'), 'shared indentation does not inflate the content length').toBeTruthy()
  expect(intraLineDiff('    aXYZ', '    aUVW')).toBe(null)
  expect(intraLineDiff('', '')).toBe(null)
  expect(intraLineDiff(' \t', '\t ')).toBe(null)
  expect(intraLineDiff('😀XYZ', '😀UVW'), 'one shared emoji counts as one code point, not two units').toBe(null)
  const emoji = intraLineDiff('😀😀XYZ', '😀😀UVW')
  expect(emoji, '60% uses code points while span coordinates stay UTF-16').toEqual({ left: [4, 7], right: [4, 7] })
})

it('flattenToUnified flushes additions at every structural boundary and EOF', () => {
  const mod = (n: number): SideRow => ({ kind: 'mod', leftNo: n, rightNo: n, leftText: `old${n}`, rightText: `new${n}`, leftWord: [3, 4], rightWord: [3, 4] })
  for (const kind of ['context', 'hunk', 'gap', 'meta'] as const) {
    const barrier: SideRow = { kind, leftNo: null, rightNo: null, leftText: null, rightText: null }
    const rows = [mod(1), mod(2), barrier, mod(3), mod(4)]
    const uni = flattenToUnified(rows)
    expect(uni.map(r => r.kind)).toEqual(['del', 'del', 'add', 'add', kind, 'del', 'del', 'add', 'add'])
    expect(uni[4]!, 'structural rows pass through unchanged').toBe(barrier)
    expect(uni[0]!.leftWord).toEqual([3, 4])
    expect(uni[3]!.rightWord).toEqual([3, 4])
    expect(uni[8]!.rightWord, 'the final block keeps word ranges too').toEqual([3, 4])
  }
})

it('intraLineDiff keeps emphasis when one side stays mostly intact', () => {
  // A pure insertion changes most of the new line but none of the old one.
  const r = intraLineDiff('call()', 'call(alpha, beta, gamma, delta)')
  expect(r).toBeTruthy()
  expect(r!.left).toEqual([5, 5])
  expect('call(alpha, beta, gamma, delta)'.slice(...r!.right)).toBe('alpha, beta, gamma, delta')
  // A token edit in an indented line still highlights past the indentation.
  const old = "    ['behind', snap({ behind: 2 }), 'behind'],"
  const t = intraLineDiff(old, "    ['behind', snap({ behind: 3 }), 'behind'],")
  expect(t).toBeTruthy()
  expect(old.slice(...t!.left)).toBe('2')
})

const GAPPED = `diff --git a/f.txt b/f.txt
index 1111111..2222222 100644
--- a/f.txt
+++ b/f.txt
@@ -30,3 +30,3 @@
 ctx30
-old31
+new31
 ctx32
`

it('buildSideBySide emits a leading gap for hidden lines above the first hunk', () => {
  // 40 new-side lines, hunk covers 30..32 → 29 hidden above, 8 below.
  const rows = buildSideBySide(GAPPED, 40)
  const lead = rows.find(r => r.kind === 'gap' && r.gap!.atStart)
  expect(lead, 'leading gap present').toBeTruthy()
  expect(lead!.gap!.rightStart).toBe(1)
  expect(lead!.gap!.count, 'lines 1..29 hidden above hunk starting at 30').toBe(29)
  const trail = rows.find(r => r.kind === 'gap' && r.gap!.rightStart === 33)
  expect(trail!.gap!.count, 'lines 33..40 hidden below').toBe(8)
})

// Regression (the bug this change fixes): git caps trailing context at -U, so
// a full trailing run looks identical whether the hunk is mid-file or the file
// ends exactly there. Only the new-side line count can tell them apart.
it('buildSideBySide emits a trailing gap only when lines really follow the last hunk', () => {
  // GAPPED's hunk covers new lines 30..32; the file ends there → nothing below.
  const atEof = buildSideBySide(GAPPED, 32)
  expect(!atEof.some(r => r.kind === 'gap' && r.gap!.rightStart === 33), 'no trailing gap at EOF').toBeTruthy()

  const midFile = buildSideBySide(GAPPED, 35)
  const trail = midFile.find(r => r.kind === 'gap' && r.gap!.rightStart === 33)
  expect(trail, 'trailing gap present when lines follow').toBeTruthy()
  expect(trail!.gap!.count, 'count is exact, not EOF-probed').toBe(3)
})

it('buildSideBySide reports no trailing gap when the new-side count is unknown', () => {
  // 0 = host could not read the new side: hide the control rather than offer a
  // button that reveals nothing (the old dead-button behaviour).
  const rows = buildSideBySide(GAPPED, 0)
  expect(!rows.some(r => r.kind === 'gap' && !r.gap!.atStart), 'no speculative trailing gap').toBeTruthy()
  expect(rows.some(r => r.kind === 'gap' && r.gap!.atStart), 'leading gap unaffected').toBeTruthy()
})

it('buildSideBySide emits no trailing gap for an add-only or delete-only diff', () => {
  // Whole file shown: rightNo runs past the last line, so nothing can hide.
  const added = buildSideBySide(`diff --git a/n.txt b/n.txt
--- /dev/null
+++ b/n.txt
@@ -0,0 +1,2 @@
+a
+b
`, 2)
  expect(!added.some(r => r.kind === 'gap'), 'no gap in a new-file diff').toBeTruthy()

  const deleted = buildSideBySide(`diff --git a/d.txt b/d.txt
--- a/d.txt
+++ /dev/null
@@ -1,2 +0,0 @@
-a
-b
`, 0)
  expect(!deleted.some(r => r.kind === 'gap'), 'no gap in a deleted-file diff').toBeTruthy()
})

it('contextRowsFromLines maps revealed new lines to both sides with delta', () => {
  // delta = oldLine - newLine; here old and new line up (delta 0).
  const rows = contextRowsFromLines(0, 5, ['e', 'f'])
  expect(rows.map(r => [r.leftNo, r.rightNo, r.leftText])).toEqual([[5, 5, 'e'], [6, 6, 'f']])
})

it('spliceGap all replaces the gap with revealed context rows', () => {
  const rows = buildSideBySide(GAPPED, 40)
  const lead = rows.find(r => r.kind === 'gap' && r.gap!.atStart)
  const revealed = Array.from({ length: 29 }, (_, i) => `line${i + 1}`)
  const out = spliceGap(rows, lead!.gap!.rightStart, 'all', 1, revealed, false)
  expect(!out.some(r => r.kind === 'gap' && r.gap!.atStart), 'leading gap consumed').toBeTruthy()
  const first = out[0]
  expect(first!.kind).toBe('context')
  expect(first!.rightText).toBe('line1')
})

it('spliceGap down on a large gap keeps a smaller residual gap below', () => {
  // Fabricate a large leading gap by starting the hunk far down.
  const big = GAPPED.replace('@@ -30,3 +30,3 @@', '@@ -100,3 +100,3 @@').replace('ctx30', 'ctx100').replace('old31', 'old101').replace('new31', 'new101').replace('ctx32', 'ctx102')
  const rows = buildSideBySide(big, 200)
  const lead = rows.find(r => r.kind === 'gap' && r.gap!.atStart)
  expect(lead!.gap!.count).toBe(99)
  const revealed = Array.from({ length: GAP_STEP }, (_, i) => `L${i + 1}`)
  const out = spliceGap(rows, lead!.gap!.rightStart, 'down', 1, revealed, false)
  const residual = out.find(r => r.kind === 'gap' && r.gap!.rightStart === 1 + GAP_STEP)
  expect(residual, 'a residual gap remains').toBeTruthy()
  expect(residual!.gap!.count).toBe(99 - GAP_STEP)
})

it('spliceGap on a trailing gap reveals exactly its counted lines', () => {
  // The trailing gap's count is exact, so a full reveal consumes it with no
  // residual and no eof probe.
  const rows = buildSideBySide(GAPPED, 35)
  const trail = rows.find(r => r.kind === 'gap' && r.gap!.rightStart === 33)
  expect(trail!.gap!.count).toBe(3)
  const out = spliceGap(rows, 33, 'all', 33, ['t1', 't2', 't3'], true)
  expect(!out.some(r => r.kind === 'gap' && r.gap!.rightStart === 33), 'consumed whole, no residual').toBeTruthy()
  expect(out.some(r => r.kind === 'context' && r.rightText === 't3')).toBeTruthy()
})

it('spliceGap down on a trailing gap keeps an exact residual when eof is not reached', () => {
  const rows = buildSideBySide(GAPPED, 60)
  const trail = rows.find(r => r.kind === 'gap' && r.gap!.rightStart === 33)
  expect(trail!.gap!.count).toBe(28)
  const out = spliceGap(rows, 33, 'down', 33, Array.from({ length: 20 }, (_, i) => `t${i}`), false)
  const residual = out.find(r => r.kind === 'gap' && r.gap!.rightStart === 53)
  expect(residual, 'residual remains at the next unrevealed line').toBeTruthy()
  expect(residual!.gap!.count, 'exact remainder').toBe(8)
})

it('spliceGap down drops the residual when the host reports eof early', () => {
  // The file shrank between the diff query and the expansion: eof wins over
  // the stale count so no control is left pointing past the file end.
  const rows = buildSideBySide(GAPPED, 60)
  const out = spliceGap(rows, 33, 'down', 33, ['only'], true)
  expect(!out.some(r => r.kind === 'gap' && r.gap!.rightStart > 33), 'no residual past the file end').toBeTruthy()
})

it('isBinaryDiff classifies correctly', () => {
  expect(isBinaryDiff(BINARY)).toBe(true)
  expect(isBinaryDiff(MODIFY)).toBe(false)
})

it('buildSideBySide treats a non-finite count as unknown', () => {
  // A caller that cannot state the count (or a JS caller that omits it) gets no
  // trailing control instead of a NaN-sized one.
  // The fixture feeds the omitted count through untyped, as a JS caller would.
  for (const bad of [undefined, NaN, -3, Infinity] as number[]) {
    const rows = buildSideBySide(GAPPED, bad)
    expect(!rows.some(r => r.kind === 'gap' && r.gap!.rightStart === 33), `no trailing gap for ${String(bad)}`).toBeTruthy()
    expect(rows.some(r => r.kind === 'gap' && r.gap!.atStart), 'leading gap unaffected').toBeTruthy()
  }
})

it('a trailing gap larger than one step offers up / all / down and keeps an exact remainder', () => {
  // 200-line file, last hunk ends at new line 32 → 168 hidden below.
  const rows = buildSideBySide(GAPPED, 200)
  const trail = rows.find(r => r.kind === 'gap' && r.gap!.rightStart === 33)
  expect(trail!.gap!.count).toBe(168)
  expect(trail!.gap!.atStart).toBe(false)
  const down = spliceGap(rows, 33, 'down', 33, Array.from({ length: GAP_STEP }, (_, i) => `d${i}`), false)
  const residual = down.find(r => r.kind === 'gap' && r.gap!.rightStart === 33 + GAP_STEP)
  expect(residual, 'residual below the revealed window').toBeTruthy()
  expect(residual!.gap!.count).toBe(168 - GAP_STEP)
  const up = spliceGap(rows, 33, 'up', 33 + 168 - GAP_STEP, Array.from({ length: GAP_STEP }, (_, i) => `u${i}`), true)
  const above = up.find(r => r.kind === 'gap' && r.gap!.rightStart === 33)
  expect(above, 'residual above the revealed window').toBeTruthy()
  expect(above!.gap!.count).toBe(168 - GAP_STEP)
})

it('spliceGap up with nothing revealed consumes the gap instead of re-offering it', () => {
  // A stale count can ask for a range past the file end: the host answers with
  // no lines, and re-emitting the same gap would offer the same dead control
  // forever.
  const rows = buildSideBySide(GAPPED, 1e6)
  const out = spliceGap(rows, 33, 'up', 999981, [], true)
  expect(!out.some(r => r.kind === 'gap' && r.gap!.rightStart === 33), 'gap consumed, no residual').toBeTruthy()
})

it('retargetTrailingGap follows a new count without resetting the rows', () => {
  const rows = buildSideBySide(GAPPED, 35)
  const trail = rows.find(r => r.kind === 'gap' && r.gap!.rightStart === 33)
  expect(trail!.gap!.count).toBe(3)

  // Same array identity when the count did not move (no needless re-render).
  expect(retargetTrailingGap(rows, 35)).toBe(rows)

  // Grew: the same gap reports more hidden lines, revealed rows untouched.
  const grown = retargetTrailingGap(rows, 41)
  expect(grown!.find(r => r.kind === 'gap' && r.gap!.rightStart === 33)!.gap!.count).toBe(9)
  expect(grown!.map(r => r.kind), 'row shape unchanged').toEqual(rows.map(r => r.kind))

  // Revealed context rows survive a retarget (this is what a reseed would drop).
  const revealed = spliceGap(rows, 33, 'all', 33, ['t1', 't2', 't3'], true)
  const after = retargetTrailingGap(revealed, 44)
  expect(after!.some(r => r.kind === 'context' && r.rightText === 't2'), 'revealed row kept').toBeTruthy()
  expect(after!.at(-1)!.gap!.count, 'new gap below the revealed block (36..44)').toBe(9)
  expect(after!.at(-1)!.gap!.rightStart).toBe(36)

  // Shrank to "nothing below": the gap disappears.
  const gone = retargetTrailingGap(rows, 32)
  expect(!gone!.some(r => r.kind === 'gap' && r.gap!.rightStart === 33), 'gap removed at EOF').toBeTruthy()

  // Unknown count is the same as "nothing to reveal".
  expect(!retargetTrailingGap(rows, 0)!.some(r => r.kind === 'gap' && r.gap!.rightStart === 33)).toBeTruthy()

  // A gap that has to APPEAR below a context tail is created from that row's
  // own delta (the region below an unchanged line shares it).
  const noGap = buildSideBySide(GAPPED, 32)
  const appeared = retargetTrailingGap(noGap, 40)
  expect(appeared!.at(-1)!.gap!.rightStart).toBe(33)
  expect(appeared!.at(-1)!.gap!.count).toBe(8)

  // Below a one-sided addition the delta is not recoverable from the rows, so
  // the caller must reseed from the diff text instead.
  const addTail = buildSideBySide(`diff --git a/a.txt b/a.txt
--- a/a.txt
+++ b/a.txt
@@ -1,2 +1,3 @@
 line1
 line2
+line3
`, 3)
  expect(retargetTrailingGap(addTail, 40)).toBe(null)
})

it('extract added / deleted content', () => {
  expect(extractAddedContent(NEWFILE)).toBe('alpha\nbeta')
  expect(extractDeletedContent(DELFILE)).toBe('alpha\nbeta')
})

it('isImagePath gates on the shared image extension list', () => {
  expect(isImagePath('docs/a.PNG'), 'case-insensitive').toBe(true)
  expect(isImagePath('dir/photo.jpeg')).toBe(true)
  expect(isImagePath('icon.svg')).toBe(true)
  expect(isImagePath('anim.tiff')).toBe(true)
  expect(isImagePath('notes.txt')).toBe(false)
  expect(isImagePath('no-extension')).toBe(false)
  expect(isImagePath('archive.png.bak'), 'extension must be the suffix').toBe(false)
  expect(isImagePath('png')).toBe(false)
})

it('isSvgPath matches only .svg (case-insensitive) as the suffix', () => {
  expect(isSvgPath('icon.svg')).toBe(true)
  expect(isSvgPath('dir/Logo.SVG'), 'case-insensitive').toBe(true)
  expect(isSvgPath('a.png')).toBe(false)
  expect(isSvgPath('a.svg.png'), 'must be the suffix').toBe(false)
  expect(isSvgPath('svg')).toBe(false)
  expect(isSvgPath('no-extension')).toBe(false)
})

it('the line-number gutter is three digits wide until a side needs four', () => {
  // A short file must not reserve a four-digit column (that was the width the
  // fixed 38px / 44px gutters always took); the column only grows when a line
  // number actually reaches the next digit.
  expect(gutterWidth(0), 'an empty body keeps the three-digit floor').toBe('calc(3ch + 10px)')
  expect(gutterWidth(9)).toBe('calc(3ch + 10px)')
  expect(gutterWidth(999), 'the last three-digit line fits the default').toBe('calc(3ch + 10px)')
  expect(gutterWidth(1000), 'the first four-digit line widens the column').toBe('calc(4ch + 10px)')
  expect(gutterWidth(12000)).toBe('calc(5ch + 10px)')
  // Host-reported counts can arrive as anything; the width must stay a width.
  expect(gutterWidth(-5), 'a negative count clamps to the floor').toBe('calc(3ch + 10px)')
  expect(gutterWidth(Number.NaN), 'a unusable count clamps to the floor').toBe('calc(3ch + 10px)')
})

it('intraLineDiff never splits a surrogate pair', () => {
  // 'x😀' → 'x😁' differs only in the low surrogate: without the guard the
  // prefix ends between the halves and each span renders a broken glyph.
  const r = intraLineDiff('x😀', 'x😁')
  expect(r !== null).toBeTruthy()
  expect(r!.left[0], 'the prefix stops before the emoji, not inside it').toBe(1)
  expect(r!.right[0]).toBe(1)
  // The suffix side must not start inside the pair either.
  const tail = intraLineDiff('😀y', '😁y')
  expect(tail !== null).toBeTruthy()
  expect(tail!.left[1], 'the shared suffix is the "y" only').toBe('😀y'.length - 1)
  expect(tail!.right[1]).toBe('😁y'.length - 1)
})

it('spliceGap all on a bounded host reply keeps the remainder as a gap', () => {
  const rows = buildSideBySide(GAPPED, 40)
  const lead = rows.find(r => r.kind === 'gap' && r.gap!.atStart)
  expect(lead, 'the fixture starts with a gap').toBeTruthy()
  const total = lead!.gap!.count
  const partial = Array.from({ length: 10 }, (_, i) => `line${i + 1}`)
  const out = spliceGap(rows, lead!.gap!.rightStart, 'all', 1, partial, false)
  expect(!out.some(r => r.kind === 'gap' && r.gap!.atStart), 'the leading gap moved on').toBeTruthy()
  const residual = out.find(r => r.kind === 'gap')
  expect(residual, 'the unrevealed remainder is still offered, not dropped').toBeTruthy()
  expect(residual!.gap!.count).toBe(total - 10)
  expect(residual!.gap!.rightStart, 'the remainder starts right after what was revealed').toBe(11)
  expect(out.filter(r => r.kind === 'context' && r.rightText!.startsWith('line')).length, 'the returned slice is mounted').toBe(10)
})
