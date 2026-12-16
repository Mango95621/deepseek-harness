/**
 * The stylesheet's assembly, not its contents.
 *
 * The sheet is nine modules concatenated in a fixed order, and that order IS the
 * cascade: later modules deliberately override earlier ones. So dropping a
 * module from the array, reordering two of them, or changing the separator
 * silently changes which rule wins while every e2e runner stays green — geometry
 * assertions only cover the rules they happen to measure.
 *
 * This test pins the three things a refactor can break without any visual test
 * noticing: the parts exist, they are joined in the declared order, and the
 * assembly is exactly that join (nothing appended or dropped around them). It
 * deliberately does not hash the sheet — a golden hash would fail on every
 * legitimate rule edit and be updated mechanically, which trains the guard away.
 * Content regressions are covered by the e2e geometry assertions instead
 * (`changes-diff-modal` for the diff card, `sidebar-tab` for the stacked
 * divider, `stacked-detail-sticky` for the pinned summary).
 *
 * Pure design constants are deliberately not pinned: the stacked divider's
 * 5px hit area can move by a few pixels (its visible hairline, its full width
 * and its collapse-to-zero are all asserted) and that is a taste parameter, not
 * an invariant. Copying it here would only teach the next reader to update the
 * number whenever they nudge the padding.
 */
import { expect, it } from 'vitest'

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { CSS_PARTS, STYLESHEET } from '../src/client/testkit.ts'

const cssDir = fileURLToPath(new URL('../src/client/css/', import.meta.url))

/** The template literal inside one module file, verbatim. */
function moduleLiteral(name: string): string {
  const source = readFileSync(`${cssDir}${name}.ts`, 'utf8')
  const start = source.indexOf('`')
  const end = source.lastIndexOf('`')
  expect(start >= 0 && end > start, `css/${name}.ts must hold one template literal`).toBeTruthy()
  return source.slice(start + 1, end)
}

/** Cascade order: base first, layout overrides last. */
const ORDER = ['base', 'overview', 'changes', 'diff', 'modal', 'actions', 'config', 'info-tip', 'layout', 'repos', 'stacked']

it('the sheet is exactly the declared modules, in cascade order', () => {
  expect(CSS_PARTS.map(([name]) => name)).toEqual(ORDER)
})

it('each entry is bound to the module file it names (not just labelled)', () => {
  // Names and order alone would pass if two modules were swapped on the same
  // labels — the cascade would change with every assertion still green. Compare
  // the built value against the source file's own literal.
  for (const [name, part] of CSS_PARTS) {
    expect(part, `CSS_PARTS['${name}'] must be css/${name}.ts`).toBe(moduleLiteral(name))
  }
})

it('every module carries rules and its own section boundary', () => {
  for (const [name, part] of CSS_PARTS) {
    expect(part.trim().length > 0, `${name} must not be empty`).toBeTruthy()
    // Each module's literal starts and ends with a newline, which is what keeps
    // one blank line between sections after a plain join.
    // Exactly one newline on each side — the join depends on it: a second one
    // would widen the gap between sections, none at all would weld two
    // sections onto one line (which happens to still parse, hiding the bug).
    expect(part[0], `${name} must start with a newline`).toBe('\n')
    expect(part[1], `${name} must not start with a blank line`).not.toBe('\n')
    expect(part[part.length - 1], `${name} must end with a newline`).toBe('\n')
    expect(part[part.length - 2], `${name} must not end with a blank line`).not.toBe('\n')
  }
})

it('the assembled sheet is the join of the parts, nothing around them', () => {
  expect(STYLESHEET).toBe(CSS_PARTS.map(([, part]) => part).join(''))
  expect(STYLESHEET.startsWith(CSS_PARTS[0]![1]), 'the sheet starts with the first module').toBeTruthy()
  expect(STYLESHEET.endsWith(CSS_PARTS[CSS_PARTS.length - 1]![1]), 'and ends with the last one').toBeTruthy()
})

it('the module boundaries are the declared ones, with no overlap or gap', () => {
  // Walk the sheet: each module must start exactly where the previous ended.
  let at = 0
  for (const [name, part] of CSS_PARTS) {
    expect(STYLESHEET.slice(at, at + part.length), `${name} must sit at offset ${at}`).toBe(part)
    at += part.length
  }
  expect(at, 'the parts must cover the whole sheet').toBe(STYLESHEET.length)
})

it('the assembled sheet is syntactically closed: comments and blocks balance', () => {
  // A comment opener typed as `/ *`, or a comment left unclosed, does not throw:
  // the CSS parser skips from the bad token to the next `*/` — or to the end of
  // the sheet — and every rule after it silently stops existing. The per-module
  // checks above cannot see that (the literal is still intact), and a geometry
  // assertion only notices if it happens to measure a swallowed rule. So the
  // sheet is walked the way the parser walks it.
  expect(STYLESHEET.includes('/ *'), 'no comment opener with a space in it').toBe(false)
  let inComment = false
  let depth = 0
  for (let i = 0; i < STYLESHEET.length; i++) {
    const pair = STYLESHEET.slice(i, i + 2)
    if (!inComment && pair === '/*') { inComment = true; i += 1; continue }
    if (inComment && pair === '*/') { inComment = false; i += 1; continue }
    if (inComment) continue
    const char = STYLESHEET[i]
    if (char === '{') depth += 1
    else if (char === '}') {
      depth -= 1
      expect(depth >= 0, `a closing brace at offset ${i} has no opener`).toBeTruthy()
    }
  }
  expect(inComment, 'every comment opener has its closer').toBe(false)
  expect(depth, 'every rule block is closed').toBe(0)
})

it('a module cannot silently swallow another (each part appears once)', () => {
  for (const [name, part] of CSS_PARTS) {
    const needle = part.trim()
    const first = STYLESHEET.indexOf(needle)
    expect(first >= 0, `${name}'s body must be in the sheet`).toBeTruthy()
    expect(STYLESHEET.indexOf(needle, first + 1), `${name}'s body must appear exactly once`).toBe(-1)
  }
})

it('disabled toolbar controls leave hover hit-testing to their tooltip anchor', () => {
  expect(STYLESHEET, 'file/edit/find buttons use the same disabled-anchor contract as Git action buttons').toMatch(/\.gp-tip-wrap>button:disabled\{pointer-events:none\}/)
})

it('press feedback keeps its bubble styles without the unused repository information rules', () => {
  for (const selector of ['.gp-tip', '.gp-tip__note', '.gp-tip--sb', '.gp-tip--center']) {
    expect(STYLESHEET.includes(`${selector}{`), `${selector} still styles press feedback and pill notices`).toBeTruthy()
  }
  expect(STYLESHEET, 'repository information is plain text and has no icon-led bubble markup').not.toMatch(/\.gp-tip__(?:lines|line|ic|text|sep|path)\b/)
})

it('the Files refresh tooltip anchor owns trailing alignment, not its inner button', () => {
  expect(STYLESHEET, 'the real status-bar flex item stays right-aligned without a browse-root trigger').toMatch(/\.gp-files__refresh-slot\{[^}]*flex:none;[^}]*margin-left:auto[;}]/)
  const refresh = STYLESHEET.match(/\.gp-files__refresh\{([^}]*)\}/)?.[1]
  expect(refresh, 'the refresh control retains its own appearance rule').toBeTruthy()
  expect(refresh, 'alignment belongs to the tooltip anchor in both public-tooltip and native-title hosts').not.toMatch(/margin-left:auto/)
})
