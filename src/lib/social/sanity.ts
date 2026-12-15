import { randomUUID } from 'node:crypto'
import { groq } from 'next-sanity'
import { mediaDeletionBlockers } from './media-deletion'
import { outcomeMayBeLive } from './state-machine'
import { clientReadUncached, clientWrite } from '@/lib/sanity/client'
import { scopedFetch } from '@/lib/sanity/scoped'
import { blueskyHandlesFromLinks } from '@/lib/marketing/tagging/handle'
import { verifiedDomains } from '@/lib/domain-verification/routing'
import { publishLinkFields, variantShortLinkOrigin } from './publish-link'
import { withTimeout } from './with-timeout'
import { platformDomainSuffix } from '@/lib/domain-verification/platform'
import { getCurrentDateTime } from '@/lib/time'
import { placeholderIssues } from './schedule-check'
import type { ValidationIssue } from './provider/types'
import { needsOwnDomains } from './provider/constraints'
import { SOCIAL_PLATFORMS } from './types'
import { PUBLIC_PHOTO } from '@/lib/gallery/public-photo'
import type {
  PublishableVariant,
  SocialVariantStore,
  VariantTransition,
} from './store'
import { parseImageRefDimensions } from '@/lib/homepage/richTextImage'
import type {
  PublishAttempt,
  RecordedTag,
  SocialPlatform,
  SocialPostAttachment,
  SocialPostMentionDocument,
  SocialPostVariant,
  SocialPostVariantListItem,
  SocialVariantAttachment,
  SocialVariantEditorData,
  VariantSubmission,
} from './types'

/**
 * Sanity persistence for the posting core. The engine sees only the
 * {@link SocialVariantStore} slice; the router uses the rest.
 *
 * Reads go through `clientWrite` where read-your-writes matters (the cron and
 * every mutation's pre-read); the admin list uses the live read client with a
 * tenant scope.
 */

const VARIANT_PROJECTION = groq`{
  _id,
  _rev,
  "postId": post._ref,
  "conferenceId": conference._ref,
  "orgId": conference->organization._ref,
  platform,
  body,
  status,
  scheduledAt,
  usesCustomTime,
  claimedAt,
  submission{ vendorPostId, submittedAt, lastCheckedAt },
  link,
  shortCode,
  attachments[]{ source, crop{ x, y, width, height }, altOverride },
  publishResult,
  attempts[]{ _key, at, outcome, error, "by": by._ref },
  attemptCount,
  updatedAt,
  // A gone speaker's (erased, or deleted: the weak ref dangles) DID is never
  // read — not tagged, and not sent to the editor either (#1232).
  "mentions": mentions[status == "tagged" && defined(did) && !(defined(speaker._ref) && (!defined(speaker->_id) || defined(speaker->erasedAt)))]{ handle, did }
}`

/**
 * The post's attachments as the editor, the rendition function and the
 * publish tick see them. Pixel size comes from the asset metadata, falling
 * back to the id (which encodes it) for an asset whose metadata has not
 * been extracted yet.
 */
const POST_ATTACHMENTS_PROJECTION = groq`attachments[]{
    _key,
    "assetId": image.asset._ref,
    "dimensions": image.asset->metadata.dimensions{ width, height },
    "hotspot": image.hotspot{ x, y },
    "crop": image.crop{ top, bottom, left, right },
    alt
  }`

/**
 * What the tick reads for a DUE variant: the slice plus its post's
 * attachments (#1005), joined only when the post belongs to the same
 * conference — a hand-edited cross-tenant reference yields no attachments
 * rather than another tenant's images.
 *
 * `recordedTags` carries each recorded tag's speaker opt-out (tagging spec
 * §4.4, Publish) in this same read — never a second query per tick. Only the
 * boolean is read off the speaker, and it never leaves the server.
 */
// groq-global-scoped: the Task subquery binds conference._ref to the outer variant's ^.conference._ref.
const DUE_PROJECTION = groq`{ ...${VARIANT_PROJECTION}, "postAttachments": select(post->conference._ref == conference._ref => post->${POST_ATTACHMENTS_PROJECTION}), "conferenceDomains": conference->domains, "postCreatedBy": select(post->conference._ref == conference._ref => post->createdBy._ref), "marketingTaskId": *[_type == "marketingTask" && conference._ref == ^.conference._ref && variant._ref == ^._id && !(_id in path("drafts.**")) && !(_id in path("versions.**"))][0]._id, "recordedTags": mentions[status == "tagged"]{ handle, did, name, "speakerId": speaker._ref, "sponsorId": sponsor._ref, "optedOut": speaker->socialTagOptOut == true, "gone": defined(speaker._ref) && (!defined(speaker->_id) || defined(speaker->erasedAt)) } }`

interface RawVariant {
  _id: string
  _rev: string
  postId: string | null
  conferenceId: string | null
  orgId: string | null
  platform: SocialPlatform
  body: string | null
  status: SocialPostVariant['status'] | null
  scheduledAt: string | null
  usesCustomTime: boolean | null
  claimedAt: string | null
  submission: Partial<VariantSubmission> | null
  link: string | null
  shortCode: string | null
  attachments:
    | {
        source: string | null
        crop: Partial<NonNullable<SocialVariantAttachment['crop']>> | null
        altOverride: string | null
      }[]
    | null
  publishResult: SocialPostVariant['publishResult'] | null
  attempts: (Partial<PublishAttempt> & { _key: string })[] | null
  attemptCount: number | null
  updatedAt: string | null
  mentions: { handle: string; did: string }[] | null
}

function normalizeVariant(raw: RawVariant): SocialPostVariant {
  return {
    _id: raw._id,
    _rev: raw._rev,
    postId: raw.postId ?? '',
    conferenceId: raw.conferenceId ?? '',
    orgId: raw.orgId ?? null,
    platform: raw.platform,
    body: raw.body ?? '',
    status: raw.status ?? 'draft',
    scheduledAt: raw.scheduledAt ?? null,
    usesCustomTime: raw.usesCustomTime === true,
    claimedAt: raw.claimedAt ?? null,
    // A submission is only meaningful with the vendor id that the confirm
    // sweep reads back; half a receipt is no receipt.
    submission: raw.submission?.vendorPostId
      ? {
          vendorPostId: raw.submission.vendorPostId,
          submittedAt: raw.submission.submittedAt ?? '',
          lastCheckedAt: raw.submission.lastCheckedAt ?? null,
        }
      : null,
    link: raw.link ?? null,
    shortCode: raw.shortCode ?? null,
    attachments: normalizeVariantAttachments(raw.attachments),
    publishResult: raw.publishResult ?? null,
    attempts: (raw.attempts ?? []).map((a) => ({
      _key: a._key,
      at: a.at ?? '',
      outcome: a.outcome ?? 'ambiguous',
      ...(a.error ? { error: a.error } : {}),
      ...(a.by ? { by: a.by } : {}),
    })),
    attemptCount: raw.attemptCount ?? 0,
    mentions: raw.mentions?.length ? raw.mentions : null,
  }
}

