// Proposals as an organizer reads them (#2079): types, GROQ and mapping. No
// tenancy import, so a site test can load it. Who may call this is decided in
// index.ts `Organizer`; which documents they get is decided in the queries.
import type { Blocks } from './rich-text'
import {
  SPEAKER_IMAGE_URL,
  isObj,
  rows,
  s,
  strs,
  toAttachments,
  toInvitations,
  type Attachment,
  type Invitation,
  type Row,
  type Who,
  type Writer,
} from './mine'
import type { CfpTopic } from './source'

/** Averages per category, and of the three summed, on the review scale. */
export interface ReviewStats {
  count: number
  content: number
  relevance: number
  speaker: number
  total: number
}
export interface OrganizerSpeaker {
  id: string
  name: string | null
  email: string | null
  image: string | null
  flags: string[]
  hasPreviousAcceptedTalk: boolean
}
interface ProposalBase {
  id: string
  title: string | null
  /** As stored: a value this API does not know is the client's to show. */
  status: string | null
  createdAt: string
  format: string | null
  level: string | null
  language: string | null
  audiences: string[]
  /** The stored blocks, unchanged: the site edits and saves them back. */
  description: Blocks | null
  outline: string | null
  prerequisites: string | null
  topics: CfpTopic[]
  coSpeakerInvitations: Invitation[]
  attachments: Attachment[]
  reviewStats: ReviewStats
  /** Null when the caller's speaker is not known (platform operators). */
  reviewedByMe: boolean | null
}
export interface OrganizerProposal extends ProposalBase {
  speakers: OrganizerSpeaker[]
}
/** Another talk by one of the proposal's speakers. */
export interface SpeakerTalk {
  id: string
  title: string | null
  status: string | null
  createdAt: string
  topics: CfpTopic[]
  conferenceId: string | null
  /** Null for a talk of another organization. */
  reviewStats: ReviewStats | null
}
export interface OrganizerSpeakerDetail extends OrganizerSpeaker {
  title: string | null
  bio: string | null
  links: string[]
  submittedTalks: SpeakerTalk[]
  previousAcceptedTalks: SpeakerTalk[]
}
export interface OrganizerReview {
  id: string
  createdAt: string
  updatedAt: string
  comment: string | null
  content: number | null
  relevance: number | null
  speaker: number | null
  reviewer: { id: string; name: string | null; image: string | null } | null
}
export interface OrganizerProposalDetail extends ProposalBase {
  updatedAt: string
  conferenceId: string
  withdrawnReason: string | null
  speakers: OrganizerSpeakerDetail[]
  reviews: OrganizerReview[]
}

// ---- GROQ ------------------------------------------------------------------

/** ORGANIZER_LIST reads one row more: getting it means "too many". */
export const MAX_PROPOSALS = 500

const TOPICS = `"topics": topics[]->{ _id, title, description, color }`

// groq-global-scoped: parent-keyed: `proposal._ref == ^._id` bounds the read to
// invitations of the enclosing talk, which is tenant-scoped.
const INVITATIONS = `"coSpeakerInvitations": *[_type == "coSpeakerInvitation" && proposal._ref == ^._id && !(_id in path("drafts.**")) && !(_id in path("versions.**"))]{
        _id, invitedEmail, invitedName, status, expiresAt, createdAt, respondedAt, declineReason, lastRemindedAt
      }`

// groq-global-scoped: parent-keyed: `proposal._ref == ^._id` bounds the read to
// reviews of the enclosing talk, which is tenant-scoped.
const SCORES = `"reviews": *[_type == "review" && proposal._ref == ^._id && !(_id in path("drafts.**")) && !(_id in path("versions.**"))]{ "reviewerId": reviewer._ref, score }`

// groq-global-scoped: as SCORES.
const REVIEWS = `"reviews": *[_type == "review" && proposal._ref == ^._id && !(_id in path("drafts.**")) && !(_id in path("versions.**"))] | order(_createdAt desc){
        _id, _createdAt, _updatedAt, comment, score, "reviewerId": reviewer._ref,
        reviewer->{ _id, name, "image": ${SPEAKER_IMAGE_URL} }
      }`

// The talks below are the site's reviewing context (src/lib/proposal/data/
// sanity.ts SUBMITTED_TALKS and PREVIOUS_ACCEPTED_TALKS).
const TALK = `_id, title, status, _createdAt, ${TOPICS}, "conferenceId": conference._ref`

