// Login handoff security properties (#1803) against a real D1 (Miniflare).
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { makeSignature } from 'better-auth/crypto'
import { Miniflare, convertV4MiniflareOptions } from 'miniflare'
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import { createAuth } from './data'
import { HANDOFF_TTL_MS, handoff, sha256hex, type HandoffEnv } from './handoff'

const BASE = 'http://identity.test'
const SITE = 'https://conf.example'
const SECRET = { exchange: 'exchange-secret', upgrade: 'upgrade-secret' }
const NONCE = 'browser-nonce'
let STATE: string
const allow = () => ({ limit: vi.fn(async () => ({ success: true })) })
let env: HandoffEnv
let mf: Miniflare

beforeAll(async () => {
  mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: 'export default {}',
      compatibilityDate: '2026-08-01',
      d1Databases: ['DB'],
    }),
  )
  const DB = (await mf.getD1Database('DB')) as unknown as D1Database
  const dir = join(import.meta.dirname, '../migrations')
  const sql = readdirSync(dir)
    .sort()
    .map((f) => readFileSync(join(dir, f), 'utf8'))
    .join(';\n')
  for (const stmt of sql
    .split(/;\s*\n/)
    .map((s) => s.replace(/^--.*$/gm, '').trim())) {
    if (stmt) await DB.prepare(stmt).run()
  }
  STATE = await sha256hex(NONCE)
  env = {
    DB,
    // Fake tenant-directory: only conf.example is verified.
    DIRECTORY: {
      fetch: async (_url: string, init: RequestInit) => {
        const { variables } = JSON.parse(String(init.body))
        return Response.json({
          data: {
            tenantByHost:
              variables.host === 'conf.example'
                ? { hostname: 'conf.example' }
                : null,
          },
        })
      },
    } as unknown as Fetcher,
    IDENTITY_EXCHANGE_SECRET: SECRET.exchange,
    IDENTITY_UPGRADE_SECRET: SECRET.upgrade,
    IDENTITY_UPGRADE_UNTIL: '2099-01-01',
    HANDOFF_SITE_LIMIT: allow(),
    HANDOFF_IP_LIMIT: allow(),
    BETTER_AUTH_URL: BASE,
    IDENTITY_ISSUER: 'https://id.test',
    BETTER_AUTH_SECRET: 'test-secret-that-is-at-least-32-characters',
    GITHUB_CLIENT_ID: 'gh',
    GITHUB_CLIENT_SECRET: 'gh',
    LINKEDIN_CLIENT_ID: 'li',
    LINKEDIN_CLIENT_SECRET: 'li',
  }
})
afterAll(() => mf?.dispose())
afterEach(() => vi.restoreAllMocks())

const ctx = () => createAuth(env.DB, env).$context

/** With a GitHub account by default: `start` asks for GitHub. */
async function newUser(
  email: string,
  emailVerified = true,
  providerId = 'github',
) {
  const c = await ctx()
  const u = await c.internalAdapter.createUser(
    { email, name: 'Test', emailVerified },
    { method: 'admin' },
  )
  await c.internalAdapter.createAccount({
    userId: u.id,
    providerId,
    accountId: crypto.randomUUID(),
  })
  return u
}

async function cookieFor(userId: string) {
  const c = await ctx()
  const { token } = await c.internalAdapter.createSession(userId, false)
  return `${c.authCookies.sessionToken.name}=${token}.${await makeSignature(token, c.secret)}`
}

const start = (
  origin: string,
  cookie = '',
  state = STATE,
  provider: string | null = 'github',
) =>
  handoff(
    new Request(
      `${BASE}/handoff?origin=${encodeURIComponent(origin)}${provider === null ? '' : `&provider=${provider}`}&state=${state}`,
      { headers: { cookie } },
    ),
    env,
  )

