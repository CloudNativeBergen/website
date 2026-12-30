import { TRPCError } from '@trpc/server'
import { groq } from 'next-sanity'
import { clientReadUncached } from '@/lib/sanity/client'
import type { MergeBlockReason } from '@/lib/speaker/duplicates'
import { resolveConferenceId, resolveOrganizationId } from './trpc'
import { getConferenceForCurrentDomain } from '@/lib/conference/sanity'
import { getGalleryImageTenant } from '@/lib/gallery/sanity'
import {
  getPreviousEditions,
  type GalleryEdition,
} from '@/lib/gallery/editions'

/**
 * OWNERSHIP CHECKS FOR CLIENT-SUPPLIED DOCUMENT IDS (#730).
 *
 * Every admin mutation that takes a document `_id` from CLIENT INPUT must prove,
 * before it patches or deletes anything, that the document (a) exists, (b) is
 * the TYPE the endpoint claims to manage, and (c) belongs to the REQUEST's
 * tenant. Without that, `adminProcedure` only proves the caller is an organizer
 * of *some* org — the id itself is unvalidated, and Sanity's `patch`/`delete`
 * happily rewrite any document in the shared dataset regardless of type. An
 * organizer of tenant A could retitle or delete tenant B's `conference`.
 *
 * This generalises `getGalleryImageTenant` + `requireImageInConference` (#728),
 * which solved the same problem for one type. The tenancy dimensions differ per
 * document type, so {@link getDocumentTenant} projects all of them in one read
 * and the guards decide:
 *
 *   - `organization._ref`            — topic, staff, sponsor, message, …
 *   - `conference->organization._ref` — schedule, imageGallery, review, …
 *   - `organizations[]._ref`          — speaker (a person may belong to several
 *                                       tenants; see {@link requireSpeakerInCurrentOrg})
 *
 * FAIL CLOSED, always: an unresolvable request org, a missing document, a type
 * mismatch, a document with NO tenant key, or a failed read all refuse. A
 * refusal is `NOT_FOUND` — the caller is not entitled to learn that an id it
 * does not own exists.
 *
 * DO NOT TRY TO MEMOIZE THESE READS WITH React `cache()`. Every caller of this
 * module is a tRPC router or an `app/api` route handler (there is not one Server
 * Component among them), and React's request memoization is only installed for a
 * React render — a route handler has no async dispatcher, so `cache()` there
 * silently degrades to a plain call. Measured on this repo at Next 16.3 /
 * React 19.2 with a probe route calling one `cache()`d function twice: two
 * invocations in a route handler, one in a Server Component. It would be
 * harmless (it cannot leak across requests because it never memoizes at all) and
 * equally pointless. `'use cache'` DOES work in a route handler — and must never
 * be used here: it persists ACROSS requests and tenants, which for an ownership
 * read is precisely the bug the guards exist to prevent.
 *
 * The org side already costs nothing: `requireCurrentOrgId` resolves through
 * `getConferenceForCurrentDomain`, whose read is `'use cache'`d for hours, so
 * calling it alongside a document guard does not add a Sanity request.
 *
 * SCOPE OF THE MODEL. These guards sit on the tRPC waist, and the model assumes
 * the waist is the only writer. Sanity Studio bypasses every one of them by
 * construction — it holds its own credential and talks to the dataset directly.
 * That is accepted, not overlooked: Studio access is a separate grant, not
 * something an organizer role confers. It does mean "organizer of tenant A" and
 * "has Studio access" are different privilege levels, and anything that hands
 * out the latter is outside what this file can defend. Cron routes, webhooks and
 * `'use server'` actions ARE in scope and must use these guards; see
 * `src/server/tenancy.speakerRefs.test.ts`, which pins the reference-write set.
 */

/** The tenancy dimensions of an arbitrary document, as read by id. */
export interface DocumentTenant {
  /** The document's `_type`. Never trusted from the client. */
  type: string | null
  /** Direct owner (`organization._ref`). */
  orgId: string | null
  /** The document's conference (`conference._ref`), when it hangs off one. */
  conferenceId: string | null
  /** Owner reached through the document's conference. */
  conferenceOrgId: string | null
  /** Membership list (`organizations[]._ref`) — speakers only. */
  memberOrgIds: string[]
}

