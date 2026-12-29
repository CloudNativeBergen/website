import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { Miniflare, convertV4MiniflareOptions } from 'miniflare'
import {
  ENVELOPE_HEADER,
  createSigner,
  generateEnvelopeKeyPair,
  type Envelope,
} from '@runkonf/tenancy'
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import type { DataEnv } from './data'
import {
  identityRoleSource,
  isIdentitySource,
  PREFLIGHT_JOB,
  recordJobStatus,
} from './data/job-status'
import graph from './worker'

// Exercise signed envelopes with the real verifier rather than the suite stub.
vi.mock('jose', async () => {
  const { createRequire } = await import('node:module')
  const { pathToFileURL } = await import('node:url')
  const require = createRequire(import.meta.url)
  return import(pathToFileURL(require.resolve('jose')).href)
})
const keys = await generateEnvelopeKeyPair()
const signer = await createSigner(keys.privatePem)
let mf: Miniflare
let d1: D1Database
let reads = 0
beforeAll(async () => {
  mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: 'export default {}',
      compatibilityDate: '2026-08-01',
      d1Databases: ['DB'],
    }),
  )
  d1 = (await mf.getD1Database('DB')) as unknown as D1Database
  const dir = join(import.meta.dirname, '../migrations')
  const sql = readdirSync(dir)
    .sort()
    .map((f) => readFileSync(join(dir, f), 'utf8'))
    .join(';\n')
  for (const s of sql
    .split(/;\s*\n/)
    .map((s) => s.replace(/^--.*$/gm, '').trim()))
    if (s) await d1.prepare(s).run()
})
afterAll(() => mf?.dispose())
beforeEach(async () => {
  await d1.prepare('DELETE FROM job_status').run()
  reads = 0
})
const QUERY =
  '{ memberSyncStatus { ranAt status checked affected granted drifted { orgId missingInIdentity missingInSanity roleMismatch ownersBelowTwo invitePending } } }'
async function query(envelope: Envelope | null) {
  const db = new Proxy(d1, {
    get(target, property) {
      if (property === 'prepare')
        return (sql: string) => {
          if (/SELECT.*job_status/.test(sql)) reads++
          return target.prepare(sql)
        }
      return Reflect.get(target, property)
    },
  })
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (envelope) headers[ENVELOPE_HEADER] = await signer.sign(envelope)
  const result = await graph.fetch(
    new Request('http://identity/graphql', {
      method: 'POST',
      headers,
      body: JSON.stringify({ query: QUERY }),
    }),
    { DB: db, GATEWAY_PUBLIC_KEY: keys.publicPem } as DataEnv & {
      GATEWAY_PUBLIC_KEY: string
    },
  )
  return result.json() as Promise<{
    data: { memberSyncStatus: unknown } | null
    errors?: { extensions: { code: string } }[]
  }>
}
const tenant = {
  typ: 'tenant',
  orgId: 'org-a',
  conferenceId: null,
  userId: 'op',
  orgRole: 'owner',
  scopes: [],
} satisfies Envelope
const platform = {
  typ: 'platform',
  userId: 'op',
  platformRole: 'operator',
} satisfies Envelope
const seed = () =>
  recordJobStatus(d1, {
    job: 'identity.member_sync',
    ran_at: 1794000000000,
    status: 'drift',
    checked: 2,
    affected: 1,
    granted: 1,
    detail: JSON.stringify([
      {
        orgId: 'org-a',
        counts: {
          missingInIdentity: 2,
          missingInSanity: 0,
          roleMismatch: 1,
          ownersBelowTwo: 1,
        },
      },
    ]),
  })
