/**
 * @vitest-environment node
 *
 * The fields `getProposal` and `getProposals` return for the speaker pages and
 * for organizers. The module's own GROQ runs through `groq-js`, and each test
 * compares the exact set of returned values.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { parse, evaluate } from 'groq-js'

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ cacheLife: vi.fn(), cacheTag: vi.fn() }))
const fetchMock = vi.fn()
vi.mock('@/lib/sanity/client', () => ({
  clientReadUncached: { fetch: (...a: unknown[]) => fetchMock(...a) },
  clientWrite: {},
}))

import { getProposal, getProposals } from './sanity'

type Row = Record<string, unknown>
const ref = (id: string) => ({ _type: 'reference', _ref: id })

const speaker = (id: string, name: string) => ({
  _id: id,
  _type: 'speaker',
  name,
  title: `${name} title`,
  email: `${id}@example.com`,
  slug: { current: id },
  bio: `${name} bio`,
  flags: ['local'],
  providers: ['github:1'],
  knownEmails: [`${id}@old.example.com`],
  gender: 'x',
  country: 'NO',
  consent: { dataProcessing: { granted: true } },
  links: ['https://example.com'],
  futureField: 'added later',
})

const SPEAKER_TALK = {
  title: 'Two speakers',
  description: [{ _type: 'block', _key: 'b', children: [] }],
  language: 'english',
  format: 'workshop_120',
  level: 'beginner',
  audiences: ['developer'],
  outline: 'Outline',
  tos: true,
  status: 'confirmed',
  withdrawnReason: 'reason',
  attachments: [{ _key: 'a', _type: 'urlAttachment', url: 'https://x.test' }],
  capacity: 20,
  prerequisites: 'Laptop',
  video: 'https://video.test',
}
const ORGANIZER_TALK = {
  reviewSummary: { count: 2 },
  utm: { source: 'x' },
  speakerSnapshot: [{ name: 'Ada' }],
  futureField: 'added later',
}
const TICKETS = [
  { _key: 't1', speakerId: 'ada', emailedAt: '2026-01-01', eventId: 1 },
  { _key: 't2', speakerId: 'grace', emailedAt: '2026-01-02', eventId: 1 },
]

const dataset = [
  { _id: 'conf-A', _type: 'conference', organization: ref('org-A') },
  speaker('ada', 'Ada'),
  speaker('grace', 'Grace'),
  {
    _id: 'talk-1',
    _type: 'talk',
    ...SPEAKER_TALK,
    ...ORGANIZER_TALK,
    issuedSpeakerTickets: TICKETS,
    conference: ref('conf-A'),
    speakers: [ref('ada'), ref('grace')],
  },
  {
    _id: 'talk-sparse',
    _type: 'talk',
    title: 'Only a title',
    status: 'draft',
    conference: ref('conf-A'),
    speakers: [ref('ada')],
  },
]

beforeEach(() => {
  vi.clearAllMocks()
  fetchMock.mockImplementation(async (query: string, params: Row = {}) =>
    (await evaluate(parse(query), { dataset, params })).get(),
  )
})

/** The fields that carry a value; a withheld field may be `null` or absent. */
const present = (row: unknown) =>
  Object.fromEntries(
    Object.entries(row as Row).filter(([, v]) => v !== null && v !== undefined),
  )
const keys = (row: unknown) => Object.keys(present(row)).sort()

const read = async (opts: Partial<Parameters<typeof getProposal>[0]> = {}) => {
  const { proposal, proposalError } = await getProposal({
    id: 'talk-1',
    speakerId: 'ada',
    ...opts,
  })
  expect(proposalError).toBeNull()
  return proposal as unknown as Row & { speakers: Row[] }
}
const list = async (
  opts: Parameters<typeof getProposals>[0],
  id = 'talk-1',
) => {
  const { proposals, proposalsError } = await getProposals(opts)
  expect(proposalsError).toBeNull()
  return proposals.find((p) => p._id === id) as unknown as Row & {
    speakers: Row[]
  }
}

