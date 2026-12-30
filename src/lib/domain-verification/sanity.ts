/**
 * Persistence for `domainVerification` documents.
 *
 * ALWAYS reads through `clientReadUncached`. A CDN-cached read is exactly the
 * kind of staleness that would keep a withdrawn proof alive on the redirect
 * allowlist, so verification state is never served from a cache — not Sanity's,
 * and no `'use cache'` wrapper on top either.
 */

import { clientReadUncached, clientWrite } from '@/lib/sanity/client'
import { createReference } from '@/lib/sanity/helpers'
import { normalizeDomain } from '@/lib/conference/domains'
import { mergeConference } from '@/lib/conference/merge'
import {
  domainVerificationId,
  generateVerificationToken,
  isDevOnlyHost,
  isWildcardEntry,
} from './challenge'
import { isPlatformZoneHost } from './platform'
import { findOutboundOrigin } from '@/lib/conference/baseUrl'
import { KonfApiError, konfApiUrl } from '@/lib/konf-api/client'
import { GRANDFATHER_GRACE_DAYS } from './policy'
import type {
  ClaimingConference,
  DomainClaim,
  DomainVerificationMethod,
  DomainVerificationPatch,
  DomainVerificationRecord,
} from './types'

const FIELDS = `
  _id,
  hostname,
  "conferenceId": conference._ref,
  token,
  "status": coalesce(status, "pending"),
  "method": coalesce(method, "dns-txt"),
  "graceUntil": graceUntil,
  "verifiedAt": verifiedAt,
  "lastSuccessAt": lastSuccessAt,
  "lastCheckedAt": lastCheckedAt,
  "firstFailureAt": firstFailureAt,
  "consecutiveFailures": coalesce(consecutiveFailures, 0),
  "consecutiveSoftFailures": coalesce(consecutiveSoftFailures, 0),
  "lastError": lastError`

const PROJECTION = `{${FIELDS}}`

type RawRecord = Omit<
  DomainVerificationRecord,
  | 'conferenceId'
  | 'graceUntil'
  | 'verifiedAt'
  | 'lastSuccessAt'
  | 'lastCheckedAt'
  | 'firstFailureAt'
  | 'lastError'
> & {
  conferenceId?: string | null
  graceUntil?: string | null
  verifiedAt?: string | null
  lastSuccessAt?: string | null
  lastCheckedAt?: string | null
  firstFailureAt?: string | null
  lastError?: string | null
}

function hydrate(raw: RawRecord): DomainVerificationRecord {
  return {
    ...raw,
    conferenceId: raw.conferenceId ?? null,
    graceUntil: raw.graceUntil ?? null,
    verifiedAt: raw.verifiedAt ?? null,
    lastSuccessAt: raw.lastSuccessAt ?? null,
    lastCheckedAt: raw.lastCheckedAt ?? null,
    firstFailureAt: raw.firstFailureAt ?? null,
    lastError: raw.lastError ?? null,
  }
}

/** One hostname's record, or `null` when the hostname was never claimed. */
export async function getDomainVerification(
  hostname: string,
): Promise<DomainVerificationRecord | null> {
  const raw = await clientReadUncached.fetch<RawRecord | null>(
    // groq-global: hostnames are a GLOBAL namespace — one record per hostname, addressed by deterministic id.
    `*[_type == "domainVerification" && _id == $id][0] ${PROJECTION}`,
    { id: domainVerificationId(normalizeDomain(hostname)) },
  )
  return raw ? hydrate(raw) : null
}

/**
 * Every live verification record, for the sweep. The exclusion is written as
 * `!(status in [...])` rather than `status != "revoked"` on purpose: GROQ
 * comparisons against a MISSING field yield null (falsy), so `!=` would silently
 * skip any record whose `status` was never written.
 */
export async function listAllDomainVerifications(): Promise<
  DomainVerificationRecord[]
> {
  const rows = await clientReadUncached.fetch<RawRecord[] | null>(
    // groq-global: the sweep re-proves EVERY tenant's claims in one pass — domain ownership is a platform-wide invariant.
    `*[_type == "domainVerification" && !(status in ["revoked"])] | order(hostname asc) ${PROJECTION}`,
  )
  return (rows ?? []).map(hydrate)
}

