/**
 * THE SHORT ADDRESS THAT MOVES.
 *
 * A tenant is addressed by two platform hosts, both a single label under
 * `PLATFORM_DOMAIN_SUFFIX` (see `@/lib/domain-verification/platform`):
 *
 *   `acme-2026.konf.run`  PERMANENT: this edition's own address, so archive
 *                         links keep resolving long after it is retired;
 *   `acme.konf.run`       the SHORT address of the org's latest LIVE edition,
 *                         which moves when a newer edition goes live.
 *
 * Creating an edition never touches the short address (#2119): the edition
 * already holding it keeps serving it until the next one goes live (#1990).
 * {@link planEditionPlatformHosts} therefore claims the dated host only, and
 * {@link takeAliasHost} makes the move, called by tenant-directory as part of
 * publishing an edition, just before it moves its own D1 alias row.
 *
 * `conference.domains[]` entries are a GLOBALLY UNIQUE routing claim, so the
 * move is one Sanity transaction: released from the previous holder and
 * claimed by the new one, or neither. Two rules apply to it:
 *
 *  - {@link shouldTakeLatestHost}: only an edition that starts LATER takes the
 *    address. Publishing a back-filled 2024 edition must not drag it backwards.
 *  - SAME ORG ONLY. A holder from another org is an anomaly, reported as a
 *    conflict and never transferred.
 *  - NEVER THE LAST ADDRESS. A holder that would be left without an address of
 *    its own keeps the short one, and the move is refused.
 */

import { lockDomains } from '@/lib/onboarding/provision'
import { revalidateTag } from 'next/cache'
import { conferenceTag, domainTag } from '@/lib/cache/tags'
import {
  derivePlatformHosts,
  shouldTakeLatestHost,
  syncDomainVerifications,
} from '@/lib/domain-verification'
import {
  isDevOnlyHost,
  isWildcardEntry,
} from '@/lib/domain-verification/challenge'
import { isPlatformZoneHost } from '@/lib/domain-verification/platform'
import { verifiedDomains } from '@/lib/domain-verification/routing'
import { clientReadUncached, clientWrite } from '@/lib/sanity/client'
import { domainEntriesOverlap, normalizeDomain } from './domains'
import { mergeConferences } from './merge'

/** One conference's hold on a platform host. */
interface HostHolder {
  _id: string
  organization?: { _ref: string } | null
  organizationId: string | null
  startDate: string | null
  domains: string[]
}

export interface EditionHostPlan {
  /** Platform hosts the NEW edition claims: its own dated one, or none. */
  claim: string[]
  /** A minted host this edition cannot have. Refuse. */
  conflict: string | null
}

const EMPTY_PLAN: EditionHostPlan = { claim: [], conflict: null }

/**
 * Which conferences currently hold either minted host. Keyed by hostname — a
 * global namespace — so this is deliberately not tenant-scoped.
 */
async function findHostHolders(hosts: string[]): Promise<HostHolder[]> {
  const rows = await clientReadUncached.fetch<HostHolder[] | null>(
    // groq-global: `domains[]` is a GLOBAL routing claim; the holder of a
    // hostname may be any tenant's conference, which is exactly what makes a
    // foreign holder worth detecting.
    `*[_type == "conference" && count(domains[@ in $hosts]) > 0]{
      _id,
      organization,
      "organizationId": organization._ref,
      "startDate": startDate,
      domains
    }`,
    { hosts },
  )
  return mergeConferences(rows ?? [])
}

/**
 * Decide the new edition's platform host. Never the bare one, even when no
 * conference in Sanity holds it: D1 may still route it to an older edition.
 *
 * Returns {@link EMPTY_PLAN} (mint nothing) when no host can be derived: no
 * platform zone, a reserved or unusable slug, no organization, no start year.
 * The caller refuses that when the edition has no other domain.
 */