// groq-global-scoped: parent-correlated: the enclosing speaker, and the
// conference of the enclosing, tenant-scoped talk.
const SUBMITTED = `"submittedTalks": *[_type == "talk" && ^._id in speakers[]._ref && conference._ref == ^.^.conference._ref && _id != ^.^._id && status != "draft" && !(_id in path("drafts.**")) && !(_id in path("versions.**"))] | order(_createdAt desc){
          ${TALK}, reviewSummary, ${SCORES}
        }`

// groq-global: a speaker's accepted talks at other conferences, as the site
// shows organizers. Review data is read only for the caller's organization.
const PREVIOUS = `"previousAcceptedTalks": *[_type == "talk" && ^._id in speakers[]._ref && conference._ref != ^.^.conference._ref && (status == "accepted" || status == "confirmed") && !(_id in path("drafts.**")) && !(_id in path("versions.**"))] | order(_createdAt desc){
          ${TALK},
          ...select(conference->organization._ref == $orgId => { reviewSummary, ${SCORES} })
        }`

// groq-global: whether such a talk exists, nothing about it.
const HAS_PREVIOUS = `"hasPreviousAcceptedTalk": count(*[_type == "talk" && ^._id in speakers[]._ref && conference._ref != ^.^.conference._ref && (status == "accepted" || status == "confirmed") && !(_id in path("drafts.**")) && !(_id in path("versions.**"))]) > 0`

const SPEAKER = `_id, name, email, flags, "image": ${SPEAKER_IMAGE_URL}, ${HAS_PREVIOUS}`

const FIELDS = `_id, _createdAt, title, status, format, level, language, audiences, description, outline, prerequisites, reviewSummary,
      "speakerIds": speakers[]._ref,
      "attachments": attachments[]{ _key, _type, attachmentType, title, description, filename, url, uploadedAt, "fileUrl": file.asset->url },
      ${TOPICS},
      ${INVITATIONS}`

export const ORGANIZER_LIST = `*[_type == "talk" && conference._ref == $conferenceId && conference->organization._ref == $orgId && status != "draft" && !(_id in path("drafts.**")) && !(_id in path("versions.**"))] | order(_createdAt desc, _id asc)[0...501]{
      ${FIELDS},
      ${SCORES},
      "speakers": speakers[]->{ ${SPEAKER} }
    }`

// Any edition of the organization: the page links to talks in earlier ones.
export const ORGANIZER_ONE = `*[_type == "talk" && _id == $id && conference->organization._ref == $orgId && !(_id in path("drafts.**")) && !(_id in path("versions.**"))][0]{
      ${FIELDS},
      ${REVIEWS},
      _updatedAt, withdrawnReason, "conferenceId": conference._ref,
      "speakers": speakers[]->{ ${SPEAKER}, title, bio, links,
        ${SUBMITTED},
        ${PREVIOUS}
      }
    }`

// ---- mapping ---------------------------------------------------------------

const num = (v: unknown) => (typeof v === 'number' ? v : null)
const round = (n: number) => Math.round(n * 1000) / 1000

/**
 * The site's `summarizeReviews` (src/lib/review/summary.ts, a parity test
 * compares them): live reviews plus the summary of deleted ones, which counts
 * only once `foldedAt` says its reviews are gone.
 */
export function toReviewStats(reviews: Row[], summary: unknown): ReviewStats {
  const base = isObj(summary) && summary.foldedAt ? summary : {}
  const n = num(base.count) ?? 0
  const count = n + reviews.length
  const sum = (k: string) =>
    reviews.reduce(
      (t, r) => t + (isObj(r.score) ? (num(r.score[k]) ?? 0) : 0),
      (num(base[k]) ?? 0) * n,
    )
  const avg = (total: number) => (count ? round(total / count) : 0)
  const [content, relevance, speaker] = ['content', 'relevance', 'speaker'].map(
    sum,
  )
  return {
    count,
    content: avg(content),
    relevance: avg(relevance),
    speaker: avg(speaker),
    total: avg(content + relevance + speaker),
  }
}

const toTopics = (v: unknown): CfpTopic[] =>
  rows(v).map((t) => ({
    id: String(t._id),
    title: s(t.title),
    description: s(t.description),
    color: s(t.color),
  }))

const toTalk = (t: Row): SpeakerTalk => ({
  id: String(t._id),
  title: s(t.title),
  status: s(t.status),
  createdAt: String(t._createdAt),
  topics: toTopics(t.topics),
  conferenceId: s(t.conferenceId),
  reviewStats: Array.isArray(t.reviews)
    ? toReviewStats(rows(t.reviews), t.reviewSummary)
    : null,
})

