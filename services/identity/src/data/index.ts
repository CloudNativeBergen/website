// Public data layer. Exports functions and the auth instance, never the raw handle.
import { and, count, eq, gt, lt, sql, type AnyColumn } from 'drizzle-orm'
import { platformBatch, type Envelope } from '@runkonf/tenancy'
import { rawDb } from './db'
import {
  account,
  auditEvent,
  invitation,
  member,
  organization,
  user,
  verification,
} from './schema'

export { createAuth, type AuthEnv } from './auth'
export { openInvitationFor } from './invitations'
import type { AuthEnv } from './auth'
import { purgeAuditEvents } from './audit-retention'
import { createMembers } from './members'
export { MemberError, type MemberRole } from './members'
import { syncMembers } from './member-sync'
import { syncSpeakers, type SpeakerSyncEnv } from './speaker-sync'
import {
  identityRoleSource,
  isIdentitySource,
  memberSyncStatus,
  setMemberSource,
} from './job-status'
import { createPushSubscriptions } from './push-subscriptions'
import { createSpeakerProfiles } from './speaker-profiles'
import { seedDemoInvitation, seedDemoUser } from './seed-users'

/** What the gateway needs per request to mint an envelope. */
export interface Principal {
  /** null when the user is not a member of the Organization. */
  orgRole: string | null
  /** Entitles Platform context. */
  platformOperator: boolean
}

export interface DataEnv extends SpeakerSyncEnv, AuthEnv {
  DB: D1Database
  /** konf-tenant-directory over a service binding: verified origins (#688). */
  DIRECTORY: Fetcher
}

const TENANT_QUERY =
  'query ($host: String!) { tenantByHost(host: $host) { hostname } }'

/** Member and pending-invite counts of one Organization (#2142). */
export type OrgCounts = { members: number; pendingInvites: number }

