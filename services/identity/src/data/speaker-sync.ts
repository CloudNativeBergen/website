// The scheduled copy of speakers from Sanity to speaker_person and
// speaker_record (#2022). Nothing reads the two tables yet. Every run reads
// everything and compares values: a record also depends on talks and
// conferences, so a speaker's `_rev` says nothing about whether it is current.
//
// Two states, both without text: `erased_at` (Sanity says erased) is permanent,
// `removed_at` (the document is gone) ends when the document returns.

import { SPEAKER_IMAGE_URL } from '../../../../src/lib/speaker/image-groq'
import { groq, log, type SyncEnv } from './member-sync'
import { recordJobStatus } from './job-status'
import {
  mapSpeaker,
  type PersonRow,
  type RecordRow,
  type SanitySpeaker,
} from './speaker-records'

export interface SpeakerSyncEnv extends SyncEnv {
  /** `count` compares and reports, `write` also copies. Anything else is off. */
  SPEAKER_COPY?: string
}

export const SPEAKER_COPY_JOB = 'identity.speaker_copy'

const READ_TIMEOUT_MS = 15_000
/** D1 takes 2 MB per value; a character is at most 3 bytes of UTF-8. */
const MAX_CHUNK_CHARS = 400_000

const PUBLISHED = '!(_id in path("drafts.**")) && !(_id in path("versions.**"))'
const SPEAKER = `_type == "speaker" && ${PUBLISHED}`
const TALK = `_type == "talk" && ${PUBLISHED}`
const CONFERENCE = `_type == "conference" && ${PUBLISHED}`

// One request, so the counts and the lists describe the same moment.
const QUERY = `{
  "counts": {
    "speakers": count(*[${SPEAKER}]),
    "talks": count(*[${TALK}]),
    "conferences": count(*[${CONFERENCE}])
  },
  "speakers": *[${SPEAKER}]{
    _id, name, title, bio, "image": ${SPEAKER_IMAGE_URL}, "slug": slug.current,
    email, links, flags, providers, knownEmails,
    "granted": ticketEmailGrants[].email, "organizations": organizations[]._ref,
    socialTagOptOut, talkPhotosOptOut, erasedAt,
    "merged": mergedWith[].loserId
  },
  "talks": *[${TALK}]{
    _id, status, "conferenceId": conference._ref, "speakerIds": speakers[]._ref
  },
  "conferences": *[${CONFERENCE}]{
    _id, "orgId": organization._ref, "organizerIds": organizers[]._ref
  }
}`

interface Source {
  counts: Record<'speakers' | 'talks' | 'conferences', number>
  speakers: (Omit<SanitySpeaker, 'talks' | 'organizerOf'> & {
    /** Ids of the duplicates merged into this one. */
    merged: string[] | null
  })[]
  talks: {
    _id: string
    status: string | null
    conferenceId: string | null
    speakerIds: string[] | null
  }[]
  conferences: {
    _id: string
    orgId: string | null
    organizerIds: string[] | null
  }[]
}

/** Why a run stopped before it wrote anything. */
class Stop extends Error {}

async function readSource(env: SyncEnv): Promise<Source> {
  let s: Source
  try {
    s = await groq<Source>(env, QUERY, {}, AbortSignal.timeout(READ_TIMEOUT_MS))
  } catch {
    throw new Stop('sanity_read')
  }
  for (const type of ['speakers', 'talks', 'conferences'] as const) {
    // A token without access reads an empty dataset, not an error.
    if (!s?.[type]?.length) throw new Stop('empty_read')
    if (new Set(s[type].map((d) => d._id)).size !== s.counts?.[type])
      throw new Stop('incomplete_read')
  }
  return s
}

/** speaker id -> its talks and the conferences it organizes. */
function relations({ talks, conferences }: Source) {
  const orgOf = new Map(conferences.map((c) => [c._id, c.orgId]))
  const out = new Map<string, Pick<SanitySpeaker, 'talks' | 'organizerOf'>>()
  const of = (id: string) => {
    let r = out.get(id)
    if (!r) out.set(id, (r = { talks: [], organizerOf: [] }))
    return r
  }
  for (const { speakerIds, ...t } of talks)
    for (const id of speakerIds ?? [])
      of(id).talks.push({ ...t, orgId: orgOf.get(t.conferenceId!) ?? null })
  for (const c of conferences)
    for (const id of c.organizerIds ?? [])
      of(id).organizerOf.push({ conferenceId: c._id, orgId: c.orgId })
  return (id: string) => out.get(id) ?? { talks: [], organizerOf: [] }
}

