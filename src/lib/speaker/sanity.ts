import { PUBLIC_SPEAKER_GALLERY } from '@/lib/proposal/public-groq'
import {
  Speaker,
  SpeakerAdminDetail,
  SpeakerInput,
  TicketEmailGrant,
} from '@/lib/speaker/types'
import {
  clientReadUncached,
  clientWrite,
  clientReadCached,
} from '@/lib/sanity/client'
import { groq } from 'next-sanity'
import { v4 as randomUUID } from 'uuid'
import { Account, Profile, User } from 'next-auth'
import { ProposalExisting, Status } from '../proposal/types'
import { withMergedConferences } from '../proposal/data/sanity'
import { cacheLife, cacheTag } from 'next/cache'
import { conferenceTag } from '@/lib/cache/tags'
import { generateUniqueSpeakerSlug } from './slug'
import {
  canonicalEmail,
  DISPLAY_EMAIL_MATCHABLE,
  normalizeEmail,
  uniqueEmails,
} from './email'
import type { DuplicateSpeakerInput } from './duplicates'
import { verifiedEmails as fetchGithubVerifiedEmails } from '@/lib/profile/github'
import { EXCLUDE_PRIVATE_SPEAKER_FIELDS } from '@/lib/sanity/helpers'
import {
  getOrganizationRefForCurrentConference,
  organizationReference,
} from '@/lib/organization/sanity'
import { EMAIL_LINK_PROVIDER_ID } from '@/lib/auth/email-link/constants'
import {
  resolveSocialTagOptOut,
  type SocialTagOptOutPatch,
  type SpeakerOptOutField,
  type SpeakerUpdateActor,
} from './socialTag'
import { SPEAKER_IMAGE_URL } from '@/lib/speaker/image-groq'

// Computed field: speaker is an organizer if referenced in any conference's organizers array
const IS_ORGANIZER_FIELD =
  '"isOrganizer": _id in *[_type == "conference" && !(_id in path("drafts.**"))].organizers[]._ref' // groq-global: speaker identity spans tenants; this is the platform-wide organizer bit, a boolean only. Org-scoped rights come from organizerOrgIds.

// Computed field (CaaS T1-2, #614): the ORG-SCOPED organizer capability — the
// `organization._ref`s of the conferences whose `organizers[]` contain this
// speaker. Conferences with no `organization` (pre-044-backfill) are filtered
// out; duplicate refs (a speaker organizing several conferences of one org) are
// deduped in `applySpeakerToToken`. This is the source of the session token's
// `organizerOrgIds`, which the authorization middleware/gates key on.
const ORGANIZER_ORG_IDS_FIELD =
  '"organizerOrgIds": *[_type == "conference" && !(_id in path("drafts.**")) && ^._id in organizers[]._ref && defined(organization._ref)].organization._ref' // groq-global: must see every org this speaker organizes for; projects only the organization refs (the tenant keys themselves), no tenant data.

/**
 * MINIMAL projection for the two hot login queries (`findSpeakerByProvider`,
 * `findSpeakersByEmails`). These run on EVERY login and cannot be indexed
 * (Sanity), so we never spread the full document (`...`) — that dragged along
 * bio/links/gender and, worse, the web-push blobs. We project exactly the fields
 * the auth flow needs:
 *   - token shape (`applySpeakerToToken`): _id, slug, name, email, image, flags,
 *     isOrganizer
 *   - account linking (`linkProviderToSpeaker`): providers, knownEmails, email
 *   - org-preference resolution (#615): organizations (as a flat id array)
 * `_createdAt` is kept so the email path can order oldest-first deterministically.
 */
const LOGIN_SPEAKER_PROJECTION = `{
    _id,
    _createdAt,
    name,
    email,
    flags,
    providers,
    knownEmails,
    "organizations": organizations[]._ref,
    "slug": slug.current,
    "image": ${SPEAKER_IMAGE_URL},
    ${IS_ORGANIZER_FIELD},
    ${ORGANIZER_ORG_IDS_FIELD}
  }`

/**
 * Org-membership + participation predicate for ADMIN-facing speaker lists
 * (#615). A speaker belongs to an org's admin surface when they are either an
 * explicit member (`organizations[]._ref` — post-044-backfill everyone is) OR,
 * as a PRE-BACKFILL FALLBACK, they have a talk at any conference owned by the
 * org. The fallback means org-less legacy speakers who participated still
 * appear; once the backfill has stamped memberships, the membership clause
 * carries every speaker and the fallback is a harmless superset. Applied only
 * when an org id resolves — a null org id (unresolvable tenant) skips scoping
 * entirely so admin surfaces degrade to the prior global behaviour rather than
 * showing nothing.
 */
const SPEAKER_ORG_FILTER = `($orgId in coalesce(organizations, [])[]._ref || count(*[_type == "talk" && references(^._id) && conference->organization._ref == $orgId]) > 0)`

// Optional string fields that should be removed (unset) from Sanity when the
// caller sends an empty value, so a user can clear a previously-set value.
const CLEARABLE_SPEAKER_FIELDS = [
  'title',
  'bio',
  'gender',
  'genderSelfDescribe',
  'country',
] as const
export function providerAccount(
  provider: string,
  providerAccountId: string,
): string {
  return `${provider}:${providerAccountId}`
}

/**
 * Returns true when a speaker slug is already taken by a *different* document.
 * `selfId` excludes the speaker being updated so backfilling its own slug does
 * not count as a collision.
 */
async function speakerSlugExists(
  slug: string,
  selfId?: string,
): Promise<boolean> {
  try {
    const existingId = await clientReadUncached.fetch(
      // groq-global: speaker slugs are unique platform-wide (one speaker spans
      // editions and orgs); returns only an id for the collision check.
      groq`*[_type == "speaker" && slug.current == $slug && _id != $selfId][0]._id`,
      { slug, selfId: selfId ?? '' },
    )
    return Boolean(existingId)
  } catch (error) {
    // If the uniqueness probe fails we prefer to proceed rather than loop
    // forever; a rare duplicate is recoverable, an infinite loop is not.
    console.error('Error checking speaker slug uniqueness', error)
    return false
  }
}

/**
 * Canonical unique-slug generator for persisted speakers. Wraps the shared pure
 * {@link generateUniqueSpeakerSlug} with the Sanity collision checker so the
 * OAuth create/link path and the admin create path produce identical slugs.
 */
export async function generateUniqueSlug(
  name: string,
  selfId?: string,
): Promise<string> {
  return generateUniqueSpeakerSlug(name, (slug) =>
    speakerSlugExists(slug, selfId),
  )
}

/**
 * The fields an ORGANIZER may set on a speaker they create by hand. A subset of
 * `SpeakerCreateSchema`; `image` is a Sanity image ASSET id, not a URL.
 */
export interface OrganizerCreatedSpeakerFields {
  name: string
  /**
   * DISPLAY address. Optional in the TYPE only: both callers now require one —
   * `speaker.create` through `SpeakerCreateSchema`, and
   * `proposal.addCoSpeakerProfile` since #1045, so that nobody is put on a
   * programme without being told. The omit-rather-than-blank branch below
   * therefore has no live caller today; it stays because this type still admits
   * `email?`, and the invariant it enforces — never a blank match key — has to
   * hold for whatever calls this next.
   */
  email?: string
  title?: string
  bio?: string
  company?: string
  links?: string[]
  flags?: Speaker['flags']
  consent?: Speaker['consent']
  image?: string
  /**
   * "Don't tag me in social posts" (#1148). An organizer may SET it here, on
   * behalf of a speaker who asked by email or in person; the timestamp is
   * stamped below and never taken from the caller. There is no way to create a
   * speaker with the opt-out already CLEARED, because absent is cleared.
   */
  socialTagOptOut?: boolean
}

/**
 * The document shape of an ORGANIZER-CREATED speaker: a CLAIMABLE PLACEHOLDER,
 * never a login identity. Shared by `speaker.admin.create` and
 * `proposal.addCoSpeakerProfile` so the two cannot drift apart.
 *
 * WHAT IS DELIBERATELY ABSENT, and must stay absent (#808):
 *   - `knownEmails` — the provider-VERIFIED match set. Only a real OAuth/email
 *     login may extend it (`linkProviderToSpeaker`). An organizer typing an
 *     address is not proof that anyone owns it, and writing it here would let
 *     whoever does own that mailbox — or whoever the organizer mistyped it as —
 *     be auto-linked into this document on their next login.
 *   - `providers` — there is no login identity to record.
 *
 * The DISPLAY `email` is what makes the placeholder claimable: it is a login
 * match key for `getOrCreateSpeaker`, so the person can later adopt the profile
 * through the existing login/merge path instead of getting a second, duplicate
 * document. It is stored via `canonicalEmail` (trim + lowercase, NOT the
 * NFKC-folding `normalizeEmail`) because the same field is also a real recipient
 * address — exactly as the login path writes it (#684).
 *
 * Returns the document WITHOUT an `_id` so the caller may either `create` it
 * directly or mint an id and create it inside a transaction alongside a
 * reference to it.
 */
