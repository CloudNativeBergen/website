/**
 * The konf API's organizer proposals (#2079) as the site's own row types. The
 * input is what the queries `proposals` and `proposal(id)` answer, which is also
 * what `services/cfp/src/data/organizer.ts` returns, so
 * `scripts/parity-organizer-proposals.ts` can run it on either.
 *
 * What the API has no value for stays absent: an empty string would reach the
 * edit form and be saved over a talk that has none. Titles and speaker names
 * are the exception, because their readers call string methods on them.
 */
import type { Attachment } from '@/lib/attachment/types'
import type { CoSpeakerInvitationMinimal } from '@/lib/cospeaker/types'
import type { ReviewSummary } from '@/lib/review/summary'
import type {
  OrganizerPreviousTalk,
  OrganizerProposal,
  OrganizerProposalDetail,
  OrganizerProposalSpeaker,
  OrganizerProposalTopic,
  OrganizerReview,
  OrganizerTalkSummary,
} from './organizer'

type Text = string | null
interface Stats {
  count: number
  content: number
  relevance: number
  speaker: number
  total: number
}
interface ApiTopic {
  id: string
  title: Text
  description: Text
  color: Text
}
interface ApiSpeaker {
  id: string
  name: Text
  email: Text
  image: Text
  flags: string[]
  hasPreviousAcceptedTalk: boolean
}
interface ApiTalk {
  id: string
  title: Text
  status: Text
  createdAt: string
  topics: ApiTopic[]
  conferenceId: Text
  reviewStats: Stats | null
}
interface ApiBase {
  id: string
  title: Text
  status: Text
  createdAt: string
  format: Text
  level: Text
  language: Text
  audiences: string[]
  description: unknown
  outline: Text
  prerequisites: Text
  topics: ApiTopic[]
  coSpeakerInvitations: { id: string }[]
  attachments: { key: string; kind: string }[]
  reviewStats: Stats
  reviewedByMe: boolean | null
}
export interface ApiOrganizerProposal extends ApiBase {
  speakers: ApiSpeaker[]
}
export interface ApiOrganizerProposalDetail extends ApiBase {
  updatedAt: string
  conferenceId: string
  withdrawnReason: Text
  speakers: (ApiSpeaker & {
    title: Text
    bio: Text
    links: string[]
    submittedTalks: ApiTalk[]
    previousAcceptedTalks: ApiTalk[]
  })[]
  reviews: {
    id: string
    createdAt: string
    updatedAt: string
    comment: Text
    content: number | null
    relevance: number | null
    speaker: number | null
    reviewer: { id: string; name: Text; image: Text } | null
  }[]
}

/** `{ id, ...rest }` as `{ _id, ...rest }`, with null values left out. */
const row = <T>({ id, ...rest }: { id: string }, extra: object = {}): T =>
  Object.fromEntries(
    Object.entries({ _id: id, ...rest, ...extra }).filter(([, v]) => v != null),
  ) as T

// The edit form keeps only topics with a `title` key and speakers with a `name`
// key, and saves that list back, so those two keys are always there.
const topic = (t: ApiTopic) =>
  row<OrganizerProposalTopic>({ ...t, title: t.title ?? '' })

// `summarizeReviews` counts a summary only when `foldedAt` is set. Here it says
// "these reviews are not in the row"; the date itself is never shown.
const summary = (stats: Stats, foldedAt: string): ReviewSummary => ({
  ...stats,
  foldedAt,
})

const speaker = (s: ApiSpeaker) => {
  const { hasPreviousAcceptedTalk, ...rest } = s
  return row<OrganizerProposalSpeaker>(rest, {
    name: s.name ?? '',
    // The list only asks whether there is one.
    previousAcceptedTalks: hasPreviousAcceptedTalk
      ? [{} as OrganizerPreviousTalk]
      : [],
  })
}

