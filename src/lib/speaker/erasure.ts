/**
 * Right to erasure, Phase 1 — ANONYMISE IN PLACE (RunKonf/platform#52).
 *
 * The `speaker` document and every reference to it SURVIVE. Identifying fields
 * are overwritten; the operational records listed below are deleted or scrubbed.
 * Decided 2026-08-06 over two rejected alternatives, both recorded so neither
 * returns: weakening refs for a real delete (several consumers assume a speaker
 * resolves, so a missed read path becomes a public 500), and cascade delete
 * (destroys data belonging to people who requested nothing — a co-speaker's
 * talk, a reviewer's review).
 *
 * THE THREE PROPERTIES THIS MODULE IS BUILT AROUND
 *
 *  1. REPLACE, NEVER UNSET, for `name` / `slug` / `email`. Code throws on their
 *     absence — `SpeakerTable.tsx` (`speaker.name.toLowerCase()`),
 *     `formatSpeakerNames.ts` (`speaker.name.split(' ')`), `useProgramFilter.ts`
 *     — and unguarded `/speaker/${slug}` links would render
 *     `/speaker/undefined`. The null-crash sites are avoided BY CONSTRUCTION.
 *     `email` becomes an RFC 2606 `.invalid` address: undeliverable, and it can
 *     never be a verified OAuth email, so it can never re-match a login.
 *
 *  2. FIXED POINT. Every value is derived deterministically from `_id`, and
 *     `erasedAt` uses `setIfMissing` so a repeat preserves the ORIGINAL
 *     timestamp. {@link buildErasurePlan} emits only the ops that still change
 *     something, so a second run over an erased speaker produces an EMPTY plan
 *     and commits nothing. Run it twice: byte-identical convergence.
 *
 *  3. FAIL CLOSED ON THE TWO DESTRUCTIVE EDGES. The sole organizer of a
 *     conference is REFUSED (`conference.organizers[]` is `min(1)`; an org with
 *     no organizer is unmanageable). `bankingDetails` is scrubbed on UNPAID
 *     travel-support records ONLY, and "unpaid" means an explicitly recognised
 *     non-paid status — a missing or unknown status RETAINS, because deleting a
 *     paid record's banking details would destroy statutory accounting evidence
 *     (Norwegian bookkeeping, 5 years).
 *
 * STRUCTURE. A PURE core ({@link buildErasurePlan}, no I/O, fully unit-tested)
 * plus a thin {@link eraseSpeakerInPlace} wrapper that does the reads, one
 * transaction, the image-asset delete, cache revalidation and verification.
 * Mirrors `./merge.ts`, which is the closest existing operation.
 *
 * NOT ATOMIC END TO END, AND THAT IS DELIBERATE. Every document mutation is one
 * revision-guarded transaction, but the image ASSET delete cannot join it:
 * Sanity refuses to delete an asset while a reference to it is live, so the
 * unset must commit first. Nor can the Session Feedback FOLD: after a settle
 * wait, a fresh look unsets any code back on a talk the subject was alone on
 * (then sweeps it), and the responses go in chunks (so they cannot fail the
 * transaction), each followed by the post-commit sweep of the talk's
 * versions. Idempotency is what covers the gap — a failed run is re-run,
 * not repaired.
 *
 * MARKETING IMAGES (#1162). Every image of the speaker the marketing tools hold
 * — gallery assets about them or a talk they give, Task renders about either —
 * is removed from every post, variant and Task holding it and then DELETED,
 * unconditionally. See `./erasure-assets.ts`, which also names the hole: an
 * image with no subject is linked to nobody and is not found.
 *
 * POST VARIANTS (#1232). Every `socialPostVariant` loses its records of the
 * speaker (`mentions[]`: ref, handle, DID, name), and a body not yet posted
 * loses their tag and plain name. See `./erasure-mentions.ts`.
 *
 * SESSION FEEDBACK (#1438, speaker feedback spec §12.3). A talk whose ONLY
 * non-erased speaker is the subject loses its Feedback Code on every version
 * in the transaction, and its responses are folded into totals and deleted
 * after it; a talk with another live speaker is untouched. A version locked
 * in a release is never patched (it would fail the transaction on every run):
 * the talk is reported as held. See `./erasure-feedback.ts`.
 *
 * TALK PROFILE SNAPSHOT (#2078). The copy of the subject's profile that cfp
 * stores on a talk at submission is cleared whole, on every version of the
 * talk, one kept under a duplicate merged into them included. See
 * `./erasure-snapshots.ts`.
 *
 * SENT COMMUNICATIONS (#1265). Every `sponsorActivity` send record naming the
 * subject as a recipient — by ADDRESS, it holds no reference — has that
 * entry's name and email replaced by a marker; the subject, body and the rest
 * of the business record stay. See `./erasure-recipients.ts`.
 *
 * WHAT PHASE 1 DOES NOT ERASE — see `docs/SPEAKER_ERASURE_RUNBOOK.md`, which the
 * operator answers the data subject from. Badges, paid travel records and their
 * receipts, all free text (abstracts, outlines, review comments, message
 * bodies), Sanity revision history, and workshop-signup / volunteer records on
 * the attendee identity rail. "We erased your data" would be false.
 *
 * TENANCY. Erasure is GLOBAL by design: a speaker is a cross-org person
 * document and the right belongs to the person, not to any organizer. Every
 * read here is deliberately unscoped and annotated `groq-global:`. The admin
 * Privacy page calls this too, but only for a speaker exclusive to the
 * organizer's organization: `src/lib/privacy/org-erasure.ts` draws that line.
 */

import {
  revalidationsForTargets,
  type TagRevalidation,
} from '@/lib/cache/invalidation'
import {
  clientReadUncached as clientRead,
  clientWrite,
} from '@/lib/sanity/client'
import { setTimeout as sleep } from 'node:timers/promises'
import { groq } from 'next-sanity'
import {
  MINT_WRITE_BOUND_MS,
  SUBMIT_MAX_DURATION_S,
  SUBMIT_WRITE_BOUND_MS,
} from '@/lib/feedback/bounds'
import {
  COUNT_API_VERSION,
  deleteImageAssetIfOrphaned,
  type OrphanedAssetDeletion,
} from '@/lib/sanity/orphaned-asset'
import { commitWasRejected } from '@/lib/sanity/status'
import { maskedError, normalizeEmail } from './email'
import {
  fetchSpeakerAssetInputs,
  planSpeakerAssetErasure,
  type SpeakerAssetInputs,
} from './erasure-assets'
import {
  fetchSpeakerMentionInputs,
  planSpeakerMentionErasure,
  linkOnlySharedResidual,
  residualMentionVariants,
  type MentionIdentity,
  type SpeakerMentionInputs,
} from './erasure-mentions'
import {
  fetchSpeakerFeedbackInputs,
  planSpeakerFeedbackErasure,
  soleTalkIds,
  stillSubjectsAlone,
  residualSpeakerFeedback,
  type SpeakerFeedbackInputs,
  type SpeakerFeedbackPlan,
} from './erasure-feedback'
import {
  fetchSpeakerSnapshotInputs,
  planSpeakerSnapshotErasure,
  type SpeakerSnapshotInputs,
} from './erasure-snapshots'
// Not through the `@/lib/feedback/server` barrel: it loads the summary's
// email config, which asserts RESEND_API_KEY at import, and
// `pnpm erase-speaker` must run without the email key.
import {
  FoldError,
  foldTalkFeedback,
  sweepUnsetFeedbackCode,
  type Eligibility,
  type FoldOutcome,
} from '@/lib/feedback/fold'
import {
  fetchSponsorRecipientDocs,
  planSponsorRecipientRedaction,
  type SponsorActivityRecipientDoc,
} from './erasure-recipients'

// ---------------------------------------------------------------------------
// Field policy
// ---------------------------------------------------------------------------

/** The placeholder every erased speaker renders as. */
export const ERASED_SPEAKER_NAME = 'Deleted speaker'

/**
 * RFC 2606 reserves `.invalid` — guaranteed never to resolve, so the address is
 * undeliverable AND can never be presented as a verified OAuth email. That is
 * what makes re-login produce a FRESH speaker document rather than re-attaching
 * the erased one. Correct semantics, not a bug (PRD §1).
 */
export const ERASED_EMAIL_DOMAIN = 'anonymous.invalid'

/** Characters of `_id` that form the deterministic suffix. */
const ID_SUFFIX_LENGTH = 8

/**
 * Fields UNSET on the speaker document. Verified field by field against
 * `sanity/schemaTypes/speaker.ts` on 2026-08-14, not taken from the PRD table.
 *
 *  - `knownEmails`, `providers` — the login match keys. Clearing both is what
 *    makes the erased document unreachable by a future sign-in.
 *  - `ticketEmailGrants` — the provenance trail for addresses an ORGANIZER
 *    added to `knownEmails` off a ticket. Each entry holds the subject's own
 *    address twice (normalized and as registered), so clearing `knownEmails`
 *    without this one would leave the erased address sitting beside it.
 *  - `imageURL` — a GitHub/LinkedIn avatar URL encodes the account id.
 *  - `image` — the profile image REFERENCE. The asset document itself is
 *    deleted separately (see {@link eraseSpeakerInPlace}); unsetting the ref
 *    only removes the pointer, the photo stays live on `cdn.sanity.io`.
 *  - `mergedWith` — the duplicate-merge recovery trail. Each entry holds a copy
 *    of a speaker record that a merge deleted, so leaving it would keep name,
 *    email, bio and possibly gender/country alive on a document we have just
 *    told someone was erased. This unset covers the case where the SUBJECT is
 *    the survivor. The other direction — the subject is the person a merge
 *    DELETED, and their data now lives inside somebody else's trail — is not
 *    reachable by id (that document is gone) and not reachable by GROQ inside
 *    the `snapshot` JSON string either, so it has its own email-keyed sweep:
 *    see {@link MERGE_TRAIL_ERASURE} and `mergeTrailDocs`. The transaction
 *    cuts the trail down to bare ids; they are unset last, once the
 *    verification finds no talk profile snapshot ({@link dropMergedIds}).
 *  - `socialTagOptOut` / `socialTagOptOutAt` — a refusal to be @-mentioned in
 *    posts, and when it was made. `links` (the accounts it is ABOUT) is unset
 *    on the line above, so the pair describes nothing after an erasure; the
 *    timestamp is itself a dated fact about a person we have said is gone.
 *  - `consent.dataProcessing.ipAddress` — personal data. The surrounding
 *    `granted`/`grantedAt`/`privacyPolicyVersion` are RETAINED as proof of
 *    consent; minimality-versus-proof is an OPEN Phase 2 decision (PRD §1) and
 *    retaining is the conservative side of it.
 *
 * NOT UNSET: `_id` (referential identity — the point of the whole decision) and
 * `organizations` (tenancy guards read `organizations[]._ref`; unsetting it
 * makes the document unmanageable).
 */
export const ERASURE_UNSET_FIELDS = [
  'knownEmails',
  'ticketEmailGrants',
  'providers',
  'imageURL',
  'image',
  'links',
  'bio',
  'title',
  'flags',
  'gender',
  'genderSelfDescribe',
  'country',
  'pushSubscriptions',
  'pushPreferences',
  'messagingEmailDefault',
  'socialTagOptOut',
  'socialTagOptOutAt',
  // `talkPhotosOptOut(At)` deliberately stays: a protective preference with no personal data.
  'mergedWith',
  'consent.dataProcessing.ipAddress',
] as const

/**
 * Travel-support statuses that mean NOT PAID, enumerated positively.
 *
 * DELIBERATELY NOT `status !== 'paid'`. A missing, misspelt or future status
 * would satisfy that test and scrub the banking details of a record we cannot
 * prove is unpaid. The failure is asymmetric — retaining an unpaid record's
 * details is a privacy shortfall we can fix by hand; deleting a paid record's
 * details destroys accounting evidence we are legally obliged to keep. So the
 * unrecognised case RETAINS and is reported to the operator.
 *
 * Mirrors `TravelSupportStatus` in `@/lib/travel-support/types`, minus `paid`.
 */
export const UNPAID_TRAVEL_SUPPORT_STATUSES = [
  'draft',
  'submitted',
  'approved',
  'rejected',
] as const

/** Sanity document ids are safe to interpolate only if they look like this. */
const SAFE_ID = /^[A-Za-z0-9._-]+$/

/**
 * THE EMAIL-KEYED CLASS — the blind spot this operation has to defend against.
 *
 * `*[references($speakerId)]` finds everything that points AT the subject. It is
 * structurally blind to a document that records a person by their PLAINTEXT
 * EMAIL ADDRESS instead of by reference, because there is no reference to
 * follow. Such a document typically exists precisely because the person may not
 * have an account yet — an invitation to an address is the canonical shape — so
 * this is not an edge case, it is the normal state of an unaccepted invite.
 *
 * The failure mode is the worst one this operation has: the sweep completes,
 * `verifySpeakerErasure` reports CLEAN, and a document carrying the person's
 * address (and, for invitations, a LIVE BEARER TOKEN to their mailbox) survives.
 * We would have told them it was gone.
 *
 * TWO of these have already been missed at review — `coSpeakerInvitation`, and
 * `organizerInvitation`, which shipped in #880 three days before this operation
 * was written and had a production count of ZERO, so no test or query could have
 * noticed it. A count of zero is the DANGEROUS case, not the safe one: an
 * invite-gated launch means the first real use creates the hole.
 *
 * WHEN YOU ADD A DOCUMENT TYPE WITH AN EMAIL FIELD, decide whether it can hold a
 * SPEAKER's address. If it can, add it here AND to the query in
 * {@link fetchErasureInputs}. `erasure.emailKeyed.test.ts` scans every schema for
 * email-shaped fields and fails until the new one is recorded with a
 * disposition, so the next one is caught at REVIEW rather than by an erasure
 * that silently under-delivers.
 */
