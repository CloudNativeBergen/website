import { mintLateSubmissionToken } from '@/lib/proposal/late-submission-token'
import { revalidateTag } from 'next/cache'
import { notifySpeakerRemoved } from '@/lib/slack/notify'
import { conferenceTag } from '@/lib/cache/tags'
import {
  expireFeedbackCodeIndex,
  expireProgrammeFeedbackLinks,
} from '@/lib/feedback/cache'
import { z } from 'zod'
import { TRPCError } from '@trpc/server'
import { v4 as uuidv4 } from 'uuid'
import {
  router,
  protectedProcedure,
  organizerProcedure,
  adminProcedure,
  resolveConferenceId,
} from '@/server/trpc'
import {
  requireDocumentInCurrentConference,
  requireDocumentInCurrentOrg,
  requireDocumentsInCurrentOrg,
  requireSpeakersInCurrentOrg,
} from '@/server/tenancy'
import type {
  CoSpeakerInvitationFull,
  InvitationStatus,
} from '@/lib/cospeaker/types'
import {
  ProposalInputSchema,
  ProposalAdminCreateSchema,
  ProposalUpdateSchema,
  ProposalAdminUpdateSchema,
  CreateProposalSchema,
  InvitationCreateSchema,
  InvitationResponseSchema,
  InvitationCancelSchema,
  RemoveCoSpeakerSchema,
  AdminRemoveSpeakerSchema,
  AddCoSpeakerProfileSchema,
  MAX_SPEAKERS_PER_PROPOSAL,
  IdParamSchema,
  ProposalActionSchema,
  requireWithdrawalReason,
  AudienceFeedbackSchema,
  SubmitReviewSchema,
  ProposalFilterSchema,
} from '@/server/schemas/proposal'
import { AttachmentSchema } from '@/server/schemas/attachment'
import {
  getProposal,
  getProposals,
  listOrganizerProposals,
  buildProposalDocument,
  createProposal,
  updateProposal,
  deleteProposal,
  ProposalDeletionBlockedError,
  type DeletedTalk,
} from '@/lib/proposal/server'
import { Attachment } from '@/lib/attachment/types'
import {
  createCoSpeakerInvitation,
  renewCoSpeakerInvitation,
  sendInvitationEmail,
  sendResponseNotificationEmail,
  sendCoSpeakerAddedEmail,
  sendCoSpeakerRemovedEmail,
} from '@/lib/cospeaker/server'
import {
  remindCoSpeakerInvitation,
  remindFailureMessage,
} from '@/lib/cospeaker/remind'
import { getInvitationById, getInvitationByToken } from '@/lib/cospeaker/sanity'
import {
  getCoSpeakerLimit,
  effectiveInvitationStatus,
  isInvitationExpired,
  isInvitationOpen,
} from '@/lib/cospeaker/constants'
import {
  getConferenceById,
  getConferenceForCurrentDomain,
} from '@/lib/conference/sanity'
import type { Conference } from '@/lib/conference/types'
import {
  assertMayBecomeSubmitted,
  topicIdsOf,
} from '@/server/proposalSubmission'
import { clientWrite } from '@/lib/sanity/client'
import { changeCapacity } from '@/lib/workshop/seats'
import { SEATS_BUSY } from '@/lib/workshop/seats-busy'
import { deliverPromotionEmails } from '@/lib/workshop/promoted'
import { createReference, createReferenceWithKey } from '@/lib/sanity/helpers'
import {
  createNotifications,
  deleteMessageNotificationsFor,
} from '@/lib/notification/sanity'
import { resolveRoutedOrganizerIds } from '@/lib/teams'
import type { NotificationInput } from '@/lib/notification/types'
import type { ProposalInput, ProposalExisting } from '@/lib/proposal/types'
import {
  Action,
  Status,
  isInactiveProposal,
  MAX_SPEAKER_WORKSHOP_CAPACITY,
} from '@/lib/proposal/types'
import { actionStateMachine } from '@/lib/proposal'
import {
  countActiveProposals,
  extractSpeakerIds,
  extractSpeakersFromProposal,
} from '@/lib/proposal/utils'
import { convertPortableTextToString } from '@/lib/proposal/utils/validation'
import { Speaker } from '@/lib/speaker/types'
import { createSpeaker } from '@/lib/speaker/server'
import { findSpeakerByEmailForOrganizerCreate } from '@/lib/speaker'
import { normalizeEmail, canonicalEmail } from '@/lib/speaker/email'
import { eventBus } from '@/lib/events/bus'
import { runAfterResponse } from '@/server/runAfterResponse'
import { notifyNewProposal } from '@/lib/slack/notify'
import {
  handleAudienceUpdate,
  removeSpeakersFromAudience,
  withoutOtherConfirmedTalk,
} from '@/lib/events/handlers/audienceUpdate'
import { ProposalStatusChangeEvent } from '@/lib/events/types'
import {
  updateProposalStatus,
  getProposalSanity,
  fetchNextUnreviewedProposal,
  searchProposals,
} from '@/lib/proposal/server'
import { createReview, updateReview } from '@/lib/review/sanity'
import { getFeaturedTalks } from '@/lib/featured/sanity'
import {
  ensureProposalConversation,
  addMessage,
  getConversationById,
  syncProposalConversationParticipants,
} from '@/lib/messaging/sanity'
import { MessageExistsError, withdrawnMessageId } from '@/lib/messaging/links'
import { notifyNewMessage } from '@/lib/messaging/notify'
import '@/lib/events/registry'

/**
 * The organizer-initiated decision actions whose `comment` is relayed to the
 * speaker (mirrors the email notification handler's action gate). Their comment
 * is ALSO posted into the proposal's message thread (messaging M4).
 */
/**
 * An invitation in one of these states has been ANSWERED — there is nothing
 * left to supersede, and nothing left to upgrade.
 *
 * The test is "has this been resolved", not "which status string is stored":
 * the read paths carry EFFECTIVE statuses (see `withEffectiveInvitationStatus`)
 * so a lapsed `pending` arrives as `expired`, which is still unresolved.
 */
const RESOLVED_INVITATION_STATUSES: InvitationStatus[] = [
  'accepted',
  'declined',
  'canceled',
]

const COMMENT_RELAY_ACTIONS: readonly Action[] = [
  Action.accept,
  Action.reject,
  Action.waitlist,
  Action.remind,
]

type TicketCancellation =
  ProposalStatusChangeEvent['metadata']['ticketCancellation']

/**
 * The speakers whose ticket can be cancelled when this talk goes: anyone with
 * ANOTHER confirmed talk at the same conference still needs theirs. When the
 * lookup fails every speaker is returned, so organizers are asked to check by
 * hand rather than silently told nothing.
 */
async function speakersWithoutOtherConfirmedTalk(
  speakers: Speaker[],
  proposalId: string,
  conferenceId: string | undefined,
  remaining: Speaker[] = [],
): Promise<NonNullable<TicketCancellation>> {
  const toEntry = (s: Speaker) => ({ name: s.name, email: s.email })
  const all = (speakers ?? []).filter((s) => s?._id)
  const unfiltered = { speakers: all.map(toEntry), unfiltered: true }
  if (!conferenceId) return unfiltered
  try {
    const leaving = await withoutOtherConfirmedTalk(
      conferenceId,
      all,
      proposalId,
      remaining,
    )
    return { speakers: leaving.map(toEntry), unfiltered: false }
  } catch (error) {
    console.error('Failed to look up other confirmed talks:', {
      proposalId,
      error,
    })
    return unfiltered
  }
}

/**
 * After speakers left a confirmed talk outside a status change: take them out
 * of the email audience of the TALK's conference, by the same rule as a
 * withdrawal. The change is committed, so a failure is logged, never thrown.
 */
function removeFromAudienceAfterResponse(
  talkId: string,
  talk: { status: Status; conferenceId?: string | null },
  removed: Speaker[],
  remaining: Speaker[] = [],
) {
  const { status, conferenceId } = talk
  if (status !== Status.confirmed || !conferenceId || !removed.length) return
  runAfterResponse(async () => {
    try {
      const own = await getConferenceById(conferenceId)
      if (!own) {
        console.warn(
          'The email audience was not updated: the conference could not be loaded',
          { conferenceId, talkId },
        )
        return
      }
      await removeSpeakersFromAudience(
        own.conference,
        removed,
        talkId,
        remaining,
      )
    } catch (error) {
      console.error('Failed to update the email audience:', {
        conferenceId,
        talkId,
        error,
      })
    }
  })
}

/** After a committed delete: the public pages and the email audience. */
function afterTalkDeleted(talkId: string, deleted?: DeletedTalk | null) {
  if (!deleted?.conferenceId) return
  // A deleted talk's Feedback Code stops resolving at once, whatever its
  // status was (speaker feedback spec §5.1).
  expireFeedbackCodeIndex(deleted.conferenceId)
  if (deleted.status !== Status.confirmed) return
  expireProgrammeFeedbackLinks(deleted.conferenceId)
  removeFromAudienceAfterResponse(
    talkId,
    deleted,
    (deleted.speakers ?? []).filter((s) => s !== null),
  )
}

/**
 * REFERENCE INJECTION, `talk.topics[]` (#730/#731).
 *
 * `topics` is `z.array(ReferenceSchema)` — the CLIENT supplies `_ref` verbatim
 * and `updateProposal`/`createProposal` write it straight through a bare
 * `.patch().set()`. Sanity only checks that a strong reference RESOLVES, not its
 * type or its tenant, so without this any authenticated speaker (not merely an
 * organizer) could attach another tenant's `topic` to a talk and render that
 * tenant's taxonomy — title and brand colour — on this conference's public
 * programme. This is the same class the PR fixed one level up at
 * `conference.updateTopics`; the caller population here is strictly wider.
 *
 * GRANDFATHERING, exactly as `conference.updateTopics` does it: only ids that
 * are NEW to this talk are checked. An id already on the document was already
 * referenced, so re-sending it injects nothing — and a legacy org-less topic
 * (pre-migration-044) stays editable instead of making every save of an old
 * talk refuse. Removing such an id is always allowed; re-adding it is not.
 */
async function requireTopicsReferenceable(
  incoming: unknown,
  alreadyOnTalk: string[],
): Promise<void> {
  if (!Array.isArray(incoming)) return
  const existing = new Set(alreadyOnTalk)
  // Blank/malformed entries are NOT dropped: `topicIdsOf` returning fewer ids
  // than `incoming` has entries means something unparseable is about to be
  // written into a reference array, which is never legitimate input.
  const ids = topicIdsOf(incoming)
  if (ids.length !== incoming.length) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Invalid topic reference',
    })
  }
  const added = ids.filter((id) => !existing.has(id))
  if (added.length === 0) return
  await requireDocumentsInCurrentOrg(added, 'topic')
}

/**
 * A speaker may ask for up to MAX_SPEAKER_WORKSHOP_CAPACITY seats; more is the
 * organizers' call. A value an organizer already set is kept, so a speaker
 * saving the proposal again is not refused for it.
 */
function assertSpeakerCapacity(
  capacity: number | undefined,
  storedCapacity: number | undefined,
) {
  if (
    capacity !== undefined &&
    capacity > MAX_SPEAKER_WORKSHOP_CAPACITY &&
    capacity !== storedCapacity
  ) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: `Capacity cannot exceed ${MAX_SPEAKER_WORKSHOP_CAPACITY} participants. Ask the organizers for more.`,
    })
  }
}

/**
 * A WORKSHOP'S CAPACITY IS A SEAT DECISION (#1344). It is written through the
 * same guard as the Workshops page (`changeCapacity`), never by the plain
 * proposal patch, so a sign-up at the same moment cannot take a seat on the
 * old count; the sign-ups it confirms into new seats are told so.
 */
async function changeTalkCapacity(
  talkId: string,
  capacity: number,
  /** The edit's own status and format, when it changes them too. */
  edit: { status?: string; format?: string },
): Promise<{ conferenceId: string; promoted: string[] } | null> {
  // Through the doc endpoint, where it is current: a read that still shows
  // the capacity from before a change on the Workshops page would make a
  // real change look like none. The caller has proved the talk is the org's.
  const talk = await clientWrite.getDocument<{
    capacity?: number
    conference?: { _ref: string }
  }>(talkId)
  const stored = talk && {
    capacity: talk.capacity,
    conferenceId: talk.conference?._ref,
  }
  if (!stored || stored.capacity === capacity) return null
  // The promotions are emailed in the name of the site's conference: a
  // previous edition's workshop is changed from its own site.
  if (
    stored.conferenceId &&
    stored.conferenceId !== (await resolveConferenceId())
  ) {
    throw new TRPCError({
      code: 'CONFLICT',
      message:
        'This workshop belongs to another edition. Change its capacity on that edition’s site.',
    })
  }
  const outcome = stored.conferenceId
    ? await changeCapacity(talkId, stored.conferenceId, capacity, {
        // Waiting sign-ups are given seats, and told so, only while the
        // workshop is on: judged with the talk as it is on each try, and
        // what this edit changes of it (a withdrawn one, or one made another
        // format, keeps them waiting).
        edit: { status: edit.status, format: edit.format },
      })
    : ({ refused: 'not-found' } as const)
  if ('refused' in outcome) {
    switch (outcome.refused) {
      case 'below-seats-taken':
        throw new TRPCError({
          code: 'CONFLICT',
          message: `Cannot reduce capacity below current signup count (${outcome.seatsTaken})`,
        })
      case 'busy':
        throw new TRPCError({ code: 'TOO_MANY_REQUESTS', message: SEATS_BUSY })
      case 'not-found':
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Proposal not found',
        })
    }
  }
  // Who is owed an email is stored by the write (#1357): an early return
  // above on a retry with the same capacity loses nothing, the cron pays it.
  // NOT SENT HERE: the sender judges the talk as it is stored, and this
  // edit's own status and format are patched after this. The caller sends
  // once that patch has landed; if it does not, the cron pays the debts.
  return { conferenceId: stored.conferenceId!, promoted: outcome.promoted }
}

/** The topic ids currently on a talk, for the grandfathering set above. */
async function talkTopicIds(talkId: string): Promise<string[]> {
  const refs = await clientWrite.fetch<(string | null)[] | null>(
    // groq-global-scoped: keyed by an id the caller has ALREADY been proved to
    // own by `requireDocumentInCurrentOrg`; it reads back that same document.
    `*[_type == "talk" && _id == $id][0].topics[]._ref`,
    { id: talkId },
  )
  return (refs ?? []).filter(
    (ref): ref is string => typeof ref === 'string' && ref.length > 0,
  )
}

/**
 * CREATE THE PROPOSAL AND ITS PRIMARY SPEAKER TOGETHER, for an organizer
 * entering an invited or keynote talk for someone the dataset does not hold
 * yet. Without this the organizer has to leave for `/admin/speakers`, create
 * the profile and come back.
 *
 * WHAT IS CREATED IS A CLAIMABLE PLACEHOLDER, not a login identity — the shape
 * is `createSpeaker`'s, shared with `speaker.admin.create` and
 * `proposal.addCoSpeakerProfile`: no `knownEmails` (provider-verified only,
 * #808) and no `providers`. The organizer-typed address is stored as the
 * DISPLAY `email` only, which is what lets the person adopt the profile later
 * through the ordinary login/merge path instead of getting a second document.
 *
 * ONE TRANSACTION. A speaker created with no proposal is an orphan nobody would
 * notice — it is on no talk, so it surfaces only in the speaker list, and the
 * organizer who just saw the proposal fail has no reason to go looking. The two
 * `create`s commit together or not at all, so the failure mode is "nothing
 * happened", which is the one an organizer can act on by pressing the button
 * again.
 *
 * The new speaker is the PRIMARY (index 0) and the proposal's author: this is
 * the gap it exists to close, and the form only offers it while the speaker
 * list is empty. Any `speakerIds` are existing people added alongside, and they
 * follow. Their tenancy was already proved by `requireSpeakersInCurrentOrg` at
 * the call site; the new id is SERVER-MINTED in this org and is not client
 * input, which is why that guard has nothing to check for it.
 */
