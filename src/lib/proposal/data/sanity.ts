import { PUBLIC_TALK_FIELDS } from '@/lib/proposal/public-groq'
import { ProposalExisting, ProposalInput, Status } from '@/lib/proposal/types'
import {
  clientReadCached,
  clientReadUncached as clientRead,
  clientWrite,
} from '@/lib/sanity/client'
import { groq } from 'next-sanity'
import {
  LISTED_WORKSHOP_FORMATS,
  LISTED_WORKSHOP_STATUSES,
  CANCELED_WORKSHOP_STATUSES,
  isCanceledWorkshop,
  isListedWorkshop,
} from '@/lib/workshop/listed'
import { scopedFetch } from '@/lib/sanity/scoped'
import { Reference } from 'sanity'
import { v4 as randomUUID } from 'uuid'
import { convertStringToPortableTextBlocks } from '../utils/validation'
import { Review } from '@/lib/review/types'
import { effectiveInvitationStatus } from '@/lib/cospeaker/constants'
import { conversationLinkPath } from '@/lib/messaging/links'
import {
  prepareReferenceArray,
  createReference,
  createReferenceWithKey,
  EXCLUDE_PRIVATE_SPEAKER_FIELDS,
} from '@/lib/sanity/helpers'
import type { Speaker } from '@/lib/speaker/types'
import { SPEAKER_IMAGE_URL } from '@/lib/speaker/image-groq'
import {
  mergeConferences,
  type ConferenceCandidate,
} from '@/lib/conference/merge'

/**
 * Merge D1-owned conference fields (title, dates) over each proposal's
 * dereferenced conference, once per distinct conference. Unflagged tenants
 * and any gateway failure keep the Sanity values.
 */
export async function withMergedConferences<P extends { conference?: unknown }>(
  proposals: P[],
): Promise<P[]> {
  const byId = new Map<string, ConferenceCandidate>()
  for (const p of proposals) {
    const c = p.conference as ConferenceCandidate | null | undefined
    if (c && typeof c === 'object' && '_id' in c && !byId.has(c._id))
      byId.set(c._id, c)
  }
  if (byId.size === 0) return proposals
  const merged = new Map(
    (await mergeConferences([...byId.values()])).map((c) => [c._id, c]),
  )
  return proposals.map((p) => {
    const c = p.conference as ConferenceCandidate | null | undefined
    return c && merged.has(c._id) ? { ...p, conference: merged.get(c._id) } : p
  })
}

/**
 * The `scheduleInfo` projection — where an accepted/confirmed talk landed on the
 * official schedule (date, track title, time slot), or `null` when it is not on
 * one. Shared verbatim by the single-proposal ({@link getProposal}) and the
 * list ({@link getProposals}) queries so both produce the SAME
 * `ProposalExisting['scheduleInfo']` shape; a second hand-written copy is how a
 * projection quietly drifts a field.
 *
 * The `(status == "official" || !defined(status))` arm matches only PUBLISHED
 * schedule days: a conference keeps private `draft`s and `archived` snapshots
 * of each day too, so a reverse lookup matching ANY document containing the
 * talk would flip between versions at random after one promote cycle. Legacy
 * days written before the draft feature carry NO `status`; treating a missing
 * one as official keeps pre-existing conferences' schedule info visible — the
 * same fallback `getScheduleData` applies in `src/lib/schedule/server.ts`.
 * The identical literal appears in {@link getWorkshops}' schedule query; edit
 * both together.
 */
// groq-global-scoped: parent-correlated — `conference._ref == ^.conference._ref`
// binds this nested schedule read to the conference of the proposal the
// interpolating query already access-scoped, so it can only surface schedule
// slots of that proposal's own conference.
const SCHEDULE_INFO_PROJECTION = `"scheduleInfo": select(
      (status == "accepted" || status == "confirmed") => {
        "talkId": _id,
        "schedule": *[_type == "schedule" && conference._ref == ^.conference._ref && (status == "official" || !defined(status)) && ^._id in tracks[].talks[].talk._ref] | order(date asc) [0]
      } {
        "date": schedule.date,
        "trackTitle": schedule.tracks[^.talkId in talks[].talk._ref][0].trackTitle,
        "timeSlot": schedule.tracks[^.talkId in talks[].talk._ref][0].talks[talk._ref == ^.talkId][0]{
          startTime,
          endTime
        }
      }
    )`

// groq-global-scoped: parent-keyed — `proposal._ref == ^._id` bounds this count
// to reviews of the ENCLOSING talk, which every interpolating query already
// access-scopes (tenant predicate or the owner-∨-organizer disjunct), so it can
// only count reviews of a talk the caller was allowed to see.
// Plus the count a folded `reviewSummary` keeps for deleted reviews.
export const REVIEW_COUNT_FIELD = `"reviewCount": count(*[_type == "review" && proposal._ref == ^._id]) + select(defined(reviewSummary.foldedAt) => reviewSummary.count, 0)`

// groq-global-scoped: parent-keyed — `proposal._ref == ^._id`, exactly as
// REVIEW_COUNT_FIELD above.
// A folded `reviewSummary` adds one row weighted by its deleted reviews.
export const REVIEW_SCORES_FIELD = `"reviewScores": *[_type == "review" && proposal._ref == ^._id]{"total": score.content + score.relevance + score.speaker} + select(defined(reviewSummary.foldedAt) => [{"total": reviewSummary.total, "weight": reviewSummary.count}], [])`

const REVIEWS_PROJECTION_BODY = `{
      ...,
      reviewer-> {
        _id, name, email, "image": ${SPEAKER_IMAGE_URL}
      }
    }`

// groq-global-scoped: parent-keyed — `proposal._ref == ^._id` bounds the read
// to reviews of the enclosing talk, whose enclosing query is TENANT-scoped
// (conference/org predicate). Only for those queries — the owner-∨-organizer
// single read below uses the ORG_GATED variant instead.
const REVIEWS_PROJECTION = `"reviews": *[_type == "review" && proposal._ref == ^._id]${REVIEWS_PROJECTION_BODY}`

// groq-global-scoped: parent-keyed AND org-gated — reviews are ORGANIZER data,
// and {@link getProposal}'s access predicate is owner ∨ organizer-org: a match
// through the OWNER arm alone (a speaker reading their own foreign-tenant talk
// through an organizer surface) must never carry the foreign tenant's
// confidential reviews. The `^.conference->organization._ref in $orgIds`
// conjunct re-asserts the ORG arm per review, so an owner-arm match projects
// `reviews: []`.
const ORG_GATED_REVIEWS_PROJECTION = `"reviews": *[_type == "review" && proposal._ref == ^._id && ^.conference->organization._ref in $orgIds]${REVIEWS_PROJECTION_BODY}`

