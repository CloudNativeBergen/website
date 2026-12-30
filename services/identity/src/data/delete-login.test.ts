// findLogin and deleteLogin (#2359) against a real D1 (Miniflare) with the
// shipped migrations. The gateway side is in api/src/membership.test.ts.
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { Miniflare, convertV4MiniflareOptions } from 'miniflare'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { MATRIX, type Envelope } from '@runkonf/tenancy'
import type { AuthEnv } from './auth'
import { createMembers } from './members'

const authEnv: AuthEnv = {
  BETTER_AUTH_URL: 'http://identity.test',
  IDENTITY_ISSUER: 'https://id.test',
  BETTER_AUTH_SECRET: 'test-secret-that-is-at-least-32-characters',
  GITHUB_CLIENT_ID: 'gh',
  GITHUB_CLIENT_SECRET: 'gh',
  LINKEDIN_CLIENT_ID: 'li',
  LINKEDIN_CLIENT_SECRET: 'li',
}

let mf: Miniflare
let d1: D1Database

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
  const dir = join(import.meta.dirname, '../../migrations')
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

const run = (q: string, ...v: unknown[]) =>
  d1
    .prepare(q)
    .bind(...v)
    .run()
const all = async <T>(q: string, ...v: unknown[]) =>
  (
    await d1
      .prepare(q)
      .bind(...v)
      .all<T>()
  ).results

let n = 0
/** A user with a session, a provider account, a push subscription and a profile. */
async function login({
  email = '',
  verified = true,
  operator = false,
  createdAt = 1_700_000_000_000,
} = {}) {
  const id = `u-${++n}`
  const address = email || `${id}@example.com`
  await run(
    'INSERT INTO user (id, name, email, emailVerified, platformOperator, createdAt) VALUES (?, ?, ?, ?, ?, ?)',
    id,
    `Name ${id}`,
    address,
    verified ? 1 : 0,
    operator ? 1 : 0,
    createdAt,
  )
  await run(
    'INSERT INTO session (id, expiresAt, token, ipAddress, userId, createdAt) VALUES (?1, ?2, ?1, ?3, ?4, ?5)',
    `s-${id}`,
    createdAt + 9_000,
    '192.0.2.7',
    id,
    createdAt + 1_000,
  )
  await run(
    "INSERT INTO account (id, accountId, providerId, userId) VALUES (?1, ?1, 'github', ?2)",
    `acc-${id}`,
    id,
  )
  await run(
    "INSERT INTO push_subscription (id, user_id, endpoint, p256dh, auth, created_at) VALUES (?1, ?2, ?1, 'p', 'a', 1)",
    `push-${id}`,
    id,
  )
  await run(
    'INSERT INTO speaker_profile (user_id, id, name, created_at, updated_at) VALUES (?, ?, ?, 1, 1)',
    id,
    `sp-${id}`,
    `Name ${id}`,
  )
  await run(
    'INSERT INTO speaker_person (speaker_id, user_id, read_at) VALUES (?1, ?2, 1)',
    `speaker-${id}`,
    id,
  )
  return { id, email: address }
}
async function org(...members: [string, string][]) {
  const id = `org-${++n}`
  await run('INSERT INTO organization (id, name, slug) VALUES (?1, ?1, ?1)', id)
  for (const [userId, role] of members)
    await run(
      'INSERT INTO member (id, organizationId, userId, role) VALUES (?, ?, ?, ?)',
      `${id}-${userId}`,
      id,
      userId,
      role,
    )
  return id
}
async function invite(
  orgId: string,
  email: string,
  inviterId: string,
  { status = 'pending', expiresAt = 9_999_999_999_999 } = {},
) {
  const id = `inv-${++n}`
  await run(
    "INSERT INTO invitation (id, organizationId, email, role, status, expiresAt, inviterId) VALUES (?, ?, ?, 'member', ?, ?, ?)",
    id,
    orgId,
    email,
    status,
    expiresAt,
    inviterId,
  )
  return id
}