async function createProposalWithNewPrimarySpeaker({
  newSpeaker,
  speakerIds,
  proposalData,
  conferenceId,
  orgId,
  organizerName,
}: {
  newSpeaker: { name: string; email: string; title?: string }
  speakerIds: string[]
  proposalData: ProposalInput
  conferenceId: string
  orgId: string | null
  organizerName?: string | null
}): Promise<ProposalExisting> {
  // FAIL CLOSED (#730): a speaker created with NO membership is on no org's
  // admin surface, and the ownership guard on update/delete would refuse them.
  // `adminProcedure` has already gated on this org; a null here means the
  // request org could not be resolved at all.
  if (!orgId) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Conference organization not found',
    })
  }

  // DUPLICATE GUARD, GLOBAL and not org-scoped — the same probe
  // `addCoSpeakerProfile` uses, for the same reason: a document at ANOTHER
  // tenant still wins the login race (`findSpeakerByProvider` short-circuits
  // before any email matching), so a placeholder created alongside it could
  // never be claimed. The refusal for a person this org cannot see says only
  // that a profile exists — it names no conference, organization, person or id.
  const existing = await findSpeakerByEmailForOrganizerCreate(
    newSpeaker.email,
    orgId,
  )
  if (existing) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: existing.name
        ? `A speaker profile for this email already exists (${existing.name}). Add that existing profile as the speaker instead of creating a second one.`
        : 'A speaker profile already exists for this email address. Ask them to sign in with it — they will then appear in the speaker picker and can be added as an existing speaker.',
    })
  }

  const newSpeakerId = uuidv4()

  const proposalDocument = buildProposalDocument(
    {
      ...proposalData,
      speakers: [
        createReferenceWithKey(newSpeakerId, 'speaker'),
        ...speakerIds.map((id) => createReferenceWithKey(id, 'speaker')),
      ],
    } as ProposalInput,
    newSpeakerId,
    conferenceId,
  )

  const transaction = clientWrite.transaction()
  await createSpeaker(
    { ...newSpeaker, orgId },
    { id: newSpeakerId, transaction },
  )
  transaction.create(proposalDocument as never)
  await transaction.commit()

  // THE PERSON IS TOLD, which is why the address is required. A proposal now
  // stands in their name and they were not part of entering it — a stronger
  // case for the notice than the co-speaker one, not a weaker one, and the
  // email is the only thing that tells them the profile exists and how to claim
  // it. Outside the transaction and never-fail: both documents are already
  // written, so a mail failure is REPORTED, never rolled back.
  await sendCoSpeakerAddedEmail({
    toEmail: newSpeaker.email,
    toName: newSpeaker.name,
    organizerName: organizerName || 'The organizers',
    proposalId: proposalDocument._id,
    proposalTitle: proposalDocument.title,
    role: 'speaker',
  }).catch((emailError) => {
    console.error(
      'Failed to send speaker added notification email:',
      emailError,
    )
    return false
  })

  return proposalDocument
}

/** Name and email of speakers on, or just taken off, an org-proved talk. */
async function speakerContacts(
  talkId: string,
  ids: string[],
): Promise<{ _id: string; name?: string; email?: string }[]> {
  try {
    return await clientWrite.fetch(
      // groq-global-scoped: the ids were read off a talk the caller has
      // ALREADY been proved to own by `requireDocumentInCurrentOrg`.
      `*[_type == "speaker" && _id in $ids]{ _id, name, email }`,
      { ids },
    )
  } catch (error) {
    console.error(
      'Failed to read removed speakers, so the email audience was not updated:',
      { talkId, error },
    )
    return []
  }
}

async function talkSpeakerIds(talkId: string): Promise<string[]> {
  const refs = await clientWrite.fetch<(string | null)[] | null>(
    // groq-global-scoped: keyed by an id the caller has ALREADY been proved to
    // own by `requireDocumentInCurrentOrg`; it reads back that same document.
    `*[_type == "talk" && _id == $id][0].speakers[]._ref`,
    { id: talkId },
  )
  // A talk with no speakers[] projects to null, not [].
  return (Array.isArray(refs) ? refs : []).filter(
    (ref): ref is string => typeof ref === 'string' && ref.length > 0,
  )
}

/**
 * Reconcile co-speakers that have been dropped from a proposal: cancel their
 * accepted `coSpeakerInvitation` documents (otherwise the invitation list keeps
 * showing a stale "accepted" entry) and delete the message notifications whose
 * thread they can no longer open (permanent phantom unread otherwise).
 *
 * Shared by BOTH removal routes, because there are two: `removeCoSpeaker`
 * passes its own transaction so the cancel commits atomically with the speaker
 * unset, while `admin.update` persists a trimmed `speakers[]` and calls this
 * afterwards. That second path is NOT atomic: if this throws, the speaker is
 * already off the proposal, so a retry computes an empty removal set and will
 * not re-run the reconcile — the stale invitation needs cleaning by hand.
 * The notification cleanup is never-fail: it must not fail the (already
 * committed) removal.
 */
async function reconcileRemovedCoSpeakers({
  proposalId,
  removedSpeakerIds,
  transaction,
}: {
  proposalId: string
  removedSpeakerIds: string[]
  transaction?: ReturnType<typeof clientWrite.transaction>
}): Promise<void> {
  const invitationIds: string[] = []
  for (const speakerId of removedSpeakerIds) {
    const ids = await clientWrite.fetch<string[]>(
      // groq-global-scoped: keyed by a proposal id access to which is already
      // proved by the caller — `getProposal`'s owner-or-organizer scope in
      // `removeCoSpeaker`, `requireDocumentInCurrentOrg` in `admin.update`.
      `*[_type == "coSpeakerInvitation"
            && proposal._ref == $proposalId
            && status == "accepted"
            && acceptedSpeaker._ref == $speakerId]._id`,
      { proposalId, speakerId },
    )
    invitationIds.push(...(ids || []))
  }

  if (transaction || invitationIds.length > 0) {
    const tx = transaction ?? clientWrite.transaction()
    for (const invitationId of invitationIds) {
      tx.patch(invitationId, (patch) =>
        patch.set({ status: 'canceled' as InvitationStatus }),
      )
    }
    await tx.commit()
  }

  for (const speakerId of removedSpeakerIds) {
    await deleteMessageNotificationsFor({
      proposalIds: [proposalId],
      speakerId,
    })
  }
}

/**
 * Take one speaker off a proposal: unset the reference and cancel their
 * accepted invitation(s) in one transaction, clean up message notifications
 * they can no longer open, and re-derive the thread's participants from the
 * REMAINING speakers (G2a snapshot sync), so the removed speaker does not
 * linger as a thread member. `speakers[0]` is the primary speaker; unsetting
 * it makes the next speaker primary. Callers check access and refuse removing
 * the last speaker; the write is gated on the revision they checked
 * (`rev`), so two concurrent removals cannot both pass that guard and leave
 * the talk with no speakers. A lost race answers CONFLICT.
 */
async function dropSpeakerFromProposal(
  proposalId: string,
  speakerId: string,
  speakerIds: string[],
  rev: string,
): Promise<void> {
  const transaction = clientWrite.transaction()
  transaction.patch(proposalId, (patch) =>
    patch.ifRevisionId(rev).unset([`speakers[_ref=="${speakerId}"]`]),
  )
  try {
    await reconcileRemovedCoSpeakers({
      proposalId,
      removedSpeakerIds: [speakerId],
      transaction,
    })
  } catch (error) {
    if ((error as { statusCode?: number }).statusCode === 409) {
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'This talk was just updated. Refresh and try again.',
        cause: error,
      })
    }
    throw error
  }
  await syncProposalConversationParticipants(
    proposalId,
    speakerIds.filter((id) => id !== speakerId),
  )
}

/**
 * Tell speakers they were taken off a talk: a hub row and an email. Skips the
 * actor (removing yourself needs no notice). Never throws: the removal is
 * already committed.
 */
async function notifyRemovedSpeakers({
  removed,
  proposalTitle,
  comment,
  conference,
  domain,
  actorId,
}: {
  removed: { _id: string; name?: string; email?: string }[]
  proposalTitle: string
  comment?: string
  conference: Conference
  domain?: string | null
  actorId: string
}): Promise<void> {
  const others = removed.filter((s) => s._id !== actorId)
  if (others.length === 0) return
  try {
    await createNotifications(
      others.map((s) => ({
        recipientId: s._id,
        conferenceId: conference._id,
        notificationType: 'proposal_status_changed' as const,
        title: `You are no longer a speaker on "${proposalTitle}"`,
        message: comment,
        actorId,
        link: '/cfp/list',
      })),
    )
  } catch (error) {
    console.error('Failed to notify removed speakers:', error)
  }
  for (const s of others) {
    const email = s.email
    if (!email || !domain) continue
    runAfterResponse(async () => {
      await sendCoSpeakerRemovedEmail({
        toEmail: email,
        toName: s.name || 'Speaker',
        proposalTitle,
        comment,
        conference,
        domain,
      })
    })
  }
}

/**
 * Helper function to delete an attachment and its associated file asset.
 * Exported ONLY for its tenancy refusal test — both procedures that use it
 * guard first, so the query-level refusal is unreachable through the router.
 */
export async function deleteAttachmentHelper(
  proposalId: string,
  attachmentKey: string,
  /**
   * The identity the read runs AS (S1, #863 pattern): the requester owns the
   * proposal or organizes the org of its conference. Both callers ALSO guard
   * before calling (admin path: `requireDocumentInCurrentOrg`; speaker path:
   * the owner-scoped `getProposal` read) — this predicate makes the helper safe
   * regardless of caller discipline, and a foreign id reads as nonexistent so
   * nothing is patched for it.
   */
  requester: { speakerId: string; orgIds: string[] },
) {
  // Get current proposal using GROQ query directly
  const proposal = await clientWrite.fetch<{
    _id: string
    attachments?: Array<{
      _key: string
      _type: 'fileAttachment' | 'urlAttachment'
      attachmentType?: string
      file?: { asset?: { _ref: string } }
    }>
  }>(
    // groq-global-scoped: owner ∨ organizer-org — `$speakerId in
    // speakers[]._ref || conference->organization._ref in $orgIds` (the #863 /
    // S7 shape); the owner arm is an identity field this rule's vocabulary
    // does not recognise.
    `*[_type == "talk" && _id == $id && ($speakerId in speakers[]._ref || conference->organization._ref in $orgIds)][0]{ _id, attachments }`,
    {
      id: proposalId,
      speakerId: requester.speakerId,
      orgIds: requester.orgIds,
    },
  )

  if (!proposal) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Proposal not found',
    })
  }

  // Find the attachment to delete
  const attachmentToDelete = proposal.attachments?.find(
    (a) => a._key === attachmentKey,
  )

  if (!attachmentToDelete) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Attachment not found',
    })
  }

  // Remove attachment from proposal first (must remove reference before deleting asset)
  const updatedAttachments =
    (proposal.attachments?.filter(
      (a) => a._key !== attachmentKey,
    ) as Attachment[]) || []

  const { proposal: updated, err } = await updateProposal(proposalId, {
    attachments: updatedAttachments,
  })

  if (err) {
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Failed to delete attachment',
      cause: err,
    })
  }

  if (!updated) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Proposal not found',
    })
  }

  // Now delete the asset from Sanity (after reference is removed)
  if (
    attachmentToDelete._type === 'fileAttachment' &&
    attachmentToDelete.file?.asset?._ref
  ) {
    try {
      await clientWrite.delete(attachmentToDelete.file.asset._ref)
    } catch (deleteError) {
      console.error('Failed to delete file asset:', deleteError)
      // Don't fail the operation if asset deletion fails - reference is already removed
    }
  }

  return { proposal: updated, attachmentToDelete }
}

/**
 * THE CFP SUBMISSION GATE: already-a-speaker, no duplicate OPEN invitation to
 * the same address, and the per-format co-speaker limit.
 *
 * Shared by `invitation.send` and `invitation.resend` because a renewal is a
 * new offer of a seat, not a formality — without it an organizer (or the
 * proposal OWNER, since `organizerProcedure` is owner-or-organizer) could park
 * an invitation until it lapsed, fill the seat, then resend the lapsed one and
 * land a third speaker on a two-speaker format. `invitation.respond`
 * deliberately does not re-check the limit, so nothing downstream catches it.
 *
 * This is the SUBMISSION path and it binds organizers too (#1023). The
 * permissive path is `admin.update`, where an organizer picks the speaker list
 * directly; that stays permissive and is not touched here.
 *
 * `invitedEmail` must already be `normalizeEmail`d — these guards REJECT, so
 * the wider NFKC-folding key fails CLOSED.
 */
function assertCoSpeakerSlotAvailable({
  proposal,
  invitedEmail,
  exceptInvitationId,
}: {
  proposal: ProposalExisting
  invitedEmail: string
  /** The invitation being RENEWED: it must not block or count against itself. */
  exceptInvitationId?: string
}): void {
  // Dangling speaker refs dereference to null and are filtered out.
  const existingSpeakers = extractSpeakersFromProposal(proposal)
  if (existingSpeakers.some((s) => normalizeEmail(s.email) === invitedEmail)) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message:
        'This person is already a speaker on this proposal and does not need an invitation.',
    })
  }

  // OPEN, not merely `status === 'pending'`. The stored `expired` status is
  // only ever written when the INVITEE clicks their link, so an invitation that
  // lapsed months ago still reads `pending` in Sanity. Counted as pending it
  // would permanently consume a co-speaker slot and block every re-invite to
  // the same address — observed on four confirmed CNDN 2026 talks, one lapsed
  // since May. Both guards below therefore ask whether the invitation is STILL
  // OPEN.
  const openInvitations = (proposal.coSpeakerInvitations || []).filter(
    (inv) =>
      // Only exclude when there is an actual id to exclude: a bare
      // `inv._id !== exceptInvitationId` also drops an invitation MISSING an
      // `_id` whenever nothing is being excluded (the `send` path), quietly
      // not counting it.
      !(exceptInvitationId && inv._id === exceptInvitationId) &&
      isInvitationOpen(inv),
  )
  if (
    openInvitations.some(
      (inv) => normalizeEmail(inv.invitedEmail) === invitedEmail,
    )
  ) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message:
        'A pending invitation already exists for this email address. Cancel it before sending a new one.',
    })
  }

  // The per-format limit counts current co-speakers and open invitations alike.
  const coSpeakerLimit = getCoSpeakerLimit(proposal.format)
  const speakerCount = extractSpeakerIds(proposal.speakers).length
  const currentCoSpeakers =
    Math.max(speakerCount - 1, 0) + openInvitations.length
  if (currentCoSpeakers >= coSpeakerLimit) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message:
        coSpeakerLimit === 0
          ? 'This talk format does not allow co-speakers.'
          : `This talk format allows at most ${coSpeakerLimit} co-speaker${coSpeakerLimit === 1 ? '' : 's'}, and that limit is already reached by current speakers and open invitations.`,
    })
  }
}

