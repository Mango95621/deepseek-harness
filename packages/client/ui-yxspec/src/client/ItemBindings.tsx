/**
 * The adoption surface: every information item the flow places, the document behind it, and the
 * controls that bind one.
 *
 * This is where an operator answers the standard's other half. A stage list says how far the flow
 * has run; this says which documents satisfy the standard's work products and which of them depart
 * from it. Binding is the operator's act and not the model's: they know which document the project
 * already holds, and the host validates what they name — so a refusal is reported here, beside the
 * row it belongs to, rather than as a notice the operator has to connect back to an item.
 *
 * A document the project adopted is reported against the standard, never blocked on it: the row
 * shows what its metadata departs from, and the flow continues. That is the difference between an
 * adopted document, which is a project's maintained one, and a generated one, which the gate holds
 * to the standard before anything reads it.
 */
import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react'
import { Button, Input, PathLabel } from '@deepseek-ai/dsh-client-ui-primitives'
import type { YxspecItemView } from '@deepseek-ai/dsh-yxspec-api/types'
import type { YxspecSectionProps } from './slots.ts'

/** Which entry control one row has open, if any. */
type Entry = 'path' | 'url'

/** What the three host operations have in common: each answers with the refreshed report. */
export interface ItemBindingOperations {
  /** Read every placed item with the document behind it. */
  readonly loadItems: YxspecSectionProps['loadItems']
  readonly adoptItem: YxspecSectionProps['adoptItem']
  readonly collectItem: YxspecSectionProps['collectItem']
  readonly unadoptItem: YxspecSectionProps['unadoptItem']
}

/** Props of the adoption surface. */
export interface ItemBindingsProps extends ItemBindingOperations {
  /** The bound translator of the section's namespace. */
  readonly t: YxspecSectionProps['t']
}

/** An error's message, for a value that may be anything. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * One row's entry control: a single field and the two ways out.
 *
 * A field rather than a picker because the document is named from two places at once — a path
 * inside the workspace the operator is working in, or a URL whose contents the host collects —
 * and the host, not this control, is what decides whether what was typed names a usable document.
 */
function EntryForm({ entry, busy, onCancel, onSubmit, t }: {
  readonly entry: Entry
  readonly busy: boolean
  readonly onCancel: () => void
  readonly onSubmit: (value: string) => void
  readonly t: YxspecSectionProps['t']
}): ReactNode {
  const [value, setValue] = useState('')
  const submit = (event: FormEvent): void => {
    event.preventDefault()
    if (value.trim().length > 0) onSubmit(value.trim())
  }
  return (
    <form className="yxspec-item-entry" onSubmit={submit}>
      <Input
        aria-label={t(entry === 'url' ? 'item.urlLabel' : 'item.pathLabel')}
        value={value}
        disabled={busy}
        onChange={(event) => { setValue(event.target.value) }}
      />
      <Button type="submit" disabled={busy || value.trim().length === 0}>{t('item.confirm')}</Button>
      <Button variant="ghost" type="button" onClick={onCancel}>{t('item.cancel')}</Button>
    </form>
  )
}

/**
 * Render the information items and the controls that bind them.
 * @param props - the loaders, the three write operations, and the translator.
 * @returns the items block, or nothing while there are no items to show.
 */
export function ItemBindings({ loadItems, adoptItem, collectItem, unadoptItem, t }: ItemBindingsProps): ReactNode {
  const [items, setItems] = useState<readonly YxspecItemView[]>([])
  const [open, setOpen] = useState<{ item: string; entry: Entry } | undefined>()
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | undefined>()

  useEffect(() => {
    let live = true
    void loadItems().then(
      (value) => { if (live) setItems(value) },
      // An absent artifact ledger is not this block's failure: the panel's own unavailable notice
      // already says the process state could not be read.
      () => { if (live) setItems([]) },
    )
    return () => { live = false }
  }, [loadItems])

  /*
   * Every write answers with the refreshed report, so the block renders what the host just read
   * rather than merging an optimistic guess into the rows on screen — and a refused write leaves
   * every row exactly as it was, with the host's own words beside it.
   */
  const run = useCallback(async (operation: () => Promise<YxspecItemView[]>): Promise<void> => {
    setBusy(true)
    setFailure(undefined)
    try {
      setItems(await operation())
      setOpen(undefined)
    } catch (error) {
      setFailure(messageOf(error))
    } finally {
      setBusy(false)
    }
  }, [])

  if (items.length === 0) return null

  /** How one item's document came to be bound, as the row states it. */
  const adoptionLabel = (adoption: YxspecItemView['adoption']): string | undefined => {
    if (adoption === undefined) return undefined
    if (adoption === 'declared') return t('item.adopted.declared')
    return t(adoption === 'url' ? 'item.adopted.url' : 'item.adopted.local')
  }

  return (
    <div className="yxspec-items">
      <span className="yxspec-items-title">{t('section.items')}</span>
      {items.map((entry) => {
        const adoption = adoptionLabel(entry.adoption)
        return (
          <div key={entry.item} className="yxspec-item" data-tone={entry.landed ? 'ok' : 'pending'}>
            <div className="yxspec-item-head">
              <span className="yxspec-item-title">{entry.item}</span>
              <span className="yxspec-item-process">{entry.process}</span>
              <span className="yxspec-item-state">
                {t(entry.landed ? 'item.landed' : 'item.absent')}
              </span>
            </div>
            <PathLabel className="yxspec-item-path" path={entry.path} />
            {adoption === undefined ? null : <span className="yxspec-item-adoption">{adoption}</span>}
            {entry.findings.length === 0 ? null : (
              <ul className="yxspec-item-findings">
                <li className="yxspec-item-findings-title">{t('item.findings')}</li>
                {entry.findings.map(finding => (
                  <li key={finding.rule}>{finding.rule}：{finding.detail}</li>
                ))}
              </ul>
            )}
            {/*
              * A declared adoption gets no control: that statement belongs to the project's own
              * file, and offering a withdrawal here would promise an edit this surface cannot make.
              */}
            {entry.adoption === 'declared' ? null : (
              <div className="yxspec-item-actions">
                {entry.adoption === undefined ? (
                  <>
                    <Button variant="ghost" disabled={busy} onClick={() => { setOpen({ item: entry.item, entry: 'path' }) }}>
                      {t('item.bind')}
                    </Button>
                    <Button variant="ghost" disabled={busy} onClick={() => { setOpen({ item: entry.item, entry: 'url' }) }}>
                      {t('item.collect')}
                    </Button>
                  </>
                ) : (
                  <Button
                    variant="ghost"
                    disabled={busy}
                    onClick={() => { void run(async () => await unadoptItem(entry.item)) }}
                  >
                    {t('item.unbind')}
                  </Button>
                )}
              </div>
            )}
            {open?.item !== entry.item ? null : (
              <EntryForm
                entry={open.entry}
                busy={busy}
                t={t}
                onCancel={() => { setOpen(undefined) }}
                onSubmit={(value) => {
                  const entryKind = open.entry
                  void run(async () => await (entryKind === 'url'
                    ? collectItem(entry.item, value)
                    : adoptItem(entry.item, value)))
                }}
              />
            )}
          </div>
        )
      })}
      {failure === undefined ? null : (
        <p className="yxspec-item-failure" role="alert">{t('item.failed', { message: failure })}</p>
      )}
    </div>
  )
}
