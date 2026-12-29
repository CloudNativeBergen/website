import 'server-only'
import type { Session } from 'next-auth'
import { cookies } from 'next/headers'
import { IDENTITY_SESSION_COOKIE } from '@/lib/auth/identity-cookie'
import { isSpeaker } from '@/lib/auth/identity-speaker'
import { clientReadUncached } from '@/lib/sanity/client'
import { requestDomain } from '@/lib/conference/request-domain'
import { runAfterResponse } from '@/server/runAfterResponse'
import {
  asksByOrgId,
  type OrgAuthority,
  orgAuthority,
  orgSwitched,
  switchedSince,
} from './identity-members'
import { resolveCurrentOrgId } from './organizer'

// Live organizer rights for the NextAuth lane (#1923). The login token carries
// `organizerOrgIds` and rolls for 30 days with the same claims, so a removed
// organizer would keep /admin. getAuthSession re-reads the rights here instead.
const TTL_MS = 60_000
// Owner decision: if Sanity is down, reuse the last successful read for up to
// 10 minutes, then fail closed. Kept apart from the memo so it never extends
// normal staleness.
const GRACE_MS = 10 * 60_000

// Same query as ORGANIZER_ORG_IDS_FIELD / the isOrganizer field in
// src/lib/speaker/sanity.ts, for one speaker.
const ORGS =
  '"organizerOrgIds": *[_type == "conference" && !(_id in path("drafts.**")) && $id in organizers[]._ref && defined(organization._ref)].organization._ref' // groq-global: must see every org this speaker organizes; projects only org refs.
const ANY =
  '"isOrganizer": count(*[_type == "conference" && !(_id in path("drafts.**")) && $id in organizers[]._ref]) > 0' // groq-global: platform-wide organizer bit, a boolean only.
const QUERY = `{ ${ORGS}, ${ANY} }`

type Rights = { organizerOrgIds: string[]; isOrganizer: boolean }

// ponytail: per-instance memo, same as identity-session. Revocation shows up
// within TTL_MS. Move to a shared cache if instances multiply.
const memo = new Map<string, { at: number; rights: Promise<Rights> }>()
const lastGood = new Map<string, { at: number; rights: Rights }>()

function rightsFor(id: string): Promise<Rights> {
  const hit = memo.get(id)
  if (hit && Date.now() - hit.at < TTL_MS) return hit.rights
  const rights = clientReadUncached.fetch<Rights>(QUERY, { id }).then((r) => ({
    organizerOrgIds: Array.from(
      new Set((r?.organizerOrgIds ?? []).filter(Boolean)),
    ),
    isOrganizer: r?.isOrganizer === true,
  }))
  rights.then(
    (r) => {
      if (lastGood.size > 1000) lastGood.clear()
      lastGood.set(id, { at: Date.now(), rights: r })
    },
    () => {},
  )
  if (memo.size > 1000) memo.clear()
  memo.set(id, { at: Date.now(), rights })
  // A failed read is not an answer: retry on the next request.
  // Only evict this promise, not a newer entry set meanwhile.
  rights.catch(() => {
    if (memo.get(id)?.rights === rights) memo.delete(id)
  })
  return rights
}

/**
 * Replace the token's organizer claims with the current ones. If the read fails,
 * reuse the last good read when under GRACE_MS old; otherwise fail closed.
 */
export async function withLiveOrganizerRights<S extends Session | null>(
  session: S,
): Promise<S> {
  const speaker = session?.speaker
  if (!session || !speaker?._id) return session
  let rights: Rights
  let shadowFor: ShadowFor | undefined
  try {
    rights = await rightsFor(speaker._id)
    shadowFor = { speakerId: speaker._id, konfSession: !!session.identity }
  } catch (error) {
    const good = lastGood.get(speaker._id)
    if (good && Date.now() - good.at < GRACE_MS) {
      console.warn(
        `[authz-grace] organizer refresh failed for speaker ${speaker._id}; using last good read`,
      )
      return {
        ...session,
        speaker: { ...speaker, ...(await identitySource(good.rights)) },
      }
    }
    console.error(
      `[authz-deny] organizer refresh failed for speaker ${speaker._id}; denying organizer rights:`,
      error instanceof Error ? error.message : error,
    )
    rights = { organizerOrgIds: [], isOrganizer: false }
  }
  return {
    ...session,
    speaker: { ...speaker, ...(await identitySource(rights, shadowFor)) },
  }
}

