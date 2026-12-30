/**
 * Keeps `domainVerification` documents in step with `conference.domains[]`.
 *
 * Called by every mutation that CLAIMS or RELEASES a domain — `updateDomains`,
 * `createEdition` and tenant onboarding — so a claim always has a record and a
 * released claim always loses its standing. Without the release half, a domain
 * removed from `domains[]` would keep its `verified` record and stay on the
 * redirect allowlist forever: a stale destination nobody is even routing any
 * more, which is precisely the dangling-DNS shape #683 is about.
 */

import { normalizeDomain } from '@/lib/conference/domains'
import { isDevOnlyHost, isWildcardEntry } from './challenge'
import { isPlatformZoneHost, isReservedPlatformWildcard } from './platform'
import {
  ensureDomainVerification,
  listDomainVerificationsForConference,
  notePlatformHostRelease,
  readDomainLists,
  revokeDomainVerification,
  writeRecordToD1,
} from './sanity'
import {
  domainVerificationSource,
  readConferenceDomainVerifications,
} from './source'
import { workshopSignInStanding } from './sign-in-standing'
import {
  isWorkshopsEnabledForConference,
  type WorkshopConference,
} from '@/lib/features/workshops'
import type { DomainVerificationRecord } from './types'
import { toDomainVerificationView, type DomainVerificationView } from './view'

/** What a release left behind. Nothing did when both are empty/false. */
export interface DomainReleaseResult {
  /** Removed hosts that are, or may be, still active. */
  active: string[]
  /** The records could not be read, so nothing is known about other hosts. */
  unchecked: boolean
}

/** The host D1 keys an entry by: no port, no trailing dot. */
const hostKey = (entry: string) =>
  normalizeDomain(entry).replace(/\.?(:\d+)?$/, '')

/**
 * Ensure a record for every entry in `domains` and, when `removed` (the list
 * before the save) names any host, revoke the ones this conference no longer
 * lists, with those an earlier save left behind. A caller that only adds hosts
 * passes none, and `domains` may then be just the added ones.
 *
 * `allocatePlatformHosts` is the platform's GRANT of a subdomain of its own zone
 * to this conference and belongs to the tenant-provisioning path alone
 * (`provisionOrganization`). Left off — the default, and what every
 * tenant-facing mutation passes — an unallocated host under the platform suffix
 * simply gets no record, which fails closed.
 *
 * Never throws: a verification bookkeeping failure must not roll back the domain
 * mutation that triggered it. A MISSING record fails CLOSED downstream (unrouted
 * under enforcement, never allowlisted) and is repaired by the next admin
 * re-check or backfill run, so that half is only logged. A host that was NOT
 * revoked fails open, so the result names it and the caller must pass it on.
 */
export async function syncDomainVerifications(
  conferenceId: string,
  domains: readonly string[],
  removed?: readonly string[],
  options: { allocatePlatformHosts?: boolean } = {},
): Promise<DomainReleaseResult> {
  const claimed = new Set(domains.map(normalizeDomain).filter(Boolean))
  try {
    for (const hostname of claimed) {
      await ensureDomainVerification(hostname, conferenceId, {
        allocatePlatformHost: options.allocatePlatformHosts === true,
      })
    }
  } catch (error) {
    console.error(
      `[domain-verification] failed to sync records for conference ${conferenceId}:`,
      error,
    )
  }
  return removed?.length
    ? releaseDomains(conferenceId, [...claimed], removed)
    : { active: [], unchecked: false }
}

/**
 * Revoke, in both stores, the unlisted hosts this conference holds and once had:
 * those `removed` names, and those with a Sanity record, which an earlier
 * attempt left behind. A D1 row alone is not enough. The tenant-directory
 * backfill gives an edition platform hosts that were never on its list, and they
 * serve it. So a removed host with a D1 row only gets a revoked Sanity record
 * before D1 is written, and the next save knows it from the others.
 *
 * What is listed comes from Sanity, not from the caller, whose list may be out of
 * date by now. It is read AFTER the records each time: a host is stored on the
 * list before it gets its record, so a record seen here has its claim seen too.
 * A host another conference lists is skipped: a short address moves in Sanity
 * before D1, so the D1 row can still name this conference.
 */
