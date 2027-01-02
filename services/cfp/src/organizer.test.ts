/**
 * @vitest-environment node
 *
 * Organizer reads of proposals (#2079) through the Worker fetch handler: real
 * envelope crypto and the real GROQ, evaluated by groq-js over a dataset with
 * two organizations. Each refusal test uses a caller only one guard refuses.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { GraphQLObjectType } from 'graphql'
import { evaluate, parse } from 'groq-js'
import {
  ENVELOPE_HEADER,
  OPERATOR_SCOPE,
  SITE_SCOPE,
  createSigner,
  generateEnvelopeKeyPair,
  type Envelope,
  type OperatorReadEvent,
  type TenantEnvelope,
} from '@runkonf/tenancy'
import { summarizeReviews } from '../../../src/lib/review/summary'
import type { SpeakerLink } from './data/mine'
import { MAX_PROPOSALS, ORGANIZER_LIST, toReviewStats } from './data/organizer'

vi.mock('jose', async () => {
  const { createRequire } = await import('node:module')
  const { pathToFileURL } = await import('node:url')
  const require = createRequire(import.meta.url)
  return import(pathToFileURL(require.resolve('jose')).href)
})

type Doc = Record<string, unknown> & { _id: string }
const ref = (_ref: string) => ({ _type: 'reference', _ref })
// A link the speaker API rewrites on read, and a block type it does not know.
const STORED = [
  {
    _type: 'block',
    _key: 'b1',
    markDefs: [{ _type: 'link', _key: 'l', href: 'javascript:void(0)' }],
    children: [{ _type: 'span', _key: 's', text: 'Hi', marks: ['l'] }],
  },
  { _type: 'custom', _key: 'b2', anything: 1 },
]
const talk = (id: string, conf: string, more: object = {}): Doc => ({
  _id: id,
  _type: 'talk',
  _createdAt: '2026-01-01T00:00:00Z',
  _updatedAt: '2026-01-02T00:00:00Z',
  conference: ref(conf),
  status: 'submitted',
  title: `${id} title`,
  speakers: [ref('sp_1')],
  ...more,
})
const review = (id: string, of: string, by: string, n: number): Doc => ({
  _id: id,
  _type: 'review',
  _createdAt: `2026-02-0${n}T00:00:00Z`,
  _updatedAt: `2026-02-0${n}T01:00:00Z`,
  proposal: ref(of),
  reviewer: ref(by),
  comment: `${id} comment`,
  score: { content: n, relevance: n + 1, speaker: n + 2 },
})
const conference = (id: string, org: string): Doc => ({
  _id: id,
  _type: 'conference',
  title: `${id} name`,
  startDate: '2026-06-01',
  organization: ref(org),
})

let dataset: Doc[]
const seed = (): Doc[] => [
  conference('conf_a', 'org_a'),
  conference('conf_a_old', 'org_a'),
  conference('conf_b', 'org_b'),
  { _id: 'topic_1', _type: 'topic', title: 'Topic', color: '#fff' },
  {
    _id: 'sp_org',
    _type: 'speaker',
    name: 'Organizer',
    email: 'REVIEWER-EMAIL',
    imageURL: 'https://img.example/org.png',
    providers: ['github:1'],
  },
  {
    _id: 'sp_1',
    _type: 'speaker',
    name: 'Speaker One',
    email: 'one@x.no',
    title: 'Engineer',
    bio: 'Bio',
    links: ['https://one.example'],
    flags: ['local'],
    imageURL: 'https://img.example/one.png',
    dietary: 'PRIVATE',
    providers: ['PRIVATE'],
  },
  { _id: 'sp_2', _type: 'speaker' },
  talk('t_1', 'conf_a', {
    _createdAt: '2026-01-05T00:00:00Z',
    description: STORED,
    format: 'presentation_25',
    level: 'beginner',
    language: 'english',
    audiences: ['developer'],
    outline: 'Outline',
    prerequisites: ' Bring a laptop \n',
    topics: [ref('topic_1')],
    speakers: [ref('sp_2'), ref('sp_1')],
    attachments: [
      {
        _type: 'urlAttachment',
        _key: 'a1',
        title: 'S',
        url: 'https://s.example',
      },
    ],
    audienceFeedbackCode: 'PRIVATE',
  }),
  talk('t_odd', 'conf_a', { status: 'some-new-status', title: undefined }),
  talk('t_draft', 'conf_a', { status: 'draft' }),
  talk('t_old', 'conf_a_old', {
    status: 'confirmed',
    topics: [ref('topic_1')],
  }),
  talk('t_b', 'conf_b', {
    status: 'accepted',
    reviewSummary: { count: 9, total: 9, foldedAt: '2026-01-01' },
  }),
  review('r_1', 't_1', 'sp_org', 1),
  review('r_2', 't_1', 'sp_2', 2),
  review('r_old', 't_old', 'sp_2', 3),
  review('r_b', 't_b', 'sp_2', 4),
  {
    _id: 'inv_1',
    _type: 'coSpeakerInvitation',
    proposal: ref('t_1'),
    invitedEmail: 'new@x.no',
    status: 'pending',
    expiresAt: '2026-01-02T00:00:00Z',
  },
]

const fetch = vi.fn(async (q: string, params: Record<string, unknown>) =>
  (await evaluate(parse(q), { dataset, params })).get(),
)
const clients = vi.hoisted(() => [] as Record<string, unknown>[])
vi.mock('@sanity/client', () => ({
  createClient: (config: Record<string, unknown>) => {
    clients.push(config)
    return { fetch }
  },
}))

const { default: worker } = await import('./worker')
const { schema } = await import('./subgraph')

const ORGANIZER: SpeakerLink = {
  providers: ['github:1'],
  emails: [],
  profile: null,
}
const link = vi.fn<(u: string) => Promise<SpeakerLink>>()
const audit = vi.fn<(e: OperatorReadEvent) => Promise<void>>()
const keys = await generateEnvelopeKeyPair()
const signer = await createSigner(keys.privatePem)
const env = {
  GATEWAY_PUBLIC_KEY: keys.publicPem,
  SANITY_PROJECT_ID: 'p',
  SANITY_DATASET: 'd',
  SANITY_API_TOKEN_READ: 'read-token',
  SANITY_API_TOKEN_WRITE: 'write-token',
  IDENTITY: { link, audit },
  CONFERENCE: { cfpWindow: async () => null },
}
const organizer = (over: Partial<TenantEnvelope> = {}): Envelope => ({
  typ: 'tenant',
  orgId: 'org_a',
  conferenceId: 'conf_a',
  userId: 'u_org',
  orgRole: 'admin',
  scopes: [SITE_SCOPE],
  ...over,
})
/** A platform operator on the operator lane, without a role in org_a. */
const operator = (over: Partial<TenantEnvelope> = {}) =>
  organizer({
    userId: 'u_op',
    orgRole: null,
    scopes: [OPERATOR_SCOPE],
    ...over,
  })