const platform = (userId: string): Envelope => ({
  typ: 'platform',
  userId,
  platformRole: 'operator',
})
const members = (DB = d1) => createMembers({ ...authEnv, DB })
const refusal = (text: RegExp) => ({
  code: 'BAD_USER_INPUT',
  message: expect.stringMatching(
    new RegExp(`^Nothing was deleted\\. .*${text.source}`),
  ),
})

/** Our tables; D1's own (`_cf_*`) may not be read. */
const tableNames = async () =>
  (
    await all<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY 1",
    )
  )
    .map((t) => t.name)
    .filter((t) => !/^(_|sqlite_)/.test(t))

/** Every row of every table, to prove a refusal changed nothing. */
async function snapshot() {
  const rows: Record<string, unknown[]> = {}
  for (const name of await tableNames())
    rows[name] = await all(`SELECT * FROM "${name}" ORDER BY rowid`)
  expect(Object.keys(rows)).toEqual(
    expect.arrayContaining(['user', 'session', 'invitation', 'audit_event']),
  )
  return rows
}

/** A D1 where `change` lands after the pre-check and before the batch. */
const changedBeforeBatch = (change: () => Promise<unknown>) =>
  new Proxy(d1, {
    get: (t, k) =>
      k === 'batch'
        ? async (s: D1PreparedStatement[]) => {
            await change()
            return t.batch(s)
          }
        : Reflect.get(t, k).bind(t),
  })

