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
  SWITCH_REFUSALS,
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
    db = d1,
  ): Promise<{
    data: Record<string, unknown> | null
    errors?: {
      message: string
      extensions: { code: string; reason?: string }
    }[]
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
      { DB: db, GATEWAY_PUBLIC_KEY: keys.publicPem } as DataEnv & {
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
  /** Newest first. */
  const audits = async () =>
    (
      await d1
        .prepare(
          "SELECT action, detail FROM audit_event WHERE action LIKE 'member_source.%' ORDER BY id DESC",
        )
        .all<{ action: string; detail: string }>()
    ).results.map((r) => ({ ...r, detail: JSON.parse(r.detail) }))
  const cleanRun = async (
    driftFor?: string,
    over: Partial<Parameters<typeof recordJobStatus>[1]> = {},
  ) => {
    const ran_at = Date.now()
    for (const job of ['identity.member_sync', PREFLIGHT_JOB])
      await recordJobStatus(d1, {
        job,
        ran_at,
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
    await d1
      .prepare(
        "INSERT OR REPLACE INTO user (id, name, email) VALUES ('u-s', 's', 's@example.com')",
      )
      .run()
    await d1
      .prepare(
        "INSERT OR REPLACE INTO member (id, organizationId, userId, role) VALUES ('m-s', 'org-s', 'u-s', 'admin')",
      )
      .run()
    // An admin elsewhere, in every test: they must never count for org-s.
    await d1
      .prepare(
        "INSERT OR REPLACE INTO organization (id, name, slug, createdAt) VALUES ('org-else', 'e', 'e', 1)",
      )
      .run()
    await d1
      .prepare(
        "INSERT OR REPLACE INTO member (id, organizationId, userId, role) VALUES ('m-e', 'org-else', 'u-s', 'admin')",
      )
      .run()
    await d1
      .prepare("DELETE FROM audit_event WHERE action LIKE 'member_source.%'")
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
    ['drift for the org', () => cleanRun('org-s'), 'MEMBER_DRIFT'],
    [
      'no recent sync',
      () => d1.prepare('DELETE FROM job_status').run(),
      'NO_RECENT_MEMBER_SYNC',
    ],
    [
      'a sync over two hours old',
      () => cleanRun(undefined, { ran_at: Date.now() - 2 * 3600_000 - 1000 }),
      'NO_RECENT_MEMBER_SYNC',
    ],
    ...(['failed', 'unknown'] as const).map(
      (status) =>
        [
          `a ${status} sync`,
          () => cleanRun(undefined, { status }),
          'MEMBER_SYNC_FAILED',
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
      'ORGANIZATION_NOT_SYNCED',
    ],
    [
      'an entry whose counts an older version wrote',
      () =>
        cleanRun(undefined, {
          detail: JSON.stringify([
            { orgId: 'org-s', counts: { missingInIdentity: 0 } },
          ]),
        }),
      'MEMBER_DRIFT',
    ],
    [
      'an unreadable report',
      () => cleanRun(undefined, { detail: null }),
      'MEMBER_SYNC_UNREADABLE',
    ],
    [
      'reports from two different runs',
      async () => {
        await cleanRun()
        await d1
          .prepare(
            'UPDATE job_status SET ran_at = ran_at - 1000 WHERE job = ?1',
          )
          .bind(PREFLIGHT_JOB)
          .run()
      },
      'MEMBER_SYNC_CHANGED',
    ],
    [
      'an org with no organizers and no members',
      async () => {
        await cleanRun()
        await d1
          .prepare("DELETE FROM member WHERE organizationId = 'org-s'")
          .run()
      },
      'NO_MEMBERS',
    ],
  ] as const)('refuses an operator on %s', async (_, arrange, reason) => {
    await arrange()
    const res = await gql(platform, SWITCH)
    expect(res.errors?.[0]).toMatchObject({
      message: SWITCH_REFUSALS[reason],
      extensions: { code: 'BAD_USER_INPUT', reason },
    })
    expect(await switched()).toBe(false)
    expect(await audits()).toEqual([])
  })

  const setRole = (role: string) =>
    d1
      .prepare("UPDATE member SET role = ?1 WHERE organizationId = 'org-s'")
      .bind(role)
      .run()

  it.each(['member', '', 'ow ner', 'administrator'])(
    'refuses when the only role in the org is %j, which cannot manage members',
    async (role) => {
      await cleanRun()
      await setRole(role)
      const res = await gql(platform, SWITCH)
      expect(res.errors?.[0].extensions.reason).toBe('NO_MEMBERS')
      expect(await switched()).toBe(false)
      expect(await audits()).toEqual([])
    },
  )

  it.each(['member,admin', ' Admin '])(
    'switches when the only role in the org is %j, as can() reads it',
    async (role) => {
      await cleanRun()
      await setRole(role)
      expect(await gql(platform, SWITCH)).toEqual({
        data: { setMemberSource: true },
      })
      expect(await switched()).toBe(true)
    },
  )

  it('gives an unknown organization its own reason, both ways', async () => {
    await cleanRun()
    for (const identity of [true, false]) {
      const res = await gql(
        platform,
        `mutation { setMemberSource(orgId: "org-none", identity: ${identity}) }`,
      )
      expect(res.errors?.[0].extensions.reason).toBe('UNKNOWN_ORGANIZATION')
    }
  })

  describe('accepted missing organizers (#2309)', () => {
    const accept = (ids: unknown, db?: D1Database) =>
      gql(
        platform,
        `mutation { setMemberSource(orgId: "org-s", identity: true, acceptedMissing: ${JSON.stringify(ids)}) }`,
        db,
      )
    /** A run whose preflight holds these entries. */
    const report = (...entries: unknown[]) =>
      cleanRun(undefined, { status: 'drift' }).then(() =>
        d1
          .prepare('UPDATE job_status SET detail = ?1 WHERE job = ?2')
          .bind(JSON.stringify(entries), PREFLIGHT_JOB)
          .run(),
      )
    const entry = (
      ids: unknown,
      counts: Record<string, number> = {},
      orgId = 'org-s',
    ) => ({
      orgId,
      counts: {
        missingInIdentity: Array.isArray(ids) ? ids.length : 1,
        missingInSanity: 0,
        roleMismatch: 0,
        ...counts,
      },
      missingInIdentityIds: ids,
    })
    const refused = async (
      res: Awaited<ReturnType<typeof gql>>,
      reason: string,
    ) => {
      expect(res.errors?.[0].extensions).toEqual({
        code: 'BAD_USER_INPUT',
        reason,
      })
      expect(await switched()).toBe(false)
      expect(await audits()).toEqual([])
    }

    it('switches when everyone missing is accepted, and audits only ids both accepted and missing', async () => {
      await report(entry(['sp-1', 'sp-2']))
      expect(
        await accept(['sp-2', 'sp-1', 'sp-1', '', ' ', 'sp-not-missing']),
      ).toEqual({ data: { setMemberSource: true } })
      expect(await switched()).toBe(true)
      expect(await audits()).toEqual([
        {
          action: 'member_source.identity',
          detail: {
            actorId: 'op',
            orgId: 'org-s',
            acceptedMissing: ['sp-1', 'sp-2'],
          },
        },
      ])
    })

    it.each([[['sp-1']], [[]], [null], [['', ' sp-2', 'SP-2', 'sp-1']]])(
      'refuses when someone missing is not on the list %j',
      async (ids) => {
        await report(entry(['sp-1', 'sp-2']))
        await refused(await accept(ids), 'MISSING_ORGANIZERS_NOT_ACCEPTED')
      },
    )

    it('does not use an id missing in another organization', async () => {
      await report(entry(['sp-1'], {}, 'org-x'), entry(['sp-2']))
      await refused(await accept(['sp-1']), 'MISSING_ORGANIZERS_NOT_ACCEPTED')
    })

    it.each<Record<string, number>>([
      { missingInSanity: 1 },
      { roleMismatch: 1 },
    ])('still refuses %j when everyone missing is accepted', async (counts) => {
      await report(entry(['sp-1'], counts))
      await refused(await accept(['sp-1']), 'MEMBER_DRIFT')
    })

    it.each([
      ['no ids, as an older version wrote it', entry(undefined)],
      ['fewer ids than the count', entry(['sp-1'], { missingInIdentity: 2 })],
      ['ids but a zero count', entry(['sp-1'], { missingInIdentity: 0 })],
      ['the same id twice', entry(['sp-1', 'sp-1'])],
      ['ids that are not a list', entry('s', { missingInIdentity: 1 })],
    ])('refuses a report with %s', async (_, e) => {
      await report(e)
      await refused(await accept(['sp-1', 's']), 'MISSING_ORGANIZERS_UNKNOWN')
    })

    it.each([[['']], [[' ']], [[7]]])(
      'refuses a report whose ids are %j, even when accepted',
      async (ids) => {
        await report(entry(ids))
        await refused(await accept(ids), 'MISSING_ORGANIZERS_UNKNOWN')
      },
    )

    it('takes 100 accepted ids and refuses 101', async () => {
      await report(entry(['sp-1']))
      const ids = ['sp-1', ...Array.from({ length: 100 }, (_, i) => `x-${i}`)]
      await refused(await accept(ids), 'TOO_MANY_ACCEPTED')
      expect(await accept(ids.slice(0, 100))).toEqual({
        data: { setMemberSource: true },
      })
    })

    it('does not switch an organization where nobody is a member yet', async () => {
      await report(entry(['sp-1']))
      await d1
        .prepare("DELETE FROM member WHERE organizationId = 'org-s'")
        .run()
      await refused(await accept(['sp-1']), 'NO_MEMBERS')
    })

    /** The database, with the hourly sync writing between check and write. */
    const racing = (sql: string) =>
      new Proxy(d1, {
        get(target, property) {
          if (property === 'batch')
            return async (statements: D1PreparedStatement[]) => {
              await d1.prepare(sql).run()
              return target.batch(statements)
            }
          const v = Reflect.get(target, property)
          return typeof v === 'function' ? v.bind(target) : v
        },
      })

    it('does not switch on a report the hourly sync replaced after the check', async () => {
      await report(entry(['sp-1']))
      await refused(
        await accept(
          ['sp-1'],
          racing('UPDATE job_status SET ran_at = ran_at + 1'),
        ),
        'MEMBER_SYNC_CHANGED',
      )
    })

    it.each([
      ['removed', "DELETE FROM member WHERE organizationId = 'org-s'"],
      [
        'demoted',
        "UPDATE member SET role = 'member' WHERE organizationId = 'org-s'",
      ],
    ])(
      'does not switch when the only admin is %s after the check',
      async (_, sql) => {
        await report(entry(['sp-1']))
        await refused(await accept(['sp-1'], racing(sql)), 'NO_MEMBERS')
      },
    )

    it('answers true to a repeated switch, and audits only the first', async () => {
      await report(entry(['sp-1']))
      for (let call = 0; call < 2; call++)
        expect(await accept(['sp-1'])).toEqual({
          data: { setMemberSource: true },
        })
      expect(await audits()).toHaveLength(1)
    })

    it('audits one of two switches made at the same time', async () => {
      await report(entry(['sp-1']))
      const both = await Promise.all([accept(['sp-1']), accept(['sp-1'])])
      expect(both).toEqual([
        { data: { setMemberSource: true } },
        { data: { setMemberSource: true } },
      ])
      expect(await audits()).toHaveLength(1)
    })

    it('still refuses a repeated switch whose report was replaced after the check', async () => {
      await report(entry(['sp-1']))
      await accept(['sp-1'])
      const res = await accept(
        ['sp-1'],
        racing('UPDATE job_status SET ran_at = ran_at + 1'),
      )
      expect(res.errors?.[0].extensions.reason).toBe('MEMBER_SYNC_CHANGED')
      expect(await audits()).toHaveLength(1)
    })

    it('audits a switch again after a switch back', async () => {
      await report(entry(['sp-1']))
      await accept(['sp-1'])
      await gql(
        platform,
        'mutation { setMemberSource(orgId: "org-s", identity: false) }',
      )
      await accept(['sp-1'])
      expect((await audits()).map((a) => a.action)).toEqual([
        'member_source.identity',
        'member_source.sanity',
        'member_source.identity',
      ])
    })

    it('audits a switch while another organization is switched', async () => {
      await d1
        .prepare(
          "INSERT INTO member_source (organizationId, switchedAt, switchedBy) VALUES ('org-else', 1, 'op')",
        )
        .run()
      await report(entry(['sp-1']))
      await accept(['sp-1'])
      expect(await audits()).toHaveLength(1)
    })

    it('audits no switch whose write fails', async () => {
      await report(entry(['sp-1']))
      await d1
        .prepare(
          "CREATE TRIGGER fail_switch BEFORE INSERT ON member_source BEGIN SELECT RAISE(ABORT, 'no'); END",
        )
        .run()
      try {
        expect((await accept(['sp-1'])).errors).toBeDefined()
        expect(await switched()).toBe(false)
        expect(await audits()).toEqual([])
      } finally {
        await d1.prepare('DROP TRIGGER fail_switch').run()
      }
    })

    it('does not promise a switched organization that the next sync helps', async () => {
      await report(entry(['sp-1']))
      await accept(['sp-1'])
      expect(await switched()).toBe(true)
      // Once switched, the main report has the count and never the ids.
      await report()
      await d1
        .prepare(
          "UPDATE job_status SET detail = ?1 WHERE job = 'identity.member_sync'",
        )
        .bind(JSON.stringify([entry(undefined)]))
        .run()
      const res = await accept(['sp-1'])
      expect(res.errors?.[0]).toMatchObject({
        message: expect.stringContaining(
          'If the organization has already switched, no new switch is needed.',
        ),
        extensions: { reason: 'MISSING_ORGANIZERS_UNKNOWN' },
      })
      expect(await switched()).toBe(true)
      expect(await audits()).toHaveLength(1)
    })

    it('does not switch when the sync had stored only one of its reports at the check', async () => {
      await report(entry(['sp-1']))
      await d1
        .prepare(
          "UPDATE job_status SET ran_at = ran_at + 1 WHERE job = 'identity.member_sync'",
        )
        .run()
      await refused(
        await accept(
          ['sp-1'],
          racing(
            "UPDATE job_status SET ran_at = ran_at + 1 WHERE job = 'identity.member_sync.preflight'",
          ),
        ),
        'MEMBER_SYNC_CHANGED',
      )
    })

    it('switches back without a list, a report or a valid list', async () => {
      for (const list of [
        '',
        `, acceptedMissing: ${JSON.stringify(Array(101).fill('x'))}`,
      ]) {
        await report(entry(['sp-1']))
        await accept(['sp-1'])
        expect(await switched()).toBe(true)
        await d1.prepare('DELETE FROM job_status').run()
        expect(
          await gql(
            platform,
            `mutation { setMemberSource(orgId: "org-s", identity: false${list}) }`,
          ),
        ).toEqual({ data: { setMemberSource: true } })
        expect(await switched()).toBe(false)
        expect((await audits())[0]).toEqual({
          action: 'member_source.sanity',
          detail: { actorId: 'op', orgId: 'org-s' },
        })
      }
    })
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
