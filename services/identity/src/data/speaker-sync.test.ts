// The speaker copy (#2022) against a real D1 (Miniflare). A stubbed Sanity
// evaluates the job's own query over raw documents with groq-js.
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { Miniflare, convertV4MiniflareOptions } from 'miniflare'
import { evaluate, parse } from 'groq-js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  SPEAKER_COPY_JOB,
  syncSpeakers,
  type SpeakerSyncEnv,
} from './speaker-sync'

type Doc = Record<string, unknown> & { _id: string; _type: string }

const T0 = Date.parse('2026-12-30T10:30:00Z')
const HOUR = 3600_000

let mf: Miniflare
let db: D1Database
let docs: Doc[]
let logs: string[]
/** Changes the answer of the next Sanity reads. */
let answer: (result: Record<string, unknown>) => unknown
let duringRead: () => Promise<unknown>

const ref = (id: string) => ({ _ref: id })
const speaker = (id: string, f: Record<string, unknown> = {}): Doc => ({
  _id: id,
  _type: 'speaker',
  name: `Name ${id}`,
  title: `Title ${id}`,
  bio: `Bio ${id}`,
  slug: { current: `slug-${id}` },
  email: `${id}@example.com`,
  links: [`https://example.com/${id}`],
  flags: ['local'],
  providers: ['github:1'],
  knownEmails: [`${id}@example.com`],
  ...f,
})
const talk = (id: string, conference: string, ...speakers: string[]): Doc => ({
  _id: id,
  _type: 'talk',
  status: 'submitted',
  conference: ref(conference),
  speakers: speakers.map(ref),
})
const conference = (id: string, org: string, ...organizers: string[]): Doc => ({
  _id: id,
  _type: 'conference',
  organization: ref(org),
  organizers: organizers.map(ref),
})
/** A person an organizer added to org-a, who has never signed in. */
const placeholder = (id: string, f = {}) =>
  speaker(id, {
    providers: null,
    knownEmails: null,
    organizations: [ref('org-a')],
    ...f,
  })

const doc = (id: string) => docs.find((d) => d._id === id)!
const drop = (id: string) => (docs = docs.filter((d) => d._id !== id))

beforeEach(async () => {
  mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: 'export default {}',
      compatibilityDate: '2026-08-01',
      d1Databases: ['DB'],
    }),
  )
  db = (await mf.getD1Database('DB')) as unknown as D1Database
  const dir = join(import.meta.dirname, '../../migrations')
  const sql = readdirSync(dir)
    .sort()
    .map((f) => readFileSync(join(dir, f), 'utf8'))
    .join(';\n')
  for (const s of sql
    .split(/;\s*\n/)
    .map((s) => s.replace(/^--.*$/gm, '').trim()))
    if (s) await db.prepare(s).run()
  for (const org of ['org-a', 'org-b'])
    await db
      .prepare('INSERT INTO organization (id, name, slug) VALUES (?1, ?1, ?1)')
      .bind(org)
      .run()
  // s1 speaks in both organizations, s2 organizes org-b, s3 only signed in.
  docs = [
    speaker('s1'),
    speaker('s2'),
    speaker('s3'),
    conference('ca', 'org-a'),
    conference('cb', 'org-b', 's2'),
    talk('t1', 'ca', 's1'),
    talk('t2', 'cb', 's1'),
  ]
  logs = []
  answer = (r) => r
  duringRead = async () => undefined
  for (const l of ['log', 'warn', 'error'] as const)
    vi.spyOn(console, l).mockImplementation((s: string) => {
      logs.push(s)
    })
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const { query } = JSON.parse(String(init.body))
    const result = await (
      await evaluate(parse(query), { dataset: structuredClone(docs) })
    ).get()
    await duringRead()
    return Response.json({ result: answer(result) })
  })
})
afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  await mf.dispose()
})