const VALUES = [
  'name',
  'title',
  'bio',
  'photo_url',
  'slug',
  'contact_email',
  'links',
  'flags',
  'basis',
] as const
const columns = (table: string) => VALUES.map((c) => `${table}.${c}`).join(', ')

const PERSONS = `INSERT INTO speaker_person (speaker_id, social_tag_opt_out, talk_photos_opt_out, erased_at, read_at)
  SELECT value->>'speaker_id', value->>'social_tag_opt_out', value->>'talk_photos_opt_out', value->>'erased_at', ?2
  FROM json_each(?1) WHERE true
  ON CONFLICT (speaker_id) DO UPDATE SET
    social_tag_opt_out = excluded.social_tag_opt_out,
    talk_photos_opt_out = excluded.talk_photos_opt_out,
    erased_at = COALESCE(speaker_person.erased_at, excluded.erased_at),
    removed_at = NULL,
    user_id = CASE WHEN excluded.erased_at IS NULL THEN speaker_person.user_id END,
    read_at = excluded.read_at
  WHERE speaker_person.read_at <= excluded.read_at
    AND (speaker_person.erased_at IS NULL OR excluded.erased_at IS NOT NULL)`

const REMOVE = `UPDATE speaker_person SET removed_at = ?2, read_at = ?2, user_id = NULL
  WHERE speaker_id IN (SELECT value FROM json_each(?1))
    AND read_at <= ?2 AND erased_at IS NULL AND removed_at IS NULL`

// Looks at the stored state, not at this run's list, so text that is still
// there for any reason goes. The rows stay: they hold `added`.
const CLEAR = `UPDATE speaker_record SET name = NULL, title = NULL, bio = NULL, photo_url = NULL,
    slug = NULL, contact_email = NULL, links = '[]', flags = '[]', updated_at = ?1
  WHERE speaker_id IN (SELECT speaker_id FROM speaker_person WHERE erased_at IS NOT NULL OR removed_at IS NOT NULL)
    AND (COALESCE(name, title, bio, photo_url, slug, contact_email) IS NOT NULL OR links <> '[]' OR flags <> '[]')`

// PERSONS stamps read_at only on the rows it may write. So this is true only
// for a person this run owns: not erased, and not read later by another run.
const OWNED = (now: string) =>
  `p.read_at = ${now} AND p.erased_at IS NULL AND p.removed_at IS NULL`

/** Records whose reason has ended. ?1: every [org, speaker] that has one. */
const ended = (select: string, person: string) => `${select} WHERE added = 0
  AND (org_id, speaker_id) NOT IN (SELECT value->>0, value->>1 FROM json_each(?1))
  AND speaker_id IN (${person})`
const DELETE_ENDED = ended(
  'DELETE FROM speaker_record',
  `SELECT p.speaker_id FROM speaker_person p WHERE ${OWNED('?2')}`,
)
const COUNT_ENDED = ended(
  'SELECT COUNT(*) AS n FROM speaker_record',
  'SELECT value FROM json_each(?2)',
)

const RECORDS = `INSERT INTO speaker_record (org_id, speaker_id, ${VALUES.join(', ')}, added, read_at, updated_at)
  SELECT o.id, p.speaker_id, ${VALUES.map((c) => `value->>'${c}'`).join(', ')}, value->>'added', ?2, ?2
  FROM json_each(?1)
  JOIN organization o ON o.id = value->>'org_id'
  JOIN speaker_person p ON p.speaker_id = value->>'speaker_id' AND ${OWNED('?2')}
  WHERE true
  ON CONFLICT (org_id, speaker_id) DO UPDATE SET
    ${VALUES.map((c) => `${c} = excluded.${c}`).join(', ')},
    added = MAX(speaker_record.added, excluded.added),
    read_at = excluded.read_at, updated_at = excluded.updated_at
  WHERE (${columns('speaker_record')}) IS NOT (${columns('excluded')})
    OR excluded.added > speaker_record.added`

