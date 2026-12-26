/**
 * The declaration form for one build server, and the picker that chooses the tree it builds.
 *
 * Two surfaces ask an operator for a declaration: the onboarding wizard's server step, where a
 * project's first server is made, and the project configuration dialog's card, where one already declared is
 * edited. They ask the same question — every field the declaration record holds — so they render
 * the same form and differ only in what happens behind the submit: the wizard completes a step,
 * the card re-reads its list.
 *
 * The compile directory is chosen rather than typed, on the machine that holds it. Typing a
 * server-side path from a developer machine is the field people get wrong: the share a person
 * browses their tree through and the path that machine sees are different strings, and the
 * operator has no way to tell which one a declaration wants. Connecting first settles both
 * questions at once — the destination is proven to reach a shell, and everything below it is
 * something the operator recognises rather than remembers.
 *
 * The form's own state holds every field as typed, before the host resolves its defaults, and
 * {@link toDraft} is where a blank optional field becomes an omission rather than an empty
 * string: the host defaults a missing label, timeout, and output directory, while an empty string
 * would travel as a value — an `outputDirectory` of `''` is not the default but a directory named
 * nothing.
 */
import { useState, type ReactNode } from 'react'
import { Button, Checkbox } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type {
  YxspecRemoteBrowse,
  YxspecRemoteBrowseRequest,
  YxspecRemoteServerDraft,
  YxspecRemoteServerView,
} from '@deepseek-ai/dsh-yxspec-api/types'
import { messageOf } from './errors.ts'
import type { NS } from './locales.ts'
import css from './ServerForm.module.css'

/** Read one directory on a build server, which is what the picker browses with. */
export type BrowseServer = (request: YxspecRemoteBrowseRequest) => Promise<YxspecRemoteBrowse>

/** The form's own state: every field as typed, before the host resolves its defaults. */
export interface ServerDraft {
  readonly serverId: string
  /** The label the server is listed under; blank means the id stands in for it. */
  readonly title: string
  /** The login the operator connects as; half of the destination. */
  readonly username: string
  /** The machine to reach, as an address or a resolvable name; the other half. */
  readonly host: string
  readonly projectDirectory: string
  readonly captureRevision: boolean
  /**
   * One row per recipe. The output directory sits on the row rather than on the form because it
   * belongs to the compile being described: a whole build and a module build of one tree write
   * their products to different places.
   */
  readonly recipes: readonly {
    readonly id: string
    readonly command: string
    readonly outputDirectory: string
  }[]
  readonly timeoutMs: string
  readonly sshExecutable: string
}

/**
 * The OpenSSH destination the two fields add up to.
 *
 * Composed here rather than typed by the operator: it is one string with a syntax, and the only
 * thing they know is who they are and which machine they mean. The machine is what a destination
 * needs — a blank login means the machine's own name, which is how `~/.ssh/config` names a host —
 * and a blank machine yields no destination at all rather than a malformed one, so the form is
 * incomplete instead of wrong.
 * @param draft - the form's state.
 * @returns `user@host`, `host`, or `''` while the machine is missing.
 */
function destinationOf(draft: ServerDraft): string {
  const username = draft.username.trim()
  const host = draft.host.trim()
  if (host.length === 0) return ''
  return username.length === 0 ? host : `${username}@${host}`
}

/**
 * The two halves of a destination, as the form holds them.
 *
 * Split on the first `@`: everything after it belongs to the machine, and an OpenSSH destination
 * has no second `@` for the login to hide behind.
 * @param destination - the stored destination.
 * @returns the login and the machine, either empty when the destination does not name one.
 */
function halvesOf(destination: string): { readonly username: string; readonly host: string } {
  const at = destination.indexOf('@')
  if (at < 0) return { username: '', host: destination }
  return { username: destination.slice(0, at), host: destination.slice(at + 1) }
}

/**
 * A blank form with one recipe row.
 *
 * One empty recipe rather than none: the host refuses a declaration without a recipe, so a form
 * that opened with an empty list would present a submit the operator could not satisfy without
 * first discovering the add control.
 * @returns the initial draft.
 */
export function emptyServerDraft(): ServerDraft {
  return {
    serverId: '', title: '', username: '', host: '', projectDirectory: '',
    captureRevision: false, recipes: [{ id: '', command: '', outputDirectory: '' }],
    timeoutMs: '', sshExecutable: '',
  }
}

