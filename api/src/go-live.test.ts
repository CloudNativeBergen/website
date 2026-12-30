/**
 * Taking a draft edition live (#2308), end to end: the real gateway over the
 * real tenant-directory, conference and identity Workers on local D1
 * (Miniflare), with a real identity JWT. Only the website's provisioning
 * routes and Sanity are stand-ins, over one shared set of documents.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { makeSignature } from 'better-auth/crypto'
import { evaluate, parse } from 'groq-js'
import { Miniflare, convertV4MiniflareOptions } from 'miniflare'
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import { generateEnvelopeKeyPair } from '@runkonf/tenancy'
import {
  BINDINGS,
  OPERATOR_CONFERENCE_HEADER,
  OPERATOR_TENANT_HEADER,
  createGateway,
  type Env,
} from './gateway'
import { SUBGRAPHS, compose } from './supergraph'

// vitest.config.ts aliases `jose` to a key-ignoring stub; load the real one.
vi.mock('jose', async () => {
  const { createRequire } = await import('node:module')
  const { pathToFileURL } = await import('node:url')
  const require = createRequire(import.meta.url)
  return import(pathToFileURL(require.resolve('jose')).href)
})
vi.mock('cloudflare:workers', () => ({
  WorkerEntrypoint: class {
    constructor(
      _ctx: unknown,
      public env: unknown,
    ) {}
  },
}))
type Doc = Record<string, unknown> & { _id: string; domains: string[] }
/** Sanity's conference documents; the website writes them too. */
let docs: Doc[] = []
const groq = async (query: string, params: Record<string, unknown>) =>
  (await evaluate(parse(query, { params }), { dataset: docs, params })).get()
vi.mock('@sanity/client', () => ({
  createClient: () => ({
    fetch: (query: string, params: Record<string, unknown>) =>
      groq(query, params),
  }),
}))

const ORG = 'org-a'
const [LIVE, DRAFT, FOREIGN] = ['conf-2026', 'conf-2027', 'conf-other']
const SHORT = 'a.konf.run'
const [H26, H27] = ['a-2026.konf.run', 'a-2027.konf.run']
const USER = 'user-a'
const SITE = 'https://auth.konf.app'
const OPS = 'https://my.konf.app'
const IDENTITY_ENV = {
  BETTER_AUTH_URL: 'http://identity.test',
  IDENTITY_ISSUER: 'https://id.test',
  BETTER_AUTH_SECRET: 'test-secret-that-is-at-least-32-characters',
  GITHUB_CLIENT_ID: 'gh',
  GITHUB_CLIENT_SECRET: 'gh',
  LINKEDIN_CLIENT_ID: 'li',
  LINKEDIN_CLIENT_SECRET: 'li',
}

const gateway = createGateway(compose())
const names = Object.keys(SUBGRAPHS)
let mf: Miniflare
let env: Env
let dbs: { identity: D1Database; directory: D1Database; conference: D1Database }
let editions: Record<
  'prepareEdition' | 'setPublished' | 'unpublish',
  (...args: string[]) => Promise<unknown>
>
/** The website: each call's body, and one failure to inject. */
const site = {
  calls: [] as Record<string, unknown>[],
  fail: undefined as 'move' | 'refresh' | undefined,
}
let jwt: Record<'member' | 'operator', string>

async function migrate(db: D1Database, dir: URL) {
  for (const file of readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort())
    for (const stmt of readFileSync(new URL(file, dir), 'utf8')
      .split(/;\s*\n/)
      .map((s) => s.replace(/^--.*$/gm, '').trim()))
      if (stmt) await db.prepare(stmt).run()
}