async function gql(query: string, who = organizer(), variables = {}) {
  const res = await worker.fetch(
    new Request('http://cfp/graphql', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [ENVELOPE_HEADER]: await signer.sign(who),
      },
      body: JSON.stringify({ query, variables }),
    }),
    env,
  )
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- GraphQL JSON
  return (await res.json()) as any
}

const STATS = 'reviewStats { count content relevance speaker total }'
const TALK = `{ id title status createdAt topics { id title } conferenceId ${STATS} }`
const BASE = `id title status createdAt format level language audiences description outline prerequisites
  topics { id title color } coSpeakerInvitations { id invitedEmail status }
  attachments { key kind title url } ${STATS} reviewedByMe`
const SPEAKER = 'id name email image flags hasPreviousAcceptedTalk'
const LIST = `{ proposals { ${BASE} speakers { ${SPEAKER} } } }`
const ONE = `query($id: ID!) { proposal(id: $id) { ${BASE} updatedAt conferenceId withdrawnReason
  speakers { ${SPEAKER} title bio links submittedTalks ${TALK} previousAcceptedTalks ${TALK} }
  reviews { id createdAt updatedAt comment content relevance speaker reviewer { id name image } } } }`
const QUERIES: [string, string][] = [
  ['proposals', '{ proposals { id prerequisites } }'],
  ['proposal', '{ proposal(id: "t_1") { id prerequisites } }'],
]
const code = (r: { errors?: { extensions?: { code?: string } }[] }) =>
  r.errors?.map((e) => e.extensions?.code)

