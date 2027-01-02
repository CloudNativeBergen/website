// A speaker's own proposals (#2078): types, GROQ, the rules and the Sanity
// source. No tenancy import (bar the type-only `/notify` entry), so a site
// test can load it.
//
// AUTHORIZATION is the resource fact "this user is a speaker of this talk"
// (docs/AUTHORIZATION.md §3.3, phase 3b), checked in the query itself:
// `$speakerId in speakers[]._ref` sits next to the tenant predicate, so a
// foreign, another conference's or a nonexistent id all read as nothing and
// the caller gets one NOT_FOUND. `can()` does not exist in packages/tenancy
// yet; when it lands, `isSpeaker` below becomes its talk arm.
//
// The site's rules, mirrored (src/server/routers/proposal.ts update/action,
// src/server/proposalSubmission.ts, src/server/schemas/proposal.ts), with
// decision 9 on top: after acceptance only title and abstract, until the
// program is published.
import type { SanityClient } from '@sanity/client'
import type { NotificationEvent } from '@runkonf/tenancy/notify'
import {
  type Blocks,
  canonical,
  key,
  mergeText,
  paragraphs,
  readBlocks,
  toBlocks,
  toText,
} from './rich-text'
import { lateLinkAllows } from './late-link'
import { OPTIONS, type CfpTopic, type Tenant } from './source'

/** A committed change the site must act on (site-effects.ts). */
export interface SiteEffect {
  event: 'submitted' | 'withdrawn' | 'updated'
  proposalId: string
  /** The acting speaker's Sanity id, as stored on the talk. */
  actorSpeakerId: string
}
/** konf-identity `SpeakerLink`: safe match keys and the profile. */
export interface SpeakerLink {
  providers: string[]
  emails: string[]
  profile: {
    name: string
    bio: string
    links: string[]
    photoKey: string | null
  } | null
}
/** konf-conference `ProgramDate.cfpWindow`: null for no published conference. */
export interface CfpWindow {
  cfpStartDate: string | null
  cfpEndDate: string | null
  programDate: string | null
  startDate: string | null
}

export const STATUS = [
  'draft',
  'submitted',
  'accepted',
  'waitlisted',
  'confirmed',
  'rejected',
  'withdrawn',
  'canceled',
  // The site's Status.deleted: still listed to its speakers (getProposals has
  // no status filter), never counted, never editable.
  'deleted',
] as const
export type Status = (typeof STATUS)[number]

/**
 * A speaker on the talk as the site's speaker portal shows them
 * (src/lib/proposal/data/sanity.ts getProposal). The site shows every
 * speaker's email to the talk's other speakers (ProposalForm.tsx, the
 * speaker list; ProposalCoSpeaker.tsx), so it is visible here only to a
 * speaker of the same talk, which every read already requires.
 */
export interface MySpeaker {
  id: string
  name: string | null
  image: string | null
  slug: string | null
  email: string | null
  /** Shown next to every speaker (ProposalCoSpeaker.tsx speaker list). */
  title: string | null
  /**
   * The caller's OWN entry only: the editor renders bio, links and consent in
   * SpeakerDetailsForm for the signed-in speaker (resolveEditorSpeaker) and
   * never for a co-speaker, so they are null on everyone else's entry.
   */
  bio: string | null
  links: string[]
  consent: Consent | null
}
/** The consents SpeakerDetailsForm shows: each one's `granted`. */
export interface Consent {
  dataProcessing: boolean
  marketing: boolean
  publicProfile: boolean
  photography: boolean
}
export interface Attachment {
  key: string
  kind: 'file' | 'url'
  attachmentType: string | null
  title: string | null
  description: string | null
  filename: string | null
  url: string | null
  uploadedAt: string | null
  /** A file's Sanity asset id. The organizer queries never project it. */
  assetRef: string | null
}
export interface Invitation {
  id: string
  invitedEmail: string | null
  invitedName: string | null
  status: string
  expiresAt: string | null
  createdAt: string | null
  respondedAt: string | null
  /** ProposalCoSpeaker shows it on a declined invite. */
  declineReason: string | null
  /** ProposalCoSpeaker's reminder cooldown. */
  lastRemindedAt: string | null
}
export interface ScheduleInfo {
  date: string | null
  trackTitle: string | null
  startTime: string | null
  endTime: string | null
}
/** The speaker's own view: their text and status. No review, score or note. */
export interface MyProposal {
  id: string
  status: Status
  title: string | null
  abstract: string | null
  format: string | null
  level: string | null
  language: string | null
  audiences: string[]
  topicIds: string[]
  /** The ones of `topicIds` that exist and are not another organization's. */
  topics: CfpTopic[]
  outline: string | null
  prerequisites: string | null
  capacity: number | null
  speakers: MySpeaker[]
  description: Blocks | null
  tos: boolean
  withdrawnReason: string | null
  conference: { id: string }
  scheduleInfo: ScheduleInfo | null
  attachments: Attachment[]
  coSpeakerInvitations: Invitation[]
  createdAt: string | null
  updatedAt: string | null
}
export interface ProposalFields {
  title?: string | null
  abstract?: string | null
  /** Portable Text; validated and turned into `abstract` for the rules. */
  description?: unknown
  format?: string | null
  level?: string | null
  language?: string | null
  audiences?: string[] | null
  topicIds?: string[] | null
  outline?: string | null
  prerequisites?: string | null
  capacity?: number | null
  tos?: boolean | null
  /** Stored by the two creates only: `toDoc` ignores it. */
  utm?: Partial<Record<(typeof UTM_TAGS)[number], string | null>> | null
}
/** First-touch marketing tags, as the site's ProposalUtmSchema. */
const UTM_TAGS = ['source', 'medium', 'campaign', 'content'] as const
const MAX_UTM_TAG = 200

