/**
 * @vitest-environment node
 *
 * identityJwtForSpeaker (#2156): the identity JWT comes out only when the
 * identity user is the site session's speaker. The speaker lookup runs its real
 * GROQ over a fixture, and the match is compared with the cfp subgraph's own.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { evaluate, parse } from 'groq-js'

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ cacheLife: vi.fn(), cacheTag: vi.fn() }))

const h = vi.hoisted(() => ({
  n: 0,
  cookie: undefined as string | undefined,
  user: null as { email: string; emailVerified: boolean } | null,
  accounts: null as { providerId: string; accountId: string }[] | null,
  sanityFails: false,
  sanityReads: 0,
  identityStatus: 200,
  identityReads: [] as string[],
}))

vi.mock('next/headers', () => ({
  headers: async () => new Headers({ host: 'a.example' }),
  cookies: async () => ({
    get: (name: string) =>
      name === '__Host-konf.session' && h.cookie
        ? { value: h.cookie }
        : undefined,
  }),
}))
vi.mock('@/lib/sanity/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/sanity/client')>()
  const client = {
    fetch: async (q: string, p: Record<string, unknown>) => {
      h.sanityReads++
      if (h.sanityFails) throw new Error('sanity down')
      return groq(q, p)
    },
  }
  return { ...actual, clientReadUncached: client }
})

import {
  SPEAKERS_BY_KEYS,
  pickSpeaker,
} from '../../../services/cfp/src/data/mine'
import { identityJwtForSpeaker } from './identity-speaker'

const DATASET = [
  {
    _id: 'ada',
    _type: 'speaker',
    // Two linked accounts on one person.
    providers: ['github:1', 'linkedin:1'],
    knownEmails: ['ada@example.com', 'ticket@example.com'],
    ticketEmailGrants: [{ email: 'ticket@example.com' }],
    mergedWith: [
      { loserId: 'ada-old', loserEmails: ['ada-old@example.com'] },
      // Redacted by an erasure.
      { loserId: 'erased-dup' },
    ],
  },
  { _id: 'grace', _type: 'speaker', providers: ['github:2'] },
  { _id: 'drafts.ada', _type: 'speaker', providers: ['github:1'] },
  {
    _id: 'gone',
    _type: 'speaker',
    providers: ['github:3'],
    erasedAt: '2026-01-01T00:00:00Z',
  },
  // Two documents one user matches: ambiguous.
  { _id: 'dup-1', _type: 'speaker', providers: ['github:4'] },
  { _id: 'dup-2', _type: 'speaker', knownEmails: ['dup@example.com'] },
  { _id: 'holey', _type: 'speaker', knownEmails: [null, 'holey@example.com'] },
]
async function groq(q: string, params: Record<string, unknown>) {
  return (await evaluate(parse(q), { dataset: DATASET, params })).get()
}

const gh = (accountId: string) => ({ providerId: 'github', accountId })
const li = (accountId: string) => ({ providerId: 'linkedin', accountId })
const mail = (email: string, emailVerified = true) => ({ email, emailVerified })

vi.stubGlobal('fetch', async (input: unknown, init?: RequestInit) => {
  const req =
    input instanceof Request ? input : new Request(String(input), init)
  const { pathname } = new URL(req.url)
  h.identityReads.push(pathname)
  expect(req.headers.get('authorization')).toBe(`Bearer ${h.cookie}`)
  if (pathname === '/api/auth/token') return Response.json({ token: 'the-jwt' })
  if (h.identityStatus !== 200)
    return new Response(null, { status: h.identityStatus })
  if (pathname === '/api/auth/get-session')
    return Response.json(h.user && { session: {}, user: h.user })
  if (pathname === '/api/auth/list-accounts') return Response.json(h.accounts)
  return new Response(null, { status: 404 })
})

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  process.env.IDENTITY_URL = 'https://identity.test'
  h.cookie = `session-${++h.n}`
  h.user = mail('nobody@example.com')
  h.accounts = [gh('1')]
  h.sanityFails = false
  h.sanityReads = 0
  h.identityStatus = 200
  h.identityReads = []
})

describe('identityJwtForSpeaker', () => {
  it.each([
    ['the same account', 'ada', [gh('1')], mail('x@example.com'), true],
    ['the other linked account', 'ada', [li('1')], mail('x@example.com'), true],
    ['a proved email only', 'ada', [gh('9')], mail('Ada@Example.com'), true],
    ['another user', 'ada', [gh('2')], mail('x@example.com'), false],
    ['nobody', 'ada', [gh('9')], mail('x@example.com'), false],
    [
      'an unverified email',
      'ada',
      [gh('9')],
      mail('ada@example.com', false),
      false,
    ],
    [
      'an organizer-granted ticket email',
      'ada',
      [gh('9')],
      mail('ticket@example.com'),
      false,
    ],
    ['an erased speaker', 'gone', [gh('3')], mail('x@example.com'), false],
    ['two speakers', 'dup-1', [gh('4')], mail('dup@example.com'), false],
  ])('identity is %s', async (_, speakerId, accounts, user, admitted) => {
    h.accounts = accounts
    h.user = user
    expect(await identityJwtForSpeaker(speakerId)).toBe(
      admitted ? 'the-jwt' : null,
    )
    // The API's own rule reaches the same answer.
    const keys = {
      providers: accounts.map((a) => `${a.providerId}:${a.accountId}`),
      emails: user.emailVerified ? [user.email.toLowerCase()] : [],
    }
    const picked = pickSpeaker(await groq(SPEAKERS_BY_KEYS, keys), {
      ...keys,
      profile: null,
    })
    expect(picked === speakerId).toBe(admitted)
  })

  it('admits a session from before its speaker was merged', async () => {
    expect(await identityJwtForSpeaker('ada-old')).toBe('the-jwt')
  })

  it('does not follow a merge entry redacted by erasure', async () => {
    expect(await identityJwtForSpeaker('erased-dup')).toBeNull()
  })

  it('asks nobody without an identity session', async () => {
    h.cookie = undefined
    expect(await identityJwtForSpeaker('ada')).toBeNull()
    expect(h.identityReads).toEqual([])
    expect(h.sanityReads).toBe(0)
  })

  it.each([401, 500])(
    'refuses when identity answers %i to the lookup, though it mints a JWT',
    async (status) => {
      h.identityStatus = status
      expect(await identityJwtForSpeaker('ada')).toBeNull()
      expect(h.identityReads).toContain('/api/auth/token')
    },
  )

  it.each([408, 429])(
    'logs %i from identity, without the session, and asks again next time',
    async (status) => {
      h.identityStatus = status
      expect(await identityJwtForSpeaker('ada')).toBeNull()
      expect(console.warn).toHaveBeenCalledWith(
        `[identity] /api/auth/get-session answered ${status}`,
      )
      h.identityStatus = 200
      expect(await identityJwtForSpeaker('ada')).toBe('the-jwt')
    },
  )

  it('matches past a null entry in knownEmails', async () => {
    h.accounts = [gh('9')]
    h.user = mail('holey@example.com')
    expect(await identityJwtForSpeaker('holey')).toBe('the-jwt')
  })

  it('refuses when the accounts are missing, though the email matches', async () => {
    h.user = mail('ada@example.com')
    h.accounts = null
    expect(await identityJwtForSpeaker('ada')).toBeNull()
  })

  it('refuses when the speaker lookup fails, and retries on the next call', async () => {
    h.sanityFails = true
    expect(await identityJwtForSpeaker('ada')).toBeNull()
    h.sanityFails = false
    expect(await identityJwtForSpeaker('ada')).toBe('the-jwt')
  })

  it('looks the person up once for parallel and following reads', async () => {
    await Promise.all([
      identityJwtForSpeaker('ada'),
      identityJwtForSpeaker('ada'),
    ])
    await identityJwtForSpeaker('ada')
    expect(h.sanityReads).toBe(1)
  })

  it('shares no answer between speakers or between identity sessions', async () => {
    expect(await identityJwtForSpeaker('ada')).toBe('the-jwt')
    // Same cookie, another site session.
    expect(await identityJwtForSpeaker('grace')).toBeNull()
    // Same site session, the identity cookie switched to Grace.
    h.cookie = `session-${++h.n}`
    h.accounts = [gh('2')]
    expect(await identityJwtForSpeaker('ada')).toBeNull()
  })
})