export const EMAIL_KEYED_ERASURE_SITES = [
  { type: 'coSpeakerInvitation', field: 'invitedEmail' },
  { type: 'organizerInvitation', field: 'invitedEmail' },
  { type: 'emailSignInToken', field: 'identifier' },
] as const

/**
 * THE MERGE TRAIL — the email-keyed class in its second shape (#1027).
 *
 * `speaker.mergedWith[]` (see `sanity/schemaTypes/speaker.ts`) keeps a copy of
 * every duplicate a merge deleted, on the SURVIVOR. For the survivor that is
 * covered: {@link ERASURE_UNSET_FIELDS} drops the whole array. For the person
 * who was merged AWAY it is not, and the gap is exactly the one the email-keyed
 * class exists for, arrived at from a new direction:
 *
 *  - their speaker document was DELETED, so `*[references($speakerId)]` has
 *    nothing to follow and their id resolves to nothing;
 *  - their name, address and bio sit inside `snapshot`, a JSON STRING, which
 *    GROQ cannot look inside at all.
 *
 * WHOSE DATA THIS ACTUALLY REACHES, stated precisely because the obvious story
 * is wrong. A CORRECT duplicate merge leaves the person a live survivor
 * document, and an erasure request from them lands on it and unsets `mergedWith`
 * wholesale — no sweep needed. What this sweep is for is the MIS-MERGE: two
 * different people folded together, so X's record now sits in Y's trail. X still
 * has (or later creates) their own document, X requests erasure, and the copy of
 * X inside Y's `mergedWith` is reached by nothing — no reference leads to it and
 * the values are inside a JSON string. Without this the tool reports done over
 * it. "Their id no longer resolves" describes the mechanism; it does not
 * discharge the obligation.
 *
 * The sweep runs from the subject's LIVE speaker document: no live document
 * means {@link buildErasurePlan} throws `Speaker not found` and nothing runs at
 * all. The runbook says what the operator does in that case.
 *
 * So the merge writes {@link MERGE_TRAIL_EMAIL_FIELD}: the deleted person's
 * normalised match set, as a TYPED ARRAY, which GROQ can select on. This sweep
 * uses it, and REDACTS rather than deletes — see {@link redactMergeTrailEntry}
 * for what survives and why.
 *
 * `actorId` is swept alongside it. An organizer who RAN a merge has their name
 * denormalised into `actorName` on the survivor; that one is reachable by id, so
 * it needs no email key, but it is the same field on the same entry and is
 * redacted in the same patch.
 */
export const MERGE_TRAIL_ERASURE = {
  type: 'speaker',
  field: 'mergedWith',
  emailField: 'loserEmails',
} as const

/** The typed match key inside a `mergedWith[]` entry. */
export const MERGE_TRAIL_EMAIL_FIELD = MERGE_TRAIL_ERASURE.emailField

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** A raw Sanity reference object. */
interface SanityReference {
  _ref: string
  _key?: string
  _type?: string
}

/** Minimal shape of an unprojected speaker document. */
export interface ErasureSpeakerDoc {
  _id: string
  _type: string
  _rev?: string
  name?: string
  email?: string
  knownEmails?: (string | null | undefined)[]
  slug?: { _type?: string; current?: string } | string
  erasedAt?: string
  image?: { asset?: SanityReference }
  /** Marketing files an erasure deleted or tried to (#1162). */
  erasedFileIds?: string[]
  [key: string]: unknown
}

/** A talk carrying `issuedSpeakerTickets` entries, matched by string not ref. */
export interface TicketTalkDoc {
  _id: string
  _rev?: string
  issuedSpeakerTickets?: Array<{
    _key?: string
    speakerId?: string
    email?: string
  }>
}

/** One `mergedWith[]` entry, as far as erasure cares. */
export interface MergeTrailEntry {
  _key?: string
  actorId?: string
  actorName?: string
  loserEmails?: (string | null | undefined)[]
  snapshot?: string
  [key: string]: unknown
}

/** A speaker carrying a merge trail that names the subject. */
export interface MergeTrailDoc {
  _id: string
  _rev?: string
  mergedWith?: MergeTrailEntry[]
}

/** Everything {@link buildErasurePlan} needs. Reads live in the wrapper. */
export interface ErasureInputs {
  speaker: ErasureSpeakerDoc | null
  /** `*[references($speakerId) && _id != $speakerId]`, unprojected. */
  referencingDocs: Array<Record<string, unknown>>
  /** Talks whose `issuedSpeakerTickets[]` name the subject by id or email. */
  ticketTalks: TicketTalkDoc[]
  /**
   * Documents matched by the subject's PLAINTEXT EMAIL rather than by a
   * reference — see {@link EMAIL_KEYED_ERASURE_SITES}. A SEPARATE READ, because
   * {@link referencingDocs} is structurally blind to them: an unaccepted
   * invitation points at the INVITER and holds no reference to the subject at
   * all.
   */
  emailKeyedDocs: Array<{ _id: string; _type: string }>
  /**
   * OTHER speakers whose `mergedWith[]` trail carries the subject — as the
   * person a merge deleted (matched on `loserEmails`) or as the organizer who
   * ran it (matched on `actorId`). See {@link MERGE_TRAIL_ERASURE}.
   */
  mergeTrailDocs: MergeTrailDoc[]
  /**
   * Sponsor send records (#1261) snapshotting the subject as a recipient by
   * ADDRESS. Redacted in place, never deleted — see `./erasure-recipients.ts`.
   */
  sponsorActivityDocs: SponsorActivityRecipientDoc[]
  /** Ids of OTHER documents already holding the target slug. */
  slugConflictIds: string[]
  /**
   * Image and file asset ids linked to the subject through the marketing
   * tools — see `./erasure-assets.ts`. Deleted UNCONDITIONALLY after the
   * transaction, not through the orphan check.
   */
  assetFileIds: string[]
  /** The documents about the subject and the holders of those files. */
  assets: SpeakerAssetInputs
  /**
   * Post variants holding the subject — recorded mentions, or an unposted
   * body naming them — and who they are to a variant. See
   * `./erasure-mentions.ts`.
   */
  mentions: SpeakerMentionInputs
  /**
   * The subject's talks with their versions, other live speakers and
   * response counts, for the Session Feedback branch (speaker feedback spec
   * §12.3). See `./erasure-feedback.ts`.
   */
  feedback: SpeakerFeedbackInputs
  /** Talk profile snapshots of the subject. See `./erasure-snapshots.ts`. */
  snapshots: SpeakerSnapshotInputs
  /** Erasure timestamp, injected so tests are deterministic. */
  now: string
}

/** One patch staged against a dependent document. */
export interface ErasureDocumentPatch {
  id: string
  type: string
  rev?: string
  set?: Record<string, unknown>
  unset?: string[]
  setIfMissing?: Record<string, unknown>
  append?: { path: string; items: unknown[] }
  /** Why, for the operator log. */
  reason: string
}

/** One dependent document deleted outright. */
export interface ErasureDocumentDelete {
  id: string
  type: string
  reason: string
}

/** A travel-support record whose banking details were NOT scrubbed, and why. */
export interface RetainedBankingRecord {
  id: string
  status: string
  reason: 'paid' | 'unrecognised-status'
}

/** What one of the `refusals` is about, for a caller that may not show its text. */
export interface ErasureRefusalTag {
  kind: 'soleOrganizer'
  conferenceId: string
}

/** The computed operation. Empty `refusals` means it may be committed. */
export interface ErasurePlan {
  speakerId: string
  targetName: string
  targetSlug: string
  targetEmail: string
  /**
   * The person's addresses, for the mailing lists at Resend. The transaction
   * erases them, so an already erased speaker has none.
   */
  emails: string[]
  /** `.set()` on the speaker — only fields that still differ. */
  speakerSet: Record<string, unknown>
  /** `.setIfMissing()` on the speaker — `erasedAt` only. */
  speakerSetIfMissing: Record<string, unknown>
  /** `.unset()` on the speaker — only fields still present. */
  speakerUnset: string[]
  /**
   * The `_rev` the speaker document was read at, so its patch can be
   * revision-guarded like every dependent patch. Without this the speaker is the
   * ONE document a concurrent edit could be silently clobbered on — exactly the
   * case the guard exists for, since a profile save is the most likely
   * concurrent write of all.
   */
  speakerRev?: string
  documentPatches: ErasureDocumentPatch[]
  documentDeletes: ErasureDocumentDelete[]
  /** Asset id to delete AFTER the transaction, or null. */
  imageAssetId: string | null
  /**
   * Marketing image and video files to delete AFTER the transaction,
   * UNCONDITIONALLY (#1162): an erasure means the image goes everywhere we hold
   * it, so the orphan check — which keeps a file anything still references —
   * is the wrong rule here.
   */
  linkedFileIds: string[]
  retainedBanking: RetainedBankingRecord[]
  /**
   * Her handles the scrub LEAVES in unposted text because another live
   * speaker's profile lists them (see `ErasureVerification`). Shown in the
   * dry run so the operator can decide before committing.
   */
  sharedByLinkOnly: {
    handle: string
    variantIds: string[]
    listedBy: string[]
  }[]
  /**
   * Talks with no other live speaker whose Feedback Responses are folded
   * AFTER the transaction (speaker feedback spec §12.3), in chunks, so a
   * large talk cannot fail the erasure.
   */
  feedbackFoldTalkIds: string[]
  /** Talks whose code the transaction unsets: swept after it (§4.2). */
  feedbackCodeTalkIds: string[]
  /**
   * Talks of that kind the erasure cannot finish this run: a version locked
   * in a release keeps its code, or the releases could not be listed. Never
   * patched (a locked version would fail the whole transaction); re-run.
   */
  feedbackHeld: SpeakerFeedbackPlan['held']
  /**
   * Talk documents whose profile snapshot this run cannot clear, and why: a
   * locked release copy, a snapshot that names nobody on a co-spoken talk, or
   * releases that could not be listed.
   */
  snapshotsHeld: { id: string; reason: string }[]
  /** Conference ids whose caches must be revalidated. */
  affectedConferenceIds: string[]
  /** Non-empty ⇒ the operation must not run. */
  refusals: string[]
  /** At most one per refusal; a refusal without one has only its text. */
  refusalTags: ErasureRefusalTag[]
  /** True when nothing at all would be written — the fixed point. */
  noop: boolean
}

/** Thrown for precondition failures. */
export class ErasureValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ErasureValidationError'
  }
}

// ---------------------------------------------------------------------------
// Deterministic values
// ---------------------------------------------------------------------------

function idSuffix(speakerId: string): string {
  return speakerId.slice(0, ID_SUFFIX_LENGTH)
}

/** `deleted-<first 8 of _id>` — deterministic, so a repeat is a no-op. */
export function erasedSlug(speakerId: string): string {
  return `deleted-${idSuffix(speakerId)}`
}

/** `deleted-<first 8 of _id>@anonymous.invalid`. */
export function erasedEmail(speakerId: string): string {
  return `deleted-${idSuffix(speakerId)}@${ERASED_EMAIL_DOMAIN}`
}

/**
 * The subject's email match-set: the display `email` plus every `knownEmails`
 * entry, normalised. This is what the email-keyed sweeps (co-speaker
 * invitations, sign-in tokens, issued speaker tickets) match on, and it is
 * DESTROYED by the same transaction that uses it — which is precisely why those
 * sweeps must share one transaction with the speaker patch.
 */
export function speakerEmailMatchSet(speaker: ErasureSpeakerDoc): string[] {
  const all = [speaker.email, ...(speaker.knownEmails ?? [])]
    .map((e) => normalizeEmail(typeof e === 'string' ? e : ''))
    .filter((e) => e.length > 0)
  return [...new Set(all)]
}

/** The deleted duplicates merged into this speaker, from its own trail. */
function mergedSpeakerIds(speaker: ErasureSpeakerDoc): string[] {
  const trail = Array.isArray(speaker.mergedWith) ? speaker.mergedWith : []
  return trail.flatMap((entry: MergeTrailEntry | null) =>
    typeof entry?.loserId === 'string' ? [entry.loserId] : [],
  )
}

/** True when an erasure already cut every entry down to its ids. */
function isTrailOfIds(trail: unknown): boolean {
  if (!Array.isArray(trail)) return false
  return trail.every((entry: MergeTrailEntry | null) =>
    Object.keys(entry ?? {}).every((key) =>
      ['_key', '_type', 'loserId'].includes(key),
    ),
  )
}

/** Union of two match sets, normalised and deduplicated. */
function mergeEmailSets(a: string[], b: string[]): string[] {
  return [
    ...new Set(
      [...a, ...b].map((e) => normalizeEmail(e)).filter((e) => e.length > 0),
    ),
  ]
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function isReference(value: unknown): value is SanityReference {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { _ref?: unknown })._ref === 'string'
  )
}