/** What a client can branch on (gateway INPUT_REASONS). */
export type Reason =
  | 'CFP_CLOSED'
  | 'LATE_LINK_INVALID'
  | 'LIMIT_REACHED'
  | 'FORMATS_NOT_ANNOUNCED'
  | 'PROPOSAL_CHANGED'

export class ProposalError extends Error {
  constructor(
    readonly code:
      | 'NOT_FOUND'
      | 'FORBIDDEN'
      | 'BAD_USER_INPUT'
      | 'CONFLICT'
      | 'SERVICE_UNAVAILABLE',
    message: string,
    readonly reason?: Reason,
  ) {
    super(message)
  }
}
const no = (code: ProposalError['code'], m: string): never => {
  throw new ProposalError(code, m)
}
const refuse = (reason: Reason, m: string): never => {
  throw new ProposalError('BAD_USER_INPUT', m, reason)
}
export const NOT_FOUND = 'Proposal not found'

// ---- the speaker link ------------------------------------------------------

// groq-global: a speaker document is not tenant-scoped; the match keys come
// from identity for the envelope's own user, never from the caller.
export const SPEAKERS_BY_KEYS = `*[_type == "speaker" && !(_id in path("drafts.**")) && !(_id in path("versions.**")) && !defined(erasedAt) && (count(providers[@ in $providers]) > 0 || count(knownEmails[lower(@) in $emails]) > 0)]{
      _id, email, providers, knownEmails, "granted": ticketEmailGrants[].email
    }`

export type Row = Record<string, unknown>
export const strs = (v: unknown) =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
const lower = (v: unknown) => strs(v).map((e) => e.trim().toLowerCase())

/**
 * The user's Sanity speaker, matched on the site's safe keys (#2094, #1914):
 * a linked provider account, or a login-verified `knownEmails` entry that an
 * organizer did not add off a ticket. The display email and slug never match.
 * More than one match is ambiguous and matches nothing (fail closed).
 */
export function pickSpeaker(rows: Row[], link: SpeakerLink): string | null {
  const providers = new Set(link.providers)
  const emails = new Set(link.emails)
  const hits = rows.filter((r) => {
    if (strs(r.providers).some((p) => providers.has(p))) return true
    const granted = new Set(lower(r.granted))
    return lower(r.knownEmails).some((e) => emails.has(e) && !granted.has(e))
  })
  return hits.length === 1 ? (hits[0]._id as string) : null
}

// ---- rules -----------------------------------------------------------------

const osloToday = (now: Date) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Oslo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now)

/** Both dates set and today inside them (Oslo days, inclusive). Unknown is closed. */
export const cfpOpen = (w: CfpWindow | null, now: Date) =>
  !!w?.cfpStartDate &&
  !!w.cfpEndDate &&
  osloToday(now) >= w.cfpStartDate &&
  osloToday(now) <= w.cfpEndDate

/** On or after programDate. A failed read (undefined) counts as published. */
export const programPublished = (w: CfpWindow | null | undefined, now: Date) =>
  w === undefined || (!!w?.programDate && osloToday(now) >= w.programDate)

/** Self-withdrawal closes 14 days before the event (#251). */
const withdrawalCutoff = (w: CfpWindow | null, now: Date) => {
  const start = w?.startDate ? new Date(w.startDate).getTime() : NaN
  return !Number.isNaN(start) && start - now.getTime() <= 14 * 864e5
}

/** The site's speaker transitions to withdrawn (state-machine.ts). */
const WITHDRAWABLE: Status[] = [
  'submitted',
  'accepted',
  'waitlisted',
  'confirmed',
]
const ACTIVE = (s: Status) =>
  !['draft', 'withdrawn', 'canceled', 'rejected', 'deleted'].includes(s)
const ACCEPTED: Status[] = ['accepted', 'confirmed']
const AFTER_ACCEPTANCE = new Set(['title', 'abstract', 'description'])
const TERMS = 'Terms of Service must be accepted'
const MAX_PROPOSALS = 3
const LIMIT = 'You have reached the maximum of 3 proposals per conference'
const CHANGED = 'The proposal changed; reload and retry'
const NOT_ANNOUNCED = 'This conference has not announced its session formats'
const NOT_OFFERED = 'This conference does not offer that session format'
const MAX_SPEAKER_CAPACITY = 200
const MAX_CAPACITY = 500

const values = (k: keyof typeof OPTIONS) => OPTIONS[k].map((o) => o.value)
const isWorkshop = (f: string | null | undefined) =>
  f === 'workshop_120' || f === 'workshop_240'

/**
 * ProposalInputSchema's strict rules (submitted proposals), plus
 * `assertSpeakerCapacity`. Messages are the site's; none echoes a value.
 */
export function validate(p: ProposalFields, storedCapacity?: number | null) {
  const bad = (m: string) => no('BAD_USER_INPUT', m)
  validateFields(p, storedCapacity)
  if (!p.title?.trim()) bad('Title is required')
  if (!p.abstract?.trim()) bad('Description cannot be empty')
  if (!p.language || !values('languages').includes(p.language))
    bad('Language must be specified')
  if (!p.format || !values('formats').includes(p.format))
    bad('Format must be specified')
  if (!p.level || !values('levels').includes(p.level))
    bad('Level must be specified')
  const aud = values('audiences')
  if (!p.audiences?.length || !p.audiences.every((a) => aud.includes(a)))
    bad('At least one audience must be specified')
  if (!p.topicIds?.length) bad('At least one topic is required')
  if (p.tos !== true) bad(TERMS)
  if (p.prerequisites?.trim() && !isWorkshop(p.format))
    bad('Prerequisites are only allowed for workshop formats')
}

