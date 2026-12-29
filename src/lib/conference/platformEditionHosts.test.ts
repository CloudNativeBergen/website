/**
 * @vitest-environment node
 *
 * The short `<org-slug>` address: creating an edition never claims it, and
 * going live moves it in one transaction. A half move either duplicates a
 * globally unique routing claim or loses the address entirely.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
vi.mock('@/lib/conference/konf-api', async (orig) => ({
  ...(await orig<object>()),
  rolloutFlags: (await import('../../../__tests__/helpers/rolloutFlags'))
    .fakeRolloutFlags,
}))
import { evaluate, parse } from 'groq-js'
import { conferenceTag, domainTag } from '@/lib/cache/tags'
import { flagTenants } from '../../../__tests__/helpers/rolloutFlags'

vi.mock('server-only', () => ({}))
const revalidateTag = vi.fn()
vi.mock('next/cache', () => ({
  cacheLife: vi.fn(),
  cacheTag: vi.fn(),
  revalidateTag: (...a: unknown[]) => revalidateTag(...a),
}))

interface Holder {
  _id: string
  _rev?: string
  organization?: { _ref: string } | null
  organizationId: string | null
  startDate: string | null
  domains: string[]
}

let holders: Holder[] = []

const fetchMock = vi.fn(async () => holders)

/** A Sanity transaction over `holders`: revision checked, all or nothing. */
let beforeCommit: () => void = () => {}
const commits = vi.fn()
const locks = new Set<string>()
function transaction() {
  const staged: ((next: Holder[]) => void)[] = []
  const tx = {
    create({ _id }: { _id: string }) {
      staged.push(() => {
        if (locks.has(_id)) throw new Error('document already exists')
        locks.add(_id)
      })
      return tx
    },
    patch(id: string, fn: (p: unknown) => unknown) {
      const of = (next: Holder[]) => next.find((h) => h._id === id)!
      const p = {
        ifRevisionId(rev: string) {
          staged.push((next) => {
            if (of(next)._rev !== rev) throw new Error('revision mismatch')
          })
          return p
        },
        unset([path]: string[]) {
          const host = /^domains\[@ == "([^"]+)"\]$/.exec(path)![1]
          staged.push((next) => {
            of(next).domains = of(next).domains.filter((d) => d !== host)
          })
          return p
        },
        setIfMissing: () => p,
        prepend(_: 'domains', hosts: string[]) {
          staged.push((next) => {
            of(next).domains = [...hosts, ...of(next).domains]
          })
          return p
        },
      }
      fn(p)
      return tx
    },
    async commit() {
      beforeCommit()
      const next = structuredClone(holders)
      staged.forEach((apply) => apply(next))
      holders = next
      commits()
    },
  }
  return tx
}
vi.mock('@/lib/sanity/client', () => ({
  // The real GROQ over `holders`.
  clientReadUncached: {
    fetch: async (query: string, params: Record<string, unknown>) => {
      const dataset = (await fetchMock()).map((h) => ({
        ...h,
        _type: 'conference',
        organization: h.organizationId ? { _ref: h.organizationId } : null,
      }))
      const tree = parse(query, { params })
      return (await evaluate(tree, { dataset, params })).get()
    },
  },
  clientWrite: { transaction: () => transaction(), delete: async () => ({}) },
}))
const sync = vi.fn()
vi.mock('@/lib/domain-verification', async (orig) => ({
  ...(await orig<object>()),
  syncDomainVerifications: async (...a: unknown[]) => sync(...a),
}))

const readRecord = vi.fn()
vi.mock('@/lib/domain-verification/source', async (orig) => ({
  ...(await orig<object>()),
  readDomainVerification: (host: string) => readRecord(host),
}))

import {
  expireEditionHosts,
  planEditionPlatformHosts,
  refreshEditionHosts,
  takeAliasHost,
} from './platformEditionHosts'

const ORG = 'org-cnb'

