/**
 * @vitest-environment node
 *
 * MACHINE PROVISIONING API (#753) — the guard tests.
 *
 * Every assertion here is on an OBSERVABLE EFFECT: how many `organization` and
 * `conference` documents ended up in the (in-memory, atomic) content lake, and
 * which ids came back. Asserting on an error message would happily pass against
 * a broken guard that wrote the tenant anyway, so error strings are only ever
 * checked as a SECONDARY property once the write count has already been pinned.
 *
 * The Sanity fake below models the three behaviours the security design leans
 * on, so the tests exercise the real code paths rather than a stub of them:
 *   - `create` on an explicit `_id` FAILS if the document already exists
 *     (this is the idempotency compare-and-swap),
 *   - `patch(...).ifRevisionId(rev)` FAILS unless the revision is current
 *     (this is the rate limiter's CAS),
 *   - a transaction is ALL-OR-NOTHING (a failed commit rolls the store back).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { evaluate, parse } from 'groq-js'

vi.mock('next/cache', () => ({
  unstable_noStore: () => {},
  revalidateTag: vi.fn(),
}))

interface Doc extends Record<string, unknown> {
  _id: string
  _type: string
  _rev?: string
}

const docs = new Map<string, Doc>()
let revCounter = 0
const nextRev = () => `rev-${++revCounter}`

function conflict(message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode: 409 })
}

const RATE_LIMIT_TYPE = 'provisioningRateLimit'

/**
 * Store outages, injectable per test. The limiter's failure DIRECTIONS are
 * security properties (`docs/PROVISIONING_API.md`), so they have to be
 * reachable from a test rather than merely asserted in prose.
 */
let failRateLimitReads = false
let failRateLimitWrites = false

const RECEIPT_TYPE = 'provisioningRequest'
/** What the next receipt reads do, in order: miss a committed receipt, or fail. */
let receiptReads: Array<'miss' | 'down'> = []
/** Runs after the next tenant commit APPLIED; its caller then gets an error. */
let loseCommitReply: (() => void) | null = null

function insertDoc(doc: Doc): void {
  if (failRateLimitWrites && doc._type === RATE_LIMIT_TYPE) {
    throw new Error('rate-limit write unavailable')
  }
  if (docs.has(doc._id)) {
    throw conflict(`Document ${doc._id} already exists`)
  }
  docs.set(doc._id, { ...doc, _rev: nextRev() })
}

const fetchMock = vi.fn(
  async (query: string, params: Record<string, unknown> = {}) => {
    // Bucket / receipt lookup by deterministic id.
    if (query.includes('_type == $type && _id == $id')) {
      if (failRateLimitReads && params.type === RATE_LIMIT_TYPE) {
        throw new Error('rate-limit read unavailable')
      }
      if (params.type === RECEIPT_TYPE) {
        const fault = receiptReads.shift()
        if (fault === 'down') throw new Error('receipt read unavailable')
        if (fault === 'miss') return null
      }
      const doc = docs.get(params.id as string)
      return doc && doc._type === params.type ? { ...doc } : null
    }
    if (query.includes('count(*[_type == "organization"')) {
      return [...docs.values()].filter(
        (d) =>
          d._type === 'organization' &&
          ((d.slug as { current?: string } | undefined)?.current ===
            params.slug ||
            d._id === params.id),
      ).length
    }
    // The real GROQ pre-narrows; the JS predicate is the authority, so the fake
    // may safely return every claimed domain.
    if (query.includes('.domains[]')) {
      return [...docs.values()]
        .filter((d) => d._type === 'conference')
        .flatMap((d) => (d.domains as string[] | undefined) ?? [])
    }
    if (query.includes('_id in $ids].domain')) {
      return (params.ids as string[])
        .map((id) => docs.get(id))
        .filter((d) => d?._type === params.type)
        .map((d) => d!.domain)
    }
    if (query.includes('_type == "speaker"')) {
      // The match rule IS the query, so it runs for real.
      const dataset = [...docs.values()]
      return (await evaluate(parse(query), { dataset, params })).get()
    }
    throw new Error(`Unexpected query: ${query}`)
  },
)

/** Standalone patch builder (used by the rate limiter's CAS). */
function standalonePatch(id: string) {
  let expectedRev: string | undefined
  let updates: Record<string, unknown> = {}
  const chain = {
    ifRevisionId(rev: string) {
      expectedRev = rev
      return chain
    },
    set(values: Record<string, unknown>) {
      updates = { ...updates, ...values }
      return chain
    },
    async commit() {
      const doc = docs.get(id)
      if (!doc) throw conflict(`Document ${id} is gone`)
      if (failRateLimitWrites && doc._type === RATE_LIMIT_TYPE) {
        throw new Error('rate-limit write unavailable')
      }
      if (expectedRev !== undefined && doc._rev !== expectedRev) {
        throw conflict(`Revision moved on ${id}`)
      }
      docs.set(id, { ...doc, ...updates, _rev: nextRev() })
    },
  }
  return chain
}