/**
 * Checks that hold for drafts too (the site's draft schema keeps the enums,
 * the capacity bounds and the speaker capacity): any field that is set.
 */
export function validateFields(
  p: ProposalFields,
  storedCapacity?: number | null,
) {
  const bad = (m: string) => no('BAD_USER_INPUT', m)
  if (p.title != null && !p.title.trim()) bad('Title is required')
  for (const [k, list, m] of [
    ['language', 'languages', 'Language must be specified'],
    ['format', 'formats', 'Format must be specified'],
    ['level', 'levels', 'Level must be specified'],
  ] as const)
    if (p[k] != null && !values(list).includes(p[k]!)) bad(m)
  const aud = values('audiences')
  if (p.audiences && !p.audiences.every((a) => aud.includes(a)))
    bad('At least one audience must be specified')
  const c = p.capacity
  if (c != null) {
    if (!Number.isInteger(c) || c < 1 || c > MAX_CAPACITY)
      bad(`Capacity must be a whole number from 1 to ${MAX_CAPACITY}`)
    if (c > MAX_SPEAKER_CAPACITY && c !== storedCapacity)
      bad(
        `Capacity cannot exceed ${MAX_SPEAKER_CAPACITY} participants. Ask the organizers for more.`,
      )
  }
  for (const k of ['title', 'outline', 'prerequisites'] as const)
    if ((p[k]?.length ?? 0) > 2000) bad(`${k} is too long`)
}

// ---- Portable Text ---------------------------------------------------------

// The site's proposal editor schema (src/components/PortableTextEditor.tsx):
// these styles, lists, decorators and a link annotation, nothing else.
const STYLES = new Set(['normal', 'h1', 'h2', 'h3'])
const LISTS = new Set(['bullet', 'number'])
const DECORATORS = new Set(['strong', 'em', 'underline'])
const MAX_BLOCKS = 200
const MAX_JSON = 50_000
const MAX_TEXT = 10_000
/** Only a changed text is measured: the site and Studio store longer ones. */
const checkLength = (text: string | null) => {
  if ((text?.length ?? 0) > MAX_TEXT)
    no('BAD_USER_INPUT', 'Description is too long')
}
export const isObj = (v: unknown): v is Row =>
  typeof v === 'object' && v !== null && !Array.isArray(v)
const keyOf = (v: unknown) =>
  typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v) ? v : key()

/** What can be refused without the stored blocks: shape and link hrefs. */
function checkBlocks(v: unknown): Blocks {
  const bad = (m: string) => no('BAD_USER_INPUT', `Description: ${m}`)
  if (!Array.isArray(v)) return bad('must be a list of blocks')
  if (!v.every(isObj)) bad('only text blocks')
  // A block that reading would alter was never served, so it is not stored.
  if (readBlocks(v)!.some((b, i) => b !== v[i]))
    bad('links must be http(s), mailto, tel or a path')
  return v
}

/**
 * Validates Portable Text from a caller and rebuilds it from allowed parts
 * only: unknown keys are dropped, an unknown block type, style, list, mark
 * or link scheme is refused, and so is one that is too large.
 * A block equal to one the API served (`cur`) is no change, so what is stored
 * stays: also a style this refuses, or a link address that was not served.
 */
function toPortableText(v: unknown, cur?: StoredText): Blocks {
  const bad = (m: string) => no('BAD_USER_INPUT', `Description: ${m}`)
  const sent = checkBlocks(v)
  if (sent.length > MAX_BLOCKS) bad('too many blocks')
  if (JSON.stringify(sent).length > MAX_JSON) bad('too large')
  // A list each: blocks that differ only in a link not served look the same.
  const kept = new Map<string, Blocks>()
  cur?.description?.forEach((b, i) => {
    const k = canonical(b)
    kept.set(k, [...(kept.get(k) ?? []), cur.storedBlocks[i]])
  })
  const used = new Set<unknown>()
  const blocks = sent.map((b) => {
    const same = kept.get(canonical(b))
    // Sent more often than it is stored: the extra ones are as served.
    if (same) return same.shift() ?? b
    if (b._type !== 'block') return bad('only text blocks')
    const style = b.style ?? 'normal'
    if (typeof style !== 'string' || !STYLES.has(style)) bad('style')
    if (b.listItem != null && !LISTS.has(b.listItem as string)) bad('list')
    if (
      b.level != null &&
      !(
        Number.isInteger(b.level) &&
        (b.level as number) >= 1 &&
        (b.level as number) <= 5
      )
    )
      bad('list level')
    const markDefs = (b.markDefs ?? []) as unknown
    if (!Array.isArray(markDefs)) return bad('markDefs')
    const defs = markDefs.map((d) => {
      if (!isObj(d) || d._type !== 'link' || typeof d._key !== 'string')
        return bad('only link annotations')
      // Its scheme passed in checkBlocks.
      if (String(d.href).length > 2000) bad('link too long')
      return { _type: 'link', _key: d._key, href: d.href }
    })
    const defKeys = new Set(defs.map((d) => d._key))
    if (!Array.isArray(b.children) || !b.children.length) return bad('children')
    const children = b.children.map((c: unknown) => {
      if (!isObj(c) || c._type !== 'span' || typeof c.text !== 'string')
        return bad('only text spans')
      const marks = (c.marks ?? []) as unknown
      if (
        !Array.isArray(marks) ||
        !marks.every(
          (m) => typeof m === 'string' && (DECORATORS.has(m) || defKeys.has(m)),
        )
      )
        bad('marks')
      return { _type: 'span', _key: keyOf(c._key), text: c.text, marks }
    })
    return {
      _type: 'block',
      _key: keyOf(b._key),
      style,
      markDefs: defs,
      children,
      ...(b.listItem != null && { listItem: b.listItem, level: b.level ?? 1 }),
    }
  })
  // The same block sent twice: each needs its own key.
  return blocks.map((b: Row) => {
    if (used.has(b._key)) return { ...b, _key: key() }
    used.add(b._key)
    return b
  })
}