export async function buildOrganizerCreatedSpeaker(
  input: OrganizerCreatedSpeakerFields,
  orgId: string,
) {
  const slug = await generateUniqueSlug(input.name)
  const email = canonicalEmail(input.email)
  // FAIL CLOSED (#730): a speaker created with NO membership is on no org's
  // admin surface, and the ownership guard on update/delete would refuse them.
  const orgRef = organizationReference(orgId)
  if (!orgRef) {
    throw new Error('Cannot create a speaker without an organization')
  }

  return {
    _type: 'speaker' as const,
    name: input.name,
    // Omitted entirely rather than stored as '' when there is no address —
    // an empty match key must never be a field other code can compare against.
    ...(email ? { email } : {}),
    slug: { _type: 'slug' as const, current: slug },
    title: input.title,
    bio: input.bio,
    company: input.company,
    links: input.links || [],
    flags: input.flags || [],
    consent: input.consent,
    ...(input.image && {
      image: {
        _type: 'image' as const,
        asset: { _type: 'reference' as const, _ref: input.image },
      },
    }),
    organizations: [{ ...orgRef, _key: orgRef._ref }],
    // Only the TRUE case is written, and with a server stamp — the same shape
    // `updateSpeaker` produces. Writing `false` here would put an explicit
    // "not opted out" on a document where absent already means that.
    ...(input.socialTagOptOut === true && {
      socialTagOptOut: true,
      socialTagOptOutAt: new Date().toISOString(),
    }),
  }
}

/**
 * Whether a speaker document ALREADY EXISTS for an address, and whether the
 * request's org has standing over it. The duplicate guard for the
 * organizer-create paths.
 *
 * DELIBERATELY GLOBAL, and the org-scoped version this replaced was a bug.
 * Speaker identity spans tenants — {@link findSpeakersByEmails}, the login
 * lookup, is `groq-global` for exactly that reason — so an org-scoped probe
 * misses the case that breaks the feature's promise: a person with a document
 * at tenant A and no standing at tenant B. B's organizer creates a placeholder,
 * the email tells her to sign in and claim it, and then
 * {@link findSpeakerByProvider} matches her ORIGINAL document and
 * short-circuits before any email matching ever runs. The placeholder is
 * stranded forever with the proposal pointing at a document nobody will ever
 * sign into. Refusing globally is the only answer the login path can honour.
 *
 * Matches the same keys the login path matches on: the verified `knownEmails`
 * set, plus the DISPLAY email only for a speaker with no `knownEmails` (#807).
 *
 * WHAT MAY LEAVE THIS FUNCTION IS ONE BIT, plus a name only for a person the
 * caller can already see. The global reach makes this an existence oracle for
 * an address the organizer typed, which is the accepted trade; it must not
 * become a window onto another tenant's roster.
 *
 * ANY in-org match wins, not the first row. When two documents share an address
 * — the very case this guard exists for — the match set has no meaningful
 * order, so taking `[0]` would hand the organizer who DOES have standing over
 * the local profile the generic "ask them to sign in" refusal while that
 * profile sits in their own speaker picker.
 */
export interface ExistingSpeakerForEmail {
  /** The request org has membership or participation standing over the match. */
  inCurrentOrg: boolean
  /** The match's name — present ONLY when `inCurrentOrg`. */
  name?: string
}

export async function findSpeakerByEmailForOrganizerCreate(
  email: string,
  orgId: string,
): Promise<ExistingSpeakerForEmail | null> {
  const needle = canonicalEmail(email)
  if (!needle || !orgId) return null

  // Stored addresses are not all canonical: Studio entry and imports leave
  // surrounding whitespace, which `lower()` alone keeps — and a guard that
  // misses is a duplicate created. GROQ has no `trim`, so strip each whitespace
  // character outright. The needle side is `canonicalEmail`, whose JS `.trim()`
  // removes ALL unicode whitespace, so anything left off this list makes the two
  // sides asymmetric and reopens the hole; these five are the ones that occur in
  // practice (space, tab, newline, carriage return, NBSP), NOT the full unicode
  // set. Stripping rather than trimming is safe because an interior whitespace
  // character is not legal in an address this guard should ever match.
  const WHITESPACE = [' ', '\\t', '\\n', '\\r', '\\u00a0']
  const trimmedLower = (expr: string) =>
    WHITESPACE.reduce(
      (acc, ch) => `array::join(string::split(${acc}, "${ch}"), "")`,
      `lower(${expr})`,
    )

  // groq-global: INTENTIONALLY cross-tenant, and not scopeable without
  // reintroducing the stranded-placeholder bug above — identity is a global
  // person. What holds the boundary is the PROJECTION: `inCurrentOrg` is a
  // boolean, and `name` is `select`ed on the same predicate, so a row this org
  // has no standing over comes back as `{inCurrentOrg: false, name: null}` —
  // the foreign name is never returned by the query at all, let alone logged.
  // The JS strip below is defence in depth, not the control. Bounded to 5 rows,
  // as `findSpeakersByEmails` bounds the same join.
  const query = groq`*[_type == "speaker" && (${DISPLAY_EMAIL_MATCHABLE} && ${trimmedLower('email')} == $email || count((knownEmails[])[${trimmedLower('@')} == $email]) > 0)][0...5]{
      "inCurrentOrg": ${SPEAKER_ORG_FILTER},
      "name": select(${SPEAKER_ORG_FILTER} => name)
    }`

  const matches = await clientReadUncached.fetch<
    { name?: string | null; inCurrentOrg?: boolean | null }[] | null
  >(query, { email: needle, orgId }, { cache: 'no-store' })

  if (!matches || matches.length === 0) return null
  const mine = matches.find((row) => row.inCurrentOrg === true)
  return mine
    ? { inCurrentOrg: true, name: mine.name ?? undefined }
    : { inCurrentOrg: false }
}

export async function findSpeakerByProvider(
  id: string,
): Promise<{ speaker: Speaker; err: Error | null }> {
  let speaker = {} as Speaker
  let err = null

  try {
    speaker = await clientReadUncached.fetch(
      // groq-global: sign-in identity lookup by provider account; a speaker is
      // a cross-tenant identity, and org rights are applied after this read.
      `*[ _type == "speaker" && $id in providers][0]${LOGIN_SPEAKER_PROJECTION}`,
      { id },
    )
  } catch (error) {
    err = error as Error
  }

  return { speaker, err }
}

/**
 * Speakers an identity user's keys could mean, by the platform API's rule
 * (`SPEAKERS_BY_KEYS` in services/cfp/src/data/mine.ts). Ids and match keys
 * only; the caller decides (src/lib/auth/identity-speaker.ts). Throws.
 *
 * `mergedIds` are duplicates merged into the speaker. An entry without
 * `loserEmails` was redacted when that person was erased, so it links nobody.
 */
export async function findSpeakersByIdentityKeys(
  providers: string[],
  emails: string[],
): Promise<
  {
    _id: string
    providers?: string[] | null
    knownEmails?: (string | null)[] | null
    granted?: (string | null)[] | null
    mergedIds?: string[] | null
  }[]
> {
  if (!providers.length && !emails.length) return []
  return (
    (await clientReadUncached.fetch(
      // groq-global: sign-in identity lookup; a speaker is a cross-tenant
      // identity, and the keys come from identity, never from the caller.
      `*[_type == "speaker" && !(_id in path("drafts.**")) && !defined(erasedAt) && (count(providers[@ in $providers]) > 0 || count(knownEmails[lower(@) in $emails]) > 0)]{
        _id, providers, knownEmails, "granted": ticketEmailGrants[].email,
        "mergedIds": mergedWith[count(loserEmails) > 0].loserId
      }`,
      { providers, emails },
      { cache: 'no-store' },
    )) ?? []
  )
}

/**
 * Find all speakers whose display `email` or `knownEmails` match-set intersects
 * any of the given (already normalized) emails. Ordered oldest-first so the
 * caller can deterministically pick a link target and detect duplicates.
 *
 * GLOBAL by design: identity is a global person (a returning speaker from
 * another org's conference must still resolve to their existing account), so
 * this cross-tenant join is intentionally not org-scoped. Org PREFERENCE among
 * ambiguous matches is applied by the caller (`getOrCreateSpeaker`), which is
 * why `organizations` is projected here. Result set is bounded to 5.
 */
async function findSpeakersByEmails(
  emails: string[],
): Promise<{ speakers: Speaker[]; err: Error | null }> {
  if (emails.length === 0) {
    return { speakers: [], err: null }
  }

  try {
    const speakers = (await clientReadUncached.fetch(
      // groq-global: cross-tenant identity join — a returning global person must
      // resolve regardless of which org they first belonged to (#615).
      // A ticket-GRANTED address (`ticketEmailGrants`) is excluded: an
      // organizer of one org attested it, the person never proved it, and a
      // sign-in through it would inherit the speaker's organizer rights in
      // every OTHER org (#1914). It still links tickets; it never signs in.
      groq`*[_type == "speaker" && (${DISPLAY_EMAIL_MATCHABLE} && lower(email) in $emails || count((knownEmails[])[lower(@) in $emails && !(lower(@) in coalesce(^.ticketEmailGrants[].email, []))]) > 0)] | order(_createdAt asc) [0...5] ${LOGIN_SPEAKER_PROJECTION}`,
      { emails },
    )) as Speaker[]
    return { speakers: speakers || [], err: null }
  } catch (error) {
    return { speakers: [], err: error as Error }
  }
}

