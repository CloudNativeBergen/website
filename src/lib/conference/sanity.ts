import { requestDomain } from './request-domain'
import {
  clientWrite,
  clientReadCached,
  clientReadUncached,
} from '../sanity/client'
import { Conference } from './types'
import { normalizeDomain } from './domains'
import { normalizeConference } from './normalize'
import type { ConferenceResolutionStatus } from './guard'
import { isConferenceOver } from './state'
import { cacheLife, cacheTag } from 'next/cache'
import { conferenceTag, domainTag } from '@/lib/cache/tags'
import { GALLERY_CONSTANTS } from '@/lib/gallery/constants'
// Imported from the module, NOT the package barrel: `conference/sanity.ts` is on
// every page render's path, and the barrel would drag the sweep (and with it the
// notification/push stack) into that graph for a gate that is usually a no-op.
import { isHostRoutable } from '@/lib/domain-verification/routing'
import {
  getFeaturedGalleryImages,
  getGalleryImages,
} from '@/lib/gallery/sanity'
import { getPublicSponsorsForConference } from '@/lib/sponsor-crm/sanity'
import { getPublicSponsors } from '@/lib/sponsor/public'
import { getPublicCfp } from '@/lib/proposal/cfp'
import { selectConferenceSections, type RawConferenceRead } from './sections'
import { CONFERENCE_QUERY_CORE, CONFERENCE_QUERY_FULL } from './query'
import { CONFERENCE_CACHE_LIFE } from './cache-life'
import { mergeConference, mergeConferences, settingsFrozen } from './merge'
import { TICKET_SETUP_FIELDS } from './konf-api'

const SLACK_CHANNEL_FIELDS = [
  'salesNotificationChannel',
  'cfpNotificationChannel',
  'speakerSlackChannel',
] as const
import { EXPANDED_SECTIONS_KEY } from './sections'
import {
  apiHost,
  fetchApiSchedules,
  read as readKonfApi,
} from '@/lib/konf-api/program'
import {
  derivePlatformHosts,
  isPlatformZoneHost,
} from '@/lib/domain-verification/platform'
import { getOrganizationById } from '@/lib/organization/sanity'

/**
 * THE cached conference read.
 *
 * `domain` is a PARAMETER, never read from `headers()` in here, and that is not
 * a style choice: a `'use cache'` body has no request scope, so a host resolved
 * inside it would either fail or — worse — be captured from whichever request
 * happened to populate the entry, and then served to every other tenant that
 * hits the same entry. The Host is read in `getConferenceForCurrentDomain` and
 * threaded down through `getConferenceForDomain` to here, so the tenant is part
 * of the cache key and part of the GROQ parameters. `domainTag` and
 * `conferenceTag` both stay on the entry so an invalidation can reach it by
 * either identity.
 *
 * `'use cache: remote'`, not plain `'use cache'` (#1642): plain is per-instance
 * memory, so every cold or scaled-out Vercel instance re-ran this large query
 * against Sanity. The trade is a cache-handler lookup on each read, in return
 * for one shared entry per tenant.
 */
async function fetchConferenceData(
  domain: string,
  wildcardSubdomain: string,
  query: string,
): Promise<RawConferenceRead | null> {
  'use cache: remote'
  cacheLife(CONFERENCE_CACHE_LIFE)
  cacheTag('content:conferences')
  cacheTag(domainTag(domain))
  // CDN read client, NOT `clientWrite`. This is the hottest read in the app —
  // it backs every public page render, every OG route, the sitemap/manifest,
  // and `resolveConferenceId()` — and it was running a WRITE token against the
  // live `api.sanity.io` quota, which is the metric that is near its limit.
  //
  // `clientReadCached` differs from `clientReadUncached` in exactly one thing:
  // the host (`apicdn.sanity.io`). Same read token, same `Authorization` header,
  // same access rights — nothing here becomes unauthenticated, which matters
  // because the dataset is private (see `lib/sanity/client.ts`).
  //
  // Staleness is acceptable: the tenant is an explicit GROQ parameter
  // (`$domain`/`$wildcardSubdomain`) taken from the Host header and NEVER from
  // the session, so two tenants can never share a CDN cache entry; the result
  // is already pinned by `'use cache'` for {@link CONFERENCE_CACHE_LIFE}, so the
  // CDN's own lag is small next to the staleness this function already has; and
  // publishing purges the CDN while conference mutations revalidate
  // `conferenceTag(_id)`. The admin surface that genuinely needs
  // read-your-writes — the homepage composer preview — does not come through
  // here: it takes the `uncached: true` branch below, which stays on the live
  // API deliberately.
  const result = await clientReadCached.fetch<RawConferenceRead | null>(
    query,
    { domain, wildcardSubdomain },
    // noStale: a refill after a talk was withdrawn must not cache a stale
    // APICDN answer that still shows it.
    { cacheMode: 'noStale' },
  )
  // Tag this cached read with the resolved conference id so a conference-scoped
  // mutation (which revalidates `sanity:conference-<id>`) busts THIS tenant's
  // conference read — and only this tenant's — without the broad
  // `content:conferences` hammer that busts every tenant.
  if (result?._id) {
    cacheTag(conferenceTag(result._id))
  }
  return result
}

