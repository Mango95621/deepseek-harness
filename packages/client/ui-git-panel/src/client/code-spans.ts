import type { HighlightSpan } from '@deepseek-ai/dsh-client-ui-primitives'

/** Partition complete-line syntax runs at a changed word's UTF-16 offsets.
 * @param spans - the line's syntax runs, in order, covering it end to end.
 * @param range - the changed word's start and end offset within the line.
 * @returns the runs before the range, the runs inside it, and the runs after
 * it, each keeping its original style and dropping empty text.
 */
export function splitHighlightSpans(
  spans: readonly HighlightSpan[], range: readonly [number, number],
): [HighlightSpan[], HighlightSpan[], HighlightSpan[]] {
  const parts: [HighlightSpan[], HighlightSpan[], HighlightSpan[]] = [[], [], []]
  const [before, inside, after] = parts
  let offset = 0
  for (const span of spans) {
    const end = offset + span.text.length
    const cut0 = offset
    const cut1 = Math.max(offset, Math.min(end, range[0]))
    const cut2 = Math.max(offset, Math.min(end, range[1]))
    const head = span.text.slice(cut0 - offset, cut1 - offset)
    const middle = span.text.slice(cut1 - offset, cut2 - offset)
    const tail = span.text.slice(cut2 - offset, end - offset)
    if (head !== '') before.push({ text: head, style: span.style })
    if (middle !== '') inside.push({ text: middle, style: span.style })
    if (tail !== '') after.push({ text: tail, style: span.style })
    offset = end
  }
  return parts
}