function refArray(value: unknown): SanityReference[] {
  return Array.isArray(value) ? value.filter(isReference) : []
}

function refPointsAt(value: unknown, id: string): boolean {
  return isReference(value) && value._ref === id
}

function currentSlug(speaker: ErasureSpeakerDoc): string | undefined {
  const { slug } = speaker
  if (typeof slug === 'string') return slug
  if (slug && typeof slug === 'object') return slug.current
  return undefined
}

/** True when the field is absent — `.unset()` on an absent field is a no-op. */
function isAbsent(doc: Record<string, unknown>, path: string): boolean {
  const parts = path.split('.')
  let cursor: unknown = doc
  for (const part of parts) {
    if (cursor === null || cursor === undefined) return true
    if (typeof cursor !== 'object') return true
    cursor = (cursor as Record<string, unknown>)[part]
  }
  return cursor === undefined
}

// ---------------------------------------------------------------------------
// The pure core
// ---------------------------------------------------------------------------

/**
 * Compute the whole operation without touching Sanity.
 *
 * Every op is emitted ONLY if it still changes something, which is what makes a
 * second run produce `noop: true` and commit nothing.
 *
 * NOTE FOR `src/server/tenancy.speakerRefs.test.ts`: this module never
 * CONSTRUCTS a speaker reference into `speakers[]` / `organizers[]` /
 * `featuredSpeakers[]`. It only FILTERS existing reference objects out of those
 * arrays, exactly as `./merge.ts` only repoints them — so, like merge, it
 * belongs in neither the construction set nor the guard set.
 */
export function buildErasurePlan(inputs: ErasureInputs): ErasurePlan {
  const { speaker, referencingDocs, ticketTalks, emailKeyedDocs, now } = inputs

  if (!speaker) {
    throw new ErasureValidationError('Speaker not found')
  }
  if (speaker._type !== 'speaker') {
    throw new ErasureValidationError(
      `Document ${speaker._id} is a ${speaker._type}, not a speaker`,
    )
  }
  if (speaker._id.startsWith('drafts.')) {
    throw new ErasureValidationError(
      'Refusing to erase a draft document; erase the published speaker',
    )
  }
  if (!SAFE_ID.test(speaker._id)) {
    throw new ErasureValidationError(
      `Speaker id ${JSON.stringify(speaker._id)} has an unexpected shape`,
    )
  }

  const speakerId = speaker._id
  const emails = speakerEmailMatchSet(speaker)
  const targetSlug = erasedSlug(speakerId)
  const targetEmail = erasedEmail(speakerId)

  const refusals: string[] = []
  const refusalTags: ErasureRefusalTag[] = []
  const documentPatches: ErasureDocumentPatch[] = []
  const documentDeletes: ErasureDocumentDelete[] = []
  const retainedBanking: RetainedBankingRecord[] = []
  const affectedConferenceIds = new Set<string>()

  // --- the speaker document itself ----------------------------------------

  // REPLACE, never unset. Emitted only where the value still differs, so a
  // repeat writes nothing.
  const speakerSet: Record<string, unknown> = {}
  if (speaker.name !== ERASED_SPEAKER_NAME) {
    speakerSet.name = ERASED_SPEAKER_NAME
  }
  if (currentSlug(speaker) !== targetSlug) {
    speakerSet.slug = { _type: 'slug', current: targetSlug }
  }
  if (speaker.email !== targetEmail) {
    speakerSet.email = targetEmail
  }

  // The profile snapshots on their talks (#2078). One may be kept under a
  // duplicate merged into them, and only `mergedWith` leads there. So the trail
  // is cut down to the ids of the deleted duplicates (no personal data), never
  // dropped here: a snapshot this run leaves, or one put back while it runs,
  // would be invisible to a re-run, which would then report CLEAN. They are
  // dropped once the verification finds none (`dropMergedIds`).
  const snapshotPlan = planSpeakerSnapshotErasure(inputs.snapshots)
  const mergedIds = [...new Set(mergedSpeakerIds(speaker))]
  if (mergedIds.length > 0 && !isTrailOfIds(speaker.mergedWith)) {
    speakerSet.mergedWith = mergedIds.map((loserId) => ({
      _key: loserId,
      _type: 'speakerMergeRecord',
      loserId,
    }))
  }

  const speakerUnset = ERASURE_UNSET_FIELDS.filter(
    (field) =>
      !isAbsent(speaker, field) &&
      !(field === 'mergedWith' && mergedIds.length > 0),
  ) as string[]

  // The marketing files this erasure deletes, RECORDED on the speaker in the
  // same transaction that strips their last links. After it, nothing else
  // leads to them: a file whose delete fails would be invisible to a re-run
  // and to `--verify`. With the ids recorded, a re-run retries every one still
  // stored and verification counts them. Asset ids, not personal data.
  // Written only when the set grows, so a repeat writes nothing.
  const recordedFileIds = Array.isArray(speaker.erasedFileIds)
    ? speaker.erasedFileIds.filter((id) => typeof id === 'string')
    : []
  const assetPlan = planSpeakerAssetErasure(
    speakerId,
    inputs.assetFileIds,
    inputs.assets,
  )
  const nextFileIds = [...new Set([...recordedFileIds, ...assetPlan.fileIds])]
  if (nextFileIds.length > recordedFileIds.length) {
    speakerSet.erasedFileIds = nextFileIds
  }

  // `setIfMissing` so a repeat PRESERVES the original erasure timestamp — the
  // date the request was answered is itself a record.
  const speakerSetIfMissing: Record<string, unknown> = speaker.erasedAt
    ? {}
    : { erasedAt: now }

  const speakerRev = typeof speaker._rev === 'string' ? speaker._rev : undefined

  // A slug already held by ANOTHER document would produce two speakers on one
  // URL. Held by THIS document is the second run, and must pass.
  const foreignSlugHolders = inputs.slugConflictIds.filter(
    (id) => id !== speakerId,
  )
  if (foreignSlugHolders.length > 0) {
    refusals.push(
      `Target slug "${targetSlug}" is already used by ${foreignSlugHolders.join(', ')}`,
    )
  }

  const imageAssetId = isReference(speaker.image?.asset)
    ? speaker.image.asset._ref
    : null

  // --- dependent documents -------------------------------------------------

  for (const raw of referencingDocs) {
    const doc = raw as Record<string, unknown> & { _id: string; _type: string }
    const id = String(doc._id)
    const type = String(doc._type ?? 'unknown')
    const rev = typeof doc._rev === 'string' ? doc._rev : undefined
    if (id === speakerId) continue

    switch (type) {
      case 'conference': {
        const patch = planConferencePatch(
          doc,
          speakerId,
          rev,
          refusals,
          refusalTags,
        )
        if (patch) documentPatches.push(patch)
        affectedConferenceIds.add(id)
        break
      }

      case 'talk': {
        // `talk.speakers[]` anonymises in place (see `default`), but the
        // talk's conference has the name cached: its pages, and the Feedback
        // Code index behind the attendee page (speaker feedback spec §5.1).
        const conferenceRef = (doc.conference as { _ref?: unknown } | null)
          ?._ref
        if (typeof conferenceRef === 'string') {
          affectedConferenceIds.add(conferenceRef)
        }
        break
      }

      case 'imageGallery': {
        // UNTAG ONLY (owner decision, 2026-08-14). Conference photography is
        // group photography: deleting the frame would destroy an image of other
        // people who requested nothing, with no way to know who else is in it.
        // Same mechanism as `untagSpeakerFromImage` in `@/lib/gallery/sanity` —
        // drop the entry from `speakers[]` and leave a tombstone in
        // `untaggedSpeakers[]`. The tombstone is LOAD-BEARING and is why this
        // does not simply strip both arrays: `updateGalleryImage` reads it to
        // refuse a re-tag, so removing it would let an organizer re-tag the
        // erased person onto the photo later.
        const patch = planGalleryUntag(doc, speakerId, rev)
        if (patch) documentPatches.push(patch)
        break
      }

      case 'travelSupport': {
        // Only when the subject is the SUBJECT of the record. A `reviewedBy`
        // match is an organizer audit ref and is retained — it resolving to the
        // placeholder is anonymise-in-place working as intended.
        if (!refPointsAt(doc.speaker, speakerId)) break
        const status = typeof doc.status === 'string' ? doc.status : ''
        const unpaid = (
          UNPAID_TRAVEL_SUPPORT_STATUSES as readonly string[]
        ).includes(status)
        if (!unpaid) {
          retainedBanking.push({
            id,
            status: status || '(missing)',
            reason: status === 'paid' ? 'paid' : 'unrecognised-status',
          })
          break
        }
        if (doc.bankingDetails === undefined) break
        documentPatches.push({
          id,
          type,
          rev,
          // The WHOLE object, never a partial unset: `bankingDetails` requires
          // at least one of `iban`/`accountNumber`, so dropping those two
          // individually leaves a document that fails its own validation.
          unset: ['bankingDetails'],
          reason: `unpaid travel support (status=${status})`,
        })
        break
      }

      case 'notification': {
        // The subject's own inbox is deleted. A notification where the subject
        // is merely the ACTOR belongs to somebody else's inbox — the weak ref
        // is left to resolve to the placeholder rather than destroying another
        // person's record. Its free-text title may still name them; the hub
        // hard-deletes at 90 days. Stated in the runbook, not papered over.
        if (refPointsAt(doc.recipient, speakerId)) {
          documentDeletes.push({ id, type, reason: 'recipient is the subject' })
        }
        break
      }

      case 'conversationPreference':
      case 'dashboardConfig':
      case 'speakerDinnerChoice':
      case 'scheduledReminderLog': {
        if (refPointsAt(doc.speaker, speakerId)) {
          documentDeletes.push({ id, type, reason: 'owned by the subject' })
        }
        break
      }

      case 'coSpeakerInvitation': {
        // Matched by EMAIL, per PRD §3: `invitedEmail`/`invitedName` are plain
        // strings describing a person who may have no account at all, and
        // `invitedEmail` is `required().email()` so it cannot be blanked. An
        // invitation the subject SENT is left alone — `invitedBy` anonymises in
        // place and the invited person's data is not the subject's to erase.
        const invited = normalizeEmail(
          typeof doc.invitedEmail === 'string' ? doc.invitedEmail : '',
        )
        if (invited && emails.includes(invited)) {
          documentDeletes.push({
            id,
            type,
            reason: 'invitation addressed to the subject',
          })
        }
        break
      }

      default:
        // Everything else anonymises in place: `review.reviewer`,
        // `message.author`, `talk.speakers[]`, `invitationLetter.issuedBy`,
        // `sponsorActivity.createdBy`, `speakerBadge.speaker` (badges are
        // platform#46, explicitly out of Phase 1), and the conversation refs.
        break
    }
  }

  // --- issued speaker tickets (string-keyed, invisible to `references()`) ---

  for (const talk of ticketTalks) {
    const entries = talk.issuedSpeakerTickets ?? []
    const targets = entries.filter(
      (entry) =>
        entry.speakerId === speakerId ||
        (entry.email ? emails.includes(normalizeEmail(entry.email)) : false),
    )
    const keyed = targets.filter(
      (entry) => typeof entry._key === 'string' && SAFE_ID.test(entry._key),
    )
    if (keyed.length === 0) continue
    documentPatches.push({
      id: talk._id,
      type: 'talk',
      rev: talk._rev,
      unset: keyed.map(
        (entry) => `issuedSpeakerTickets[_key=="${entry._key}"]`,
      ),
      reason: 'issued speaker ticket carries a plaintext email snapshot',
    })
  }

  // --- email-keyed records with no reference to the subject at all ---------

  // Deduplicated against the reference-derived deletes above, because an
  // ACCEPTED invitation is reachable by BOTH paths while an unaccepted one is
  // reachable only here.
  const alreadyQueued = new Set(documentDeletes.map((d) => d.id))
  for (const doc of emailKeyedDocs) {
    if (alreadyQueued.has(doc._id)) continue
    alreadyQueued.add(doc._id)
    documentDeletes.push({
      id: doc._id,
      type: doc._type,
      reason:
        doc._type === 'emailSignInToken'
          ? 'sign-in token for the subject’s address'
          : 'addressed to the subject by email, with no reference to them ' +
            '(carries their plaintext address and a live bearer token)',
    })
  }

  // --- marketing images of the subject (#1162) ----------------------------

  // Their patches and deletes join the one transaction, so every holder has
  // let go of a file before the file itself is deleted after it.
  documentPatches.push(...assetPlan.patches)
  documentDeletes.push(...assetPlan.deletes)
  refusals.push(...assetPlan.refusals)

  // --- post variants recording or naming the subject (#1232) --------------

  // A variant the image branch already patches gets ONE patch, so it keeps
  // one revision guard: a second guarded patch of the same document in the
  // same transaction would be refused against the revision the first wrote.
  const mentionPlan = planSpeakerMentionErasure(speakerId, inputs.mentions)
  for (const patch of mentionPlan.patches) mergeInto(documentPatches, patch)
  refusals.push(...mentionPlan.refusals)

  // --- the merge trail on OTHER speakers ----------------------------------

  // The subject's own trail is unset with the rest of the speaker patch; this
  // is the other direction — their data copied onto somebody ELSE by a merge
  // that deleted one of their documents. See {@link MERGE_TRAIL_ERASURE}.
  for (const doc of inputs.mergeTrailDocs) {
    if (doc._id === speakerId) continue
    const patch = planMergeTrailRedaction(doc, speakerId, emails, now, refusals)
    if (patch) documentPatches.push(patch)
  }

  // --- sent-communication records (#1265) ----------------------------------

  // The recipient snapshot on a sponsor send record. Name and address out, the
  // record of the send itself left standing. See `./erasure-recipients.ts`.
  // Merged into an existing patch of the same document for the same reason
  // the mentions branch is: one document, one revision guard.
  for (const doc of inputs.sponsorActivityDocs) {
    const patch = planSponsorRecipientRedaction(doc, emails, refusals)
    if (patch) mergeInto(documentPatches, patch)
  }

  // --- Session Feedback on talks no live speaker is left on (§12.3) -------

  // The code is unset here, in the transaction; the responses are folded
  // after it. A talk the ticket branch already patches gets ONE patch, so it
  // keeps one revision guard (the ticket's, read with the arrays it rewrites).
  const feedbackPlan = planSpeakerFeedbackErasure(speakerId, inputs.feedback)
  for (const patch of feedbackPlan.patches) mergeInto(documentPatches, patch)

  // --- the profile snapshot on their talks (#2078) -------------------------

  // Merged for the same reason: a talk can hold a ticket, a code and a
  // snapshot, and gets one patch with one revision guard.
  for (const patch of snapshotPlan.patches) mergeInto(documentPatches, patch)

  const noop =
    refusals.length === 0 &&
    Object.keys(speakerSet).length === 0 &&
    Object.keys(speakerSetIfMissing).length === 0 &&
    speakerUnset.length === 0 &&
    documentPatches.length === 0 &&
    documentDeletes.length === 0 &&
    imageAssetId === null &&
    assetPlan.fileIds.length === 0 &&
    feedbackPlan.foldTalkIds.length === 0

  return {
    speakerId,
    targetName: ERASED_SPEAKER_NAME,
    targetSlug,
    targetEmail,
    emails: emails.filter((email) => email !== targetEmail),
    speakerSet,
    speakerSetIfMissing,
    speakerUnset,
    speakerRev,
    documentPatches,
    documentDeletes,
    imageAssetId,
    linkedFileIds: assetPlan.fileIds,
    retainedBanking,
    sharedByLinkOnly: linkOnlySharedResidual(speakerId, inputs.mentions),
    feedbackFoldTalkIds: feedbackPlan.foldTalkIds,
    feedbackCodeTalkIds: feedbackPlan.codeTalkIds,
    feedbackHeld: feedbackPlan.held,
    snapshotsHeld: snapshotPlan.held,
    affectedConferenceIds: [...affectedConferenceIds],
    refusals,
    refusalTags,
    noop,
  }
}

