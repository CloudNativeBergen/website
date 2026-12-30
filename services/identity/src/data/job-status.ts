// job_status is outside the Drizzle mirror on purpose.
import { can, principalOfRole } from '@runkonf/tenancy'

export interface MemberSyncDrift {
  orgId: string
  counts: {
    missingInIdentity: number
    missingInSanity: number
    roleMismatch: number
    ownersBelowTwo?: number
    invitePending?: number
  }
  /** Speaker ids behind counts.missingInIdentity. Only the preflight report
   * has them (#2309); a report from an older version does not. */
  missingInIdentityIds?: string[]
}

export interface JobStatusRow {
  job: string
  ran_at: number
  status: 'ok' | 'drift' | 'unknown' | 'failed'
  checked: number | null
  affected: number | null
  granted: number | null
  detail: string | null
}

export async function recordJobStatus(db: D1Database, row: JobStatusRow) {
  try {
    await db
      .prepare(
        `INSERT INTO job_status (job, ran_at, status, checked, affected, granted, detail)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
      ON CONFLICT(job) DO UPDATE SET ran_at = excluded.ran_at,
      status = excluded.status, checked = excluded.checked, affected = excluded.affected,
      granted = excluded.granted, detail = excluded.detail`,
      )
      .bind(
        row.job,
        row.ran_at,
        row.status,
        row.checked,
        row.affected,
        row.granted,
        row.detail,
      )
      .run()
  } catch {
    console.error(
      JSON.stringify({ event: 'job_status.write_failed', job: row.job }),
    )
  }
}

export function memberSyncStatus(db: D1Database, job = 'identity.member_sync') {
  return db
    .prepare('SELECT * FROM job_status WHERE job = ?1')
    .bind(job)
    .first<JobStatusRow>()
}

/** Access drift of the orgs still granting from Sanity (#2101). */
export const PREFLIGHT_JOB = 'identity.member_sync.preflight'

/** Orgs switched to identity-as-source (#2101), from the member_source table. */
export async function identitySourceOrgs(db: D1Database) {
  const { results } = await db
    .prepare('SELECT organizationId FROM member_source')
    .all<{ organizationId: string }>()
  return new Set(results.map((r) => r.organizationId))
}

export async function isIdentitySource(db: D1Database, orgId: string) {
  return !!(await db
    .prepare('SELECT 1 FROM member_source WHERE organizationId = ?1')
    .bind(orgId)
    .first())
}

/**
 * isIdentitySource for a caller that names the org itself: null for an org
 * identity does not hold, so an unknown id never reads as "not switched".
 */
export async function identityRoleSource(db: D1Database, orgId: string) {
  const row = await db
    .prepare(
      'SELECT EXISTS (SELECT 1 FROM member_source WHERE organizationId = o.id) AS switched FROM organization o WHERE o.id = ?1',
    )
    .bind(orgId)
    .first<{ switched: number }>()
  return row && row.switched !== 0
}

/** A switch needs a member sync this recent (it runs hourly). */
export const SWITCH_MAX_SYNC_AGE_MS = 2 * 3600_000

/** Longest list of accepted speaker ids one switch takes. */
export const MAX_ACCEPTED_MISSING = 100

/**
 * Why a switch was refused: the `reason` the gateway passes on (INPUT_REASONS
 * in api/src/gateway.ts) and its message. Fixed texts, so nothing from the
 * report or the database reaches the caller.
 */
