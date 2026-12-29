/**
 * @vitest-environment node
 *
 * Organizer rights on the NextAuth lane are re-read from Sanity (#1923), not
 * taken from the 30-day rolling token. Drives the real getAuthSession into the
 * real adminProcedure waist (`requireAdmin`).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const h = vi.hoisted(() => ({
  auth: vi.fn(),
  getConference: vi.fn(),
  getSpeaker: vi.fn(),
  // Rights per speaker id, as Sanity would answer; `null` = read fails.
  rights: new Map<string, string[] | null>(),
  rightsReads: 0,
  getProposal: vi.fn(),
  // #2101: request host ('' = outside a request), the gateway's answer per
  // org source and per JWT, and whether the gateway is down.
  host: '',
  identitySource: false,
  jwt: null as string | null,
  // Status of identity's token call; 0 = it times out.
  tokenStatus: 200,
  roles: new Map<string, string | null>(),
  gatewayDown: false,
  gatewayReads: 0,
  asked: null as { url: string; headers: Headers } | null,
  // Overrides the gateway's identitySource, for an answer of the wrong shape.
  badSource: undefined as unknown,
  // Errors the gateway sends along with its data.
  errors: undefined as unknown,
  // identityRoleSource per org id; a missing id = null (unknown org).
  switched: {} as Record<string, unknown>,
  // Replaces the whole answer to identityRoleSource.
  directAnswer: null as (() => Promise<Response>) | null,
  directAsks: [] as { url: string; init: RequestInit; orgId: string }[],
  // The org the directory holds the host for; null = no such host.
  directoryOrg: 'org-A' as string | null,
  // The request org in Sanity; null = the lookup failed.
  org: 'org-A' as string | null,
  identitySession: vi.fn(),
  // #2108: the speakers a Konf session is matched to, by its token; null = the
  // lookup fails. `lookupGate` holds the lookup back.
  konfSpeakers: new Map<string, string[] | null>(),
  lookupGate: null as Promise<void> | null,
  lookups: 0,
  cookiesFail: false,
  // Work handed to after(), run by `respond()`; or after() throws.
  afterThrows: false,
  deferred: [] as (() => Promise<void>)[],
}))
vi.mock('next/server', async (orig) => ({
  ...(await orig<object>()),
  after: (task: () => Promise<void>) => {
    if (h.afterThrows) throw new Error('outside a request scope')
    h.deferred.push(task)
  },
}))
vi.mock('next/headers', async (orig) => ({
  ...(await orig<object>()),
  cookies: async () => {
    // Fails once the gateway has been asked: only the comparison reads then.
    if (h.cookiesFail && h.gatewayReads) throw new Error('no cookies here')
    return { get: () => (h.jwt ? { value: h.jwt } : undefined) }
  },
}))
vi.mock('@/lib/conference/request-domain', () => ({
  requestDomain: async () => h.host,
}))

vi.mock('next-auth', () => ({
  default: () => ({
    // Wrapper form `auth(handler)` sets req.auth from the token, as next-auth does.
    auth: (...a: unknown[]) =>
      typeof a[0] === 'function'
        ? async (req: { auth?: unknown }) => {
            req.auth = await h.auth()
            return (a[0] as (r: unknown) => unknown)(req)
          }
        : h.auth(...a),
    signIn: vi.fn(),
    handlers: { GET: vi.fn(), POST: vi.fn() },
  }),
  AuthError: class AuthError extends Error {},
}))
vi.mock('@/lib/auth/identity-session', async (orig) => ({
  ...(await orig<object>()),
  identitySession: h.identitySession,
}))
vi.mock('@/lib/events/registry', () => ({}))
vi.mock('@/lib/proposal/server', async (orig) => ({
  ...(await orig<object>()),
  getProposal: h.getProposal,
}))
// handleUpload runs the route's token gate on the pathname it is given.
vi.mock('@vercel/blob/client', () => ({
  handleUpload: async (o: {
    body: { pathname: string }
    onBeforeGenerateToken: (p: string) => Promise<unknown>
  }) => {
    await o.onBeforeGenerateToken(o.body.pathname)
    return { ok: true }
  },
}))
vi.mock('@/lib/conference/sanity', () => ({
  getConferenceForCurrentDomain: h.getConference,
}))
vi.mock('@/lib/organization/sanity', () => ({
  getOrganizationRefForCurrentConference: async () => h.org,
}))
vi.mock('@/lib/speaker', async (orig) => ({
  ...(await orig<object>()),
  getSpeaker: h.getSpeaker,
}))
vi.mock('@/lib/sanity/client', async (orig) => {
  const real = await orig<typeof import('@/lib/sanity/client')>()
  return {
    ...real,
    clientReadUncached: {
      ...real.clientReadUncached,
      fetch: async (
        query: string,
        params: { id?: string; providers?: string[] },
      ) => {
        if (query.includes('providers[@ in $providers]')) {
          const [account] = params.providers!
          return (h.konfSpeakers.get(account.replace('github:', '')) ?? []).map(
            (_id) => ({ _id, providers: [account] }),
          )
        }
        if (!query.includes('"organizerOrgIds"')) return []
        h.rightsReads++
        const orgs = h.rights.get(params.id!)
        if (orgs === null) throw new Error('sanity down')
        return { organizerOrgIds: orgs ?? [], isOrganizer: !!orgs?.length }
      },
    },
  }
})
vi.mock('@/lib/environment/config', async (orig) => {
  const real = await orig<typeof import('@/lib/environment/config')>()
  return {
    AppEnvironment: Object.assign(Object.create(real.AppEnvironment), {
      isTestMode: false,
      isDevelopment: true,
    }),
  }
})

import { encode } from 'next-auth/jwt'
import { initTRPC } from '@trpc/server'
import type { Context } from '@/server/trpc'
import { appRouter } from '@/server/_app'
import { getAuthSession } from '@/lib/auth'
import {
  clearOrganizerRightsMemo,
  requestMemberSource,
} from '@/lib/authz/live-organizer'
import { clearOrgAuthorityMemo } from '@/lib/authz/identity-members'

const createCaller = initTRPC
  .context<Context>()
  .create()
  .createCallerFactory(appRouter)

// The token claims org-A, as minted at sign-in.
function token(id: string) {
  return {
    expires: new Date(Date.now() + 86_400_000).toISOString(),
    user: { email: `${id}@example.com`, name: id, picture: '' },
    speaker: { _id: id, isOrganizer: true, organizerOrgIds: ['org-A'] },
  }
}

async function adminAllowed(url = 'http://localhost:3000/'): Promise<boolean> {
  const session = await getAuthSession({ url, headers: new Headers() })
  try {
    await createCaller({
      req: { headers: new Headers(), url } as unknown as Context['req'],
      session,
      speaker: session?.speaker,
      user: session?.user,
      workosUser: null,
      ipAddress: '127.0.0.1',
    } as unknown as Context).speaker.admin.list()
    return true
  } catch (err) {
    if ((err as { code?: string }).code === 'FORBIDDEN') return false
    throw err
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  clearOrganizerRightsMemo()
  clearOrgAuthorityMemo()
  h.host = ''
  h.identitySource = false
  h.jwt = null
  h.roles.clear()
  h.konfSpeakers.clear()
  h.lookupGate = null
  h.lookups = 0
  h.cookiesFail = false
  h.afterThrows = false
  h.deferred = []
  h.gatewayDown = false
  h.gatewayReads = 0
  h.asked = null
  h.badSource = undefined
  h.tokenStatus = 200
  h.errors = undefined
  h.switched = { 'org-A': false }
  h.directAnswer = null
  h.directAsks = []
  process.env.IDENTITY_URL = 'https://identity.test'
  h.org = 'org-A'
  h.directoryOrg = 'org-A'
  process.env.KONF_API_URL = 'https://gateway.test/graphql'
  // The gateway: memberAuthority for the session org, the role by JWT.
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (String(url) === 'https://identity.test/api/auth/token') {
      if (!h.tokenStatus) throw new DOMException('timeout', 'TimeoutError')
      return Response.json({ token: h.jwt }, { status: h.tokenStatus })
    }
    if (String(url).startsWith('https://identity.test/api/auth/')) {
      const bearer = new Headers(init?.headers).get('authorization')
      const session = bearer!.replace('Bearer ', '')
      if (String(url).endsWith('/list-accounts'))
        return Response.json([{ providerId: 'github', accountId: session }])
      h.lookups++
      await h.lookupGate
      if (h.konfSpeakers.get(session) === null)
        return new Response('', { status: 503 })
      return Response.json({ user: {} })
    }
    const body = JSON.parse(String(init?.body))
    if (body.query.includes('identityRoleSource')) {
      const { orgId } = body.variables
      h.directAsks.push({ url: String(url), init: init!, orgId })
      if (h.directAnswer) return h.directAnswer()
      return Response.json({
        data: { identityRoleSource: h.switched[orgId] ?? null },
      })
    }
    if (
      String(url) !== 'https://gateway.test/graphql' &&
      String(url) !== 'https://api.konf.app/graphql'
    )
      throw new Error(`unexpected fetch ${url}`)
    h.gatewayReads++
    h.asked = { url: String(url), headers: new Headers(init?.headers) }
    if (h.gatewayDown) return new Response('', { status: 503 })
    const auth = new Headers(init?.headers).get('authorization')
    const jwt = auth?.replace('Bearer ', '') ?? null
    return Response.json({
      errors: h.errors,
      data: {
        memberAuthority: h.directoryOrg && {
          orgId: h.directoryOrg,
          identitySource:
            h.badSource === undefined ? h.identitySource : h.badSource,
          role: jwt ? (h.roles.get(jwt) ?? null) : null,
        },
      },
    })
  })
  h.rights.clear()
  h.rightsReads = 0
  h.auth.mockReset()
  h.identitySession.mockReset().mockResolvedValue(null)
  h.getConference.mockResolvedValue({
    conference: { _id: 'conf-1', organization: { _ref: 'org-A' } },
    domain: 'localhost',
    error: null,
  })
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  delete process.env.KONF_API_URL
  delete process.env.IDENTITY_URL
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('live organizer rights (#1923)', () => {
  it('a removed organizer loses /admin within 60 s', async () => {
    h.auth.mockResolvedValue(token('sp-1'))
    h.rights.set('sp-1', ['org-A'])
    expect(await adminAllowed()).toBe(true)

    h.rights.set('sp-1', [])
    vi.advanceTimersByTime(30_000)
    expect(await adminAllowed()).toBe(true) // memo still holds
    vi.advanceTimersByTime(31_000)
    expect(await adminAllowed()).toBe(false)
  })

  it('an added organizer gains /admin, even with a token that lacks it', async () => {
    h.auth.mockResolvedValue({
      ...token('sp-2'),
      speaker: { _id: 'sp-2', organizerOrgIds: [] },
    })
    expect(await adminAllowed()).toBe(false)
    h.rights.set('sp-2', ['org-A'])
    vi.advanceTimersByTime(61_000)
    expect(await adminAllowed()).toBe(true)
  })

  it('a failed refresh refuses, not falling back to the token claim', async () => {
    h.auth.mockResolvedValue(token('sp-3'))
    h.rights.set('sp-3', null)
    expect(await adminAllowed()).toBe(false)
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining(
        '[authz-deny] organizer refresh failed for speaker sp-3',
      ),
      'sanity down',
    )
    // A failure is not cached: the next request reads again.
    h.rights.set('sp-3', ['org-A'])
    expect(await adminAllowed()).toBe(true)
  })

  it('a failure within 10 min of a good read serves the good read', async () => {
    h.auth.mockResolvedValue(token('sp-g1'))
    h.rights.set('sp-g1', ['org-A'])
    expect(await adminAllowed()).toBe(true)
    h.rights.set('sp-g1', null)
    vi.advanceTimersByTime(9 * 60_000)
    expect(await adminAllowed()).toBe(true)
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        '[authz-grace] organizer refresh failed for speaker sp-g1',
      ),
    )
  })

  it('a failure more than 10 min after the last good read refuses', async () => {
    h.auth.mockResolvedValue(token('sp-g2'))
    h.rights.set('sp-g2', ['org-A'])
    expect(await adminAllowed()).toBe(true)
    h.rights.set('sp-g2', null)
    vi.advanceTimersByTime(10 * 60_000 + 1_000)
    expect(await adminAllowed()).toBe(false)
  })

  it('the grace serves only a good read, never a revocation-free token', async () => {
    // Removed at the last good read: the grace keeps the removal.
    h.auth.mockResolvedValue(token('sp-g3'))
    h.rights.set('sp-g3', [])
    expect(await adminAllowed()).toBe(false)
    h.rights.set('sp-g3', null)
    vi.advanceTimersByTime(61_000)
    expect(await adminAllowed()).toBe(false)
  })

  it('a later good read with no rights beats the grace', async () => {
    h.auth.mockResolvedValue(token('sp-g4'))
    h.rights.set('sp-g4', ['org-A'])
    expect(await adminAllowed()).toBe(true)
    h.rights.set('sp-g4', [])
    vi.advanceTimersByTime(61_000)
    expect(await adminAllowed()).toBe(false)
    h.rights.set('sp-g4', null)
    vi.advanceTimersByTime(61_000)
    expect(await adminAllowed()).toBe(false)
  })

  it('upload token: a removed organizer gets no organizer proposal access after 60 s', async () => {
    const { POST } = await import('@/app/api/upload/proposal-attachment/route')
    h.auth.mockResolvedValue(token('sp-u'))
    h.rights.set('sp-u', ['org-A'])
    h.getProposal.mockResolvedValue({ proposal: null, proposalError: null })
    const id = '11111111-2222-3333-4444-555555555555'
    const call = () =>
      (POST as unknown as (r: unknown) => Promise<Response>)(
        new Request('http://localhost:3000/api/upload/proposal-attachment', {
          method: 'POST',
          body: JSON.stringify({ pathname: `proposal-${id}-1-a.pdf` }),
        }),
      )
    await call()
    expect(h.getProposal).toHaveBeenLastCalledWith(
      expect.objectContaining({
        id,
        isOrganizer: true,
        organizerOrgId: 'org-A',
      }),
    )
    h.rights.set('sp-u', [])
    vi.advanceTimersByTime(61_000)
    await call()
    expect(h.getProposal).toHaveBeenLastCalledWith(
      expect.objectContaining({ id, isOrganizer: false, organizerOrgId: null }),
    )
  })

  it('reads Sanity once per speaker per 60 s', async () => {
    h.auth.mockResolvedValue(token('sp-4'))
    h.rights.set('sp-4', ['org-A'])
    for (let i = 0; i < 5; i++) await getAuthSession()
    expect(h.rightsReads).toBe(1)
    vi.advanceTimersByTime(61_000)
    await getAuthSession()
    expect(h.rightsReads).toBe(2)
  })

  it('impersonation keeps the real admin rights, refreshed', async () => {
    vi.stubEnv('NODE_ENV', 'development')
    h.auth.mockResolvedValue(token('admin-1'))
    h.rights.set('admin-1', ['org-A'])
    h.getSpeaker.mockResolvedValue({
      speaker: { _id: 'target-1', email: 't@example.com', isOrganizer: false },
    })
    const url = 'http://localhost:3000/?impersonate=target-1'
    const s1 = await getAuthSession({ url, headers: new Headers() })
    expect(s1?.isImpersonating).toBe(true)
    expect(s1?.realAdmin?.organizerOrgIds).toEqual(['org-A'])

    h.rights.set('admin-1', [])
    vi.advanceTimersByTime(61_000)
    const s2 = await getAuthSession({ url, headers: new Headers() })
    expect(s2?.isImpersonating).toBeUndefined()
    expect(s2?.speaker?.organizerOrgIds).toEqual([])
    vi.unstubAllEnvs()
  })
})

/** Like adminAllowed, but returns the refusal code. */
async function adminCode(): Promise<string> {
  try {
    return (await adminAllowed()) ? 'OK' : 'FORBIDDEN'
  } catch (err) {
    return (err as { code?: string }).code ?? 'THREW'
  }
}