const post = (
  path: string,
  body: object,
  secret = path.endsWith('upgrade') ? SECRET.upgrade : SECRET.exchange,
) =>
  handoff(
    new Request(`${BASE}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${secret}` },
      body: JSON.stringify(body),
    }),
    env,
  )

async function tokenFor(email: string) {
  const u = await newUser(email)
  const res = await start(SITE, await cookieFor(u.id))
  expect(res.status).toBe(302)
  const to = new URL(res.headers.get('location')!)
  expect(to.origin + to.pathname).toBe(`${SITE}/api/auth/handoff`)
  return { user: u, token: to.searchParams.get('token')! }
}

describe('handoff start', () => {
  it.each([
    'https://evil.example',
    'http://conf.example',
    'https://conf.example:8443',
    'https://conf.example/path',
    'https://user@conf.example',
    'conf.example',
    '',
  ])('refuses %j without redirecting', async (origin) => {
    const res = await start(
      origin,
      await cookieFor((await newUser(`r${Math.random()}@x.test`)).id),
    )
    expect(res.status).toBe(400)
    expect(res.headers.get('location')).toBeNull()
  })

  it('refuses a missing or malformed state', async () => {
    expect((await start(SITE, '', '')).status).toBe(400)
    expect((await start(SITE, '', 'abc')).status).toBe(400)
  })

  it('rate-limits per client IP', async () => {
    env.HANDOFF_IP_LIMIT.limit = vi.fn(async () => ({ success: false }))
    expect((await start(SITE)).status).toBe(429)
    env.HANDOFF_IP_LIMIT = allow()
  })

  it('sends a signed-out user to the provider, back to /handoff', async () => {
    const res = await start(SITE)
    expect(res.status).toBe(302)
    const to = new URL(res.headers.get('location')!)
    expect(to.host).toBe('github.com')
    expect(res.headers.getSetCookie().length).toBeGreaterThan(0)
  })

  it('sends a callback from another browser to /error with its origin (#1889)', async () => {
    const res = await start(SITE)
    const state = new URL(res.headers.get('location')!).searchParams.get(
      'state',
    )
    // No state cookie: the OAuth return landed in another app or browser.
    const cb = await createAuth(env.DB, env).handler(
      new Request(`${BASE}/api/auth/callback/github?state=${state}&code=c`),
    )
    expect(cb.status).toBe(302)
    const to = new URL(cb.headers.get('location')!)
    expect(to.origin + to.pathname).toBe(`${BASE}/error`)
    expect(to.searchParams.get('error')).toBe('state_mismatch')
    expect(to.searchParams.get('origin')).toBe(SITE)
  })

  it('sends a callback with an unknown state to /error, without an origin', async () => {
    const cb = await createAuth(env.DB, env).handler(
      new Request(`${BASE}/api/auth/callback/github?state=unknown&code=c`),
    )
    const to = new URL(cb.headers.get('location')!)
    expect(to.origin + to.pathname).toBe(`${BASE}/error`)
    expect(to.searchParams.get('origin')).toBeNull()
  })
})

/** The session a handoff start leaves, as a cookie header. */
const sessionCookie = (res: Response) =>
  res.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ')

