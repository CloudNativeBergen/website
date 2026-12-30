import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { DomainVerificationRecord } from './types'

/**
 * The ENTITLEMENT GUARD the tenant-facing mutations run before they write.
 *
 * `domains[]` is a globally unique routing claim, so an organizer who manages to
 * save `some-other-tenant.<platform suffix>` does not merely fail to verify it —
 * they lock the rightful tenant out of that hostname permanently. The refusal
 * therefore has to happen at the claim, which is what this returns.
 */

const records = new Map<string, DomainVerificationRecord>()
const ensureDomainVerification = vi.fn(async () => {})
const revokeDomainVerification = vi.fn(async () => {})

vi.mock('./sanity', () => ({
  ensureDomainVerification,
  // Only so a reverted guard fails on its value: the guard lists instead.
  getDomainVerification: async (hostname: string) =>
    records.get(hostname) ?? null,
  // Every record, whoever holds it: the guard must not lean on the filter.
  listDomainVerificationsForConference: async () => [...records.values()],
  revokeDomainVerification,
  readDomainLists: async () => ({
    own: ['conf.example.org', 'second.example.org'],
    others: [],
    siblings: [],
  }),
}))
vi.mock('@/lib/konf-api/client', () => ({
  konfApiUrl: () => 'https://api.test/graphql',
  konfApiHeaders: async () => ({}),
}))

const { findUnallocatedPlatformDomains, syncDomainVerifications } =
  await import('./sync')
const { clearMissCache } = await import('./source')

const OURS = 'conference-1'
const THEIRS = 'conference-2'