/** The website's provisioning routes, and Sanity's query API. */
type SiteBody = Record<string, string> & {
  query: string
  params: Record<string, unknown>
  input: Record<string, string>
}
async function outside(input: RequestInfo | URL, init?: RequestInit) {
  const req = new Request(input, init)
  const url = new URL(req.url)
  const body = (await req.json()) as SiteBody
  if (url.hostname.endsWith('.api.sanity.io'))
    return Response.json({ result: await groq(body.query, body.params) })
  if (url.origin !== SITE) throw new Error(`unexpected fetch ${url}`)
  site.calls.push(body)
  if (url.pathname.endsWith('/conferences')) {
    docs.push({
      _id: DRAFT,
      _type: 'conference',
      organization: { _type: 'reference', _ref: body.orgId },
      title: body.input.title,
      startDate: body.input.startDate,
      endDate: body.input.endDate,
      domains: [body.host],
    })
    return Response.json({ conferenceId: DRAFT, domains: [body.host] })
  }
  const kind = body.host ? 'move' : 'refresh'
  if (kind === 'move')
    for (const d of docs)
      d.domains = [
        ...d.domains.filter((h) => h !== body.host),
        ...(d._id === body.conferenceId ? [body.host] : []),
      ]
  // The answer is lost: the website did its part, the directory cannot know.
  if (site.fail === kind) return new Response('timeout', { status: 504 })
  return Response.json({ moved: kind === 'move' })
}

async function sessionJwt(origin: string) {
  const { createAuth } = await import('../../services/identity/src/data')
  const auth = createAuth(dbs.identity, IDENTITY_ENV)
  const ctx = await auth.$context
  const { token } = await ctx.internalAdapter.createSession(USER, false, {
    origin,
  })
  const cookie = `${ctx.authCookies.sessionToken.name}=${token}.${await makeSignature(token, ctx.secret)}`
  const res = await auth.handler(
    new Request(`${IDENTITY_ENV.BETTER_AUTH_URL}/api/auth/token`, {
      headers: { cookie },
    }),
  )
  return ((await res.json()) as { token: string }).token
}

beforeAll(async () => {
  mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: 'export default {}',
      compatibilityDate: '2026-08-01',
      d1Databases: names,
    }),
  )
  const db = async (name: string) =>
    (await mf.getD1Database(name)) as unknown as D1Database
  dbs = {
    identity: await db('identity'),
    directory: await db('tenant-directory'),
    conference: await db('conference'),
  }
  const services = new URL('../../services/', import.meta.url)
  for (const name of names) {
    const dir = new URL(`${name}/migrations/`, services)
    if (existsSync(dir)) await migrate(await db(name), dir)
  }
  const keys = await generateEnvelopeKeyPair()
  const siteKey = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair
  const sanityEnv = {
    SANITY_PROJECT_ID: 'p',
    SANITY_DATASET: 'd',
    SANITY_API_TOKEN_READ: 't',
  }
  const identity = await import('../../services/identity/src/index')
  const identityEnv = {
    ...IDENTITY_ENV,
    DB: dbs.identity,
    GATEWAY_PUBLIC_KEY: keys.publicPem,
  }
  const conference = await import('../../services/conference/src/index')
  const conferenceEnv = { DB: dbs.conference, ...sanityEnv } as never
  const entry = new conference.Editions({} as never, conferenceEnv)
  editions = entry as never
  const bindings: Record<string, unknown> = {}
  for (const name of names) {
    const worker = (await import(
      /* @vite-ignore */ new URL(`${name}/src/worker.ts`, services).pathname
    )) as { default: { fetch(r: Request, e: unknown): Promise<Response> } }
    const workerEnv = {
      ...IDENTITY_ENV,
      ...sanityEnv,
      DB: await db(name),
      GATEWAY_PUBLIC_KEY: keys.publicPem,
      CF_API_TOKEN: 'unused',
      CF_ZONE_ID: 'unused',
      CONFERENCE: new conference.ProgramDate({} as never, conferenceEnv),
      EDITIONS: entry,
      SITE_URL: SITE,
      PROVISIONING_SIGNING_KEY: JSON.stringify({
        ...(await crypto.subtle.exportKey('jwk', siteKey.privateKey)),
        kid: 'k',
      }),
    }
    bindings[BINDINGS[name as keyof typeof BINDINGS]] = {
      fetch: (url: string, init?: RequestInit) =>
        worker.default.fetch(new Request(url, init), workerEnv),
    }
  }
  const limiter = { limit: async () => ({ success: true }) }
  // No response cache is bound, so every answer below is uncached.
  env = {
    ENVELOPE_PRIVATE_KEY: keys.privatePem,
    IDENTITY_ISSUER: IDENTITY_ENV.IDENTITY_ISSUER,
    OPERATOR_ORIGIN: OPS,
    ...bindings,
    API_LIMITER: limiter,
    API_IP_LIMITER: limiter,
    API_SITE_LIMITER: limiter,
    API_MUTATION_LIMITER: limiter,
    CLIENT_IP_SECRET: 'ip-secret',
    IDENTITY: {
      fetch: (url: string, init?: RequestInit) =>
        identity.default.fetch(new Request(url, init), identityEnv as never),
    },
    MEMBERSHIP: new identity.Membership({} as never, identityEnv as never),
  } as unknown as Env

  await dbs.identity.batch(
    [
      `INSERT INTO user (id, name, email) VALUES ('${USER}', 'A', 'a@a.example')`,
      `INSERT INTO organization (id, name, slug) VALUES ('${ORG}', 'A', 'a')`,
      `INSERT INTO member (id, organizationId, userId, role) VALUES ('m', '${ORG}', '${USER}', 'admin')`,
    ].map((q) => dbs.identity.prepare(q)),
  )
  jwt = {
    member: await sessionJwt(`https://${H26}`),
    operator: await sessionJwt(OPS),
  }
  vi.stubGlobal('fetch', outside)
})
afterAll(async () => {
  vi.unstubAllGlobals()
  await mf?.dispose()
})

