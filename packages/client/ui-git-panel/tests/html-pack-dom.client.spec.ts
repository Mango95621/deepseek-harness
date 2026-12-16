// @vitest-environment jsdom
/**
 * The interactive preview pack: which references a parsed document offers, and
 * what the pack does with them. The parse is the part no other spec can reach
 * (the pack returns early without a DOM), so this pins the collection rules —
 * classic `.js` scripts and `.css` stylesheets only, relative only, one read
 * per distinct reference — and the rewrite that inlines them as `data:` URLs.
 */
import { expect, it } from 'vitest'

import {
  assetDataUrl, packAssets, packHtmlDocument, inlineScriptBytes, HTML_PACK_MAX_BYTES, MAX_ASSETS,
} from '../src/client/testkit.ts'

/** A reader that answers from a table and records the paths it was asked for. */
function reader(files: Record<string, string>): { read: (path: string) => Promise<string | null>; asked: string[] } {
  const asked: string[] = []
  return {
    asked,
    read: async (path) => {
      asked.push(path)
      return files[path] ?? null
    },
  }
}

const PAGE = '<!doctype html><html><head><link rel="stylesheet" href="style.css"></head>'
  + '<body><script src="app.js"></script></body></html>'

it('relative classic scripts and stylesheets are read and inlined in document order', async () => {
  const { read, asked } = reader({ 'docs/style.css': 'body{}', 'docs/app.js': 'run()' })
  const packed = await packHtmlDocument(PAGE, 'docs/page.html', read)

  expect(asked).toEqual(['docs/style.css', 'docs/app.js'])
  expect(packed).not.toBeNull()
  expect(packed!.startsWith('<!doctype html>')).toBe(true)
  expect(packed).toContain(`href="${assetDataUrl('stylesheet', 'body{}')}"`)
  expect(packed).toContain(`src="${assetDataUrl('script', 'run()')}"`)
})

it('a base href hands resolution to the browser, so nothing is read', async () => {
  const { read, asked } = reader({ 'docs/style.css': 'body{}' })
  const html = '<html><head><base href="/app/"><link rel="stylesheet" href="style.css"></head></html>'
  expect(await packHtmlDocument(html, 'docs/page.html', read)).toBeNull()
  expect(asked).toEqual([])
})

it('only classic scripts are packed', async () => {
  const packed = async (type: string): Promise<string | null> =>
    packHtmlDocument(`<html><body><script type="${type}" src="app.js"></script></body></html>`, 'p.html',
      reader({ 'app.js': 'run()' }).read)

  for (const type of ['', 'text/javascript', 'application/javascript']) {
    expect(await packed(type), `type=${type || '(none)'} is a classic script`).toContain('data:text/javascript')
  }
  // A module (or any other type) is not a classic script: the browser decides
  // its own resolution, and inlining it would change what it can import.
  for (const type of ['module', 'text/x-custom']) {
    expect(await packed(type), `type=${type} is left alone`).toBeNull()
  }
})

it('only links that declare themselves stylesheets are packed', async () => {
  const withRel = async (rel: string): Promise<string | null> =>
    packHtmlDocument(`<html><head><link rel="${rel}" href="style.css"></head></html>`, 'p.html',
      reader({ 'style.css': 'body{}' }).read)

  expect(await withRel('stylesheet'), 'every stylesheet spelling').toContain('data:text/css')
  expect(await withRel('Stylesheet'), 'rel is matched case-insensitively').toContain('data:text/css')
  expect(await withRel('preload stylesheet'), 'a list of rel tokens').toContain('data:text/css')
  expect(await withRel('preload icon'), 'a non-stylesheet link is not read').toBeNull()
})

it('a reference whose extension does not match its role is left to the browser', async () => {
  const html = '<html><body><script src="style.css"></script>'
    + '<link rel="stylesheet" href="app.js"></head></body></html>'
  expect(await packHtmlDocument(html, 'p.html', reader({ 'style.css': 'x', 'app.js': 'y' }).read)).toBeNull()
})