/** One run that starts its read at T0 + `hours`. */
async function run(hours = 0, mode: string | undefined = 'write', DB = db) {
  const now = vi.spyOn(Date, 'now').mockReturnValue(T0 + hours * HOUR)
  try {
    await syncSpeakers({
      SANITY_PROJECT_ID: 'p',
      SANITY_DATASET: 'd',
      SANITY_API_TOKEN_READ: 'tok',
      SPEAKER_COPY: mode,
      DB,
    } as SpeakerSyncEnv)
  } finally {
    now.mockRestore()
  }
  return status()
}
async function status() {
  const row = await db
    .prepare('SELECT * FROM job_status WHERE job = ?1')
    .bind(SPEAKER_COPY_JOB)
    .first<Record<string, unknown>>()
  return row && { ...row, detail: JSON.parse(String(row.detail)) }
}
/** The database, with a call before each batch. */
const watched = (before: (statements: unknown[]) => unknown) =>
  ({
    prepare: (sql: string) => db.prepare(sql),
    batch: async (statements: D1PreparedStatement[]) => {
      await before(statements)
      return db.batch(statements)
    },
  }) as unknown as D1Database
const all = async <T = Record<string, unknown>>(sql: string) =>
  (await db.prepare(sql).all<T>()).results
const records = () =>
  all('SELECT * FROM speaker_record ORDER BY speaker_id, org_id')
const people = () => all('SELECT * FROM speaker_person ORDER BY speaker_id')
const brief = async () =>
  (await records()).map((r) =>
    [r.speaker_id, r.org_id, r.basis, r.added, r.name].join(' '),
  )
const dump = async () => JSON.stringify([await people(), await records()])

const BASE = [
  's1 org-a talk 0 Name s1',
  's1 org-b talk 0 Name s1',
  's2 org-b organizer 0 Name s2',
]

describe('the flag', () => {
  it.each([undefined, '', 'off', 'WRITE', 'true'])(
    '%s is off: no read, no write, no status',
    async (mode) => {
      const fetched = vi.spyOn(globalThis, 'fetch')
      // `run` would turn undefined into its default.
      await syncSpeakers({ SPEAKER_COPY: mode, DB: db } as SpeakerSyncEnv)
      expect(fetched.mock.calls).toEqual([])
      expect(await dump()).toBe('[[],[]]')
      expect(await status()).toBeNull()
      expect(logs.map((l) => JSON.parse(l).event)).toEqual(
        mode && mode !== 'off' ? ['identity.speaker_copy.unknown_mode'] : [],
      )
    },
  )

  it('count reports what write would do, and writes to neither table', async () => {
    const first = await run(0, 'count')
    expect(first).toMatchObject({
      status: 'ok',
      checked: 3,
      affected: 3,
      detail: { mode: 'count', changed: 3, ended: 0 },
    })
    expect(await dump()).toBe('[[],[]]')

    await run(1)
    const before = await dump()
    doc('s1').title = 'New'
    drop('t2')
    drop('s2')
    const counted = await run(2, 'count')
    expect(counted!.detail).toMatchObject({ changed: 1, ended: 1, removed: 1 })
    expect(await dump()).toBe(before)
    const written = await run(3)
    expect({ ...written!.detail, mode: 'count' }).toEqual(counted!.detail)
  })

  it('the Worker config never writes in production', () => {
    const cfg = readFileSync(
      join(import.meta.dirname, '../../wrangler.jsonc'),
      'utf8',
    )
    expect(cfg.match(/"SPEAKER_COPY": "\w+"/g)).toEqual(
      Array(3).fill('"SPEAKER_COPY": "count"'),
    )
  })
})

