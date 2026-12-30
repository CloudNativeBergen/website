import 'server-only'
import { nanoid } from 'nanoid'
import {
  clientWrite,
  clientReadUncached,
  clientReadCached,
} from '@/lib/sanity/client'
import { CONFERENCE_FILTER } from '@/lib/sanity/scoped'
import { createReference } from '@/lib/sanity/helpers'
import {
  getOrganizationRefViaParentConference,
  organizationField,
} from '@/lib/organization/sanity'
import {
  getOrganizerSpeakerIds,
  getOrganizerSpeakerIdsForOrg,
} from '@/lib/notification/sanity'
import { isOrganizerForOrg } from '@/lib/authz/organizer'
import { getViewerTeamKeys } from '@/lib/teams'
import {
  judgeConversationOpening,
  readConversationOpening,
} from '@/lib/content-judgement/conversation'
import type { Category } from '@/lib/content-judgement/questions'
import type {
  AccessSpeaker,
  ConversationListItem,
  ConversationParticipant,
  ConversationParty,
  ConversationPreference,
  ConversationStatus,
  ConversationType,
  ConversationView,
  ConversationViewCounts,
  ConversationWithContext,
  EmailOverride,
  InboxFilter,
  Message,
  MessageOrigin,
} from './types'
import {
  DEFAULT_CONVERSATION_PREFERENCE,
  INBOX_FILTERS,
  ORGANIZERS_GROUP,
} from './types'
import {
  proposalConversationId,
  sponsorConversationId,
  conversationLinkPath,
  truncateToGraphemeBoundary,
  WITHDRAWAL_ITEM,
  MessageExistsError,
  ORGANIZERS_LABEL,
} from './links'
import { SPEAKER_IMAGE_URL } from '@/lib/speaker/image-groq'

// Re-export the client-safe pure helpers so existing server importers keep
// their `./sanity` import surface (the definitions live in `./links`).
export { proposalConversationId, sponsorConversationId, conversationLinkPath }

/**
 * Server-only data layer for speaker↔organizer messaging (M1).
 *
 * DETERMINISTIC IDS (race-safe):
 * - a proposal thread has id `conversation.proposal.<proposalId>` and is created
 *   with `createIfNotExists`, so two concurrent starters converge on one doc;
 * - a preference has id `convpref.<conversationId>.<speakerId>` — ONE doc per
 *   pair, created with `createIfNotExists` + patch, so no array RMW race.
 *
 * SECURITY: actor/recipient ids are ALWAYS server-derived (`ctx.speaker._id`,
 * proposal speaker refs, organizer ids). No function here trusts a client to
 * say who they are.
 */

/** Deterministic id for the single (conversation, speaker) preference doc. */
export function conversationPreferenceId(
  conversationId: string,
  speakerId: string,
): string {
  return `convpref.${conversationId}.${speakerId}`
}

/** How many conversations / messages a single list page returns. */
const PAGE_SIZE = 20

const CONVERSATION_PROJECTION = `{
  "_id": _id,
  "conferenceId": conference._ref,
  "conferenceOrgId": conference->organization._ref,
  conversationType,
  "proposalId": proposal._ref,
  "proposalTitle": proposal->title,
  "proposalSpeakerIds": coalesce(proposal->speakers[]._ref, []),
  "createdById": createdBy._ref,
  "subjectSpeakerId": subjectSpeaker._ref,
  subject,
  createdAt,
  lastMessageAt,
  "status": coalesce(status, 'open'),
  "assignedTo": assignedTo->{ _id, name },
  archivedAt,
  "archivedBy": archivedBy->{ _id, name },
  "participants": participants[]{
    partyType,
    "speakerId": speaker._ref,
    "sponsorForConferenceId": sponsorForConference._ref,
    group
  }
}`

// ---------------------------------------------------------------------------
// Inbox view filtering (GROQ predicates applied BEFORE pagination)
// ---------------------------------------------------------------------------
//
// Every view filter is folded into the base `*[...]` predicate, ANDed in BEFORE
// the `| order(...) [0...PAGE_SIZE]` slice. This is deliberate: per-user archive
// lives in a SEPARATE preference document, so excluding archived rows only after
// the slice would silently shrink pages. The correlated preference subquery
// below keeps the exclusion in the predicate where it belongs.

/**
 * Correlated per-user-archive probe. The deterministic preference doc
 * `convpref.<conversationId>.<callerId>` archives this thread FOR THE CALLER iff
 * its `archivedAt >= the conversation's lastMessageAt` — the same timestamp rule
 * as the global archive, so a newer message auto-resurfaces it with no extra
 * write. `^._id` / `^.lastMessageAt` reach out to the conversation being
 * filtered; `$speakerId` is the caller. `count()` is 0 or 1 (the id is unique).
 */
const PREF_ARCHIVED_SUBQUERY =
  // groq-global-scoped: the matched id is CONSTRUCTED, not supplied — it is
  // `'convpref.' + ^._id + '.' + $speakerId`, where `^._id` is the conversation
  // the outer filter currently evaluating (tenant-scoped or an annotated cron sweep) and
  // `$speakerId` is the session caller. It can therefore only ever resolve the
  // one preference document belonging to that conversation and that user; no
  // input exists that would make it resolve a row in another tenant.
  "*[_id == 'convpref.' + ^._id + '.' + $speakerId && defined(archivedAt) && archivedAt >= ^.lastMessageAt]"
const NOT_USER_ARCHIVED = `count(${PREF_ARCHIVED_SUBQUERY}) == 0`
const USER_ARCHIVED = `count(${PREF_ARCHIVED_SUBQUERY}) > 0`

const STATUS_OPEN = "coalesce(status, 'open') == 'open'"
const STATUS_RESOLVED = "coalesce(status, 'open') == 'resolved'"
const STATUS_NOT_RESOLVED = "coalesce(status, 'open') != 'resolved'"
// Global archive: archived iff archivedAt >= lastMessageAt; a newer message
// pushes lastMessageAt past archivedAt → no longer archived (auto-resurface).
const NOT_GLOBALLY_ARCHIVED =
  '(!defined(archivedAt) || archivedAt < lastMessageAt)'
const GLOBALLY_ARCHIVED = '(defined(archivedAt) && archivedAt >= lastMessageAt)'
// The newest message's author (null when the thread has no messages yet).
// EXPORTED as the single home for this correlated projection so the stale-nudge
// job (nudge.ts) imports the SAME string — the last-author ordering can never
// drift between the inbox needs-reply filter and the nudge selection (R1).
export const LAST_AUTHOR_REF =
  // groq-global-scoped: correlated subquery — `conversation._ref == ^._id` keys
  // every message to the outer conversation row being
  // filtered; no input can widen it past that one thread.
  '*[_type == "message" && conversation._ref == ^._id] | order(createdAt desc, _id desc)[0].author._ref'
// Whether the thread has ANY message at all. EXPORTED and shared with the nudge
// job for the SAME reason as LAST_AUTHOR_REF (R1): both must agree on "a message
// exists". This gate replaces the old `defined(LAST_AUTHOR_REF)` existence
// check, which conflated "a message exists" with "its author has an author._ref"
// — a SPONSOR-authored message has NO `author` ref (sponsors have no speaker
// doc), so `defined(LAST_AUTHOR_REF)` was FALSE for a sponsor-last-message thread
// and the needs-reply tab/count/nudge silently dropped it while the Active-view
// row still showed a needs-reply badge (badge vs tab disagreed). (M3)
export const HAS_ANY_MESSAGE =
  // groq-global-scoped: correlated subquery — `conversation._ref == ^._id` keys
  // it to the outer conversation row, exactly as
  // LAST_AUTHOR_REF above.
  'count(*[_type == "message" && conversation._ref == ^._id]) > 0'
// Needs an organizer reply: not resolved AND at least one organizer exists AND a
// message EXISTS whose author is not an organizer. A sponsor-authored last
// message (null author ref) counts as non-organizer — `null in $organizerIds` is
// false, so `!(... in $organizerIds)` is true — so it correctly needs a reply,
// matching the JS derivation below. Uses $organizerIds — bound only for the
// `needs-reply` view. The `count($organizerIds) > 0` guard is LOAD-BEARING: with
// an empty organizer set `x in []` is false, so the negation would match EVERY
// thread vacuously (a misconfigured conference would flood the needs-reply view).
// No organizers means nobody can reply → needs-reply is empty (mirrors the JS
// derivation below and the nudge job's routing skip). (R2, M3)
const NEEDS_REPLY = `${STATUS_NOT_RESOLVED} && count($organizerIds) > 0 && ${HAS_ANY_MESSAGE} && !(${LAST_AUTHOR_REF} in $organizerIds)`

/**
 * The non-organizer access scope: a speaker sees only conversations they
 * created, are the subject speaker of, or are a proposal-speaker on. Exported as
 * ONE string so the inbox list and the view-count projection (S7) apply the
 * IDENTICAL scope — the tab badges can never count threads the list wouldn't
 * show. Binds `$speakerId`.
 *
 * G2a DECISION — KEPT on the legacy fields (NOT flipped to `participants[]`).
 * This GROQ predicate keys on `createdBy`/`subjectSpeaker`/`proposal->speakers`,
 * which stay correct: dual-write + migration 043 keep `createdBy`/
 * `subjectSpeaker` in sync, and `proposal->speakers[]._ref` is the LIVE source
 * (dereferenced per query). A `participants[]`-based predicate would (a) be a
 * snapshot that could diverge for proposal speaker changes made through paths
 * G2a does not sync (e.g. an admin proposal edit), and (b) be unable to express
 * the derive-fallback the JS resolver provides for a participants-less doc — so
 * it could not match legacy semantics exactly. Correctness over purity: the
 * predicate keeps reading the live legacy fields; the JS authz/recipient path
 * (which CAN express the fallback) is the one that flipped.
 */
export const SPEAKER_SCOPE_PREDICATE =
  '(conversationType != "sponsor" && (createdBy._ref == $speakerId || subjectSpeaker._ref == $speakerId || $speakerId in proposal->speakers[]._ref))'
// ^ The `conversationType != "sponsor"` clause is DEFENCE-IN-DEPTH (G2b). A
// sponsor thread has no `createdBy`/`subjectSpeaker`/`proposal->speakers` that
// could name a speaker, so it is ALREADY excluded from a speaker's scope by the
// three field checks; the explicit type guard makes that guarantee independent
// of a future field change and is covered by a test. The sponsor side is
// token-authed via the portal and never reaches a speaker inbox.

/**
 * The organizer inbox FILTER CHIPS (#916): the extra conjunct each chip adds on
 * top of a status view (`active` / `resolved` / `archived`). The chip-named
 * views of {@link rawViewPredicate} are exactly `active && <clause>`, so a chip
 * and its legacy `?view=` share one predicate string.
 */
const INBOX_FILTER_CLAUSES: Record<
  InboxFilter,
  { predicate: string; needsOrganizerIds: boolean; needsMyTeamKeys?: boolean }
> = {
  'needs-reply': { predicate: NEEDS_REPLY, needsOrganizerIds: true },
  // The thread's ROUTING team must be one of the caller's teams: a sponsor
  // thread maps to `sponsors`, everything else to `cfp` (the TEAMS-2 map).
  // INERT when the caller is on no team — `count($myTeamKeys) == 0` then
  // matches every thread, so the lens is a soft filter that never hides a
  // thread the caller would otherwise see. `$myTeamKeys` is bound by the caller.
  'my-teams': {
    predicate: `(count($myTeamKeys) == 0 || (conversationType == "sponsor" && "sponsors" in $myTeamKeys) || (conversationType != "sponsor" && "cfp" in $myTeamKeys))`,
    needsOrganizerIds: false,
    needsMyTeamKeys: true,
  },
  unassigned: { predicate: '!defined(assignedTo)', needsOrganizerIds: false },
  mine: {
    predicate: 'assignedTo._ref == $speakerId',
    needsOrganizerIds: false,
  },
}