describe('authorization', () => {
  const tenant = {
    typ: 'tenant',
    orgId: 'o',
    conferenceId: null,
    userId: 'x',
    orgRole: null,
    scopes: [],
  } as const
  const refused: [string, Envelope | null][] = [
    ['no envelope', null],
    ['a UserContext', { typ: 'user', userId: 'x' }],
    ['a tenant owner', { ...tenant, orgRole: 'owner', scopes: [] }],
    ['a tenant-lane operator', { ...tenant, scopes: ['platform:operator'] }],
    ['the site lane', { ...tenant, userId: null, scopes: ['site:server'] }],
  ]
  it.each(refused)(
    'refuses %s both fields before any read',
    async (_, envelope) => {
      const target = await login()
      const before = await snapshot()
      const prepare = vi.fn(d1.prepare.bind(d1))
      const batch = vi.fn(d1.batch.bind(d1))
      const spy = new Proxy(d1, {
        get: (t, k) =>
          k === 'prepare' ? prepare : k === 'batch' ? batch : Reflect.get(t, k),
      })
      await expect(
        members(spy).findLogin(envelope, { userId: target.id }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' })
      await expect(
        members(spy).deleteLogin(envelope, target.id, target.email),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' })
      expect(prepare).not.toHaveBeenCalled()
      expect(batch).not.toHaveBeenCalled()
      expect(await snapshot()).toEqual(before)
    },
  )

  it('follows the matrix row of user.delete in both fields', async () => {
    const op = await login({ operator: true })
    const target = await login()
    const was = MATRIX['user.delete']
    const matrix = MATRIX as Record<string, unknown>
    matrix['user.delete'] = MATRIX['pat.manage_own'] // not for operators
    try {
      for (const call of [
        () => members().findLogin(platform(op.id), { userId: target.id }),
        () => members().deleteLogin(platform(op.id), target.id, target.email),
      ])
        await expect(call()).rejects.toMatchObject({ code: 'FORBIDDEN' })
    } finally {
      matrix['user.delete'] = was
    }
  })
})

describe('findLogin', () => {
  it('returns what the operator needs, and no account ids, tokens or addresses', async () => {
    const op = await login({ operator: true })
    const target = await login()
    await run(
      "INSERT INTO account (id, accountId, providerId, userId) VALUES ('x1', 'a1', 'linkedin', ?1), ('x2', 'a2', 'github', ?1)",
      target.id,
    )
    await run(
      "INSERT INTO session (id, expiresAt, token, userId, createdAt) VALUES ('newest', 1, 'newest', ?, 1700000005000)",
      target.id,
    )
    const sole = await org([target.id, ' Owner ,admin'], [op.id, 'admin'])
    const shared = await org([target.id, 'owner'], [op.id, 'owner'])
    const expected = {
      userId: target.id,
      name: `Name ${target.id}`,
      email: target.email,
      emailVerified: true,
      createdAt: 1_700_000_000_000,
      platformOperator: false,
      providers: ['github', 'linkedin'],
      organizations: [
        { id: sole, name: sole, role: ' Owner ,admin', onlyOwner: true },
        { id: shared, name: shared, role: 'owner', onlyOwner: false },
      ].sort((a, b) => (a.name < b.name ? -1 : 1)),
      newestSessionAt: 1_700_000_005_000,
    }
    expect(
      await members().findLogin(platform(op.id), { userId: target.id }),
    ).toEqual([expected])
    expect(
      await members().findLogin(platform(op.id), {
        email: `  ${target.email.toUpperCase()} `,
      }),
    ).toEqual([expected])
  })

  it('answers for a login without sessions or organizations, and for an unknown one', async () => {
    const op = await login({ operator: true })
    const target = await login({ verified: false })
    await run('DELETE FROM session WHERE userId = ?', target.id)
    expect(
      await members().findLogin(platform(op.id), { userId: target.id }),
    ).toMatchObject([
      { emailVerified: false, organizations: [], newestSessionAt: null },
    ])
    expect(
      await members().findLogin(platform(op.id), { userId: 'nobody' }),
    ).toEqual([])
  })

  it.each([
    ['neither', {}],
    ['blank', { email: '  ', userId: '' }],
    ['both', { email: 'a@example.com', userId: 'u' }],
  ])('refuses %s argument', async (_, by) => {
    await expect(members().findLogin(platform('op'), by)).rejects.toMatchObject(
      refusal(/either an email or a user id/),
    )
  })

  it('returns both logins whose emails differ only in case; deleting one leaves the other', async () => {
    const op = await login({ operator: true })
    const a = await login({ email: 'Twin@Example.com' })
    const b = await login({ email: 'twin@example.com' })
    const ids = async () =>
      (
        await members().findLogin(platform(op.id), {
          email: 'TWIN@example.com',
        })
      ).map((l) => l.userId)
    // The ids tie-break as text, so u-10 sorts before u-9.
    expect((await ids()).sort()).toEqual([a.id, b.id].sort())
    expect(
      await members().deleteLogin(
        platform(op.id),
        ` ${a.id} `,
        ' twin@EXAMPLE.com ',
      ),
    ).toBe(a.id)
    expect(await ids()).toEqual([b.id])
    expect(
      await all(
        'SELECT userId FROM session WHERE userId IN (?, ?)',
        a.id,
        b.id,
      ),
    ).toEqual([{ userId: b.id }])
  })
})

describe('deleteLogin', () => {
  // Every foreign key to `user`.
  const REFERENCES = [
    'account.userId',
    'invitation.inviterId',
    'member.userId',
    'push_subscription.user_id',
    'session.userId',
    'speaker_person.user_id',
    'speaker_profile.user_id',
  ]

  it('leaves no row that references the user, in any table', async () => {
    const op = await login({ operator: true })
    const target = await login()
    const other = await login()
    const o = await org([target.id, 'owner'], [other.id, 'owner'])
    await invite(o, 'sent@example.com', target.id)
    await invite(o, 'old@example.com', target.id, { status: 'accepted' })
    const tables = await tableNames()
    const refs: { ref: string; tbl: string; col: string }[] = []
    for (const name of tables)
      for (const f of await all<{ table: string; from: string }>(
        `PRAGMA foreign_key_list("${name}")`,
      ))
        if (f.table === 'user')
          refs.push({ ref: `${name}.${f.from}`, tbl: name, col: f.from })
    // A new table that references a user: decide what its deletion does first.
    expect(refs.map((r) => r.ref)).toEqual(REFERENCES)
    const count = async (id: string) =>
      Promise.all(
        refs.map(
          async (r) =>
            (
              await all<{ c: number }>(
                `SELECT count(*) AS c FROM "${r.tbl}" WHERE "${r.col}" = ?`,
                id,
              )
            )[0].c,
        ),
      )
    expect(await count(target.id)).toEqual([1, 2, 1, 1, 1, 1, 1])
    expect(
      await members().deleteLogin(platform(op.id), target.id, target.email),
    ).toBe(target.id)
    expect(await count(target.id)).toEqual([0, 0, 0, 0, 0, 0, 0])
    expect(await all('SELECT 1 FROM user WHERE id = ?', target.id)).toEqual([])
    // Nobody else's rows went with it.
    expect(await count(other.id)).toEqual([1, 0, 1, 1, 1, 1, 1])
    expect(await count(op.id)).toEqual([1, 1, 0, 1, 1, 1, 1])
  })

  it('writes one audit row with ids only', async () => {
    const op = await login({ operator: true })
    const target = await login()
    await members().deleteLogin(platform(op.id), target.id, target.email)
    expect(
      await all(
        'SELECT * FROM audit_event WHERE subject_user_id = ?',
        target.id,
      ),
    ).toEqual([
      {
        id: expect.any(Number),
        at: expect.any(Number),
        action: 'user.delete',
        userId: op.id,
        subject_user_id: target.id,
        origin: null,
        providerId: null,
        detail: '{"operator":true}',
      },
    ])
  })

  it('answers a repeat call as not found, with still one audit row', async () => {
    const op = await login({ operator: true })
    const target = await login()
    const again = () =>
      members().deleteLogin(platform(op.id), target.id, target.email)
    expect(await again()).toBe(target.id)
    await expect(again()).rejects.toMatchObject(refusal(/No login has this/))
    expect(
      await all(
        'SELECT action FROM audit_event WHERE subject_user_id = ?',
        target.id,
      ),
    ).toEqual([{ action: 'user.delete' }])
  })

  it('refuses an id and an email of different logins', async () => {
    const op = await login({ operator: true })
    const target = await login()
    const other = await login()
    const before = await snapshot()
    await expect(
      members().deleteLogin(platform(op.id), target.id, other.email),
    ).rejects.toMatchObject(refusal(/No login has this/))
    expect(await snapshot()).toEqual(before)
  })

  it('changes nothing when the email changes between the pre-check and the batch', async () => {
    const op = await login({ operator: true })
    const target = await login()
    const o = await org([op.id, 'owner'], [target.id, 'member'])
    await invite(o, 'sent@example.com', target.id)
    await invite(o, target.email, op.id)
    let before: unknown
    const db = changedBeforeBatch(async () => {
      await run(
        "UPDATE user SET email = 'moved@example.com' WHERE id = ?",
        target.id,
      )
      before = await snapshot()
    })
    await expect(
      members(db).deleteLogin(platform(op.id), target.id, target.email),
    ).rejects.toMatchObject(refusal(/changed meanwhile/))
    expect(await snapshot()).toEqual(before)
  })

  it('refuses the only owner of an organization, naming it, and keeps every row', async () => {
    const op = await login({ operator: true })
    const target = await login()
    const other = await login()
    const sole = await org([target.id, 'owner'], [other.id, 'admin'])
    await org([target.id, 'admin'], [other.id, 'owner'])
    const before = await snapshot()
    await expect(
      members().deleteLogin(platform(op.id), target.id, target.email),
    ).rejects.toMatchObject(refusal(new RegExp(`only owner.*: ${sole}$`)))
    expect(await snapshot()).toEqual(before)
  })

  it('refuses a login that becomes the only owner after the pre-check', async () => {
    const op = await login({ operator: true })
    const target = await login()
    const other = await login()
    const o = await org([target.id, 'owner'], [other.id, 'owner'])
    await invite(o, target.email, op.id)
    let before: unknown
    const db = changedBeforeBatch(async () => {
      await run('DELETE FROM member WHERE userId = ?', other.id)
      before = await snapshot()
    })
    await expect(
      members(db).deleteLogin(platform(op.id), target.id, target.email),
    ).rejects.toMatchObject(refusal(/only owner of an organization/))
    expect(await snapshot()).toEqual(before)
  })

  it('hands pending sent invitations to the operator', async () => {
    const op = await login({ operator: true })
    const target = await login()
    const other = await login()
    const o = await org([other.id, 'owner'])
    const sent = await invite(o, 'sent@example.com', target.id)
    const foreign = await invite(o, 'foreign@example.com', other.id)
    await members().deleteLogin(platform(op.id), target.id, target.email)
    expect(
      await all(
        'SELECT id, email, status, inviterId FROM invitation WHERE organizationId = ? ORDER BY rowid',
        o,
      ),
    ).toEqual([
      {
        id: sent,
        email: 'sent@example.com',
        status: 'pending',
        inviterId: op.id,
      },
      {
        id: foreign,
        email: 'foreign@example.com',
        status: 'pending',
        inviterId: other.id,
      },
    ])
  })

  it.each([
    ['removes every invitation to a verified', true],
    ['keeps invitations to an unverified', false],
  ])('%s email', async (_, verified) => {
    const op = await login({ operator: true })
    const target = await login({ verified })
    const a = await org([op.id, 'owner'])
    const b = await org([op.id, 'owner'])
    const mine = [
      await invite(a, target.email.toUpperCase(), op.id),
      await invite(b, target.email, op.id, { expiresAt: 1 }),
      await invite(b, target.email, op.id, { status: 'canceled' }),
    ]
    const others = await invite(a, `x${target.email}`, op.id)
    await members().deleteLogin(platform(op.id), target.id, target.email)
    expect(
      (
        await all<{ id: string }>(
          'SELECT id FROM invitation WHERE organizationId IN (?, ?) ORDER BY rowid',
          a,
          b,
        )
      ).map((r) => r.id),
    ).toEqual(verified ? [others] : [...mine, others])
  })

  /** A D1 whose pre-check sees nothing wrong, so only the batch guard is left. */
  const blindPreCheck = () =>
    new Proxy(d1, {
      get: (t, k) =>
        k === 'prepare'
          ? (q: string) =>
              q.includes('AS self')
                ? { bind: () => ({ first: async () => ({ self: 0 }) }) }
                : t.prepare(q)
          : Reflect.get(t, k).bind(t),
    })
  it.each([
    ['own login, in the pre-check', 'self', () => d1, /your own login/],
    ['own login, in the batch', 'self', blindPreCheck, /changed meanwhile/],
    [
      'an operator, in the pre-check',
      'operator',
      () => d1,
      /platform operator/,
    ],
    [
      'an operator, in the batch',
      'operator',
      blindPreCheck,
      /changed meanwhile/,
    ],
  ] as const)('refuses %s', async (_, who, db, text) => {
    // The own login has no operator flag here, so only its own guard refuses.
    const target = await login({ operator: who === 'operator' })
    const actor = who === 'self' ? target : await login()
    const o = await org([actor.id, 'owner'], [(await login()).id, 'owner'])
    await invite(o, target.email, actor.id)
    const before = await snapshot()
    await expect(
      members(db()).deleteLogin(platform(actor.id), target.id, target.email),
    ).rejects.toMatchObject(refusal(text))
    expect(await snapshot()).toEqual(before)
  })
})