/**
 * Add `patch` to `patches`, or merge it into the patch of the same document
 * already there: one document gets ONE patch, so it keeps one revision guard
 * (a second guarded patch of it in the same transaction would be refused
 * against the revision the first wrote). The first patch's guard is kept.
 */
function mergeInto(
  patches: ErasureDocumentPatch[],
  patch: ErasureDocumentPatch,
): void {
  const same = patches.find((p) => p.id === patch.id)
  if (!same) {
    patches.push(patch)
    return
  }
  if (patch.set) same.set = { ...same.set, ...patch.set }
  if (patch.unset) same.unset = [...(same.unset ?? []), ...patch.unset]
  same.reason = `${same.reason}; ${patch.reason}`
}

/**
 * Remove the subject from a conference's curation arrays.
 *
 * REFUSES the last organizer. `conference.organizers[]` is `required().min(1)`,
 * and an organization with no organizer cannot be administered by anyone — the
 * erasure would strand the tenant. The operator appoints a replacement first.
 *
 * An organizer TEAM whose only member is the subject is REMOVED WHOLE rather
 * than left with an empty `members[]`, which is also `required().min(1)`. Teams
 * are documented as "a SOFT LENS for routing notifications, never an
 * access-control boundary", so an empty one routes to nobody; deleting it is
 * what min(1) is there to express. Reported to the operator either way.
 */
function planConferencePatch(
  doc: Record<string, unknown>,
  speakerId: string,
  rev: string | undefined,
  refusals: string[],
  tags: ErasureRefusalTag[],
): ErasureDocumentPatch | null {
  const id = String(doc._id)
  const set: Record<string, unknown> = {}
  const reasons: string[] = []

  const organizers = refArray(doc.organizers)
  if (organizers.some((r) => r._ref === speakerId)) {
    const remaining = organizers.filter((r) => r._ref !== speakerId)
    if (remaining.length === 0) {
      tags.push({ kind: 'soleOrganizer', conferenceId: id })
      refusals.push(
        `${speakerId} is the only organizer of conference ${id}; ` +
          'appoint a replacement organizer before erasing them ' +
          '(conference.organizers[] is min(1))',
      )
    } else {
      set.organizers = remaining
      reasons.push('organizers[]')
    }
  }

  const featured = refArray(doc.featuredSpeakers)
  if (featured.some((r) => r._ref === speakerId)) {
    set.featuredSpeakers = featured.filter((r) => r._ref !== speakerId)
    reasons.push('featuredSpeakers[]')
  }

  if (Array.isArray(doc.teams)) {
    const teams = doc.teams as Array<Record<string, unknown>>
    let teamsChanged = false
    const nextTeams: Array<Record<string, unknown>> = []
    for (const team of teams) {
      const members = refArray(team.members)
      if (!members.some((r) => r._ref === speakerId)) {
        nextTeams.push(team)
        continue
      }
      teamsChanged = true
      const remaining = members.filter((r) => r._ref !== speakerId)
      if (remaining.length === 0) {
        reasons.push(`team "${String(team.key ?? team.title ?? '?')}" removed`)
        continue
      }
      nextTeams.push({ ...team, members: remaining })
      reasons.push(`team "${String(team.key ?? team.title ?? '?')}" members`)
    }
    if (teamsChanged) set.teams = nextTeams
  }

  if (Object.keys(set).length === 0) return null
  return {
    id,
    type: 'conference',
    rev,
    set,
    reason: `curation: ${reasons.join(', ')}`,
  }
}

/** Drop the subject from `speakers[]`, tombstone them in `untaggedSpeakers[]`. */
function planGalleryUntag(
  doc: Record<string, unknown>,
  speakerId: string,
  rev: string | undefined,
): ErasureDocumentPatch | null {
  const id = String(doc._id)
  const tagged = refArray(doc.speakers).find((r) => r._ref === speakerId)
  const alreadyUntagged = refArray(doc.untaggedSpeakers).some(
    (r) => r._ref === speakerId,
  )
  if (!tagged && alreadyUntagged) return null

  const patch: ErasureDocumentPatch = {
    id,
    type: 'imageGallery',
    rev,
    reason: 'gallery untag (the photograph itself is retained)',
  }
  if (tagged) {
    // Prefer the `_key` selector the existing mechanism uses; fall back to
    // `_ref` when a legacy entry has no key. Both are validated before they
    // reach the interpolated selector.
    const selector =
      typeof tagged._key === 'string' && SAFE_ID.test(tagged._key)
        ? `speakers[_key=="${tagged._key}"]`
        : `speakers[_ref=="${speakerId}"]`
    patch.unset = [selector]
  }
  if (!alreadyUntagged) {
    patch.setIfMissing = { untaggedSpeakers: [] }
    patch.append = {
      path: 'untaggedSpeakers',
      // A tombstone pointing at the (surviving, anonymised) speaker document.
      // `untaggedSpeakers` is a STRONG ref in the schema, matching the existing
      // writer in `@/lib/gallery/sanity`.
      items: [
        {
          _type: 'reference',
          _ref: speakerId,
          _key: `untagged-${speakerId}`,
        },
      ],
    }
  }
  return patch
}

/**
 * REDACT, don't delete — what an erasure does to one `mergedWith[]` entry.
 *
 * The entry is somebody else's audit record as well as the subject's data: it
 * is how an organizer explains why two profiles became one, and it is the only
 * account of a deletion that has already happened. Dropping it whole would
 * destroy that account to satisfy a right that only reaches the PERSONAL parts
 * of it.
 *
 * So the SHAPE survives and the VALUES go. Kept: `mergedAt`, `actorId`,
 * `survivorId`, `loserId`, and the snapshot's `fields` (which side each choice
 * came from, and why) and `references` (how many documents were repointed).
 * None of that is the subject's data — ids are already the anonymised or
 * dangling kind this whole operation is built on, and a repoint count describes
 * the operation rather than the person.
 *
 * Dropped: `snapshot.loser` — the copy of their deleted document, name, email,
 * bio and all — and `loserEmails`, the match key, which is itself their
 * addresses. Losing the key is why the sweep is idempotent: after one run there
 * is nothing of that person left to match.
 *
 * An UNPARSEABLE snapshot is replaced outright. It cannot be redacted
 * selectively, and a blob we cannot read is not a blob we can promise is clean.
 *
 * Returns `null` when the snapshot already holds none of the parts this call
 * would drop. That, not a string compare, is what makes the sweep idempotent:
 * the marker it writes carries a timestamp, so comparing the rewritten JSON
 * against the stored one would report a difference on every later run and the
 * verification query would call a clean document dirty forever.
 */
export function redactMergeTrailSnapshot(
  snapshot: unknown,
  now: string,
  opts: { dropLoser: boolean; dropSurvivorBefore: boolean },
): string | null {
  const redactedAt = { loserRedactedAt: now }
  if (typeof snapshot !== 'string' || snapshot.length === 0) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(snapshot)
  } catch {
    return JSON.stringify({ ...redactedAt, unreadable: true })
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return JSON.stringify({ ...redactedAt, unreadable: true })
  }
  const rest = { ...(parsed as Record<string, unknown>) }
  const dropping =
    (opts.dropLoser && rest.loser !== undefined) ||
    (opts.dropSurvivorBefore && rest.survivorBefore !== undefined)
  if (!dropping) return null
  if (opts.dropLoser) delete rest.loser
  if (opts.dropSurvivorBefore) delete rest.survivorBefore
  return JSON.stringify({ ...rest, ...redactedAt })
}

/**
 * Redact the subject out of one other speaker's merge trail.
 *
 * THREE WAYS the subject can appear in an entry, and all three are swept:
 *
 *  1. THE DELETED PERSON — `snapshot.loser` is their whole record. Found by
 *     `loserEmails`, the typed key written for this (see
 *     {@link MERGE_TRAIL_ERASURE}); nothing else can reach it.
 *  2. THE SURVIVOR OF AN EARLIER MERGE IN THE SAME CHAIN — `survivorBefore`
 *     holds the values that merge overwrote on THEM. Reached by following the
 *     chain: any entry whose `survivorId` is a document id case 1 just proved
 *     the subject used. Without this step, A→B then B→C leaves B's overwritten
 *     bio on C after erasing B.
 *  3. THE ORGANIZER WHO RAN A MERGE — `actorName`, denormalised. Reachable by
 *     id, but it is the same entry and the same patch, so it is done here.
 *     `actorId` is RETAINED and resolves to the anonymised placeholder, exactly
 *     like `review.reviewer` and every other in-place-anonymised audit ref.
 *
 * Returns `null` when nothing is left to change, which is what makes a second
 * run a no-op.
 */
function planMergeTrailRedaction(
  doc: MergeTrailDoc,
  speakerId: string,
  emails: string[],
  now: string,
  refusals: string[],
): ErasureDocumentPatch | null {
  const entries = Array.isArray(doc.mergedWith) ? doc.mergedWith : []

  const isSubjectLoser = (entry: MergeTrailEntry) =>
    (entry.loserEmails ?? []).some(
      (value) =>
        typeof value === 'string' && emails.includes(normalizeEmail(value)),
    )

  // Every document id this person has had: the one being erased, plus the
  // dangling ids of the duplicates merged away from them.
  const subjectIds = new Set<string>([speakerId])
  for (const entry of entries) {
    if (isSubjectLoser(entry) && typeof entry.loserId === 'string') {
      subjectIds.add(entry.loserId)
    }
  }

  const set: Record<string, unknown> = {}
  const unset: string[] = []
  const reasons: string[] = []

  for (const entry of entries) {
    const dropLoser = isSubjectLoser(entry)
    const dropSurvivorBefore =
      typeof entry.survivorId === 'string' && subjectIds.has(entry.survivorId)
    const dropActorName =
      typeof entry.actorId === 'string' &&
      subjectIds.has(entry.actorId) &&
      entry.actorName !== undefined
    if (!dropLoser && !dropSurvivorBefore && !dropActorName) continue

    const key = entry._key
    if (typeof key !== 'string' || !SAFE_ID.test(key)) {
      // Loud, not silent: an entry we cannot address is an entry we cannot
      // clear, and reporting the erasure clean over it is the failure this
      // whole module is built to avoid.
      refusals.push(
        `Speaker ${doc._id} has a mergedWith entry naming the subject whose ` +
          `_key ${JSON.stringify(key)} cannot be safely selected; clear it by hand`,
      )
      continue
    }
    const path = `${MERGE_TRAIL_ERASURE.field}[_key=="${key}"]`

    if (dropLoser || dropSurvivorBefore) {
      const redacted = redactMergeTrailSnapshot(entry.snapshot, now, {
        dropLoser,
        dropSurvivorBefore,
      })
      if (redacted !== null) {
        set[`${path}.snapshot`] = redacted
        reasons.push(dropLoser ? `${key} snapshot` : `${key} survivorBefore`)
      }
    }
    if (dropLoser && (entry.loserEmails?.length ?? 0) > 0) {
      unset.push(`${path}.${MERGE_TRAIL_EMAIL_FIELD}`)
      // Named, so the reason never renders with an empty tail: an entry whose
      // snapshot is already redacted still has its match key cleared here, and
      // that is the whole of what the patch does.
      reasons.push(`${key} ${MERGE_TRAIL_EMAIL_FIELD}`)
    }
    if (dropActorName) {
      unset.push(`${path}.actorName`)
      reasons.push(`${key} actorName`)
    }
  }

  if (Object.keys(set).length === 0 && unset.length === 0) return null
  return {
    id: doc._id,
    type: 'speaker',
    rev: doc._rev,
    ...(Object.keys(set).length > 0 ? { set } : {}),
    ...(unset.length > 0 ? { unset } : {}),
    reason: `merge trail redaction: ${reasons.join(', ')}`,
  }
}