/** The records for one conference's claims, for the admin surface. */
export async function listDomainVerificationsForConference(
  conferenceId: string,
): Promise<DomainVerificationRecord[]> {
  const rows = await clientReadUncached.fetch<RawRecord[] | null>(
    // groq-global: keyed by an explicit, server-resolved conference id (the document type carries no organization field).
    `*[_type == "domainVerification" && conference._ref == $conferenceId] | order(hostname asc) ${PROJECTION}`,
    { conferenceId },
  )
  return (rows ?? []).map(hydrate)
}

/**
 * Who lists which host right now, for a release: this conference's stored list,
 * what every other conference lists, and the lists of the same organization's
 * other conferences. Read fresh, because a list can change, or a short address
 * move to another edition, while a release runs. Only published documents claim
 * a host. Throws when this conference is not among them: the answer is then
 * incomplete, and cannot say what is unlisted.
 */
export async function readDomainLists(conferenceId: string): Promise<{
  own: string[]
  others: string[]
  siblings: string[]
}> {
  const id = conferenceId.replace(/^drafts\./, '')
  const all =
    (await clientReadUncached.fetch<
      { _id: string; org: string | null; domains: string[] }[] | null
    >(
      // groq-global: hostnames are a GLOBAL namespace; the lists only decide which of this conference's own hosts are released.
      `*[_type == "conference" && defined(domains)]{_id, "org": organization._ref, domains}`,
    )) ?? []
  const own = all.find((c) => c._id === id)
  if (!own) throw new Error(`no stored domain list for conference ${id}`)
  const rest = all.filter(
    (c) => c._id !== id && !/^(drafts|versions)\./.test(c._id),
  )
  return {
    own: own.domains,
    others: rest.flatMap((c) => c.domains),
    siblings: rest
      .filter((c) => own.org && c.org === own.org)
      .flatMap((c) => c.domains),
  }
}

/**
 * Speaker ids to alert when a conference's domain proof breaks — its
 * `organizers[]`, which is the canonical organiser set for /admin access.
 */
export async function getConferenceAlertTargets(
  conferenceId: string,
): Promise<string[]> {
  const ids = await clientReadUncached.fetch<string[] | null>(
    // groq-global: keyed by an explicit conference id read off a verification record, never from client input.
    `*[_type == "conference" && _id == $conferenceId][0].organizers[]._ref`,
    { conferenceId },
  )
  return ids ?? []
}

/**
 * Every record that could plausibly be on the redirect allowlist. Kept as a
 * GROQ prefilter only — {@link isAllowlistEligible} in `policy.ts` is the
 * authority, exactly as `domainEntriesOverlap` is for the routing matcher.
 *
 * `platform-owned` is listed explicitly even though those records are also
 * `verified`: the prefilter must not depend on the reconciliation having run.
 * A platform host whose record has not been reconciled yet still carries
 * `dns-txt`/`pending` and is missed here — deliberately, since the miss fails
 * CLOSED (one bounced sign-in) and is repaired by the next admin list, sweep or
 * claim.
 */
export async function listAllowlistCandidates(): Promise<
  DomainVerificationRecord[]
> {
  const rows = await clientReadUncached.fetch<RawRecord[] | null>(
    // groq-global: the OAuth redirect allowlist spans every tenant by design.
    `*[_type == "domainVerification" && (status == "verified" || method in ["grandfathered", "platform-owned"])] ${PROJECTION}`,
  )
  return (rows ?? []).map(hydrate)
}