/**
 * Resolve the tenancy of a CLIENT-SUPPLIED document id, or `null` when the
 * document does not exist. A by-id read whose only purpose is to be compared
 * with the request's tenant before a mutation is permitted.
 *
 * FAILS CLOSED on a read error: an unknown tenant must never authorize a write.
 */
export async function getDocumentTenant(
  id: string,
): Promise<DocumentTenant | null> {
  if (!id) return null
  try {
    // groq-global: resolves the tenant OF a client-supplied id so the caller can
    // compare it against the request's tenant (an ownership check, not a
    // listing). Scoping this query would defeat its purpose — it must be able to
    // see a foreign document in order to REFUSE it.
    const query = groq`*[_id == $id][0]{
      _type,
      "orgId": organization._ref,
      "conferenceId": coalesce(conference._ref, sponsorForConference->conference._ref),
      "conferenceOrgId": coalesce(conference->organization._ref, sponsorForConference->conference->organization._ref),
      "memberOrgIds": coalesce(organizations, [])[]._ref
    }`
    const doc = await clientReadUncached.fetch<{
      _type?: string | null
      orgId?: string | null
      conferenceId?: string | null
      conferenceOrgId?: string | null
      memberOrgIds?: (string | null)[] | null
    } | null>(query, { id }, { cache: 'no-store' })
    if (!doc) return null
    return {
      type: doc._type ?? null,
      orgId: doc.orgId ?? null,
      conferenceId: doc.conferenceId ?? null,
      conferenceOrgId: doc.conferenceOrgId ?? null,
      memberOrgIds: (doc.memberOrgIds ?? []).filter(
        (ref): ref is string => typeof ref === 'string' && ref.length > 0,
      ),
    }
  } catch {
    // FAIL CLOSED: treat an unreadable document as one we do not own.
    return null
  }
}

/**
 * The REQUEST's organization id, or NOT_FOUND. `resolveOrganizationId` returns
 * `null` for an unresolvable host; no ownership decision may be made from that.
 */
export async function requireCurrentOrgId(): Promise<string> {
  const orgId = await resolveOrganizationId()
  if (!orgId) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Could not resolve organization from domain',
    })
  }
  return orgId
}

/**
 * The words of a guard's refusal. Deliberately says "for this request" rather
 * than naming a dimension: it serves org-scoped AND conference-scoped guards,
 * and a conference-scoped refusal that blames the organization sends whoever
 * reads the log looking at the wrong boundary. Exported so a caller refusing
 * a missing id after the guard gives the identical answer.
 */
export function notFoundMessage(expectedType: string): string {
  return `No ${expectedType} with that id for this request`
}

/** A refusal that never confirms whether the foreign id exists. */
function notFound(expectedType: string): TRPCError {
  return new TRPCError({
    code: 'NOT_FOUND',
    message: notFoundMessage(expectedType),
  })
}

/**
 * Assert that a client-supplied id names an EXISTING document of `expectedType`
 * that belongs to the REQUEST's organization, and return that org id.
 *
 * Ownership is satisfied by either tenancy dimension: the document's own
 * `organization` ref, or the organization of the conference it hangs off. A
 * document carrying NEITHER is refused — an unowned document belongs to no
 * tenant, so no tenant may mutate it (this is the same posture #728 took for
 * conference-less gallery images, and it matches the already-strict staff and
 * gallery READ scoping, which never surface org-less rows either).
 *
 * Speakers are deliberately NOT handled here — they are shared across tenants
 * and have their own rule. Use {@link requireSpeakerInCurrentOrg}.
 */
export async function requireDocumentInCurrentOrg(
  id: string,
  expectedType: string,
): Promise<string> {
  const orgId = await requireCurrentOrgId()
  const tenant = await getDocumentTenant(id)
  if (!tenant || tenant.type !== expectedType) throw notFound(expectedType)
  const owner = tenant.orgId ?? tenant.conferenceOrgId
  if (!owner || owner !== orgId) throw notFound(expectedType)
  return orgId
}

/**
 * The tighter, CONFERENCE-level form of {@link requireDocumentInCurrentOrg}, for
 * documents that hang off a conference and whose sibling endpoints already scope
 * that way (`schedule.delete`, `getSponsorForCurrentConference`,
 * `requireImageInConference`). Use it where an edition boundary is meaningful;
 * use the org form where an organizer legitimately works across their editions.
 *
 * FAILS CLOSED identically: unresolvable conference, missing document, wrong
 * type, or a document with no conference all refuse.
 */
