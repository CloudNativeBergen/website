// The speaker tables (#2022) against a real D1 (Miniflare) with the shipped
// migrations, and the Sanity -> row mapping.
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { Miniflare, convertV4MiniflareOptions } from 'miniflare'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mapSpeaker, type SanitySpeaker } from './speaker-records'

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
const all = async (q: string, ...v: unknown[]) =>
  (
    await d1
      .prepare(q)
      .bind(...v)
      .all()
  ).results

let n = 0
async function seed({ slug = 'kim' } = {}) {
  const id = `${++n}`
  const [user, org, speaker] = [`u-${id}`, `org-${id}`, `sp-${id}`]
  await run(
    'INSERT INTO user (id, name, email) VALUES (?1, ?1, ?1 || ?2)',
    user,
    '@example.com',
  )
  await run(
    'INSERT INTO organization (id, name, slug) VALUES (?1, ?1, ?1)',
    org,
  )
  await run(
    'INSERT INTO speaker_person (speaker_id, user_id, read_at) VALUES (?, ?, 1)',
    speaker,
    user,
  )
  await record(org, speaker, slug)
  return { user, org, speaker }
}
const record = (org: string, speaker: string, slug: string) =>
  run(
    "INSERT INTO speaker_record (org_id, speaker_id, slug, basis, read_at, updated_at) VALUES (?, ?, ?, 'talk', 1, 1)",
    org,
    speaker,
    slug,
  )
const link = (speaker: string) =>
  all('SELECT user_id FROM speaker_person WHERE speaker_id = ?', speaker)
const records = (speaker: string) =>
  all('SELECT org_id FROM speaker_record WHERE speaker_id = ?', speaker)

describe('migration 0014', () => {
  it('clears the link when the login is deleted, and keeps the rows', async () => {
    const { user, org, speaker } = await seed()
    await run('DELETE FROM user WHERE id = ?', user)
    expect(await link(speaker)).toEqual([{ user_id: null }])
    expect(await records(speaker)).toEqual([{ org_id: org }])
  })

  it("leaves the link in place when a last owner's deletion is refused", async () => {
    const { user, org, speaker } = await seed()
    await run(
      "INSERT INTO member (id, organizationId, userId, role) VALUES (?1, ?1, ?2, 'owner')",
      org,
      user,
    )
    await expect(run('DELETE FROM user WHERE id = ?', user)).rejects.toThrow(
      /LAST_OWNER/,
    )
    expect(await link(speaker)).toEqual([{ user_id: user }])
  })

  it('stores two people with the same slug in one organization', async () => {
    const a = await seed({ slug: 'same' })
    const b = await seed({ slug: 'same' })
    await record(a.org, b.speaker, 'same')
    expect(
      await all(
        "SELECT speaker_id FROM speaker_record WHERE org_id = ? AND slug = 'same' ORDER BY 1",
        a.org,
      ),
    ).toEqual(
      [a.speaker, b.speaker].sort().map((speaker_id) => ({ speaker_id })),
    )
  })

  it('removes records with their organization or their person', async () => {
    const a = await seed()
    await run('DELETE FROM organization WHERE id = ?', a.org)
    expect(await records(a.speaker)).toEqual([])
    const b = await seed()
    await run('DELETE FROM speaker_person WHERE speaker_id = ?', b.speaker)
    expect(await records(b.speaker)).toEqual([])
    await expect(record(b.org, 'nobody', 'x')).rejects.toThrow(/FOREIGN KEY/)
  })

  it('stores a record as not added unless told otherwise', async () => {
    const { speaker } = await seed()
    expect(
      await all(
        'SELECT added FROM speaker_record WHERE speaker_id = ?',
        speaker,
      ),
    ).toEqual([{ added: 0 }])
  })

  it('defaults both opt-outs to opted out', async () => {
    const { speaker } = await seed()
    expect(
      await all(
        'SELECT social_tag_opt_out, talk_photos_opt_out FROM speaker_person WHERE speaker_id = ?',
        speaker,
      ),
    ).toEqual([{ social_tag_opt_out: 1, talk_photos_opt_out: 1 }])
  })
})