// ---------------------------------------------------------------------------
// The I/O wrapper
// ---------------------------------------------------------------------------

/** Options for {@link eraseSpeakerInPlace}. */
export interface EraseSpeakerOptions {
  speakerId: string
  /** Who ran it, for the audit log. Free text — an operator name or ticket id. */
  actor: string
  /** Compute and return the plan WITHOUT writing anything. */
  dryRun?: boolean
  /**
   * Cache revalidation. Injected because `revalidateTag` only works inside a
   * Next.js request/action scope — a `tsx` script has none. Omit and the
   * wrapper reports the tags it could not revalidate instead of pretending.
   */
  revalidate?: (
    tag: string,
    profile: TagRevalidation['profile'],
  ) => void | Promise<void>
  /**
   * Commit although a handle of theirs is shared only through another
   * speaker's profile links (`plan.sharedByLinkOnly`): the operator has
   * confirmed at the dry run that the account really is shared. Without it
   * such a commit is REFUSED — after it the identity is gone, and no re-run
   * or `--verify` can find those handles again.
   */
  acceptSharedHandles?: boolean
  /**
   * Waits before the Session Feedback fold of a talk whose code this run
   * unset, so a Submit that re-read the code before the transaction has
   * landed first and is folded once (§12.3). Defaults to a real wait of
   * {@link FEEDBACK_SETTLE_MS}; injected in tests.
   */
  waitForInFlightSubmits?: (ms: number) => Promise<void>
  /**
   * Called right before the transaction is sent, the last moment the addresses
   * in the plan can be read again. A throw stops the erasure.
   */
  beforeCommit?: (plan: ErasurePlan) => void
}

/**
 * How long after `erasedAt` the erasure waits before its last look at the
 * subject's talks (spec §12.3): comfortably above Submit's and a code mint's
 * own bounds from their check to their write's request ending
 * (`SUBMIT_WRITE_BOUND_MS`, `MINT_WRITE_BOUND_MS`, 20 s each) and above the
 * `/f/[code]` page's `maxDuration` (30 s), with 30 s to spare.
 */
export const FEEDBACK_SETTLE_MS =
  Math.max(
    SUBMIT_WRITE_BOUND_MS,
    MINT_WRITE_BOUND_MS,
    SUBMIT_MAX_DURATION_S * 1000,
  ) + 30_000

/** What a run whose verification is `null` prints after the speaker id. */
export const ERASED_NOT_VERIFIED =
  'ERASED, NOT VERIFIED. The verification could not be read, so data may be left. The platform operator re-runs the CLI with this speaker id (runbook, step 5).'

/** What the operator gets back. */
export interface EraseSpeakerResult {
  plan: ErasurePlan | null
  committed: boolean
  /** Image asset outcome: deleted, kept (still referenced), or absent. */
  imageAsset: OrphanedAssetDeletion
  /**
   * Each marketing file linked to the subject, and whether its delete
   * succeeded. A failed one is NOT found by a re-run — nothing links it any
   * more — so its id is the operator's to keep and pass to `--verify`.
   */
  linkedFiles: LinkedFileDeletion[]
  cache: { tags: string[]; revalidated: boolean; error: string | null }
  /** After a commit, `null` means erased but not verified: never CLEAN. */
  verification: ErasureVerification | null
  /**
   * Each talk whose Feedback Responses were folded after the transaction
   * (speaker feedback spec §12.3). A `failed` one keeps its unfolded
   * responses, which a re-run folds; `held` waits on a locked release.
   */
  feedbackFolds: FeedbackFoldResult[]
  /**
   * Post variants the commit's verification found saved during the run and
   * repaired in a second transaction (#1232). Counts toward `committed`.
   */
  repairedPostVariants: number
  /**
   * The link-only shared handles committed over with `acceptSharedHandles`,
   * for the DSR record. Their variants still carry the handle.
   */
  acceptedSharedHandles: ErasurePlan['sharedByLinkOnly']
  /** With `committed`, the erasure was written and a later step failed. */
  err: Error | null
  /** With `err`: the transaction was sent, and nobody knows if it landed. */
  outcomeUnknown?: boolean
}

/** What happened to one talk's fold after the erasure transaction. */
export interface FeedbackFoldResult {
  talkId: string
  status: FoldOutcome['status'] | 'failed'
  /** Responses this run folded (chunks that committed). */
  responses: number
  error: string | null
}

/** What happened to one marketing file linked to the subject. */
export interface LinkedFileDeletion {
  id: string
  deleted: boolean
  error: string | null
}

/** The post-erasure verification query's answer. */
export interface ErasureVerification {
  clean: boolean
  residual: {
    /** Speaker fields that should be gone but are not. */
    speakerFields: string[]
    nameIsPlaceholder: boolean
    emailIsAnonymised: boolean
    slugIsAnonymised: boolean
    erasedAt: string | null
    notifications: number
    conversationPreferences: number
    dashboardConfigs: number
    reminderLogs: number
    /**
     * Invitations that record the subject by plaintext email — `coSpeakerInvitation`
     * AND `organizerInvitation`. Counted together because they are one class
     * with one failure mode (see EMAIL_KEYED_ERASURE_SITES).
     */
    emailKeyedInvitations: number
    signInTokens: number
    /**
     * Entries in ANOTHER speaker's `mergedWith[]` that still carry the subject
     * — as the deleted duplicate, as the survivor of an earlier merge in the
     * same chain, or by denormalised organizer name. See
     * {@link MERGE_TRAIL_ERASURE}. Counted by re-running the same planner, so
     * it cannot drift from what the sweep actually does.
     */
    mergeTrailEntries: number
    /**
     * Sponsor send records (documents, not entries) still carrying the
     * subject's name or address in a recipient entry, the timeline line or
     * a failed send's error text (#1265). Counted by re-running the planner,
     * so it cannot drift from what the sweep does; a record with a refused
     * entry counts too.
     */
    sentCommunicationRecipients: number
    galleryTags: number
    curationEntries: number
    unpaidBankingDetails: number
    ticketEntries: number
    imageAsset: number
    /**
     * `marketingAsset` documents, any version, whose subject is the speaker or
     * a talk they give (#1162).
     */
    marketingAssets: number
    /**
     * OTHER documents, any version, still holding a marketing file linked to
     * the subject — gallery entries about the subject are `marketingAssets`,
     * not counted twice. Counted by re-running the same planner, so it cannot
     * drift from what the erasure does. A holder it would refuse counts too.
     */
    linkedFileHolders: number
    /**
     * `videoProject` documents, any version, whose scenes or track still hold
     * a linked file (#1181) — not counted in `linkedFileHolders` too. Counted
     * by the same planner re-run; one it would refuse counts too.
     */
    videoProjects: number
    /** Linked marketing files still stored. */
    linkedFiles: number
    /**
     * `socialPostVariant` documents, any version, still holding the subject
     * (#1232): a record carrying their reference, handle or DID, or an
     * unposted body or alt text carrying their tag or name. Checked over the
     * STORED values, apart from the planner.
     */
    postVariants: number
    /**
     * Their ids (document ids, no personal data): a variant the erasure had
     * to leave — in flight while it ran — is known by its identity only
     * NOW, so the operator clears these by hand once they have settled.
     */
    postVariantIds: string[]
    /**
     * Her handles left in unposted text because another live speaker's
     * profile LISTS them and no record says whose they are (#1232). Never
     * clean while non-empty: the operator confirms the account really is
     * shared, or removes the link and re-runs (runbook 3c). Carries the
     * handle, which the operator needs to judge it.
     */
    sharedByLinkOnly: {
      handle: string
      variantIds: string[]
      listedBy: string[]
    }[]
    /**
     * Feedback Codes still held by a talk no live speaker is left on, or by
     * one of its versions (speaker feedback spec §12.3), a locked release's
     * included. Counted by re-running the planner.
     */
    feedbackCodes: number
    /**
     * Feedback Responses not folded yet on such talks: a fold that failed or
     * waits on a locked release. A re-run folds them.
     */
    feedbackResponses: number
    /**
     * Such talks the erasure could not finish: a version locked in a release,
     * or releases that could not be listed (a release copy may then still
     * hold the code unseen). Unschedule the release, re-run the erasure, then
     * schedule or archive it again; or re-run once the releases list again.
     */
    feedbackHeld: number
    /**
     * Talk documents, any version, still holding a profile snapshot that is
     * the subject's or may be: one a re-run clears, one locked in a release,
     * or one that names nobody on a co-spoken talk (runbook step 3e).
     */
    talkSnapshots: number
    /** Their ids (document ids, no personal data). */
    talkSnapshotIds: string[]
    /**
     * The subject's talks whose release copies could not be listed: a
     * snapshot there would be unseen, so this is never CLEAN.
     */
    talkSnapshotsUnlisted: number
  }
}

const CACHE_TAGS = ['content:speakers', 'content:speaker-detail']

/**
 * @param priorEmails Addresses to match on IN ADDITION to whatever the speaker
 *   document holds now. Only the verification pass supplies them, and only
 *   because the erasure it verifies has already destroyed the match set the
 *   email-keyed reads select on — see {@link verifySpeakerErasure}.
 * @param priorMergedIds Likewise the duplicates merged into the subject, whose
 *   ids the erasure drops with `mergedWith`.
 */