function seed(
  hostname: string,
  overrides: Partial<DomainVerificationRecord> = {},
) {
  records.set(hostname, {
    _id: `domainVerification.${hostname}`,
    hostname,
    conferenceId: OURS,
    token: 'tok',
    status: 'verified',
    method: 'platform-owned',
    graceUntil: null,
    verifiedAt: null,
    lastSuccessAt: null,
    lastCheckedAt: null,
    firstFailureAt: null,
    consecutiveFailures: 0,
    consecutiveSoftFailures: 0,
    lastError: null,
    ...overrides,
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  records.clear()
  vi.stubEnv('PLATFORM_DOMAIN_SUFFIX', 'konf.run')
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('findUnallocatedPlatformDomains', () => {
  it('accepts a host the platform allocated to THIS conference', async () => {
    seed('kubeday.konf.run')
    expect(
      await findUnallocatedPlatformDomains(OURS, ['kubeday.konf.run']),
    ).toEqual([])
  })

  it('REFUSES an in-zone host with no record — the unissued-label grab', async () => {
    expect(
      await findUnallocatedPlatformDomains(OURS, [
        'some-other-tenant.konf.run',
      ]),
    ).toEqual(['some-other-tenant.konf.run'])
  })

  it('REFUSES a host allocated to ANOTHER conference', async () => {
    seed('rival.konf.run', { conferenceId: THEIRS })
    expect(
      await findUnallocatedPlatformDomains(OURS, ['rival.konf.run']),
    ).toEqual(['rival.konf.run'])
  })

  it('REFUSES an in-zone host that only has an ordinary dns-txt record', async () => {
    // Even a fully `verified` DNS proof is not an allocation. (It cannot happen
    // for a real platform host anyway — the tenant cannot publish in our zone —
    // but the guard must not depend on that.)
    seed('sneaky.konf.run', { method: 'dns-txt', status: 'verified' })
    expect(
      await findUnallocatedPlatformDomains(OURS, ['sneaky.konf.run']),
    ).toEqual(['sneaky.konf.run'])
  })

  it('IGNORES custom domains entirely — they prove themselves by DNS', async () => {
    expect(
      await findUnallocatedPlatformDomains(OURS, [
        'cloudnativedays.no',
        'oslo.cloudnativedays.no',
        '*.cloudnativedays.no',
      ]),
    ).toEqual([])
  })

  it('IGNORES label-boundary near-misses of the platform zone', async () => {
    // Not in our zone, so not ours to allocate — they take the ordinary
    // DNS-TXT path rather than being refused outright.
    expect(
      await findUnallocatedPlatformDomains(OURS, [
        'evil-konf.run',
        'konf.run.attacker.com',
        'a.konf.runner',
      ]),
    ).toEqual([])
  })

  it.each([
    '*.konf.run',
    '*.foo.konf.run',
    '*.a.b.konf.run',
    '*.run',
    ' *.KONF.run ',
    '*.konf.run.',
    '*.konf.run:3000',
    '*.konf.run.:443',
  ])('reserves the wildcard %j for the platform', async (entry) => {
    expect(await findUnallocatedPlatformDomains(OURS, [entry])).toEqual([
      entry.trim().toLowerCase(),
    ])
  })

  it.each([
    '*.notkonf.run',
    '*.sub.notkonf.run',
    '*.konf.run.example.com',
    '*.xn--knf-sna.run',
    '*.example.com',
  ])('leaves the wildcard %j to its own zone', async (entry) => {
    expect(await findUnallocatedPlatformDomains(OURS, [entry])).toEqual([])
  })

  it('reserves a platform wildcard whatever its record says', async () => {
    seed('*.konf.run')
    seed('kubeday.konf.run')
    expect(
      await findUnallocatedPlatformDomains(OURS, [
        'kubeday.konf.run',
        '*.konf.run',
      ]),
    ).toEqual(['*.konf.run'])
  })

  it('keeps a reserved wildcard the conference already holds, and only that', async () => {
    expect(
      await findUnallocatedPlatformDomains(
        OURS,
        ['*.konf.run', '*.foo.konf.run', 'rival.konf.run'],
        ['*.KONF.run', 'rival.konf.run'],
      ),
    ).toEqual(['*.foo.konf.run', 'rival.konf.run'])
  })

  it.each([
    'rival.konf.run:3000',
    'rival.konf.run.',
    'rival.konf.run.:443',
    ' RIVAL.konf.run ',
  ])('REFUSES %j, another spelling of an in-zone host', async (entry) => {
    expect(await findUnallocatedPlatformDomains(OURS, [entry])).toEqual([
      entry.trim().toLowerCase(),
    ])
  })

  it('returns every offending host, keeping the good ones', async () => {
    seed('kubeday.konf.run')
    expect(
      await findUnallocatedPlatformDomains(OURS, [
        'kubeday.konf.run',
        'cloudnativedays.no',
        'grabbed.konf.run',
        'also-grabbed.konf.run',
      ]),
    ).toEqual(['grabbed.konf.run', 'also-grabbed.konf.run'])
  })

  it('accepts everything when no platform suffix is configured', async () => {
    // Nothing is in "our zone", so nothing is ours to withhold. Claims are
    // governed entirely by DNS-TXT proof, exactly as before this feature.
    vi.stubEnv('PLATFORM_DOMAIN_SUFFIX', undefined)
    expect(
      await findUnallocatedPlatformDomains(OURS, [
        'anything.konf.run',
        '*.konf.run',
      ]),
    ).toEqual([])
  })
})

describe('findUnallocatedPlatformDomains on DOMAIN_VERIFICATION_SOURCE=d1', () => {
  const HOST = 'kubeday.konf.run'
  const row = (over: Record<string, unknown> = {}) => ({
    hostname: HOST,
    conferenceId: OURS,
    method: 'platform',
    status: 'verified',
    ...over,
  })
  const answer = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status })
  const rows = (...list: unknown[]) =>
    answer({ data: { siteDomainRecords: list } })
  const gateway = vi.fn<(url: string, init: { body: string }) => unknown>()

  beforeEach(() => {
    clearMissCache()
    gateway.mockReset()
    vi.stubGlobal('fetch', gateway)
    vi.stubEnv('DOMAIN_VERIFICATION_SOURCE', 'd1')
    vi.stubEnv('DOMAIN_VERIFICATION_D1_HOST', 'dir.example.com')
    vi.stubEnv('KONF_SITE_SIGNING_KEY', '{}')
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('accepts a host allocated in D1 that Sanity has no record of', async () => {
    gateway.mockImplementation(async () => rows(row()))
    expect(await findUnallocatedPlatformDomains(OURS, [HOST])).toEqual([])
    // Only this conference's rows are asked for, never the typed host's.
    expect(JSON.parse(gateway.mock.calls[0][1].body).variables).toEqual({
      c: OURS,
    })
  })

  it('REFUSES a host only Sanity says is allocated', async () => {
    seed(HOST)
    gateway.mockImplementation(async () => rows())
    expect(await findUnallocatedPlatformDomains(OURS, [HOST])).toEqual([HOST])
  })

  it.each([
    ['another conference', { conferenceId: THEIRS }],
    ['no conference', { conferenceId: null }],
    ['a dns-txt record', { method: 'dns-txt' }],
    ['no method', { method: null }],
    ['another host', { hostname: 'other.konf.run' }],
  ])('REFUSES on a row with %s', async (_, over) => {
    gateway.mockImplementation(async () => rows(row(over)))
    expect(await findUnallocatedPlatformDomains(OURS, [HOST])).toEqual([HOST])
  })

  it.each([
    ['an HTTP error', () => answer({}, 503)],
    ['a null list', () => answer({ data: { siteDomainRecords: null } })],
    [
      'rows alongside an error',
      () =>
        answer({
          data: { siteDomainRecords: [row()] },
          errors: [{ message: 'x' }],
        }),
    ],
    [
      'an unreachable gateway',
      () => {
        throw new TypeError('fetch failed')
      },
    ],
  ])('throws on %s, even when Sanity has the record', async (_, reply) => {
    seed(HOST)
    gateway.mockImplementation(async () => reply())
    await expect(findUnallocatedPlatformDomains(OURS, [HOST])).rejects.toThrow()
  })

  it('asks again every time, so a moved allocation is refused at once', async () => {
    gateway.mockImplementationOnce(async () => rows(row()))
    expect(await findUnallocatedPlatformDomains(OURS, [HOST])).toEqual([])
    gateway.mockImplementation(async () => rows())
    expect(await findUnallocatedPlatformDomains(OURS, [HOST])).toEqual([HOST])
  })

  it('never asks about a list without platform hosts', async () => {
    expect(
      await findUnallocatedPlatformDomains(OURS, ['cloudnativedays.no']),
    ).toEqual([])
    expect(gateway).not.toHaveBeenCalled()
  })
})

describe('syncDomainVerifications', () => {
  it('ensures every normalized claim and revokes only released hosts', async () => {
    seed('conf.example.org', { method: 'dns-txt' })
    seed('gone.example.org', { method: 'dns-txt' })
    seed('theirs.example.org', { conferenceId: THEIRS })
    await syncDomainVerifications(
      OURS,
      [' Conf.Example.ORG ', 'conf.example.org', 'second.example.org'],
      ['conf.example.org', ' Gone.Example.ORG '],
      { allocatePlatformHosts: true },
    )
    expect(ensureDomainVerification.mock.calls).toEqual([
      ['conf.example.org', OURS, { allocatePlatformHost: true }],
      ['second.example.org', OURS, { allocatePlatformHost: true }],
    ])
    expect(revokeDomainVerification.mock.calls).toEqual([
      ['gone.example.org', OURS],
    ])
  })

  it('keeps a domain mutation successful when verification storage fails', async () => {
    ensureDomainVerification.mockRejectedValueOnce(
      new Error('Sanity unavailable'),
    )
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(
      syncDomainVerifications(OURS, ['conf.example.org']),
    ).resolves.toEqual({ active: [], unchecked: false })
    expect(ensureDomainVerification.mock.calls).toEqual([
      ['conf.example.org', OURS, { allocatePlatformHost: false }],
    ])
    expect(logged.mock.calls[0][0]).toContain(
      `failed to sync records for conference ${OURS}`,
    )
    logged.mockRestore()
  })
})