/**
 * The core read with `schedules` added for {@link getPublicSchedule}: from the
 * gateway for an apiRead tenant (#1772), so the full Sanity read is skipped.
 * Flag off, an API error, no days (before programDate) or KONF_API_DISABLED
 * read the full Sanity document instead, as before.
 */
async function withPublicSchedules(
  host: string,
  wildcardSubdomain: string,
  core: RawConferenceRead,
): Promise<RawConferenceRead | null> {
  const apiHostName = await apiHost(core as Parameters<typeof apiHost>[0])
  if (apiHostName) {
    try {
      const schedules = await fetchApiSchedules(apiHostName, core._id)
      if (schedules) {
        return {
          ...core,
          [EXPANDED_SECTIONS_KEY]: {
            ...core[EXPANDED_SECTIONS_KEY],
            schedules: schedules as unknown as Conference['schedules'],
          },
        }
      }
    } catch (err) {
      console.warn(
        `[konf-api] schedule falling back to Sanity for ${host}:`,
        (err as Error).message,
      )
    }
  }
  return fetchConferenceData(host, wildcardSubdomain, CONFERENCE_QUERY_FULL)
}

type DomainOptions = NonNullable<Parameters<typeof readConference>[1]>
/** Options of the conference reads; `schedule` picks the Sanity schedule. */
export type ConferenceReadOptions = Omit<DomainOptions, 'publicSchedule'>
type ScheduleOptions = Omit<ConferenceReadOptions, 'schedule'>

/**
 * The conference with its PUBLIC schedule (#1772): from the gateway for an
 * apiRead tenant, else Sanity. An unconfirmed talk has no `_id`, and the
 * schedule days carry no `_rev`, `status` or `version`. Public pages only;
 * anything that counts, edits or hashes the schedule uses
 * {@link getEditableSchedule}.
 */
export function getPublicSchedule(
  domain: string,
  options: ScheduleOptions = {},
) {
  return readConference(domain, {
    ...options,
    schedule: true,
    publicSchedule: true,
  })
}

/** {@link getPublicSchedule} for the request's host. */
export function getPublicScheduleForCurrentDomain(
  options: ScheduleOptions = {},
) {
  return forCurrentDomain({ ...options, schedule: true, publicSchedule: true })
}

/**
 * The conference with its schedule straight from Sanity: every day document
 * with `_id`, `_rev` and `status`, every talk with its `_id`. For admin
 * surfaces and the schedule editor.
 */
export function getEditableSchedule(
  domain: string,
  options: ScheduleOptions = {},
) {
  return readConference(domain, { ...options, schedule: true })
}

/** {@link getEditableSchedule} for the request's host. */
export function getEditableScheduleForCurrentDomain(
  options: ScheduleOptions = {},
) {
  return forCurrentDomain({ ...options, schedule: true })
}

/**
 * The conference for the request's host. `schedule: true` is the Sanity
 * schedule; prefer {@link getEditableScheduleForCurrentDomain} or
 * {@link getPublicScheduleForCurrentDomain}, which say which one.
 */
export function getConferenceForCurrentDomain(
  options: ConferenceReadOptions = {},
) {
  return forCurrentDomain(options)
}

/**
 * The conference for `domain`. `schedule: true` is the Sanity schedule;
 * prefer {@link getEditableSchedule} or {@link getPublicSchedule}.
 */
export function getConferenceForDomain(
  domain: string,
  options: ConferenceReadOptions = {},
) {
  return readConference(domain, options)
}

async function forCurrentDomain({
  organizers = false,
  schedule = false,
  sponsors = false,
  sponsorTiers = false,
  topics = false,
  featuredSpeakers = false,
  featuredTalks = false,
  confirmedTalksOnly = true,
  gallery = false,
  includeSponsorRegistrationLink = false,
  includeSpeakerRegistrationLink = false,
  includeVolunteerRegistrationLink = false,
  includeTicketSetup = false,
  checkSettings = false,
  uncached = false,
  publicSchedule = false,
  publicSponsors = false,
  publicCfp = false,
}: {
  organizers?: boolean
  schedule?: boolean
  sponsors?: boolean
  sponsorTiers?: boolean
  topics?: boolean
  featuredSpeakers?: boolean
  featuredTalks?: boolean
  confirmedTalksOnly?: boolean
  gallery?:
    | boolean
    | {
        featuredLimit?: number
        limit?: number
        featuredOnly?: boolean
      }
  /** See {@link getConferenceForDomain}. Admin surfaces only. */
  includeSponsorRegistrationLink?: boolean
  /** See {@link getConferenceForDomain}. Admin/server surfaces only. */
  includeSpeakerRegistrationLink?: boolean
  /** See {@link getConferenceForDomain}. Admin/server surfaces only. */
  includeVolunteerRegistrationLink?: boolean
  /** See {@link getConferenceForDomain}. Admin/server surfaces only. */
  includeTicketSetup?: boolean
  /** See {@link getConferenceForDomain}. Admin/server surfaces only. */
  checkSettings?: boolean
  /** Fetch directly from the origin API instead of the CDN. Admin surfaces only. */
  uncached?: boolean
  publicSchedule?: boolean
  publicSponsors?: boolean
  publicCfp?: boolean
} = {}): Promise<{
  conference: Conference
  domain: string
  error: Error | null
  status: ConferenceResolutionStatus
  settingsUnavailable?: boolean
}> {
  const domain = await requestDomain()
  try {
    return await readConference(domain, {
      organizers,
      schedule,
      sponsors,
      sponsorTiers,
      topics,
      featuredSpeakers,
      featuredTalks,
      confirmedTalksOnly,
      gallery,
      includeSponsorRegistrationLink,
      includeSpeakerRegistrationLink,
      includeVolunteerRegistrationLink,
      includeTicketSetup,
      checkSettings,
      uncached,
      publicSchedule,
      publicSponsors,
      publicCfp,
    })
  } catch (err) {
    const error = err as Error
    const conference = normalizeConference({} as Conference)
    // We never got far enough to learn anything about this Host. `unavailable`,
    // NOT `not-found` — see ./guard.ts.
    return { conference, domain, error, status: 'unavailable' }
  }
}