/** In-transaction patch builder (organizer membership append). */
function transactionPatch(id: string) {
  const ops: Array<(doc: Doc) => Doc> = []
  const builder = {
    setIfMissing(values: Record<string, unknown>) {
      ops.push((doc) => ({ ...values, ...doc }))
      return builder
    },
    insert(_pos: string, _selector: string, items: unknown[]) {
      ops.push((doc) => ({
        ...doc,
        organizations: [
          ...((doc.organizations as unknown[] | undefined) ?? []),
          ...items,
        ],
      }))
      return builder
    },
  }
  return {
    builder,
    apply() {
      const doc = docs.get(id)
      if (!doc) throw conflict(`Document ${id} is gone`)
      docs.set(
        id,
        ops.reduce((acc, op) => op(acc), doc as Doc),
      )
    },
  }
}

function makeTransaction() {
  const staged: Array<() => void> = []
  const tx = {
    create(doc: Doc) {
      staged.push(() => insertDoc(doc))
      return tx
    },
    patch(id: string, fn: (p: unknown) => unknown) {
      const rec = transactionPatch(id)
      fn(rec.builder)
      staged.push(() => rec.apply())
      return tx
    },
    async commit() {
      // ALL-OR-NOTHING: snapshot, apply, restore on any failure.
      const snapshot = new Map(docs)
      try {
        for (const op of staged) op()
      } catch (error) {
        docs.clear()
        for (const [id, doc] of snapshot) docs.set(id, doc)
        throw error
      }
      if (loseCommitReply && docs.size > snapshot.size) {
        const after = loseCommitReply
        loseCommitReply = null
        after()
        throw new Error('commit reply lost')
      }
      return {}
    },
  }
  return tx
}

vi.mock('@/lib/sanity/client', () => ({
  clientReadUncached: {
    fetch: (query: string, params?: Record<string, unknown>) =>
      fetchMock(query, params ?? {}),
  },
  clientReadCached: { fetch: vi.fn() },
  clientWrite: {
    transaction: () => makeTransaction(),
    create: async (doc: Doc) => {
      insertDoc(doc)
      return doc
    },
    patch: (id: string) => standalonePatch(id),
    delete: async () => ({ results: [] }),
  },
}))

const syncDomainVerificationsMock = vi.fn(async () => {})
const getDomainVerificationMock = vi.fn(async () => null)
const { deriveMock } = vi.hoisted(() => ({ deriveMock: vi.fn() }))
// The record-writing half is faked (its own suite owns it), but the ADDRESS
// DERIVATION is the real thing: what host this endpoint mints for a slug is a
// property of the endpoint, and a stubbed derivation would prove nothing.
vi.mock('@/lib/domain-verification', async () => {
  const platform = await vi.importActual<
    typeof import('@/lib/domain-verification/platform')
  >('@/lib/domain-verification/platform')
  return {
    syncDomainVerifications: (...args: unknown[]) =>
      syncDomainVerificationsMock(...(args as [])),
    getDomainVerification: (...args: unknown[]) =>
      getDomainVerificationMock(...(args as [])),
    toDomainVerificationView: (hostname: string) => ({
      hostname,
      status: 'pending',
    }),
    findUnallocatedPlatformDomains: async (): Promise<string[]> => [],
    derivePlatformHosts: deriveMock.mockImplementation(
      platform.derivePlatformHosts,
    ),
    shouldTakeLatestHost: platform.shouldTakeLatestHost,
    PLATFORM_DOMAIN_NOT_ALLOCATED: platform.PLATFORM_DOMAIN_NOT_ALLOCATED,
  }
})

import { revalidateTag } from 'next/cache'
import { conferenceTag, domainTag } from '@/lib/cache/tags'
import { POST } from './route'

const ENDPOINT = 'https://konf.app/api/provisioning/organizations'

/** 40 chars — comfortably over the 32-char floor. */
const TOKEN = 'prov_live_5f3c1a9e77b4d206c8ae13f0b95d7e42'
const KEY = 'idem-0123456789abcdef'

function body(overrides: Record<string, unknown> = {}) {
  return {
    organization: {
      name: 'Cloud Native Oslo',
      slug: 'cloud-native-oslo',
      contactEmail: 'hello@cno.no',
    },
    conference: {
      title: 'Cloud Native Days Oslo 2027',
      city: 'Oslo',
      country: 'Norway',
      startDate: '2027-06-01',
      endDate: '2027-06-02',
    },
    organizer: { name: 'Kari Nordmann', email: 'Kari@CNO.no' },
    domains: ['oslo.cloudnativedays.no'],
    ...overrides,
  }
}

function request({
  token = TOKEN as string | null,
  key = KEY as string | null,
  payload = body() as unknown,
  raw,
  ip = '203.0.113.7' as string | null,
}: {
  token?: string | null
  key?: string | null
  payload?: unknown
  raw?: string
  /** `null` sends NO proxy headers at all — the header-stripping attacker. */
  ip?: string | null
} = {}) {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
  }
  if (ip !== null) headers['x-forwarded-for'] = ip
  if (token !== null) headers.authorization = `Bearer ${token}`
  if (key !== null) headers['idempotency-key'] = key
  return new Request(ENDPOINT, {
    method: 'POST',
    headers,
    body: raw ?? JSON.stringify(payload),
  }) as unknown as Parameters<typeof POST>[0]
}

const ofType = (type: string) =>
  [...docs.values()].filter((d) => d._type === type)