async function releaseDomains(
  conferenceId: string,
  domains: readonly string[],
  removed: readonly string[],
): Promise<DomainReleaseResult> {
  const kept = new Set(domains.map(hostKey))
  const gone = new Set(
    removed.map(hostKey).filter((host) => host && !kept.has(host)),
  )
  const active = new Set<string>()
  const log = (what: string, error?: unknown) =>
    console.error(
      `[domain-verification] ${what} for conference ${conferenceId}:`,
      error,
    )

  try {
    const readLists = async () => {
      const lists = await readDomainLists(conferenceId)
      const listed = new Set(lists.own.map(hostKey))
      const others = new Set(lists.others.map(hostKey))
      return {
        listed,
        /** Hosts of this org, to call the gateway from. */
        callers: [...lists.own, ...lists.siblings],
        released: (record: DomainVerificationRecord) =>
          record.conferenceId === conferenceId &&
          record.status !== 'revoked' &&
          !listed.has(hostKey(record.hostname)) &&
          !others.has(hostKey(record.hostname)),
      }
    }

    const stored = await listDomainVerificationsForConference(conferenceId)
    const recorded = new Set(stored.map((r) => hostKey(r.hostname)))
    const { released } = await readLists()
    for (const { hostname } of stored.filter(released)) {
      try {
        await revokeDomainVerification(hostname, conferenceId)
      } catch (error) {
        log(`failed to revoke ${hostname}`, error)
        active.add(hostKey(hostname))
      }
    }

    // D1 is what the site reads, so it is checked rather than assumed: the copy
    // made by the revocation above is best-effort.
    if (domainVerificationSource() === 'd1') {
      const unsure = new Set<string>()
      const rows = await readConferenceDomainVerifications(conferenceId)
      const { listed, callers, released } = await readLists()
      for (const record of rows) {
        const host = hostKey(record.hostname)
        const release =
          released(record) && (gone.has(host) || recorded.has(host))
        // The allocation outlives a release, so listing the host again restores
        // it, as `ensureDomainVerification` does from a Sanity record.
        const restore =
          record.conferenceId === conferenceId &&
          record.status === 'revoked' &&
          record.method === 'platform-owned' &&
          listed.has(host)
        if (!release && !restore) continue
        // Platform hosts only: a record of a custom host would keep others from
        // claiming it, and a listed custom host always has one already.
        if (
          release &&
          record.method === 'platform-owned' &&
          !recorded.has(host)
        )
          await notePlatformHostRelease(host, conferenceId, record.token)
        const next = release
          ? { ...record, status: 'revoked' as const }
          : {
              ...record,
              status: 'verified' as const,
              consecutiveFailures: 0,
              consecutiveSoftFailures: 0,
              firstFailureAt: null,
              lastError: null,
            }
        try {
          const written = await writeRecordToD1(
            { ...next, conferenceId },
            // First a platform row's own host: it belongs to the org that holds
            // the row, also when it was the conference's only platform host.
            record.method === 'platform-owned' ? [host, ...callers] : callers,
          )
          // Left alone: moved meanwhile, or claimed through the API, which only
          // the API can release. The latter matters if it was removed here.
          if (release && !written && gone.has(host)) unsure.add(host)
        } catch (error) {
          log(`failed to write ${host} to D1`, error)
          if (release) unsure.add(host)
        }
      }
      if (unsure.size > 0) {
        // Read again: a timeout may have landed, and a refused row have moved.
        let still = unsure
        try {
          const now = await readConferenceDomainVerifications(conferenceId)
          const lists = await readLists()
          still = new Set(
            now.filter(lists.released).map((r) => hostKey(r.hostname)),
          )
        } catch (error) {
          log('failed to read the released domains back', error)
        }
        for (const host of unsure) if (still.has(host)) active.add(host)
      }
    }
    return { active: [...active], unchecked: false }
  } catch (error) {
    log('failed to check released domains', error)
    return { active: [...new Set([...gone, ...active])], unchecked: true }
  }
}

