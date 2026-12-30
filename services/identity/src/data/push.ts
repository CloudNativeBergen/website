// Web push sends (kontroll#61). Identity resolves who gets an event, writes
// the text with names it looks up itself, and sends to every subscription the
// recipients hold. Never the actor. Never throws into the business write: the
// send runs after the response via waitUntil and only logs a failure.
// `cloudflare:workers` is imported lazily: api/scripts/compose.ts loads the
// subgraph schema under Node, where the module does not exist.
import {
  can,
  principalOfRole,
  type OperatorAuditEvent,
  type OperatorReadEvent,
  type PushEvent,
} from '@runkonf/tenancy'
import { sendWebPush, type StoredSubscription, type VapidEnv } from './web-push'

export interface PushEnv extends VapidEnv {
  DB: D1Database
}

const APP = 'https://my.konf.app'
const SUB = 'SELECT p.endpoint, p.p256dh, p.auth FROM push_subscription p'

/**
 * Recipients' subscriptions as SQL; the actor (if any) is always excluded.
 * A query that selects `m.role` is filtered by org.manage_members afterwards,
 * through parseOrgRoles (I4): SQL cannot parse "member,admin".
 */
function recipients(e: PushEvent): [string, unknown[]] {
  switch (e.type) {
    case 'invite.accepted':
      return [
        `${SUB.replace(' FROM', ', m.role FROM')} JOIN member m ON m.userId = p.user_id WHERE m.organizationId = ?1 AND p.user_id <> ?2`,
        [e.organizationId, e.userId],
      ]
    case 'member.role_changed':
      return [
        `${SUB} WHERE p.user_id = ?1 AND p.user_id IS NOT ?2`,
        [e.userId, e.actorId],
      ]
    case 'conference.settings_changed':
      return [
        `${SUB} JOIN member m ON m.userId = p.user_id WHERE m.organizationId = ?1 AND p.user_id <> ?2`,
        [e.organizationId, e.actorId],
      ]
    case 'parity.drift':
    case 'membership.drift':
      return [
        `${SUB} JOIN user u ON u.id = p.user_id WHERE u.platformOperator = 1`,
        [],
      ]
  }
}

async function nameOf(
  db: D1Database,
  table: 'user' | 'organization',
  id: string,
) {
  const row = await db
    .prepare(`SELECT name FROM ${table} WHERE id = ?1`)
    .bind(id)
    .first<{ name: string }>()
  return row?.name ?? 'Someone'
}

/** Short English text and a my.konf.app link. */
export async function message(db: D1Database, e: PushEvent) {
  const org = (id: string) => nameOf(db, 'organization', id)
  const orgUrl = (id: string) => `${APP}/orgs/${encodeURIComponent(id)}`
  switch (e.type) {
    case 'invite.accepted':
      return {
        title: 'New member',
        body: `${await nameOf(db, 'user', e.userId)} joined ${await org(e.organizationId)}`,
        url: `${orgUrl(e.organizationId)}/members`,
      }
    case 'member.role_changed':
      return {
        title: 'Your role changed',
        body: `You are now ${e.role} in ${await org(e.organizationId)}`,
        url: orgUrl(e.organizationId),
      }
    case 'conference.settings_changed':
      return {
        title: 'Conference updated',
        body: `${await nameOf(db, 'user', e.actorId)} changed the settings of ${e.conferenceName ?? 'a conference'}`,
        url: `${orgUrl(e.organizationId)}#conference-${encodeURIComponent(e.conferenceId)}`,
      }
    case 'parity.drift':
      return {
        title: 'Conference parity drift',
        body: `${e.conferenceIds.length} conference(s) differ between D1 and Sanity`,
        url: `${APP}/operator`,
      }
    case 'membership.drift':
      return {
        title: 'Membership drift',
        body: `Members of ${await org(e.organizationId)} differ from Sanity`,
        url: `${orgUrl(e.organizationId)}/members`,
      }
  }
}

const log = (event: string, e: PushEvent, extra?: object) =>
  console.error(JSON.stringify({ event, type: e.type, ...extra }))

const warn = (event: string, e: PushEvent, extra?: object) =>
  console.warn(JSON.stringify({ event, type: e.type, ...extra }))

export const MAX_RECIPIENTS = 500
export const CHUNK_SIZE = 50
export const MAX_DELETE_CHUNK = 90