/**
 * EXPIRY IS COMPUTED, NOT STORED. The `expired` status only ever lands when the
 * INVITEE clicks their link, so a lapsed invitation reads `pending` in Sanity
 * forever. Every consumer of `coSpeakerInvitations` — the CFP co-speaker panel
 * and the admin modal among them — gates on that field, so the truth has to be
 * applied HERE, at the one read they all come through, not re-derived per
 * component. `effectiveInvitationStatus` is the same helper the server's own
 * guards use; the stored value is deliberately left alone.
 *
 * Declared ABOVE the projection's `groq-global-scoped:` annotation on purpose:
 * `tenancy/no-unscoped-groq` reads that annotation from the comment directly
 * preceding the query, and anything wedged between the two silently costs a
 * warning.
 */
function withEffectiveInvitationStatus<T extends ProposalExisting>(
  proposal: T,
): T {
  if (proposal?.coSpeakerInvitations) {
    proposal.coSpeakerInvitations = proposal.coSpeakerInvitations.map(
      (inv) => ({
        ...inv,
        status: effectiveInvitationStatus(inv),
      }),
    )
  }
  return proposal
}

// groq-global-scoped: parent-keyed — `proposal._ref == ^._id` bounds the read
// to invitations of the enclosing, already access-scoped talk.
const COSPEAKER_INVITATIONS_PROJECTION = `"coSpeakerInvitations": *[_type == "coSpeakerInvitation" && proposal._ref == ^._id]{
      _id,
      invitedEmail,
      invitedName,
      status,
      expiresAt,
      createdAt,
      respondedAt,
      declineReason,
      lastRemindedAt
    }`

// groq-global-scoped: parent-keyed — `workshop._ref == ^._id` counts signups of
// the ENCLOSING, already tenant-scoped workshop talk only.
const CONFIRMED_SIGNUPS_COUNT = `count(*[_type == "workshopSignup" && workshop._ref == ^._id && status == "confirmed"])`

// groq-global-scoped: parent-keyed — `workshop._ref == ^._id`, exactly as
// CONFIRMED_SIGNUPS_COUNT above.
const WAITLIST_SIGNUPS_COUNT = `count(*[_type == "workshopSignup" && workshop._ref == ^._id && status == "waitlist"])`

// groq-global-scoped: parent-correlated — `^._id in speakers[]._ref` keys the
// read to the ENCLOSING speaker and `conference._ref == ^.^.conference._ref` to
// the conference of the enclosing, already access-scoped proposal; other
// tenants' talks by the same person cannot match. ORG-GATED on top
// (`^.^.conference->organization._ref in $orgIds`): this is organizer reviewing
// context carrying review aggregates, so an OWNER-arm match of the enclosing
// owner-∨-organizer read projects `[]` instead of a foreign tenant's data.
const SUBMITTED_TALKS_PROJECTION = `"submittedTalks": *[
            _type == "talk"
            && ^._id in speakers[]._ref
            && conference._ref == ^.^.conference._ref
            && _id != ^.^._id
            && status != "draft"
            && ^.^.conference->organization._ref in $orgIds
          ]{
            _id, title, status, _createdAt,
            topics[]-> { _id, title, color },
            ${REVIEW_COUNT_FIELD},
            ${REVIEW_SCORES_FIELD}
          }`

/**
 * A speaker's accepted/confirmed talks at OTHER conferences, shown to
 * organizers as reviewing context. The `_WITH_STATS` variant adds this
 * dataset's review aggregates (the single-proposal organizer view wants them;
 * the list views do not pay for them) and is additionally ORG-GATED — the base
 * filter is otherwise duplicated verbatim so both stay parseable by the
 * tenancy rule; edit the two together.
 */
// groq-global: deliberately cross-conference — a speaker's previously ACCEPTED
// or CONFIRMED talks are their public track record (published on those
// conferences' public programs), surfaced only on organizer-gated branches and
// keyed to the enclosing speaker via `^._id in speakers[]._ref`.
const PREVIOUS_ACCEPTED_TALKS_PROJECTION = `"previousAcceptedTalks": *[
          _type == "talk"
          && ^._id in speakers[]._ref
          && conference._ref != ^.^.conference._ref
          && (status == "accepted" || status == "confirmed")
        ]{
          _id, title, status, _createdAt,
          conference-> { _id, title, startDate },
          topics[]-> { _id, title, color }
        }`

// groq-global: deliberately cross-conference — the same read as
// PREVIOUS_ACCEPTED_TALKS_PROJECTION above, plus review aggregates for talks of
// the open proposal's own organization. ORG-GATED
// (`^.^.conference->organization._ref in $orgIds`, absent from the plain
// variant, whose enclosing queries are tenant-scoped and carry no `$orgIds`):
// the aggregates are organizer data, so an OWNER-arm match of the enclosing
// owner-∨-organizer read projects `[]` rather than review stats through a
// speaker's own foreign-tenant talk.
const PREVIOUS_ACCEPTED_TALKS_WITH_STATS_PROJECTION = `"previousAcceptedTalks": *[
          _type == "talk"
          && ^._id in speakers[]._ref
          && conference._ref != ^.^.conference._ref
          && (status == "accepted" || status == "confirmed")
          && ^.^.conference->organization._ref in $orgIds
        ]{
          _id, title, status, _createdAt,
          conference-> { _id, title, startDate },
          topics[]-> { _id, title, color },
          // Review statistics: the open proposal's organization only.
          conference->organization._ref == ^.^.conference->organization._ref => {
            ${REVIEW_COUNT_FIELD},
            ${REVIEW_SCORES_FIELD}
          }
        }`

/**
 * The talk fields the speaker pages use. A new schema field stays out of a
 * speaker's read until it is added here; an organizer of the talk's own
 * organization reads the whole talk.
 */
const SPEAKER_TALK_FIELDS = [
  '_id',
  '_type',
  '_rev',
  '_createdAt',
  '_updatedAt',
  'title',
  'description',
  'language',
  'format',
  'level',
  'audiences',
  'outline',
  'tos',
  'status',
  'withdrawnReason',
  'attachments',
  'capacity',
  'prerequisites',
  'video',
]

/** With its last comma, so `tenancy/no-unscoped-groq` can parse the query. */
const SPEAKER_TALK_PROJECTION = `${SPEAKER_TALK_FIELDS.join(', ')},`

/** The fields of a talk's speakers that the speaker pages use. */
const TALK_SPEAKER_FIELDS = ['_id', 'name', 'title', 'email']