/**
 * The form state one stored declaration is edited from.
 *
 * A declaration the wizard wrote and one the tool declared are the same record, so both open the
 * same form — and every field is carried, because a submit replaces the record: a form that
 * dropped the label would rename a server the operator never touched.
 * @param server - the declaration as the host reports it.
 * @returns the form's state.
 */
export function draftOfDeclaration(server: YxspecRemoteServerView): ServerDraft {
  const { username, host } = halvesOf(server.destination)
  return {
    serverId: server.serverId,
    title: server.title === server.serverId ? '' : server.title,
    username,
    host,
    projectDirectory: server.projectDirectory,
    captureRevision: server.captureRevision === true,
    recipes: server.recipes.map(recipe => ({
      id: recipe.id,
      command: recipe.command,
      outputDirectory: recipe.outputDirectory ?? '',
    })),
    timeoutMs: String(server.timeoutMs),
    sshExecutable: server.sshExecutable ?? '',
  }
}

/**
 * Resolve the typed form into the declaration the host stores.
 * @param draft - the form's state.
 * @returns the declaration to submit.
 */
export function toDraft(draft: ServerDraft): YxspecRemoteServerDraft {
  const timeoutMs = Number.parseInt(draft.timeoutMs.trim(), 10)
  const sshExecutable = draft.sshExecutable.trim()
  const title = draft.title.trim()
  return {
    serverId: draft.serverId.trim(),
    ...title.length === 0 ? {} : { title },
    // The two halves the operator typed, joined here rather than by them: an OpenSSH destination
    // is one string, and asking a person to assemble it is asking them to get a syntax right for
    // a tool they are not running.
    destination: destinationOf(draft),
    projectDirectory: draft.projectDirectory.trim(),
    recipes: draft.recipes.map((recipe) => {
      const outputDirectory = recipe.outputDirectory.trim()
      return {
        id: recipe.id.trim(),
        command: recipe.command.trim(),
        ...outputDirectory.length === 0 ? {} : { outputDirectory },
      }
    }),
    ...draft.captureRevision ? { captureRevision: true } : {},
    ...Number.isFinite(timeoutMs) ? { timeoutMs } : {},
    ...sshExecutable.length === 0 ? {} : { sshExecutable },
  }
}

/**
 * Whether every field the host requires has been filled.
 *
 * The submit is disabled rather than refused, so this predicate and the host's own validation
 * agree on what "complete" means: a blank id, machine, project directory, or recipe row is
 * something the operator can see and fix here, while the rest — an absolute server path, a
 * positive timeout — is the host's to report, because the rule is the service's. A blank login is
 * not one of them: the host accepts a machine's own name as a destination, which is what the form
 * has to send back when that is what the declaration it opened held.
 * @param draft - the form's state.
 * @returns whether the form may be submitted.
 */
function draftComplete(draft: ServerDraft): boolean {
  return draft.serverId.trim().length > 0
    && draft.host.trim().length > 0
    && draft.projectDirectory.trim().length > 0
    && draft.recipes.length > 0
    && draft.recipes.every(recipe => recipe.id.trim().length > 0 && recipe.command.trim().length > 0)
}

/**
 * The declaration form: one labelled field per record field, and one row per recipe.
 * @param props - the state being edited, the busy seat, the change and submit handlers, the browser, and copy.
 * @returns the form.
 */
