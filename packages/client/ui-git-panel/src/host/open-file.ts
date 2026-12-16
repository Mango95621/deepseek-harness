/**
 * The platform argv that hands one file to the operating system.
 *
 * The panel renders HTML previews in a sandboxed frame. A page whose own script
 * is heavy enough to saturate the shared compositor freezes the whole app while
 * it paints (ADR-0022), so for those pages the useful action is "open it outside
 * the panel": the system browser runs the page in its own process, where it
 * cannot stall the GUI. Choosing the argv needs no host services, so the browser
 * half shares it; the containment check that precedes it lives in
 * `open-with-system.ts`.
 */

/**
 * Platform argv that opens one file with its default handler.
 * @param platform - `process.platform` value of the host.
 * @param target - absolute path of the file to open.
 * @returns the argv to spawn, or null on a platform with no supported opener.
 */
export function openerArgv(platform: string, target: string): readonly string[] | null {
  if (platform === 'darwin') return ['open', target]
  // `start` is a cmd built-in and cannot be argv[0]; rundll32 hands the path to
  // the registered handler without going through a shell.
  if (platform === 'win32') return ['rundll32', 'url.dll,FileProtocolHandler', target]
  if (platform === 'linux') return ['xdg-open', target]
  return null
}

/**
 * Whether this host can hand a file to the desktop at all.
 * @param platform - `process.platform` value of the host.
 * @returns whether openerArgv yields an argv for this platform.
 */
export function canOpenWithSystem(platform: string): boolean {
  return openerArgv(platform, 'x') !== null
}