/**
 * Load a conference by id, resolved through its own primary domain so it reads
 * exactly as the domain read would. For server-side work on a document whose
 * conference differs from the request host's (e.g. a speaker acting on their
 * own talk at another tenant). Returns null when the conference or its domain
 * cannot be found.
 */
export async function getConferenceById(
  conferenceId: string,
  options: ConferenceReadOptions = {},
): Promise<{ conference: Conference; domain: string } | null> {
  const domain = await clientReadUncached.fetch<string | null>(
    // groq-global-scoped: callers pass the id of a document they have already
    // been proved to own; this reads back that one conference's domain.
    `*[_type == "conference" && _id == $conferenceId][0].domains[0]`,
    { conferenceId },
  )
  if (!domain) return null
  const { conference, error } = await readConference(domain, {
    ...options,
    uncached: true,
  })
  if (error || conference?._id !== conferenceId) return null
  return { conference, domain }
}

async function readConference(
  domain: string,
  {
    organizers = false,
    schedule = false,
    sponsors = false,
    sponsorTiers = false,
    topics = false,
    featuredSpeakers = false,
    featuredTalks = false,
    confirmedTalksOnly = true,
    gallery = false,
    uncached = false,
    includeSponsorRegistrationLink = false,
    includeSpeakerRegistrationLink = false,
    includeVolunteerRegistrationLink = false,
    includeTicketSetup = false,
    checkSettings = false,
    publicSchedule = false,
    publicSponsors = false,
    publicCfp = false,
  }: {
    organizers?: boolean
    schedule?: boolean
    sponsors?: boolean
    sponsorTiers?: boolean
    topics?: boolean
    featuredSpeakers?: boolean
    featuredTalks?: boolean
    confirmedTalksOnly?: boolean
    gallery?:
      | boolean
      | {
          featuredLimit?: number
          limit?: number
          featuredOnly?: boolean
        }
    /**
     * Skip BOTH cache layers for this read: Next's `'use cache'` wrapper
     * ({@link CONFERENCE_CACHE_LIFE}) and the Sanity CDN. Reserved for admin surfaces
     * that must reflect a write the organizer just made — the homepage
     * composer preview and `/admin/workshops` (whose registration card is the
     * baseline its saves are diffed against) are among the callers. Public
     * pages must never pass this: every request would hit the origin dataset.
     */
    uncached?: boolean
    /**
     * Include `sponsorRegistrationLink` in the result. OFF by default, because
     * the tenant query projects `...` and every field it returns reaches the
     * RSC payload of whatever page asked — readable by anyone viewing source.
     *
     * That link carries Checkin's `pass`, a STABLE, reusable token that reveals
     * the hidden sponsor ticket types and lets the holder buy them. It is the
     * one field on this document whose leak is directly worth money, so it is
     * opt-in: the admin surfaces that render it (settings, discount codes, the
     * sponsor CRM — each behind `denyNonOrganizer`) and the organizer-only
     * tRPC procedures that merge it into sponsor email templates
     * (`crm.sendCommunication`, `emailTemplates.listForSponsor`) ask for it.
     *
     * (The document's other private fields — `checkinCustomerId`, `agentConfig`,
     * team Slack channels — ride the same `...` and are NOT redacted here. That
     * wants a general redaction layer; this guard is deliberately scoped to the
     * secret being introduced rather than pretending to solve the class.)
     */
    includeSponsorRegistrationLink?: boolean
    /**
     * Include `speakerRegistrationLink` in the result. OFF by default, for the
     * same reason as the sponsor link above: it is a Checkin invite URL whose
     * `pass` lets ANY holder claim a free speaker ticket, and it is one shared
     * URL rather than a per-person one, so a single leak is unbounded.
     *
     * Asked for by the settings surface that edits it and by the proposal
     * mutation that publishes the confirm event (speaker-ticket issuance mails
     * the link). Nothing that renders a public page may pass it.
     */
    includeSpeakerRegistrationLink?: boolean
    /**
     * Include `volunteerRegistrationLink` and `volunteerSlackInviteUrl` in the result.
     * OFF by default. Private volunteer onboarding links; admin/email surfaces only.
     */
    includeVolunteerRegistrationLink?: boolean
    /**
     * Include the members-only ticket setup (`TICKET_SETUP_FIELDS`: vendor
     * ids and slugs, capacity, sales targets, ticket-type roles, reminder
     * state) and the Slack channel names, with the D1 ones merged (#2080,
     * #2038). OFF by default, because the
     * object reaches the RSC payload of whatever page asked. Admin, router,
     * cron and webhook readers ask for it; a public page that needs the
     * binding server-side asks for it and must not pass it to the client.
     */
    includeTicketSetup?: boolean
    /**
     * Also answer `settingsUnavailable`: true when D1 could not be read and
     * Sanity's copy of the moved settings may be old (#1997). For readers that
     * offer those settings for editing; ask for the fields as well, since only
     * the reads made here are checked. Beside the conference, never on it, and
     * left out unless asked for. Public pages must not ask.
     */
    checkSettings?: boolean
    /** Internal: only {@link getPublicSchedule} sets it. Ignored if uncached. */
    publicSchedule?: boolean
    /**
     * The sponsors from {@link getPublicSponsors} (the API for an apiRead
     * tenant): logos as data URLs, no `_sfcId`, tier price or ticket
     * entitlement. Implies `sponsors`. Public pages only.
     */
    publicSponsors?: boolean
    /**
     * The CFP topics from {@link getPublicCfp} (the API for an apiRead
     * tenant). Implies `topics`. Public pages only.
     */
    publicCfp?: boolean
  } = {},
): Promise<{
  conference: Conference
  domain: string
  error: Error | null
  status: ConferenceResolutionStatus
  settingsUnavailable?: boolean
}> {
  let settingsUnavailable = false
  let conference = {} as Conference
  let error = null
  // Pessimistic default: nothing has been read yet, so nothing is known. Every
  // exit below overwrites this deliberately.
  let status: ConferenceResolutionStatus = 'unavailable'

  // Normalize the incoming Host to the SAME canonical form the stored `domains[]`
  // entries carry (they are trim+lowercased by `normalizeDomain` on write, and
  // the domains strand-guard matches through the same helper). A raw Host header
  // can be mixed-case, so matching it verbatim against lowercase stored domains
  // would miss — lowercasing here makes the routing match and the strand-guard
  // share one rule (and collapses per-case cache entries onto one).
  const host = normalizeDomain(domain)

  const wildcardSubdomain =
    host.split('.').length > 2 ? host.replace(/^[^.]+/, '*') : host

  try {
    // ONE cached read per tier, not one per flag combination. `schedule` is
    // the only flag that still changes which query runs; everything else is a
    // pure selection over the same cached document (see ./sections.ts).
    // The public schedule of an apiRead tenant comes from the gateway, so
    // its read starts from the core document (#1772).
    const fromApi = schedule && publicSchedule && !uncached
    const query =
      schedule && !fromApi ? CONFERENCE_QUERY_FULL : CONFERENCE_QUERY_CORE

    // Fetch conference data with caching (or straight from the origin dataset
    // when the caller opted out — see the `uncached` option).
    const matchedConference: RawConferenceRead | null = uncached
      ? await clientReadUncached.fetch<RawConferenceRead | null>(
          query,
          { domain: host, wildcardSubdomain },
          { cache: 'no-store' },
        )
      : await fetchConferenceData(host, wildcardSubdomain, query)

    // OWNERSHIP GATE (#683). A `domains[]` entry is a CLAIM; serving it requires
    // a DNS proof that still resolves. Evaluated OUTSIDE `fetchConferenceData`
    // on purpose — that read is `'use cache'`d, and a cached verdict
    // would keep serving a domain whose proof was withdrawn, which is exactly the
    // staleness this gate exists to close.
    //
    // Off unless `DOMAIN_VERIFICATION_ENFORCE_ROUTING=true`: the pre-existing
    // production claims must be backfilled before enforcement can turn on, or
    // the live sites would go dark. With the flag unset this is a no-op and
    // routing is byte-for-byte what it was.
    let conferenceData =
      matchedConference &&
      !(await isHostRoutable(host, matchedConference.domains ?? []))
        ? null
        : matchedConference

    if (conferenceData && fromApi) {
      conferenceData = await withPublicSchedules(
        host,
        wildcardSubdomain,
        conferenceData,
      )
    }

    if (conferenceData) {
      // Narrow the one cached superset down to the shape this caller's flags
      // used to fetch directly. Returns a fresh object, so the sponsor and
      // gallery attachments below cannot write into an entry another caller
      // (with different flags) is also reading.
      conference = selectConferenceSections(conferenceData, {
        organizers,
        featuredSpeakers,
        featuredTalks,
        sponsorTiers,
        topics: topics || publicCfp,
        schedule,
        confirmedTalksOnly,
      })
      // The members-only read also carries the phase 2 settings (#2038);
      // whatever the caller did not opt into is stripped below.
      let fellBack = false
      conference = await mergeConference(conference, {
        onFallback: () => {
          fellBack = true
        },
        ticketSetup:
          includeTicketSetup ||
          includeSponsorRegistrationLink ||
          includeSpeakerRegistrationLink ||
          includeVolunteerRegistrationLink,
      })
      status = 'resolved'
      if (checkSettings && fellBack)
        settingsUnavailable = await settingsFrozen(conference, host)

      if (publicCfp && !uncached && conference._id) {
        conference.topics = (
          await getPublicCfp(conference as Parameters<typeof getPublicCfp>[0])
        ).topics
      }

      if (publicSponsors && !uncached && conference._id) {
        conference.sponsors = await getPublicSponsors(
          conference as Parameters<typeof getPublicSponsors>[0],
        )
      } else if ((sponsors || publicSponsors) && conference._id) {
        // `{ useCache: !uncached }` exactly as the gallery reads below do: the
        // public path takes the CDN, and the homepage composer preview — the
        // only `uncached: true` caller that asks for sponsors — keeps its
        // read-your-writes guarantee on the live API.
        conference.sponsors = await getPublicSponsorsForConference(
          conference._id,
          { useCache: !uncached },
        )
      }

      // If gallery is requested and conference exists, fetch gallery data scoped to this conference
      if (gallery) {
        const galleryOptions =
          typeof gallery === 'object'
            ? gallery
            : {
                featuredLimit: GALLERY_CONSTANTS.LIMITS.FEATURED_IMAGES,
                limit: GALLERY_CONSTANTS.LIMITS.DEFAULT_GALLERY_LIMIT,
              }

        const featuredOnly = galleryOptions.featuredOnly ?? false

        // Both branches leave `featuredLimit` undefined to
        // `getFeaturedGalleryImages`'s own default rather than defaulting only
        // one of them — the asymmetry here is what let the homepage
        // (`{ featuredOnly: true }`, no limit) fall through to an effectively
        // unbounded fetch.
        if (featuredOnly) {
          const featuredGalleryImages = await getFeaturedGalleryImages(
            galleryOptions.featuredLimit,
            conference._id,
            { useCache: !uncached },
          )
          conference.featuredGalleryImages = featuredGalleryImages
        } else {
          const [featuredGalleryImages, galleryImages] = await Promise.all([
            getFeaturedGalleryImages(
              galleryOptions.featuredLimit,
              conference._id,
              { useCache: !uncached },
            ),
            getGalleryImages(
              {
                limit:
                  galleryOptions.limit ??
                  GALLERY_CONSTANTS.LIMITS.DEFAULT_GALLERY_LIMIT,
                conferenceId: conference._id,
              },
              { useCache: !uncached },
            ),
          ])

          conference.featuredGalleryImages = featuredGalleryImages
          conference.galleryImages = galleryImages
        }
      }
    } else {
      // Conference not found. The read SUCCEEDED — this is a statement about
      // the world, and the only case in which callers may tell a visitor that
      // no conference is configured for this domain.
      status = 'not-found'
      error = new Error('Conference not found for domain: ' + host)
      conference = {} as Conference

      // UNKNOWN HOST → NO GALLERY (#616). This branch used to fetch gallery
      // images UNSCOPED, so any host that resolved to no conference — a stray
      // DNS entry, a preview URL, a probe — was served every tenant's photos.
      // An unresolvable tenant gets nothing.
      if (gallery) {
        conference.featuredGalleryImages = []
        conference.galleryImages = []
      }
    }
  } catch (err) {
    error = err as Error
    // A SECONDARY read (sponsors, gallery) can throw after the conference
    // itself resolved. That is a partial failure: we do know which conference
    // owns this Host, so the resolution stays `resolved` and the page keeps its
    // own error handling. Only a failure that leaves us WITHOUT a conference —
    // the conference read itself, or the routing gate — is `unavailable`.
    status = conference?._id ? 'resolved' : 'unavailable'
    // Set default empty arrays for gallery if error occurs
    if (gallery && conference) {
      conference.featuredGalleryImages = []
      conference.galleryImages = []
    }
  }

  // THE data boundary. Every conference this module hands out — resolved,
  // unknown-host or errored — leaves here with its non-optional array fields
  // actually being arrays, so no consumer has to guess. A freshly provisioned
  // tenant has no `topics` (see @/lib/onboarding/create.ts), any conference can
  // lose its `formats` the moment an organizer empties the list, and the public
  // CFP page dereferences both. See ./normalize.ts.
  if (!includeTicketSetup && conference) {
    for (const k of TICKET_SETUP_FIELDS) delete conference[k]
    // Internal Slack channel names (#2038): members-only in D1.
    for (const k of SLACK_CHANNEL_FIELDS) delete conference[k]
  }
  if (!includeSponsorRegistrationLink && conference?.sponsorRegistrationLink) {
    delete conference.sponsorRegistrationLink
  }
  if (!includeSpeakerRegistrationLink && conference?.speakerRegistrationLink) {
    delete conference.speakerRegistrationLink
  }
  if (
    !includeVolunteerRegistrationLink &&
    conference?.volunteerRegistrationLink
  ) {
    delete conference.volunteerRegistrationLink
  }
  if (!includeSpeakerRegistrationLink && conference?.speakerSlackInviteUrl) {
    delete conference.speakerSlackInviteUrl
  }
  if (
    !includeVolunteerRegistrationLink &&
    conference?.volunteerSlackInviteUrl
  ) {
    delete conference.volunteerSlackInviteUrl
  }

  return {
    conference: normalizeConference(conference),
    domain,
    error,
    status,
    ...(checkSettings && { settingsUnavailable }),
  }
}

