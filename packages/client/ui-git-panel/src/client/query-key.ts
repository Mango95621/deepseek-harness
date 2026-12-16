/** Structured request identities are serialized once, at the request boundary. */
export type QueryKeyPart = string | number | boolean | null | undefined
/** A request identity: the session id first, then the parameters that decide
 * whether a cached answer may be reused. */
export type QueryKey = readonly [QueryKeyPart, ...QueryKeyPart[]]