function plan(
  overrides: Partial<Parameters<typeof planEditionPlatformHosts>[0]> = {},
) {
  return planEditionPlatformHosts({
    orgSlug: 'cnb',
    organizationId: ORG,
    startDate: '2026-06-01',
    claimedDomains: holders.flatMap((h) => h.domains),
    ...overrides,
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  holders = []
  locks.clear()
  beforeCommit = () => {}
  vi.stubEnv('PLATFORM_DOMAIN_SUFFIX', 'konf.run')
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

const edition = (year: number, domains: string[], over = {}): Holder => ({
  _id: `conference-${year}`,
  _rev: `rev-${year}`,
  organization: { _ref: ORG },
  organizationId: ORG,
  startDate: `${year}-06-01`,
  domains,
  ...over,
})
const domainsOf = (id: string) => holders.find((h) => h._id === id)!.domains
/** What was dropped at once, never served stale. */
const expired = () =>
  revalidateTag.mock.calls
    .filter(([, profile]) => profile?.expire === 0)
    .map(([tag]) => tag)
    .sort()

describe('creating an edition (#2119)', () => {
  it('claims its own dated host only, while an older edition holds the short one', async () => {
    holders = [edition(2025, ['cnb.konf.run', 'cnb-2025.konf.run'])]
    expect(await plan()).toEqual({
      claim: ['cnb-2026.konf.run'],
      conflict: null,
    })
  })

  it('does not claim the short address even when nobody in Sanity holds it', async () => {
    expect(await plan()).toEqual({
      claim: ['cnb-2026.konf.run'],
      conflict: null,
    })
  })

  it('refuses when its permanent host is already held, even by a sibling', async () => {
    holders = [edition(2026, ['cnb-2026.konf.run'])]
    expect(await plan({ startDate: '2026-09-01' })).toEqual({
      claim: [],
      conflict: 'cnb-2026.konf.run',
    })
  })

  it('refuses when another organization holds the short address', async () => {
    holders = [
      edition(2020, ['cnb.konf.run'], { organizationId: 'org-someone-else' }),
    ]
    expect(await plan()).toEqual({ claim: [], conflict: 'cnb.konf.run' })
  })

  it('refuses a WILDCARD that would serve the minted host', async () => {
    const result = await plan({ claimedDomains: ['*.konf.run'] })
    expect(result).toEqual({ claim: [], conflict: 'cnb.konf.run' })
  })

  it.each([
    ['no platform zone', {}, ''],
    ['no organization', { organizationId: null }, 'konf.run'],
    ['no org slug', { orgSlug: null }, 'konf.run'],
    ['a reserved org slug', { orgSlug: 'admin' }, 'konf.run'],
    ['no start year', { startDate: null }, 'konf.run'],
  ])(
    'mints nothing with %s, without looking for a holder',
    async (_, over, zone) => {
      vi.stubEnv('PLATFORM_DOMAIN_SUFFIX', zone)
      expect(await plan(over)).toEqual({ claim: [], conflict: null })
      expect(fetchMock).not.toHaveBeenCalled()
    },
  )
})

describe('going live: takeAliasHost (#2119)', () => {
  const take = (over = {}) =>
    takeAliasHost({
      organizationId: ORG,
      conferenceId: 'conference-2026',
      host: 'cnb.konf.run',
      incumbentId: 'conference-2025',
      ...over,
    })
  beforeEach(() => {
    holders = [
      edition(2025, ['cnb.konf.run', 'cnb-2025.konf.run', 'old.cnb.no']),
      edition(2026, ['cnb-2026.konf.run', 'new.cnb.no']),
    ]
  })

  it('moves the short address and nothing else, in one transaction', async () => {
    expect(await take()).toEqual({ ok: true, moved: true })
    expect(domainsOf('conference-2025')).toEqual([
      'cnb-2025.konf.run',
      'old.cnb.no',
    ])
    expect(domainsOf('conference-2026')).toEqual([
      'cnb.konf.run',
      'cnb-2026.konf.run',
      'new.cnb.no',
    ])
    expect(commits).toHaveBeenCalledTimes(1)
    expect(sync).toHaveBeenCalledWith('conference-2026', ['cnb.konf.run'], [], {
      allocatePlatformHosts: true,
    })
  })

  const bothEditions = [
    domainTag('cnb.konf.run'),
    domainTag('cnb-2025.konf.run'),
    domainTag('old.cnb.no'),
    domainTag('cnb-2026.konf.run'),
    domainTag('new.cnb.no'),
    conferenceTag('conference-2025'),
    conferenceTag('conference-2026'),
  ].sort()

  it('expires every host of both editions, and only marks the shared tag stale', async () => {
    await take()
    expect(expired()).toEqual(bothEditions)
    expect(
      revalidateTag.mock.calls.filter(([, profile]) => profile?.expire !== 0),
    ).toEqual([['content:conferences', 'default']])
  })

  it('expires after the last read, so nothing old is cached again', async () => {
    sync.mockImplementationOnce(async () => {
      expect(revalidateTag).not.toHaveBeenCalled()
    })
    await take()
    expect(sync).toHaveBeenCalledTimes(1)
  })

  it('expires the hosts also when the sync after the move fails', async () => {
    sync.mockRejectedValueOnce(new Error('sync down'))
    await expect(take()).rejects.toThrow('sync down')
    expect(expired()).toEqual(bothEditions)
  })

  it("leaves another organization's hosts alone", async () => {
    holders[0] = edition(2025, ['other.example.org'], {
      organizationId: 'org-someone-else',
    })
    expect(await take()).toEqual({ ok: true, moved: true })
    expect(expired()).toEqual(
      [
        domainTag('cnb.konf.run'),
        domainTag('cnb-2026.konf.run'),
        domainTag('new.cnb.no'),
        conferenceTag('conference-2026'),
      ].sort(),
    )
  })

  it('a repeat answers moved without writing, and still syncs and revalidates', async () => {
    await take()
    commits.mockClear()
    sync.mockClear()
    revalidateTag.mockClear()
    expect(await take()).toEqual({ ok: true, moved: true })
    expect(commits).not.toHaveBeenCalled()
    expect(sync).toHaveBeenCalledTimes(1)
    expect(expired()).toEqual(bothEditions)
  })

  it('heals an edition that got the address at creation, before #2119', async () => {
    holders = [
      edition(2025, ['cnb-2025.konf.run']),
      edition(2026, ['cnb.konf.run', 'cnb-2026.konf.run']),
    ]
    expect(await take()).toEqual({ ok: true, moved: true })
    expect(commits).not.toHaveBeenCalled()
  })

  it('never moves the address BACKWARDS from the edition D1 names', async () => {
    holders[0].startDate = '2027-06-01'
    expect(await take()).toEqual({ ok: true, moved: false })
    expect(domainsOf('conference-2025')).toContain('cnb.konf.run')
    expect(commits).not.toHaveBeenCalled()
  })

  it('refreshes the new edition also when the address stays', async () => {
    holders[0].startDate = '2027-06-01'
    await take()
    expect(revalidateTag.mock.calls.map(([tag]) => tag).sort()).toEqual(
      [
        domainTag('cnb-2026.konf.run'),
        domainTag('new.cnb.no'),
        conferenceTag('conference-2026'),
      ].sort(),
    )
  })

  describe("the holder's last address", () => {
    const refused = async () => {
      const before = structuredClone(holders)
      expect(await take()).toEqual({ ok: false, code: 'last_address' })
      expect(holders).toEqual(before)
      expect(commits).not.toHaveBeenCalled()
      expect(sync).not.toHaveBeenCalled()
      expect(revalidateTag).not.toHaveBeenCalled()
    }

    it.each([
      ['nothing else', []],
      ['the same address in capitals', ['CNB.konf.run']],
      ['only a wildcard', ['*.cnb.no']],
      ['only a development host', ['localhost:3000']],
    ])('is not taken when it has %s', async (_, rest) => {
      holders[0].domains = ['cnb.konf.run', ...rest]
      await refused()
    })

    it('is not taken from any of several holders', async () => {
      holders.push(edition(2024, ['cnb.konf.run']))
      await refused()
    })

    it('does not count an address routing refuses to serve', async () => {
      vi.stubEnv('DOMAIN_VERIFICATION_ENFORCE_ROUTING', 'true')
      readRecord.mockResolvedValue(null)
      await refused()
    })

    it('moves nothing when the check cannot be made', async () => {
      vi.stubEnv('DOMAIN_VERIFICATION_ENFORCE_ROUTING', 'true')
      readRecord.mockRejectedValue(new Error('read failed'))
      await expect(take()).rejects.toThrow('read failed')
      expect(commits).not.toHaveBeenCalled()
    })
  })

  it('nor from a later edition only Sanity names', async () => {
    holders = [
      edition(2025, []),
      edition(2026, []),
      edition(2027, ['cnb.konf.run']),
    ]
    expect(await take()).toEqual({ ok: true, moved: false })
    expect(domainsOf('conference-2027')).toEqual(['cnb.konf.run'])
  })

  it('lets one of two editions claim an address nobody in Sanity holds', async () => {
    holders = [edition(2025, []), edition(2026, []), edition(2027, [])]
    const results = await Promise.allSettled([
      take(),
      take({ conferenceId: 'conference-2027' }),
    ])
    expect(results.map((r) => r.status).sort()).toEqual([
      'fulfilled',
      'rejected',
    ])
    expect(
      holders.filter((h) => h.domains.includes('cnb.konf.run')),
    ).toHaveLength(1)
  })

  it('refuses when another organization holds the address', async () => {
    holders[0].organizationId = 'org-someone-else'
    expect(await take()).toEqual({ ok: false, code: 'domain_claimed' })
    expect(domainsOf('conference-2025')).toContain('cnb.konf.run')
  })

  it('refuses a draft document id', async () => {
    holders[1]._id = 'drafts.conference-2026'
    expect(await take({ conferenceId: 'drafts.conference-2026' })).toEqual({
      ok: false,
      code: 'not_an_edition',
    })
  })

  it('refuses an edition of another organization', async () => {
    holders[1].organizationId = 'org-someone-else'
    expect(await take()).toEqual({ ok: false, code: 'not_an_edition' })
    expect(commits).not.toHaveBeenCalled()
  })

  it('refuses a host outside the platform zone before reading', async () => {
    expect(await take({ host: 'old.cnb.no' })).toEqual({
      ok: false,
      code: 'platform_host_unavailable',
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('an unset platform zone is said as such, not as a taken domain', async () => {
    vi.stubEnv('PLATFORM_DOMAIN_SUFFIX', '')
    expect(await take()).toEqual({
      ok: false,
      code: 'platform_host_unavailable',
    })
    expect(commits).not.toHaveBeenCalled()
  })

  it.each(['conference-2025', 'conference-2026'])(
    'writes nothing when %s changed since the read',
    async (id) => {
      const before = holders.map((h) => h.domains)
      beforeCommit = () => {
        holders.find((h) => h._id === id)!._rev = 'rev-newer'
      }
      await expect(take()).rejects.toThrow('revision mismatch')
      expect(holders.map((h) => h.domains)).toEqual(before)
      expect(sync).not.toHaveBeenCalled()
    },
  )

  // D1 owns the dates of a flagged tenant (#1997).
  it('decides on the D1 start date when the tenant reads from D1', async () => {
    vi.stubEnv('KONF_API_URL', 'https://api.example.com')
    flagTenants('apiRead', 'conference-2025')
    const gateway = vi.fn(async () =>
      Response.json({
        data: {
          conference: { id: 'conference-2025', startDate: '2027-06-01' },
        },
      }),
    )
    vi.stubGlobal('fetch', gateway)
    expect(await take()).toEqual({ ok: true, moved: false })
    expect(gateway).toHaveBeenCalled()
  })

  it('falls back to the Sanity date when the gateway fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.stubEnv('KONF_API_URL', 'https://api.example.com')
    flagTenants('apiRead', 'conference-2025')
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('down')))
    expect(await take()).toEqual({ ok: true, moved: true })
  })
})

describe('refreshEditionHosts (#2308)', () => {
  const refresh = (over = {}) =>
    refreshEditionHosts({
      organizationId: ORG,
      conferenceId: 'conference-2026',
      ...over,
    })
  beforeEach(() => {
    holders = [
      edition(2025, ['cnb.konf.run']),
      edition(2026, ['cnb-2026.konf.run', 'new.cnb.no']),
    ]
  })

  it("expires all of the edition's own hosts and nothing else", async () => {
    expect(await refresh()).toBe(true)
    expect(revalidateTag.mock.calls).toEqual([
      [domainTag('cnb-2026.konf.run'), { expire: 0 }],
      [domainTag('new.cnb.no'), { expire: 0 }],
      [conferenceTag('conference-2026'), { expire: 0 }],
    ])
    expect(commits).not.toHaveBeenCalled()
  })

  it.each([
    ['an edition of another organization', { organizationId: 'org-other' }],
    ['an unknown edition', { conferenceId: 'conference-1999' }],
  ])('refreshes nothing for %s', async (_, over) => {
    expect(await refresh(over)).toBe(false)
    expect(revalidateTag).not.toHaveBeenCalled()
  })

  it('refreshes nothing for a draft document', async () => {
    holders[1]._id = 'drafts.conference-2026'
    expect(await refresh({ conferenceId: 'drafts.conference-2026' })).toBe(
      false,
    )
    expect(revalidateTag).not.toHaveBeenCalled()
  })

  it('names a host as the caches do, once, and survives a missing list', () => {
    expireEditionHosts([
      { _id: 'a', domains: [' New.CNB.no ', 'new.cnb.no', 'localhost:3000'] },
      { _id: 'b', domains: null },
    ])
    expect(revalidateTag.mock.calls.map(([tag]) => tag)).toEqual([
      domainTag('new.cnb.no'),
      domainTag('localhost:3000'),
      conferenceTag('a'),
      conferenceTag('b'),
    ])
  })
})