/**
 * A hard cap on how many conferences one weekly-update run posts for. An
 * uncapped cron selection is a latent incident as the tenant count grows: this
 * one fans out a Slack post plus a status summary per conference. Mirrors
 * `MAX_CONVERSATIONS_PER_RUN` (`src/lib/messaging/nudge.ts`) and
 * `MAX_CONFERENCES_PER_RUN` (`src/lib/messaging/retention.ts`).
 */
const MAX_WEEKLY_UPDATE_CONFERENCES = 50

/**
 * Whether the directory says this edition is a draft, or `unknown`.
 *
 * Only tenant-directory knows the lifecycle, and to the site's cron it answers
 * null for a draft, as for a host it does not know. `memberAuthority` tells the
 * two apart: it names the organization of a registered host, hidden or not.
 *
 * Only platform hosts can say `draft`. The platform registers them as verified,
 * while an unverified custom domain is hidden on a live edition too. One host
 * that answers a lifecycle is proof that the edition is not a draft; the custom
 * domains are asked for that proof when the platform hosts leave it open. An
 * edition of a suspended organization is hidden the same way and reads as a
 * draft.
 *
 * While an edition goes live, Sanity can give it the organization's short
 * address before the directory does. That host then answers for the previous
 * edition, so an answer counts only if the directory's row does not name
 * another one. Rows from before #2207 can be missing from that read: such an
 * answer is `unproven`, and gives way to a host that says draft or fails.
 *
 * The domain list need not hold the platform addresses (#2346). When nothing on
 * it answers, the two the platform mints for this edition are asked too, and
 * count only when the directory's row names this edition.
 *
 * `KONF_API_DISABLED=1` reads nothing from the API, as for the rest of the
 * site. Sanity cannot tell a draft from a live edition, so it is `unknown`.
 */