interface RawRecordedTag {
  handle: string | null
  did: string | null
  name: string | null
  speakerId: string | null
  sponsorId?: string | null
  optedOut: boolean | null
  gone: boolean | null
}

/**
 * A record without its handle is nothing to post: dropped. One without a
 * speaker (a sponsor's, #1154) is kept — posted with its recorded DID, never
 * withheld — rather than left to a second handle lookup.
 */
function normalizeRecordedTags(
  raw: readonly (RawRecordedTag | null)[] | null,
): RecordedTag[] {
  return (raw ?? []).flatMap((t): RecordedTag[] =>
    t?.handle
      ? [
          {
            handle: t.handle,
            ...(t.did ? { did: t.did } : {}),
            name: t.name || t.handle,
            ...(t.speakerId ? { speakerId: t.speakerId } : {}),
            ...(t.sponsorId && !t.speakerId ? { sponsorId: t.sponsorId } : {}),
            optedOut: t.optedOut === true,
            ...(t.gone === true ? { gone: true } : {}),
          },
        ]
      : [],
  )
}

function normalizeVariantAttachments(
  raw: RawVariant['attachments'],
): SocialVariantAttachment[] {
  const out: SocialVariantAttachment[] = []
  for (const a of raw ?? []) {
    if (!a?.source) continue
    const c = a.crop
    const crop =
      c &&
      typeof c.x === 'number' &&
      typeof c.y === 'number' &&
      typeof c.width === 'number' &&
      typeof c.height === 'number'
        ? { x: c.x, y: c.y, width: c.width, height: c.height }
        : null
    out.push({ source: a.source, crop, altOverride: a.altOverride ?? null })
  }
  return out
}

/**
 * A Sanity `ifRevisionId` mismatch — someone else wrote first. Matches the
 * 409 status and, like `src/lib/schedule/sanity.ts`, the message form, so a
 * conflict is never mistaken for a transport failure.
 */
function isRevisionConflict(error: unknown): boolean {
  const statusCode = (error as { statusCode?: number } | null)?.statusCode
  if (statusCode === 409) return true
  const message = error instanceof Error ? error.message.toLowerCase() : ''
  return message.includes('revision') && message.includes('mismatch')
}

function attemptDoc(attempt: NonNullable<VariantTransition['attempt']>) {
  return {
    _key: attempt._key ?? randomUUID(),
    at: attempt.at,
    outcome: attempt.outcome,
    ...(attempt.error ? { error: attempt.error } : {}),
    ...(attempt.by
      ? { by: { _type: 'reference', _ref: attempt.by, _weak: true } }
      : {}),
  }
}

/**
 * ROUND-ROBIN across groups until `limit`: one from each group per pass, in
 * the order the groups arrived, each group keeping its own internal order.
 *
 * Grouping the read by conference is not enough on its own. The confirm
 * sweep's per-conference bound (10) is LARGER than its total (5), so taking a
 * prefix of the flattened groups handed every slot to whichever conference
 * came first and none to the rest — fairness that held in tests using the
 * opposite ratio and not at all in production. Taking one per group per pass
 * is what makes the per-conference share real whatever the two numbers are.
 */
function roundRobin<T>(
  groups: readonly (readonly T[] | null)[],
  limit: number,
): T[] {
  const lanes = groups.map((group) => group ?? [])
  const picked: T[] = []
  for (let pass = 0; picked.length < limit; pass++) {
    let tookAny = false
    for (const lane of lanes) {
      if (pass < lane.length) {
        picked.push(lane[pass])
        tookAny = true
        if (picked.length === limit) return picked
      }
    }
    if (!tookAny) break
  }
  return picked
}

/**
 * Order the per-conference lanes by their HEAD's confirm key — the same
 * `coalesce(lastCheckedAt, submittedAt)` the read sorts each lane by — so the
 * conference read longest ago goes first.
 *
 * Round-robin is fair within a tick, not across ticks: with more submitting
 * conferences than `submittedLimit`, lanes in document order hand the same
 * first N conferences a slot every tick and the rest none, until they time
 * out `ambiguous` without a single vendor read. A conference that was just
 * read has its head stamped, which sorts it to the back — the rotation the
 * lane order already gives submissions, applied to conferences. Stable, so
 * lanes that tie keep the read's order.
 */
function leastRecentlyCheckedFirst<
  T extends { submission: RawVariant['submission'] },
>(groups: readonly (readonly T[] | null)[]): (readonly T[])[] {
  const key = (lane: readonly T[]) =>
    lane[0]?.submission?.lastCheckedAt ?? lane[0]?.submission?.submittedAt ?? ''
  return groups
    .map((group) => group ?? [])
    .sort((a, b) => key(a).localeCompare(key(b)))
}

/**
 * How long the tick waits for one conference's domain verification before
 * skipping the first-comment rule for it. The Sanity client's own timeout is
 * minutes and the cron has sixty seconds for everything; a read that hangs
 * must not hold the stale sweep, the confirm sweep and every tenant's
 * dispatch hostage — the fail-open catch below cannot help a call that never
 * returns.
 */
export const VERIFY_DOMAINS_TIMEOUT_MS = 5_000