export async function planEditionPlatformHosts(input: {
  orgSlug: string | null | undefined
  organizationId: string | null | undefined
  startDate: string | null | undefined
  /** Every `domains[]` entry claimed anywhere, for the overlap check. */
  claimedDomains: readonly string[]
}): Promise<EditionHostPlan> {
  const { orgSlug, organizationId, startDate } = input
  if (!orgSlug || !organizationId) return EMPTY_PLAN

  const derived = derivePlatformHosts(orgSlug, startDate)
  if (!derived.ok) return EMPTY_PLAN
  const { bare, dated } = derived.hosts
  if (dated === bare) return EMPTY_PLAN

  const holders = await findHostHolders([bare, dated])
  const holderOf = (host: string) =>
    holders.find((h) => h.domains.some((d) => normalizeDomain(d) === host)) ??
    null

  // The DATED host is permanent and belongs to this edition alone. Any holder,
  // even a sibling edition, means it is not ours to take.
  if (holderOf(dated) !== null) return { claim: [], conflict: dated }

  // The bare label is derived from a globally unique org slug, so a holder
  // from another organization is an anomaly. Refuse now, not at go-live.
  const bareHolder = holderOf(bare)
  if (bareHolder !== null && bareHolder.organizationId !== organizationId) {
    return { claim: [], conflict: bare }
  }

  // A wildcard claim could serve either host without holding it exactly; the
  // routing matcher is the authority on that, so it is consulted too.
  const overlapping = [bare, dated].find((host) =>
    input.claimedDomains.some(
      (entry) =>
        domainEntriesOverlap(normalizeDomain(entry), host) &&
        // The sibling's exact hold on the bare host is the normal case.
        !(
          host === bare &&
          bareHolder !== null &&
          normalizeDomain(entry) === bare
        ),
    ),
  )
  if (overlapping !== undefined) return { claim: [], conflict: overlapping }

  return { claim: [dated], conflict: null }
}

/**
 * Drop every cached answer for these editions, on each of their own hosts.
 * The rollout flags and a "not found" are cached per host, not per conference,
 * so the conference tag alone leaves them. Expired, not served stale: a save
 * made on a stale "flags off" would go to Sanity only.
 *
 * shortcut: a host served only by a wildcard entry has no tag to name here;
 * its flags last at most an hour. List such hosts if the API ever serves them.
 */
export function expireEditionHosts(
  editions: readonly { _id: string; domains: readonly string[] | null }[],
): void {
  const tags = editions.flatMap((e) => [
    ...(e.domains ?? []).map((d) => domainTag(normalizeDomain(d))),
    conferenceTag(e._id),
  ])
  for (const tag of new Set(tags)) revalidateTag(tag, { expire: 0 })
}

/**
 * {@link expireEditionHosts} for one edition of `organizationId`, read fresh.
 * For a lifecycle change that moves no address. False, and nothing dropped,
 * when the organization has no such edition.
 */
export async function refreshEditionHosts(input: {
  organizationId: string
  conferenceId: string
}): Promise<boolean> {
  const edition = await clientReadUncached.fetch<{
    _id: string
    domains: string[] | null
  } | null>(
    `*[_type == "conference" && !(_id in path("drafts.**")) && _id == $conferenceId && organization._ref == $organizationId][0]{ _id, domains }`,
    input,
  )
  if (!edition) return false
  expireEditionHosts([edition])
  return true
}

/**
 * Whether an edition left with `domains` can still be reached: one concrete
 * public host that routing serves. A wildcard names no address to go to.
 */
async function hasOwnAddress(domains: readonly string[]): Promise<boolean> {
  return (await verifiedDomains(domains)).some(
    (d) => !isWildcardEntry(d) && !isDevOnlyHost(d),
  )
}

export type TakeAliasResult =
  | { ok: true; moved: boolean }
  | {
      ok: false
      code:
        | 'not_an_edition'
        | 'domain_claimed'
        | 'platform_host_unavailable'
        | 'last_address'
    }