export const SWITCH_REFUSALS = {
  UNKNOWN_ORGANIZATION: 'Unknown organization',
  TOO_MANY_ACCEPTED: `At most ${MAX_ACCEPTED_MISSING} missing organizers can be accepted`,
  NO_RECENT_MEMBER_SYNC: 'No member sync in the last two hours',
  MEMBER_SYNC_FAILED: 'The latest member sync failed',
  ORGANIZATION_NOT_SYNCED: 'No member sync since this organization was created',
  MEMBER_SYNC_UNREADABLE: 'The latest member sync report cannot be read',
  MEMBER_SYNC_CHANGED:
    'The member sync reports are from different runs. Try again in a minute, or after the next hourly sync',
  MEMBER_DRIFT:
    'The latest member sync reported drift for this organization that cannot be accepted',
  MISSING_ORGANIZERS_UNKNOWN:
    'The latest member sync does not say which organizers are missing. If the organization has already switched, no new switch is needed. If it has not, try again after the next hourly sync',
  MISSING_ORGANIZERS_NOT_ACCEPTED:
    'Organizers without a Konf membership are missing from the accepted list',
  NO_MEMBERS:
    'The organization has no member in identity who can manage members',
} as const
export type SwitchRefusal = keyof typeof SWITCH_REFUSALS

/**
 * Whether the org may switch to identity-as-source: why not, or the sync run
 * the answer rests on and the accepted organizers it found missing. The latest
 * member sync must be recent, not failed, have run after the org was created,
 * and report no access drift for it: nobody in identity missing from Sanity,
 * no role that fails org.manage_members, and nobody in Sanity missing from
 * identity except the speaker ids in `accepted` (#2309). Someone in identity
 * must be able to manage members; `managerRoles` is the role strings that do.
 * ownersBelowTwo and invitePending are not access drift and do not block.
 * Anything that cannot be read as "no drift" refuses.
 */
export async function checkSwitch(
  db: D1Database,
  orgId: string,
  accepted: readonly string[] = [],
): Promise<
  | { refusal: SwitchRefusal }
  | { ranAt: number; acceptedMissing: string[]; managerRoles: string[] }
> {
  if (accepted.length > MAX_ACCEPTED_MISSING)
    return { refusal: 'TOO_MANY_ACCEPTED' }
  const org = await db
    .prepare('SELECT createdAt FROM organization WHERE id = ?1')
    .bind(orgId)
    .first<{ createdAt: number }>()
  if (!org) return { refusal: 'UNKNOWN_ORGANIZATION' }
  // Both rows come from one run: the main one for orgs already in drift mode
  // (MEMBER_SOURCE_ORGS), the preflight one for orgs still granting.
  const main = await memberSyncStatus(db)
  const preflight = await memberSyncStatus(db, PREFLIGHT_JOB)
  const missing = new Set<string>()
  for (const row of [main, preflight]) {
    if (!row || Date.now() - row.ran_at > SWITCH_MAX_SYNC_AGE_MS)
      return { refusal: 'NO_RECENT_MEMBER_SYNC' }
    if (row.status !== 'ok' && row.status !== 'drift')
      return { refusal: 'MEMBER_SYNC_FAILED' }
    // A run lists only drifted orgs, so an org it never saw would read as clean.
    if (!(org.createdAt < row.ran_at))
      return { refusal: 'ORGANIZATION_NOT_SYNCED' }
    let drifted: Partial<MemberSyncDrift>[]
    try {
      drifted = JSON.parse(row.detail ?? '')
      if (!Array.isArray(drifted)) throw new Error('not a list')
    } catch {
      return { refusal: 'MEMBER_SYNC_UNREADABLE' }
    }
    const entry = drifted.find((x) => x?.orgId === orgId)
    if (!entry) continue
    // `=== 0`: a missing count is undefined here, and unknown is not zero.
    const c = entry.counts
    if (!(c && c.missingInSanity === 0 && c.roleMismatch === 0))
      return { refusal: 'MEMBER_DRIFT' }
    const ids = entry.missingInIdentityIds ?? []
    if (
      !Array.isArray(ids) ||
      !ids.every((id) => typeof id === 'string' && id.trim()) ||
      new Set(ids).size !== c.missingInIdentity
    )
      return { refusal: 'MISSING_ORGANIZERS_UNKNOWN' }
    for (const id of ids) missing.add(id)
  }
  // Read mid-sync, the main row can be newer than the preflight. The write would
  // not see it: by then the newer preflight may be stored too, unread here.
  if (main!.ran_at !== preflight!.ran_at)
    return { refusal: 'MEMBER_SYNC_CHANGED' }
  const acceptedMissing = [...missing].filter((id) => accepted.includes(id))
  if (acceptedMissing.length !== missing.size)
    return { refusal: 'MISSING_ORGANIZERS_NOT_ACCEPTED' }
  // An empty org reports no drift, but nobody could administer it. A role may
  // also have changed since the report.
  const { results } = await db
    .prepare('SELECT DISTINCT role FROM member WHERE organizationId = ?1')
    .bind(orgId)
    .all<{ role: string }>()
  const managerRoles = results
    .map((r) => r.role)
    .filter((role) => can(principalOfRole(role), 'org.manage_members'))
  if (!managerRoles.length) return { refusal: 'NO_MEMBERS' }
  return { ranAt: main!.ran_at, acceptedMissing, managerRoles }
}

