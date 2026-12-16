/**
 * Fence and kbd shapes the splitter has to stay literal about: a backtick fence
 * whose info string itself carries a backtick is not a fence at all (CommonMark
 * forbids it, and reading it as one would swallow the rest of the document as
 * mermaid source), and a `<kbd>` body that already starts or ends with a
 * backtick needs the padded delimiter run — otherwise the produced span closes
 * on the body's own backtick and the rest of the line renders as code.
 */
import { expect, it } from 'vitest'

import { markdownKbdToCode, splitMermaidSegments } from '../src/client/testkit.ts'

it('a backtick fence whose info string holds a backtick is prose, not a fence', () => {
  const text = 'before\n```js`x\nstill prose\n'
  // No mermaid fence was opened, so the document is returned verbatim as one
  // markdown segment — the info string never opened a block.
  expect(splitMermaidSegments(text)).toEqual([{ kind: 'markdown', text }])
  // The same line does not protect anything below it from being read as prose.
  expect(splitMermaidSegments('```js`x\n```mermaid\ngraph TD\n```'))
    .toEqual([{ kind: 'markdown', text: '```js`x' }, { kind: 'mermaid', source: 'graph TD' }])
})

it('a tilde fence may carry a backtick in its info string and still open', () => {
  const segments = splitMermaidSegments('~~~js`x\nbody\n~~~')
  expect(segments).toEqual([{ kind: 'markdown', text: '~~~js`x\nbody\n~~~' }])
})

it('a kbd body starting or ending with a backtick gets a padded span', () => {
  // One backtick in the line: the inline-code mask finds no pair, so the kbd
  // rewrite runs and must pad, or the emitted span would close on the body's
  // own backtick and the rest of the line would render as code.
  expect(markdownKbdToCode('end <kbd>x`</kbd> here')).toBe('end `` x` `` here')
  expect(markdownKbdToCode('start <kbd>`x</kbd> here')).toBe('start `` `x `` here')
  // A complete inline-code span inside the kbd markup is masked before the
  // rewrite, so the literal markup stays as authored.
  expect(markdownKbdToCode('both <kbd>`x`</kbd> here')).toBe('both <kbd>`x`</kbd> here')
})
