/**
 * @vitest-environment node
 *
 * #2302: `konf-cfp` tells the site that a speaker withdrew or edited a talk.
 * Signatures are checked with the real `jose`, GROQ is executed over an
 * in-memory dataset, and the thread is written by the real messaging code.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { evaluate, parse } from 'groq-js'

type Doc = { _id: string; [key: string]: unknown }

const h = vi.hoisted(() => ({
  docs: new Map<string, Record<string, unknown> & { _id: string }>(),
  /** Every query and document read, to prove a refused call reads nothing. */
  reads: [] as string[],
  tasks: [] as (() => Promise<void>)[],
  /** Transactions that create a document of this type fail. */
  failOn: null as string | null,
  revalidateTag: vi.fn(),
  expireFeedbackCodeIndex: vi.fn(),
  removeSpeakersFromAudience: vi.fn(),
  notifyNewMessage: vi.fn(),
  getConferenceById: vi.fn(),
}))

// vitest.config.ts stubs `jose`; load the real one so signatures are checked.
vi.mock('jose', async () => {
  const { createRequire } = await import('node:module')
  const { pathToFileURL } = await import('node:url')
  const require = createRequire(import.meta.url)
  return import(pathToFileURL(require.resolve('jose')).href)
})
vi.mock('next/cache', () => ({
  unstable_noStore: () => {},
  revalidateTag: h.revalidateTag,
}))
vi.mock('@/lib/feedback/cache', () => ({
  expireFeedbackCodeIndex: h.expireFeedbackCodeIndex,
}))
vi.mock('@/lib/events/handlers/audienceUpdate', () => ({
  removeSpeakersFromAudience: h.removeSpeakersFromAudience,
}))
vi.mock('@/lib/messaging/notify', () => ({
  notifyNewMessage: h.notifyNewMessage,
}))
vi.mock('@/lib/conference/sanity', () => ({
  getConferenceById: h.getConferenceById,
}))
vi.mock('@/lib/organization/sanity', () => ({
  getOrganizationRefViaParentConference: async () => null,
  organizationField: () => ({}),
}))
vi.mock('@/lib/notification/sanity', () => ({
  getOrganizerSpeakerIds: async () => [],
  getOrganizerSpeakerIdsForOrg: async () => [],
}))
vi.mock('@/lib/teams', () => ({ getViewerTeamKeys: async () => [] }))
vi.mock('@/server/runAfterResponse', () => ({
  runAfterResponse: (task: () => Promise<void>) => h.tasks.push(task),
}))
vi.mock('@/lib/sanity/client', () => {
  const fetch = async (query: string, params: Record<string, unknown> = {}) => {
    h.reads.push(query)
    return (
      await evaluate(parse(query), { dataset: [...h.docs.values()], params })
    ).get()
  }
  const getDocument = async (id: string) => {
    h.reads.push(id)
    return h.docs.get(id)
  }
  /** All or nothing, and `create` fails with 409 on a taken id, as in Sanity. */
  const transaction = () => {
    const steps: ((next: typeof h.docs) => void)[] = []
    const types: unknown[] = []
    const stamp = (doc: Doc) => ({
      _createdAt: new Date().toISOString(),
      _rev: 'r1',
      ...doc,
    })
    const tx = {
      create(doc: Doc) {
        types.push(doc._type)
        steps.push((next) => {
          if (next.has(doc._id))
            throw Object.assign(new Error('taken'), { statusCode: 409 })
          next.set(doc._id, stamp(doc))
        })
        return tx
      },
      createIfNotExists(doc: Doc) {
        types.push(doc._type)
        steps.push((next) => {
          if (!next.has(doc._id)) next.set(doc._id, stamp(doc))
        })
        return tx
      },
      patch(id: string, build: (patch: unknown) => unknown) {
        steps.push((next) => {
          const doc = { ...next.get(id)! }
          const patch = {
            ifRevisionId(rev: string) {
              if (doc._rev !== rev)
                throw Object.assign(new Error('revision'), { statusCode: 409 })
              return patch
            },
            setIfMissing(fields: object) {
              Object.assign(doc, { ...fields, ...doc })
              return patch
            },
            set(fields: object) {
              Object.assign(doc, fields)
              return patch
            },
          }
          build(patch)
          next.set(id, { ...doc, _rev: `${doc._rev}+` })
        })
        return tx
      },
      async commit() {
        await Promise.resolve()
        if (types.includes(h.failOn)) throw new Error('Sanity is away')
        const next = new Map(h.docs)
        for (const step of steps) step(next)
        h.docs = next
      },
    }
    return tx
  }
  return {
    clientReadUncached: { fetch, getDocument },
    clientReadCached: { fetch },
    clientWrite: { transaction },
  }
})