/**
 * The subset of `domains` that sits inside the platform's own zone WITHOUT an
 * allocation to `conferenceId` — i.e. the entries a tenant-facing mutation must
 * refuse.
 *
 * This is the entitlement guard, and it belongs at the WRITE path: `domains[]`
 * is a globally unique routing claim, so letting an organizer save
 * `some-other-tenant.<suffix>` does not merely fail to verify — it permanently
 * blocks the rightful tenant from ever being given that hostname. Rejecting the
 * payload keeps the claim itself from being made.
 *
 * Reads this conference's own records through `./source`, live: the per-host
 * read is cached, and a stale hit would pass an allocation that has moved. A
 * failed read throws, so an outage refuses the save instead of guessing.
 *
 * Wildcard domains under the platform suffix are reserved: no record allocates
 * one. An entry already in `held`, the conference's stored list, is kept so that
 * unrelated changes to the list still save.
 *
 * Hosts outside the platform zone are never returned: custom domains are none of
 * this function's business and keep proving themselves by DNS-TXT.
 */
export async function findUnallocatedPlatformDomains(
  conferenceId: string,
  domains: readonly string[],
  held: readonly string[] = [],
): Promise<string[]> {
  const kept = new Set(held.map(normalizeDomain))
  const reserved = domains
    .map(normalizeDomain)
    .filter((entry) => isReservedPlatformWildcard(entry) && !kept.has(entry))

  // A port or trailing dot does not take a host out of the zone. No allocation
  // is ever spelled that way, so such an entry is refused below.
  const inZone = domains
    .map(normalizeDomain)
    .filter((entry) => isPlatformZoneHost(entry.replace(/\.?(:\d+)?$/, '')))
  if (inZone.length === 0) return reserved

  // The allocation is the record the PLATFORM wrote, naming this conference.
  // A `dns-txt` record — however verified — is not an allocation, and one
  // naming another conference is emphatically not.
  const allocated = new Set(
    (await readConferenceDomainVerifications(conferenceId))
      .filter(
        (record) =>
          record.method === 'platform-owned' &&
          record.conferenceId === conferenceId,
      )
      .map((record) => normalizeDomain(record.hostname)),
  )
  return [...reserved, ...inZone.filter((hostname) => !allocated.has(hostname))]
}

/**
 * The admin view of one conference's claims, driven by `domains[]` rather than
 * by the verification documents: a claim with NO record must still be listed
 * (as unverified). Hiding it would make the most dangerous state — claimed but
 * unproven — the one state the operator cannot see.
 *
 * A record whose holder is a different conference is treated as absent, so a
 * hostname another tenant now owns can never leak its token into this tenant's
 * settings page.
 *
 * With `workshops` on, each host also carries where it stands for the workshop
 * portal's sign-in (#1298), from the same single read; a local dev entry and a
 * wildcard never sign in and carry nothing.
 */
export async function listDomainVerificationViews(
  conferenceId: string,
  domains: readonly string[],
  {
    workshops = false,
    now = new Date(),
  }: {
    workshops?: boolean
    now?: Date
  } = {},
): Promise<DomainVerificationView[]> {
  const records = await readConferenceDomainVerifications(conferenceId)
  const byHost = new Map(records.map((r) => [normalizeDomain(r.hostname), r]))
  return domains
    .map(normalizeDomain)
    .filter(Boolean)
    .map((hostname) => {
      const record = byHost.get(hostname) ?? null
      const signIn =
        workshops && !isDevOnlyHost(hostname) && !isWildcardEntry(hostname)
          ? workshopSignInStanding(record, now)
          : null
      return toDomainVerificationView(hostname, record, now, signIn)
    })
}

/**
 * {@link listDomainVerificationViews} for a conference, with workshops decided
 * by its own gate (#1298): the one call the settings page, the domain router
 * and system status make, so all three show the same hosts the same way.
 */
export async function listConferenceDomainViews(
  conference: WorkshopConference & {
    _id: string
    domains?: readonly string[] | null
  },
): Promise<DomainVerificationView[]> {
  return listDomainVerificationViews(conference._id, conference.domains ?? [], {
    workshops: await isWorkshopsEnabledForConference(conference),
  })
}