/** Ends the response: runs what was handed to after(). */
async function respond(): Promise<void> {
  for (const task of h.deferred.splice(0)) await task()
}

/** Every shadow comparison logged so far, mismatches included (#2108). */
async function shadowLines(): Promise<Record<string, string>[]> {
  await respond()
  return [console.log, console.warn]
    .flatMap((log) => vi.mocked(log).mock.calls)
    .map(([line]) => String(line))
    .filter((line) => line.includes('authz.shadow'))
    .map((line) => JSON.parse(line))
}
const shadowOutcomes = async () => (await shadowLines()).map((l) => l.outcome)

describe('identity as the member source (#2101)', () => {
  beforeEach(() => {
    h.host = 'localhost'
    h.auth.mockResolvedValue(token('sp-i'))
  })

  it('an unswitched org decides exactly as Sanity does (cross-reader)', async () => {
    for (const [sanity, identityRole, want, logged] of [
      [['org-A'], null, 'OK', ['sanity_only']],
      [['org-A'], 'admin', 'OK', ['match']],
      [[], 'admin', 'FORBIDDEN', ['identity_only']],
      [[], null, 'FORBIDDEN', []],
    ] as const) {
      vi.mocked(console.log).mockClear()
      vi.mocked(console.warn).mockClear()
      clearOrganizerRightsMemo()
      clearOrgAuthorityMemo()
      h.rights.set('sp-i', [...sanity])
      h.jwt = 'jwt-cross'
      h.konfSpeakers.set('jwt-cross', ['sp-i'])
      h.roles.set('jwt-cross', identityRole)
      expect(await adminCode()).toBe(want)
      expect(await shadowOutcomes()).toEqual(logged)
    }
    expect(h.gatewayReads).toBeGreaterThan(0) // identity was asked, and ignored
  })

  it('a switched org: an identity admin is admin, and loses it within 60 s of removal', async () => {
    h.identitySource = true
    h.rights.set('sp-i', []) // not in Sanity organizers[] at all
    h.jwt = 'jwt-i'
    h.roles.set('jwt-i', 'admin')
    expect(await adminCode()).toBe('OK')
    h.roles.set('jwt-i', null) // removed in Kontroll
    vi.advanceTimersByTime(30_000)
    expect(await adminCode()).toBe('OK') // memo
    vi.advanceTimersByTime(31_000)
    expect(await adminCode()).toBe('FORBIDDEN')
  })

  it('a switched org: a plain member is not admin', async () => {
    h.identitySource = true
    h.rights.set('sp-i', ['org-A'])
    h.jwt = 'jwt-i'
    h.roles.set('jwt-i', 'member')
    expect(await adminCode()).toBe('FORBIDDEN')
  })

  it('a switched org: a Sanity-only organizer is not admin, with or without a Konf sign-in', async () => {
    h.identitySource = true
    h.rights.set('sp-i', ['org-A'])
    h.jwt = 'jwt-i' // signed in with Konf, not a member there
    expect(await adminCode()).toBe('FORBIDDEN')
    clearOrgAuthorityMemo()
    h.jwt = null // NextAuth only
    expect(await adminCode()).toBe('FORBIDDEN')
    const session = await getAuthSession({
      url: 'http://localhost:3000/',
      headers: new Headers(),
    })
    // The waist turns this into the "sign in with Konf" message.
    expect(session?.speaker?.adminDenyReason).toBe('konf_sign_in')
  })

  it('a switched org: a CLI bearer session with a Sanity claim is refused', async () => {
    vi.stubEnv('AUTH_SECRET', 'test-secret-long-enough-for-jwt-encryption')
    h.auth.mockResolvedValue(null)
    h.rights.set('sp-i', ['org-A'])
    const { speaker, user } = token('sp-i')
    const bearer = await encode({
      token: { sub: 'u-1', name: 'x', email: user.email, speaker },
      secret: 'test-secret-long-enough-for-jwt-encryption',
      salt: 'authjs.session-token',
    })
    const rights = async () => {
      const session = await getAuthSession({
        headers: new Headers({ authorization: `Bearer ${bearer}` }),
      })
      return session?.speaker
    }
    // The same token is an organizer while Sanity owns the roles.
    expect((await rights())?.organizerOrgIds).toEqual(['org-A'])
    clearOrgAuthorityMemo()
    h.identitySource = true
    const speakerNow = await rights()
    expect(speakerNow?._id).toBe('sp-i')
    expect(speakerNow?.organizerOrgIds).toEqual([])
    expect(speakerNow?.adminDenyReason).toBe('konf_sign_in')
    vi.unstubAllEnvs()
  })

  it('a switched org: the Konf session lane goes through the same check', async () => {
    h.identitySource = true
    h.auth.mockResolvedValue(null)
    h.identitySession.mockImplementation(async () => token('sp-i'))
    h.rights.set('sp-i', ['org-A'])
    h.jwt = 'jwt-i'
    h.roles.set('jwt-i', 'member')
    expect(await adminCode()).toBe('FORBIDDEN')
    clearOrgAuthorityMemo()
    h.roles.set('jwt-i', 'owner')
    expect(await adminCode()).toBe('OK')
  })

  it('identity down: refused with SERVICE_UNAVAILABLE, not the Sanity answer', async () => {
    h.rights.set('sp-i', ['org-A'])
    h.gatewayDown = true
    expect(await adminCode()).toBe('SERVICE_UNAVAILABLE')
  })

  it.each([
    ['null', null],
    ['a string', 'false'],
    ['missing', {}],
  ])(
    'an answer whose identitySource is %s is unknown, not "unswitched"',
    async (_, bad) => {
      h.rights.set('sp-i', ['org-A'])
      h.badSource = bad
      expect(await adminCode()).toBe('SERVICE_UNAVAILABLE')
    },
  )

  it('a switched org whose lookup fails first withholds the Sanity claim', async () => {
    h.identitySource = true
    h.rights.set('sp-i', ['org-A'])
    h.org = null // fails while the session is built, works afterwards
    const session = await getAuthSession({
      url: 'http://localhost:3000/',
      headers: new Headers(),
    })
    expect(session?.speaker?.organizerOrgIds).toEqual([])
    // An org just read as unswitched keeps its claim through such a failure.
    clearOrgAuthorityMemo()
    h.identitySource = false
    h.org = 'org-A'
    expect(await requestMemberSource()).toBe('sanity')
    h.org = null
    const same = await getAuthSession({
      url: 'http://localhost:3000/',
      headers: new Headers(),
    })
    expect(same?.speaker?.organizerOrgIds).toEqual(['org-A'])
  })

  // The gateway answers these for a draft, unverified or inactive host as for
  // any other (api/src/gateway.test.ts), so only the two below are special.
  it('a host the directory does not hold is refused, not left to Sanity', async () => {
    h.rights.set('sp-i', ['org-A'])
    h.directoryOrg = null
    expect(await adminCode()).toBe('SERVICE_UNAVAILABLE')
    expect(await requestMemberSource()).toBe('unknown')
  })

  it("another org's answer for this host is unknown, and ends the grace", async () => {
    h.rights.set('sp-i', ['org-A'])
    expect(await adminCode()).toBe('OK')
    clearOrgAuthorityMemo()
    h.directoryOrg = 'org-B' // says "not switched", about org-B
    expect(await adminCode()).toBe('SERVICE_UNAVAILABLE')
    expect(await requestMemberSource()).toBe('unknown')
    // Nor does an admin role in org-B count for org-A.
    clearOrgAuthorityMemo()
    h.identitySource = true
    h.jwt = 'jwt-i'
    h.roles.set('jwt-i', 'admin')
    expect(await adminCode()).toBe('SERVICE_UNAVAILABLE')
  })

  it('"not switched" counts for nothing while the request org is unresolved', async () => {
    h.rights.set('sp-i', ['org-A'])
    h.org = null
    expect(await requestMemberSource()).toBe('unknown')
    const session = await getAuthSession({
      url: 'http://localhost:3000/',
      headers: new Headers(),
    })
    expect(session?.speaker?.organizerOrgIds).toEqual([])
  })

  it('upload token on a switched org: a Sanity-only organizer gets no organizer access', async () => {
    const { POST } = await import('@/app/api/upload/proposal-attachment/route')
    h.identitySource = true
    h.rights.set('sp-i', ['org-A'])
    h.getProposal.mockResolvedValue({ proposal: null, proposalError: null })
    const id = '11111111-2222-3333-4444-555555555555'
    await (POST as unknown as (r: unknown) => Promise<Response>)(
      new Request('http://localhost:3000/api/upload/proposal-attachment', {
        method: 'POST',
        body: JSON.stringify({ pathname: `proposal-${id}-1-a.pdf` }),
      }),
    )
    expect(h.getProposal).toHaveBeenLastCalledWith(
      expect.objectContaining({ id, isOrganizer: false, organizerOrgId: null }),
    )
  })

  it('requestMemberSource says unknown, not sanity, when identity is down', async () => {
    expect(await requestMemberSource()).toBe('sanity')
    clearOrganizerRightsMemo()
    clearOrgAuthorityMemo()
    h.gatewayDown = true
    expect(await requestMemberSource()).toBe('unknown')
    h.gatewayDown = false
    h.identitySource = true
    vi.advanceTimersByTime(5_001)
    expect(await requestMemberSource()).toBe('identity')
  })

  it('identity down more than 10 min after an unswitched read refuses', async () => {
    h.rights.set('sp-i', ['org-A'])
    expect(await adminCode()).toBe('OK')
    h.gatewayDown = true
    clearOrgAuthorityMemo()
    vi.advanceTimersByTime(10 * 60_000 + 1_000)
    expect(await adminCode()).toBe('SERVICE_UNAVAILABLE')
  })

  it('a switch seen since then ends the grace', async () => {
    h.rights.set('sp-i', ['org-A'])
    expect(await adminCode()).toBe('OK')
    vi.advanceTimersByTime(61_000)
    h.identitySource = true
    expect(await adminCode()).toBe('FORBIDDEN')
    vi.advanceTimersByTime(61_000)
    h.gatewayDown = true
    expect(await adminCode()).toBe('SERVICE_UNAVAILABLE')
  })

  it.each([
    ['answers 503', 503],
    ['times out', 0],
  ])(
    'a switch seen ends the grace at once, also when the token call %s',
    async (_, status) => {
      h.rights.set('sp-i', ['org-A'])
      h.jwt = 'jwt-i'
      expect(await adminCode()).toBe('OK')
      vi.advanceTimersByTime(61_000)
      h.identitySource = true
      h.tokenStatus = status
      expect(await adminCode()).toBe('SERVICE_UNAVAILABLE')
      expect(await requestMemberSource()).toBe('unknown')
      vi.advanceTimersByTime(61_000)
      h.gatewayDown = true
      expect(await adminCode()).toBe('SERVICE_UNAVAILABLE')
    },
  )

  it.each([
    ['the same host', 'a.example'],
    ['another host of the org', 'b.example'],
  ])(
    'a remembered "not switched" does not restart the grace after a switch seen on %s',
    async (_, other) => {
      h.host = 'a.example'
      h.jwt = 'jwt-a'
      expect(await requestMemberSource()).toBe('sanity')
      vi.advanceTimersByTime(20_000)
      h.identitySource = true
      h.host = other
      h.jwt = 'jwt-b'
      expect(await requestMemberSource()).toBe('identity')
      vi.advanceTimersByTime(20_000)
      h.host = 'a.example'
      h.jwt = 'jwt-a'
      expect(await requestMemberSource()).toBe('sanity') // for 60 s at most
      h.gatewayDown = true
      vi.advanceTimersByTime(21_000)
      expect(await requestMemberSource()).toBe('unknown')
    },
  )

  it('a host that moves to a switched org ends the grace, also when the token call fails', async () => {
    h.jwt = 'jwt-i'
    expect(await requestMemberSource()).toBe('sanity')
    vi.advanceTimersByTime(61_000)
    h.org = h.directoryOrg = 'org-B'
    h.identitySource = true
    h.tokenStatus = 503
    expect(await requestMemberSource()).toBe('unknown')
  })

  it('after a switch back, a new "not switched" starts the grace again', async () => {
    h.identitySource = true
    expect(await requestMemberSource()).toBe('identity')
    vi.advanceTimersByTime(61_000)
    h.identitySource = false
    expect(await requestMemberSource()).toBe('sanity')
    vi.advanceTimersByTime(61_000)
    h.gatewayDown = true
    expect(await requestMemberSource()).toBe('sanity')
  })

  it("one signed-in user's answer is never served to another on the same host", async () => {
    h.identitySource = true
    h.rights.set('sp-i', [])
    h.jwt = 'jwt-admin'
    h.roles.set('jwt-admin', 'admin')
    expect(await adminCode()).toBe('OK')
    h.jwt = 'jwt-other'
    expect(await adminCode()).toBe('FORBIDDEN')
  })

  it('a switched org: Sanity down does not bring the last Sanity claim back', async () => {
    h.identitySource = true
    h.rights.set('sp-i', ['org-A'])
    h.jwt = 'jwt-i'
    expect(await adminCode()).toBe('FORBIDDEN')
    h.rights.set('sp-i', null)
    vi.advanceTimersByTime(61_000)
    expect(await adminCode()).toBe('FORBIDDEN')
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('[authz-grace]'),
    )
  })

  it.each([
    ['a list', [{ message: 'partial' }]],
    ['an object', { message: 'partial' }],
    ['true', true],
    ['a string', 'partial'],
    ['false', false],
    ['0', 0],
    ['an empty string', ''],
  ])(
    'an answer that comes with errors as %s is unknown, whatever its data says',
    async (_, errors) => {
      h.rights.set('sp-i', ['org-A'])
      h.errors = errors
      expect(await adminCode()).toBe('SERVICE_UNAVAILABLE')
    },
  )

  it.each([
    ['null', null],
    ['an empty list', []],
  ])('errors as %s is no error', async (_, errors) => {
    h.rights.set('sp-i', ['org-A'])
    h.errors = errors
    expect(await adminCode()).toBe('OK')
  })

  it.each([
    ['answers 503', 503],
    ['times out', 0],
  ])(
    'a switched org: when the token call %s the owner is unknown, not signed out',
    async (_, status) => {
      h.identitySource = true
      h.rights.set('sp-i', [])
      h.jwt = 'jwt-i'
      h.roles.set('jwt-i', 'owner')
      h.tokenStatus = status
      expect(await adminCode()).toBe('SERVICE_UNAVAILABLE')
      h.tokenStatus = 200
      vi.advanceTimersByTime(5_001)
      expect(await adminCode()).toBe('OK')
    },
  )

  it('a switched org: an ended Konf session is signed out, not unknown', async () => {
    h.identitySource = true
    h.rights.set('sp-i', ['org-A'])
    h.jwt = 'jwt-i'
    h.tokenStatus = 401
    const session = await getAuthSession()
    expect(session?.speaker?.adminDenyReason).toBe('konf_sign_in')
  })

  it('an unswitched org does not need the token call', async () => {
    h.rights.set('sp-i', ['org-A'])
    h.jwt = 'jwt-i'
    h.tokenStatus = 503
    expect(await adminCode()).toBe('OK')
  })

  it('asks nothing for a person with no Sanity claim and no Konf session', async () => {
    h.rights.set('sp-i', [])
    expect(await adminCode()).toBe('FORBIDDEN')
    expect(h.gatewayReads).toBe(0)
    h.jwt = 'jwt-i' // may be an identity admin
    expect(await adminCode()).toBe('FORBIDDEN')
    expect(h.gatewayReads).toBe(1)
  })

  it('a failure is remembered for 5 s, and only as unknown', async () => {
    h.rights.set('sp-i', ['org-A'])
    h.gatewayDown = true
    for (let i = 0; i < 3; i++)
      expect(await adminCode()).toBe('SERVICE_UNAVAILABLE')
    expect(h.gatewayReads).toBe(1)
    h.gatewayDown = false
    expect(await adminCode()).toBe('SERVICE_UNAVAILABLE')
    vi.advanceTimersByTime(5_001)
    expect(await adminCode()).toBe('OK')
    expect(h.gatewayReads).toBe(2)
  })

  it('identity down shortly after an unswitched read keeps the Sanity answer', async () => {
    h.rights.set('sp-i', ['org-A'])
    expect(await adminCode()).toBe('OK')
    h.gatewayDown = true
    clearOrgAuthorityMemo()
    vi.advanceTimersByTime(5 * 60_000)
    expect(await adminCode()).toBe('OK')
  })
})