describe('what is copied', () => {
  it('copies every field of the query to each organization', async () => {
    Object.assign(doc('s1'), {
      image: { asset: ref('img') },
      talkPhotosOptOut: true,
      socialTagOptOut: false,
    })
    docs.push({
      _id: 'img',
      _type: 'sanity.imageAsset',
      url: 'https://cdn.example.com/1.png',
    })
    await run()
    expect((await records())[0]).toEqual({
      org_id: 'org-a',
      speaker_id: 's1',
      name: 'Name s1',
      title: 'Title s1',
      bio: 'Bio s1',
      photo_url: 'https://cdn.example.com/1.png',
      slug: 'slug-s1',
      contact_email: 's1@example.com',
      links: '["https://example.com/s1"]',
      flags: '["local"]',
      basis: 'talk',
      added: 0,
      read_at: T0,
      updated_at: T0,
    })
    expect(await brief()).toEqual(BASE)
    // s3 has only signed in, so it has no row at all.
    expect(await people()).toEqual([
      {
        speaker_id: 's1',
        user_id: null,
        social_tag_opt_out: 0,
        talk_photos_opt_out: 1,
        erased_at: null,
        removed_at: null,
        read_at: T0,
      },
      expect.objectContaining({ speaker_id: 's2', talk_photos_opt_out: 0 }),
    ])
  })

  it('reads organizations, providers, knownEmails and grants: a placeholder is added', async () => {
    docs.push(
      placeholder('p1'),
      placeholder('p2', {
        knownEmails: ['p2@example.com'],
        ticketEmailGrants: [{ email: 'p2@example.com' }],
      }),
      speaker('p3', { providers: null, organizations: [ref('org-a')] }),
      speaker('p4', { knownEmails: null, organizations: [ref('org-a')] }),
    )
    await run()
    expect((await brief()).filter((r) => r.startsWith('p'))).toEqual([
      'p1 org-a added 1 Name p1',
      'p2 org-a added 1 Name p2',
    ])
  })

  it.each(['drafts.', 'versions.r1.'])(
    'leaves out %s copies of all three types',
    async (prefix) => {
      docs.push(
        speaker(`${prefix}s1`, { name: 'Unpublished' }),
        talk(`${prefix}t9`, 'ca', 's3'),
        conference(`${prefix}ca`, 'org-a', 's3'),
      )
      expect(await run()).toMatchObject({
        status: 'ok',
        checked: 3,
        detail: { unreadable: 0 },
      })
      expect(await brief()).toEqual(BASE)
    },
  )

  it('sees a new talk when the speaker document is unchanged', async () => {
    await run()
    docs.push(talk('t3', 'ca', 's3'))
    await run(1)
    expect(await brief()).toContain('s3 org-a talk 0 Name s3')
  })

  it('counts a changed record once and leaves the others', async () => {
    await run()
    doc('s2').bio = 'New bio'
    expect(await run(1)).toMatchObject({ affected: 1 })
    expect((await records()).map((r) => [r.bio, r.updated_at === T0])).toEqual([
      ['Bio s1', true],
      ['Bio s1', true],
      ['New bio', false],
    ])
    expect(await run(2)).toMatchObject({ affected: 0 })
  })

  it('writes a value that becomes empty', async () => {
    await run()
    doc('s2').title = null
    await run(1)
    expect((await records())[2].title).toBeNull()
  })

  it('writes the valid record beside a missing organization, and names the organization', async () => {
    docs.push(conference('cx', 'org-x'), talk('t3', 'cx', 's1', 's3'))
    expect(await run()).toMatchObject({
      status: 'drift',
      detail: { missingOrgs: ['org-x'] },
    })
    expect(await brief()).toEqual(BASE)
  })

  it('splits a large copy into several values', async () => {
    const bio = 'b'.repeat(150_000)
    for (let i = 0; i < 7; i++) {
      docs.push(speaker(`big${i}`, { bio }), talk(`tb${i}`, 'ca', `big${i}`))
    }
    const sizes: number[] = []
    const DB = new Proxy(db, {
      get: (t, p) =>
        p === 'prepare'
          ? (q: string) => {
              const statement = t.prepare(q)
              const bind = statement.bind.bind(statement)
              statement.bind = (...v) => {
                sizes.push(...v.map((x) => String(x).length))
                return bind(...v)
              }
              return statement
            }
          : Reflect.get(t, p).bind(t),
    })
    await run(0, 'write', DB)
    expect(
      await all("SELECT * FROM speaker_record WHERE bio LIKE 'bbb%'"),
    ).toHaveLength(7)
    expect(Math.max(...sizes)).toBeLessThan(410_000)
  })
})