export const sanitySocialVariantStore: SocialVariantStore = {
  async findWork(now, staleBefore, bounds) {
    // groq-global: one conference's due variants, correlated to the parent
    // conference document (`^._id`) of the grouped scan below. DRAFTS AND
    // RELEASE VERSIONS ARE EXCLUDED EXPLICITLY: the write client has no
    // perspective, so an unsaved Studio edit (`drafts.<id>`) or a staged
    // Content Release copy (`versions.<release>.<id>`) would otherwise be a
    // second due document with its own revision — and post twice.
    const dueOfConference = groq`*[_type == "socialPostVariant" && !(_id in path("drafts.**")) && !(_id in path("versions.**")) && status == "scheduled" && defined(scheduledAt) && dateTime(scheduledAt) <= dateTime($now) && conference._ref == ^._id]`
    // TWO windows per conference, not one: platforms whose link is the first
    // comment (their variants can be DEFERRED below when verification is
    // unavailable) and every other platform. With a single window, ten
    // overdue LinkedIn variants that keep being deferred would fill it every
    // tick and a later Bluesky variant in the same conference would never be
    // read at all. Merged by scheduledAt afterwards, so the engine still sees
    // oldest-first.
    const commentPlatforms = SOCIAL_PLATFORMS.filter(needsOwnDomains)
    // groq-global: the comment-placement half of one conference's due list.
    const dueComment = groq`${dueOfConference.slice(0, -1)} && platform in $commentPlatforms]`
    // groq-global: the other half of one conference's due list.
    const dueOther = groq`${dueOfConference.slice(0, -1)} && !(platform in $commentPlatforms)]`
    // groq-global: the five-minute publish cron sweeps EVERY tenant's due
    // variants in one scan (#785). The scan is grouped by conference so the
    // fairness bound (at most N per conference, per window) is enforced in
    // the read — a tenant with a deep backlog cannot fill the window. The
    // correlated count() runs once per conference document (tens), then the
    // slice keeps the first N conferences in document order.
    const due = groq`*[_type == "conference" && (count(${dueComment}) > 0 || count(${dueOther}) > 0)][0...${bounds.maxConferences}]{ "comment": ${dueComment} | order(scheduledAt asc)[0...${bounds.perConference}]${DUE_PROJECTION}, "other": ${dueOther} | order(scheduledAt asc)[0...${bounds.perConference}]${DUE_PROJECTION} }`
    // groq-global: the same cron's stale-claim sweep, across every tenant.
    const stale = groq`*[_type == "socialPostVariant" && !(_id in path("drafts.**")) && !(_id in path("versions.**")) && status == "publishing" && (!defined(claimedAt) || dateTime(claimedAt) < dateTime($staleBefore))][0...${bounds.staleLimit}]${VARIANT_PROJECTION}`
    // groq-global: one conference's submissions, correlated to the parent
    // conference document (`^._id`) of the grouped confirm scan below — the
    // same shape as `dueOfConference` above, and excluded from drafts and
    // release versions for the same reason: a Studio twin would be a second
    // document for one submission, and so a second confirm read.
    const submittedOfConference = groq`*[_type == "socialPostVariant" && !(_id in path("drafts.**")) && !(_id in path("versions.**")) && status == "submitted" && conference._ref == ^._id]`
    // groq-global: the same cron's CONFIRM sweep (#1128), across every tenant.
    //
    // LEAST RECENTLY CHECKED first, not oldest-submitted: the slice is capped,
    // and the sweep skips a submission that is inside its backoff — so ordering
    // by submit time would hand the same capped set back every tick while it
    // waited, and a newer submission behind it would never be read at all. A
    // submission just read sorts to the BACK, which rotates the queue.
    //
    // GROUPED BY CONFERENCE, like the due scan above, because rotation alone
    // does not bound the wait. A conference holding more submissions than the
    // cap can fill every slice: at 5 a tick, 150 of its rows take half an hour
    // to cycle, and another tenant's submission would sit unread past the
    // 15-minute confirm timeout — failed `ambiguous` because of a neighbour's
    // backlog. The per-conference bound lives in the READ, as it does for due
    // variants, so the engine never depends on the store's goodwill.
    //
    // It rides in the SAME read as the two sweeps above rather than costing a
    // fourth query a minute.
    const submitted = groq`*[_type == "conference" && count(${submittedOfConference}) > 0][0...${bounds.maxConferences}]{ "submitted": ${submittedOfConference} | order(coalesce(submission.lastCheckedAt, submission.submittedAt) asc, _id asc)[0...${bounds.perConference}]${VARIANT_PROJECTION} }.submitted`
    // All three sweeps in ONE round trip: the tick runs every five minutes.
    const query = `{ "due": ${due}, "stale": ${stale}, "submitted": ${submitted} }`
    type RawDue = RawVariant & {
      postAttachments: RawPostAttachments
      conferenceDomains: (string | null)[] | null
      postCreatedBy: string | null
      marketingTaskId: string | null
      recordedTags: RawRecordedTag[] | null
    }
    const result = await clientWrite.fetch<{
      due: { comment: RawDue[] | null; other: RawDue[] | null }[] | null
      stale: RawVariant[] | null
      submitted: RawVariant[][] | null
    }>(query, {
      now: now.toISOString(),
      staleBefore: staleBefore.toISOString(),
      commentPlatforms,
    })
    // Per conference: both windows, oldest first across them.
    const dueRows = (result?.due ?? []).flatMap((group) =>
      [...(group.comment ?? []), ...(group.other ?? [])].sort((a, b) =>
        (a.scheduledAt ?? '').localeCompare(b.scheduledAt ?? ''),
      ),
    )
    // `conferenceDomains` serves TWO readers. Link cards
    // (`linkCardHostsFor`, every platform) take the RAW list and run their
    // own routing check. The first-comment rule (comment-placement platforms
    // only) takes the VERIFIED list — one verification read per conference
    // per tick, not per variant, because the due list is grouped already.
    //
    // When that read throws or hangs (a Sanity timeout, a record that does
    // not hydrate), the conference's comment-platform variants are DEFERRED
    // to the next tick: dispatching them with an empty list would skip the
    // rule, and dispatching a card platform with an empty list would publish
    // a post without its card, irreversibly. Other platforms in the same
    // conference, and every other tenant, still dispatch — the stale sweep,
    // the confirm sweep and every other tenant's dispatch ride on this call.
    const verifiedByConference = new Map<string, Promise<string[] | null>>()
    const verifiedFor = (raw: {
      conferenceId: string | null
      conferenceDomains: (string | null)[] | null
    }) => {
      const key = raw.conferenceId ?? ''
      let pending = verifiedByConference.get(key)
      if (!pending) {
        pending = withTimeout(
          verifiedDomains(normalizeDomainList(raw.conferenceDomains)),
          VERIFY_DOMAINS_TIMEOUT_MS,
          `verification read took longer than ${VERIFY_DOMAINS_TIMEOUT_MS} ms`,
        ).catch((error: unknown) => {
          console.error(
            `[social] could not verify the domains of conference ${key}; its first-comment variants wait for the next tick:`,
            error instanceof Error ? error.message : error,
          )
          return null
        })
        verifiedByConference.set(key, pending)
      }
      return pending
    }
    const dueOrDeferred = await Promise.all(
      dueRows.map(async (raw): Promise<PublishableVariant | null> => {
        const raw_domains = normalizeDomainList(raw.conferenceDomains)
        let conferenceDomains: string[] = raw_domains
        if (needsOwnDomains(normalizeVariant(raw).platform)) {
          const verified = await verifiedFor(raw)
          if (verified === null) return null
          conferenceDomains = verified
        }
        return {
          ...normalizeVariant(raw),
          postAttachments: normalizePostAttachments(raw.postAttachments),
          conferenceDomains,
          // From the RAW list — the derivation the tagged `link` was minted
          // with at save and approve — never the verified one, and only for a
          // variant with a code (short-links spec §2.3).
          shortLinkOrigin: variantShortLinkOrigin(raw.shortCode, {
            domains: raw_domains,
          }),
          marketingTaskId: raw.marketingTaskId,
          recordedTags: normalizeRecordedTags(raw.recordedTags),
          postCreatedBy:
            typeof raw.postCreatedBy === 'string' &&
            raw.postCreatedBy.length > 0
              ? raw.postCreatedBy
              : null,
        }
      }),
    )
    const dueVariants = dueOrDeferred.filter(
      (v): v is PublishableVariant => v !== null,
    )
    return {
      due: dueVariants,
      stale: (result?.stale ?? []).map(normalizeVariant),
      submitted: roundRobin(
        leastRecentlyCheckedFirst(result?.submitted ?? []),
        bounds.submittedLimit,
      ).map(normalizeVariant),
    }
  },

  async privateAlbumAssets(orgId, conferenceId, assetIds) {
    // The same rule as `isAssetInPrivateAlbum`, but a failed read THROWS so
    // the engine re-queues it as a transient instead of failing the post.
    const rows = await clientWrite.fetch<string[] | null>(
      // groq-global-scoped: every photo is scoped to the variant's organization
      // (or its own conference); the interpolation is the PUBLIC_PHOTO constant.
      groq`*[_type == "imageGallery" && (($orgId != null && conference->organization._ref == $orgId) || conference._ref == $conferenceId) && image.asset._ref in $assetIds && !${PUBLIC_PHOTO} && !(_id in path("drafts.**")) && !(_id in path("versions.**"))].image.asset._ref`,
      { orgId, conferenceId, assetIds: [...assetIds] },
      { cache: 'no-store' },
    )
    return new Set(rows ?? [])
  },

  async tagStates(conferenceId, speakerIds) {
    // groq-global-scoped: by-id read of the speakers a due variant's recorded
    // mentions reference; the variant was read tenant-by-tenant in findWork.
    // Only the opt-out and erasure are projected — nothing leaves the server.
    // `onProgramme`: a talk at THIS conference, any status — the roster the
    // manual path's approval check reads (`getConferenceTaggablePeople`).
    const query = groq`*[_type == "speaker" && _id in $ids && !(_id in path("drafts.**")) && !(_id in path("versions.**"))]{ _id, "optedOut": socialTagOptOut == true, "erased": defined(erasedAt), "onProgramme": count(*[_type == "talk" && conference._ref == $conferenceId && ^._id in speakers[]._ref && !(_id in path("drafts.**")) && !(_id in path("versions.**"))]) > 0 }`
    const rows = await clientWrite.fetch<
      {
        _id: string
        optedOut: boolean | null
        erased: boolean | null
        onProgramme: boolean | null
      }[]
    >(query, { ids: [...speakerIds], conferenceId })
    const byId = new Map((rows ?? []).map((r) => [r._id, r]))
    return new Map(
      speakerIds.map((id) => {
        const row = byId.get(id)
        // Absent: deleted since — nobody to tag.
        return [
          id,
          row
            ? {
                optedOut: row.optedOut === true,
                gone: row.erased === true || row.onProgramme !== true,
              }
            : { optedOut: false, gone: true },
        ] as const
      }),
    )
  },

  async optedOutBlueskyHandles(conferenceId) {
    // The speakers of THIS conference's talks (any status — the manual
    // path's roster), opted out: only their links are read, and only to
    // withhold a sponsor tag that names one of their accounts (#1154).
    const rows = await scopedFetch<
      ({ links: unknown; optedOut: boolean | null } | null)[] | null
    >(
      clientWrite,
      { conferenceId },
      `*[_type == "talk" && !(_id in path("drafts.**")) && !(_id in path("versions.**"))].speakers[]->{ links, "optedOut": !defined(erasedAt) && socialTagOptOut == true }`,
      {},
      { cache: 'no-store' },
    )
    return new Set(
      (rows ?? []).flatMap((r) =>
        r?.optedOut !== true
          ? []
          : blueskyHandlesFromLinks(
              Array.isArray(r?.links)
                ? r.links.filter((l): l is string => typeof l === 'string')
                : null,
            ),
      ),
    )
  },

  async claim(variant, now) {
    try {
      const claimedAt = now.toISOString()
      const result = await clientWrite
        .patch(variant._id)
        .ifRevisionId(variant._rev)
        .set({ status: 'publishing', claimedAt })
        .commit()
      return {
        ...variant,
        _rev: result._rev,
        status: 'publishing',
        claimedAt,
      }
    } catch (error) {
      if (isRevisionConflict(error)) return null
      throw error
    }
  },

  async transition(variantId, transition, options) {
    const { attempt, ...fields } = transition
    let patch = clientWrite.patch(variantId)
    if (options && 'ifRevision' in options) {
      // A caller that ASKED for compare-and-set never gets an unconditional
      // write by accident (the schedule module's helper takes the same line).
      if (!options.ifRevision) {
        throw new Error(
          `transition(${variantId}): compare-and-set requested without a revision`,
        )
      }
      patch = patch.ifRevisionId(options.ifRevision)
    }
    patch = patch.set({ ...fields, updatedAt: getCurrentDateTime() })
    if (attempt) {
      patch = patch
        .setIfMissing({ attempts: [] })
        .append('attempts', [attemptDoc(attempt)])
    }
    try {
      await patch.commit()
      return true
    } catch (error) {
      if (isRevisionConflict(error)) return false
      throw error
    }
  },
}

