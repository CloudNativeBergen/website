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
 * For each speaker: is one of their stored addresses among `unsubscribed`? An
 * address that another profile also has does not count, since the opt-out may be
 * the other person's. A speaker that was not found is not in the map, which must
 * not be read as "no opt-out". Throws when the lookup fails.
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
    // groq-global: a speaker is a cross-tenant identity, and whether two
    // profiles share an address does not depend on the organization. Only
    // booleans leave this function.
    `*[_type == "speaker" && !(_id in path("drafts.**")) && (_id in $speakerIds || lower(email) in $optedOut || count(knownEmails[lower(@) in $optedOut]) > 0)]{
      _id, email, knownEmails, "granted": ticketEmailGrants[].email
    }`,
    { speakerIds, optedOut },
    { cache: 'no-store' },
  )

  const holders = new Map<string, string[]>()
  for (const profile of profiles) {
    for (const email of ownAddresses(profile)) {
      holders.set(email, [...(holders.get(email) ?? []), profile._id])
    }
  }

  const wanted = new Set(speakerIds)
  const result = new Map<string, boolean>()
  for (const profile of profiles) {
    if (!wanted.has(profile._id)) continue
    const matches = ownAddresses(profile).filter((e) => optedOut.includes(e))
    const own = matches.some((email) => holders.get(email)?.length === 1)
    if (matches.length > 0 && !own) {
      console.warn(
        '[Audience] An opt-out was not carried over: another speaker profile has the same address',
        { speakerId: profile._id },
      )
    }
    result.set(profile._id, own)
  }
  return result
}