let warnSpy: ReturnType<typeof vi.spyOn>
let errorSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  vi.clearAllMocks()
  syncDomainVerificationsMock.mockImplementation(async () => {})
  getDomainVerificationMock.mockImplementation(async () => null)
  docs.clear()
  revCounter = 0
  failRateLimitReads = false
  failRateLimitWrites = false
  receiptReads = []
  loseCommitReply = null
  process.env.AUTH_SECRET = 'test-auth-secret'
  process.env.PROVISIONING_API_TOKEN = TOKEN
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  delete process.env.PROVISIONING_API_TOKEN
  vi.unstubAllEnvs()
  warnSpy.mockRestore()
  errorSpy.mockRestore()
})

// ───────────────────────────────────────────────────────────────────────────
// 1. FAIL CLOSED ON MISCONFIGURATION
// ───────────────────────────────────────────────────────────────────────────

describe('provisioning API — an unconfigured secret closes the endpoint', () => {
  it.each([
    ['unset', undefined],
    ['empty', ''],
    ['whitespace only', '   \n'],
  ])(
    'refuses a request when PROVISIONING_API_TOKEN is %s, and writes NOTHING',
    async (_label, value) => {
      if (value === undefined) delete process.env.PROVISIONING_API_TOKEN
      else process.env.PROVISIONING_API_TOKEN = value

      const res = await POST(request({ token: TOKEN }))

      // THE assertion that a permissive guard cannot survive: no tenant exists.
      expect(ofType('organization')).toHaveLength(0)
      expect(ofType('conference')).toHaveLength(0)
      expect(ofType('speaker')).toHaveLength(0)
      expect(res.status).toBe(401)
    },
  )

  it('refuses even a caller presenting the SAME empty string as the unset secret', async () => {
    process.env.PROVISIONING_API_TOKEN = ''
    const res = await POST(request({ token: '' }))
    expect(ofType('organization')).toHaveLength(0)
    expect(res.status).toBe(401)
  })

  it('refuses a secret shorter than the 32-character floor, even when presented exactly', async () => {
    process.env.PROVISIONING_API_TOKEN = 'short-secret'
    const res = await POST(request({ token: 'short-secret' }))
    expect(ofType('organization')).toHaveLength(0)
    expect(res.status).toBe(401)
  })

  it('refuses a request with no Authorization header at all', async () => {
    const res = await POST(request({ token: null }))
    expect(ofType('organization')).toHaveLength(0)
    expect(res.status).toBe(401)
  })
})

// ───────────────────────────────────────────────────────────────────────────
// 2. WRONG TOKEN — REFUSED AND OPAQUE
// ───────────────────────────────────────────────────────────────────────────

describe('provisioning API — a wrong token is refused opaquely', () => {
  it('writes nothing and returns the bare 401 body', async () => {
    const res = await POST(
      request({ token: 'prov_live_0000000000000000000000000000000000000000' }),
    )
    expect(ofType('organization')).toHaveLength(0)
    expect(res.status).toBe(401)
    await expect(res.json()).resolves.toEqual({ error: 'unauthorized' })
  })

  it.each([
    ['a token that is a PREFIX of the real one', TOKEN.slice(0, 20)],
    ['a token that EXTENDS the real one', `${TOKEN}x`],
    ['a case-flipped token', TOKEN.toUpperCase()],
  ])('refuses %s', async (_label, token) => {
    const res = await POST(request({ token }))
    expect(ofType('organization')).toHaveLength(0)
    expect(res.status).toBe(401)
  })

  it('refuses a non-bearer scheme carrying the correct secret', async () => {
    const res = await POST(
      new Request(ENDPOINT, {
        method: 'POST',
        headers: {
          authorization: `Basic ${TOKEN}`,
          'idempotency-key': KEY,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body()),
      }) as unknown as Parameters<typeof POST>[0],
    )
    expect(ofType('organization')).toHaveLength(0)
    expect(res.status).toBe(401)
  })

  it('accepts a lowercase "bearer" scheme (RFC 7235 is case-insensitive)', async () => {
    const res = await POST(
      new Request(ENDPOINT, {
        method: 'POST',
        headers: {
          authorization: `bearer ${TOKEN}`,
          'idempotency-key': KEY,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body()),
      }) as unknown as Parameters<typeof POST>[0],
    )
    expect(res.status).toBe(201)
    expect(ofType('organization')).toHaveLength(1)
  })

  it('tells an unauthenticated prober NOTHING about which slugs exist', async () => {
    // Provision for real, then probe the same slug with a bad token: the
    // response must be byte-identical to probing a slug that does not exist,
    // and identical to the unconfigured-endpoint response.
    expect((await POST(request())).status).toBe(201)

    const takenProbe = await POST(
      request({
        token: 'wrong-but-long-enough-token-value-here-1',
        key: 'k2-0123456789abcdef',
      }),
    )
    const freeProbe = await POST(
      request({
        token: 'wrong-but-long-enough-token-value-here-1',
        key: 'k3-0123456789abcdef',
        payload: body({
          organization: {
            name: 'Nothing Here',
            slug: 'definitely-not-taken',
            contactEmail: 'a@b.no',
          },
        }),
      }),
    )

    expect(takenProbe.status).toBe(freeProbe.status)
    await expect(takenProbe.json()).resolves.toEqual(await freeProbe.json())
    expect(ofType('organization')).toHaveLength(1)
  })

  it('never echoes the presented or configured token in the response or the logs', async () => {
    const presented = 'prov_live_secret_guess_that_must_never_be_logged'
    const res = await POST(request({ token: presented }))
    const text = await res.text()

    expect(text).not.toContain(presented)
    expect(text).not.toContain(TOKEN)

    const logged = [...warnSpy.mock.calls, ...errorSpy.mock.calls]
      .flat()
      .map((arg) => String(arg))
      .join(' ')
    expect(logged).not.toContain(presented)
    expect(logged).not.toContain(TOKEN)
  })
})