describe('a run that must not write', () => {
  const stopped = async (reason: string, hours = 1) => {
    const before = await dump()
    expect(await run(hours)).toMatchObject({
      status: 'failed',
      ran_at: T0 + hours * HOUR,
      affected: null,
      detail: { mode: 'write', stopped: reason },
    })
    expect(await dump()).toBe(before)
  }
  beforeEach(async () => {
    await run()
    // A change that a run which went on would write.
    doc('s1').name = 'Changed'
  })

  it('stops on an HTTP error', async () => {
    vi.stubGlobal('fetch', async () => new Response('no', { status: 503 }))
    await stopped('sanity_read')
  })

  it('stops when the read takes too long', async () => {
    const signal = vi.spyOn(AbortSignal, 'timeout')
    signal.mockReturnValue(AbortSignal.abort())
    vi.stubGlobal('fetch', async (_: string, init: RequestInit) => {
      init.signal?.throwIfAborted()
      return Response.json({ result: null })
    })
    await stopped('sanity_read')
    expect(signal).toHaveBeenCalledWith(15_000)
  })

  it.each(['speakers', 'talks', 'conferences'])(
    'stops on no %s',
    async (type) => {
      answer = (r) => ({
        ...r,
        [type]: [],
        counts: { ...(r.counts as object), [type]: 0 },
      })
      await stopped('empty_read')
    },
  )

  it.each(['speakers', 'talks', 'conferences'])(
    'stops when the list of %s is shorter than its count',
    async (type) => {
      answer = (r) => ({ ...r, [type]: (r[type] as unknown[]).slice(0, -1) })
      await stopped('incomplete_read')
    },
  )

  it('stops when one document came twice and hides a missing one', async () => {
    answer = (r) => {
      const [a, , c] = r.speakers as unknown[]
      return { ...r, speakers: [a, a, c] }
    }
    await stopped('incomplete_read')
  })

  it('stops without its configuration', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(T0 + HOUR)
    await syncSpeakers({ SPEAKER_COPY: 'write', DB: db } as SpeakerSyncEnv)
    now.mockRestore()
    expect(await status()).toMatchObject({
      status: 'failed',
      detail: { stopped: 'missing_config' },
    })
  })

  it('removes five people and stops at six', async () => {
    const ids = [1, 2, 3, 4, 5, 6].map((i) => `x${i}`)
    for (const id of ids) docs.push(speaker(id), talk(`t-${id}`, 'ca', id))
    await run(1)
    const complete = docs
    docs = docs.filter((d) => !ids.includes(d._id))
    await stopped('too_many_removals', 2)
    docs = complete.filter((d) => !ids.slice(1).includes(d._id))
    expect(await run(3)).toMatchObject({ status: 'ok', detail: { removed: 5 } })
  })

  it('allows five percent of a large copy', async () => {
    const ids = Array.from({ length: 118 }, (_, i) => `x${i}`)
    for (const id of ids) docs.push(speaker(id), talk(`t-${id}`, 'ca', id))
    await run(1) // 120 stored: six may go, seven may not
    const complete = docs
    docs = docs.filter((d) => !ids.slice(0, 7).includes(d._id))
    await stopped('too_many_removals', 2)
    docs = complete.filter((d) => !ids.slice(0, 6).includes(d._id))
    expect(await run(3)).toMatchObject({ status: 'ok', detail: { removed: 6 } })
  })
})