// When this host was last read as not switched, and for which org, for an
// identity outage (#2101).
const lastUnswitched = new Map<string, { at: number; orgId: string }>()

/** What identity says while Sanity decides; null = it could not be read. */
type Shadow = { orgId: string; identity: OrgAuthority | null }

/**
 * Who to compare. `konfSession`: identitySession() made this session from the
 * request's Konf cookie, the one `orgAuthority` asks with, so the role is this
 * speaker's. Any other session names its speaker apart from that cookie.
 */
type ShadowFor = { speakerId: string; konfSession: boolean }

type Source =
  | { source: 'sanity'; shadow?: Shadow }
  | { source: 'identity'; admin: boolean; signedIn: boolean }
  | { source: 'unknown' }

/**
 * Who owns an org's roles, in a development or preview build. Such a build
 * never grants an identity role, so a switched org has no organizer there.
 * There is no grace: only a current "not switched" leaves the org to Sanity.
 */
async function sourceByOrgId(orgId: string | null): Promise<Source> {
  try {
    if (!orgId) throw new Error('the request org is unresolved')
    return (await orgSwitched(orgId))
      ? { source: 'identity', admin: false, signedIn: true }
      : { source: 'sanity' }
  } catch (error) {
    console.error(
      `[authz-deny] member source unreadable for org ${orgId}:`,
      error instanceof Error ? error.message : error,
    )
    return { source: 'unknown' }
  }
}

/** The Sanity claims that count in such a build: orgs known not switched. */
async function unswitchedOnly(rights: Rights): Promise<Rights> {
  // Unresolved request org: nothing to ask about it, so no claim counts.
  if (!(await resolveCurrentOrgId()))
    return { organizerOrgIds: [], isOrganizer: false }
  const sources = await Promise.all(rights.organizerOrgIds.map(sourceByOrgId))
  const organizerOrgIds = rights.organizerOrgIds.filter(
    (_, i) => sources[i].source === 'sanity',
  )
  return { organizerOrgIds, isOrganizer: organizerOrgIds.length > 0 }
}

/**
 * Who owns the request org's roles. Every reader of that question comes
 * through here. An unreadable gateway is 'unknown', unless this host was read
 * as unswitched within GRACE_MS and nobody has been told "switched" since, for
 * the host or its org, on this instance. 'sanity' also when the environment
 * has no gateway. The answer is for the org the directory holds the host for. If
 * Sanity serves the host for another org, that is 'unknown' too: it says
 * nothing about the org whose roles are asked for.
 */
async function readSource(host: string): Promise<Source> {
  if (asksByOrgId()) return sourceByOrgId(await resolveCurrentOrgId())
  try {
    const a = await orgAuthority(host)
    if (!a) return { source: 'sanity' }
    const orgId = await resolveCurrentOrgId()
    if (orgId && orgId !== a.orgId) lastUnswitched.delete(host)
    if (orgId !== a.orgId)
      throw new Error(
        orgId
          ? `the directory holds the host for ${a.orgId}, Sanity for ${orgId}`
          : 'the request org is unresolved',
      )
    if (a.identitySource) {
      return { source: 'identity', admin: a.admin, signedIn: a.signedIn }
    }
    // A remembered answer older than a seen switch: no grace, no comparison.
    if (switchedSince(a.askedAt, host, a.orgId)) return { source: 'sanity' }
    if (lastUnswitched.size > 1000) lastUnswitched.clear()
    lastUnswitched.set(host, { at: Date.now(), orgId: a.orgId })
    return { source: 'sanity', shadow: { orgId: a.orgId, identity: a } }
  } catch (error) {
    const seen = lastUnswitched.get(host)
    if (
      seen &&
      Date.now() - seen.at < GRACE_MS &&
      !switchedSince(seen.at, host, seen.orgId)
    )
      return { source: 'sanity', shadow: { orgId: seen.orgId, identity: null } }
    console.error(
      `[authz-deny] identity member source unreadable for ${host}:`,
      error instanceof Error ? error.message : error,
    )
    return { source: 'unknown' }
  }
}

/**
 * The member source of the request org, for what may edit organizers. Only
 * 'sanity' may write `organizers[]`; treat 'unknown' as read-only.
 */
export async function requestMemberSource(): Promise<Source['source']> {
  const host = await requestDomain().catch(() => '')
  return (await readSource(host)).source
}

const SHADOW_REPEAT_MS = 60 * 60_000
// Keys may hold a session token: never log them.
const shadowLogged = new Map<string, number>()

