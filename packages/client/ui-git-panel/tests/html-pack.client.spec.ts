/**
 * html-pack: the HTML preview document builder. Locks the reference filter
 * (relative only, scheme/absolute/NUL refused), the document-relative path
 * resolution (query/fragment stripped, one decode, `.`/`..` resolved, root
 * escape refused), the all-or-nothing pack loop with its byte/count caps, the
 * pre-check that skips the parse when nothing could be referenced, the static
 * document's CSP and its doctype-first insertion, the escape-report the mask
 * waits for, and the data: URLs assets are inlined as.
 */
import { expect, it } from 'vitest'

import {
  isRelativeAssetReference, resolveAssetPath, packAssets, encodeText, assetDataUrl,
  createStaticHtmlDocument, looksScriptRendered, packHtmlDocument,
  withReadyPing, hasAssetReferences, HTML_READY_MESSAGE,
  inlineScriptBytes, isHeavyScriptDocument, HTML_HEAVY_SCRIPT_BYTES,
  MAX_ASSET_BYTES, MAX_TOTAL_BYTES, MAX_ASSETS,
} from '../src/client/testkit.ts'

const DOC = 'docs/local/mock.html'

it('relative asset references pass; schemes, absolutes and fragments do not', () => {
  for (const ref of ['style.css', './a.js', '../x/y.css', 'deep/dir/z.css?v=2#frag']) {
    expect(isRelativeAssetReference(ref), ref).toBe(true)
  }
  for (const ref of ['', '/abs.css', '\\abs.css', '#only-fragment', '?only-query', 'https://cdn/x.css', 'data:text/css,body{}', 'file:///etc/x.css']) {
    expect(isRelativeAssetReference(ref), ref).toBe(false)
  }
  expect(isRelativeAssetReference(`ava${String.fromCharCode(0)}l.css`), 'NUL byte').toBe(false)
})

it('references resolve beside the document with one decode round-trip', () => {
  expect(resolveAssetPath(DOC, 'style.css')).toBe('docs/local/style.css')
  expect(resolveAssetPath(DOC, './sub/a.js')).toBe('docs/local/sub/a.js')
  expect(resolveAssetPath(DOC, '../assets/x.css')).toBe('docs/assets/x.css')
  expect(resolveAssetPath(DOC, 'a/../../b.css')).toBe('docs/b.css')
  expect(resolveAssetPath('mock.html', 'style.css'), 'a root-level document resolves at the root').toBe('style.css')
})

it('query and fragment suffixes are not filename components', () => {
  expect(resolveAssetPath(DOC, 'style.css?v=2#frag')).toBe('docs/local/style.css')
})

it('percent escapes decode exactly once', () => {
  expect(resolveAssetPath(DOC, 'my%20style.css')).toBe('docs/local/my style.css')
})

it('unusable references are refused', () => {
  expect(resolveAssetPath(DOC, '../../../escape.css'), 'root escape').toBe(undefined)
  expect(resolveAssetPath(DOC, 'https://cdn/x.css'), 'scheme').toBe(undefined)
  expect(resolveAssetPath(DOC, '/abs.css'), 'absolute').toBe(undefined)
  expect(resolveAssetPath(DOC, 'a\\b.css'), 'backslash').toBe(undefined)
  expect(resolveAssetPath(DOC, '%zz.css'), 'broken percent escape').toBe(undefined)
  expect(resolveAssetPath(DOC, ''), 'empty').toBe(undefined)
})

const readOf = (files: Readonly<Record<string, string>>) => async (path: string): Promise<string | null> =>
  (Object.hasOwn(files, path) ? files[path]! : null)

it('packAssets reads each reference beside the document', async () => {
  const assets = await packAssets(
    [{ kind: 'stylesheet', reference: 'style.css' }, { kind: 'script', reference: './a.js' }],
    DOC,
    readOf({ 'docs/local/style.css': 'body{color:red}', 'docs/local/a.js': 'window.x=1' }),
    0,
  )
  expect(assets).toEqual([
    { kind: 'stylesheet', reference: 'style.css', text: 'body{color:red}' },
    { kind: 'script', reference: './a.js', text: 'window.x=1' },
  ])
})

it('packAssets is all-or-nothing: a missing read abandons the whole pack', async () => {
  const assets = await packAssets(
    [{ kind: 'stylesheet', reference: 'style.css' }, { kind: 'stylesheet', reference: 'missing.css' }],
    DOC,
    readOf({ 'docs/local/style.css': 'body{}' }),
    0,
  )
  expect(assets).toBe(null)
})