export async function readDraftState(
  conference: Conference,
): Promise<'draft' | 'not-draft' | 'unknown'> {
  if (process.env.KONF_API_DISABLED === '1') return 'unknown'
  const orgId = conference.organization?._ref
  if (!orgId) return 'unknown'
  const hosts = (conference.domains ?? []).map(normalizeDomain)
  const ask = async (list: string[]) =>
    (
      await Promise.all(
        list.map((host) => readHostDraftState(host, orgId, conference._id)),
      )
    ).filter((state) => state !== 'other-edition')

  const states = await ask(hosts.filter((h) => isPlatformZoneHost(h)))
  if (states.includes('not-draft')) return 'not-draft'
  if (states.includes('draft'))
    return states.every((state) => state === 'draft') ? 'draft' : 'unknown'
  const open = states.includes('unknown')
  if (states.length > 0 && !open) return 'not-draft'
  const custom = await ask(
    hosts.filter((h) => !isPlatformZoneHost(h) && !h.includes('*')),
  )
  if (custom.includes('not-draft') || (!open && custom.includes('unproven')))
    return 'not-draft'
  const minted = await mintedHosts(orgId, conference.startDate)
  return (await ask(minted.filter((h) => !hosts.includes(h)))).includes(
    'not-draft',
  )
    ? 'not-draft'
    : 'unknown'
}