/** The checks on an edit that need nothing stored, so they run before a read. */
function checkInput(p: ProposalFields) {
  if (p.description != null && p.abstract != null)
    no('BAD_USER_INPUT', 'Send description or abstract, not both')
  if (p.description != null) checkBlocks(p.description)
  // The one rule that needs the stored capacity passes here and runs later.
  validateFields(p, p.capacity)
}

/**
 * Resolves `description` (Portable Text) or `abstract` (plain text) to the
 * blocks to write and the text the rules judge; both is an error. On an edit
 * (`cur`), text that equals what the client read is no change and is left out,
 * whatever its size. `mergeAbstract` puts an edited `abstract` into the stored
 * blocks (#2120).
 */
function withDescription(
  { description, abstract, ...rest }: ProposalFields,
  cur?: StoredText,
): ProposalFields {
  const stored = cur?.description
  if (description != null && abstract != null)
    no('BAD_USER_INPUT', 'Send description or abstract, not both')
  if (description != null) {
    if (stored && canonical(description) === canonical(stored)) return rest
    const blocks = toPortableText(description, cur)
    const text = toText(blocks) ?? ''
    checkLength(text)
    return { ...rest, description: blocks, abstract: text }
  }
  if (abstract === undefined) return rest
  const sent = stored && paragraphs(abstract ?? '').join('\n\n')
  if (sent && sent === paragraphs(toText(stored) ?? '').join('\n\n'))
    return rest
  checkLength(abstract)
  return { ...rest, abstract }
}

/** Turns an edited `abstract` into the stored blocks with that text. */
function mergeAbstract(input: ProposalFields, cur: StoredText) {
  if (input.abstract == null || input.description || !cur.description) return
  // The merge would be slow, and plain paragraphs would drop the formatting.
  if (JSON.stringify(cur.description).length > MAX_JSON)
    no(
      'BAD_USER_INPUT',
      'The stored description is too large to edit as plain text; send description instead of abstract',
    )
  // The merge passes an unchanged block through as the same object.
  const kept = new Map(
    cur.description.map((b, i) => [b, cur.storedBlocks[i]] as const),
  )
  input.description = mergeText(cur.description, input.abstract).map(
    (b) => kept.get(b) ?? b,
  )
}

// ---- Sanity ----------------------------------------------------------------

// The site's read models, copied verbatim (a service cannot import src/):
// src/lib/speaker/image-groq.ts SPEAKER_IMAGE_URL, and from
// src/lib/proposal/data/sanity.ts COSPEAKER_INVITATIONS_PROJECTION and
// SCHEDULE_INFO_PROJECTION.
export const SPEAKER_IMAGE_URL = `coalesce(
  image.asset->url + select(
    defined(image.crop) || defined(image.hotspot) =>
      "?rect=" + string(round(coalesce(image.crop.left, 0) * image.asset->metadata.dimensions.width))
      + "," + string(round(coalesce(image.crop.top, 0) * image.asset->metadata.dimensions.height))
      + "," + string(round((1 - coalesce(image.crop.left, 0) - coalesce(image.crop.right, 0)) * image.asset->metadata.dimensions.width))
      + "," + string(round((1 - coalesce(image.crop.top, 0) - coalesce(image.crop.bottom, 0)) * image.asset->metadata.dimensions.height))
      + "&fp-x=" + string(coalesce(image.hotspot.x, 0.5))
      + "&fp-y=" + string(coalesce(image.hotspot.y, 0.5)),
    ""
  ),
  imageURL
)`
// groq-global-scoped: parent-keyed — `proposal._ref == ^._id` bounds the read
// to invitations of the enclosing talk, which is tenant- and speaker-scoped.
const INVITATIONS = `"coSpeakerInvitations": *[_type == "coSpeakerInvitation" && proposal._ref == ^._id]{
        _id, invitedEmail, invitedName, status, expiresAt, createdAt, respondedAt, declineReason, lastRemindedAt
      }`
// groq-global-scoped: parent-correlated — `conference._ref == ^.conference._ref`
// binds the schedule read to the enclosing, already scoped talk's conference.
const SCHEDULE_INFO = `"scheduleInfo": select(
        (status == "accepted" || status == "confirmed") => {
          "talkId": _id,
          "schedule": *[_type == "schedule" && conference._ref == ^.conference._ref && (status == "official" || !defined(status)) && ^._id in tracks[].talks[].talk._ref] | order(date asc) [0]
        } {
          "date": schedule.date,
          "trackTitle": schedule.tracks[^.talkId in talks[].talk._ref][0].trackTitle,
          "timeSlot": schedule.tracks[^.talkId in talks[].talk._ref][0].talks[talk._ref == ^.talkId][0]{ startTime, endTime }
        }
      )`
const FIELDS = `_id, _rev, _createdAt, _updatedAt, status, title, description, format, level, language, audiences,
      "topicIds": topics[]._ref, outline, prerequisites, capacity,
      "topics": topics[!defined(@->organization) || @->organization._ref == $orgId]->{ _id, title, description, color },
      tos, withdrawnReason, "conferenceId": conference._ref,
      "speakers": speakers[]->{ _id, name, email, title, bio, links, consent, "slug": slug.current, "image": ${SPEAKER_IMAGE_URL} },
      "attachments": attachments[]{ _key, _type, attachmentType, title, description, filename, url, uploadedAt, "fileUrl": file.asset->url, "assetRef": file.asset->_id },
      ${INVITATIONS},
      ${SCHEDULE_INFO}`
