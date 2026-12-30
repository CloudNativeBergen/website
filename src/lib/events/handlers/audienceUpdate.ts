import { ProposalStatusChangeEvent } from '@/lib/events/types'
import {
  getOrCreateConferenceAudience,
  addSpeakerToAudience,
  removeSpeakerFromAudience,
  ListTruncatedError,
} from '@/lib/email/audience'
import type { Conference } from '@/lib/conference/types'
import { PUBLISHED_ONLY } from '@/lib/feedback/sanity'
import { Action, Status } from '@/lib/proposal/types'
import { clientReadUncached } from '@/lib/sanity/client'
import { scopedFetch } from '@/lib/sanity/scoped'
import { failureCode } from '@/lib/speaker/email'
import type { Speaker } from '@/lib/speaker/types'

const isRateLimitError = (error: unknown): boolean => {
  if (!error || typeof error !== 'object') {
    return false
  }

  const err = error as { message?: string; status?: number }
  return (
    (typeof err.message === 'string' &&
      err.message.includes('Too many requests')) ||
    (typeof err.message === 'string' && err.message.includes('rate limit')) ||
    err.status === 429
  )
}

/**
 * A REFUSAL HERE IS SILENT, SO IT AT LEAST HAS TO BE UNAMBIGUOUS (#895).
 *
 * `getOrCreateConferenceAudience` and `removeSpeakerFromAudience` can now refuse
 * rather than act on a listing Resend could not exhaust (#893, #895). Refusing
 * is strictly safer than what those paths used to do — mint an empty duplicate
 * audience, or report a removal that removed nothing — but this handler runs on
 * a background event with no caller to return an error to, so a refusal turns
 * into a log line and nothing else.
 *
 * That is a real gap and it is NOT closed here: a log line is not an operator
 * surface. What this does is stop the refusal from being indistinguishable from
 * an ordinary failure in the log — it names the refusal, the reason the listing
 * stopped, and the CONSEQUENCE that is now outstanding, so whoever reads the log
 * knows a speaker is still on a list they should be off. Routing it to the
 * notification hub (a new `NotificationType`, organizer fan-out, its own render)
 * is the actual fix and wants its own change.
 */
function logRefusal(
  what: string,
  error: unknown,
  context: Record<string, unknown>,
): boolean {
  if (!(error instanceof ListTruncatedError)) return false
  console.error(`[Audience] REFUSED: ${what}`, {
    ...context,
    reason: error.name,
    stoppedBecause: error.stoppedBecause,
    pages: error.pages,
    seen: error.seen,
  })
  return true
}

const emailKey = (email?: string | null) => email?.trim().toLowerCase()

/**
 * The speakers without ANOTHER confirmed, published talk at the conference.
 * `talkId` is left out of the lookup, so it does not matter whether its own
 * change is visible yet. A speaker matches by id or by address: the audience
 * holds addresses, and two profiles can share one. `remaining` are the speakers
 * still on this talk, who count the same way. Throws when the lookup fails,
 * which must never read as "no other talk".
 */
export async function withoutOtherConfirmedTalk(
  conferenceId: string,
  speakers: Speaker[],
  talkId: string,
  remaining: Speaker[] = [],
): Promise<Speaker[]> {
  const talks = await scopedFetch<
    { speakers: { id?: string; email?: string | null }[] | null }[]
  >(
    clientReadUncached,
    { conferenceId },
    `*[_type == "talk" && status == "${Status.confirmed}" && _id != $talkId && ${PUBLISHED_ONLY}]{
      "speakers": speakers[]{ "id": _ref, "email": @->email }
    }`,
    { talkId },
    { cache: 'no-store' },
  )
  const staying = [
    ...talks.flatMap((talk) => talk.speakers ?? []),
    ...remaining.map((s) => ({ id: s._id, email: s.email })),
  ]
  const ids = new Set(staying.map((s) => s.id))
  const emails = new Set(staying.map((s) => emailKey(s.email)))
  return speakers.filter((s) => {
    const email = emailKey(s.email)
    return !ids.has(s._id) && !(email && emails.has(email))
  })
}

/**
 * Take speakers of `talkId`, which is no longer confirmed or no longer theirs,
 * out of the conference's audience. Whoever has another confirmed talk there
 * stays. When that cannot be looked up nobody is removed: the sync before each
 * speaker broadcast corrects a missed removal.
 */