describe('memberSyncStatus', () => {
  it('returns null before the first run to a platform envelope', async () => {
    expect(await query(platform)).toEqual({ data: { memberSyncStatus: null } })
    expect(reads).toBe(1)
  })
  it('returns concrete persisted counts and ISO time to a platform envelope', async () => {
    await seed()
    expect(await query(platform)).toEqual({
      data: {
        memberSyncStatus: {
          ranAt: new Date(1794000000000).toISOString(),
          status: 'drift',
          checked: 2,
          affected: 1,
          granted: 1,
          drifted: [
            {
              orgId: 'org-a',
              missingInIdentity: 2,
              missingInSanity: 0,
              roleMismatch: 1,
              ownersBelowTwo: 1,
              // Absent in the stored counts (no pending invite): 0.
              invitePending: 0,
            },
          ],
        },
      },
    })
    expect(reads).toBe(1)
  })
  it('returns the pending-invite count when the run stored one (#1949)', async () => {
    await recordJobStatus(d1, {
      job: 'identity.member_sync',
      ran_at: 1794000000000,
      status: 'drift',
      checked: 1,
      affected: 1,
      granted: 0,
      detail: JSON.stringify([
        {
          orgId: 'org-a',
          counts: {
            missingInIdentity: 3,
            missingInSanity: 0,
            roleMismatch: 0,
            invitePending: 2,
          },
        },
      ]),
    })
    const res = (await query(platform)) as {
      data: { memberSyncStatus: { drifted: { invitePending: number }[] } }
    }
    expect(res.data.memberSyncStatus.drifted[0].invitePending).toBe(2)
  })
  it.each([
    tenant,
    { ...tenant, scopes: ['platform:operator'] },
    { typ: 'user', userId: 'op' } satisfies Envelope,
    null,
  ])('refuses non-platform envelope %j before reading', async (envelope) => {
    await seed()
    const result = await query(envelope)
    expect(result.errors?.[0].extensions.code).toBe('FORBIDDEN')
    expect(reads).toBe(0)
  })
})