describe('handoff start with a session (production bug: GitHub gave LinkedIn)', () => {
  const isHandoff = (res: Response) =>
    res.headers.get('location')?.startsWith(`${SITE}/api/auth/handoff`)

  it('sends a LinkedIn session asking for GitHub to GitHub, without reusing it', async () => {
    const u = await newUser('li-only@x.test', true, 'linkedin')
    const cookie = await cookieFor(u.id)
    const res = await start(SITE, cookie)
    expect(res.status).toBe(302)
    expect(isHandoff(res)).toBe(false)
    const to = new URL(res.headers.get('location')!)
    expect(to.origin + to.pathname).toBe(
      'https://github.com/login/oauth/authorize',
    )
    // No handoff code was issued for the LinkedIn session.
    const codes = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM verification WHERE identifier LIKE 'handoff:%' AND value LIKE ?",
    )
      .bind(`%${u.id}%`)
      .first<{ n: number }>()
    expect(codes?.n).toBe(0)
  })

  it('leaves the old session row alone: a cross-site GET is no forced logout', async () => {
    const u = await newUser('li-keep@x.test', true, 'linkedin')
    const cookie = await cookieFor(u.id)
    const res = await start(SITE, cookie, '0'.repeat(64))
    expect(res.status).toBe(302)
    const s = await createAuth(env.DB, env).api.getSession({
      headers: new Headers({ cookie }),
    })
    expect(s?.user.id).toBe(u.id)
  })

  it('refuses an unknown or miscased provider instead of reusing the session', async () => {
    const u = await newUser('gh-case@x.test')
    const cookie = await cookieFor(u.id)
    for (const p of ['GitHub', 'gitlab']) {
      expect((await start(SITE, cookie, STATE, p)).status).toBe(400)
    }
  })

  it('reuses a session that has the requested provider', async () => {
    const u = await newUser('gh-has@x.test')
    const res = await start(SITE, await cookieFor(u.id))
    expect(isHandoff(res)).toBe(true)
  })

  it('reuses any session when no provider is given, as before', async () => {
    const u = await newUser('no-provider@x.test', true, 'linkedin')
    const res = await start(SITE, await cookieFor(u.id), STATE, null)
    expect(isHandoff(res)).toBe(true)
    expect((await start(SITE, '', STATE, null)).status).toBe(400)
  })

  it('never links a GitHub account with another email to the session user', async () => {
    const a = await newUser('user-a@x.test', true, 'linkedin')
    const res = await start(SITE, await cookieFor(a.id))
    const state = new URL(res.headers.get('location')!).searchParams.get(
      'state',
    )
    // GitHub's side only; Better Auth's callback and linking run for real.
    const realFetch = globalThis.fetch
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const u = String(input instanceof Request ? input.url : input)
      if (u.startsWith('https://github.com/login/oauth/access_token'))
        return Response.json({ access_token: 't', token_type: 'bearer' })
      if (u === 'https://api.github.com/user')
        return Response.json({ id: 90001, login: 'b', email: 'user-b@x.test' })
      if (u === 'https://api.github.com/user/emails')
        return Response.json([{ email: 'user-b@x.test', verified: true }])
      return realFetch(input, init)
    })
    const cb = await createAuth(env.DB, env).handler(
      new Request(`${BASE}/api/auth/callback/github?state=${state}&code=c`, {
        headers: { cookie: sessionCookie(res) },
      }),
    )
    expect(cb.status).toBe(302)
    const c = await ctx()
    expect(
      (await c.internalAdapter.findAccounts(a.id)).map((x) => x.providerId),
    ).toEqual(['linkedin'])
    // A separate GitHub user, not a merged identity.
    const b = await c.internalAdapter.findUserByEmail('user-b@x.test')
    expect(b?.user.id).toBeTruthy()
    expect(b?.user.id).not.toBe(a.id)
    expect(
      (await c.internalAdapter.findAccounts(b!.user.id)).map(
        (x) => x.providerId,
      ),
    ).toEqual(['github'])
  })
})