it('packAssets enforces the per-asset, total and count caps', async () => {
  const big = 'x'.repeat(MAX_ASSET_BYTES + 1)
  expect(await packAssets([{ kind: 'stylesheet', reference: 'big.css' }], DOC, readOf({ 'docs/local/big.css': big }), 0), 'per-asset cap').toBe(null)
  expect(await packAssets([{ kind: 'stylesheet', reference: 'a.css' }], DOC, readOf({ 'docs/local/a.css': 'x'.repeat(100) }), MAX_TOTAL_BYTES), 'total cap includes the page bytes already spent').toBe(null)
  const many = Array.from({ length: MAX_ASSETS + 1 }, (_, i) => ({ kind: 'stylesheet' as const, reference: `a${i}.css` }))
  expect(await packAssets(many, DOC, readOf({}), 0), 'count cap').toBe(null)
})

it('encodeText is base64 of the UTF-8 bytes', () => {
  expect(Buffer.from(encodeText('hello'), 'base64').toString('utf8')).toBe('hello')
  expect(Buffer.from(encodeText('颜色 emoji 🎨'), 'base64').toString('utf8')).toBe('颜色 emoji 🎨')
})

it('createStaticHtmlDocument puts the CSP at the first position the parser puts into the head', () => {
  const meta = '<meta http-equiv="Content-Security-Policy"'
  const doc = createStaticHtmlDocument('<!doctype html><html><head><title>t</title></head><body>x</body></html>')
  expect(doc.startsWith(`<!doctype html>${meta}`), 'the meta follows the doctype').toBeTruthy()
  expect(doc.includes("default-src 'none'"), 'network and scripts are denied').toBeTruthy()
  expect(doc.includes('<html><head><title>t</title></head><body>x</body></html>'), 'the rest of the document is untouched').toBeTruthy()
  expect(createStaticHtmlDocument('<html><body>x</body></html>').startsWith(meta), 'no doctype: the policy leads').toBeTruthy()
  expect(createStaticHtmlDocument('<p>x</p>').startsWith(meta), 'a bare fragment gets the policy first').toBeTruthy()
  // A doctype must stay the first token: anything ahead of it puts the parser in
  // quirks mode and changes the layout.
  expect(createStaticHtmlDocument('<!doctype html><p>x</p>').startsWith(`<!doctype html>${meta}`), 'doctype stays first').toBeTruthy()
  // Whitespace and comments may precede the doctype; the meta still goes after it.
  const prologue = createStaticHtmlDocument('\n<!-- banner -->\n<!doctype html><html><head></head><body>x</body></html>')
  expect(prologue.startsWith(`\n<!-- banner -->\n<!doctype html>${meta}`), 'comments before the doctype keep their order').toBeTruthy()

  // The insertion point is never a matched `<head>`: a `<head>` inside
  // RCDATA/RAWTEXT or after body content would take the meta out of the head,
  // where it has no effect. These documents all keep the policy first.
  expect(createStaticHtmlDocument('<!doctype html><img src="x.png"><head></head>').startsWith(`<!doctype html>${meta}`), 'body content before head').toBeTruthy()
  expect(createStaticHtmlDocument('<!doctype html><title>&lt;<head></title><img src=x>').startsWith(`<!doctype html>${meta}`), 'a head inside a title is not a head').toBeTruthy()
  expect(createStaticHtmlDocument('<!doctype html><style>/*<head>*/</style><img src=x>').startsWith(`<!doctype html>${meta}`), 'a head inside a style is not a head').toBeTruthy()
  expect(createStaticHtmlDocument('<!doctype html><script>var s = "<head>"</script><body>x</body>').startsWith(`<!doctype html>${meta}`), 'a head inside a script is not a head').toBeTruthy()
})

it('looksScriptRendered separates canvas pages from authored copy', () => {
  expect(looksScriptRendered('<body><div id="root"></div><script>render()</script></body>'), 'script-only shell').toBe(true)
  expect(looksScriptRendered('<body><p>Hello</p><script>render()</script></body>'), 'tiny authored text').toBe(true)
  expect(looksScriptRendered('<body><p>' + 'word '.repeat(80) + '</p><script>render()</script></body>'), 'a styled document with real copy keeps it without scripts').toBe(false)
  expect(looksScriptRendered('<html><p>' + 'word '.repeat(80) + '</p></html>'), 'no body element: whole document is inspected').toBe(false)
  // Inline style sheets are markup, not authored copy: a canvas page carrying
  // a long <style> block is still script-rendered.
  const styled = '<body><div id="root"></div><style>' + '.c{color:#123}'.repeat(80) + '</style><script>draw()</script></body>'
  expect(looksScriptRendered(styled), 'style bodies do not count as copy').toBe(true)
})