/**
 * True when any of `emails` (normalized) is a `ticketEmailGrants` address on
 * some speaker. A sign-in that matches no speaker on its own but hits a grant
 * is REFUSED by the callers below (#1914): creating a fresh speaker there would
 * mint a duplicate that an organizer could later merge into the grant holder,
 * handing over the account. Errors fail closed (`err` set).
 */
async function isTicketGrantedEmail(
  emails: string[],
): Promise<{ granted: boolean; err: Error | null }> {
  if (emails.length === 0) return { granted: false, err: null }
  try {
    const n = (await clientReadUncached.fetch(
      // groq-global: grants are checked across every tenant, like the identity
      // join above; only a count leaves this function.
      groq`count(*[_type == "speaker" && count(ticketEmailGrants[lower(email) in $emails]) > 0])`,
      { emails },
    )) as number
    return { granted: n > 0, err: null }
  } catch (error) {
    return { granted: false, err: error as Error }
  }
}

/** Generic on purpose: never says which speaker holds the grant. */
const TICKET_GRANT_SIGN_IN_REFUSED =
  'This address is linked to an existing speaker profile by an organizer and cannot be used to create a new account. Sign in with the address you registered with.'

async function refuseIfTicketGranted(emails: string[]): Promise<Error | null> {
  const { granted, err } = await isTicketGrantedEmail(emails)
  if (err) {
    console.error('Error checking ticket-granted emails', err)
    return err
  }
  return granted ? new Error(TICKET_GRANT_SIGN_IN_REFUSED) : null
}

/**
 * Compute the set of VERIFIED emails for an incoming login, normalized.
 *
 * SECURITY: only these emails may ever be used to auto-link an incoming account
 * into an existing speaker. An unverified email must never link accounts, as
 * that would enable account takeover.
 *
 * - GitHub: the verified set from the GitHub `/user/emails` API. GitHub's OAuth
 *   userinfo only exposes a verified primary email, so `user.email` is treated
 *   as provider-verified and included as a fallback (e.g. if the API call
 *   fails).
 * - LinkedIn (OIDC): the primary is trusted as verified UNLESS `email_verified`
 *   is explicitly false. LinkedIn only ever asserts the account holder's own
 *   verified primary email (you cannot make it assert an address you don't own),
 *   so an absent claim is treated as verified; only an explicit `false`/`"false"`
 *   blocks the link. See LinkedIn note below.
 * - Unknown providers: no email is treated as verified (no auto-link).
 */
async function computeVerifiedEmails(
  user: User,
  account: Account,
  profile?: Profile,
): Promise<string[]> {
  const primary = normalizeEmail(user.email)
  const verified: string[] = []

  switch (account.provider) {
    case 'github': {
      // No token means an id.konf.app session (#1901): the identity service
      // has already verified the primary, and the lookup would only 401.
      const { emails, error } = account.access_token
        ? await fetchGithubVerifiedEmails(account)
        : { emails: [], error: null }
      if (error) {
        console.error(
          'Failed to fetch GitHub verified emails; falling back to OAuth primary',
          error,
        )
      }
      for (const entry of emails) {
        verified.push(entry.email)
      }
      // GitHub guarantees the primary email is verified before it is exposed via
      // OAuth, so the session primary is trusted as verified (used as a fallback
      // when the /user/emails API call fails or returns nothing).
      if (primary) verified.push(primary)
      break
    }
    case 'linkedin': {
      // LinkedIn only asserts the account holder's own verified primary email —
      // it cannot be induced to assert an address the login user doesn't own —
      // so the primary is trusted as verified unless `email_verified` is
      // explicitly false. OIDC claims can be stringified, so block both the
      // boolean `false` and the string "false"; absent/true/anything-else is
      // treated as verified.
      const claim = (
        profile as { email_verified?: boolean | string } | undefined
      )?.email_verified
      const isVerified = claim !== false && claim !== 'false'
      if (primary && isVerified) {
        verified.push(primary)
      }
      break
    }
    default:
      // Unknown provider: cannot establish verification -> do not auto-link.
      break
  }

  return uniqueEmails(verified)
}

/** Patch a speaker's slug if it is currently missing/empty. Never overwrites a
 * non-empty slug (that would break profile URLs / SEO). Mutates and returns the
 * passed speaker for convenience. */
async function backfillSlugIfMissing(speaker: Speaker): Promise<Speaker> {
  if (speaker.slug && speaker.slug.trim().length > 0) {
    return speaker
  }

  try {
    const slug = await generateUniqueSlug(speaker.name, speaker._id)
    await clientWrite
      .patch(speaker._id)
      .set({ slug: { _type: 'slug', current: slug } })
      .commit()
    speaker.slug = slug
  } catch (error) {
    console.error('Failed to backfill speaker slug', error)
  }

  return speaker
}

/**
 * Union freshly VERIFIED emails into a returning speaker's `knownEmails`,
 * patching only when the set grows. Best-effort: a failed write never blocks
 * sign-in. Mutates the passed speaker on success.
 */
async function accrueVerifiedEmails(
  speaker: Speaker,
  verifiedIncoming: string[],
): Promise<void> {
  const current = new Set(uniqueEmails(speaker.knownEmails || []))
  const added = uniqueEmails(verifiedIncoming).filter((e) => !current.has(e))
  if (added.length === 0) return
  try {
    // Append only the delta, so a concurrent write to the array is not
    // overwritten by this login's stale copy.
    await clientWrite
      .patch(speaker._id)
      .setIfMissing({ knownEmails: [] })
      .append('knownEmails', added)
      .commit()
    speaker.knownEmails = [...current, ...added]
  } catch (error) {
    console.error('Failed to accrue verified emails', error)
  }
}

/**
 * Link an incoming provider account into an existing speaker: dedup the
 * provider id into `providers[]`, union the freshly VERIFIED incoming emails
 * into `knownEmails`, backfill a missing slug, and set the display `email` only
 * when it was empty.
 */
async function linkProviderToSpeaker(
  speaker: Speaker,
  providerAccountId: string,
  verifiedIncoming: string[],
  primaryEmail: string,
): Promise<{ speaker: Speaker; err: Error | null }> {
  const providers = Array.from(
    new Set([...(speaker.providers || []), providerAccountId]),
  )
  // SECURITY: `knownEmails` is the verified match-set. Seed it ONLY from the
  // speaker's existing (already-verified) entries plus this login's
  // `computeVerifiedEmails` output. Never fold in the raw display `email` or an
  // unverified `primaryEmail` — that would let an unverified address become a
  // future cross-provider match key. (`primaryEmail` is still used below purely
  // to backfill a missing display email.)
  const knownEmails = uniqueEmails([
    ...(speaker.knownEmails || []),
    ...verifiedIncoming,
  ])

  const patch: Record<string, unknown> = { providers, knownEmails }

  // Keep the existing non-empty display email; only set it when missing.
  const nextEmail =
    speaker.email && speaker.email.trim().length > 0
      ? speaker.email
      : primaryEmail
  if (nextEmail !== speaker.email) {
    patch.email = nextEmail
  }

  // Backfill slug only when missing; never change an existing non-empty slug.
  let slug = speaker.slug
  if (!slug || slug.trim().length === 0) {
    slug = await generateUniqueSlug(speaker.name, speaker._id)
    patch.slug = { _type: 'slug', current: slug }
  }

  try {
    await clientWrite.patch(speaker._id).set(patch).commit()
  } catch (error) {
    return { speaker, err: error as Error }
  }

  return {
    speaker: { ...speaker, providers, knownEmails, email: nextEmail, slug },
    err: null,
  }
}

/**
 * Append the CURRENT conference's organization to a speaker's `organizations`
 * membership array, idempotently (CaaS T1-1, #613). A speaker is a global
 * person; membership in a tenant accrues as they participate in it, so every
 * login stamps the current org if not already present.
 *
 * BEST-EFFORT: this is tenant bookkeeping, never a login gate. Any failure — no
 * resolvable organization (a legacy conference before the 044 backfill), no
 * request-domain context, or a transient write error — is swallowed so login
 * always proceeds. Append-if-absent is guarded by a membership check so repeated
 * logins never accumulate duplicate references.
 */
async function ensureSpeakerOrgMembership(speakerId: string): Promise<void> {
  try {
    const orgRef = await getOrganizationRefForCurrentConference()
    if (!orgRef) return
    const alreadyMember = await clientReadUncached.fetch<boolean>(
      // groq-global-scoped: the filter DOES carry a tenant predicate —
      // `$orgRef in organizations[]._ref` — the rule just doesn't recognise
      // `$orgRef` as a tenant parameter name. `$orgRef` is resolved server-side
      // from the request domain (`getOrganizationRefForCurrentConference`, one
      // line above), never from input, so this counts membership in the CURRENT
      // tenant only.
      `count(*[_id == $speakerId && $orgRef in coalesce(organizations, [])[]._ref]) > 0`,
      { speakerId, orgRef },
    )
    if (alreadyMember) return
    await clientWrite
      .patch(speakerId)
      .setIfMissing({ organizations: [] })
      .insert('after', 'organizations[-1]', [
        { _type: 'reference', _ref: orgRef, _key: orgRef },
      ])
      .commit()
  } catch (error) {
    console.error('Failed to ensure speaker org membership', error)
  }
}

/**
 * Link an incoming provider into an existing speaker AND accrue the current-org
 * membership for that person (#615). Closes the gap where the email-match link
 * path linked the account but never stamped the tenant membership the way the
 * provider-match and create paths do. Membership stamping is best-effort and is
 * skipped when the link itself failed.
 */