const { SignJWT, exportSPKI, generateKeyPair } = await import('jose')
const { POST } = await import('./route')
const { bodyHash } = await import('@/lib/provisioning/service')

const ref = (_ref: string) => ({ _type: 'reference', _ref })
const CONFERENCE = { _id: 'conf-1', title: 'Nova 2027' }
const MESSAGE_ID = 'message.withdrawn.talk-1'
const WITHDRAWN = { proposalId: 'talk-1', event: 'withdrawn' }

let cfpKey: CryptoKey
let otherKey: CryptoKey
let tenantDirectoryKey: CryptoKey
let cfpPublicKeys: string
const logged = vi.fn<(...args: unknown[]) => void>()

const seedTalk = (over: Record<string, unknown> = {}) => {
  const talk = {
    _id: 'talk-1',
    _type: 'talk',
    status: 'withdrawn',
    title: 'A talk',
    withdrawnReason: ' Cannot travel ',
    conference: ref('conf-1'),
    speakers: [ref('spk-1'), ref('spk-2')],
    ...over,
  }
  h.docs.set(talk._id, talk)
}

beforeAll(async () => {
  const cfp = await generateKeyPair('EdDSA')
  const td = await generateKeyPair('EdDSA')
  cfpKey = cfp.privateKey
  tenantDirectoryKey = td.privateKey
  otherKey = (await generateKeyPair('EdDSA')).privateKey
  cfpPublicKeys = JSON.stringify({ cfp1: await exportSPKI(cfp.publicKey) })
  process.env.TENANT_DIRECTORY_PUBLIC_KEYS = JSON.stringify({
    td1: await exportSPKI(td.publicKey),
  })
})

beforeEach(() => {
  vi.resetAllMocks()
  process.env.CFP_PUBLIC_KEYS = cfpPublicKeys
  h.docs = new Map()
  h.reads = []
  h.tasks = []
  h.failOn = null
  h.getConferenceById.mockResolvedValue({ conference: CONFERENCE, domain: 'd' })
  h.removeSpeakersFromAudience.mockResolvedValue(undefined)
  h.notifyNewMessage.mockResolvedValue(undefined)
  for (const level of ['log', 'info', 'warn', 'error'] as const)
    vi.spyOn(console, level).mockImplementation(logged)
  for (const n of [1, 2])
    h.docs.set(`spk-${n}`, {
      _id: `spk-${n}`,
      _type: 'speaker',
      name: `Speaker ${n}`,
      email: `spk${n}@ex.test`,
    })
  seedTalk()
})

interface Signing {
  body?: string
  sub?: string
  iss?: string
  aud?: string
  kid?: string
  key?: CryptoKey
  /** Seconds since it was signed. */
  age?: number
  lifetime?: number
}
const sign = (body: string, over: Signing = {}) => {
  const iat = Math.floor(Date.now() / 1000) - (over.age ?? 0)
  return new SignJWT({ bh: bodyHash(over.body ?? body) })
    .setProtectedHeader({ alg: 'EdDSA', kid: over.kid ?? 'cfp1' })
    .setIssuer(over.iss ?? 'konf-cfp')
    .setAudience(over.aud ?? 'konf-site-effects')
    .setSubject(over.sub ?? 'spk-1')
    .setIssuedAt(iat)
    .setExpirationTime(iat + (over.lifetime ?? 60))
    .sign(over.key ?? cfpKey)
}
const send = (raw: string, assertion?: string) =>
  POST(
    new NextRequest('https://site.test/api/cfp/service/proposal-effects', {
      method: 'POST',
      headers: assertion ? { 'x-konf-service': assertion } : {},
      body: raw,
    }),
  )