/** The platform addresses minted for this edition; none when unreadable. */
async function mintedHosts(
  orgId: string,
  startDate: string | undefined,
): Promise<string[]> {
  try {
    const slug = (await getOrganizationById(orgId))?.slug
    const derived = slug ? derivePlatformHosts(slug, startDate) : null
    return derived?.ok ? [derived.hosts.dated, derived.hosts.bare] : []
  } catch (error) {
    console.warn(
      `[draft-state] organization read failed for ${orgId}:`,
      (error as Error).message,
    )
    return []
  }
}

async function readHostDraftState(
  host: string,
  orgId: string,
  conferenceId: string,
): Promise<'draft' | 'not-draft' | 'unproven' | 'other-edition' | 'unknown'> {
  try {
    const data = await readKonfApi<{
      conferenceLifecycle?: string | null
      memberAuthority?: { orgId: string } | null
    }>(host, '{ conferenceLifecycle memberAuthority { orgId } }')
    if (data.conferenceLifecycle) {
      // Its own read: the gateway refuses it on a hidden host.
      const { siteDomainRecords } = await readKonfApi<{
        siteDomainRecords: { conferenceId: string }[] | null
      }>(
        host,
        'query($h: String) { siteDomainRecords(hostname: $h) { conferenceId } }',
        { h: host },
      )
      const holder = siteDomainRecords?.[0]?.conferenceId
      if (!holder) return 'unproven'
      return holder === conferenceId ? 'not-draft' : 'other-edition'
    }
    return data.conferenceLifecycle === null &&
      data.memberAuthority?.orgId === orgId
      ? 'draft'
      : 'unknown'
  } catch (error) {
    console.warn(
      `[draft-state] lifecycle read failed for ${host}:`,
      (error as Error).message,
    )
    return 'unknown'
  }
}