/**
 * Move the org's short address `host` to `conferenceId`, which is going live.
 * `incumbentId` is the edition D1 routes it to; Sanity may name another when
 * an earlier move stopped halfway, so the target must start later than both.
 * `moved: false` writes nothing. Safe to repeat: a target that already holds
 * the host answers `moved: true`, which is how a retry heals D1. Both answers
 * drop the caches, so a repeat after the D1 write clears what was cached
 * before it.
 */
export async function takeAliasHost(input: {
  organizationId: string
  conferenceId: string
  host: string
  incumbentId: string
}): Promise<TakeAliasResult> {
  const { organizationId, conferenceId, host, incumbentId } = input
  // The host comes from D1, so this is the site's zone being unset or another.
  if (!isPlatformZoneHost(host)) {
    return { ok: false, code: 'platform_host_unavailable' }
  }

  const rows = await clientReadUncached.fetch<
    (HostHolder & { _rev: string })[] | null
  >(
    // groq-global: `domains[]` is a GLOBAL routing claim; a foreign holder must
    // be seen to be refused.
    `*[_type == "conference" && !(_id in path("drafts.**")) && (_id in $ids || $host in domains)]{
      _id,
      _rev,
      organization,
      "organizationId": organization._ref,
      "startDate": startDate,
      "domains": coalesce(domains, [])
    }`,
    { ids: [conferenceId, incumbentId], host },
  )
  // Revisions and claims are Sanity's own; the D1 merge only settles the dates.
  const editions = (await mergeConferences(rows ?? [])).map((merged, i) => ({
    ...rows![i],
    startDate: merged.startDate,
  }))

  const target = editions.find((e) => e._id === conferenceId)
  if (!target || target.organizationId !== organizationId) {
    return { ok: false, code: 'not_an_edition' }
  }
  const others = editions.filter((e) => e._id !== conferenceId)
  const holders = others.filter((e) => e.domains.includes(host))
  if (holders.some((e) => e.organizationId !== organizationId)) {
    return { ok: false, code: 'domain_claimed' }
  }
  if (
    !others.every((e) => shouldTakeLatestHost(e.startDate, target.startDate))
  ) {
    expireEditionHosts([target])
    return { ok: true, moved: false }
  }
  for (const holder of holders) {
    if (
      !(await hasOwnAddress(
        holder.domains.filter((d) => normalizeDomain(d) !== host),
      ))
    ) {
      return { ok: false, code: 'last_address' }
    }
  }

  const claims = target.domains.includes(host)
  if (!claims || holders.length > 0) {
    // Released and claimed in one all-or-nothing transaction, on the revisions
    // the decision was made from, so two editions going live cannot interleave.
    let tx = clientWrite.transaction()
    // With no holder to revise, two editions would not collide: lock the host.
    if (holders.length === 0) tx = await lockDomains(tx, [host])
    for (const holder of holders) {
      tx = tx.patch(holder._id, (p) =>
        p.ifRevisionId(holder._rev).unset([`domains[@ == "${host}"]`]),
      )
    }
    if (!claims) {
      tx = tx.patch(target._id, (p) =>
        p
          .ifRevisionId(target._rev)
          .setIfMissing({ domains: [] })
          .prepend('domains', [host]),
      )
    }
    await tx.commit()
  }

  // Also on a repeat: a first call may have stopped after the commit, and
  // tenant-directory repeats it once D1 has moved to clear the cache.
  try {
    await syncDomainVerifications(conferenceId, [host], [], {
      allocatePlatformHosts: true,
    })
  } finally {
    // The address has moved whether or not the sync succeeded. Every tenant
    // shares the first tag, so that one is only marked stale.
    revalidateTag('content:conferences', 'default')
    expireEditionHosts([
      { ...target, domains: [host, ...target.domains] },
      ...others.filter((e) => e.organizationId === organizationId),
    ])
  }
  return { ok: true, moved: true }
}
