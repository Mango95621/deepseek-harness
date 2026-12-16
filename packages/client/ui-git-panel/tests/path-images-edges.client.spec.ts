/**
 * The one input the image route cannot serve: a previewed document the host
 * reported relatively. The route is addressed with an absolute workspace path
 * (the host re-validates it), so a relative destination joined to a relative
 * document is not an addressable file — and resolving it against the page
 * instead would point at the wrong file rather than at nothing.
 */
import { expect, it } from 'vitest'

import { createPathImages, markdownImageUrl } from '../src/client/testkit.ts'

const BASE = 'https://host.example/dsh/'

it('a relatively reported document yields no route rather than a page-relative one', () => {
  expect(markdownImageUrl(BASE, 'guide/readme.md', 'fig.png')).toBeUndefined()
  // Leading `./` and `../` are the same case: the join stays relative.
  expect(markdownImageUrl(BASE, 'guide/readme.md', './fig.png')).toBeUndefined()
  expect(markdownImageUrl(BASE, 'guide/readme.md', '../fig.png')).toBeUndefined()
  // An empty document path is the same statement.
  expect(markdownImageUrl(BASE, '', 'fig.png')).toBeUndefined()
})

it('an absolute document makes the same destination addressable', () => {
  // The control for the cases above: the only difference is the document path
  // the host reported.
  expect(markdownImageUrl(BASE, '/repo/guide/readme.md', 'fig.png'))
    .toBe(`${BASE}api/file?path=${encodeURIComponent('/repo/guide/fig.png')}`)
})

it('the resolver object answers per destination and keeps its document', () => {
  const images = createPathImages(BASE, '/repo/guide/readme.md')
  expect(images.resolve('fig.png')).toBe(`${BASE}api/file?path=${encodeURIComponent('/repo/guide/fig.png')}`)
  expect(images.resolve('https://cdn.example/fig.png')).toBeUndefined()
  expect(images.resolve('/repo/other.png')).toBe(`${BASE}api/file?path=${encodeURIComponent('/repo/other.png')}`)
})
