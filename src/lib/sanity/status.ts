/**
 * The HTTP status of a failed Sanity request (`@sanity/client` puts it on
 * the error as `statusCode`), or undefined. The one reader for every write
 * that tells a lost revision (409), a document deleted since the read (404)
 * or a missing permission (403) from other failures.
 */
export function sanityStatus(error: unknown): unknown {
  return (error as { statusCode?: unknown } | null)?.statusCode
}

/**
 * Whether a failed commit certainly wrote nothing: Sanity answered with a
 * refusal. Anything else (a timeout, a lost reply, a 5xx) may have landed.
 * `@sanity/client` never retries a mutation, so a 409 is not our own commit.
 */
export function commitWasRejected(error: unknown): boolean {
  const status = sanityStatus(error)
  return (
    typeof status === 'number' &&
    status >= 400 &&
    status < 500 &&
    status !== 408
  )
}