/**
 * A named GROQ field is `null` when the document lacks it. Drop those, so a
 * missing field stays `undefined` for every reader, as with a `...` spread.
 */
function dropMissing<T extends object>(row: T, fields: string[]): T {
  return Object.fromEntries(
    Object.entries(row).filter(([k, v]) => v !== null || !fields.includes(k)),
  ) as T
}

export async function getProposal({
  id,
  speakerId,
  isOrganizer = false,
  organizerOrgId,
  includeReviews = false,
  includeSubmittedTalks = false,
  includePreviousAcceptedTalks = false,
  includeSchedule = false,
}: {
  id: string
  speakerId: string
  isOrganizer?: boolean
  /**
   * ORG-SCOPE for the organizer arm (go-live B1, #642; S1 owner-∨-organizer
   * shape, #863). The access predicate lives IN the query: the requester owns
   * the proposal (`$speakerId in speakers[]._ref`) or organizes the org of the
   * conference it hangs off (`conference->organization._ref in $orgIds`), so a
   * proposal from another tenant's conference is invisible even by exact id and
   * a foreign id evaluates to `null` exactly like a nonexistent one. `$orgIds`
   * is bound to `[organizerOrgId]` only when `isOrganizer` AND the org resolved
   * — a null/absent org FAILS CLOSED (the organizer arm matches nothing).
   */
  organizerOrgId?: string | null
  includeReviews?: boolean
  includeSubmittedTalks?: boolean
  includePreviousAcceptedTalks?: boolean
  /**
   * Project `scheduleInfo` (where the talk sits on the official schedule).
   * Off by default — it costs a sub-query and most callers don't read it.
   * ADDITIVE: enabling it only ever adds a field to the returned proposal.
   */
  includeSchedule?: boolean
}): Promise<{
  proposal: ProposalExisting
  reviews?: Review[]
  proposalError: Error | null
}> {
  let proposalError = null
  let proposal: ProposalExisting = {} as ProposalExisting

  try {
    // groq-global-scoped: owner ∨ organizer-org — `$speakerId in speakers[]._ref
    // || conference->organization._ref in $orgIds` is the access predicate (the
    // #863 / S7 shape). The owner arm is an identity field this rule's
    // vocabulary does not recognise; `$orgIds` is `[]` unless the caller is an
    // organizer with a resolved org (fail closed), so a foreign id evaluates to
    // `null` exactly like a nonexistent one — no existence oracle.
    //
    // A DISJUNCT ADMITS WITHOUT RECORDING WHICH ARM MATCHED, so nothing
    // organizer-only may key off the mere success of this read: the organizer
    // projections (reviews, the *WithStats aggregates) each re-assert the ORG
    // arm in their own filter, an OWNER-arm match projects them empty, and
    // `_organizationId` is projected so callers can compare the document's org
    // against the REQUEST org before granting organizer behavior over it.
    // THE TAG OPT-OUT ON A MULTI-SPEAKER PAYLOAD (#1148).
    //
    // "Hide it from others" and "show it to its owner" are the SAME FIELD on
    // the SAME projection here, which is what made a blanket null wrong: this
    // proposal reaches the client whole, so a co-speaker would otherwise learn
    // that another refused to be @-mentioned — but `[id]/page.tsx` also picks
    // the CALLER'S OWN entry out of `speakers[]` and hands it to `ProposalForm`
    // as `initialSpeaker`, so nulling everyone left an opted-out speaker
    // looking un-opted-out in their own editor, unable to withdraw.
    //
    // So it is projected per row: the caller (`$speakerId`, already bound for
    // the access predicate) keeps their own value, everyone else is nulled.
    // The TIMESTAMP is nulled for everyone including the caller — no client
    // consumer renders it, and it is the more sensitive half.
    //
    // NOT in `EXCLUDE_PRIVATE_SPEAKER_FIELDS`: that constant is also spread by
    // `getSpeaker` and `getSpeakers`, exactly the reads the profile and admin
    // forms depend on, which nulling would break.
    const query = groq`*[_type == "talk" && _id == $id && ($speakerId in speakers[]._ref || conference->organization._ref in $orgIds)]{
      ${SPEAKER_TALK_PROJECTION}
      conference->organization._ref in $orgIds => { ... },
      "_organizationId": conference->organization._ref,
      speakers[]-> {
        ${TALK_SPEAKER_FIELDS.join(', ')},
        // Whole for the caller's own entry, or for an organizer of the talk's org.
        (_id == $speakerId || ^.conference->organization._ref in $orgIds) => { ... },
        ${EXCLUDE_PRIVATE_SPEAKER_FIELDS},
        "socialTagOptOut": select(_id == $speakerId => socialTagOptOut, null),
        "socialTagOptOutAt": null,
        // Bio: the caller's own, or for an organizer of the talk's org (admin pages).
        "bio": select(_id == $speakerId || ^.conference->organization._ref in $orgIds => bio),
        "slug": slug.current,
        "image": ${SPEAKER_IMAGE_URL},
        ${isOrganizer && includeSubmittedTalks ? `${SUBMITTED_TALKS_PROJECTION},` : ''}
        ${isOrganizer && includePreviousAcceptedTalks ? `${PREVIOUS_ACCEPTED_TALKS_WITH_STATS_PROJECTION},` : ''}
        _id
      },
      conference-> {
        _id, title, startDate, endDate, domains, organization
      },
      topics[]-> {
        _id, title, color, slug, description
      },
      ${COSPEAKER_INVITATIONS_PROJECTION},
      ${includeSchedule ? `${SCHEDULE_INFO_PROJECTION},` : ''}
      ${includeReviews && isOrganizer ? `${ORG_GATED_REVIEWS_PROJECTION},` : ''}
      _id
    }[0]`

    proposal = await clientRead.fetch(
      query,
      {
        id,
        speakerId,
        orgIds: isOrganizer && organizerOrgId ? [organizerOrgId] : [],
      },
      { cache: 'no-store' },
    )
  } catch (error) {
    console.error('Error fetching proposal:', error)
    proposalError = error as Error
  }

  if (proposal) {
    proposal = dropMissing(proposal, SPEAKER_TALK_FIELDS)
    if (proposal.speakers) {
      proposal.speakers = (proposal.speakers as Speaker[]).map(
        (s) => s && dropMissing(s, TALK_SPEAKER_FIELDS),
      )
    }
  }

  if (proposal?.description) {
    proposal.description = convertStringToPortableTextBlocks(
      proposal.description,
    )
  }

  withEffectiveInvitationStatus(proposal)
  if (proposal) [proposal] = await withMergedConferences([proposal])

  // @TODO - Check if the proposal is not found and return an error
  return { proposal, proposalError }
}

