/** Rows per run. The hourly run catches up on a backlog over several runs. */
export const PURGE_BATCH = 1000

// `at` is epoch milliseconds. A value below this (September 2001) is not one,
// for example a row written by hand in seconds. It is kept: its age is unknown.
const MIN_MS = 1e12

/**
 * Audit log retention (#2330): deletes rows older than two years, oldest first.
 * Never rejects, so it cannot fail the job it rides on; a failure is logged and
 * the next run tries again. No index on `at`: one scan an hour is cheap, and an
 * index would cost a write on every audited action.
 */
export async function purgeAuditEvents(db: D1Database): Promise<void> {
  try {
    const cutoff = new Date(Date.now())
    const month = cutoff.getUTCMonth()
    cutoff.setUTCFullYear(cutoff.getUTCFullYear() - 2)
    // 29 February rolls over to 1 March, a day too late: back to 28 February.
    if (cutoff.getUTCMonth() !== month) cutoff.setUTCDate(0)
    // Text in `at` sorts after every number in SQLite, so it is kept too.
    const { meta } = await db
      .prepare(
        'DELETE FROM audit_event WHERE id IN (SELECT id FROM audit_event WHERE at >= ?1 AND at < ?2 ORDER BY at LIMIT ?3)',
      )
      .bind(MIN_MS, cutoff.getTime(), PURGE_BATCH)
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
