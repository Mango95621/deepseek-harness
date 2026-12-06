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
import { Button, IconChevronRightOutlineRegular, Input, PathLabel } from '@deepseek-ai/dsh-client-ui-primitives'
import type { YxspecItemView, YxspecMetadataRequestView } from '@deepseek-ai/dsh-yxspec-api/types'
import type { YxspecSectionProps } from './slots.ts'
import css from './YxspecSection.module.css'

/** Which entry control one row has open, if any. */
type Entry = 'path' | 'url'

/** The host operations the block drives; each write answers with the refreshed report. */
export interface ItemBindingOperations {
  /** Read every placed item with the document behind it. */
  readonly loadItems: YxspecSectionProps['loadItems']
  readonly adoptItem: YxspecSectionProps['adoptItem']
  readonly collectItem: YxspecSectionProps['collectItem']
  readonly unadoptItem: YxspecSectionProps['unadoptItem']
  readonly loadMetadataRequest: YxspecSectionProps['loadMetadataRequest']
  readonly conformMetadata: YxspecSectionProps['conformMetadata']
}

/** Props of the adoption surface. */
export interface ItemBindingsProps extends ItemBindingOperations {
  /**
   * The project every read and write belongs to. The section resolves it from the two
   * catalogues; `undefined` asks the deployment for the root its own configuration names,
   * which is what a project the operator has not created yet looks like.
   */
  readonly project: string | undefined
  /** The bound translator of the section's namespace. */
  readonly t: YxspecSectionProps['t']
  /**
   * The title of every stage the process declares, keyed by its ASPICE code.
   * An item names the process that asks for it, so the block can hand the
   * operator the stage's own words instead of a code alone.
   */
  readonly stageTitles: ReadonlyMap<string, string>
}

/**
 * Group items by the process that asks for them, in the host's order. The host
 * reports the items in process order, so grouping changes the structure of the
 * block without reordering what it says.
 * @param items - the items as the host reported them.
 * @returns the groups in first-appearance order, each with its items.
 */
function groupItems(items: readonly YxspecItemView[]): { readonly process: string; readonly items: readonly YxspecItemView[] }[] {
  const groups: { process: string; items: YxspecItemView[] }[] = []
  for (const item of items) {
    const found = groups.find(group => group.process === item.process)
    if (found === undefined) groups.push({ process: item.process, items: [item] })
    else found.items.push(item)
  }
  return groups
}

/**
 * The heading of one process's items: its code, and the stage's title when the
 * process declares one.
 * @param process - the ASPICE code the items name.
 * @param stageTitles - the titles of the declared stages, keyed by code.
 * @returns the heading text.
 */
function processHeading(process: string, stageTitles: ReadonlyMap<string, string>): string {
  const title = stageTitles.get(process)
  return title === undefined ? process : `${process} ${title}`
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
    <form className={css.entry} data-yxspec-entry="" onSubmit={submit}>
      <Input
        data-field-input=""
        aria-label={t(entry === 'url' ? 'item.urlLabel' : 'item.pathLabel')}
        value={value}
        disabled={busy}
        onChange={(event) => { setValue(event.target.value) }}
      />
      <Button type="submit" disabled={busy || value.trim().length === 0}>{t('item.confirm')}</Button>
      <Button size="sm" variant="ghost" type="button" onClick={onCancel}>{t('item.cancel')}</Button>
    </form>
  )
}

/**
 * The migration form: what an adopted document's metadata needs to meet the standard.
 *
 * The fields the information item determines are shown rather than asked for — a name, a process
 * and a category code are the item's, not the operator's — and only the fields the document does
 * not satisfy are inputs. A field the standard closes says so under its input, so the answer is
 * chosen from the set the check will accept.
 */
function MetadataForm({ request, busy, onCancel, onSubmit, t }: {
  readonly request: YxspecMetadataRequestView
  readonly busy: boolean
  readonly onCancel: () => void
  readonly onSubmit: (values: Record<string, string>) => void
  readonly t: YxspecSectionProps['t']
}): ReactNode {
  const [values, setValues] = useState<Record<string, string>>(
    () => Object.fromEntries(request.fields.map(field => [field.name, field.value ?? ''])),
  )
  const submit = (event: FormEvent): void => {
    event.preventDefault()
    onSubmit(values)
  }
  return (
    <form className={css.conform} data-yxspec-conform="" onSubmit={submit}>
      <p className={css.derived} data-yxspec-derived="">
        {t('item.conform.derived')}
        {request.derived.map(entry => `${entry.name}=${entry.value}`).join(' · ')}
      </p>
      {request.fields.map(field => (
        <label key={field.name} className={css.field}>
          <span className={css.fieldName}>{field.name}</span>
          <Input
            data-field-input=""
            aria-label={field.name}
            value={values[field.name] ?? ''}
            disabled={busy}
            onChange={(event) => {
              setValues(current => ({ ...current, [field.name]: event.target.value }))
            }}
          />
          <span className={css.fieldHint}>
            {field.choices === undefined ? field.detail : t('item.choices', { values: field.choices.join(' / ') })}
          </span>
        </label>
      ))}
      <div className={css.actions}>
        <Button type="submit" disabled={busy}>{t('item.confirm')}</Button>
        <Button size="sm" variant="ghost" type="button" onClick={onCancel}>{t('item.cancel')}</Button>
      </div>
    </form>
  )
}

/**
 * Render the information items and the controls that bind them.
 * @param props - the loaders, the write operations, and the translator.
 * @returns the items block, or nothing while there are no items to show.
 */