/** The Konf session token of this request; undefined also if unreadable. */
async function konfToken(): Promise<string | undefined> {
  try {
    return (await cookies()).get(IDENTITY_SESSION_COOKIE)?.value
  } catch {
    return undefined
  }
}

/**
 * Shadow mode (#2108): logs what a switch to identity would change for this
 * speaker in the request org. Only logs; Sanity's answer stands. Ids only.
 * Never throws. A role counts only when the Konf session is this speaker's;
 * that is looked up after the response, so the request does not wait for it.
 */
async function logShadow(
  { speakerId, konfSession }: ShadowFor,
  rights: Rights,
  { orgId, identity }: Shadow,
): Promise<void> {
  const organizer = rights.organizerOrgIds.includes(orgId)
  if (!organizer && !identity?.admin) return
  let outcome: string
  let compared = false
  if (!identity || identity.roleUnknown) outcome = 'unknown'
  else if (!identity.signedIn) outcome = 'no_konf_sign_in'
  else {
    compared = true
    if (identity.admin) outcome = organizer ? 'match' : 'identity_only'
    else outcome = 'sanity_only'
  }
  // Read here: a server component may not read cookies after the response.
  const token = compared ? await konfToken() : undefined

  // Per outcome, so a changed one is logged at once. Per session where a role
  // was compared, so a new sign-in is checked again. Set before the lookup, so
  // parallel requests share one.
  const key = `${speakerId} ${orgId} ${outcome} ${token ?? ''}`
  if (Date.now() - (shadowLogged.get(key) ?? -Infinity) < SHADOW_REPEAT_MS)
    return
  if (shadowLogged.size > 1000) shadowLogged.clear()
  shadowLogged.set(key, Date.now())

  const log = (outcome: string) => {
    const mismatch = outcome === 'sanity_only' || outcome === 'identity_only'
    const event = `authz.shadow.${mismatch ? 'mismatch' : 'compared'}`
    const line = JSON.stringify({ event, outcome, orgId, speakerId })
    if (mismatch) console.warn(line)
    else console.log(line)
  }
  if (!compared || konfSession) return log(outcome)
  if (!token) return log('unknown')
  runAfterResponse(async () => {
    try {
      log((await isSpeaker(token, speakerId)) ? outcome : 'person_not_matched')
    } catch {
      log('unknown')
    }
  })
}

/**
 * Phase 1b (#2101): when identity owns the request org's roles, the org is in
 * organizerOrgIds only if identity says owner or admin; Sanity organizers[]
 * no longer counts for it. In production other orgs are untouched. If identity cannot be read, the request org is withheld (fail
 * closed). If the org itself cannot be resolved, there is nothing to withhold
 * by id, so every org is: a later read in the same request may succeed, and
 * would then find the Sanity claim. `shadowFor` is who to compare,
 * given only when `rights` is a successful Sanity read.
 */
async function identitySource(
  rights: Rights,
  shadowFor?: ShadowFor,
): Promise<Rights & { adminDenyReason?: 'unavailable' | 'konf_sign_in' }> {
  let host: string
  try {
    host = await requestDomain()
  } catch {
    return rights // outside a request: no request org to decide for
  }
  if (!host) return rights
  // No claim to withhold and no Konf sign-in to grant one: nothing to ask.
  if (
    !rights.isOrganizer &&
    !rights.organizerOrgIds.length &&
    !(await cookies()).get(IDENTITY_SESSION_COOKIE)?.value
  )
    return rights
  const a = await readSource(host)
  if (asksByOrgId()) rights = await unswitchedOnly(rights)
  if (a.source === 'sanity') {
    if (shadowFor && a.shadow) await logShadow(shadowFor, rights, a.shadow)
    return rights
  }
  const orgId = await resolveCurrentOrgId()
  const others = orgId ? rights.organizerOrgIds.filter((o) => o !== orgId) : []
  if (a.source === 'identity' && a.admin && orgId)
    return { organizerOrgIds: [...others, orgId], isOrganizer: true }
  const adminDenyReason =
    a.source === 'unknown'
      ? 'unavailable'
      : a.signedIn
        ? undefined
        : 'konf_sign_in'
  return {
    organizerOrgIds: others,
    isOrganizer: others.length > 0,
    ...(adminDenyReason && { adminDenyReason }),
  }
}

/** Test hook. */
export function clearOrganizerRightsMemo(): void {
  memo.clear()
  lastGood.clear()
  lastUnswitched.clear()
  shadowLogged.clear()
}
