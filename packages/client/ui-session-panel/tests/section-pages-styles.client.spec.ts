/**
 * The section pages' stylesheet as CSS text. jsdom has no layout, so the
 * component suite cannot show that a card holds its rows in one geometry or
 * that a section without rows hides its card; this reads the declarations.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const css = readFileSync(fileURLToPath(new URL('../src/client/SectionPages.module.css', import.meta.url)), 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, ' ')

/** Declarations of the rule with exactly this selector list, with whitespace collapsed. */
function declarationsOf(selector: string): Record<string, string> {
  const pattern = selector.split(',').map(part => part.trim().replace(/[.[\]():*+^$\\'=]/g, '\\$&')).join('\\s*,\\s*')
  const rule = new RegExp(`(?:^|[{}])\\s*${pattern}\\s*\\{([^{}]*)\\}`).exec(css)
  if (rule === null) throw new Error(`SectionPages.module.css has no \`${selector}\` rule`)
  const entries = (rule[1] ?? '').split(';').map(part => part.trim()).filter(Boolean).map((part): [string, string] => {
    const colon = part.indexOf(':')
    return [part.slice(0, colon).trim(), part.slice(colon + 1).replace(/\s+/g, ' ').replace(/\( /g, '(').replace(/ \)/g, ')').trim()]
  })
  return Object.fromEntries(entries)
}

describe('SectionPages.module.css page geometry', () => {
  it('centers one readable column and spaces the section cards', () => {
    expect(declarationsOf('.page')).toMatchObject({ 'width': '100%', 'max-width': '880px', 'margin': '0 auto' })
    expect(declarationsOf('.card')).toMatchObject({
      'border': '0.5px solid var(--dsw-alias-border-l2)',
      'border-radius': 'var(--dsw-radius-lg)',
      'background': 'var(--dsw-alias-bg-layer-1)',
    })
    expect(declarationsOf('.card + .card')['margin-top']).toBe('12px')
  })

  it('hides a card whose section body rendered nothing, and its title with it', () => {
    expect(css).toContain('.card:has(> .body > [data-slot]:empty)')
    expect(css).toContain('.card:has(> .body > [data-slot] > [data-slot]:only-child:empty)')
    expect(declarationsOf('.card:has(> .body > [data-slot]:empty), .card:has(> .body > [data-slot] > [data-slot]:only-child:empty)'))
      .toEqual({ display: 'none' })
  })

  it('centers the placeholder a page with nothing to show draws, as the sidebar lists read', () => {
    expect(declarationsOf('.empty')).toMatchObject({
      display: 'flex', 'flex-direction': 'column', 'align-items': 'center', color: 'var(--dsw-alias-label-tertiary)',
    })
    expect(declarationsOf('.emptyIcon')).toEqual({ 'margin-bottom': '4px', color: 'var(--dsw-alias-label-caption)' })
    expect(declarationsOf('.emptyIcon svg')).toEqual({ width: '24px', height: '24px' })
    // The line under the statement is quieter and wraps instead of spanning the column.
    expect(declarationsOf('.emptyDetail')).toMatchObject({
      'max-width': '360px', color: 'var(--dsw-alias-label-caption)', 'text-align': 'center',
    })
  })

  it('sizes the project configuration dialog and resets the page column inside it', () => {
    expect(declarationsOf('.configDialog')).toMatchObject({
      width: 'min(680px, 100%)', 'max-height': 'min(720px, 100%)',
    })
    expect(declarationsOf('.configBody')).toMatchObject({ 'min-height': '0', 'overflow-y': 'auto' })
    expect(declarationsOf('.configDialog .page')).toMatchObject({ 'max-width': 'none', padding: '0' })
    expect(declarationsOf('.configEmpty')).toMatchObject({ display: 'flex', 'flex-direction': 'column', 'align-items': 'center' })
  })

  it('lets the trailing actions take what the title leaves, and renders nothing without them', () => {
    expect(declarationsOf('.actions')).toMatchObject({ 'display': 'inline-flex', 'justify-content': 'flex-end' })
    expect(declarationsOf('.title')).toMatchObject({ 'overflow': 'hidden', 'text-overflow': 'ellipsis', 'white-space': 'nowrap' })
    expect(declarationsOf('.actions:has(> [data-slot]:empty)')).toEqual({ display: 'none' })
  })
})

describe('SectionPages.module.css row rules', () => {
  /** A rule for marked row markup: `.page :where(<row selector>)<tail>`. */
  const row = (inner: string, tail = ''): Record<string, string> => declarationsOf(`.page :where(${inner})${tail}`)

  it('lays a marked row out as one 28px line with the icon and the menu on fixed columns', () => {
    expect(row('[data-session-panel-row]')).toMatchObject({
      'display': 'flex', 'align-items': 'center', 'gap': '8px', 'min-height': '28px', 'padding': '0 6px',
    })
    expect(row("[data-session-panel-row] > [data-row-part='body']")).toMatchObject({ flex: '1 1 auto', height: '28px', gap: '8px' })
    expect(row("[data-session-panel-row] [data-row-part='icon']")).toMatchObject({ width: '16px', height: '16px', flex: 'none' })
    expect(row("[data-session-panel-row] > [data-row-part='menu']")).toMatchObject({ 'width': '16px', 'justify-content': 'center' })
    expect(row("[data-session-panel-row] [data-row-part='content']")).toMatchObject({
      'overflow': 'hidden', 'text-overflow': 'ellipsis', 'white-space': 'nowrap',
    })
  })

  it('grows a row with a detail line and keeps the icon level with the first line', () => {
    const tall = "[data-session-panel-row] > [data-row-part='body']:has([data-row-part='detail'])"
    expect(row(tall)).toEqual({ 'align-items': 'flex-start', 'height': 'auto', 'padding': '4px 0' })
    expect(row(`${tall} > [data-row-part='icon']`)).toEqual({ height: '20px' })
    expect(row("[data-session-panel-row] [data-row-part='lines']")).toMatchObject({ 'display': 'flex', 'flex-direction': 'column', 'min-width': '0' })
    expect(row("[data-session-panel-row] [data-row-part='detail']")).toMatchObject({
      'color': 'var(--dsw-alias-label-tertiary)', 'font-size': '12px', 'line-height': '17px', 'text-overflow': 'ellipsis', 'white-space': 'nowrap',
    })
    // The two-line rules follow the one-line ones they adjust, since every rule for a part has the same specificity.
    const order = (selector: string): number => {
      const at = css.indexOf(`.page :where(${selector}) {`)
      expect(at).toBeGreaterThan(-1)
      return at
    }
    expect(order(tall)).toBeGreaterThan(order("[data-session-panel-row] > button[data-row-part='body']"))
    expect(order(`${tall} > [data-row-part='icon']`)).toBeGreaterThan(order("[data-session-panel-row] [data-row-part='icon']"))
  })

  it('makes a button body the action of the whole row and rings the row when it has keyboard focus', () => {
    expect(row("[data-session-panel-row] > button[data-row-part='body']", '::after')).toMatchObject({ position: 'absolute', inset: '0' })
    expect(row("[data-session-panel-row] > [data-row-part='trailing'], [data-session-panel-row] > [data-row-part='menu']"))
      .toMatchObject({ 'position': 'relative', 'z-index': '1' })
    expect(row("[data-session-panel-row]:has(> button[data-row-part='body']:focus-visible)")['outline-offset']).toBe('-2px')
  })

  it('gives a plain button in the menu a 24px target and a tertiary glyph without a fill', () => {
    expect(row("[data-session-panel-row] > [data-row-part='menu']", ' button')).toMatchObject({
      width: '24px', height: '24px', margin: '-4px', background: 'transparent', color: 'var(--dsw-alias-label-tertiary)',
    })
  })

  it('highlights only a row with an action or a menu that renders something, and keeps an open menu and its row shown', () => {
    const interactive = "[data-session-panel-row]:has(> button[data-row-part='body'], > [data-row-part='menu']:not(:empty))"
    expect(row("[data-session-panel-row] > [data-row-part='menu']:empty")).toEqual({ display: 'none' })
    // Only an open control in the menu part keeps the row highlighted; an expanded body button does not.
    expect(row("[data-session-panel-row]:has(> [data-row-part='menu'] [aria-expanded='true'])") )
      .toEqual({ background: 'var(--dsw-alias-interactive-bg-hover)' })
    expect(css).not.toMatch(/:has\(\[aria-expanded='true'\]\)\)\s*\{\s*background/)
    expect(row("[data-session-panel-row] > [data-row-part='menu']:has([aria-expanded='true'])")['opacity']).toBe('1')
    // Hover rules stay inside the hover media query, where the menu hides until the row is hovered or focused.
    const hover = /@media \(hover: hover\) \{([\s\S]*?)\n\}/.exec(css)?.[1] ?? ''
    expect(hover).toContain(`.page :where(${interactive}:hover)`)
    expect(hover).toMatch(/\[data-row-part='menu'\]\) \{\s*opacity: 0;/)
    expect(css.replace(/@media \(hover: hover\) \{[\s\S]*?\n\}/g, '')).not.toContain(':hover')
  })

  it('sets a fold control in the quiet type of the section counts with a 14px chevron, darker on hover and keyboard focus', () => {
    const fold = "[data-session-panel-row='fold']"
    expect(row(fold)).toEqual({
      'color': 'var(--dsw-alias-label-tertiary)', 'font': 'var(--dsw-font-xxs-12)', 'font-variant-numeric': 'tabular-nums',
    })
    expect(row(`${fold} [data-row-part='icon']`, ' svg')).toEqual({ width: '14px', height: '14px' })
    expect(row(`${fold}:has(> button:focus-visible)`)).toEqual({ color: 'var(--dsw-alias-label-secondary)' })
    expect(row(`${fold}:hover`)).toEqual({ color: 'var(--dsw-alias-label-secondary)' })
    // The fold rules follow the row rules they adjust, since every rule for a part has the same specificity.
    const at = (selector: string, tail = ''): number => {
      const index = css.indexOf(`.page :where(${selector})${tail} {`)
      expect(index).toBeGreaterThan(-1)
      return index
    }
    expect(at(fold)).toBeGreaterThan(at('[data-session-panel-row]'))
    expect(at(`${fold} [data-row-part='icon']`, ' svg')).toBeGreaterThan(at("[data-session-panel-row] [data-row-part='icon']", ' svg'))
  })
})
