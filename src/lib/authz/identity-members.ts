import 'server-only'
import { cookies } from 'next/headers'
import { can, principalOfRole } from '../../../packages/tenancy/src/authz'
import { IDENTITY_SESSION_COOKIE } from '@/lib/auth/identity-cookie'
import {
  konfApiHeaders,
  konfApiUrl,
  PRODUCTION_GATEWAY,
} from '@/lib/konf-api/client'
import { identityJwt, identityToken } from '@/lib/konf-api/conference-write'

// Authz phase 1b (#2101): for an org an operator switched to identity
// (identity's setMemberSource), the org's organizers are its identity
// owners and admins, read live through the gateway, not Sanity organizers[].

const TTL_MS = 60_000
// A failure is remembered this long, as a failure, so an outage does not make
// every request wait for the timeout.
const FAILURE_TTL_MS = 5_000
const TIMEOUT_MS = 3000
const QUERY = '{ memberAuthority { orgId identitySource role } }'

export type OrgAuthority = {
  /** The org the directory holds the host for; compare it with Sanity's. */
  orgId: string
  /** Identity owns this org's roles. */
  identitySource: boolean
  /** Organizer (owner or admin) by identity; false without a Konf sign-in. */
  admin: boolean
  /** A Konf (identity) sign-in was available to ask with. */
  signedIn: boolean
  /** The token call failed, so `admin` and `signedIn` say nothing. */
  roleUnknown: boolean
  /** When the question was asked; a remembered answer keeps its time. */
  askedAt: number
}

// shortcut: per-instance memo, as live-organizer. Revocation in identity shows
// up within TTL_MS. Move to a shared cache if instances multiply.
type Memo<T> = Map<string, { until: number; value: Promise<T> }>
const memo: Memo<OrgAuthority> = new Map()
const switchedMemo: Memo<boolean> = new Map()
// When the gateway last answered "switched", per host and per org. Holds only
// names the directory knows, so it stays small.
const switchSeen = new Map<string, number>()

/** The gateway has said "switched" about one of these hosts or orgs since `at`. */
export function switchedSince(at: number, ...names: string[]): boolean {
  return names.some((name) => (switchSeen.get(name) ?? -Infinity) >= at)
}

function remember<T>(
  memo: Memo<T>,
  key: string,
  read: () => Promise<T>,
): Promise<T> {
  const hit = memo.get(key)
  if (hit && Date.now() < hit.until) return hit.value
  const entry = { until: Date.now() + TTL_MS, value: read() }
  if (memo.size > 1000) memo.clear()
  memo.set(key, entry)
  entry.value.catch(() => {
    entry.until = Date.now() + FAILURE_TTL_MS
  })
  return entry.value
}

/** One gateway call for the request host, as the signed-in user if there is one. */
async function ask<T>(
  host: string,
  url: string,
  jwt: string | null,
  query: string,
  variables?: Record<string, unknown>,
): Promise<T | undefined> {
  const headers = {
    ...(await konfApiHeaders(host)),
    ...(jwt && { authorization: `Bearer ${jwt}` }),
  }
  return post(url, headers, query, variables)
}

async function post<T>(
  url: string,
  headers: Record<string, string>,
  query: string,
  variables?: Record<string, unknown>,
): Promise<T | undefined> {
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
    cache: 'no-store',
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const json = (await res.json()) as {
    data?: T
    errors?: unknown
  }
  const { errors } = json
  // Any form but none or an empty list: the answer is not a clean one.
  if (errors != null && !(Array.isArray(errors) && !errors.length))
    throw new Error(
      Array.isArray(errors)
        ? errors.map((e) => e?.message).join('; ')
        : 'malformed errors',
    )
  return json.data
}

async function read(
  host: string,
  url: string,
  session: string | undefined,
): Promise<OrgAuthority> {
  const askedAt = Date.now()
  let failed: unknown
  const jwt = await identityToken(session).catch((error) => {
    failed = error ?? true
    return null
  })
  const data = await ask<{
    memberAuthority: {
      orgId: string
      identitySource: boolean
      role: string | null
    } | null
  }>(host, url, jwt, QUERY)
  const a = data?.memberAuthority
  // Anything but a clear yes or no is unknown, never "not switched".
  if (typeof a?.identitySource !== 'boolean' || !a.orgId)
    throw new Error('no memberAuthority')
  // Noted before the role is known: the switch counts whatever happens next.
  if (a.identitySource)
    for (const name of [host, a.orgId]) switchSeen.set(name, Date.now())
  // On a switched org the role is then unknown, not absent. An org that is not
  // switched does not need it.
  if (a.identitySource && failed) throw failed
  return {
    orgId: a.orgId,
    identitySource: a.identitySource,
    admin: !!jwt && can(principalOfRole(a.role), 'org.manage_members'),
    signedIn: !!jwt,
    roleUnknown: !!failed,
    askedAt,
  }
}