export async function getProposals({
  speakerId,
  conferenceId,
  orgId,
  returnAll = false,
  includeReviews = false,
  includePreviousAcceptedTalks = false,
  formats,
  statuses,
  includeCapacity = false,
  includeSchedule = false,
}: {
  speakerId?: string
  conferenceId?: string
  /**
   * ORG-dimension tenant scope, for callers that legitimately list across the
   * org's editions (the speaker's own cross-conference CFP list). One tenant
   * dimension is REQUIRED: a call with neither `conferenceId` nor `orgId`
   * fails closed with an error instead of reading every tenant. When both are
   * given, `conferenceId` (the narrower) wins.
   */
  orgId?: string
  returnAll?: boolean
  includeReviews?: boolean
  includePreviousAcceptedTalks?: boolean
  formats?: string[]
  statuses?: Status[]
  includeCapacity?: boolean
  includeSchedule?: boolean
}): Promise<{ proposals: ProposalExisting[]; proposalsError: Error | null }> {
  let proposalsError = null
  let proposals: ProposalExisting[] = []

  // FAIL CLOSED (#616): an unresolvable tenant must not widen the list to
  // every tenant's proposals.
  if (!conferenceId && !orgId) {
    return {
      proposals: [],
      proposalsError: new Error(
        'getProposals: no tenant scope — pass conferenceId or orgId',
      ),
    }
  }

  // The filter is one LITERAL predicate (no string assembly): the tenant
  // disjunct fails closed because exactly one dimension is bound non-null, and
  // the optional narrowing filters are parameterised (`formats`/`statuses` are
  // Zod-validated enum members, `speakerId` is server-derived — #731 F3).
  const query = groq`*[_type == "talk"
    && ((defined($conferenceId) && conference._ref == $conferenceId)
      || (defined($orgId) && conference->organization._ref == $orgId))
    && ($returnAll || !defined($speakerId) || $speakerId in speakers[]._ref)
    && (!$returnAll || status != "draft")
    && (!defined($formats) || format in $formats)
    && (!defined($statuses) || status in $statuses)
  ]{
    ${SPEAKER_TALK_PROJECTION}
    // One speaker's own list gets these fields; an edition-wide read, the
    // whole talk.
    (!$returnAll && defined($speakerId)) => {
      "issuedSpeakerTickets": issuedSpeakerTickets[speakerId == $speakerId]{ speakerId, emailedAt }
    },
    ($returnAll || !defined($speakerId)) => { ... },
    // The Feedback Code is for the talk's speakers only (speaker feedback
    // spec §9.2), and this list feeds the PUBLIC workshop list whole.
    "feedbackCode": null,
    speakers[]-> {
      _id, name, email, "image": ${SPEAKER_IMAGE_URL}, "slug": slug.current,
      ($returnAll || !defined($speakerId)) => { providers, flags },
      ${includePreviousAcceptedTalks ? `${PREVIOUS_ACCEPTED_TALKS_PROJECTION},` : ''}
      _id
    },
    conference-> {
      _id, title, startDate, endDate, domains, organization
    },
    topics[]-> {
      _id, title, color, slug, description
    },
    ${COSPEAKER_INVITATIONS_PROJECTION}${
      includeReviews
        ? `,
    ${REVIEWS_PROJECTION}`
        : ''
    }${
      includeCapacity
        ? `,
    "signups": ${CONFIRMED_SIGNUPS_COUNT},
    "waitlistCount": ${WAITLIST_SIGNUPS_COUNT},
    "capacity": coalesce(capacity, 30),
    "available": coalesce(capacity, 30) - ${CONFIRMED_SIGNUPS_COUNT}`
        : ''
    }${includeSchedule ? `,${SCHEDULE_INFO_PROJECTION}` : ''}
  } | order(conference->startDate desc, _updatedAt desc)` // superset order; re-sorted on merged startDate below

  try {
    proposals = await clientRead.fetch(
      query,
      {
        conferenceId: conferenceId ?? null,
        orgId: conferenceId ? null : (orgId ?? null),
        returnAll,
        speakerId: speakerId ?? null,
        formats: formats && formats.length > 0 ? formats : null,
        statuses: statuses && statuses.length > 0 ? statuses : null,
      },
      { cache: 'no-store' },
    )
  } catch (error) {
    console.error('Error fetching proposals:', error)
    proposalsError = error as Error
  }

  proposals = await withMergedConferences(proposals)
  // #1997: startDate is D1-owned, so the GROQ sort above only pre-orders.
  // Stable re-sort on the merged value; a no-op for unflagged tenants.
  const start = (p: ProposalExisting) =>
    (p.conference as { startDate?: string } | undefined)?.startDate ?? ''
  proposals = [...proposals].sort((a, b) => start(b).localeCompare(start(a)))
  proposals = proposals.map((row) => {
    const proposal = dropMissing(row, [
      ...SPEAKER_TALK_FIELDS,
      'issuedSpeakerTickets',
    ])
    if (proposal.description) {
      proposal.description = convertStringToPortableTextBlocks(
        proposal.description,
      )
    }
    return withEffectiveInvitationStatus(proposal)
  })

  return { proposals, proposalsError }
}

export async function updateProposal(
  proposalId: string,
  proposal: Partial<ProposalInput>,
): Promise<{ proposal: ProposalExisting; err: Error | null }> {
  let err = null
  let updatedProposal: ProposalExisting = {} as ProposalExisting

  const speakers = proposal.speakers
    ? prepareReferenceArray(
        proposal.speakers as Array<Reference | { _id: string }>,
        'speaker',
      )
    : undefined

  try {
    updatedProposal = await clientWrite
      .patch(proposalId)
      .set({
        ...proposal,
        ...(speakers && { speakers }),
      })
      .commit()
  } catch (error) {
    err = error as Error
  }

  return { proposal: updatedProposal, err }
}

/**
 * Document types that only exist in service of a proposal and are safe to
 * cascade-delete together with it. `workshopSeats` is a workshop's seats guard
 * (#1344); its sign-ups, which do block, hold the seats themselves.
 */
const CASCADE_DELETE_TYPES = ['coSpeakerInvitation', 'review', 'workshopSeats']

/**
 * Types that reference a proposal only WEAKLY and must neither block deletion
 * nor generally be deleted with it:
 * - `notification` — a hub notification's `relatedProposal` is weak and is NEVER
 *   dereferenced by any list projection, so a dangling ref renders harmlessly.
 *   (The proposal thread's `message_received` notifications ARE cleaned up
 *   separately below, since they'd otherwise 404 on their deep link.)
 * - `conversation` — the proposal thread; CASCADE-deleted below along with its
 *   messages.
 * Both are excluded from the blocking check so a proposal with an active message
 * thread and notifications stays deletable.
 */