export async function removeSpeakersFromAudience(
  conference: Conference,
  speakers: Speaker[],
  talkId: string,
  remaining: Speaker[] = [],
): Promise<void> {
  let leaving: Speaker[]
  try {
    leaving = await withoutOtherConfirmedTalk(
      conference._id,
      speakers,
      talkId,
      remaining,
    )
  } catch (error) {
    console.error(
      '[Audience] No speaker was removed: could not look up their other confirmed talks',
      { conferenceId: conference._id, talkId, error },
    )
    return
  }
  if (leaving.length === 0) return
  await changeAudience(conference, leaving, 'remove')
}

export async function handleAudienceUpdate(
  event: ProposalStatusChangeEvent,
): Promise<void> {
  const relevantActions = [
    Action.confirm,
    Action.withdraw,
    Action.cancel,
    Action.reject,
    Action.accept,
    Action.delete,
  ]

  if (!relevantActions.includes(event.action)) {
    return
  }

  if (!event.speakers || event.speakers.length === 0) {
    return
  }

  const wasConfirmed = event.previousStatus === Status.confirmed
  const isNowConfirmed = event.newStatus === Status.confirmed

  if (wasConfirmed === isNowConfirmed) {
    console.log(
      `No audience change needed - status transition: ${event.previousStatus} → ${event.newStatus}`,
    )
    return
  }

  console.log(
    `Updating audience due to status change: ${event.previousStatus} → ${event.newStatus}`,
  )
  if (isNowConfirmed) {
    await changeAudience(event.conference, event.speakers, 'add')
  } else {
    await removeSpeakersFromAudience(
      event.conference,
      event.speakers,
      event.proposal._id,
    )
  }
}

async function changeAudience(
  conference: Conference,
  speakers: Speaker[],
  action: 'add' | 'remove',
): Promise<void> {
  const {
    audienceId,
    client,
    error: audienceError,
  } = await getOrCreateConferenceAudience(conference)

  if (audienceError || !audienceId) {
    const refused = logRefusal(
      `no speaker was ${action === 'add' ? 'added to' : 'removed from'} the audience — Resend returned an incomplete audience list`,
      audienceError,
      {
        conferenceId: conference._id,
        action,
        speakers: speakers.length,
      },
    )
    if (!refused) {
      if (isRateLimitError(audienceError)) {
        console.warn('Audience update skipped due to persistent rate limiting')
      } else {
        console.error('Failed to get conference audience:', {
          conferenceId: conference._id,
          ...failureCode(audienceError),
        })
      }
    }
    return
  }

  console.log(
    `${action === 'add' ? 'Adding' : 'Removing'} ${speakers.length} speaker(s) ${action === 'add' ? 'to' : 'from'} audience`,
  )

  for (let i = 0; i < speakers.length; i++) {
    const speaker = speakers[i]

    try {
      if (!speaker.email) {
        console.log(`Skipping speaker ${speaker._id} - no email`)
        continue
      }

      if (action === 'add') {
        const result = await addSpeakerToAudience(client, audienceId, speaker)
        if (result.success) {
          console.log(`Added speaker ${speaker._id} to audience`)
        } else {
          if (isRateLimitError(result.error)) {
            console.warn(
              `Speaker ${speaker._id} addition skipped due to rate limiting`,
            )
          } else {
            console.error(
              `Failed to add speaker ${speaker._id}:`,
              failureCode(result.error),
            )
          }
        }
      } else {
        const result = await removeSpeakerFromAudience(
          client,
          audienceId,
          speaker.email,
        )
        if (result.skipped === 'unsubscribed') {
          console.log(`Kept unsubscribed speaker ${speaker._id} in audience`)
        } else if (result.skipped === 'not-found') {
          console.log(`Speaker ${speaker._id} was not in audience`)
        } else if (result.success) {
          console.log(`Removed speaker ${speaker._id} from audience`)
        } else if (
          !logRefusal(
            `speaker ${speaker._id} is STILL SUBSCRIBED — Resend returned an incomplete contact list, so the removal was refused rather than reported as done`,
            result.error,
            {
              conferenceId: conference._id,
              audienceId,
            },
          )
        ) {
          if (isRateLimitError(result.error)) {
            console.warn(
              `Speaker ${speaker._id} removal skipped due to rate limiting`,
            )
          } else {
            console.error(
              `Failed to remove speaker ${speaker._id}:`,
              failureCode(result.error),
            )
          }
        }
      }
    } catch (error) {
      console.error(
        `Failed to update audience for speaker ${speaker._id}:`,
        failureCode(error),
      )
    }

    if (i < speakers.length - 1) {
      await new Promise((resolve) => setTimeout(resolve, 1000))
    }
  }

  console.log(
    `Audience ${action} operation completed for ${speakers.length} speaker(s)`,
  )
}