it('absolute, scheme-qualified and host-resolved references are never packed', async () => {
  const targets = ['/assets/app.js', 'https://cdn.example/app.js', 'app.js?v=1', 'app.js#top']
  for (const reference of targets) {
    const { read, asked } = reader({ 'app.js': 'run()', 'assets/app.js': 'run()' })
    const packed = await packHtmlDocument(`<html><body><script src="${reference}"></script></body></html>`, 'p.html', read)
    if (reference.startsWith('app.js')) {
      // A query or fragment is not part of the filename: the read uses the path,
      // and the whole attribute is replaced by the data URL.
      expect(asked, reference).toEqual(['app.js'])
      expect(packed, reference).toContain('data:text/javascript')
    } else {
      expect(asked, reference).toEqual([])
      expect(packed, reference).toBeNull()
    }
  }
})

it('one reference used twice is read once and every element that uses it is rewritten', async () => {
  // The same authored reference on two elements is one dependency: the second
  // occurrence joins the first instead of adding a read.
  const same = '<html><body><script src="app.js"></script><script src="app.js"></script></body></html>'
  const first = reader({ 'app.js': 'run()' })
  const packed = await packHtmlDocument(same, 'p.html', first.read)
  expect(first.asked).toEqual(['app.js'])
  expect(packed!.split('data:text/javascript')).toHaveLength(3)

  // Two spellings of the same file are two dependencies (the rewrite matches on
  // the authored value), so each is read and each element is inlined.
  const spelled = '<html><body><script src="app.js"></script><script src="./app.js"></script></body></html>'
  const second = reader({ 'app.js': 'run()' })
  const both = await packHtmlDocument(spelled, 'p.html', second.read)
  expect(second.asked).toEqual(['app.js', 'app.js'])
  expect(both!.split('data:text/javascript')).toHaveLength(3)
})

it('a link with no rel at all is not a stylesheet', async () => {
  const html = '<html><head><link href="style.css"></head></html>'
  const { read, asked } = reader({ 'style.css': 'body{}' })
  expect(await packHtmlDocument(html, 'p.html', read)).toBeNull()
  expect(asked).toEqual([])
})

it('a script tag that is never closed ends the inline-script count', async () => {
  // The scan cannot measure a body it cannot find the end of, and guessing one
  // would report a size the page does not have.
  expect(inlineScriptBytes('<p>text</p><script>alert(1)')).toBe(0)
  expect(inlineScriptBytes('<script>alert(1)</script><script>alert(2)')).toBe('alert(1)'.length)
})

it('a document with more distinct references than the pack holds is abandoned', async () => {
  const scripts = Array.from({ length: MAX_ASSETS + 1 }, (_value, index) => `<script src="a${index}.js"></script>`).join('')
  const { read, asked } = reader({})
  expect(await packHtmlDocument(`<html><body>${scripts}</body></html>`, 'p.html', read)).toBeNull()
  expect(asked, 'the cap is checked before anything is read').toEqual([])
})

it('a reference that cannot be resolved is given up before anything is read', async () => {
  // `../up.js` climbs out of the document's directory: there is no
  // root-relative path for it, so the pack is abandoned without a read.
  const { read, asked } = reader({ 'up.js': 'run()' })
  expect(await packAssets([{ kind: 'script', reference: '../up.js' }], 'page.html', read, 0)).toBeNull()
  expect(asked).toEqual([])
  // The control: the same file addressed inside the root is read.
  expect(await packAssets([{ kind: 'script', reference: 'up.js' }], 'page.html', read, 0))
    .toEqual([{ kind: 'script', reference: 'up.js', text: 'run()' }])
})

it('a missing asset abandons the whole pack rather than inlining a partial page', async () => {
  const html = '<html><head><link rel="stylesheet" href="style.css"></head><body><script src="app.js"></script></body></html>'
  const { read } = reader({ 'style.css': 'body{}' })
  expect(await packHtmlDocument(html, 'p.html', read)).toBeNull()
})

it('a document with no reference at all, or over the size cap, is never parsed', async () => {
  const { read, asked } = reader({})
  expect(await packHtmlDocument('<html><body><p>text</p></body></html>', 'p.html', read)).toBeNull()
  expect(asked).toEqual([])

  const big = `<html><body><script src="app.js"></script>${'x'.repeat(HTML_PACK_MAX_BYTES)}</body></html>`
  expect(await packHtmlDocument(big, 'p.html', read)).toBeNull()
  expect(asked).toEqual([])
})