async function fetchErasureInputs(
  speakerId: string,
  now: string,
  priorEmails: string[] = [],
  priorFileIds: string[] = [],
  priorMentions: Partial<MentionIdentity> = {},
  priorMergedIds: string[] = [],
): Promise<ErasureInputs> {
  const speaker = await clientRead.fetch<ErasureSpeakerDoc | null>(
    // groq-global: erasure is a GLOBAL operation on a cross-org person
    // document. The right belongs to the data subject, not to any organizer,
    // and the caller is the platform operator — scoping this to one tenant
    // would make a lawful erasure impossible for a speaker who has spoken at
    // two conferences. See PRD §5 (RunKonf/platform#52).
    groq`*[_id == $speakerId][0]`,
    { speakerId },
    { cache: 'no-store' },
  )

  const emails = mergeEmailSets(
    speaker ? speakerEmailMatchSet(speaker) : [],
    priorEmails,
  )
  const targetSlug = erasedSlug(speakerId)

  const [
    referencingDocs,
    ticketTalks,
    emailKeyedDocs,
    mergeTrailDocs,
    sponsorActivityDocs,
    slugConflicts,
  ] = await Promise.all([
    clientRead.fetch<Array<Record<string, unknown>>>(
      // groq-global: every inbound reference to the subject, in every
      // tenant. Enumerated generically, exactly as `mergeSpeakers` does.
      groq`*[references($speakerId) && _id != $speakerId]`,
      { speakerId },
      { cache: 'no-store' },
    ),
    clientRead.fetch<TicketTalkDoc[]>(
      // groq-global: `issuedSpeakerTickets[].speakerId` is a plain STRING,
      // so `references()` above cannot see these. Global for the same reason.
      //
      // `lower()` because the match-set is normalised while
      // `issuedSpeakerTickets[].email` is a snapshot written from
      // `marker.email` and keeps whatever casing the address was sent with. A
      // case-sensitive compare would silently leave a plaintext ticket email
      // behind: the TypeScript filter never sees a document this read misses.
      groq`*[_type == "talk" && (
          $speakerId in issuedSpeakerTickets[].speakerId ||
          count(issuedSpeakerTickets[lower(email) in $emails]) > 0
        )]{ _id, _rev, issuedSpeakerTickets }`,
      { speakerId, emails },
      { cache: 'no-store' },
    ),
    emails.length > 0
      ? clientRead.fetch<Array<{ _id: string; _type: string }>>(
          // groq-global: THE EMAIL-KEYED CLASS (see
          // EMAIL_KEYED_ERASURE_SITES). These record the subject by plaintext
          // ADDRESS and hold NO reference to them, so the `references()` read
          // above is structurally blind to them. They are platform-wide by
          // nature: an invitation or a sign-in token is addressed to a person,
          // not scoped to a tenant. `lower()` on every field because the
          // match-set is normalised and these are stored as typed.
          //
          // Every entry in EMAIL_KEYED_ERASURE_SITES must appear below;
          // `erasure.emailKeyed.test.ts` fails if one does not.
          groq`*[
            (_type == "coSpeakerInvitation" && lower(invitedEmail) in $emails) ||
            (_type == "organizerInvitation" && lower(invitedEmail) in $emails) ||
            (_type == "emailSignInToken" && lower(identifier) in $emails)
          ]{ _id, _type }`,
          { emails },
          { cache: 'no-store' },
        )
      : Promise.resolve([]),
    clientRead.fetch<MergeTrailDoc[]>(
      // groq-global: THE MERGE TRAIL (see MERGE_TRAIL_ERASURE). A duplicate
      // can be merged away by any tenant the person spoke for, and the
      // erasure right is the person's, not that tenant's — same argument as
      // every other read here.
      //
      // Matched two ways because the subject appears two ways. `loserEmails`
      // is the typed match set written for exactly this sweep: the deleted
      // person holds no reference and their address is inside a JSON string
      // GROQ cannot read. `actorId` is the organizer who ran the merge, whose
      // name is denormalised into the same entry.
      //
      // No `lower()`: `loserEmails` is written already normalised by
      // `buildMergeHistory`, from the same `normalizeEmail` that builds
      // `$emails` — one writer, one form. Pinned by `erasure.emailKeyed.test.ts`.
      groq`*[_type == "speaker" && _id != $speakerId && (
          count(mergedWith[count(loserEmails[@ in $emails]) > 0]) > 0 ||
          count(mergedWith[actorId == $speakerId]) > 0
        )]{ _id, _rev, mergedWith }`,
      { speakerId, emails },
      { cache: 'no-store' },
    ),
    fetchSponsorRecipientDocs(emails),
    clientRead.fetch<Array<{ _id: string }>>(
      // groq-global: a slug collision must be detected across ALL tenants —
      // speaker slugs share one public URL space.
      groq`*[_type == "speaker" && slug.current == $targetSlug]{ _id }`,
      { targetSlug },
      { cache: 'no-store' },
    ),
  ])

  // Files an earlier run recorded and that are STILL STORED: a delete that
  // failed. Only those — a deleted one must not keep the plan from its fixed
  // point.
  const recorded = Array.isArray(speaker?.erasedFileIds)
    ? speaker.erasedFileIds
    : []
  const survivingRecorded =
    recorded.length === 0
      ? []
      : ((await clientRead.fetch<string[]>(
          // groq-global: image and file assets are dataset-wide documents with
          // no tenant; these are ids the erasure itself recorded.
          groq`*[_id in $ids]._id`,
          { ids: recorded },
          { cache: 'no-store' },
        )) ?? [])

  const assets = await fetchSpeakerAssetInputs(speakerId, [
    ...priorFileIds,
    ...survivingRecorded,
  ])
  // The placeholder is not a name to look for: after an erasure the real one
  // is known only from `priorMentions`.
  // The erasure MARKER decides, not the name: a live speaker may be called
  // "Deleted speaker". After an erasure the real name is known only from
  // `priorMentions`.
  const liveName =
    typeof speaker?.name === 'string' && !speaker.erasedAt ? speaker.name : null
  const mentions = await fetchSpeakerMentionInputs(
    speakerId,
    speaker?.organizations,
    speaker?.links,
    liveName,
    priorMentions,
  )

  const feedback = await fetchSpeakerFeedbackInputs(
    speakerId,
    referencingDocs ?? [],
  )

  const snapshots = await fetchSpeakerSnapshotInputs([
    ...new Set([
      speakerId,
      ...(speaker ? mergedSpeakerIds(speaker) : []),
      ...priorMergedIds,
    ]),
  ])

  return {
    speaker,
    referencingDocs: referencingDocs ?? [],
    ticketTalks: ticketTalks ?? [],
    emailKeyedDocs: emailKeyedDocs ?? [],
    mergeTrailDocs: mergeTrailDocs ?? [],
    sponsorActivityDocs,
    slugConflictIds: (slugConflicts ?? []).map((d) => d._id),
    assetFileIds: assets.fileIds,
    assets: assets.inputs,
    mentions,
    feedback,
    snapshots,
    now,
  }
}

/**
 * Erase a speaker in place, or (with `dryRun`) preview the operation.
 *
 * Phases, in this order and for these reasons:
 *   1. READ everything and build the plan. Refusals abort here — nothing has
 *      been written, so a refused erasure leaves no half-state.
 *   2. ONE revision-guarded transaction for every document mutation. The
 *      email-keyed sweeps must share it with the speaker patch, because that
 *      patch destroys the very match-set they select on.
 *   3. DELETE the files — only now, because Sanity refuses to delete an asset
 *      with a live reference. The marketing files linked to the subject go
 *      unconditionally; the profile image only if nothing else points at it.
 *   4. Cache revalidation.
 *   5. The post-erasure verification query.
 *
 * Returns `{ err }` rather than throwing, matching `mergeSpeakers`.
 */
export async function eraseSpeakerInPlace(
  opts: EraseSpeakerOptions,
): Promise<EraseSpeakerResult> {
  const {
    speakerId,
    actor,
    dryRun = false,
    revalidate,
    acceptSharedHandles = false,
    waitForInFlightSubmits = (ms: number) => sleep(ms),
    beforeCommit,
  } = opts
  const empty: EraseSpeakerResult = {
    plan: null,
    committed: false,
    imageAsset: { id: null, deleted: false, remainingReferences: 0 },
    linkedFiles: [],
    feedbackFolds: [],
    cache: { tags: [], revalidated: false, error: null },
    verification: null,
    repairedPostVariants: 0,
    acceptedSharedHandles: [],
    err: null,
  }
  let transaction: 'none' | 'sent' | 'committed' = 'none'
  let planned: ErasurePlan | null = null

  try {
    const inputs = await fetchErasureInputs(speakerId, new Date().toISOString())
    const plan = buildErasurePlan(inputs)
    planned = plan

    if (plan.refusals.length > 0) {
      return {
        ...empty,
        plan,
        err: new ErasureValidationError(plan.refusals.join('; ')),
      }
    }
    if (dryRun) return { ...empty, plan }

    // Decided at the DRY RUN, while her identity is still known (#1232).
    if (plan.sharedByLinkOnly.length > 0 && !acceptSharedHandles) {
      const list = plan.sharedByLinkOnly
        .map(
          (s) =>
            `@${s.handle} (listed by ${s.listedBy.join(', ')}; in ${s.variantIds.join(', ')})`,
        )
        .join('; ')
      return {
        ...empty,
        plan,
        err: new ErasureValidationError(
          `Handles of the subject are shared only through another speaker's ` +
            `profile links: ${list}. Nothing was written. Remove the stray link ` +
            `(or merge/erase the duplicate speaker) and dry-run again until the ` +
            `list is empty — or, if the account really is shared, commit with ` +
            `--accept-shared-handles and record it in the DSR (runbook 3c).`,
        ),
      }
    }

    // --- phase 2: one transaction ------------------------------------------
    if (!plan.noop) {
      // At the API version whose mutations know Content Release documents:
      // the plan may patch or delete a `versions.**` copy of a post, Task or
      // gallery asset. NOT verified against a real release (production has
      // none); a refusal from Sanity fails the whole transaction, writing
      // nothing, and the operator is told.
      const tx = clientWrite
        .withConfig({ apiVersion: COUNT_API_VERSION })
        .transaction()

      for (const patch of plan.documentPatches) {
        tx.patch(patch.id, (p) => {
          let applied = p
          if (patch.set) applied = applied.set(patch.set)
          if (patch.setIfMissing) {
            applied = applied.setIfMissing(patch.setIfMissing)
          }
          if (patch.unset) applied = applied.unset(patch.unset)
          if (patch.append) {
            applied = applied.insert(
              'after',
              `${patch.append.path}[-1]`,
              patch.append.items,
            )
          }
          // Revision-guarded: a concurrent edit to the arrays we rewrote makes
          // the WHOLE transaction 409 rather than clobber it. The operator
          // re-runs; the operation is idempotent, so that is always safe.
          return patch.rev ? applied.ifRevisionId(patch.rev) : applied
        })
      }

      const hasSpeakerOps =
        Object.keys(plan.speakerSet).length > 0 ||
        Object.keys(plan.speakerSetIfMissing).length > 0 ||
        plan.speakerUnset.length > 0
      if (hasSpeakerOps) {
        tx.patch(plan.speakerId, (p) => {
          let applied = p
          if (Object.keys(plan.speakerSetIfMissing).length > 0) {
            applied = applied.setIfMissing(plan.speakerSetIfMissing)
          }
          if (Object.keys(plan.speakerSet).length > 0) {
            applied = applied.set(plan.speakerSet)
          }
          if (plan.speakerUnset.length > 0) {
            applied = applied.unset(plan.speakerUnset)
          }
          // Revision-guarded like every dependent patch: a profile save landing
          // between our read and this commit must 409 the whole transaction, not
          // be silently overwritten by a stale erasure.
          return plan.speakerRev
            ? applied.ifRevisionId(plan.speakerRev)
            : applied
        })
      }

      for (const del of plan.documentDeletes) tx.delete(del.id)

      // A run that only RETRIES a recorded file (#1162) has no document to
      // write, and an empty transaction is not sent.
      if (tx.serialize().length > 0) {
        beforeCommit?.(plan)
        transaction = 'sent'
        await tx.commit()
        transaction = 'committed'
      }
    }

    // --- phase 3: the files -------------------------------------------------
    // Every holder let go of the linked files in the transaction above, so
    // each delete now succeeds unless something new took hold of one since.
    const linkedFiles = await deleteLinkedFiles(plan.linkedFileIds)

    // Unsetting `speaker.image` leaves the photograph publicly fetchable on
    // the CDN; the asset itself goes too, unless something else still uses it.
    const imageAsset = await deleteImageAssetIfOrphaned(plan.imageAssetId)

    // The Session Feedback of talks no live speaker is left on: their code
    // went in the transaction; after the settle wait, a fresh look unsets any
    // code still or again on any version (one created during the commit, or
    // a late mint), sweeps, and folds their responses, in chunks.
    // The settle can take minutes: the anonymised speaker reaches the cached
    // pages now, and again after it (a late code's unset, the final state).
    if (revalidate && soleTalkIds(plan.speakerId, inputs.feedback).length > 0) {
      await revalidateErasureTags(plan, revalidate)
    }
    const {
      folds: feedbackFolds,
      settled: feedbackSettled,
      conferenceIds: feedbackConferenceIds,
    } = await settleAndFoldFeedback(plan, inputs, { waitForInFlightSubmits })

    // --- phase 4: caches ----------------------------------------------------
    // Also the conferences the looks after the wait unset or folded under: a
    // talk may have moved since the plan, and that index holds its code.
    const cache = await revalidateErasureTags(
      {
        ...plan,
        affectedConferenceIds: [
          ...new Set([...plan.affectedConferenceIds, ...feedbackConferenceIds]),
        ],
      },
      revalidate,
    )

    // --- phase 5: verification ---------------------------------------------
    // The PRE-erasure match set is threaded through: phase 2 has just destroyed
    // it on the document, and without it every email-keyed count — the merge
    // trail included — would select on the anonymised placeholder and report 0
    // over live data. This is the one moment those addresses still exist.
    // The linked file ids likewise: once their holders are stripped nothing
    // links them, so a file left behind is visible only by its id.
    const verify = (identity: MentionIdentity) =>
      verifyErasureDetailed(
        plan.speakerId,
        inputs.speaker ? speakerEmailMatchSet(inputs.speaker) : [],
        plan.linkedFileIds,
        identity,
        inputs.speaker ? mergedSpeakerIds(inputs.speaker) : [],
      )
    // The erasure has committed: a failed read here must not report it as
    // failed, since the address no longer finds the speaker for a retry.
    const first = await verify(inputs.mentions.identity).catch(
      (error: unknown) => {
        console.error(
          '[speaker-erasure] verification failed',
          maskedError(error),
        )
        return null
      },
    )
    let last = first
    let repairedPostVariants = 0

    // A post variant written since the transaction can carry the name, a
    // handle or a DID again, and this is the LAST moment those are known: a
    // re-run reads an erased speaker and has none of them. So a residual
    // variant is repaired here, once, with the identity read before (#1232).
    if (first && first.verification.residual.postVariants > 0) {
      // Never throws past here: the erasure itself has committed, and a
      // failed repair leaves the residual for the verification to report.
      // Each read can learn a new alias of theirs (a bridge record saved
      // meanwhile): the repair starts from what this verification learned,
      // and the last verification looks with what the repair learned.
      const repaired = await repairPostVariants(
        plan.speakerId,
        inputs.speaker?.organizations,
        inputs.speaker?.links,
        first.identity,
      ).catch((error: unknown) => {
        console.error(
          '[speaker-erasure] post-variant repair failed',
          maskedError(error),
        )
        return null
      })
      if (repaired) {
        repairedPostVariants = repaired.patched
        // A failed re-read keeps the FIRST verification: its residual ids
        // are the only record of a variant the repair had to leave.
        last =
          (await verify(repaired.identity).catch((error: unknown) => {
            console.error(
              '[speaker-erasure] re-verification failed',
              maskedError(error),
            )
            return null
          })) ?? first
      }
    }

    const mergedIdsDropped = last !== null && (await dropMergedIds(last))
    let verification = last?.verification ?? null
    if (verification && mergedIdsDropped) {
      const residual = {
        ...verification.residual,
        speakerFields: verification.residual.speakerFields.filter(
          (field) => field !== 'mergedWith',
        ),
      }
      verification = { clean: isClean(residual), residual }
    }

    // A fold that never settled may still have something landing: never
    // CLEAN, so the operator re-runs (runbook step 3d).
    if (verification && !feedbackSettled) {
      verification = { ...verification, clean: false }
    }

    console.info('[speaker-erasure] anonymised speaker in place', {
      actor,
      speakerId: plan.speakerId,
      // Deliberately NO personal data in the audit line — ids and counts only.
      patched: plan.documentPatches.length,
      repairedPostVariants,
      deleted: plan.documentDeletes.length,
      retainedBanking: plan.retainedBanking.length,
      imageAssetDeleted: imageAsset.deleted,
      linkedFilesDeleted: linkedFiles.filter((f) => f.deleted).length,
      linkedFilesKept: linkedFiles.filter((f) => !f.deleted).length,
      feedbackResponsesFolded: feedbackFolds.reduce(
        (n, f) => n + f.responses,
        0,
      ),
      feedbackTalksHeld: new Set([
        ...plan.feedbackHeld.map((h) => h.talkId),
        ...feedbackFolds
          .filter((f) => f.status === 'held')
          .map((f) => f.talkId),
      ]).size,
      feedbackFoldsFailed: feedbackFolds.filter((f) => f.status === 'failed')
        .length,
      verificationClean: verification?.clean ?? null,
    })

    return {
      plan,
      committed: !plan.noop || repairedPostVariants > 0 || mergedIdsDropped,
      imageAsset,
      linkedFiles,
      feedbackFolds,
      cache,
      verification,
      repairedPostVariants,
      acceptedSharedHandles: plan.sharedByLinkOnly,
      err: null,
    }
  } catch (error) {
    if (!(error instanceof ErasureValidationError)) {
      console.error('Error erasing speaker:', maskedError(error))
    }
    return {
      ...empty,
      // It holds the addresses, which a sent transaction may have erased.
      plan: planned,
      committed: transaction === 'committed',
      outcomeUnknown: transaction === 'sent' && !commitWasRejected(error),
      err: error as Error,
    }
  }
}