/**
 * Point read for a mutation's pre-check. The caller has ALREADY proven the id
 * belongs to the request's conference (`requireDocumentInCurrentConference`).
 */
export async function getSocialPostVariant(
  variantId: string,
): Promise<SocialPostVariant | null> {
  // groq-global-scoped: by-id read after the tenancy guard has admitted the
  // id. Never a draft twin: a mutation must act on the live document.
  const query = groq`*[_type == "socialPostVariant" && _id == $variantId && !(_id in path("drafts.**")) && !(_id in path("versions.**"))][0]${VARIANT_PROJECTION}`
  const row = await clientWrite.fetch<RawVariant | null>(query, { variantId })
  return row ? normalizeVariant(row) : null
}

/**
 * Upper bound on rows the admin list renders; tens of posts per edition is
 * the design scale. Actionable rows sort BEFORE published history, so when
 * the bound bites it is old published rows that drop off, never a new draft.
 */
const LIST_LIMIT = 500

/** The post's default time, for an organizer re-schedule that follows it. */
export async function getSocialPostDefaultTime(
  postId: string,
  conferenceId: string,
): Promise<string | null> {
  const query = groq`*[_type == "socialPost" && _id == $postId && conference._ref == $conferenceId && !(_id in path("drafts.**")) && !(_id in path("versions.**"))][0].defaultScheduledAt`
  const value = await clientWrite.fetch<string | null>(query, {
    postId,
    conferenceId,
  })
  return value ?? null
}

/** Every variant of the conference, soonest first, for the admin list. */
export async function listSocialPostVariants(
  conferenceId: string,
): Promise<SocialPostVariantListItem[]> {
  const rows = await scopedFetch<
    (RawVariant & { postDefaultScheduledAt: string | null })[]
  >(
    clientReadUncached,
    { conferenceId },
    `*[_type == "socialPostVariant" && !(_id in path("drafts.**")) && !(_id in path("versions.**"))] | order(select(status == "published" => 1, 0) asc, coalesce(scheduledAt, "9999") asc, _createdAt desc)[0...${LIST_LIMIT}]{ ...${VARIANT_PROJECTION}, "postDefaultScheduledAt": select(post->conference._ref == conference._ref => post->defaultScheduledAt) }`,
    {},
    { cache: 'no-store' },
  )
  return (rows ?? []).map((row) => ({
    ...normalizeVariant(row),
    postDefaultScheduledAt: row.postDefaultScheduledAt ?? null,
    updatedAt: row.updatedAt ?? null,
  }))
}

export interface CreateSocialPostInput {
  conferenceId: string
  body: string
  /** ISO datetime or null. */
  defaultScheduledAt: string | null
  platforms: SocialPlatform[]
  createdBy: string
}

/**
 * Create the canonical post and one `draft` variant per platform in ONE
 * transaction. Each variant starts with the post's body and its default time
 * (`usesCustomTime: false`), so the default-time cascade applies to it.
 */
