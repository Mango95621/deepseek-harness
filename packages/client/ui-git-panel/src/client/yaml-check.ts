/**
 * Pre-save YAML check, shipped inside the lazy editor chunk (the `yaml`
 * parser must not enter the main bundle). Its own module so the unit tests can
 * bundle it without CodeMirror.
 */
import { parseAllDocuments } from 'yaml'
import type { SyntaxIssue } from './edit-buffer.ts'

/**
 * YAML 1.2 check over every document in the buffer. Only `errors` count:
 * custom tags such as CloudFormation `!Ref` or GitLab `!reference` are
 * `warnings` (an unresolved tag), not syntax errors.
 * @param text - the buffer contents to check.
 * @returns the first error's line and column, its message, and the total count of
 *   errors in the buffer, or null when every document parses.
 */
export function validateYaml(text: string): SyntaxIssue | null {
  // Every member of the result is a Document, which always carries `errors`.
  const errors = parseAllDocuments(text).flatMap(doc => doc.errors)
  const first = errors[0]
  if (first === undefined) return null
  const at = first.linePos?.[0]
  /* v8 ignore next -- the parser sets `linePos` on every error it reports, and a split always yields one element. */
  return { line: at?.line ?? 0, column: at?.col ?? 0, message: first.message.split('\n')[0] ?? first.code, count: errors.length }
}
