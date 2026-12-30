import { clientReadUncached } from '@/lib/sanity/client'
import { normalizeEmail, uniqueEmails } from './email'

interface SpeakerAddresses {
  _id: string
  email?: string | null
  knownEmails?: (string | null)[] | null
  granted?: (string | null)[] | null
}

/**
 * The display address and the addresses proven by a sign-in. An organizer can
 * link a ticket address without the person proving it (`ticketEmailGrants`), and
 * older profiles hold those in `knownEmails` too, so they are taken out (#1914).
 */
function ownAddresses(speaker: SpeakerAddresses): string[] {
  const granted = new Set(uniqueEmails(speaker.granted ?? []))
  return uniqueEmails([
    speaker.email,
    ...(speaker.knownEmails ?? []).filter(
      (email) => !granted.has(normalizeEmail(email)),
    ),
  ])
}

/**
 * For each speaker: is one of their own addresses among `unsubscribed`? It counts
 * also when another profile has the address: that is often an old duplicate of
 * the same person, and nobody may be subscribed again by accident. A speaker
 * that was not found is not in the map, which must not be read as "no opt-out".
 * Throws when the lookup fails.
 */
export async function findSpeakerOptOuts(
  speakerIds: string[],
  unsubscribed: string[],
): Promise<Map<string, boolean>> {
  const optedOut = uniqueEmails(unsubscribed)
  if (speakerIds.length === 0 || optedOut.length === 0) {
    return new Map(speakerIds.map((id) => [id, false]))
  }

  const profiles = await clientReadUncached.fetch<SpeakerAddresses[]>(
    // groq-global: a speaker is a cross-tenant identity, read by exact id. Only
    // booleans leave this function.
    `*[_type == "speaker" && _id in $speakerIds]{
      _id, email, knownEmails, "granted": ticketEmailGrants[].email
    }`,
    { speakerIds },
    { cache: 'no-store' },
  )
  return new Map(
    profiles.map((profile) => [
      profile._id,
      ownAddresses(profile).some((email) => optedOut.includes(email)),
    ]),
  )
}