/** What RECORDS would write, for `count`. */
const COUNT_CHANGED = `SELECT COUNT(*) AS n FROM json_each(?1)
  JOIN organization o ON o.id = value->>'org_id'
  LEFT JOIN speaker_person p ON p.speaker_id = value->>'speaker_id'
  LEFT JOIN speaker_record r ON r.org_id = o.id AND r.speaker_id = value->>'speaker_id'
  WHERE p.erased_at IS NULL AND (r.speaker_id IS NULL
    OR (${columns('r')}) IS NOT (${VALUES.map((c) => `value->>'${c}'`).join(', ')})
    OR value->>'added' > r.added)`

/** JSON arrays of rows, each below D1's limit for one value. */
function chunks(rows: string[]) {
  const out: string[][] = []
  let size = Infinity
  for (const row of rows) {
    if (size + row.length > MAX_CHUNK_CHARS) {
      out.push([])
      size = 0
    }
    out.at(-1)!.push(row)
    size += row.length + 1
  }
  return out.map((c) => `[${c.join(',')}]`)
}

interface Report {
  mode: 'count' | 'write'
  /** Why the run stopped, or null. */
  stopped: string | null
  basis: Record<RecordRow['basis'], number>
  added: number
  /** People with a record in more than one organization. */
  shared: number
  /** People without a record: they have only signed in. Not copied. */
  withoutRecord: number
  erased: number
  removed: number
  /** Records inserted or updated, and records deleted. */
  changed: number
  ended: number
  unreadable: number
  missingOrgs: string[]
  /** Slugs that more than one person has in the same organization. */
  duplicateSlugs: number
}

/** Counts and ids only: the status row and the log never hold personal data. */
export async function syncSpeakers(env: SpeakerSyncEnv) {
  const mode = env.SPEAKER_COPY
  if (mode !== 'count' && mode !== 'write') {
    if (mode && mode !== 'off')
      log('warn', 'identity.speaker_copy.unknown_mode')
    return
  }
  // Before the read: the guards in SQL order runs by when they read Sanity.
  const readAt = Date.now()
  const report: Report = {
    mode,
    stopped: null,
    basis: { talk: 0, organizer: 0, added: 0 },
    added: 0,
    shared: 0,
    withoutRecord: 0,
    erased: 0,
    removed: 0,
    changed: 0,
    ended: 0,
    unreadable: 0,
    missingOrgs: [],
    duplicateSlugs: 0,
  }
  let checked: number | null = null
  try {
    if (
      !env.SANITY_API_TOKEN_READ ||
      !env.SANITY_PROJECT_ID ||
      !env.SANITY_DATASET
    )
      throw new Stop('missing_config')
    const source = await readSource(env)
    checked = source.speakers.length
    await copy(env.DB, source, readAt, report)
    log('log', 'identity.speaker_copy.done', { checked, ...report })
  } catch (e) {
    report.stopped = e instanceof Stop ? e.message : 'error'
    log('error', 'identity.speaker_copy.failed', {
      reason: report.stopped,
      // Name only: a database or JSON error message can quote the data.
      error: e instanceof Error ? e.name : 'unknown',
    })
  }
  const attention = report.unreadable > 0 || report.missingOrgs.length > 0
  await recordJobStatus(env.DB, {
    job: SPEAKER_COPY_JOB,
    ran_at: readAt,
    status: report.stopped ? 'failed' : attention ? 'drift' : 'ok',
    checked,
    // Unknown, not 0, for a run that stopped.
    affected: report.stopped ? null : report.changed + report.ended,
    granted: null,
    detail: JSON.stringify(
      report.stopped ? { mode, stopped: report.stopped } : report,
    ),
  })
}

