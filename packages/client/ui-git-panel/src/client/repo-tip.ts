/** Repository-row facts as plain text for the platform's information tooltip. */
import type { RepoTipLine } from './repo-list.ts'

/**
 * The repository row's tip lines as one newline-separated string.
 * @param lines - the tip lines to flatten.
 * @returns the lines' text, one per line.
 */
export function repoTipText(lines: readonly RepoTipLine[]): string {
  return lines.map(line => line.text).join('\n')
}