export function ServerForm({ draft, declaring, onChange, onCancel, onSubmit, browseServer, t }: {
  readonly draft: ServerDraft
  readonly declaring: boolean
  readonly onChange: (draft: ServerDraft) => void
  readonly onCancel: () => void
  readonly onSubmit: () => void
  readonly browseServer: BrowseServer
  readonly t: PropsLocale<typeof NS>['t']
}): ReactNode {
  const field = (
    label: string,
    value: string,
    update: (value: string) => void,
    placeholder?: string,
  ): ReactNode => (
    <label className={css.field}>
      <span className={css.label}>{label}</span>
      <input
        className={css.text}
        value={value}
        {...placeholder === undefined ? {} : { placeholder }}
        onChange={(event) => { update(event.target.value) }}
      />
    </label>
  )
  const recipe = (
    entry: { readonly id: string; readonly command: string; readonly outputDirectory: string },
    index: number,
  ): ReactNode => {
    const edit = (patch: Partial<typeof entry>): void => {
      onChange({ ...draft, recipes: draft.recipes.map((row, at) => at === index ? { ...row, ...patch } : row) })
    }
    return (
      <div key={index} className={css.recipe}>
        <input
          className={css.text}
          value={entry.id}
          placeholder={t('server.recipe.id')}
          onChange={(event) => { edit({ id: event.target.value }) }}
        />
        <input
          className={css.text}
          value={entry.command}
          placeholder={t('server.recipe.command')}
          onChange={(event) => { edit({ command: event.target.value }) }}
        />
        {/* The output directory is per recipe, so it sits on the row it belongs to: a whole build
         * and a module build of one tree do not write their products to the same place. */}
        <input
          className={css.text}
          value={entry.outputDirectory}
          placeholder={t('server.recipe.output')}
          onChange={(event) => { edit({ outputDirectory: event.target.value }) }}
        />
        <Button
          variant="ghost"
          disabled={draft.recipes.length === 1}
          onClick={() => { onChange({ ...draft, recipes: draft.recipes.filter((_, at) => at !== index) }) }}
        >
          {t('server.recipe.remove')}
        </Button>
      </div>
    )
  }
  const timeout = draft.timeoutMs.trim()
  // A blank timeout means "the host's default"; anything else has to be a number the host can
  // accept, because it refuses a non-positive or unparsable one and the operator would only
  // learn that from the refusal.
  const timeoutValid = timeout.length === 0 || Number.parseInt(timeout, 10) > 0
  return (
    <div className={css.form}>
      <p className={css.hint}>{t('server.formHint')}</p>
      {field(t('server.field.id'), draft.serverId, (value) => { onChange({ ...draft, serverId: value }) }, t('server.placeholder.id'))}
      {field(t('server.field.title'), draft.title, (value) => { onChange({ ...draft, title: value }) }, t('server.placeholder.title'))}
      {field(t('server.field.username'), draft.username, (value) => { onChange({ ...draft, username: value }) }, t('server.placeholder.username'))}
      {field(t('server.field.host'), draft.host, (value) => { onChange({ ...draft, host: value }) }, t('server.placeholder.host'))}
      {/* Chosen rather than typed: a path on a machine the operator is not sitting at is exactly the
       * field people get wrong, and the connection that proves the destination works is the same one
       * that can list what is on the other side. */}
      <ServerDirectoryPicker draft={draft} onChange={onChange} browseServer={browseServer} t={t} />
      <div className={css.field}>
        <span className={css.label}>{t('server.recipes')}</span>
        {draft.recipes.map(recipe)}
        <div className={css.actionsEnd}>
          <Button
            variant="outline"
            onClick={() => { onChange({ ...draft, recipes: [...draft.recipes, { id: '', command: '', outputDirectory: '' }] }) }}
          >
            {t('server.recipe.add')}
          </Button>
        </div>
      </div>
      {field(t('server.field.timeout'), draft.timeoutMs, (value) => { onChange({ ...draft, timeoutMs: value }) }, t('server.placeholder.timeout'))}
      {field(t('server.field.ssh'), draft.sshExecutable, (value) => { onChange({ ...draft, sshExecutable: value }) })}
      {/* A checkbox rather than a text field: the host treats anything but an explicit true as
       * "do not capture", so the form must send a boolean and not a string it would have to parse. */}
      <Checkbox
        checked={draft.captureRevision}
        onChange={(next) => { onChange({ ...draft, captureRevision: next }) }}
        label={t('server.field.captureRevision')}
        title={t('server.captureRevisionHint')}
      />
      <div className={css.actionsEnd}>
        <Button variant="ghost" disabled={declaring} onClick={onCancel}>
          {t('server.cancel')}
        </Button>
        <Button
          variant="primary"
          disabled={declaring || !draftComplete(draft) || !timeoutValid}
          onClick={onSubmit}
        >
          {declaring ? t('server.declaring') : t('server.submit')}
        </Button>
      </div>
    </div>
  )
}

/**
 * The compile directory, chosen on the machine that holds it.
 *
 * The listing is the host's: the first connect lands in the login directory, because that is where
 * a shell starts and where a tree usually lives, and every step after it is a fresh read of one
 * directory rather than a cached tree.
 */