describe('member source switch (#2101)', () => {
  async function gql(
    envelope: Envelope | null,
    q: string,
  ): Promise<{
    data: Record<string, unknown> | null
    errors?: { message: string; extensions: { code: string } }[]
  }> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
    }
    if (envelope) headers[ENVELOPE_HEADER] = await signer.sign(envelope)
    const res = await graph.fetch(
      new Request('http://identity/graphql', {
        method: 'POST',
        headers,
        body: JSON.stringify({ query: q }),
      }),
      { DB: d1, GATEWAY_PUBLIC_KEY: keys.publicPem } as DataEnv & {
        GATEWAY_PUBLIC_KEY: string
      },
    )
    return res.json() as never
  }
  const SWITCH =
    'mutation { setMemberSource(orgId: "org-s", identity: true) }' as const
  const switched = async () =>
    !!(await d1
      .prepare("SELECT 1 FROM member_source WHERE organizationId = 'org-s'")
      .first())
  const cleanRun = async (
    driftFor?: string,
    over: Partial<Parameters<typeof recordJobStatus>[1]> = {},
  ) => {
    for (const job of ['identity.member_sync', PREFLIGHT_JOB])
      await recordJobStatus(d1, {
        job,
        ran_at: Date.now(),
        status: driftFor ? 'drift' : 'ok',
        checked: 1,
        affected: driftFor ? 1 : 0,
        granted: 0,
        detail: JSON.stringify(
          driftFor && job === PREFLIGHT_JOB
            ? [
                {
                  orgId: driftFor,
                  counts: {
                    missingInIdentity: 0,
                    missingInSanity: 1,
                    roleMismatch: 0,
                  },
                },
              ]
            : [],
        ),
        ...over,
      })
  }
  beforeEach(async () => {
    await d1.prepare('DELETE FROM member_source').run()
    await d1
      .prepare(
        "INSERT OR REPLACE INTO organization (id, name, slug, createdAt) VALUES ('org-s', 's', 's', 1)",
      )
      .run()
  })

  it.each([
    ['an org owner', { ...tenant, orgId: 'org-s' }],
    ['a user context', { typ: 'user', userId: 'op' } satisfies Envelope],
    ['anonymous', null],
  ] as const)('refuses %s, before any write', async (_, envelope) => {
    await cleanRun()
    const res = await gql(envelope, SWITCH)
    expect(res.errors?.[0].extensions.code).toBe('FORBIDDEN')
    expect(await switched()).toBe(false)
  })

  it('an operator switches after a clean sync, audited; false rolls back', async () => {
    await cleanRun()
    expect(await gql(platform, SWITCH)).toEqual({
      data: { setMemberSource: true },
    })
    expect(await switched()).toBe(true)
    const audit = await d1
      .prepare(
        "SELECT action, userId FROM audit_event WHERE action LIKE 'member_source.%' ORDER BY id DESC",
      )
      .first()
    expect(audit).toEqual({ action: 'member_source.identity', userId: 'op' })
    await gql(
      platform,
      'mutation { setMemberSource(orgId: "org-s", identity: false) }',
    )
    expect(await switched()).toBe(false)
  })

  it.each([
    ['drift for the org', () => cleanRun('org-s'), /drift/],
    [
      'no recent sync',
      () => d1.prepare('DELETE FROM job_status').run(),
      /two hours/,
    ],
    [
      'a sync over two hours old',
      () => cleanRun(undefined, { ran_at: Date.now() - 2 * 3600_000 - 1000 }),
      /two hours/,
    ],
    ...(['failed', 'unknown'] as const).map(
      (status) =>
        [
          `a ${status} sync`,
          () => cleanRun(undefined, { status }),
          /sync failed/,
        ] as const,
    ),
    [
      'an org created after the sync, so never compared',
      async () => {
        await cleanRun()
        await d1
          .prepare("UPDATE organization SET createdAt = ?1 WHERE id = 'org-s'")
          .bind(Date.now() + 1000)
          .run()
      },
      /since this organization was created/,
    ],
    [
      'an entry whose counts an older version wrote',
      () =>
        cleanRun(undefined, {
          detail: JSON.stringify([
            { orgId: 'org-s', counts: { missingInIdentity: 0 } },
          ]),
        }),
      /drift/,
    ],
    [
      'an unreadable report',
      () => cleanRun(undefined, { detail: null }),
      /cannot be read/,
    ],
  ] as const)('refuses an operator on %s', async (_, arrange, message) => {
    await arrange()
    const res = await gql(platform, SWITCH)
    expect(res.errors?.[0].extensions.code).toBe('FAILED_PRECONDITION')
    expect(res.errors?.[0].message).toMatch(message)
    expect(await switched()).toBe(false)
  })

  it('isIdentitySource is true only for the switched org', async () => {
    await cleanRun()
    expect(await isIdentitySource(d1, 'org-s')).toBe(false)
    await gql(platform, SWITCH)
    expect(await isIdentitySource(d1, 'org-s')).toBe(true)
    expect(await isIdentitySource(d1, 'org-other')).toBe(false)
  })

  it('identityRoleSource follows the switch and its rollback at once, per org', async () => {
    await d1
      .prepare(
        "INSERT OR REPLACE INTO organization (id, name, slug, createdAt) VALUES ('org-n', 'n', 'n', 1)",
      )
      .run()
    await cleanRun()
    expect(await identityRoleSource(d1, 'org-s')).toBe(false)
    await gql(platform, SWITCH)
    expect(await identityRoleSource(d1, 'org-s')).toBe(true)
    expect(await identityRoleSource(d1, 'org-n')).toBe(false)
    await gql(
      platform,
      'mutation { setMemberSource(orgId: "org-s", identity: false) }',
    )
    expect(await identityRoleSource(d1, 'org-s')).toBe(false)
  })

  it.each(['org-unknown', '', 'ORG-S', ' org-s', "org-s' OR '1'='1", '%'])(
    'identityRoleSource is null, not "not switched", for the id %j',
    async (id) => {
      expect(await identityRoleSource(d1, id)).toBeNull()
    },
  )
})