const TEXT = {
  name: null,
  title: null,
  bio: null,
  photo_url: null,
  slug: null,
  contact_email: null,
  links: '[]',
  flags: '[]',
}
const link = async (id: string) => {
  await db
    .prepare(
      "INSERT INTO user (id, name, email, emailVerified) VALUES ('u1', 'u1', 'u1@example.com', 1)",
    )
    .run()
  await db
    .prepare("UPDATE speaker_person SET user_id = 'u1' WHERE speaker_id = ?1")
    .bind(id)
    .run()
}
const erase = (id: string) =>
  Object.assign(doc(id), {
    name: 'Deleted speaker',
    erasedAt: '2026-12-30T11:00:00Z',
  })

describe('erased', () => {
  it('clears the text in every organization and the link, and keeps talk_photos_opt_out', async () => {
    doc('s1').talkPhotosOptOut = true
    await run()
    await link('s1')
    erase('s1')
    expect(await run(1)).toMatchObject({ status: 'ok', detail: { erased: 1 } })
    expect((await records()).slice(0, 2)).toEqual([
      expect.objectContaining({ org_id: 'org-a', ...TEXT }),
      expect.objectContaining({ org_id: 'org-b', ...TEXT }),
    ])
    expect((await people())[0]).toEqual({
      speaker_id: 's1',
      user_id: null,
      social_tag_opt_out: 1,
      talk_photos_opt_out: 1,
      erased_at: Date.parse('2026-12-30T11:00:00Z'),
      removed_at: null,
      read_at: T0 + HOUR,
    })
  })

  it('is stored for a person who had no row', async () => {
    erase('s3')
    await run()
    expect((await people()).map((p) => [p.speaker_id, !!p.erased_at])).toEqual([
      ['s1', false],
      ['s2', false],
      ['s3', true],
    ])
  })

  it('is permanent, also when Sanity no longer says so or the document is gone', async () => {
    const original = structuredClone(docs)
    await run()
    erase('s1')
    await run(1)
    const before = [(await people())[0], (await records()).slice(0, 2)]
    docs = original
    await run(2)
    expect([(await people())[0], (await records()).slice(0, 2)]).toEqual(before)
    drop('s1')
    await run(3)
    expect([(await people())[0], (await records()).slice(0, 2)]).toEqual(before)
  })

  it('keeps the first erasure date', async () => {
    erase('s1')
    await run()
    const first = (await people())[0].erased_at
    doc('s1').erasedAt = '2026-12-30T20:00:00Z'
    await run(1)
    expect((await people())[0].erased_at).toBe(first)
  })

  it('clears text that is still stored for an erased person', async () => {
    await run()
    erase('s1')
    await run(1)
    await db.exec(
      "UPDATE speaker_record SET links = '[\"x\"]' WHERE speaker_id = 's1' AND org_id = 'org-a'",
    )
    await db.exec(
      "UPDATE speaker_record SET contact_email = 'x' WHERE speaker_id = 's1' AND org_id = 'org-b'",
    )
    await run(2)
    expect((await records()).slice(0, 2)).toEqual([
      expect.objectContaining(TEXT),
      expect.objectContaining(TEXT),
    ])
  })

  it('goes through when another person cannot be read', async () => {
    await run()
    erase('s1')
    doc('s2').knownEmails = [7]
    doc('s2').providers = null
    await run(1)
    expect((await records())[0]).toMatchObject(TEXT)
  })
})