const as = {
  anonymous: (host = H26) => ({ origin: `https://${host}` }),
  member: () => ({
    origin: `https://${H26}`,
    authorization: `Bearer ${jwt.member}`,
  }),
  operator: (conferenceId?: string) => ({
    origin: OPS,
    authorization: `Bearer ${jwt.operator}`,
    [OPERATOR_TENANT_HEADER]: H26,
    ...(conferenceId ? { [OPERATOR_CONFERENCE_HEADER]: conferenceId } : {}),
  }),
}
type Answer = {
  data?: Record<string, unknown> | null
  errors?: { message: string; extensions: Record<string, unknown> }[]
}
async function run(query: string, headers: Record<string, string>) {
  const res = await gateway.fetch(
    new Request('http://api.test/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ query }),
    }),
    env,
  )
  return (await res.json()) as Answer
}
const goLive = (headers: Record<string, string>, id = DRAFT) =>
  run(
    `mutation { setConferenceLifecycle(status: live, conferenceId: "${id}") { id lifecycleStatus bindingMismatch } }`,
    headers,
  )
const live = { id: DRAFT, lifecycleStatus: 'live', bindingMismatch: [] }
const updateTitle = (title: string, headers: Record<string, string>) =>
  run(
    `mutation { updateConference(input: {title: "${title}"}) { id } }`,
    headers,
  )
/** What anyone reads on a host. */
const shown = async (host: string) => {
  const out = await run(
    '{ conference { id title cfpStartDate cfpEndDate } }',
    as.anonymous(host),
  )
  return out.data?.conference ?? null
}
const edited = {
  id: DRAFT,
  title: 'A 2027, edited',
  cfpStartDate: '2027-01-25',
  cfpEndDate: '2027-04-01',
}
const doc = () => docs.find((d) => d._id === DRAFT)!
const state = async () => ({
  lifecycle: await dbs.directory
    .prepare('SELECT lifecycle FROM conferences WHERE id = ?')
    .bind(DRAFT)
    .first('lifecycle'),
  published: await dbs.conference
    .prepare('SELECT published FROM conferences WHERE conference_id = ?')
    .bind(DRAFT)
    .first('published'),
  short: await dbs.directory
    .prepare('SELECT conference_id AS id FROM domains WHERE hostname = ?')
    .bind(SHORT)
    .first('id'),
})
const role = (value: string, platformOperator = 0) =>
  dbs.identity.batch([
    dbs.identity.prepare('UPDATE member SET role = ?').bind(value),
    dbs.identity
      .prepare('UPDATE user SET platformOperator = ?')
      .bind(platformOperator),
  ])