// ───────────────────────────────────────────────────────────────────────────
// 3. THE HAPPY PATH — EXACTLY ONE TENANT
// ───────────────────────────────────────────────────────────────────────────

describe('provisioning API — a correct token creates exactly one tenant', () => {
  it('writes one organization, one conference and one organizer, and returns their ids', async () => {
    const res = await POST(request())
    expect(res.status).toBe(201)

    const orgs = ofType('organization')
    const confs = ofType('conference')
    const speakers = ofType('speaker')
    expect(orgs).toHaveLength(1)
    expect(confs).toHaveLength(1)
    expect(speakers).toHaveLength(1)

    const payload = await res.json()
    expect(payload).toMatchObject({
      organizationId: orgs[0]._id,
      conferenceId: confs[0]._id,
      speakerId: speakers[0]._id,
      speakerCreated: true,
      replayed: false,
    })
    expect(payload.challenges).toEqual([
      { hostname: 'oslo.cloudnativedays.no', status: 'pending' },
    ])

    // Reused defaults from the SHARED transaction, not a second implementation.
    expect(confs[0]).toMatchObject({
      visibility: 'unlisted',
      registrationEnabled: false,
      organization: { _ref: orgs[0]._id },
      domains: ['oslo.cloudnativedays.no'],
    })
    expect(speakers[0]).toMatchObject({ email: 'kari@cno.no' })
    // The bearer-authenticated provisioning path IS the platform's allocation
    // authority, so it is the one caller allowed to grant a subdomain of the
    // platform's own zone (#683).
    expect(syncDomainVerificationsMock).toHaveBeenCalledWith(
      confs[0]._id,
      ['oslo.cloudnativedays.no'],
      [],
      { allocatePlatformHosts: true },
    )
  })

  it('still reports the committed ids when the POST-COMMIT domain reads fail', async () => {
    // The verification records are minted AFTER the transaction. If that step
    // could throw, a tenant that really exists would be reported as a 500 —
    // and the receipt's replay path would report 500 forever, so the caller
    // could never learn the ids of the tenant it already created.
    syncDomainVerificationsMock.mockRejectedValueOnce(new Error('sanity down'))
    getDomainVerificationMock.mockRejectedValue(new Error('sanity down'))

    const res = await POST(request())

    expect(ofType('organization')).toHaveLength(1)
    expect(res.status).toBe(201)
    const payload = await res.json()
    expect(payload.organizationId).toBe(ofType('organization')[0]._id)
    expect(payload.challenges).toEqual([
      { hostname: 'oslo.cloudnativedays.no', status: 'pending' },
    ])
  })

  it('patches a matching existing speaker instead of minting a duplicate account', async () => {
    docs.set('sp-existing', {
      _id: 'sp-existing',
      _type: 'speaker',
      name: 'Kari Nordmann',
      email: 'kari@cno.no',
    })

    const res = await POST(request())
    expect(res.status).toBe(201)
    expect(ofType('speaker')).toHaveLength(1)
    await expect(res.json()).resolves.toMatchObject({
      speakerId: 'sp-existing',
      speakerCreated: false,
    })
  })
})

// ───────────────────────────────────────────────────────────────────────────
// 4. REPLAY
// ───────────────────────────────────────────────────────────────────────────

