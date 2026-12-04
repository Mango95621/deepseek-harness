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
})