/** The organization has 2026 live; its owner creates 2027 and edits it. */
beforeEach(async () => {
  vi.restoreAllMocks()
  site.calls = []
  site.fail = undefined
  await role('admin')
  const all = (db: D1Database, ...sql: string[]) =>
    db.batch(sql.map((q) => db.prepare(q)))
  const flags = 'lifecycle, api_read, identity_login, d1_write, d1_override'
  await all(
    dbs.directory,
    'DELETE FROM provisioning_requests',
    'DELETE FROM domains',
    'DELETE FROM conferences',
    'DELETE FROM organizations',
    `INSERT INTO organizations (id, slug, name) VALUES ('${ORG}', 'a', 'A'), ('org-b', 'b', 'B')`,
    `INSERT INTO conferences (id, org_id, slug, name, ${flags}) VALUES
      ('${LIVE}', '${ORG}', '2026', 'A 2026', 'live', 1, 1, 1, 1),
      ('${FOREIGN}', 'org-b', '2027', 'B 2027', 'draft', 1, 1, 1, 1)`,
    `INSERT INTO domains (hostname, org_id, conference_id, kind, verification) VALUES
      ('${H26}', '${ORG}', '${LIVE}', 'platform-edition', 'verified'),
      ('${SHORT}', '${ORG}', '${LIVE}', 'platform-alias', 'verified')`,
  )
  await all(
    dbs.conference,
    'DELETE FROM conferences',
    `INSERT INTO conferences (conference_id, org_id, title, published) VALUES
      ('${LIVE}', '${ORG}', 'A 2026', 1), ('${FOREIGN}', 'org-b', 'B 2027', 0)`,
  )
  docs = [
    [LIVE, ORG, 'A 2026', [H26, SHORT]],
    [FOREIGN, 'org-b', 'B 2027', ['b-2027.konf.run']],
  ].map(([_id, _ref, title, domains]) => ({
    _id: _id as string,
    _type: 'conference',
    organization: { _type: 'reference', _ref },
    title,
    startDate: '2026-10-01',
    endDate: '2026-10-02',
    domains: domains as string[],
  }))

  const created = await run(
    `mutation { provisionConference(idempotencyKey: "create-the-2027-edition", input: {title: "A 2027", startDate: "2027-10-01", endDate: "2027-10-02"}) { conferenceId } }`,
    as.member(),
  )
  expect(created).toEqual({
    data: { provisionConference: { conferenceId: DRAFT } },
  })
  // The website saves a draft's settings in Sanity.
  Object.assign(doc(), edited)
  site.calls = []
})