describe('shadow mode (#2108)', () => {
  // A new token per test: the person check remembers its answers.
  let jwt = ''
  let n = 0
  // A Sanity organizer who is signed in with Konf and an identity admin.
  beforeEach(() => {
    h.host = 'localhost'
    h.auth.mockResolvedValue(token('sp-s'))
    h.rights.set('sp-s', ['org-A'])
    jwt = `jwt-s${++n}`
    h.jwt = jwt
    h.konfSpeakers.set(jwt, ['sp-s'])
    h.roles.set(jwt, 'admin')
  })
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('logs ids and the outcome, and nothing else', async () => {
    expect(await adminCode()).toBe('OK')
    await respond()
    expect(console.log).toHaveBeenCalledWith(
      '{"event":"authz.shadow.compared","outcome":"match","orgId":"org-A","speakerId":"sp-s"}',
    )
    h.roles.set(jwt, 'member')
    vi.advanceTimersByTime(61_000)
    expect(await adminCode()).toBe('OK')
    await respond()
    expect(console.warn).toHaveBeenCalledWith(
      '{"event":"authz.shadow.mismatch","outcome":"sanity_only","orgId":"org-A","speakerId":"sp-s"}',
    )
    expect(await shadowLines()).toHaveLength(2)
  })

  it('a Sanity organizer who is a plain member in identity would lose access', async () => {
    h.roles.set(jwt, 'member')
    expect(await adminCode()).toBe('OK')
    expect(await shadowLines()).toEqual([
      {
        event: 'authz.shadow.mismatch',
        outcome: 'sanity_only',
        orgId: 'org-A',
        speakerId: 'sp-s',
      },
    ])
  })

  it('an identity admin outside Sanity would gain access, and has none now', async () => {
    h.rights.set('sp-s', [])
    expect(await adminCode()).toBe('FORBIDDEN')
    expect(await shadowLines()).toEqual([
      {
        event: 'authz.shadow.mismatch',
        outcome: 'identity_only',
        orgId: 'org-A',
        speakerId: 'sp-s',
      },
    ])
  })

  it.each([
    ['no Konf session', () => (h.jwt = null)],
    ['an ended Konf session', () => (h.tokenStatus = 401)],
  ])('%s is counted apart, not as a mismatch', async (_, arrange) => {
    arrange()
    expect(await adminCode()).toBe('OK')
    expect(await shadowLines()).toEqual([
      {
        event: 'authz.shadow.compared',
        outcome: 'no_konf_sign_in',
        orgId: 'org-A',
        speakerId: 'sp-s',
      },
    ])
  })

  it.each([
    ['answers 503', 503],
    ['times out', 0],
  ])('a token call that %s is unknown, not signed out', async (_, status) => {
    h.tokenStatus = status
    expect(await adminCode()).toBe('OK')
    expect(await shadowLines()).toEqual([
      {
        event: 'authz.shadow.compared',
        outcome: 'unknown',
        orgId: 'org-A',
        speakerId: 'sp-s',
      },
    ])
  })

  it('the grace after a gateway failure is unknown, not a comparison', async () => {
    expect(await adminCode()).toBe('OK')
    await respond()
    h.gatewayDown = true
    vi.advanceTimersByTime(5 * 60_000)
    expect(await adminCode()).toBe('OK')
    expect(await shadowOutcomes()).toEqual(['match', 'unknown'])
  })

  it('a failed Sanity read without a recent good one compares nothing', async () => {
    h.rights.set('sp-s', null)
    expect(await adminCode()).toBe('FORBIDDEN')
    expect(h.gatewayReads).toBe(1)
    expect(await shadowLines()).toEqual([])
  })

  it('a failed Sanity read with a recent good one compares nothing', async () => {
    h.host = '' // outside a request: read, not compared
    await getAuthSession()
    h.host = 'localhost'
    h.rights.set('sp-s', null)
    vi.advanceTimersByTime(61_000)
    expect(await adminCode()).toBe('OK')
    expect(h.gatewayReads).toBe(1)
    expect(await shadowLines()).toEqual([])
  })

  it("a claim for another org says nothing on this org's host", async () => {
    h.rights.set('sp-s', ['org-B'])
    h.roles.set(jwt, 'member')
    expect(await adminCode()).toBe('FORBIDDEN')
    expect(h.gatewayReads).toBe(1)
    expect(await shadowLines()).toEqual([])
  })

  it('a host the directory holds for another org is not compared', async () => {
    h.rights.set('sp-s', ['org-A', 'org-B'])
    h.directoryOrg = 'org-B'
    expect(await adminCode()).toBe('SERVICE_UNAVAILABLE')
    expect(await shadowLines()).toEqual([])
  })

  it.each([
    ['with a readable role', 200],
    ['with a failed token call', 503],
  ])('an ordinary speaker %s is not logged', async (_, status) => {
    h.rights.set('sp-s', [])
    h.roles.set(jwt, null)
    h.tokenStatus = status
    expect(await adminCode()).toBe('FORBIDDEN')
    expect(h.gatewayReads).toBe(1)
    expect(await shadowLines()).toEqual([])
  })

  it('a switched org is not compared', async () => {
    h.identitySource = true
    h.roles.set(jwt, 'member')
    expect(await adminCode()).toBe('FORBIDDEN')
    expect(await shadowLines()).toEqual([])
  })

  it.each([
    ['a preview', { VERCEL_ENV: 'preview' }],
    ['a development build', { VERCEL_ENV: '', NODE_ENV: 'development' }],
    ['production with the API disabled', { KONF_API_DISABLED: '1' }],
  ])('%s compares nothing', async (_, env) => {
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v)
    expect(await adminCode()).toBe('OK')
    expect(h.gatewayReads).toBe(0)
    expect(await shadowLines()).toEqual([])
  })

  it('repeats an outcome once an hour', async () => {
    await getAuthSession()
    await getAuthSession()
    vi.advanceTimersByTime(59 * 60_000)
    await getAuthSession()
    expect(await shadowOutcomes()).toEqual(['match'])
    vi.advanceTimersByTime(60_000)
    await getAuthSession()
    expect(await shadowOutcomes()).toEqual(['match', 'match'])
  })

  it('logs a changed outcome at once', async () => {
    await getAuthSession()
    h.roles.set(jwt, 'member')
    vi.advanceTimersByTime(61_000)
    await getAuthSession()
    expect(await shadowOutcomes()).toEqual(['match', 'sanity_only'])
  })

  it('forgets what it logged above 1000 entries', async () => {
    for (let i = 0; i <= 1001; i++) {
      h.auth.mockResolvedValue(token(`sp-${i}`))
      h.rights.set(`sp-${i}`, ['org-A'])
      await getAuthSession()
      await respond()
    }
    h.auth.mockResolvedValue(token('sp-0'))
    await getAuthSession()
    expect(
      (await shadowLines()).filter((l) => l.speakerId === 'sp-0'),
    ).toHaveLength(2)
  })

  it('asks nothing more before the response, and one person check after', async () => {
    const asked = () =>
      vi.mocked(globalThis.fetch).mock.calls.map(([url]) => String(url))
    const decision = [
      'https://identity.test/api/auth/token',
      'https://gateway.test/graphql',
    ]
    for (let i = 0; i < 3; i++) expect(await adminCode()).toBe('OK')
    expect(asked()).toEqual(decision)
    expect(await shadowOutcomes()).toEqual(['match'])
    expect(asked()).toEqual([
      ...decision,
      'https://identity.test/api/auth/get-session',
      'https://identity.test/api/auth/list-accounts',
    ])
    expect(h.rightsReads).toBe(1)
  })

  it.each([
    ['match', ['org-A'], 'admin', 'OK'],
    ['sanity_only', ['org-A'], 'member', 'OK'],
    ['identity_only', [], 'admin', 'FORBIDDEN'],
  ])(
    "another person's Konf session is not a %s",
    async (_, orgs, role, access) => {
      h.rights.set('sp-s', orgs)
      h.roles.set(jwt, role)
      h.konfSpeakers.set(jwt, ['sp-other'])
      expect(await adminCode()).toBe(access)
      expect(await shadowLines()).toEqual([
        {
          event: 'authz.shadow.compared',
          outcome: 'person_not_matched',
          orgId: 'org-A',
          speakerId: 'sp-s',
        },
      ])
    },
  )

  it.each([
    ['match', ['org-A'], 'admin'],
    ['sanity_only', ['org-A'], 'member'],
    ['identity_only', [], 'admin'],
  ])('a failed person check is unknown, not a %s', async (_, orgs, role) => {
    h.rights.set('sp-s', orgs)
    h.roles.set(jwt, role)
    h.konfSpeakers.set(jwt, null)
    await getAuthSession()
    expect(await shadowOutcomes()).toEqual(['unknown'])
  })

  it('a cookie that cannot be read again is unknown, and refuses nobody', async () => {
    h.cookiesFail = true
    expect(await adminCode()).toBe('OK')
    expect(await shadowOutcomes()).toEqual(['unknown'])
    expect(h.lookups).toBe(0)
  })

  it.each([
    ['with after()', false],
    ['without after()', true],
  ])(
    'a slow person check does not delay the request, %s',
    async (_, throws) => {
      h.afterThrows = throws
      let open = () => {}
      h.lookupGate = new Promise((resolve) => (open = resolve))
      expect(await adminCode()).toBe('OK') // hangs if the request waits
      expect(h.lookups).toBe(throws ? 1 : 0)
      const logged = () =>
        vi
          .mocked(console.log)
          .mock.calls.filter(([l]) => String(l).includes('authz.shadow'))
      expect(logged()).toEqual([])
      open()
      await respond()
      await vi.waitFor(() => expect(logged()).toHaveLength(1))
      expect(await shadowOutcomes()).toEqual(['match'])
    },
  )

  it('a new Konf session in the same hour is checked again', async () => {
    await getAuthSession()
    expect(await shadowOutcomes()).toEqual(['match'])
    h.jwt = `${jwt}-new`
    h.roles.set(h.jwt, 'admin')
    h.konfSpeakers.set(h.jwt, ['sp-other'])
    await getAuthSession()
    expect(await shadowOutcomes()).toEqual(['match', 'person_not_matched'])
  })

  it('checks a session once an hour, also when the check fails', async () => {
    h.konfSpeakers.set(jwt, null)
    for (let i = 0; i < 3; i++) {
      await getAuthSession()
      await respond()
      vi.advanceTimersByTime(19 * 60_000)
    }
    expect(h.lookups).toBe(1)
    vi.advanceTimersByTime(3 * 60_000)
    await getAuthSession()
    expect(await shadowOutcomes()).toEqual(['unknown', 'unknown'])
    expect(h.lookups).toBe(2)
  })

  it('a session made by the Konf sign-in needs no person check', async () => {
    h.auth.mockResolvedValue(null)
    h.identitySession.mockResolvedValue({ ...token('sp-s'), identity: true })
    expect(await adminCode()).toBe('OK')
    expect(await shadowOutcomes()).toEqual(['match'])
    expect(h.lookups).toBe(0)
  })

  it.each([
    ['is compared', false, ['match']],
    ['older than a seen switch is not compared', true, []],
  ])('a remembered "not switched" %s', async (_, switched, logged) => {
    expect(await requestMemberSource()).toBe('sanity') // remembered, not logged
    vi.advanceTimersByTime(10_000)
    h.identitySource = switched
    h.jwt = `${jwt}-visitor`
    expect(await requestMemberSource()).toBe(switched ? 'identity' : 'sanity')
    h.jwt = jwt
    expect(await adminCode()).toBe('OK')
    expect(h.gatewayReads).toBe(2)
    expect(await shadowOutcomes()).toEqual(logged)
  })
})