describe('handoff exchange', () => {
  it('returns a session the token endpoint accepts as a bearer', async () => {
    const { user, token } = await tokenFor('ok@x.test')
    const res = await post('/handoff/exchange', {
      token,
      origin: SITE,
      nonce: NONCE,
    })
    expect(res.status).toBe(200)
    const { session } = (await res.json()) as { session: string }
    const jwt = await createAuth(env.DB, env).handler(
      new Request(`${BASE}/api/auth/token`, {
        headers: { authorization: `Bearer ${session}` },
      }),
    )
    expect(jwt.status).toBe(200)
    const { token: t } = (await jwt.json()) as { token: string }
    const claims = JSON.parse(atob(t.split('.')[1]))
    expect(claims.sub).toBe(user.id)
    // The gateway matches this against the request's tenant (#1844).
    expect(claims.origin).toBe(SITE)
    const { results } = await env.DB.prepare(
      "SELECT userId, origin, detail FROM audit_event WHERE action = 'handoff.exchange' AND userId = ?",
    )
      .bind(user.id)
      .all()
    expect(results).toEqual([{ userId: user.id, origin: SITE, detail: null }])
  })

  it('refuses a forced session: a token without the starting browser nonce', async () => {
    // An attacker signs in, gets a token for their own account and plants
    // it in a victim's browser. The victim's site holds a different nonce.
    const { token } = await tokenFor('attacker@x.test')
    expect(
      (
        await post('/handoff/exchange', {
          token,
          origin: SITE,
          nonce: 'victim',
        })
      ).status,
    ).toBe(401)
    const { token: t2 } = await tokenFor('attacker2@x.test')
    expect(
      (await post('/handoff/exchange', { token: t2, origin: SITE })).status,
    ).toBe(401)
  })

  it('rate-limits per origin', async () => {
    env.HANDOFF_SITE_LIMIT.limit = vi.fn(async () => ({ success: false }))
    expect(
      (await post('/handoff/exchange', { token: 'x', origin: SITE })).status,
    ).toBe(429)
    expect(env.HANDOFF_SITE_LIMIT.limit).toHaveBeenCalledWith({ key: SITE })
    env.HANDOFF_SITE_LIMIT = allow()
  })

  it('purges every expired verification row on the next put, and no live one', async () => {
    await env.DB.prepare(
      "INSERT INTO verification (id, identifier, value, expiresAt) VALUES ('v-old', 'auth-state:old', '{}', ?1), ('v-live', 'auth-state:live', '{}', ?2)",
    )
      .bind(Date.now() - 1000, Date.now() + 600_000)
      .run()
    await tokenFor('any@x.test')
    const { results } = await env.DB.prepare(
      "SELECT id FROM verification WHERE id LIKE 'v-%'",
    ).all()
    expect(results).toEqual([{ id: 'v-live' }])
  })

  it('purges expired handoff rows on the next put', async () => {
    await tokenFor('stale@x.test')
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3_600_000)
    await env.DB.prepare(
      "UPDATE verification SET expiresAt = 0 WHERE identifier LIKE 'handoff:%'",
    ).run()
    vi.restoreAllMocks()
    await tokenFor('fresh@x.test')
    const { results } = await env.DB.prepare(
      "SELECT count(*) AS n FROM verification WHERE identifier LIKE 'handoff:%'",
    ).all()
    expect(results).toEqual([{ n: 1 }])
  })

  it('is single use', async () => {
    const { token } = await tokenFor('once@x.test')
    const [a, b] = await Promise.all([
      post('/handoff/exchange', { token, origin: SITE, nonce: NONCE }),
      post('/handoff/exchange', { token, origin: SITE, nonce: NONCE }),
    ])
    expect([a.status, b.status].sort()).toEqual([200, 401])
    expect(
      (await post('/handoff/exchange', { token, origin: SITE, nonce: NONCE }))
        .status,
    ).toBe(401)
  })

  it('expires after 60 seconds', async () => {
    const { token } = await tokenFor('late@x.test')
    const now = Date.now()
    vi.spyOn(Date, 'now').mockReturnValue(now + HANDOFF_TTL_MS + 1)
    expect(
      (await post('/handoff/exchange', { token, origin: SITE, nonce: NONCE }))
        .status,
    ).toBe(401)
  })

  it('is bound to its origin, and a wrong origin spends it', async () => {
    const { token } = await tokenFor('bound@x.test')
    expect(
      (
        await post('/handoff/exchange', {
          token,
          origin: 'https://other.example',
          nonce: NONCE,
        })
      ).status,
    ).toBe(401)
    expect(
      (await post('/handoff/exchange', { token, origin: SITE, nonce: NONCE }))
        .status,
    ).toBe(401)
  })

  it('needs the exchange secret, not the upgrade one', async () => {
    const { token } = await tokenFor('secret@x.test')
    for (const secret of ['wrong', SECRET.upgrade]) {
      expect(
        (
          await post(
            '/handoff/exchange',
            { token, origin: SITE, nonce: NONCE },
            secret,
          )
        ).status,
      ).toBe(401)
    }
  })
})