describe('provisioning API — a replayed request never creates a second tenant', () => {
  it('returns the ORIGINAL ids and leaves the document count unchanged', async () => {
    const first = await POST(request())
    expect(first.status).toBe(201)
    const firstBody = await first.json()
    expect(ofType('organization')).toHaveLength(1)

    const second = await POST(request())

    expect(ofType('organization')).toHaveLength(1)
    expect(ofType('conference')).toHaveLength(1)
    expect(ofType('speaker')).toHaveLength(1)
    expect(second.status).toBe(200)
    await expect(second.json()).resolves.toMatchObject({
      organizationId: firstBody.organizationId,
      conferenceId: firstBody.conferenceId,
      speakerId: firstBody.speakerId,
      replayed: true,
    })
  })

  it.each([
    [
      'slug',
      {
        organization: {
          name: 'Totally Different',
          slug: 'totally-different',
          contactEmail: 'x@y.no',
        },
      },
    ],
    [
      'conference title only',
      {
        conference: {
          title: 'Another Title',
          city: 'Oslo',
          country: 'Norway',
        },
      },
    ],
  ])(
    'refuses a used key with a different body (%s): 409, nothing created',
    async (_, over) => {
      await POST(request())
      const res = await POST(request({ payload: body(over) }))
      expect(res.status).toBe(409)
      await expect(res.json()).resolves.toEqual({
        error: 'conflict',
        code: 'idempotency_conflict',
      })
      expect(ofType('organization')).toHaveLength(1)
      expect(ofType('conference')).toHaveLength(1)
      expect(ofType('organization')[0].name).toBe('Cloud Native Oslo')
    },
  )

  it('creates exactly one tenant when two identical requests race', async () => {
    const [a, b] = await Promise.all([POST(request()), POST(request())])

    expect(ofType('organization')).toHaveLength(1)
    expect(ofType('conference')).toHaveLength(1)
    const bodies = await Promise.all([a.json(), b.json()])
    expect(bodies[0].organizationId).toBe(bodies[1].organizationId)
    expect(new Set([a.status, b.status])).toEqual(new Set([201, 200]))
  })

  it('creates ONE tenant when two DIFFERENT keys race for the same slug (#777)', async () => {
    const [a, b] = await Promise.all([
      POST(request()),
      POST(request({ key: 'a-racing-second-key-0123456789' })),
    ])

    expect(ofType('organization')).toHaveLength(1)
    expect(ofType('organization')[0]._id).toBe('organization.cloud-native-oslo')
    expect(ofType('conference')).toHaveLength(1)
    expect(new Set([a.status, b.status])).toEqual(new Set([201, 409]))
    const loser = a.status === 409 ? a : b
    await expect(loser.json()).resolves.toMatchObject({ code: 'slug_taken' })
  })

  it('creates ONE tenant when two DIFFERENT slugs race for the same custom domain (#777)', async () => {
    const [a, b] = await Promise.all([
      POST(request()),
      POST(
        request({
          key: 'a-racing-second-key-0123456789',
          payload: body({
            organization: {
              name: 'Other',
              slug: 'other-org',
              contactEmail: 'a@b.no',
            },
          }),
        }),
      ),
    ])

    expect(ofType('organization')).toHaveLength(1)
    expect(ofType('conference')).toHaveLength(1)
    expect(new Set([a.status, b.status])).toEqual(new Set([201, 409]))
    const loser = a.status === 409 ? a : b
    await expect(loser.json()).resolves.toMatchObject({
      code: 'domain_claimed',
      domains: ['oslo.cloudnativedays.no'],
    })
  })

  it('reports a live domain lock whose conference is gone as domain_claimed, not a 500 (#777)', async () => {
    await POST(request())
    for (const d of ofType('conference')) docs.delete(d._id)
    for (const d of ofType('organization')) docs.delete(d._id)

    const res = await POST(
      request({
        key: 'a-later-second-key-0123456789',
        payload: body({
          organization: {
            name: 'Other',
            slug: 'other-org',
            contactEmail: 'a@b.no',
          },
        }),
      }),
    )

    expect(ofType('organization')).toHaveLength(0)
    expect(res.status).toBe(409)
    await expect(res.json()).resolves.toMatchObject({
      code: 'domain_claimed',
      domains: ['oslo.cloudnativedays.no'],
    })
  })

  it('lets a DIFFERENT key through — idempotency must not become a global lock', async () => {
    await POST(request())
    const res = await POST(
      request({
        key: 'a-second-key-0123456789',
        payload: body({
          organization: {
            name: 'Cloud Native Bergen',
            slug: 'cloud-native-bergen',
            contactEmail: 'hei@cnb.no',
          },
          domains: ['bergen.cloudnativedays.no'],
        }),
      }),
    )
    expect(res.status).toBe(201)
    expect(ofType('organization')).toHaveLength(2)
  })

  it('requires an idempotency key, and writes nothing without one', async () => {
    const res = await POST(request({ key: null }))
    expect(ofType('organization')).toHaveLength(0)
    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toMatchObject({
      code: 'idempotency_key_required',
    })
  })

  it('rejects a too-short idempotency key (a guessable key is not replay protection)', async () => {
    const res = await POST(request({ key: 'short' }))
    expect(ofType('organization')).toHaveLength(0)
    expect(res.status).toBe(400)
  })
})

// ───────────────────────────────────────────────────────────────────────────
// 4b. A REFUSAL IS DEFINITE
// ───────────────────────────────────────────────────────────────────────────

