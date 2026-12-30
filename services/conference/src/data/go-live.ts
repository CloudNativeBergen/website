// Taking a draft edition live (#2308): the conference Worker's two steps,
// called by tenant-directory over the Editions entrypoint, and the way back.
// While an edition is a draft, Sanity holds the truth; once live, D1 does. Every
// step is safe to repeat. The copied row holds Slack invite URLs: never log it, return it or
// let it reach an error.
import { and, eq, getTableColumns, sql } from 'drizzle-orm'
import { createGraphQLError } from 'graphql-yoga'
import { planAllows, requirePlan, sellsTickets } from '@runkonf/tenancy'
import { mapBackfill, type SanityConference } from '../../scripts/backfill'
import { validate } from '../subgraph'
import { rawDb } from './db'
import { BINDING, dateOrder, type ConferencePatch } from './index'
import { QUERY, sanityClient, type ScheduledEnv } from './parity'
import { conferences } from './schema'

const GATE = 'conference.publish_ticketed'
const SANITY_TIMEOUT_MS = 10_000
// mapBackfill publishes a normal edition; going live is setPublished's.
const NOT_COPIED = ['conferenceId', 'orgId', 'published']

const rowOf = (orgId: string, conferenceId: string) =>
  and(eq(conferences.orgId, orgId), eq(conferences.conferenceId, conferenceId))

/** The org's own row. Read before Sanity, so a foreign id fetches nothing. */
async function stored(env: ScheduledEnv, orgId: string, conferenceId: string) {
  const row = await rawDb(env.DB).query.conferences.findFirst({
    where: rowOf(orgId, conferenceId),
  })
  // Said to people as it is (#2325): trying again does not help.
  if (!row)
    throw createGraphQLError(
      'this edition has no settings in the new database, so this change cannot be made; ask a platform operator to add them, then try again',
      {
        extensions: {
          code: 'BAD_USER_INPUT',
          reason: 'EDITION_NOT_REGISTERED',
        },
      },
    )
  return row
}

/** Whether the edition's row is published. */
export async function isPublished(
  env: ScheduledEnv,
  orgId: string,
  conferenceId: string,
): Promise<boolean> {
  return (await stored(env, orgId, conferenceId)).published
}

/** The Sanity document as the backfill maps it, minus the ids and `published`. */
async function fromSanity(
  env: ScheduledEnv,
  orgId: string,
  conferenceId: string,
): Promise<ConferencePatch> {
  const docs = await sanityClient(env, 'conference.go-live')
    .fetch<SanityConference[]>(
      QUERY,
      { ids: [conferenceId] },
      { signal: AbortSignal.timeout(SANITY_TIMEOUT_MS) },
    )
    // A client error can carry the request or the response.
    .catch(() => {
      throw new Error(`Sanity read failed for conference ${conferenceId}`)
    })
  const row = mapBackfill(docs, new Set([conferenceId])).rows[0]
  if (row?.org_id !== orgId)
    throw new Error(`no Sanity conference ${conferenceId} in this org`)
  const values = row as unknown as Record<string, unknown>
  return Object.fromEntries(
    Object.entries(getTableColumns(conferences))
      .filter(([key, c]) => c.name in values && !NOT_COPIED.includes(key))
      .map(([key, c]) => [
        key,
        values[c.name] === null ? null : c.mapFromDriverValue(values[c.name]),
      ]),
  )
}

/**
 * Copies a draft's settings from Sanity to its row, cleared ones included, and
 * leaves it unpublished, also when a stopped go-live had published it.
 * `lifecycle` is what the directory says now; anything but `draft` is refused,
 * so a repeat never overwrites edits made after go-live.
 *
 * The vendor event binding is platform-set (Conferences.update), so it is not
 * copied: `bindingMismatch` names the fields where Sanity and D1 differ.
 */
export async function prepareEdition(
  env: ScheduledEnv,
  orgId: string,
  conferenceId: string,
  lifecycle: string,
  plan: unknown,
): Promise<{ bindingMismatch: (typeof BINDING)[number][] }> {
  if (lifecycle !== 'draft')
    throw new Error(`conference ${conferenceId} is not a draft`)
  const row = await stored(env, orgId, conferenceId)
  const sanity = validate(await fromSanity(env, orgId, conferenceId))
  if (sanity.startDate && sanity.endDate && sanity.endDate < sanity.startDate)
    throw dateOrder()
  const patch = { ...sanity }
  for (const k of BINDING) delete patch[k]
  if (sellsTickets(sanity) || sellsTickets({ ...row, ...patch }))
    requirePlan(plan, GATE)
  const written = await rawDb(env.DB)
    .update(conferences)
    .set({ ...patch, published: false, updatedAt: new Date().toISOString() })
    .where(
      and(
        rowOf(orgId, conferenceId),
        // Unchanged since it was read: another go-live may have finished.
        eq(conferences.published, row.published),
        sql`${conferences.updatedAt} IS ${row.updatedAt}`,
      ),
    )
    .returning({ id: conferences.conferenceId })
    // Drizzle's error message lists every bound value.
    .catch(() => {
      throw new Error(`D1 write failed for conference ${conferenceId}`)
    })
  if (!written.length)
    throw new Error(`conference ${conferenceId} changed meanwhile; try again`)
  return { bindingMismatch: differing(sanity, row) }
}

const differing = (a: ConferencePatch, b: ConferencePatch) =>
  BINDING.filter((k) => (a[k] ?? null) !== (b[k] ?? null))

/** prepareEdition's `bindingMismatch` for a repeat, which copies nothing. */
export async function bindingMismatch(
  env: ScheduledEnv,
  orgId: string,
  conferenceId: string,
): Promise<(typeof BINDING)[number][]> {
  const row = await stored(env, orgId, conferenceId)
  return differing(await fromSanity(env, orgId, conferenceId), row)
}

/**
 * Refuses an edition without a row, and a plan that cannot publish what Sanity
 * says the edition sells.
 */
export async function requirePublishPlan(
  env: ScheduledEnv,
  orgId: string,
  conferenceId: string,
  plan: unknown,
): Promise<void> {
  await stored(env, orgId, conferenceId)
  if (
    !planAllows(plan, GATE) &&
    sellsTickets(await fromSanity(env, orgId, conferenceId))
  )
    requirePlan(plan, GATE)
}

/**
 * Publishes the row: the last step, once the directory says `live`. The plan
 * gate runs on a repeat too, and also sees a binding only Sanity has.
 */
export async function setPublished(
  env: ScheduledEnv,
  orgId: string,
  conferenceId: string,
  plan: unknown,
): Promise<void> {
  const row = await stored(env, orgId, conferenceId)
  if (sellsTickets(row)) requirePlan(plan, GATE)
  await requirePublishPlan(env, orgId, conferenceId, plan)
  if (row.published) return
  const written = await rawDb(env.DB)
    .update(conferences)
    .set({ published: true, updatedAt: new Date().toISOString() })
    .where(rowOf(orgId, conferenceId))
    .returning({ id: conferences.conferenceId })
  if (!written.length)
    throw new Error(`conference ${conferenceId} not found in this org`)
}

/**
 * Takes the row down, before the directory says `draft`. An edition without a
 * row, or already unpublished, is left as it is.
 */
export async function unpublish(
  env: ScheduledEnv,
  orgId: string,
  conferenceId: string,
): Promise<void> {
  await rawDb(env.DB)
    .update(conferences)
    .set({ published: false, updatedAt: new Date().toISOString() })
    .where(and(rowOf(orgId, conferenceId), eq(conferences.published, true)))
}
