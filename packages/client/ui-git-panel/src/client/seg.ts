/** Shared segmented-control button row (the `.gp-seg__btn` active-class map).
 * Returns just the buttons; each caller keeps its own wrapper div so the outer
 * class, layout, and label source stay per-site. */
import { createElement as h } from 'react'
import type { JSX } from 'react'

/**
 * Buttons for one segmented control: the option matching `active` carries the
 * `.gp-seg__btn--active` class and `aria-pressed="true"`.
 * @param items - the selectable values, in display order.
 * @param active - the value currently selected.
 * @param onPick - called with the value of the button the user activates.
 * @param labelFn - visible text for one value.
 * @param disabled - when true, every button renders disabled.
 * @returns one `<button>` per value, in the order of `items`.
 */
export function segButtons<T extends string>(
  items: readonly T[],
  active: T,
  onPick: (value: T) => void,
  labelFn: (value: T) => string,
  disabled = false,
): JSX.Element[] {
  return items.map(value =>
    h('button', {
      key: value, type: 'button',
      className: `gp-seg__btn${active === value ? ' gp-seg__btn--active' : ''}`,
      // The active class is the visual state; the pressed state also has to be
      // programmatic or a screen reader cannot tell which option is selected.
      'aria-pressed': active === value,
      ...(disabled ? { disabled: true } : {}),
      onClick: () => onPick(value),
    }, labelFn(value)))
}