describe('provisioning API — a committed key is never answered with a refusal', () => {
  const remove = (...types: string[]) => {
    for (const d of [...docs.values()])
      if (types.includes(d._type)) docs.delete(d._id)
  }
  const expectReplay = async (res: Response) => {
    expect(await res.json()).toMatchObject({
      organizationId: 'organization.cloud-native-oslo',
      replayed: true,
    })
    expect(res.status).toBe(200)
  }

  // The first read misses the receipt because the commit lands just after it.
  // Each row leaves only the named check to refuse.
  it.each<[string, () => void]>([
    [
      'reserved_slug',
      () => deriveMock.mockReturnValueOnce({ ok: false, reason: 'reserved' }),
    ],
    ['no_host_available', () => vi.stubEnv('PLATFORM_DOMAIN_SUFFIX', '')],
    ['slug_taken', () => {}],
    ['platform_host_taken', () => remove('organization')],
    [
      'ambiguous_organizer',
      () => {
        remove('organization', 'conference')
        docs.set('sp-b', {
          _id: 'sp-b',
          _type: 'speaker',
          email: 'kari@cno.no',
        })
      },
    ],
  ])('replays instead of %s before the commit', async (_, arrange) => {
    vi.stubEnv('PLATFORM_DOMAIN_SUFFIX', 'konf.run')
    const payload = body({ domains: [] })
    expect((await POST(request({ payload }))).status).toBe(201)
    arrange()
    receiptReads = ['miss']
    await expectReplay(await POST(request({ payload })))
  })

  it.each<[string, string[]]>([
    ['slug_taken', []],
    ['domain_claimed', ['organization']],
    ['domain_claimed from a lock', ['organization', 'conference']],
    ['commit_failed', ['organization', 'conference', 'provisioningDomainLock']],
  ])(
    'replays instead of %s when the commit reply is lost',
    async (_, removed) => {
      loseCommitReply = () => remove(...removed)
      await expectReplay(await POST(request()))
    },
  )

  it('answers 500, not a conflict, when the receipt cannot be read again', async () => {
    await POST(request())
    receiptReads = ['miss', 'down']
    expect((await POST(request())).status).toBe(500)
  })

  it('answers 500, not a conflict, when the commit reply and the receipt read are both lost', async () => {
    loseCommitReply = () => {
      receiptReads = ['down']
    }
    expect((await POST(request())).status).toBe(500)
    // The same key still finds the one tenant.
    await expectReplay(await POST(request()))
    expect(ofType('organization')).toHaveLength(1)
  })

  it('logs why the commit failed when the receipt read fails as well', async () => {
    loseCommitReply = () => {
      remove('organization', 'conference', 'provisioningDomainLock')
      receiptReads = ['down']
    }
    expect((await POST(request())).status).toBe(500)
    expect(errorSpy.mock.calls.flat().map(String)).toContain(
      'Error: commit reply lost',
    )
  })

  it('still refuses a different key for the same slug', async () => {
    await POST(request())
    const res = await POST(request({ key: 'another-key-0123456789' }))
    expect(res.status).toBe(409)
    await expect(res.json()).resolves.toMatchObject({ code: 'slug_taken' })
  })
})

describe('provisioning API — the new tenant is visible at once', () => {
  const expired = () =>
    vi
      .mocked(revalidateTag)
      .mock.calls.filter(
        ([, profile]) =>
          (profile as { expire?: number } | undefined)?.expire === 0,
      )
      .map(([tag]) => tag)
      .sort()
  const tags = () =>
    [
      domainTag('oslo.cloudnativedays.no'),
      conferenceTag(ofType('conference')[0]._id),
    ].sort()

  it('expires its own hosts when it is created', async () => {
    await POST(request())
    expect(expired()).toEqual(tags())
  })

  it('expires them again on a replay, whose first attempt may have died', async () => {
    await POST(request())
    vi.mocked(revalidateTag).mockClear()
    await POST(request())
    expect(expired()).toEqual(tags())
  })

  it('replays a receipt written before receipts listed domains', async () => {
    await POST(request())
    const [receipt] = ofType(RECEIPT_TYPE)
    docs.set(receipt._id, { ...receipt, domains: undefined })
    const res = await POST(request())
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toMatchObject({ replayed: true })
  })
})

describe('provisioning API — who the organizer email names', () => {
  it('does not bind a speaker who holds the address by ticket grant only', async () => {
    docs.set('sp-other', {
      _id: 'sp-other',
      _type: 'speaker',
      name: 'Other',
      email: 'other@example.com',
      knownEmails: ['other@example.com', 'kari@cno.no'],
      ticketEmailGrants: [{ email: 'kari@cno.no' }],
    })
    const res = await POST(request())
    expect((await res.json()).speakerId).not.toBe('sp-other')
    expect(docs.get('sp-other')?.organizations).toBeUndefined()
    expect(res.status).toBe(201)
  })

  it('refuses a signed-in speaker matched on the display email alone', async () => {
    docs.set('sp-legacy', {
      _id: 'sp-legacy',
      _type: 'speaker',
      name: 'Legacy',
      email: 'kari@cno.no',
      providers: ['github:1'],
    })
    const res = await POST(request())
    expect(ofType('organization')).toHaveLength(0)
    await expect(res.json()).resolves.toMatchObject({
      code: 'ambiguous_organizer',
    })
  })

  it('never records the address as proven, whatever the body claims', async () => {
    const res = await POST(
      request({
        payload: body({
          organizer: {
            name: 'Kari Nordmann',
            email: 'kari@cno.no',
            emailVerified: true,
          },
        }),
      }),
    )
    expect(res.status).toBe(201)
    expect(Object.keys(ofType('speaker')[0])).not.toContain('knownEmails')
  })
})

// ───────────────────────────────────────────────────────────────────────────
// 5. INPUT VALIDATION — BEFORE ANY WRITE
// ───────────────────────────────────────────────────────────────────────────