const toSpeaker = (p: Row): OrganizerSpeaker => ({
  id: String(p._id),
  name: s(p.name),
  email: s(p.email),
  image: s(p.image),
  flags: strs(p.flags),
  hasPreviousAcceptedTalk: p.hasPreviousAcceptedTalk === true,
})

/**
 * The talk's speakers in stored order. A reference that resolves to nothing
 * fails the read: the site saves this list back, so a shorter one would take
 * a speaker off the talk.
 */
function speakerRows(r: Row): Row[] {
  const byId = new Map(rows(r.speakers).map((p) => [p._id, p]))
  return (Array.isArray(r.speakerIds) ? r.speakerIds : []).map((id) => {
    const p = byId.get(id)
    if (!p) throw new Error(`proposal ${r._id}: a speaker cannot be resolved`)
    return p
  })
}

// Allowlist mapping: nothing Sanity returns beyond these reaches the schema.
const toBase = (r: Row, speakerId: string | null, now: Date): ProposalBase => ({
  id: String(r._id),
  title: s(r.title),
  status: s(r.status),
  createdAt: String(r._createdAt),
  format: s(r.format),
  level: s(r.level),
  language: s(r.language),
  audiences: strs(r.audiences),
  description: Array.isArray(r.description) ? (r.description as Blocks) : null,
  outline: s(r.outline),
  prerequisites: s(r.prerequisites),
  topics: toTopics(r.topics),
  coSpeakerInvitations: toInvitations(r.coSpeakerInvitations, now),
  attachments: toAttachments(r.attachments),
  reviewStats: toReviewStats(rows(r.reviews), r.reviewSummary),
  reviewedByMe:
    speakerId === null
      ? null
      : rows(r.reviews).some((x) => x.reviewerId === speakerId),
})

type Reader = Pick<Writer, 'fetch'>
/** speakerId is null for a platform operator, who has none to look up. */
export type OrganizerWho = Omit<Who, 'speakerId'> & { speakerId: string | null }

/** The submitted proposals of the caller's conference, newest first. */
export async function listProposals(
  sanity: Reader,
  { orgId, conferenceId, speakerId }: OrganizerWho,
): Promise<OrganizerProposal[]> {
  const answer = await sanity.fetch<unknown>(ORGANIZER_LIST, {
    orgId,
    conferenceId,
  })
  // Never a list that looks complete and is not.
  if (!Array.isArray(answer))
    throw new Error(`no proposal list for ${conferenceId}`)
  const found = rows(answer)
  if (found.length > MAX_PROPOSALS)
    throw new Error(`more than ${MAX_PROPOSALS} proposals in ${conferenceId}`)
  const now = new Date()
  return found.map((r) => ({
    ...toBase(r, speakerId, now),
    speakers: speakerRows(r).map(toSpeaker),
  }))
}

/** One talk of the caller's organization, or null for every other id. */
export async function getProposal(
  sanity: Reader,
  { orgId, speakerId }: OrganizerWho,
  id: string,
): Promise<OrganizerProposalDetail | null> {
  const r = await sanity.fetch<Row | null>(ORGANIZER_ONE, { id, orgId })
  if (!r) return null
  return {
    ...toBase(r, speakerId, new Date()),
    updatedAt: String(r._updatedAt),
    conferenceId: String(r.conferenceId),
    withdrawnReason: s(r.withdrawnReason),
    speakers: speakerRows(r).map((p) => ({
      ...toSpeaker(p),
      title: s(p.title),
      bio: s(p.bio),
      links: strs(p.links),
      submittedTalks: rows(p.submittedTalks).map(toTalk),
      previousAcceptedTalks: rows(p.previousAcceptedTalks).map(toTalk),
    })),
    reviews: rows(r.reviews).map((x) => {
      const score = isObj(x.score) ? x.score : {}
      const by = isObj(x.reviewer) ? x.reviewer : null
      return {
        id: String(x._id),
        createdAt: String(x._createdAt),
        updatedAt: String(x._updatedAt),
        comment: s(x.comment),
        content: num(score.content),
        relevance: num(score.relevance),
        speaker: num(score.speaker),
        reviewer: by && {
          id: String(by._id),
          name: s(by.name),
          image: s(by.image),
        },
      }
    }),
  }
}