async function linkAndAccrue(
  speaker: Speaker,
  providerAccountId: string,
  verifiedIncoming: string[],
  primaryEmail: string,
): Promise<{ speaker: Speaker; err: Error | null }> {
  const result = await linkProviderToSpeaker(
    speaker,
    providerAccountId,
    verifiedIncoming,
    primaryEmail,
  )
  if (!result.err && result.speaker?._id) {
    await ensureSpeakerOrgMembership(result.speaker._id)
  }
  return result
}

export async function getOrCreateSpeaker(
  user: User,
  account: Account,
  profile?: Profile,
): Promise<{ speaker: Speaker; err: Error | null }> {
  if (!user.email || !user.name) {
    const err = new Error('Missing user email or name')
    console.error(err)
    return { speaker: {} as Speaker, err }
  }

  const providerAccountId = providerAccount(
    account.provider,
    account.providerAccountId,
  )

  // 1. Exact provider-account match: this account already belongs to a speaker.
  const providerResult = await findSpeakerByProvider(providerAccountId)
  if (providerResult.err) {
    console.error(
      'Error fetching speaker profile by account id',
      providerResult.err,
    )
    return { speaker: providerResult.speaker, err: providerResult.err }
  }
  if (providerResult.speaker?._id) {
    // Backfill a slug for pre-existing slugless speakers on login.
    await backfillSlugIfMissing(providerResult.speaker)
    // Accrue newly VERIFIED emails into the match-set (#814), so a returning
    // speaker's `knownEmails` keeps up with their provider and the display
    // email stops being their only match key (#807).
    await accrueVerifiedEmails(
      providerResult.speaker,
      await computeVerifiedEmails(user, account, profile),
    )
    // Accrue current-org membership for this returning person (CaaS T1-1).
    await ensureSpeakerOrgMembership(providerResult.speaker._id)
    return { speaker: providerResult.speaker, err: null }
  }

  // 2. Gather the VERIFIED emails for this login. Only verified emails may
  //    auto-link into an existing speaker (never link on an unverified email).
  // DISPLAY/recipient form (`canonicalEmail`, no NFKC) — `primaryEmail` is only
  // ever written to the deliverable `email` field, never used as a match key
  // (matching runs on `verifiedIncoming`). See `./email` for why the two forms
  // differ.
  const primaryEmail = canonicalEmail(user.email)
  const verifiedIncoming = await computeVerifiedEmails(user, account, profile)

  // 3. Attempt to match an existing speaker by verified email intersection.
  //
  //    SECURITY — the two stored match keys do NOT have the same standing, and
  //    this comment used to claim they did. Read it as a statement of what each
  //    key is actually worth:
  //
  //    `knownEmails` is verified-owned as far as THIS path is concerned: it is
  //    written here from `computeVerifiedEmails` output, never by `updateEmail`
  //    or an admin edit. (The speaker MERGE is a second writer and does not hold
  //    to that — it promotes both documents' display emails into the set. That
  //    is #808, not something this path can defend against.)
  //
  //    The legacy display `email` is NOT, in general. Most values are fine (a
  //    provider primary seeded at creation, or `speaker.updateEmail`, which
  //    requires the caller's provider-verified set), but `speaker.admin.
  //    updateEmail` sets this field from ORGANIZER input with no proof of
  //    ownership — it exists so an organizer can maintain contact details for a
  //    speaker they administer. An unverified value therefore reaches an
  //    authentication decision here, which is the wrong shape.
  //
  //    That endpoint is now scoped to speakers EXCLUSIVE to the organizer's own
  //    tenant (#742), so the primitive cannot cross a tenant boundary or reach
  //    a person another org also holds. Since #807 the display `email` only
  //    matches a speaker with NO `knownEmails` — the invited, never-signed-in
  //    placeholder whose claim flow depends on it. Once a speaker has signed
  //    in, only `knownEmails` matches.
  if (verifiedIncoming.length > 0) {
    const { speakers, err } = await findSpeakersByEmails(verifiedIncoming)
    if (err) {
      console.error('Error fetching speaker profile by email', err)
      return { speaker: {} as Speaker, err }
    }

    if (speakers.length === 1) {
      // Exactly one verified-email match: unambiguously the same person.
      return linkAndAccrue(
        speakers[0],
        providerAccountId,
        verifiedIncoming,
        primaryEmail,
      )
    }

    if (speakers.length > 1) {
      // Multiple verified-email matches (the provider-id short-circuit in step 1
      // already handled the "same account" case, so this is a duplicate-account
      // situation). PREFER the current-org member (#615): a returning person who
      // is already active in THIS tenant is the unambiguous link target even
      // when the global match is ambiguous. If the matches narrow to exactly one
      // current-org member, link into it.
      const orgRef = await getOrganizationRefForCurrentConference()
      const orgMembers = orgRef
        ? speakers.filter((s) => (s.organizations || []).includes(orgRef))
        : []
      if (orgMembers.length === 1) {
        console.info(
          `ambiguous global email match narrowed to a single current-org member (${orgMembers[0]._id}); linking into it`,
        )
        return linkAndAccrue(
          orgMembers[0],
          providerAccountId,
          verifiedIncoming,
          primaryEmail,
        )
      }

      // H1 — still genuinely ambiguous (zero or several current-org members). Do
      // NOT auto-link into any of them: silently picking the oldest is
      // attacker-influenceable and could merge a login into the wrong account.
      // Fall through to create a fresh speaker so the user still gets a working
      // session, and surface the ambiguous ids for admin / Phase-4 reconciliation.
      console.warn(
        `ambiguous verified-email match for ${verifiedIncoming.join(
          ', ',
        )}: ${speakers
          .map((s) => s._id)
          .join(
            ', ',
          )} — creating a new speaker instead of linking into an ambiguous account`,
      )
    }
  }

  // 4. No (unambiguous) verified match: create a brand-new speaker with a unique
  //    slug. Seed `knownEmails` ONLY from verified emails so a new doc never
  //    starts life with an unverified match key.
  //
  //    The display `email` is stored NORMALIZED (#684) rather than as the raw
  //    provider value: it is also a login match key, so writing the canonical
  //    form keeps new documents self-consistent with `knownEmails` and with
  //    every comparison performed elsewhere. Only new writes are affected —
  //    existing documents are left untouched and are folded at query time.
  //
  //    REFUSED when an address is a ticket grant on some speaker (#1914).
  const refused = await refuseIfTicketGranted(
    uniqueEmails([...verifiedIncoming, normalizeEmail(user.email)]),
  )
  if (refused) return { speaker: {} as Speaker, err: refused }
  const _id = randomUUID()
  const knownEmails = uniqueEmails(verifiedIncoming)
  const slugValue = await generateUniqueSlug(user.name, _id)

  const speaker = {
    _id,
    email: primaryEmail,
    name: user.name,
    imageURL: user.image || '',
    providers: [providerAccountId],
    knownEmails,
  } as Speaker

  try {
    const createdSpeaker = await clientWrite.create({
      _type: 'speaker',
      ...speaker,
      slug: {
        _type: 'slug',
        current: slugValue,
      },
    })

    const updatedSpeaker = {
      ...createdSpeaker,
      slug: slugValue,
    } as Speaker

    // Seed the new person's first tenant membership (CaaS T1-1).
    await ensureSpeakerOrgMembership(updatedSpeaker._id)

    return { speaker: updatedSpeaker, err: null }
  } catch (error) {
    const err = error as Error
    return { speaker, err }
  }
}

/**
 * A human-ish display name derived from an address's local part, used ONLY when
 * a magic-link sign-in creates a brand-new speaker (there is no profile to read
 * a name from). `jane.doe+cfp@example.com` → `Jane Doe`. The user is prompted to
 * correct it on their first visit to the profile page.
 */
