import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { Context } from '@/server/trpc'
import { Format } from '@/lib/proposal/types'

// --- next/cache -------------------------------------------------------------
vi.mock('next/cache', () => ({
  revalidateTag: vi.fn(),
  cacheLife: () => {},
  cacheTag: () => {},
}))
vi.mock('@/lib/konf-api/client', async (orig) => ({
  ...(await orig<typeof import('@/lib/konf-api/client')>()),
  konfApiHeaders: async (host: string) => ({ origin: `https://${host}` }),
}))

// --- next/headers: drives the domains current-host guard --------------------
const hostMock = vi.fn<() => string | null>(() => 'cloudnativebergen.no')
const forwardedHostMock = vi.fn<() => string | null>(() => null)
const sessionCookieMock = vi.fn<() => string | undefined>()
vi.mock('next/headers', () => ({
  headers: async () => ({
    get: (key: string) =>
      key === 'host'
        ? hostMock()
        : key === 'x-forwarded-host'
          ? forwardedHostMock()
          : null,
  }),
  cookies: async () => ({
    get: () => {
      const value = sessionCookieMock()
      return value ? { value } : undefined
    },
  }),
}))

// --- Conference resolution (drives resolveConferenceId) ---------------------
const getConferenceMock = vi.fn()
vi.mock('@/lib/conference/sanity', () => ({
  getConferenceForCurrentDomain: (...args: unknown[]) =>
    getConferenceMock(...args),
}))

// --- Sanity write client: capture the patch shape ---------------------------
const commitMock = vi.fn()
// Drives clientReadUncached.fetch — updateTeams reads the current organizer ids
// and updateDomains reads the domains claimed by OTHER conferences.
const uncachedFetchMock = vi.fn()
/**
 * Stand-in datastore for the claimed-domains GROQ: every conference document's
 * `domains[]`, keyed by `_id` (drafts included, under their `drafts.` id). The
 * mock APPLIES the query's `$excludeIds` itself rather than returning a canned
 * list, so a router that forgets to self-exclude really does see its OWN
 * domains come back — which is what makes the self-exclusion tests bite.
 */
let domainsByConference: Record<string, string[]> = {}
/**
 * Which ids the reference-injection guards (#731 F4) will accept, or `null` for
 * "everything the caller sends is ours" — the default, so the existing
 * behavioural tests are unaffected.
 */
let referenceableIds: Set<string> | null = null
/** The topic refs the conference already carries — grandfathered on save. */
let currentTopicRefs: string[] = []
/** The teams the conference carries — `updateOrganizers` prunes them. */
let currentTeams: Array<{ key: string; members: { _ref: string }[] }> = []
/**
 * The ticketing binding every conference document claims, keyed by `_id`
 * (#731 F5). Like `domainsByConference`, the mock APPLIES the query's own
 * `$excludeIds`, so a router that forgets to self-exclude really does collide
 * with itself.
 */
let ticketingByConference: Record<
  string,
  {
    ticketingProvider?: string | null
    checkinEventId?: number | null
    titoAccountSlug?: string | null
    titoEventSlug?: string | null
  }
> = {}
let lastClaimedParams: Record<string, unknown> | undefined
let lastPatchId: string | undefined
let lastSet: Record<string, unknown> | undefined
let lastUnset: string[] | undefined
let lastSetIfMissing: Record<string, unknown> | undefined

vi.mock('@/lib/sanity/client', () => ({
  clientWrite: {
    patch: (id: string) => {
      lastPatchId = id
      const builder = {
        setIfMissing: (obj: Record<string, unknown>) => {
          lastSetIfMissing = obj
          return builder
        },
        set: (obj: Record<string, unknown>) => {
          lastSet = obj
          return builder
        },
        unset: (keys: string[]) => {
          lastUnset = keys
          return builder
        },
        commit: () => commitMock(),
      }
      return builder
    },
  },
  clientReadUncached: {
    fetch: (...args: unknown[]) => uncachedFetchMock(...args),
  },
}))

// --- domain-verification sidecar (#683) ------------------------------------
// `updateDomains` records/revokes the ownership-verification records for the
// entries it claims. Mocked at the module boundary so THESE tests stay about
// the domain mutation itself; the sidecar's own behaviour is covered in
// src/lib/domain-verification/*.test.ts.
const syncDomainVerificationsMock = vi.fn(async () => ({
  active: [] as string[],
  unchecked: false,
}))
/**
 * The PLATFORM-ZONE entitlement guard. Returns the claimed hostnames the
 * platform never allocated to this conference; `[]` — nothing withheld — is the
 * default so the pre-existing domain tests are unaffected.
 */
const findUnallocatedPlatformDomainsMock = vi.fn<
  (...args: unknown[]) => Promise<string[]>
>(async () => [])
vi.mock('@/lib/domain-verification', () => ({
  syncDomainVerifications: (...args: unknown[]) =>
    syncDomainVerificationsMock(...(args as [])),
  findUnallocatedPlatformDomains: (...args: unknown[]) =>
    findUnallocatedPlatformDomainsMock(...args),
  PLATFORM_DOMAIN_NOT_ALLOCATED:
    'That hostname belongs to the platform and has not been allocated to this conference',
}))

// #2101: Sanity owns the roles unless a test says otherwise.
const requestMemberSourceMock = vi.fn(async () => 'sanity')
vi.mock('@/lib/authz/live-organizer', async (orig) => ({
  ...(await orig<object>()),
  requestMemberSource: () => requestMemberSourceMock(),
}))

// Billing (#2129): the plan gate itself is tested in src/lib/billing; here
// only whether the router asks it, and that a refusal stops the write.
const requireOrgPlanMock = vi.fn<(gate: string) => Promise<void>>()
vi.mock('@/lib/billing', async (orig) => ({
  ...(await orig<typeof import('@/lib/billing')>()),
  requireOrgPlan: (gate: string) => requireOrgPlanMock(gate),
}))

// The teams cache clear is a side effect updateTeams performs on success.
const clearTeamsCacheMock = vi.fn()
vi.mock('@/lib/teams', () => ({
  clearConferenceTeamsCache: () => clearTeamsCacheMock(),
}))

import { revalidateTag } from 'next/cache'
import { conferenceRouter, PLATFORM_DOMAINS_UNCHECKED } from './conference'
import { DOMAIN_ALREADY_CLAIMED } from '@/lib/conference/domains'

const revalidateTagMock = revalidateTag as unknown as ReturnType<typeof vi.fn>

const CONFERENCE_ID = 'conf-1'
/** The org the domain-resolved conference belongs to; see `ORG_ID` use below. */
const ORG_ID = 'org-test'
const PLATFORM_ORG_ID = 'org-platform'

/**
 * Org-scoped authz keys on `organizerOrgIds` ALONE (the global `isOrganizer`
 * bridge is gone), so an "organizer" caller must carry the SAME org the
 * request's domain conference resolves to — hence `ORG_ID` on both sides.
 */
function makeCaller(
  opts: { isOrganizer?: boolean; platformOperator?: boolean } | null,
) {
  const speaker = opts
    ? {
        _id: 'sp-1',
        name: 'Org',
        isOrganizer: opts.isOrganizer ?? false,
        organizerOrgIds: [
          ...(opts.isOrganizer ? [ORG_ID] : []),
          ...(opts.platformOperator ? [PLATFORM_ORG_ID] : []),
        ],
      }
    : undefined
  const ctx = {
    session: speaker ? { speaker, user: { name: 'Org' } } : null,
    speaker,
  } as unknown as Context
  return conferenceRouter.createCaller(ctx)
}

beforeEach(() => {
  vi.resetAllMocks()
  // No gateway by default: a gateway without a signing key now refuses moved-field saves.
  vi.stubEnv('VERCEL_ENV', 'preview')
  vi.stubEnv('KONF_API_URL', '')
  lastPatchId = undefined
  lastSet = undefined
  lastUnset = undefined
  lastSetIfMissing = undefined
  hostMock.mockReturnValue('cloudnativebergen.no')
  commitMock.mockResolvedValue({ _id: CONFERENCE_ID })
  // This conference already owns the host every test is served on.
  domainsByConference = { [CONFERENCE_ID]: ['cloudnativebergen.no'] }
  lastClaimedParams = undefined
  referenceableIds = null
  currentTopicRefs = []
  ticketingByConference = {}
  // Default organizer set for the teams subset check: the caller (sp-1) + sp-2.
  // The domains claimed-set query is answered from `domainsByConference`, with
  // the query's own `$excludeIds` applied.
  uncachedFetchMock.mockImplementation(
    async (query: string, params?: Record<string, unknown>) => {
      if (query.includes('[0].domains')) {
        // The OUTGOING list `updateDomains` reads before patching, so released
        // entries can be revoked.
        return domainsByConference[CONFERENCE_ID] ?? []
      }
      if (query.includes('.domains[]')) {
        lastClaimedParams = params
        const excluded = new Set((params?.excludeIds as string[]) ?? [])
        return Object.entries(domainsByConference)
          .filter(([id]) => !excluded.has(id))
          .flatMap(([, domains]) => domains)
      }
      // `updateTopics` reads the conference's CURRENT topic refs so an id that
      // is already referenced is grandfathered (see the router comment).
      if (query.includes('.topics[]._ref')) return currentTopicRefs
      if (query.endsWith('[0].teams')) return currentTeams
      // `updateTicketingIds` reads its OWN stored binding, so a one-field patch
      // is checked against the EFFECTIVE binding, not just the fields sent.
      if (
        query.includes(
          '{ ticketingProvider, checkinEventId, titoAccountSlug, titoEventSlug }',
        )
      ) {
        return ticketingByConference[CONFERENCE_ID] ?? null
      }
      // The ticketing-binding collision probe (#731 F5).
      if (query.includes('titoEventSlug == $titoEventSlug')) {
        const excluded = new Set((params?.excludeIds as string[]) ?? [])
        return Object.entries(ticketingByConference).filter(([id, binding]) => {
          if (excluded.has(id)) return false
          const checkin =
            params?.checkinEventId != null &&
            binding.checkinEventId === params.checkinEventId
          const tito =
            params?.titoEventSlug != null &&
            binding.titoAccountSlug === params.titoAccountSlug &&
            binding.titoEventSlug === params.titoEventSlug
          return checkin || tito
        }).length
      }
      // REFERENCE-INJECTION guards (#731 F4): `updateOrganizers` and
      // `updateTopics` count how many of the supplied ids this org may
      // reference. By default every id is ours; the refusal tests below flip it.
      if (query.startsWith('count(')) {
        return referenceableIds === null
          ? new Set((params?.ids as string[]) ?? []).size
          : ((params?.ids as string[]) ?? []).filter((id) =>
              referenceableIds!.has(id),
            ).length
      }
      return ['sp-1', 'sp-2']
    },
  )
  // The domain conference carries the org the authz waist gates on, so
  // `resolveOrganizationId()` yields ORG_ID for every request in this file.
  getConferenceMock.mockResolvedValue({
    conference: {
      _id: CONFERENCE_ID,
      organization: { _type: 'reference', _ref: ORG_ID },
    },
    domain: 'cloudnativebergen.no',
    error: null,
  })
  requireOrgPlanMock.mockResolvedValue(undefined)
})