export async function createSocialPost(
  input: CreateSocialPostInput,
): Promise<{ postId: string; variantIds: string[] }> {
  const now = getCurrentDateTime()
  const postId = `socialPost.${randomUUID()}`
  const conference = { _type: 'reference', _ref: input.conferenceId }
  const tx = clientWrite.transaction().create({
    _id: postId,
    _type: 'socialPost',
    conference,
    body: input.body,
    defaultScheduledAt: input.defaultScheduledAt,
    createdBy: { _type: 'reference', _ref: input.createdBy, _weak: true },
    createdAt: now,
    updatedAt: now,
  })

  const variantIds: string[] = []
  for (const platform of input.platforms) {
    const variantId = `socialPostVariant.${randomUUID()}`
    variantIds.push(variantId)
    tx.create({
      _id: variantId,
      _type: 'socialPostVariant',
      post: { _type: 'reference', _ref: postId, _weak: true },
      conference,
      platform,
      body: input.body,
      status: 'draft',
      scheduledAt: input.defaultScheduledAt,
      usesCustomTime: false,
      attempts: [],
      attemptCount: 0,
      updatedAt: now,
    })
  }

  await tx.commit()
  return { postId, variantIds }
}

/**
 * Change the post's default time and REWRITE `scheduledAt` on every variant
 * that follows it (`usesCustomTime != true`) and can still be (re-)queued
 * (`draft`, `scheduled`, `failed`). A `publishing`, `awaiting-manual` or
 * `published` variant keeps its time: it records when the publish happened.
 * An engine re-queue flags itself `usesCustomTime`, so backoff slots are
 * never overwritten here.
 */
export async function updateSocialPostDefaultTime(
  postId: string,
  conferenceId: string,
  defaultScheduledAt: string,
): Promise<{ rewritten: number } | { conflict: true }> {
  const query = groq`*[_type == "socialPostVariant" && conference._ref == $conferenceId && post._ref == $postId && !(_id in path("drafts.**")) && !(_id in path("versions.**")) && usesCustomTime != true && status in ["draft", "scheduled", "failed"]]{ _id, _rev }`
  // The post's revision is read in the SAME round trip as the followers, so
  // the two are a consistent snapshot to compare-and-set against.
  const postQuery = groq`*[_type == "socialPost" && _id == $postId && conference._ref == $conferenceId][0]._rev`
  const { variants, postRev } = await clientWrite.fetch<{
    variants: { _id: string; _rev: string }[] | null
    postRev: string | null
  }>(`{ "variants": ${query}, "postRev": ${postQuery} }`, {
    postId,
    conferenceId,
  })
  const now = getCurrentDateTime()
  // Every variant patch is compare-and-set on the revision we just read, so a
  // cron tick that claims or re-queues one of them between the read and the
  // commit fails the WHOLE transaction rather than being overwritten. The
  // post is compare-and-set too: an editor save that switched a variant to
  // "follow the default" after this read (and so is missing from `variants`)
  // bumps the post's revision, and this cascade conflicts instead of leaving
  // that variant on the old default.
  const tx = clientWrite.transaction().patch(postId, (p) =>
    (postRev ? p.ifRevisionId(postRev) : p).set({
      defaultScheduledAt,
      updatedAt: now,
    }),
  )
  for (const { _id, _rev } of variants ?? []) {
    tx.patch(_id, (p) =>
      p
        .ifRevisionId(_rev)
        .set({ scheduledAt: defaultScheduledAt, updatedAt: now }),
    )
  }
  try {
    await tx.commit()
  } catch (error) {
    if (isRevisionConflict(error)) return { conflict: true }
    throw error
  }
  return { rewritten: (variants ?? []).length }
}

export type DeleteSocialPostResult =
  | { deleted: true; variants: number }
  | {
      deleted: false
      reason:
        'in-flight' | 'may-be-live' | 'published' | 'changed' | 'referenced'
    }
  /** A Marketing Task references a variant (spec §2.3): delete the Task instead. */
  | { deleted: false; reason: 'task'; taskId: string }

/**
 * Delete a post and every variant of it in ONE transaction. Refused while a
 * variant holds a publishing claim (the cron would settle onto a missing
 * document) or has been published (the audit trail and the platform post
 * id must outlive a tidy-up). Each variant is GUARDED by a compare-and-set
 * patch on the revision that was read, in the same transaction as its
 * delete: a cron claim or a "mark posted" landing between the read and the
 * commit aborts the whole delete instead of erasing a post that went out.
 * Refused, too, while a Marketing Task references one of the variants (spec
 * §2.3: deleting the Task deletes post and variant, never the other way).
 *
 * AND refused while anything this delete does NOT remove still points at the
 * post. The `post` reference used to be strong, so Sanity itself refused the
 * delete in that case; #1084 declared it weak — a Campaign or plan delete
 * cannot chunk its way through strong references — which removed that guard
 * silently. This enumerates only LIVE, same-conference variants, so a release
 * version or a variant belonging to another conference would have been left
 * pointing at a post that no longer exists, and the next publish or render
 * would find no parent. Asked as `references()` rather than by listing types:
 * nine review rounds on the plan-deletion path were each defeated by a
 * referrer the list did not name.
 */
export async function deleteSocialPost(
  postId: string,
  conferenceId: string,
): Promise<DeleteSocialPostResult> {
  const query = groq`*[_type == "socialPostVariant" && conference._ref == $conferenceId && post._ref == $postId && !(_id in path("drafts.**")) && !(_id in path("versions.**"))]{ _id, _rev, status, "lastOutcome": attempts[-1].outcome, "taskId": *[_type == "marketingTask" && conference._ref == $conferenceId && variant._ref == ^._id && !(_id in path("drafts.**")) && !(_id in path("versions.**"))][0]._id }`
  const variants = await clientWrite.fetch<
    {
      _id: string
      _rev: string
      status: string
      lastOutcome: string | null
      taskId: string | null
    }[]
  >(query, { postId, conferenceId })
  const rows = variants ?? []
  const referenced = rows.find((v) => v.taskId)
  if (referenced?.taskId) {
    return { deleted: false, reason: 'task', taskId: referenced.taskId }
  }
  // `submitted` is in flight exactly as `publishing` is (#1128): an
  // asynchronous publisher holds the post and may still send it, so deleting
  // the variant would lose the only record of a post about to go live.
  if (rows.some((v) => v.status === 'publishing' || v.status === 'submitted')) {
    return { deleted: false, reason: 'in-flight' }
  }
  if (rows.some((v) => v.status === 'published')) {
    return { deleted: false, reason: 'published' }
  }
  // A failed variant whose last attempt could not tell whether the post went
  // out (#1128) may be live; deleting it erases the only record to reconcile
  // from. Same refusal as the plan and Task deletes.
  if (rows.some((v) => outcomeMayBeLive(v.status, v.lastOutcome))) {
    return { deleted: false, reason: 'may-be-live' }
  }
  // Draft twins go with their variant, exactly as the post's own twin goes with
  // the post — and they must be in the delete set before the referrer count
  // below, or an unsaved Studio edit would refuse the delete of the document it
  // is a draft of.
  const deleted = [
    postId,
    `drafts.${postId}`,
    ...rows.flatMap(({ _id }) => [_id, `drafts.${_id}`]),
  ]
  if ((await mediaDeletionBlockers([postId], deleted)).length > 0)
    return { deleted: false, reason: 'referenced' }
  const now = getCurrentDateTime()
  const tx = clientWrite.transaction()
  for (const { _id, _rev } of rows) {
    tx.patch(_id, (p) => p.ifRevisionId(_rev).set({ updatedAt: now }))
    tx.delete(_id)
    tx.delete(`drafts.${_id}`)
  }
  tx.delete(postId)
  // The post is still editable in Studio, so an unsaved draft twin may exist;
  // a delete of a missing id is a no-op, and a surviving twin could be
  // published back as a variant-less post.
  tx.delete(`drafts.${postId}`)
  try {
    await tx.commit()
  } catch (error) {
    if (isRevisionConflict(error)) return { deleted: false, reason: 'changed' }
    throw error
  }
  return { deleted: true, variants: rows.length }
}