/**
 * Load EVERY conference that qualifies for the weekly Slack update, independent
 * of the request Host, up to {@link MAX_WEEKLY_UPDATE_CONFERENCES}.
 *
 * The deployment serves multiple conferences via domain-based resolution, so a
 * Host-scoped loader (`getConferenceForCurrentDomain`) would only ever update the
 * one edition that owns the cron request's production domain and silently starve
 * all the others. The weekly-update cron iterates the set this returns instead.
 *
 * QUALIFYING SET: a conference is included when it has a `salesNotificationChannel`
 * configured (the weekly update has nowhere to post without one) AND it has not
 * yet ended (`isConferenceOver` — the same "over" rule the single-conference path
 * used to skip finished editions) AND the directory does not say it is a draft: a
 * new edition copies the previous one's channels, so it would post there. When
 * the draft state is unknown the conference is kept and a warning is logged, so an
 * edition the directory has as live never loses its report. Ordered by `startDate` for stable,
 * readable cron logs. Fetched uncached so the cron always sees current configuration.
 *
 * The projection is the full conference document (`...`): `organizers` stays as
 * references, whose length is all the status summary needs for the organizer
 * ticket count, so no expansion is required.
 */
export async function getConferencesForWeeklyUpdate(): Promise<Conference[]> {
  // The cap is applied by the QUERY, so the read itself is bounded — but a cap
  // over an `order(startDate asc)` list would otherwise be spent entirely on the
  // oldest, long-finished editions and starve the live ones. So narrow to
  // plausibly-active conferences FIRST.
  //
  // `endDate >= $cutoff` with a cutoff one day BEFORE today is deliberately
  // looser than `isConferenceOver` (which is `now >= endDate + 1 day`): anything
  // it removes is over under any timezone reading, so the JS filter below stays
  // the authority and this cannot drop a conference that would have been kept.
  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10)

  // The channel is not filtered here: D1 owns it (#1997), so a channel set
  // after the Sanity copy froze is only visible after the merge below.
  // groq-global: cron sweep over every tenant's active conferences; each
  // weekly update posts to its own conference's channel.
  const query = `*[_type == "conference" && defined(endDate) && endDate >= $cutoff] | order(startDate asc)[0...${MAX_WEEKLY_UPDATE_CONFERENCES}]{
    ...,
    teams[]{
      _key,
      key,
      title,
      slackChannel,
      emailIdentity,
      "members": members[]._ref
    }
  }`

  const conferences = await clientReadUncached.fetch<Conference[]>(
    query,
    { cutoff },
    { cache: 'no-store' },
  )

  // A cron: it posts to the channel, and its status summary reads capacity and
  // targets (#2080).
  const merged = await mergeConferences(conferences ?? [], {
    ticketSetup: true,
  })

  const active = merged.filter(
    (conference) =>
      !isConferenceOver(conference) &&
      // A blank channel has nowhere to post.
      conference.salesNotificationChannel?.trim(),
  )
  const states = await Promise.all(active.map(readDraftState))
  return active.filter((conference, i) => {
    const label = `${conference.title} (${conference._id})`
    if (states[i] === 'draft')
      console.log(`[weekly-update] skipping ${label}: the edition is a draft`)
    if (states[i] === 'unknown')
      console.warn(
        `[weekly-update] cannot tell whether ${label} is a draft; sending its update`,
      )
    return states[i] !== 'draft'
  })
}

/**
 * Pick the ONE conference that owns a Checkin event id, or refuse.
 *
 * Shared by the two Checkin-event lookups below so the pre-authentication
 * tenant resolution and the post-authentication document read can never
 * disagree about who owns a sale. See {@link getConferenceByCheckinEventId} for
 * why ambiguity is an error and why a draft is not a second claimant.
 */
function singleCheckinClaimant<T extends { _id: string }>(
  matches: readonly T[],
  eventId: number,
): { doc: T | null; error: Error | null } {
  const publishedId = (id: string) => id.replace(/^drafts\./, '')
  const distinctIds = new Set(matches.map((c) => publishedId(c._id)))

  if (matches.length === 0) {
    return {
      doc: null,
      error: new Error(`No conference found for checkin event ID: ${eventId}`),
    }
  }

  if (distinctIds.size > 1) {
    return {
      doc: null,
      error: new Error(
        `Checkin event ID ${eventId} is claimed by ${distinctIds.size} conferences ` +
          `(${[...distinctIds].join(', ')}); refusing to guess which one owns this sale`,
      ),
    }
  }

  return {
    doc: matches.find((c) => !c._id.startsWith('drafts.')) ?? matches[0],
    error: null,
  }
}

