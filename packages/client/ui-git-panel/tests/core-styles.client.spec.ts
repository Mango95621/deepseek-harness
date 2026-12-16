// @vitest-environment jsdom
/**
 * The one-time stylesheet injection.
 *
 * The sheet is a plugin-owned `<style data-plugin-css>` tag, and both data
 * attributes are load-bearing: the platform finds the tag by `data-plugin-css`
 * to reclaim it, and `data-plugin` has to equal the loader row id or the
 * reclaim misses. Injecting twice would put two copies of the cascade in the
 * document, so the guard is per module instance — and every case here loads
 * the module fresh, because that guard is module state.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const ID = 'dsh-git-panel/client.css'

/**
 * Loading the sheet for the first time compiles the module and the eleven CSS
 * modules it joins; on a loaded host that alone can outlast the default test
 * timeout, so these cases declare the budget the import needs.
 */
const IMPORT_MS = 30_000

/** Load the module with its `injected` flag still false. */
async function freshModule(): Promise<typeof import('../src/client/styles.ts')> {
  vi.resetModules()
  return import('../src/client/styles.ts')
}

const styleTags = (): HTMLStyleElement[] => [...document.querySelectorAll('style')]

beforeEach(() => { document.head.innerHTML = '' })
afterEach(() => { vi.unstubAllGlobals(); document.head.innerHTML = '' })

describe('ensureStyles', () => {
  it('injects the assembled sheet under the plugin-owned tag', async () => {
    const styles = await freshModule()
    styles.ensureStyles()
    const tags = styleTags()
    expect(tags).toHaveLength(1)
    expect(tags[0]?.dataset.pluginCss).toBe(ID)
    expect(tags[0]?.dataset.plugin, 'the loader reclaims the tag by its row id').toBe('@xbzbing/dsh-git-panel')
    expect(tags[0]?.textContent).toBe(styles.STYLESHEET)
  }, IMPORT_MS)

  it('injects only once, however many surfaces mount', async () => {
    const styles = await freshModule()
    styles.ensureStyles()
    styles.ensureStyles()
    styles.ensureStyles()
    expect(styleTags(), 'a second copy would double the cascade').toHaveLength(1)
  }, IMPORT_MS)

  it('adopts a tag the platform already injected instead of adding another', async () => {
    const existing = document.createElement('style')
    existing.dataset.pluginCss = ID
    document.head.appendChild(existing)
    const styles = await freshModule()
    styles.ensureStyles()
    expect(styleTags()).toEqual([existing])
    expect(existing.textContent, 'the existing tag is left as it is').toBe('')

    // The adopted tag also latches the guard: nothing is added afterwards.
    styles.ensureStyles()
    expect(styleTags()).toEqual([existing])
  }, IMPORT_MS)

  it('ignores an unrelated plugin\'s stylesheet tag', async () => {
    const other = document.createElement('style')
    other.dataset.pluginCss = 'other-plugin/client.css'
    document.head.appendChild(other)
    const styles = await freshModule()
    styles.ensureStyles()
    expect(styleTags()).toHaveLength(2)
    expect(styleTags()[1]?.dataset.pluginCss).toBe(ID)
  }, IMPORT_MS)

  it('is a no-op on a host with no document to inject into', async () => {
    const styles = await freshModule()
    vi.stubGlobal('document', undefined)
    expect(() => { styles.ensureStyles() }).not.toThrow()
    expect(styles.STYLESHEET.length, 'the sheet is still assembled for such a host').toBeGreaterThan(0)
  }, IMPORT_MS)
})