export async function requireDocumentInCurrentConference(
  id: string,
  expectedType: string,
): Promise<string> {
  const conferenceId = await resolveConferenceId()
  const tenant = await getDocumentTenant(id)
  if (!tenant || tenant.type !== expectedType) throw notFound(expectedType)
  if (!tenant.conferenceId || tenant.conferenceId !== conferenceId) {
    throw notFound(expectedType)
  }
  return conferenceId
}

/**
 * A gallery image an organizer may READ from this host (#1191): one of the
 * current conference's, or one of the organization's PREVIOUS editions' (as
 * `getPreviousEditions` resolves them — never from client input). The tenant
 * read IS the ownership check: no image content is fetched before it. Another
 * organization's image, a future sibling's, and a missing id all refuse with
 * the same NOT_FOUND. Returns the image's own conference id, so the caller can
 * scope its by-id read to it.
 */
export async function requireGalleryImageReadable(
  imageId: string,
): Promise<{ conferenceId: string }> {
  const conference = await requireCurrentConference()
  const tenant = await getGalleryImageTenant(imageId)
  if (!tenant?.conferenceId) throw notFound('imageGallery')
  if (tenant.conferenceId === conference._id) {
    return { conferenceId: conference._id }
  }
  const orgId = conference.organization?._ref
  if (!orgId || tenant.orgId !== orgId) throw notFound('imageGallery')
  const { previous } = await browsableGalleryEditions(conference)
  if (!previous.some((edition) => edition._id === tenant.conferenceId)) {
    throw notFound('imageGallery')
  }
  return { conferenceId: tenant.conferenceId }
}

/**
 * The request's conference DOCUMENT, or NOT_FOUND on an unresolvable host.
 * The tenant is resolved the one sanctioned way (`resolveConferenceId`); the
 * document read after it is the same request-cached read, for the fields the
 * gallery edition selector needs (start date, organization).
 */
export async function requireCurrentConference() {
  const conferenceId = await resolveConferenceId()
  const { conference, error } = await getConferenceForCurrentDomain({
    includeTicketSetup: true,
  })
  if (error || conference?._id !== conferenceId) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Could not resolve conference from domain',
    })
  }
  return conference
}

/**
 * The gallery editions an organizer of `conference`'s host may browse
 * (#1191): its organization id and the organization's PREVIOUS editions, as
 * the server resolves them. A conference without an organization has none.
 */
export async function browsableGalleryEditions(
  conference: Awaited<ReturnType<typeof requireCurrentConference>>,
): Promise<{ orgId: string | null; previous: GalleryEdition[] }> {
  const orgId = conference.organization?._ref ?? null
  const previous = orgId ? await getPreviousEditions(orgId, conference) : []
  return { orgId, previous }
}

/**
 * The PLURAL form, for bulk mutations that take a list of ids. Refuses the WHOLE
 * batch unless EVERY id is an existing `expectedType` in the request's
 * conference — a partial apply would silently perform the cross-tenant half of
 * the request while reporting success.
 */
export async function requireDocumentsInCurrentConference(
  ids: string[],
  expectedType: string,
): Promise<string> {
  const conferenceId = await resolveConferenceId()
  if (ids.length === 0) return conferenceId
  let owned = 0
  try {
    // groq-global-scoped: the tenant predicate IS `conference._ref ==
    // $conferenceId`; it counts how many of the SUPPLIED ids are ours.
    owned =
      (await clientReadUncached.fetch<number>(
        groq`count(*[_id in $ids && _type == $expectedType && conference._ref == $conferenceId])`,
        { ids, expectedType, conferenceId },
        { cache: 'no-store' },
      )) ?? 0
  } catch {
    // FAIL CLOSED: an unreadable probe authorizes nothing.
    owned = -1
  }
  if (owned !== new Set(ids).size) throw notFound(expectedType)
  return conferenceId
}

/** A failed read, as opposed to a proven tie to another organization. */
export const SPEAKER_EXCLUSIVITY_UNVERIFIED =
  'Could not verify that this speaker belongs only to this organization. ' +
  'Try again.'

