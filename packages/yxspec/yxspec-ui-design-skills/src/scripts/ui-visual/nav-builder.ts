/**
 * Element click-navigation bindings derived from UE annotations and element
 * name semantics. Converted from `nav_builder.py`; consumed by the EEZ project
 * generator and usable directly as a library.
 * @module @deepseek-ai/dsh-yxspec-ui-design-skills/src/scripts/ui-visual/nav-builder
 */

/** One element-level annotation object. */
export interface NavElementNote {
  /** UE note text attached to the element. */
  note?: string | null
}

/** Minimal element fields used for navigation matching. */
export interface NavElement {
  /** Element id unique within its screen. */
  eid: string
  /** Element name from the design tool. */
  name: string
  /** Optional paired UE note objects. */
  elementNoteObjs?: NavElementNote[]
}

/** Minimal screen fields used for navigation matching. */
export interface NavScreen {
  /** Screen id. */
  id: string
  /** Screen name. */
  name: string
  /** Screen elements in document order. */
  elements: NavElement[]
}

/** Minimal mgdoc document accepted by {@link build_bindings}. */
export interface NavMgdoc {
  /** Screen documents. */
  screens: NavScreen[]
}

/** One element-level navigation binding. */
export interface NavBinding {
  /** Source element id. */
  eid: string
  /** Source element name. */
  element: string
  /** Destination EEZ page name, or null for the previous screen. */
  targetPage: string | null
  /** Whether the handler navigates back to the previous screen. */
  back: boolean
}

/** Navigation bindings keyed by screen id. */
export type NavBindings = Record<string, NavBinding[]>

/** EEZ page name per screen id. */
export type EezPageOf = Readonly<Record<string, string | null | undefined>>

/** Candidate EEZ page names keyed by screen name. */
export type PagesByName = Readonly<Record<string, readonly (string | null)[]>>

/** Trigger element-name regex to destination keyword or sentinel. */
export const TRIGGER_RULES: ReadonlyArray<readonly [string, string]> = [
  ['icon_status_home|_home_btn$|^home_btn|home键', 'HOME'],
  ['status_ic_return|_return$|LeftNav|返回键|_back$', 'BACK'],
  ['mobinter|手机互联', '手机互联'],
  ['music_cover|music_btn|btmusic|usbmusic|音乐', '音乐'],
  ['virtual_switch|虚拟开关', '虚拟开关设置'],
  ['_ac_|air_condition|hvac|空调', '空调'],
  ['radio|收音机', '收音机'],
  ['btphone|蓝牙电话|蓝牙', '蓝牙电话'],
  ['video|视频', '视频'],
  ['setting|设置', '设置'],
  ['gallery|_pic_|图片', '图片'],
]

/** Compiled case-insensitive trigger expressions in rule order. */
const COMPILED_RULES: ReadonlyArray<readonly [RegExp, string]> = TRIGGER_RULES.map(
  ([pattern, target]) => [new RegExp(pattern, 'i'), target] as const,
)

/** Pattern extracting a destination page keyword from a UE note. */
const NOTE_TARGET_RE = /(?:进入|弹出|切换到|打开)?[「"']?([\u4e00-\u9fa5A-Za-z0-9+]{2,12})(?:页|界面|弹窗)/

/**
 * Extract the destination keyword from a UE note such as `单击进入收音机界面`.
 * @param text - annotation text.
 * @returns the keyword between the verb and `页`/`界面`/`弹窗`, or null.
 */
export function parse_note_target(text: string): string | null {
  const match = NOTE_TARGET_RE.exec(text)
  return match?.[1] ?? null
}

/** Read an optional EEZ page name without touching inherited properties. */
function pageOf(eezPageOf: EezPageOf, screenId: string): string | null {
  if (!Object.hasOwn(eezPageOf, screenId)) return null
  return eezPageOf[screenId] ?? null
}

/**
 * Resolve a destination keyword to an EEZ page name by shortest matching screen name.
 * @param keyword - destination keyword.
 * @param pagesByName - EEZ page names keyed by screen name.
 * @returns the first page name of the shortest screen-name match, or null.
 */
export function resolve_target(keyword: string, pagesByName: PagesByName): string | null {
  const kw = keyword.replaceAll('qb_', '')
  let best: { plain: string; page: string | null } | null = null
  for (const name of Object.keys(pagesByName)) {
    const plain = name.replaceAll('qb_', '')
    if (!plain.includes(kw)) continue
    if (best === null || plain.length < best.plain.length) {
      best = { plain, page: pagesByName[name]?.[0] ?? null }
    }
  }
  return best?.page ?? null
}

/**
 * Build per-screen element click-navigation bindings.
 * @param mgdoc - mgdoc document with screens and elements.
 * @param _ueNotes - accepted for original-signature parity; bindings use element notes.
 * @param eezPageOf - EEZ page name assigned to each screen id.
 * @returns navigation bindings keyed by screen id.
 */
export function build_bindings(
  mgdoc: NavMgdoc,
  _ueNotes: unknown = null,
  eezPageOf: EezPageOf = {},
): NavBindings {
  const bindings: NavBindings = {}
  const screens = mgdoc.screens

  const homeCandidates = screens.filter(screen => screen.name === 'qb_home')
  const homeCandidate = homeCandidates[0]
  const homeEez = homeCandidate === undefined ? null : pageOf(eezPageOf, homeCandidate.id)

  const pagesByName: Record<string, Array<string | null>> = {}
  for (const screen of screens) {
    const existing = Object.hasOwn(pagesByName, screen.name) ? pagesByName[screen.name] : undefined
    const page = pageOf(eezPageOf, screen.id)
    if (existing === undefined) pagesByName[screen.name] = [page]
    else existing.push(page)
  }

  const bind = (sid: string, element: NavElement, targetPage: string | null, back = false): void => {
    if (!targetPage && !back) return
    if (targetPage === pageOf(eezPageOf, sid)) return
    const entry: NavBinding = {
      eid: element.eid,
      element: element.name,
      targetPage,
      back,
    }
    const existing = Object.hasOwn(bindings, sid) ? bindings[sid] : undefined
    if (existing === undefined) bindings[sid] = [entry]
    else existing.push(entry)
  }

  for (const screen of screens) {
    const sid = screen.id
    for (const element of screen.elements) {
      let bound = false
      for (const [pattern, target] of COMPILED_RULES) {
        if (!pattern.test(element.name)) continue
        if (target === 'HOME') {
          if (homeEez !== null && homeEez !== '') {
            bind(sid, element, homeEez)
            bound = true
          }
        } else if (target === 'BACK') {
          bind(sid, element, null, true)
          bound = true
        } else {
          const targetPage = resolve_target(target, pagesByName)
          if (targetPage !== null && targetPage !== '') {
            bind(sid, element, targetPage)
            bound = true
          }
        }
        if (bound) break
      }
      if (bound) continue
      for (const note of element.elementNoteObjs ?? []) {
        const keyword = parse_note_target(note.note ?? '')
        const targetPage = keyword === null || keyword === '' ? null : resolve_target(keyword, pagesByName)
        if (targetPage !== null && targetPage !== '') bind(sid, element, targetPage)
        break
      }
    }
  }
  return bindings
}