/**
 * The request org's member source and the caller's identity role. Null when
 * this environment has no gateway (KONF_API_DISABLED, or a preview without
 * KONF_API_URL): Sanity decides, as before. Throws when the gateway cannot
 * answer. Not for builds where `asksByOrgId()` is true.
 */
export async function orgAuthority(host: string): Promise<OrgAuthority | null> {
  if (process.env.KONF_API_DISABLED === '1') return null
  const url = konfApiUrl()
  if (!url) return null
  if (!host) throw new Error('no request host')
  const session = (await cookies()).get(IDENTITY_SESSION_COOKIE)?.value
  return remember(memo, `${host} ${session ?? ''}`, () =>
    read(host, url, session),
  )
}

/**
 * Development and preview builds. No directory holds their hosts, so they ask
 * `orgSwitched` instead of `orgAuthority`. Decided by the platform and the
 * build alone, never by anything in the request. `next start` without
 * VERCEL_ENV counts as production.
 */
export function asksByOrgId(): boolean {
  const env = process.env.VERCEL_ENV
  return env ? env !== 'production' : process.env.NODE_ENV === 'development'
}

/**
 * Whether an operator has switched the org to identity, for `asksByOrgId()`
 * builds. Always asks the production API, whatever KONF_API_URL or
 * KONF_API_DISABLED say: these builds can read production's `organizers[]`,
 * and only production knows which orgs are switched there. Sends nothing about
 * the visitor or the site, and the answer never carries a role. Throws unless
 * the answer is a clear yes or no.
 */
export function orgSwitched(orgId: string): Promise<boolean> {
  return remember(switchedMemo, orgId, async () => {
    const data = await post<{ identityRoleSource: boolean | null }>(
      PRODUCTION_GATEWAY,
      { 'content-type': 'application/json' },
      'query($orgId: ID!) { identityRoleSource(orgId: $orgId) }',
      { orgId },
    )
    if (typeof data?.identityRoleSource !== 'boolean')
      throw new Error('no identityRoleSource')
    return data.identityRoleSource
  })
}

/** Test hook. */
export function clearOrgAuthorityMemo(): void {
  memo.clear()
  switchedMemo.clear()
  switchSeen.clear()
}

const INVITE =
  'mutation($email: String!) { inviteMember(email: $email, role: admin) { id status expiresAt } }'

/**
 * An organizer invitation for an identity-source org (#2101): an identity
 * `admin` invitation made as the signed-in user, so identity's own rules
 * (owner/admin only, audit) decide. Never a service call. Throws when there
 * is no Konf sign-in or the gateway refuses.
 */
export async function inviteThroughIdentity(
  host: string,
  email: string,
): Promise<{ id: string; status: string; expiresAt: string }> {
  const url = konfApiUrl()
  const jwt = await identityJwt()
  if (!url || !jwt) throw new Error('no Konf sign-in')
  const data = await ask<{
    inviteMember: { id: string; status: string; expiresAt: string } | null
  }>(host, url, jwt, INVITE, { email })
  if (!data?.inviteMember) throw new Error('refused')
  return data.inviteMember
}

const MEMBERS = '{ members { userId name role } }'

export type OrgMember = { userId: string; name: string | null; role: string }

/**
 * The request org's members, read as the signed-in user for the read-only
 * organizer view of an identity-source org. Null when they cannot be read:
 * unknown, never an empty list.
 */
export async function orgMembers(host: string): Promise<OrgMember[] | null> {
  try {
    const url = konfApiUrl()
    const jwt = await identityJwt()
    if (!url || !jwt) return null
    const data = await ask<{ members: OrgMember[] | null }>(
      host,
      url,
      jwt,
      MEMBERS,
    )
    return data?.members ?? null
  } catch (error) {
    console.error('[authz] identity members unreadable', String(error))
    return null
  }
}