/**
 * {@link rawViewPredicate} for `view` AND every chip in `filters` (#916). The
 * chips are organizer-only and ignored for a speaker; a chip equal to `view`
 * is not applied twice.
 */
export function inboxPredicate(
  view: ConversationView,
  filters: readonly InboxFilter[],
  isOrganizer: boolean,
): {
  predicate: string
  needsOrganizerIds: boolean
  needsMyTeamKeys?: boolean
} {
  const result = rawViewPredicate(view, isOrganizer)
  if (!isOrganizer) return result
  const parts = result.predicate ? [result.predicate] : []
  let { needsOrganizerIds, needsMyTeamKeys = false } = result
  for (const filter of new Set(filters)) {
    if (filter === view) continue
    const clause = INBOX_FILTER_CLAUSES[filter]
    parts.push(clause.predicate)
    needsOrganizerIds ||= clause.needsOrganizerIds
    needsMyTeamKeys ||= clause.needsMyTeamKeys ?? false
  }
  return { predicate: parts.join(' && '), needsOrganizerIds, needsMyTeamKeys }
}

/**
 * The RAW GROQ predicate for an inbox `view` (no leading ` && `, empty for
 * `all`), plus whether it references `$organizerIds` (only `needs-reply` does).
 * This is the single home for every view's filter so the inbox list
 * ({@link buildViewPredicate}) and the count-per-view projection
 * ({@link getConversationViewCounts}, S7) share EXACTLY the same predicates —
 * a badge count can never disagree with the list it labels. See
 * {@link ConversationView} for the full semantics; the ORGANIZER `active` set —
 * status open AND not globally archived AND not per-user archived — is the
 * shared base of the organizer-only views.
 */
export function rawViewPredicate(
  view: ConversationView,
  isOrganizer: boolean,
): {
  predicate: string
  needsOrganizerIds: boolean
  /** True only for `my-teams`: the caller binds `$myTeamKeys` for this view. */
  needsMyTeamKeys?: boolean
} {
  if (!isOrganizer) {
    // Speakers: only their OWN preference archive hides a thread. Global archive
    // and status are organizer-side concepts a speaker never filters on.
    switch (view) {
      case 'archived':
        return { predicate: USER_ARCHIVED, needsOrganizerIds: false }
      case 'all':
        return { predicate: '', needsOrganizerIds: false }
      default: // 'active'
        return { predicate: NOT_USER_ARCHIVED, needsOrganizerIds: false }
    }
  }
  const active = `${STATUS_OPEN} && ${NOT_GLOBALLY_ARCHIVED} && ${NOT_USER_ARCHIVED}`
  switch (view) {
    case 'needs-reply':
    case 'my-teams':
    case 'unassigned':
    case 'mine': {
      const clause = INBOX_FILTER_CLAUSES[view]
      return {
        predicate: `${active} && ${clause.predicate}`,
        needsOrganizerIds: clause.needsOrganizerIds,
        needsMyTeamKeys: clause.needsMyTeamKeys,
      }
    }
    case 'resolved':
      return {
        predicate: `${STATUS_RESOLVED} && ${NOT_GLOBALLY_ARCHIVED} && ${NOT_USER_ARCHIVED}`,
        needsOrganizerIds: false,
      }
    case 'archived':
      return {
        predicate: `(${GLOBALLY_ARCHIVED} || ${USER_ARCHIVED})`,
        needsOrganizerIds: false,
      }
    case 'all':
      return { predicate: '', needsOrganizerIds: false }
    default: // 'active'
      return { predicate: active, needsOrganizerIds: false }
  }
}

/**
 * Build the GROQ predicate FRAGMENT (leading ` && ...`, or empty for `all`) for
 * an inbox `view` — the inline form the list query ANDs into its base filter.
 * Thin wrapper over {@link inboxPredicate}.
 */
function buildViewPredicate(
  view: ConversationView,
  filters: readonly InboxFilter[],
  isOrganizer: boolean,
): {
  predicate: string
  needsOrganizerIds: boolean
  needsMyTeamKeys?: boolean
} {
  const { predicate, needsOrganizerIds, needsMyTeamKeys } = inboxPredicate(
    view,
    filters,
    isOrganizer,
  )
  return {
    predicate: predicate ? ` && ${predicate}` : '',
    needsOrganizerIds,
    needsMyTeamKeys,
  }
}

// ---------------------------------------------------------------------------
// Pure helpers (authz + recipient resolution). Server-derived ids only.
// ---------------------------------------------------------------------------

/**
 * Every participant of a conversation, as concrete speaker ids:
 * - proposal thread → the proposal's speakers ∪ organizers;
 * - general thread  → the creator ∪ subjectSpeaker ∪ organizers.
 * De-duplicated (a speaker who is also an organizer appears once). A general
 * thread's `subjectSpeaker` is the speaker an organizer targeted; it is absent
 * on speaker-created threads (where the creator IS the subject).
 *
 * READ FLIP (G2a): the id set is now expanded from the PARTY list
 * ({@link resolveParticipants}: dual-written `participants[]` preferred, legacy
 * derive as the safety-net fallback) rather than re-read straight off the legacy
 * fields. The `organizers` group expands via the caller-supplied `organizerIds`
 * at the SAME point the legacy logic seeded them, so WHO resolves is unchanged.
 * A `sponsor` party (reserved for G2b) carries no speaker id and is skipped by
 * the speaker system.
 */
export function resolveParticipantIds(
  conversation: Pick<
    ConversationWithContext,
    | 'conversationType'
    | 'proposalSpeakerIds'
    | 'createdById'
    | 'subjectSpeakerId'
    | 'participants'
  >,
  organizerIds: string[],
): string[] {
  const ids = new Set<string>()
  for (const party of resolveParticipants(conversation)) {
    if (party.partyType === 'speaker') {
      ids.add(party.speakerId)
    } else if (
      party.partyType === 'group' &&
      party.group === ORGANIZERS_GROUP
    ) {
      for (const id of organizerIds) ids.add(id)
    }
  }
  return Array.from(ids)
}

// ---------------------------------------------------------------------------
// Party model (G1 representation, G2a read flip).
//
// A conversation's participants are expressed as a list of PARTIES (speaker /
// sponsor / group). G1 introduced this representation and DUAL-WRITES it (below)
// alongside the legacy createdBy/subjectSpeaker/proposal fields; migration 043
// backfilled every existing document.
//
// G2a FLIPS the participant/authz READS onto {@link resolveParticipants}:
// `canAccessConversation`, `resolveParticipantIds` (⇒ `resolveRecipients`,
// `getConversationParticipants`) now prefer the stored `participants[]` and only
// DERIVE from the legacy fields as a safety-net fallback. The legacy fields and
// their projection are RETAINED (never removed) — they remain the fallback and
// still back the GROQ scope predicates, which stay on the legacy fields on
// purpose (they key on the LIVE `proposal->speakers[]`, and dual-write + 043
// keep them correct; a participants[]-based predicate could not express the
// derive fallback and would diverge for speaker edits G2a does not sync). The
// proposal thread's `participants[]` snapshot is kept in step with the live
// speaker set by {@link syncProposalConversationParticipants} on co-speaker
// add/remove. The `sponsor` party branch is exercised by SPONSOR features (G2b).
// ---------------------------------------------------------------------------

/**
 * Derive the party list from the LEGACY fields — the pre-party participant set,
 * in party form and in a STABLE order:
 * - proposal thread → one `speaker` party per proposal speaker, then the
 *   `organizers` group;
 * - general thread  → the creator, then the `subjectSpeaker` (when set), then
 *   the `organizers` group.
 *
 * The organizer team is ONE `group` party — NOT the expanded organizer id list.
 * Organizers are resolved from conference membership at read time, so a thread
 * records only THAT the organizer group is a party, never who is in it (mirrors
 * how `resolveParticipantIds` seeds the set with the live organizer ids rather
 * than storing them). This is the exact set `resolveParticipantIds` expresses,
 * with organizers collapsed to their group.
 */
function deriveParties(
  conversation: Pick<
    ConversationWithContext,
    | 'conversationType'
    | 'proposalSpeakerIds'
    | 'createdById'
    | 'subjectSpeakerId'
  >,
): ConversationParty[] {
  const parties: ConversationParty[] = []
  if (conversation.conversationType === 'proposal') {
    for (const id of conversation.proposalSpeakerIds) {
      parties.push({ partyType: 'speaker', speakerId: id })
    }
  } else if (conversation.conversationType === 'sponsor') {
    // A sponsor thread's non-organizer party is a `sponsor` party whose id
    // (the `sponsorForConference`) is NOT expressible from the legacy fields —
    // so it is ALWAYS written into `participants[]` at creation
    // ({@link ensureSponsorConversation}) and the stored array is authoritative.
    // This derive branch is unreachable for a real sponsor thread (they never
    // lack `participants[]`); it returns just the organizers group so a
    // hypothetical participants-less sponsor doc still resolves to a valid,
    // speaker-free party set rather than a bogus empty-id speaker party.
  } else {
    parties.push({ partyType: 'speaker', speakerId: conversation.createdById })
    if (conversation.subjectSpeakerId) {
      parties.push({
        partyType: 'speaker',
        speakerId: conversation.subjectSpeakerId,
      })
    }
  }
  parties.push({ partyType: 'group', group: ORGANIZERS_GROUP })
  return parties
}

/**
 * The G1 party RESOLVER: PREFERS the dual-written `participants[]` when present
 * and non-empty, otherwise DERIVES the identical set from the legacy fields
 * ({@link deriveParties}).
 *
 * This is the seam the read path flips onto in G2. In G1 no legacy read consumer
 * calls it — they keep their current logic — but the dual-write below constructs
 * the stored `participants[]` THROUGH this resolver (on a participants-less
 * context, so it takes the derive branch), which GUARANTEES the written array is
 * exactly what a legacy-only document resolves to. Tests prove the equivalence
 * `resolveParticipants(legacy) === resolveParticipants(dual-written)` for every
 * thread shape.
 */
export function resolveParticipants(
  conversation: Pick<
    ConversationWithContext,
    | 'conversationType'
    | 'proposalSpeakerIds'
    | 'createdById'
    | 'subjectSpeakerId'
    | 'participants'
  >,
): ConversationParty[] {
  if (conversation.participants && conversation.participants.length > 0) {
    return conversation.participants
  }
  return deriveParties(conversation)
}

/** A `participants[]` row as PROJECTED by GROQ (before {@link normalizeParties}). */
interface RawParty {
  partyType?: string | null
  speakerId?: string | null
  sponsorForConferenceId?: string | null
  group?: string | null
}

/**
 * Normalize the GROQ-projected `participants[]` into the {@link ConversationParty}
 * union, dropping any malformed / dangling row (e.g. a `speaker` party whose weak
 * ref was erased leaves `speakerId` null). Returns `undefined` for an
 * absent/empty array so {@link resolveParticipants} falls back to the legacy
 * derivation rather than treating "no parties" as a real empty set.
 */
