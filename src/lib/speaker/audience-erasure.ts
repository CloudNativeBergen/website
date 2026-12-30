import { clientReadUncached } from '@/lib/sanity/client'
import type { Conference } from '@/lib/conference/types'
import { mergeConferences } from '@/lib/conference/merge'
import { maskAddresses, maskedError } from './email'
import {
  getOrCreateConferenceAudienceByType,
  removeContactFromAudience,
} from '@/lib/email/audience'

/**
 * Takes a person's addresses out of the speaker audience of every conference of
 * the org, or of every org when it is null (the operator's CLI). A speaker
 * sync keeps unsubscribed contacts for good, so an erasure must remove them here.
 * Best effort: failures are logged and returned, never thrown.
 *
 * ponytail: resolving an audience creates it when a conference has none yet
 * (an empty audience, harmless); add a find-only resolver if that matters.
 */
export async function removeFromSpeakerAudiences(
  emails: string[],
  orgId: string | null,
): Promise<string[]> {
  if (emails.length === 0) return []
  const failures: string[] = []
  let conferences: Conference[] = []
  try {
    conferences =
      (await (orgId === null
        ? clientReadUncached.fetch<Conference[]>(
            // groq-global: the operator erases the person at every organization.
            `*[_type == "conference"]{ _id, title, domains, organization }`,
          )
        : clientReadUncached.fetch<Conference[]>(
            `*[_type == "conference" && organization._ref == $orgId]{ _id, title, domains, organization }`,
            { orgId },
          ))) ?? []
  } catch (error) {
    console.warn(
      '[speaker-erasure] listing conferences failed:',
      maskedError(error),
    )
    return ['*: could not list conferences']
  }
  // The title is only a label in the audience name written on create; the
  // lookup keys on `_id`, and the conference SET is Sanity's (#1997).
  for (const conference of await mergeConferences(conferences)) {
    const failed = (error: unknown) => {
      const reason = error instanceof Error ? error.message : String(error)
      console.warn('[speaker-erasure] speaker audience removal failed:', {
        conferenceId: conference._id,
        reason: maskAddresses(reason),
      })
      failures.push(`${conference._id}: ${reason}`)
    }
    try {
      const { audienceId, client, error } =
        await getOrCreateConferenceAudienceByType(conference, 'speakers')
      if (!audienceId) throw error ?? new Error('no speaker audience')
      for (const email of emails) {
        const removed = await removeContactFromAudience(
          client,
          audienceId,
          email,
        )
        if (!removed.success) {
          failed(removed.error ?? new Error(`could not remove ${email}`))
        }
      }
    } catch (error) {
      failed(error)
    }
  }
  return failures
}
