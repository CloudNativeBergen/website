// The one check that the two sign-ins of a request are the same person (#2156).
//
// The site session (NextAuth) names a speaker; the platform API names a user,
// from the identity session cookie. They are separate cookies, so one can be
// left behind by an account switch, or belong to nobody the site knows. Every
// call to the API on a speaker's behalf, read or write, gets its JWT here.
import 'server-only'
import { cookies } from 'next/headers'
import { identityJwt } from '@/lib/konf-api/conference-write'
import {
  findSpeakersByIdentityKeys,
  providerAccount,
} from '@/lib/speaker/sanity'
import { IDENTITY_SESSION_COOKIE } from './identity-cookie'

const TTL_MS = 60_000

// shortcut: per-instance memo, so a dashboard's parallel reads and the next few
// requests share one lookup. An unlinked account shows up within TTL_MS. Keyed
// on the session token AND the speaker, so no two people share an entry.
const memo = new Map<string, { at: number; same: Promise<boolean> }>()

/**
 * GET from identity as the holder of session `token`. Null on 4xx, identity's
 * own answer (no such session); throws on anything else, 408 and 429 included,
 * so no caller caches them.
 */
export async function identityGET<T>(
  path: string,
  token: string,
): Promise<T | null> {
  const res = await fetch(new URL(path, process.env.IDENTITY_URL), {
    headers: { authorization: `Bearer ${token}` },
    cache: 'no-store',
    signal: AbortSignal.timeout(5000),
  })
  if (res.ok) return (await res.json()) as T
  if (res.status >= 400 && res.status < 500) {
    console.warn(`[identity] ${path} answered ${res.status}`)
    if (res.status !== 408 && res.status !== 429) return null
  }
  throw new Error(`identity ${res.status}`)
}

/**
 * The identity JWT for this request, only when its user is `speakerId` (the
 * site session's speaker). Null without an identity session, when the two
 * disagree, and when that cannot be established: the caller then stays on the
 * path scoped by `speakerId`. Never throws.
 */
export async function identityJwtForSpeaker(
  speakerId: string,
): Promise<string | null> {
  const token = (await cookies()).get(IDENTITY_SESSION_COOKIE)?.value
  if (!token || !speakerId || !process.env.IDENTITY_URL) return null
  const [jwt, same] = await Promise.all([
    identityJwt(),
    isSpeaker(token, speakerId).catch((err) => {
      console.warn(
        `[konf-api] could not match the identity session to speaker ${speakerId}:`,
        (err as Error).message,
      )
      return false
    }),
  ])
  return same ? jwt : null
}

function isSpeaker(token: string, speakerId: string): Promise<boolean> {
  const key = `${speakerId} ${token}`
  const hit = memo.get(key)
  if (hit && Date.now() - hit.at < TTL_MS) return hit.same
  const same = matches(token, speakerId)
  if (memo.size > 1000) memo.clear()
  memo.set(key, { at: Date.now(), same })
  // A failed lookup is not an answer: the next request retries.
  same.catch(() => memo.delete(key))
  return same
}

/**
 * Whether the API resolves this identity user to `speakerId`. Mirrors
 * `speakerLink` in services/identity/src/data/speaker-profiles.ts (the keys)
 * and `pickSpeaker` in services/cfp/src/data/mine.ts (the match), which are
 * separate packages; identity-speaker.test.ts compares the match with the real
 * one. Linked accounts are several `providers` on one speaker document. A
 * merged duplicate is deleted, and its id lives on in the survivor's
 * `mergedWith`, so a session from before the merge still matches.
 */
async function matches(token: string, speakerId: string): Promise<boolean> {
  const [got, accounts] = await Promise.all([
    identityGET<{ user?: { email?: string; emailVerified?: boolean } }>(
      '/api/auth/get-session',
      token,
    ),
    identityGET<{ providerId: string; accountId: string }[]>(
      '/api/auth/list-accounts',
      token,
    ),
  ])
  if (!got?.user || !accounts) return false
  const providers = accounts.map((a) =>
    providerAccount(a.providerId, a.accountId),
  )
  const email =
    got.user.emailVerified === true && got.user.email?.trim().toLowerCase()
  const emails = email ? [email] : []

  const speakers = (await findSpeakersByIdentityKeys(providers, emails)).filter(
    (s) =>
      s.providers?.some((p) => providers.includes(p)) ||
      s.knownEmails?.some((e) => {
        const known = e?.trim().toLowerCase() // an entry can be null
        // An organizer added a granted address off a ticket; nobody proved it.
        return (
          !!known &&
          emails.includes(known) &&
          !s.granted?.some((g) => g?.trim().toLowerCase() === known)
        )
      }),
  )
  // Several matches: the API picks nobody, so neither do we.
  const [speaker] = speakers
  const same =
    speakers.length === 1 &&
    (speaker._id === speakerId || !!speaker.mergedIds?.includes(speakerId))
  if (!same) {
    console.warn(
      `[konf-api] the identity session is not speaker ${speakerId}; not using the API for them`,
    )
  }
  return same
}
