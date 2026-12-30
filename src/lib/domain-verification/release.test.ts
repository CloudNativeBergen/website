import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

/**
 * #2312: what a removed host leaves behind in BOTH stores. Only the edges are
 * faked: Sanity is a map of documents, and the gateway is a map of D1 rows with
 * the row conditions of tenant-directory's `mirrorDomain`. The assertions are
 * on the row the site's readers see afterwards.
 */

type Doc = Record<string, unknown> & { status?: string }
type Row = {
  hostname: string
  conferenceId: string
  method: string | null
  status: string
  claimed?: boolean
} & Record<string, unknown>

const OURS = 'conference-1'
const THEIRS = 'conference-2'
const MAIN = 'main.konf.run'
const HOST = 'old.konf.run'

const docs = new Map<string, Doc>()
/** `domains[]` of every conference, as Sanity has it after the save. */
const lists = new Map<string, string[]>()
const rows = new Map<string, Row>()
/** Hosts the gateway was called from, per mirrored host. */
const calls: { from: string; hostname: string; status: string }[] = []
const readFails = vi.fn(() => false)
const writeFails = vi.fn<(key: string) => boolean>(() => false)
const claimsFail = vi.fn(() => false)
const patchFails = vi.fn<(key: string) => boolean>(() => false)

vi.mock('@/lib/sanity/client', () => ({
  clientReadUncached: {
    fetch: async (q: string, p: Record<string, unknown>) => {
      if (q.includes('.domains[]')) {
        if (claimsFail()) throw new Error('sanity down')
        const mine = p.excludeIds as string[]
        return [...lists].flatMap(([id, d]) => (mine.includes(id) ? [] : d))
      }
      if (q.includes('conference._ref == $conferenceId'))
        return [...docs.values()].filter(
          (d) => d.conferenceId === p.conferenceId,
        )
      const doc = docs.get(p.id as string)
      if (!doc) return null
      return q.includes('"domains": conference->domains')
        ? { ...doc, domains: lists.get(doc.conferenceId as string) }
        : doc
    },
  },
  clientWrite: {
    createIfNotExists: async (doc: Doc) => {
      docs.set(doc._id as string, {
        ...doc,
        conferenceId: (doc.conference as { _ref: string })._ref,
      })
    },
    patch: (id: string) => {
      let fields: Doc = {}
      const tx = {
        set: (f: Doc) => {
          fields = f
          return tx
        },
        unset: () => tx,
        commit: async () => {
          if (patchFails(id)) throw new Error('sanity down')
          docs.set(id, { ...docs.get(id), ...fields })
        },
      }
      return tx
    },
  },
}))
vi.mock('@/lib/konf-api/client', async (original) => ({
  ...(await original<typeof import('@/lib/konf-api/client')>()),
  konfApiUrl: () => process.env.KONF_API_URL || null,
  konfApiHeaders: async (host: string) => ({ origin: `https://${host}` }),
}))

vi.mock('next/headers', () => ({ headers: async () => new Headers() }))

const { syncDomainVerifications } = await import('./sync')
const { clearMissCache } = await import('./source')

const answer = (data: unknown) => new Response(JSON.stringify({ data }))
const gateway = async (
  _url: string,
  init: { body: string; headers: Record<string, string> },
) => {
  const { query, variables } = JSON.parse(init.body)
  if (query.includes('siteDomainRecords')) {
    if (readFails()) return new Response('{}', { status: 503 })
    return answer({
      // Every row, whoever holds it: no guard may lean on the filter.
      siteDomainRecords: [...rows.values()],
    })
  }
  const i = variables.i
  calls.push({
    from: new URL(init.headers.origin).host,
    hostname: i.hostname,
    status: i.status,
  })
  if (writeFails(i.hostname)) return new Response('{}', { status: 503 })
  const row = rows.get(i.hostname)
  const mine = row && row.conferenceId === i.conferenceId && !row.claimed
  if (mine) rows.set(i.hostname, { ...row, status: i.status })
  return answer({ mirrorDomainVerification: !!mine })
}

const row = (hostname: string, over: Partial<Row> = {}) =>
  rows.set(hostname, {
    hostname,
    conferenceId: OURS,
    method: 'platform',
    status: 'verified',
    token: 'tok',
    consecutiveFailures: 0,
    consecutiveSoftFailures: 0,
    ...over,
  })