describe('two runs at once', () => {
  /** The outer run reads first; `inner` happens before it writes. */
  const overlap = (inner: () => Promise<unknown>) => {
    duringRead = async () => {
      duringRead = async () => undefined
      await inner()
    }
    return run(1)
  }

  it('the older one does not bring erased text back', async () => {
    await run()
    await overlap(async () => {
      erase('s1')
      await run(2)
    })
    expect((await records()).slice(0, 2)).toEqual([
      expect.objectContaining(TEXT),
      expect.objectContaining(TEXT),
    ])
  })

  it('the older one does not overwrite newer values or opt-outs', async () => {
    await run()
    await overlap(async () => {
      Object.assign(doc('s1'), { name: 'Newer', talkPhotosOptOut: true })
      await run(2)
    })
    expect((await brief())[0]).toBe('s1 org-a talk 0 Newer')
    expect((await people())[0]).toMatchObject({
      talk_photos_opt_out: 1,
      read_at: T0 + 2 * HOUR,
    })
  })

  it('the older one does not restore an ended record or delete a new one', async () => {
    await run()
    await overlap(async () => {
      drop('t2')
      docs.push(talk('t3', 'ca', 's2'))
      await run(2)
    })
    expect(await brief()).toEqual([
      's1 org-a talk 0 Name s1',
      's2 org-a talk 0 Name s2',
      's2 org-b organizer 0 Name s2',
    ])
  })

  it('the older one does not remove a person the newer one saw', async () => {
    await run()
    const s2 = doc('s2')
    drop('s2')
    await overlap(async () => {
      docs.push(s2)
      await run(2)
    })
    expect((await people())[1]).toMatchObject({
      speaker_id: 's2',
      removed_at: null,
    })
    expect(await brief()).toEqual(BASE)
  })
})

it('a person erased between the read of D1 and the write is not marked removed', async () => {
  await run()
  drop('s1')
  let batches = 0
  const DB = watched(async () => {
    if (++batches === 2)
      await db.exec(
        "UPDATE speaker_person SET erased_at = 1 WHERE speaker_id = 's1'",
      )
  })
  await run(1, 'write', DB)
  expect((await people())[0]).toMatchObject({ erased_at: 1, removed_at: null })
  expect((await records())[0]).toMatchObject(TEXT)
})

describe('removed and returned', () => {
  it('clears a missing person and fills the rows again when the document returns', async () => {
    doc('s1').talkPhotosOptOut = true
    await run()
    await link('s1')
    const s1 = doc('s1')
    drop('s1')
    await run(1)
    expect((await people())[0]).toMatchObject({
      user_id: null,
      talk_photos_opt_out: 1,
      erased_at: null,
      removed_at: T0 + HOUR,
    })
    expect((await records()).slice(0, 2)).toEqual([
      expect.objectContaining(TEXT),
      expect.objectContaining(TEXT),
    ])
    expect((await run(2))!.detail.removed).toBe(0)
    docs.push(s1)
    await run(3)
    expect((await people())[0].removed_at).toBeNull()
    expect(await brief()).toEqual(BASE)
  })

  it('deletes only the record whose reason ended', async () => {
    await run()
    drop('t2')
    expect(await run(1)).toMatchObject({ affected: 1, detail: { ended: 1 } })
    expect(await brief()).toEqual([BASE[0], BASE[2]])
  })

  it('deletes the last record too, for a person who stays', async () => {
    await run()
    drop('t1')
    drop('t2')
    docs.push(talk('t4', 'ca', 's2'))
    await run(1)
    expect((await brief()).filter((r) => r.startsWith('s1'))).toEqual([])
  })
})

describe('added', () => {
  const signIn = (id: string) =>
    Object.assign(doc(id), {
      providers: ['github:9'],
      knownEmails: [`${id}@example.com`],
    })

  it('survives sign-in, a talk that comes and goes, and a removal', async () => {
    docs.push(placeholder('p1'), talk('t9', 'ca', 'p1'))
    await run()
    signIn('p1')
    await run(1)
    expect((await brief())[0]).toBe('p1 org-a talk 1 Name p1')
    drop('t9')
    await run(2)
    expect((await brief())[0]).toBe('p1 org-a added 1 Name p1')
    const p1 = doc('p1')
    drop('p1')
    await run(3)
    docs.push(p1)
    await run(4)
    expect((await brief())[0]).toBe('p1 org-a added 1 Name p1')
  })

  it('moves to the person who is left after a merge', async () => {
    docs.push(placeholder('p1'))
    await run()
    drop('p1')
    Object.assign(doc('s3'), {
      organizations: [ref('org-a')],
      mergedWith: [{ loserId: 'p1' }],
    })
    await run(1)
    await run(2)
    expect(await brief()).toEqual([
      'p1 org-a added 1 ',
      ...BASE,
      's3 org-a added 1 Name s3',
    ])
  })

  it('is never reset by a run that did not see it', async () => {
    await run()
    // Set after the run read the stored rows, before it writes.
    const DB = new Proxy(db, {
      get: (t, p) =>
        p === 'batch'
          ? async (s: D1PreparedStatement[]) => {
              if (s.length > 3)
                await t.exec(
                  "UPDATE speaker_record SET added = 1 WHERE speaker_id = 's1'",
                )
              return t.batch(s)
            }
          : Reflect.get(t, p).bind(t),
    })
    doc('s1').name = 'Changed'
    drop('t2')
    await run(1, 'write', DB)
    expect((await brief()).slice(0, 2)).toEqual([
      's1 org-a talk 1 Changed',
      's1 org-b talk 1 Name s1',
    ])
  })
})

