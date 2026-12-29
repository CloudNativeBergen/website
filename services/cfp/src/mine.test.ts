/**
 * @vitest-environment node
 *
 * A speaker's own proposals (#2078) through the Worker fetch handler: real
 * envelope crypto, the real GROQ evaluated by groq-js over a two-org
 * dataset, and Sanity writes applied to that dataset with revision checks.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { GraphQLObjectType } from 'graphql'
import { evaluate, parse } from 'groq-js'
import {
  ENVELOPE_HEADER,
  createSigner,
  generateEnvelopeKeyPair,
  type Envelope,
  type TenantEnvelope,
} from '@runkonf/tenancy'
import type { CfpWindow, SpeakerLink } from './data/mine'

vi.mock('jose', async () => {
  const { createRequire } = await import('node:module')
  const { pathToFileURL } = await import('node:url')
  const require = createRequire(import.meta.url)
  return import(pathToFileURL(require.resolve('jose')).href)
})

type Doc = Record<string, unknown> & { _id: string }
const ref = (_ref: string) => ({ _type: 'reference', _ref })
const blocks = (text: string) => [
  { _type: 'block', children: [{ _type: 'span', text }] },
]
// Not creation order, so the sort is visible.
const UPDATED: Record<string, string> = {
  t_sub: '2026-03-01T00:00:00Z',
  t_draft: '2026-03-02T00:00:00Z',
  t_acc: '2026-03-03T00:00:00Z',
  t_del: '2026-03-04T00:00:00Z',
  t_rej: '2026-03-05T00:00:00Z',
}
const talk = (
  id: string,
  conf: string,
  status: string,
  speakers: string[],
) => ({
  _id: id,
  _rev: 'r0',
  _type: 'talk',
  _createdAt: '2026-01-01T00:00:00Z',
  _updatedAt: UPDATED[id] ?? '2026-01-01T00:00:00Z',
  conference: ref(conf),
  status,
  title: `${id} title`,
  description: blocks(`${id} abstract`),
  format: 'presentation_25',
  level: 'beginner',
  language: 'english',
  audiences: ['developer'],
  topics: [ref(`topic_${conf}`)],
  tos: true,
  speakers: speakers.map(ref),
  // Never leaves.
  reviewSummary: { average: 4.2 },
  organizerNote: 'PRIVATE note',
})

let dataset: Doc[]
const seed = (): Doc[] => [
  ...['conf_a', 'conf_b'].flatMap((c) => [
    {
      _id: c,
      _type: 'conference',
      organization: ref(c === 'conf_a' ? 'org_a' : 'org_b'),
      topics: [ref(`topic_${c}`)],
      formats: ['presentation_25'],
    },
    { _id: `topic_${c}`, _type: 'topic', title: 't' },
  ]),
  {
    _id: 'sp_me',
    _type: 'speaker',
    name: 'Me',
    providers: ['github:1'],
    email: 'me@x.no',
    slug: { current: 'me' },
    imageURL: 'https://avatars.example/me.png',
    title: 'Engineer',
    bio: 'Me bio',
    links: ['https://me.example'],
    consent: {
      dataProcessing: { granted: true, grantedAt: '2026-01-01' },
      marketing: { granted: false },
      publicProfile: { granted: true },
    },
  },
  {
    _id: 'sp_co',
    _type: 'speaker',
    name: 'Co',
    knownEmails: ['co@x.no'],
    email: 'co@x.no',
    title: 'Co title',
    bio: 'CO-BIO',
    links: ['https://co.example'],
    consent: {
      dataProcessing: { granted: true },
      marketing: { granted: true },
      publicProfile: { granted: true },
      photography: { granted: true },
    },
  },
  { _id: 'sp_other', _type: 'speaker', name: 'Other', providers: ['github:9'] },
  // An organizer added this address off a ticket: it never links a login.
  {
    _id: 'sp_granted',
    _type: 'speaker',
    knownEmails: ['g@x.no'],
    ticketEmailGrants: [{ email: 'g@x.no' }],
  },
  talk('t_sub', 'conf_a', 'submitted', ['sp_me', 'sp_co']),
  talk('t_draft', 'conf_a', 'draft', ['sp_me']),
  talk('t_acc', 'conf_a', 'accepted', ['sp_me']),
  talk('t_rej', 'conf_a', 'rejected', ['sp_me']),
  talk('t_other', 'conf_a', 'submitted', ['sp_other']),
  talk('t_b', 'conf_b', 'submitted', ['sp_me']),
  talk('t_del', 'conf_a', 'deleted', ['sp_me']),
  {
    _id: 'inv_1',
    _type: 'coSpeakerInvitation',
    proposal: ref('t_sub'),
    invitedEmail: 'new@x.no',
    invitedName: 'New',
    status: 'pending',
    expiresAt: '2099-01-01T00:00:00Z',
    createdAt: '2026-02-01T00:00:00Z',
    declineReason: 'Too busy',
    lastRemindedAt: '2026-02-03T00:00:00Z',
  },
  {
    _id: 'inv_2',
    _type: 'coSpeakerInvitation',
    proposal: ref('t_sub'),
    invitedEmail: 'old@x.no',
    status: 'pending',
    expiresAt: '2026-01-02T00:00:00Z',
    createdAt: '2026-01-01T00:00:00Z',
  },
  {
    _id: 'sched_1',
    _type: 'schedule',
    conference: ref('conf_a'),
    date: '2099-06-01',
    tracks: [
      {
        trackTitle: 'Main',
        talks: [{ talk: ref('t_acc'), startTime: '10:00', endTime: '10:25' }],
      },
    ],
  },
]

const fetch = vi.fn(async (q: string, params: Record<string, unknown>) =>
  (await evaluate(parse(q), { dataset, params })).get(),
)
const create = vi.fn(async (doc: Doc) => {
  dataset.push({ ...doc, _rev: 'r0', _createdAt: '2026-06-01T00:00:00Z' })
  return doc
})
const patch = (id: string) => {
  let set: Record<string, unknown> = {}
  let rev: string | undefined
  const p = {
    set: (o: Record<string, unknown>) => ((set = o), p),
    ifRevisionId: (r: string) => ((rev = r), p),
    commit: async () => {
      const d = dataset.find((x) => x._id === id)!
      if (rev && d._rev !== rev) throw new Error('rev mismatch')
      Object.assign(d, set, { _rev: `${d._rev}+` })
      return d
    },
  }
  return p
}
vi.mock('@sanity/client', () => ({
  createClient: () => ({ fetch, create, patch }),
}))

// konf-notifications (epic #2215): capture the binding calls and what
// reaches waitUntil.
const cf = vi.hoisted(() => ({
  env: {} as Record<string, unknown>,
  pending: [] as Promise<unknown>[],
}))
vi.mock('cloudflare:workers', () => ({
  env: cf.env,
  waitUntil: (p: Promise<unknown>) => cf.pending.push(p),
}))
const sent = vi.fn<(e: unknown) => Promise<void>>(async () => {})
/** Let the lazy import settle, then wait for every waitUntil promise. */
const settled = async () => {
  await new Promise((r) => setTimeout(r, 0))
  await Promise.all(cf.pending)
}