export function createData(env: DataEnv) {
  const db = rawDb(env.DB)
  let orgCounts: ((id: string) => Promise<OrgCounts | undefined>) | undefined
  return {
    /**
     * Operator lane only (platformBatch refuses anything else): counts for
     * a page of orgs in two grouped queries. The ids go in as one JSON
     * parameter: D1 caps bound parameters at 100 (#2018).
     */
    orgCounts: (envelope: Envelope | null) =>
      (orgCounts ??= platformBatch<OrgCounts>(
        envelope,
        'operator organization counts (#2142)',
        async (ids) => {
          const inPage = (c: AnyColumn) =>
            sql`${c} IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`
          const [members, invites] = await Promise.all([
            db
              .select({ id: member.organizationId, n: count() })
              .from(member)
              .where(inPage(member.organizationId))
              .groupBy(member.organizationId),
            db
              .select({ id: invitation.organizationId, n: count() })
              .from(invitation)
              .where(
                and(
                  inPage(invitation.organizationId),
                  eq(invitation.status, 'pending'),
                  gt(invitation.expiresAt, new Date()),
                ),
              )
              .groupBy(invitation.organizationId),
          ])
          const m = new Map(members.map((r) => [r.id, r.n]))
          const i = new Map(invites.map((r) => [r.id, r.n]))
          return new Map(
            ids.map((id) => [
              id,
              { members: m.get(id) ?? 0, pendingInvites: i.get(id) ?? 0 },
            ]),
          )
        },
      )),
    memberSyncStatus: () => memberSyncStatus(env.DB),
    /** Whether identity owns the org's roles (#2101). */
    isIdentitySource: (orgId: string) => isIdentitySource(env.DB, orgId),
    /** The same for an org the caller names; null when identity does not hold it. */
    identityRoleSource: (orgId: string) => identityRoleSource(env.DB, orgId),
    /** Operator switch (#2101). Returns a refusal reason, or null. */
    setMemberSource: (
      orgId: string,
      identity: boolean,
      actorId: string,
      accepted?: readonly string[],
    ) => setMemberSource(env.DB, orgId, identity, actorId, accepted),
    /**
     * Grants missing organizer memberships from Sanity (cron, #1907). Audit log
     * retention (#2330) rides the same hourly run, whether or not the sync fails.
     */
    syncMembers: () => syncMembers(env).finally(() => purgeAuditEvents(env.DB)),
    /** The scheduled speaker copy (#2022). Nothing reads what it writes yet. */
    syncSpeakers: () => syncSpeakers(env),
    /** Membership writes for the subgraph (#1923): member and operator paths. */
    members: () => createMembers(env),
    /** Web push subscriptions (kontroll#61). */
    pushSubscriptions: () => createPushSubscriptions(env.DB),
    /** Global speaker profiles (#2093). */
    speakerProfiles: () => createSpeakerProfiles(env.DB),
    /** Demo seed users (#2150); the subgraph checks the envelope first. */
    seedDemoUser: (
      actorId: string,
      orgId: string,
      input: Parameters<typeof seedDemoUser>[3],
    ) => seedDemoUser(env.DB, actorId, orgId, input),
    seedDemoInvitation: (
      actorId: string,
      orgId: string,
      input: Parameters<typeof seedDemoInvitation>[3],
    ) => seedDemoInvitation(env.DB, actorId, orgId, input),
    /**
     * True only for an exact `https://<host>` origin (no path, port or
     * userinfo) whose host the directory holds as verified for an active
     * Organization. The anonymous lookup hides everything else.
     */
    async isVerifiedOrigin(origin: string): Promise<boolean> {
      let url: URL
      try {
        url = new URL(origin)
      } catch {
        return false
      }
      if (origin !== `https://${url.hostname}`) return false
      const res = await env.DIRECTORY.fetch(
        'https://tenant-directory.internal/graphql',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            query: TENANT_QUERY,
            variables: { host: url.hostname },
          }),
        },
      )
      if (!res.ok) return false
      const { data } = (await res.json()) as {
        data?: { tenantByHost: { hostname: string } | null }
      }
      return data?.tenantByHost?.hostname === url.hostname
    },
    /** The user holding a provider account, for the session upgrade. */
    async userIdForAccount(providerId: string, accountId: string) {
      const [row] = await db
        .select({ userId: account.userId })
        .from(account)
        .where(
          and(
            eq(account.providerId, providerId),
            eq(account.accountId, accountId),
          ),
        )
        .limit(1)
      return row?.userId
    },
    /** Stores a handoff record under a hashed key. */
    async putHandoff(key: string, value: string, expiresAt: Date) {
      // Unredeemed handoffs and abandoned sign-ins would otherwise pile up.
      await db
        .delete(verification)
        .where(lt(verification.expiresAt, new Date()))
      await db
        .insert(verification)
        .values({ id: crypto.randomUUID(), identifier: key, value, expiresAt })
    },
    /** Handoff audit row: ids, origin and match type only. */
    async audit(
      action:
        'handoff.exchange' | 'session.upgrade' | 'operator.cli_token.mint',
      userId: string,
      origin: string,
      detail?: string,
    ) {
      await db.insert(auditEvent).values({ action, userId, origin, detail })
    },
    /**
     * Deletes and returns in one statement, so two concurrent redemptions
     * cannot both read the record (single use).
     */
    async takeHandoff(key: string) {
      const [row] = await db
        .delete(verification)
        .where(eq(verification.identifier, key))
        .returning({
          value: verification.value,
          expiresAt: verification.expiresAt,
        })
      return row ?? null
    },
    /**
     * Tenant-directory owns org ids. Idempotent on id; a slug taken by
     * another id still fails (UNIQUE).
     */
    /** `name` is tenant-directory's display name (#2136); invitation emails show it. */
    async ensureOrganization(
      id: string,
      slug: string,
      name?: string,
    ): Promise<void> {
      const q = db.insert(organization).values({ id, slug, name: name || slug })
      await (name
        ? q.onConflictDoUpdate({ target: organization.id, set: { name } })
        : q.onConflictDoNothing({ target: organization.id }))
    },
    /**
     * Self-serve sign-up (#2163): the org, the caller's owner membership and
     * the `org.signup` audit row in ONE batch, so membership is readable on
     * the next request and never lands without its audit. Ids only; the
     * invite code itself never reaches identity.
     */
    async signupOwner(
      orgId: string,
      slug: string,
      name: string,
      userId: string,
      codeId: string,
    ): Promise<void> {
      await db.batch([
        // A plain insert: an existing org fails the whole batch, so sign-up
        // never adds an owner to someone else's org.
        db.insert(organization).values({ id: orgId, slug, name }),
        db.insert(member).values({
          id: crypto.randomUUID(),
          organizationId: orgId,
          userId,
          role: 'owner',
        }),
        db.insert(auditEvent).values({
          action: 'org.signup',
          userId,
          detail: JSON.stringify({ orgId, codeId }),
        }),
      ])
    },
    /** Whether `userId` owns `orgId`: settles a sign-up whose reply was lost. */
    async isOwner(orgId: string, userId: string): Promise<boolean> {
      const [row] = await db
        .select({ id: member.id })
        .from(member)
        .where(
          and(
            eq(member.organizationId, orgId),
            eq(member.userId, userId),
            eq(member.role, 'owner'),
          ),
        )
        .limit(1)
      return !!row
    },
    /**
     * Kontroll (an operator origin) admits platform operators, members of at
     * least one organization (#1956), and anyone whose email GitHub or LinkedIn
     * verified; only a provider sign-in sets `emailVerified`. Admission grants
     * no role: the gateway looks membership up per request. A demo seed user
     * never gets in, whatever its rows say (#2150).
     */
    async mayUseOperatorOrigin(userId: string): Promise<boolean> {
      const [row] = await db
        .select({
          op: user.platformOperator,
          verified: user.emailVerified,
          m: member.id,
        })
        .from(user)
        .leftJoin(member, eq(member.userId, user.id))
        .where(and(eq(user.id, userId), eq(user.isSeed, false)))
        .limit(1)
      return !!row && (row.op || row.verified || row.m !== null)
    },
    /**
     * The orgs `userId` is a member of, with the role there (#2036). A pending
     * invitation is no member row.
     */
    memberships: (userId: string) =>
      db
        .select({ orgId: member.organizationId, role: member.role })
        .from(member)
        .where(eq(member.userId, userId))
        .orderBy(member.organizationId),
    /** Live membership; null for an unknown user. */
    async principal(userId: string, orgId: string): Promise<Principal | null> {
      const [row] = await db
        .select({
          platformOperator: user.platformOperator,
          orgRole: member.role,
        })
        .from(user)
        .leftJoin(
          member,
          and(eq(member.userId, user.id), eq(member.organizationId, orgId)),
        )
        .where(eq(user.id, userId))
        .limit(1)
      return row
        ? { orgRole: row.orgRole, platformOperator: row.platformOperator }
        : null
    },
  }
}