/**
 * Re-plan and commit the post-variant branch alone, with the identity read
 * before the erasure. Returns how many variants it patched and the identity
 * its read grew to. A variant it refuses (in flight) is not written, and
 * the verification reports it.
 */
async function repairPostVariants(
  speakerId: string,
  organizations: unknown,
  links: unknown,
  identity: MentionIdentity,
): Promise<{ patched: number; identity: MentionIdentity }> {
  const mentions = await fetchSpeakerMentionInputs(
    speakerId,
    organizations,
    links,
    null,
    identity,
  )
  // A refused variant (in flight) is left for the verification to report;
  // every other one is repaired now — no later run could.
  const { patches } = planSpeakerMentionErasure(speakerId, mentions)
  if (patches.length === 0) return { patched: 0, identity: mentions.identity }
  const tx = clientWrite
    .withConfig({ apiVersion: COUNT_API_VERSION })
    .transaction()
  for (const patch of patches)
    tx.patch(patch.id, (p) => {
      let applied = p
      if (patch.set) applied = applied.set(patch.set)
      if (patch.unset) applied = applied.unset(patch.unset)
      return patch.rev ? applied.ifRevisionId(patch.rev) : applied
    })
  await tx.commit()
  return { patched: patches.length, identity: mentions.identity }
}

/** Looks after the settle wait before a run that keeps changing gives up. */
export const MAX_SETTLE_LOOKS = 4

/**
 * The Session Feedback fold after the transaction (spec §12.3), on every run
 * over a subject who has talks no other live speaker is on, whatever this
 * run itself changed.
 *
 * 1. Wait one full {@link FEEDBACK_SETTLE_MS} from now. Admission closes
 *    when the speaker's erasure commits (a mint checks the speaker) and when
 *    a talk's code is unset (Submit checks the code); when an earlier,
 *    crashed run did either is not stored, so every run waits as if it were
 *    now. A Submit or a mint admitted before has landed by then (its own
 *    bound is below the period). A re-run of an old erasure pays a minute.
 * 2. Look again from fresh reads: unset any code back on such a talk or a
 *    version (a late mint), each guarded, then sweep it; fold every such talk
 *    that has responses now, including one that had none before.
 * 3. A look that unset a code or folded anything may have let something in
 *    behind it (an answer admitted through a late mint's code): wait the
 *    period again and look again, until a look changes nothing, at most
 *    {@link MAX_SETTLE_LOOKS} looks. Still changing then: reported as
 *    `failed` (`held`, with its reason, for a talk the last look held), and
 *    the verification is not CLEAN, so the operator re-runs.
 *
 * Never throws.
 */
async function settleAndFoldFeedback(
  plan: ErasurePlan,
  inputs: ErasureInputs,
  {
    waitForInFlightSubmits,
  }: { waitForInFlightSubmits: (ms: number) => Promise<void> },
): Promise<{
  folds: FeedbackFoldResult[]
  settled: boolean
  /** Conferences of the talks a look unset a code on or folded. */
  conferenceIds: string[]
}> {
  if (soleTalkIds(plan.speakerId, inputs.feedback).length === 0) {
    return { folds: [], settled: true, conferenceIds: [] }
  }
  let closedAt = Date.now()
  let held: FeedbackFoldResult[] = []
  const conferences = new Set<string>()
  const done = (folds: FeedbackFoldResult[], settled: boolean) => ({
    folds: oneOutcomePerTalk(folds),
    settled,
    conferenceIds: [...conferences],
  })
  const eligible = stillSubjectsAlone(plan.speakerId)

  const failedAll = (talkIds: string[], what: string, error: unknown) =>
    talkIds.map((talkId) => ({
      talkId,
      status: 'failed' as const,
      responses: 0,
      error: `${what}: ${error instanceof Error ? error.message : String(error)}`,
    }))
  const folds: FeedbackFoldResult[] = []
  for (let look = 1; look <= MAX_SETTLE_LOOKS; look++) {
    const remaining = closedAt + FEEDBACK_SETTLE_MS - Date.now()
    if (remaining > 0) {
      console.info(
        `[speaker-erasure] waiting ${Math.ceil(remaining / 1000)} s for in-flight Session Feedback answers and code mints (look ${look})`,
      )
      await waitForInFlightSubmits(remaining)
    }
    let fresh: ReturnType<typeof planSpeakerFeedbackErasure>
    try {
      const freshInputs = await fetchSpeakerFeedbackInputs(
        plan.speakerId,
        inputs.referencingDocs,
      )
      fresh = planSpeakerFeedbackErasure(plan.speakerId, freshInputs)
      const acted = new Set([...fresh.codeTalkIds, ...fresh.foldTalkIds])
      for (const t of freshInputs.talks) {
        const id = t.talk.conference?._ref
        if (acted.has(t.talk._id) && id) conferences.add(id)
      }
    } catch (error) {
      // Every talk the subject was alone on, one outcome each: a talk an
      // earlier look folded is still reported once, a talk that only had a
      // code unset too.
      folds.push(
        ...failedAll(
          soleTalkIds(plan.speakerId, inputs.feedback),
          'could not list the talks to fold',
          error,
        ),
      )
      return done([...folds, ...held], false)
    }
    // Talks this look could not finish (a release turned non-active, or
    // stopped listing, during the wait): reported as of the last look.
    held = fresh.held.map(({ talkId, reason }) => ({
      talkId,
      status: 'held' as const,
      responses: 0,
      error: reason,
    }))
    let changed = false
    if (fresh.patches.length > 0) {
      // A change from the moment it is sent: a commit whose reply was lost
      // may have applied, and an answer admitted through the code it unset
      // may still be on its way. The next look retries what did not apply.
      changed = true
      try {
        const tx = clientWrite
          .withConfig({ apiVersion: COUNT_API_VERSION })
          .transaction()
        for (const patch of fresh.patches) {
          tx.patch(patch.id, (p) =>
            p.ifRevisionId(patch.rev ?? '').unset(patch.unset ?? []),
          )
        }
        await tx.commit()
        for (const talkId of fresh.codeTalkIds) {
          await sweepUnsetFeedbackCode(talkId)
        }
      } catch (error) {
        console.error(
          '[speaker-erasure] unsetting a Feedback Code that came back failed or lost its reply; looking again',
          maskedError(error),
        )
      }
    }
    const folded = await foldFeedback(
      fresh.foldTalkIds,
      new Date(inputs.now),
      async (talk) => {
        // The conference the fold is checked, and so runs, under.
        const verdict = await eligible(talk)
        const id = talk.conference?._ref
        if (verdict && id) conferences.add(id)
        return verdict
      },
    )
    folds.push(...folded)
    if (folded.some((f) => f.responses > 0)) changed = true
    if (!changed) return done([...folds, ...held], true)
    closedAt = Date.now()
  }
  // Held last, so a talk held at the last look keeps that reason and its
  // remedy rather than a bare `failed`.
  return done(
    [
      ...folds,
      ...failedAll(
        soleTalkIds(plan.speakerId, inputs.feedback),
        `still changing after ${MAX_SETTLE_LOOKS} looks`,
        new Error('re-run the erasure'),
      ),
      ...held,
    ],
    false,
  )
}

/**
 * One outcome per talk across the looks: the responses each look folded,
 * added up, and the LATEST status other than `nothing` (a chunk that failed
 * and a later look that folded the rest is `folded`).
 */
function oneOutcomePerTalk(
  results: FeedbackFoldResult[],
): FeedbackFoldResult[] {
  const byTalk = new Map<string, FeedbackFoldResult>()
  for (const r of results) {
    const was = byTalk.get(r.talkId)
    if (!was) {
      byTalk.set(r.talkId, { ...r })
      continue
    }
    byTalk.set(
      r.talkId,
      r.status === 'nothing'
        ? { ...was, responses: was.responses + r.responses }
        : { ...r, responses: was.responses + r.responses },
    )
  }
  return [...byTalk.values()]
}

/**
 * Fold each talk's responses (speaker feedback spec §12.3, §12.2), one talk
 * at a time and never throwing: the erasure has committed, and a failed fold
 * leaves unfolded responses that a re-run plans again.
 */