/**
 * Create the record for a newly claimed hostname if it does not exist, and
 * RESET it when the holder changed.
 *
 * The reset is a security requirement, not housekeeping: if conference A
 * released `example.com` and conference B claims it, B must not inherit A's
 * proof — B has to publish its own TXT record with a token it has never seen
 * before. The old token is discarded in the same patch.
 *
 * ALLOCATION IS EXPLICIT. A host inside the platform's own zone is minted
 * `platform-owned`/`verified` ONLY when the caller passes
 * `allocatePlatformHost` — which only the platform's tenant-provisioning path
 * does. Every other caller (`updateDomains`, `createEdition`, the admin card's
 * self-heal) writes NOTHING for such a host unless an allocation already exists
 * for THIS conference. That is the whole entitlement control: were the hostname
 * alone to decide, any organizer who can type `some-other-tenant.<suffix>` into
 * their settings would mint themselves a permanent, unprovable grant to it.
 *
 * Leaving the record absent fails closed — unrouted under enforcement, never
 * allowlisted — and the mutations reject such a payload outright, so this is
 * defence in depth rather than the only line.
 */
export async function ensureDomainVerification(
  hostname: string,
  conferenceId: string,
  options: {
    method?: DomainVerificationMethod
    /** Platform-provisioning ONLY: grant this in-zone host to `conferenceId`. */
    allocatePlatformHost?: boolean
    now?: Date
  } = {},
): Promise<void> {
  const host = normalizeDomain(hostname)
  const _id = domainVerificationId(host)
  const inPlatformZone = isPlatformZoneHost(host)
  const now = options.now ?? new Date()
  const nowIso = now.toISOString()

  const existing = await clientReadUncached.fetch<RawRecord | null>(
    // groq-global: hostnames are a GLOBAL namespace — one record per hostname, addressed by deterministic id.
    `*[_type == "domainVerification" && _id == $id][0] ${PROJECTION}`,
    { id: _id },
  )

  // An allocation this conference already holds. Recognised so a tenant that
  // releases and re-adds its own platform subdomain is restored without a
  // support ticket — but note it is keyed on the STORED allocation, so it can
  // never manufacture one that was not granted.
  const holdsAllocation =
    existing?.method === 'platform-owned' &&
    existing.conferenceId === conferenceId
  const platformOwned =
    inPlatformZone && (options.allocatePlatformHost === true || holdsAllocation)
  if (inPlatformZone && !platformOwned) {
    // NO IMPLICIT ALLOCATION. Write nothing at all: a record here would either
    // grant the standing outright or promise the tenant a DNS challenge they
    // cannot answer.
    return
  }

  const method: DomainVerificationMethod = platformOwned
    ? 'platform-owned'
    : (options.method ?? 'dns-txt')
  const grandfathered = method === 'grandfathered'

  const grandfatherFields: Record<string, string> = grandfathered
    ? {
        graceUntil: new Date(
          now.getTime() + GRANDFATHER_GRACE_DAYS * 24 * 60 * 60 * 1000,
        ).toISOString(),
        verifiedAt: nowIso,
        lastSuccessAt: nowIso,
      }
    : {}
  // Note the absence of `graceUntil`: a platform-owned record is PERMANENT, not
  // a time-boxed exemption like `grandfathered`.
  const platformFields: Record<string, string> = platformOwned
    ? { verifiedAt: nowIso, lastSuccessAt: nowIso }
    : {}
  const initialStatus = grandfathered || platformOwned ? 'verified' : 'pending'

  if (!existing) {
    await clientWrite.createIfNotExists({
      _type: 'domainVerification',
      _id,
      hostname: host,
      conference: createReference(conferenceId),
      token: generateVerificationToken(),
      status: initialStatus,
      method,
      consecutiveFailures: 0,
      consecutiveSoftFailures: 0,
      ...grandfatherFields,
      ...platformFields,
    })
    await mirrorToD1(_id)
    return
  }

  const sameHolder = existing.conferenceId === conferenceId
  if (sameHolder && existing.status !== 'revoked') {
    // One exception to "leave an existing record alone": the platform is
    // ALLOCATING a host this conference already claims under an ordinary
    // (or grandfathered) record, so the record has to be upgraded in place.
    // Gated on the explicit allocation — `holdsAllocation` cannot reach here,
    // since it implies the method is already `platform-owned`.
    if (options.allocatePlatformHost === true && platformOwned) {
      await clientWrite
        .patch(_id)
        .set({
          status: 'verified',
          method,
          consecutiveFailures: 0,
          consecutiveSoftFailures: 0,
          verifiedAt: existing.verifiedAt ?? nowIso,
          lastSuccessAt: nowIso,
        })
        .unset(['graceUntil', 'firstFailureAt', 'lastError'])
        .commit()
      await mirrorToD1(_id)
    }
    return
  }

  // Different holder, or the same holder re-claiming a released hostname:
  // start from zero. The `unset` clears the whole timing history so a stale
  // `lastSuccessAt` cannot make the new claim look already proven.
  await clientWrite
    .patch(_id)
    .set({
      hostname: host,
      conference: createReference(conferenceId),
      token: sameHolder ? existing.token : generateVerificationToken(),
      status: initialStatus,
      method,
      consecutiveFailures: 0,
      consecutiveSoftFailures: 0,
      ...grandfatherFields,
      ...platformFields,
    })
    .unset(
      grandfathered
        ? ['firstFailureAt', 'lastError']
        : platformOwned
          ? ['graceUntil', 'firstFailureAt', 'lastError']
          : [
              'graceUntil',
              'verifiedAt',
              'lastSuccessAt',
              'lastCheckedAt',
              'firstFailureAt',
              'lastError',
            ],
    )
    .commit()
  await mirrorToD1(_id)
}

