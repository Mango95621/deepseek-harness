/**
 * The editor's two remaining text readings: the indent unit of a file (which
 * line decides it, what a tab on a later line does, and the cap that keeps a
 * huge file from being scanned in full) and the XML check's report of an error
 * the parser described with no text at all.
 */
import { expect, it } from 'vitest'

import { checkXml, editAvailability, inferIndentUnit } from '../src/client/testkit.ts'

it('an editable file the host never hashed offers no edit control', () => {
  // The save writes against the hash the preview was read at. A file with no
  // hash — a text state the host did send edit facts for, or an oversized file
  // that is previewable but was never hashed — has nothing to save against, so
  // the button stays hidden instead of saving blind.
  const writable = { ok: true, eol: 'lf', bom: false } as const
  expect(editAvailability({ kind: 'text', edit: writable })).toEqual({ state: 'hidden' })
  expect(editAvailability({ kind: 'tooLarge', edit: writable })).toEqual({ state: 'hidden' })
  // The control: the same text state with a hash is editable.
  expect(editAvailability({ kind: 'text', sha256: 'abc', edit: writable })).toEqual({ state: 'ready' })
})

it('the first indented line decides a tab, a later one does not', () => {
  // The first indented line is a tab: the file indents with tabs.
  expect(inferIndentUnit('top\n\ta\n  b\n')).toBe('\t')
  // The first indented line is spaces: a tab further down is content (or an
  // inconsistency), not the file's indent unit — and the smallest space run
  // among the lines that do indent with spaces wins.
  expect(inferIndentUnit('top\n  a\n\tb\n   c\n')).toBe('  ')
  expect(inferIndentUnit('top\n    a\n\tb\n')).toBe('    ')
})

it('the indent scan stops after two hundred indented lines', () => {
  // A deliberately narrower indent past the cap must not be found: the scan is
  // bounded so a generated file cannot cost a full pass on every open.
  const early = Array.from({ length: 200 }, () => '  x')
  const late = Array.from({ length: 10 }, () => ' x')
  expect(inferIndentUnit(['top', ...early, ...late].join('\n'))).toBe('  ')
  // The control: the same narrow line inside the cap does decide it.
  expect(inferIndentUnit(['top', ' x', ...early].join('\n'))).toBe(' ')
})

/** The parser report `checkXml` reads: the error elements its document lists. */
interface ErrorReport {
  getElementsByTagName (name: string): ArrayLike<{ readonly namespaceURI: string | null; readonly textContent: string | null }>
}

/** `checkXml` reads only that member, so a stand-in document is handed to it as
 * one; a real Document cannot be built without a DOM in this environment. */
const asDocument = (report: ErrorReport): Document => report as Document

it('a parser error with no text is an empty message, not a missing one', () => {
  // The parser can report an error element with nothing in it (a stand-in
  // parser, or a report the browser has not filled in). The check then has no
  // location and no wording to show, and it must say so with an empty string
  // rather than the literal "null".
  const doc: ErrorReport = {
    getElementsByTagName: () => [{ namespaceURI: 'http://www.w3.org/1999/xhtml', textContent: null }],
  }
  expect(checkXml('<a>', { parseFromString: () => asDocument(doc) }))
    .toEqual({ line: 0, column: 0, message: '', count: 1 })
})