// Every root filter carries the tenant AND the speaker predicate literally.
// Studio's own copies of a talk are never a proposal.
export const MINE = `*[_type == "talk" && !(_id in path("drafts.**")) && !(_id in path("versions.**")) && conference._ref == $conferenceId && conference->organization._ref == $orgId && $speakerId in speakers[]._ref] | order(_updatedAt desc){
      ${FIELDS}
    }`
// The seats a capacity change may not go below (the site's changeCapacity).
export const SEATS_TAKEN = `count(*[_type == "workshopSignup" && workshop._ref == $id && conference._ref == $conferenceId && status == "confirmed" && !(_id in path("drafts.**"))])`
export const ONE = `*[_type == "talk" && _id == $id && !(_id in path("drafts.**")) && !(_id in path("versions.**")) && conference._ref == $conferenceId && conference->organization._ref == $orgId && $speakerId in speakers[]._ref][0]{
      ${FIELDS}
    }`
export const CONFERENCE_CFP = `*[_type == "conference" && _id == $conferenceId && organization._ref == $orgId][0]{
      formats, "topicIds": topics[]._ref
    }`

const ref = (id: string) => ({ _type: 'reference', _ref: id, _key: key() })

export const s = (v: unknown) => (typeof v === 'string' && v.trim()) || null
interface Stored extends MyProposal {
  rev: string
  /** The stored status is `draft` or missing; `status` also shows an unknown one as draft. */
  isDraft: boolean
  /** `description` before `readBlocks`, block for block. Never served. */
  storedBlocks: Blocks
}
type StoredText = Pick<Stored, 'description' | 'storedBlocks'>
export const rows = (v: unknown) =>
  (Array.isArray(v) ? (v as Row[]) : []).filter(isObj)
/** The site applies expiry on read (effectiveInvitationStatus). */
const invitationStatus = (i: Row, now: Date) =>
  i.status === 'pending' &&
  typeof i.expiresAt === 'string' &&
  new Date(i.expiresAt) < now
    ? 'expired'
    : (s(i.status) ?? 'pending')
const schedule = (v: unknown): ScheduleInfo | null => {
  if (!isObj(v) || !v.date) return null
  const slot = isObj(v.timeSlot) ? v.timeSlot : {}
  return {
    date: s(v.date),
    trackTitle: s(v.trackTitle),
    startTime: s(slot.startTime),
    endTime: s(slot.endTime),
  }
}
const granted = (c: Row, k: string) =>
  isObj(c[k]) && (c[k] as Row).granted === true
const consent = (v: unknown): Consent => {
  const c = isObj(v) ? v : {}
  return {
    dataProcessing: granted(c, 'dataProcessing'),
    marketing: granted(c, 'marketing'),
    publicProfile: granted(c, 'publicProfile'),
    photography: granted(c, 'photography'),
  }
}
export const toAttachments = (v: unknown): Attachment[] =>
  rows(v).map((a) => ({
    key: String(a._key ?? ''),
    kind: a._type === 'urlAttachment' ? 'url' : 'file',
    attachmentType: s(a.attachmentType),
    title: s(a.title),
    description: s(a.description),
    filename: s(a.filename),
    url: s(a.url) ?? s(a.fileUrl),
    uploadedAt: s(a.uploadedAt),
    assetRef: s(a.assetRef),
  }))
export const toTopics = (v: unknown): CfpTopic[] =>
  rows(v).map((t) => ({
    id: String(t._id),
    title: s(t.title),
    description: s(t.description),
    color: s(t.color),
  }))
export const toInvitations = (v: unknown, now: Date): Invitation[] =>
  rows(v).map((i) => ({
    id: String(i._id),
    invitedEmail: s(i.invitedEmail),
    invitedName: s(i.invitedName),
    status: invitationStatus(i, now),
    expiresAt: s(i.expiresAt),
    createdAt: s(i.createdAt),
    respondedAt: s(i.respondedAt),
    declineReason: s(i.declineReason),
    lastRemindedAt: s(i.lastRemindedAt),
  }))
// Allowlist mapping: nothing Sanity returns beyond these reaches the schema.
const toProposal = (r: Row, speakerId: string, now: Date): Stored => {
  const people = rows(r.speakers).filter((p) => p._id)
  // PII: emails only to a speaker of this talk (the query already requires
  // it; this holds if a read ever drops that predicate).
  const onTalk = people.some((p) => p._id === speakerId)
  return {
    id: r._id as string,
    rev: r._rev as string,
    isDraft: r.status == null || r.status === 'draft',
    status: (STATUS as readonly string[]).includes(r.status as string)
      ? (r.status as Status)
      : 'draft',
    title: s(r.title),
    abstract: toText(r.description),
    format: s(r.format),
    level: s(r.level),
    language: s(r.language),
    audiences: strs(r.audiences),
    topicIds: strs(r.topicIds),
    topics: toTopics(r.topics),
    outline: s(r.outline),
    prerequisites: s(r.prerequisites),
    capacity: typeof r.capacity === 'number' ? r.capacity : null,
    speakers: people.map((p) => ({
      id: p._id as string,
      name: s(p.name),
      image: s(p.image),
      slug: s(p.slug),
      email: onTalk ? s(p.email) : null,
      title: s(p.title),
      // PII: the caller's own profile fields, never a co-speaker's.
      ...(p._id === speakerId
        ? { bio: s(p.bio), links: strs(p.links), consent: consent(p.consent) }
        : { bio: null, links: [], consent: null }),
    })),
    description: readBlocks(r.description),
    storedBlocks: rows(r.description),
    tos: r.tos === true,
    withdrawnReason: s(r.withdrawnReason),
    conference: { id: r.conferenceId as string },
    scheduleInfo: schedule(r.scheduleInfo),
    attachments: toAttachments(r.attachments),
    coSpeakerInvitations: toInvitations(r.coSpeakerInvitations, now),
    createdAt: s(r._createdAt),
    updatedAt: s(r._updatedAt),
  }
}
/** A sent value holds what `toProposal` read: blank is absent, a list is a set. */
const same = (sent: unknown, stored: unknown) => {
  const set = (v: unknown) => canonical([...new Set(strs(v))].sort())
  if (Array.isArray(stored)) return set(sent) === set(stored)
  return (typeof sent === 'string' ? s(sent) : sent) === stored
}
const strip = (p: Stored): MyProposal => {
  const { rev, isDraft, storedBlocks, ...rest } = p
  void rev
  void isDraft
  void storedBlocks
  return rest
}