const call = async (body: unknown, over: Signing = {}) => {
  const raw = JSON.stringify(body)
  return send(raw, await sign(raw, over))
}
const runTasks = async () => {
  for (const task of h.tasks) await task()
}
const messages = () =>
  [...h.docs.values()].filter((doc) => doc._type === 'message')

describe('POST /api/cfp/service/proposal-effects: who may call', () => {
  const raw = JSON.stringify(WITHDRAWN)

  it.each<[string, () => Promise<string | undefined>]>([
    ['no assertion', async () => undefined],
    ['a token that is not one', async () => 'x.y.z'],
    ['a key the site does not hold', () => sign(raw, { key: otherKey })],
    ['an unknown key id', () => sign(raw, { kid: 'cfp2' })],
    ['an assertion over another body', () => sign(raw, { body: '{}' })],
    ['a 66 second old assertion', () => sign(raw, { age: 66 })],
    // Would otherwise be good for an hour.
    ['an assertion dated in the future', () => sign(raw, { age: -3600 })],
    ['a lifetime above 60 seconds', () => sign(raw, { lifetime: 61 })],
    ['another issuer', () => sign(raw, { iss: 'konf-tenant-directory' })],
    ['another audience', () => sign(raw, { aud: 'konf-site-provisioning' })],
    [
      "tenant-directory's key",
      () => sign(raw, { key: tenantDirectoryKey, kid: 'td1' }),
    ],
    ['no actor', () => sign(raw, { sub: '' })],
  ])('refuses %s, and reads and logs nothing', async (_, assertion) => {
    const res = await send(raw, await assertion())
    expect(res.status).toBe(401)
    expect(h.reads).toEqual([])
    expect(logged.mock.calls).toEqual([])
  })

  it('refuses before it parses the body', async () => {
    expect((await send('{')).status).toBe(401)
  })

  it.each([
    ['unset', undefined],
    ['not JSON', 'nope'],
    ['null', 'null'],
    ['not a key', JSON.stringify({ cfp1: 'nope' })],
  ])('refuses everyone when CFP_PUBLIC_KEYS is %s', async (_, value) => {
    if (value === undefined) delete process.env.CFP_PUBLIC_KEYS
    else process.env.CFP_PUBLIC_KEYS = value
    expect((await call(WITHDRAWN)).status).toBe(401)
    expect(h.reads).toEqual([])
  })

  it('answers 404 with no effects when the actor is not on the talk', async () => {
    h.docs.set('spk-9', { _id: 'spk-9', _type: 'speaker', name: 'Other' })
    const res = await call(WITHDRAWN, { sub: 'spk-9' })
    expect(res.status).toBe(404)
    expect(h.revalidateTag).not.toHaveBeenCalled()
    expect(h.tasks).toEqual([])
    expect(messages()).toEqual([])
  })

  it('answers the same 404 for a talk that does not exist', async () => {
    const res = await call({ ...WITHDRAWN, proposalId: 'talk-x' })
    expect(res.status).toBe(404)
  })
})

describe('POST /api/cfp/service/proposal-effects: the body', () => {
  it.each<[string, unknown]>([
    ['a draft id', { ...WITHDRAWN, proposalId: 'drafts.talk-1' }],
    ['a version id', { ...WITHDRAWN, proposalId: 'versions.r1.talk-1' }],
    ['a list of ids', { ...WITHDRAWN, proposalId: 'talk-1,talk-2' }],
    ['an empty id', { ...WITHDRAWN, proposalId: '' }],
    ['a conference', { ...WITHDRAWN, conferenceId: 'conf-1' }],
    ['a status', { ...WITHDRAWN, status: 'withdrawn' }],
    ['another event', { ...WITHDRAWN, event: 'confirmed' }],
    ['no event', { proposalId: 'talk-1' }],
  ])('refuses %s', async (_, body) => {
    // Present in the dataset, so only the schema stands in the way.
    seedTalk({ _id: 'drafts.talk-1' })
    seedTalk({ _id: 'versions.r1.talk-1' })
    expect((await call(body)).status).toBe(400)
    expect(h.reads).toEqual([])
  })

  it('refuses a signed body that is not JSON', async () => {
    expect((await send('{', await sign('{'))).status).toBe(400)
  })
})