const doc = (hostname: string, over: Doc = {}) =>
  docs.set(`domainVerification.${hostname}`, {
    _id: `domainVerification.${hostname}`,
    hostname,
    conferenceId: OURS,
    token: 'tok',
    status: 'verified',
    method: 'platform-owned',
    consecutiveFailures: 0,
    consecutiveSoftFailures: 0,
    ...over,
  })
/** What `updateDomains` does once its guards passed: store the list, sync. */
const save = (next: string[], previous: string[]) => {
  lists.set(OURS, next)
  return syncDomainVerifications(OURS, next, previous)
}
const status = (hostname: string) => rows.get(hostname)?.status

const logged = vi.spyOn(console, 'error')

beforeEach(() => {
  for (const m of [docs, lists, rows]) m.clear()
  calls.length = 0
  clearMissCache()
  for (const f of [readFails, writeFails, claimsFail, patchFails])
    f.mockReset().mockReturnValue(false)
  logged.mockReset()
  vi.stubGlobal('fetch', gateway)
  vi.stubEnv('PLATFORM_DOMAIN_SUFFIX', 'konf.run')
  vi.stubEnv('KONF_API_URL', 'https://api.test/graphql')
  vi.stubEnv('KONF_SITE_SIGNING_KEY', '{}')
  vi.stubEnv('DOMAIN_VERIFICATION_SOURCE', 'd1')
  vi.stubEnv('DOMAIN_VERIFICATION_D1_HOST', 'dir.example.com')
  row(MAIN)
  row(HOST)
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('removing a host', () => {
  const DONE = { active: [], unchecked: false }

  it('revokes a platform host that only D1 has a record of', async () => {
    expect(await save([MAIN], [MAIN, HOST])).toEqual(DONE)
    expect(status(HOST)).toBe('revoked')
    expect(status(MAIN)).toBe('verified')
    // From the removed host itself: it still resolves to the row's org.
    expect(calls).toEqual([{ from: HOST, hostname: HOST, status: 'revoked' }])
  })

  it('revokes it in both stores when both have a record', async () => {
    doc(HOST)
    expect(await save([MAIN], [MAIN, HOST])).toEqual(DONE)
    expect(status(HOST)).toBe('revoked')
    expect(docs.get(`domainVerification.${HOST}`)?.status).toBe('revoked')
  })

  it('revokes the last platform host of a conference with its own domain', async () => {
    rows.delete(MAIN)
    row('conf.example.org', { method: 'dns-txt' })
    doc('conf.example.org', { method: 'dns-txt' })
    expect(
      await save(['conf.example.org'], ['conf.example.org', HOST]),
    ).toEqual(DONE)
    expect(calls).toEqual([{ from: HOST, hostname: HOST, status: 'revoked' }])
    expect(status(HOST)).toBe('revoked')
  })

  it.each([' OLD.konf.run ', 'old.konf.run.', 'old.konf.run:443'])(
    'treats %j on the new list as the host itself',
    async (entry) => {
      expect(await save([MAIN, entry], [MAIN, HOST])).toEqual(DONE)
      expect(status(HOST)).toBe('verified')
      expect(calls.filter((c) => c.status === 'revoked')).toEqual([])
    },
  )

  it('leaves the rows of another conference alone', async () => {
    row(HOST, { conferenceId: THEIRS })
    expect(await save([MAIN], [MAIN, HOST])).toEqual(DONE)
    expect(status(HOST)).toBe('verified')
    expect(calls).toEqual([])
  })

  it('leaves a host another conference took over in Sanity, before D1 follows', async () => {
    lists.set(THEIRS, ['OLD.konf.run'])
    expect(await save([MAIN], [MAIN, HOST])).toEqual(DONE)
    expect(status(HOST)).toBe('verified')
    expect(calls).toEqual([])
  })

  it("is not held back by this conference's own draft document", async () => {
    lists.set(`drafts.${OURS}`, [MAIN, HOST])
    expect(await save([MAIN], [MAIN, HOST])).toEqual(DONE)
    expect(status(HOST)).toBe('revoked')
  })

  it('does not count a row that moved between the read and the write', async () => {
    writeFails.mockImplementation(() => {
      row(HOST, { conferenceId: THEIRS })
      return false
    })
    expect(await save([MAIN], [MAIN, HOST])).toEqual(DONE)
    expect(status(HOST)).toBe('verified')
  })

  it('names the host when D1 refuses the write', async () => {
    writeFails.mockImplementation((host) => host === HOST)
    expect(await save([MAIN], [MAIN, HOST])).toEqual({
      active: [HOST],
      unchecked: false,
    })
    expect(status(HOST)).toBe('verified')
  })

  it('does not name a host whose write landed but was not answered', async () => {
    writeFails.mockImplementation(() => {
      row(HOST, { status: 'revoked' })
      return true
    })
    expect(await save([MAIN], [MAIN, HOST])).toEqual(DONE)
  })

  it('names the host when it cannot be read back after a failed write', async () => {
    writeFails.mockImplementation(() => {
      readFails.mockReturnValue(true)
      return true
    })
    expect(await save([MAIN], [MAIN, HOST])).toEqual({
      active: [HOST],
      unchecked: false,
    })
  })

  it('names a removed host that was claimed through the API', async () => {
    row('api.example.org', { method: 'dns-txt', claimed: true })
    expect(await save([MAIN, HOST], [MAIN, HOST, 'api.example.org'])).toEqual({
      active: ['api.example.org'],
      unchecked: false,
    })
    // Never listed here: not the organizer's doing, so later saves succeed.
    expect(await save([MAIN, HOST], [MAIN, HOST])).toEqual(DONE)
  })

  it('still revokes the other hosts when one fails', async () => {
    row('older.konf.run')
    writeFails.mockImplementation((host) => host === HOST)
    expect(await save([MAIN], [MAIN, HOST, 'older.konf.run'])).toMatchObject({
      active: [HOST],
    })
    expect(status('older.konf.run')).toBe('revoked')
  })

  it('finishes on the next save, when the list no longer names the host', async () => {
    writeFails.mockReturnValue(true)
    await save([MAIN], [MAIN, HOST])
    writeFails.mockReturnValue(false)
    expect(await save([MAIN], [MAIN])).toEqual(DONE)
    expect(status(HOST)).toBe('revoked')
  })

  it.each([
    ['D1', readFails],
    ['the other conferences', claimsFail],
  ])('says so when %s cannot be read', async (_, fails) => {
    fails.mockReturnValue(true)
    expect(await save([MAIN], [MAIN, HOST])).toEqual({
      active: [HOST],
      unchecked: true,
    })
    expect(await save([MAIN], [MAIN])).toEqual({ active: [], unchecked: true })
    expect(status(HOST)).toBe('verified')
  })

  it('names the host when Sanity keeps its record, and finishes on the next save', async () => {
    // The daily check would otherwise copy the live record back onto D1.
    doc(HOST)
    patchFails.mockReturnValue(true)
    expect(await save([MAIN], [MAIN, HOST])).toEqual({
      active: [HOST],
      unchecked: false,
    })
    patchFails.mockReturnValue(false)
    expect(await save([MAIN], [MAIN])).toEqual(DONE)
    expect(docs.get(`domainVerification.${HOST}`)?.status).toBe('revoked')
  })

  it('restores a released platform host that is listed again', async () => {
    await save([MAIN], [MAIN, HOST])
    expect(await save([MAIN, HOST], [MAIN])).toEqual(DONE)
    expect(status(HOST)).toBe('verified')
  })

  it("never restores another conference's host", async () => {
    row(HOST, { conferenceId: THEIRS, status: 'revoked' })
    await save([MAIN, HOST], [MAIN])
    expect(status(HOST)).toBe('revoked')
    expect(calls).toEqual([])
  })

  it('restores no custom domain: it has to prove itself again', async () => {
    row('conf.example.org', { method: 'dns-txt', status: 'revoked' })
    doc('conf.example.org', { method: 'dns-txt', status: 'pending' })
    await save([MAIN, HOST, 'conf.example.org'], [MAIN, HOST])
    expect(status('conf.example.org')).toBe('revoked')
  })

  it('releases nothing unless the caller passes the previous list', async () => {
    lists.set(OURS, [MAIN])
    expect(await syncDomainVerifications(OURS, [MAIN])).toEqual(DONE)
    expect(status(HOST)).toBe('verified')
  })

  it('does not ask D1 while Sanity is the source', async () => {
    vi.stubEnv('DOMAIN_VERIFICATION_SOURCE', '')
    readFails.mockReturnValue(true)
    doc(HOST)
    expect(await save([MAIN], [MAIN, HOST])).toEqual(DONE)
    expect(docs.get(`domainVerification.${HOST}`)?.status).toBe('revoked')
    expect(readFails).not.toHaveBeenCalled()

    doc(HOST)
    calls.length = 0
    patchFails.mockReturnValue(true)
    expect(await save([MAIN], [MAIN, HOST])).toMatchObject({ active: [HOST] })
    expect(calls).toEqual([])
  })
})