function normalizeParties(
  raw: RawParty[] | null | undefined,
): ConversationParty[] | undefined {
  if (!raw || raw.length === 0) return undefined
  const parties: ConversationParty[] = []
  for (const p of raw) {
    if (p.partyType === 'speaker' && p.speakerId) {
      parties.push({ partyType: 'speaker', speakerId: p.speakerId })
    } else if (p.partyType === 'sponsor' && p.sponsorForConferenceId) {
      parties.push({
        partyType: 'sponsor',
        sponsorForConferenceId: p.sponsorForConferenceId,
      })
    } else if (p.partyType === 'group' && p.group) {
      parties.push({ partyType: 'group', group: p.group })
    }
  }
  return parties.length > 0 ? parties : undefined
}

/**
 * Serialize a {@link ConversationParty} to its stored `conversationParticipant`
 * object shape. Human-pointing refs (`speaker`, `sponsorForConference`) are WEAK
 * so a later GDPR erase never orphan-blocks — consistent with every other
 * messaging ref. Used for the single-object `message.authorParty`; array items
 * add a `_key` (see {@link partiesToStored}).
 */
function partyToStored(party: ConversationParty): Record<string, unknown> {
  if (party.partyType === 'speaker') {
    return {
      partyType: 'speaker',
      speaker: { ...createReference(party.speakerId), _weak: true },
    }
  }
  if (party.partyType === 'sponsor') {
    return {
      partyType: 'sponsor',
      sponsorForConference: {
        ...createReference(party.sponsorForConferenceId),
        _weak: true,
      },
    }
  }
  return { partyType: 'group', group: party.group }
}

/** Serialize parties for a `participants[]` array (each item needs a `_key`). */
function partiesToStored(
  parties: ConversationParty[],
): Record<string, unknown>[] {
  return parties.map((party) => ({ _key: nanoid(), ...partyToStored(party) }))
}

/**
 * The recipients of a new message: all participants EXCEPT the actor (an actor
 * is never notified about their own message — mirrors the hub's actor-exclusion
 * rule).
 */
export function resolveRecipients(
  conversation: Pick<
    ConversationWithContext,
    | 'conversationType'
    | 'proposalSpeakerIds'
    | 'createdById'
    | 'subjectSpeakerId'
    | 'participants'
  >,
  actorId: string,
  organizerIds: string[],
): string[] {
  return resolveParticipantIds(conversation, organizerIds).filter(
    (id) => id !== actorId,
  )
}

/**
 * Whether `speaker` may read/write `conversation`:
 * - any organizer; OR
 * - a proposal thread where the speaker is on the proposal; OR
 * - a general thread the speaker created OR is the subject speaker of (an
 *   organizer-initiated general thread targets a `subjectSpeaker`).
 *
 * READ FLIP (G2a): a non-organizer's access is now decided by SPEAKER-party
 * membership of the resolved party set ({@link resolveParticipants}:
 * `participants[]` preferred, legacy derive fallback) rather than a direct read
 * of the legacy fields. For a proposal thread the speaker parties ARE the
 * proposal speakers; for a general thread they are the creator (+ subject
 * speaker) — the same set the legacy field checks expressed.
 *
 * ORG-SCOPED ORGANIZER (B2, #642): organizer access no longer short-circuits on
 * the DEPRECATED GLOBAL `isOrganizer` flag (true for an organizer of ANY org,
 * which let a CNB organizer read an external tenant's thread by id). It now keys
 * on {@link isOrganizerForOrg} against the CONVERSATION'S OWN org
 * (`conferenceOrgId`, projected from `conference->organization`) — the same
 * org-scoped decision the middleware waist uses. A
 * conversation whose org the caller does not organize falls through to the
 * speaker-party check, so a cross-tenant organizer is denied.
 */