const NON_BLOCKING_TYPES = ['notification', 'conversation']

/**
 * Feedback Responses (speaker feedback spec §4.1) STRONGLY reference their
 * talk, and a talk can have hundreds: they are deleted in their own chunked
 * step, before the final transaction, rather than in it (which is unchunked).
 */
const CHUNKED_CASCADE_TYPES = ['feedbackResponse']

/** Deletes per transaction when cascading a proposal's thread — keeps each
 * commit well under Sanity's mutation-per-transaction ceiling. */
const PROPOSAL_DELETE_CHUNK_SIZE = 100

/** Split `items` into consecutive chunks of at most `size`. */
function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = []
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size))
  }
  return chunks
}

/** Delete a set of document ids in ONE transaction. No-op for an empty set. */
async function commitDeletes(ids: string[]): Promise<void> {
  if (ids.length === 0) return
  const transaction = clientWrite.transaction()
  for (const id of ids) {
    transaction.delete(id)
  }
  await transaction.commit()
}

/**
 * Human readable descriptions for document types that block deletion of a
 * proposal. Any other unexpected referencing type falls back to its raw
 * `_type` name.
 */
const BLOCKING_TYPE_DESCRIPTIONS: Record<string, string> = {
  schedule: 'a published schedule',
  conference: 'a conference (featured talks)',
  workshopSignup: 'workshop signups',
  // A saved video's image names the talk as its subject (#1181): the record a
  // speaker's erasure follows once the gallery asset is gone. Blocking, as a
  // gallery asset about the talk is, so that record is never orphaned.
  videoProject: 'a saved studio video (its image is about this talk)',
}

/**
 * Returned by deleteProposal when the proposal cannot be deleted because
 * other documents (schedules, featured talks, workshop signups, ...) still
 * reference it. Callers can distinguish this precondition failure from
 * unexpected internal errors.
 */
export class ProposalDeletionBlockedError extends Error {}

/**
 * The saved studio videos blocking a talk's deletion (#1181), named by title
 * so the organizer knows which to change — but only this organization's: the
 * referencing read is global, and another tenant's title is not ours to show.
 */
async function describeBlockingProjects(
  proposalId: string,
  projects: Array<{ _id: string }>,
): Promise<string> {
  const ids = projects.map((doc) => doc._id)
  // groq-global-scoped: by-id read of the talk whose ownership both callers
  // have already proven; its organization scopes the title read below.
  const orgQuery = groq`*[_id == $proposalId][0].conference->organization._ref`
  const orgId = await clientRead.fetch<string | null>(
    orgQuery,
    { proposalId },
    { cache: 'no-store' },
  )
  const titles = orgId
    ? ((await scopedFetch<string[] | null>(
        clientRead,
        { orgId },
        `*[_type == "videoProject" && _id in $ids].title`,
        { ids },
        { cache: 'no-store' },
      )) ?? [])
    : []
  const named = titles.filter(Boolean).map((title) => `“${title}”`)
  return named.length > 0
    ? `saved studio video${named.length === 1 ? '' : 's'} ${named.join(', ')} (an image in ${named.length === 1 ? 'it is' : 'them is'} about this talk)`
    : (BLOCKING_TYPE_DESCRIPTIONS.videoProject ?? 'a saved studio video')
}

/**
 * Delete a proposal and its cascade. `deleted` is what the talk was, read
 * before the delete, so the caller can expire caches keyed on its conference
 * and update the email audience. This module is also bundled into client
 * components, so it cannot do that itself. `null` when nothing was deleted.
 */