describe('taking a draft edition live (#2308)', () => {
  it('an admin creates, edits and publishes it; both hosts then show it', async () => {
    expect(await state()).toEqual({
      lifecycle: 'draft',
      published: 0,
      short: LIVE,
    })
    expect(await shown(H27)).toBeNull()
    expect(await shown(SHORT)).toMatchObject({ id: LIVE })

    expect(await goLive(as.member())).toEqual({
      data: { setConferenceLifecycle: live },
    })
    expect(await state()).toEqual({
      lifecycle: 'live',
      published: 1,
      short: DRAFT,
    })
    expect(await shown(SHORT)).toEqual(edited)
    expect(await shown(H27)).toEqual(edited)
    expect(await shown(H26)).toMatchObject({ id: LIVE, title: 'A 2026' })
    // The last call only drops the website's caches.
    expect(site.calls).toEqual([
      { orgId: ORG, conferenceId: DRAFT, host: SHORT, incumbentId: LIVE },
      { orgId: ORG, conferenceId: DRAFT },
    ])
  })

  it('an operator who is no member can too', async () => {
    await role('member', 1)
    await dbs.identity.prepare("UPDATE member SET role = 'none'").run()
    expect(await goLive(as.operator())).toEqual({
      data: { setConferenceLifecycle: live },
    })
    expect(await shown(H27)).toEqual(edited)
  })

  it('a repeat keeps what was edited after going live', async () => {
    await goLive(as.member())
    await role('admin', 1)
    const saved = await updateTitle('edited while live', as.operator(DRAFT))
    expect(saved.errors).toBeUndefined()
    expect((await goLive(as.member())).data).toEqual({
      setConferenceLifecycle: live,
    })
    for (const host of [SHORT, H27])
      expect(await shown(host)).toEqual({
        ...edited,
        title: 'edited while live',
      })
  })

  it('names ticketing settings that differ, and goes live anyway', async () => {
    await dbs.directory.prepare("UPDATE organizations SET plan = 'pro'").run()
    doc().titoEventSlug = 'a-2027'
    const want = { ...live, bindingMismatch: ['titoEventSlug'] }
    for (let i = 0; i < 2; i++)
      expect(await goLive(as.member())).toEqual({
        data: { setConferenceLifecycle: want },
      })
    expect(await shown(H27)).toEqual(edited)
  })

  describe('stopped between two steps, then repeated', () => {
    const stops: [string, () => void, object, string][] = [
      [
        'before the copy',
        () =>
          void vi
            .spyOn(editions, 'prepareEdition')
            .mockRejectedValueOnce(new Error('stopped')),
        { lifecycle: 'draft', published: 0, short: LIVE },
        'INTERNAL_SERVER_ERROR',
      ],
      [
        'after the copy, before the directory',
        () => void (site.fail = 'move'),
        { lifecycle: 'draft', published: 0, short: LIVE },
        'INTERNAL_SERVER_ERROR',
      ],
      [
        'after the directory, before the row is published',
        () =>
          void vi
            .spyOn(editions, 'setPublished')
            .mockRejectedValueOnce(new Error('stopped')),
        { lifecycle: 'live', published: 0, short: DRAFT },
        'GO_LIVE_INCOMPLETE',
      ],
      [
        'after the row is published, before the website refresh',
        () => void (site.fail = 'refresh'),
        { lifecycle: 'live', published: 1, short: DRAFT },
        'GO_LIVE_INCOMPLETE',
      ],
    ]
    it.each(stops)('%s', async (_, stop, at, code) => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      stop()
      const stopped = await goLive(as.member())
      const { extensions } = stopped.errors![0]
      expect(extensions.reason ?? extensions.code).toBe(code)
      expect(await state()).toEqual(at)
      // A stopped go-live never shows the edition half copied.
      expect([null, edited]).toContainEqual(await shown(H27))

      site.fail = undefined
      expect(await goLive(as.member())).toEqual({
        data: { setConferenceLifecycle: live },
      })
      expect(await state()).toEqual({
        lifecycle: 'live',
        published: 1,
        short: DRAFT,
      })
      expect(await shown(SHORT)).toEqual(edited)
      expect(await shown(H27)).toEqual(edited)
    })
  })

  it('live, edited, then back to draft is refused; the edit stays public', async () => {
    await goLive(as.member())
    await role('admin', 1)
    await updateTitle('edited while live', as.operator(DRAFT))
    const back = () =>
      run(
        'mutation { setConferenceLifecycle(status: draft) { id } }',
        as.operator(DRAFT),
      )
    expect((await back()).errors![0].extensions.reason).toBe('D1_WRITE_ON')
    await dbs.directory.prepare('UPDATE conferences SET d1_write = 0').run()
    expect((await back()).errors![0]).toMatchObject({
      message: expect.stringContaining(`short address ${SHORT}`),
      extensions: { reason: 'HOLDS_SHORT_ADDRESS' },
    })
    expect(await state()).toMatchObject({ lifecycle: 'live', short: DRAFT })
    expect(await shown(H27)).toMatchObject({ title: 'edited while live' })
  })

  it.each(['before the row is taken down', 'after it'])(
    'back to draft, stopped %s: never listed as a draft, and going live publishes it again',
    async (when) => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      await role('admin', 1)
      await goLive(as.member())
      const d1Write = (on: number) =>
        dbs.directory
          .prepare('UPDATE conferences SET d1_write = ? WHERE id = ?')
          .bind(on, LIVE)
          .run()
      await d1Write(0)
      const listed = async () => {
        const out = await run(
          '{ conferenceEditions { id } }',
          as.anonymous(SHORT),
        )
        return (out.data!.conferenceEditions as { id: string }[]).map(
          (e) => e.id,
        )
      }
      const lifecycle = () =>
        dbs.directory
          .prepare('SELECT lifecycle FROM conferences WHERE id = ?')
          .bind(LIVE)
          .first('lifecycle')
      const back = () =>
        run(
          'mutation { setConferenceLifecycle(status: draft) { lifecycleStatus } }',
          { ...as.operator(LIVE), [OPERATOR_TENANT_HEADER]: SHORT },
        )
      expect(await listed()).toEqual([DRAFT, LIVE])

      const real = editions.unpublish.bind(editions)
      vi.spyOn(editions, 'unpublish').mockImplementationOnce(
        async (...args) => {
          if (when === 'after it') await real(...args)
          throw new Error('stopped')
        },
      )
      expect((await back()).errors![0].extensions.reason).toBe(
        'DRAFT_INCOMPLETE',
      )
      expect(await lifecycle()).toBe('live')
      expect(await listed()).toEqual(
        when === 'after it' ? [DRAFT] : [DRAFT, LIVE],
      )

      expect(await back()).toEqual({
        data: { setConferenceLifecycle: { lifecycleStatus: 'draft' } },
      })
      expect(await lifecycle()).toBe('draft')
      expect(await listed()).toEqual([DRAFT])

      await d1Write(1)
      const again = await goLive(
        { ...as.operator(), [OPERATOR_TENANT_HEADER]: SHORT },
        LIVE,
      )
      expect(again.errors).toBeUndefined()
      expect(await listed()).toEqual([DRAFT, LIVE])
      expect(await shown(H26)).toMatchObject({ id: LIVE })
    },
  )

  it('after a stopped go-live, clearing the override is refused, and going live finishes it (#2325)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await role('admin', 1)
    vi.spyOn(editions, 'setPublished').mockRejectedValueOnce(
      new Error('stopped'),
    )
    await goLive(as.member())
    const clear = () =>
      run(
        'mutation { setConferenceLifecycle(status: null) { id lifecycleStatus } }',
        as.operator(DRAFT),
      )
    expect((await clear()).errors![0]).toMatchObject({
      message: expect.stringContaining('set it to live'),
      extensions: { reason: 'EDITION_NOT_PUBLISHED' },
    })
    expect(await state()).toMatchObject({ lifecycle: 'live', published: 0 })
    expect((await goLive(as.member())).errors).toBeUndefined()
    expect(await clear()).toEqual({
      data: { setConferenceLifecycle: { id: DRAFT, lifecycleStatus: 'live' } },
    })
  })

  it.each(['draft', 'cancelled', 'live'])(
    'a %s edition without a row is refused before any write, and says what to do (#2325)',
    async (from) => {
      await role('admin', 1)
      await dbs.directory
        .prepare('UPDATE conferences SET lifecycle = ? WHERE id = ?')
        .bind(from, DRAFT)
        .run()
      await dbs.conference
        .prepare('DELETE FROM conferences WHERE conference_id = ?')
        .bind(DRAFT)
        .run()
      const out = await run(
        'mutation { setConferenceLifecycle(status: live) { id } }',
        as.operator(DRAFT),
      )
      expect(out.errors![0]).toMatchObject({
        message: expect.stringContaining('ask a platform operator to add them'),
        extensions: { reason: 'EDITION_NOT_REGISTERED' },
      })
      expect(await state()).toMatchObject({ lifecycle: from, short: LIVE })
      expect(site.calls).toEqual([])
    },
  )

  it('an operator cannot take the reminder hour on a draft, only once it is live (#2325)', async () => {
    await role('admin', 1)
    const reserve = () =>
      run('mutation { reserveWorkshopReminder { token } }', as.operator(DRAFT))
    expect((await reserve()).errors![0].extensions.reason).toBe(
      'EDITION_IS_DRAFT',
    )
    await goLive(as.member())
    expect((await reserve()).data?.reserveWorkshopReminder).toMatchObject({
      token: expect.any(String),
    })
  })

  it('an operator cannot save settings on a draft, only once it is live', async () => {
    await role('admin', 1)
    const refused = await updateTitle('lost', as.operator(DRAFT))
    expect(refused.errors![0]).toMatchObject({
      message: expect.stringContaining('take it live'),
      extensions: { reason: 'EDITION_IS_DRAFT' },
    })
    await goLive(as.operator())
    expect(await shown(H27)).toEqual(edited)
    expect(
      (await updateTitle('kept', as.operator(DRAFT))).errors,
    ).toBeUndefined()
  })

  it("another organization's id answers exactly like an unknown one", async () => {
    await role('admin', 1)
    for (const headers of [as.member(), as.operator()]) {
      const foreign = await goLive(headers, FOREIGN)
      expect(foreign.errors![0].extensions.code).toBe('NOT_FOUND')
      expect(foreign).toEqual(await goLive(headers, 'conf-nope'))
    }
    expect(site.calls).toEqual([])
    expect(
      await dbs.directory
        .prepare('SELECT lifecycle FROM conferences WHERE id = ?')
        .bind(FOREIGN)
        .first('lifecycle'),
    ).toBe('draft')
  })

  it('a member without a writer role and an anonymous caller are refused', async () => {
    await role('member')
    for (const headers of [as.member(), as.anonymous()])
      for (const id of [DRAFT, FOREIGN, 'conf-nope'])
        expect((await goLive(headers, id)).errors![0].extensions.code).toBe(
          'FORBIDDEN',
        )
    expect(site.calls).toEqual([])
    expect(await state()).toMatchObject({ lifecycle: 'draft', published: 0 })
  })

  it("a draft's own host still resolves for nobody", async () => {
    // A token for this very host, so only the host can be what refuses.
    const origin = `https://${H27}`
    const authorization = `Bearer ${await sessionJwt(origin)}`
    const out = await goLive({ origin, authorization })
    expect(out.errors?.[0].extensions.code).toBe('FORBIDDEN')
    expect(site.calls).toEqual([])
    expect(await state()).toMatchObject({ lifecycle: 'draft' })
  })
})