describe('a document that cannot be mapped', () => {
  it('is skipped: the rest is copied, and the stored person is left alone', async () => {
    await run()
    Object.assign(doc('s2'), { providers: null, knownEmails: [7], name: 'X' })
    doc('s1').name = 'Changed'
    expect(await run(1)).toMatchObject({
      status: 'drift',
      detail: { unreadable: 1, removed: 0, ended: 0, changed: 2 },
    })
    expect(await brief()).toEqual([
      's1 org-a talk 0 Changed',
      's1 org-b talk 0 Changed',
      BASE[2],
    ])
    expect((await people())[1].removed_at).toBeNull()
  })

  it('does not include large ones: they are split over statements', async () => {
    for (const id of ['s1', 's2']) doc(id).bio = 'b'.repeat(250_000)
    const sizes: number[] = []
    const DB = watched((statements) => sizes.push(statements.length))
    const { detail } = (await run(0, 'write', DB))!
    expect(detail).toMatchObject({ unreadable: 0, changed: 3 })
    // The three reads. Then four fixed statements, and one for each record.
    expect(sizes).toEqual([3, 7])
  })

  it('includes one that is too large for the database', async () => {
    doc('s2').bio = 'b'.repeat(2_100_000)
    expect(await run()).toMatchObject({ status: 'drift' })
    expect(await brief()).toEqual(BASE.slice(0, 2))
  })
})

describe('the report', () => {
  it('holds the counts', async () => {
    doc('s2').slug = doc('s1').slug
    docs.push(placeholder('p1'))
    expect(await run()).toEqual({
      job: 'identity.speaker_copy',
      ran_at: T0,
      status: 'ok',
      checked: 4,
      affected: 4,
      granted: null,
      detail: {
        mode: 'write',
        stopped: null,
        basis: { talk: 2, organizer: 1, added: 1 },
        added: 1,
        shared: 1,
        withoutRecord: 1,
        erased: 0,
        removed: 0,
        changed: 4,
        ended: 0,
        unreadable: 0,
        missingOrgs: [],
        duplicateSlugs: 1,
      },
    })
  })

  it('and the logs hold no name, address or text, also when the database fails', async () => {
    docs.push(speaker('s4', { providers: null, knownEmails: [7] }))
    await run()
    const DB = new Proxy(db, {
      get: (t, p) =>
        p === 'batch'
          ? async () => {
              throw new Error('near "Name s1": s1@example.com')
            }
          : Reflect.get(t, p).bind(t),
    })
    const failed = await run(1, 'write', DB)
    expect(failed).toMatchObject({
      status: 'failed',
      detail: { stopped: 'error' },
    })
    expect(logs.map((l) => JSON.parse(l).event)).toEqual([
      'identity.speaker_copy.unreadable',
      'identity.speaker_copy.done',
      'identity.speaker_copy.failed',
    ])
    expect(JSON.parse(logs[0])).toMatchObject({ speakerId: 's4' })
    expect(JSON.stringify([logs, failed])).not.toMatch(
      /@|Name |Title |Bio |slug-|example\.com/,
    )
  })
})
