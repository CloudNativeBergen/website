import { NextRequest, NextResponse } from 'next/server'
import { revalidateTag, unstable_noStore as noStore } from 'next/cache'
import { z } from 'zod'
import {
  CFP_CALLER,
  SERVICE_ASSERTION_HEADER,
  verifyServiceAssertion,
} from '@/lib/provisioning/service'
import { conferenceTag } from '@/lib/cache/tags'
import { mergeConference } from '@/lib/conference/merge'
import { getConferenceById } from '@/lib/conference/sanity'
import type { Conference } from '@/lib/conference/types'
import { removeSpeakersFromAudience } from '@/lib/events/handlers/audienceUpdate'
import { expireFeedbackCodeIndex } from '@/lib/feedback/cache'
import { PUBLISHED_ONLY } from '@/lib/feedback/sanity'
import { MessageExistsError, withdrawnMessageId } from '@/lib/messaging/links'
import { notifyNewMessage } from '@/lib/messaging/notify'
import {
  addMessage,
  ensureProposalConversation,
  getConversationById,
} from '@/lib/messaging/sanity'
import { getOrganizerSpeakerIdsForOrg } from '@/lib/notification/sanity'
import { organizerProposalItems } from '@/lib/notification/proposal-copy'
import { sendPushForNotifications } from '@/lib/push/send'
import { clientReadUncached } from '@/lib/sanity/client'
import type { Speaker } from '@/lib/speaker/types'
import { resolveRoutedOrganizerIds } from '@/lib/teams'
import { runAfterResponse } from '@/server/runAfterResponse'

/**
 * `POST /api/cfp/service/proposal-effects`: `konf-cfp` calls this after a
 * speaker submits or withdraws a talk, or edits a confirmed one, through the
 * API. The site then does what follows from the change: expires public reads,
 * sends the organizers' web push, takes speakers out of the email audience, posts
 * the withdrawal in the talk's thread and tells the co-speakers. See
 * docs/MESSAGING_SYSTEM.md, "Withdrawals through the API".
 *
 *   header: x-konf-service, an assertion over the exact body by `konf-cfp`. Its
 *           `sub` is the acting speaker.
 *   body:   { proposalId, event: "submitted" | "withdrawn" | "updated" }
 *   200 { ok: true }                       also when there was nothing to do
 *   400 { error: "invalid_request", code }
 *   401 { error: "unauthorized" }
 *   404 { error: "not_found" }             no such talk, or not the actor's
 *   500 { error: "internal_error" }        safe to repeat
 *
 * The call only says which talk to look at. Status, conference, speakers and
 * reason are read here, and `event` can only limit what happens.
 */