/**
 * SPEAKER ownership, which is membership rather than exclusivity: the same human
 * can belong to several tenants, so a speaker is on this org's admin surface
 * when they are an explicit member (`organizations[]._ref`) OR, as the
 * pre-044-backfill fallback, they have a talk at one of the org's conferences.
 * These are exactly the terms of `SPEAKER_ORG_FILTER` in
 * `src/lib/speaker/sanity.ts`, which decides which speakers the admin lists show
 * — so this guard admits precisely the set the organizer can already see and
 * refuses everything else.
 *
 * PARTICIPATION IS ONLY SAFE BECAUSE IT IS NO LONGER CLIENT-WRITABLE. The
 * participation arm is a predicate the caller could otherwise satisfy on demand:
 * write a foreign speaker's id into your own talk's `speakers[]` and you "own"
 * them. Every write that puts a speaker id into a reference field now goes
 * through {@link requireSpeakersInCurrentOrg} first, so participation can only
 * be created for a speaker the caller ALREADY had standing over — and a
 * PARTICIPATION-CREATING write (`talk.speakers[]`) may only reference the
 * ownership set itself, never the wider organizer set (see
 * `includeOrganizerStanding`). Do not add a new speaker-reference write without
 * that guard — see `src/server/tenancy.speakerRefs.test.ts`, which pins the set
 * of files allowed to write a speaker reference and fails when a new one
 * appears.
 *
 * `requireExclusive` additionally refuses a speaker ANOTHER org also has
 * standing over. Deleting or merging a shared person is destructive to that
 * other tenant even though this one legitimately has standing. Exclusivity is
 * computed over the SAME dimensions as ownership (membership ∪ participation):
 * checking only membership left the pre-backfill population — a speaker with a
 * talk at B but no B membership — mergeable and deletable by A.
 *
 * IT IS NOT ONLY FOR DESTRUCTIVE OPS (#742). A write that changes WHO A
 * DOCUMENT IS needs the same standing as one that removes it. `speaker.admin.
 * updateEmail` sets the display `email`, which `findSpeakersByEmails` accepts
 * as a login match key, so ordinary standing there would mean "an organizer of
 * any tenant this person has ever signed into may become them". Ordinary
 * standing is deliberately wide — `ensureSpeakerOrgMembership` stamps the
 * current org on every login — and wide is right for administering a person,
 * wrong for re-pointing their identity.
 */
export async function requireSpeakerInCurrentOrg(
  id: string,
  opts: { requireExclusive?: boolean } = {},
): Promise<string> {
  const orgId = await requireCurrentOrgId()
  const tenant = await getDocumentTenant(id)
  if (!tenant || tenant.type !== 'speaker') throw notFound('speaker')

  const isMember = tenant.memberOrgIds.includes(orgId)
  // The participation set is needed whenever membership does not settle
  // ownership, and ALWAYS for exclusivity (which must see OTHER orgs' talks).
  const needParticipation = !isMember || opts.requireExclusive === true
  const participationOrgIds = needParticipation
    ? await speakerParticipationOrgIds(id)
    : []

  if (!isMember && !(participationOrgIds ?? []).includes(orgId)) {
    throw notFound('speaker')
  }

  if (opts.requireExclusive) {
    if (participationOrgIds === null) {
      // FAIL CLOSED: we could not prove the speaker is exclusive to this org, so
      // we must not let a destructive operation proceed.
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: SPEAKER_EXCLUSIVITY_UNVERIFIED,
      })
    }
    const foreign = new Set(
      [...tenant.memberOrgIds, ...participationOrgIds].filter(
        (ref) => ref !== orgId,
      ),
    )
    if (foreign.size > 0) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message:
          'This speaker is also connected to another organization. Only an ' +
          'organization that holds them alone may change or remove them.',
      })
    }

    // THE REFERENCE GRAPH, not just the membership list. `mergeSpeakers`
    // enumerates `*[references($loserId)]` with NO tenant predicate and rewrites
    // every hit in one transaction, so exclusivity has to bound the set the
    // transaction will actually touch — a `conference` that lists the person as
    // an organizer, a `review`, a `conversation`. A document we cannot ATTRIBUTE
    // counts as foreign: in a pre-044 dataset the same missing
    // `organization._ref` blinds membership, participation AND this probe at
    // once, so treating unattributable documents as "not another tenant's" would
    // fail open in exactly the dataset that has no other control left.
    const foreignDocs = await foreignReferencingDocCount(id, orgId)
    if (foreignDocs < 0) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: SPEAKER_EXCLUSIVITY_UNVERIFIED,
      })
    }
    if (foreignDocs > 0) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message:
          'Another organization’s documents still reference this speaker. ' +
          'Only an organization that holds them alone may change or remove ' +
          'them.',
      })
    }
  }

  return orgId
}

