/**
 * @vitest-environment node
 *
 * Once a tenant saves its settings to D1 only, Sanity's copy is frozen (#1997).
 * A read that falls back to it must say so to a reader that offers the values
 * for editing, and to nobody else.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ cacheLife: vi.fn(), cacheTag: vi.fn() }))
const h = vi.hoisted(() => ({
  host: '2026.example.com',
  flagsThrow: false,
  doc: {} as Record<string, unknown>,
}))
vi.mock('next/headers', () => ({
  headers: vi.fn(async () => new Headers({ host: h.host })),
}))
vi.mock('./konf-api', async (orig) => ({
  ...(await orig<object>()),
  rolloutFlags: async (
    ...args: Parameters<typeof import('./konf-api').rolloutFlags>
  ) => {
    if (h.flagsThrow) throw new Error('flags down')
    const flags = await fakeRolloutFlags(args[0], args[1])
    // As the real one: with no host to ask about, the flags are unknown.
    return args[0] ? flags : { ...flags, d1Write: false, unverified: true }
  },
}))
vi.mock('@/lib/konf-api/client', async (orig) => ({
  ...(await orig<typeof import('@/lib/konf-api/client')>()),
  konfApiHeaders: async (host: string) => ({ origin: `https://${host}` }),
}))
vi.mock('@/lib/sanity/client', () => {
  const c = {
    fetch: async (query: string) =>
      query.includes('_type == "volunteer"')
        ? { _id: 'v', conference: structuredClone(h.doc) }
        : structuredClone(h.doc),
  }
  return {
    clientWrite: c,
    clientRead: c,
    clientReadCached: c,
    clientReadUncached: c,
  }
})

import {
  fakeRolloutFlags,
  flagTenants,
  unverifyTenants,
} from '../../../__tests__/helpers/rolloutFlags'
import { getConferenceForCurrentDomain } from './sanity'
import { fetchKonfApiPrivate } from './konf-api'
import { settingsFrozen } from './merge'
import { getVolunteerById } from '@/lib/volunteer/sanity'

const SANITY = {
  _id: 'conf-1',
  title: 'T',
  organization: { _ref: 'org-1' },
  domains: ['2026.example.com'],
  contactEmail: 'old@example.com',
  salesNotificationChannel: '#old',
  volunteerSlackInviteUrl: 'https://old.example/slack',
}

/** Which of the two D1 reads fail. The members-only one asks for the channel. */
let down = { main: false, membersOnly: false }
/** D1's answer to the main read. */
let main: Record<string, unknown>
let lifecycle: string | null
/** Whether the gateway accepts the site assertion; else it answers by Origin. */
let accepted: boolean
const gateway = vi.fn(async (_url: unknown, init: RequestInit) => {
  const membersOnly = String(init.body).includes('salesNotificationChannel')
  if (membersOnly ? down.membersOnly : down.main) throw new Error('D1 down')
  return new Response(
    JSON.stringify({
      data: {
        conference: lifecycle
          ? null
          : membersOnly
            ? {
                id: 'conf-1',
                salesNotificationChannel: accepted ? '#new' : null,
              }
            : main,
        ...(membersOnly
          ? { rolloutFlags: accepted ? { d1Write: true } : null }
          : { conferenceLifecycle: lifecycle }),
      },
    }),
  )
})

