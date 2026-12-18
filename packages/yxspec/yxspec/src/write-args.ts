/**
 * The write family's arguments, read the one way every hook that decides before a tool body
 * runs has to read them.
 *
 * Both gates in this group judge a call while it is still pending, and both therefore have
 * to answer the same two questions from arguments the pipeline has already validated:
 * which paths is this call about to write, and what text does it carry. Declaring the tool
 * names and the argument keys once is what keeps them agreeing — two copies would let a
 * later edit to one gate silently narrow what the other inspects, and the narrower gate is
 * the one whose rule stops applying.
 *
 * A batch writer names one path and one piece of text per entry rather than one for the
 * call, so the read walks the entries too; a caller asks for the keys it wants and gets
 * every value the call holds under them.
 *
 * This is a subpath rather than part of the entry because a plugin entry may export only
 * what the Loader loads (see `docs/defensive-patterns/package-surface.md`), and a subpath
 * rather than `./project` because the two answer unrelated questions: one is a predicate
 * over the tree, this reads a pending call. It imports nothing, so a gate package depends
 * on it without also depending on the domain service.
 * @module @deepseek-ai/dsh-yxspec/write-args
 */

/** The tool names the shipped write family declares. */
export const DEFAULT_WRITE_TOOLS = ['write', 'edit', 'multi_edit', 'apply_patch', 'str_replace']

/** The argument keys a write tool names its target path under. */
export const TARGET_KEYS = ['file_path', 'path', 'filePath', 'target'] as const

/** The argument keys a write tool carries its new text under. */
export const TEXT_KEYS = ['content', 'new_string', 'new_str', 'newText'] as const

/**
 * The argument keys a batch write tool holds its entries under.
 *
 * An entry is read as a call of its own, so a batch that edits three files yields three
 * targets and three pieces of text rather than one of each.
 */
export const BATCH_KEYS = ['edits', 'changes'] as const

/**
 * Whether one value is an object whose properties can be read by name.
 * @param value - the value to test.
 * @returns whether the value carries readable properties.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/**
 * Every non-empty string one call holds under the given keys, at the top of the call and
 * inside each entry of a batch writer's array.
 *
 * The read is key-name based: a writer holding its target or its text under another name is
 * not read, which is the limitation every hook that inspects a call before its body runs
 * carries, because the arguments are an open object the tool's own schema narrows at
 * dispatch rather than here. A patch-form writer whose payload is a diff is read only for
 * the chunks its own keys carry.
 * @param args - the call's arguments, as the pipeline carries them.
 * @param keys - the argument keys to read.
 * @returns the values the call holds under those keys, in the order the keys were given.
 */
export function writtenValues(args: unknown, keys: readonly string[]): readonly string[] {
  if (!isRecord(args)) return []
  const out: string[] = []
  for (const key of keys) {
    const value = args[key]
    if (typeof value === 'string' && value.length > 0) out.push(value)
  }
  for (const key of BATCH_KEYS) {
    const value = args[key]
    if (!Array.isArray(value)) continue
    for (const entry of value) {
      if (!isRecord(entry)) continue
      for (const entryKey of keys) {
        const text = entry[entryKey]
        if (typeof text === 'string' && text.length > 0) out.push(text)
      }
    }
  }
  return out
}

/**
 * The paths one pending call would write, when the tool may write at all.
 *
 * A gate that asked this of every call would judge a reader's arguments; the tool-name test
 * is therefore part of the question rather than a precondition the caller applies, so both
 * gates answer "nothing" for a call outside their configured write family without each
 * carrying the test.
 * @param name - the tool the call names.
 * @param args - the call's arguments, as the pipeline carries them.
 * @param writeTools - the tool names whose calls may write.
 * @returns the target paths the call names, in the order the arguments carry them.
 */
export function writeTargets(name: string, args: unknown, writeTools: readonly string[]): readonly string[] {
  if (!writeTools.includes(name)) return []
  return writtenValues(args, TARGET_KEYS)
}