describe('conference router — authorization', () => {
  it('rejects a non-organizer speaker (FORBIDDEN)', async () => {
    await expect(
      makeCaller({ isOrganizer: false }).updateBasicInfo({
        title: 'DevOpsDays',
        organizer: 'CNB',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect(commitMock).not.toHaveBeenCalled()
  })

  it('rejects an unauthenticated caller (UNAUTHORIZED)', async () => {
    await expect(
      makeCaller(null).updateBasicInfo({ title: 'X', organizer: 'Y' }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    expect(commitMock).not.toHaveBeenCalled()
  })

  it('allows an organizer', async () => {
    const result = await makeCaller({ isOrganizer: true }).updateBasicInfo({
      title: 'DevOpsDays',
      organizer: 'CNB',
    })
    expect(result.success).toBe(true)
    expect(lastPatchId).toBe(CONFERENCE_ID)
  })
})

describe('conference router — tenant-scoped cache invalidation (#618)', () => {
  it('revalidates only the edited conference by its scoped tag', async () => {
    await makeCaller({ isOrganizer: true }).updateBasicInfo({
      title: 'DevOpsDays',
      organizer: 'CNB',
    })
    expect(revalidateTagMock).toHaveBeenCalledWith(
      `sanity:conference-${CONFERENCE_ID}`,
      'default',
    )
    // The broad tag would bust every other tenant's cached conference read.
    expect(revalidateTagMock).not.toHaveBeenCalledWith(
      'content:conferences',
      expect.anything(),
    )
  })
})

describe('conference router — field-scoped patch shape', () => {
  it('only sets the fieldset keys that were provided (⊆ provided)', async () => {
    await makeCaller({ isOrganizer: true }).updateBasicInfo({
      title: 'DevOpsDays',
      organizer: 'CNB',
      city: 'Bergen',
      country: 'Norway',
    })
    const provided = ['title', 'organizer', 'city', 'country']
    expect(lastSet).toBeDefined()
    for (const key of Object.keys(lastSet!)) {
      expect(provided).toContain(key)
    }
    // Never touches fields outside the fieldset.
    expect(lastSet).not.toHaveProperty('venueName')
    expect(lastSet).not.toHaveProperty('cfpEmail')
  })

  it('never derives the conference id from client input', async () => {
    await makeCaller({ isOrganizer: true }).updateVenue({
      venueName: 'Grieghallen',
    })
    // The id is the one resolveConferenceId returned, not anything client-sent.
    expect(lastPatchId).toBe(CONFERENCE_ID)
    expect(getConferenceMock).toHaveBeenCalled()
  })
})

describe('conference router — visibility (M0 trial state)', () => {
  it('flips visibility to unlisted, patching ONLY that field', async () => {
    const result = await makeCaller({ isOrganizer: true }).updateVisibility({
      visibility: 'unlisted',
    })
    expect(result.success).toBe(true)
    expect(lastPatchId).toBe(CONFERENCE_ID)
    expect(lastSet).toEqual({ visibility: 'unlisted' })
    expect(lastUnset).toBeUndefined()
  })

  it('flips visibility to live', async () => {
    await makeCaller({ isOrganizer: true }).updateVisibility({
      visibility: 'live',
    })
    expect(lastSet).toEqual({ visibility: 'live' })
  })

  it('revalidates only the edited conference by its scoped tag', async () => {
    await makeCaller({ isOrganizer: true }).updateVisibility({
      visibility: 'unlisted',
    })
    expect(revalidateTagMock).toHaveBeenCalledWith(
      `sanity:conference-${CONFERENCE_ID}`,
      'default',
    )
  })

  it('rejects a non-organizer (FORBIDDEN)', async () => {
    await expect(
      makeCaller({ isOrganizer: false }).updateVisibility({
        visibility: 'unlisted',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect(commitMock).not.toHaveBeenCalled()
  })

  it('rejects an unknown visibility value', async () => {
    await expect(
      makeCaller({ isOrganizer: true }).updateVisibility({
        // @ts-expect-error — exercising the enum guard with a bad value
        visibility: 'private',
      }),
    ).rejects.toBeDefined()
    expect(commitMock).not.toHaveBeenCalled()
  })
})

describe('conference router — unset semantics', () => {
  it('routes explicit null to .unset() and omits it from .set()', async () => {
    await makeCaller({ isOrganizer: true }).updateTicketingIds({
      checkinCustomerId: 42,
      checkinEventId: null,
    })
    expect(lastSet).toEqual({ checkinCustomerId: 42 })
    expect(lastUnset).toEqual(['checkinEventId'])
  })

  it('sets and unsets the marketing Milestone dates through updateDates (#1010)', async () => {
    await makeCaller({ isOrganizer: true }).updateDates({
      startDate: '2026-10-15',
      endDate: '2026-10-16',
      cfpStartDate: '2026-01-10',
      cfpEndDate: '2026-05-01',
      cfpNotifyDate: '2026-06-15',
      programDate: '2026-07-01',
      earlyBirdEndDate: '2026-06-01',
      speakersAnnouncedDate: '2026-06-22',
      registrationCloseDate: null,
      sponsorDeadlineDate: null,
    })
    expect(lastSet).toMatchObject({
      earlyBirdEndDate: '2026-06-01',
      speakersAnnouncedDate: '2026-06-22',
    })
    expect(lastSet).not.toHaveProperty('recordingsLiveDate')
    expect(lastUnset).toEqual(['registrationCloseDate', 'sponsorDeadlineDate'])
  })

  it('leaves omitted optional fields untouched (neither set nor unset)', async () => {
    await makeCaller({ isOrganizer: true }).updateCfpGoals({
      cfpSubmissionGoal: 100,
    })
    expect(lastSet).toEqual({ cfpSubmissionGoal: 100 })
    expect(lastUnset).toBeUndefined()
  })

  it('rejects an empty input with BAD_REQUEST (nothing to set or unset)', async () => {
    await expect(
      makeCaller({ isOrganizer: true }).updateCfpGoals({}),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    expect(commitMock).not.toHaveBeenCalled()
  })
})

describe('conference router — validation', () => {
  it('rejects a blank required title', async () => {
    await expect(
      makeCaller({ isOrganizer: true }).updateBasicInfo({
        title: '   ',
        organizer: 'CNB',
      }),
    ).rejects.toBeTruthy()
    expect(commitMock).not.toHaveBeenCalled()
  })

  it('rejects an invalid contact email', async () => {
    await expect(
      makeCaller({ isOrganizer: true }).updateCommunication({
        contactEmail: 'not-an-email',
        cfpEmail: 'cfp@example.com',
        sponsorEmail: 'sponsor@example.com',
      }),
    ).rejects.toBeTruthy()
    expect(commitMock).not.toHaveBeenCalled()
  })

  it('rejects an invalid registration URL', async () => {
    await expect(
      makeCaller({ isOrganizer: true }).updateRegistration({
        registrationEnabled: true,
        registrationLink: 'notaurl',
      }),
    ).rejects.toBeTruthy()
    expect(commitMock).not.toHaveBeenCalled()
  })

  it('accepts a Checkin sponsor invite link', async () => {
    await makeCaller({ isOrganizer: true }).updateRegistration({
      registrationEnabled: true,
      sponsorRegistrationLink:
        'https://event.checkin.no/999999?action=invite&category=111111&pass=FAKE-TEST-TOKEN',
    })
    expect(commitMock).toHaveBeenCalled()
  })

  it('rejects an invalid sponsor registration URL', async () => {
    await expect(
      makeCaller({ isOrganizer: true }).updateRegistration({
        registrationEnabled: true,
        sponsorRegistrationLink: 'notaurl',
      }),
    ).rejects.toBeTruthy()
    expect(commitMock).not.toHaveBeenCalled()
  })

  it('saves a sponsor invite link on its own, without the registration toggle', async () => {
    await makeCaller({ isOrganizer: true }).updateSponsorRegistrationLink({
      sponsorRegistrationLink:
        'https://event.checkin.no/999999?action=invite&category=111111&pass=FAKE-TEST-TOKEN',
    })
    expect(commitMock).toHaveBeenCalled()
  })

  it('rejects an invalid sponsor invite link on the narrow mutation', async () => {
    await expect(
      makeCaller({ isOrganizer: true }).updateSponsorRegistrationLink({
        sponsorRegistrationLink: 'notaurl',
      }),
    ).rejects.toBeTruthy()
    expect(commitMock).not.toHaveBeenCalled()
  })

  it('rejects a non-organizer saving the sponsor invite link (FORBIDDEN)', async () => {
    await expect(
      makeCaller({ isOrganizer: false }).updateSponsorRegistrationLink({
        sponsorRegistrationLink:
          'https://event.checkin.no/999999?action=invite',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect(commitMock).not.toHaveBeenCalled()
  })

  it('rejects end date before start date', async () => {
    await expect(
      makeCaller({ isOrganizer: true }).updateDates({
        startDate: '2026-10-10',
        endDate: '2026-10-09',
        cfpStartDate: '2026-01-01',
        cfpEndDate: '2026-05-01',
        cfpNotifyDate: '2026-06-01',
        programDate: '2026-07-01',
      }),
    ).rejects.toBeTruthy()
    expect(commitMock).not.toHaveBeenCalled()
  })

  it('rejects cfp end date before cfp start date', async () => {
    await expect(
      makeCaller({ isOrganizer: true }).updateDates({
        startDate: '2026-10-10',
        endDate: '2026-10-11',
        cfpStartDate: '2026-05-01',
        cfpEndDate: '2026-01-01',
        cfpNotifyDate: '2026-06-01',
        programDate: '2026-07-01',
      }),
    ).rejects.toBeTruthy()
  })

  it('accepts a valid, correctly-ordered dates payload', async () => {
    const result = await makeCaller({ isOrganizer: true }).updateDates({
      startDate: '2026-10-10',
      endDate: '2026-10-11',
      cfpStartDate: '2026-01-01',
      cfpEndDate: '2026-05-01',
      cfpNotifyDate: '2026-06-01',
      programDate: '2026-07-01',
    })
    expect(result.success).toBe(true)
    expect(lastSet).toMatchObject({ startDate: '2026-10-10' })
  })

  it('rejects a negative goal', async () => {
    await expect(
      makeCaller({ isOrganizer: true }).updateCfpGoals({
        cfpSubmissionGoal: -5,
      }),
    ).rejects.toBeTruthy()
    expect(commitMock).not.toHaveBeenCalled()
  })

  it('accepts a renewal lead time of 1-12 whole months and rejects others', async () => {
    await makeCaller({ isOrganizer: true }).updateCfpGoals({
      sponsorRenewalLeadMonths: 3,
    })
    expect(lastSet).toEqual({ sponsorRenewalLeadMonths: 3 })
    for (const bad of [0, 13, 2.5]) {
      await expect(
        makeCaller({ isOrganizer: true }).updateCfpGoals({
          sponsorRenewalLeadMonths: bad,
        }),
      ).rejects.toBeTruthy()
    }
    expect(commitMock).toHaveBeenCalledTimes(1)
  })

  it('rejects a non-integer checkin id', async () => {
    await expect(
      makeCaller({ isOrganizer: true }).updateTicketingIds({
        checkinCustomerId: 3.5,
      }),
    ).rejects.toBeTruthy()
  })

  it('rejects a non-positive checkin id', async () => {
    await expect(
      makeCaller({ isOrganizer: true }).updateTicketingIds({
        checkinEventId: 0,
      }),
    ).rejects.toBeTruthy()
  })
})

// === SE-1b: array & object fieldsets =======================================

describe('conference router — social links', () => {
  it('replaces the whole array (empty allowed)', async () => {
    const result = await makeCaller({ isOrganizer: true }).updateSocialLinks({
      socialLinks: [],
    })
    expect(result.success).toBe(true)
    expect(lastSet).toEqual({ socialLinks: [] })
  })

  it('rejects an invalid URL row', async () => {
    await expect(
      makeCaller({ isOrganizer: true }).updateSocialLinks({
        socialLinks: ['https://ok.example', 'not-a-url'],
      }),
    ).rejects.toBeTruthy()
    expect(commitMock).not.toHaveBeenCalled()
  })

  it('sets only the socialLinks key (field-scoped)', async () => {
    await makeCaller({ isOrganizer: true }).updateSocialLinks({
      socialLinks: ['https://bsky.app/profile/x'],
    })
    expect(Object.keys(lastSet!)).toEqual(['socialLinks'])
  })
})

describe('conference router — vanity metrics', () => {
  it('adds a _key to every row', async () => {
    await makeCaller({ isOrganizer: true }).updateVanityMetrics({
      vanityMetrics: [{ label: 'Attendees', value: '400' }],
    })
    const rows = lastSet!.vanityMetrics as Array<Record<string, unknown>>
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ label: 'Attendees', value: '400' })
    expect(typeof rows[0]._key).toBe('string')
  })

  it('preserves an existing _key', async () => {
    await makeCaller({ isOrganizer: true }).updateVanityMetrics({
      vanityMetrics: [{ label: 'Talks', value: '30', _key: 'existing-1' }],
    })
    const rows = lastSet!.vanityMetrics as Array<Record<string, unknown>>
    expect(rows[0]._key).toBe('existing-1')
  })

  it('rejects a row with a blank required column', async () => {
    await expect(
      makeCaller({ isOrganizer: true }).updateVanityMetrics({
        vanityMetrics: [{ label: 'x', value: '   ' }],
      }),
    ).rejects.toBeTruthy()
    expect(commitMock).not.toHaveBeenCalled()
  })
})

describe('conference router — sponsor benefits', () => {
  it('accepts a valid icon and keys the row', async () => {
    await makeCaller({ isOrganizer: true }).updateSponsorBenefits({
      sponsorBenefits: [
        {
          title: 'Reach',
          description: 'Great reach',
          icon: 'RocketLaunchIcon',
        },
      ],
    })
    const rows = lastSet!.sponsorBenefits as Array<Record<string, unknown>>
    expect(rows[0]).toMatchObject({
      title: 'Reach',
      description: 'Great reach',
      icon: 'RocketLaunchIcon',
    })
    expect(typeof rows[0]._key).toBe('string')
  })

  it('rejects an unknown icon value', async () => {
    await expect(
      makeCaller({ isOrganizer: true }).updateSponsorBenefits({
        sponsorBenefits: [
          { title: 'x', description: 'y', icon: 'NotARealIcon' },
        ],
      }),
    ).rejects.toBeTruthy()
    expect(commitMock).not.toHaveBeenCalled()
  })

  it('allows an omitted icon', async () => {
    const result = await makeCaller({
      isOrganizer: true,
    }).updateSponsorBenefits({
      sponsorBenefits: [{ title: 'x', description: 'y' }],
    })
    expect(result.success).toBe(true)
    const rows = lastSet!.sponsorBenefits as Array<Record<string, unknown>>
    expect(rows[0]).not.toHaveProperty('icon')
  })
})

describe('conference router — sponsorship customization (object)', () => {
  it('patches field-scoped dot paths under a setIfMissing parent', async () => {
    await makeCaller({ isOrganizer: true }).updateSponsorshipCustomization({
      heroHeadline: 'New headline',
      philosophyTitle: null,
    })
    expect(lastSetIfMissing).toEqual({ sponsorshipCustomization: {} })
    expect(lastSet).toEqual({
      'sponsorshipCustomization.heroHeadline': 'New headline',
    })
    expect(lastUnset).toEqual(['sponsorshipCustomization.philosophyTitle'])
  })

  it('rejects an invalid prospectus URL', async () => {
    await expect(
      makeCaller({ isOrganizer: true }).updateSponsorshipCustomization({
        prospectusUrl: 'notaurl',
      }),
    ).rejects.toBeTruthy()
    expect(commitMock).not.toHaveBeenCalled()
  })
})

describe('conference router — domains (safeguarded)', () => {
  const CURRENT = 'cloudnativebergen.no'
  const other = 'cloudnativeday.no'

  it('happy path: keeps the current domain', async () => {
    const result = await makeCaller({ isOrganizer: true }).updateDomains({
      domains: [CURRENT, other],
    })
    expect(result.success).toBe(true)
    expect(lastSet).toEqual({ domains: [CURRENT, other] })
  })

  it('records the claim and revokes released entries (#683)', async () => {
    // The verification sidecar must see BOTH the new list and what was there
    // before — a domain that leaves `domains[]` has to lose its standing, or it
    // stays on the OAuth redirect allowlist as a destination nobody routes.
    domainsByConference = { [CONFERENCE_ID]: [CURRENT, 'old.example.no'] }
    await makeCaller({ isOrganizer: true }).updateDomains({
      domains: [CURRENT, other],
    })
    expect(syncDomainVerificationsMock).toHaveBeenCalledWith(
      CONFERENCE_ID,
      [CURRENT, other],
      [CURRENT, 'old.example.no'],
    )
  })

  it.each([
    [
      { active: ['old.example.no'], unchecked: false },
      'Your list is saved, but these removed addresses may still be active: old.example.no. Save again in a few minutes to finish removing them.',
    ],
    [
      { active: ['old.example.no'], unchecked: true },
      'Your list is saved, but we could not check that these removed addresses are switched off: old.example.no. Save again in a few minutes. A platform address must be added back, saved and then removed again.',
    ],
    [
      { active: [], unchecked: true },
      'Your list is saved, but we could not check that earlier removed addresses are switched off. Save again in a few minutes.',
    ],
  ])(
    'tells the organizer when a release is not done: %j',
    async (left, message) => {
      syncDomainVerificationsMock.mockResolvedValueOnce(left)
      await expect(
        makeCaller({ isOrganizer: true }).updateDomains({ domains: [CURRENT] }),
      ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE', message })
      expect(lastSet).toEqual({ domains: [CURRENT] })
    },
  )

  it('rejects an empty list (BAD_REQUEST)', async () => {
    await expect(
      makeCaller({ isOrganizer: true }).updateDomains({ domains: [] }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    expect(commitMock).not.toHaveBeenCalled()
  })

  it('REFUSES a platform-zone host the platform never allocated (#683)', async () => {
    // The cross-tenant hijack: an organizer types another tenant's — or an
    // unissued — `<label>.<platform suffix>` into their own settings. `domains[]`
    // is a globally unique routing claim, so letting it through would not merely
    // fail to verify: it would lock the rightful tenant out of that hostname
    // permanently. Refused at the CLAIM, before anything is written.
    findUnallocatedPlatformDomainsMock.mockResolvedValue([
      'some-other-tenant.konf.run',
    ])
    await expect(
      makeCaller({ isOrganizer: true }).updateDomains({
        domains: [CURRENT, 'some-other-tenant.konf.run'],
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    // NOTHING was written and no verification record was minted.
    expect(commitMock).not.toHaveBeenCalled()
    expect(syncDomainVerificationsMock).not.toHaveBeenCalled()
  })

  it('checks the platform zone against the stored list, not the new one', async () => {
    domainsByConference = { [CONFERENCE_ID]: [CURRENT, 'old.example.no'] }
    await makeCaller({ isOrganizer: true }).updateDomains({
      domains: [CURRENT, other],
    })
    expect(findUnallocatedPlatformDomainsMock).toHaveBeenCalledWith(
      CONFERENCE_ID,
      [CURRENT, other],
      [CURRENT, 'old.example.no'],
    )
  })

  it('writes nothing when the allocation cannot be read', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    findUnallocatedPlatformDomainsMock.mockRejectedValueOnce(
      new Error('siteDomainRecords: HTTP 503'),
    )
    await expect(
      makeCaller({ isOrganizer: true }).updateDomains({
        domains: [CURRENT, 'kubeday.konf.run'],
      }),
    ).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: PLATFORM_DOMAINS_UNCHECKED,
    })
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining(CONFERENCE_ID),
      expect.objectContaining({ message: 'siteDomainRecords: HTTP 503' }),
    )
    errorSpy.mockRestore()
    expect(commitMock).not.toHaveBeenCalled()
    expect(syncDomainVerificationsMock).not.toHaveBeenCalled()
  })

  it('accepts a platform-zone host that IS allocated to this conference', async () => {
    findUnallocatedPlatformDomainsMock.mockResolvedValue([])
    const result = await makeCaller({ isOrganizer: true }).updateDomains({
      domains: [CURRENT, 'kubeday.konf.run'],
    })
    expect(result.success).toBe(true)
    expect(lastSet).toEqual({ domains: [CURRENT, 'kubeday.konf.run'] })
  })

  it('rejects a duplicate entry', async () => {
    await expect(
      makeCaller({ isOrganizer: true }).updateDomains({
        domains: [CURRENT, CURRENT],
      }),
    ).rejects.toBeTruthy()
    expect(commitMock).not.toHaveBeenCalled()
  })

  it('rejects a scheme-carrying entry', async () => {
    await expect(
      makeCaller({ isOrganizer: true }).updateDomains({
        domains: [`https://${CURRENT}`],
      }),
    ).rejects.toBeTruthy()
    expect(commitMock).not.toHaveBeenCalled()
  })

  it('rejects a path-carrying entry', async () => {
    await expect(
      makeCaller({ isOrganizer: true }).updateDomains({
        domains: [`${CURRENT}/admin`],
      }),
    ).rejects.toBeTruthy()
    expect(commitMock).not.toHaveBeenCalled()
  })

  it('refuses to remove the current domain (BAD_REQUEST with the exact message)', async () => {
    await expect(
      makeCaller({ isOrganizer: true }).updateDomains({ domains: [other] }),
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'You cannot remove the domain you are currently using',
    })
    expect(commitMock).not.toHaveBeenCalled()
  })

  it('allows removal when a wildcard entry still serves the current host', async () => {
    hostMock.mockReturnValue('cfp.example.com')
    const result = await makeCaller({ isOrganizer: true }).updateDomains({
      domains: ['*.example.com'],
    })
    expect(result.success).toBe(true)
  })

  it('normalizes entries to lowercase before storing', async () => {
    hostMock.mockReturnValue(CURRENT)
    await makeCaller({ isOrganizer: true }).updateDomains({
      domains: [`${CURRENT.toUpperCase()}`, 'Other.Example.COM'],
    })
    expect(lastSet).toEqual({ domains: [CURRENT, 'other.example.com'] })
  })
})

describe('conference router — domains global uniqueness (#680)', () => {
  const CURRENT = 'cloudnativebergen.no'
  const OTHER_CONFERENCE = 'other-conf'

  it('rejects an exact host another conference already routes via a WILDCARD', async () => {
    domainsByConference[OTHER_CONFERENCE] = ['*.cnb.no']
    await expect(
      makeCaller({ isOrganizer: true }).updateDomains({
        domains: [CURRENT, '2026.cnb.no'],
      }),
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: `${DOMAIN_ALREADY_CLAIMED}: 2026.cnb.no`,
    })
    // Fail CLOSED: no patch is opened when the claim is refused.
    expect(commitMock).not.toHaveBeenCalled()
    expect(lastSet).toBeUndefined()
  })

  it('rejects a WILDCARD that would capture the exact host of another conference', async () => {
    domainsByConference[OTHER_CONFERENCE] = ['2025.cnb.no']
    await expect(
      makeCaller({ isOrganizer: true }).updateDomains({
        domains: [CURRENT, '*.cnb.no'],
      }),
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: `${DOMAIN_ALREADY_CLAIMED}: *.cnb.no`,
    })
    expect(commitMock).not.toHaveBeenCalled()
    expect(lastSet).toBeUndefined()
  })

  it('rejects an exact host another conference claims exactly', async () => {
    domainsByConference[OTHER_CONFERENCE] = ['2025.cnb.no']
    await expect(
      makeCaller({ isOrganizer: true }).updateDomains({
        domains: [CURRENT, '2025.cnb.no'],
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    expect(commitMock).not.toHaveBeenCalled()
  })

  // --- SELF-EXCLUSION: the false-positive guard ----------------------------

  it('SELF-EXCLUSION: re-saving its OWN unchanged domains succeeds', async () => {
    // A wildcard + the hosts it covers, all owned by THIS conference — every
    // pair overlaps, so a claimed set that failed to drop the document under
    // edit would reject this no-op save and brick all domain editing.
    const own = [CURRENT, '*.cnb.no', '2025.cnb.no']
    domainsByConference[CONFERENCE_ID] = own
    const result = await makeCaller({ isOrganizer: true }).updateDomains({
      domains: own,
    })
    expect(result.success).toBe(true)
    expect(lastSet).toEqual({ domains: own })
  })

  it('SELF-EXCLUSION: excludes BOTH the published and the draft id', async () => {
    const own = [CURRENT, '*.cnb.no']
    domainsByConference[CONFERENCE_ID] = own
    // An unpublished draft carries its own copy of the same list.
    domainsByConference[`drafts.${CONFERENCE_ID}`] = own
    const result = await makeCaller({ isOrganizer: true }).updateDomains({
      domains: own,
    })
    expect(result.success).toBe(true)
    expect(lastClaimedParams?.excludeIds).toEqual([
      CONFERENCE_ID,
      `drafts.${CONFERENCE_ID}`,
    ])
  })

  it('SELF-EXCLUSION: reordering its own domains succeeds', async () => {
    const own = [CURRENT, '*.cnb.no', '2025.cnb.no']
    domainsByConference[CONFERENCE_ID] = own
    const reordered = ['2025.cnb.no', CURRENT, '*.cnb.no']
    const result = await makeCaller({ isOrganizer: true }).updateDomains({
      domains: reordered,
    })
    expect(result.success).toBe(true)
    expect(lastSet).toEqual({ domains: reordered })
  })

  it('SELF-EXCLUSION: removing one of its own domains succeeds', async () => {
    domainsByConference[CONFERENCE_ID] = [CURRENT, '*.cnb.no', '2025.cnb.no']
    const result = await makeCaller({ isOrganizer: true }).updateDomains({
      domains: [CURRENT, '*.cnb.no'],
    })
    expect(result.success).toBe(true)
    expect(lastSet).toEqual({ domains: [CURRENT, '*.cnb.no'] })
  })

  it('accepts a legitimate, non-overlapping addition', async () => {
    domainsByConference[OTHER_CONFERENCE] = ['*.cnb.no', '2025.cndn.no']
    const result = await makeCaller({ isOrganizer: true }).updateDomains({
      domains: [CURRENT, '2027.example.com'],
    })
    expect(result.success).toBe(true)
    expect(lastSet).toEqual({ domains: [CURRENT, '2027.example.com'] })
  })

  it('validateUpdatedDomains mirrors the rule and self-excludes', async () => {
    domainsByConference[CONFERENCE_ID] = [CURRENT, '2025.cnb.no']
    domainsByConference[OTHER_CONFERENCE] = ['*.cndn.no']
    const res = await makeCaller({ isOrganizer: true }).validateUpdatedDomains({
      domains: ['2025.cnb.no', '2026.cndn.no', 'fresh.example.com'],
    })
    // Own entry is NOT reported; the other tenant's wildcard match is.
    expect(res.taken).toEqual(['2026.cndn.no'])
  })
})

/**
 * #731 F5. `checkinEventId` is the tenancy anchor `tickets.*` derives its
 * provider event from, and the provider credential is one process-wide pair
 * shared by every tenant. Until this guard, `updateTicketingIds` was a plain
 * patch of an arbitrary positive integer, so the ticket guards added by this PR
 * could be walked around in two calls: claim tenant B's event id, mint a
 * 100%-off code on their paid sale / delete their codes / read their customers'
 * payment details, restore your own id. It also hijacked the ticket-sold
 * webhook, which resolves a conference FROM that id.
 */
describe('conference router — ticketing binding uniqueness (#731 F5)', () => {
  const OTHER_CONFERENCE = 'other-conf'
  // The binding is platform-set only (#745); the operator path is the one the
  // uniqueness check still guards. Tenant-admin refusal is covered in
  // `conference.ticketingBinding.test.ts`.
  const operator = () =>
    makeCaller({ isOrganizer: true, platformOperator: true })
  beforeEach(() => {
    vi.stubEnv('PLATFORM_ORG_ID', PLATFORM_ORG_ID)
  })
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('refuses a Checkin event id another conference already claims', async () => {
    ticketingByConference[OTHER_CONFERENCE] = { checkinEventId: 4242 }
    await expect(
      operator().updateTicketingIds({
        checkinEventId: 4242,
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    expect(commitMock).not.toHaveBeenCalled()
    expect(lastSet).toBeUndefined()
  })

  it('refuses a Tito account/event pair another conference already claims', async () => {
    ticketingByConference[OTHER_CONFERENCE] = {
      titoAccountSlug: 'other',
      titoEventSlug: '2026',
    }
    await expect(
      operator().updateTicketingIds({
        ticketingProvider: 'tito',
        titoAccountSlug: 'other',
        titoEventSlug: '2026',
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    expect(commitMock).not.toHaveBeenCalled()
  })

  it('EFFECTIVE binding: a one-field patch cannot complete a foreign pair', async () => {
    // The account slug is already stored; sending only the event slug would
    // slip past a check that looked at the payload alone.
    ticketingByConference[CONFERENCE_ID] = { titoAccountSlug: 'other' }
    ticketingByConference[OTHER_CONFERENCE] = {
      titoAccountSlug: 'other',
      titoEventSlug: '2026',
    }
    await expect(
      operator().updateTicketingIds({
        titoEventSlug: '2026',
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    expect(commitMock).not.toHaveBeenCalled()
  })

  it('EFFECTIVE binding: an unrelated field cannot be saved past a live collision', async () => {
    // A pre-existing collision (created before this guard, or in Studio) is the
    // exact state that lets one tenant act on the other's sale. Editing any
    // other ticketing field while it stands is refused, because the EFFECTIVE
    // binding is read from storage rather than from the payload. Clearing
    // `checkinEventId` remains the escape hatch — see the case below.
    ticketingByConference[CONFERENCE_ID] = { checkinEventId: 4242 }
    ticketingByConference[OTHER_CONFERENCE] = { checkinEventId: 4242 }
    await expect(
      operator().updateTicketingIds({
        checkinCustomerId: 7,
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    expect(commitMock).not.toHaveBeenCalled()
  })

  it('SELF-EXCLUSION: re-saving its OWN unchanged binding succeeds', async () => {
    ticketingByConference[CONFERENCE_ID] = { checkinEventId: 4242 }
    const result = await operator().updateTicketingIds({
      checkinEventId: 4242,
    })
    expect(result.success).toBe(true)
    expect(lastSet).toMatchObject({ checkinEventId: 4242 })
  })

  it('an unclaimed id is accepted', async () => {
    ticketingByConference[OTHER_CONFERENCE] = { checkinEventId: 4242 }
    const result = await operator().updateTicketingIds({
      checkinEventId: 99,
      checkinCustomerId: 7,
    })
    expect(result.success).toBe(true)
    expect(lastSet).toMatchObject({ checkinEventId: 99, checkinCustomerId: 7 })
  })

  it('clearing the binding is never a collision', async () => {
    ticketingByConference[CONFERENCE_ID] = { checkinEventId: 4242 }
    ticketingByConference[OTHER_CONFERENCE] = { checkinEventId: 4242 }
    const result = await operator().updateTicketingIds({
      checkinEventId: null,
    })
    expect(result.success).toBe(true)
  })

  it('FAILS CLOSED when the collision probe is unreadable', async () => {
    uncachedFetchMock.mockImplementation(async (query: string) => {
      if (query.includes('titoEventSlug == $titoEventSlug')) {
        throw new Error('sanity down')
      }
      return null
    })
    await expect(
      operator().updateTicketingIds({
        checkinEventId: 4242,
      }),
    ).rejects.toBeTruthy()
    expect(commitMock).not.toHaveBeenCalled()
  })
})

// === SE-2: organizers, topics, teams & announcement ========================

describe('conference router — organizers (self-lockout guard)', () => {
  it.each([
    ['identity', 'PRECONDITION_FAILED'],
    ['unknown', 'SERVICE_UNAVAILABLE'],
  ] as const)(
    'refuses to write organizers[] when the member source is %s (#2101)',
    async (source, code) => {
      requestMemberSourceMock.mockResolvedValueOnce(source)
      await expect(
        makeCaller({ isOrganizer: true }).updateOrganizers({
          organizers: ['sp-1', 'sp-3'],
        }),
      ).rejects.toMatchObject({ code })
      expect(commitMock).not.toHaveBeenCalled()
    },
  )

  it('rejects removing yourself (BAD_REQUEST with the exact message)', async () => {
    // Caller is sp-1; a payload that omits sp-1 would revoke their own access.
    await expect(
      makeCaller({ isOrganizer: true }).updateOrganizers({
        organizers: ['sp-2', 'sp-3'],
      }),
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'You cannot remove yourself from the organizer team',
    })
    expect(commitMock).not.toHaveBeenCalled()
  })

  it('allows removing OTHER organizers while keeping yourself', async () => {
    const result = await makeCaller({ isOrganizer: true }).updateOrganizers({
      organizers: ['sp-1', 'sp-3'],
    })
    expect(result.success).toBe(true)
    const rows = lastSet!.organizers as Array<Record<string, unknown>>
    expect(rows.map((r) => r._ref)).toEqual(['sp-1', 'sp-3'])
    expect(rows.every((r) => r._type === 'reference')).toBe(true)
    expect(rows.every((r) => typeof r._key === 'string')).toBe(true)
  })

  it('drops a removed organizer from team members', async () => {
    currentTeams = [
      { key: 'cfp', members: [{ _ref: 'sp-1' }, { _ref: 'sp-2' }] },
    ]
    await makeCaller({ isOrganizer: true }).updateOrganizers({
      organizers: ['sp-1'],
    })
    expect(lastSet!.teams).toEqual([
      { key: 'cfp', members: [{ _ref: 'sp-1' }] },
    ])
    expect(clearTeamsCacheMock).toHaveBeenCalled()
    currentTeams = []
  })

  it('leaves teams alone when no member was removed', async () => {
    await makeCaller({ isOrganizer: true }).updateOrganizers({
      organizers: ['sp-1', 'sp-3'],
    })
    expect(lastSet).not.toHaveProperty('teams')
    expect(clearTeamsCacheMock).not.toHaveBeenCalled()
  })

  it('rejects an empty organizer list (non-empty ALWAYS)', async () => {
    await expect(
      makeCaller({ isOrganizer: true }).updateOrganizers({ organizers: [] }),
    ).rejects.toBeTruthy()
    expect(commitMock).not.toHaveBeenCalled()
  })

  it('rejects duplicate organizer ids', async () => {
    await expect(
      makeCaller({ isOrganizer: true }).updateOrganizers({
        organizers: ['sp-1', 'sp-1'],
      }),
    ).rejects.toBeTruthy()
    expect(commitMock).not.toHaveBeenCalled()
  })

  /**
   * #731 F4. `organizers[]` is what `organizerOrgIds` is derived from, so an
   * unvalidated id here does not merely RENDER a stranger as an organizer — it
   * grants that foreign person admin standing in this org on their next
   * sign-in. The self-lockout check was the only check.
   */
  it('refuses an organizer id this org has no standing over', async () => {
    referenceableIds = new Set(['sp-1'])
    await expect(
      makeCaller({ isOrganizer: true }).updateOrganizers({
        organizers: ['sp-1', 'sp-foreign'],
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(commitMock).not.toHaveBeenCalled()
  })

  it('refuses a non-speaker id (wrong `_type`) in organizers[]', async () => {
    // The guard's count constrains `_type == "speaker"`, so a topic or
    // conference id comes back as not-ours and refuses the whole write.
    referenceableIds = new Set(['sp-1'])
    await expect(
      makeCaller({ isOrganizer: true }).updateOrganizers({
        organizers: ['sp-1', 'conf-other'],
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(commitMock).not.toHaveBeenCalled()
  })
})

describe('conference router — topics', () => {
  it('replaces the topics reference array (keyed references)', async () => {
    const result = await makeCaller({ isOrganizer: true }).updateTopics({
      topics: ['topic-a', 'topic-b'],
    })
    expect(result.success).toBe(true)
    const rows = lastSet!.topics as Array<Record<string, unknown>>
    expect(rows.map((r) => r._ref)).toEqual(['topic-a', 'topic-b'])
    expect(rows.every((r) => r._type === 'reference')).toBe(true)
  })

  it('rejects an empty topic list (min 1)', async () => {
    await expect(
      makeCaller({ isOrganizer: true }).updateTopics({ topics: [] }),
    ).rejects.toBeTruthy()
    expect(commitMock).not.toHaveBeenCalled()
  })

  it('rejects duplicate topic ids', async () => {
    await expect(
      makeCaller({ isOrganizer: true }).updateTopics({
        topics: ['topic-a', 'topic-a'],
      }),
    ).rejects.toBeTruthy()
    expect(commitMock).not.toHaveBeenCalled()
  })

  /** #731 F4: topics are org-owned; another tenant's taxonomy is not ours. */
  it('refuses a topic id belonging to another organization', async () => {
    referenceableIds = new Set(['topic-a'])
    await expect(
      makeCaller({ isOrganizer: true }).updateTopics({
        topics: ['topic-a', 'topic-foreign'],
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(commitMock).not.toHaveBeenCalled()
  })

  /**
   * The guard checks only NEWLY ADDED ids. A topic already on this conference —
   * including a legacy one with no `organization` key (migration 044) — must
   * stay saveable, or the whole editor refuses every save on a live edition.
   */
  it('grandfathers a topic the conference already references', async () => {
    currentTopicRefs = ['topic-legacy']
    referenceableIds = new Set(['topic-a'])
    const result = await makeCaller({ isOrganizer: true }).updateTopics({
      topics: ['topic-legacy', 'topic-a'],
    })
    expect(result.success).toBe(true)
    const rows = lastSet!.topics as Array<Record<string, unknown>>
    expect(rows.map((r) => r._ref)).toEqual(['topic-legacy', 'topic-a'])
  })

  it('…but a NEW foreign id alongside a grandfathered one is still refused', async () => {
    currentTopicRefs = ['topic-legacy']
    referenceableIds = new Set(['topic-a'])
    await expect(
      makeCaller({ isOrganizer: true }).updateTopics({
        topics: ['topic-legacy', 'topic-foreign'],
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(commitMock).not.toHaveBeenCalled()
  })
})

describe('conference router — formats', () => {
  it('replaces the formats array as PLAIN keys (no reference wrapping)', async () => {
    const result = await makeCaller({ isOrganizer: true }).updateFormats({
      formats: [Format.lightning_10, Format.presentation_25],
    })
    expect(result.success).toBe(true)
    // Formats are enum strings, not references — stored verbatim, no _key/_ref.
    expect(lastSet!.formats).toEqual(['lightning_10', 'presentation_25'])
    // Field-scoped to the resolved conference, never a client-sent id.
    expect(lastPatchId).toBe(CONFERENCE_ID)
  })

  it('rejects an empty format list (min 1)', async () => {
    await expect(
      makeCaller({ isOrganizer: true }).updateFormats({ formats: [] }),
    ).rejects.toBeTruthy()
    expect(commitMock).not.toHaveBeenCalled()
  })

  it('rejects duplicate format keys', async () => {
    await expect(
      makeCaller({ isOrganizer: true }).updateFormats({
        formats: [Format.lightning_10, Format.lightning_10],
      }),
    ).rejects.toBeTruthy()
    expect(commitMock).not.toHaveBeenCalled()
  })

  it('rejects an unknown format key (enum-constrained)', async () => {
    await expect(
      makeCaller({ isOrganizer: true }).updateFormats({
        // @ts-expect-error — deliberately outside the Format enum
        formats: ['keynote_60'],
      }),
    ).rejects.toBeTruthy()
    expect(commitMock).not.toHaveBeenCalled()
  })

  it('rejects a non-organizer (adminProcedure)', async () => {
    await expect(
      makeCaller({ isOrganizer: false }).updateFormats({
        formats: [Format.lightning_10],
      }),
    ).rejects.toBeTruthy()
    expect(commitMock).not.toHaveBeenCalled()
  })
})

describe('conference router — teams', () => {
  const validTeam = {
    key: 'cfp',
    title: 'CFP Team',
    members: ['sp-1'],
  }

  it('saves teams, keys members, and clears the teams cache', async () => {
    const result = await makeCaller({ isOrganizer: true }).updateTeams({
      teams: [
        { ...validTeam, slackChannel: '#cfp', emailIdentity: ['cfpEmail'] },
      ],
    })
    expect(result.success).toBe(true)
    const rows = lastSet!.teams as Array<Record<string, unknown>>
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      key: 'cfp',
      title: 'CFP Team',
      slackChannel: '#cfp',
      emailIdentity: ['cfpEmail'],
    })
    const members = rows[0].members as Array<Record<string, unknown>>
    expect(members[0]).toMatchObject({ _type: 'reference', _ref: 'sp-1' })
    expect(typeof rows[0]._key).toBe('string')
    expect(clearTeamsCacheMock).toHaveBeenCalledTimes(1)
  })

  it('enforces the member ⊆ organizers subset (BAD_REQUEST, no commit)', async () => {
    // sp-9 is not in the organizer set (['sp-1','sp-2']).
    await expect(
      makeCaller({ isOrganizer: true }).updateTeams({
        teams: [{ key: 'cfp', title: 'CFP', members: ['sp-9'] }],
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    expect(commitMock).not.toHaveBeenCalled()
    expect(clearTeamsCacheMock).not.toHaveBeenCalled()
  })

  it('rejects a non-kebab key', async () => {
    await expect(
      makeCaller({ isOrganizer: true }).updateTeams({
        teams: [{ key: 'CFP Team', title: 'CFP', members: ['sp-1'] }],
      }),
    ).rejects.toBeTruthy()
    expect(commitMock).not.toHaveBeenCalled()
  })

  it('rejects duplicate team keys', async () => {
    await expect(
      makeCaller({ isOrganizer: true }).updateTeams({
        teams: [
          { key: 'cfp', title: 'One', members: ['sp-1'] },
          { key: 'cfp', title: 'Two', members: ['sp-2'] },
        ],
      }),
    ).rejects.toBeTruthy()
    expect(commitMock).not.toHaveBeenCalled()
  })

  it('rejects a team with no members', async () => {
    await expect(
      makeCaller({ isOrganizer: true }).updateTeams({
        teams: [{ key: 'cfp', title: 'CFP', members: [] }],
      }),
    ).rejects.toBeTruthy()
    expect(commitMock).not.toHaveBeenCalled()
  })
})

describe('conference router — announcement', () => {
  it('sets the portable-text blocks (with keys) when non-empty', async () => {
    const result = await makeCaller({ isOrganizer: true }).updateAnnouncement({
      announcement: [
        { _type: 'block', children: [{ _type: 'span', text: 'Hi' }] },
      ],
    })
    expect(result.success).toBe(true)
    const blocks = lastSet!.announcement as Array<Record<string, unknown>>
    expect(blocks).toHaveLength(1)
    expect(blocks[0]).toMatchObject({ _type: 'block' })
    expect(typeof blocks[0]._key).toBe('string')
  })

  it('UNSETS the field when given an empty array', async () => {
    await makeCaller({ isOrganizer: true }).updateAnnouncement({
      announcement: [],
    })
    expect(lastUnset).toEqual(['announcement'])
    expect(lastSet).toBeUndefined()
  })

  it('UNSETS the field when given null', async () => {
    await makeCaller({ isOrganizer: true }).updateAnnouncement({
      announcement: null,
    })
    expect(lastUnset).toEqual(['announcement'])
  })
})

// === SE-3: branding logos (inlineSvg upload) ===============================

describe('conference router — branding logo', () => {
  const BENIGN = `<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>`

  it('sets a sanitized, benign logo on the requested slot only', async () => {
    const result = await makeCaller({ isOrganizer: true }).updateBrandingLogo({
      slot: 'logoBright',
      svg: BENIGN,
    })
    expect(result.success).toBe(true)
    expect(lastSet).toEqual({ logoBright: BENIGN })
    expect(lastUnset).toBeUndefined()
  })

  it('strips dangerous content server-side before storing', async () => {
    await makeCaller({ isOrganizer: true }).updateBrandingLogo({
      slot: 'logoDark',
      svg: `<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><rect onclick="x()" width="10"/></svg>`,
    })
    const stored = (lastSet as Record<string, string>).logoDark
    expect(stored).not.toMatch(/script/i)
    expect(stored).not.toMatch(/onclick/i)
    expect(stored).toMatch(/<rect/)
  })

  it('UNSETS the slot when svg is null', async () => {
    await makeCaller({ isOrganizer: true }).updateBrandingLogo({
      slot: 'logomarkBright',
      svg: null,
    })
    expect(lastUnset).toEqual(['logomarkBright'])
    expect(lastSet).toBeUndefined()
  })

  it('rejects an unknown slot (schema)', async () => {
    await expect(
      makeCaller({ isOrganizer: true }).updateBrandingLogo({
        // @ts-expect-error — deliberately invalid slot
        slot: 'faviconBright',
        svg: BENIGN,
      }),
    ).rejects.toBeTruthy()
    expect(commitMock).not.toHaveBeenCalled()
  })

  it('rejects a non-svg payload with BAD_REQUEST (no commit)', async () => {
    await expect(
      makeCaller({ isOrganizer: true }).updateBrandingLogo({
        slot: 'logoBright',
        svg: '<html><body>nope</body></html>',
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    expect(commitMock).not.toHaveBeenCalled()
  })

  it('requires an organizer', async () => {
    await expect(
      makeCaller({ isOrganizer: false }).updateBrandingLogo({
        slot: 'logoBright',
        svg: BENIGN,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
  })
})

describe('conference router — sanitizeSvgPreview (dry run)', () => {
  it('returns the sanitized markup and what was stripped, without committing', async () => {
    const result = await makeCaller({ isOrganizer: true }).sanitizeSvgPreview({
      svg: `<svg xmlns="http://www.w3.org/2000/svg"><script>x</script><rect onload="y()" width="10"/></svg>`,
    })
    expect(result.ok).toBe(true)
    expect(result.svg).not.toMatch(/script|onload/i)
    expect(result.removed).toEqual(
      expect.arrayContaining(['<script> element', 'onload event handler']),
    )
    expect(commitMock).not.toHaveBeenCalled()
  })

  it('reports a rejection (ok:false) rather than throwing', async () => {
    const result = await makeCaller({ isOrganizer: true }).sanitizeSvgPreview({
      svg: 'not an svg',
    })
    expect(result.ok).toBe(false)
    expect(result.svg).toBeNull()
    expect(result.error).toBeTruthy()
  })
})

describe('conference router — updateVolunteerLinks', () => {
  it('saves volunteerRegistrationLink and volunteerSlackInviteUrl on the resolved conference', async () => {
    const result = await makeCaller({
      isOrganizer: true,
    }).updateVolunteerLinks({
      volunteerRegistrationLink: 'https://tickets.example.com/volunteer',
      volunteerSlackInviteUrl: 'https://join.slack.com/t/cnd/shared_invite/xyz',
    })
    expect(result.success).toBe(true)
    expect(lastPatchId).toBe(CONFERENCE_ID)
    expect(lastSet).toEqual({
      volunteerRegistrationLink: 'https://tickets.example.com/volunteer',
      volunteerSlackInviteUrl: 'https://join.slack.com/t/cnd/shared_invite/xyz',
    })
  })

  it('unsets cleared volunteer links when passed empty strings', async () => {
    await makeCaller({ isOrganizer: true }).updateVolunteerLinks({
      volunteerRegistrationLink: '',
      volunteerSlackInviteUrl: '',
    })
    expect(lastUnset).toEqual(
      expect.arrayContaining([
        'volunteerRegistrationLink',
        'volunteerSlackInviteUrl',
      ]),
    )
  })
})

// #1881 phase 2: moved fields go to D1 (api.konf.app) before Sanity.
describe('conference router — D1 write path (#1881)', () => {
  const fetchMock = vi.fn()
  // This tenant's d1_write flag, as the gateway's rolloutFlags answers it.
  let d1Write = true
  const apiCalls = () =>
    fetchMock.mock.calls.filter(
      ([url, init]) =>
        String(url).includes('api.konf.app') &&
        !String(init?.body).includes('rolloutFlags'),
    )
  const ok = (body: unknown) =>
    new Response(JSON.stringify(body), { status: 200 })
  const flagCalls = () =>
    fetchMock.mock.calls.filter(([, init]) =>
      String(init?.body).includes('rolloutFlags'),
    )

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock)
    vi.stubEnv('VERCEL_ENV', 'production')
    vi.stubEnv('KONF_SITE_SIGNING_KEY', 'k')
    d1Write = true
    vi.stubEnv('IDENTITY_URL', 'https://id.example')
    sessionCookieMock.mockReturnValue('sess')
    fetchMock.mockImplementation(async (url: URL | string, init) =>
      String(url).includes('/api/auth/token')
        ? ok({ token: 'user-jwt' })
        : String(init?.body).includes('rolloutFlags')
          ? ok({
              data: {
                rolloutFlags: {
                  apiRead: false,
                  identityLogin: false,
                  d1Write,
                },
              },
            })
          : ok({
              data: {
                updateConference: { id: CONFERENCE_ID },
                setConferenceLifecycle: { id: CONFERENCE_ID },
              },
            }),
    )
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  })

  it('for a d1_write tenant, sends moved keys to D1 only and non-moved keys to Sanity (#1997)', async () => {
    await makeCaller({ isOrganizer: true }).updateBasicInfo({
      title: 'T',
      organizer: 'Org',
      city: null,
      description: 'D',
    })
    const [[, init]] = apiCalls()
    expect(JSON.parse(init.body).variables.input).toEqual({
      title: 'T',
      organizer: 'Org',
      city: null,
    })
    expect(init.headers.authorization).toBe('Bearer user-jwt')
    expect(init.headers.origin).toBe('https://cloudnativebergen.no')
    // organizer is a public phase 1 field (#2019): D1 only now.
    expect(lastSet).toEqual({ description: 'D' })
    // city: null also unsets in Sanity so the frozen copy can't resurrect it.
    expect(lastUnset).toEqual(['city'])
    expect(commitMock).toHaveBeenCalledTimes(1)
  })

  const DATES = {
    startDate: '2026-10-01',
    endDate: '2026-10-02',
    cfpStartDate: '2026-01-01',
    cfpEndDate: '2026-02-01',
    cfpNotifyDate: '2026-03-01',
    programDate: '2026-04-01',
  }
  it('for a d1_write tenant, writes public phase 1 fields to D1 only, members-only ones to both (#2019)', async () => {
    await makeCaller({ isOrganizer: true }).updateDates({
      ...DATES,
      travelSupportBudget: 5000,
      sponsorDeadlineDate: null,
    })
    const [[, init]] = apiCalls()
    expect(JSON.parse(init.body).variables.input).toEqual({
      ...DATES,
      travelSupportBudget: 5000,
      sponsorDeadlineDate: null,
    })
    // Core and public phase 1 dates are D1-only; the members-only budget
    // keeps its Sanity copy, and an unset still reaches Sanity.
    expect(lastSet).toEqual({ travelSupportBudget: 5000 })
    expect(lastUnset).toEqual(['sponsorDeadlineDate'])
  })

  it('for a non-d1_write tenant, writes settings phase 1 fields to Sanity only (#2019)', async () => {
    d1Write = false
    await makeCaller({ isOrganizer: true }).updateDates({
      ...DATES,
      travelSupportBudget: 5000,
    })
    expect(apiCalls()).toHaveLength(0)
    expect(lastSet).toEqual({ ...DATES, travelSupportBudget: 5000 })
  })

  const COMMS = {
    contactEmail: 'hi@acme.example',
    cfpEmail: 'cfp@acme.example',
    sponsorEmail: 'sponsor@acme.example',
    salesNotificationChannel: '#sales',
    cfpNotificationChannel: '#cfp',
    speakerSlackChannel: '#speakers',
    speakerSlackInviteUrl: 'https://join.slack.com/s',
    volunteerSlackInviteUrl: 'https://join.slack.com/v',
  }
  it('for a d1_write tenant, writes settings phase 2 fields to D1 only (#1997)', async () => {
    await makeCaller({ isOrganizer: true }).updateCommunication(COMMS)
    const [[, init]] = apiCalls()
    expect(JSON.parse(init.body).variables.input).toEqual(COMMS)
    expect(commitMock).not.toHaveBeenCalled()
  })

  // The read keeps Sanity's value when D1 holds null, so a clear must reach
  // Sanity or the frozen copy comes back.
  it('for a d1_write tenant, clearing a phase 2 field also unsets it in Sanity (#1997)', async () => {
    await makeCaller({ isOrganizer: true }).updateCommunication({
      ...COMMS,
      salesNotificationChannel: null,
    })
    const [[, init]] = apiCalls()
    expect(JSON.parse(init.body).variables.input).toEqual({
      ...COMMS,
      salesNotificationChannel: null,
    })
    expect(lastSet ?? {}).toEqual({})
    expect(lastUnset).toEqual(['salesNotificationChannel'])
    expect(commitMock).toHaveBeenCalledTimes(1)
  })

  it('warns when a clear reached D1 but not Sanity (#1997)', async () => {
    commitMock.mockRejectedValueOnce(new Error('sanity down'))
    await expect(
      makeCaller({ isOrganizer: true }).updateCommunication({
        ...COMMS,
        salesNotificationChannel: null,
      }),
    ).resolves.toMatchObject({ success: true, warning: expect.any(String) })
  })

  it.each(['the flag off', 'KONF_API_DISABLED=1'])(
    'with %s, writes phase 2 fields to Sanity only (#1997)',
    async (off) => {
      if (off === 'the flag off') d1Write = false
      else vi.stubEnv('KONF_API_DISABLED', '1')
      await makeCaller({ isOrganizer: true }).updateCommunication(COMMS)
      expect(apiCalls()).toHaveLength(0)
      expect(lastSet).toEqual(COMMS)
    },
  )

  it('for a d1_write tenant, a failed D1 write of phase 2 fields leaves Sanity untouched (#2038)', async () => {
    const base = fetchMock.getMockImplementation()!
    fetchMock.mockImplementation(async (url: URL | string, init) =>
      String(init?.body).includes('updateConference')
        ? new Response('boom', { status: 500 })
        : base(url, init),
    )
    await expect(
      makeCaller({ isOrganizer: true }).updateCommunication(COMMS),
    ).rejects.toThrow()
    expect(apiCalls()).toHaveLength(1)
    expect(commitMock).not.toHaveBeenCalled()
  })

  // No binding change: the provider and customer id stay org-admin writable.
  const TICKETING = {
    ticketingProvider: 'checkin' as const,
    checkinCustomerId: 42,
  }
  it('for a d1_write tenant, writes settings phase 3 ticketing fields to D1 first, then Sanity (#2080)', async () => {
    await makeCaller({ isOrganizer: true }).updateTicketingIds(TICKETING)
    const [[, init]] = apiCalls()
    expect(JSON.parse(init.body).variables.input).toEqual(TICKETING)
    expect(lastSet).toEqual(TICKETING)
    const d1At =
      fetchMock.mock.invocationCallOrder[
        fetchMock.mock.calls.findIndex(([, i]) =>
          String(i?.body).includes('updateConference'),
        )
      ]
    expect(d1At).toBeLessThan(commitMock.mock.invocationCallOrder[0])
  })

  it('for a d1_write tenant, a failed D1 write of phase 3 fields leaves Sanity untouched (#2080)', async () => {
    const base = fetchMock.getMockImplementation()!
    fetchMock.mockImplementation(async (url: URL | string, init) =>
      String(init?.body).includes('updateConference')
        ? new Response('boom', { status: 500 })
        : base(url, init),
    )
    await expect(
      makeCaller({ isOrganizer: true }).updateTicketingIds(TICKETING),
    ).rejects.toThrow()
    expect(apiCalls()).toHaveLength(1)
    expect(commitMock).not.toHaveBeenCalled()
  })

  it('for a d1_write tenant, a platform operator sets the vendor binding through the site, D1 then Sanity (#2080)', async () => {
    vi.stubEnv('PLATFORM_ORG_ID', PLATFORM_ORG_ID)
    const binding = {
      ticketingProvider: 'tito' as const,
      titoAccountSlug: 'acme',
      titoEventSlug: '2026',
    }
    await makeCaller({
      isOrganizer: true,
      platformOperator: true,
    }).updateTicketingIds(binding)
    await makeCaller({
      isOrganizer: true,
      platformOperator: true,
    }).updateTicketingIds({
      ticketingProvider: null,
      titoAccountSlug: null,
      titoEventSlug: null,
      checkinEventId: 77,
    })
    const inputs = apiCalls().map(([, i]) => JSON.parse(i.body).variables.input)
    expect(inputs[0]).toEqual(binding)
    expect(inputs[1]).toMatchObject({ checkinEventId: 77 })
    const d1At =
      fetchMock.mock.invocationCallOrder[
        fetchMock.mock.calls.findIndex(([, i]) =>
          String(i?.body).includes('updateConference'),
        )
      ]
    expect(d1At).toBeLessThan(commitMock.mock.invocationCallOrder[0])
  })

  it('for a d1_write tenant, an admin save re-sending the stored binding keeps it out of the D1 write (#2080)', async () => {
    // D1 may still hold NULL here (before the backfill): sending the slug
    // would count as a rebind there.
    ticketingByConference[CONFERENCE_ID] = {
      titoAccountSlug: 'acme',
      titoEventSlug: '2026',
    }
    await makeCaller({ isOrganizer: true }).updateTicketingIds({
      ticketingProvider: 'tito',
      titoAccountSlug: 'acme',
      titoEventSlug: '2026',
      checkinCustomerId: 5,
    })
    const [[, init]] = apiCalls()
    expect(JSON.parse(init.body).variables.input).toEqual({
      ticketingProvider: 'tito',
      checkinCustomerId: 5,
    })
    expect(lastSet).toMatchObject({ titoAccountSlug: 'acme' })
  })

  // #2332: D1 can hold another event than the one the form shows.
  describe('saving the shown ticketing settings again', () => {
    const SHOWN = {
      ticketingProvider: null,
      checkinCustomerId: 6,
      checkinEventId: 77,
      titoAccountSlug: null,
      titoEventSlug: null,
    }
    const save = (
      platformOperator: boolean,
      over: {
        checkinCustomerId?: number
        checkinEventId?: null
        resave?: true
        partlySaved?: string[]
      } = { resave: true },
    ) =>
      makeCaller({ isOrganizer: true, platformOperator }).updateTicketingIds({
        ...SHOWN,
        ...over,
      })
    const sentToD1 = () => JSON.parse(apiCalls()[0][1].body).variables.input
    beforeEach(() => {
      vi.stubEnv('PLATFORM_ORG_ID', PLATFORM_ORG_ID)
      ticketingByConference[CONFERENCE_ID] = { checkinEventId: 77 }
    })

    // The event was changed to another, which only D1 took, then typed back.
    it.each([
      [true, ['checkinEventId'], { checkinEventId: 77 }],
      [true, ['checkinCustomerId'], {}],
      [false, ['checkinEventId'], {}],
    ])(
      'operator %s finishing a partial save of %j writes that event ID to D1',
      async (operator, partlySaved, event) => {
        await save(operator, { partlySaved })
        expect(sentToD1()).toEqual({
          ticketingProvider: null,
          checkinCustomerId: 6,
          ...event,
        })
      },
    )

    // Provider and customer in the form can be older than what is stored.
    it('by an operator writes only the event ID, and only to D1', async () => {
      await expect(save(true)).resolves.toMatchObject({ success: true })
      expect(sentToD1()).toEqual({ checkinEventId: 77 })
      expect(commitMock).not.toHaveBeenCalled()
      expect(revalidateTagMock).toHaveBeenCalledWith(
        'sanity:conference-conf-1',
        'default',
      )
    })

    it('is refused for a form without an event ID, which would clear the one in D1', async () => {
      ticketingByConference[CONFERENCE_ID] = {}
      await expect(
        save(true, { checkinEventId: null, resave: true }),
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
      expect(apiCalls()).toEqual([])
      expect(commitMock).not.toHaveBeenCalled()
    })

    it('is refused with d1_write off, where an ordinary save still works', async () => {
      d1Write = false
      await expect(save(true)).rejects.toMatchObject({
        code: 'PRECONDITION_FAILED',
        message: expect.stringContaining('Nothing was saved'),
      })
      expect(commitMock).not.toHaveBeenCalled()

      await expect(save(true, { checkinCustomerId: 5 })).resolves.toMatchObject(
        { success: true },
      )
      expect(lastSet).toEqual({ checkinCustomerId: 5, checkinEventId: 77 })
      expect(apiCalls()).toEqual([])
    })

    it('by an operator who changed another field leaves the event in D1 alone', async () => {
      await save(true, { checkinCustomerId: 5 })
      expect(sentToD1()).toEqual({
        ticketingProvider: null,
        checkinCustomerId: 5,
      })
    })

    it('by an organizer is refused: only an operator may rebind', async () => {
      await expect(save(false)).rejects.toMatchObject({ code: 'FORBIDDEN' })
      expect(apiCalls()).toEqual([])
      expect(commitMock).not.toHaveBeenCalled()
    })

    it('by an organizer in an ordinary save never sends the event', async () => {
      await save(false, {})
      expect(sentToD1()).toEqual({
        ticketingProvider: null,
        checkinCustomerId: 6,
      })
    })

    it('is refused when the event has changed since the form was opened', async () => {
      ticketingByConference[CONFERENCE_ID] = { checkinEventId: 88 }
      await expect(save(true)).rejects.toMatchObject({ code: 'CONFLICT' })
      expect(apiCalls()).toEqual([])
      expect(commitMock).not.toHaveBeenCalled()
    })

    it('fails, and leaves Sanity alone, for an edition without a D1 row', async () => {
      const base = fetchMock.getMockImplementation()!
      fetchMock.mockImplementation(async (url: URL | string, init) =>
        String(init?.body).includes('updateConference')
          ? ok({ errors: [{ message: 'conference not found' }] })
          : base(url, init),
      )
      await expect(save(true)).rejects.toMatchObject({
        message: 'Failed to update conference settings',
      })
      expect(commitMock).not.toHaveBeenCalled()
    })
  })

  it('for a d1_write tenant with only moved fields, writes only to D1 and leaves Sanity untouched (#1997)', async () => {
    await makeCaller({ isOrganizer: true }).updateVenue({
      venueName: 'Grieghallen',
      venueAddress: 'Lars Hilles gate 3A',
    })
    const [[, init]] = apiCalls()
    expect(JSON.parse(init.body).variables.input).toEqual({
      venueName: 'Grieghallen',
      venueAddress: 'Lars Hilles gate 3A',
    })
    expect(commitMock).not.toHaveBeenCalled()
    expect(lastSet).toBeUndefined()
    expect(lastUnset).toBeUndefined()
    expect(revalidateTagMock).toHaveBeenCalledWith(
      'sanity:conference-conf-1',
      'default',
    )
  })

  it('sends a lifecycle override to D1 as published (#1892)', async () => {
    await makeCaller({ isOrganizer: true }).updateLifecycleStatus({
      lifecycleStatus: 'cancelled',
    })
    const [, [, init]] = apiCalls()
    expect(JSON.parse(init.body).variables.input).toEqual({ published: false })
    // cancelled vs archived exists only in Sanity, so it is still written there.
    expect(lastSet).toEqual({ lifecycleStatus: 'cancelled' })
  })

  it.each(['cancelled', null] as const)(
    'writes lifecycle %s to tenant-directory first, then Sanity (#1997)',
    async (status) => {
      await makeCaller({ isOrganizer: true }).updateLifecycleStatus({
        lifecycleStatus: status,
      })
      const [[, first]] = apiCalls()
      const body = JSON.parse(first.body)
      expect(body.query).toContain('setConferenceLifecycle')
      expect(body.variables).toEqual({ s: status })
      expect(first.headers.authorization).toBe('Bearer user-jwt')
      // Transition: Sanity keeps the override until the #1997 freeze.
      expect(commitMock).toHaveBeenCalled()
    },
  )

  const refuseLifecycle = (reason: string) =>
    fetchMock.mockImplementation(async (url: URL | string, init) =>
      String(url).includes('/api/auth/token')
        ? ok({ token: 'user-jwt' })
        : String(init?.body).includes('rolloutFlags')
          ? ok({ data: { rolloutFlags: { d1Write: true } } })
          : String(init?.body).includes('setConferenceLifecycle')
            ? ok({
                errors: [
                  {
                    message: 'refused',
                    extensions: { code: 'BAD_USER_INPUT', reason },
                  },
                ],
              })
            : ok({ data: { updateConference: { id: CONFERENCE_ID } } }),
    )

  it('clearing the override on an unpublished live edition publishes it (#2325)', async () => {
    refuseLifecycle('EDITION_NOT_PUBLISHED')
    await makeCaller({ isOrganizer: true }).updateLifecycleStatus({
      lifecycleStatus: null,
    })
    const [, [, init]] = apiCalls()
    expect(JSON.parse(init.body).variables.input).toEqual({ published: true })
    expect(commitMock).toHaveBeenCalled()
  })

  it.each([
    ['EDITION_NOT_PUBLISHED', 'cancelled'],
    ['EDITION_NOT_REGISTERED', null],
  ] as const)(
    'a %s refusal of %s stops the save (#2325)',
    async (reason, lifecycleStatus) => {
      refuseLifecycle(reason)
      await expect(
        makeCaller({ isOrganizer: true }).updateLifecycleStatus({
          lifecycleStatus,
        }),
      ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' })
      expect(apiCalls()).toHaveLength(1)
      expect(commitMock).not.toHaveBeenCalled()
    },
  )

  it("expires every own host's cache after a lifecycle change (#2308)", async () => {
    uncachedFetchMock.mockResolvedValue(['cnb.konf.run', 'cnb-2026.konf.run'])
    await makeCaller({ isOrganizer: true }).updateLifecycleStatus({
      lifecycleStatus: null,
    })
    expect(
      revalidateTagMock.mock.calls
        .filter(([, profile]) => profile?.expire === 0)
        .map(([tag]) => tag),
    ).toEqual([
      'domain:cnb.konf.run',
      'domain:cnb-2026.konf.run',
      `sanity:conference-${CONFERENCE_ID}`,
    ])
  })

  it('a failed refresh is logged, not reported as a failed save (#2308)', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    uncachedFetchMock.mockRejectedValue(new Error('read failed'))
    await expect(
      makeCaller({ isOrganizer: true }).updateLifecycleStatus({
        lifecycleStatus: 'cancelled',
      }),
    ).resolves.toMatchObject({ success: true })
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining('were not refreshed'),
      expect.any(Error),
    )
  })

  // #2325: a reopen waits for the site, up to twice.
  it('waits longer for the lifecycle change, and for nothing else', async () => {
    const limits = vi.spyOn(AbortSignal, 'timeout')
    const limitOf = (text: string) => {
      const [, init] = fetchMock.mock.calls.find(([, i]) =>
        String(i?.body).includes(text),
      )!
      const at = limits.mock.results.findIndex((r) => r.value === init.signal)
      return limits.mock.calls[at][0]
    }
    await makeCaller({ isOrganizer: true }).updateLifecycleStatus({
      lifecycleStatus: null,
    })
    expect(limitOf('setConferenceLifecycle')).toBe(40_000)
    expect(limitOf('updateConference')).toBe(5000)
    limits.mockRestore()
  })

  it('says that the outcome is unknown when the lifecycle change times out', async () => {
    const base = fetchMock.getMockImplementation()!
    fetchMock.mockImplementation(async (url: URL | string, init) => {
      if (String(init?.body).includes('setConferenceLifecycle'))
        throw new DOMException('internal detail', 'TimeoutError')
      return base(url, init)
    })
    const error = await makeCaller({ isOrganizer: true })
      .updateLifecycleStatus({ lifecycleStatus: null })
      .catch((e) => e)
    expect(error.code).toBe('GATEWAY_TIMEOUT')
    expect(error.message).toContain('may or may not have changed')
    expect(error.message).not.toContain('internal detail')
    expect(commitMock).not.toHaveBeenCalled()
  })

  it('keeps the general error when another settings write times out', async () => {
    const base = fetchMock.getMockImplementation()!
    fetchMock.mockImplementation(async (url: URL | string, init) => {
      if (String(init?.body).includes('updateConference'))
        throw new DOMException('internal detail', 'TimeoutError')
      return base(url, init)
    })
    await expect(
      makeCaller({ isOrganizer: true }).updateVenue({
        venueName: 'Grieghallen',
        venueAddress: 'Lars Hilles gate 3A',
      }),
    ).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Failed to update conference settings',
    })
  })

  it('never calls Sanity or the conference write when the lifecycle write fails', async () => {
    fetchMock.mockImplementation(async (url: URL | string, init) =>
      String(url).includes('/api/auth/token')
        ? ok({ token: 'user-jwt' })
        : String(init?.body).includes('rolloutFlags')
          ? ok({ data: { rolloutFlags: { d1Write: true } } })
          : String(init?.body).includes('setConferenceLifecycle')
            ? ok({ errors: [{ message: 'denied' }] })
            : ok({ data: { updateConference: { id: CONFERENCE_ID } } }),
    )
    await expect(
      makeCaller({ isOrganizer: true }).updateLifecycleStatus({
        lifecycleStatus: 'archived',
      }),
    ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' })
    expect(apiCalls()).toHaveLength(1)
    expect(commitMock).not.toHaveBeenCalled()
  })

  it('does not write the lifecycle for other moved fields', async () => {
    await makeCaller({ isOrganizer: true }).updateVenue({ venueName: 'X' })
    expect(
      apiCalls().some(([, i]) =>
        String(i.body).includes('setConferenceLifecycle'),
      ),
    ).toBe(false)
  })

  it('preview without KONF_API_URL: no gateway call, Sanity only (#1926)', async () => {
    vi.stubEnv('VERCEL_ENV', 'preview')
    vi.stubEnv('KONF_API_URL', '')
    await makeCaller({ isOrganizer: true }).updateVenue({ venueName: 'X' })
    expect(apiCalls()).toHaveLength(0)
    expect(lastSet).toEqual({ venueName: 'X' })
  })

  it('sends the API call for the tenant host, not x-forwarded-host', async () => {
    forwardedHostMock.mockReturnValue('evil.example')
    await makeCaller({ isOrganizer: true }).updateVenue({ venueName: 'X' })
    expect(apiCalls()[0][1].headers.origin).toBe('https://cloudnativebergen.no')
  })

  it('maps theme to primaryColor/accentColor, and theme: null unsets both', async () => {
    await makeCaller({ isOrganizer: true }).updateBranding({ theme: null })
    expect(JSON.parse(apiCalls()[0][1].body).variables.input).toEqual({
      primaryColor: null,
      accentColor: null,
    })
    // The unset also reaches Sanity, so the frozen copy can't resurrect it.
    expect(lastUnset).toEqual(['theme'])
  })

  it('never calls Sanity when the D1 write fails', async () => {
    fetchMock.mockImplementation(async (url: URL | string, init) =>
      String(url).includes('/api/auth/token')
        ? ok({ token: 'user-jwt' })
        : String(init?.body).includes('rolloutFlags')
          ? ok({ data: { rolloutFlags: { d1Write: true } } })
          : ok({ errors: [{ message: 'denied' }] }),
    )
    await expect(
      makeCaller({ isOrganizer: true }).updateBasicInfo({
        title: 'T',
        organizer: 'Org',
        city: null,
      }),
    ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' })
    expect(commitMock).not.toHaveBeenCalled()
    expect(lastSet).toBeUndefined()
    expect(lastUnset).toBeUndefined()
  })

  // #2129: a plan refusal on a paid write is final. Surfaced as the upgrade
  // prompt's payload, and Sanity is never written instead.
  it('never falls back to Sanity when the D1 write is refused with PLAN_REQUIRED', async () => {
    fetchMock.mockImplementation(async (url: URL | string, init) =>
      String(url).includes('/api/auth/token')
        ? ok({ token: 'user-jwt' })
        : String(init?.body).includes('rolloutFlags')
          ? ok({ data: { rolloutFlags: { d1Write: true } } })
          : String(init?.body).includes('myOrganizations')
            ? ok({
                data: {
                  organization: { id: 'org_1', effectivePlan: 'free' },
                  myOrganizations: [{ id: 'org_1', role: 'owner' }],
                },
              })
            : ok({
                errors: [
                  {
                    message: 'This needs the Basic plan.',
                    extensions: {
                      reason: 'PLAN_REQUIRED',
                      requiredPlan: 'BASIC',
                    },
                  },
                ],
              }),
    )
    const { formatTRPCError } = await import('@/server/trpc')
    const err = await makeCaller({ isOrganizer: true })
      .updateBasicInfo({ title: 'T', organizer: 'Org', city: null })
      .catch((e) => e)
    expect(err).toMatchObject({ code: 'FORBIDDEN' })
    expect(
      formatTRPCError({ shape: { data: {} }, error: err }).data,
    ).toMatchObject({
      reason: 'PLAN_REQUIRED',
      requiredPlan: 'basic',
      orgId: 'org_1',
      isOwner: true,
    })
    expect(commitMock).not.toHaveBeenCalled()
    expect(lastSet).toBeUndefined()
  })

  // A job with no request host cannot read the flags: refused, never Sanity-only.
  it('refuses, without touching Sanity, when the request has no host', async () => {
    hostMock.mockReturnValue(null)
    // No host means the flags cannot be read: unverified, so refused (#1938).
    await expect(
      makeCaller({ isOrganizer: true }).updateVisibility({
        visibility: 'unlisted',
      }),
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
    expect(apiCalls()).toHaveLength(0)
    expect(commitMock).not.toHaveBeenCalled()
  })

  it('refuses, without touching Sanity, when the organizer has no identity session', async () => {
    sessionCookieMock.mockReturnValue(undefined)
    await expect(
      makeCaller({ isOrganizer: true }).updateVisibility({
        visibility: 'unlisted',
      }),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' })
    expect(apiCalls()).toHaveLength(0)
    expect(commitMock).not.toHaveBeenCalled()
  })

  it('returns a warning, no rollback, when Sanity fails after D1', async () => {
    commitMock.mockRejectedValue(new Error('sanity down'))
    const result = await makeCaller({ isOrganizer: true }).updateBasicInfo({
      title: 'T',
      organizer: 'Org',
      description: 'D',
    })
    expect(apiCalls()).toHaveLength(1)
    expect(commitMock).toHaveBeenCalledTimes(1)
    expect(lastSet).toEqual({ description: 'D' })
    expect(result).toMatchObject({ success: true, warning: expect.any(String) })
  })

  it('for a non-d1_write tenant, leaves behaviour unchanged: all fields patched to Sanity and no D1 call (#1997)', async () => {
    d1Write = false
    await makeCaller({ isOrganizer: true }).updateBasicInfo({
      title: 'T',
      organizer: 'Org',
      city: null,
      description: 'D',
    })
    expect(apiCalls()).toHaveLength(0)
    expect(lastSet).toEqual({ title: 'T', organizer: 'Org', description: 'D' })
    expect(lastUnset).toEqual(['city'])
    expect(commitMock).toHaveBeenCalledTimes(1)
  })

  it('makes no API call with the flag off', async () => {
    d1Write = false
    await makeCaller({ isOrganizer: true }).updateVenue({ venueName: 'X' })
    expect(apiCalls()).toHaveLength(0)
    expect(lastSet).toEqual({ venueName: 'X' })
  })

  // A stale remote-cache hit (quiet tenant) with a healthy gateway is not an
  // outage: one direct read verifies the flags and the save goes through.
  describe('stale cached flags (#1938)', () => {
    const T0 = 1_700_000_000_000
    beforeEach(() => {
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      // The cached read is stamped T0; every later clock read is 11 minutes on.
      // This relies on konfApiHeaders being mocked: the real one calls Date.now in
      // siteAssertion and would consume these stamps.
      vi.spyOn(Date, 'now')
        .mockReturnValueOnce(T0)
        .mockReturnValue(T0 + 11 * 60_000)
    })

    it('saves after one direct gateway read', async () => {
      hostMock.mockReturnValue('idle-1938.example')
      await makeCaller({ isOrganizer: true }).updateBasicInfo({
        title: 'T',
        organizer: 'Org',
        description: 'D',
      })
      expect(flagCalls()).toHaveLength(2) // cached + exactly one direct
      expect(apiCalls()).toHaveLength(1)
      expect(commitMock).toHaveBeenCalledTimes(1)
      expect(lastSet).toEqual({ description: 'D' })
    })

    it('refuses when the direct read fails and there is no last good', async () => {
      hostMock.mockReturnValue('idle-down-1938.example')
      let flagReads = 0
      fetchMock.mockImplementation(async (url: URL | string, init) =>
        String(init?.body).includes('rolloutFlags')
          ? flagReads++ === 0
            ? ok({ data: { rolloutFlags: { d1Write: true } } })
            : new Response('', { status: 503 })
          : ok({ data: { updateConference: { id: CONFERENCE_ID } } }),
      )
      await expect(
        makeCaller({ isOrganizer: true }).updateVenue({ venueName: 'X' }),
      ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
      expect(flagCalls()).toHaveLength(2)
      expect(commitMock).not.toHaveBeenCalled()
    })
  })

  // #1938: an unreadable d1Write flag must not fall to "off" and Sanity-only.
  describe('when the rollout flags cannot be read', () => {
    beforeEach(() => {
      vi.stubEnv('KONF_SITE_SIGNING_KEY', 'k')
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      fetchMock.mockImplementation(async (url: URL | string, init) =>
        JSON.parse(String(init?.body ?? '{}')).query?.includes('rolloutFlags')
          ? new Response('', { status: 503 })
          : ok({ data: { updateConference: { id: CONFERENCE_ID } } }),
      )
    })

    it('refuses a moved-field save and never writes Sanity', async () => {
      hostMock.mockReturnValue('noflags-1938.example')
      await expect(
        makeCaller({ isOrganizer: true }).updateVenue({ venueName: 'X' }),
      ).rejects.toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        message: expect.stringContaining('try again'),
      })
      // The refusal comes from the gateway's 503, not a local error before it.
      expect(flagCalls()).toHaveLength(1)
      expect(apiCalls()).toHaveLength(0)
      expect(commitMock).not.toHaveBeenCalled()
    })

    it('still saves fields that have not moved', async () => {
      await makeCaller({ isOrganizer: true }).updateLocalInfo({
        cateringInfo: 'Pizza',
      })
      expect(lastSet).toEqual({ cateringInfo: 'Pizza' })
    })
    it('refuses a moved-field save when the gateway is set but the signing key is missing', async () => {
      vi.stubEnv('KONF_SITE_SIGNING_KEY', '')
      hostMock.mockReturnValue('nokey-1938.example')
      await expect(
        makeCaller({ isOrganizer: true }).updateVenue({ venueName: 'X' }),
      ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
      // Refused for the missing key, before any gateway read.
      expect(flagCalls()).toHaveLength(0)
      expect(commitMock).not.toHaveBeenCalled()
    })
  })

  it('makes no API call for a fieldset without moved keys', async () => {
    await makeCaller({ isOrganizer: true }).updateLocalInfo({
      cateringInfo: 'Pizza',
    })
    expect(apiCalls()).toHaveLength(0)
    expect(lastSet).toEqual({ cateringInfo: 'Pizza' })
  })
})

describe('conference router — plan gates (#2129)', () => {
  const planRefusal = async () => {
    const { PlanRequiredError } = await import('@/lib/billing')
    const { TRPCError } = await import('@trpc/server')
    const cause = new PlanRequiredError('basic')
    return new TRPCError({ code: 'FORBIDDEN', message: cause.message, cause })
  }
  const conference = (over: Record<string, unknown>) =>
    getConferenceMock.mockResolvedValue({
      conference: {
        _id: CONFERENCE_ID,
        organization: { _type: 'reference', _ref: ORG_ID },
        ...over,
      },
      domain: 'cloudnativebergen.no',
      error: null,
    })

  it('refuses publishing an unlisted ticketed edition on free, writing nothing', async () => {
    conference({
      visibility: 'unlisted',
      ticketingProvider: 'tito',
      titoEventSlug: '2026',
    })
    requireOrgPlanMock.mockRejectedValue(await planRefusal())
    await expect(
      makeCaller({ isOrganizer: true }).updateVisibility({
        visibility: 'live',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect(requireOrgPlanMock).toHaveBeenCalledWith(
      'conference.publish_ticketed',
    )
    expect(commitMock).not.toHaveBeenCalled()
  })

  it('publishes it when the plan covers it', async () => {
    conference({ visibility: 'unlisted', checkinEventId: 7 })
    await makeCaller({ isOrganizer: true }).updateVisibility({
      visibility: 'live',
    })
    expect(requireOrgPlanMock).toHaveBeenCalledTimes(1)
    expect(lastSet).toEqual({ visibility: 'live' })
  })

  it.each([
    ['a free-to-attend edition', { visibility: 'unlisted' }, 'live'],
    [
      'a vendor picked but no event bound',
      { visibility: 'unlisted', ticketingProvider: 'tito' },
      'live',
    ],
    [
      'an already live edition',
      { visibility: 'live', checkinEventId: 7 },
      'live',
    ],
    ['an edition with no visibility (live)', { checkinEventId: 7 }, 'live'],
    ['unlisting', { visibility: 'live', checkinEventId: 7 }, 'unlisted'],
  ] as const)('never asks for %s', async (_, over, visibility) => {
    conference(over)
    await makeCaller({ isOrganizer: true }).updateVisibility({ visibility })
    expect(requireOrgPlanMock).not.toHaveBeenCalled()
    expect(lastSet).toEqual({ visibility })
  })

  it('treats an absent provider with a Checkin event as ticketed (#2141, the production shape)', async () => {
    conference({ visibility: 'unlisted', checkinEventId: 218308 })
    requireOrgPlanMock.mockRejectedValue(await planRefusal())
    await expect(
      makeCaller({ isOrganizer: true }).updateVisibility({
        visibility: 'live',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect(commitMock).not.toHaveBeenCalled()
  })

  describe('binding a vendor event (#2141)', () => {
    const operator = () =>
      makeCaller({ isOrganizer: true, platformOperator: true })
    beforeEach(() => vi.stubEnv('PLATFORM_ORG_ID', PLATFORM_ORG_ID))
    afterEach(() => vi.unstubAllEnvs())

    it('refuses binding an event on free, writing nothing', async () => {
      requireOrgPlanMock.mockRejectedValue(await planRefusal())
      await expect(
        operator().updateTicketingIds({ checkinEventId: 4242 }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' })
      expect(requireOrgPlanMock).toHaveBeenCalledWith(
        'conference.publish_ticketed',
      )
      expect(commitMock).not.toHaveBeenCalled()
    })

    it('binds it when the plan covers it', async () => {
      await operator().updateTicketingIds({
        ticketingProvider: 'tito',
        titoAccountSlug: 'acme',
        titoEventSlug: '2026',
      })
      expect(requireOrgPlanMock).toHaveBeenCalledTimes(1)
      expect(lastSet).toMatchObject({ titoEventSlug: '2026' })
    })

    it('never asks when the edition already sells tickets, or no event is bound', async () => {
      requireOrgPlanMock.mockRejectedValue(await planRefusal())
      ticketingByConference[CONFERENCE_ID] = { checkinEventId: 7 }
      await operator().updateTicketingIds({ checkinEventId: 8 })
      ticketingByConference[CONFERENCE_ID] = {}
      await makeCaller({ isOrganizer: true }).updateTicketingIds({
        ticketingProvider: 'checkin',
        checkinCustomerId: 15509,
      })
      expect(requireOrgPlanMock).not.toHaveBeenCalled()
      expect(lastSet).toMatchObject({ checkinCustomerId: 15509 })
    })

    it('refuses picking native konf on free (#2247)', async () => {
      requireOrgPlanMock.mockRejectedValue(await planRefusal())
      await expect(
        operator().updateTicketingIds({ ticketingProvider: 'konf' }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' })
      expect(commitMock).not.toHaveBeenCalled()
    })

    it('lets a free edition already on konf save other settings (#2247)', async () => {
      requireOrgPlanMock.mockRejectedValue(await planRefusal())
      ticketingByConference[CONFERENCE_ID] = { ticketingProvider: 'konf' }
      await operator().updateTicketingIds({ checkinCustomerId: 15509 })
      expect(requireOrgPlanMock).not.toHaveBeenCalled()
      expect(lastSet).toMatchObject({ checkinCustomerId: 15509 })
    })
  })

  it('refuses adding a new custom domain on free, writing nothing', async () => {
    requireOrgPlanMock.mockRejectedValue(await planRefusal())
    await expect(
      makeCaller({ isOrganizer: true }).updateDomains({
        domains: ['cloudnativebergen.no', 'new.example.org'],
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect(requireOrgPlanMock).toHaveBeenCalledWith('domain.connect_custom')
    expect(commitMock).not.toHaveBeenCalled()
  })

  it('keeps, reorders and removes existing domains without asking', async () => {
    requireOrgPlanMock.mockRejectedValue(await planRefusal())
    domainsByConference = {
      [CONFERENCE_ID]: ['cloudnativebergen.no', 'old.example.org'],
    }
    await makeCaller({ isOrganizer: true }).updateDomains({
      domains: ['OLD.example.org', 'cloudnativebergen.no'],
    })
    await makeCaller({ isOrganizer: true }).updateDomains({
      domains: ['cloudnativebergen.no'],
    })
    expect(requireOrgPlanMock).not.toHaveBeenCalled()
    expect(lastSet).toEqual({ domains: ['cloudnativebergen.no'] })
  })
})