describe('provisioning API — malformed input is rejected before any write', () => {
  it.each([
    ['a body that is not JSON at all', { raw: 'not json {' }],
    ['a body that is not an object', { payload: 'nope' }],
    [
      'a missing organization block',
      { payload: body({ organization: undefined }) },
    ],
    [
      'an invalid organizer email',
      { payload: body({ organizer: { name: 'K', email: 'not-an-email' } }) },
    ],
    [
      'an illegal org slug',
      {
        payload: body({
          organization: {
            name: 'X',
            slug: '-Not A Slug-',
            contactEmail: 'a@b.no',
          },
        }),
      },
    ],
    [
      'a non-hostname domain',
      { payload: body({ domains: ['https://x.no/a'] }) },
    ],
    [
      'duplicate domains',
      { payload: body({ domains: ['a.example.com', 'a.example.com'] }) },
    ],
    [
      'a lone start date',
      {
        payload: body({
          conference: {
            title: 'T',
            city: 'C',
            country: 'N',
            startDate: '2027-06-01',
          },
        }),
      },
    ],
    [
      'an end date before the start date',
      {
        payload: body({
          conference: {
            title: 'T',
            city: 'C',
            country: 'N',
            startDate: '2027-06-02',
            endDate: '2027-06-01',
          },
        }),
      },
    ],
  ])('rejects %s with 400 and writes nothing', async (_label, overrides) => {
    const res = await POST(request(overrides))
    expect(ofType('organization')).toHaveLength(0)
    expect(ofType('conference')).toHaveLength(0)
    expect(res.status).toBe(400)
  })

  it('validates BEFORE authenticating nothing — an unauthenticated malformed body still 401s', async () => {
    // Order matters: authentication comes first, so a prober cannot use schema
    // errors to map the payload shape.
    const res = await POST(
      request({ token: 'wrong-token-value-of-adequate-length!!', raw: '{' }),
    )
    expect(res.status).toBe(401)
  })
})

// ───────────────────────────────────────────────────────────────────────────
// 5b. THE TENANT'S ADDRESS
//
// This is the self-service caller: it sends no `domains`, so without a minted
// host the tenant it creates is served by nothing and reachable by nobody.
// ───────────────────────────────────────────────────────────────────────────

describe('provisioning API — the tenant comes out reachable', () => {
  const BARE = 'cloud-native-oslo.konf.run'
  const DATED = 'cloud-native-oslo-2027.konf.run'
  const MINTED = [BARE, DATED]

  /** The self-service payload: no `domains` key at all. */
  const selfService = () =>
    body({
      domains: [] as string[],
    })

  it('claims BOTH minted hosts for a caller that sends no domains', async () => {
    vi.stubEnv('PLATFORM_DOMAIN_SUFFIX', 'konf.run')
    const res = await POST(request({ payload: selfService() }))

    expect(res.status).toBe(201)
    const conferences = ofType('conference')
    expect(conferences).toHaveLength(1)
    expect(conferences[0].domains).toEqual(MINTED)
  })

  it('hands both minted hosts to the platform ALLOCATION call for that conference', async () => {
    vi.stubEnv('PLATFORM_DOMAIN_SUFFIX', 'konf.run')
    await POST(request({ payload: selfService() }))

    const conferenceId = ofType('conference')[0]._id
    expect(syncDomainVerificationsMock).toHaveBeenCalledWith(
      conferenceId,
      MINTED,
      [],
      { allocatePlatformHosts: true },
    )
  })

  it('claims the minted hosts in ADDITION to a caller-supplied domain', async () => {
    vi.stubEnv('PLATFORM_DOMAIN_SUFFIX', 'konf.run')
    await POST(request())
    expect(ofType('conference')[0].domains).toEqual([
      ...MINTED,
      'oslo.cloudnativedays.no',
    ])
  })

  it('refuses with a 409 when another conference already holds the minted host', async () => {
    vi.stubEnv('PLATFORM_DOMAIN_SUFFIX', 'konf.run')
    docs.set('conference-incumbent', {
      _id: 'conference-incumbent',
      _type: 'conference',
      domains: [BARE],
    })
    const res = await POST(request({ payload: selfService() }))

    expect(ofType('organization')).toHaveLength(0)
    expect(ofType('conference')).toHaveLength(1) // only the incumbent
    expect(res.status).toBe(409)
    await expect(res.json()).resolves.toMatchObject({
      code: 'platform_host_taken',
      host: BARE,
    })
  })

  it('writes NOTHING when no suffix is configured and the caller named no domain', async () => {
    vi.stubEnv('PLATFORM_DOMAIN_SUFFIX', '')
    const res = await POST(request({ payload: selfService() }))

    // The ghost tenant: an org + conference at no address, reported as success.
    expect(ofType('organization')).toHaveLength(0)
    expect(ofType('conference')).toHaveLength(0)
    expect(ofType('speaker')).toHaveLength(0)
    expect(res.status).toBe(500)
    await expect(res.json()).resolves.toMatchObject({
      code: 'platform_domain_unconfigured',
    })
  })
})

// ───────────────────────────────────────────────────────────────────────────
// 6. CONFLICTS AND ABUSE CONTROL
// ───────────────────────────────────────────────────────────────────────────