const mergeText = vi.hoisted(() => vi.fn())
vi.mock('./data/rich-text', async (original) => {
  const real = await original<typeof import('./data/rich-text')>()
  mergeText.mockImplementation(real.mergeText)
  return { ...real, mergeText }
})

const { default: worker } = await import('./worker')
const { schema } = await import('./subgraph')
const { ONE: ONE_TALK } = await import('./data/mine')

const PROFILE = {
  name: 'Me Speaker',
  bio: 'My bio',
  links: ['https://me.example'],
  photoKey: 'profiles/me.jpg',
}
const LINKS: Record<string, SpeakerLink> = {
  u_me: { providers: ['github:1'], emails: [], profile: PROFILE },
  u_co: { providers: [], emails: ['co@x.no'], profile: null },
  u_granted: { providers: [], emails: ['g@x.no'], profile: null },
}
const link = vi.fn(async (u: string) => structuredClone(LINKS[u]))
const OPEN: CfpWindow = {
  cfpStartDate: '2026-01-01',
  cfpEndDate: '2099-12-31',
  programDate: null,
  startDate: '2099-06-01',
}
let win: CfpWindow | null
const cfpWindow = vi.fn(async () => win)

const keys = await generateEnvelopeKeyPair()
const signer = await createSigner(keys.privatePem)
const env = {
  GATEWAY_PUBLIC_KEY: keys.publicPem,
  SANITY_PROJECT_ID: 'p',
  SANITY_DATASET: 'd',
  SANITY_API_TOKEN_READ: 't',
  SANITY_API_TOKEN_WRITE: 'w',
  IDENTITY: { link },
  CONFERENCE: { cfpWindow },
}
const as = (
  userId: string,
  orgId = 'org_a',
  conferenceId = 'conf_a',
): Envelope => ({
  typ: 'tenant',
  orgId,
  conferenceId,
  userId,
  orgRole: null,
  scopes: [],
})