describe('POST /api/cfp/service/proposal-effects: a withdrawal', () => {
  it('expires caches, removes the speakers, posts the reason and tells people', async () => {
    const res = await call(WITHDRAWN)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })
    expect(h.revalidateTag).toHaveBeenCalledWith('sanity:conference-conf-1', {
      expire: 0,
    })
    expect(h.expireFeedbackCodeIndex).toHaveBeenCalledWith('conf-1')
    expect(h.docs.get(MESSAGE_ID)).toMatchObject({
      body: 'Withdrawn: Cannot travel',
      author: { _ref: 'spk-1' },
      conversation: { _ref: 'conversation.proposal.talk-1' },
      origin: 'system',
    })
    // Neither starts before the response.
    expect(h.removeSpeakersFromAudience).not.toHaveBeenCalled()
    expect(h.notifyNewMessage).not.toHaveBeenCalled()
    await runTasks()
    expect(h.removeSpeakersFromAudience).toHaveBeenCalledWith(
      CONFERENCE,
      [
        { _id: 'spk-1', name: 'Speaker 1', email: 'spk1@ex.test' },
        { _id: 'spk-2', name: 'Speaker 2', email: 'spk2@ex.test' },
      ],
      'talk-1',
    )
    expect(h.notifyNewMessage).toHaveBeenCalledWith({
      conversation: expect.objectContaining({
        _id: 'conversation.proposal.talk-1',
        conferenceId: 'conf-1',
        proposalSpeakerIds: ['spk-1', 'spk-2'],
      }),
      message: expect.objectContaining({ _id: MESSAGE_ID }),
      authorId: 'spk-1',
      conference: CONFERENCE,
      organizersAlreadyNotified: true,
    })
  })

  it.each<[string, string, string]>([
    ['the stored talk is confirmed', 'confirmed', 'withdrawn'],
    ['the event is an edit', 'withdrawn', 'updated'],
    ['a confirmed talk was edited', 'confirmed', 'updated'],
  ])('only expires caches when %s', async (_, status, event) => {
    seedTalk({ status })
    const res = await call({ proposalId: 'talk-1', event })
    expect(res.status).toBe(200)
    expect(h.revalidateTag).toHaveBeenCalledOnce()
    expect(h.expireFeedbackCodeIndex).toHaveBeenCalledOnce()
    expect(h.tasks).toEqual([])
    expect(messages()).toEqual([])
  })

  it('posts nothing without a reason, as on the site, but still removes the speakers', async () => {
    seedTalk({ withdrawnReason: '  ' })
    expect((await call(WITHDRAWN)).status).toBe(200)
    await runTasks()
    expect(h.removeSpeakersFromAudience).toHaveBeenCalledOnce()
    expect(messages()).toEqual([])
    expect(h.notifyNewMessage).not.toHaveBeenCalled()
  })

  it('tells people once when the same call arrives twice', async () => {
    expect((await call(WITHDRAWN)).status).toBe(200)
    expect((await call(WITHDRAWN)).status).toBe(200)
    await runTasks()
    expect(messages()).toHaveLength(1)
    expect(h.notifyNewMessage).toHaveBeenCalledOnce()
  })

  it('tells people once when two calls run at the same time', async () => {
    const both = await Promise.all([call(WITHDRAWN), call(WITHDRAWN)])
    expect(both.map((res) => res.status)).toEqual([200, 200])
    await runTasks()
    expect(messages()).toHaveLength(1)
    expect(h.notifyNewMessage).toHaveBeenCalledOnce()
  })
})

describe('POST /api/cfp/service/proposal-effects: a talk withdrawn again', () => {
  beforeEach(() => {
    h.docs.set(MESSAGE_ID, {
      _id: MESSAGE_ID,
      _type: 'message',
      _createdAt: new Date(Date.now() - 11 * 60_000).toISOString(),
      body: 'Withdrawn: earlier',
    })
  })

  it('tells people once, however often the call is repeated', async () => {
    const overlapping = await Promise.all([call(WITHDRAWN), call(WITHDRAWN)])
    const later = await call(WITHDRAWN)
    expect([...overlapping, later].map((res) => res.status)).toEqual([
      200, 200, 200,
    ])
    await runTasks()
    expect(messages().map((m) => m._id)).toEqual([
      MESSAGE_ID,
      `${MESSAGE_ID}.2`,
    ])
    expect(h.notifyNewMessage).toHaveBeenCalledOnce()
  })
})