function nameFromEmailLocalPart(email: string): string {
  const local = email.split('@')[0]?.split('+')[0] ?? ''
  const words = local
    .replace(/[._-]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
  return words.join(' ') || 'New speaker'
}

/**
 * Resolve (or create) the speaker behind an address whose ownership has ALREADY
 * been proven — today that means a redeemed email sign-in link, where delivery
 * IS the verification.
 *
 * WHY THIS EXISTS SEPARATELY FROM {@link getOrCreateSpeaker}: that function is
 * built around an OAuth `Account` and derives its verified-email set from the
 * provider (`computeVerifiedEmails`), whose `default` branch verifies NOTHING.
 * Calling it with a synthetic email account would therefore match nobody and
 * mint a duplicate speaker on every magic-link sign-in — precisely the
 * duplicate-profile problem #267 tracks, made worse by adding a third sign-in
 * route. This function reuses the SAME matching primitives instead:
 *
 *  1. exact prior email-link account (`providers[]`),
 *  2. the verified-email match-set (`lower(email)` + `knownEmails[]`), oldest
 *     first, with the current-org preference (#615) applied to ambiguity,
 *  3. otherwise a new speaker, seeded with this address as its first
 *     `knownEmails` entry.
 *
 * AMBIGUITY (several existing speakers share the verified address and none is
 * uniquely a member of the current org) follows the SAME H1 rule as the OAuth
 * path: create a fresh speaker rather than guess. Silently adopting the oldest
 * would be attacker-influenceable; refusing sign-in outright would strand a
 * legitimate user behind a data problem they cannot fix. #267's merge tooling
 * remains the cleanup path.
 *
 * The address joins `knownEmails` — the VERIFIED match-set — which is sound
 * because possession of the mailbox was just demonstrated. That is the same bar
 * `computeVerifiedEmails` applies to provider-asserted addresses.
 */
export async function getOrCreateSpeakerForVerifiedEmail(
  email: string,
  options: { nameHint?: string } = {},
): Promise<{ speaker: Speaker; err: Error | null }> {
  const normalized = normalizeEmail(email)
  const primaryEmail = canonicalEmail(email)
  if (!normalized) {
    const err = new Error('Missing email for verified-email speaker resolution')
    console.error(err)
    return { speaker: {} as Speaker, err }
  }

  const providerAccountId = providerAccount(EMAIL_LINK_PROVIDER_ID, normalized)

  // 1. This address has signed in by link before.
  const providerResult = await findSpeakerByProvider(providerAccountId)
  if (providerResult.err) {
    console.error(
      'Error fetching speaker profile by email-link account id',
      providerResult.err,
    )
    return { speaker: providerResult.speaker, err: providerResult.err }
  }
  if (providerResult.speaker?._id) {
    await backfillSlugIfMissing(providerResult.speaker)
    await ensureSpeakerOrgMembership(providerResult.speaker._id)
    return { speaker: providerResult.speaker, err: null }
  }

  // 2. Match an existing account by the verified-email set.
  const { speakers, err } = await findSpeakersByEmails([normalized])
  if (err) {
    console.error('Error fetching speaker profile by email', err)
    return { speaker: {} as Speaker, err }
  }

  if (speakers.length === 1) {
    return linkAndAccrue(
      speakers[0],
      providerAccountId,
      [normalized],
      primaryEmail,
    )
  }

  if (speakers.length > 1) {
    const orgRef = await getOrganizationRefForCurrentConference()
    const orgMembers = orgRef
      ? speakers.filter((s) => (s.organizations || []).includes(orgRef))
      : []
    if (orgMembers.length === 1) {
      console.info(
        `ambiguous global email match narrowed to a single current-org member (${orgMembers[0]._id}); linking into it`,
      )
      return linkAndAccrue(
        orgMembers[0],
        providerAccountId,
        [normalized],
        primaryEmail,
      )
    }
    console.warn(
      `ambiguous verified-email match on email sign-in: ${speakers
        .map((s) => s._id)
        .join(
          ', ',
        )} — creating a new speaker instead of linking into an ambiguous account`,
    )
  }

  // 3. New person — unless the address is a ticket grant (#1914).
  const refused = await refuseIfTicketGranted([normalized])
  if (refused) return { speaker: {} as Speaker, err: refused }
  const _id = randomUUID()
  const name = options.nameHint?.trim() || nameFromEmailLocalPart(normalized)
  const slugValue = await generateUniqueSlug(name, _id)

  try {
    const created = await clientWrite.create({
      _id,
      _type: 'speaker',
      email: primaryEmail,
      name,
      imageURL: '',
      providers: [providerAccountId],
      knownEmails: [normalized],
      slug: { _type: 'slug', current: slugValue },
    })
    const speaker = { ...created, slug: slugValue } as Speaker
    await ensureSpeakerOrgMembership(speaker._id)
    return { speaker, err: null }
  } catch (error) {
    return { speaker: {} as Speaker, err: error as Error }
  }
}

/** Outcome of an explicit self-service provider link. */
export type ProviderLinkStatus = 'linked' | 'already-linked-elsewhere'

/**
 * Explicitly attach a just-authenticated provider account to an EXISTING speaker
 * (identity Phase 2 "link another provider"). Unlike {@link getOrCreateSpeaker},
 * this never creates or switches to a different document: the target speaker is
 * fixed by `speakerId` (resolved from a verified, integrity-protected link-intent
 * token — see `@/lib/auth-link`).
 *
 * SECURITY:
 *  - The ownership proof is the OAuth round-trip the caller just completed with
 *    `account`; only that provider id is attached.
 *  - `knownEmails` is only ever unioned with this login's VERIFIED emails
 *    (`computeVerifiedEmails`), preserving the Phase-1 verified-only invariant.
 *  - If the provider account is ALREADY linked to a DIFFERENT speaker Z we do
 *    NOT merge (that is the Phase-3 admin tool). We return
 *    `already-linked-elsewhere` and leave BOTH documents untouched so the UI can
 *    tell the user to contact the organizers.
 *  - Re-linking a provider already on the target speaker is idempotent.
 */
export async function attachProviderToSpeaker(
  speakerId: string,
  user: User,
  account: Account,
  profile?: Profile,
): Promise<{
  speaker: Speaker
  status: ProviderLinkStatus
  err: Error | null
}> {
  if (!speakerId) {
    return {
      speaker: {} as Speaker,
      status: 'linked',
      err: new Error('Missing target speaker id'),
    }
  }
  if (!user.email) {
    return {
      speaker: {} as Speaker,
      status: 'linked',
      err: new Error('Missing user email for provider link'),
    }
  }

  const providerAccountId = providerAccount(
    account.provider,
    account.providerAccountId,
  )

  // Guard: is this provider account already claimed by some speaker?
  const existing = await findSpeakerByProvider(providerAccountId)
  if (existing.err) {
    return { speaker: {} as Speaker, status: 'linked', err: existing.err }
  }
  if (existing.speaker?._id && existing.speaker._id !== speakerId) {
    // Pre-existing duplicate: belongs to a DIFFERENT speaker. Do not merge.
    return {
      speaker: existing.speaker,
      status: 'already-linked-elsewhere',
      err: null,
    }
  }

  // Load the fixed link target.
  const { speaker: target, err: targetErr } = await getSpeaker(speakerId)
  if (targetErr) {
    return { speaker: {} as Speaker, status: 'linked', err: targetErr }
  }
  if (!target?._id) {
    return {
      speaker: {} as Speaker,
      status: 'linked',
      err: new Error('Link target speaker not found'),
    }
  }

  // Attach the provider + this login's verified emails to the existing speaker.
  // DISPLAY/recipient form (`canonicalEmail`, no NFKC) — `primaryEmail` is only
  // ever written to the deliverable `email` field, never used as a match key
  // (matching runs on `verifiedIncoming`). See `./email` for why the two forms
  // differ.
  const primaryEmail = canonicalEmail(user.email)
  const verifiedIncoming = await computeVerifiedEmails(user, account, profile)
  const { speaker, err } = await linkProviderToSpeaker(
    target,
    providerAccountId,
    verifiedIncoming,
    primaryEmail,
  )

  // Accrue current-org membership for this participating person (#615), mirroring
  // the login paths. Best-effort; never gates the link.
  if (!err && speaker?._id) {
    await ensureSpeakerOrgMembership(speaker._id)
  }

  return { speaker, status: 'linked', err }
}

export async function getSpeaker(
  speakerId: string,
): Promise<{ speaker: Speaker | null; err: Error | null }> {
  // `null` when the document is gone: GROQ `[0]` yields null, and callers
  // must handle it rather than read through it (#1644).
  let speaker: Speaker | null = null
  let err = null

  try {
    // STAYS ON THE LIVE API (#918). Two independent reasons, either sufficient:
    //  1. It is AUTHORIZATION-BEARING. `src/lib/auth.ts` calls this on sign-in
    //     and on every JWT refresh to project `isOrganizer` and
    //     `organizerOrgIds` into the session token — the exact values the admin
    //     waist gates on. A stale answer here would grant or withhold organizer
    //     rights, so it must never be served from a cache of any kind.
    //  2. It is READ-AFTER-WRITE. `speaker.admin.create` re-reads the document
    //     it has just created through this function, and the CFP profile page
    //     re-reads the profile the speaker has just saved.
    speaker = await clientReadUncached.fetch<Speaker | null>(
      // groq-global: speaker identity by id spans tenants (sign-in token
      // refresh, own profile). Not org-scoped here: a caller acting on another
      // speaker owns the org check (e.g. requireSpeakerInCurrentOrg).
      `*[ _type == "speaker" && _id == $speakerId][0]{
      ...,
      ${EXCLUDE_PRIVATE_SPEAKER_FIELDS},
      "slug": slug.current,
      "image": ${SPEAKER_IMAGE_URL},
      ${IS_ORGANIZER_FIELD},
      ${ORGANIZER_ORG_IDS_FIELD}
    }`,
      { speakerId },
      { cache: 'no-store' },
    )
  } catch (error) {
    err = error as Error
  }

  return { speaker, err }
}

/**
 * The ADMIN-DETAIL read behind `speaker.admin.getById`, explicitly projected
 * against {@link SpeakerAdminDetail} (#863).
 *
 * WHY IT IS A SEPARATE FUNCTION rather than a narrower `getSpeaker`. That one is
 * the SELF read — the CFP profile page, `speaker.getCurrent` and the auth token
 * all go through it and legitimately need the whole document, including the
 * login/identity fields. Narrowing it would break a person's own profile editor.
 * What was wrong was an ADMIN endpoint reusing the self read and so returning a
 * person's `knownEmails`, `providers` and other-tenant `organizations` to an
 * organizer. See the type for exactly what is dropped and what stays.
 *
 * IT IS SCOPED, AND STILL NOT THE GUARD. An `_id` is a dataset-wide key, so a
 * by-id read scopes nothing on its own; the predicate is the SAME
 * `SPEAKER_ORG_FILTER` constant the admin lists use, so this returns a person
 * only if they are already on this org's admin surface. `orgId` is REQUIRED and
 * the predicate unconditional — an optional one degrading to "all tenants" is the
 * fail-open `optionalTenantFilter` shape `eslint-rules/no-unscoped-groq.js`
 * reports. A foreign speaker is therefore indistinguishable from a nonexistent
 * one: both are `null`.
 *
 * The caller must STILL prove standing first, and does: `speaker.admin.getById`
 * calls `requireSpeakerInCurrentOrg` and passes the org id THAT returns, so the
 * authoritative decision stays in `src/server/tenancy.ts` and this predicate is
 * the second, independent control rather than a competing implementation of the
 * first.
 */
export async function getSpeakerAdminDetail(
  speakerId: string,
  orgId: string,
): Promise<{ speaker: SpeakerAdminDetail | null; err: Error | null }> {
  let speaker: SpeakerAdminDetail | null = null
  let err = null

  if (!speakerId || !orgId) return { speaker: null, err: null }

  try {
    // STAYS ON THE LIVE API (#918): READ-AFTER-WRITE. `speaker.admin.update`
    // mutates a speaker and the admin detail view re-reads it through this
    // function, so an organizer must see their own edit land.
    speaker = await clientReadUncached.fetch<SpeakerAdminDetail | null>(
      // groq-global-scoped: the tenant predicate is membership ∨ participation —
      // the same terms as `SPEAKER_ORG_FILTER` above and as
      // `requireSpeakerInCurrentOrg`. Written out in full rather than
      // interpolated for the same reason `requireSpeakersInCurrentOrg` writes it
      // out: what this call site admits should be readable here, and a `${...}`
      // inside a root filter is scoping neither review nor this rule can see.
      `*[ _type == "speaker" && _id == $speakerId && ($orgId in coalesce(organizations, [])[]._ref || count(*[_type == "talk" && references(^._id) && conference->organization._ref == $orgId]) > 0)][0]{
      _id,
      _createdAt,
      _updatedAt,
      name,
      title,
      bio,
      email,
      links,
      flags,
      gender,
      genderSelfDescribe,
      country,
      consent,
      socialTagOptOut,
      talkPhotosOptOut,
      "slug": slug.current,
      "image": ${SPEAKER_IMAGE_URL}
    }`,
      { speakerId, orgId },
      { cache: 'no-store' },
    )
  } catch (error) {
    err = error as Error
  }

  return { speaker, err }
}

export async function getPublicSpeaker(
  conferenceId: string,
  speakerSlug: string,
) {
  let data = {}
  let err = null

  try {
    data = await clientReadCached.fetch(
      // groq-global-scoped: only a speaker with a confirmed talk in
      // $conferenceId matches (the nested count carries the tenant predicate).
      `*[ _type == "speaker" && slug.current == $speakerSlug && count(*[_type == "talk" && references(^._id) && status == "confirmed" && conference._ref == $conferenceId]) > 0][0]{
        _id, name, title, bio, links, flags, "image": ${SPEAKER_IMAGE_URL},
        "galleryImages": ${PUBLIC_SPEAKER_GALLERY}
      }`,
      { speakerSlug, conferenceId },
      // noStale: the gallery must not refill from a stale APICDN entry after
      // a photo became private (#2263).
      { cacheMode: 'noStale' },
    )
  } catch (error) {
    err = error as Error
  }

  // An unknown slug (or one with no confirmed talk here) is not an error: it
  // is a 404, and crawlers request plenty of them. `err` is a failed read only.
  if (!data || Object.keys(data).length === 0) {
    return { speaker: null, err }
  }

  return { speaker: data as Speaker, err }
}

/**
 * Work out the opt-out half of a speaker patch (#1148).
 *
 * The stored value is read ONLY when an organizer sends a `false`, because
 * that is the only branch whose answer depends on it. There is no TOCTOU
 * window: the organizer branch emits no clear for either stored value, so a
 * concurrent opt-out cannot be undone by a stale read — the read only chooses
 * between a loud refusal and doing nothing at all.
 *
 * Re-reading through `getSpeaker` rather than a query of its own keeps this on
 * the one speaker read the rest of the file already owns and audits. It costs
 * an extra live-API read on the organizer path only.
 */
async function resolveSocialTagOptOutFor(
  speakerId: string,
  speaker: Partial<SpeakerInput>,
  options: { actor: SpeakerUpdateActor },
): Promise<SocialTagOptOutPatch> {
  const patch: SocialTagOptOutPatch = { set: {}, setIfMissing: {}, unset: [] }
  // Talk photos (talk photos spec §4.2) follow the same rule as social tags.
  const fields: SpeakerOptOutField[] = ['socialTagOptOut', 'talkPhotosOptOut']
  for (const field of fields) {
    const requested = speaker[field]
    if (typeof requested !== 'boolean') continue

    let stored = false
    if (options.actor === 'organizer' && requested === false) {
      const { speaker: current, err } = await getSpeaker(speakerId)
      if (err) throw err
      stored = current?.[field] === true
    }

    const one = resolveSocialTagOptOut({
      actor: options.actor,
      requested,
      stored,
      now: new Date().toISOString(),
      field,
    })
    Object.assign(patch.set, one.set)
    Object.assign(patch.setIfMissing, one.setIfMissing)
    patch.unset.push(...one.unset)
  }
  return patch
}

/**
 * THE SINGLE WRITER for a speaker document, reached by the speaker's own
 * profile save (`speaker.update`) AND by an organizer (`speaker.admin.update`).
 *
 * `options.actor` is REQUIRED, with no default, because the two callers do not
 * have the same powers over `socialTagOptOut` (#1148): an organizer may set it
 * on a speaker's behalf and can never clear it. A default would let a new call
 * site acquire the speaker's powers by saying nothing.
 */
export async function updateSpeaker(
  speakerId: string,
  speaker: Partial<SpeakerInput>,
  options: { actor: SpeakerUpdateActor },
): Promise<{ speaker: Speaker; err: Error | null; committed: boolean }> {
  let err = null
  let updatedSpeaker: Speaker = {} as Speaker
  // Whether the PATCH landed, which is not the same question as whether this
  // function succeeded: the read-back below can fail on its own, after the
  // write is already durable. A caller that reports "nothing was saved" for
  // that case tells the user the opposite of the truth.
  let committed = false

  // OUTSIDE the try: a refused clear must reach the router as itself, not be
  // flattened into `err` and reported as an infrastructure failure — and it
  // must happen before any patch is built, so nothing is written.
  const optOut = await resolveSocialTagOptOutFor(speakerId, speaker, options)

  try {
    const {
      image,
      slug,
      // Handled by `optOut` above; never patched through the generic spread.
      socialTagOptOut: _socialTagOptOut,
      talkPhotosOptOut: _talkPhotosOptOut,
      ...speakerWithoutImage
    } = speaker
    void _socialTagOptOut
    void _talkPhotosOptOut

    const patchData: Record<string, unknown> = { ...speakerWithoutImage }
    // A client may not choose the time at which it claims to have opted out.
    // `SpeakerInput` does not carry this key and the input schemas strip it,
    // but this writer is the boundary that has to be true regardless of who
    // calls it — including a future caller that does not go through Zod.
    delete patchData.socialTagOptOutAt
    delete patchData.talkPhotosOptOutAt
    Object.assign(patchData, optOut.set)

    if (slug) {
      patchData.slug = {
        _type: 'slug',
        current: slug,
      }
    }

    if (typeof image === 'string' && image.startsWith('image-')) {
      patchData.image = {
        _type: 'image',
        asset: { _type: 'reference', _ref: image },
      }
    }

    // Clearing an optional field must remove it from Sanity. A key sent as
    // null/undefined/'' is ignored by `.set()`, so the old value would persist.
    // Collect those into `.unset()` instead so the field is actually cleared.
    const unsetKeys: string[] = []
    for (const key of CLEARABLE_SPEAKER_FIELDS) {
      if (key in patchData) {
        const value = patchData[key]
        if (value === undefined || value === null || value === '') {
          unsetKeys.push(key)
          delete patchData[key]
        }
      }
    }

    const patch = clientWrite.patch(speakerId).set(patchData)
    if (Object.keys(optOut.setIfMissing).length > 0) {
      patch.setIfMissing(optOut.setIfMissing)
    }
    unsetKeys.push(...optOut.unset)
    if (unsetKeys.length > 0) {
      patch.unset(unsetKeys)
    }
    await patch.commit()
    committed = true

    const { speaker: fetchedSpeaker, err: fetchErr } =
      await getSpeaker(speakerId)
    if (fetchErr) {
      throw fetchErr
    }
    if (!fetchedSpeaker) {
      throw new Error(`Speaker ${speakerId} not found after update`)
    }
    updatedSpeaker = fetchedSpeaker
  } catch (error) {
    err = error as Error
  }

  return { speaker: updatedSpeaker, err, committed }
}

async function querySpeakers(
  conferenceId: string | undefined,
  statuses: Status[],
  includeProposalsFromOtherConferences: boolean,
  orgId: string | null | undefined,
  options?: { uncached?: boolean },
): Promise<{
  speakers: (Speaker & { proposals: ProposalExisting[] })[]
  err: Error | null
}> {
  let speakers: (Speaker & { proposals: ProposalExisting[] })[] = []
  let err = null

  // TENANT SCOPING (#616): with neither a conference nor an org there is no
  // predicate to scope EITHER the speaker list or the nested proposals, so the
  // query would read the whole dataset. Refuse instead of running it.
  if (!conferenceId && !orgId) {
    return {
      speakers,
      err: new Error(
        'getSpeakers requires a conferenceId or an orgId (tenant scoping, #616)',
      ),
    }
  }

  try {
    const conferenceFilter = conferenceId
      ? `&& conference._ref == $conferenceId`
      : ''
    const statusFilter = statuses.map((status) => `"${status}"`).join(', ')

    // ORG SCOPING (#615): when an org id resolves, restrict the admin list to
    // speakers who belong to the current org — either by explicit membership or,
    // pre-backfill, by participation in one of the org's conferences (see
    // SPEAKER_ORG_FILTER). A null/absent orgId leaves the list unscoped so the
    // surface degrades to prior behaviour rather than showing nothing.
    const orgFilter = orgId ? `&& ${SPEAKER_ORG_FILTER}` : ''

    // Crossing conferences must still stay INSIDE the org: without this, an
    // org-scoped speaker list would expose a shared speaker's proposals from
    // ANOTHER organization's conferences.
    //
    // FAILS CLOSED when no org resolves (#616). The fallback used to be `''` —
    // an entirely UNSCOPED nested projection — so a caller that asked for
    // cross-conference proposals without an org id (the admin badge page and the
    // admin speakers page both did) rendered a shared speaker's proposals from
    // EVERY organization. Falling back to the single-conference filter keeps the
    // page working (it just stops crossing editions) and can never cross tenants.
    //
    // The talk-level tenant predicate (#1876): the conference when given, else
    // the org. The guard above means one of them is set, so this is never empty.
    // It used to be `conferenceFilter` alone, which is EMPTY on an orgId-only
    // call: a speaker in the org then qualified on a talk at another org's
    // conference, and with includeProposalsFromOtherConferences=false the
    // nested proposals were not scoped at all.
    const orgTalkFilter = '&& conference->organization._ref == $orgId'
    const talkTenantFilter = conferenceId ? conferenceFilter : orgTalkFilter
    const proposalsConferenceFilter =
      includeProposalsFromOtherConferences && orgId
        ? orgTalkFilter
        : talkTenantFilter

    // groq-global-scoped: the guard above requires conferenceId or orgId, so
    // orgFilter or the nested conferenceFilter always carries the tenant.
    const query = groq`*[
      count(*[_type == "talk" && references(^._id) && status in [${statusFilter}] ${/* groq-global-scoped: talkTenantFilter is the conference or org predicate, never empty (see above) */ talkTenantFilter}]) > 0 &&
      _type == "speaker" ${orgFilter}] {
      ...,
      ${EXCLUDE_PRIVATE_SPEAKER_FIELDS},
      "slug": slug.current,
      "image": ${SPEAKER_IMAGE_URL},
      "proposals": *[_type == "talk" && references(^._id) && status in [${statusFilter}] ${/* groq-global-scoped: proposalsConferenceFilter is the org predicate or talkTenantFilter, never empty (see above) */ proposalsConferenceFilter}] {
        _id,
        title,
        status,
        format,
        language,
        level,
        audiences,
        speakers[]{ _type, _ref },
        conference-> {
          _id,
          title,
          startDate,
          endDate,
          domains,
          organization
        },
        topics[]-> {
          _id,
          title,
          color
        }
      }
    } | order(name asc)`

    const params: Record<string, unknown> = {}
    if (conferenceId) params.conferenceId = conferenceId
    if (orgId) params.orgId = orgId

    const client = options?.uncached ? clientReadUncached : clientReadCached
    speakers = await client.fetch(query, params)
    // #1997: title and dates are D1-owned; merge them for apiRead tenants.
    const merged = await withMergedConferences(
      speakers.flatMap((s) => s.proposals ?? []),
    )
    let i = 0
    speakers = speakers.map((s) =>
      s.proposals ? { ...s, proposals: s.proposals.map(() => merged[i++]) } : s,
    )
  } catch (error) {
    err = error as Error
  }

  return { speakers, err }
}

export async function getSpeakers(
  conferenceId?: string,
  statuses: Status[] = [Status.confirmed],
  includeProposalsFromOtherConferences: boolean = false,
  orgId?: string | null,
): Promise<{
  speakers: (Speaker & { proposals: ProposalExisting[] })[]
  err: Error | null
}> {
  'use cache'
  cacheLife('hours')
  cacheTag('content:speakers')
  if (conferenceId) {
    cacheTag(conferenceTag(conferenceId))
  }

  return querySpeakers(
    conferenceId,
    statuses,
    includeProposalsFromOtherConferences,
    orgId,
  )
}

export async function getSpeakersUncached(
  conferenceId?: string,
  statuses: Status[] = [Status.confirmed],
  includeProposalsFromOtherConferences: boolean = false,
  orgId?: string | null,
): Promise<{
  speakers: (Speaker & { proposals: ProposalExisting[] })[]
  err: Error | null
}> {
  return querySpeakers(
    conferenceId,
    statuses,
    includeProposalsFromOtherConferences,
    orgId,
    { uncached: true },
  )
}

/** One row of {@link getOrgSpeakerDirectory} — the shape `speaker.admin.list` returns. */
export interface OrgDirectorySpeaker {
  _id: string
  name: string
  title: string
  email: string
  image: string | null
  slug: string | null
}

/**
 * The org's speaker REGISTRY — everyone this organization has standing over.
 *
 * WHY NOT `getSpeakers`. That one requires a talk in one of the requested
 * statuses, so a person whose only proposals were REJECTED (or are still
 * drafts) is not in it. The co-speaker picker was built on it and therefore
 * could not find exactly the most common co-speaker: someone who submitted
 * their own talk and had it turned down. Worse, the duplicate probe
 * (`findSpeakerByEmailForOrganizerCreate`) refuses the create with "add that
 * existing profile as a speaker instead" — advice that was impossible to
 * follow, because the picker could not see them. The two must agree, so both
 * now stand on the same predicate.
 *
 * The predicate is `SPEAKER_ORG_FILTER` alone — membership ∨ participation —
 * the same set `requireSpeakerInCurrentOrg` grants standing over and the same
 * one the duplicate probe reports as `inCurrentOrg`. So this can never surface
 * a speaker the organizer could not already see or act on.
 *
 * FAILS CLOSED on an unresolvable org (#616): without `$orgId` the root filter
 * would be a bare `*[_type == "speaker"]` over the shared dataset — every
 * tenant's roster. Refuse rather than degrade to global.
 *
 * Projection is the six fields the picker renders. `knownEmails`, `providers`
 * and `organizations` are deliberately absent: this is an organizer-facing
 * list, not a self read (see `getSpeakerAdminDetail` for the same reasoning).
 *
 * Uncached and on the live API, for the same reason the duplicate corpus is:
 * an organizer who has just created a profile must find it in the picker on the
 * next open, and an hour-stale answer reads as the bug this function fixes.
 */
export async function getOrgSpeakerDirectory(
  orgId: string | null | undefined,
): Promise<{ speakers: OrgDirectorySpeaker[]; err: Error | null }> {
  if (!orgId) {
    return {
      speakers: [],
      err: new Error(
        'getOrgSpeakerDirectory requires an orgId (tenant scoping, #616)',
      ),
    }
  }

  try {
    // groq-global-scoped: the root predicate IS `SPEAKER_ORG_FILTER`
    // (`$orgId in organizations[]._ref` ∨ a talk at one of this org's
    // conferences). `$orgId` can never be absent — the guard above refuses it.
    const query = groq`*[_type == "speaker" && ${SPEAKER_ORG_FILTER}]{
      _id,
      "name": coalesce(name, ""),
      "title": coalesce(title, ""),
      "email": coalesce(email, ""),
      "image": ${SPEAKER_IMAGE_URL},
      "slug": slug.current
    } | order(name asc)`

    const speakers = await clientReadUncached.fetch<OrgDirectorySpeaker[]>(
      query,
      { orgId },
      { cache: 'no-store' },
    )
    return { speakers: speakers ?? [], err: null }
  } catch (error) {
    return { speakers: [], err: error as Error }
  }
}

/**
 * The ORG-SCOPED corpus for duplicate detection (#267).
 *
 * Deliberately WIDER than `getSpeakers`: that one only returns speakers who have
 * a talk in one of the requested statuses, and a duplicate document is very
 * often the one with NO accepted talk (that is exactly why the person's
 * dashboard looks empty). The predicate here is `SPEAKER_ORG_FILTER` alone —
 * membership ∨ participation — which is the same set `requireSpeakerInCurrentOrg`
 * grants standing over, so detection can never surface a speaker the organizer
 * could not already see or act on.
 *
 * FAILS CLOSED on an unresolvable org (#616): with no `$orgId` the root filter
 * would be a bare `*[_type == "speaker"]` over the shared dataset, i.e. a
 * cross-tenant listing of every person's email and login providers. Refuse
 * instead of degrading to global, which is the opposite of what `getSpeakers`
 * does — that one is a page that should still render, this one is a privacy
 * surface with nothing safe to show.
 *
 * Talk counts are org-scoped too, so they answer the only question that matters
 * when picking a survivor: what would THIS organization lose by deleting this
 * document. Read-only and uncached — an organizer who has just merged must see
 * the result immediately.
 */
export async function getDuplicateSpeakerCandidateRecords(
  orgId: string | null | undefined,
): Promise<{ records: DuplicateSpeakerInput[]; err: Error | null }> {
  if (!orgId) {
    return {
      records: [],
      err: new Error(
        'getDuplicateSpeakerCandidateRecords requires an orgId (tenant scoping, #616)',
      ),
    }
  }

  try {
    // groq-global-scoped: the root predicate IS `SPEAKER_ORG_FILTER`
    // (`$orgId in organizations[]._ref` ∨ a talk at one of this org's
    // conferences) — the same tenant predicate the admin speaker lists use. The
    // `$orgId` param can never be absent; the guard above refuses that case.
    const query = groq`*[_type == "speaker" && ${SPEAKER_ORG_FILTER}]{
      _id,
      name,
      email,
      knownEmails,
      providers,
      _createdAt,
      "slug": slug.current,
      "talkCount": count(*[_type == "talk" && references(^._id) && conference->organization._ref == $orgId]),
      "confirmedTalkCount": count(*[_type == "talk" && references(^._id) && status == "confirmed" && conference->organization._ref == $orgId])
    }`

    // STAYS ON THE LIVE API (#918): READ-AFTER-WRITE, as the doc comment above
    // already states — `speaker.admin.merge` deletes the losing document and the
    // organizer is looking at this list when it happens. A merged duplicate that
    // reappears for even a few seconds reads as a failed merge.
    const records = await clientReadUncached.fetch<DuplicateSpeakerInput[]>(
      query,
      { orgId },
      { cache: 'no-store' },
    )
    return { records: records ?? [], err: null }
  } catch (error) {
    return { records: [], err: error as Error }
  }
}

/**
 * One speaker's identity match-set, plus the provenance of any address an
 * organizer granted off a ticket.
 *
 * A point read by id: the caller has already proved standing over that id. The
 * grants are asked for BY NAME — `EXCLUDE_PRIVATE_SPEAKER_FIELDS` strips them
 * out of the spread that feeds the public speaker pages, and this is the one
 * place that opts back in.
 *
 * `null` means no such document. The caller must not treat that as "no
 * addresses held": writing a match-set computed from an empty read would erase
 * the real one.
 */
export async function getSpeakerTicketGrantState(speakerId: string): Promise<{
  email: string
  knownEmails: string[]
  grants: TicketEmailGrant[]
} | null> {
  const doc = await clientReadUncached.fetch<{
    email?: string
    knownEmails?: string[]
    ticketEmailGrants?: TicketEmailGrant[]
  } | null>(
    // groq-global-scoped: a point read by `_id`, and the id was proved to
    // belong to the request org by `requireSpeakerInCurrentOrg` before this
    // was called.
    groq`*[_type == "speaker" && _id == $speakerId][0]{ email, knownEmails, ticketEmailGrants }`,
    { speakerId },
    { cache: 'no-store' },
  )
  if (!doc) return null
  return {
    email: doc.email ?? '',
    knownEmails: uniqueEmails(doc.knownEmails ?? []),
    grants: doc.ticketEmailGrants ?? [],
  }
}

export async function getSpeakersWithAcceptedTalks(
  conferenceId?: string,
  includeProposalsFromOtherConferences: boolean = false,
  orgId?: string | null,
): Promise<{
  speakers: (Speaker & { proposals: ProposalExisting[] })[]
  err: Error | null
}> {
  return getSpeakers(
    conferenceId,
    [Status.accepted, Status.confirmed],
    includeProposalsFromOtherConferences,
    orgId,
  )
}

/**
 * How many organizer seats THIS conference allocates a free ticket to (#886).
 *
 * It was `count(*[_type == "conference"].organizers[]._ref)` — every organizer
 * of every conference in the dataset, the #723/#728 shape one more time. It is
 * not a listing bug: the number feeds free-ticket allocation
 * (`calculateFreeTicketAllocation`, `/admin/tickets`), so with a second tenant
 * in the dataset each one's organizer budget silently absorbs the others'. That
 * is already measurable — against production today the global count is 25 while
 * the conference actually holding the tickets has 9 organizers.
 *
 * `conferenceId` is REQUIRED (though nullable) so no call site can fall back to
 * the dataset-wide count by omitting it — the way the previous zero-argument
 * signature did — and an unresolvable conference FAILS CLOSED at 0 with an
 * error, WITHOUT issuing a query. Zero under-states the budget, which is a
 * visible shortfall an organizer will report; the old behaviour over-stated it
 * with another tenant's headcount, which nobody can see.
 */
export async function getOrganizerCount(
  conferenceId: string | null | undefined,
): Promise<{
  count: number
  err: Error | null
}> {
  if (!conferenceId) {
    return {
      count: 0,
      err: new Error(
        'getOrganizerCount: refusing to count organizers without a resolved conference',
      ),
    }
  }

  let count = 0
  let err = null

  try {
    // groq-global-scoped: the tenant key of a `conference` document IS its own
    // `_id`, and this reads exactly one — the caller's already-resolved
    // conference, never a client-supplied id. There is no `conference._ref` on a
    // conference to hand to CONFERENCE_FILTER.
    const query = groq`count(*[_type == "conference" && _id == $conferenceId].organizers[]._ref)`
    // API-CDN (#918). The organizer roster of a conference changes a handful of
    // times per event, and this number is read on every `/admin/tickets` render.
    // `cache: 'no-store'` is kept because this function is NOT inside a
    // `'use cache'` wrapper — it is a real instruction to Next, and dropping it
    // would change Next-level caching, which is not what this change is about.
    // Only the HOST moves.
    count = await clientReadCached.fetch(
      query,
      { conferenceId },
      { cache: 'no-store' },
    )
  } catch (error) {
    err = error as Error
  }

  return { count, err }
}

/**
 * The organizers of the given org's conferences — an exact scope (organizers are
 * defined by `conference.organizers`, so no membership fallback is needed).
 *
 * FAILS CLOSED (was the #723 shape). A null `orgId` used to return the GLOBAL
 * organizer set — every organizer of every tenant — and was reachable by simply
 * omitting the argument, which fed an admin speaker list directly. It now
 * returns an empty list and an error WITHOUT issuing any query, mirroring
 * `getSpeakers` and the notification-module sibling closed in #728. No caller
 * wants the cross-org superset, so no escape hatch is exported; if one ever
 * does, add an explicitly-named export rather than reinstating this default
 * (that is what `getAllOrganizerSpeakerIdsAcrossOrgs` does in
 * `src/lib/notification/sanity.ts`).
 *
 * `orgId` is REQUIRED (though nullable) so no call site can fall through to the
 * global set by omission — the way the previous default did.
 */
export async function getOrganizers(orgId: string | null | undefined): Promise<{
  speakers: Speaker[]
  err: Error | null
}> {
  if (!orgId) {
    return {
      speakers: [],
      err: new Error(
        'getOrganizers: refusing to list organizers without a resolved organization',
      ),
    }
  }

  let speakers: Speaker[] = []
  let err = null

  try {
    // The tenant boundary is the UNCONDITIONAL `organization._ref == $orgId`
    // predicate on the organizer sub-query below.
    // groq-global: `speaker` is the deliberate cross-tenant identity type (#615) and carries no tenant key.
    const query = groq`*[_type == "speaker" && _id in *[_type == "conference" && organization._ref == $orgId].organizers[]._ref] {
      ...,
      ${EXCLUDE_PRIVATE_SPEAKER_FIELDS},
      "slug": slug.current,
      "image": ${SPEAKER_IMAGE_URL},
      "isOrganizer": true
    } | order(name asc)`

    // API-CDN (#918). Same authenticated client, cheaper quota line. This feeds
    // the badge page and the admin speaker search; the organizer roster is
    // edited in the conference document, never in a flow that then re-reads this
    // list expecting its own write back. `cache: 'no-store'` stays — there is no
    // `'use cache'` wrapper here, so it is not a dead flag.
    speakers = await clientReadCached.fetch(
      query,
      { orgId },
      {
        cache: 'no-store',
      },
    )
  } catch (error) {
    err = error as Error
  }

  return { speakers, err }
}

export async function getOrganizersByConference(conferenceId: string): Promise<{
  speakers: Speaker[]
  err: Error | null
}> {
  let speakers: Speaker[] = []
  let err = null

  try {
    // Fetch organizers directly from the conference document's organizers array
    // groq-global-scoped: the conference document itself, by the id the caller
    // resolved for this request.
    const query = groq`*[_type == "conference" && _id == $conferenceId][0].organizers[]-> {
      ...,
      ${EXCLUDE_PRIVATE_SPEAKER_FIELDS},
      "slug": slug.current,
      "image": ${SPEAKER_IMAGE_URL}
    } | order(name asc)`

    // API-CDN (#918). Read four times over from `sponsor.ts` to populate
    // assignee pickers; the same roster as `getOrganizers`, and the same
    // argument for the cheap quota line.
    speakers = await clientReadCached.fetch(
      query,
      { conferenceId },
      { cache: 'no-store' },
    )
  } catch (error) {
    err = error as Error
  }

  return { speakers: speakers || [], err }
}