export function canAccessConversation(
  conversation: Pick<
    ConversationWithContext,
    | 'conversationType'
    | 'conferenceOrgId'
    | 'proposalSpeakerIds'
    | 'createdById'
    | 'subjectSpeakerId'
    | 'participants'
  >,
  speaker: AccessSpeaker,
): boolean {
  if (isOrganizerForOrg(speaker, conversation.conferenceOrgId ?? null)) {
    return true
  }
  return resolveParticipants(conversation).some(
    (party) => party.partyType === 'speaker' && party.speakerId === speaker._id,
  )
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/**
 * The organizer id set for the request's tenant, WITHOUT re-resolving the domain
 * conference when the caller already holds the resolved org.
 *
 * `getOrganizerSpeakerIds()` resolves the org itself, through
 * `getConferenceForCurrentDomain({ includeTicketSetup: true })` — a read the tRPC authorization waist
 * (`withOrgOrganizer` / `requireAdmin`) has ALREADY performed for this request
 * and stashed as `ctx.orgId`. Threading that value through removes the repeat
 * resolution without changing WHICH org is used: `ctx.orgId` and
 * `getOrganizationRefForCurrentConference()` are the same
 * `conference.organization._ref` of the same domain conference, by construction.
 *
 * The `undefined` / `null` distinction is load-bearing and FAILS CLOSED either
 * way: `undefined` means "I do not hold the org, resolve it" (legacy path);
 * `null` means "the request org could not be resolved", which
 * {@link getOrganizerSpeakerIdsForOrg} answers with an EMPTY set, never the
 * cross-org superset.
 */
async function organizerIdsForRequest(
  orgId?: string | null,
): Promise<string[]> {
  return orgId === undefined
    ? getOrganizerSpeakerIds()
    : getOrganizerSpeakerIdsForOrg(orgId)
}

/**
 * The proposal fields needed to authorize + seed a proposal conversation.
 *
 * TENANT-SCOPED (#616): `proposalId` is CLIENT input, so the request
 * conference's predicate lives IN the query — a foreign proposal returns `null`,
 * exactly like a nonexistent one (no existence oracle). The router's own
 * `conferenceId` compare on the result remains as a second, independent control
 * (the #863 posture). FAILS CLOSED on an unresolved conference: no query runs.
 */
export async function getProposalForConversation(
  proposalId: string,
  conferenceId: string,
): Promise<{
  conferenceId: string | null
  title: string | null
  speakerIds: string[]
} | null> {
  if (!conferenceId) return null
  const result = await clientReadUncached.fetch<{
    conferenceId: string | null
    title: string | null
    speakerIds: string[] | null
  } | null>(
    `*[conference._ref == $conferenceId && _type == "talk" && _id == $proposalId][0]{
      "conferenceId": conference._ref,
      title,
      "speakerIds": coalesce(speakers[]._ref, [])
    }`,
    { proposalId, conferenceId },
    { cache: 'no-store' },
  )
  if (!result) return null
  return {
    conferenceId: result.conferenceId,
    title: result.title,
    speakerIds: result.speakerIds ?? [],
  }
}

/**
 * The raw shape of {@link CONVERSATION_PROJECTION}: identical to
 * {@link ConversationWithContext} except `participants` arrives in the projected
 * {@link RawParty} shape (normalized below).
 */
type RawConversationWithContext = Omit<
  ConversationWithContext,
  'participants'
> & { participants?: RawParty[] | null }

/** A single conversation with its authorization/recipient context. */
export async function getConversationById(
  id: string,
): Promise<ConversationWithContext | null> {
  const result =
    await clientReadUncached.fetch<RawConversationWithContext | null>(
      // groq-global: this read RESOLVES the tenant of a (possibly client-
      // supplied) conversation id so the caller can refuse it — the projection
      // carries `conferenceId`/`conferenceOrgId`, and EVERY caller either
      // gates the result through `canAccessConversation` (org-scoped organizer
      // or participant) plus, where the id is client input, a
      // request-conference compare — or, in the sponsor portal router, never
      // accepts a client id at all: the id is server-derived from the
      // token-validated sponsor context (`sponsorConversationId(ctx.sfcId)`).
      // Either way a foreign id answers with the same NOT_FOUND as a
      // nonexistent one. Scoping it would blind the refusal (the
      // `getDocumentTenant` posture, #730).
      `*[_type == "conversation" && _id == $id][0]${CONVERSATION_PROJECTION}`,
      { id },
      { cache: 'no-store' },
    )
  if (!result) return null
  return {
    ...result,
    proposalSpeakerIds: result.proposalSpeakerIds ?? [],
    // Party model (G1): projected alongside the legacy fields. No legacy read
    // consumer uses it yet; it powers the G2 read-path flip.
    participants: normalizeParties(result.participants),
  }
}

// groq-global-scoped: point read by the DETERMINISTIC preference id
// `convpref.<conversationId>.<speakerId>`, constructed server-side from the
// session caller — it can only ever resolve the caller's OWN preference doc.
const PREFERENCE_BY_ID_SUBQUERY = `*[_type == "conversationPreference" && _id == $prefId][0]{ muted, emailOverride }`

/**
 * A conversation PLUS the caller's own preference for it, in ONE round trip.
 *
 * The two used to be separate fetches on the thread-open path (`getConversationById`
 * then `getConversationPreference`), which is a fixed +1 on every poll of an open
 * workspace. They are combined with the same OBJECT PROJECTION
 * {@link getConversationViewCounts} uses: two independent `*[...]` selections
 * evaluated server-side in a single request. Both bodies are the originals,
 * verbatim, so neither read's semantics move.
 *
 * The preference is fetched by its DETERMINISTIC id (`convpref.<convId>.<speakerId>`)
 * and `$speakerId` is always the session caller, so this can only ever resolve the
 * caller's OWN preference document — reading it before the access check on the
 * conversation discloses nothing the caller does not already own, and the caller
 * still learns nothing about the conversation unless the check passes.
 */
export async function getConversationWithPreference(
  id: string,
  speakerId: string,
): Promise<{
  conversation: ConversationWithContext | null
  preference: ConversationPreference
}> {
  const result = await clientReadUncached.fetch<{
    conversation: RawConversationWithContext | null
    preference: { muted?: boolean; emailOverride?: string } | null
  } | null>(
    // groq-global: the conversation root is the same tenant-RESOLVING point
    // read as `getConversationById` — callers gate the result through
    // `canAccessConversation`, or (sponsor portal) derive the id from the
    // token-validated context so no client id exists to gate. Foreign id ⇒
    // same NOT_FOUND as nonexistent. The preference root is the
    // annotated PREFERENCE_BY_ID_SUBQUERY below.
    `{
      "conversation": *[_type == "conversation" && _id == $id][0]${CONVERSATION_PROJECTION},
      "preference": ${PREFERENCE_BY_ID_SUBQUERY}
    }`,
    { id, prefId: conversationPreferenceId(id, speakerId) },
    { cache: 'no-store' },
  )
  const raw = result?.conversation ?? null
  return {
    conversation: raw
      ? {
          ...raw,
          proposalSpeakerIds: raw.proposalSpeakerIds ?? [],
          participants: normalizeParties(raw.participants),
        }
      : null,
    preference: normalizePreference(result?.preference),
  }
}

/**
 * The participant speaker docs for a conversation (id, name, image, organizer
 * flag), used to render a thread header.
 *
 * CDN-SERVED (#918 pattern). `clientReadCached` is the same authenticated client
 * as `clientReadUncached` — same read token, same access rights — differing only
 * in host (`apicdn.sanity.io`), so this reads exactly what it read before and
 * bills the separate, ~10x cheaper quota line. Staleness is acceptable HERE and
 * only here: the projection is a speaker's display name and avatar, which this
 * flow never writes, so there is no read-your-writes path through it — posting a
 * message re-reads the thread and its messages (both still live), not the
 * roster. WHICH speakers are looked up is still decided fresh, from the
 * just-read conversation and the organizer set.
 */
export async function getConversationParticipants(
  conversation: ConversationWithContext,
): Promise<ConversationParticipant[]> {
  // NO `orgId` PASS-THROUGH HERE, deliberately. Its only caller is
  // `message.getConversation`, a `protectedProcedure` that serves speakers as
  // well as organizers and therefore has no `ctx.orgId` to hand over — the
  // org-scoped organizer procedures are the ones that do. Resolving from the
  // domain is the correct (and only available) path.
  const organizerIds = await getOrganizerSpeakerIds()
  const ids = resolveParticipantIds(conversation, organizerIds)
  if (ids.length === 0) return []
  const organizerSet = new Set(organizerIds)
  const speakers = await clientReadCached.fetch<
    { _id: string; name: string; image?: string }[]
  >(
    // groq-global-scoped: `$ids` is a bounded, SERVER-derived set — the
    // participants of a conversation the router already authorized, plus this
    // request's organizer set. `speaker` is the deliberate cross-tenant
    // identity type (#615) with no tenant key of its own.
    `*[_type == "speaker" && _id in $ids]{
      _id,
      name,
      "image": ${SPEAKER_IMAGE_URL}
    }`,
    { ids },
  )
  return (speakers ?? []).map((s) => ({
    _id: s._id,
    name: s.name,
    image: s.image,
    isOrganizer: organizerSet.has(s._id),
  }))
}

// The newest message of the conversation row under projection, with its author
// context (inbox Who/What metadata, M6).
// groq-global-scoped: correlated subquery — `conversation._ref == ^._id` binds
// it to the outer, tenant-scoped conversation row it is projected from.
const LAST_MESSAGE_SUBQUERY = `*[_type == "message" && conversation._ref == ^._id] | order(createdAt desc) [0] {
      "authorId": author._ref,
      "authorName": author->name,
      "authorImage": coalesce(author->image.asset->url, author->imageURL),
      body
    }`

// The caller's OWN preference docs for one inbox page's conversations.
// groq-global-scoped: `$prefIds` are DETERMINISTIC ids
// (`convpref.<conversationId>.<callerId>`) constructed server-side from the
// (tenant-scoped) page rows and the session caller — no input can make them
// resolve another user's or another tenant's preference docs.
const PAGE_PREFS_SUBQUERY = `*[_type == "conversationPreference" && _id in $prefIds]{ "conversationId": conversation._ref, archivedAt, muted }`

/**
 * A speaker's inbox, newest activity first, keyset-paginated by `before` (the
 * `lastMessageAt` of the last item on the previous page).
 *
 * - organizers see EVERY conversation for the conference;
 * - a speaker sees only conversations they created, are a proposal-speaker on,
 *   or are the subject speaker of (an organizer-initiated general thread).
 *
 * Each row carries the caller's `unreadCount`: their unread `message_received`
 * notifications for that conversation, plus its {@link WITHDRAWAL_ITEM}. Rather than N per-row subqueries we run
 * ONE extra fetch of the caller's unread message links and count them in JS
 * against each row's two audience link variants (the caller only ever received
 * one variant, so matching both is simplest and correct). That fetch is SCOPED
 * to the current page's conversations (`link in $pageLinks`, ≤ 2×PAGE_SIZE
 * links) rather than the whole conference — an unscoped fetch with a fixed cap
 * silently zeroed page rows for a caller (e.g. an organizer) whose conference-
 * wide unread count exceeded the cap.
 *
 * Each row also carries Who/What metadata (M6):
 * - `lastMessage`: the newest message's author + a ~120-char excerpt (null for
 *   a conversation with no messages yet);
 * - `counterpart`: who the row is "with" for the caller's audience —
 *   ORGANIZERS see the speaker side (proposal → first proposal speaker;
 *   general → subject speaker, else the creator); SPEAKERS see the last
 *   message's author when that author is an organizer, else the collective
 *   'Organizers' label with no image (the organizer side has no single
 *   counterpart, so a label is the honest rendering).
 */
export async function listConversationsForSpeaker({
  speakerId,
  isOrganizer,
  conferenceId,
  before,
  beforeId,
  view = 'active',
  filters = [],
  orgId,
}: {
  speakerId: string
  isOrganizer: boolean
  conferenceId: string
  before?: string
  beforeId?: string
  view?: ConversationView
  /** Organizer filter chips ANDed onto `view` (#916); ignored for speakers. */
  filters?: InboxFilter[]
  /**
   * The REQUEST's organization, when the caller already resolved it (the tRPC
   * waist stashes it as `ctx.orgId`). Passing it skips this function's own
   * domain-conference resolution; see {@link organizerIdsForRequest} for the
   * `undefined` vs `null` (fail-closed) distinction.
   */
  orgId?: string | null
}): Promise<ConversationListItem[]> {
  // `$speakerId` is ALWAYS bound now: besides the non-organizer access scope, it
  // keys the correlated per-user-archive probe (organizers archive per-user too)
  // and the `mine` view. An unused binding (e.g. the `all` view) is harmless.
  const params: Record<string, unknown> = { conferenceId, speakerId }
  let cursor = ''
  if (before) {
    // Compound keyset cursor: order by (lastMessageAt desc, _id desc) so rows
    // that share an exact `lastMessageAt` are totally ordered and none is
    // skipped at a page boundary. Callers that only pass `before` (no
    // `beforeId`) keep the original strict-less-than behaviour.
    if (beforeId) {
      cursor =
        ' && (lastMessageAt < $before || (lastMessageAt == $before && _id < $beforeId))'
      params.before = before
      params.beforeId = beforeId
    } else {
      cursor = ' && lastMessageAt < $before'
      params.before = before
    }
  }

  let scope = ''
  if (!isOrganizer) {
    scope = ` && ${SPEAKER_SCOPE_PREDICATE}`
  }

  // Resolve the organizer id set UP FRONT for organizers: the `needs-reply`
  // view's GROQ filter needs it as a param, and every organizer row derives
  // `needsReply` in JS from it. It is cached (getOrganizerSpeakerIds), so the
  // second-batch reuse below costs nothing. Speakers resolve it in the second
  // batch (their counterpart rendering needs it) and never filter on needsReply.
  const organizerIdsUpFront = isOrganizer
    ? await organizerIdsForRequest(orgId)
    : null

  const {
    predicate: viewPredicate,
    needsOrganizerIds,
    needsMyTeamKeys,
  } = buildViewPredicate(view, filters, isOrganizer)
  if (needsOrganizerIds) {
    params.organizerIds = organizerIdsUpFront ?? []
  }
  // `my-teams` (organizer-only) filters on the caller's team keys; an empty set
  // makes the view inert (matches every active thread) — see rawViewPredicate.
  if (needsMyTeamKeys) {
    params.myTeamKeys = await getViewerTeamKeys(conferenceId, speakerId)
  }

  // `lastMessage` is a correlated subquery (newest message per conversation) so
  // the whole page stays ONE fetch; `speakerSide*` pre-resolves the speaker-side
  // counterpart (organizer audience) via the house
  // `coalesce(image.asset->url, imageURL)` speaker-image pattern.
  //
  // groq-global-scoped: the root filter OPENS with the literal tenant predicate
  // `conference._ref == $conferenceId`; the interpolations append only
  // module-built predicate fragments (speaker scope, keyset cursor, view
  // filter — each a ` && ...` conjunct assembled above from constants in this
  // file, never client text), so nothing can widen the read past the request's
  // conference.
  const query = `*[_type == "conversation" && conference._ref == $conferenceId${scope}${cursor}${viewPredicate}] | order(lastMessageAt desc, _id desc) [0...${PAGE_SIZE}] {
    "_id": _id,
    conversationType,
    subject,
    "proposalId": proposal._ref,
    "proposalTitle": proposal->title,
    "subjectSpeakerId": subjectSpeaker._ref,
    createdAt,
    lastMessageAt,
    "status": coalesce(status, 'open'),
    "assignedTo": assignedTo->{ _id, name, "image": ${SPEAKER_IMAGE_URL} },
    archivedAt,
    "lastMessage": ${LAST_MESSAGE_SUBQUERY},
    "speakerSideName": select(
      conversationType == "sponsor" => coalesce(participants[partyType == "sponsor"][0].sponsorForConference->sponsor->name, subject),
      conversationType == "proposal" => proposal->speakers[0]->name,
      defined(subjectSpeaker) => subjectSpeaker->name,
      createdBy->name
    ),
    // Sponsor logos are stored as inline SVG (not a URL usable in an <img>), so a
    // sponsor row deliberately has no counterpart image and falls back to an
    // initials avatar (the "else initial" branch) — the select() has no sponsor
    // case, so a sponsor thread yields null here.
    "speakerSideImage": select(
      conversationType == "proposal" => coalesce(proposal->speakers[0]->image.asset->url, proposal->speakers[0]->imageURL),
      defined(subjectSpeaker) => coalesce(subjectSpeaker->image.asset->url, subjectSpeaker->imageURL),
      coalesce(createdBy->image.asset->url, createdBy->imageURL)
    )
  }`

  const results = await clientReadUncached.fetch<RawConversationRow[]>(
    query,
    params,
    { cache: 'no-store' },
  )
  const rows = results ?? []
  if (rows.length === 0) return []

  // ONE extra read (see the combined projection below), SCOPED to THIS page's
  // conversations via `link in $pageLinks`
  // (both audience variants per row → ≤ 2×PAGE_SIZE links). This replaces an
  // unscoped conference-wide fetch with a fixed [0...500] cap that silently
  // zeroed page rows once a caller's total unread count crossed the cap
  // (organizers see EVERY conversation). Since M5 a collapsed notification
  // represents `count` unread messages (absent = 1, which also covers
  // pre-collapse per-message documents), so we SUM `coalesce(count, 1)` per link
  // in JS rather than counting documents.
  //
  // A SPEAKER caller additionally needs the organizer id set to decide whether
  // the last message's author is "an organizer" (their counterpart); organizers
  // don't (their counterpart is the pre-resolved speaker side), and the organizer
  // set is per-instance cached either way, so the inbox costs TWO round trips:
  // the page itself, then the combined page-scoped extras below.
  const pageLinks = rows.flatMap((row) => [
    conversationLinkPath(row, true),
    conversationLinkPath(row, false),
  ])
  // The caller's OWN preference docs for exactly this page's conversations,
  // fetched by their deterministic ids (`convpref.<convId>.<callerId>`). Used to
  // derive the DISPLAY `archived` boolean per row (the correlated subquery above
  // does the pre-pagination FILTERING; this cheap page-scoped read supplies the
  // per-user archive timestamp for the returned rows). Runs in the SAME parallel
  // batch as the unread fetch.
  const prefIds = rows.map((row) =>
    conversationPreferenceId(row._id, speakerId),
  )
  // ONE round trip for BOTH page-scoped reads, via the same OBJECT PROJECTION
  // {@link getConversationViewCounts} uses: two independent selections evaluated
  // server-side in a single request. The two query bodies below are the previous
  // standalone queries VERBATIM — same predicates, same params, same projected
  // fields — so this is a transport change only.
  const [pageExtras, organizerIds] = await Promise.all([
    clientReadUncached.fetch<{
      unread: { link: string | null; count: number }[] | null
      prefs:
        | {
            conversationId: string | null
            archivedAt: string | null
            muted: boolean | null
          }[]
        | null
    } | null>(
      // groq-global-scoped: both reads carry `conference._ref == $conferenceId`
      // or deterministic ids; the interpolated predicate only narrows them.
      `{
        "unread": *[_type == "notification" && recipient._ref == $speakerId && conference._ref == $conferenceId && !defined(readAt) && (notificationType == "message_received" && link in $pageLinks || link + "#messages" in $pageLinks && ${WITHDRAWAL_ITEM})]{ "link": select(notificationType == "message_received" => link, link + "#messages"), "count": coalesce(count, 1) },
        "prefs": ${PAGE_PREFS_SUBQUERY}
      }`,
      { speakerId, conferenceId, pageLinks, prefIds },
      { cache: 'no-store' },
    ),
    isOrganizer
      ? Promise.resolve<string[]>(organizerIdsUpFront ?? [])
      : organizerIdsForRequest(orgId),
  ])
  const unreadRows = pageExtras?.unread ?? []
  const prefRows = pageExtras?.prefs ?? []
  const organizerSet = new Set(organizerIds)
  const linkCounts = new Map<string, number>()
  for (const row of unreadRows ?? []) {
    if (row.link) {
      linkCounts.set(row.link, (linkCounts.get(row.link) ?? 0) + row.count)
    }
  }
  // Per-user archive timestamp keyed by conversation id (null archivedAt ignored).
  const prefArchivedAt = new Map<string, string>()
  // The caller's mute preference keyed by conversation id (V1g row mute glyph).
  const prefMuted = new Map<string, boolean>()
  for (const pref of prefRows ?? []) {
    if (pref.conversationId && pref.archivedAt) {
      prefArchivedAt.set(pref.conversationId, pref.archivedAt)
    }
    if (pref.conversationId && pref.muted) {
      prefMuted.set(pref.conversationId, true)
    }
  }

  const items = rows.map((row) => {
    // Match EITHER audience variant; the caller received only one of them.
    const unreadCount =
      (linkCounts.get(conversationLinkPath(row, true)) ?? 0) +
      (linkCounts.get(conversationLinkPath(row, false)) ?? 0)
    // A body that trims to nothing (only whitespace) produces an empty excerpt:
    // return no lastMessage at all so the row renders without a blank snippet
    // line, rather than an object carrying an empty string.
    const excerpt = row.lastMessage ? excerptOf(row.lastMessage.body ?? '') : ''
    // Timestamp archive semantics (both audiences): archived iff the archive
    // stamp is at least as recent as the last message; a newer message
    // auto-resurfaces the thread. A speaker sees ONLY their per-user archive; an
    // organizer sees the global archive OR their own per-user archive.
    const userArchiveStamp = prefArchivedAt.get(row._id)
    const userArchived =
      userArchiveStamp != null && userArchiveStamp >= row.lastMessageAt
    const globallyArchived =
      row.archivedAt != null && row.archivedAt >= row.lastMessageAt
    const archived = isOrganizer
      ? globallyArchived || userArchived
      : userArchived
    // needs-reply is an ORGANIZER concept: last message from a non-organizer and
    // not resolved. Always false for a speaker caller. The `organizerSet.size > 0`
    // guard mirrors the GROQ `count($organizerIds) > 0` guard: with NO organizers
    // (misconfigured conference or a transient organizer-fetch failure)
    // `!organizerSet.has(...)` is vacuously true, which would flag every thread —
    // nobody can reply, so needs-reply must be FALSE. (R2)
    //
    // A SPONSOR-authored last message has a null `authorId` (no author ref);
    // `organizerSet.has(null)` is false, so `!organizerSet.has(...)` is true and
    // the thread needs a reply — deliberately CONSISTENT with the GROQ
    // NEEDS_REPLY (HAS_ANY_MESSAGE + `!(LAST_AUTHOR_REF in $organizerIds)`) so the
    // row badge, the needs-reply tab, its count, and the nudge never disagree. (M3)
    const needsReply =
      isOrganizer &&
      organizerSet.size > 0 &&
      row.status !== 'resolved' &&
      row.lastMessage != null &&
      !organizerSet.has(row.lastMessage.authorId)
    // DIRECT-THREAD IDENTITY (S10), viewer-relative: the caller is personally
    // addressed — they ARE the subject speaker (organizer-initiated thread
    // about/to them) OR they are the assignee.
    const subjectSpeakerId = row.subjectSpeakerId ?? undefined
    const direct =
      subjectSpeakerId === speakerId || row.assignedTo?._id === speakerId
    return {
      _id: row._id,
      conversationType: row.conversationType,
      subject: row.subject,
      proposalId: row.proposalId,
      proposalTitle: row.proposalTitle,
      subjectSpeakerId,
      createdAt: row.createdAt,
      lastMessageAt: row.lastMessageAt,
      unreadCount,
      lastMessage:
        row.lastMessage && excerpt
          ? {
              authorId: row.lastMessage.authorId,
              authorName: row.lastMessage.authorName ?? 'Unknown',
              excerpt,
            }
          : null,
      counterpart: resolveCounterpart(row, isOrganizer, organizerSet),
      status: row.status,
      assignedTo: row.assignedTo
        ? {
            _id: row.assignedTo._id,
            name: row.assignedTo.name,
            image: row.assignedTo.image ?? undefined,
          }
        : null,
      needsReply,
      archived,
      muted: prefMuted.get(row._id) ?? false,
      direct,
    }
  })

  // ACTIVE-VIEW DIRECT GROUPING (S10b, organizer audience only): float direct
  // threads above non-direct ones. A STABLE partition WITHIN the fetched page —
  // the base fetch already orders by (lastMessageAt desc, _id desc), so recency
  // is preserved inside each group. TRADEOFF: because keyset pagination pages by
  // lastMessageAt, this groups direct-first only within each page, not globally
  // across page boundaries; a fully global grouping would need a second sort key
  // in the cursor. Accepted (maintainer): the first page — where it matters most
  // — is correctly grouped, and within-page recency is intact.
  if (isOrganizer && view === 'active' && filters.length === 0) {
    const directRows = items.filter((item) => item.direct)
    const rest = items.filter((item) => !item.direct)
    return [...directRows, ...rest]
  }
  return items
}

/** A raw inbox row as projected by GROQ, before counterpart/excerpt mapping. */
type RawConversationRow = Omit<
  ConversationListItem,
  | 'unreadCount'
  | 'lastMessage'
  | 'counterpart'
  | 'assignedTo'
  | 'needsReply'
  | 'archived'
  | 'muted'
  | 'subjectSpeakerId'
  | 'direct'
> & {
  // `subjectSpeaker._ref` — null for proposal / speaker-created threads.
  subjectSpeakerId: string | null
  lastMessage: {
    authorId: string
    authorName: string | null
    authorImage: string | null
    body: string | null
  } | null
  speakerSideName: string | null
  speakerSideImage: string | null
  // GROQ coalesces `status` to 'open'; `assignedTo`/`archivedAt` are null when
  // unset (or, for a weak assignee ref, when the speaker was erased).
  status: ConversationStatus
  assignedTo: { _id: string; name: string; image: string | null } | null
  archivedAt: string | null
}

/** Inbox snippet length — roughly two lines of a mobile row. */
const EXCERPT_LENGTH = 120

function excerptOf(body: string): string {
  const trimmed = body.trim()
  if (trimmed.length <= EXCERPT_LENGTH) return trimmed
  // Grapheme-safe cut so an emoji straddling the cap can't become a lone
  // surrogate (�) at the boundary.
  return `${truncateToGraphemeBoundary(trimmed, EXCERPT_LENGTH).trimEnd()}…`
}

/**
 * The audience-aware counterpart of an inbox row (see the
 * {@link listConversationsForSpeaker} doc for the full rules).
 */
function resolveCounterpart(
  row: RawConversationRow,
  isOrganizer: boolean,
  organizerSet: Set<string>,
): { name: string; image?: string } {
  if (isOrganizer) {
    return {
      name: row.speakerSideName ?? 'Speaker',
      image: row.speakerSideImage ?? undefined,
    }
  }
  const author = row.lastMessage
  if (author && organizerSet.has(author.authorId) && author.authorName) {
    return { name: author.authorName, image: author.authorImage ?? undefined }
  }
  return { name: ORGANIZERS_LABEL }
}

/**
 * Conversation COUNTS per inbox view for the tab badges (S7). ORGANIZERS get
 * `{ active, needsReply, mine, resolved, archived }`; SPEAKERS get
 * `{ active, archived }` (the organizer-only tabs are omitted).
 *
 * ONE GROQ round trip: a single object projection whose fields are each a
 * `count(*[<base> && <viewPredicate>])`, reusing the EXACT predicate strings the
 * inbox list applies ({@link rawViewPredicate} + {@link SPEAKER_SCOPE_PREDICATE})
 * so a badge can never disagree with the list it labels. The correlated
 * per-user-archive / last-author subqueries inside those predicates use `^`,
 * which resolves to the conversation being counted (one nesting level, exactly
 * as in the list query).
 *
 * COST: bounded and cheap — the counts scan only this conference's conversation
 * set (`conference._ref == $conferenceId`, plus the speaker scope for a
 * non-organizer), no pagination, no document bodies fetched; the per-view
 * `count()`s are evaluated server-side in the one request. It is meant to be
 * called alongside the first inbox page, not polled hot.
 */
export async function getConversationViewCounts({
  speakerId,
  isOrganizer,
  conferenceId,
  filters = [],
  orgId,
}: {
  speakerId: string
  isOrganizer: boolean
  conferenceId: string
  /**
   * The organizer's active filter chips (#916). Each CHIP count is narrowed by
   * the other selected chips, so its badge matches the list it would show; the
   * status counts (`active` / `resolved` / `archived`) stay unfiltered, since
   * the chips only apply to open threads.
   */
  filters?: InboxFilter[]
  /** See {@link listConversationsForSpeaker}'s `orgId`. */
  orgId?: string | null
}): Promise<ConversationViewCounts> {
  const params: Record<string, unknown> = { conferenceId, speakerId }
  // Conference scoping via the shared predicate constant (#616) — the
  // hand-written path for a dynamic multi-predicate query where scopedFetch's
  // single-body prepend does not fit.
  const base = `_type == "conversation" && ${CONFERENCE_FILTER}`
  const scope = isOrganizer ? '' : ` && ${SPEAKER_SCOPE_PREDICATE}`

  // Build one `count()` field per relevant view from the shared predicates.
  const views: ConversationView[] = isOrganizer
    ? [
        'active',
        'needs-reply',
        'my-teams',
        'unassigned',
        'mine',
        'resolved',
        'archived',
      ]
    : ['active', 'archived']
  // Stable field keys (the enum's hyphenated names aren't valid identifiers).
  const KEY: Record<string, keyof ConversationViewCounts> = {
    active: 'active',
    'needs-reply': 'needsReply',
    'my-teams': 'myTeams',
    unassigned: 'unassigned',
    mine: 'mine',
    resolved: 'resolved',
    archived: 'archived',
  }

  const fields: string[] = []
  for (const view of views) {
    const isChip = (INBOX_FILTERS as readonly string[]).includes(view)
    const { predicate, needsOrganizerIds, needsMyTeamKeys } = inboxPredicate(
      view,
      isChip ? filters : [],
      isOrganizer,
    )
    if (needsOrganizerIds) {
      params.organizerIds ??= await organizerIdsForRequest(orgId)
    }
    if (needsMyTeamKeys) {
      params.myTeamKeys ??= await getViewerTeamKeys(conferenceId, speakerId)
    }
    const filter = predicate ? ` && ${predicate}` : ''
    // groq-global-scoped: `base` opens the filter with `_type == "conversation"
    // && CONFERENCE_FILTER` (the shared #616 predicate constant), and the other
    // interpolations append only the module's own scope/view conjuncts — the
    // same fragments the (annotated) inbox list query applies.
    fields.push(`"${KEY[view]}": count(*[${base}${scope}${filter}])`)
  }

  const result = await clientReadUncached.fetch<Partial<
    Record<keyof ConversationViewCounts, number>
  > | null>(`{ ${fields.join(', ')} }`, params, { cache: 'no-store' })

  const counts: ConversationViewCounts = {
    active: result?.active ?? 0,
    archived: result?.archived ?? 0,
  }
  if (isOrganizer) {
    counts.needsReply = result?.needsReply ?? 0
    counts.myTeams = result?.myTeams ?? 0
    counts.unassigned = result?.unassigned ?? 0
    counts.mine = result?.mine ?? 0
    counts.resolved = result?.resolved ?? 0
  }
  return counts
}

/** A message row as projected by {@link listMessages} (before normalization). */
interface RawMessageRow {
  _id: string
  conversationId: string
  authorId: string | null
  body: string
  createdAt: string
  authorName?: string | null
  authorSponsorId?: string | null
  origin?: MessageOrigin | null
}

/**
 * A conversation's messages, NEWEST first, keyset-paginated by `before` (the
 * `createdAt` of the last item on the previous page). M2 reverses for display.
 */
export async function listMessages({
  conversationId,
  before,
  beforeId,
}: {
  conversationId: string
  before?: string
  beforeId?: string
}): Promise<Message[]> {
  const params: Record<string, unknown> = { conversationId }
  let cursor = ''
  if (before) {
    // Compound keyset cursor: order by (createdAt desc, _id desc) so messages
    // that share an exact `createdAt` (bulk / same-instant writes) are totally
    // ordered and none is skipped at a page boundary. Callers that only pass
    // `before` (no `beforeId`) keep the original strict-less-than behaviour.
    if (beforeId) {
      cursor =
        ' && (createdAt < $before || (createdAt == $before && _id < $beforeId))'
      params.before = before
      params.beforeId = beforeId
    } else {
      cursor = ' && createdAt < $before'
      params.before = before
    }
  }

  // groq-global-scoped: every row is keyed to ONE conversation the router has
  // ALREADY authorized (`canAccessConversation` runs before this is called, and
  // a conversation id is a dataset-wide key), and `${cursor}` appends only the
  // keyset comparisons built just above — no client text reaches the filter.
  const query = `*[_type == "message" && conversation._ref == $conversationId${cursor}] | order(createdAt desc, _id desc) [0...${PAGE_SIZE}] {
    "_id": _id,
    "conversationId": conversation._ref,
    "authorId": coalesce(author._ref, ""),
    body,
    createdAt,
    origin,
    authorName,
    "authorSponsorId": authorParty.sponsorForConference._ref
  }`

  const results = await clientReadUncached.fetch<RawMessageRow[]>(
    query,
    params,
    { cache: 'no-store' },
  )
  return (results ?? []).map((row) => ({
    _id: row._id,
    conversationId: row.conversationId,
    authorId: row.authorId ?? '',
    body: row.body,
    createdAt: row.createdAt,
    ...(row.origin ? { origin: row.origin } : {}),
    ...(row.authorName ? { authorName: row.authorName } : {}),
    ...(row.authorSponsorId ? { authorSponsorId: row.authorSponsorId } : {}),
  }))
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

/**
 * Ensure the single proposal conversation exists (deterministic id +
 * `createIfNotExists`, so the create is race-safe) and return its id. `subject`
 * is stored explicitly, defaulted to the proposal title.
 */
export async function ensureProposalConversation({
  conferenceId,
  proposalId,
  proposalTitle,
  createdById,
  proposalSpeakerIds,
}: {
  conferenceId: string
  proposalId: string
  proposalTitle: string
  createdById: string
  /**
   * The proposal's current speaker ids (party model, G1). Passed by the router
   * from the proposal it already fetched, so the dual-written `participants[]`
   * snapshots the proposal's speakers at thread creation — exactly what the
   * legacy read path derives from `proposal->speakers[]._ref` for a fresh thread.
   */
  proposalSpeakerIds: string[]
}): Promise<string> {
  const id = proposalConversationId(proposalId)
  const now = new Date().toISOString()
  // Party model (G1): dual-write `participants[]` alongside the legacy fields,
  // constructed THROUGH the read resolver (participants-less context → derive
  // branch) so the stored array is exactly what a legacy-only doc resolves to.
  const participants = partiesToStored(
    resolveParticipants({
      conversationType: 'proposal',
      proposalSpeakerIds,
      createdById,
    }),
  )
  await clientWrite
    .transaction()
    .createIfNotExists({
      _id: id,
      _type: 'conversation',
      conference: createReference(conferenceId),
      conversationType: 'proposal',
      proposal: { ...createReference(proposalId), _weak: true },
      // WEAK (#851): schema `weak: true` does not apply to API writes, and a
      // strong `createdBy` blocks GDPR erasure of the speaker who opened the
      // thread. Migration 041 weakens these; this keeps new writes weak.
      createdBy: { ...createReference(createdById), _weak: true },
      subject: (proposalTitle || 'Proposal').slice(0, 200),
      createdAt: now,
      lastMessageAt: now,
      participants,
    })
    .commit()
  return id
}

/**
 * Ensure the SINGLE sponsor↔organizer conversation for a `sponsorForConference`
 * exists and return its id (messaging G2b). Deterministic id
 * `conversation.sponsor.<sfcId>` + `createIfNotExists`, so the portal-send and
 * organizer-send paths converge on ONE document (the maintainer-locked
 * "one thread per sponsorForConference" UI; the model stays multi-thread-general
 * — this is simply the only thread a sponsor ever gets).
 *
 * PARTICIPANTS are the sponsor party + the organizers group, written directly
 * (NOT through {@link deriveParties}, which can't reconstruct a sponsor party
 * from the legacy fields — `participants[]` is authoritative for sponsor
 * threads). `subject` is the sponsor company name (snapshotted so the thread
 * renders without a deref, mirroring the proposal-title snapshot).
 *
 * CREATED-BY: unset for a PORTAL-initiated thread (a sponsor has no speaker doc;
 * schema `createdBy` relaxed to optional for exactly this). An ORGANIZER-
 * initiated thread passes `createdById` (the acting organizer) so the audit
 * trail still names a human when one exists — the cleaner of the two documented
 * options (relax-to-optional + acting-organizer-when-known).
 */
export async function ensureSponsorConversation({
  conferenceId,
  sponsorForConferenceId,
  sponsorName,
  createdById,
}: {
  conferenceId: string
  sponsorForConferenceId: string
  sponsorName: string
  /** The acting organizer for an ORG-initiated thread; omitted portal-side. */
  createdById?: string
}): Promise<string> {
  const id = sponsorConversationId(sponsorForConferenceId)
  const now = new Date().toISOString()
  const participants = partiesToStored([
    { partyType: 'sponsor', sponsorForConferenceId },
    { partyType: 'group', group: ORGANIZERS_GROUP },
  ])
  await clientWrite
    .transaction()
    .createIfNotExists({
      _id: id,
      _type: 'conversation',
      conference: createReference(conferenceId),
      conversationType: 'sponsor',
      subject: (sponsorName || 'Sponsor').slice(0, 200),
      createdAt: now,
      lastMessageAt: now,
      participants,
      // WEAK (#851): see `ensureProposalConversation`.
      ...(createdById
        ? { createdBy: { ...createReference(createdById), _weak: true } }
        : {}),
    })
    .commit()
  return id
}

/**
 * SNAPSHOT SYNC (G2a): re-derive a proposal thread's dual-written
 * `participants[]` from the proposal's CURRENT speaker set and patch it onto the
 * conversation. Call AFTER a co-speaker add/remove commits so the flipped read
 * path (which now PREFERS `participants[]`) resolves the LIVE speaker set rather
 * than the snapshot captured when the thread was first created — the divergence
 * flagged by the #564 badge.
 *
 * NO-OP when the proposal has no conversation thread yet: threads are created
 * lazily on the first message, so a co-speaker change on a never-messaged
 * proposal must NOT conjure a thread — we only PATCH an existing doc, never
 * create one (hence the existence probe rather than `createIfNotExists`).
 * NEVER-FAIL: a sync failure must never fail the (already committed) co-speaker
 * mutation, mirroring the `deleteMessageNotificationsFor` cleanup contract.
 */
export async function syncProposalConversationParticipants(
  proposalId: string,
  proposalSpeakerIds: string[],
): Promise<void> {
  try {
    const id = proposalConversationId(proposalId)
    const existingId = await clientReadUncached.fetch<string | null>(
      // groq-global-scoped: existence probe by the DETERMINISTIC thread id
      // (`conversation.proposal.<proposalId>`) of a proposal the calling
      // co-speaker mutation has already guarded to its own tenant; it projects
      // nothing but the id it was given.
      `*[_type == "conversation" && _id == $id][0]._id`,
      { id },
      { cache: 'no-store' },
    )
    if (!existingId) return
    // Re-derive THROUGH the resolver on a participants-less context (derive
    // branch), so the written array is exactly what the legacy read would yield
    // for these speakers — the same construction ensureProposalConversation uses.
    const participants = partiesToStored(
      resolveParticipants({
        conversationType: 'proposal',
        proposalSpeakerIds,
        createdById: '',
      }),
    )
    await clientWrite.patch(id).set({ participants }).commit()
  } catch (error) {
    console.error('Failed to sync proposal conversation participants:', error)
  }
}

/**
 * Create a free-standing general conversation (random id) and return its id.
 *
 * `subjectSpeakerId` is set ONLY when an organizer initiates a thread targeting
 * a speaker — it records who the conversation is ABOUT/with. Speaker-created
 * threads omit it (the creator IS the subject speaker).
 */
export async function createGeneralConversation({
  id: requestedId,
  conferenceId,
  createdById,
  subject,
  subjectSpeakerId,
}: {
  /** Server-derived stable id for retryable initiators such as outreach Tasks. */
  id?: string
  conferenceId: string
  createdById: string
  subject: string
  subjectSpeakerId?: string
}): Promise<string> {
  const id = requestedId ?? `conversation.${nanoid()}`
  const now = new Date().toISOString()
  // Party model (G1): dual-write `participants[]` (creator + optional subject
  // speaker + organizers group), constructed THROUGH the read resolver so it
  // matches the legacy derivation exactly.
  const participants = partiesToStored(
    resolveParticipants({
      conversationType: 'general',
      proposalSpeakerIds: [],
      createdById,
      subjectSpeakerId,
    }),
  )
  const document = {
    _id: id,
    _type: 'conversation',
    conference: createReference(conferenceId),
    conversationType: 'general',
    // WEAK (#851): both point at `speaker`; strong refs here block erasure.
    createdBy: { ...createReference(createdById), _weak: true },
    ...(subjectSpeakerId
      ? {
          subjectSpeaker: {
            ...createReference(subjectSpeakerId),
            _weak: true,
          },
        }
      : {}),
    subject: subject.slice(0, 200),
    createdAt: now,
    lastMessageAt: now,
    participants,
  }
  if (requestedId) await clientWrite.createIfNotExists(document)
  else await clientWrite.create(document)
  return id
}

/** Overlapping requests and retries land within minutes; anything later is a new event. */
const REPEAT_WINDOW_MS = 10 * 60 * 1000

/** Messages one fixed id can hold: the id itself, then `<id>.2` up to this number. */
const MAX_FIXED_IDS = 10

/**
 * What a fixed message id holds: nothing (`free`), a message posted within
 * {@link REPEAT_WINDOW_MS} (`repeat`), or an older one (`spent`). Reads the
 * document endpoint, which does not wait for the query index, so it sees a
 * message another request just wrote. A failed read or an unreadable
 * `_createdAt` is `spent`: telling people twice beats not telling them.
 */
async function fixedIdState(
  messageId: string,
): Promise<'free' | 'repeat' | 'spent'> {
  try {
    const doc = await clientReadUncached.getDocument(messageId)
    // getDocument('a,b') reads a list; validate the returned identity too.
    if (doc?._id !== messageId) return 'free'
    // An unreadable date gives NaN, which is never below the limit.
    return Date.now() - Date.parse(doc._createdAt) < REPEAT_WINDOW_MS
      ? 'repeat'
      : 'spent'
  } catch (error) {
    console.error(`Could not check for message ${messageId}:`, error)
    return 'spent'
  }
}

/**
 * Append a message AND bump the parent conversation's `lastMessageAt` in ONE
 * transaction (the two must never drift apart). Returns the created message.
 *
 * REOPEN-ON-REPLY (S3): pass `reopen: true` to ALSO set the conversation's
 * `status` back to `'open'` in the SAME transaction. The router sets this when a
 * NON-organizer replies to a `resolved` thread, so the speaker's follow-up
 * re-enters the organizer needs-reply queue atomically with the message write (no
 * window where the message exists but the thread is still resolved). Organizer
 * replies never pass it (an organizer answering a resolved thread keeps it
 * resolved).
 *
 * POST ONCE: pass `messageId` for an event that several requests may report.
 * When that message was stored less than {@link REPEAT_WINDOW_MS} ago nothing is
 * written, the conversation included, and this throws
 * {@link MessageExistsError}. An older one belongs to an earlier event, so the
 * new message takes the next numbered id (`<id>.2`, `<id>.3`, ...), each under
 * the same rule. After {@link MAX_FIXED_IDS} messages this throws: a random id
 * would let every repeat post again.
 */
export async function addMessage({
  messageId: fixedId,
  conversationId,
  authorId,
  sponsorAuthor,
  body,
  reopen = false,
  marketingTask,
  conversationType,
  origin,
  category,
}: (
  | { origin?: 'person'; category?: never }
  | { origin: 'system'; category: Category }
) & {
  /** A fixed id, for an event that several requests may report. */
  messageId?: string
  conversationId: string
  /**
   * The SPEAKER/organizer author id. Provide this OR {@link sponsorAuthor},
   * never both. A speaker author writes the legacy `author` ref plus a speaker
   * `authorParty`.
   */
  authorId?: string
  /**
   * A SPONSOR author (portal side, G2b): no speaker doc exists, so the message
   * stores a `sponsor` `authorParty` plus an `authorName` snapshot (the contact
   * person the sender picked) and leaves the `author` ref UNSET. Provide this OR
   * {@link authorId}, never both.
   */
  sponsorAuthor?: { sponsorForConferenceId: string; authorName: string }
  body: string
  /** Server-known type; sponsor threads never need an opening lookup. */
  conversationType?: ConversationType
  reopen?: boolean
  /** Server-authorized outreach Task; completion commits atomically with delivery. */
  marketingTask?: {
    id: string
    rev: string
    /**
     * Extra fields to land in the SAME compare-and-set patch — the outreach
     * `shortCode` backfill (short-links spec §2.2), which must not take a
     * second patch of its own: that would advance the revision this one
     * compare-and-sets on.
     */
    fields?: Record<string, unknown>
  }
}): Promise<Message> {
  const now = new Date().toISOString()
  let messageId = fixedId ?? `message.${nanoid()}`
  let fixedIdNumber = 1

  // DENORMALIZED tenant key (CaaS T1-1): a message has no conference key of its
  // own, so copy the organization down from the parent conversation's conference
  // at creation. Best-effort: absent before the 044 backfill.
  let snapshot =
    sponsorAuthor || conversationType === 'sponsor'
      ? null
      : await readConversationOpening(conversationId)
  const orgRef = await getOrganizationRefViaParentConference(
    conversationId,
    snapshot?.conferenceId,
  )

  // Build the author fields for the two shapes. A speaker author keeps the
  // legacy `author` ref + speaker `authorParty` (unchanged); a sponsor author
  // sets a `sponsor` `authorParty` + `authorName` snapshot with NO `author` ref
  // (relaxed to optional in the schema for exactly this case).
  const authorFields: Record<string, unknown> = sponsorAuthor
    ? {
        authorParty: partyToStored({
          partyType: 'sponsor',
          sponsorForConferenceId: sponsorAuthor.sponsorForConferenceId,
        }),
        authorName: sponsorAuthor.authorName,
      }
    : {
        // WEAK (#851): a strong `author` makes every speaker who ever sent a
        // message undeletable — the exact condition migration 041 clears.
        author: { ...createReference(authorId as string), _weak: true },
        authorParty: partyToStored({
          partyType: 'speaker',
          speakerId: authorId as string,
        }),
      }

  // Claim at most three times: unrelated parent edits must not starve delivery.
  // Every delivered message also leaves a marker, even on the plain fallback,
  // so lagging message queries cannot make a later reply look like an opening.
  const maxOpeningAttempts = 3
  for (let attempt = 0; ; attempt++) {
    const opening = snapshot
    const first =
      opening && !opening.hasMessages && attempt < maxOpeningAttempts

    const transaction = clientWrite
      .transaction()
      .create({
        _id: messageId,
        _type: 'message',
        conversation: createReference(conversationId),
        body,
        createdAt: now,
        ...(origin ? { origin } : {}),
        ...organizationField(orgRef),
        ...authorFields,
      })
      .patch(conversationId, (patch) => {
        if (first) patch = patch.ifRevisionId(opening._rev)
        patch = patch.setIfMissing({
          openedAt: now,
          ...(first && origin === 'system'
            ? {
                messageCategory: {
                  value: category,
                  source: 'system',
                  setAt: now,
                },
              }
            : {}),
        })
        return patch.set(
          reopen
            ? { lastMessageAt: now, status: 'open' }
            : { lastMessageAt: now },
        )
      })

    if (marketingTask) {
      transaction.patch(marketingTask.id, (patch) =>
        patch
          .ifRevisionId(marketingTask.rev)
          .set({ ...marketingTask.fields, messageId }),
      )
    }
    try {
      await transaction.commit()
    } catch (error) {
      const statusCode = (error as { statusCode?: number })?.statusCode ?? 0
      // Sanity documents that `create` fails on a taken id, but not the status,
      // and a revision conflict is a 409 too: ask whether the message is there.
      // Not after a 5xx or a lost answer, where it may be this call's own.
      if (fixedId && statusCode >= 400 && statusCode < 500) {
        const state = await fixedIdState(messageId)
        if (state === 'repeat') throw new MessageExistsError(messageId)
        if (state === 'spent') {
          if (++fixedIdNumber > MAX_FIXED_IDS)
            throw new Error(`No free message id left for ${fixedId}`)
          messageId = `${fixedId}.${fixedIdNumber}`
          continue
        }
      }
      if (first && statusCode === 409) {
        const latest = await readConversationOpening(conversationId)
        // An outreach Task also has a revision precondition. Only retry a
        // changed PARENT, never a stale Task revision (which must still refuse).
        if (latest && latest._rev !== opening._rev) {
          snapshot = latest
          continue
        }
      }
      throw error
    }
    if (first && origin !== 'system' && authorId) {
      judgeConversationOpening(opening, orgRef, authorId, body)
    }
    break
  }

  return {
    _id: messageId,
    conversationId,
    authorId: sponsorAuthor ? '' : (authorId as string),
    body,
    createdAt: now,
    ...(origin ? { origin } : {}),
    ...(sponsorAuthor
      ? {
          authorName: sponsorAuthor.authorName,
          authorSponsorId: sponsorAuthor.sponsorForConferenceId,
        }
      : {}),
  }
}

// ---------------------------------------------------------------------------
// Ticketing mutations (organizer-side thread state). Authz is enforced by the
// router BEFORE any of these run; they are pure writes.
// ---------------------------------------------------------------------------

/** Set a conversation's ticketing status ('open' | 'resolved'). */
export async function setConversationStatus(
  conversationId: string,
  status: ConversationStatus,
): Promise<void> {
  await clientWrite.patch(conversationId).set({ status }).commit()
}

/**
 * Assign (or, with `assigneeId === null`, unassign) the organizer responsible
 * for a conversation. The assignee ref is WEAK so erasing a speaker (GDPR)
 * doesn't orphan-block their deletion — consistent with the schema.
 */
export async function setConversationAssignee(
  conversationId: string,
  assigneeId: string | null,
): Promise<void> {
  if (assigneeId === null) {
    await clientWrite.patch(conversationId).unset(['assignedTo']).commit()
    return
  }
  await clientWrite
    .patch(conversationId)
    .set({ assignedTo: { ...createReference(assigneeId), _weak: true } })
    .commit()
}

/**
 * CLAIM-ON-REPLY (B1b): make `organizerId` the assignee IFF the conversation has
 * no assignee yet, and report whether this call is what claimed it.
 *
 * The write is a `setIfMissing`, NOT a read-then-write: two organizers replying
 * at the same moment both issue this patch, and Sanity applies only the first —
 * the second is a no-op on an already-set key. Ownership therefore cannot be
 * stolen by a slower request, and exactly ONE of the two callers is told it
 * claimed the thread. The caller's own `assignedTo` projection is only a cheap
 * pre-filter; THIS patch is the authority.
 *
 * The returned document is what decides the boolean, so a losing racer (and a
 * thread whose assignee ref exists but dereferences to nothing, e.g. after a
 * GDPR erase) correctly reports `false` rather than announcing a claim that did
 * not happen. The ref is WEAK, matching {@link setConversationAssignee} and the
 * schema, so erasing a speaker never orphan-blocks their deletion.
 */
export async function claimConversationIfUnassigned(
  conversationId: string,
  organizerId: string,
): Promise<boolean> {
  const updated = (await clientWrite
    .patch(conversationId)
    .setIfMissing({
      assignedTo: { ...createReference(organizerId), _weak: true },
    })
    .commit()) as { assignedTo?: { _ref?: string } } | null
  return updated?.assignedTo?._ref === organizerId
}

/**
 * Set/clear the GLOBAL organizer archive. Archiving stamps `archivedAt = now`
 * AND records `archivedBy` (the organizer who archived it) for the audit trail
 * (S6); because a thread is globally archived IFF `archivedAt >= lastMessageAt`,
 * a later message auto-resurfaces it with no further write. Unarchiving unsets
 * BOTH fields together (a cleared archive has no archiver). The `archiverId` ref
 * is WEAK so erasing a speaker (GDPR) doesn't orphan-block their deletion —
 * consistent with the other speaker refs on this doc.
 *
 * `archiverId` is required only when ARCHIVING (it records `archivedBy` for the
 * "Archived for everyone by X" audit line, V1f); it is IGNORED — and may be
 * omitted — when unarchiving, which clears both fields (V1-r3b). A cleared
 * archive has no archiver, so there is nothing to attribute.
 */
export async function setConversationArchived(
  conversationId: string,
  archived: boolean,
  archiverId?: string,
): Promise<void> {
  if (archived) {
    // The audit line ("Archived for everyone by X") depends on attribution —
    // an anonymous archive must be a programming error, not a silent row.
    if (!archiverId) {
      throw new Error('setConversationArchived: archiverId required to archive')
    }
    await clientWrite
      .patch(conversationId)
      .set({
        archivedAt: new Date().toISOString(),
        // The ref is WEAK so a later GDPR erase of that organizer never
        // orphan-blocks this doc.
        archivedBy: { ...createReference(archiverId), _weak: true },
      })
      .commit()
    return
  }
  await clientWrite
    .patch(conversationId)
    .unset(['archivedAt', 'archivedBy'])
    .commit()
}

// ---------------------------------------------------------------------------
// Preferences (doc-per-pair; no array RMW)
// ---------------------------------------------------------------------------

function normalizePreference(
  raw: { muted?: boolean; emailOverride?: string } | null | undefined,
): ConversationPreference {
  const emailOverride = raw?.emailOverride
  return {
    muted: raw?.muted ?? DEFAULT_CONVERSATION_PREFERENCE.muted,
    emailOverride:
      emailOverride === 'on' || emailOverride === 'off'
        ? emailOverride
        : DEFAULT_CONVERSATION_PREFERENCE.emailOverride,
  }
}

/**
 * One participant's (normalized) preference for a conversation.
 *
 * The READ PATH no longer uses this — `message.getConversation` gets the
 * caller's preference inside {@link getConversationWithPreference}'s single
 * projection. Its remaining caller is {@link setConversationPreference}, which
 * re-reads the document it just wrote: the transaction only `set`s the fields
 * the caller supplied, so the values of the untouched fields are not knowable
 * without reading. That makes this a READ-YOUR-WRITES read — it stays on the
 * live API, never the CDN.
 */
export async function getConversationPreference(
  conversationId: string,
  speakerId: string,
): Promise<ConversationPreference> {
  const id = conversationPreferenceId(conversationId, speakerId)
  const raw = await clientReadUncached.fetch<{
    muted?: boolean
    emailOverride?: string
  } | null>(
    // groq-global-scoped: point read by the DETERMINISTIC preference id
    // (`convpref.<conversationId>.<speakerId>`), both halves server-derived —
    // it can only resolve the one preference doc of that pair.
    `*[_type == "conversationPreference" && _id == $id][0]{ muted, emailOverride }`,
    { id },
    { cache: 'no-store' },
  )
  return normalizePreference(raw)
}

/**
 * The preferences of MANY participants in ONE query (used by the fan-out to
 * decide mute/email per recipient). Returns a map keyed by speaker id;
 * participants without a doc are simply absent (caller falls back to default).
 */
export async function getConversationPreferencesFor(
  conversationId: string,
  speakerIds: string[],
): Promise<Map<string, ConversationPreference>> {
  const map = new Map<string, ConversationPreference>()
  if (speakerIds.length === 0) return map
  const rows = await clientReadUncached.fetch<
    { speakerId: string; muted?: boolean; emailOverride?: string }[]
  >(
    // groq-global-scoped: keyed to ONE conversation the caller (the fan-out /
    // router) has already authorized, and to its server-resolved participant
    // ids — a conversation id is a dataset-wide key, so the rows cannot span
    // tenants.
    `*[_type == "conversationPreference" && conversation._ref == $conversationId && speaker._ref in $speakerIds]{
      "speakerId": speaker._ref,
      muted,
      emailOverride
    }`,
    { conversationId, speakerIds },
    { cache: 'no-store' },
  )
  for (const row of rows ?? []) {
    map.set(row.speakerId, normalizePreference(row))
  }
  return map
}

/** One speaker row as the message fan-out needs it (name / email / email default). */
interface FanoutSpeakerRow {
  _id: string
  name?: string
  email?: string
  messagingEmailDefault?: boolean
}

/**
 * The three MUTUALLY INDEPENDENT reads the message fan-out used to issue back to
 * back, in ONE round trip (same object-projection pattern as
 * {@link getConversationViewCounts}):
 *
 *  - the speaker rows for everyone we must name or email (author + recipients);
 *  - the recipients' per-conversation preferences (mute / email override);
 *  - optionally, the thread's message count, for FIRST-CONTACT detection.
 *
 * Nothing here feeds anything else here: the fan-out already knows the author,
 * the recipient set and the conversation before any of them runs, so serialising
 * them bought nothing and cost two round trips on every message sent. Each query
 * body is the previous standalone one, verbatim.
 *
 * `includeMessageCount` preserves the original conditional (V1-r3a): the count is
 * only READ when an organizer authored AND some recipient is a speaker, because
 * nothing else consumes it. Omitted, the field is simply not projected.
 */
export async function getMessageFanoutReads({
  conversationId,
  speakerIds,
  recipientIds,
  includeMessageCount,
}: {
  conversationId: string
  speakerIds: string[]
  recipientIds: string[]
  includeMessageCount: boolean
}): Promise<{
  speakers: Map<string, FanoutSpeakerRow>
  preferences: Map<string, ConversationPreference>
  messageCount: number | null
}> {
  const fields = [
    speakerIds.length > 0
      ? // groq-global-scoped: `$speakerIds` is the fan-out's SERVER-resolved
        // author+recipient set for an already-authorized conversation;
        // `speaker` is the cross-tenant identity type (#615).
        `"speakers": *[_type == "speaker" && _id in $speakerIds]{ _id, name, email, messagingEmailDefault }`
      : null,
    recipientIds.length > 0
      ? // groq-global-scoped: keyed to the ONE conversation the fan-out was
        // handed post-authz (a dataset-wide key) and its resolved recipients.
        `"preferences": *[_type == "conversationPreference" && conversation._ref == $conversationId && speaker._ref in $recipientIds]{
      "speakerId": speaker._ref,
      muted,
      emailOverride
    }`
      : null,
    includeMessageCount
      ? // groq-global-scoped: counts messages of that same single
        // already-authorized conversation.
        `"messageCount": count(*[_type == "message" && conversation._ref == $conversationId])`
      : null,
  ].filter((field): field is string => field !== null)

  const speakers = new Map<string, FanoutSpeakerRow>()
  const preferences = new Map<string, ConversationPreference>()
  if (fields.length === 0) return { speakers, preferences, messageCount: null }

  const result = await clientReadUncached.fetch<{
    speakers?: FanoutSpeakerRow[] | null
    preferences?:
      { speakerId: string; muted?: boolean; emailOverride?: string }[] | null
    messageCount?: number | null
  } | null>(
    `{ ${fields.join(', ')} }`,
    { conversationId, speakerIds, recipientIds },
    { cache: 'no-store' },
  )

  for (const row of result?.speakers ?? []) speakers.set(row._id, row)
  for (const row of result?.preferences ?? []) {
    preferences.set(row.speakerId, normalizePreference(row))
  }
  return {
    speakers,
    preferences,
    messageCount: includeMessageCount ? (result?.messageCount ?? 0) : null,
  }
}

/**
 * Upsert a participant's preference: `createIfNotExists` seeds the single
 * doc-per-pair with defaults, then a patch sets only the provided fields. This
 * is the race-safe alternative to editing a shared preferences array.
 */
export async function setConversationPreference({
  conversationId,
  speakerId,
  muted,
  emailOverride,
  archived,
}: {
  conversationId: string
  speakerId: string
  muted?: boolean
  emailOverride?: EmailOverride
  archived?: boolean
}): Promise<ConversationPreference> {
  const id = conversationPreferenceId(conversationId, speakerId)
  const set: Record<string, unknown> = {}
  const unset: string[] = []
  if (muted !== undefined) set.muted = muted
  if (emailOverride !== undefined) set.emailOverride = emailOverride
  // PER-USER archive: same timestamp semantics as the global archive — stamp
  // `archivedAt = now` to archive (a later message auto-resurfaces it), unset to
  // un-archive.
  if (archived !== undefined) {
    if (archived) set.archivedAt = new Date().toISOString()
    else unset.push('archivedAt')
  }

  // DENORMALIZED tenant key (CaaS T1-1): copy the organization down from the
  // parent conversation's conference at creation. Best-effort: absent before the
  // 044 backfill. Only stamped on the initial createIfNotExists.
  const orgRef = await getOrganizationRefViaParentConference(conversationId)

  const tx = clientWrite.transaction().createIfNotExists({
    _id: id,
    _type: 'conversationPreference',
    conversation: createReference(conversationId),
    speaker: createReference(speakerId),
    muted: false,
    emailOverride: 'default',
    ...organizationField(orgRef),
  })
  if (Object.keys(set).length > 0 || unset.length > 0) {
    tx.patch(id, (patch) => {
      let next = patch
      if (Object.keys(set).length > 0) next = next.set(set)
      if (unset.length > 0) next = next.unset(unset)
      return next
    })
  }
  await tx.commit()

  return getConversationPreference(conversationId, speakerId)
}

/**
 * Unread message counts for a set of proposal threads, keyed by `proposalId`,
 * for ONE caller (the speaker journey badge, V2b). Proposal threads deep-link to
 * a deterministic per-audience path (`/cfp/proposal/<id>#messages` for a speaker,
 * `/admin/proposals/<id>#messages` for an organizer) and unread state lives in
 * the caller's own `message_received` notifications, plus the
 * {@link WITHDRAWAL_ITEM} of a proposal (M5-collapsed: each carries
 * `count` unread messages, absent = 1). So we build BOTH audience link variants
 * for every requested proposal and run ONE bounded GROQ over the caller's unread
 * message notifications, summing `coalesce(count, 1)` per link back onto its
 * proposal.
 *
 * COST: exactly one round trip regardless of how many proposals are asked about
 * (zero proposals → no fetch). Reads ONLY the caller's own notifications
 * (`recipient._ref == $speakerId`), so a client naming arbitrary proposal ids can
 * never learn another user's unread state — no IDOR. The id set is de-duped and
 * capped so the `link in $links` set stays bounded.
 */
export async function getUnreadCountsByProposalIds({
  speakerId,
  conferenceId,
  proposalIds,
}: {
  speakerId: string
  conferenceId: string
  proposalIds: string[]
}): Promise<Record<string, number>> {
  const ids = Array.from(new Set(proposalIds)).slice(0, 200)
  if (ids.length === 0) return {}
  // Map each audience link variant back to its proposal; the caller only ever
  // received one variant, so matching both is simplest and correct.
  const linkToProposal = new Map<string, string>()
  for (const id of ids) {
    linkToProposal.set(
      conversationLinkPath(
        { _id: '', conversationType: 'proposal', proposalId: id },
        false,
      ),
      id,
    )
    linkToProposal.set(
      conversationLinkPath(
        { _id: '', conversationType: 'proposal', proposalId: id },
        true,
      ),
      id,
    )
  }
  const links = Array.from(linkToProposal.keys())
  const rows = await clientReadUncached.fetch<
    { link: string | null; count: number }[]
  >(
    // groq-global-scoped: `conference._ref == $conferenceId`; the interpolated
    // predicate only narrows it.
    `*[_type == "notification" && recipient._ref == $speakerId && conference._ref == $conferenceId && !defined(readAt) && (notificationType == "message_received" && link in $links || link + "#messages" in $links && ${WITHDRAWAL_ITEM})]{ "link": select(notificationType == "message_received" => link, link + "#messages"), "count": coalesce(count, 1) }`,
    { speakerId, conferenceId, links },
    { cache: 'no-store' },
  )
  const counts: Record<string, number> = {}
  for (const row of rows ?? []) {
    if (!row.link) continue
    const proposalId = linkToProposal.get(row.link)
    if (!proposalId) continue
    counts[proposalId] = (counts[proposalId] ?? 0) + row.count
  }
  return counts
}