/**
 * Mark a hostname's record revoked because the conference released the claim.
 * Revocation is immediate and unconditional — the redirect allowlist must lose
 * the host the instant it stops being claimed, with no grace at all.
 *
 * Guarded on the holder: a hostname some OTHER conference has since claimed is
 * left alone, so a late/duplicated release can never knock out the new holder.
 */
export async function revokeDomainVerification(
  hostname: string,
  conferenceId: string,
): Promise<void> {
  const _id = domainVerificationId(normalizeDomain(hostname))
  const existing = await clientReadUncached.fetch<RawRecord | null>(
    // groq-global: hostnames are a GLOBAL namespace — one record per hostname, addressed by deterministic id.
    `*[_type == "domainVerification" && _id == $id][0] ${PROJECTION}`,
    { id: _id },
  )
  if (!existing || existing.conferenceId !== conferenceId) return
  await clientWrite.patch(_id).set({ status: 'revoked' }).commit()
  await mirrorToD1(_id)
}

/**
 * Record in Sanity that a conference released a platform host only D1 knows, so
 * that a later save still finds it if the D1 write fails. The caller read the
 * allocation from the conference's own D1 row: this grants nothing. A record that
 * exists is left alone, whoever holds it, and `ensureDomainVerification` gives
 * the host back when it is listed again or allocated to another conference.
 */
export async function notePlatformHostRelease(
  hostname: string,
  conferenceId: string,
  token: string,
): Promise<void> {
  await clientWrite.createIfNotExists({
    _type: 'domainVerification',
    _id: domainVerificationId(hostname),
    hostname,
    conference: createReference(conferenceId),
    token: token || generateVerificationToken(),
    status: 'revoked',
    method: 'platform-owned',
    consecutiveFailures: 0,
    consecutiveSoftFailures: 0,
  })
}

/**
 * Persist one check's write-back. `null` in the patch means "clear the field",
 * so it becomes an `unset` rather than a stored null — otherwise a cleared
 * `firstFailureAt` would still parse as a date on the read side.
 */
export async function patchDomainVerification(
  id: string,
  patch: DomainVerificationPatch,
): Promise<void> {
  const set: Record<string, unknown> = {}
  const unset: string[] = []
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) unset.push(key)
    else set[key] = value
  }
  if (Object.keys(set).length === 0 && unset.length === 0) return
  let tx = clientWrite.patch(id)
  if (Object.keys(set).length > 0) tx = tx.set(set)
  if (unset.length > 0) tx = tx.unset(unset)
  await tx.commit()
  await mirrorToD1(id)
}

/**
 * One host's record TOGETHER WITH the conference it points at, in one read:
 * what the destination check (`./destination`) decides from. Whatever its
 * standing; the check applies the policy.
 */