// The Editions entrypoint above is called in this process. Between deployed
// Workers a refusal keeps its `extensions` only from the compatibility date
// that turned on enhanced error serialization, so use the deployed dates.
it("a refusal keeps its reason over the Workers' own RPC", async () => {
  const dateOf = (service: string) =>
    /"compatibility_date": "([^"]+)"/.exec(
      readFileSync(
        new URL(`../../services/${service}/wrangler.jsonc`, import.meta.url),
        'utf8',
      ),
    )![1]
  const rpc = new Miniflare(
    convertV4MiniflareOptions({
      workers: [
        {
          name: 'tenant-directory',
          modules: true,
          compatibilityDate: dateOf('tenant-directory'),
          serviceBindings: {
            EDITIONS: { name: 'conference', entrypoint: 'Editions' },
          },
          script: `export default { async fetch(_, env) {
            try { await env.EDITIONS.setPublished() }
            catch ({ message, extensions }) { return Response.json({ message, extensions }) }
          } }`,
        },
        {
          name: 'conference',
          modules: true,
          compatibilityDate: dateOf('conference'),
          script: `import { WorkerEntrypoint } from 'cloudflare:workers'
          class GraphQLError extends Error {
            name = 'GraphQLError'
            extensions = { code: 'BAD_USER_INPUT', reason: 'PLAN_REQUIRED' }
          }
          export class Editions extends WorkerEntrypoint {
            setPublished() { throw new GraphQLError('needs a plan') }
          }
          export default {}`,
        },
      ],
    }),
  )
  try {
    const res = await rpc.dispatchFetch('http://x/')
    expect(await res.json()).toEqual({
      message: 'needs a plan',
      extensions: { code: 'BAD_USER_INPUT', reason: 'PLAN_REQUIRED' },
    })
  } finally {
    await rpc.dispose()
  }
})
