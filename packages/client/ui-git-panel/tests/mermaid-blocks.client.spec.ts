/**
 * splitMermaidSegments: the rendered-Markdown segment splitter that decides
 * which parts of a document go to the official MarkdownText and which go to
 * the lazy mermaid chunk. Locks the CommonMark-subset fence contract —
 * top-level mermaid fences only, non-mermaid fences pass through verbatim,
 * an unclosed fence runs to end of input, and a document without mermaid is
 * a single verbatim segment (the zero-behavior-change path).
 */
import { expect, it } from 'vitest'

import { splitMermaidSegments, markdownKbdToCode } from '../src/client/testkit.ts'

it('a document without mermaid is one verbatim markdown segment', () => {
  const source = '# Title\n\n```js\nconst x = 1\n```\n\ntail\n'
  expect(splitMermaidSegments(source)).toEqual([{ kind: 'markdown', text: source }])
})

it('a mermaid fence splits markdown around it in document order', () => {
  const segments = splitMermaidSegments('Intro\n\n```mermaid\ngraph TD; A-->B\n```\n\nOutro\n')
  expect(segments).toEqual([
    { kind: 'markdown', text: 'Intro\n' },
    { kind: 'mermaid', source: 'graph TD; A-->B' },
    { kind: 'markdown', text: '\nOutro\n' },
  ])
})

it('tilde fences and case-insensitive info strings open mermaid segments', () => {
  const segments = splitMermaidSegments('~~~Mermaid\nsequenceDiagram\n~~~\n')
  expect(segments).toEqual([{ kind: 'mermaid', source: 'sequenceDiagram' }])
})

it('a longer opening fence closes only at a fence of at least its length', () => {
  const segments = splitMermaidSegments('````mermaid\ngraph TD; A["```"] --> B\n````\n')
  expect(segments.length).toBe(1)
  const [segment] = segments
  if (segment === undefined || segment.kind !== 'mermaid') throw new Error('expected one mermaid segment')
  expect(segment.kind).toBe('mermaid')
  expect(segment.source.includes('"```"'), 'an inner shorter fence stays inside the diagram source').toBeTruthy()
})

it('non-mermaid fences pass through even when they mention mermaid', () => {
  const source = '```markdown\nexample:\n\n```mermaid\ngraph TD\n```\n```\n\ntail\n'
  expect(splitMermaidSegments(source)).toEqual([{ kind: 'markdown', text: source }])
})

it('an unclosed mermaid fence runs to end of input', () => {
  const segments = splitMermaidSegments('before\n\n```mermaid\ngraph TD; A-->B\n')
  expect(segments.length).toBe(2)
  expect(segments[1]).toEqual({ kind: 'mermaid', source: 'graph TD; A-->B\n' })
})

it('a fence indented past three spaces stays inside the markdown segment', () => {
  const source = '- item:\n\n    ```mermaid\n    graph TD\n    ```\n'
  expect(splitMermaidSegments(source)).toEqual([{ kind: 'markdown', text: source }])
})

it('a document that is only a mermaid fence has no markdown segments', () => {
  const segments = splitMermaidSegments('```mermaid\ngraph LR; X-->Y\n```\n')
  expect(segments).toEqual([{ kind: 'mermaid', source: 'graph LR; X-->Y' }])
})

it('multiple mermaid fences alternate with their markdown', () => {
  const segments = splitMermaidSegments('```mermaid\nA\n```\nmiddle\n```mermaid\nB\n```\n')
  expect(segments.length).toBe(3)
  expect(segments[0]!.kind).toBe('mermaid')
  expect(segments[1]).toEqual({ kind: 'markdown', text: 'middle' })
  expect(segments[2]!.kind).toBe('mermaid')
})

it('kbd hints in prose become inline code', () => {
  expect(markdownKbdToCode('press <kbd>Ctrl</kbd>/<kbd>⌘</kbd>+<kbd>F</kbd> to find')).toBe('press `Ctrl`/`⌘`+`F` to find')
})

it('kbd replacement is case-insensitive', () => {
  expect(markdownKbdToCode('<KBD>Esc</KBD> closes')).toBe('`Esc` closes')
})

it('kbd inside fenced code and inline code stays literal', () => {
  const fenced = '```md\nexample: <kbd>Ctrl</kbd>\n```\nprose <kbd>Ctrl</kbd>\n'
  expect(markdownKbdToCode(fenced)).toBe('```md\nexample: <kbd>Ctrl</kbd>\n```\nprose `Ctrl`\n')
  expect(markdownKbdToCode('write `<kbd>x</kbd>` literally')).toBe('write `<kbd>x</kbd>` literally')
})

it('kbd content containing backticks stays well-formed', () => {
  // Unpaired backticks get a CommonMark double-backtick span around the body…
  expect(markdownKbdToCode('run <kbd>x`y</kbd> now')).toBe('run ``x`y`` now')
  // …while content that is itself a complete inline-code span keeps the
  // literal markup (inline-code masking wins — never a partial rewrite).
  expect(markdownKbdToCode('edge <kbd>`tick`</kbd>')).toBe('edge <kbd>`tick`</kbd>')
})

it('CRLF documents split mermaid fences', () => {
  const crlf = 'Intro\r\n\r\n```mermaid\r\ngraph TD; A-->B\r\n```\r\n'
  const segments = splitMermaidSegments(crlf)
  expect(segments.length).toBe(2)
  expect(segments[0]!.kind).toBe('markdown')
  expect(segments[1]).toEqual({ kind: 'mermaid', source: 'graph TD; A-->B\r' })
})

it('CRLF fences still protect literal kbd examples', () => {
  const fenced = '```md\r\npress <kbd>Ctrl</kbd>\r\n```\r\nprose <kbd>Ctrl</kbd>\r\n'
  expect(markdownKbdToCode(fenced)).toBe('```md\r\npress <kbd>Ctrl</kbd>\r\n```\r\nprose `Ctrl`\r\n')
})