/**
 * Shared preamble for `invitation.remind` and `invitation.resend`.
 *
 * GUARD BEFORE FETCH. `requireDocumentInCurrentOrg` runs first, so a foreign or
 * wrong-typed id refuses without this module ever reading the document — the
 * same #746 shape `invitation.cancel` guards, and the same reason its refusal
 * is `NOT_FOUND`: the caller is not entitled to learn the id exists.
 *
 * Then the caller's access to the invitation's PROPOSAL is proved through
 * `getProposal` (owner or organizer-of-this-org), exactly as `cancel` does.
 */
async function loadInvitationForOrganizer(
  invitationId: string,
  ctx: {
    speaker: { _id: string }
    isOrgOrganizer: boolean
    orgId?: string | null
  },
): Promise<{
  invitation: CoSpeakerInvitationFull
  proposal: ProposalExisting
  proposalId: string
}> {
  await requireDocumentInCurrentOrg(invitationId, 'coSpeakerInvitation')

  const invitation = await getInvitationById(invitationId)
  if (!invitation) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Invitation not found' })
  }

  const proposalId =
    typeof invitation.proposal === 'object' &&
    invitation.proposal !== null &&
    '_id' in invitation.proposal
      ? invitation.proposal._id
      : undefined

  if (!proposalId) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'The proposal for this invitation no longer exists.',
    })
  }

  const { proposal, proposalError } = await getProposal({
    id: proposalId,
    speakerId: ctx.speaker._id,
    isOrganizer: ctx.isOrgOrganizer,
    organizerOrgId: ctx.orgId,
  })

  if (proposalError || !proposal || !proposal._id) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'You do not have permission to manage this invitation',
    })
  }

  // The resent email is branded with this domain's conference.
  await requireDocumentInCurrentConference(proposalId, 'talk')

  if (isInactiveProposal(proposal.status)) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: `This proposal has been ${proposal.status}, so its invitations can no longer be sent.`,
    })
  }

  return { invitation, proposal, proposalId }
}

/**
 * After a change to a confirmed talk's title, description or speakers: expire
 * the public programme and the Feedback Code index of its conference. Only
 * confirmed talks are in them, so a draft or submitted talk leaves both alone.
 */
function expirePublicTalkReads(
  talk: Pick<ProposalExisting, 'status' | 'conference'>,
  wasConfirmed = false,
) {
  if (!wasConfirmed && talk.status !== Status.confirmed) return
  const conferenceId = proposalConferenceId(talk.conference)
  if (!conferenceId) return
  expireProgrammeFeedbackLinks(conferenceId)
  expireFeedbackCodeIndex(conferenceId)
}

/** A talk's conference as either a reference or a dereferenced document. */
function proposalConferenceId(conference: unknown): string | undefined {
  const c = conference as { _ref?: string; _id?: string } | null | undefined
  return c?._ref ?? c?._id
}

/** What the attachment panels use of a talk after a change. */
const attachmentsOf = ({ _id, attachments }: ProposalExisting) => ({
  _id,
  attachments,
})

