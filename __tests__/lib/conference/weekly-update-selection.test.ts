/**
 * THE WEEKLY-UPDATE CRON SELECTION MUST BE BOUNDED.
 *
 * `getConferencesForWeeklyUpdate` selected every conference with a sales channel
 * and no `[0...N]` cap, then dropped the finished ones in JS. That is an
 * unbounded read AND an unbounded fan-out (a Slack post plus a status summary
 * per conference) that grows with the tenant count — the same latent incident
 * `MAX_CONVERSATIONS_PER_RUN` (`src/lib/messaging/nudge.ts`) and
 * `MAX_CONFERENCES_PER_RUN` (`src/lib/messaging/retention.ts`) already close.
 *
 * The cap is only safe because the query ALSO narrows to plausibly-active
 * editions first: over an `order(startDate asc)` list, a bare cap would be spent
 * entirely on the oldest, long-finished conferences and starve every live one.
 * Both halves are asserted here, plus the invariant that the GROQ pre-filter is
 * strictly LOOSER than `isConferenceOver` so it can never drop a conference the
 * JS filter would have kept.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
vi.mock('@/lib/conference/konf-api', async (orig) => ({
  ...(await orig<object>()),
  rolloutFlags: (await import('../../helpers/rolloutFlags')).fakeRolloutFlags,
}))
import { flagTenants } from '../../helpers/rolloutFlags'

const liveFetch = vi.fn()

vi.mock('@/lib/sanity/client', () => ({
  clientReadCached: { fetch: vi.fn() },
  clientReadUncached: { fetch: (...a: unknown[]) => liveFetch(...a) },
  clientWrite: { fetch: vi.fn() },
}))

vi.mock('next/cache', () => ({
  cacheLife: () => {},
  cacheTag: () => {},
  revalidateTag: () => {},
}))

vi.mock('next/headers', () => ({
  headers: async () => new Map(),
}))

vi.mock('@/lib/domain-verification/routing', () => ({
  isHostRoutable: async () => true,
}))

vi.mock('@/lib/sponsor-crm/sanity', () => ({
  getPublicSponsorsForConference: async () => [],
}))

vi.mock('@/lib/gallery/sanity', () => ({
  getGalleryImages: async () => [],
  getFeaturedGalleryImages: async () => [],
}))

import { getConferencesForWeeklyUpdate } from '@/lib/conference/sanity'

function queryOf(): string {
  return liveFetch.mock.calls[0][0] as string
}

function paramsOf(): Record<string, unknown> {
  return liveFetch.mock.calls[0][1] as Record<string, unknown>
}

beforeEach(() => {
  vi.clearAllMocks()
  liveFetch.mockResolvedValue([])
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('getConferencesForWeeklyUpdate — bounded cron selection', () => {
  it('caps the selection in GROQ, after the ordering', async () => {
    await getConferencesForWeeklyUpdate()
    const query = queryOf()
    expect(query).toMatch(/order\(startDate asc\)\[0\.\.\.\d+\]/)
    expect(query.indexOf('order(startDate asc)')).toBeLessThan(
      query.indexOf('[0...'),
    )
  })

  it('narrows to plausibly-active editions so the cap is not spent on dead ones', async () => {
    await getConferencesForWeeklyUpdate()
    expect(queryOf()).toContain('endDate >= $cutoff')
    expect(paramsOf().cutoff).toMatch(/^\d{4}-\d{2}-\d{2}$/)
  })

  it('uses a cutoff STRICTLY LOOSER than isConferenceOver (a day before today)', async () => {
    // `isConferenceOver` is `now >= endDate + 1 day`, so a conference ending
    // today is still live. The cutoff is one day earlier again, so anything the
    // query removes is over under any timezone reading and the JS filter stays
    // the authority.
    await getConferencesForWeeklyUpdate()
    const cutoff = paramsOf().cutoff as string
    const today = new Date().toISOString().slice(0, 10)
    expect(cutoff < today).toBe(true)
    const daysApart =
      (Date.parse(`${today}T00:00:00Z`) - Date.parse(`${cutoff}T00:00:00Z`)) /
      86_400_000
    expect(daysApart).toBeLessThanOrEqual(1)
  })

  it('still keeps a conference that ends TODAY (the JS filter is unchanged)', async () => {
    const today = new Date().toISOString().slice(0, 10)
    liveFetch.mockResolvedValue([
      {
        _id: 'c-live',
        title: 'Live',
        endDate: today,
        salesNotificationChannel: '#sales',
      },
    ])
    const result = await getConferencesForWeeklyUpdate()
    expect(result.map((c) => c._id)).toEqual(['c-live'])
  })

  it('still drops a conference that has ended, even if the query returned it', async () => {
    liveFetch.mockResolvedValue([
      {
        _id: 'c-over',
        title: 'Over',
        endDate: '2020-01-01',
        salesNotificationChannel: '#sales',
      },
      {
        _id: 'c-future',
        title: 'Future',
        endDate: '2999-01-01',
        salesNotificationChannel: '#sales',
      },
    ])
    const result = await getConferencesForWeeklyUpdate()
    expect(result.map((c) => c._id)).toEqual(['c-future'])
  })

  // Filtered after the D1 merge, never on Sanity's frozen copy (#1997).
  it('drops a conference without a sales notification channel', async () => {
    const endDate = '2999-01-01'
    liveFetch.mockResolvedValue([
      { _id: 'c-none', title: 'None', endDate },
      {
        _id: 'c-blank',
        title: 'Blank',
        endDate,
        salesNotificationChannel: ' ',
      },
      {
        _id: 'c-set',
        title: 'Set',
        endDate,
        salesNotificationChannel: '#sales',
      },
    ])
    const result = await getConferencesForWeeklyUpdate()
    expect(result.map((c) => c._id)).toEqual(['c-set'])
    expect(queryOf()).not.toContain('salesNotificationChannel')
  })
})

describe('getConferencesForWeeklyUpdate — D1 merge', () => {
  it('flagged tenant with differing D1 merges D1 fields', async () => {
    vi.stubEnv('KONF_API_URL', 'https://api.example.com')
    flagTenants('apiRead', 'c-live')
    liveFetch.mockResolvedValue([
      {
        _id: 'c-live',
        title: 'Sanity Title',
        domains: ['live.example.com'],
        endDate: '2999-01-01',
        salesNotificationChannel: '#sales',
      },
    ])
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          data: {
            conference: {
              id: 'c-live',
              title: 'D1 Title',
              endDate: '2999-01-02',
            },
          },
        }),
      ),
    )
    vi.stubGlobal('fetch', fetchMock)

    const result = await getConferencesForWeeklyUpdate()
    expect(result).toHaveLength(1)
    expect(result[0].title).toBe('D1 Title')
    expect(result[0].endDate).toBe('2999-01-02')
  })

  it('unflagged tenant keeps Sanity values with no gateway read', async () => {
    vi.stubEnv('KONF_API_URL', 'https://api.example.com')
    flagTenants('apiRead', '')
    liveFetch.mockResolvedValue([
      {
        _id: 'c-live',
        title: 'Sanity Title',
        domains: ['live.example.com'],
        endDate: '2999-01-01',
        salesNotificationChannel: '#sales',
      },
    ])
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const result = await getConferencesForWeeklyUpdate()
    expect(result).toHaveLength(1)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(result[0].title).toBe('Sanity Title')
    expect(result[0].endDate).toBe('2999-01-01')
  })

  it('gateway error falls back to Sanity', async () => {
    vi.stubEnv('KONF_API_URL', 'https://api.example.com')
    flagTenants('apiRead', 'c-live')
    liveFetch.mockResolvedValue([
      {
        _id: 'c-live',
        title: 'Sanity Title',
        domains: ['live.example.com'],
        endDate: '2999-01-01',
        salesNotificationChannel: '#sales',
      },
    ])
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response('boom', { status: 502 }))
    vi.stubGlobal('fetch', fetchMock)
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const result = await getConferencesForWeeklyUpdate()
    expect(result).toHaveLength(1)
    expect(result[0].title).toBe('Sanity Title')
    expect(warnSpy).toHaveBeenCalled()
  })
})

describe('getConferencesForWeeklyUpdate — drafts (#2332)', () => {
  type Answer = {
    conferenceLifecycle?: string | null
    memberAuthority?: { orgId: string } | null
    siteDomainRecords?: { conferenceId: string }[]
  }
  const ORG = { _ref: 'org-acme' }
  const HIDDEN: Answer = {
    conferenceLifecycle: null,
    memberAuthority: { orgId: 'org-acme' },
  }
  const heldBy = (conferenceId: string): Answer => ({
    ...HIDDEN,
    conferenceLifecycle: 'live',
    siteDomainRecords: [{ conferenceId }],
  })
  const edition = (id: string, ...domains: string[]) => ({
    _id: id,
    title: id,
    organization: ORG,
    endDate: '2999-01-01',
    salesNotificationChannel: '#sales',
    domains,
  })

  let answers: Record<string, Answer | Error>
  let warnSpy: ReturnType<typeof vi.spyOn>
  let logSpy: ReturnType<typeof vi.spyOn>
  let asked: string[]

  beforeEach(() => {
    vi.stubEnv('KONF_API_URL', 'https://api.example.com')
    vi.stubEnv('PLATFORM_DOMAIN_SUFFIX', 'konf.run')
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    answers = {}
    asked = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        const host = new URL(new Headers(init.headers).get('origin')!).host
        asked.push(host)
        const answer = answers[host]
        if (answer instanceof Error) throw answer
        return new Response(JSON.stringify({ data: answer }))
      }),
    )
  })

  const selected = async (...rows: ReturnType<typeof edition>[]) => {
    liveFetch.mockResolvedValue(rows)
    return (await getConferencesForWeeklyUpdate()).map((c) => c._id)
  }

  it('skips a draft, says so, and keeps the live edition', async () => {
    answers = {
      'acme-2027.konf.run': HIDDEN,
      'acme-2026.konf.run': heldBy('c-live'),
    }
    expect(
      await selected(
        edition('c-live', 'acme-2026.konf.run'),
        edition('c-draft', 'acme-2027.konf.run'),
      ),
    ).toEqual(['c-live'])
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('c-draft'))
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it.each<[string, Answer | Error]>([
    ['the read fails', new Error('timeout')],
    [
      'the directory does not know the host',
      { conferenceLifecycle: null, memberAuthority: null },
    ],
    [
      'the host belongs to another organization',
      { conferenceLifecycle: null, memberAuthority: { orgId: 'org-other' } },
    ],
    ['the answer has no lifecycle', { memberAuthority: { orgId: 'org-acme' } }],
  ])('keeps the edition and warns when %s', async (_, answer) => {
    answers = {
      'acme-2026.konf.run': answer,
      'acme-2027.konf.run': HIDDEN,
    }
    expect(
      await selected(
        edition('c-unknown', 'acme-2026.konf.run'),
        edition('c-draft', 'acme-2027.konf.run'),
      ),
    ).toEqual(['c-unknown'])
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringMatching(/cannot tell whether .*c-unknown/),
    )
  })

  it('keeps an edition when one of its hosts answers a lifecycle', async () => {
    answers = {
      'acme.konf.run': HIDDEN,
      'acme-2026.konf.run': heldBy('c-live'),
    }
    expect(
      await selected(edition('c-live', 'acme.konf.run', 'acme-2026.konf.run')),
    ).toEqual(['c-live'])
  })

  it('skips a draft that has the short address before the directory moved it (#2325)', async () => {
    answers = {
      'acme-2027.konf.run': HIDDEN,
      'acme.konf.run': heldBy('c-previous'),
    }
    expect(
      await selected(edition('c-draft', 'acme-2027.konf.run', 'acme.konf.run')),
    ).toEqual([])
  })

  it('keeps and warns when only one of two hosts reads as hidden', async () => {
    answers = {
      'acme.konf.run': HIDDEN,
      'acme-2026.konf.run': new Error('timeout'),
    }
    expect(
      await selected(edition('c-any', 'acme.konf.run', 'acme-2026.konf.run')),
    ).toEqual(['c-any'])
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringMatching(/cannot tell whether .*c-any/),
    )
  })

  it('never judges by a custom domain, which may just be unverified', async () => {
    answers = { 'acme.example.com': HIDDEN }
    expect(await selected(edition('c-live', 'acme.example.com'))).toEqual([
      'c-live',
    ])
    // Asked for proof that it is not a draft, never for proof that it is.
    expect(asked).toEqual(['acme.example.com'])
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringMatching(/cannot tell whether .*c-live/),
    )
  })
})
