/**
 * @vitest-environment node
 *
 * Where the organizers' proposal list comes from (#2079). Sanity holds "From
 * Sanity" and the API answers "From the API", so a title names its source.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ cacheLife: vi.fn(), cacheTag: vi.fn() }))
vi.mock('next/headers', () => ({
  headers: async () => new Headers({ host: 'a.example' }),
}))

const EMAIL = 'ada@example.com'
const ref = (_ref: string) => ({ _type: 'reference', _ref })
const conf = (id: string) => ({
  _id: id,
  _type: 'conference',
  title: id,
  domains: [`${id}.example`],
  organization: ref('org'),
})
const DOCS = [
  { _id: 'org', _type: 'organization' },
  conf('conf-a'),
  conf('conf-b'),
  {
    _id: 'talk-1',
    _type: 'talk',
    _createdAt: '2026-01-01T00:00:00Z',
    conference: ref('conf-a'),
    status: 'submitted',
    title: 'From Sanity',
    speakers: [],
  },
]

vi.mock('@/lib/sanity/client', async (orig) => {
  const { runGroq } = await import('../../helpers/sanityStore')
  const client = {
    fetch: (q: string, p?: Record<string, unknown>) =>
      runGroq(DOCS as never, q, p ?? {}),
  }
  return {
    ...(await orig<object>()),
    clientRead: client,
    clientReadCached: client,
    clientReadUncached: client,
    clientWrite: client,
  }
})
vi.mock('@/lib/conference/konf-api', async (orig) => ({
  ...(await orig<object>()),
  rolloutFlags: (await import('../../helpers/rolloutFlags')).fakeRolloutFlags,
  // Reading the conference has its own API call, which is not under test.
  mergeKonfApiConference: async (_: string, c: unknown) => c,
}))
const identityJwtForSpeaker = vi.hoisted(() => vi.fn())
vi.mock('@/lib/auth/identity-speaker', () => ({ identityJwtForSpeaker }))

import { flagTenants } from '../../helpers/rolloutFlags'
import { listOrganizerProposals } from '@/lib/proposal/server'

const row = {
  id: 'talk-1',
  title: 'From the API',
  status: 'submitted',
  createdAt: '2026-01-01T00:00:00Z',
  format: 'presentation_25',
  level: 'beginner',
  language: 'english',
  audiences: [],
  description: null,
  outline: null,
  prerequisites: null,
  topics: [],
  coSpeakerInvitations: [],
  attachments: [],
  reviewStats: { count: 0, content: 0, relevance: 0, speaker: 0, total: 0 },
  reviewedByMe: false,
  speakers: [
    {
      id: 'sp-1',
      name: 'Ada',
      email: EMAIL,
      image: null,
      flags: [],
      hasPreviousAcceptedTalk: false,
    },
  ],
}
const answer = (proposals: unknown = [row], id = 'conf-a') => ({
  data: {
    conference: { id, title: 'Conf', startDate: null, endDate: null },
    proposals,
  },
})

const api = vi.fn<(url: string, init: RequestInit) => Promise<Response>>()
const answers = (body: unknown) =>
  api.mockImplementation(async () => Response.json(body))
const warn = vi.spyOn(console, 'warn')

const list = async (speaker: string | undefined = 'org-1') => {
  const r = await listOrganizerProposals('conf-a', undefined, speaker)
  expect(r.proposalsError).toBeNull()
  return r.proposals
}
const titles = async (speaker?: string) =>
  (await list(speaker)).map((p) => p.title)

beforeEach(() => {
  vi.unstubAllEnvs()
  vi.stubEnv('KONF_API_ORGANIZER_PROPOSALS', '1')
  vi.stubEnv('KONF_API_DISABLED', '')
  vi.stubEnv('KONF_API_URL', 'https://gateway.test/graphql')
  vi.stubGlobal('fetch', api)
  flagTenants('apiRead', 'conf-a')
  identityJwtForSpeaker.mockReset().mockResolvedValue('jwt')
  api.mockReset()
  answers(answer())
  warn.mockReset()
})

describe('the source of the organizer proposal list', () => {
  it('is the API, asked as the organizer, when it is switched on', async () => {
    const [p] = await list()
    expect(p).toMatchObject({
      _id: 'talk-1',
      title: 'From the API',
      conference: { _id: 'conf-a', title: 'Conf' },
    })
    expect(identityJwtForSpeaker).toHaveBeenCalledWith('org-1')
    const headers = new Headers(api.mock.calls[0][1].headers)
    expect(headers.get('authorization')).toBe('Bearer jwt')
  })

  it('filters the API rows too', async () => {
    const other = { ...row, id: 'talk-2', title: 'B', status: 'accepted' }
    answers(answer([row, other]))
    const { proposals } = await listOrganizerProposals(
      'conf-a',
      { status: ['accepted'] } as never,
      'org-1',
    )
    expect(proposals.map((p) => p._id)).toEqual(['talk-2'])
  })

  it.each(['', '0', 'true'])(
    'is Sanity for an apiRead organization when the switch is "%s"',
    async (value) => {
      vi.stubEnv('KONF_API_ORGANIZER_PROPOSALS', value)
      expect(await titles()).toEqual(['From Sanity'])
      expect(api).not.toHaveBeenCalled()
    },
  )

  it('is Sanity without apiRead', async () => {
    flagTenants('apiRead', 'conf-b')
    expect(await titles()).toEqual(['From Sanity'])
    expect(api).not.toHaveBeenCalled()
  })

  it('is Sanity for a caller without a matching identity session', async () => {
    identityJwtForSpeaker.mockResolvedValue(null)
    expect(await titles()).toEqual(['From Sanity'])
    expect(api).not.toHaveBeenCalled()
  })
})

describe('falling back to Sanity', () => {
  it('on an API outage', async () => {
    // The body is a good answer: only the status says it must not be used.
    api.mockImplementation(async () => Response.json(answer(), { status: 502 }))
    expect(await titles()).toEqual(['From Sanity'])
    api.mockRejectedValue(new TypeError('fetch failed'))
    expect(await titles()).toEqual(['From Sanity'])
  })

  it('when the API has not answered in 5 seconds', async () => {
    const timeout = vi
      .spyOn(AbortSignal, 'timeout')
      .mockImplementation(() =>
        AbortSignal.abort(new DOMException('late', 'TimeoutError')),
      )
    // Answers in the end, as a slow API does, unless the signal stops it.
    api.mockImplementation(async (_, { signal }) => {
      signal?.throwIfAborted()
      return Response.json(answer())
    })
    const got = await titles()
    const limits = timeout.mock.calls.map(([ms]) => ms)
    timeout.mockRestore()
    expect(got).toEqual(['From Sanity'])
    expect(limits).toEqual([5000])
  })

  it('on an error beside a full answer', async () => {
    answers({ ...answer(), errors: [{ message: 'x' }] })
    expect(await titles()).toEqual(['From Sanity'])
  })

  const without = (key: string) => ({ ...row, [key]: undefined })
  it.each([
    ['no list', null],
    ['an empty row', [row, null]],
    ['a row without an id', [row, { ...row, id: null }]],
    ['a row without prerequisites', [without('prerequisites')]],
    ['a row without an outline', [without('outline')]],
    ['a row without a description', [without('description')]],
    ['a topic without an id', [{ ...row, topics: [{ title: 'T' }] }]],
    ['a speaker without an id', [{ ...row, speakers: [{ name: 'A' }] }]],
  ])('on a partial answer: %s', async (_, proposals) => {
    answers(answer(proposals))
    expect(await titles()).toEqual(['From Sanity'])
    // The check refused it, not a crash further in.
    expect(warn.mock.calls.join()).toContain('incomplete answer')
  })

  it("on another conference's answer", async () => {
    answers(answer([row], 'conf-b'))
    expect(await titles()).toEqual(['From Sanity'])
  })
})

it('asks the API again for every read and never caches the answer', async () => {
  expect(await titles()).toEqual(['From the API'])
  answers(answer([{ ...row, title: 'Renamed' }]))
  expect(await titles()).toEqual(['Renamed'])
  expect(api.mock.calls.map(([, init]) => init.cache)).toEqual([
    'no-store',
    'no-store',
  ])
})

describe('the fallback log', () => {
  const logged = () => warn.mock.calls.map((c) => c.join(' '))
  const line = (reason: string) => [
    `[konf-api] proposals falling back to Sanity for conf-a: ${reason}`,
  ]

  it('names an API error by its code, not its message', async () => {
    answers({
      data: null,
      errors: [
        { message: `no ${EMAIL}`, extensions: { code: 'FORBIDDEN' } },
        { message: `no ${EMAIL}` },
      ],
    })
    await list()
    expect(logged()).toEqual(line('FORBIDDEN,ERROR'))
  })

  it('does not quote an answer that is not JSON', async () => {
    api.mockImplementation(async () => new Response(EMAIL))
    await list()
    expect(logged()).toEqual(line('SyntaxError'))
  })
})