function ServerDirectoryPicker({ draft, onChange, browseServer, t }: {
  readonly draft: ServerDraft
  readonly onChange: (draft: ServerDraft) => void
  readonly browseServer: BrowseServer
  readonly t: PropsLocale<typeof NS>['t']
}): ReactNode {
  const [held, setHeld] = useState<Readonly<Record<string, HeldDirectory>>>({})
  const [here, setHere] = useState<HeldHere | undefined>(undefined)
  /**
   * Whether the listing shows. It opens on a read and closes when a directory is taken, so
   * choosing ends the interaction the operator started instead of leaving a panel behind over a
   * decision they have already made.
   */
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | undefined>(undefined)
  const destination = destinationOf(draft)
  const sshExecutable = draft.sshExecutable.trim()

  /**
   * Read one directory, or the login directory when none is named, and keep what it covered.
   *
   * One call carries several levels, so the entries are merged into what the picker already holds
   * rather than replacing it as a single listing: navigating inside a level a call already answered
   * for costs nothing, which is the difference between a click and a connection.
   * @param directory - absolute directory to read; omitted reads the login directory.
   */
  const go = async (directory?: string): Promise<void> => {
    if (destination.length === 0) return
    setBusy(true)
    setFailure(undefined)
    try {
      const listing = await browseServer({
        destination,
        ...directory === undefined ? {} : { directory },
        ...sshExecutable.length === 0 ? {} : { sshExecutable },
      })
      setHeld(previous => mergeListing(previous, listing))
      setOpen(true)
      setHere({
        directory: listing.directory,
        ...listing.parent === undefined ? {} : { parent: listing.parent },
        truncated: listing.truncated,
        entryCount: listing.entries.filter(entry => !entry.includes('/')).length,
        ...listing.error === undefined ? {} : { error: listing.error },
      })
    } catch (error) {
      // A refused call is the host's own words about why, and the picker has no listing to show.
      setFailure(messageOf(error))
      setHere(undefined)
      setHeld({})
      setOpen(false)
    } finally {
      setBusy(false)
    }
  }

  /**
   * Move into one child, reading it only when nothing held already covers it.
   * @param name - the child directory's name.
   */
  const enter = (name: string): void => {
    /* v8 ignore next -- the rows render only inside a listing, which needs a current directory. */
    if (here === undefined) return
    const next = joinRemote(here.directory, name)
    const cover = held[next]
    if (cover !== undefined) {
      const { children, truncated } = cover
      setHere({ directory: next, parent: here.directory, truncated, entryCount: children.length } satisfies HeldHere)
      return
    }
    void go(next)
  }

  // A call records the directory it listed, so the lookup misses only while no cursor names one.
  const covered = here === undefined ? undefined : held[here.directory]
  const children = covered?.children ?? []
  return (
    <div className={css.field}>
      <span className={css.label}>{t('server.field.projectDirectory')}</span>
      <div className={css.browseRow}>
        <span className={css.browsePath}>
          {draft.projectDirectory.length > 0
            ? draft.projectDirectory
            : t('server.directory.none')}
        </span>
        <Button
          variant="outline"
          disabled={busy || destination.length === 0}
          onClick={() => { void go(here?.directory) }}
        >
          {busy
            ? t('server.connecting')
            : open
              ? t('server.browse.refresh')
              : draft.projectDirectory.length > 0
                ? t('server.browse.change')
                : t('server.connect')}
        </Button>
      </div>
      {failure === undefined ? null : <p className={css.unavailable}>{failure}</p>}
      {!open || here === undefined ? null : (
        <div className={css.browse}>
          <span className={css.browseCurrent}>
            {t('server.browse.current', { path: here.directory })}
          </span>
          {here.error === undefined ? null : <p className={css.unavailable}>{here.error}</p>}
          <div className={css.browseList}>
            {here.parent === undefined ? null : (
              <button
                type="button"
                className={css.browseEntry}
                onClick={() => {
                  // The parent is read like any other directory: what a call covered is held, and
                  // going up may leave the covered part exactly as going down may.
                  const parent = here.parent as string
                  if (held[parent] === undefined) { void go(parent); return }
                  const above = parentOf(parent)
                  setHere({
                    directory: parent,
                    ...above === undefined ? {} : { parent: above },
                    truncated: held[parent].truncated,
                    entryCount: held[parent].children.length,
                  })
                }}
              >
                {t('server.browse.up')}
              </button>
            )}
            {children.map(name => (
              <button key={name} type="button" className={css.browseEntry} onClick={() => { enter(name) }}>
                {name}
              </button>
            ))}
          </div>
          {here.error !== undefined || children.length > 0 ? null : <p className={css.hint}>{t('server.browse.empty')}</p>}
          {here.truncated
            ? <p className={css.hint}>{t('server.browse.truncated', { count: here.entryCount })}</p>
            : null}
          <div className={css.actionsEnd}>
            <Button
              variant="primary"
              disabled={busy || here.error !== undefined}
              onClick={() => {
                onChange({ ...draft, projectDirectory: here.directory })
                // Closed rather than left standing: the listing was opened to answer this one
                // question, and the chosen path above it is the answer.
                setOpen(false)
              }}
            >
              {t('server.browse.choose')}
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}

/** One directory the picker holds: what a call answered for, and whether it was cut short. */
interface HeldDirectory {
  /** Names directly below it, ready to render. */
  readonly children: readonly string[]
  /** Whether the call that produced it stopped at the entry ceiling. */
  readonly truncated: boolean
}

/** Where the picker currently is, and what its own call did or did not produce. */
interface HeldHere {
  readonly directory: string
  readonly parent?: string
  readonly truncated: boolean
  /** Direct children the listing held, which is the count a truncation notice reports. */
  readonly entryCount: number
  readonly error?: string
}

/**
 * Fold one listing into what the picker holds.
 *
 * Each entry is a path below the listed directory, so every segment boundary between the two is
 * a directory whose children this call also answered for. That is what makes descending free
 * inside the covered part, and it is why the fold is by parent rather than by the listed root.
 * @param held - what the picker already holds, keyed by absolute directory.
 * @param listing - the call's answer.
 * @returns the merged map.
 */
function mergeListing(
  held: Readonly<Record<string, HeldDirectory>>,
  listing: YxspecRemoteBrowse,
): Readonly<Record<string, HeldDirectory>> {
  const next: Record<string, string[]> = {}
  const cut: Record<string, boolean> = {}
  for (const entry of listing.entries) {
    const segments = entry.split('/')
    for (let at = 0; at < segments.length; at += 1) {
      // `joinRemote` rather than a plain join: the listed directory may be the root, and `'/'` and a
      // segment joined by hand would make `//srv`, a key no lookup ever asks for.
      const parent = at === 0
        ? listing.directory
        : joinRemote(listing.directory, segments.slice(0, at).join('/'))
      const name = segments[at] as string
      const children = next[parent] ?? []
      if (!children.includes(name)) children.push(name)
      next[parent] = children
      // The listed directory is the only one whose children the ceiling could have cut: the walk
      // reports what it reached, and everything it reached inside is complete.
      if (at === 0) cut[parent] = listing.truncated
    }
  }
  const merged: Record<string, HeldDirectory> = { ...held }
  for (const [directory, children] of Object.entries(next)) {
    merged[directory] = { children, truncated: cut[directory] ?? false }
  }
  // A directory the call reached but found empty still belongs in the map, or the picker would
  // ask for it again on the next click.
  merged[listing.directory] = {
    children: merged[listing.directory]?.children ?? [],
    truncated: listing.truncated,
  }
  return merged
}

/**
 * The absolute parent of one path, or undefined at the root.
 * @param directory - an absolute POSIX directory.
 * @returns the parent path, or undefined when there is nowhere to go up.
 */
function parentOf(directory: string): string | undefined {
  if (directory === '/') return undefined
  const cut = directory.lastIndexOf('/')
  return cut <= 0 ? '/' : directory.slice(0, cut)
}

/**
 * One path below another, POSIX-separated.
 *
 * The separator is written here rather than taken from `node:path`: these names came from a POSIX
 * shell on the other side of an SSH connection, and the client's own platform says nothing about
 * what that machine uses.
 * @param directory - the absolute directory already listed.
 * @param name - the child entry's name.
 * @returns the child's absolute path.
 */
function joinRemote(directory: string, name: string): string {
  return directory === '/' ? `/${name}` : `${directory}/${name}`
}