const attachment = ({
  key,
  kind,
  ...rest
}: ApiBase['attachments'][number]): Attachment => {
  const { _id, ...a } = row<Record<string, unknown>>({ id: key, ...rest })
  return {
    ...a,
    _key: _id,
    _type: kind === 'file' ? 'fileAttachment' : 'urlAttachment',
  } as unknown as Attachment
}

/** One API list row; `conference` is the one the site resolved for the request. */
export function fromApiProposal(
  p: ApiOrganizerProposal,
  conference: OrganizerProposal['conference'],
): OrganizerProposal {
  return {
    ...base(p, conference),
    speakers: p.speakers.map(speaker),
    reviewSummary: summary(p.reviewStats, p.createdAt),
    reviewedByMe: p.reviewedByMe,
  }
}

function base(
  p: ApiBase,
  conference: OrganizerProposal['conference'],
): OrganizerProposal {
  return row<OrganizerProposal>(
    { id: p.id },
    {
      // Filters and sorts read it as a string.
      title: p.title ?? '',
      description: p.description,
      language: p.language,
      format: p.format,
      level: p.level,
      audiences: p.audiences,
      outline: p.outline,
      prerequisites: p.prerequisites,
      status: p.status,
      _createdAt: p.createdAt,
      conference,
      topics: p.topics.map(topic),
      coSpeakerInvitations: p.coSpeakerInvitations.map((i) =>
        row<CoSpeakerInvitationMinimal>(i),
      ),
      attachments: p.attachments.map(attachment),
    },
  )
}

const talk = (t: ApiTalk): OrganizerTalkSummary =>
  row<OrganizerTalkSummary>(
    { id: t.id },
    {
      title: t.title,
      status: t.status,
      _createdAt: t.createdAt,
      topics: t.topics.map(topic),
      conference: t.conferenceId ? { _id: t.conferenceId } : null,
      reviewCount: t.reviewStats?.count,
      reviewScores:
        t.reviewStats &&
        (t.reviewStats.count
          ? [{ total: t.reviewStats.total, weight: t.reviewStats.count }]
          : []),
    },
  )

/** What `stats` counts beyond the live `reviews`: deleted ones, folded. */
function foldedRest(
  stats: Stats,
  reviews: ApiOrganizerProposalDetail['reviews'],
  foldedAt: string,
): ReviewSummary | undefined {
  const count = stats.count - reviews.length
  if (count <= 0) return undefined
  const rest = (k: 'content' | 'relevance' | 'speaker') =>
    (stats[k] * stats.count - reviews.reduce((n, r) => n + (r[k] ?? 0), 0)) /
    count
  const [content, relevance, speaker] = [
    rest('content'),
    rest('relevance'),
    rest('speaker'),
  ]
  return summary(
    {
      count,
      content,
      relevance,
      speaker,
      total: content + relevance + speaker,
    },
    foldedAt,
  )
}

/** The API detail. A previous talk's conference carries its id only. */
export function fromApiProposalDetail(
  p: ApiOrganizerProposalDetail,
  conference: OrganizerProposal['conference'],
): OrganizerProposalDetail {
  return {
    ...base(p, conference),
    _updatedAt: p.updatedAt,
    withdrawnReason: p.withdrawnReason ?? undefined,
    reviewedByMe: p.reviewedByMe,
    reviewSummary: foldedRest(p.reviewStats, p.reviews, p.createdAt),
    reviews: p.reviews.map((r) =>
      row<OrganizerReview>(
        { id: r.id },
        {
          comment: r.comment,
          _createdAt: r.createdAt,
          _updatedAt: r.updatedAt,
          score: {
            content: r.content,
            relevance: r.relevance,
            speaker: r.speaker,
          },
          reviewer: r.reviewer && row(r.reviewer),
        },
      ),
    ),
    speakers: p.speakers.map((s) => {
      const { submittedTalks, previousAcceptedTalks, ...rest } = s
      return {
        ...speaker(rest),
        submittedTalks: submittedTalks.map(talk),
        previousAcceptedTalks: previousAcceptedTalks.map(talk),
      }
    }),
  }
}