beforeEach(() => {
  h.host = '2026.example.com'
  h.flagsThrow = false
  h.doc = SANITY
  down = { main: false, membersOnly: false }
  main = { id: 'conf-1', contactEmail: 'new@example.com' }
  lifecycle = null
  accepted = true
  flagTenants('apiRead', 'conf-1')
  flagTenants('d1Write', 'conf-1')
  vi.stubEnv('KONF_API_URL', 'https://api.example.com/graphql')
  vi.stubEnv('KONF_SITE_SIGNING_KEY', '{"kid":"k"}')
  vi.stubGlobal('fetch', gateway)
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const read = () =>
  getConferenceForCurrentDomain({
    uncached: true,
    includeTicketSetup: true,
    checkSettings: true,
  })

describe('a conference read with checkSettings', () => {
  it('both D1 reads answer: the settings are current', async () => {
    const r = await read()
    expect(r.settingsUnavailable).toBe(false)
    expect(r.conference.contactEmail).toBe('new@example.com')
    expect(r.conference.salesNotificationChannel).toBe('#new')
  })

  it('the main read fails, the members-only read answers', async () => {
    down.main = true
    const r = await read()
    expect(r.conference.contactEmail).toBe('old@example.com')
    expect(r.conference.salesNotificationChannel).toBe('#new')
    expect(r.settingsUnavailable).toBe(true)
  })

  it('the main read answers, the members-only read fails', async () => {
    down.membersOnly = true
    const r = await read()
    expect(r.conference.contactEmail).toBe('new@example.com')
    expect(r.conference.salesNotificationChannel).toBe('#old')
    expect(r.settingsUnavailable).toBe(true)
  })

  it('the gateway ignores the site assertion: null members-only fields are no answer', async () => {
    accepted = false
    const r = await read()
    expect(r.conference.contactEmail).toBe('new@example.com')
    expect(r.conference.salesNotificationChannel).toBe('#old')
    expect(r.settingsUnavailable).toBe(true)
    // A `'use cache'` body that throws is not stored, so it has to throw.
    await expect(
      fetchKonfApiPrivate('2026.example.com', 'conf-1'),
    ).rejects.toThrow('site assertion')
    accepted = true
    expect((await read()).settingsUnavailable).toBe(false)
  })

  it('D1 answers a cancelled edition with its lifecycle only', async () => {
    lifecycle = 'cancelled'
    const r = await getConferenceForCurrentDomain({
      uncached: true,
      checkSettings: true,
    })
    expect(r.conference.lifecycleStatus).toBe('cancelled')
    expect(r.conference.contactEmail).toBe('old@example.com')
    expect(r.settingsUnavailable).toBe(true)
  })

  it('a tenant that saves to D1 but does not read from it', async () => {
    flagTenants('apiRead', 'other')
    expect((await read()).settingsUnavailable).toBe(true)
  })

  it('the flags cannot be read', async () => {
    unverifyTenants('conf-1')
    expect((await read()).settingsUnavailable).toBe(true)
  })

  it('the flag read throws', async () => {
    h.flagsThrow = true
    expect((await read()).settingsUnavailable).toBe(true)
  })

  it('a tenant that saves to Sanity keeps its editors in an outage', async () => {
    flagTenants('d1Write', 'other')
    down = { main: true, membersOnly: true }
    expect((await read()).settingsUnavailable).toBe(false)
  })

  it('a tenant with no flags keeps its editors', async () => {
    flagTenants('apiRead', 'other')
    flagTenants('d1Write', 'other')
    expect((await read()).settingsUnavailable).toBe(false)
    expect(gateway).not.toHaveBeenCalled()
  })

  it('KONF_API_DISABLED=1 keeps the editors', async () => {
    vi.stubEnv('KONF_API_DISABLED', '1')
    expect((await read()).settingsUnavailable).toBe(false)
    expect(gateway).not.toHaveBeenCalled()
  })

  it('a conference with no domain of its own: asks about the request host', async () => {
    h.doc = { ...SANITY, domains: ['*.example.com'] }
    expect((await read()).settingsUnavailable).toBe(true)
    flagTenants('d1Write', 'other')
    expect((await read()).settingsUnavailable).toBe(false)
  })
})

describe('the answer stays with the reader that asked', () => {
  const FIELDS = ['settingsUnavailable', 'onFallback', 'fellBack']

  it('is not in a read that did not ask, public or not', async () => {
    down = { main: true, membersOnly: true }
    for (const options of [{}, { uncached: true, includeTicketSetup: true }]) {
      const r = await getConferenceForCurrentDomain(options)
      expect(r.conference.contactEmail).toBe('old@example.com')
      expect(Object.keys(r).sort()).toEqual([
        'conference',
        'domain',
        'error',
        'status',
      ])
    }
  })

  it('is never on the conference', async () => {
    down = { main: true, membersOnly: true }
    const { conference, settingsUnavailable } = await read()
    expect(settingsUnavailable).toBe(true)
    expect(Object.keys(conference).filter((k) => FIELDS.includes(k))).toEqual(
      [],
    )
  })
})

describe('getVolunteerById', () => {
  it('checkSettings: says that the conference links may be old', async () => {
    down.membersOnly = true
    const r = await getVolunteerById('v', { checkSettings: true })
    expect(r.volunteer?.conference?.volunteerSlackInviteUrl).toBe(
      'https://old.example/slack',
    )
    expect(r.settingsUnavailable).toBe(true)
  })

  it('checkSettings: false when D1 answers, or for a tenant on Sanity', async () => {
    const ask = () => getVolunteerById('v', { checkSettings: true })
    expect((await ask()).settingsUnavailable).toBe(false)
    flagTenants('d1Write', 'other')
    down = { main: true, membersOnly: true }
    expect((await ask()).settingsUnavailable).toBe(false)
  })

  it('checkSettings: a conference with no domain of its own asks about the request host', async () => {
    h.doc = { ...SANITY, domains: ['*.example.com'] }
    flagTenants('d1Write', 'other')
    const ask = (requestHost?: string) =>
      getVolunteerById('v', { checkSettings: true, requestHost })
    expect((await ask('2026.example.com')).settingsUnavailable).toBe(false)
    expect((await ask()).settingsUnavailable).toBe(true)
  })

  it('not in the answer the public confirm page gets', async () => {
    down = { main: true, membersOnly: true }
    const r = await getVolunteerById('v')
    expect(Object.keys(r).sort()).toEqual(['error', 'volunteer'])
    expect(r.volunteer).toEqual({ _id: 'v', conference: SANITY })
  })
})

describe('settingsFrozen', () => {
  it('is true with no host to ask about and so no flags to go by', async () => {
    expect(await settingsFrozen({ ...SANITY, domains: [] })).toBe(true)
  })
})
