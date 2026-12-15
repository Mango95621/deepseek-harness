/**
 * The wizard's and the declaration form's sizing as CSS text. jsdom has no
 * layout, so the component suites cannot show that the walk's own height is the
 * Conversation body's rather than its content's, nor that a field is as wide as
 * the column it sits in — and a card left to grow puts Continue and Back below
 * the window with nothing to scroll, while a field sized by its content box
 * overruns the card's edge by its own padding. Both are the cases this reads.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/** One stylesheet of the package, its comments stripped so only declarations remain. */
function sheetOf(name: string): string {
  const path = fileURLToPath(new URL(`../src/client/${name}`, import.meta.url))
  return readFileSync(path, 'utf8').replace(/\/\*[\s\S]*?\*\//g, ' ')
}

/** Declarations of one rule, with whitespace collapsed. */
function declarationsIn(sheet: string, selector: string): Record<string, string> {
  const pattern = selector.split(',').map(part => part.trim().replace(/[.[\]():*+^$\\'=]/g, '\\$&')).join('\\s*,\\s*')
  const rule = new RegExp(`(?:^|[{}])\\s*${pattern}\\s*\\{([^{}]*)\\}`).exec(sheet)
  if (rule === null) throw new Error(`no \`${selector}\` rule`)
  const entries = (rule[1] ?? '').split(';').map(part => part.trim()).filter(Boolean).map((part): [string, string] => {
    const colon = part.indexOf(':')
    return [part.slice(0, colon).trim(), part.slice(colon + 1).replace(/\s+/g, ' ').trim()]
  })
  return Object.fromEntries(entries)
}

const wizard = sheetOf('OnboardingWizard.module.css')
const serverForm = sheetOf('ServerForm.module.css')

describe('OnboardingWizard.module.css sizing', () => {
  it('sizes the layer by the body it replaces, which is what the card’s cap is measured against', () => {
    expect(declarationsIn(wizard, '.layer')).toMatchObject({
      display: 'flex', 'flex-direction': 'column', 'align-items': 'center',
      // A border box, so the padding comes out of the layer's height instead of adding to it.
      flex: '1', 'min-height': '0', 'box-sizing': 'border-box',
    })
  })

  it('caps the card at the layer, so a step taller than the window shrinks it instead of growing it', () => {
    expect(declarationsIn(wizard, '.card')).toMatchObject({
      'max-height': '100%',
      // Without this the flex item's automatic minimum size holds the card at its content
      // height, which is the whole defect: the cap would never take effect.
      'min-height': '0',
      // Centred while the walk fits, top-aligned when it does not.
      'margin-block': 'auto',
      // The one case a short window still needs: rows taller than the layer scroll rather than
      // being painted past the card's edge.
      'overflow-y': 'auto',
    })
  })

  it('keeps every row but the step body at its height, so the actions stay put', () => {
    expect(declarationsIn(wizard, '.header, .trail, .actions')).toMatchObject({ flex: 'none' })
    expect(declarationsIn(wizard, '.body')).toMatchObject({
      // The card's shrink ends here, and this is what the step's content scrolls inside.
      'min-height': '148px', 'overflow-y': 'auto',
    })
  })

  it('scrolls the step body without drawing a bar in the card, on both engines', () => {
    // The declaration form is taller than any window it is filled in, so this region scrolls;
    // the bar is what the operator asked not to see inside the card, and each engine needs its
    // own rule for that: Chromium takes `scrollbar-width`, older WebKit the pseudo-element.
    expect(declarationsIn(wizard, '.body')['scrollbar-width']).toBe('none')
    expect(declarationsIn(wizard, '.body::-webkit-scrollbar')).toMatchObject({ display: 'none' })
    // The card's own region is the other direction: its bar stays, because the controls the
    // operator is looking for are inside it.
    expect(declarationsIn(wizard, '.card')['scrollbar-width']).toBeUndefined()
  })

  it('measures a width against the box that carries the padding, on every rule that sets one', () => {
    // The client sets no global `box-sizing`: a content box here is 21px wider than the column
    // (2 × 10px padding + the hairline border), which is what puts a field's edge past the card
    // and a list row's past the list.
    for (const selector of ['.card', '.text', '.row']) {
      expect(declarationsIn(wizard, selector)['box-sizing']).toBe('border-box')
    }
  })
})

describe('ServerForm.module.css sizing', () => {
  it('gives every field the width it draws, not the width plus its own padding', () => {
    // The same rule the wizard's own field follows; both surfaces render the form and both
    // would otherwise overrun the card they are drawn in.
    expect(declarationsIn(serverForm, '.text')).toMatchObject({ 'box-sizing': 'border-box', width: '100%' })
  })
})
