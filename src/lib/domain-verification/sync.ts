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
import { ensureDomainVerification, revokeDomainVerification } from './sanity'
import { readConferenceDomainVerifications } from './source'
import { workshopSignInStanding } from './sign-in-standing'
import {
  isWorkshopsEnabledForConference,
  type WorkshopConference,
} from '@/lib/features/workshops'
import { toDomainVerificationView, type DomainVerificationView } from './view'

/**
 * Ensure a record for every entry in `domains`, and revoke the ones in
 * `removed` that are no longer claimed.
 *
 * `allocatePlatformHosts` is the platform's GRANT of a subdomain of its own zone
 * to this conference and belongs to the tenant-provisioning path alone
 * (`provisionOrganization`). Left off — the default, and what every
 * tenant-facing mutation passes — an unallocated host under the platform suffix
 * simply gets no record, which fails closed.
 *
 * BEST-EFFORT, like the notification hub: a verification bookkeeping failure
 * must never roll back the domain mutation that triggered it. A missing record
 * fails CLOSED downstream (unrouted under enforcement, never allowlisted) and is
 * repaired by the next admin re-check or backfill run, so swallowing the error
 * cannot silently grant anything.
 */
export async function syncDomainVerifications(
  conferenceId: string,
  domains: readonly string[],
  removed: readonly string[] = [],
  options: { allocatePlatformHosts?: boolean } = {},
): Promise<void> {
  const claimed = new Set(domains.map(normalizeDomain).filter(Boolean))
  try {
    for (const hostname of claimed) {
      await ensureDomainVerification(hostname, conferenceId, {
        allocatePlatformHost: options.allocatePlatformHosts === true,
      })
    }
    for (const hostname of removed.map(normalizeDomain).filter(Boolean)) {
      if (claimed.has(hostname)) continue
      await revokeDomainVerification(hostname, conferenceId)
    }
  } catch (error) {
    console.error(
      `[domain-verification] failed to sync records for conference ${conferenceId}:`,
      error,
    )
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