export async function deleteProposal(
  proposalId: string,
): Promise<{ err: Error | null; deleted?: DeletedTalk | null }> {
  let err = null
  let deleted: DeletedTalk | null = null
  try {
    // FIRST, before any cascade commits: a failed lookup must leave nothing
    // half-deleted.
    const talk = await readTalkToDelete(proposalId)
    // Find every document that references this proposal. Sanity refuses to
    // delete a document with inbound strong references, so we must handle
    // them up front instead of surfacing a raw 409 to the user.
    const referencingDocs = await clientRead.fetch<
      Array<{ _id: string; _type: string }>
    >(
      // groq-global: enumerates EVERY document referencing a proposal both
      // callers have already proven ownership of (admin.delete's
      // requireDocumentInCurrentOrg; the owner-scoped read on the speaker
      // action path) — it must see another tenant's referent in order to BLOCK
      // the deletion that would break it.
      groq`*[references($proposalId) && _id != $proposalId]{ _id, _type }`,
      { proposalId },
      // Mutation-path read: bypass the Next data cache so a stale entry can't
      // hide a document that references the proposal (mirrors every other
      // read in this file, which all pass `cache: 'no-store'`).
      { cache: 'no-store' },
    )

    const docs = referencingDocs ?? []

    // A GROQ `references()` match includes WEAK refs, so notifications
    // (weak `relatedProposal`) and the proposal conversation (weak `proposal`)
    // show up here too. Only STRONG-ref holders that aren't cascade-safe (a
    // published schedule, a featured-talk conference ref, workshop signups, …)
    // genuinely block deletion.
    const blocking = docs.filter(
      (doc) =>
        !CASCADE_DELETE_TYPES.includes(doc._type) &&
        !NON_BLOCKING_TYPES.includes(doc._type) &&
        !CHUNKED_CASCADE_TYPES.includes(doc._type),
    )

    if (blocking.length > 0) {
      const descriptions = Array.from(
        new Set(
          blocking
            .filter((doc) => doc._type !== 'videoProject')
            .map((doc) => BLOCKING_TYPE_DESCRIPTIONS[doc._type] ?? doc._type),
        ),
      )
      const projects = blocking.filter((doc) => doc._type === 'videoProject')
      if (projects.length > 0)
        descriptions.push(await describeBlockingProjects(proposalId, projects))
      return {
        err: new ProposalDeletionBlockedError(
          `Cannot delete proposal: it is referenced by ${descriptions.join(' and ')}. Remove those references first.`,
        ),
      }
    }

    // Cascade-safe dependents that reference the proposal (co-speaker
    // invitations + reviews). Notifications are intentionally KEPT (their weak
    // ref dangles harmlessly); the message thread is handled just below.
    const cascadeIds = docs
      .filter((doc) => CASCADE_DELETE_TYPES.includes(doc._type))
      .map((doc) => doc._id)
    const feedbackResponseIds = docs
      .filter((doc) => CHUNKED_CASCADE_TYPES.includes(doc._type))
      .map((doc) => doc._id)

    // Cascade the proposal's message thread: the conversation(s), their
    // messages, and every participant's collapsed message notification. Fetched
    // fresh (not filtered from `docs`) because message documents don't reference
    // the proposal, and message notifications are matched by the proposal-thread
    // deep link (both audience variants) rather than a stored proposal ref.
    const conversationIds =
      (await clientRead.fetch<string[]>(
        // groq-global-scoped: keyed by the proposal id the caller has already
        // proven ownership of (see the referencing-docs read above).
        groq`*[_type == "conversation" && proposal._ref == $proposalId]._id`,
        { proposalId },
        // A just-created conversation must not be missed by a stale cache read,
        // or its messages/notifications would orphan on delete.
        { cache: 'no-store' },
      )) ?? []

    let messageIds: string[] = []
    if (conversationIds.length > 0) {
      messageIds =
        (await clientRead.fetch<string[]>(
          // groq-global-scoped: keyed by conversation ids derived just above
          // from the ownership-proven proposal id.
          groq`*[_type == "message" && conversation._ref in $conversationIds]._id`,
          { conversationIds },
          // A just-sent message must not be missed by a stale cache read.
          { cache: 'no-store' },
        )) ?? []
    }

    const threadLinkConv = {
      _id: '',
      conversationType: 'proposal' as const,
      proposalId,
    }
    const messageLinks = [
      conversationLinkPath(threadLinkConv, true),
      conversationLinkPath(threadLinkConv, false),
    ]
    const messageNotificationIds =
      (await clientRead.fetch<string[]>(
        // groq-global-scoped: `$messageLinks` are the two deep-link paths
        // derived from the ownership-proven proposal id — the read can only
        // match notifications pointing at THIS proposal's thread.
        groq`*[_type == "notification" && notificationType == "message_received" && link in $messageLinks]._id`,
        { messageLinks },
        // A just-fanned-out message notification must not be missed by a stale
        // cache read.
        { cache: 'no-store' },
      )) ?? []

    // Per-conversation preference docs STRONGLY reference their conversation
    // (like messages do), so they must also be deleted before the conversations
    // or the conversation delete 409s for any thread a participant ever muted.
    // (Found by the messaging retention job, which orders the same way.)
    let preferenceIds: string[] = []
    if (conversationIds.length > 0) {
      preferenceIds =
        (await clientRead.fetch<string[]>(
          // groq-global-scoped: keyed by conversation ids derived above from
          // the ownership-proven proposal id.
          groq`*[_type == "conversationPreference" && conversation._ref in $conversationIds]._id`,
          { conversationIds },
          { cache: 'no-store' },
        )) ?? []
    }

    // Deletion ORDER matters for strong references: messages AND preference
    // docs strongly ref their conversation, so both go before conversations;
    // the proposal is
    // deleted LAST, together with the co-speaker invitations / reviews that
    // strongly ref it (Sanity resolves intra-transaction constraints, so those
    // may share the final transaction). Everything else is weak-ref or
    // unreferenced and can be chunked freely. Chunking trades the previous
    // single-transaction atomicity for staying under the mutation ceiling on a
    // large thread — a mid-way failure surfaces an error and leaves a partially
    // cascaded thread, which a retry finishes.
    for (const chunk of chunkArray(messageIds, PROPOSAL_DELETE_CHUNK_SIZE)) {
      await commitDeletes(chunk)
    }
    for (const chunk of chunkArray(preferenceIds, PROPOSAL_DELETE_CHUNK_SIZE)) {
      await commitDeletes(chunk)
    }
    for (const chunk of chunkArray(
      conversationIds,
      PROPOSAL_DELETE_CHUNK_SIZE,
    )) {
      await commitDeletes(chunk)
    }
    for (const chunk of chunkArray(
      messageNotificationIds,
      PROPOSAL_DELETE_CHUNK_SIZE,
    )) {
      await commitDeletes(chunk)
    }
    for (const chunk of chunkArray(
      feedbackResponseIds,
      PROPOSAL_DELETE_CHUNK_SIZE,
    )) {
      await commitDeletes(chunk)
    }
    // Final transaction: the cascade dependents (strong refs to the proposal)
    // and the proposal itself, atomically.
    await commitDeletes([...cascadeIds, proposalId])
    deleted = talk
  } catch (error) {
    console.error('Error deleting proposal:', error)
    err = error as Error
  }
  return { err, deleted }
}

export interface DeletedTalk {
  conferenceId: string | null
  status: Status
  speakers: (Speaker | null)[] | null
}

/**
 * A talk about to be deleted, for the caller's work after the delete. A failed
 * lookup fails the delete before anything is written: deleting without knowing
 * what to expire would leave the talk's Feedback Code resolving.
 */
async function readTalkToDelete(
  proposalId: string,
): Promise<DeletedTalk | null> {
  return clientWrite.fetch<DeletedTalk | null>(
    // groq-global-scoped: by-id read of the proposal both callers have already proven ownership of.
    groq`*[_id == $proposalId][0]{
      "conferenceId": conference._ref,
      status,
      "speakers": speakers[]->{ _id, name, email }
    }`,
    { proposalId },
    { cache: 'no-store' },
  )
}

export async function updateProposalStatus(
  proposalId: string,
  status: Status,
  withdrawnReason?: string,
  ifRevisionId?: string,
): Promise<{ proposal: ProposalExisting; err: Error | null }> {
  let err = null
  let updatedProposal: ProposalExisting = {} as ProposalExisting

  const fields: { status: Status; withdrawnReason?: string } = { status }
  // Persist the mandatory withdrawal reason (#212) alongside the status change
  // so organizers can see why a proposal was withdrawn.
  const trimmedReason = withdrawnReason?.trim()
  if (trimmedReason) {
    fields.withdrawnReason = trimmedReason
  }

  try {
    // When a revision is supplied, gate the write on it so two concurrent
    // transitions can't both succeed (optimistic concurrency). Sanity rejects
    // the patch with a 409 if the document moved on since it was read, which
    // the caller surfaces as an error instead of a duplicate status change.
    let patch = ifRevisionId
      ? clientWrite.patch(proposalId, { ifRevisionID: ifRevisionId })
      : clientWrite.patch(proposalId)

    patch = patch.set(fields)
    // Any status change that isn't a withdrawal-with-reason must clear a
    // previous reason so it can't misrepresent a now-active proposal if a
    // transition out of `withdrawn` is ever added.
    if (!trimmedReason) {
      patch = patch.unset(['withdrawnReason'])
    }
    updatedProposal = await patch.commit()
  } catch (error) {
    err = error as Error
  }

  return { proposal: updatedProposal, err }
}

