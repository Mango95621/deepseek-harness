/**
 * Inline `code` in a translated sentence: the Git Flow start form names the
 * repository and the base branch in one line, and the dictionaries mark the two
 * identifiers with backticks (Markdown inline code) so each gets its own chip.
 */
import { expect, it } from 'vitest'

import { splitInlineCode } from '../src/client/testkit.ts'

it('backticked identifiers become their own code runs', () => {
  expect(splitInlineCode('将基于 `dsh-git-panel` 的 `main` 分支进行 hotfix 开发。')).toEqual([
    { text: '将基于 ', code: false },
    { text: 'dsh-git-panel', code: true },
    { text: ' 的 ', code: false },
    { text: 'main', code: true },
    { text: ' 分支进行 hotfix 开发。', code: false },
  ])
})

it('a sentence without backticks is one text run', () => {
  expect(splitInlineCode('Created in the repository.')).toEqual([{ text: 'Created in the repository.', code: false }])
})

it('an unclosed backtick keeps the whole sentence readable', () => {
  // A translation that lost a closing tick must not swallow the rest of the
  // line as code (it would be painted as one giant identifier).
  expect(splitInlineCode('in `repo from `main`')).toEqual([{ text: 'in `repo from `main`', code: false }])
  expect(splitInlineCode('in `repo')).toEqual([{ text: 'in `repo', code: false }])
})