async function foldFeedback(
  talkIds: string[],
  now: Date,
  eligible: Eligibility,
): Promise<FeedbackFoldResult[]> {
  const out: FeedbackFoldResult[] = []
  for (const talkId of talkIds) {
    try {
      const { status, responses } = await foldTalkFeedback(talkId, {
        now,
        eligible,
      })
      out.push({ talkId, status, responses, error: null })
    } catch (error) {
      out.push({
        talkId,
        status: 'failed',
        responses: error instanceof FoldError ? error.responses : 0,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
  return out
}

/**
 * Delete each linked file outright. One at a time and never throwing, so one
 * failure does not hide the rest, and every outcome is reported.
 */
async function deleteLinkedFiles(ids: string[]): Promise<LinkedFileDeletion[]> {
  const out: LinkedFileDeletion[] = []
  for (const id of ids) {
    try {
      await clientWrite.delete(id)
      out.push({ id, deleted: true, error: null })
    } catch (error) {
      out.push({ id, deleted: false, error: (error as Error).message })
    }
  }
  return out
}

async function revalidateErasureTags(
  plan: ErasurePlan,
  revalidate: EraseSpeakerOptions['revalidate'],
): Promise<EraseSpeakerResult['cache']> {
  // Each affected conference as the invalidation endpoint's `conference`
  // target, so the operator's runbook step and this path agree on the tags
  // and their profiles (the Feedback Code index is expired at once).
  const revalidations: TagRevalidation[] = [
    ...CACHE_TAGS.map((tag) => ({ tag, profile: 'default' as const })),
    ...revalidationsForTargets(
      plan.affectedConferenceIds.map((id) => ({
        type: 'conference' as const,
        id,
      })),
    ),
  ]
  const tags = revalidations.map((r) => r.tag)
  if (!revalidate) {
    return {
      tags,
      revalidated: false,
      error:
        'no revalidate() supplied — `revalidateTag` needs a Next.js request ' +
        'scope. Invalidate these tags separately (see the runbook).',
    }
  }
  try {
    for (const { tag, profile } of revalidations) await revalidate(tag, profile)
    return { tags, revalidated: true, error: null }
  } catch (error) {
    return { tags, revalidated: false, error: (error as Error).message }
  }
}

/**
 * The post-erasure verification query. Run it as the last step of the runbook,
 * and again after any re-run. `clean: true` is the operator's evidence.
 *
 * It re-derives everything from `_id` and re-runs the SAME reads the erasure
 * uses, then counts what is left. That is deliberate on two counts: it is a
 * genuine independent check that can be run days later by someone else, and it
 * cannot drift from the operation, because a document type the sweep learns
 * about is automatically a document type the verification counts.
 *
 * WHAT `_id` ALONE CANNOT RE-DERIVE — read this before trusting a `CLEAN` from a
 * standalone run. Every EMAIL-KEYED count (invitations, sign-in tokens, ticket
 * entries, and the merge trail matched on `loserEmails`) selects on the
 * subject's address match set, and a successful erasure DESTROYS that match set:
 * `email` is replaced with the anonymised placeholder and `knownEmails` is
 * unset. Re-deriving it from the erased document yields the placeholder, which
 * matches nothing — so those counts come back 0 whether or not residual data is
 * there, and the merge trail is then covered only by the `actorId` path.
 *
 * Hence `priorEmails`: {@link eraseSpeakerInPlace} passes the match set it read
 * BEFORE the transaction, and only then does the email-keyed side of this
 * function check what it claims to check. A later `--verify` run has no way to
 * recover those addresses — by design, since nothing of them is left — so it
 * proves the reference-borne and field-level residuals only. The runbook says so
 * in the operator's words.
 *
 * It adds exactly one read of its own — the image asset — rather than a
 * projection full of nested `count(*[...])` roots, which the tenancy lint rule
 * cannot annotate (a comment cannot reach inside a template literal, so only
 * the first root in a literal can carry `groq-global:`).
 *
 * THE LINKED FILES HAVE THE SAME SHAPE OF PROBLEM. A file is linked to the
 * subject through a gallery entry or a Task render, and the erasure removes
 * exactly those links. A file whose delete failed is then linked to nobody, and
 * only its id can find it. The erasure records the ids on the speaker
 * (`erasedFileIds`), so this counts every recorded file still stored;
 * {@link eraseSpeakerInPlace} also passes the ids it planned, and `--files`
 * adds ids by hand.
 *
 * @param priorEmails The subject's match set as read before the erasure.
 * @param priorFileIds The marketing files the erasure linked to the subject.
 */
export async function verifySpeakerErasure(
  speakerId: string,
  priorEmails: string[] = [],
  priorFileIds: string[] = [],
  priorMentions: Partial<MentionIdentity> = {},
): Promise<ErasureVerification | null> {
  return (
    (
      await verifyErasureDetailed(
        speakerId,
        priorEmails,
        priorFileIds,
        priorMentions,
      )
    )?.verification ?? null
  )
}

/**
 * The erasure's last write: drop the ids of the merged duplicates, once the
 * verification has looked under them and found no talk profile snapshot.
 * Anything else (a snapshot found, releases not listed, this write refused)
 * keeps them, so the run is not CLEAN and a re-run can look again. Returns
 * whether it wrote.
 */
async function dropMergedIds({
  verification: { residual },
  speaker,
}: DetailedVerification): Promise<boolean> {
  if (
    !speaker._rev ||
    !residual.speakerFields.includes('mergedWith') ||
    residual.talkSnapshots > 0 ||
    residual.talkSnapshotsUnlisted > 0
  ) {
    return false
  }
  try {
    // Guarded: a merge into this document since the read adds an id that
    // nobody has looked under.
    await clientWrite
      .patch(speaker._id)
      .ifRevisionId(speaker._rev)
      .unset(['mergedWith'])
      .commit()
    return true
  } catch (error) {
    console.error(
      '[speaker-erasure] dropping the merged ids failed',
      maskedError(error),
    )
    return false
  }
}

interface DetailedVerification {
  verification: ErasureVerification
  identity: MentionIdentity
  /** The speaker document as this verification read it. */
  speaker: ErasureSpeakerDoc
}

/**
 * {@link verifySpeakerErasure}, plus what the commit still needs: the document
 * it read, and the post-variant identity its read grew to — server-side only,
 * for the commit's repair; never printed or returned to an operator (it IS the
 * erased person's name and accounts).
 */
async function verifyErasureDetailed(
  speakerId: string,
  priorEmails: string[] = [],
  priorFileIds: string[] = [],
  priorMentions: Partial<MentionIdentity> = {},
  priorMergedIds: string[] = [],
): Promise<DetailedVerification | null> {
  const targetSlug = erasedSlug(speakerId)
  const targetEmail = erasedEmail(speakerId)

  const inputs = await fetchErasureInputs(
    speakerId,
    new Date().toISOString(),
    priorEmails,
    priorFileIds,
    priorMentions,
    priorMergedIds,
  )
  const doc = inputs.speaker
  if (!doc) return null

  const emails = mergeEmailSets(speakerEmailMatchSet(doc), priorEmails)
  const assetId = isReference(doc.image?.asset) ? doc.image.asset._ref : null

  const byType = (type: string) =>
    inputs.referencingDocs.filter((d) => d._type === type)

  const notifications = byType('notification').filter((d) =>
    refPointsAt(d.recipient, speakerId),
  ).length
  const conversationPreferences = byType('conversationPreference').filter((d) =>
    refPointsAt(d.speaker, speakerId),
  ).length
  const dashboardConfigs = byType('dashboardConfig').filter((d) =>
    refPointsAt(d.speaker, speakerId),
  ).length
  const reminderLogs = byType('scheduledReminderLog').filter((d) =>
    refPointsAt(d.speaker, speakerId),
  ).length
  const galleryTags = byType('imageGallery').filter((d) =>
    refArray(d.speakers).some((r) => r._ref === speakerId),
  ).length
  const curationEntries = byType('conference').filter(
    (d) =>
      refArray(d.organizers).some((r) => r._ref === speakerId) ||
      refArray(d.featuredSpeakers).some((r) => r._ref === speakerId) ||
      (Array.isArray(d.teams) &&
        (d.teams as Array<Record<string, unknown>>).some((team) =>
          refArray(team.members).some((r) => r._ref === speakerId),
        )),
  ).length
  const unpaidBankingDetails = byType('travelSupport').filter(
    (d) =>
      refPointsAt(d.speaker, speakerId) &&
      (UNPAID_TRAVEL_SUPPORT_STATUSES as readonly string[]).includes(
        String(d.status ?? ''),
      ) &&
      d.bankingDetails !== undefined,
  ).length

  // Reference-borne AND email-borne invitations both count as residual. The
  // email-keyed side is what catches an UNACCEPTED invitation, which holds no
  // reference for `references()` to have found.
  const invitationIds = new Set<string>([
    ...byType('coSpeakerInvitation')
      .filter((d) => {
        const invited = normalizeEmail(
          typeof d.invitedEmail === 'string' ? d.invitedEmail : '',
        )
        return invited.length > 0 && emails.includes(invited)
      })
      .map((d) => String(d._id)),
    ...inputs.emailKeyedDocs
      .filter((d) => d._type !== 'emailSignInToken')
      .map((d) => d._id),
  ])
  const signInTokens = inputs.emailKeyedDocs.filter(
    (d) => d._type === 'emailSignInToken',
  ).length

  // Re-run the planner rather than re-implement its rules: a patch it would
  // still emit IS the residual. An entry whose `_key` it refuses to select is
  // residual too — it is data we could not clear, which is the case this
  // verification exists to surface.
  const mergeTrailRefusals: string[] = []
  const mergeTrailEntries =
    inputs.mergeTrailDocs.filter(
      (d) =>
        d._id !== speakerId &&
        planMergeTrailRedaction(
          d,
          speakerId,
          emails,
          inputs.now,
          mergeTrailRefusals,
        ) !== null,
    ).length + mergeTrailRefusals.length

  const recipientRefusals: string[] = []
  const sentCommunicationRecipients =
    inputs.sponsorActivityDocs.filter(
      (d) =>
        planSponsorRecipientRedaction(d, emails, recipientRefusals) !== null,
    ).length + recipientRefusals.length

  const ticketEntries = inputs.ticketTalks.reduce(
    (total, talk) =>
      total +
      (talk.issuedSpeakerTickets ?? []).filter(
        (entry) =>
          entry.speakerId === speakerId ||
          (entry.email ? emails.includes(normalizeEmail(entry.email)) : false),
      ).length,
    0,
  )

  let imageAsset = 0
  if (assetId) {
    const found = await clientRead.fetch<{ n: number }>(
      // groq-global: the profile image asset is a dataset-wide document with no
      // tenant of its own. Counting it is how the runbook proves the photograph
      // is gone from the CDN and not merely unreferenced.
      groq`{ "n": count(*[_id == $assetId]) }`,
      { assetId },
      { cache: 'no-store' },
    )
    imageAsset = found?.n ?? 0
  }

  const subjectAssetIds = new Set(
    inputs.assets.subjectDocs
      .filter((d) => d._type === 'marketingAsset')
      .map((d) => d._id),
  )
  const marketingAssets = subjectAssetIds.size
  const assetPlan = planSpeakerAssetErasure(
    speakerId,
    inputs.assetFileIds,
    inputs.assets,
  )
  // A video project still holding a linked file is its own counter (#1181),
  // read from the refused documents' types, never the refusal's wording.
  const isProject = (type: string) => type === 'videoProject'
  const projectRefusals = assetPlan.refused.filter((r) =>
    isProject(r.type),
  ).length
  const videoProjects =
    assetPlan.patches.filter((p) => isProject(p.type)).length + projectRefusals
  // Disjoint from `marketingAssets`: a gallery entry about the subject is
  // counted there once, not here again — and from `videoProjects`.
  const linkedFileHolders =
    assetPlan.patches.filter((p) => !isProject(p.type)).length +
    assetPlan.deletes.filter((d) => !subjectAssetIds.has(d.id)).length +
    assetPlan.refusals.length -
    projectRefusals

  let linkedFiles = 0
  if (inputs.assetFileIds.length > 0) {
    const found = await clientRead.fetch<{ n: number }>(
      // groq-global: image and file assets are dataset-wide documents with no
      // tenant. Counting them is how the runbook proves a speaker's marketing
      // images are gone from the CDN and not merely unreferenced.
      groq`{ "n": count(*[_id in $fileIds]) }`,
      { fileIds: inputs.assetFileIds },
      { cache: 'no-store' },
    )
    linkedFiles = found?.n ?? 0
  }

  const postVariantIds = residualMentionVariants(speakerId, inputs.mentions)
  const sharedByLinkOnly = linkOnlySharedResidual(speakerId, inputs.mentions)
  const postVariants = postVariantIds.length

  const speakerFields = ERASURE_UNSET_FIELDS.filter(
    (field) => !isAbsent(doc, field),
  ) as string[]

  const feedback = residualSpeakerFeedback(speakerId, inputs.feedback)

  const talkSnapshotIds = inputs.snapshots.copies.map((c) => c.id)
  const talkSnapshotsUnlisted = inputs.snapshots.unlistedTalkIds.length

  const nameIsPlaceholder = doc.name === ERASED_SPEAKER_NAME
  const emailIsAnonymised = doc.email === targetEmail
  const slugIsAnonymised = currentSlug(doc) === targetSlug

  const residual = {
    speakerFields,
    nameIsPlaceholder,
    emailIsAnonymised,
    slugIsAnonymised,
    erasedAt: typeof doc.erasedAt === 'string' ? doc.erasedAt : null,
    notifications,
    conversationPreferences,
    dashboardConfigs,
    reminderLogs,
    emailKeyedInvitations: invitationIds.size,
    signInTokens,
    mergeTrailEntries,
    sentCommunicationRecipients,
    galleryTags,
    curationEntries,
    unpaidBankingDetails,
    ticketEntries,
    imageAsset,
    marketingAssets,
    linkedFileHolders,
    videoProjects,
    linkedFiles,
    postVariants,
    postVariantIds,
    sharedByLinkOnly,
    feedbackCodes: feedback.codes,
    feedbackResponses: feedback.responses,
    feedbackHeld: feedback.held,
    talkSnapshots: talkSnapshotIds.length,
    talkSnapshotIds,
    talkSnapshotsUnlisted,
  }

  return {
    verification: { clean: isClean(residual), residual },
    identity: inputs.mentions.identity,
    speaker: doc,
  }
}

/** Every count is 0 and every field is anonymised. */
function isClean(residual: ErasureVerification['residual']): boolean {
  return (
    residual.speakerFields.length === 0 &&
    residual.nameIsPlaceholder &&
    residual.emailIsAnonymised &&
    residual.slugIsAnonymised &&
    residual.erasedAt !== null &&
    residual.notifications === 0 &&
    residual.conversationPreferences === 0 &&
    residual.dashboardConfigs === 0 &&
    residual.reminderLogs === 0 &&
    residual.emailKeyedInvitations === 0 &&
    residual.signInTokens === 0 &&
    residual.mergeTrailEntries === 0 &&
    residual.sentCommunicationRecipients === 0 &&
    residual.galleryTags === 0 &&
    residual.curationEntries === 0 &&
    residual.unpaidBankingDetails === 0 &&
    residual.ticketEntries === 0 &&
    residual.imageAsset === 0 &&
    residual.marketingAssets === 0 &&
    residual.linkedFileHolders === 0 &&
    residual.videoProjects === 0 &&
    residual.linkedFiles === 0 &&
    residual.postVariants === 0 &&
    residual.sharedByLinkOnly.length === 0 &&
    residual.feedbackCodes === 0 &&
    residual.feedbackResponses === 0 &&
    residual.feedbackHeld === 0 &&
    residual.talkSnapshots === 0 &&
    residual.talkSnapshotsUnlisted === 0
  )
}