describe('session upgrade', () => {
  it('matches on the provider account id', async () => {
    const u = await newUser('gh@x.test')
    await (
      await ctx()
    ).internalAdapter.createAccount({
      userId: u.id,
      providerId: 'github',
      accountId: '4242',
    })
    const res = await post('/handoff/upgrade', {
      origin: SITE,
      providerId: 'github',
      accountId: '4242',
    })
    expect(res.status).toBe(200)
    const { results } = await env.DB.prepare(
      "SELECT userId, origin, detail FROM audit_event WHERE action = 'session.upgrade' AND userId = ?",
    )
      .bind(u.id)
      .all()
    expect(results).toEqual([{ userId: u.id, origin: SITE, detail: 'account' }])
    expect(JSON.stringify(results)).not.toContain('@')
  })

  it.each([undefined, '', 'not-a-date', '2000-01-01'])(
    'is off when IDENTITY_UPGRADE_UNTIL is %j',
    async (until) => {
      const saved = env.IDENTITY_UPGRADE_UNTIL
      env.IDENTITY_UPGRADE_UNTIL = until
      expect(
        (await post('/handoff/upgrade', { origin: SITE, verifiedEmail: 'x' }))
          .status,
      ).toBe(410)
      env.IDENTITY_UPGRADE_UNTIL = saved
    },
  )

  it('matches a verified email only when our record is verified too (#807)', async () => {
    await newUser('verified@x.test', true)
    await newUser('unverified@x.test', false)
    expect(
      (
        await post('/handoff/upgrade', {
          origin: SITE,
          verifiedEmail: 'Verified@x.test',
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await post('/handoff/upgrade', {
          origin: SITE,
          verifiedEmail: 'unverified@x.test',
        })
      ).status,
    ).toBe(404)
  })

  it('refuses an unknown account, a foreign provider and an unverified origin', async () => {
    expect(
      (
        await post('/handoff/upgrade', {
          origin: SITE,
          providerId: 'github',
          accountId: 'nope',
        })
      ).status,
    ).toBe(404)
    expect(
      (
        await post('/handoff/upgrade', {
          origin: SITE,
          providerId: 'email-link',
          accountId: 'x',
        })
      ).status,
    ).toBe(404)
    expect(
      (
        await post('/handoff/upgrade', {
          origin: 'https://evil.example',
          verifiedEmail: 'verified@x.test',
        })
      ).status,
    ).toBe(400)
    expect(
      (await post('/handoff/upgrade', { origin: SITE }, 'wrong')).status,
    ).toBe(401)
    expect(
      (await post('/handoff/upgrade', { origin: SITE }, SECRET.exchange))
        .status,
    ).toBe(401)
  })
})

describe('operator origins (#1922)', () => {
  const OPS = 'https://my.konf.app'
  const withOps = async (
    value: string | undefined,
    fn: () => Promise<void>,
  ) => {
    const saved = env.OPERATOR_ORIGINS
    env.OPERATOR_ORIGINS = value
    try {
      await fn()
    } finally {
      env.OPERATOR_ORIGINS = saved
    }
  }
  /** `verified` is off by default, so each test states what lets a user in. */
  async function exchangeAt(
    origin: string,
    operator: boolean | 'member' | 'invited',
    { verified = false, seed = false } = {},
  ) {
    const email = `op${Math.random()}@x.test`
    const u = await newUser(email, verified)
    if (operator === true) {
      await env.DB.prepare('UPDATE user SET platformOperator = 1 WHERE id = ?')
        .bind(u.id)
        .run()
    } else if (operator) {
      const org = `org-${crypto.randomUUID()}`
      await env.DB.prepare(
        'INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, 0)',
      )
        .bind(org, org, org)
        .run()
      await env.DB.prepare(
        operator === 'member'
          ? "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', 0)"
          : "INSERT INTO invitation (id, organizationId, email, role, status, expiresAt, inviterId, createdAt) VALUES (?, ?, ?, 'member', 'pending', 9999999999999, ?, 0)",
      )
        .bind(
          ...[crypto.randomUUID(), org],
          ...(operator === 'member' ? [u.id] : [email, u.id]),
        )
        .run()
    }
    const res = await start(origin, await cookieFor(u.id))
    if (res.status !== 302) return { user: u, res }
    // Marked after sign-in: a seed user cannot hold a session at all (#2150).
    if (seed) {
      await env.DB.prepare('UPDATE user SET is_seed = 1 WHERE id = ?')
        .bind(u.id)
        .run()
    }
    const token = new URL(res.headers.get('location')!).searchParams.get(
      'token',
    )!
    return {
      user: u,
      res: await post('/handoff/exchange', { token, origin, nonce: NONCE }),
    }
  }

  it('gives an operator a token whose origin claim is the operator origin', async () => {
    await withOps(` https://other.example, ${OPS}`, async () => {
      const { user, res } = await exchangeAt(OPS, true)
      expect(res.status).toBe(200)
      const { session } = (await res.json()) as { session: string }
      const jwt = await createAuth(env.DB, env).handler(
        new Request(`${BASE}/api/auth/token`, {
          headers: { authorization: `Bearer ${session}` },
        }),
      )
      const { token: t } = (await jwt.json()) as { token: string }
      const claims = JSON.parse(atob(t.split('.')[1]))
      expect(claims).toMatchObject({ sub: user.id, origin: OPS })
    })
  })

  const exchanges = async (userId: string) =>
    (
      await env.DB.prepare(
        "SELECT 1 FROM audit_event WHERE action = 'handoff.exchange' AND userId = ?",
      )
        .bind(userId)
        .all()
    ).results.length
  const sessionsAt = async (userId: string, origin: string) =>
    (
      await env.DB.prepare(
        'SELECT 1 FROM session WHERE userId = ? AND origin = ?',
      )
        .bind(userId, origin)
        .all()
    ).results.length

  it('admits a user with a verified email and no organization, audited', async () => {
    await withOps(OPS, async () => {
      const { user, res } = await exchangeAt(OPS, false, { verified: true })
      expect(res.status).toBe(200)
      expect(await exchanges(user.id)).toBe(1)
      expect(await sessionsAt(user.id, OPS)).toBe(1)
    })
  })

  it('refuses an unverified user on an operator origin, without a session or an audit row', async () => {
    await withOps(OPS, async () => {
      const { user, res } = await exchangeAt(OPS, false)
      expect(res.status).toBe(403)
      expect(await exchanges(user.id)).toBe(0)
      expect(await sessionsAt(user.id, OPS)).toBe(0)
    })
  })

  it.each([false, true, 'member'] as const)(
    'refuses a demo seed user (operator or member: %s), verified or not',
    async (role) => {
      await withOps(OPS, async () => {
        const { user, res } = await exchangeAt(OPS, role, {
          verified: true,
          seed: true,
        })
        expect(res.status).toBe(403)
        expect(await exchanges(user.id)).toBe(0)
      })
    },
  )

  // What the provider says, through Better Auth's real callback.
  const githubEmails = (emails: unknown) => ({
    'https://github.com/login/oauth/access_token': {
      access_token: 't',
      token_type: 'bearer',
    },
    'https://api.github.com/user': { id: 0, login: 'x', email: null },
    'https://api.github.com/user/emails': emails,
  })
  async function signInAt(
    replies: Record<string, unknown>,
    provider = 'github',
  ) {
    const first = await start(OPS, '', STATE, provider)
    const state = new URL(first.headers.get('location')!).searchParams.get(
      'state',
    )
    const realFetch = globalThis.fetch
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input, init) => {
        const u = String(input instanceof Request ? input.url : input)
        if (!(u in replies)) return realFetch(input, init)
        const body = replies[u]
        return body === undefined
          ? new Response(null, { status: 500 })
          : Response.json(body)
      })
    const cb = await createAuth(env.DB, env).handler(
      new Request(
        `${BASE}/api/auth/callback/${provider}?state=${state}&code=c`,
        { headers: { cookie: sessionCookie(first) } },
      ),
    )
    spy.mockRestore()
    const back = await start(OPS, sessionCookie(cb), STATE, provider)
    const token = new URL(back.headers.get('location')!).searchParams.get(
      'token',
    )!
    return post('/handoff/exchange', { token, origin: OPS, nonce: NONCE })
  }
  const mail = () => `gh${Math.random()}@x.test`
  const asNewAccount = (emails: unknown) => {
    const r = githubEmails(emails)
    r['https://api.github.com/user'].id = Math.floor(Math.random() * 1e9)
    return r
  }

  it.each([
    [
      'the primary address is verified',
      200,
      () => [{ email: mail(), primary: true, verified: true }],
    ],
    [
      'the primary address is unverified and another is verified',
      403,
      () => [
        { email: mail(), primary: false, verified: true },
        { email: mail(), primary: true, verified: false },
      ],
    ],
    [
      'the verified field is missing',
      403,
      () => [{ email: mail(), primary: true }],
    ],
  ])('GitHub sign-in where %s gets %i', async (_, status, emails) => {
    await withOps(OPS, async () => {
      expect((await signInAt(asNewAccount(emails()))).status).toBe(status)
    })
  })

  it.each([
    [true, 200, ['github', 'linkedin']],
    ['true', 200, ['github', 'linkedin']],
    [false, 403, ['github']],
    ['false', 403, ['github']],
    [undefined, 403, ['github']],
  ])(
    'LinkedIn sign-in with email_verified %j gets %i and links to %j',
    async (email_verified, status, linked) => {
      const linkedin = (email: string) => ({
        'https://www.linkedin.com/oauth/v2/accessToken': {
          access_token: 't',
          token_type: 'bearer',
        },
        'https://api.linkedin.com/v2/userinfo': {
          sub: crypto.randomUUID(),
          name: 'L',
          email,
          email_verified,
        },
      })
      await withOps(OPS, async () => {
        const res = await signInAt(linkedin(mail()), 'linkedin')
        expect.soft(res.status).toBe(status)

        // An existing verified user with the same address.
        const u = await newUser(mail(), true, 'github')
        await signInAt(linkedin(u.email), 'linkedin').catch(() => {})
        const { internalAdapter } = await createAuth(env.DB, env).$context
        const accounts = await internalAdapter.findAccounts(u.id)
        expect(accounts.map((a) => a.providerId).sort()).toEqual(linked)
      })
    },
  )

  it('reads the verified flag when the token is exchanged, not when it was issued', async () => {
    await withOps(OPS, async () => {
      const u = await newUser(mail(), true)
      const res = await start(OPS, await cookieFor(u.id))
      const token = new URL(res.headers.get('location')!).searchParams.get(
        'token',
      )
      await env.DB.prepare('UPDATE user SET emailVerified = 0 WHERE id = ?')
        .bind(u.id)
        .run()
      expect(
        (
          await post('/handoff/exchange', {
            token: token!,
            origin: OPS,
            nonce: NONCE,
          })
        ).status,
      ).toBe(403)
    })
  })

  it('limits operator-origin sign-in: refused, store down, or no client address', async () => {
    await withOps(OPS, async () => {
      const u = await newUser(mail(), true)
      const cookie = await cookieFor(u.id)
      const handoffs = async () =>
        (await env.DB.prepare(
          'SELECT COUNT(*) AS n FROM verification WHERE value LIKE ?',
        )
          .bind(`%${u.id}%`)
          .first<{ n: number }>())!.n
      try {
        env.HANDOFF_IP_LIMIT.limit = vi.fn(async () => ({ success: false }))
        expect((await start(OPS, cookie)).status).toBe(429)
        // No address: one shared bucket, never an unlimited caller.
        expect(env.HANDOFF_IP_LIMIT.limit).toHaveBeenCalledWith({
          key: 'unknown',
        })
        env.HANDOFF_IP_LIMIT.limit = vi.fn(async () => {
          throw new Error('limiter down')
        })
        await expect(start(OPS, cookie)).rejects.toThrow('limiter down')
        expect(await handoffs()).toBe(0)

        env.HANDOFF_IP_LIMIT = allow()
        const res = await start(OPS, cookie)
        const token = new URL(res.headers.get('location')!).searchParams.get(
          'token',
        )!
        const body = { token, origin: OPS, nonce: NONCE }
        env.HANDOFF_SITE_LIMIT.limit = vi.fn(async () => ({ success: false }))
        expect((await post('/handoff/exchange', body)).status).toBe(429)
        env.HANDOFF_SITE_LIMIT.limit = vi.fn(async () => {
          throw new Error('limiter down')
        })
        await expect(post('/handoff/exchange', body)).rejects.toThrow(
          'limiter down',
        )
        expect(await sessionsAt(u.id, OPS)).toBe(0)
      } finally {
        env.HANDOFF_IP_LIMIT = allow()
        env.HANDOFF_SITE_LIMIT = allow()
      }
    })
  })

  it('gives an organization member an operator-origin token (#1956)', async () => {
    await withOps(OPS, async () => {
      expect((await exchangeAt(OPS, 'member')).res.status).toBe(200)
    })
  })

  it('refuses an unverified user with only a pending invitation (#1956)', async () => {
    await withOps(OPS, async () => {
      expect((await exchangeAt(OPS, 'invited')).res.status).toBe(403)
    })
  })

  it('refuses an unverified upgrade on an operator origin that is also a tenant', async () => {
    const u = await newUser('opup@x.test', false)
    const [account] = await (await ctx()).internalAdapter.findAccounts(u.id)
    await withOps(SITE, async () => {
      const res = await post('/handoff/upgrade', {
        origin: SITE,
        providerId: 'github',
        accountId: account.accountId,
      })
      expect(res.status).toBe(403)
    })
  })

  it.each([undefined, '', ' , '])(
    'refuses the operator origin as unknown when OPERATOR_ORIGINS is %j',
    async (value) => {
      await withOps(value, async () => {
        expect((await exchangeAt(OPS, true)).res.status).toBe(400)
      })
    },
  )

  it.each([
    'https://my.konf.app.evil.example',
    'https://MY.konf.app',
    'https://my.konf.app/',
    'https://my.konf.app:443',
    'http://my.konf.app',
    'https://my.konf.app.',
  ])('refuses the near-miss origin %s (#1948)', async (origin) => {
    await withOps(OPS, async () => {
      expect((await exchangeAt(origin, true)).res.status).toBe(400)
    })
  })

  it('still refuses an unknown origin', async () => {
    await withOps(OPS, async () => {
      const { res } = await exchangeAt('https://evil.example', true)
      expect(res.status).toBe(400)
    })
  })

  it.each([false, true])(
    'leaves a tenant origin as before, for a non-operator (verified: %s)',
    async (verified) => {
      await withOps(OPS, async () => {
        const { res } = await exchangeAt(SITE, false, { verified })
        expect(res.status).toBe(200)
      })
    },
  )
})