describe('provisioning API — conflicts and limits', () => {
  it('refuses a slug another organization already holds, without writing a second one', async () => {
    await POST(request())
    const res = await POST(request({ key: 'another-key-0123456789' }))
    expect(ofType('organization')).toHaveLength(1)
    expect(res.status).toBe(409)
    await expect(res.json()).resolves.toMatchObject({ code: 'slug_taken' })
  })

  it('refuses a slug whose derived id an organization renamed away still holds', async () => {
    docs.set('organization.cloud-native-oslo', {
      _id: 'organization.cloud-native-oslo',
      _type: 'organization',
      slug: { current: 'renamed-away' },
    })
    const res = await POST(request())
    expect(ofType('organization')).toHaveLength(1)
    expect(res.status).toBe(409)
    await expect(res.json()).resolves.toMatchObject({ code: 'slug_taken' })
  })

  it('refuses a domain an existing conference already claims', async () => {
    await POST(request())
    const res = await POST(
      request({
        key: 'domain-clash-key-0123456789',
        payload: body({
          organization: {
            name: 'Other',
            slug: 'other-org',
            contactEmail: 'a@b.no',
          },
        }),
      }),
    )
    expect(ofType('organization')).toHaveLength(1)
    expect(res.status).toBe(409)
    await expect(res.json()).resolves.toMatchObject({ code: 'domain_claimed' })
  })

  it('refuses an organizer email matching several speaker accounts', async () => {
    docs.set('sp-a', {
      _id: 'sp-a',
      _type: 'speaker',
      email: 'kari@cno.no',
      name: 'A',
    })
    docs.set('sp-b', {
      _id: 'sp-b',
      _type: 'speaker',
      email: 'kari@cno.no',
      name: 'B',
    })
    const res = await POST(request())
    expect(ofType('organization')).toHaveLength(0)
    expect(res.status).toBe(409)
    await expect(res.json()).resolves.toMatchObject({
      code: 'ambiguous_organizer',
    })
  })

  it('meters UNAUTHENTICATED attempts, so the shared secret cannot be ground down for free', async () => {
    const statuses: number[] = []
    for (let i = 0; i < 12; i++) {
      const res = await POST(
        request({ token: `guess-number-${i}-padded-to-length-abcdefgh` }),
      )
      statuses.push(res.status)
    }
    // The attempt bucket allows 10 per minute; the rest are refused before the
    // token is even compared.
    expect(statuses.filter((s) => s === 429).length).toBeGreaterThan(0)
    expect(ofType('organization')).toHaveLength(0)
  })

  it('fails CLOSED when the limiter cannot bucket (no AUTH_SECRET)', async () => {
    const saved = process.env.AUTH_SECRET
    delete process.env.AUTH_SECRET
    try {
      const res = await POST(request())
      expect(ofType('organization')).toHaveLength(0)
      expect(res.status).toBe(429)
    } finally {
      process.env.AUTH_SECRET = saved
    }
  })
})

// ───────────────────────────────────────────────────────────────────────────
// 7. THE LIMITER'S FAILURE DIRECTIONS AND ITS UNROTATABLE SUBJECT
//
// These four properties are DOCUMENTED security guarantees
// (`docs/PROVISIONING_API.md`), and each of them is invisible in the happy
// path — a refactor could delete any one of them and every other test in this
// file would still pass. They are pinned here, on document counts.
// ───────────────────────────────────────────────────────────────────────────

describe('provisioning API — the abuse control cannot be evaded or outaged away', () => {
  it('fails CLOSED when the limiter cannot READ its bucket (unlike the sign-in limiter, which fails open)', async () => {
    // The sign-in limiter guards a convenience, so a store outage there must
    // not lock everybody out. This one guards tenant creation, where refusing a
    // rare privileged write during an outage costs a retry and nothing else.
    failRateLimitReads = true

    const res = await POST(request())

    expect(ofType('organization')).toHaveLength(0)
    expect(ofType('conference')).toHaveLength(0)
    expect(res.status).toBe(429)
  })

  it('fails CLOSED when the limiter cannot PERSIST a hit (an unrecorded bucket is not a limit)', async () => {
    failRateLimitWrites = true

    const res = await POST(request())

    expect(ofType('organization')).toHaveLength(0)
    expect(ofType('conference')).toHaveLength(0)
    expect(res.status).toBe(429)
  })

  it('still meters a caller that sends NO proxy headers at all', async () => {
    // Stripping `x-forwarded-for` must not buy a free, unmetered brute-force:
    // a subject-less caller is charged a shared bucket rather than skipped.
    const statuses: number[] = []
    for (let i = 0; i < 13; i++) {
      const res = await POST(
        request({
          ip: null,
          token: `headerless-guess-${i}-padded-out-abcdefgh`,
        }),
      )
      statuses.push(res.status)
    }

    // The bucket must actually EXIST — a skipped limit writes nothing at all.
    const attemptBuckets = ofType(RATE_LIMIT_TYPE).filter(
      (d) => d.scope === 'attempt',
    )
    expect(attemptBuckets).toHaveLength(1)
    expect(statuses.filter((s) => s === 429).length).toBe(3)
    expect(ofType('organization')).toHaveLength(0)
  })

  it('caps creation GLOBALLY — rotating the client IP does not buy more tenants', async () => {
    // The creation bucket is deliberately keyed on nothing the caller controls.
    // If it were per-IP, this loop would mint eight tenants from one leaked
    // secret simply by varying a spoofable header.
    const statuses: number[] = []
    for (let i = 0; i < 8; i++) {
      const res = await POST(
        request({
          ip: `198.51.100.${i + 1}`,
          key: `rotating-caller-key-${i}-abcdef`,
          payload: body({
            organization: {
              name: `Tenant ${i}`,
              slug: `rotating-tenant-${i}`,
              contactEmail: `hei${i}@example.no`,
            },
            domains: [`t${i}.cloudnativedays.no`],
          }),
        }),
      )
      statuses.push(res.status)
    }

    // The global creation cap is 5/minute: exactly five tenants exist.
    expect(ofType('organization')).toHaveLength(5)
    expect(ofType('conference')).toHaveLength(5)
    expect(statuses.filter((s) => s === 201)).toHaveLength(5)
    expect(statuses.filter((s) => s === 429)).toHaveLength(3)
  })
})
