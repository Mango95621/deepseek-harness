/**
 * The process section's stylesheet as CSS text. jsdom has no layout, so the
 * component suite cannot show that the stage row wraps, that a card keeps its
 * width in that row, or that a control's label is not clipped; this reads the
 * declarations.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const css = readFileSync(fileURLToPath(new URL('../src/client/YxspecSection.module.css', import.meta.url)), 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, ' ')

/** Declarations of the rule with exactly this selector list, with whitespace collapsed. */
function declarationsOf(selector: string): Record<string, string> {
  const pattern = selector.split(',').map(part => part.trim().replace(/[.[\]():*+^$\\'=]/g, '\\$&')).join('\\s*,\\s*')
  const rule = new RegExp(`(?:^|[{}])\\s*${pattern}\\s*\\{([^{}]*)\\}`).exec(css)
  if (rule === null) throw new Error(`YxspecSection.module.css has no \`${selector}\` rule`)
  const entries = (rule[1] ?? '').split(';').map(part => part.trim()).filter(Boolean).map((part): [string, string] => {
    const colon = part.indexOf(':')
    return [part.slice(0, colon).trim(), part.slice(colon + 1).replace(/\s+/g, ' ').trim()]
  })
  return Object.fromEntries(entries)
}

describe('YxspecSection.module.css flow', () => {
  it('wraps the row of steps, so a group that does not fit continues on the next row', () => {
    expect(declarationsOf('.flowRow')).toMatchObject({ display: 'flex', 'flex-wrap': 'wrap', 'list-style': 'none' })
    expect(declarationsOf('.flowGroup')).toMatchObject({ display: 'flex', 'flex-direction': 'column' })
  })

  it('keeps the card and its connector in one cell, so a row never opens with a stranded arrow', () => {
    expect(declarationsOf('.flowStep')).toMatchObject({ display: 'inline-flex', 'align-items': 'center' })
    expect(declarationsOf('.flowStep > .card')['flex']).toBe('none')
    expect(declarationsOf('.flowStep:last-child .flowArrow')['visibility']).toBe('hidden')
    // A stage card carries a process code and counts; a card carrying a document
    // or a destination is wide enough for its path and its controls.
    expect(declarationsOf('.flowStage')['width']).toBe('200px')
    expect(declarationsOf('.flowCard')['width']).toBe('280px')
  })
})

describe('YxspecSection.module.css controls', () => {
  it('gives a card control its own width and lets its label wrap instead of clipping', () => {
    expect(declarationsOf('.card button')).toMatchObject({ flex: 'none', 'white-space': 'normal' })
    expect(declarationsOf('.card .actions')['align-items']).toBe('flex-start')
  })

  it('caps a report dialog at the frame and scrolls its content, however long the host report is', () => {
    // The Modal sizes its card against its own padding box, so a consumer caps
    // growth with `max-height: 100%` rather than a viewport calc of its own.
    expect(declarationsOf('.missingDialog')).toMatchObject({ width: 'min(560px, 100%)', 'max-height': 'min(640px, 100%)' })
    expect(declarationsOf('.detailDialog')).toMatchObject({ width: 'min(480px, 100%)', 'max-height': 'min(480px, 100%)' })
    expect(declarationsOf('.missingScroll')).toMatchObject({ 'min-height': '0', 'overflow-y': 'auto' })
  })

  it('connects one group to the next with a line under the row and a chevron into the title', () => {
    expect(declarationsOf('.flowLink')).toMatchObject({
      display: 'inline-flex', 'flex-direction': 'column', 'align-self': 'flex-start',
    })
    // The line above the chevron is drawn by the pseudo-element, so the
    // connector needs no second element in the markup.
    expect(css).toContain('.flowLink::before')
  })

  it('marks the current stage with a chip beside its code and an accent on its border', () => {
    expect(declarationsOf('.current')).toMatchObject({
      order: '2', background: 'var(--dsw-alias-state-business-primary)',
    })
    expect(declarationsOf('.card[data-current]')['border-color']).toBe('var(--dsw-alias-state-business-primary)')
    // The chip sits on the code's line, before the verdict that ends it and the
    // title that takes the next one.
    const order = (selector: string): number => Number(declarationsOf(selector)['order'])
    expect(order('.aspice')).toBeLessThan(order('.current'))
    expect(order('.current')).toBeLessThan(order('.state'))
    expect(order('.state')).toBeLessThan(order('.title'))
  })

  it('puts a build server’s state at the end of its first line and its test control at the card’s bottom-right', () => {
    expect(declarationsOf('.serverCard .head')).toMatchObject({ 'flex-wrap': 'nowrap', 'align-items': 'center' })
    expect(declarationsOf('.serverCard .title')).toMatchObject({ order: '1', flex: '1 1 auto' })
    expect(declarationsOf('.serverCard .head > span:last-child')).toMatchObject({
      order: '2', 'margin-inline-start': 'auto',
    })
    // The row stretches its cards, so the control reaches the bottom only with an auto top margin.
    expect(declarationsOf('.serverCard .actions')).toMatchObject({
      'justify-content': 'flex-end', 'margin-top': 'auto',
    })
  })
})