/**
 * Why a speaker document may NOT be the LOSER of a merge — i.e. why
 * `requireSpeakerInCurrentOrg(id, { requireExclusive: true })` would refuse it.
 * Defined next to the detector that renders it so the wire type has one home.
 */
export type SpeakerExclusivityBlock = MergeBlockReason

/**
 * READ-ONLY mirror of the `requireExclusive` arms of
 * {@link requireSpeakerInCurrentOrg}, for a bounded set of ids.
 *
 * WHY IT EXISTS. `speaker.admin.merge` deletes the loser, so it demands the
 * loser be EXCLUSIVE to the request's org. A duplicate pair that spans tenants
 * therefore cannot be merged at all — and the duplicate-candidates surface
 * (#267) must say so up front rather than render a button that throws
 * BAD_REQUEST when pressed. This returns the same verdict the guard would, one
 * query for the whole set, and never authorizes anything itself: it is a
 * PREDICTION of a refusal, never a substitute for it. The mutation still runs
 * the real guard.
 *
 * KEEP THE PREDICATES IN LOCKSTEP with the guard above. The three arms are, in
 * order: foreign membership refs, foreign PARTICIPATION (talks whose conference
 * resolves to another org — a talk with no resolvable org is deliberately NOT
 * foreign here, exactly as `speakerParticipationOrgIds` filters non-strings, and
 * is caught instead by the third arm), and the foreign REFERENCE GRAPH, where an
 * unattributable document counts as foreign and which — like
 * `foreignReferencingDocCount` — also counts a talk tied to the speaker only by
 * an `issuedSpeakerTickets[].speakerId` string, because the merge sweep patches
 * those too.
 *
 * FAILS CLOSED: a read error marks every id `'unknown'`, so the UI reports the
 * pair as unmergeable rather than promising an action that would be refused.
 */
export async function speakerExclusivityBlocks(
  ids: string[],
  orgId: string,
): Promise<Map<string, SpeakerExclusivityBlock | null>> {
  const result = new Map<string, SpeakerExclusivityBlock | null>()
  const unique = Array.from(new Set(ids.filter(Boolean)))
  if (unique.length === 0) return result

  try {
    // groq-global: an exclusivity probe over a bounded, already-owned id set.
    // Like `foreignReferencingDocCount`, its whole job is to SEE other tenants'
    // documents in order to predict a refusal — scoping it would defeat it.
    const query = groq`*[_id in $ids && _type == "speaker"]{
      _id,
      "memberOrgIds": coalesce(organizations, [])[]._ref,
      "foreignTalkCount": count(*[_type == "talk" && references(^._id) && defined(conference->organization._ref) && conference->organization._ref != $orgId]),
      "foreignRefCount": count(*[(references(^._id) || (_type == "talk" && ^._id in issuedSpeakerTickets[].speakerId)) && _id != ^._id && (!defined(coalesce(organization._ref, conference->organization._ref)) || coalesce(organization._ref, conference->organization._ref) != $orgId)])
    }`
    const rows = await clientReadUncached.fetch<
      {
        _id: string
        memberOrgIds?: (string | null)[] | null
        foreignTalkCount?: number | null
        foreignRefCount?: number | null
      }[]
    >(query, { ids: unique, orgId }, { cache: 'no-store' })

    const byId = new Map((rows ?? []).map((row) => [row._id, row]))
    for (const id of unique) {
      const row = byId.get(id)
      if (!row) {
        // The id is not a speaker we can read — the guard would refuse it too.
        result.set(id, 'unknown')
        continue
      }
      const foreignMember = (row.memberOrgIds ?? []).some(
        (ref) => typeof ref === 'string' && ref.length > 0 && ref !== orgId,
      )
      if (foreignMember || (row.foreignTalkCount ?? 0) > 0) {
        result.set(id, 'other-organization')
      } else if ((row.foreignRefCount ?? 0) > 0) {
        result.set(id, 'foreign-references')
      } else {
        result.set(id, null)
      }
    }
  } catch {
    // FAIL CLOSED: an unreadable probe proves nothing, so nothing is mergeable.
    for (const id of unique) result.set(id, 'unknown')
  }

  return result
}

