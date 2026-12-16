/**
 * markdownImageUrl: the rendered-Markdown image resolver that maps authored
 * destinations onto the platform's authenticated `api/file` route. Locks the
 * official parsing contract one-for-one — relative destinations join beside
 * the document, schemes and UNC never reach the route, query/fragment suffixes
 * are not filename components, and a single decode round-trips percent escapes.
 */
import { expect, it } from 'vitest'

import { markdownImageUrl, createPathImages } from '../src/client/testkit.ts'

const BASE = 'http://127.0.0.1:3080/'
const DOC = '/Users/dev/repo/README.md'

it('relative destinations resolve beside the document', () => {
  expect(markdownImageUrl(BASE, DOC, 'manual/assets/banner-zh.png')).toBe('http://127.0.0.1:3080/api/file?path=%2FUsers%2Fdev%2Frepo%2Fmanual%2Fassets%2Fbanner-zh.png')
  expect(markdownImageUrl(BASE, '/Users/dev/repo/manual/guide/setup.md', 'assets/x.png')).toBe('http://127.0.0.1:3080/api/file?path=%2FUsers%2Fdev%2Frepo%2Fmanual%2Fguide%2Fassets%2Fx.png')
})

it('absolute destinations pass through unchanged', () => {
  expect(markdownImageUrl(BASE, DOC, '/var/www/logo.png')).toBe('http://127.0.0.1:3080/api/file?path=%2Fvar%2Fwww%2Flogo.png')
  expect(markdownImageUrl(BASE, undefined, '/var/www/logo.png'), 'an absolute destination needs no document path').toBe('http://127.0.0.1:3080/api/file?path=%2Fvar%2Fwww%2Flogo.png')
})

it('query and fragment suffixes are not filename components', () => {
  expect(markdownImageUrl(BASE, DOC, 'img.png?raw=1#preview')).toBe('http://127.0.0.1:3080/api/file?path=%2FUsers%2Fdev%2Frepo%2Fimg.png')
})

it('percent escapes decode once before addressing', () => {
  expect(markdownImageUrl(BASE, DOC, 'my%20img.png')).toBe('http://127.0.0.1:3080/api/file?path=%2FUsers%2Fdev%2Frepo%2Fmy%20img.png')
})

it('schemes never resolve to the file route', () => {
  for (const destination of [
    'https://example.com/x.png',
    'http://example.com/x.png',
    'data:image/png;base64,AAAA',
    'file:///etc/passwd',
    'mailto:x@example.com',
  ]) {
    expect(markdownImageUrl(BASE, DOC, destination), destination).toBe(undefined)
  }
})

it('relative destinations need a document path', () => {
  expect(markdownImageUrl(BASE, undefined, 'img.png')).toBe(undefined)
})

it('malformed and empty destinations are rejected', () => {
  expect(markdownImageUrl(BASE, DOC, '')).toBe(undefined)
  expect(markdownImageUrl(BASE, DOC, '%zz.png'), 'broken percent escape').toBe(undefined)
  const control = `bad${String.fromCharCode(1)}.png`
  expect(markdownImageUrl(BASE, DOC, control), 'control bytes never reach the route').toBe(undefined)
})

it('UNC paths are rejected even though they read as absolute', () => {
  expect(markdownImageUrl(BASE, DOC, '\\\\server\\share\\x.png')).toBe(undefined)
})

it('Windows drive paths stay intact through the route', () => {
  expect(markdownImageUrl(BASE, 'C:\\repo\\README.md', 'img\\a b.png')).toBe('http://127.0.0.1:3080/api/file?path=C%3A%5Crepo%5Cimg%5Ca%20b.png')
})

it('non-http transports and the desktop scheme gate the route', () => {
  expect(markdownImageUrl('file:///tmp/page.html', DOC, 'img.png')).toBe(undefined)
  expect(markdownImageUrl('dsh-app://app/', DOC, 'img.png')).toBe('dsh-app://app/api/file?path=%2FUsers%2Fdev%2Frepo%2Fimg.png')
})

it('createPathImages returns a stable resolver bound to one document', () => {
  const images = createPathImages(BASE, DOC)
  expect(images.resolve('img.png')).toBe('http://127.0.0.1:3080/api/file?path=%2FUsers%2Fdev%2Frepo%2Fimg.png')
  expect(images.resolve, 'resolver identity is stable for memoization').toBe(images.resolve)
})