export async function getDomainClaim(id: string): Promise<DomainClaim | null> {
  const raw = await clientReadUncached.fetch<
    (RawRecord & { conference?: ClaimingConference | null }) | null
  >(
    // groq-global: one record by deterministic id, for a host that was shape-checked and is passed as a parameter (hostnames are a global namespace); the conference is the one that record points at.
    `*[_type == "domainVerification" && _id == $id][0] {${FIELDS},
      "conference": conference->{ _id, organization, ticketingProvider, domains }
    }`,
    { id },
  )
  if (!raw) return null
  const { conference, ...record } = raw
  return {
    record: hydrate(record),
    // The vendor from D1 when flagged (#2080).
    conference: conference ? await mergeConference(conference) : null,
  }
}

/**
 * The conference a D1 verification row points at, as `getDomainClaim` reads
 * it (#2207 phase 6: the row moved to D1, the conference did not).
 */
export async function getClaimingConference(
  conferenceId: string,
): Promise<ClaimingConference | null> {
  return clientReadUncached.fetch<ClaimingConference | null>(
    // groq-global: one conference by the id a verification row names, never from client input.
    `*[_type == "conference" && _id == $conferenceId][0]{ _id, organization, ticketingProvider, domains }`,
    { conferenceId },
  )
}

/**
 * #2207 phase 5, dual write: after a Sanity write, copy the record as it now
 * stands onto tenant-directory D1 (`mirrorDomainVerification`). Sanity stays
 * authoritative until phase 6, so this is BEST-EFFORT like the notification
 * hub: it never throws, and a failure is only logged. Drift is caught by
 * `mise run domains:import -- production --verify`.
 *
 * A release does not stop here: `syncDomainVerifications` checks afterwards that
 * D1 has let go of the host, and tells its caller when it has not.
 */
async function mirrorToD1(id: string): Promise<void> {
  try {
    // No gateway (preview), or no site key: the call could only be refused.
    if (!konfApiUrl() || !process.env.KONF_SITE_SIGNING_KEY) return
    const raw = await clientReadUncached.fetch<
      (RawRecord & { domains?: string[] | null }) | null
    >(
      // groq-global: one record by deterministic id (hostnames are a global namespace), with the domains of the conference it points at.
      `*[_type == "domainVerification" && _id == $id][0] {${FIELDS}, "domains": conference->domains}`,
      { id },
    )
    if (!raw?.conferenceId) return
    const { domains, ...rest } = raw
    const record = hydrate(rest)
    if (isWildcardEntry(record.hostname) || isDevOnlyHost(record.hostname))
      return
    await writeRecordToD1(
      { ...record, conferenceId: raw.conferenceId },
      domains,
    )
  } catch (error) {
    console.error(`[domain-verification] D1 mirror failed for ${id}:`, error)
  }
}

/**
 * Write one record onto its D1 row. The gateway names the org from the host the
 * call comes from, and refuses a host it does not route: one of a draft edition,
 * or one the API holds as unverified. So `domains`, all hosts of the record's
 * own org, are tried in turn, platform hosts first (D1 mints them verified). A
 * host of another org is refused too. False when D1 left the row alone; throws
 * when no host was accepted, and at once when the gateway did not answer.
 */
export async function writeRecordToD1(
  record: DomainVerificationRecord & { conferenceId: string },
  domains: readonly string[] | null | undefined,
): Promise<boolean> {
  const isPlatform = (d: string) => isPlatformZoneHost(normalizeDomain(d))
  const all = domains ?? []
  const hosts = new Set(
    [...all.filter(isPlatform), ...all.filter((d) => !isPlatform(d))]
      .map((d) => findOutboundOrigin({ domains: [d] }))
      .filter((origin) => origin !== null)
      .map((origin) => new URL(origin).host),
  )
  const { mirrorDomainVerificationViaApi } =
    await import('@/lib/konf-api/conference-write')
  let refusal: unknown = new Error('the conference has no host to call from')
  for (const host of hosts) {
    try {
      return await mirrorDomainVerificationViaApi(host, record)
    } catch (error) {
      if (!(error instanceof KonfApiError)) throw error
      refusal = error
    }
  }
  throw refusal
}