/**
 * How many documents reference this speaker WITHOUT provably belonging to
 * `orgId` — another tenant's, or one whose tenant cannot be established at all.
 * Returns `-1` on a read error so the caller FAILS CLOSED.
 *
 * The `!defined(...) ||` arm is load-bearing, not defensive padding: GROQ drops
 * `null != $orgId` as unknown, so a bare inequality silently ignores every
 * document with no resolvable owner. Those are precisely the pre-044 documents
 * that also defeat the membership and participation controls, so ignoring them
 * turns the one remaining control into an allow.
 *
 * The `issuedSpeakerTickets[].speakerId` arm MIRRORS the sweep in
 * `mergeSpeakers` EXACTLY. That sweep enumerates ticket markers too — a plain
 * string `references()` cannot see — and patches every hit, so without this arm
 * the guard bounds a SMALLER set than the transaction touches: a loser whose
 * only remaining tie to org B is a ticket marker on B's talk (they were removed
 * from that talk's `speakers[]` after the ticket was issued) is certified
 * exclusive to A, and A's merge then writes into B's talk. Widen the sweep and
 * this predicate together, or the bound stops holding.
 */
async function foreignReferencingDocCount(
  id: string,
  orgId: string,
): Promise<number> {
  try {
    // groq-global: deliberately unscoped at the root — its whole job is to see
    // OTHER tenants' documents in order to refuse a destructive operation.
    const query = groq`count(*[(references($id) || (_type == "talk" && $id in issuedSpeakerTickets[].speakerId)) && _id != $id && (!defined(coalesce(organization._ref, conference->organization._ref)) || coalesce(organization._ref, conference->organization._ref) != $orgId)])`
    const count = await clientReadUncached.fetch<number>(
      query,
      { id, orgId },
      { cache: 'no-store' },
    )
    return count ?? -1
  } catch {
    return -1
  }
}

/**
 * The participation half of the speaker rule: WHICH organizations own a
 * conference this speaker has a talk at. Returns `null` on a read error so the
 * caller can fail closed in both directions — an unreadable probe must neither
 * grant ownership nor certify exclusivity.
 *
 * DELIBERATELY NOT WIDENED to `issuedSpeakerTickets[].speakerId`, unlike the two
 * reference-graph probes. This one is DUAL-USE: its result also GRANTS ownership
 * (`!isMember && participationOrgIds.includes(orgId)` admits the caller). Adding
 * the ticket-marker arm would let a stale marker on a talk the person was
 * removed from confer standing over that person — widening authority, the
 * opposite of what this fix is for. The exclusivity direction needs no help
 * here: a foreign talk tied to the speaker only by a ticket marker is counted by
 * `foreignReferencingDocCount`, which is exactly the probe that bounds the merge
 * sweep.
 */
async function speakerParticipationOrgIds(
  speakerId: string,
): Promise<string[] | null> {
  try {
    // groq-global: an ownership probe for a client-supplied speaker id, not a
    // listing. It must be able to see OTHER tenants' talks in order to REFUSE a
    // destructive operation on a person they also have standing over.
    const query = groq`*[_type == "talk" && references($speakerId)].conference->organization._ref`
    const refs = await clientReadUncached.fetch<(string | null)[] | null>(
      query,
      { speakerId },
      { cache: 'no-store' },
    )
    return Array.from(
      new Set(
        (refs ?? []).filter(
          (ref): ref is string => typeof ref === 'string' && ref.length > 0,
        ),
      ),
    )
  } catch {
    return null
  }
}