// ---------------------------------------------------------------------------
// The single-variant editor (#1007)
// ---------------------------------------------------------------------------

/**
 * The post's attachments as the editor and the rendition function see them.
 * Pixel size comes from the asset metadata, falling back to the id (which
 * encodes it) for an asset whose metadata has not been extracted yet.
 */
const POST_INPUTS_PROJECTION = groq`{
  _rev,
  defaultScheduledAt,
  ${POST_ATTACHMENTS_PROJECTION}
}`

type RawPostAttachments =
  | {
      _key: string
      assetId: string | null
      dimensions: { width: number | null; height: number | null } | null
      hotspot: { x: number | null; y: number | null } | null
      crop: {
        top: number | null
        bottom: number | null
        left: number | null
        right: number | null
      } | null
      alt: string | null
    }[]
  | null

interface RawPostInputs {
  _rev: string | null
  defaultScheduledAt: string | null
  attachments: RawPostAttachments
}

function normalizePostInputs(
  raw: RawPostInputs | null,
): SocialVariantEditorData['post'] {
  return {
    attachments: normalizePostAttachments(raw?.attachments),
    defaultScheduledAt: raw?.defaultScheduledAt ?? null,
  }
}

function normalizePostAttachments(
  raw: RawPostAttachments | undefined,
): SocialPostAttachment[] {
  const attachments: SocialPostAttachment[] = []
  for (const a of raw ?? []) {
    if (!a.assetId) continue
    const dims =
      a.dimensions?.width && a.dimensions?.height
        ? { width: a.dimensions.width, height: a.dimensions.height }
        : parseImageRefDimensions(a.assetId)
    if (!dims) continue
    const h = a.hotspot
    const c = a.crop
    attachments.push({
      _key: a._key,
      assetId: a.assetId,
      ...dims,
      hotspot:
        h && typeof h.x === 'number' && typeof h.y === 'number'
          ? { x: h.x, y: h.y }
          : null,
      crop:
        c &&
        typeof c.top === 'number' &&
        typeof c.bottom === 'number' &&
        typeof c.left === 'number' &&
        typeof c.right === 'number'
          ? { top: c.top, bottom: c.bottom, left: c.left, right: c.right }
          : null,
      alt: a.alt ?? '',
    })
  }
  return attachments
}

/**
 * Everything the editor loads for one variant, in ONE read. The caller has
 * proven the variant belongs to the request's conference; the post is only
 * followed when it belongs to the SAME conference, so a hand-edited
 * cross-tenant reference yields no attachments rather than another
 * tenant's images.
 */
export async function getSocialVariantEditorData(
  variantId: string,
): Promise<SocialVariantEditorData | null> {
  // groq-global-scoped: by-id read after the tenancy guard has admitted the id.
  const query = groq`*[_type == "socialPostVariant" && _id == $variantId && !(_id in path("drafts.**")) && !(_id in path("versions.**"))][0]{ "variant": @${VARIANT_PROJECTION}, "post": select(post->conference._ref == conference._ref => post->${POST_INPUTS_PROJECTION}), "conferenceDomains": conference->domains }`
  const row = await clientWrite.fetch<{
    variant: RawVariant
    post: RawPostInputs | null
    conferenceDomains: (string | null)[] | null
  } | null>(query, { variantId })
  if (!row) return null
  const variant = normalizeVariant(row.variant)
  const domains = normalizeDomainList(row.conferenceDomains)
  return {
    variant,
    post: normalizePostInputs(row.post),
    // Verified only where a rule reads them; a card platform's editor must
    // not wait on, or fail with, a verification read it never uses. And the
    // editor's use is ADVISORY (save, schedule and approve re-read and
    // refuse for themselves), while this read serves every Task flow —
    // mark-posted, delete, set-date — so a verification read that throws or
    // hangs is bounded and falls back to no live warning, never to an error.
    conferenceDomains: needsOwnDomains(variant.platform)
      ? await withTimeout(
          verifiedDomains(domains),
          VERIFY_DOMAINS_TIMEOUT_MS,
          `verification read took longer than ${VERIFY_DOMAINS_TIMEOUT_MS} ms`,
        ).catch((error: unknown) => {
          console.error(
            `[social] could not verify the domains for the editor of ${variant._id}; the live first-comment warning is off:`,
            error instanceof Error ? error.message : error,
          )
          return []
        })
      : domains,
    // From the RAW list, as the publish tick derives it — never the verified
    // one — so the view shows exactly the link that would be posted.
    postedLink:
      publishLinkFields(
        variant,
        variantShortLinkOrigin(variant.shortCode, { domains }),
      ).link ?? null,
    platformZone: platformDomainSuffix(),
  }
}

/**
 * The conference's `domains[]` as the first-comment rule (spec §3.1) reads
 * them for a mutation: UNCACHED, by the id the request already resolved. A
 * failed read (or, under routing enforcement, a failed verification read)
 * propagates and fails the mutation; only the publish tick fails open.
 * The cached conference loader can hold a list edited in the hosted Studio
 * for as long as its tag lives, and the editor's projection is live — so a
 * save could refuse a domain the organizer had just removed, or accept one
 * they had just added while the publish tick, reading live, refused it.
 */
export async function getConferenceDomainsForRule(
  conferenceId: string,
): Promise<readonly string[]> {
  // NOT through `scopedFetch`: that helper prepends `conference._ref ==
  // $conferenceId`, which a conference document can never satisfy — the read
  // came back null, normalised to [], and the rule was silently off at save,
  // schedule and approve while the editor and the tick, reading correctly,
  // enforced it. The router tests mock this function; the GROQ test does not.
  const domains = await clientReadUncached.fetch<(string | null)[] | null>(
    // groq-global-scoped: by-id read of the conference the request resolved.
    `*[_type == "conference" && _id == $conferenceId][0].domains`,
    { conferenceId },
    { cache: 'no-store' },
  )
  return verifiedDomains(normalizeDomainList(domains))
}

/** `conference->domains` as projected: drop nulls and empty strings. */
function normalizeDomainList(
  raw: (string | null)[] | null | undefined,
): string[] {
  return (raw ?? []).filter(
    (d): d is string => typeof d === 'string' && d.length > 0,
  )
}