/** Never rejects. Deletes subscriptions the push service calls gone (404/410). */
export async function notify(env: PushEnv, e: PushEvent): Promise<void> {
  try {
    const { VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT } = env
    if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY || !VAPID_SUBJECT) return
    const vapid = { VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT }
    const [sql, binds] = recipients(e)
    const { results: rows } = await env.DB.prepare(sql)
      .bind(...binds)
      .all<StoredSubscription & { role?: string }>()
    const results = rows.filter(
      (r) =>
        r.role === undefined ||
        can(principalOfRole(r.role), 'org.manage_members'),
    )
    if (!results.length) return
    let targets = results
    if (targets.length > MAX_RECIPIENTS) {
      const dropped = targets.length - MAX_RECIPIENTS
      warn('push.recipients_capped', e, { dropped })
      targets = targets.slice(0, MAX_RECIPIENTS)
    }
    const data = await message(env.DB, e)
    const gone: string[] = []
    for (let i = 0; i < targets.length; i += CHUNK_SIZE) {
      const chunk = targets.slice(i, i + CHUNK_SIZE)
      const outcomes = await Promise.allSettled(
        chunk.map((s) => sendWebPush(vapid, s, data)),
      )
      for (const [ci, o] of outcomes.entries()) {
        if (o.status === 'fulfilled' && o.value === 'gone')
          gone.push(chunk[ci].endpoint)
        else if (o.status === 'rejected' || o.value === 'failed')
          log('push.send_failed', e, {
            error:
              o.status === 'rejected'
                ? o.reason instanceof Error
                  ? o.reason.message
                  : 'unknown'
                : 'status',
          })
      }
    }
    for (let i = 0; i < gone.length; i += MAX_DELETE_CHUNK) {
      const chunk = gone.slice(i, i + MAX_DELETE_CHUNK)
      const placeholders = chunk.map((_, idx) => `?${idx + 1}`).join(',')
      await env.DB.prepare(
        `DELETE FROM push_subscription WHERE endpoint IN (${placeholders})`,
      )
        .bind(...chunk)
        .run()
    }
  } catch (err) {
    log('push.send_failed', e, {
      error: err instanceof Error ? err.message : 'unknown',
    })
  }
}

/** Fire and forget from a request or cron in this Worker. */
export function emit(event: PushEvent) {
  import('cloudflare:workers')
    .then(({ env, waitUntil }) => waitUntil(notify(env as PushEnv, event)))
    .catch((e) =>
      log('push.emit_failed', event, {
        error: e instanceof Error ? e.message : 'unknown',
      }),
    )
}

const id = (v: unknown): v is string =>
  typeof v === 'string' && v.length > 0 && v.length <= 200
/**
 * An operator write raised in another service, as an audit_event row. Throws
 * on malformed input or a failed insert: an audited write must not proceed
 * without its row (#2141). Fire-and-forget callers catch.
 */
export async function recordOperatorWrite(
  db: D1Database,
  e: OperatorAuditEvent,
): Promise<void> {
  if (
    e?.type !== 'operator.write' ||
    !id(e.actorId) ||
    !id(e.organizationId) ||
    !(e.conferenceId === null || id(e.conferenceId)) ||
    !Array.isArray(e.fields) ||
    e.fields.length > 100 ||
    !e.fields.every(id)
  ) {
    console.error(JSON.stringify({ event: 'audit.rejected' }))
    throw new Error('malformed operator audit event')
  }
  await insertOperatorEvent(db, e.type, e.actorId, {
    operator: true,
    orgId: e.organizationId,
    conferenceId: e.conferenceId,
    fields: e.fields,
  })
}

/**
 * An operator read of proposals in konf-cfp (#2079), as an audit_event row.
 * Resolves once the row is stored and throws otherwise: the caller answers
 * with data only after this.
 */
export async function recordOperatorRead(
  db: D1Database,
  e: OperatorReadEvent,
): Promise<void> {
  if (
    e?.type !== 'operator.read' ||
    !id(e.actorId) ||
    !id(e.organizationId) ||
    !id(e.conferenceId) ||
    !(e.operation === 'proposals'
      ? e.proposalId === null
      : e.operation === 'proposal' &&
        typeof e.proposalId === 'string' &&
        // The caller types this one: a Sanity id, never free text.
        /^[\w.-]{1,128}$/.test(e.proposalId))
  ) {
    console.error(JSON.stringify({ event: 'audit.rejected' }))
    throw new Error('malformed operator audit event')
  }
  await insertOperatorEvent(db, e.type, e.actorId, {
    operator: true,
    orgId: e.organizationId,
    conferenceId: e.conferenceId,
    operation: e.operation,
    proposalId: e.proposalId,
  })
}

async function insertOperatorEvent(
  db: D1Database,
  action: 'operator.write' | 'operator.read',
  actorId: string,
  detail: object,
): Promise<void> {
  try {
    await db
      .prepare(
        'INSERT INTO audit_event (action, userId, detail) VALUES (?1, ?2, ?3)',
      )
      .bind(action, actorId, JSON.stringify(detail))
      .run()
  } catch (err) {
    console.error(
      JSON.stringify({
        event: 'audit.write_failed',
        error: err instanceof Error ? err.message : 'unknown',
      }),
    )
    throw err
  }
}