/**
 * The three fields the ticket-sold webhook needs to decide WHOSE credentials
 * verify a delivery. Deliberately not a `Conference`.
 */
export type CheckinWebhookTenant = {
  _id: string
  organization?: { _ref?: string } | null
  /** Same union as `Conference['ticketingProvider']`; absent ⇒ Checkin. */
  ticketingProvider?: 'checkin' | 'tito' | 'konf' | null
}

/**
 * Resolve the TENANT behind a Checkin event id, before the delivery has been
 * authenticated (#886).
 *
 * WHY IT IS SEPARATE FROM {@link getConferenceByCheckinEventId}. The webhook has
 * to know which tenant a delivery claims to be for BEFORE it can pick the secret
 * to verify it with — a tenant on its own Checkin account has its own webhook
 * secret, and verifying every delivery against the platform's secret 401s all of
 * theirs, silently. So this read is UNAUTHENTICATED by construction, keyed on an
 * attacker-controlled event id.
 *
 * That is why it exists as a three-field projection rather than reusing the
 * full-document lookup: the read an unauthenticated POST can make us do is
 * bounded to `_id`, `organization` and `ticketingProvider`, not a whole
 * conference (schedules, featured content, sponsor joins). The full document is
 * read only AFTER the signature verifies. The route pre-filters on payload shape
 * so a request that cannot possibly be a delivery never reaches this at all; see
 * the route for the amplification bound it does and does not give.
 *
 * `clientWrite` (not a read client) for the same reason the sibling uses it: the
 * write token is what sees drafts, and a draft-only conference must resolve to
 * the same tenant here as it does there, or its webhook would authenticate and
 * then 404. The query is a fixed literal with a bound, integer-validated
 * parameter — nothing from the payload reaches the query text.
 */
export async function getConferenceTenantByCheckinEventId(
  eventId: number,
): Promise<{ tenant: CheckinWebhookTenant | null; error: Error | null }> {
  try {
    // groq-global: the webhook arrives with a provider event id and no host, so
    // this lookup IS the tenant resolution — there is no tenant to scope it to
    // yet, and it must see every tenant's conferences. Ambiguity is refused
    // rather than silently narrowed.
    // Sanity stays the cross-tenant index of the binding (still written to
    // both, #2080); the vendor comes through the merge, from D1 when flagged.
    const query = `*[_type == "conference" && checkinEventId == $eventId]{ _id, organization, domains, ticketingProvider }`

    const rows = await clientWrite.fetch<
      (CheckinWebhookTenant & { domains?: string[] | null })[] | null
    >(query, { eventId })

    const { doc, error } = singleCheckinClaimant(rows ?? [], eventId)
    if (!doc) return { tenant: null, error }
    const { _id, organization, ticketingProvider } = await mergeConference({
      ...doc,
      organization: doc.organization?._ref
        ? { _ref: doc.organization._ref }
        : null,
    })
    return { tenant: { _id, organization, ticketingProvider }, error }
  } catch (err) {
    return { tenant: null, error: err as Error }
  }
}

/**
 * Resolve the conference bound to a Checkin event id — the ticket-sold webhook's
 * only tenant key.
 *
 * AMBIGUITY IS AN ERROR, NOT A TIE-BREAK (#731). This used to take `[0]` of a
 * non-unique match. `checkinEventId` is a client-written field, so two
 * conferences claiming the same id would silently route one tenant's
 * signature-verified ticket sales into the other's conference — attendees get
 * the wrong event's workshop instructions, and the real conference gets none.
 * `conference.updateTicketingIds` now refuses to create that state; this refuses
 * to ACT on it where it already exists, so an ambiguous binding fails loudly
 * (the webhook returns an error and the sale is not misattributed) instead of
 * resolving to whichever document Sanity happened to order first.
 *
 * A DRAFT IS NOT A SECOND CLAIMANT. `drafts.X` and `X` are the same conference —
 * the write token sees both, so a conference with an open draft would otherwise
 * look ambiguous to itself and break its own webhook. Matches are collapsed onto
 * their published id (the same reasoning as `conferenceIdVariants` in the
 * conference router), and the PUBLISHED document is preferred, because that is
 * what the live site is serving.
 */
export async function getConferenceByCheckinEventId(eventId: number): Promise<{
  conference: Conference | null
  error: Error | null
}> {
  try {
    // groq-global: the webhook arrives with a provider event id and no host, so
    // this lookup IS the tenant resolution — it must see every tenant's
    // conferences. Ambiguity is refused below rather than silently narrowed.
    const query = `*[_type == "conference" && checkinEventId == $eventId]`

    const conferences = await clientWrite.fetch<Conference[] | null>(query, {
      eventId,
    })

    const { doc, error } = singleCheckinClaimant(conferences ?? [], eventId)
    if (!doc) return { conference: null, error }
    // The vendor and the settings D1 owns from D1 when flagged (#2080, #1997);
    // the binding and roles stay on Sanity, which their writers serialise on.
    // Server-side only.
    return {
      conference: await mergeConference(doc, { ticketSetup: true }),
      error,
    }
  } catch (err) {
    return {
      conference: null,
      error: err as Error,
    }
  }
}