/** The Sanity writes cfp makes; a test backs it with an in-memory dataset. */
export type Writer = Pick<SanityClient, 'fetch' | 'create' | 'patch'>

/** The Sanity document fields a write sets, from API fields. */
function toDoc(p: ProposalFields) {
  const doc: Row = {}
  const set = (k: string, v: unknown) => {
    if (v !== undefined) doc[k] = v
  }
  set('title', p.title?.trim())
  if (Array.isArray(p.description)) doc.description = p.description
  else if (p.abstract != null) doc.description = toBlocks(p.abstract)
  set('format', p.format)
  set('level', p.level)
  set('language', p.language)
  set('audiences', p.audiences ?? undefined)
  if (p.topicIds) doc.topics = p.topicIds.map(ref)
  set('outline', p.outline)
  set('prerequisites', p.prerequisites)
  set('capacity', p.capacity)
  set('tos', p.tos ?? undefined)
  return doc
}

/** A tag the site would drop is dropped here too: never an error. */
function utmDoc(utm: ProposalFields['utm']): Row {
  const tags = UTM_TAGS.flatMap((k) => {
    const v = utm?.[k]?.trim()
    return v && v.length <= MAX_UTM_TAG ? [[k, v]] : []
  })
  return tags.length ? { utm: Object.fromEntries(tags) } : {}
}

export interface Who extends Tenant {
  speakerId: string
}

export class MyProposals {
  constructor(
    private readonly sanity: Writer,
    private readonly window: () => Promise<CfpWindow | null>,
    private readonly now: () => Date = () => new Date(),
    /** False until the Worker has SANITY_API_TOKEN_WRITE: reads work, writes refuse. */
    private readonly writable = true,
    /** konf-notifications, after commit (epic #2215). Never throws (index.ts `notify`). */
    private readonly notify: (e: NotificationEvent) => void = () => {},
    /** LATE_SUBMISSION_KEY; without it no late link is accepted. */
    private readonly lateKey?: string,
    /** The site, after commit (#2302). Never throws (site-effects.ts). */
    private readonly siteEffects: (e: SiteEffect) => void = () => {},
  ) {}

  private assertWritable() {
    if (!this.writable)
      no('SERVICE_UNAVAILABLE', 'Proposal changes are not enabled yet')
  }

  /**
   * First in every write: the CFP window, refusing an edition that is not
   * published (null). A published edition with a closed CFP has a window.
   */
  private async published(): Promise<CfpWindow> {
    return (
      (await this.window()) ??
      no('FORBIDDEN', 'This conference is not published')
    )
  }

  private conference(w: Who) {
    return this.sanity.fetch<Row | null>(CONFERENCE_CFP, { ...w })
  }

  private async atLimit(w: Who) {
    const mine = await this.list(w)
    return mine.filter((p) => ACTIVE(p.status)).length >= MAX_PROPOSALS
  }

  /** ifRevisionId: a change between the rule check and the write fails. */
  private save(id: string, rev: string, doc: Row, changed: () => never) {
    return this.sanity
      .patch(id)
      .set(doc)
      .ifRevisionId(rev)
      .commit()
      .catch((e: unknown) => {
        if ((e as { statusCode?: number } | null)?.statusCode === 409) changed()
        throw e
      })
  }

  private async checkSeats(w: Who, cur: Stored, capacity?: number | null) {
    if (capacity == null || capacity === cur.capacity) return
    const taken = await this.sanity.fetch<number>(SEATS_TAKEN, {
      ...w,
      id: cur.id,
    })
    if (capacity < taken)
      no(
        'CONFLICT',
        `Cannot reduce capacity below current signup count (${taken})`,
      )
  }

  private async load(w: Who, id: string) {
    const r = await this.sanity.fetch<Row | null>(ONE, { ...w, id })
    return r?._id
      ? toProposal(r, w.speakerId, this.now())
      : no('NOT_FOUND', NOT_FOUND)
  }

  async list(w: Who) {
    const rows = await this.sanity.fetch<Row[]>(MINE, { ...w })
    return (rows ?? [])
      .filter((r) => r?._id)
      .map((r) => strip(toProposal(r, w.speakerId, this.now())))
  }

  async get(w: Who, id: string) {
    return strip(await this.load(w, id))
  }