beforeEach(() => {
  dataset = seed()
  clients.length = 0
  fetch.mockClear()
  link.mockReset()
  link.mockResolvedValue(structuredClone(ORGANIZER))
  audit.mockReset()
  audit.mockResolvedValue(undefined)
  // Yoga logs an unexpected error.
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe.each(QUERIES)('%s: who may read', (name, query) => {
  it.each([['admin'], ['owner'], ['member,admin']])('serves %s', async (r) => {
    expect((await gql(query, organizer({ orgRole: r }))).errors).toBeUndefined()
  })

  it.each<[string, Envelope]>([
    ['a member', organizer({ orgRole: 'member' })],
    ['a login without a role', organizer({ orgRole: null })],
    ['a direct API caller with an admin role', organizer({ scopes: [] })],
    // The gateway never signs a role without a user; the login is still asked for.
    ['the site without a login', organizer({ userId: null })],
    ['the site for a login without a role', organizer({ orgRole: null })],
    // The gateway gives a member there their role and no scope (#1956).
    [
      'an owner on the operator lane who is not an operator',
      organizer({ orgRole: 'owner', scopes: [] }),
    ],
    ['an operator without a login', operator({ userId: null })],
    ['an operator with no conference', operator({ conferenceId: null })],
    [
      'an operator without a tenant',
      { typ: 'platform', userId: 'u_op', platformRole: 'operator' } as Envelope,
    ],
    ['a request with no conference', organizer({ conferenceId: null })],
    [
      'a platform envelope',
      { typ: 'platform', userId: 'u_org', platformRole: 'admin' } as Envelope,
    ],
    ['a user envelope', { typ: 'user', userId: 'u_org' } as Envelope],
  ])('refuses %s before any fetch', async (_name, who) => {
    const r = await gql(query, who)
    expect(code(r)).toEqual(['FORBIDDEN'])
    expect(r.data ?? null).toBeNull()
    expect(link).not.toHaveBeenCalled()
    expect(audit).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('writes no audit row for an organizer', async () => {
    expect((await gql(query)).errors).toBeUndefined()
    expect(audit).not.toHaveBeenCalled()
  })

  it.each([[null], ['member'], ['owner']])(
    'serves an operator with org role %s, after one audit row',
    async (orgRole) => {
      let stored = () => {}
      const row = new Promise<void>((done) => (stored = done))
      // No deadline of its own: a cold first request can take over a second.
      const called = new Promise<void>((seen) =>
        audit.mockImplementation(() => (seen(), row)),
      )
      const answer = gql(query, operator({ orgRole }))
      await Promise.race([called, answer])
      expect(audit).toHaveBeenCalled()
      // Long enough for a read that does not wait for the row.
      await new Promise((r) => setTimeout(r, 20))
      expect(fetch).not.toHaveBeenCalled()
      stored()
      const r = await answer
      expect(r.errors).toBeUndefined()
      expect(JSON.stringify(r.data)).toContain('t_1')
      // Ids and the query's name, nothing else.
      expect(audit.mock.calls).toEqual([
        [
          {
            type: 'operator.read',
            actorId: 'u_op',
            organizationId: 'org_a',
            conferenceId: 'conf_a',
            operation: name,
            proposalId: name === 'proposal' ? 't_1' : null,
          },
        ],
      ])
      expect(link).not.toHaveBeenCalled()
    },
  )

  it('gives an operator no data when the audit row is not stored', async () => {
    audit.mockRejectedValue(new Error('PRIVATE d1 down'))
    const r = await gql(query, operator())
    expect(r.data ?? null).toBeNull()
    expect(r.errors).toHaveLength(1)
    expect(JSON.stringify(r)).not.toContain('PRIVATE')
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each<[string, SpeakerLink]>([
    ['no', { providers: ['github:404'], emails: [], profile: null }],
    [
      'more than one',
      { providers: ['github:1', 'PRIVATE'], emails: [], profile: null },
    ],
  ])('refuses a login with %s matching speaker', async (_name, l) => {
    link.mockResolvedValue(l)
    const r = await gql(query)
    expect(code(r)).toEqual(['FORBIDDEN'])
    // The speaker lookup only: no proposal was read.
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('serves an organizer whose profile has Studio copies', async () => {
    const own = dataset.find((d) => d._id === 'sp_org')!
    dataset.push({ ...own, _id: 'drafts.sp_org' })
    dataset.push({ ...own, _id: 'versions.r1.sp_org' })
    expect((await gql(query)).errors).toBeUndefined()
  })

  it('fails when identity does not answer', async () => {
    link.mockRejectedValue(new Error('down'))
    const r = await gql(query)
    expect(r.data ?? null).toBeNull()
    expect(r.errors).toHaveLength(1)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('reads fresh, with the read token', async () => {
    await gql(query)
    expect(
      clients.find((c) => c.requestTagPrefix === 'cfp.organizer'),
    ).toMatchObject({ useCdn: false, token: 'read-token' })
  })

  it('fails when a speaker cannot be resolved, never a shorter list', async () => {
    dataset = dataset.filter((d) => d._id !== 'sp_2')
    const r = await gql(query)
    expect(r.data ?? null).toBeNull()
    expect(r.errors).toHaveLength(1)
  })
})

describe('proposals', () => {
  it('lists the conference, newest first, with what the site shows', async () => {
    const r = await gql(LIST)
    expect(r.errors).toBeUndefined()
    expect(r.data.proposals.map((p: Doc) => p.id)).toEqual(['t_1', 't_odd'])
    expect(r.data.proposals[0]).toEqual({
      id: 't_1',
      title: 't_1 title',
      status: 'submitted',
      createdAt: '2026-01-05T00:00:00Z',
      format: 'presentation_25',
      level: 'beginner',
      language: 'english',
      audiences: ['developer'],
      description: STORED,
      outline: 'Outline',
      prerequisites: 'Bring a laptop',
      topics: [{ id: 'topic_1', title: 'Topic', color: '#fff' }],
      coSpeakerInvitations: [
        { id: 'inv_1', invitedEmail: 'new@x.no', status: 'expired' },
      ],
      attachments: [
        { key: 'a1', kind: 'url', title: 'S', url: 'https://s.example' },
      ],
      reviewStats: {
        count: 2,
        content: 1.5,
        relevance: 2.5,
        speaker: 3.5,
        total: 7.5,
      },
      reviewedByMe: true,
      speakers: [
        {
          id: 'sp_2',
          name: null,
          email: null,
          image: null,
          flags: [],
          hasPreviousAcceptedTalk: false,
        },
        {
          id: 'sp_1',
          name: 'Speaker One',
          email: 'one@x.no',
          image: 'https://img.example/one.png',
          flags: ['local'],
          hasPreviousAcceptedTalk: true,
        },
      ],
    })
  })

  it('returns an unknown status as stored and a missing title as null', async () => {
    const r = await gql(LIST)
    expect(r.data.proposals[1]).toMatchObject({
      id: 't_odd',
      status: 'some-new-status',
      title: null,
      reviewedByMe: false,
    })
  })

  it.each([[' \n'], [''], [undefined]])(
    'returns prerequisites stored as %j as null, in both queries',
    async (prerequisites) => {
      dataset.find((d) => d._id === 't_1')!.prerequisites = prerequisites
      const list = await gql(LIST)
      expect(list.data.proposals[0]).toMatchObject({
        id: 't_1',
        prerequisites: null,
      })
      const one = await gql(ONE, organizer(), { id: 't_1' })
      expect(one.data.proposal).toMatchObject({
        id: 't_1',
        prerequisites: null,
      })
    },
  )

  it('returns nothing of a conference of another organization', async () => {
    // Only a wrong envelope could pair them; the query still refuses it.
    const r = await gql(LIST, organizer({ conferenceId: 'conf_b' }))
    expect(r).toEqual({ data: { proposals: [] } })
  })

  it('leaves out Studio copies of talks, reviews and invitations', async () => {
    const before = await gql(LIST)
    dataset.push(
      ...['drafts.', 'versions.r1.'].flatMap((p) => [
        talk(`${p}t_1`, 'conf_a'),
        review(`${p}r_1`, 't_1', 'sp_2', 5),
        { ...seed().find((d) => d._id === 'inv_1')!, _id: `${p}inv_1` },
        // Would make sp_2 a returning speaker.
        talk(`${p}t_old`, 'conf_a_old', {
          status: 'accepted',
          speakers: [ref('sp_2')],
        }),
      ]),
    )
    expect(await gql(LIST)).toEqual(before)
  })

  it.each([[null], [{}], ['x']])(
    'fails when Sanity answers %j instead of a list',
    async (answer) => {
      const evaluate = fetch.getMockImplementation()!
      fetch.mockImplementation(async (q, params) =>
        q === ORGANIZER_LIST ? answer : evaluate(q, params),
      )
      try {
        const r = await gql('{ proposals { id } }')
        expect(r.data ?? null).toBeNull()
        expect(r.errors).toHaveLength(1)
      } finally {
        fetch.mockImplementation(evaluate)
      }
    },
  )

  it('reads the list once per request, and audits every alias', async () => {
    const q = '{ a: proposals { id } b: proposals { id } }'
    const reads = () => fetch.mock.calls.filter(([g]) => g === ORGANIZER_LIST)
    const r = await gql(q, operator())
    expect(r.data.a).toHaveLength(2)
    expect(r.data.b).toEqual(r.data.a)
    expect(reads()).toHaveLength(1)
    expect(audit).toHaveBeenCalledTimes(2)
    await gql(q, operator())
    expect(reads()).toHaveLength(2)
  })

  // The real filter, order and slice, without the projection: its subqueries
  // scan the dataset once per row, which took 18 seconds in CI.
  it('refuses to answer above the row cap', async () => {
    const rowsOnly = ORGANIZER_LIST.slice(0, ORGANIZER_LIST.indexOf(']{') + 1)
    const evaluate = fetch.getMockImplementation()!
    const people = seed().filter((d) => d._type !== 'talk')
    const read = async (n: number) => {
      dataset = [
        ...people,
        ...Array.from({ length: n }, (_, i) => talk(`t_${i}`, 'conf_a')),
      ]
      fetch.mockImplementation((q, params) =>
        evaluate(q === ORGANIZER_LIST ? rowsOnly : q, params),
      )
      try {
        return await gql('{ proposals { id } }')
      } finally {
        fetch.mockImplementation(evaluate)
      }
    }
    expect((await read(MAX_PROPOSALS)).data.proposals).toHaveLength(
      MAX_PROPOSALS,
    )
    const r = await read(MAX_PROPOSALS + 1)
    expect(r.data ?? null).toBeNull()
    expect(r.errors).toHaveLength(1)
  })
})

describe('proposal', () => {
  it('returns the reviews and the speakers’ other talks', async () => {
    dataset.push(talk('t_more', 'conf_a', { topics: [ref('topic_1')] }))
    const r = await gql(ONE, organizer(), { id: 't_1' })
    expect(r.errors).toBeUndefined()
    const p = r.data.proposal
    expect(p).toMatchObject({
      id: 't_1',
      updatedAt: '2026-01-02T00:00:00Z',
      conferenceId: 'conf_a',
      withdrawnReason: null,
      description: STORED,
      prerequisites: 'Bring a laptop',
      reviewStats: { count: 2, total: 7.5 },
      reviewedByMe: true,
    })
    expect(p.reviews).toEqual([
      {
        id: 'r_2',
        createdAt: '2026-02-02T00:00:00Z',
        updatedAt: '2026-02-02T01:00:00Z',
        comment: 'r_2 comment',
        content: 2,
        relevance: 3,
        speaker: 4,
        reviewer: { id: 'sp_2', name: null, image: null },
      },
      {
        id: 'r_1',
        createdAt: '2026-02-01T00:00:00Z',
        updatedAt: '2026-02-01T01:00:00Z',
        comment: 'r_1 comment',
        content: 1,
        relevance: 2,
        speaker: 3,
        reviewer: {
          id: 'sp_org',
          name: 'Organizer',
          image: 'https://img.example/org.png',
        },
      },
    ])
    expect(p.speakers[1]).toMatchObject({
      id: 'sp_1',
      title: 'Engineer',
      bio: 'Bio',
      links: ['https://one.example'],
    })
    // Not the open proposal, not a draft.
    expect(p.speakers[1].submittedTalks.map((t: Doc) => t.id).sort()).toEqual([
      't_more',
      't_odd',
    ])
    expect(p.speakers[0].submittedTalks).toEqual([])
  })

  it('keeps review averages inside the organization', async () => {
    const r = await gql(ONE, organizer(), { id: 't_1' })
    const previous = Object.fromEntries(
      r.data.proposal.speakers[1].previousAcceptedTalks.map((t: Doc) => [
        t.id,
        t,
      ]),
    )
    expect(Object.keys(previous).sort()).toEqual(['t_b', 't_old'])
    expect(previous.t_old).toMatchObject({
      conferenceId: 'conf_a_old',
      topics: [{ id: 'topic_1', title: 'Topic' }],
      reviewStats: {
        count: 1,
        content: 3,
        relevance: 4,
        speaker: 5,
        total: 12,
      },
    })
    expect(previous.t_b).toMatchObject({
      title: 't_b title',
      reviewStats: null,
    })
  })

  it('opens an earlier edition and a draft of the organization', async () => {
    for (const id of ['t_old', 't_draft'])
      expect((await gql(ONE, organizer(), { id })).data.proposal.id).toBe(id)
  })

  it('answers every other id alike', async () => {
    dataset.push(
      talk('drafts.t_1', 'conf_a'),
      talk('versions.r1.t_1', 'conf_a'),
      { ...talk('sched_1', 'conf_a'), _type: 'schedule' },
    )
    const missing = await gql(ONE, organizer(), { id: 'nope' })
    expect(code(missing)).toEqual(['NOT_FOUND'])
    for (const id of [
      't_b', // another organization
      'drafts.t_1',
      'versions.r1.t_1',
      'sched_1', // of the conference, but not a talk
      '',
      '"] | *[',
    ])
      expect(await gql(ONE, organizer(), { id }), id).toEqual(missing)
  })

  it('leaves out Studio copies of reviews and of other talks', async () => {
    const before = await gql(ONE, organizer(), { id: 't_1' })
    dataset.push(
      ...['drafts.', 'versions.r1.'].flatMap((p) => [
        review(`${p}r_1`, 't_1', 'sp_2', 5),
        review(`${p}r_old`, 't_old', 'sp_2', 5),
        talk(`${p}t_odd`, 'conf_a'),
        talk(`${p}t_old`, 'conf_a_old', { status: 'accepted' }),
      ]),
    )
    expect(await gql(ONE, organizer(), { id: 't_1' })).toEqual(before)
  })
})

describe('an operator', () => {
  it('gets what an organizer gets, but reviewedByMe is unknown', async () => {
    const list = await gql(LIST)
    expect(list.data.proposals).toHaveLength(2)
    for (const p of list.data.proposals) p.reviewedByMe = null
    expect(await gql(LIST, operator())).toEqual(list)
    const one = await gql(ONE, organizer(), { id: 't_1' })
    expect(one.data.proposal.reviews).toHaveLength(2)
    one.data.proposal.reviewedByMe = null
    expect(await gql(ONE, operator(), { id: 't_1' })).toEqual(one)
  })

  it('reads one organization at a time, and a miss is audited too', async () => {
    const r = await gql(ONE, operator(), { id: 't_b' })
    expect(code(r)).toEqual(['NOT_FOUND'])
    expect(audit.mock.calls.map(([e]) => e.proposalId)).toEqual(['t_b'])
  })

  it('writes one audit row per read in a request', async () => {
    const q =
      '{ a: proposal(id: "t_1") { id } b: proposal(id: "t_old") { id } }'
    expect((await gql(q, operator())).errors).toBeUndefined()
    expect(audit.mock.calls.map(([e]) => e.proposalId).sort()).toEqual([
      't_1',
      't_old',
    ])
  })
})

describe('what leaves', () => {
  it('no private speaker field, feedback code or reviewer address', async () => {
    const all = JSON.stringify([
      await gql(LIST),
      await gql(ONE, organizer(), { id: 't_1' }),
    ])
    expect(all).toContain('one@x.no')
    expect(all).not.toMatch(/PRIVATE|REVIEWER-EMAIL/)
  })

  it("never returns the asset id of a speaker's file (#2181)", async () => {
    dataset.push({
      _id: 'file-asset',
      _type: 'sanity.fileAsset',
      url: 'https://cdn.example/f.pdf',
    })
    dataset.find((d) => d._id === 't_1')!.attachments = [
      {
        _type: 'fileAttachment',
        _key: 'f1',
        file: { asset: ref('file-asset') },
      },
    ]
    const A = 'attachments { key url assetRef }'
    const want = [
      { key: 'f1', url: 'https://cdn.example/f.pdf', assetRef: null },
    ]
    const one = await gql(
      `query($id: ID!) { proposal(id: $id) { ${A} } }`,
      organizer(),
      { id: 't_1' },
    )
    expect(one.data.proposal.attachments).toEqual(want)
    const list = await gql(`{ proposals { id ${A} } }`, organizer())
    expect(
      list.data.proposals.find((p: { id: string }) => p.id === 't_1')
        .attachments,
    ).toEqual(want)
  })

  const fields = (t: string) =>
    Object.keys((schema.getType(t) as GraphQLObjectType).getFields()).sort()

  it('the list type has averages only, and no type has more than listed', () => {
    const base = [
      'attachments',
      'audiences',
      'coSpeakerInvitations',
      'createdAt',
      'description',
      'format',
      'id',
      'language',
      'level',
      'outline',
      'prerequisites',
      'reviewStats',
      'reviewedByMe',
      'speakers',
      'status',
      'title',
      'topics',
    ]
    expect(fields('OrganizerProposal')).toEqual(base)
    expect(fields('OrganizerProposalDetail')).toEqual(
      [
        ...base,
        'conferenceId',
        'reviews',
        'updatedAt',
        'withdrawnReason',
      ].sort(),
    )
    const speaker = [
      'email',
      'flags',
      'hasPreviousAcceptedTalk',
      'id',
      'image',
      'name',
    ]
    expect(fields('OrganizerProposalSpeaker')).toEqual(speaker)
    expect(fields('OrganizerProposalSpeakerDetail')).toEqual(
      [
        ...speaker,
        'bio',
        'links',
        'previousAcceptedTalks',
        'submittedTalks',
        'title',
      ].sort(),
    )
    expect(fields('OrganizerProposalReviewer')).toEqual(['id', 'image', 'name'])
    expect(fields('OrganizerProposalReview')).toEqual([
      'comment',
      'content',
      'createdAt',
      'id',
      'relevance',
      'reviewer',
      'speaker',
      'updatedAt',
    ])
    expect(fields('OrganizerSpeakerTalk')).toEqual([
      'conferenceId',
      'createdAt',
      'id',
      'reviewStats',
      'status',
      'title',
      'topics',
    ])
    expect(fields('CoSpeakerInvitation')).toEqual([
      'createdAt',
      'declineReason',
      'expiresAt',
      'id',
      'invitedEmail',
      'invitedName',
      'lastRemindedAt',
      'respondedAt',
      'status',
    ])
  })
})

describe('toReviewStats equals the site’s summarizeReviews', () => {
  const live = [
    { score: { content: 1, relevance: 2, speaker: 4 } },
    { score: { content: 5, relevance: 3 } },
    { score: null },
  ]
  const folded = {
    count: 7,
    content: 3.333,
    relevance: 2.667,
    speaker: 4.143,
    total: 10.143,
    foldedAt: '2026-01-01T00:00:00Z',
  }
  it.each([
    ['none', [], null],
    ['live', live, null],
    ['folded', [], folded],
    ['live and folded', live, folded],
    [
      'live with a summary not yet folded',
      live,
      { ...folded, foldedAt: undefined },
    ],
  ])('%s', (_, reviews, summary) => {
    expect(toReviewStats(reviews, summary)).toEqual(
      summarizeReviews(reviews, summary),
    )
  })
})