it('assetDataUrl carries the asset text as base64 under its MIME type', () => {
  const css = assetDataUrl('stylesheet', 'body{color:red}')
  expect(css.startsWith('data:text/css;base64,')).toBeTruthy()
  expect(Buffer.from(css.split(',')[1]!, 'base64').toString('utf8')).toBe('body{color:red}')
  const js = assetDataUrl('script', 'window.x=1')
  expect(js.startsWith('data:text/javascript;base64,')).toBeTruthy()
  expect(Buffer.from(js.split(',')[1]!, 'base64').toString('utf8')).toBe('window.x=1')
})

it('hasAssetReferences answers from one scan, without a DOM parse', () => {
  expect(hasAssetReferences('<div class="x">hi</div>')).toBe(false)
  expect(hasAssetReferences('<img alt="x">')).toBe(false)
  expect(hasAssetReferences('<link rel="stylesheet" href="a.css">')).toBe(true)
  expect(hasAssetReferences('<script src="a.js"></script>')).toBe(true)
  expect(hasAssetReferences('<img src="a.png">')).toBe(true)
  expect(hasAssetReferences('<a HREF="x.html">x</a>'), 'attribute names are case-insensitive').toBe(true)
  expect(hasAssetReferences('<img data-src="x.png">'), 'a data- attribute is not a reference').toBe(false)
  expect(hasAssetReferences('<script\n  src="a.js">'), 'any whitespace separates the attribute').toBe(true)
})

it('withReadyPing appends one paint report and leaves the page intact', () => {
  const page = '<!doctype html><html><body><h1>Hi</h1><script>1</script></body></html>'
  const out = withReadyPing(page)
  expect(out.startsWith(page), 'the page text is untouched').toBe(true)
  expect(out.slice(page.length).match(/<script>/g)?.length, 'exactly one appended script').toBe(1)
  expect(out.includes(HTML_READY_MESSAGE), 'posts the agreed message').toBe(true)
  expect(out.includes('parent.postMessage'), 'reaches the panel').toBe(true)
  expect(out.includes('addEventListener("load"'), 'reports after the page load').toBe(true)
  expect(out.split('requestAnimationFrame').length - 1, 'waits for the drawn frame').toBe(2)
  expect(withReadyPing('').endsWith('</script>'), 'an empty document still reports').toBe(true)
})

it('packHtmlDocument returns null in a non-DOM runtime (no packable parse)', async () => {
  expect(await packHtmlDocument('<link rel="stylesheet" href="a.css">', DOC, readOf({}))).toBe(null)
})

it('inlineScriptBytes counts the script bodies a page will run', () => {
  expect(inlineScriptBytes('<p>no scripts</p>')).toBe(0)
  expect(inlineScriptBytes('<script>abc</script>')).toBe(3)
  expect(inlineScriptBytes('<script type="module">abcd</script>'), 'a module body runs too').toBe(4)
  expect(inlineScriptBytes('<script type="application/json">{"a":1}</script>'), 'a data block is not code').toBe(0)
  expect(inlineScriptBytes('<script src="a.js"></script>'), 'an external script has no body').toBe(0)
  expect(inlineScriptBytes('<script>one</script><script>two</script>'), 'every inline body counts').toBe(6)
  // HTML has no escape for `</script>` inside a string literal: the parser
  // ends the body there, so the scan must too.
  expect(inlineScriptBytes('<script>var s = "</script>";</script><p>after</p>')).toBe(9)
})

it('a heavy inline-script page is detected before its frame is mounted', () => {
  const heavy = 'x'.repeat(HTML_HEAVY_SCRIPT_BYTES)
  expect(isHeavyScriptDocument(`<script>${heavy}</script>`)).toBe(true)
  expect(inlineScriptBytes(`<script>${heavy}</script>`)).toBe(HTML_HEAVY_SCRIPT_BYTES)
  expect(isHeavyScriptDocument('<script>small</script>')).toBe(false)
  // The threshold is on the body alone: a page with a big external script
  // carries no inline cost, and a page whose bytes are all markup is light.
  expect(isHeavyScriptDocument(`<script src="big.js"></script><p>${'y'.repeat(HTML_HEAVY_SCRIPT_BYTES)}</p>`)).toBe(false)
})