async function gql(query: string, who: Envelope, variables = {}) {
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
const F = 'id status title abstract format speakers { id name }'
const ONE = `query($id: ID!) { myProposal(id: $id) { ${F} } }`
const LIST = `{ myProposals { ${F} } }`
const UPDATE = `mutation($id: ID!, $input: UpdateMyProposalInput!) { updateMyProposal(id: $id, input: $input) { ${F} } }`
const WITHDRAW = `mutation($id: ID!, $reason: String! = "Cannot travel") { withdrawMyProposal(id: $id, reason: $reason) { ${F} withdrawnReason } }`
const SUBMIT = `mutation($input: SubmitProposalInput!) { submitProposal(input: $input) { ${F} } }`
const INPUT = {
  title: 'New talk',
  abstract: 'Para one.\n\nPara two.',
  format: 'presentation_25',
  level: 'beginner',
  language: 'english',
  audiences: ['developer'],
  topicIds: ['topic_conf_a'],
  tos: true,
}
const doc = (id: string) => dataset.find((d) => d._id === id)!
const errOf = (r: {
  errors?: { message: string; extensions?: { code?: string } }[]
}) => r.errors?.map((e) => ({ message: e.message, code: e.extensions?.code }))

beforeEach(() => {
  dataset = seed()
  win = { ...OPEN }
  cf.pending.length = 0
  sent.mockReset()
  cf.env.NOTIFICATIONS = { send: sent }
})

describe('notifications after commit (#2215)', () => {
  it('submit and withdraw hand konf-notifications the tenant, the proposal and the actor', async () => {
    const r = await gql(SUBMIT, as('u_me'), { input: INPUT })
    const id = r.data.submitProposal.id
    await gql(WITHDRAW, as('u_me'), { id: 't_acc' })
    await settled()
    expect(sent.mock.calls.map((c) => c[0])).toEqual([
      {
        type: 'proposal.submitted',
        id: `proposal.submitted:${id}`,
        orgId: 'org_a',
        conferenceId: 'conf_a',
        proposalId: id,
        actorSpeakerId: 'sp_me',
      },
      {
        type: 'proposal.withdrawn',
        id: 'proposal.withdrawn:t_acc:r0+',
        orgId: 'org_a',
        conferenceId: 'conf_a',
        proposalId: 't_acc',
        actorSpeakerId: 'sp_me',
        previousStatus: 'accepted',
      },
    ])
  })

  it('a refused mutation sends nothing', async () => {
    await gql(WITHDRAW, as('u_me'), { id: 't_draft' })
    await settled()
    expect(sent).not.toHaveBeenCalled()
  })

  it('the mutation succeeds when send throws, rejects, or the binding is missing', async () => {
    sent.mockImplementationOnce(() => {
      throw new Error('boom')
    })
    const a = await gql(SUBMIT, as('u_me'), { input: INPUT })
    sent.mockRejectedValueOnce(new Error('down'))
    const b = await gql(WITHDRAW, as('u_me'), { id: 't_sub' })
    delete cf.env.NOTIFICATIONS
    const c = await gql(WITHDRAW, as('u_me'), { id: 't_acc' })
    await settled()
    expect(a.errors).toBeUndefined()
    expect(a.data.submitProposal.status).toBe('submitted')
    expect(b.data.withdrawMyProposal.status).toBe('withdrawn')
    expect(c.data.withdrawMyProposal.status).toBe('withdrawn')
    expect(sent).toHaveBeenCalledTimes(2)
  })
})

describe('myProposals / myProposal', () => {
  it('lists my proposals in this conference, co-spoken and deleted included, newest update first', async () => {
    const me = await gql(
      `{ myProposals { id status updatedAt createdAt } }`,
      as('u_me'),
    )
    expect(me.errors).toBeUndefined()
    // The site's getProposals: no status filter, `_updatedAt desc` within a
    // conference.
    expect(me.data.myProposals).toEqual(
      ['t_rej', 't_del', 't_acc', 't_draft', 't_sub'].map((id) => ({
        id,
        status: doc(id).status,
        updatedAt: doc(id)._updatedAt,
        createdAt: '2026-01-01T00:00:00Z',
      })),
    )
    expect(JSON.stringify(me)).not.toContain('PRIVATE')
  })

  it('a deleted proposal reads with its status and cannot be changed or counted', async () => {
    const r = await gql(ONE, as('u_me'), { id: 't_del' })
    expect(r.data.myProposal.status).toBe('deleted')
    expect(
      errOf(
        await gql(UPDATE, as('u_me'), { id: 't_del', input: { title: 'x' } }),
      )?.[0].code,
    ).toBe('FORBIDDEN')
    expect(
      errOf(await gql(WITHDRAW, as('u_me'), { id: 't_del' }))?.[0].code,
    ).toBe('FORBIDDEN')
    expect(doc('t_del').title).toBe('t_del title')
  })

  it("speaker fields: title for every speaker; bio, links and consent on the caller's own entry only", async () => {
    const q = `query($id: ID!) { myProposal(id: $id) { speakers { id title bio links consent { dataProcessing marketing publicProfile photography } } } }`
    const mine = await gql(q, as('u_me'), { id: 't_sub' })
    expect(mine.errors).toBeUndefined()
    expect(mine.data.myProposal.speakers).toEqual([
      {
        id: 'sp_me',
        title: 'Engineer',
        bio: 'Me bio',
        links: ['https://me.example'],
        consent: {
          dataProcessing: true,
          marketing: false,
          publicProfile: true,
          photography: false,
        },
      },
      { id: 'sp_co', title: 'Co title', bio: null, links: [], consent: null },
    ])
    // The same talk read by the co-speaker: the mirror image.
    const co = await gql(q, as('u_co'), { id: 't_sub' })
    expect(co.data.myProposal.speakers).toEqual([
      { id: 'sp_me', title: 'Engineer', bio: null, links: [], consent: null },
      {
        id: 'sp_co',
        title: 'Co title',
        bio: 'CO-BIO',
        links: ['https://co.example'],
        consent: {
          dataProcessing: true,
          marketing: true,
          publicProfile: true,
          photography: true,
        },
      },
    ])
    expect(JSON.stringify(mine)).not.toMatch(/CO-BIO|co\.example/)
  })

  it('invitations carry declineReason and lastRemindedAt, as the site shows them', async () => {
    const r = await gql(
      `query($id: ID!) { myProposal(id: $id) { coSpeakerInvitations { id declineReason lastRemindedAt } } }`,
      as('u_me'),
      { id: 't_sub' },
    )
    expect(r.data.myProposal.coSpeakerInvitations).toEqual([
      {
        id: 'inv_1',
        declineReason: 'Too busy',
        lastRemindedAt: '2026-02-03T00:00:00Z',
      },
      { id: 'inv_2', declineReason: null, lastRemindedAt: null },
    ])
  })

  it('another speaker’s proposal is NOT_FOUND exactly like a nonexistent id', async () => {
    const foreign = await gql(ONE, as('u_me'), { id: 't_other' })
    const missing = await gql(ONE, as('u_me'), { id: 'nope' })
    expect(errOf(foreign)).toEqual([
      { message: 'Proposal not found', code: 'NOT_FOUND' },
    ])
    expect(errOf(foreign)).toEqual(errOf(missing))
    expect(foreign.data).toEqual(missing.data)
    // Writes refuse the same way and change nothing.
    for (const q of [
      [UPDATE, { id: 't_other', input: { title: 'x' } }],
      [WITHDRAW, { id: 't_other' }],
    ] as const)
      expect(errOf(await gql(q[0], as('u_me'), q[1]))).toEqual(errOf(missing))
    expect(doc('t_other').title).toBe('t_other title')
    expect(doc('t_other').status).toBe('submitted')
  })

  it('a co-speaker reads the proposal, matched by a verified email', async () => {
    const r = await gql(ONE, as('u_co'), { id: 't_sub' })
    expect(r.errors).toBeUndefined()
    expect(r.data.myProposal).toMatchObject({
      id: 't_sub',
      status: 'submitted',
      abstract: 't_sub abstract',
      speakers: [
        { id: 'sp_me', name: 'Me' },
        { id: 'sp_co', name: 'Co' },
      ],
    })
  })

  it('a ticket-granted email links no speaker', async () => {
    const r = await gql(LIST, as('u_granted'))
    expect(r.data.myProposals).toEqual([])
  })

  it("another conference's proposal is invisible, the same NOT_FOUND", async () => {
    const r = await gql(ONE, as('u_me'), { id: 't_b' })
    expect(errOf(r)).toEqual(errOf(await gql(ONE, as('u_me'), { id: 'nope' })))
    // In its own tenant it is there.
    const b = await gql(ONE, as('u_me', 'org_b', 'conf_b'), { id: 't_b' })
    expect(b.data.myProposal.id).toBe('t_b')
    // A forged pair (org_b naming conf_a) sees nothing.
    const forged = await gql(LIST, as('u_me', 'org_b', 'conf_a'))
    expect(forged.data.myProposals).toEqual([])
  })

  it('refuses the user lane; an anonymous envelope has no proposals', async () => {
    const user = await gql(LIST, { typ: 'user', userId: 'u_me' })
    expect(errOf(user)?.[0].code).toBe('FORBIDDEN')
    const anon = await gql(LIST, {
      ...(as('u_me') as TenantEnvelope),
      userId: null,
    })
    expect(anon).toEqual({ data: { myProposals: [] } })
    expect(link).not.toHaveBeenCalled()
  })
})

describe('without SANITY_API_TOKEN_WRITE', () => {
  it('reads still work and every write refuses with SERVICE_UNAVAILABLE', async () => {
    const saved = env.SANITY_API_TOKEN_WRITE
    ;(env as { SANITY_API_TOKEN_WRITE?: string }).SANITY_API_TOKEN_WRITE =
      undefined
    try {
      const list = await gql(`{ myProposals { id } }`, as('u_me'), {})
      expect(list.errors).toBeUndefined()
      const r = await gql(SUBMIT, as('u_me'), { input: INPUT })
      expect(r.data?.submitProposal ?? null).toBeNull()
      expect(r.errors?.[0]?.extensions?.code).toBe('SERVICE_UNAVAILABLE')
    } finally {
      env.SANITY_API_TOKEN_WRITE = saved
    }
  })
})

describe('submitProposal', () => {
  it('submits, and snapshots the profile without writing back to it', async () => {
    const r = await gql(SUBMIT, as('u_me'), { input: INPUT })
    expect(r.errors).toBeUndefined()
    expect(r.data.submitProposal).toMatchObject({
      status: 'submitted',
      title: 'New talk',
      abstract: 'Para one.\n\nPara two.',
      speakers: [{ id: 'sp_me', name: 'Me' }],
    })
    const d = doc(r.data.submitProposal.id)
    expect(d.conference).toEqual(ref('conf_a'))
    expect(d.speakerSnapshot).toMatchObject({
      speaker: { _type: 'reference', _ref: 'sp_me', _weak: true },
      ...PROFILE,
    })
    // The identity binding offers only `link`; the profile is unchanged.
    expect(Object.keys(env.IDENTITY)).toEqual(['link'])
    expect(LINKS.u_me.profile).toEqual({
      name: 'Me Speaker',
      bio: 'My bio',
      links: ['https://me.example'],
      photoKey: 'profiles/me.jpg',
    })
  })

  it.each([
    ['no conference row', null],
    ['no dates', { ...OPEN, cfpStartDate: null }],
    ['closed', { ...OPEN, cfpEndDate: '2026-01-02' }],
    ['not yet open', { ...OPEN, cfpStartDate: '2099-01-01' }],
  ])('a closed CFP refuses submit (%s)', async (_, w) => {
    win = w
    const before = dataset.length
    const r = await gql(SUBMIT, as('u_me'), { input: INPUT })
    expect(errOf(r)).toEqual([
      { message: 'The Call for Papers is closed', code: 'FORBIDDEN' },
    ])
    expect(dataset.length).toBe(before)
  })

  it("refuses a topic outside the conference and the site's strict rules", async () => {
    for (const input of [
      { ...INPUT, topicIds: ['topic_conf_b'] },
      { ...INPUT, tos: false },
      { ...INPUT, format: 'keynote' },
      { ...INPUT, prerequisites: 'k8s' },
    ])
      expect(errOf(await gql(SUBMIT, as('u_me'), { input }))?.[0].code).toBe(
        'BAD_USER_INPUT',
      )
  })

  it('refuses a fourth active proposal', async () => {
    dataset.push(talk('t_x', 'conf_a', 'confirmed', ['sp_me']))
    dataset.push(talk('t_y', 'conf_a', 'waitlisted', ['sp_me']))
    const r = await gql(SUBMIT, as('u_me'), { input: INPUT })
    expect(errOf(r)?.[0].code).toBe('FORBIDDEN')
  })

  it('refuses a user with no linked speaker', async () => {
    const r = await gql(SUBMIT, as('u_granted'), { input: INPUT })
    expect(errOf(r)?.[0].code).toBe('FORBIDDEN')
    expect(create).not.toHaveBeenCalled()
  })
})

describe('updateMyProposal', () => {
  it('edits a submitted proposal while the CFP is open, co-speaker too', async () => {
    const r = await gql(UPDATE, as('u_co'), {
      id: 't_sub',
      input: { title: 'Better', level: 'advanced' },
    })
    expect(r.errors).toBeUndefined()
    expect(doc('t_sub')).toMatchObject({ title: 'Better', level: 'advanced' })
  })

  it('refuses a draft or submitted edit once the CFP has closed', async () => {
    win = { ...OPEN, cfpEndDate: '2026-01-02' }
    for (const id of ['t_sub', 't_draft'])
      expect(
        errOf(await gql(UPDATE, as('u_me'), { id, input: { title: 'x' } }))?.[0]
          .code,
      ).toBe('FORBIDDEN')
    expect(doc('t_sub').title).toBe('t_sub title')
  })

  it('after acceptance only title and abstract change', async () => {
    win = { ...OPEN, cfpEndDate: '2026-01-02' }
    const ok = await gql(UPDATE, as('u_me'), {
      id: 't_acc',
      input: { title: 'Accepted v2', abstract: 'New abstract' },
    })
    expect(ok.errors).toBeUndefined()
    expect(ok.data.updateMyProposal).toMatchObject({
      title: 'Accepted v2',
      abstract: 'New abstract',
    })
    for (const input of [
      { format: 'workshop_120' },
      { title: 'x', level: 'advanced' },
      { topicIds: ['topic_conf_a'] },
    ]) {
      const r = await gql(UPDATE, as('u_me'), { id: 't_acc', input })
      expect(errOf(r)?.[0]).toEqual({
        message: 'After acceptance only the title and abstract can change',
        code: 'FORBIDDEN',
      })
    }
    expect(doc('t_acc')).toMatchObject({
      title: 'Accepted v2',
      format: 'presentation_25',
      level: 'beginner',
    })
  })

  it('after the program is published nothing changes', async () => {
    win = { ...OPEN, programDate: '2026-01-01' }
    const r = await gql(UPDATE, as('u_me'), {
      id: 't_acc',
      input: { title: 'Late' },
    })
    expect(errOf(r)?.[0].code).toBe('FORBIDDEN')
    // A failed date read counts as published.
    cfpWindow.mockRejectedValueOnce(new Error('down'))
    win = { ...OPEN }
    const down = await gql(UPDATE, as('u_me'), {
      id: 't_acc',
      input: { title: 'Late' },
    })
    expect(errOf(down)?.[0].code).toBe('FORBIDDEN')
    expect(doc('t_acc').title).toBe('t_acc title')
  })

  it('validates the fields a draft update sets', async () => {
    for (const input of [
      { format: 'keynote' },
      { level: 'expert' },
      { language: 'klingon' },
      { audiences: ['ceo'] },
      { capacity: 0 },
      { capacity: 300 },
      { outline: 'x'.repeat(2001) },
    ])
      expect(
        errOf(await gql(UPDATE, as('u_me'), { id: 't_draft', input }))?.[0]
          .code,
      ).toBe('BAD_USER_INPUT')
    expect(doc('t_draft').format).toBe('presentation_25')
    const ok = await gql(UPDATE, as('u_me'), {
      id: 't_draft',
      input: { level: 'advanced' },
    })
    expect(ok.errors).toBeUndefined()
  })

  it('refuses capacity below the confirmed sign-ups (#2211)', async () => {
    const signup = (n: number, status: string, conf = 'conf_a') => ({
      _id: `su_${n}`,
      _type: 'workshopSignup',
      workshop: ref('t_sub'),
      conference: ref(conf),
      status,
    })
    dataset.push(
      signup(1, 'confirmed'),
      signup(2, 'confirmed'),
      signup(3, 'waitlist'),
      signup(4, 'confirmed', 'conf_b'),
    )
    doc('t_sub').capacity = 10
    const r = await gql(UPDATE, as('u_me'), {
      id: 't_sub',
      input: { capacity: 1 },
    })
    expect(errOf(r)?.[0]).toEqual({
      message: 'Cannot reduce capacity below current signup count (2)',
      code: 'CONFLICT',
    })
    expect(doc('t_sub').capacity).toBe(10)
    const ok = await gql(UPDATE, as('u_me'), {
      id: 't_sub',
      input: { capacity: 2 },
    })
    expect(ok.errors).toBeUndefined()
    expect(doc('t_sub').capacity).toBe(2)
  })

  it('refuses a rejected proposal', async () => {
    const r = await gql(UPDATE, as('u_me'), {
      id: 't_rej',
      input: { title: 'x' },
    })
    expect(errOf(r)?.[0].code).toBe('FORBIDDEN')
  })
})

describe('withdrawMyProposal', () => {
  it('withdraws a submitted or accepted proposal', async () => {
    for (const id of ['t_sub', 't_acc']) {
      const r = await gql(WITHDRAW, as('u_me'), { id })
      expect(r.data.withdrawMyProposal.status).toBe('withdrawn')
    }
  })

  it('refuses a draft, a rejected one, and within 14 days of the event', async () => {
    for (const id of ['t_draft', 't_rej'])
      expect(errOf(await gql(WITHDRAW, as('u_me'), { id }))?.[0].code).toBe(
        'FORBIDDEN',
      )
    win = { ...OPEN, startDate: new Date(Date.now() + 5 * 864e5).toISOString() }
    expect(
      errOf(await gql(WITHDRAW, as('u_me'), { id: 't_sub' }))?.[0].code,
    ).toBe('FORBIDDEN')
    expect(doc('t_sub').status).toBe('submitted')
  })
})

const FULL = `query($id: ID!) { myProposal(id: $id) {
  description tos withdrawnReason conference { id }
  speakers { id name image slug email }
  scheduleInfo { date trackTitle startTime endTime }
  attachments { key kind attachmentType title filename url uploadedAt }
  coSpeakerInvitations { id invitedEmail invitedName status expiresAt }
} }`
const PT = [
  {
    _type: 'block',
    _key: 'b1',
    style: 'h2',
    markDefs: [{ _type: 'link', _key: 'l1', href: 'https://x.no' }],
    children: [
      { _type: 'span', _key: 's1', text: 'Bold ', marks: ['strong'] },
      { _type: 'span', _key: 's2', text: 'link', marks: ['l1'] },
    ],
  },
  {
    _type: 'block',
    _key: 'b2',
    style: 'normal',
    listItem: 'bullet',
    level: 1,
    markDefs: [],
    children: [{ _type: 'span', _key: 's3', text: 'item', marks: [] }],
  },
]

describe('the portal fields', () => {
  beforeEach(() => {
    Object.assign(doc('t_sub'), {
      attachments: [
        {
          _type: 'urlAttachment',
          _key: 'a1',
          url: 'https://slides.example/1',
          attachmentType: 'slides',
          title: 'Slides',
        },
        {
          _type: 'fileAttachment',
          _key: 'a2',
          file: { asset: ref('file-asset') },
          attachmentType: 'recording',
          filename: 'talk.mp4',
        },
      ],
    })
    dataset.push({
      _id: 'file-asset',
      _type: 'sanity.fileAsset',
      url: 'https://cdn.example/talk.mp4',
    })
  })

  it('returns the site-equivalent values', async () => {
    const r = await gql(FULL, as('u_me'), { id: 't_sub' })
    expect(r.errors).toBeUndefined()
    const p = r.data.myProposal
    expect(p.description).toEqual(doc('t_sub').description)
    expect(p.tos).toBe(true)
    expect(p.withdrawnReason).toBeNull()
    expect(p.conference).toEqual({ id: 'conf_a' })
    expect(p.scheduleInfo).toBeNull()
    expect(p.speakers[0]).toEqual({
      id: 'sp_me',
      name: 'Me',
      image: 'https://avatars.example/me.png',
      slug: 'me',
      email: 'me@x.no',
    })
    expect(p.attachments).toEqual([
      {
        key: 'a1',
        kind: 'url',
        attachmentType: 'slides',
        title: 'Slides',
        filename: null,
        url: 'https://slides.example/1',
        uploadedAt: null,
      },
      {
        key: 'a2',
        kind: 'file',
        attachmentType: 'recording',
        title: null,
        filename: 'talk.mp4',
        url: 'https://cdn.example/talk.mp4',
        uploadedAt: null,
      },
    ])
    // A lapsed pending invite reads expired, as effectiveInvitationStatus does.
    expect(
      p.coSpeakerInvitations.map((i: { id: string; status: string }) => [
        i.id,
        i.status,
      ]),
    ).toEqual([
      ['inv_1', 'pending'],
      ['inv_2', 'expired'],
    ])
    expect(JSON.stringify(r)).not.toContain('PRIVATE')
  })

  it('schedules an accepted talk; a withdrawal records the reason', async () => {
    const r = await gql(FULL, as('u_me'), { id: 't_acc' })
    expect(r.data.myProposal.scheduleInfo).toEqual({
      date: '2099-06-01',
      trackTitle: 'Main',
      startTime: '10:00',
      endTime: '10:25',
    })
    const w = await gql(WITHDRAW, as('u_me'), { id: 't_acc', reason: ' Ill ' })
    expect(w.data.withdrawMyProposal.withdrawnReason).toBe('Ill')
    const blank = await gql(WITHDRAW, as('u_me'), { id: 't_sub', reason: ' ' })
    expect(errOf(blank)?.[0].code).toBe('BAD_USER_INPUT')
    expect(doc('t_sub').status).toBe('submitted')
  })

  it("a co-speaker sees the other speaker's email, as the site shows it", async () => {
    const r = await gql(FULL, as('u_co'), { id: 't_sub' })
    expect(
      r.data.myProposal.speakers.map((x: { email: string }) => x.email),
    ).toEqual(['me@x.no', 'co@x.no'])
  })

  it('a foreign talk is NOT_FOUND, its speakers and emails never leave', async () => {
    const r = await gql(FULL, as('u_co'), { id: 't_other' })
    expect(errOf(r)?.[0].code).toBe('NOT_FOUND')
    expect(r.data?.myProposal ?? null).toBeNull()
  })

  it('Portable Text round-trips through submit and update', async () => {
    const s = await gql(
      `mutation($input: SubmitProposalInput!) { submitProposal(input: $input) { id abstract description } }`,
      as('u_me'),
      { input: { ...INPUT, abstract: undefined, description: PT } },
    )
    expect(s.errors).toBeUndefined()
    expect(s.data.submitProposal.description).toEqual(PT)
    expect(s.data.submitProposal.abstract).toBe('Bold link\n\nitem')
    const u = await gql(
      `mutation($id: ID!, $input: UpdateMyProposalInput!) { updateMyProposal(id: $id, input: $input) { description } }`,
      as('u_me'),
      { id: 't_sub', input: { description: PT.slice(1) } },
    )
    expect(u.data.updateMyProposal.description).toEqual(PT.slice(1))
  })

  it('refuses invalid Portable Text and writes nothing', async () => {
    const span = (o: object) => [
      {
        _type: 'block',
        style: 'normal',
        markDefs: [],
        children: [{ _type: 'span', text: 'x', marks: [], ...o }],
      },
    ]
    const bad = [
      'just a string',
      [{ _type: 'image', asset: ref('x') }],
      [{ ...PT[0], style: 'blockquote' }],
      [{ ...PT[1], listItem: 'checkbox' }],
      span({ marks: ['code'] }),
      span({ marks: ['nolink'] }),
      span({ _type: 'inlineObject' }),
      [
        {
          ...PT[0],
          markDefs: [
            { _type: 'link', _key: 'l1', href: 'javascript:alert(1)' },
          ],
        },
      ],
      ...['data:text/html,x', '//evil.example', '/\\evil.example'].map(
        (href) => [
          { ...PT[0], markDefs: [{ _type: 'link', _key: 'l1', href }] },
        ],
      ),
      [{ ...PT[0], markDefs: [{ _type: 'internalLink', _key: 'l1' }] }],
      Array.from({ length: 201 }, () => PT[1]),
      span({ text: 'x'.repeat(60_000) }),
    ]
    const before = JSON.stringify(doc('t_sub').description)
    for (const description of bad) {
      const r = await gql(UPDATE, as('u_me'), {
        id: 't_sub',
        input: { description },
      })
      expect(errOf(r)?.[0].code, JSON.stringify(description).slice(0, 80)).toBe(
        'BAD_USER_INPUT',
      )
    }
    expect(JSON.stringify(doc('t_sub').description)).toBe(before)
    const both = await gql(UPDATE, as('u_me'), {
      id: 't_sub',
      input: { description: PT, abstract: 'x' },
    })
    expect(errOf(both)?.[0].code).toBe('BAD_USER_INPUT')
  })

  it('drops unknown keys from accepted blocks', async () => {
    await gql(UPDATE, as('u_me'), {
      id: 't_sub',
      input: {
        description: [
          { ...PT[1], evil: 1, children: [{ ...PT[1].children[0], x: 2 }] },
        ],
      },
    })
    expect(doc('t_sub').description).toEqual([PT[1]])
  })

  it('refuses input that is wrong by itself before it reads the talk', async () => {
    const link = (href: string) => [
      { ...PT[0], markDefs: [{ _type: 'link', _key: 'l1', href }] },
    ]
    const seen = () => fetch.mock.calls.filter(([q]) => q === ONE_TALK).length
    for (const input of [
      { abstract: 'x'.repeat(10_001) },
      { description: 'just a string' },
      { description: [null] },
      { description: Array.from({ length: 201 }, () => PT[1]) },
      { description: [{ ...PT[1], more: 'x'.repeat(50_000) }] },
      {
        description: [
          { ...PT[1], children: [{ _type: 'span', text: 'x'.repeat(10_001) }] },
        ],
      },
      { description: link('javascript:alert(1)') },
      { description: PT, abstract: 'x' },
      { title: ' ' },
      { capacity: 501 },
    ])
      for (const id of ['t_sub', 't_other']) {
        const before = seen()
        const r = await gql(UPDATE, as('u_me'), { id, input })
        const at = JSON.stringify(input).slice(0, 80)
        expect(errOf(r)?.[0].code, at).toBe('BAD_USER_INPUT')
        expect(seen(), at).toBe(before)
      }
    // The counter works: a valid edit does read the talk.
    const before = seen()
    await gql(UPDATE, as('u_me'), { id: 't_sub', input: { title: 'ok' } })
    expect(seen()).toBeGreaterThan(before)
  })

  it('a capacity over the speaker limit passes only when it is stored', async () => {
    const send = () =>
      gql(UPDATE, as('u_me'), { id: 't_sub', input: { capacity: 300 } })
    expect(errOf(await send())?.[0].code).toBe('BAD_USER_INPUT')
    doc('t_sub').capacity = 300
    expect((await send()).errors).toBeUndefined()
  })

  it('reads and writes the same links', async () => {
    const good = [
      '/tickets',
      'https://x.no',
      'mailto:a@x.no',
      'tel:+4755',
      'www.example.org',
      'example.org:8080/a',
      '#x',
      'https:evil.example',
    ]
    const bad = [
      'javascript:alert(1)',
      ' JavaScript:alert(1)',
      'java\tscript:alert(1)',
      '\u0001javascript:alert(1)',
      'java\nscript\r:alert(1)',
      '\u200bjavascript:alert(1)',
      'DATA:text/html,x',
      'vbscript:x',
      'unknown:x',
      '//evil.example',
      '/\\evil.example',
      '\\\\evil.example',
      '/\t/evil.example',
    ]
    for (const href of [...good, ...bad]) {
      const ok = good.includes(href)
      const linked = [
        { ...PT[0], markDefs: [{ _type: 'link', _key: 'l1', href }] },
      ]
      doc('t_sub').description = blocks('before')
      const w = await gql(UPDATE, as('u_me'), {
        id: 't_sub',
        input: { description: linked },
      })
      expect(errOf(w)?.[0].code, href).toBe(ok ? undefined : 'BAD_USER_INPUT')
      doc('t_sub').description = linked
      const r = await gql(FULL, as('u_me'), { id: 't_sub' })
      const [b] = r.data.myProposal.description
      expect(b.markDefs, href).toEqual(ok ? linked[0].markDefs : [])
      expect(b.children[1].text).toBe('link')
    }
  })

  it('the same stored block sent twice gets a second key', async () => {
    const quote = { ...PT[1], style: 'blockquote' }
    doc('t_sub').description = [quote]
    const r = await gql(UPDATE, as('u_me'), {
      id: 't_sub',
      input: { description: [quote, quote, PT[0], PT[0]] },
    })
    expect(r.errors).toBeUndefined()
    const got = doc('t_sub').description as { _key: string }[]
    expect(got[0]).toEqual(quote)
    expect(got.map((b) => ({ ...b, _key: '' }))).toEqual(
      [quote, quote, PT[0], PT[0]].map((b) => ({ ...b, _key: '' })),
    )
    expect(new Set(got.map((b) => b._key)).size).toBe(4)
  })
})

// #2120: the site stores rich text; an API client may only speak plain text.
describe('an edit keeps the rich abstract', () => {
  const span = (text: string, ...marks: string[]) => ({
    _type: 'span',
    _key: `s_${text}`,
    text,
    marks,
  })
  const block = (_key: string, children: object[], more = {}) => ({
    _type: 'block',
    _key,
    style: 'normal',
    markDefs: [],
    children,
    ...more,
  })
  const LINK = [{ _type: 'link', _key: 'l1', href: 'https://x.no' }]
  // blockquote and code: the site and Studio can store them, the API refuses them.
  const RICH = [
    block('b1', [span('What you learn')], { style: 'h2' }),
    block(
      'b2',
      [
        span('Run '),
        span('fast', 'strong'),
        span(' clusters, see '),
        span('the docs', 'l1'),
        span('.'),
      ],
      { markDefs: LINK },
    ),
    block('b3', [span('First bullet')], { listItem: 'bullet', level: 1 }),
    block('b4', [span('')]),
    block('b5', [span('Second bullet')], { listItem: 'bullet', level: 1 }),
    block('b6', [span('A quote with '), span('code', 'code')], {
      style: 'blockquote',
    }),
  ]
  const TEXT =
    'What you learn\n\nRun fast clusters, see the docs.\n\nFirst bullet\n\n\n\nSecond bullet\n\nA quote with code'
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- stored JSON
  const stored = (id = 't_sub') => doc(id).description as any[]
  const textOf = (b: { children: { text: string }[] }) =>
    b.children.map((c) => c.text).join('')
  const edit = async (input: object, id = 't_sub') => {
    const r = await gql(UPDATE, as('u_me'), { id, input })
    expect(r.errors).toBeUndefined()
    return stored(id)
  }
  beforeEach(() => {
    for (const id of ['t_sub', 't_acc'])
      doc(id).description = structuredClone(RICH)
  })

  it.each(['t_sub', 't_acc'])(
    'the abstract sent back unchanged leaves %s as stored',
    async (id) => {
      const read = await gql(ONE, as('u_me'), { id })
      expect(read.data.myProposal.abstract).toBe(TEXT)
      for (const abstract of [TEXT, TEXT.replace(/\n/g, '\r\n') + '\n']) {
        expect(await edit({ title: 'New title', abstract }, id)).toEqual(RICH)
        expect(doc(id).title).toBe('New title')
      }
    },
  )

  it('an unchanged abstract or description alone writes nothing', async () => {
    await edit({ abstract: TEXT })
    // Key order is no difference; the refused blockquote is no error.
    const reordered = RICH.map((b) =>
      Object.fromEntries(Object.entries(b).reverse()),
    )
    await edit({ description: reordered })
    expect(doc('t_sub')._rev).toBe('r0')
  })

  it('a title edit alone leaves the description out of the write', async () => {
    expect(await edit({ title: 'T' })).toEqual(RICH)
  })

  it('a rich client can edit one block beside one the API would refuse', async () => {
    const next = [block('b1', [span('New')], { style: 'h1' }), ...RICH.slice(1)]
    expect(await edit({ description: next })).toEqual(next)
    // Changed, it is judged like any other block.
    const r = await gql(UPDATE, as('u_me'), {
      id: 't_sub',
      input: { description: [{ ...RICH[5], children: [span('changed')] }] },
    })
    expect(errOf(r)?.[0].code).toBe('BAD_USER_INPUT')
  })

  it('edited words keep the marks around them; other blocks are untouched', async () => {
    const got = await edit({
      abstract: TEXT.replace('Run', 'Operate').replace(
        'the docs.',
        'the guide.',
      ),
    })
    expect(got.map((b, i) => (i === 1 ? null : b))).toEqual(
      RICH.map((b, i) => (i === 1 ? null : b)),
    )
    expect(got[1].markDefs).toEqual(LINK)
    expect(
      got[1].children.map((c: { text: string; marks: string[] }) => [
        c.text,
        ...c.marks,
      ]),
    ).toEqual([
      ['Operate '],
      ['fast', 'strong'],
      [' clusters, see '],
      ['the guide', 'l1'],
      ['.'],
    ])
  })

  it('text added right after a link does not join the link', async () => {
    doc('t_sub').description = [
      block('b', [span('See '), span('docs', 'l1')], { markDefs: LINK }),
    ]
    const [b] = await edit({ abstract: 'See docs now' })
    expect(b.children[1]).toEqual(span('docs', 'l1'))
    expect(b.children[2]).toMatchObject({ text: ' now', marks: [] })
  })

  it('a paragraph added or removed leaves the others as stored', async () => {
    const added = await edit({
      abstract: TEXT.replace('First bullet', 'Brand new.\n\nFirst bullet'),
    })
    expect(added).toHaveLength(RICH.length + 1)
    expect(added[2]).toMatchObject({
      style: 'normal',
      children: [{ text: 'Brand new.', marks: [] }],
    })
    expect(added.filter((_, i) => i !== 2)).toEqual(RICH)
    const removed = await edit({
      abstract: TEXT.replace('Run fast clusters, see the docs.\n\n', ''),
    })
    expect(removed).toEqual(RICH.filter((_, i) => i !== 1))
  })

  it('a paragraph rewritten outright keeps its style and list, not its links', async () => {
    const got = await edit({
      abstract: TEXT.replace('What you learn', 'Agenda')
        .replace('Run fast clusters, see the docs.', 'Nothing alike')
        .replace('First bullet', 'Etcd'),
    })
    expect(got[0]).toMatchObject({ style: 'h2', _key: 'b1' })
    expect(got[1]).toMatchObject({ markDefs: [], children: [{ marks: [] }] })
    expect(got[2]).toMatchObject({ listItem: 'bullet', level: 1 })
    expect(got.map(textOf)[2]).toBe('Etcd')
  })

  it('a block with blank lines in it splits only when it is edited', async () => {
    const both = block('b', [span('One '), span('bold\n\nTwo', 'strong')], {
      style: 'h3',
    })
    doc('t_sub').description = [both, block('c', [span('Last')])]
    const same = await edit({ abstract: 'One bold\n\nTwo\n\nLast one' })
    expect(same[0]).toEqual(both)
    const split = await edit({ abstract: 'One bold\n\nTwo more\n\nLast one' })
    expect(split.map(textOf)).toEqual(['One bold', 'Two more', 'Last one'])
    expect(split[0].children[1]).toMatchObject({
      text: 'bold',
      marks: ['strong'],
    })
    expect(split.map((b) => b.style)).toEqual(['h3', 'h3', 'normal'])
    expect(new Set(split.map((b) => b._key)).size).toBe(3)
  })

  it('any edit stores exactly the text sent, and never half an emoji', async () => {
    // Seeded, so a failure repeats.
    let n = 7
    const rnd = (max: number) => (n = (n * 48271) % 2147483647) % max
    const bits = ['a', 'docs', ' ', '.', '😀', '😁', '\n\n', '\n', 'fast', 'é']
    for (let run = 0; run < 150; run++) {
      doc('t_sub').description = structuredClone(RICH)
      const chars = [...TEXT]
      for (let k = 0; k <= rnd(6); k++)
        chars.splice(
          rnd(chars.length),
          rnd(9),
          ...Array.from({ length: rnd(4) }, () => bits[rnd(bits.length)]),
        )
      const abstract = chars.join('')
      const got = await edit({ abstract })
      expect(
        got
          .map(textOf)
          .flatMap((t) => t.split(/\n\s*\n/))
          .map((t) => t.trim())
          .filter(Boolean),
        JSON.stringify(abstract),
      ).toEqual(
        abstract
          .split(/\n\s*\n/)
          .map((t) => t.trim())
          .filter(Boolean),
      )
      for (const b of got)
        for (const c of b.children) expect(c.text.isWellFormed()).toBe(true)
    }
  })

  it('an emoji is one character to the edit, also across spans', async () => {
    doc('t_sub').description = [
      block('b', [span('go 😀', 'l1'), span('😁')], { markDefs: LINK }),
    ]
    const [b] = await edit({ abstract: 'go 😁' })
    expect(textOf(b)).toBe('go 😁')
    for (const c of b.children) expect(c.text.isWellFormed()).toBe(true)
  })

  it('a typo in a text without spaces keeps the marks around it', async () => {
    doc('t_sub').description = [
      block('b', [span('学习', 'strong'), span('集群部暑')]),
    ]
    const [b] = await edit({ abstract: '学习集群部署' })
    expect(
      b.children.map((c: { text: string; marks: string[] }) => [
        c.text,
        ...c.marks,
      ]),
    ).toEqual([['学习', 'strong'], ['集群部署']])
  })

  it('a block with blank lines is found at its own place, not at a twin', async () => {
    const all = [
      block('b1', [span('Setup')]),
      block('b2', [span('Demo')]),
      block('b3', [span('Setup\n\nDemo')], { style: 'h2' }),
      block('b4', [span('Later words here')]),
    ]
    doc('t_sub').description = structuredClone(all)
    const got = await edit({
      abstract: 'Setup\n\nDemo\n\nSetup\n\nDemo\n\nLater words there',
    })
    expect(got.slice(0, 3)).toEqual(all.slice(0, 3))
    expect(textOf(got[3])).toBe('Later words there')
    // With the twins removed it moves up, and is still found.
    doc('t_sub').description = structuredClone(all)
    expect(
      await edit({ abstract: 'Setup\n\nDemo\n\nLater words here' }),
    ).toEqual(all.slice(2))
  })

  it('an unchanged paragraph wins over two that look alike', async () => {
    const bold = block('b2', [span('Deploy Kubernetes safely', 'strong')])
    doc('t_sub').description = [
      block('b1', [span('Deploy Kubernetes')], { style: 'h2' }),
      bold,
    ]
    const got = await edit({
      abstract: 'Deploy Kubernetes safely\n\nDeploy Kubernetes safely today',
    })
    expect(got[0]).toEqual(bold)
    expect(got[1]).toMatchObject({
      style: 'normal',
      children: [{ text: 'Deploy Kubernetes safely today', marks: [] }],
    })
    expect(got).toHaveLength(2)
  })

  it('a refused edit is never merged', async () => {
    mergeText.mockClear()
    const send = async (id: string) =>
      errOf(
        await gql(UPDATE, as('u_me'), { id, input: { abstract: 'Changed' } }),
      )?.[0].code
    expect(await send('t_rej')).toBe('FORBIDDEN')
    win = { ...OPEN, cfpEndDate: '2026-01-02' }
    expect(await send('t_sub')).toBe('FORBIDDEN')
    expect(mergeText).not.toHaveBeenCalled()
    win = { ...OPEN }
    expect(await send('t_sub')).toBeUndefined()
    expect(mergeText).toHaveBeenCalledOnce()
  })

  it('a huge stored description is replaced by plain paragraphs, not merged', async () => {
    const rich = (n: number) => [
      block('b1', [span('Title')], { style: 'h2' }),
      block('b2', [span('word '.repeat(n) + 'end')]),
    ]
    doc('t_sub').description = rich(1_000)
    expect((await edit({ abstract: 'Title\n\nNew.' }))[0].style).toBe('h2')
    doc('t_sub').description = rich(20_000)
    const got = await edit({ abstract: 'Title\n\nNew.' })
    expect(got.map((b) => [b.style, textOf(b)])).toEqual([
      ['normal', 'Title'],
      ['normal', 'New.'],
    ])
    // Left alone, it stays.
    doc('t_acc').description = rich(20_000)
    expect(await edit({ title: 'T' }, 't_acc')).toEqual(rich(20_000))
  })

  it('a change between the read and the write is a CONFLICT, not overwritten', async () => {
    const real = fetch.getMockImplementation()!
    fetch.mockImplementation(async (q, params) => {
      const seen = structuredClone(await real(q, params))
      if (q === ONE_TALK)
        Object.assign(doc('t_sub'), {
          description: blocks('theirs'),
          _rev: 'r1',
        })
      return seen
    })
    const r = await gql(UPDATE, as('u_me'), {
      id: 't_sub',
      input: { abstract: TEXT + ' mine' },
    })
    fetch.mockImplementation(real)
    expect(errOf(r)?.[0].code).toBe('CONFLICT')
    expect(stored()).toEqual(blocks('theirs'))
  })

  it('an unsafe stored link is not served, nor written back by an edit', async () => {
    const hrefs = [
      'javascript:alert(1)',
      'data:text/html,x',
      '//evil.example',
      undefined,
    ]
    const good = ['/tickets', 'www.example.org', 'mailto:a@x.no']
    doc('t_sub').description = [...hrefs, ...good].map((href, i) =>
      block(`b${i}`, [span(`word ${i} `), span('here', 'strong', 'l1')], {
        markDefs: [{ _type: 'link', _key: 'l1', href }],
      }),
    )
    const links = (bs: { markDefs: { href: string }[] }[]) =>
      bs.map((b) => b.markDefs.map((d) => d.href))
    const want = [[], [], [], [], ...good.map((h) => [h])]
    const r = await gql(FULL, as('u_me'), { id: 't_sub' })
    const seen = r.data.myProposal.description
    expect(links(seen)).toEqual(want)
    expect(seen[0].children[1]).toEqual({ ...span('here', 'strong') })
    const all = await gql('{ myProposals { id description } }', as('u_me'))
    expect(
      links(
        all.data.myProposals.find((p: { id: string }) => p.id === 't_sub')
          .description,
      ),
    ).toEqual(want)
    const abstract = seen.map(textOf).join('\n\n') + ' edited'
    const got = await edit({ abstract })
    expect(links(got)).toEqual(want)
    expect(got.map(textOf).join('\n\n')).toBe(abstract)
  })

  // The site's form reads here and saves every field back, also for a new title.
  it('a harmless malformed link is served as stored', async () => {
    const linked = ['www.example.org', 'tel:+4755', '#x'].map((href, i) =>
      block(`b${i}`, [span('here', 'l1')], {
        markDefs: [{ _type: 'link', _key: 'l1', href }],
      }),
    )
    doc('t_sub').description = structuredClone(linked)
    const r = await gql(FULL, as('u_me'), { id: 't_sub' })
    const { description } = r.data.myProposal
    expect(description).toEqual(linked)
    expect(await edit({ title: 'New', description })).toEqual(linked)
    expect(doc('t_sub')).toMatchObject({ title: 'New', _rev: 'r0+' })
  })
})

describe('schema', () => {
  it('MyProposal carries the speaker’s own fields only: no review, score or note', () => {
    const f = Object.keys(
      (schema.getType('MyProposal') as GraphQLObjectType).getFields(),
    ).sort()
    expect(f).toEqual([
      'abstract',
      'attachments',
      'audiences',
      'capacity',
      'coSpeakerInvitations',
      'conference',
      'createdAt',
      'description',
      'format',
      'id',
      'language',
      'level',
      'outline',
      'prerequisites',
      'scheduleInfo',
      'speakers',
      'status',
      'title',
      'topicIds',
      'tos',
      'updatedAt',
      'withdrawnReason',
    ])
    const of = (t: string) =>
      Object.keys((schema.getType(t) as GraphQLObjectType).getFields()).sort()
    expect(of('CoSpeakerInvitation')).toEqual([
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
    expect(of('MyProposalSpeaker')).toEqual([
      'bio',
      'consent',
      'email',
      'id',
      'image',
      'links',
      'name',
      'slug',
      'title',
    ])
    // The public talk list's speaker carries no contact.
    expect(of('CfpSpeakerRef')).toEqual(['id', 'name'])
    for (const t of [
      'MyProposalSpeaker',
      'MyProposalSchedule',
      'MyProposalAttachment',
      'CoSpeakerInvitation',
    ])
      for (const x of of(t)) expect(x).not.toMatch(/review|score|note|rating/i)
    for (const x of f)
      expect(x).not.toMatch(
        /review|score|note|feedback|rating|comment|snapshot|email/i,
      )
  })
})
