/** Rows per run. The hourly run catches up on a backlog over several runs. */
export const PURGE_BATCH = 1000

// `at` is epoch milliseconds. A value below this (September 2001) is not one,
// for example a row written by hand in seconds. It is kept: its age is unknown.
// Text, or a number later than now, is not one either.
const MIN_MS = 1e12

/**
 * Audit log retention (#2330): deletes rows older than two years, lowest id first.
 * Never rejects, so it cannot fail the job it rides on; a failure is logged and
 * the next run tries again. No index on `at`: it would cost a write on every
 * audited action. Instead each run looks at the PURGE_BATCH lowest ids
 * (AUTOINCREMENT, so insertion order) that have a usable `at`, and deletes the
 * expired ones among them. Unusable rows do not fill that window, so they can
 * never block it (#2385).
 */
export async function purgeAuditEvents(db: D1Database): Promise<void> {
  try {
    const now = Date.now()
    const cutoff = new Date(now)
    const month = cutoff.getUTCMonth()
    cutoff.setUTCFullYear(cutoff.getUTCFullYear() - 2)
    // 29 February rolls over to 1 March, a day too late: back to 28 February.
    if (cutoff.getUTCMonth() !== month) cutoff.setUTCDate(0)
    // shortcut: an expired row with PURGE_BATCH younger rows below its id waits
    // until those expire. Only an explicit, backdated `at` can cause that; index
    // `at` if rows are ever backfilled.
    const { meta } = await db
      .prepare(
        'DELETE FROM audit_event WHERE id IN (SELECT id FROM audit_event WHERE at >= ?1 AND at <= ?4 ORDER BY id LIMIT ?3) AND at < ?2',
      )
      .bind(MIN_MS, cutoff.getTime(), PURGE_BATCH, now)
      .run()
    if (meta.changes > 0)
      console.log(
        JSON.stringify({ event: 'audit.purged', count: meta.changes }),
      )
  } catch (e) {
    console.error(
      JSON.stringify({
        event: 'audit.purge_failed',
        error: e instanceof Error ? e.name : 'unknown',
      }),
    )
  }
}