const speaker = (over: Partial<SanitySpeaker> = {}): SanitySpeaker => ({
  _id: 'sp',
  name: 'Kim',
  title: 'Engineer',
  bio: 'One.\n\nTwo <b>as typed</b>. ',
  image: 'https://cdn.test/kim.png',
  slug: 'kim',
  email: 'kim@example.com',
  links: ['https://kim.test'],
  flags: ['local'],
  providers: ['github:1'],
  knownEmails: ['kim@example.com'],
  granted: null,
  organizations: ['o1'],
  socialTagOptOut: null,
  talkPhotosOptOut: null,
  erasedAt: null,
  talks: [],
  organizerOf: [],
  ...over,
})
/** As an organizer creates it: no provider, no known address. */
const placeholder = (over: Partial<SanitySpeaker> = {}) =>
  speaker({ providers: null, knownEmails: null, ...over })
const talk = (status: string | null, orgId = 'o1') => ({
  _id: 't',
  status,
  conferenceId: 'c',
  orgId,
})
const bases = (s: SanitySpeaker, addedIn?: string[]) =>
  mapSpeaker(s, addedIn).records.map((r) => [r.org_id, r.basis])

describe('mapSpeaker', () => {
  it('maps the profile to one record per related organization', () => {
    expect(
      mapSpeaker(
        speaker({
          talks: [talk('confirmed')],
          organizerOf: [{ conferenceId: 'c2', orgId: 'o2' }],
        }),
      ),
    ).toEqual({
      person: {
        speaker_id: 'sp',
        social_tag_opt_out: 0,
        talk_photos_opt_out: 0,
        erased_at: null,
      },
      records: (
        [
          ['o2', 'organizer'],
          ['o1', 'talk'],
        ] as const
      ).map(([org_id, basis]) => ({
        org_id,
        speaker_id: 'sp',
        name: 'Kim',
        title: 'Engineer',
        bio: 'One.\n\nTwo <b>as typed</b>. ',
        photo_url: 'https://cdn.test/kim.png',
        slug: 'kim',
        contact_email: 'kim@example.com',
        links: '["https://kim.test"]',
        flags: '["local"]',
        basis,
        added: 0,
      })),
    })
  })

  it('keeps a bio that is not a string whole', () => {
    const bio = [{ _type: 'block', children: [{ text: 'a', marks: ['em'] }] }]
    const [row] = mapSpeaker(
      speaker({ bio, talks: [talk('confirmed')] }),
    ).records
    expect(JSON.parse(row.bio!)).toEqual(bio)
  })

  it.each(['drafts.x', 'versions.r1.x'])('refuses the id %s', (id) => {
    const refused = [
      speaker({ _id: id }),
      speaker({ _id: id, erasedAt: '2026-01-01T00:00:00Z' }),
      speaker({ talks: [{ ...talk('confirmed'), _id: id }] }),
      speaker({ talks: [{ ...talk('confirmed'), conferenceId: id }] }),
      speaker({ talks: [talk('confirmed', id)] }),
      speaker({ organizerOf: [{ conferenceId: id, orgId: 'o1' }] }),
      speaker({ organizerOf: [{ conferenceId: 'c', orgId: id }] }),
      placeholder({ organizations: [id] }),
    ]
    for (const s of refused)
      expect(() => mapSpeaker(s)).toThrow('unpublished id')
  })

  it('maps an erased document to no text', () => {
    expect(
      mapSpeaker(
        speaker({
          name: 'Deleted speaker',
          erasedAt: '2026-01-02T03:04:05Z',
          talks: [talk('confirmed')],
          organizerOf: [{ conferenceId: 'c', orgId: 'o1' }],
        }),
        ['o1'],
      ),
    ).toEqual({
      person: {
        speaker_id: 'sp',
        social_tag_opt_out: 1,
        talk_photos_opt_out: 0,
        erased_at: Date.parse('2026-01-02T03:04:05Z'),
      },
      records: [],
    })
  })

  it('keeps the talk photos opt-out of an erased person', () => {
    expect(
      mapSpeaker(
        speaker({ erasedAt: '2026-01-02T03:04:05Z', talkPhotosOptOut: true }),
      ).person.talk_photos_opt_out,
    ).toBe(1)
  })

  it.each([
    [false, 0],
    [null, 0],
    [true, 1],
    [undefined, 1],
    ['false', 1],
  ])('maps the opt-out value %s to %i', (value, out) => {
    const v = value as boolean | null
    expect(
      mapSpeaker(speaker({ socialTagOptOut: v, talkPhotosOptOut: v })).person,
    ).toMatchObject({ social_tag_opt_out: out, talk_photos_opt_out: out })
  })

  it.each([
    ['signed in with a provider', {}],
    ['with only a known address', { providers: [] }],
    ['with only a provider', { knownEmails: [] }],
  ])('gives a person %s and nothing else no record', (_, over) => {
    expect(mapSpeaker(speaker(over)).records).toEqual([])
  })

  it('gives a placeholder an added record, also with a ticket address', () => {
    expect(bases(placeholder())).toEqual([['o1', 'added']])
    expect(
      bases(
        placeholder({
          knownEmails: ['Ticket@example.com'],
          granted: ['ticket@example.com'],
        }),
      ),
    ).toEqual([['o1', 'added']])
  })

  it('keeps added when a placeholder signs in', () => {
    const before = bases(placeholder())
    const after = bases(speaker(), ['o1'])
    expect(before).toEqual([['o1', 'added']])
    expect(after).toEqual(before)
  })

  it.each([
    ['talk', { talks: [talk('confirmed')] }],
    ['organizer', { organizerOf: [{ conferenceId: 'c', orgId: 'o1' }] }],
  ])(
    'still lists an added person after their %s relationship ends',
    (basis, over) => {
      const during = mapSpeaker(placeholder(over)).records
      expect(during).toMatchObject([{ org_id: 'o1', basis, added: 1 }])
      const addedIn = during.filter((r) => r.added).map((r) => r.org_id)
      expect(mapSpeaker(speaker(), addedIn).records).toMatchObject([
        { org_id: 'o1', basis: 'added', added: 1 },
      ])
    },
  )

  it('refuses a document whose erasedAt was not read', () => {
    expect(() => mapSpeaker(speaker({ erasedAt: undefined }))).toThrow(
      'erasedAt is missing',
    )
  })

  it.each(['', 'not a date', '1970-01-01T00:00:00Z'])(
    'stores the erasure date "%s" as a truthy erasure',
    (erasedAt) => {
      expect(mapSpeaker(speaker({ erasedAt })).person.erased_at).toBe(1)
    },
  )

  it.each(['', undefined, 7, { _ref: 'o1' }])('refuses the id %j', (value) => {
    const id = value as string
    const refused = [
      speaker({ _id: id }),
      placeholder({ organizations: [id] }),
      speaker({ talks: [{ ...talk('confirmed'), _id: id }] }),
      speaker({ organizerOf: [{ conferenceId: id, orgId: 'o1' }] }),
    ]
    for (const s of refused) expect(() => mapSpeaker(s)).toThrow('invalid id')
  })

  it('tolerates a null known address', () => {
    const knownEmails = [null] as unknown as string[]
    expect(bases(placeholder({ knownEmails }))).toEqual([['o1', 'added']])
  })

  it('ignores a draft talk in an unpublished conference', () => {
    const draft = {
      ...talk('draft'),
      _id: 'drafts.t',
      conferenceId: 'drafts.c',
      orgId: 'drafts.o',
    }
    expect(bases(speaker({ talks: [draft, talk('confirmed')] }))).toEqual([
      ['o1', 'talk'],
    ])
  })

  it('keeps only strings in links and flags', () => {
    const mixed = ['a', null, 1, {}] as unknown as string[]
    expect(
      mapSpeaker(
        speaker({ links: mixed, flags: mixed, talks: [talk('confirmed')] }),
      ).records,
    ).toMatchObject([{ links: '["a"]', flags: '["a"]' }])
  })

  it('prefers talk, then organizer, then added', () => {
    const organizerOf = [{ conferenceId: 'c', orgId: 'o1' }]
    expect(bases(placeholder({ organizerOf }), ['o1'])).toEqual([
      ['o1', 'organizer'],
    ])
    expect(
      bases(placeholder({ organizerOf, talks: [talk('submitted')] }), ['o1']),
    ).toEqual([['o1', 'talk']])
  })

  it.each([
    'submitted',
    'accepted',
    'waitlisted',
    'confirmed',
    'rejected',
    'withdrawn',
    'canceled',
  ])('counts a %s talk', (status) => {
    expect(bases(speaker({ talks: [talk(status)] }))).toEqual([['o1', 'talk']])
  })

  it.each(['draft', 'deleted', 'unknown', null])(
    'gives no relationship for a talk with status %s',
    (status) => {
      expect(bases(speaker({ talks: [talk(status)] }))).toEqual([])
    },
  )
})
