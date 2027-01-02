import { getConferenceForCurrentDomain } from '@/lib/conference/sanity'
import { listOrganizerProposals } from '@/lib/proposal/server'
import { ErrorDisplay } from '@/components/admin'
import { ProposalsPageClient } from '@/components/admin/ProposalsPageClient'
import { InviteReviewersPrompt } from '@/components/admin/InviteReviewersPrompt'
import { getAuthSession } from '@/lib/auth'
import { LateSubmissionLink } from '@/components/admin/LateSubmissionLink'
import { isCfpOpen } from '@/lib/conference/state'

export default async function AdminProposals() {
  const session = await getAuthSession()

  const { conference, error: conferenceError } =
    await getConferenceForCurrentDomain({
      topics: true,
      includeTicketSetup: true,
    })

  if (conferenceError) {
    return (
      <ErrorDisplay
        title="Error Loading Conference"
        message={conferenceError.message}
      />
    )
  }

  const { proposals, proposalsError } = await listOrganizerProposals(
    conference._id,
    undefined,
    session?.speaker?._id,
  )

  if (proposalsError) {
    return (
      <ErrorDisplay
        title="Error Loading Proposals"
        message={proposalsError.message}
      />
    )
  }

  return (
    <>
      {/* platform#49 phase 2: first proposal in, still a one-person committee.
          Both counts are SERVER-derived from reads this page already makes —
          `organizers` stays as raw refs without the expansion (see
          @/lib/conference/sections), and only the length is read. */}
      <InviteReviewersPrompt
        organizerCount={conference.organizers?.length ?? 0}
        proposalCount={proposals.length}
      />
      {!isCfpOpen(conference) && <LateSubmissionLink />}
      <ProposalsPageClient
        proposals={proposals}
        currentUserId={session?.speaker?._id}
        conference={conference}
      />
    </>
  )
}