  async submit(w: Who, raw: ProposalFields, link: SpeakerLink) {
    this.assertWritable()
    const win = await this.published()
    const input = withDescription(raw)
    if (!cfpOpen(win, this.now()))
      no('FORBIDDEN', 'The Call for Papers is closed')
    const conf = await this.conference(w)
    const formats = strs(conf?.formats)
    if (!formats.length) refuse('FORMATS_NOT_ANNOUNCED', NOT_ANNOUNCED)
    validate(input)
    if (!formats.includes(input.format!)) no('BAD_USER_INPUT', NOT_OFFERED)
    const offered = new Set(strs(conf?.topicIds))
    if (!input.topicIds!.every((t) => offered.has(t)))
      no('BAD_USER_INPUT', 'Invalid topic reference')
    if (await this.atLimit(w)) no('FORBIDDEN', LIMIT)
    const created = await this.sanity.create({
      _type: 'talk',
      _id: crypto.randomUUID(),
      ...toDoc(input),
      ...utmDoc(input.utm),
      status: 'submitted',
      speakers: [ref(w.speakerId)],
      conference: { _type: 'reference', _ref: w.conferenceId },
      ...this.snapshot(w, link),
    })
    this.notify({
      type: 'proposal.submitted',
      id: `proposal.submitted:${created._id}`,
      orgId: w.orgId,
      conferenceId: w.conferenceId,
      proposalId: created._id,
      actorSpeakerId: w.speakerId,
    })
    this.siteEffects({
      event: 'submitted',
      proposalId: created._id,
      actorSpeakerId: w.speakerId,
    })
    return this.get(w, created._id)
  }

  /**
   * #2022: the conference keeps what the profile said at submission and
   * never writes back to it. The opaque Sanity speaker id, not the user id.
   */
  private snapshot(w: Who, { profile }: SpeakerLink): Row | null {
    return (
      profile && {
        speakerSnapshot: {
          // Weak: erasure finds the talk through `references()` (#2078).
          speaker: { _type: 'reference', _ref: w.speakerId, _weak: true },
          name: profile.name,
          bio: profile.bio,
          links: profile.links,
          photoKey: profile.photoKey,
          takenAt: this.now().toISOString(),
        },
      }
    )
  }

  /** Like the site: allowed before the CFP opens and after it closes. */
  async createDraft(w: Who, raw: ProposalFields) {
    this.assertWritable()
    await this.published()
    const input = withDescription(raw)
    // The schema makes the title required; a blank one is refused here.
    validateFields(input)
    if (input.topicIds) {
      const offered = new Set(strs((await this.conference(w))?.topicIds))
      if (!input.topicIds.every((t) => offered.has(t)))
        no('BAD_USER_INPUT', 'Invalid topic reference')
    }
    if (await this.atLimit(w)) refuse('LIMIT_REACHED', LIMIT)
    const created = await this.sanity.create({
      _type: 'talk',
      _id: crypto.randomUUID(),
      ...toDoc(input),
      ...utmDoc(input.utm),
      status: 'draft',
      speakers: [ref(w.speakerId)],
      conference: { _type: 'reference', _ref: w.conferenceId },
    })
    return this.get(w, created._id)
  }

  /**
   * Edits and submits a draft in one write. A late link opens a closed CFP
   * and lifts no other rule (the site's assertMayBecomeSubmitted).
   */
  async submitDraft(
    w: Who,
    id: string,
    raw: ProposalFields,
    link: SpeakerLink,
    late: { token?: string | null; emails: string[] },
  ) {
    this.assertWritable()
    const win = await this.published()
    const cur = await this.load(w, id)
    const changed = () =>
      refuse(
        'PROPOSAL_CHANGED',
        'The proposal has changed or is no longer a draft; reload it',
      )
    if (!cur.isDraft) changed()
    if (!cfpOpen(win, this.now())) {
      if (!late.token) refuse('CFP_CLOSED', 'The Call for Papers is closed')
      if (!(await this.lateAllowed(w, late.token!, late.emails)))
        refuse(
          'LATE_LINK_INVALID',
          'This late submission link is not valid; ask the organizers for a new one',
        )
    }
    const conf = await this.conference(w)
    const formats = strs(conf?.formats)
    if (!formats.length) refuse('FORMATS_NOT_ANNOUNCED', NOT_ANNOUNCED)
    checkInput(raw)
    const input = withDescription(raw, cur)
    const next = { ...cur, ...input }
    validate(next, cur.capacity)
    if (!formats.includes(next.format!)) no('BAD_USER_INPUT', NOT_OFFERED)
    // The site lets a draft hold topics the conference does not offer.
    const ok = new Set([...strs(conf?.topicIds), ...cur.topicIds])
    if (!(input.topicIds ?? []).every((t) => ok.has(t)))
      no('BAD_USER_INPUT', 'Invalid topic reference')
    await this.checkSeats(w, cur, input.capacity)
    if (await this.atLimit(w)) refuse('LIMIT_REACHED', LIMIT)
    mergeAbstract(input, cur)
    const done = await this.save(
      id,
      cur.rev,
      { ...toDoc(input), status: 'submitted', ...this.snapshot(w, link) },
      changed,
    )
    this.notify({
      type: 'proposal.submitted',
      // The committed revision: a draft can be unsubmitted and sent again.
      id: `proposal.submitted:${id}:${done._rev}`,
      orgId: w.orgId,
      conferenceId: w.conferenceId,
      proposalId: id,
      actorSpeakerId: w.speakerId,
    })
    this.siteEffects({
      event: 'submitted',
      proposalId: id,
      actorSpeakerId: w.speakerId,
    })
    return this.get(w, id)
  }

  private async lateAllowed(w: Who, token: string, emails: string[]) {
    if (this.lateKey)
      return lateLinkAllows(token, this.lateKey, {
        conferenceId: w.conferenceId,
        emails,
        now: this.now().getTime(),
      })
    console.warn(JSON.stringify({ event: 'cfp.late_link.no_key' }))
    return false
  }