/**
 * Records that a confirmed speaker's complimentary ticket email was
 * successfully delivered. The write is an UPSERT keyed on the deterministic
 * per-speaker `_key`: a retry (or a rare concurrent re-trigger) updates the
 * existing entry in place instead of appending a duplicate-`_key` item, which
 * Sanity would reject as invalid array data. The caller writes this only after
 * a successful send so that a coupon created without a delivered email remains
 * re-emailable.
 *
 * SECURITY: the coupon code is deliberately NOT part of the marker. Proposal
 * reads (`getProposal`/`getProposals`) project the whole talk document to
 * every speaker on it, so persisting the code would leak each speaker's
 * single-use 100%-off credential to their co-speakers. The provider holds the
 * code; the handler re-derives it from the normalized email when needed.
 */
export async function recordSpeakerTicketEmailed(
  proposalId: string,
  marker: { speakerId: string; email: string },
): Promise<void> {
  const key = `speaker-ticket-${marker.speakerId}`
  const existingKeys = await clientWrite.fetch<string[] | null>(
    // groq-global: point-read by document _id from a server-side event handler
    // that already resolved the proposal within its conference.
    `*[_type == "talk" && _id == $id][0].issuedSpeakerTickets[]._key`,
    { id: proposalId },
  )

  const emailedAt = new Date().toISOString()

  if (existingKeys?.includes(key)) {
    await clientWrite
      .patch(proposalId)
      .set({
        [`issuedSpeakerTickets[_key=="${key}"].speakerId`]: marker.speakerId,
        [`issuedSpeakerTickets[_key=="${key}"].email`]: marker.email,
        [`issuedSpeakerTickets[_key=="${key}"].emailedAt`]: emailedAt,
      })
      .commit()
    return
  }

  await clientWrite
    .patch(proposalId)
    .setIfMissing({ issuedSpeakerTickets: [] })
    .append('issuedSpeakerTickets', [
      {
        _key: key,
        speakerId: marker.speakerId,
        email: marker.email,
        emailedAt,
      },
    ])
    .commit()
}

/**
 * The proposal document, built but not written. ONE definition of the shape,
 * so a caller that needs the write to join a transaction — `proposal.admin.create`
 * creating the primary speaker and the proposal together — cannot drift from
 * the shape `createProposal` writes on its own.
 */
export function buildProposalDocument(
  proposal: ProposalInput,
  speakerId: string,
  conferenceId: string,
  initialStatus: Status = Status.submitted,
): ProposalExisting {
  const speakers = proposal.speakers
    ? prepareReferenceArray(
        proposal.speakers as Array<Reference | { _id: string }>,
        'speaker',
      )
    : [createReferenceWithKey(speakerId, 'speaker')]

  return {
    ...proposal,
    _type: 'talk',
    _id: randomUUID().toString(),
    status: initialStatus,
    speakers,
    conference: createReference(conferenceId),
  } as unknown as ProposalExisting
}

export async function createProposal(
  proposal: ProposalInput,
  speakerId: string,
  conferenceId: string,
  initialStatus: Status = Status.submitted,
): Promise<{ proposal: ProposalExisting; err: Error | null }> {
  let err = null
  let createdProposal: ProposalExisting = {} as ProposalExisting

  const document = buildProposalDocument(
    proposal,
    speakerId,
    conferenceId,
    initialStatus,
  )

  try {
    createdProposal = (await clientWrite.create(
      document as never,
    )) as ProposalExisting
  } catch (error) {
    console.error('Error creating proposal:', error)
    err = error as Error
  }

  return { proposal: createdProposal, err }
}

export async function fetchNextUnreviewedProposal({
  conferenceId,
  reviewerId,
  currentProposalId,
}: {
  conferenceId: string
  reviewerId: string
  currentProposalId?: string
}): Promise<{
  nextProposal: {
    _id: string
    title: string
    status: string
    speakers?: Array<{ _id: string; name: string }>
  } | null
  error: Error | null
}> {
  try {
    const query = groq`
      *[
        _type == "talk" &&
        conference._ref == $conferenceId &&
        status == $submittedStatus &&
        !(_id in *[_type == "review" && reviewer._ref == $reviewerId && conference._ref == $conferenceId].proposal._ref)
      ] {
        _id,
        title,
        status,
        speakers[]->{ _id, name },
        _createdAt
      } | order(_createdAt asc)
    `

    const unreviewedProposals = await clientRead.fetch(
      query,
      { conferenceId, reviewerId, submittedStatus: Status.submitted },
      { cache: 'no-store' },
    )

    if (!unreviewedProposals || unreviewedProposals.length === 0) {
      return { nextProposal: null, error: null }
    }

    if (!currentProposalId) {
      return { nextProposal: unreviewedProposals[0], error: null }
    }

    const currentIndex = unreviewedProposals.findIndex(
      (p: { _id: string }) => p._id === currentProposalId,
    )

    if (currentIndex === -1) {
      return { nextProposal: unreviewedProposals[0], error: null }
    }

    const nextIndex = (currentIndex + 1) % unreviewedProposals.length
    return { nextProposal: unreviewedProposals[nextIndex], error: null }
  } catch (err) {
    console.error('Error finding next unreviewed proposal:', err)
    return { nextProposal: null, error: err as Error }
  }
}