const JOINED = ['_id', '_type', 'conference', 'speakers']
const LISTED_SPEAKER = {
  _id: 'grace',
  name: 'Grace',
  email: 'grace@example.com',
  slug: 'grace',
}

describe('getProposal fields', () => {
  it('returns the talk fields the speaker pages use', async () => {
    const talk = await read()
    expect(keys(talk)).toEqual(
      [...JOINED, '_organizationId', ...Object.keys(SPEAKER_TALK)]
        .concat('coSpeakerInvitations')
        .sort(),
    )
    expect(talk).toMatchObject(SPEAKER_TALK)
  })

  it('returns the listed fields for the other speakers on the talk', async () => {
    const grace = (await read()).speakers[1]
    expect(present(grace)).toEqual({ ...LISTED_SPEAKER, title: 'Grace title' })
  })

  it('returns the reader’s own profile whole', async () => {
    const own = (await read()).speakers[0]
    expect(own).toMatchObject({ ...speaker('ada', 'Ada'), slug: 'ada' })
  })

  it('returns the whole talk and profiles to an organizer of its organization', async () => {
    const talk = await read({
      speakerId: 'organizer',
      isOrganizer: true,
      organizerOrgId: 'org-A',
    })
    expect(talk).toMatchObject({
      ...SPEAKER_TALK,
      ...ORGANIZER_TALK,
      issuedSpeakerTickets: TICKETS,
    })
    expect(talk.speakers[1]).toMatchObject({
      ...speaker('grace', 'Grace'),
      slug: 'grace',
    })
  })

  it('uses the speaker fields for an organizer of another organization', async () => {
    const asOrganizerElsewhere = await read({
      isOrganizer: true,
      organizerOrgId: 'org-B',
    })
    expect(asOrganizerElsewhere).toEqual(await read())
  })

  it('leaves a field the talk does not have out, for speaker and organizer', async () => {
    const speakerTalk = await read({ id: 'talk-sparse' })
    const organizerTalk = await read({
      id: 'talk-sparse',
      isOrganizer: true,
      organizerOrgId: 'org-A',
    })
    for (const talk of [speakerTalk, organizerTalk]) {
      expect(talk.title).toBe('Only a title')
      expect(Object.keys(SPEAKER_TALK).filter((k) => k in talk)).toEqual([
        'title',
        'status',
      ])
    }
  })
})

describe('getProposals fields', () => {
  const own = { speakerId: 'ada', conferenceId: 'conf-A' }

  it('returns the talk fields the speaker pages use', async () => {
    const talk = await list(own)
    expect(keys(talk)).toEqual(
      [...JOINED, ...Object.keys(SPEAKER_TALK), 'issuedSpeakerTickets']
        .concat('coSpeakerInvitations')
        .sort(),
    )
    expect(talk).toMatchObject(SPEAKER_TALK)
  })

  it('returns the reader’s own ticket marker', async () => {
    expect((await list(own)).issuedSpeakerTickets).toEqual([
      { speakerId: 'ada', emailedAt: '2026-01-01' },
    ])
  })

  it('returns the listed fields for the talk’s speakers', async () => {
    expect(present((await list(own)).speakers[1])).toEqual(LISTED_SPEAKER)
  })

  it.each([
    ['returnAll', { conferenceId: 'conf-A', returnAll: true }],
    ['no speakerId', { conferenceId: 'conf-A' }],
  ])('returns whole talks for an edition-wide read (%s)', async (_, opts) => {
    const talk = await list(opts)
    expect(talk).toMatchObject({
      ...SPEAKER_TALK,
      ...ORGANIZER_TALK,
      issuedSpeakerTickets: TICKETS,
    })
    expect(present(talk.speakers[1])).toEqual({
      ...LISTED_SPEAKER,
      flags: ['local'],
      providers: ['github:1'],
    })
  })

  it('leaves a field the talk does not have out', async () => {
    const talk = await list(own, 'talk-sparse')
    expect(talk.title).toBe('Only a title')
    expect(
      [...Object.keys(SPEAKER_TALK), 'issuedSpeakerTickets'].filter(
        (k) => k in talk,
      ),
    ).toEqual(['title', 'status'])
  })
})