// Sanity serves these hosts through `domains[]`; no tenant directory holds
// them. Such builds ask the production API about the org instead.
describe('localhost and preview builds (#2101)', () => {
  const PRODUCTION = 'https://api.konf.app/graphql'
  const DEV = { VERCEL_ENV: '', NODE_ENV: 'development' }
  const stub = (env: Record<string, string>) => {
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v)
  }
  const rights = async () => (await getAuthSession())?.speaker
  beforeEach(() => {
    h.auth.mockResolvedValue(token('sp-h'))
    h.rights.set('sp-h', ['org-A'])
    h.directoryOrg = null
    h.host = 'localhost:3000'
    vi.stubEnv('KONF_SITE_SIGNING_KEY', 'not-to-be-used')
  })
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  describe.each([
    ['a development build', DEV],
    [
      'a development build with VERCEL_ENV=development',
      { VERCEL_ENV: 'development' },
    ],
    ['a preview', { VERCEL_ENV: 'preview' }],
    [
      'a preview without KONF_API_URL',
      { VERCEL_ENV: 'preview', KONF_API_URL: '' },
    ],
    [
      'a development build with KONF_API_DISABLED=1',
      { ...DEV, KONF_API_DISABLED: '1' },
    ],
    [
      'a preview with KONF_API_DISABLED=1',
      { VERCEL_ENV: 'preview', KONF_API_DISABLED: '1' },
    ],
  ])('%s', (_, env) => {
    beforeEach(() => stub(env))

    it('leaves an org that is not switched to Sanity', async () => {
      expect(await adminCode()).toBe('OK')
      expect(await requestMemberSource()).toBe('sanity')
      h.rights.set('sp-h', [])
      vi.advanceTimersByTime(61_000)
      expect(await adminCode()).toBe('FORBIDDEN')
    })

    it('refuses everyone on a switched org, an identity owner too', async () => {
      h.switched = { 'org-A': true }
      h.identitySource = true
      h.directoryOrg = 'org-A'
      h.jwt = 'jwt-h'
      h.roles.set('jwt-h', 'owner')
      expect(await adminCode()).toBe('FORBIDDEN')
      expect(await requestMemberSource()).toBe('identity')
      expect(h.gatewayReads).toBe(0) // memberAuthority is never asked
    })
  })

  it('asks the production API, and sends nothing but the org id', async () => {
    stub(DEV)
    h.jwt = 'jwt-h'
    expect(await adminCode()).toBe('OK')
    expect(h.directAsks).toHaveLength(1)
    const { url, init, orgId } = h.directAsks[0]
    expect(url).toBe(PRODUCTION) // although KONF_API_URL names another gateway
    expect(orgId).toBe('org-A')
    expect([...new Headers(init.headers).keys()]).toEqual(['content-type'])
    expect(init.cache).toBe('no-store')
    expect(init.signal).toBeInstanceOf(AbortSignal)
  })

  const json =
    (body: unknown, status = 200) =>
    async () =>
      Response.json(body, { status })
  it.each<[string, () => Promise<Response>]>([
    ['null', json({ data: { identityRoleSource: null } })],
    ['a string', json({ data: { identityRoleSource: 'false' } })],
    ['without the field', json({ data: {} })],
    ['null data', json({ data: null })],
    [
      '"no" with errors',
      json({ data: { identityRoleSource: false }, errors: [{ message: 'x' }] }),
    ],
    ['"no" with HTTP 503', json({ data: { identityRoleSource: false } }, 503)],
    ['not JSON', async () => new Response('<html>')],
    [
      'a timeout',
      async () => {
        throw new DOMException('timeout', 'TimeoutError')
      },
    ],
  ])('refuses when the answer is %s', async (_, answer) => {
    stub(DEV)
    h.directAnswer = answer
    expect(await adminCode()).toBe('SERVICE_UNAVAILABLE')
    expect(await requestMemberSource()).toBe('unknown')
  })

  it('refuses without asking while the request org is unresolved', async () => {
    stub(DEV)
    h.org = null
    expect((await rights())?.organizerOrgIds).toEqual([])
    expect(await requestMemberSource()).toBe('unknown')
    expect(h.directAsks).toHaveLength(0)
  })

  it('withholds every other org too, unless it is known not switched', async () => {
    stub(DEV)
    h.rights.set('sp-h', ['org-A', 'org-B', 'org-C', 'org-D'])
    h.switched = { 'org-A': false, 'org-B': true, 'org-D': false }
    expect((await rights())?.organizerOrgIds).toEqual(['org-A', 'org-D'])
    h.switched['org-A'] = true
    clearOrgAuthorityMemo()
    expect((await rights())?.organizerOrgIds).toEqual(['org-D'])
  })

  it('remembers "not switched" for 60 s and no longer, also in an outage', async () => {
    stub(DEV)
    expect(await adminCode()).toBe('OK')
    h.directAnswer = json({}, 503)
    vi.advanceTimersByTime(59_000)
    expect(await adminCode()).toBe('OK')
    vi.advanceTimersByTime(2_000)
    expect(await adminCode()).toBe('SERVICE_UNAVAILABLE')
  })

  it.each([
    ['production', { VERCEL_ENV: 'production', NODE_ENV: 'production' }],
    // The platform's word wins over the build's.
    [
      'production, development build',
      { VERCEL_ENV: 'production', NODE_ENV: 'development' },
    ],
    ['a local next start', { VERCEL_ENV: '', NODE_ENV: 'production' }],
  ])('%s never takes this path, whatever the Host', async (_, env) => {
    stub({ ...env, KONF_SITE_SIGNING_KEY: '' })
    for (const host of ['localhost:3000', 'konf-git-x.vercel.app']) {
      h.host = host
      expect(await adminCode()).toBe('SERVICE_UNAVAILABLE')
      expect(h.asked?.headers.get('origin')).toBe(`https://${host}`)
    }
    expect(h.directAsks).toHaveLength(0)
  })

  it('production with KONF_API_DISABLED=1 still leaves the org to Sanity', async () => {
    stub({ VERCEL_ENV: 'production', KONF_API_DISABLED: '1' })
    expect(await adminCode()).toBe('OK')
    expect(h.gatewayReads + h.directAsks.length).toBe(0)
  })
})