export async function searchProposals({
  query,
  conferenceId,
  includeReviews = false,
  includePreviousAcceptedTalks = false,
}: {
  query: string
  conferenceId?: string
  includeReviews?: boolean
  includePreviousAcceptedTalks?: boolean
}): Promise<{ proposals: ProposalExisting[]; proposalsError: Error | null }> {
  let proposalsError = null
  let proposals: ProposalExisting[] = []

  if (!query.trim()) {
    return { proposals: [], proposalsError: null }
  }

  // FAIL CLOSED (#616): an unresolvable conference must not widen the search
  // to every tenant's proposals.
  if (!conferenceId) {
    return {
      proposals: [],
      proposalsError: new Error(
        'searchProposals: no tenant scope — conferenceId is required',
      ),
    }
  }

  const searchQuery = groq`
    *[_type == "talk" && conference._ref == $conferenceId && status != "draft" &&

      (pt::text(description) match $searchTerm
      || title match $searchTerm
      || outline match $searchTerm
      || language match $searchTerm
      || format match $searchTerm
      || level match $searchTerm
      || audiences[] match $searchTerm
      || speakers[]->name match $searchTerm
      || speakers[]->bio match $searchTerm
      || speakers[]->title match $searchTerm
      || topics[]->title match $searchTerm
      || topics[]->description match $searchTerm)]
    {
      ...,
      speakers[]-> {
        _id,
        name,
        title,
        email,
        providers,
        bio,
        "image": ${SPEAKER_IMAGE_URL},
        flags,
        "slug": slug.current
        ${
          includePreviousAcceptedTalks
            ? `,
        ${PREVIOUS_ACCEPTED_TALKS_PROJECTION}`
            : ''
        }
      },
      conference-> {
        _id, title, startDate, endDate
      },
      topics[]-> {
        _id, title, color, slug, description
      },
      ${COSPEAKER_INVITATIONS_PROJECTION}
      ${
        includeReviews
          ? `,
      ${REVIEWS_PROJECTION}`
          : ''
      }
    } | order(_updatedAt desc)
  `

  try {
    proposals = await clientRead.fetch(
      searchQuery,
      {
        searchTerm: `*${query.trim()}*`,
        conferenceId,
      },
      { cache: 'no-store' },
    )
  } catch (error) {
    console.error('Error searching proposals:', error)
    proposalsError = error as Error
  }

  proposals = proposals.map((proposal) => {
    if (proposal.description) {
      proposal.description = convertStringToPortableTextBlocks(
        proposal.description,
      )
    }
    return withEffectiveInvitationStatus(proposal)
  })

  return { proposals, proposalsError }
}

/**
 * Confirmed talks in `conferenceId` that reference `speakerId`, for the
 * public speaker profile. Raw rows; the seam maps them to `PublicTalk`.
 */
export async function listPublicTalks(
  conferenceId: string,
  speakerId: string,
): Promise<{ talks: unknown[]; err: Error | null }> {
  try {
    const talks = await clientReadCached.fetch<unknown[] | null>(
      groq`*[_type == "talk" && status == "confirmed" && conference._ref == $conferenceId && references($speakerId)]{
          ${PUBLIC_TALK_FIELDS}
        }`,
      { conferenceId, speakerId },
    )
    return { talks: talks ?? [], err: null }
  } catch (error) {
    return { talks: [], err: error as Error }
  }
}

/**
 * Get workshops (proposals with workshop formats) with capacity and signup data
 * This is a convenience wrapper around getProposals specifically for workshops
 */
export async function getWorkshops({
  conferenceId,
  includeScheduleInfo = false,
  includeCanceled = false,
}: {
  conferenceId: string
  includeScheduleInfo?: boolean
  /** The admin's view: canceled and withdrawn workshops too (never listed). */
  includeCanceled?: boolean
}): Promise<{
  workshops: ProposalExisting[] // ProposalWithWorkshopData types will be added at runtime
  workshopsError: Error | null
}> {
  const { proposals, proposalsError } = await getProposals({
    conferenceId,
    // What the portal lists (#1301): the rule the sign-up refuses by.
    formats: LISTED_WORKSHOP_FORMATS,
    statuses: includeCanceled
      ? [...LISTED_WORKSHOP_STATUSES, ...CANCELED_WORKSHOP_STATUSES]
      : LISTED_WORKSHOP_STATUSES,
    includeCapacity: true,
    returnAll: true,
  })

  // The query reads drafts too (the clients' API version): the one rule
  // decides, so the portal lists exactly what the sign-up takes.
  let workshops = proposals.filter(
    (p) => isListedWorkshop(p) || (includeCanceled && isCanceledWorkshop(p)),
  )

  // If schedule info is requested, fetch and attach schedule data
  if (includeScheduleInfo && !proposalsError) {
    // Fetch schedules scoped to the current conference. Drafts and archived
    // snapshots are excluded (the official/legacy status filter — see
    // SCHEDULE_INFO_PROJECTION's doc) — the loop below takes the first
    // matching document, so an archived copy of a day could otherwise win and
    // advertise a stale room/time to workshop attendees.
    const scheduleQuery = groq`*[_type == "schedule" && conference._ref == $conferenceId && (status == "official" || !defined(status))]{
      date,
      tracks[]{
        trackTitle,
        talks[]{
          startTime,
          endTime,
          "talkRef": talk._ref
        }
      }
    } | order(date asc)`

    try {
      // Through the CDN host: when and where a workshop takes place changes
      // rarely, and a view may be some seconds behind an edit. Capacity and
      // signups, read above, stay live.
      const schedules = await clientReadCached.fetch(
        scheduleQuery,
        { conferenceId },
        { cache: 'no-store' },
      )

      workshops = workshops.map((workshop) => {
        let date, startTime, endTime, room

        for (const schedule of schedules || []) {
          let found = false
          if (schedule.tracks) {
            for (const track of schedule.tracks) {
              if (track.talks) {
                const workshopTalk = track.talks.find(
                  (talk: { talkRef: string }) => talk.talkRef === workshop._id,
                )
                if (workshopTalk) {
                  date = schedule.date
                  startTime = workshopTalk.startTime
                  endTime = workshopTalk.endTime
                  room = track.trackTitle
                  found = true
                  break
                }
              }
            }
          }
          if (found) break
        }

        return {
          ...workshop,
          date,
          startTime,
          endTime,
          room,
          ...(date &&
            startTime &&
            endTime && {
              scheduleInfo: {
                date,
                timeSlot: { startTime, endTime },
                room,
              },
            }),
        }
      })
    } catch (error) {
      console.error('Error fetching schedule info for workshops:', error)
    }
  }

  return { workshops, workshopsError: proposalsError }
}

/**
 * What the per-host API read of one proposal needs from Sanity (#2135): the
 * proposal's own conference (whose domain is the API host), its topic objects
 * (the API returns ids) and file-attachment asset refs (the API returns none,
 * and the attachments panel writes the whole list back). Null unless the
 * speaker is on the proposal.
 */
export async function getProposalApiContext(
  id: string,
  speakerId: string,
): Promise<{
  conference: {
    _id: string
    title?: string
    startDate?: string
    endDate?: string
    domains?: string[]
    organization?: { _ref: string }
  } | null
  topics: { _id: string }[] | null
  files: { _key: string; file?: unknown }[] | null
} | null> {
  return clientRead.fetch(
    // groq-global-scoped: owner predicate — `$speakerId in speakers[]._ref`; a
    // foreign or missing id reads null alike.
    groq`*[_type == "talk" && _id == $id && $speakerId in speakers[]._ref][0]{
      "conference": conference->{ _id, title, startDate, endDate, domains, organization },
      "topics": topics[]->{ _id, title, color, slug, description },
      "files": attachments[_type == "fileAttachment"]{ _key, file }
    }`,
    { id, speakerId },
    { cache: 'no-store' },
  )
}
