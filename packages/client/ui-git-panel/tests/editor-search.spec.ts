/** Regression cases for the CodeMirror search engine shipped in the editor. */
import { expect, it } from 'vitest'

import { EditorState } from '@codemirror/state'
import { SearchQuery } from '@codemirror/search'

/** A query config the CodeMirror search engine accepts. */
type SearchConfig = ConstructorParameters<typeof SearchQuery>[0]

/** Every match the query reports in the range, in cursor order. */
function matches(doc: string, config: SearchConfig, from = 0, to: number = doc.length): { from: number; to: number }[] {
  const state = EditorState.create({ doc })
  const cursor = new SearchQuery(config).getCursor(state, from, to)
  const found: { from: number; to: number }[] = []
  for (let step = cursor.next(); !step.done; step = cursor.next()) found.push({ from: step.value.from, to: step.value.to })
  return found
}

it('whole-word search does not treat the range end as a word boundary', () => {
  expect(matches('foobar', { search: 'foo', wholeWord: true }, 0, 3)).toEqual([])
  expect(matches('foo bar', { search: 'foo', wholeWord: true }, 0, 3)).toEqual([{ from: 0, to: 3 }])
})

it('filtered multiline regexp search continues after rejecting a partial word', () => {
  const doc = 'xfoo\nbar\nfoo\nbar'
  const from = doc.lastIndexOf('foo\nbar')
  expect(matches(doc, { search: 'foo\\nbar', wholeWord: true, regexp: true })).toEqual([{ from, to: doc.length }])
})