/**
 * The post's attachments and default time, for validating a save — plus the
 * post's revision, so a save that follows the default time can be
 * compare-and-set against the post it read.
 */
export async function getSocialPostEditorInputs(
  postId: string,
  conferenceId: string,
): Promise<SocialVariantEditorData['post'] & { rev: string | null }> {
  const query = groq`*[_type == "socialPost" && _id == $postId && conference._ref == $conferenceId && !(_id in path("drafts.**")) && !(_id in path("versions.**"))][0]${POST_INPUTS_PROJECTION}`
  const row = await clientWrite.fetch<RawPostInputs | null>(query, {
    postId,
    conferenceId,
  })
  return { ...normalizePostInputs(row), rev: row?._rev ?? null }
}

export interface SocialVariantContent {
  body: string
  link: string | null
  attachments: SocialVariantAttachment[]
  /** ISO datetime or null (no time yet). */
  scheduledAt: string | null
  usesCustomTime: boolean
  /**
   * The Bluesky tags rebuilt from `body` (tagging spec §4.3), in document
   * form. Absent leaves `mentions[]` as it is (every other platform); an
   * empty list removes it.
   */
  mentions?: SocialPostMentionDocument[]
}

/**
 * Save the editor's fields. ALWAYS compare-and-set on the revision the
 * editor loaded: a cron claim landing in between wins, and the organizer is
 * told to reload rather than having their edit silently applied to a
 * variant that is already going out. Status is never touched here.
 *
 * A save that FOLLOWS the post's default time also compare-and-sets the
 * post (`followsPost`): the default-time cascade skips custom-timed
 * variants when it reads them, so a cascade landing between our read of the
 * default and this write would leave the variant on the OLD default. Both
 * writers bump and check the post's revision, so one of them conflicts.
 */
export async function updateSocialVariantContent(
  variantId: string,
  content: SocialVariantContent,
  options: {
    ifRevision: string
    followsPost?: { id: string; rev: string }
    /**
     * The Marketing Task the variant belongs to: its target page rides
     * along, compare-and-set on the revision the Task editor loaded.
     */
    task?: { id: string; rev: string; targetPage: string }
    /**
     * The `/go/<code>` code the variant should carry (short-links spec §2.2).
     * Given only for a Task-owned variant; a variant that predates the field
     * is backfilled here, in the mutation that rewrites its `link`.
     */
    shortCode?: string
    /**
     * The Marketing Task whose copy this save rewrites (spec §3.1): the flag
     * is what tells a later plan copy that an organizer touched the text,
     * rather than guessing from the Template skeleton.
     */
    copyEditedTaskId?: string
  },
): Promise<boolean> {
  const now = getCurrentDateTime()
  const tx = clientWrite.transaction().patch(variantId, (p) => {
    const patch = p.ifRevisionId(options.ifRevision).set({
      body: content.body,
      link: content.link,
      attachments: content.attachments.map((a) => ({
        _key: randomUUID(),
        _type: 'socialPostVariantAttachment',
        source: a.source,
        ...(a.crop ? { crop: a.crop } : {}),
        ...(a.altOverride !== null ? { altOverride: a.altOverride } : {}),
      })),
      ...(options.shortCode ? { shortCode: options.shortCode } : {}),
      scheduledAt: content.scheduledAt,
      usesCustomTime: content.usesCustomTime,
      ...(content.mentions?.length ? { mentions: content.mentions } : {}),
      updatedAt: now,
    })
    return content.mentions?.length === 0 ? patch.unset(['mentions']) : patch
  })
  if (options.followsPost) {
    const { id, rev } = options.followsPost
    tx.patch(id, (p) => p.ifRevisionId(rev).set({ updatedAt: now }))
  }
  const copyEdited = options.copyEditedTaskId
  if (options.task) {
    const { id, rev, targetPage } = options.task
    tx.patch(id, (p) =>
      p.ifRevisionId(rev).set({
        targetPage,
        ...(copyEdited === id ? { copyEdited: true } : {}),
        updatedAt: now,
      }),
    )
  }
  try {
    await tx.commit()
  } catch (error) {
    if (isRevisionConflict(error)) return false
    throw error
  }
  // A Task edited from the posts table, where the editor holds no Task
  // revision: the flag is set on its own afterwards, and never unset. It is
  // advisory (it only tells a later plan copy whose words these are), so a
  // Task deleted in the meantime must not turn a saved variant into a
  // reported conflict.
  if (copyEdited && copyEdited !== options.task?.id) {
    try {
      await clientWrite
        .patch(copyEdited)
        .set({ copyEdited: true, updatedAt: now })
        .commit()
    } catch (error) {
      console.error(`Could not record the copy edit on ${copyEdited}`, error)
    }
  }
  return true
}

export interface AddSocialPostAttachmentInput {
  assetId: string
  alt: string
  hotspot: { x: number; y: number; width: number; height: number } | null
  crop: { top: number; bottom: number; left: number; right: number } | null
}

/**
 * An attachment's image: the asset, and the framing a gallery asset gives it
 * (#1163), shared by a post-editor pick and a render Task's hand-off (#1166).
 */
function attachmentImage(
  input: Pick<AddSocialPostAttachmentInput, 'assetId'> &
    Partial<Pick<AddSocialPostAttachmentInput, 'hotspot' | 'crop'>>,
) {
  return {
    _type: 'image',
    asset: { _type: 'reference', _ref: input.assetId },
    ...(input.hotspot
      ? { hotspot: { _type: 'sanity.imageHotspot', ...input.hotspot } }
      : {}),
    ...(input.crop
      ? { crop: { _type: 'sanity.imageCrop', ...input.crop } }
      : {}),
  }
}

/**
 * Append an image (an upload, a gallery pick, a share-card raster — all are
 * asset references by the time they get here) to the post's attachments.
 * The patch is query-scoped to the conference so it can never land on a
 * post the guard did not admit.
 */
export type AddSocialPostAttachmentResult =
  | { key: string }
  | { refused: 'foreign-asset' | 'post-gone' | 'holder-changed' }

/**
 * Asset ids are dataset-wide and every image is public on the CDN, so this
 * is not a confidentiality gate. It is a tenancy tidiness one: an asset
 * that only OTHER conferences' documents reference is refused, while a
 * fresh upload (no references yet) or one of our own passes.
 */
async function assetBelongsElsewhere(
  assetId: string,
  conferenceId: string,
): Promise<boolean> {
  // groq-global: the cross-tenant reference count is the point — it asks
  // whether ANY tenant owns the asset; the scoped count says whether we do.
  const query = groq`{ "any": count(*[references($assetId)]), "ours": count(*[references($assetId) && conference._ref == $conferenceId]) }`
  const counts = await clientWrite.fetch<{ any: number; ours: number }>(query, {
    assetId,
    conferenceId,
  })
  return (counts?.any ?? 0) > 0 && (counts?.ours ?? 0) === 0
}

