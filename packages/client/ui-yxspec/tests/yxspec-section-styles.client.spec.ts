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

  it('caps a report dialog at the frame and scrolls its body, however long the host report is', () => {
    // The Modal sizes its card against its own padding box, so a consumer caps
    // growth with `max-height: 100%` rather than a viewport calc of its own.
    expect(declarationsOf('.missingDialog')).toMatchObject({ width: 'min(560px, 100%)', 'max-height': 'min(640px, 100%)' })
    expect(declarationsOf('.detailDialog')).toMatchObject({ width: 'min(480px, 100%)', 'max-height': 'min(480px, 100%)' })
    // The region is the Modal's body, not its content column: the dialogs pass this as
    // `bodyClassName` so the title and the document path stay above what scrolls.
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

  it('gives the card an entry control is open on the row’s whole width, so a document path fits', () => {
    // A path is what tells two documents apart, and a cell in a row of cards cuts it off at the
    // first directory — so the card that is being edited takes the row, without the row's own
    // fixed cell width, and drops the connector that now points at nothing.
    expect(declarationsOf('.flowStepOpen')['flex']).toBe('1 1 100%')
    expect(declarationsOf('.flowStepOpen > .card')).toMatchObject({ flex: '1 1 auto', width: 'auto' })
    expect(declarationsOf('.flowStepOpen > .flowArrow')['visibility']).toBe('hidden')
  })

  it('gives the row an edit form is open on its own line for the documents it chooses among', () => {
    // The name and its save control wrap onto the row's line, and the candidates take the next
    // one whole, whatever that row's name and progress measure.
    expect(declarationsOf('.inputsEditing')).toMatchObject({ 'flex-wrap': 'wrap', 'align-items': 'flex-start' })
    expect(declarationsOf('.inputsEditRow')['flex']).toBe('1 1 100%')
    expect(declarationsOf('.inputsEditing .documents')['flex']).toBe('1 1 100%')
  })

  it('keeps the specification row above the stages it describes, inside a dialog body', () => {
    // The dialog panel scrolls in a height-capped body, so the identity row has to stick to its
    // top — on the page the same row is an ordinary line in the section's own flow.
    expect(declarationsOf('.missingScroll [data-yxspec-identity]')).toMatchObject({
      position: 'sticky', top: '0', background: 'var(--dsw-alias-bg-layer-2)',
    })
  })

  it('tells the chosen document apart by color alone, so the list does not shift as the choice moves', () => {
    expect(declarationsOf('.documentChoice')['border']).toBe('0.5px solid transparent')
    // The selection recolors the stroke and the fill; it adds no box of its own.
    expect(Object.keys(declarationsOf(".documentChoice[aria-pressed='true']")).sort()).toEqual(['background', 'border-color'])
  })

  it('bounds the documents and lets the rest be scrolled to, so a long enumeration cannot fill the frame', () => {
    const list = declarationsOf('.documentsList')
    expect(list['overflow-y']).toBe('auto')
    // The bound answers to the frame as well as to the number of rows: the form, the card, and
    // the dialog that host this list are not all as tall as the window.
    expect(list['max-height']).toBe('min(180px, 35vh)')
  })

  it('marks every candidate as one of a set to choose from, and fills the mark it chooses', () => {
    // One mark per row, drawn by the row itself, so a list of paths reads as a choice.
    expect(declarationsOf('.documentChoice::before')).toMatchObject({
      'width': '12px', 'height': '12px', 'border-radius': '50%', 'box-sizing': 'border-box',
    })
    // Filling it is a border change inside that box: the ring and its dot keep the same size,
    // and the chosen row keeps the mark's position in the row's own line.
    const chosen = declarationsOf(".documentChoice[aria-pressed='true']::before")
    expect(Object.keys(chosen)).toEqual(['border'])
    expect(chosen['border']).toContain('var(--dsw-alias-button-primary-fill)')
  })
})