export function ItemBindings({
  project, loadItems, adoptItem, collectItem, unadoptItem, loadMetadataRequest, conformMetadata, t, stageTitles,
}: ItemBindingsProps): ReactNode {
  const [items, setItems] = useState<readonly YxspecItemView[]>([])
  const [open, setOpen] = useState<{ item: string; entry: Entry } | undefined>()
  const [migrating, setMigrating] = useState<YxspecMetadataRequestView | undefined>()
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | undefined>()

  useEffect(() => {
    let live = true
    void loadItems(project).then(
      (value) => { if (live) setItems(value) },
      // An absent artifact ledger is not this block's failure: the panel's own unavailable notice
      // already says the process state could not be read.
      () => { if (live) setItems([]) },
    )
    return () => { live = false }
  }, [loadItems, project])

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
      setMigrating(undefined)
    } catch (error) {
      // The form that failed stays open with what was typed, so the refusal is answered where it
      // was raised rather than after the operator has to find the row again.
      setFailure(messageOf(error))
    } finally {
      setBusy(false)
    }
  }, [])

  /**
   * Open the migration form for one adopted document.
   *
   * The request comes from the host, which is what knows the standard's fields, what the document
   * states today, and what the item itself determines; this surface renders what it answered.
   */
  const openMigration = (item: string): void => {
    setBusy(true)
    setFailure(undefined)
    void loadMetadataRequest(project, item).then(
      (request) => { setMigrating(request) },
      (error: unknown) => { setFailure(messageOf(error)) },
    ).finally(() => { setBusy(false) })
  }

  if (items.length === 0) return null

  /** How one item's document came to be bound, as the row states it. */
  const adoptionLabel = (adoption: YxspecItemView['adoption']): string | undefined => {
    if (adoption === undefined) return undefined
    if (adoption === 'declared') return t('item.adopted.declared')
    return t(adoption === 'url' ? 'item.adopted.url' : 'item.adopted.local')
  }

  return (
    <section className={css.flowGroup} data-yxspec-items="">
      <h3 className={css.flowTitle}>{t('section.items')}</h3>
      {groupItems(items).map(group => (
        <section key={group.process} className={css.flowGroup} data-yxspec-item-group={group.process}>
          <h4 className={css.flowTitle}>{processHeading(group.process, stageTitles)}</h4>
          <ul className={css.flowRow}>
            {group.items.map((entry) => {
              const adoption = adoptionLabel(entry.adoption)
              const tone = entry.landed ? 'ok' : 'missing'
              return (
                <li key={entry.item} className={css.flowStep} data-yxspec-step={entry.item}>
                  <div className={`${css.card} ${css.flowCard}`} data-tone={tone} data-yxspec-item={entry.item}>
                    <div className={css.head}>
                      <span className={css.aspice}>{entry.process}</span>
                      <span className={css.title} title={entry.item}>{entry.item}</span>
                      <span className={css.state}>{adoption ?? t(entry.landed ? 'item.landed' : 'item.absent')}</span>
                    </div>
                    <PathLabel className={css.path} path={entry.path} />
                    {entry.findings.length === 0 ? null : (
                      <div className={css.findings} data-yxspec-findings="">
                        {/* The heading states the rule's standing rather than being one of the findings. */}
                        <span className={css.findingsTitle}>{t('item.findings')}</span>
                        <ul className={css.findingsList}>
                          {entry.findings.map(finding => (
                            <li key={finding.rule}>{finding.rule}：{finding.detail}</li>
                          ))}
                        </ul>
                      </div>
                    )}
                    {/*
              * A declared adoption gets no control: that statement belongs to the project's own
              * file, and offering a withdrawal here would promise an edit this surface cannot make.
              */}
                    {entry.adoption === 'declared' ? null : (
                      <div className={css.actions} data-yxspec-actions="">
                        {entry.adoption === undefined ? (
                          <>
                            <Button size="sm" variant="ghost" disabled={busy} onClick={() => { setOpen({ item: entry.item, entry: 'path' }) }}>
                              {t('item.bind')}
                            </Button>
                            <Button size="sm" variant="ghost" disabled={busy} onClick={() => { setOpen({ item: entry.item, entry: 'url' }) }}>
                              {t('item.collect')}
                            </Button>
                          </>
                        ) : (
                          <>
                            {/*
                      * The offer the standard makes for a document that departs from it: the
                      * report says what is wrong, and this says what to do about it. Generated
                      * documents get no such control — the gate blocks them until they conform,
                      * because bringing them to standard is work the flow owes.
                      */}
                            {entry.findings.length === 0 ? null : (
                              <Button size="sm" variant="ghost" disabled={busy} onClick={() => { openMigration(entry.item) }}>
                                {t('item.conform')}
                              </Button>
                            )}
                            <Button
                              variant="ghost"
                              disabled={busy}
                              onClick={() => { void run(async () => await unadoptItem(project, entry.item)) }}
                            >
                              {t('item.unbind')}
                            </Button>
                          </>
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
                            ? collectItem(project, entry.item, value)
                            : adoptItem(project, entry.item, value)))
                        }}
                      />
                    )}
                    {migrating?.item !== entry.item ? null : (
                      <MetadataForm
                        request={migrating}
                        busy={busy}
                        t={t}
                        onCancel={() => { setMigrating(undefined) }}
                        onSubmit={(values) => {
                          void run(async () => await conformMetadata(project, entry.item, values))
                        }}
                      />
                    )}
                  </div>
                  <span className={css.flowArrow} aria-hidden="true">
                    <IconChevronRightOutlineRegular size={16} />
                  </span>
                </li>
              )
            })}
          </ul>
        </section>
      ))}
      {failure === undefined ? null : (
        <p className={css.failure} data-yxspec-failure="" role="alert">{t('item.failed', { message: failure })}</p>
      )}
    </section>
  )
}