async function copy(
  db: D1Database,
  source: Source,
  readAt: number,
  report: Report,
) {
  const [orgs, people, addedRows] = (await db.batch([
    db.prepare('SELECT id FROM organization'),
    db.prepare(
      'SELECT speaker_id, erased_at IS NULL AND removed_at IS NULL AS live FROM speaker_person',
    ),
    db.prepare('SELECT speaker_id, org_id FROM speaker_record WHERE added = 1'),
  ])) as [
    D1Result<{ id: string }>,
    D1Result<{ speaker_id: string; live: number }>,
    D1Result<{ speaker_id: string; org_id: string }>,
  ]
  const stored = new Set(people.results.map((p) => p.speaker_id))
  const addedIn = new Map<string, string[]>()
  for (const r of addedRows.results)
    addedIn.set(r.speaker_id, [...(addedIn.get(r.speaker_id) ?? []), r.org_id])

  // Every id that was read counts as present, also one that cannot be mapped.
  const present = new Set(source.speakers.map((s) => s._id))
  const live = people.results.filter((p) => p.live)
  const gone = live.map((p) => p.speaker_id).filter((id) => !present.has(id))
  if (gone.length > Math.max(5, live.length * 0.05))
    throw new Stop('too_many_removals')
  report.removed = gone.length

  const relationsOf = relations(source)
  const persons: PersonRow[] = []
  const rows: string[] = []
  const keys: [string, string][] = []
  const slugs = new Map<string, number>()
  const usedOrgs = new Set<string>()
  for (const { merged, ...s } of source.speakers) {
    let mapped: ReturnType<typeof mapSpeaker>
    let json: string[]
    try {
      mapped = mapSpeaker(
        { ...s, ...relationsOf(s._id) },
        // A merge deletes the duplicate; the person who is left keeps `added`.
        [s._id, ...(merged ?? [])].flatMap((id) => addedIn.get(id) ?? []),
      )
      json = mapped.records.map((r) => JSON.stringify(r))
      if (json.some((r) => r.length > MAX_CHUNK_CHARS))
        throw new Error('too large')
    } catch (e) {
      report.unreadable++
      log('warn', 'identity.speaker_copy.unreadable', {
        speakerId: s._id,
        error: e instanceof Error ? e.name : 'unknown',
      })
      continue
    }
    const { person, records } = mapped
    if (person.erased_at !== null) report.erased++
    else if (!records.length) {
      report.withoutRecord++
      if (!stored.has(s._id)) continue
    }
    persons.push(person)
    rows.push(...json)
    if (records.length > 1) report.shared++
    for (const r of records) {
      report.basis[r.basis]++
      report.added += r.added
      keys.push([r.org_id, r.speaker_id])
      usedOrgs.add(r.org_id)
      const slug = r.slug && `${r.org_id} ${r.slug}`
      if (slug) slugs.set(slug, (slugs.get(slug) ?? 0) + 1)
    }
  }
  const known = new Set(orgs.results.map((o) => o.id))
  report.missingOrgs = [...usedOrgs].filter((id) => !known.has(id)).sort()
  report.duplicateSlugs = [...slugs.values()].filter((n) => n > 1).length

  const allKeys = JSON.stringify(keys)
  const parts = chunks(rows)
  if (report.mode === 'count') {
    const mappedIds = JSON.stringify(
      persons.filter((p) => p.erased_at === null).map((p) => p.speaker_id),
    )
    const [end, ...changed] = await db.batch<{ n: number }>([
      db.prepare(COUNT_ENDED).bind(allKeys, mappedIds),
      ...parts.map((c) => db.prepare(COUNT_CHANGED).bind(c)),
    ])
    report.ended = end.results[0].n
    report.changed = changed.reduce((n, r) => n + r.results[0].n, 0)
    return
  }
  // One transaction, and the erased state goes first.
  const [, , , end, ...changed] = await db.batch([
    db.prepare(PERSONS).bind(JSON.stringify(persons), readAt),
    db.prepare(REMOVE).bind(JSON.stringify(gone), readAt),
    db.prepare(CLEAR).bind(readAt),
    db.prepare(DELETE_ENDED).bind(allKeys, readAt),
    ...parts.map((c) => db.prepare(RECORDS).bind(c, readAt)),
  ])
  report.ended = end.meta.changes
  report.changed = changed.reduce((n, r) => n + r.meta.changes, 0)
}
