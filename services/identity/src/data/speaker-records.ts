// A raw Sanity speaker -> one speaker_person row and its speaker_record rows
// (#2022, migrations/0014 and 0015). Pure: no query and no write. The writer adds
// user_id, removed_at, read_at and updated_at.

/** A talk in one of these has been submitted. Of the site's `Status`
 * (src/lib/proposal/types.ts) only `draft` and `deleted` are left out; a
 * proposal can only be deleted while it is a draft. */
const SUBMITTED = new Set([
  'submitted',
  'accepted',
  'waitlisted',
  'confirmed',
  'rejected',
  'withdrawn',
  'canceled',
])

/** Every field is projected, so an absent one is null as GROQ returns it. */
export interface SanitySpeaker {
  _id: string
  name: string | null
  title: string | null
  bio: unknown
  /** The URL as the site's SPEAKER_IMAGE_URL projects it. */
  image: string | null
  slug: string | null
  email: string | null
  links: string[] | null
  flags: string[] | null
  providers: string[] | null
  knownEmails: string[] | null
  /** `ticketEmailGrants[].email`: added by an organizer, not by sign-in. */
  granted: (string | null)[] | null
  /** `organizations[]._ref` */
  organizations: string[] | null
  socialTagOptOut: boolean | null
  talkPhotosOptOut: boolean | null
  erasedAt: string | null
  /** Talks that list this speaker. */
  talks: {
    _id: string
    status: string | null
    conferenceId: string | null
    orgId: string | null
  }[]
  /** Conferences that list this speaker in `organizers[]`. */
  organizerOf: { conferenceId: string; orgId: string | null }[]
}

export type Basis = 'talk' | 'organizer' | 'added'

export interface PersonRow {
  speaker_id: string
  social_tag_opt_out: 0 | 1
  talk_photos_opt_out: 0 | 1
  erased_at: number | null
}

export interface RecordRow {
  org_id: string
  speaker_id: string
  name: string | null
  title: string | null
  /** Plain text as stored. Anything else is kept whole, as JSON. */
  bio: string | null
  photo_url: string | null
  slug: string | null
  contact_email: string | null
  /** JSON array */
  links: string
  /** JSON array */
  flags: string
  basis: Basis
  /** An organizer added this person, whatever `basis` says now. */
  added: 0 | 1
}

/** Drafts and release versions are unpublished copies, never a person. */
function published(id: string): string {
  if (typeof id !== 'string' || !id) throw new Error('invalid id')
  if (/^(drafts|versions)\./.test(id)) throw new Error('unpublished id')
  return id
}

/** 0 only for a clear "no": false, or null because the field is not set. */
const optOut = (v: unknown) => (v === false || v === null ? 0 : 1)

const text = (v: unknown) => (typeof v === 'string' && v ? v : null)
const list = (v: unknown) =>
  JSON.stringify(Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [])

/** No provider and no address from sign-in: an organizer made this document. */
function neverSignedIn(s: SanitySpeaker) {
  const norm = (e: string) => e.trim().toLowerCase()
  const granted = new Set((s.granted ?? []).map((e) => e && norm(e)))
  return (
    (s.providers === null || s.providers?.length === 0) &&
    (s.knownEmails === null ||
      s.knownEmails?.every((e) => !e || granted.has(norm(e))) === true)
  )
}

/**
 * `addedIn`: the organizations whose stored record has `added` = 1. It is
 * kept, because a placeholder stops looking like one at first sign-in.
 */
export function mapSpeaker(
  s: SanitySpeaker,
  addedIn: readonly string[] = [],
): { person: PersonRow; records: RecordRow[] } {
  const speakerId = published(s._id)
  // Not projected is not "not erased", and an erasure cannot be undone.
  if (s.erasedAt === undefined) throw new Error('erasedAt is missing')
  const erased = s.erasedAt !== null
  const person: PersonRow = {
    speaker_id: speakerId,
    // Erasure unsets this one in Sanity, so its absence there says nothing.
    social_tag_opt_out: erased ? 1 : optOut(s.socialTagOptOut),
    talk_photos_opt_out: optOut(s.talkPhotosOptOut),
    // An unreadable date still means erased; 1 so that it is not falsy.
    erased_at: erased ? Date.parse(s.erasedAt!) || 1 : null,
  }
  if (erased) return { person, records: [] }

  // Weakest first, so a stronger basis overwrites it.
  const basis = new Map<string, Basis>()
  const set = (orgId: string | null, b: Basis) => {
    if (orgId !== null) basis.set(published(orgId), b)
  }
  const added = new Set([
    ...addedIn,
    ...(neverSignedIn(s) ? (s.organizations ?? []) : []),
  ])
  for (const orgId of added) set(orgId, 'added')
  for (const c of s.organizerOf) {
    published(c.conferenceId)
    set(c.orgId, 'organizer')
  }
  for (const t of s.talks) {
    // An ignored talk must not refuse the person for what it points at.
    if (!t.status || !SUBMITTED.has(t.status)) continue
    published(t._id)
    if (t.conferenceId !== null) published(t.conferenceId)
    set(t.orgId, 'talk')
  }

  const profile = {
    speaker_id: speakerId,
    name: text(s.name),
    title: text(s.title),
    bio:
      s.bio == null || typeof s.bio === 'string'
        ? text(s.bio)
        : JSON.stringify(s.bio),
    photo_url: text(s.image),
    slug: text(s.slug),
    contact_email: text(s.email),
    links: list(s.links),
    flags: list(s.flags),
  }
  return {
    person,
    records: [...basis].map(([org_id, b]) => ({
      org_id,
      ...profile,
      basis: b,
      added: added.has(org_id) ? 1 : 0,
    })),
  }
}