describe('POST /api/cfp/service/proposal-effects: failures', () => {
  it.each([
    ['thread', 'conversation'],
    ['message', 'message'],
  ])(
    'answers 500 when the %s cannot be written, and a retry completes it',
    async (_, type) => {
      h.failOn = type
      expect((await call(WITHDRAWN)).status).toBe(500)
      // The removal was scheduled before the thread was touched.
      await runTasks()
      expect(h.removeSpeakersFromAudience).toHaveBeenCalledOnce()
      expect(h.notifyNewMessage).not.toHaveBeenCalled()

      h.failOn = null
      h.tasks = []
      expect((await call(WITHDRAWN)).status).toBe(200)
      await runTasks()
      expect(h.notifyNewMessage).toHaveBeenCalledOnce()
    },
  )

  it('answers 500 before any message when the conference cannot be loaded', async () => {
    h.getConferenceById.mockResolvedValue(null)
    expect((await call(WITHDRAWN)).status).toBe(500)
    expect(messages()).toEqual([])
  })

  describe('a conference without a domain', () => {
    const seedConference = (over: Record<string, unknown> = {}) =>
      h.docs.set('conf', {
        _id: 'conf-1',
        _type: 'conference',
        title: 'Nova 2027',
        organization: ref('org-1'),
        contactEmail: 'hello@ex.test',
        salesNotificationChannel: '#sales',
        ...over,
      })
    beforeEach(() => h.getConferenceById.mockResolvedValue(null))

    it.each([
      ['no list', {}],
      ['an empty list', { domains: [] }],
      ['a blank entry', { domains: [''] }],
    ])(
      'with %s still gets every effect, and a retry tells nobody again',
      async (_, over) => {
        // Another tenant's, also without a domain. First, so `[0]` would take it.
        h.docs.set('conf-2', { _id: 'conf-2', _type: 'conference' })
        seedConference(over)
        expect((await call(WITHDRAWN)).status).toBe(200)
        expect((await call(WITHDRAWN)).status).toBe(200)
        await runTasks()
        const conference = {
          _id: 'conf-1',
          title: 'Nova 2027',
          organization: ref('org-1'),
          contactEmail: 'hello@ex.test',
        }
        const passed = h.removeSpeakersFromAudience.mock.calls[0][0]
        expect(passed).toMatchObject(conference)
        expect(passed).not.toHaveProperty('salesNotificationChannel')
        expect(messages()).toHaveLength(1)
        expect(h.notifyNewMessage).toHaveBeenCalledOnce()
        expect(h.notifyNewMessage.mock.calls[0][0]).toMatchObject({
          conference,
          organizersAlreadyNotified: true,
        })
      },
    )

    it.each([
      ['has a domain, so its load failed', { domains: ['nova.test'] }],
      ['is only a draft', { _id: 'drafts.conf-1' }],
    ])('answers 500 when the conference %s', async (_, over) => {
      seedConference(over)
      seedTalk({ conference: ref((over as Doc)._id ?? 'conf-1') })
      expect((await call(WITHDRAWN)).status).toBe(500)
      expect(h.tasks).toEqual([])
      expect(messages()).toEqual([])
    })
  })

  it('contains an audience removal that throws, and logs no address', async () => {
    h.removeSpeakersFromAudience.mockRejectedValue(
      Object.assign(new Error('Resend is away'), { to: 'spk2@ex.test' }),
    )
    await call(WITHDRAWN)
    await expect(runTasks()).resolves.toBeUndefined()
    expect(h.notifyNewMessage).toHaveBeenCalledOnce()
    const log = JSON.stringify(
      logged.mock.calls.map((args) =>
        args.map((arg) => (arg instanceof Error ? { ...arg } : arg)),
      ),
    )
    expect(log).toContain('Resend is away')
    expect(log).not.toContain('@ex.test')
  })
})