/** Switch on (after the gate) or off (rollback, always allowed). Audited. */
export async function setMemberSource(
  db: D1Database,
  orgId: string,
  identity: boolean,
  actorId: string,
  accepted?: readonly string[],
): Promise<SwitchRefusal | null> {
  const audit =
    'INSERT INTO audit_event (action, userId, detail) SELECT ?1, ?2, ?3'
  if (!identity) {
    if (
      !(await db
        .prepare('SELECT 1 FROM organization WHERE id = ?1')
        .bind(orgId)
        .first())
    )
      return 'UNKNOWN_ORGANIZATION'
    await db.batch([
      db
        .prepare('DELETE FROM member_source WHERE organizationId = ?1')
        .bind(orgId),
      db
        .prepare(audit)
        .bind(
          'member_source.sanity',
          actorId,
          JSON.stringify({ actorId, orgId }),
        ),
    ])
    return null
  }
  const check = await checkSwitch(db, orgId, accepted)
  if ('refusal' in check) return check.refusal
  const { ranAt, acceptedMissing, managerRoles } = check
  // In the write itself: both reports must still be from the run that was
  // checked. The hourly sync may have replaced one, and the new one may name
  // someone nobody accepted. And the org must still have a member who can manage
  // members: matched on the role strings checkSwitch parsed, because SQL cannot
  // parse a role list the way can() does.
  const stillValid = `(SELECT COUNT(*) FROM job_status WHERE job IN ('identity.member_sync', '${PREFLIGHT_JOB}') AND ran_at = ?4) = 2
    AND EXISTS (SELECT 1 FROM member WHERE organizationId = ?5 AND role IN (SELECT value FROM json_each(?6)))`
  const roles = JSON.stringify(managerRoles)
  // One batch, so one transaction. The audit goes first: it is written only when
  // this call is the one that switches, so a repeated call adds no event.
  const [, , valid] = await db.batch([
    db
      .prepare(
        `${audit} WHERE ${stillValid} AND NOT EXISTS (SELECT 1 FROM member_source WHERE organizationId = ?5)`,
      )
      .bind(
        'member_source.identity',
        actorId,
        JSON.stringify({ actorId, orgId, acceptedMissing }),
        ranAt,
        orgId,
        roles,
      ),
    db
      .prepare(
        `INSERT INTO member_source (organizationId, switchedAt, switchedBy) SELECT ?1, ?2, ?3 WHERE ${stillValid} ON CONFLICT DO NOTHING`,
      )
      .bind(orgId, Date.now(), actorId, ranAt, orgId, roles),
    // Switched now or already: either way the answer is yes while this holds.
    db
      .prepare(`SELECT 1 WHERE ${stillValid}`)
      .bind(null, null, null, ranAt, orgId, roles),
  ])
  if (valid.results.length) return null
  // Nothing was written. A new check says why, if the reason still stands.
  const now = await checkSwitch(db, orgId, accepted)
  return 'refusal' in now ? now.refusal : 'MEMBER_SYNC_CHANGED'
}