  async update(w: Who, id: string, raw: ProposalFields) {
    this.assertWritable()
    let win: CfpWindow | undefined
    let failed: unknown
    try {
      win = await this.published()
    } catch (e) {
      if (e instanceof ProposalError) throw e
      failed = e
    }
    const { title, abstract, description } = raw
    checkInput({ title, abstract, description })
    const cur = await this.load(w, id)
    // An accepted talk may hold values today's rules refuse; sent back
    // unchanged they pass below.
    if (!ACCEPTED.includes(cur.status)) validateFields(raw, raw.capacity)
    const input = withDescription(raw, cur)
    const now = this.now()
    const sentKeys = () =>
      (Object.keys(input) as (keyof ProposalFields)[]).filter(
        (k) => input[k] !== undefined,
      )
    if (cur.status === 'draft' || cur.status === 'submitted') {
      if (!win) throw failed
      if (!cfpOpen(win, now))
        no(
          'FORBIDDEN',
          'The Call for Papers has closed; contact the organizers',
        )
      const merged = { ...cur, tos: true, ...input }
      if (cur.status === 'submitted') {
        validate(merged, cur.capacity)
        // Accepted at submission: sent again it is no change.
        delete input.tos
      } else {
        validateFields(input, cur.capacity)
        if (!merged.title?.trim()) no('BAD_USER_INPUT', 'Title is required')
      }
      // As with topics below, what is stored stays; only a change is checked.
      const format = input.format === cur.format ? null : input.format
      if (format != null || input.topicIds) {
        const conf = await this.conference(w)
        if (format != null) {
          const formats = strs(conf?.formats)
          if (!formats.length) refuse('FORMATS_NOT_ANNOUNCED', NOT_ANNOUNCED)
          if (!formats.includes(format)) no('BAD_USER_INPUT', NOT_OFFERED)
        }
        const ok = new Set([...strs(conf?.topicIds), ...cur.topicIds])
        if (!(input.topicIds ?? []).every((t) => ok.has(t)))
          no('BAD_USER_INPUT', 'Invalid topic reference')
      }
    } else if (ACCEPTED.includes(cur.status)) {
      if (input.tos !== undefined && input.tos !== true)
        no('BAD_USER_INPUT', TERMS)
      delete input.tos
      // A form sends every field: what the talk already holds is no change.
      // withDescription has done this for a stored description with text.
      for (const k of sentKeys())
        if (
          k !== 'abstract' &&
          k !== 'description' &&
          same(input[k], cur[k as keyof Stored])
        )
          delete input[k]
      const noText = input.description
        ? !cur.description?.length
        : !cur.abstract
      if (noText && !input.abstract?.trim()) {
        delete input.abstract
        delete input.description
      }
      const changed = sentKeys()
      // Decision 9: title and abstract only, until the program is published.
      if (changed.length && programPublished(win, now))
        no('FORBIDDEN', 'The program is published; contact the organizers')
      if (changed.some((k) => !AFTER_ACCEPTANCE.has(k)))
        no(
          'FORBIDDEN',
          'After acceptance only the title and abstract can change',
        )
      if (input.title !== undefined && !input.title?.trim())
        no('BAD_USER_INPUT', 'Title is required')
      if (input.abstract !== undefined && !input.abstract?.trim())
        no('BAD_USER_INPUT', 'Description cannot be empty')
    } else no('FORBIDDEN', `A ${cur.status} proposal cannot be edited`)
    if (!sentKeys().length) return strip(cur)
    // #2211: capacity changes only reach here for a draft or submitted talk
    // (accepted ones may change title and abstract only), and the site's
    // changeCapacity promotes the waitlist only for a confirmed workshop, so
    // there is nothing to promote; what is left of it is the refusal below
    // the seats taken. No sign-up can land meanwhile: only a listed
    // (confirmed) workshop takes them, and a status change fails the
    // ifRevisionId below.
    await this.checkSeats(w, cur, input.capacity)
    // Merged last: a refused edit does not pay for it.
    mergeAbstract(input, cur)
    await this.save(id, cur.rev, toDoc(input), () => no('CONFLICT', CHANGED))
    // Only a confirmed talk is public, so only its edit reaches cached pages.
    if (cur.status === 'confirmed')
      this.siteEffects({
        event: 'updated',
        proposalId: id,
        actorSpeakerId: w.speakerId,
      })
    return this.get(w, id)
  }

  async withdraw(w: Who, id: string, reason: string) {
    this.assertWritable()
    const win = await this.published()
    const why = reason.trim()
    // The site requires a reason (#212, requireWithdrawalReason).
    if (!why)
      no('BAD_USER_INPUT', 'A reason is required to withdraw a proposal.')
    if (why.length > 2000) no('BAD_USER_INPUT', 'reason is too long')
    const cur = await this.load(w, id)
    if (!WITHDRAWABLE.includes(cur.status))
      no('FORBIDDEN', `A ${cur.status} proposal cannot be withdrawn`)
    if (withdrawalCutoff(win, this.now()))
      no(
        'FORBIDDEN',
        'Withdrawals are closed within 14 days of the event; contact the organizers',
      )
    const done = await this.save(
      id,
      cur.rev,
      { status: 'withdrawn', withdrawnReason: why },
      () => no('CONFLICT', CHANGED),
    )
    this.notify({
      type: 'proposal.withdrawn',
      // The committed revision: one event per withdrawal, stable on replay.
      id: `proposal.withdrawn:${id}:${done._rev}`,
      orgId: w.orgId,
      conferenceId: w.conferenceId,
      proposalId: id,
      actorSpeakerId: w.speakerId,
      previousStatus: cur.status,
    })
    this.siteEffects({
      event: 'withdrawn',
      proposalId: id,
      actorSpeakerId: w.speakerId,
    })
    return this.get(w, id)
  }
}