const Body = z.strictObject({
  proposalId: z
    .string()
    .regex(/^(?!drafts\.|versions\.)[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/),
  event: z.enum(['submitted', 'withdrawn', 'updated']),
})

interface StoredTalk {
  status?: string
  title?: string
  withdrawnReason?: string
  conferenceId?: string
  speakers: Pick<Speaker, '_id' | 'name' | 'email'>[] | null
}

const reply = (status: number, error: string, code?: string) =>
  NextResponse.json({ error, ...(code ? { code } : {}) }, { status })

/** The message only: a whole error object can carry documents and addresses. */
const errorText = (error: unknown) =>
  error instanceof Error ? error.message : 'unknown error'

/**
 * A published conference with no domain, which {@link getConferenceById} cannot
 * load. Null for any other, so a failed load still answers 500.
 */
async function conferenceWithoutDomain(conferenceId: string) {
  const row = await clientReadUncached.fetch<Conference | null>(
    // groq-global-scoped: the conference of the talk read below.
    `*[_type == "conference" && _id == $conferenceId && ${PUBLISHED_ONLY} && coalesce(domains[0], "") == ""][0]{
      _id, title, organization, organizer, contactEmail, cfpEmail, city, country,
      startDate, theme, socialLinks
    }`,
    { conferenceId },
    { cache: 'no-store' },
  )
  // Changes nothing: no `domains` is projected, so Sanity's values are kept.
  // The call is what `lint:d1-fields` accepts for the D1-owned fields above.
  return row && mergeConference(row)
}

/**
 * Web push only: konf-notifications writes the in-app items for the same
 * organizers (`writeInApp`) at about the same time, so the badge can be one short.
 */
async function pushToOrganizers(
  event: 'submitted' | 'withdrawn',
  proposalId: string,
  actorId: string,
  talk: StoredTalk,
  conference: Conference,
) {
  const organizerIds = await resolveRoutedOrganizerIds({
    conferenceId: conference._id,
    teamKey: 'cfp',
    // The talk's own organization, not the request host's.
    allOrganizerIds: await getOrganizerSpeakerIdsForOrg(
      conference.organization?._ref ?? null,
    ),
  })
  const items = organizerProposalItems({
    action: event === 'submitted' ? 'submit' : 'withdraw',
    organizerIds,
    actorId,
    conferenceId: conference._id,
    proposalId,
    title: talk.title ?? '',
    reason: talk.withdrawnReason,
  })
  // konf-cfp can repeat a call: the tag makes the device replace the first push.
  const tag = `proposal-${event}-${proposalId}`
  await sendPushForNotifications(items.map((item) => ({ ...item, tag })))
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  noStore()
  // An unreadable body cannot match a signature. Nothing is logged before one does.
  const raw = await request.text().catch(() => null)
  const actorId =
    raw === null
      ? null
      : await verifyServiceAssertion(
          request.headers.get(SERVICE_ASSERTION_HEADER),
          process.env.CFP_PUBLIC_KEYS,
          raw,
          CFP_CALLER,
        )
  if (raw === null || !actorId) return reply(401, 'unauthorized')

  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch {
    return reply(400, 'invalid_request', 'invalid_json')
  }
  const body = Body.safeParse(json)
  if (!body.success)
    return reply(400, 'invalid_request', 'schema_validation_failed')
  const { proposalId, event } = body.data

  try {
    const talk = await clientReadUncached.fetch<StoredTalk | null>(
      // groq-global-scoped: konf-cfp has scoped the id to the speaker's tenant,
      // and the actor must be on the talk (checked below).
      `*[_type == "talk" && _id == $proposalId && ${PUBLISHED_ONLY}][0]{
        status,
        title,
        withdrawnReason,
        "conferenceId": conference._ref,
        "speakers": speakers[]{ "_id": _ref, "name": @->name, "email": @->email }
      }`,
      { proposalId },
      { cache: 'no-store' },
    )
    const speakers = talk?.speakers ?? []
    if (!talk?.conferenceId || !speakers.some((s) => s._id === actorId)) {
      console.warn(
        `[cfp/service] ${event} call for ${proposalId} refused: no such talk, or the actor is not on it`,
      )
      return reply(404, 'not_found')
    }
    const { conferenceId } = talk

    // At once: `/program` caches its render around a cached read with the same
    // tag, so a background refresh could store the old talk for another hour.
    // A submitted talk is not public, so nothing cached shows it.
    if (event !== 'submitted') {
      revalidateTag(conferenceTag(conferenceId), { expire: 0 })
      expireFeedbackCodeIndex(conferenceId)
    }

    // Both events are named after the status they need.
    if (event === 'updated' || talk.status !== event)
      return NextResponse.json({ ok: true })

    const conference =
      (await getConferenceById(conferenceId))?.conference ??
      (await conferenceWithoutDomain(conferenceId))
    if (!conference)
      throw new Error(`could not load conference ${conferenceId}`)

    runAfterResponse(() =>
      pushToOrganizers(event, proposalId, actorId, talk, conference).catch(
        (error) => {
          console.error(
            `[cfp/service] ${event} push for ${proposalId} failed: ${errorText(error)}`,
          )
        },
      ),
    )
    if (event === 'submitted') return NextResponse.json({ ok: true })

    // Before the message, so a failure there does not leave them subscribed.
    runAfterResponse(() =>
      removeSpeakersFromAudience(
        conference,
        speakers as Speaker[],
        proposalId,
      ).catch((error) => {
        console.error(
          `[cfp/service] audience removal for ${proposalId} failed: ${errorText(error)}`,
        )
      }),
    )

    // Without a reason the site posts nothing either.
    const reason = talk.withdrawnReason?.trim()
    if (!reason) return NextResponse.json({ ok: true })

    const conversationId = await ensureProposalConversation({
      conferenceId,
      proposalId,
      proposalTitle: talk.title ?? 'Proposal',
      createdById: actorId,
      proposalSpeakerIds: speakers.map((s) => s._id),
    })
    // Read before the message is stored: after that a retry tells nobody.
    const conversation = await getConversationById(conversationId)
    if (!conversation) throw new Error(`could not load ${conversationId}`)

    try {
      const message = await addMessage({
        conversationId,
        authorId: actorId,
        // Storing this id is the claim: only the call that does it tells people.
        messageId: withdrawnMessageId(proposalId),
        body: `Withdrawn: ${reason}`,
        origin: 'system',
        category: 'proposal_status',
      })
      runAfterResponse(() =>
        notifyNewMessage({
          conversation,
          message,
          authorId: actorId,
          conference,
          // konf-notifications tells them about API withdrawals.
          organizersAlreadyNotified: true,
        }),
      )
    } catch (error) {
      if (!(error instanceof MessageExistsError)) throw error
      console.info(
        `[cfp/service] withdrawal of ${proposalId} was already announced`,
      )
    }
    return NextResponse.json({ ok: true })
  } catch (error) {
    console.error(
      `[cfp/service] ${event} call for ${proposalId} failed: ${errorText(error)}`,
    )
    return reply(500, 'internal_error')
  }
}