export async function addSocialPostAttachment(
  postId: string,
  conferenceId: string,
  input: AddSocialPostAttachmentInput,
  options: {
    /**
     * The marketing asset of THIS conference's organization that holds the
     * image (#1163), at the revision the caller read it. The reference check
     * is skipped: an organization-wide or older edition's asset is referenced
     * by no document of this conference and would read as foreign. Instead
     * the append is compare-and-set on the asset, in ONE transaction: an
     * asset deleted (or changed) since it was read refuses the attach, so
     * its delete can never have orphan-removed the image the post is about
     * to reference. Once the post holds it, the orphan check keeps it.
     */
    heldBy?: { id: string; rev: string }
    /**
     * The caller proved the asset's ownership from a gallery image of ANOTHER
     * edition of this organization (#1191). The reference check is skipped —
     * that image is exactly a document of another conference — and, unlike
     * `heldBy`, NO write touches the other edition's document: mutations stay
     * single-edition. Accepted window: a picture deleted between its read and
     * this append is caught by `deleteGalleryImage`'s asset refcount only if
     * the append lands first; otherwise the post references an asset that is
     * gone and its rendition shows as missing (no data crosses tenants).
     */
    assetProvenBy?: 'previous-edition-image'
  } = {},
): Promise<AddSocialPostAttachmentResult> {
  const { heldBy, assetProvenBy } = options
  if (
    !heldBy &&
    !assetProvenBy &&
    (await assetBelongsElsewhere(input.assetId, conferenceId))
  ) {
    return { refused: 'foreign-asset' }
  }
  const key = randomUUID()
  const append = clientWrite
    .patch({
      query:
        '*[_type == "socialPost" && _id == $postId && conference._ref == $conferenceId]',
      params: { postId, conferenceId },
    })
    .setIfMissing({ attachments: [] })
    .append('attachments', [
      {
        _key: key,
        _type: 'socialPostAttachment',
        image: attachmentImage(input),
        alt: input.alt,
      },
    ])
    .set({ updatedAt: getCurrentDateTime() })
  let postResults: { id: string }[]
  if (heldBy) {
    try {
      const result = await clientWrite
        .transaction()
        // A no-op patch carries the revision guard; a delete takes none.
        .patch(heldBy.id, (p) =>
          p.ifRevisionId(heldBy.rev).unset(['_attachGuard']),
        )
        .patch(append)
        .commit({ returnDocuments: false })
      postResults = result.results.filter((r) => r.id !== heldBy.id)
    } catch (error) {
      // A revision mismatch, or the asset document gone: both are 409s.
      if (isRevisionConflict(error)) return { refused: 'holder-changed' }
      throw error
    }
  } else {
    postResults = (await append.commit({ returnDocuments: false })).results
  }
  // A query patch that matched nothing commits fine and changes nothing:
  // the post was deleted (or moved) after the guard ran. Say so rather than
  // hand back a key that was never stored.
  if (postResults.length === 0) return { refused: 'post-gone' }
  return { key }
}

/**
 * Fill an empty post and select its render on the Task's variant atomically.
 * Both revisions protect the empty check and the variant against concurrent
 * editor/publisher changes. A conflict is retryable by the studio caller.
 * The asset has already been bound to and saved on its tenant's render Task.
 */
export async function handoffStudioAttachment(
  variantId: string,
  conferenceId: string,
  /** Framing only for a gallery asset's image (#1166); a render has none. */
  input: Pick<AddSocialPostAttachmentInput, 'assetId' | 'alt'> &
    Partial<Pick<AddSocialPostAttachmentInput, 'hotspot' | 'crop'>>,
  /**
   * The render Task at the revision this hand-off's image was read from. A
   * no-op patch guards it in the SAME transaction as the post, so a newer
   * render or pick saved since refuses the write (`'conflict'`) instead of
   * filling the post with a superseded image. The guard moves the Task's
   * revision: an attach answers the new one, for the next hand-off.
   */
  task: { id: string; rev: string },
): Promise<
  | { attached: { taskRev: string } }
  | 'occupied'
  | 'unavailable'
  | 'conflict'
  | { issues: ValidationIssue[] }
> {
  const variant = await scopedFetch<{
    _id: string
    _rev: string
    postId: string
    status: string
    body: string
  } | null>(
    clientReadUncached,
    { conferenceId },
    '*[_type == "socialPostVariant" && _id == $variantId][0]{_id, _rev, "postId": post._ref, status, body}',
    { variantId },
    { cache: 'no-store' },
  )
  if (!variant) return 'unavailable'
  const post = await scopedFetch<{
    _id: string
    _rev: string
    count: number
  } | null>(
    clientReadUncached,
    { conferenceId },
    '*[_type == "socialPost" && _id == $postId][0]{_id, _rev, "count": count(coalesce(attachments, []))}',
    { postId: variant.postId },
    { cache: 'no-store' },
  )
  if (!post) return 'unavailable'
  if (post.count > 0) return 'occupied'
  if (
    variant.status === 'publishing' ||
    variant.status === 'submitted' ||
    variant.status === 'published'
  )
    return 'unavailable'
  // Task-owned queued posts retain the editor's scheduling rule. Drafts may
  // still carry skeletons; a refusal leaves this render's receipt retryable.
  if (variant.status === 'scheduled') {
    const issues = placeholderIssues({
      text: variant.body,
      media: [{ alt: input.alt }],
    })
    if (issues.length > 0) return { issues }
  }
  const key = randomUUID()
  const now = getCurrentDateTime()
  const tx = clientWrite
    .transaction()
    .patch(task.id, (p) => p.ifRevisionId(task.rev).unset(['_handoffGuard']))
    .patch(post._id, (p) =>
      p.ifRevisionId(post._rev).set({
        attachments: [
          {
            _key: key,
            _type: 'socialPostAttachment',
            alt: input.alt,
            image: attachmentImage(input),
          },
        ],
        updatedAt: now,
      }),
    )
    .patch(variant._id, (p) =>
      p
        .ifRevisionId(variant._rev)
        .setIfMissing({ attachments: [] })
        .append('attachments', [
          {
            _key: randomUUID(),
            _type: 'socialPostVariantAttachment',
            source: key,
          },
        ])
        .set({ updatedAt: now }),
    )
  let written: { _id: string; _rev: string }[]
  try {
    written = await tx.commit({ returnDocuments: true })
  } catch (error) {
    // The Task, the post or the variant moved on: nothing was written.
    if (isRevisionConflict(error)) return 'conflict'
    throw error
  }
  // The Task's revision after the commit, for the next recipient's guard.
  // Verified against a real dataset (2025-02-19): the guard-only patch
  // comes back with a NEW revision and a stale one is refused with 409.
  // Should the returned documents ever omit the Task, the post is already
  // written: continue from a fresh read rather than fail a landed hand-off.
  const taskRev =
    written.find((doc) => doc._id === task.id)?._rev ??
    (await scopedFetch<string | null>(
      clientReadUncached,
      { conferenceId },
      '*[_type == "marketingTask" && _id == $taskId][0]._rev',
      { taskId: task.id },
      { cache: 'no-store' },
    ))
  if (!taskRev) throw new Error('The hand-off wrote no Task revision')
  return { attached: { taskRev } }
}