/**
 * REFERENCE-INJECTION GUARD for speaker ids. Every id the caller asks us to
 * write into a `speakers[]` / `organizers[]` / `featuredSpeakers[]` reference
 * field must name an existing `speaker` this org already has standing over.
 *
 * Without this, `adminProcedure` + a bare `{_type:'reference', _ref: id}` let an
 * organizer of A publish (and, through the participation arm of
 * {@link requireSpeakerInCurrentOrg}, then OWN) any person in the shared
 * dataset. Sanity only enforces that a strong reference resolves — not its type
 * and not its tenant.
 *
 * BY DEFAULT the admitted set is exactly the OWNERSHIP set — `SPEAKER_ORG_FILTER`
 * / {@link requireSpeakerInCurrentOrg}'s own terms, membership ∨ participation.
 *
 * `includeOrganizerStanding` widens it by one disjunct: people this org already
 * lists in a `conference.organizers[]`. That is needed for
 * `conference.updateOrganizers` — a sitting organizer who has never spoken and
 * whose `organizations[]` was never stamped would otherwise become
 * unremovable-and-unsavable, breaking a live edition — and `speaker.admin.search`
 * merges the same people into the picker.
 *
 * THE WIDER SET MUST NEVER BE USED FOR A PARTICIPATION-CREATING WRITE. An
 * earlier version of this docstring claimed referencing standing was "wider
 * than ownership standing" and therefore harmless. That was FALSE for
 * `talk.speakers[]`: participation is DERIVED from that very reference, so
 * writing an organizer-arm-only person into your own talk promotes them into
 * the ownership set one call later, handing you their profile, slug, email and
 * GDPR consent record. `organizers[]`, `featuredSpeakers[]` and gallery tags do
 * not feed `speakerParticipationOrgIds`, so widening is inert there; `talk.
 * speakers[]` does, so it keeps the default.
 *
 * ALL-OR-NOTHING and FAIL CLOSED: one foreign or non-existent id refuses the
 * whole write, and an unreadable probe refuses too.
 */
export async function requireSpeakersInCurrentOrg(
  ids: string[],
  opts: { includeOrganizerStanding?: boolean } = {},
): Promise<string> {
  const orgId = await requireCurrentOrgId()
  // A blank id in a reference array is never legitimate input, and dropping it
  // silently would let the count below pass on fewer distinct documents.
  if (ids.some((id) => !id)) throw notFound('speaker')
  const unique = Array.from(new Set(ids))
  if (unique.length === 0) return orgId
  let owned = 0
  try {
    // The two literals are written out in full rather than composed, so that
    // what each call site authorizes is readable here.
    const query = opts.includeOrganizerStanding
      ? // groq-global-scoped: the tenant predicate is membership ∨ participation
        // ∨ this org's own organizers — the picker's corpus. Counts how many of
        // the SUPPLIED ids this org may reference.
        groq`count(*[_id in $ids && _type == "speaker" && ($orgId in coalesce(organizations, [])[]._ref || count(*[_type == "talk" && references(^._id) && conference->organization._ref == $orgId]) > 0 || count(*[_type == "conference" && organization._ref == $orgId && ^._id in organizers[]._ref]) > 0)])`
      : // groq-global-scoped: the tenant predicate is membership ∨ participation,
        // exactly the terms of `requireSpeakerInCurrentOrg` — the OWNERSHIP set,
        // which is the only set a participation-creating write may reference.
        groq`count(*[_id in $ids && _type == "speaker" && ($orgId in coalesce(organizations, [])[]._ref || count(*[_type == "talk" && references(^._id) && conference->organization._ref == $orgId]) > 0)])`
    owned =
      (await clientReadUncached.fetch<number>(
        query,
        { ids: unique, orgId },
        { cache: 'no-store' },
      )) ?? 0
  } catch {
    // FAIL CLOSED: an unreadable probe authorizes nothing.
    owned = -1
  }
  if (owned !== unique.length) throw notFound('speaker')
  return orgId
}

/**
 * The same guard for ids written into a reference field of a NON-speaker type
 * that is owned directly by an organization (`topic`, …). Same posture as
 * {@link requireDocumentsInCurrentConference}, one dimension up.
 *
 * Blank ids are REFUSED rather than dropped, matching
 * {@link requireSpeakersInCurrentOrg}. Silently filtering them made the count
 * below pass on fewer distinct documents than the caller is about to write —
 * harmless for today's callers, whose schemas reject empty strings, but a
 * fail-open footgun for the next one.
 */
export async function requireDocumentsInCurrentOrg(
  ids: string[],
  expectedType: string,
): Promise<string> {
  const orgId = await requireCurrentOrgId()
  if (ids.some((id) => !id)) throw notFound(expectedType)
  const unique = Array.from(new Set(ids))
  if (unique.length === 0) return orgId
  let owned = 0
  try {
    owned =
      (await clientReadUncached.fetch<number>(
        // groq-global-scoped: the tenant predicate IS the `organization._ref` /
        // `conference->organization._ref` coalesce below.
        groq`count(*[_id in $ids && _type == $expectedType && coalesce(organization._ref, conference->organization._ref) == $orgId])`,
        { ids: unique, expectedType, orgId },
        { cache: 'no-store' },
      )) ?? 0
  } catch {
    owned = -1
  }
  if (owned !== unique.length) throw notFound(expectedType)
  return orgId
}