export const proposalRouter = router({
  // Get proposal by ID
  getById: organizerProcedure
    .input(IdParamSchema)
    .query(async ({ input, ctx }) => {
      try {
        const isOrganizer = ctx.isOrgOrganizer
        const { proposal, proposalError } = await getProposal({
          id: input.id,
          speakerId: ctx.speaker._id,
          isOrganizer,
          organizerOrgId: ctx.orgId,
          includeReviews: isOrganizer,
        })

        if (proposalError) {
          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed to fetch proposal',
            cause: proposalError,
          })
        }

        if (!proposal || !proposal._id) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Proposal not found',
          })
        }

        // Verify ownership if not organizer
        if (!isOrganizer) {
          const speakers = proposal.speakers || []
          const isSpeaker = speakers.some((s) => {
            if (typeof s === 'object' && '_id' in s) {
              return s._id === ctx.speaker._id
            }
            return false
          })

          if (!isSpeaker) {
            throw new TRPCError({
              code: 'FORBIDDEN',
              message: 'You do not have permission to view this proposal',
            })
          }
        }

        return proposal
      } catch (error) {
        if (error instanceof TRPCError) throw error

        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to fetch proposal',
          cause: error,
        })
      }
    }),

  // Create proposal (as draft or submitted)
  create: protectedProcedure
    .input(CreateProposalSchema)
    .mutation(async ({ input, ctx }) => {
      try {
        const { conference, error: confError } =
          await getConferenceForCurrentDomain({ includeTicketSetup: true })

        if (confError || !conference) {
          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed to get current conference',
            cause: confError,
          })
        }

        // ONE OF TWO ROUTES TO `submitted`, and every condition it must satisfy
        // — the CFP window, the submittable-formats gate and strict content
        // validation — lives in `assertMayBecomeSubmitted` so the other route
        // (`proposal.action`, below) cannot drift from it again. A new
        // submission rule belongs in the predicate, not here.
        //
        // Scoped to SUBMISSION: creating a DRAFT stays permitted with the CFP
        // closed and with no formats announced. A draft is explicitly the
        // incomplete-work path (it skips strict validation for the same
        // reason), and an API/CLI caller must be able to prepare one before the
        // window opens or before the organizers announce their formats.
        //
        // `contentSource: 'payload'` is what makes an unreadable topic entry a
        // refusal here rather than a silent drop — the caller sent it, so they
        // get told. `requireTopicsReferenceable` below refuses the same shape;
        // this fires first and with the same message.
        if (input.status !== Status.draft) {
          assertMayBecomeSubmitted({
            conference,
            content: input.data,
            contentSource: 'payload',
            lateSubmission: {
              token: input.lateSubmissionToken,
              email: ctx.speaker.email,
            },
          })
        }

        const { proposals: existingProposals } = await getProposals({
          speakerId: ctx.speaker._id,
          conferenceId: conference._id,
          returnAll: false,
        })

        const proposalCount = countActiveProposals(existingProposals)

        if (proposalCount >= 3) {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message:
              'You have reached the maximum of 3 proposals per conference. Please unsubmit or withdraw an existing proposal from your proposals list if you need to submit a new one.',
          })
        }

        const initialStatus =
          input.status === Status.draft ? Status.draft : Status.submitted

        // REFERENCE INJECTION (#731): see `requireTopicsReferenceable`. Nothing
        // exists yet, so there is no grandfathered set — every topic must be
        // this org's.
        assertSpeakerCapacity(input.data.capacity, undefined)
        await requireTopicsReferenceable(input.data.topics, [])

        const { proposal, err } = await createProposal(
          {
            ...input.data,
            speakers: [createReference(ctx.speaker._id)],
          } as ProposalInput,
          ctx.speaker._id,
          conference._id,
          initialStatus,
        )

        if (err || !proposal) {
          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed to create proposal',
            cause: err,
          })
        }

        // Notify organizers of a genuinely NEW submission (not a saved draft).
        // This create path does not publish a `proposal.status.changed` bus
        // event, so it fans out the hub rows and the Slack alert directly,
        // matching what a draft -> submitted `proposal.action` sends.
        if (initialStatus === Status.submitted) {
          // The whole notify block shares createNotifications' never-fail
          // contract: the proposal is already created at this point, so a
          // failure here (e.g. the organizer-id fetch) must not surface as a
          // create error to the submitting speaker.
          try {
            runAfterResponse(() =>
              notifyNewProposal(proposal, conference).catch((error) => {
                console.error('Failed to post new proposal to Slack:', error)
              }),
            )
            // TEAMS-2: proposal events route to the `cfp` team (all organizers
            // when it is not configured — the shared fallback contract).
            const organizerIds = await resolveRoutedOrganizerIds({
              conferenceId: conference._id,
              teamKey: 'cfp',
            })
            await createNotifications(
              organizerIds
                .filter((id) => id && id !== ctx.speaker._id)
                .map((id): NotificationInput => ({
                  recipientId: id,
                  conferenceId: conference._id,
                  notificationType: 'proposal_submitted',
                  title: `New proposal: "${proposal.title}"`,
                  actorId: ctx.speaker._id,
                  relatedProposalId: proposal._id,
                  link: `/admin/proposals/${proposal._id}`,
                })),
            )
          } catch (notifyError) {
            console.error(
              'Failed to notify organizers of new proposal:',
              notifyError,
            )
          }
        }

        return proposal
      } catch (error) {
        if (error instanceof TRPCError) throw error

        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to create proposal',
          cause: error,
        })
      }
    }),

  // Update proposal
  update: organizerProcedure
    .input(IdParamSchema.extend({ data: ProposalUpdateSchema }))
    .mutation(async ({ input, ctx }) => {
      try {
        const { proposal: existing, proposalError } = await getProposal({
          id: input.id,
          speakerId: ctx.speaker._id,
          isOrganizer: false,
        })

        if (proposalError) {
          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed to fetch proposal',
            cause: proposalError,
          })
        }

        if (!existing || !existing._id) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message:
              'Proposal not found or you do not have permission to edit it',
          })
        }

        if (!ctx.isOrgOrganizer && existing.conference) {
          const conferenceId =
            typeof existing.conference === 'object' &&
            '_id' in existing.conference
              ? existing.conference._id
              : typeof existing.conference === 'string'
                ? existing.conference
                : null

          if (conferenceId) {
            const { conference } = await getConferenceForCurrentDomain({
              includeTicketSetup: true,
            })
            if (conference && conference._id === conferenceId) {
              const { isConferenceOver, isCfpOpen } =
                await import('@/lib/conference/state')
              if (isConferenceOver(conference)) {
                throw new TRPCError({
                  code: 'FORBIDDEN',
                  message:
                    'Cannot edit proposal after conference has ended. Contact organizers if you need to make changes.',
                })
              }
              if (
                !isCfpOpen(conference) &&
                existing.status !== Status.accepted &&
                existing.status !== Status.confirmed
              ) {
                throw new TRPCError({
                  code: 'FORBIDDEN',
                  message:
                    'The Call for Papers has closed and proposals can no longer be edited. If you need to make changes, please contact the organizers and we&apos;ll be happy to help.',
                })
              }
            }
          }
        }

        if (Object.keys(input.data).length === 0) {
          return { _id: existing._id }
        }

        // Block speakers from mutating schedule-critical fields after acceptance
        if (
          !ctx.isOrgOrganizer &&
          (existing.status === Status.accepted ||
            existing.status === Status.confirmed)
        ) {
          if (input.data.format && input.data.format !== existing.format) {
            throw new TRPCError({
              code: 'FORBIDDEN',
              message:
                'Format cannot be changed after acceptance. Please contact the organizers.',
            })
          }
          if (input.data.level && input.data.level !== existing.level) {
            throw new TRPCError({
              code: 'FORBIDDEN',
              message: 'Level cannot be changed after acceptance.',
            })
          }
          if (
            input.data.language &&
            input.data.language !== existing.language
          ) {
            throw new TRPCError({
              code: 'FORBIDDEN',
              message: 'Language cannot be changed after acceptance.',
            })
          }
          const oldCapacity = existing.capacity ?? null
          const newCapacity =
            input.data.capacity !== undefined
              ? (input.data.capacity ?? null)
              : oldCapacity
          if (newCapacity !== oldCapacity) {
            throw new TRPCError({
              code: 'FORBIDDEN',
              message: 'Workshop capacity cannot be changed after acceptance.',
            })
          }
        }

        // Enforce strict validation for non-draft proposals. The existing
        // proposal has dereferenced speaker objects (not references) and
        // the update payload never contains speakers, so exclude them from
        // the merged document before validating.
        if (existing.status !== Status.draft) {
          const merged = { ...existing, ...input.data, speakers: undefined }
          const strict = ProposalInputSchema.safeParse(merged)
          if (!strict.success) {
            const fieldErrors = strict.error.issues.map((i) => i.message)
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: `Please fix the following: ${fieldErrors.join('. ')}`,
            })
          }
        }

        // Organizers of the proposal's own org may set up to the schema's 500.
        const isOrganizerForProposal =
          ctx.isOrgOrganizer &&
          !!ctx.orgId &&
          existing._organizationId === ctx.orgId
        if (!isOrganizerForProposal) {
          assertSpeakerCapacity(
            input.data.capacity,
            existing.capacity ?? undefined,
          )
        }

        // REFERENCE INJECTION (#731): `getProposal` above proved the TALK is the
        // caller's; it says nothing about the topic ids being written INTO it.
        // `existing.topics` is the dereferenced current set — the grandfathered
        // ids that may be re-sent unchecked.
        await requireTopicsReferenceable(
          input.data.topics,
          topicIdsOf(existing.topics),
        )

        // Last before the patch, once nothing else can refuse the edit. An
        // organizer who speaks at the workshop gets here past the
        // after-acceptance rule above.
        const { capacity, ...data } = input.data
        const promotion =
          capacity !== undefined
            ? await changeTalkCapacity(input.id, capacity, data)
            : null
        const { proposal, err } = await updateProposal(input.id, data)

        if (err) {
          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed to update proposal',
            cause: err,
          })
        }

        if (!proposal) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Proposal not found',
          })
        }

        // After the patch: the talk is stored as this edit leaves it, which
        // is what the sender judges it by (#1357).
        if (promotion) {
          await deliverPromotionEmails(
            promotion.conferenceId,
            promotion.promoted,
          )
        }

        expirePublicTalkReads(proposal, existing.status === Status.confirmed)
        return { _id: proposal._id }
      } catch (error) {
        if (error instanceof TRPCError) throw error

        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to update proposal',
          cause: error,
        })
      }
    }),

  /**
   * ORGANIZER-ONLY: create a co-speaker's profile outright and put them on the
   * proposal, instead of emailing an invitation and waiting for it to be
   * accepted. For the co-speaker who will not act on the invitation.
   *
   * WHAT IS CREATED IS A CLAIMABLE PLACEHOLDER, not a login identity. The shape
   * is `createSpeaker`'s, shared with `speaker.admin.create`:
   * no `knownEmails` (provider-verified only, #808) and no `providers`. The
   * organizer-typed address is stored as the DISPLAY `email` only, which is
   * what lets the person adopt the profile later through the ordinary
   * login/merge path rather than getting a second, duplicate document.
   *
   * `adminProcedure`, NOT `organizerProcedure`: the latter also passes for the
   * proposal's own owner, and a speaker must never be able to fabricate a
   * co-speaker profile. The UI gate in `ProposalCoSpeaker` is affordance; this
   * is the control.
   *
   * DELIBERATELY NOT ENFORCED: the per-format speaker limit (#1030). The limit
   * is the submission gate for speakers; an organizer adding a real co-speaker
   * to a real talk may exceed it.
   */
  addCoSpeakerProfile: adminProcedure
    .input(AddCoSpeakerProfileSchema)
    .mutation(async ({ input, ctx }) => {
      try {
        // TENANCY: `input.proposalId` is client input and we are about to patch
        // it, so prove it is a `talk` of THIS request's org before anything
        // else — guard before fetch, so a foreign proposal never loads.
        const orgId = await requireDocumentInCurrentOrg(
          input.proposalId,
          'talk',
        )

        const { proposal, proposalError } = await getProposal({
          id: input.proposalId,
          speakerId: ctx.speaker._id,
          isOrganizer: true,
          organizerOrgId: orgId,
        })

        if (proposalError || !proposal || !proposal._id) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Proposal not found',
          })
        }

        if (isInactiveProposal(proposal.status)) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: `Cannot add co-speakers to a proposal that has been ${proposal.status}.`,
          })
        }

        // `normalizeEmail` for every on-proposal comparison below, exactly as
        // `invitation.send` does: these checks REJECT, so the wider
        // NFKC-folding key rejects more and fails CLOSED.
        const matchEmail = normalizeEmail(input.email)

        // A DECLINED INVITATION IS AN EXPLICIT "NO", and this refusal is keyed
        // on the ADDRESS, not on which route the operator took. Gating it
        // behind `fromInvitationId` would have enforced nothing: typing the
        // same address into the plain "create the profile yourself" step
        // reaches this mutation with no invitation id, and the person would
        // become a speaker anyway — and then vanish from the invitation list,
        // because an invitee who is a speaker is rendered as their speaker row
        // (`ProposalCoSpeaker`). The declined document would stand in Sanity
        // with nothing on the page saying anybody had said no.
        //
        // This does not trap the organizer. A declined row's `Remove` cancels
        // the invitation, and the profile can then be created deliberately —
        // one explicit act instead of a silent override.
        const declinedInvitation = (proposal.coSpeakerInvitations || []).find(
          (inv) =>
            inv.status === 'declined' &&
            normalizeEmail(inv.invitedEmail) === matchEmail,
        )
        if (declinedInvitation) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message:
              'This person declined an invitation to this proposal. Creating a profile would override that answer. Remove the declined invitation first if you still mean to add them.',
          })
        }

        // UPGRADING AN INVITATION. The operator did not type this person in;
        // they pressed "Create profile" on an invitation row, and the form was
        // prefilled from it. Everything below still runs — this block only
        // REFUSES the invitations that may not be upgraded. (Declined is
        // already refused above, for every route.)
        //
        // The address must still match the invitation. The supersede below is
        // keyed on the EMAIL, so an operator who edited the address in the
        // prefilled form would create a profile for someone else and leave the
        // invitation standing — refuse instead of writing a second cancel path.
        if (input.fromInvitationId) {
          const invitation = (proposal.coSpeakerInvitations || []).find(
            (inv) => inv._id === input.fromInvitationId,
          )
          if (!invitation) {
            throw new TRPCError({
              code: 'NOT_FOUND',
              message: 'That invitation is not on this proposal.',
            })
          }
          if (RESOLVED_INVITATION_STATUSES.includes(invitation.status)) {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: `This invitation was already ${invitation.status} and cannot be turned into a profile.`,
            })
          }
          if (normalizeEmail(invitation.invitedEmail) !== matchEmail) {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message:
                'The email must match the invitation. To use a different address, cancel the invitation and create the profile on its own.',
            })
          }
        }

        // DUPLICATE GUARD. Creating a second speaker document for a person the
        // dataset already holds is this codebase's most common data bug and the
        // main risk of this endpoint, so an address already known here refuses
        // and points the operator at the existing profile.
        //
        // The dataset probe compares with GROQ `lower()` (i.e.
        // `canonicalEmail`) because GROQ cannot fold.
        const existingSpeakers = extractSpeakersFromProposal(proposal)
        if (
          existingSpeakers.some((s) => normalizeEmail(s.email) === matchEmail)
        ) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'This person is already a speaker on this proposal.',
          })
        }

        // GLOBAL, not org-scoped. A document at ANOTHER tenant still wins the
        // login race (`findSpeakerByProvider` short-circuits before any email
        // matching), so a placeholder created alongside it could never be
        // claimed — the notification would promise something the login path
        // cannot deliver. See `findSpeakerByEmailForOrganizerCreate`.
        //
        // The refusal for a person this org CANNOT see says only that a
        // profile exists. It names no conference, organization, person or id:
        // the organizer learns one bit about an address they typed
        // themselves, and nothing about another tenant's roster.
        const existing = await findSpeakerByEmailForOrganizerCreate(
          input.email,
          orgId,
        )
        if (existing) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: existing.name
              ? `A speaker profile for this email already exists (${existing.name}). Add that existing profile as a speaker instead of creating a second one.`
              : 'A speaker profile already exists for this email address. Ask them to sign in with it — they will then appear in the speaker picker and can be added as an existing speaker.',
          })
        }

        const speakerIds = extractSpeakerIds(proposal.speakers)

        // The per-format limit is waived for organizers, the ABUSE ceiling is
        // not: `ProposalAdminUpdateSchema` refuses a speakers[] longer than
        // this, and a mutation that appends one at a time must not be the way
        // round it. (Two concurrent calls can still land on the same count —
        // Sanity gives us no conditional append — but that races by one, not
        // without bound.)
        if (speakerIds.length >= MAX_SPEAKERS_PER_PROPOSAL) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: `This proposal already has the maximum of ${MAX_SPEAKERS_PER_PROPOSAL} speakers.`,
          })
        }

        // ANY UNRESOLVED INVITATION TO THIS ADDRESS IS NOW MOOT — the person is
        // a speaker, so there is nothing left to answer. Canceled in the SAME
        // transaction so the two states can never disagree, using the same
        // `canceled` terminal state `reconcileRemovedCoSpeakers` uses.
        //
        // Unresolved INCLUDES lapsed: leaving one behind parks an `expired`
        // row against someone who is now a speaker. See
        // `RESOLVED_INVITATION_STATUSES`.
        //
        // This is also the one and only cancel path for an upgrade — there is
        // no second write keyed on `input.fromInvitationId`, because the guard
        // above already pinned that invitation's address to `matchEmail`.
        const supersededInvitationIds = (proposal.coSpeakerInvitations || [])
          .filter(
            (inv) =>
              !RESOLVED_INVITATION_STATUSES.includes(inv.status) &&
              normalizeEmail(inv.invitedEmail) === matchEmail &&
              inv._id,
          )
          .map((inv) => inv._id!)

        const newSpeakerId = uuidv4()

        // ONE transaction: the profile and its place on the proposal land
        // together, so a failed append can never leave an orphaned placeholder
        // person nobody asked for. The appended id is SERVER-MINTED for a
        // document created in this org in the same transaction — it is not
        // client input, which is why `requireSpeakersInCurrentOrg` (the guard
        // for client-supplied reference ids) has nothing to check here.
        const transaction = clientWrite.transaction()
        await createSpeaker(
          {
            name: input.name,
            email: input.email,
            title: input.title,
            bio: input.bio,
            orgId,
          },
          { id: newSpeakerId, transaction },
        )
        transaction.patch(input.proposalId, (patch) =>
          patch
            .setIfMissing({ speakers: [] })
            .append('speakers', [createReferenceWithKey(newSpeakerId)]),
        )
        for (const invitationId of supersededInvitationIds) {
          transaction.patch(invitationId, (patch) =>
            patch.set({ status: 'canceled' as InvitationStatus }),
          )
        }
        await transaction.commit()
        expirePublicTalkReads(proposal)

        // SNAPSHOT SYNC (G2a), mirroring invitation acceptance: keep the
        // proposal thread's participants[] in step with the new co-speaker.
        // Never-fail / no-op without a thread.
        await syncProposalConversationParticipants(input.proposalId, [
          ...speakerIds,
          newSpeakerId,
        ])

        // The notification is NOT an invitation — no token, nothing to accept.
        // It exists so nobody is put on a programme without being told, which
        // is why the address is required. Outside the transaction and
        // never-fail: the profile is already created and on the proposal, so a
        // mail failure is REPORTED, never rolled back.
        const notified = await sendCoSpeakerAddedEmail({
          toEmail: input.email,
          toName: input.name,
          organizerName: ctx.user?.name || 'The organizers',
          proposalId: input.proposalId,
          proposalTitle: proposal.title,
        }).catch((emailError) => {
          console.error(
            'Failed to send co-speaker added notification email:',
            emailError,
          )
          return false
        })

        return {
          speaker: {
            _id: newSpeakerId,
            name: input.name,
            email: canonicalEmail(input.email),
            title: input.title,
          },
          // `false` means the send failed — there is always an address.
          notified,
          supersededInvitationIds,
        }
      } catch (error) {
        if (error instanceof TRPCError) throw error

        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to create the co-speaker profile',
          cause: error,
        })
      }
    }),

  // Remove a co-speaker from a proposal. Speakers on the proposal can
  // remove other speakers (not themselves); organizers can remove anyone.
  removeCoSpeaker: organizerProcedure
    .input(RemoveCoSpeakerSchema)
    .mutation(async ({ input, ctx }) => {
      try {
        const isOrganizer = ctx.isOrgOrganizer

        // getProposal scopes the query to the caller's speaker id unless
        // they are an organizer, so this doubles as the ownership check
        const { proposal, proposalError } = await getProposal({
          id: input.proposalId,
          speakerId: ctx.speaker._id,
          isOrganizer,
          organizerOrgId: ctx.orgId,
        })

        if (proposalError) {
          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed to fetch proposal',
            cause: proposalError,
          })
        }

        if (!proposal || !proposal._id) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message:
              'Proposal not found or you do not have permission to manage its speakers',
          })
        }

        // The owner arm of the read also admits the caller's OWN foreign-tenant
        // proposal; organizer privileges below (remove anyone, remove the
        // primary speaker) apply only when the proposal is in the REQUEST org.
        const isOrganizerForProposal =
          isOrganizer && !!ctx.orgId && proposal._organizationId === ctx.orgId

        if (!isOrganizerForProposal && input.speakerId === ctx.speaker._id) {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message:
              'You cannot remove yourself from a proposal. Ask a co-speaker to remove you, or contact the organizers.',
          })
        }

        const speakerIds = extractSpeakerIds(proposal.speakers)

        if (!speakerIds.includes(input.speakerId)) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'This person is not currently a speaker on this proposal.',
          })
        }

        // speakers[0] is the proposal's primary speaker (its author).
        // Only organizers may remove them.
        if (!isOrganizerForProposal && input.speakerId === speakerIds[0]) {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message:
              'The primary speaker cannot be removed from the proposal. Contact the organizers if this is needed.',
          })
        }

        if (speakerIds.length <= 1) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message:
              'Cannot remove the only speaker on this proposal. A proposal must always have at least one speaker.',
          })
        }

        await dropSpeakerFromProposal(
          input.proposalId,
          input.speakerId,
          speakerIds,
          proposal._rev,
        )
        expirePublicTalkReads(proposal)
        const talkConferenceId = proposalConferenceId(proposal.conference)
        const speakers = ((proposal.speakers ?? []) as Speaker[]).filter(
          (s) => s?._id,
        )
        const removed = speakers.find((s) => s._id === input.speakerId)
        removeFromAudienceAfterResponse(
          input.proposalId,
          { status: proposal.status, conferenceId: talkConferenceId },
          removed ? [removed] : [],
          speakers.filter((s) => s._id !== input.speakerId),
        )

        // Only for a talk of the host conference: the notice carries its
        // branding, and the owner arm admits a talk of another tenant.
        const { conference, domain } = await getConferenceForCurrentDomain({
          includeTicketSetup: true,
        })
        if (conference && removed && talkConferenceId === conference._id) {
          await notifyRemovedSpeakers({
            removed: [removed],
            proposalTitle: proposal.title ?? 'Proposal',
            conference,
            domain,
            actorId: ctx.speaker._id,
          })
        }

        return { success: true }
      } catch (error) {
        if (error instanceof TRPCError) throw error

        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to remove co-speaker',
          cause: error,
        })
      }
    }),

  // Execute proposal action (submit, withdraw, etc.)
  action: organizerProcedure
    .input(
      IdParamSchema.extend(ProposalActionSchema.shape).superRefine(
        requireWithdrawalReason,
      ),
    )
    .mutation(async ({ input, ctx }) => {
      try {
        const {
          id,
          action,
          notify,
          forceEmail,
          comment,
          reason,
          revokeTicket,
        } = input

        // Get conference context. The confirm action publishes an event whose
        // speaker-ticket handler mails the speaker invite link, so this read
        // opts into it. The mutation returns only the new status, so the link
        // never reaches the client.
        const {
          conference,
          domain,
          error: confError,
        } = await getConferenceForCurrentDomain({
          includeSpeakerRegistrationLink: true,
          includeTicketSetup: true,
        })

        if (confError || !conference) {
          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed to get current conference',
            cause: confError,
          })
        }

        // Get proposal and verify access
        const { proposal, proposalError } = await getProposalSanity({
          id,
          speakerId: ctx.speaker._id,
          isOrganizer: ctx.isOrgOrganizer,
          organizerOrgId: ctx.orgId,
        })

        if (proposalError || !proposal || proposal._id !== id) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Proposal not found or you do not have permission',
          })
        }

        // WHICH ARM ADMITTED US? The owner-∨-organizer read also matches the
        // caller's OWN proposal at a FOREIGN tenant (owner arm), and being an
        // organizer of the request org says nothing about that document. Grant
        // organizer transitions (accept/reject/confirm/…) only when the
        // proposal actually belongs to the REQUEST org; otherwise the caller
        // acts as the owner they are (withdraw etc. stay available).
        const isOrganizerForProposal =
          ctx.isOrgOrganizer &&
          !!ctx.orgId &&
          proposal._organizationId === ctx.orgId

        // Validate action using state machine
        const { status, isValidAction } = actionStateMachine(
          proposal.status,
          action,
          isOrganizerForProposal,
        )

        if (!isValidAction) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: `Invalid action ${action} for status ${proposal.status}`,
          })
        }

        // Block unsubmit after CFP closes — speakers should withdraw instead
        if (action === Action.unsubmit && !isOrganizerForProposal) {
          const { isCfpOpen } = await import('@/lib/conference/state')
          if (!isCfpOpen(conference)) {
            throw new TRPCError({
              code: 'FORBIDDEN',
              message:
                'The Call for Papers has closed. You can no longer move proposals back to draft. Use withdraw instead if you want to remove your proposal.',
            })
          }
        }

        // Block speaker self-withdrawal within the pre-conference cutoff window.
        // Organizers keep the ability to act on behalf of speakers this close
        // to the event; only self-service withdrawal is closed (#251).
        if (action === Action.withdraw && !isOrganizerForProposal) {
          const { isWithdrawalCutoffActive } =
            await import('@/lib/conference/state')
          if (isWithdrawalCutoffActive(conference)) {
            throw new TRPCError({
              code: 'FORBIDDEN',
              message:
                'Withdrawals are closed within 14 days of the event — please contact the organizers.',
            })
          }
        }

        // THE OTHER ROUTE TO `submitted`. `proposal.create` is not the only way
        // a proposal reaches that status — this action performs the
        // draft → submitted transition, and it is the path `ProposalForm` uses
        // for an existing draft. Both routes now ask the SAME predicate, which
        // is the point: three separate audits found three separate conditions
        // that `create` enforced and this route did not (#824, #833, #837),
        // because each was written twice.
        //
        // The content being promoted is already stored, so the DOCUMENT is what
        // the predicate parses — in READ shape, which it folds back itself.
        // `contentSource: 'stored'` is what tells it these topics are
        // pre-existing data (a `topics[]->` projection yields `null` for a
        // since-deleted topic), so an unreadable entry is logged and tolerated
        // rather than stranding the speaker; at least one READABLE topic is
        // still required. Applies to organizers too, deliberately: an
        // invalid or out-of-window
        // submission is wrong whoever promotes it. (The 3-proposal cap below is
        // the opposite call — a per-speaker fairness rule organizers override.)
        if (proposal.status === Status.draft && status === Status.submitted) {
          // The owner arm of the read returns the speaker's draft at ANY
          // tenant, while the CFP window and late link are judged against the
          // HOST conference. Submit only where the draft belongs.
          if (proposalConferenceId(proposal.conference) !== conference._id) {
            throw new TRPCError({
              code: 'FORBIDDEN',
              message: 'This proposal belongs to another conference',
            })
          }
          assertMayBecomeSubmitted({
            conference,
            content: proposal,
            contentSource: 'stored',
            lateSubmission: {
              token: input.lateSubmissionToken,
              email: ctx.speaker.email,
            },
          })
        }

        // Enforce cap when submitting a draft (draft → submitted transition)
        if (
          proposal.status === Status.draft &&
          status === Status.submitted &&
          !isOrganizerForProposal
        ) {
          const { proposals: existingProposals } = await getProposals({
            speakerId: ctx.speaker._id,
            conferenceId: conference._id,
            returnAll: false,
          })

          if (countActiveProposals(existingProposals) >= 3) {
            throw new TRPCError({
              code: 'FORBIDDEN',
              message:
                'You have reached the maximum of 3 proposals per conference. Please unsubmit or withdraw an existing proposal from your proposals list if you need to submit a new one.',
            })
          }
        }

        // Handle deletion separately
        if (status === Status.deleted) {
          const { err: deleteError, deleted } = await deleteProposal(id)
          if (deleteError) {
            if (deleteError instanceof ProposalDeletionBlockedError) {
              throw new TRPCError({
                code: 'PRECONDITION_FAILED',
                message: deleteError.message,
              })
            }
            throw new TRPCError({
              code: 'INTERNAL_SERVER_ERROR',
              message: 'Failed to delete proposal',
              cause: deleteError,
            })
          }
          afterTalkDeleted(id, deleted)
          return { proposalStatus: Status.deleted }
        }

        // Update proposal status, persisting the withdrawal reason (#212) so it
        // stays visible to organizers on the proposal itself. For confirm we
        // gate the write on the exact revision we validated against, so two
        // near-simultaneous confirms (double-click / client retry) can't both
        // promote accepted→confirmed and fire the speaker-ticket handler twice
        // (duplicate coupon + email). The loser's patch fails the revision
        // check and never publishes.
        const { proposal: updatedProposal, err: updateErr } =
          await updateProposalStatus(
            id,
            status,
            action === Action.withdraw ? reason : undefined,
            action === Action.confirm ? proposal._rev : undefined,
          )

        if (updateErr) {
          // A failed ifRevisionID patch is a Sanity ClientError with
          // statusCode 409 — key on that (reliable) rather than the message
          // text, which isn't guaranteed to contain any specific token. Keep a
          // message match only as a defensive fallback.
          const conflictStatus =
            (updateErr as { statusCode?: number }).statusCode === 409
          const isConcurrentConflict =
            action === Action.confirm &&
            (conflictStatus ||
              /revision|conflict|mismatch|409/i.test(
                updateErr.message ?? String(updateErr),
              ))

          throw new TRPCError({
            code: isConcurrentConflict ? 'CONFLICT' : 'INTERNAL_SERVER_ERROR',
            message: isConcurrentConflict
              ? 'This proposal was just updated. Refresh and try again.'
              : 'Failed to update proposal status',
            cause: updateErr,
          })
        }

        // A talk that stops being confirmed must stop resolving its Feedback
        // Code at once, and a newly confirmed one must start (speaker feedback
        // spec §5.1). Only confirmed talks are in the index, so no other
        // transition flushes it. The TALK's conference: the owner arm admits
        // a proposal of another tenant.
        const talkConference = updatedProposal.conference
        const talkConferenceId =
          talkConference && '_ref' in talkConference
            ? talkConference._ref
            : talkConference?._id
        const touchesConfirmed =
          proposal.status === Status.confirmed || status === Status.confirmed
        if (talkConferenceId && touchesConfirmed) {
          expireFeedbackCodeIndex(talkConferenceId)
        }
        // Cached speaker lists (e.g. /admin/speakers) show talk status. At once
        // when `/program` may show the talk: a background refresh could store
        // the old one for another hour.
        if (talkConferenceId) {
          revalidateTag(
            conferenceTag(talkConferenceId),
            touchesConfirmed || status === Status.withdrawn
              ? { expire: 0 }
              : 'default',
          )
        }

        // An organizer withdrawing their OWN talk is a speaker self-withdraw:
        // no "the organizers withdrew your talk" email or message to
        // themselves, no ticket request.
        const isSelfWithdraw =
          action === Action.withdraw &&
          extractSpeakerIds(proposal.speakers).includes(ctx.speaker._id)
        const actsAsOrganizer = isOrganizerForProposal && !isSelfWithdraw

        // Tickets are only issued on confirm, so only a confirmed talk can
        // have one to cancel. A speaker withdrawing their own confirmed talk
        // cannot tick "revoke ticket", so the list always goes along then.
        const ticketCancellation =
          proposal.status === Status.confirmed &&
          (isSelfWithdraw ||
            (revokeTicket &&
              actsAsOrganizer &&
              (action === Action.cancel || action === Action.withdraw)))
            ? await speakersWithoutOtherConfirmedTalk(
                proposal.speakers as Speaker[],
                id,
                talkConferenceId,
              )
            : undefined

        // Messaging M4/S2: a decision comment lands in the proposal's message
        // thread, so every speaker on the talk keeps it with the rest of the
        // conversation.
        //
        // Accept/reject/waitlist/remind: add the message but SKIP the fan-out
        // (notifyNewMessage) — the decision status rail (hub notification +
        // decision email, published below) already carries the comment.
        //
        // Cancel/withdraw: the thread message IS the delivery. It is always
        // posted (with a stock line when there is no comment) and fans out
        // through notifyNewMessage, so the hub + per-speaker email preference
        // apply, and for a speaker-authored withdrawal the organizer paths
        // (hub, org-contact copy, Slack). The one exception is an organizer
        // ticking "Force email": the formal email then goes out, and fanning
        // the message out too would email the speaker twice.
        //
        // Never-fail: the status change is already committed.
        const isRemoval = action === Action.cancel || action === Action.withdraw
        const trimmedComment = comment?.trim()
        const trimmedReason = reason?.trim()
        let relayBody: string | undefined
        if (isRemoval && actsAsOrganizer) {
          relayBody =
            trimmedComment ||
            trimmedReason ||
            `Your talk "${proposal.title}" has been ${action === Action.cancel ? 'canceled' : 'withdrawn'} by the organizers.`
        } else if (action === Action.withdraw && trimmedReason) {
          relayBody = `Withdrawn: ${trimmedReason}`
        } else if (actsAsOrganizer && COMMENT_RELAY_ACTIONS.includes(action)) {
          relayBody = trimmedComment
        }
        const fanOut = isRemoval && !(actsAsOrganizer && forceEmail)
        // Set only when the message fanned out, so it can stand in for the
        // organizer status alert.
        let postedToThread = false
        // Another request posted this talk's withdrawal just before.
        let alreadyWithdrawn = false
        // A cancel/withdraw message belongs in the talk's own conference
        // thread; the owner arm admits a proposal of another conference.
        const foreignTalk = isRemoval && talkConferenceId !== conference._id
        if (relayBody && foreignTalk) {
          console.warn(
            `Not posting the ${action} message for proposal ${id}: it belongs to conference ${talkConferenceId}, not ${conference._id}`,
          )
        } else if (relayBody) {
          try {
            const conversationId = await ensureProposalConversation({
              conferenceId: conference._id,
              proposalId: id,
              proposalTitle: proposal.title ?? 'Proposal',
              createdById: ctx.speaker._id,
              // Party model (G1): the proposal's current speakers seed the
              // dual-written participants[] (see ensureProposalConversation).
              proposalSpeakerIds: extractSpeakerIds(proposal.speakers),
            })
            const message = await addMessage({
              conversationId,
              authorId: ctx.speaker._id,
              // One message per withdrawal, however many requests post it.
              ...(action === Action.withdraw && {
                messageId: withdrawnMessageId(id),
              }),
              body: relayBody,
              origin: 'system',
              category: 'proposal_status',
            })
            if (fanOut) {
              const conversation = await getConversationById(conversationId)
              if (conversation) {
                // An organizer-authored message skips the organizer paths
                // (Slack, org-contact copy), so for an organizer who withdraws
                // their own talk the status alerts must still fire.
                postedToThread = actsAsOrganizer || !ctx.isOrgOrganizer
                runAfterResponse(() =>
                  notifyNewMessage({
                    conversation,
                    message,
                    authorId: ctx.speaker._id,
                    conference,
                  }),
                )
              }
            }
          } catch (error) {
            if (error instanceof MessageExistsError) {
              alreadyWithdrawn = true
              console.warn(
                `Withdrawal of proposal ${id} was already announced; nobody is told again`,
              )
            } else {
              console.error(
                'Failed to mirror decision comment into the proposal thread:',
                error,
              )
            }
          }
        }

        // Publish status change event for notifications
        const statusChangeEvent: ProposalStatusChangeEvent = {
          eventType: 'proposal.status.changed',
          timestamp: new Date(),
          proposal: updatedProposal,
          previousStatus: proposal.status,
          newStatus: status,
          action,
          conference,
          speakers: proposal.speakers as Speaker[],
          metadata: {
            triggeredBy: {
              speakerId: ctx.speaker._id,
              isOrganizer: actsAsOrganizer,
            },
            // Cancel/withdraw: the formal email goes out only when forced;
            // the thread message below is the normal channel.
            shouldNotify: isSelfWithdraw
              ? false
              : isRemoval
                ? forceEmail
                : notify,
            comment,
            reason: action === Action.withdraw ? reason : undefined,
            postedToThread,
            ticketCancellation,
            domain,
          },
        }

        // Handed to `after()` (Vercel's `waitUntil` underneath), NOT left as a
        // floating promise. Subscribers make several serialized round-trips per
        // speaker (ticket types -> provider invitation -> Resend -> Sanity
        // write); a bare floating promise races the serverless instance being
        // frozen once the response flushes, which dropped speaker-ticket
        // issuance mid-loop in production. The caller still does not wait.
        //
        // The event routes Slack, organizer alerts, email branding and ticket
        // issuance by its conference, so a talk of another conference (admitted
        // by the owner arm) publishes with the TALK's own conference. If that
        // cannot be loaded, publish nothing rather than reach the wrong
        // organizers.
        let publish = true
        if (talkConferenceId && talkConferenceId !== conference._id) {
          const own = await getConferenceById(talkConferenceId, {
            includeSpeakerRegistrationLink: true,
            includeTicketSetup: true,
          }).catch(() => null)
          if (own) {
            statusChangeEvent.conference = own.conference
            statusChangeEvent.metadata.domain = own.domain
          } else {
            publish = false
            console.warn(
              `Not publishing the ${action} event for proposal ${id}: its conference ${talkConferenceId} could not be loaded`,
            )
          }
        }
        if (alreadyWithdrawn) {
          // The request that posted the message told everyone. Removing the
          // speakers from the audience sends nothing and is safe to repeat.
          runAfterResponse(() =>
            handleAudienceUpdate(statusChangeEvent).catch((error) => {
              console.error('Failed to update the audience:', error)
            }),
          )
        } else if (publish) {
          runAfterResponse(() =>
            eventBus.publish(statusChangeEvent).catch((error) => {
              console.error('Failed to publish status change event:', error)
            }),
          )
        }

        return { proposalStatus: updatedProposal.status }
      } catch (error) {
        if (error instanceof TRPCError) throw error

        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to execute proposal action',
          cause: error,
        })
      }
    }),

  // Admin operations
  admin: router({
    // Signed, time-limited link that lets a speaker submit after the CFP has
    // closed (#249). Bound to this conference, optionally to one email.
    createLateSubmissionLink: adminProcedure
      .input(
        z.object({
          email: z.string().email().optional(),
          expiresInDays: z.number().int().min(1).max(30).default(3),
        }),
      )
      .mutation(async ({ input }) => {
        const { conference, domain } = await getConferenceForCurrentDomain({
          includeTicketSetup: true,
        })
        if (!conference?._id || !domain) {
          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed to get current conference',
          })
        }
        const expiresAt = Date.now() + input.expiresInDays * 86_400_000
        const token = mintLateSubmissionToken({
          conferenceId: conference._id,
          exp: expiresAt,
          email: input.email,
        })
        return {
          url: `https://${domain}/cfp/submit?token=${encodeURIComponent(token)}`,
          expiresAt: new Date(expiresAt).toISOString(),
        }
      }),

    // List all proposals (admin)
    list: adminProcedure
      .input(ProposalFilterSchema)
      .query(async ({ input, ctx }) => {
        try {
          const conferenceId = await resolveConferenceId()

          const { proposals, proposalsError } = await listOrganizerProposals(
            conferenceId,
            input,
            ctx.speaker._id,
          )

          if (proposalsError) {
            throw new TRPCError({
              code: 'INTERNAL_SERVER_ERROR',
              message: 'Failed to fetch proposals',
              cause: proposalsError,
            })
          }

          return proposals
        } catch (error) {
          if (error instanceof TRPCError) throw error

          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed to fetch proposals',
            cause: error,
          })
        }
      }),

    // Take one speaker off a multi-speaker talk (they dropped out) without
    // canceling the talk. Notifies like an organizer cancel: a thread message
    // for the remaining speakers and organizers, an in-app notice and an email
    // for the removed speaker (they leave the thread, so the email is always
    // sent), and a Slack alert with an optional "cancel ticket by hand" list.
    removeSpeaker: adminProcedure
      .input(AdminRemoveSpeakerSchema)
      .mutation(async ({ input, ctx }) => {
        const { proposalId, speakerId, revokeTicket } = input
        const comment = input.comment?.trim() || undefined
        const { conference, domain } = await getConferenceForCurrentDomain({
          includeTicketSetup: true,
        })
        if (!conference) {
          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed to get current conference',
          })
        }
        const { proposal, proposalError } = await getProposal({
          id: proposalId,
          speakerId: ctx.speaker._id,
          isOrganizer: true,
          organizerOrgId: ctx.orgId,
        })
        if (proposalError) {
          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed to fetch proposal',
            cause: proposalError,
          })
        }
        // Org arm only, like admin.getById: a foreign-tenant proposal the
        // caller owns reads as not found here.
        if (!proposal?._id || proposal._organizationId !== ctx.orgId) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Proposal not found',
          })
        }
        const talkConference = proposal.conference
        const talkConferenceId =
          talkConference && '_ref' in talkConference
            ? talkConference._ref
            : talkConference?._id
        // The thread and ticket rules are per conference; another edition's
        // talk is out of scope here.
        if (talkConferenceId !== conference._id) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'This talk belongs to another conference edition.',
          })
        }
        const speakers = ((proposal.speakers ?? []) as Speaker[]).filter(
          (s) => s?._id,
        )
        const speakerIds = speakers.map((s) => s._id)
        const removed = speakers.find((s) => s._id === speakerId)
        if (!removed) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'This person is not currently a speaker on this talk.',
          })
        }
        if (speakerIds.length <= 1) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message:
              'Cannot remove the only speaker on this talk. Cancel the talk instead.',
          })
        }

        await dropSpeakerFromProposal(
          proposalId,
          speakerId,
          speakerIds,
          proposal._rev,
        )

        if (proposal.status === Status.confirmed) {
          expirePublicTalkReads(proposal)
        } else {
          revalidateTag(conferenceTag(talkConferenceId), 'default')
        }

        // Never-fail from here: the removal is committed.
        const isSelf = speakerId === ctx.speaker._id
        const remaining = speakers.filter((s) => s._id !== speakerId)
        removeFromAudienceAfterResponse(
          proposalId,
          { status: proposal.status, conferenceId: talkConferenceId },
          [removed],
          remaining,
        )
        const removedName = removed.name || 'A speaker'
        const ticketCancellation =
          revokeTicket && !isSelf && proposal.status === Status.confirmed
            ? await speakersWithoutOtherConfirmedTalk(
                [removed],
                proposalId,
                talkConferenceId,
                remaining,
              )
            : undefined

        try {
          const conversationId = await ensureProposalConversation({
            conferenceId: conference._id,
            proposalId,
            proposalTitle: proposal.title ?? 'Proposal',
            createdById: ctx.speaker._id,
            proposalSpeakerIds: remaining.map((s) => s._id),
          })
          const message = await addMessage({
            conversationId,
            authorId: ctx.speaker._id,
            body: `${removedName} is no longer a speaker on this talk.${comment ? `\n\n${comment}` : ''}`,
            origin: 'system',
            category: 'proposal_status',
          })
          const conversation = await getConversationById(conversationId)
          if (conversation) {
            runAfterResponse(() =>
              notifyNewMessage({
                conversation,
                message,
                authorId: ctx.speaker._id,
                conference,
              }),
            )
          }
        } catch (error) {
          console.error('Failed to post speaker removal to thread:', error)
        }

        await notifyRemovedSpeakers({
          removed: [{ ...removed, name: removedName }],
          proposalTitle: proposal.title ?? 'Proposal',
          comment,
          conference,
          domain,
          actorId: ctx.speaker._id,
        })

        runAfterResponse(async () => {
          try {
            await notifySpeakerRemoved(
              proposal,
              conference,
              removedName,
              remaining.map((s) => s.name).join(', '),
              comment,
              ticketCancellation,
            )
          } catch (error) {
            console.error('Failed to send speaker removal to Slack:', error)
          }
        })

        return { success: true }
      }),

    // Get proposal by ID (admin)
    getById: adminProcedure
      .input(IdParamSchema)
      .query(async ({ input, ctx }) => {
        try {
          const { proposal, proposalError } = await getProposal({
            id: input.id,
            speakerId: ctx.speaker._id,
            isOrganizer: true,
            organizerOrgId: ctx.orgId,
            includeReviews: true,
            includeSubmittedTalks: true,
            includePreviousAcceptedTalks: true,
            // The messaging workspace's read-only proposal pane shows the
            // schedule slot. ADDITIVE — every existing consumer of this query
            // gains a field and reads none fewer.
            includeSchedule: true,
          })

          if (proposalError) {
            throw new TRPCError({
              code: 'INTERNAL_SERVER_ERROR',
              message: 'Failed to fetch proposal',
              cause: proposalError,
            })
          }

          // ADMIN SURFACE, ORG ARM ONLY: the owner arm of the read admits the
          // caller's OWN proposal at a FOREIGN tenant (dual-role organizer ∧
          // speaker), and this endpoint exists to serve organizer data. A
          // proposal outside the REQUEST org answers NOT_FOUND exactly like a
          // nonexistent id — the pre-S1 behavior.
          if (
            !proposal ||
            !proposal._id ||
            proposal._organizationId !== ctx.orgId
          ) {
            throw new TRPCError({
              code: 'NOT_FOUND',
              message: 'Proposal not found',
            })
          }

          return proposal
        } catch (error) {
          if (error instanceof TRPCError) throw error

          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed to fetch proposal',
            cause: error,
          })
        }
      }),

    // Create proposal (admin)
    //
    // A THIRD way a document reaches `submitted` (`createProposal` defaults to
    // that status), and deliberately NOT behind `assertMayBecomeSubmitted`:
    // this is how organizers enter an invited or keynote talk on a speaker's
    // behalf, which has to work after the CFP window closes. Its content
    // condition is enforced at the boundary instead — `ProposalAdminCreateSchema`
    // is the STRICT schema, not the partial draft one. Keep it that way: if
    // this ever becomes reachable by a speaker, route it through the predicate.
    create: adminProcedure
      .input(ProposalAdminCreateSchema)
      .mutation(async ({ input, ctx }) => {
        try {
          const { speakers, newSpeaker, ...proposalData } = input
          const conferenceId = await resolveConferenceId()

          // REFERENCE INJECTION (#730): `speakers[]` is raw client input and a
          // reference is just `{_ref: id}` — Sanity checks that it RESOLVES, not
          // that it is a speaker or ours. Writing a foreign id here also
          // manufactures the participation that `requireSpeakerInCurrentOrg`
          // treats as ownership, so this guard is what keeps that arm honest.
          await requireSpeakersInCurrentOrg(speakers)

          // REFERENCE INJECTION (#731): same for `topics[]`, which is also raw
          // client-supplied references. Nothing exists yet — no grandfathering.
          await requireTopicsReferenceable(proposalData.topics, [])

          if (newSpeaker) {
            return await createProposalWithNewPrimarySpeaker({
              newSpeaker,
              speakerIds: speakers,
              proposalData: proposalData as ProposalInput,
              conferenceId,
              orgId: ctx.orgId,
              organizerName: ctx.user?.name,
            })
          }

          // Convert speaker IDs to references
          const speakerRefs = speakers.map((id) => createReference(id))

          const { proposal, err } = await createProposal(
            {
              ...proposalData,
              speakers: speakerRefs,
            } as ProposalInput,
            speakers[0], // Use first speaker ID
            conferenceId,
          )

          if (err) {
            throw new TRPCError({
              code: 'INTERNAL_SERVER_ERROR',
              message: 'Failed to create proposal',
              cause: err,
            })
          }

          if (!proposal) {
            throw new TRPCError({
              code: 'INTERNAL_SERVER_ERROR',
              message: 'Proposal was not created',
            })
          }

          return proposal
        } catch (error) {
          if (error instanceof TRPCError) throw error

          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed to create proposal',
            cause: error,
          })
        }
      }),

    // Update proposal (admin)
    update: adminProcedure
      .input(IdParamSchema.extend({ data: ProposalAdminUpdateSchema }))
      .mutation(async ({ input, ctx }) => {
        try {
          // OWNERSHIP (#730): `input.id` is client input and `updateProposal` is
          // a bare patch. The speaker-facing `proposal.update` above is gated by
          // the org-scoped `getProposal`; this admin sibling was not gated at
          // all, so it could rewrite any document in the shared dataset.
          await requireDocumentInCurrentOrg(input.id, 'talk')
          const { speakers, capacity, ...proposalData } = input.data

          // If speakers are being updated, convert to references
          let updateData = proposalData
          let previousSpeakerIds: string[] = []
          if (speakers && speakers.length > 0) {
            // REFERENCE INJECTION (#730): the guard above proves the TALK is
            // ours; it says nothing about the ids being written INTO it. Left
            // unchecked this attached any person in the shared dataset to an own
            // talk — which then satisfied the participation arm of
            // `requireSpeakerInCurrentOrg` and handed the caller write access to
            // that person's profile, email and GDPR consent, and the ability to
            // merge them away.
            await requireSpeakersInCurrentOrg(speakers)
            // THE SECOND REMOVAL ROUTE. The admin modal's speaker picker drops
            // a co-speaker by simply persisting a shorter `speakers[]` here, so
            // this mutation has to reconcile removals the same way
            // `removeCoSpeaker` does — read the pre-update set to diff against.
            previousSpeakerIds = await talkSpeakerIds(input.id)
            const speakerRefs = speakers.map((id) => createReference(id))
            updateData = {
              ...proposalData,
              speakers: speakerRefs,
            } as typeof proposalData
          }

          // REFERENCE INJECTION (#731): `topics[]` is client-supplied references
          // too. Read the talk's CURRENT topics as the grandfathered set so an
          // ordinary save of a legacy talk carrying an org-less topic still
          // works, while a newly added foreign id is refused.
          if (proposalData.topics !== undefined) {
            await requireTopicsReferenceable(
              proposalData.topics,
              await talkTopicIds(input.id),
            )
          }

          // Last before the patch, once nothing else can refuse the edit: a
          // capacity change is written at once; its promotions are emailed
          // once the patch has landed (#1357).
          const promotion =
            capacity !== undefined
              ? await changeTalkCapacity(input.id, capacity, proposalData)
              : null
          const { proposal, err } = await updateProposal(input.id, updateData)

          if (err) {
            throw new TRPCError({
              code: 'INTERNAL_SERVER_ERROR',
              message: 'Failed to update proposal',
              cause: err,
            })
          }

          if (!proposal) {
            throw new TRPCError({
              code: 'NOT_FOUND',
              message: 'Proposal not found',
            })
          }

          expirePublicTalkReads(proposal)

          // SNAPSHOT SYNC (G2a): an admin speaker swap also changes who is on the
          // proposal, so keep any existing thread's participants[] in step with
          // the new set — the read path prefers participants[], and G2a must not
          // introduce a new divergence for organizer-side speaker edits. Only
          // when speakers were part of this update. Never-fail / no-op without a
          // thread.
          if (speakers && speakers.length > 0) {
            await syncProposalConversationParticipants(input.id, speakers)

            const removedSpeakerIds = previousSpeakerIds.filter(
              (id) => !speakers.includes(id),
            )
            if (removedSpeakerIds.length > 0) {
              const talkConferenceId = proposalConferenceId(proposal.conference)
              // One read for both groups, so a failed one removes nobody.
              const contacts = (await speakerContacts(input.id, [
                ...removedSpeakerIds,
                ...speakers,
              ])) as Speaker[]
              const removed = contacts.filter((s) =>
                removedSpeakerIds.includes(s._id),
              )
              removeFromAudienceAfterResponse(
                input.id,
                { status: proposal.status, conferenceId: talkConferenceId },
                removed,
                contacts.filter((s) => speakers.includes(s._id)),
              )
              await reconcileRemovedCoSpeakers({
                proposalId: input.id,
                removedSpeakerIds,
              })
              const { conference, domain } =
                await getConferenceForCurrentDomain({
                  includeTicketSetup: true,
                })
              if (conference && talkConferenceId === conference._id) {
                await notifyRemovedSpeakers({
                  removed,
                  proposalTitle: proposal.title ?? 'Proposal',
                  conference,
                  domain,
                  actorId: ctx.speaker._id,
                })
              }
            }
          }

          // LAST (#1357): the talk is stored as this edit leaves it, and the
          // conversation's access is in step, before anyone is told.
          if (promotion) {
            await deliverPromotionEmails(
              promotion.conferenceId,
              promotion.promoted,
            )
          }

          return proposal
        } catch (error) {
          if (error instanceof TRPCError) throw error

          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed to update proposal',
            cause: error,
          })
        }
      }),

    // Delete proposal (admin)
    delete: adminProcedure.input(IdParamSchema).mutation(async ({ input }) => {
      try {
        // OWNERSHIP (#730): unguarded, this deleted any proposal in the dataset.
        await requireDocumentInCurrentOrg(input.id, 'talk')
        const { err, deleted } = await deleteProposal(input.id)

        if (err) {
          if (err instanceof ProposalDeletionBlockedError) {
            throw new TRPCError({
              code: 'PRECONDITION_FAILED',
              message: err.message,
            })
          }
          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed to delete proposal',
            cause: err,
          })
        }

        afterTalkDeleted(input.id, deleted)
        return { success: true }
      } catch (error) {
        if (error instanceof TRPCError) throw error

        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to delete proposal',
          cause: error,
        })
      }
    }),

    updateAudienceFeedback: adminProcedure
      .input(
        IdParamSchema.extend({
          feedback: AudienceFeedbackSchema,
        }),
      )
      .mutation(async ({ input }) => {
        try {
          // OWNERSHIP (#730): the `_type` check below was already here, but the
          // TENANT was not checked — any tenant's talk could be given audience
          // feedback.
          await requireDocumentInCurrentOrg(input.id, 'talk')

          const result = await clientWrite
            .patch(input.id)
            .set({
              audienceFeedback: {
                ...input.feedback,
                lastUpdatedAt: new Date().toISOString(),
              },
            })
            .commit()

          if (!result) {
            throw new TRPCError({
              code: 'NOT_FOUND',
              message: 'Proposal not found',
            })
          }

          return result
        } catch (error) {
          if (error instanceof TRPCError) throw error

          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed to update audience feedback',
            cause: error,
          })
        }
      }),

    // Update attachments (admin)
    updateAttachments: adminProcedure
      .input(
        IdParamSchema.extend({
          attachments: z.array(AttachmentSchema).max(50),
        }),
      )
      .mutation(async ({ input }) => {
        try {
          // OWNERSHIP (#730): `input.id` is client input, `updateProposal` a
          // bare patch.
          await requireDocumentInCurrentOrg(input.id, 'talk')
          const { proposal, err } = await updateProposal(input.id, {
            attachments: input.attachments,
          })

          if (err) {
            throw new TRPCError({
              code: 'INTERNAL_SERVER_ERROR',
              message: 'Failed to update attachments',
              cause: err,
            })
          }

          if (!proposal) {
            throw new TRPCError({
              code: 'NOT_FOUND',
              message: 'Proposal not found',
            })
          }

          return proposal
        } catch (error) {
          if (error instanceof TRPCError) throw error

          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed to update attachments',
            cause: error,
          })
        }
      }),

    // Delete attachment (admin)
    deleteAttachment: adminProcedure
      .input(
        IdParamSchema.extend({
          attachmentKey: z.string(),
        }),
      )
      .mutation(async ({ input, ctx }) => {
        try {
          // OWNERSHIP (#730): the guard proves the talk belongs to the request
          // org BEFORE the helper runs; the helper's own owner-∨-organizer
          // predicate is the independent second control.
          const orgId = await requireDocumentInCurrentOrg(input.id, 'talk')
          const { proposal } = await deleteAttachmentHelper(
            input.id,
            input.attachmentKey,
            { speakerId: ctx.speaker._id, orgIds: [orgId] },
          )
          return proposal
        } catch (error) {
          if (error instanceof TRPCError) throw error

          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed to delete attachment',
            cause: error,
          })
        }
      }),

    // Submit or update a review (admin)
    submitReview: adminProcedure
      .input(SubmitReviewSchema)
      .mutation(async ({ input, ctx }) => {
        try {
          const { proposal, proposalError } = await getProposal({
            id: input.id,
            speakerId: ctx.speaker._id,
            isOrganizer: true,
            organizerOrgId: ctx.orgId,
            includeReviews: true,
          })

          if (proposalError || !proposal || !proposal._id) {
            throw new TRPCError({
              code: proposalError ? 'INTERNAL_SERVER_ERROR' : 'NOT_FOUND',
              message: proposalError
                ? 'Failed to fetch proposal'
                : 'Proposal not found',
              cause: proposalError,
            })
          }

          // ORG ARM ONLY: the owner arm of the read admits the caller's OWN
          // proposal at a FOREIGN tenant, and this write would land a review in
          // THAT tenant's conference. Reviews may only be submitted on
          // proposals of the REQUEST org; anything else is NOT_FOUND exactly
          // like a nonexistent id — the pre-S1 behavior.
          if (proposal._organizationId !== ctx.orgId) {
            throw new TRPCError({
              code: 'NOT_FOUND',
              message: 'Proposal not found',
            })
          }

          const existingReview = proposal.reviews?.find(
            (r) => 'email' in r.reviewer && r.reviewer._id === ctx.speaker._id,
          )

          const conferenceId =
            '_id' in proposal.conference
              ? proposal.conference._id
              : (proposal.conference as { _ref: string })._ref

          const reviewData = { comment: input.comment, score: input.score }

          const { review, reviewError } = existingReview
            ? await updateReview(
                existingReview._id,
                ctx.speaker._id,
                reviewData,
              )
            : await createReview(
                proposal._id,
                ctx.speaker._id,
                conferenceId,
                reviewData,
              )

          if (reviewError || !review) {
            throw new TRPCError({
              code: 'INTERNAL_SERVER_ERROR',
              message: `Failed to ${existingReview ? 'update' : 'create'} review`,
              cause: reviewError,
            })
          }

          return review
        } catch (error) {
          if (error instanceof TRPCError) throw error

          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed to submit review',
            cause: error,
          })
        }
      }),

    nextUnreviewed: adminProcedure
      .input(
        z.object({
          currentProposalId: z.string().optional(),
        }),
      )
      .query(async ({ input, ctx }) => {
        const conferenceId = await resolveConferenceId()
        const reviewerId = ctx.speaker._id

        const { nextProposal, error } = await fetchNextUnreviewedProposal({
          conferenceId,
          reviewerId,
          currentProposalId: input.currentProposalId,
        })

        if (error) {
          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed to fetch next unreviewed proposal',
            cause: error,
          })
        }

        return { nextProposal }
      }),

    search: adminProcedure
      .input(
        z.object({
          query: z.string().min(1, 'Search query is required').max(200),
        }),
      )
      .query(async ({ input }) => {
        const conferenceId = await resolveConferenceId()

        const { proposals, proposalsError } = await searchProposals({
          query: input.query,
          conferenceId,
          includeReviews: true,
          includePreviousAcceptedTalks: true,
        })

        if (proposalsError) {
          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed to search proposals',
            cause: proposalsError,
          })
        }

        return proposals
      }),

    searchTalks: adminProcedure
      .input(
        z.object({
          query: z.string().min(1, 'Search query is required').max(200),
          status: z
            .enum(['confirmed', 'accepted'])
            .optional()
            .default('confirmed'),
        }),
      )
      .query(async ({ input }) => {
        try {
          const { conference, error } = await getConferenceForCurrentDomain({
            includeTicketSetup: true,
          })
          if (error || !conference) {
            throw new TRPCError({
              code: 'INTERNAL_SERVER_ERROR',
              message: 'Failed to get current conference',
              cause: error,
            })
          }

          const { proposals, proposalsError } = await getProposals({
            conferenceId: conference._id,
            returnAll: true,
          })
          if (proposalsError) {
            throw new TRPCError({
              code: 'INTERNAL_SERVER_ERROR',
              message: 'Failed to get proposals',
              cause: proposalsError,
            })
          }

          const { talks: featuredTalks, error: featuredError } =
            await getFeaturedTalks(conference._id)
          if (featuredError) {
            console.warn(
              'Could not get featured talks for exclusion:',
              featuredError,
            )
          }

          const featuredTalkIds = featuredTalks?.map((talk) => talk._id) || []

          const filteredProposals = proposals.filter(
            (proposal: ProposalExisting) => {
              const targetStatus =
                input.status === 'confirmed'
                  ? Status.confirmed
                  : Status.accepted
              if (proposal.status !== targetStatus) {
                return false
              }

              if (featuredTalkIds.includes(proposal._id)) {
                return false
              }

              const searchTerm = input.query.toLowerCase()
              const titleMatch = proposal.title
                ?.toLowerCase()
                .includes(searchTerm)
              const descriptionMatch = convertPortableTextToString(
                proposal.description,
              )
                .toLowerCase()
                .includes(searchTerm)
              return titleMatch || descriptionMatch
            },
          )

          return filteredProposals
        } catch (error) {
          if (error instanceof TRPCError) throw error

          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed to search talks',
            cause: error,
          })
        }
      }),
  }),

  // Speaker attachment operations
  uploadAttachment: organizerProcedure
    .input(
      IdParamSchema.extend({
        blobUrl: z.string().url(),
        filename: z.string(),
        attachmentType: z.enum(['slides', 'recording', 'resource']),
        title: z.string().optional(),
        description: z.string().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      try {
        // Org, not conference: speakers upload slides to past editions,
        // whose domains are released when a new edition is created.
        await requireDocumentInCurrentOrg(input.id, 'talk')
        const { proposal, proposalError } = await getProposal({
          id: input.id,
          speakerId: ctx.speaker._id,
          isOrganizer: ctx.isOrgOrganizer,
          organizerOrgId: ctx.orgId,
        })

        if (proposalError || !proposal) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Proposal not found or access denied',
          })
        }

        if (
          input.attachmentType === 'recording' &&
          !(
            ctx.isOrgOrganizer &&
            !!ctx.orgId &&
            proposal._organizationId === ctx.orgId
          )
        ) {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'Only organizers can add recordings',
          })
        }

        const { transferBlobToSanity } = await import('@/lib/attachment/blob')
        const { asset, error } = await transferBlobToSanity(
          input.blobUrl,
          input.filename,
        )

        if (error || !asset) {
          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed to transfer file to permanent storage',
            cause: error,
          })
        }

        // Check if this file is already attached (gracefully handle duplicates)
        const isDuplicate = proposal.attachments?.some(
          (a) =>
            a._type === 'fileAttachment' && a.file?.asset?._ref === asset._id,
        )

        if (isDuplicate) {
          // File already attached - return existing proposal without error
          return { proposal: attachmentsOf(proposal), asset }
        }

        const newAttachment: Attachment = {
          _type: 'fileAttachment',
          _key: uuidv4(),
          file: {
            _type: 'file',
            asset: {
              _ref: asset._id,
              _type: 'reference',
            },
          },
          attachmentType: input.attachmentType,
          title: input.title,
          description: input.description,
          filename: input.filename,
          uploadedAt: new Date().toISOString(),
        }

        const updatedAttachments = [
          ...(proposal.attachments || []),
          newAttachment,
        ]

        const { proposal: updated, err } = await updateProposal(input.id, {
          attachments: updatedAttachments,
        })

        if (err) {
          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed to update attachments',
            cause: err,
          })
        }

        if (!updated) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Proposal not found',
          })
        }

        return { proposal: attachmentsOf(updated), asset }
      } catch (error) {
        if (error instanceof TRPCError) throw error

        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to upload attachment',
          cause: error,
        })
      }
    }),

  updateAttachments: organizerProcedure
    .input(
      IdParamSchema.extend({
        attachments: z.array(AttachmentSchema).max(50),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      try {
        // Verify ownership
        const { proposal, proposalError } = await getProposal({
          id: input.id,
          speakerId: ctx.speaker._id,
          isOrganizer: ctx.isOrgOrganizer,
          organizerOrgId: ctx.orgId,
        })

        if (proposalError || !proposal) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Proposal not found or access denied',
          })
        }

        // Same rule as `deleteAttachment`: only an organizer of the proposal's
        // own org may remove or change a recording. A full-array replace must
        // not be a way around it, so stored recordings are kept as stored.
        const isOrganizerForProposal =
          ctx.isOrgOrganizer &&
          !!ctx.orgId &&
          proposal._organizationId === ctx.orgId
        // Dedupe by `_key`; the first copy wins.
        const seen = new Set<string>()
        let attachments = input.attachments.filter(
          (a) => !seen.has(a._key) && !!seen.add(a._key),
        )
        if (!isOrganizerForProposal) {
          const recordings = new Map(
            (proposal.attachments ?? [])
              .filter((a) => a.attachmentType === 'recording')
              .map((a) => [a._key, a]),
          )
          if (
            attachments.some(
              (a) =>
                a.attachmentType === 'recording' && !recordings.has(a._key),
            )
          ) {
            throw new TRPCError({
              code: 'FORBIDDEN',
              message: 'Only organizers can add recordings',
            })
          }
          // Stored recordings are kept as stored: sent copies are swapped
          // back, omitted ones are put back.
          attachments = [
            ...attachments.map((a) => recordings.get(a._key) ?? a),
            ...[...recordings.values()].filter((r) => !seen.has(r._key)),
          ]
        }

        const { proposal: updated, err } = await updateProposal(input.id, {
          attachments,
        })

        if (err) {
          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed to update attachments',
            cause: err,
          })
        }

        if (!updated) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Proposal not found',
          })
        }

        return attachmentsOf(updated)
      } catch (error) {
        if (error instanceof TRPCError) throw error

        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to update attachments',
          cause: error,
        })
      }
    }),

  // Delete attachment (speaker)
  deleteAttachment: organizerProcedure
    .input(
      IdParamSchema.extend({
        attachmentKey: z.string(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      try {
        // Verify ownership
        const { proposal, proposalError } = await getProposal({
          id: input.id,
          speakerId: ctx.speaker._id,
          isOrganizer: ctx.isOrgOrganizer,
          organizerOrgId: ctx.orgId,
        })

        if (proposalError || !proposal) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Proposal not found or access denied',
          })
        }

        // Find the attachment to check permissions
        const attachmentToCheck = proposal.attachments?.find(
          (a) => a._key === input.attachmentKey,
        )

        if (!attachmentToCheck) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Attachment not found',
          })
        }

        // Organizer privileges apply only to a proposal of the REQUEST org —
        // the owner arm of the read above also admits the caller's OWN
        // foreign-tenant proposal, over which the org-organizer bit grants
        // nothing.
        const isOrganizerForProposal =
          ctx.isOrgOrganizer &&
          !!ctx.orgId &&
          proposal._organizationId === ctx.orgId

        // Speakers cannot delete recording attachments
        if (
          attachmentToCheck.attachmentType === 'recording' &&
          !isOrganizerForProposal
        ) {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'Cannot delete recording attachments',
          })
        }

        // Use helper to perform deletion
        const { proposal: updated } = await deleteAttachmentHelper(
          input.id,
          input.attachmentKey,
          {
            speakerId: ctx.speaker._id,
            orgIds: isOrganizerForProposal && ctx.orgId ? [ctx.orgId] : [],
          },
        )

        return attachmentsOf(updated)
      } catch (error) {
        if (error instanceof TRPCError) throw error

        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to delete attachment',
          cause: error,
        })
      }
    }),

  // Co-speaker invitation operations
  invitation: router({
    // Send invitation
    send: organizerProcedure
      .input(InvitationCreateSchema)
      .mutation(async ({ input, ctx }) => {
        try {
          // The invitation email is branded with this domain's conference,
          // so the talk must belong to it.
          await requireDocumentInCurrentConference(input.proposalId, 'talk')
          // Verify user owns the proposal (or is organizer)
          const { proposal, proposalError } = await getProposal({
            id: input.proposalId,
            speakerId: ctx.speaker._id,
            isOrganizer: ctx.isOrgOrganizer,
            organizerOrgId: ctx.orgId,
          })

          if (proposalError || !proposal || !proposal._id) {
            throw new TRPCError({
              code: 'NOT_FOUND',
              message: 'Proposal not found or you do not have permission',
            })
          }

          // Reject invitations on proposals that are no longer active
          if (isInactiveProposal(proposal.status)) {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: `Cannot invite co-speakers to a proposal that has been ${proposal.status}.`,
            })
          }

          // Identity match key — normalize both sides (#684) so casing and
          // whitespace can never smuggle a duplicate invitation past the guards
          // below (or, at acceptance time, lock the invitee out of their own
          // invitation).
          const invitedEmail = normalizeEmail(input.invitedEmail)

          // Reject self-invitations
          if (invitedEmail === normalizeEmail(ctx.speaker.email)) {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: 'You cannot invite yourself as a co-speaker.',
            })
          }

          assertCoSpeakerSlotAvailable({ proposal, invitedEmail })

          // Create invitation
          const conferenceId =
            '_id' in proposal.conference
              ? proposal.conference._id
              : (proposal.conference as { _ref: string })._ref

          const invitation = await createCoSpeakerInvitation({
            invitedByEmail: ctx.speaker.email,
            invitedByName: ctx.speaker.name,
            // Pass the address AS TYPED — `createCoSpeakerInvitation` applies the
            // recipient-safe `canonicalEmail` (trim + lowercase, no NFKC). The
            // fully-normalized `invitedEmail` above is a comparison key only and
            // must never become the mailbox an invitation token is sent to.
            invitedEmail: input.invitedEmail,
            invitedName: input.invitedName,
            proposalId: input.proposalId,
            proposalTitle: proposal.title,
            invitedBySpeakerId: ctx.speaker._id,
            conferenceId,
          })

          if (!invitation) {
            throw new TRPCError({
              code: 'INTERNAL_SERVER_ERROR',
              message: 'Failed to create invitation',
            })
          }

          // Send invitation email
          const emailSent = await sendInvitationEmail(invitation)

          if (!emailSent) {
            // Attempt to clean up the orphaned invitation since email failed
            try {
              const { clientWrite } = await import('@/lib/sanity/client')
              await clientWrite.delete(invitation._id)
            } catch (cleanupError) {
              console.error(
                'Failed to cleanup orphaned invitation:',
                cleanupError,
              )
            }

            throw new TRPCError({
              code: 'INTERNAL_SERVER_ERROR',
              message:
                'Failed to send invitation email. Please check that the email address is correct and try again.',
            })
          }

          // Never expose the invitation bearer token to the inviter's
          // browser; the invitee receives it via the emailed link.
          // eslint-disable-next-line @typescript-eslint/no-unused-vars
          const { token: _token, ...safeInvitation } = invitation
          return safeInvitation
        } catch (error) {
          if (error instanceof TRPCError) throw error

          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed to send invitation',
            cause: error,
          })
        }
      }),

    // Respond to invitation
    respond: organizerProcedure
      .input(InvitationResponseSchema)
      .mutation(async ({ input, ctx }) => {
        try {
          const invitation = await getInvitationByToken(input.token)

          if (!invitation) {
            throw new TRPCError({
              code: 'NOT_FOUND',
              message: 'Invitation not found or has expired',
            })
          }

          if (invitation.status !== 'pending') {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: 'Invitation has already been responded to',
            })
          }

          // Verify ownership before revealing or mutating expiry state:
          // a non-invitee holding a leaked token must not trigger the
          // expired write or learn whether the invitation has expired.
          // Normalized on both sides (#684) so the invitee is not locked out of
          // their own invitation by provider casing; an empty address on either
          // side fails CLOSED rather than matching another empty one.
          //
          // Deliberately `canonicalEmail` (trim + lowercase), NOT the
          // NFKC-folding `normalizeEmail` used by the creation guards above.
          // The direction of failure differs:
          //   - the guards above REJECT (self-invite, duplicate, already a
          //     speaker), so a WIDER key rejects more and fails CLOSED;
          //   - this check GRANTS, so a wider key would accept more and fail
          //     OPEN.
          // NFKC rewrites the local part (`oﬀice@ex.com` -> `office@ex.com`),
          // and nothing guarantees the folded address reaches the same mailbox
          // (see `canonicalEmail`'s own docs). The token was delivered to the
          // literal `invitedEmail`, which is STORED canonically — so folding
          // here would let a holder whose address merely folds to the same
          // value claim an invitation that was never delivered to them. Keep
          // the claim set no wider than the delivery set.
          const invitationEmail = canonicalEmail(invitation.invitedEmail)
          const responderEmail = canonicalEmail(ctx.speaker.email)
          if (
            !invitationEmail ||
            !responderEmail ||
            invitationEmail !== responderEmail
          ) {
            throw new TRPCError({
              code: 'FORBIDDEN',
              message:
                'This invitation was sent to a different email address. Please sign in with the invited email address to accept.',
            })
          }

          // Enforce expiry server-side
          if (isInvitationExpired(invitation)) {
            try {
              await clientWrite
                .patch(invitation._id)
                .set({ status: 'expired' as InvitationStatus })
                .commit()
            } catch (expireError) {
              console.error(
                'Failed to mark invitation as expired:',
                expireError,
              )
            }

            throw new TRPCError({
              code: 'BAD_REQUEST',
              message:
                'This invitation has expired and can no longer be accepted or declined.',
            })
          }

          const status = input.accept ? 'accepted' : 'declined'

          // The invitation query dereferences the proposal, so a resolvable
          // proposal always carries an _id (dangling refs come back null)
          const proposalId =
            typeof invitation.proposal === 'object' &&
            invitation.proposal !== null &&
            '_id' in invitation.proposal
              ? invitation.proposal._id
              : undefined

          if (input.accept) {
            if (!proposalId) {
              throw new TRPCError({
                code: 'BAD_REQUEST',
                message:
                  'The proposal for this invitation no longer exists, so the invitation cannot be accepted.',
              })
            }

            // The invitee is not yet a speaker on the proposal, so bypass the
            // owner filter (isOrganizer branch) — but STILL org-scope the read to
            // the current tenant (B1): the read is constrained to the REQUEST
            // org (`ctx.orgId`), so a proposal id from another tenant does not
            // resolve regardless of which domain the request arrives on.
            const { proposal } = await getProposal({
              id: proposalId,
              speakerId: ctx.speaker._id,
              isOrganizer: true,
              organizerOrgId: ctx.orgId,
            })

            if (!proposal || !proposal._id) {
              throw new TRPCError({
                code: 'BAD_REQUEST',
                message:
                  'The proposal for this invitation no longer exists, so the invitation cannot be accepted.',
              })
            }

            if (isInactiveProposal(proposal.status)) {
              throw new TRPCError({
                code: 'BAD_REQUEST',
                message: `This invitation can no longer be accepted because the proposal has been ${proposal.status}.`,
              })
            }

            const speakerIds = extractSpeakerIds(proposal.speakers)

            // Add the speaker to the proposal and mark the invitation
            // accepted in a single atomic transaction so a failed append
            // can never leave an accepted invitation without a speaker.
            //
            // Deliberately no per-format speaker limit re-check here: the limit
            // is the submission gate and is enforced at invite time in
            // `invitation.send`. A validly issued invitation is honoured even if
            // the format was later switched to a smaller one — the invitee did
            // nothing wrong and should not be stranded mid-flow by an
            // organizer's later decision. Consistent with organizers being
            // allowed to exceed the limit at all (#1023).
            const transaction = clientWrite.transaction()

            if (!speakerIds.includes(ctx.speaker._id)) {
              transaction.patch(proposalId, (patch) =>
                patch
                  .setIfMissing({ speakers: [] })
                  .append('speakers', [
                    createReferenceWithKey(ctx.speaker._id),
                  ]),
              )
            }

            transaction.patch(invitation._id, (patch) =>
              patch.set({
                status: 'accepted' as InvitationStatus,
                respondedAt: new Date().toISOString(),
                acceptedSpeaker: createReference(ctx.speaker._id),
              }),
            )

            await transaction.commit()
            expirePublicTalkReads(proposal)

            // SNAPSHOT SYNC (G2a): keep the proposal thread's participants[] in
            // step with the newly-accepted co-speaker so the flipped read path
            // grants them thread access (and fans messages out to them). The new
            // speaker set mirrors the append above. Never-fail / no-op without a
            // thread.
            await syncProposalConversationParticipants(
              proposalId,
              speakerIds.includes(ctx.speaker._id)
                ? speakerIds
                : [...speakerIds, ctx.speaker._id],
            )
          } else {
            // Mark declined (including the optional reason) in one patch
            await clientWrite
              .patch(invitation._id)
              .set({
                status: 'declined' as InvitationStatus,
                respondedAt: new Date().toISOString(),
                ...(input.declineReason
                  ? { declineReason: input.declineReason }
                  : {}),
              })
              .commit()
          }

          // Notify the inviter of the response. Deferred past the response so
          // email retries never delay it and failures never fail the mutation —
          // but handed to `after()`, not left floating, so the send can't be
          // frozen out when the serverless instance is reclaimed.
          //
          // REQUEST-SCOPE DEPENDENCY: `sendResponseNotificationEmail` calls
          // `getConferenceForCurrentDomain({ includeTicketSetup: true })` -> `await headers()` INSIDE this
          // task. That is safe here — `after()` binds the AsyncLocalStorage
          // snapshot and this is an App Router route handler in the action
          // phase — but it is NOT the house pattern (`message.ts:568` resolves
          // request-scoped data BEFORE deferring). Not hoisted because the
          // read lives behind a shared lib with a single production caller,
          // and its own try/catch would swallow a `headers()` throw into
          // `return false` — a silent stop. If this ever becomes reachable
          // from a render-phase context, thread conference+domain in as
          // parameters instead of resolving them inside the task.
          runAfterResponse(async () => {
            await sendResponseNotificationEmail({
              invitation,
              respondentName: ctx.speaker.name || ctx.speaker.email,
              respondentEmail: ctx.speaker.email,
              accepted: input.accept,
              declineReason: input.declineReason,
            }).catch((emailError) => {
              console.error(
                'Failed to send co-speaker response notification email:',
                emailError,
              )
            })
          })

          // Persist an in-app notification for the inviter (and bridge it to
          // web push, gated by their `coSpeakerInvites` preference) via the
          // hub. Shares createNotifications' never-fail contract: the response
          // is already committed above, so a notification failure must not fail
          // the mutation. Best-effort resolution of the inviter/conference ids;
          // if either is unresolvable we simply skip the in-app notification
          // (the email above still reaches the inviter).
          const inviterId =
            typeof invitation.invitedBy === 'object' &&
            invitation.invitedBy !== null &&
            '_id' in invitation.invitedBy
              ? invitation.invitedBy._id
              : undefined
          // The invitation's own conference (set from the proposal at invite
          // time), not the request host's: a prior edition on the same domain
          // must not file the row under the current one.
          const notifyConferenceId =
            typeof invitation.conference === 'object' &&
            invitation.conference !== null &&
            '_id' in invitation.conference
              ? invitation.conference._id
              : undefined
          if (inviterId && notifyConferenceId) {
            const respondentName = ctx.speaker.name || ctx.speaker.email
            const proposalTitle =
              typeof invitation.proposal === 'object' &&
              invitation.proposal !== null &&
              'title' in invitation.proposal
                ? invitation.proposal.title
                : undefined
            await createNotifications([
              {
                recipientId: inviterId,
                conferenceId: notifyConferenceId,
                notificationType: 'cospeaker_response',
                title: proposalTitle
                  ? `${respondentName} ${input.accept ? 'accepted' : 'declined'} your co-speaker invitation for "${proposalTitle}"`
                  : `${respondentName} ${input.accept ? 'accepted' : 'declined'} your co-speaker invitation`,
                actorId: ctx.speaker._id,
                relatedProposalId: proposalId,
                link: proposalId ? `/cfp/proposal/${proposalId}` : '/cfp/list',
              },
            ])
          }

          return { success: true, status }
        } catch (error) {
          if (error instanceof TRPCError) throw error

          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed to respond to invitation',
            cause: error,
          })
        }
      }),

    // List invitations for a proposal.
    //
    // Returns what a caller has to RENDER: invitations that are open, and the
    // lapsed or declined ones that still want an organizer's attention. Two
    // statuses are deliberately dropped:
    //   - `accepted` — that person is in `talk.speakers`. Returning the
    //     invitation too rendered them twice, once as a speaker and once as a
    //     row beneath it.
    //   - `canceled` — a decision already taken and acted on; nothing left to
    //     do.
    // `includeAll` opts back into the unfiltered set. No caller needs it today
    // (the only reader of the raw invitation array is the proposal projection
    // itself), so it is not the default.
    //
    // Statuses are the EFFECTIVE ones: a lapsed `pending` is reported as
    // `expired` even though Sanity still stores `pending`.
    list: organizerProcedure
      .input(IdParamSchema.extend({ includeAll: z.boolean().default(false) }))
      .query(async ({ input, ctx }) => {
        try {
          // Verify ownership
          const { proposal, proposalError } = await getProposal({
            id: input.id,
            speakerId: ctx.speaker._id,
            isOrganizer: ctx.isOrgOrganizer,
            organizerOrgId: ctx.orgId,
          })

          if (proposalError || !proposal || !proposal._id) {
            throw new TRPCError({
              code: 'NOT_FOUND',
              message: 'Proposal not found or you do not have permission',
            })
          }

          const invitations = (proposal.coSpeakerInvitations || []).map(
            (inv) => ({
              ...inv,
              status: effectiveInvitationStatus(inv),
            }),
          )

          return input.includeAll
            ? invitations
            : invitations.filter(
                (inv) => inv.status !== 'accepted' && inv.status !== 'canceled',
              )
        } catch (error) {
          if (error instanceof TRPCError) throw error

          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed to fetch invitations',
            cause: error,
          })
        }
      }),

    // Cancel invitation
    cancel: organizerProcedure
      .input(InvitationCancelSchema)
      .mutation(async ({ input, ctx }) => {
        try {
          // CONSTRAIN THE TYPE BEFORE THE PATCH (#746). `getDocument` fetches
          // ANY document by id and the authorisation below runs on whatever
          // `proposal` ref it happens to carry — but `review` and
          // `conversation` carry one too, so without this an organizer could
          // flip `status` on a review or a conversation of a proposal they can
          // already see. Intra-tenant, one enum field, but it is exactly the
          // shape this guard's `_type` equality exists to prevent: a client id
          // reaching a patch unproven. The org half is redundant with
          // `getProposal`'s scoping below and deliberately kept — the guard is
          // the invariant, not the shortest path to it.
          await requireDocumentInCurrentOrg(
            input.invitationId,
            'coSpeakerInvitation',
          )

          // Fetch invitation to verify ownership
          const invitation = await clientWrite.getDocument(input.invitationId)

          if (!invitation) {
            throw new TRPCError({
              code: 'NOT_FOUND',
              message: 'Invitation not found',
            })
          }

          // Verify user owns the proposal (or is organizer)
          const proposalRef = invitation.proposal as
            { _ref: string } | undefined
          if (!proposalRef?._ref) {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: 'Invalid invitation',
            })
          }

          const { proposal, proposalError } = await getProposal({
            id: proposalRef._ref,
            speakerId: ctx.speaker._id,
            isOrganizer: ctx.isOrgOrganizer,
            organizerOrgId: ctx.orgId,
          })

          if (proposalError || !proposal || !proposal._id) {
            throw new TRPCError({
              code: 'FORBIDDEN',
              message: 'You do not have permission to cancel this invitation',
            })
          }

          // Update invitation status
          await clientWrite
            .patch(input.invitationId)
            .set({ status: 'canceled' as InvitationStatus })
            .commit()

          return { success: true }
        } catch (error) {
          if (error instanceof TRPCError) throw error

          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed to cancel invitation',
            cause: error,
          })
        }
      }),

    // Nudge an invitation that is STILL OPEN. Same token, same expiry — the
    // invitee's link keeps working and their clock keeps running. Rate-limited
    // to one send per invitation per INVITATION_REMINDER_COOLDOWN_HOURS.
    remind: organizerProcedure
      .input(InvitationCancelSchema)
      .mutation(async ({ input, ctx }) => {
        try {
          const { invitation } = await loadInvitationForOrganizer(
            input.invitationId,
            ctx,
          )

          // The open check, the cooldown claim and the send all live in
          // `remindCoSpeakerInvitation` — the daily cron uses the same function,
          // so an organizer and the job cannot both mail the same invitee.
          const result = await remindCoSpeakerInvitation(invitation)
          if (!result.ok) {
            throw new TRPCError({
              code:
                result.reason === 'conflict'
                  ? 'CONFLICT'
                  : result.reason === 'send-failed'
                    ? 'INTERNAL_SERVER_ERROR'
                    : 'BAD_REQUEST',
              message: remindFailureMessage(result, invitation.status),
            })
          }

          return { success: true, expiresAt: invitation.expiresAt }
        } catch (error) {
          if (error instanceof TRPCError) throw error

          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed to send invitation reminder',
            cause: error,
          })
        }
      }),

    // Revive a LAPSED invitation: a fresh token and a fresh 14-day window on
    // the SAME document, so the invitation's history survives instead of being
    // lost to cancel-and-recreate. Refuses on anything not lapsed — an open
    // invitation is `remind`'s job, and a resolved one (accepted, declined,
    // canceled) is a decision, not a lapse.
    resend: organizerProcedure
      .input(InvitationCancelSchema)
      .mutation(async ({ input, ctx }) => {
        try {
          const { invitation, proposal, proposalId } =
            await loadInvitationForOrganizer(input.invitationId, ctx)

          if (!isInvitationExpired(invitation)) {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message:
                invitation.status === 'pending'
                  ? 'This invitation is still open. Send a reminder instead of a new link.'
                  : `This invitation was ${invitation.status} and cannot be reissued. Send a new invitation instead.`,
            })
          }

          // A renewal offers the seat again, so it must clear the same gate a
          // fresh invitation would — the invitation being renewed is excluded
          // from its own checks.
          assertCoSpeakerSlotAvailable({
            proposal,
            invitedEmail: normalizeEmail(invitation.invitedEmail),
            exceptInvitationId: invitation._id,
          })

          let renewal: { token: string; expiresAt: string }
          try {
            renewal = await renewCoSpeakerInvitation({
              invitationId: invitation._id,
              invitedEmail: invitation.invitedEmail,
              proposalId,
              // Lose rather than clobber: a concurrent renewal, cancel or
              // acceptance between the read and this write wins.
              ifRevisionId: invitation._rev ?? '',
            })
          } catch (renewError) {
            throw new TRPCError({
              code: 'CONFLICT',
              message:
                'This invitation could not be renewed — it changed while it was being renewed, or its revision could not be read. Reload and try again.',
              cause: renewError,
            })
          }
          const { token, expiresAt } = renewal

          const sent = await sendInvitationEmail(
            { ...invitation, token, expiresAt, status: 'pending' },
            'renewed',
          )
          if (!sent) {
            // The document is already renewed. Not rolled back: reverting would
            // leave an invitation whose stored token no longer matches any link
            // anyone holds. The invitation is OPEN again, so `resend` would now
            // refuse it — the recovery path is a reminder, which re-sends this
            // same fresh token.
            throw new TRPCError({
              code: 'INTERNAL_SERVER_ERROR',
              message:
                'The invitation was renewed but the email could not be sent. Send a reminder to deliver the new link.',
            })
          }

          return { success: true, expiresAt }
        } catch (error) {
          if (error instanceof TRPCError) throw error

          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed to resend invitation',
            cause: error,
          })
        }
      }),
  }),
})
