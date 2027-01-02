import 'server-only'
// The organizers' proposal list through the Konf gateway (#2079), as the
// signed-in organizer and never cached. The API decides who may read it and
// takes the conference from the host. Pass a JWT from identityJwtForSpeaker().
import {
  fromApiProposal,
  type ApiOrganizerProposal,
} from '@/lib/proposal/organizer-api'
import type { OrganizerProposal } from '@/lib/proposal/organizer'
import { graphql, type ResultOf } from './graphql'
import { userRead } from './my-proposals'

const PROPOSALS = `query {
  conference { id title startDate endDate }
  proposals {
    id
    title
    status
    createdAt
    format
    level
    language
    audiences
    description
    outline
    prerequisites
    topics { id title description color }
    coSpeakerInvitations { id invitedEmail invitedName status expiresAt createdAt respondedAt declineReason lastRemindedAt }
    attachments { key kind attachmentType title description filename url uploadedAt }
    reviewStats { count content relevance speaker total }
    reviewedByMe
    speakers { id name email image flags hasPreviousAcceptedTalk }
  }
}` as const
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- typing only
const PROPOSALS_DOC = graphql(PROPOSALS)

/**
 * The submitted proposals of `conferenceId`, whose own host is `host`. Throws on
 * any error, on another conference's answer and on an incomplete one: a part of
 * the list must never look like all of it.
 */
export async function fetchOrganizerProposals(
  host: string,
  conferenceId: string,
  userJwt: string,
): Promise<OrganizerProposal[]> {
  const { data, errors } = await userRead<ResultOf<typeof PROPOSALS_DOC>>(
    host,
    PROPOSALS,
    undefined,
    userJwt,
  )
  // Codes only: the caller logs this, and a message may quote a value.
  if (errors?.length)
    throw new Error(errors.map((e) => e.extensions?.code ?? 'ERROR').join())
  const conference = data?.conference
  if (conference?.id !== conferenceId)
    throw new Error('answer for another conference')
  const proposals = data?.proposals as ApiOrganizerProposal[] | undefined
  if (!proposals?.every(isComplete)) throw new Error('incomplete answer')
  const edition = {
    _id: conferenceId,
    title: conference.title ?? '',
    startDate: conference.startDate ?? undefined,
    endDate: conference.endDate ?? undefined,
  }
  return proposals.map((p) => fromApiProposal(p, edition))
}

// The edit form saves these back. A field the API did not answer is undefined;
// one without a value is null.
const isComplete = (p: ApiOrganizerProposal | null) =>
  !!p?.id &&
  p.prerequisites !== undefined &&
  p.outline !== undefined &&
  p.description !== undefined &&
  !!p.topics?.every((t) => t?.id) &&
  !!p.speakers?.every((s) => s?.id)
