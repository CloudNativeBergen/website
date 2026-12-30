// Public data layer. createData is the ONLY export resolvers see.
// tenancy: false: the directory is the registry every tenant is resolved
// from, so its reads span Organizations. Who may call what is decided in
// the resolvers (src/subgraph.ts).
import {
  and,
  eq,
  exists,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  or,
  sql,
  type SQL,
} from 'drizzle-orm'
import type { GraphQLError } from 'graphql'
import { createGraphQLError } from 'graphql-yoga'
import type { OperatorAuditEvent } from '@runkonf/tenancy'
import { getDomain } from 'tldts'
import { importJWK, SignJWT, type JWK } from 'jose'
import { effectivePlan, signupSlugProblem, type Plan } from '@runkonf/tenancy'
import {
  generateVerificationToken,
  isDevOnlyHost,
} from '@runkonf/tenancy/challenge'
import { applyCheckOutcome } from '@runkonf/tenancy/verification'
import { checkDomainChallengeDoh } from './doh'
import { rawDb } from './db'
import {
  cloudflareHostnames,
  type CloudflareEnv,
  type CustomHostnames,
} from './cloudflare'
import {
  conferences,
  domains,
  organizations,
  inviteRequests,
  provisioningRequests,
  signupCodes,
} from './schema'
import {
  PLATFORM_DOMAIN,
  RESERVED_SLUGS,
  SLUG,
  aliasHost,
  editionHost,
  normalizeHost,
} from './naming'

export { PLATFORM_DOMAIN, normalizeHost }

/** Bindings the data layer needs; the generated WorkerEnv extends it. */
export interface DataEnv extends CloudflareEnv {
  DB: D1Database
  /** identity's Organizations entrypoint: creates the org on its side. */
  IDENTITY: {
    ensure(orgId: string, slug: string, name?: string): Promise<unknown>
    /** Organizer membership sync (#1907); identity has no cron of its own. */
    syncMembers(): Promise<unknown>
    /** The orgs a user is a member of, with the role there (#2036). */
    memberships(userId: string): Promise<{ orgId: string; role: string }[]>
    /** An operator write as an audit_event row (docs/AUTHORIZATION.md §3.6). */
    audit(event: OperatorAuditEvent): Promise<void>
    /** Sign-up (#2163): org, owner membership and `org.signup` audit, atomic. */
    signupOwner(
      orgId: string,
      slug: string,
      name: string,
      userId: string,
      codeId: string,
    ): Promise<void>
    /** Whether `userId` owns `orgId` (a lost signupOwner reply). */
    isOwner(orgId: string, userId: string): Promise<boolean>
  }
  /** Sign-up attempts per user (#2163), Workers Rate Limiting. */
  SIGNUP_LIMIT: RateLimit
  /** requestInvite attempts (#2161), keyed per caller IP and per email. */
  INVITE_LIMIT: RateLimit
  /** wrangler secret put INVITE_TOKEN_SECRET: HMAC key for the form's time token. Without it requestInvite refuses. */
  INVITE_TOKEN_SECRET?: string
  /** konf-conference's ProgramDate entrypoint: is an edition ticketed? */
  CONFERENCE: {
    ticketed(orgId: string, conferenceId: string): Promise<boolean>
  }
  /** konf-conference's Editions entrypoint: bound by tenant-directory only. */
  EDITIONS: {
    /** Idempotent; throws when the id is another org's row. */
    createEdition(
      orgId: string,
      conferenceId: string,
      title: string,
      startDate: string | null,
      endDate: string | null,
    ): Promise<void>
    /** Deletes only that org's row, and only while unpublished. */
    deleteEdition(orgId: string, conferenceId: string): Promise<void>
    /** Going live (#2308): a draft's settings from Sanity to its row. */
    prepareEdition(
      orgId: string,
      conferenceId: string,
      lifecycle: string,
      plan: unknown,
    ): Promise<{ bindingMismatch: string[] }>
    /** Going live, not from draft: refuses a missing row or a plan too low. */
    requirePublishPlan(
      orgId: string,
      conferenceId: string,
      plan: unknown,
    ): Promise<void>
    /** Whether the row is published; refuses an edition without one. */
    isPublished(orgId: string, conferenceId: string): Promise<boolean>
    /** Becoming a draft again. Idempotent, also without a row. */
    unpublish(orgId: string, conferenceId: string): Promise<void>
    /** Going live, once the lifecycle here is `live`. */
    setPublished(
      orgId: string,
      conferenceId: string,
      plan: unknown,
    ): Promise<void>
    /** The vendor binding fields where Sanity and D1 differ. Read-only. */
    bindingMismatch(orgId: string, conferenceId: string): Promise<string[]>
  }
  /** Sanity ids as in services/identity; provisioning verifies against it. */
  SANITY_PROJECT_ID?: string
  SANITY_DATASET?: string
  /** #2207: the CNAME a custom subdomain points at; empty: unknown. */
  DOMAIN_CNAME_TARGET?: string
  /** #2207: comma-separated A records for a custom apex; empty: unknown. */
  DOMAIN_APEX_A?: string
  /** wrangler secret put SANITY_API_TOKEN_READ (per environment) */
  SANITY_API_TOKEN_READ?: string
  /** The site createOrganization asks to write the Sanity docs (kontroll#79). */
  SITE_URL?: string
  /** wrangler secret put PROVISIONING_SIGNING_KEY: private Ed25519 JWK with kid. */
  PROVISIONING_SIGNING_KEY?: string
}

/** How often a verified custom domain is re-checked with Cloudflare. */
const RECHECK_VERIFIED_MS = 60 * 60 * 1000
const RECHECK_LIMIT_MS = 60 * 1000

/**
 * Suffixes the platform owns outright. Every reserved slug (RESERVED_SLUGS)
 * lives under one of these, so refusing the whole suffix covers them.
 */
const PLATFORM_SUFFIXES = [PLATFORM_DOMAIN, 'konf.app']
/**
 * A host the platform mints (#2207 phase 3): verified by construction, since
 * it sits under the platform's own zone and certificate. `verification`
 * still drives routing until the phase 6 reader switch.
 */
const PLATFORM_HOST = {
  verification: 'verified',
  method: 'platform',
  status: 'verified',
} as const

/** A pending claim nobody verified can be taken over after this (#2207). */
const CLAIM_EXPIRY_MS = 72 * 60 * 60 * 1000

/** A hostname a tenant may claim: not a platform host (addCustomDomain, #2207). */
function customHostname(input: string) {
  const hostname = normalizeHost(input)
  if (
    !hostname ||
    isDevOnlyHost(hostname) ||
    PLATFORM_SUFFIXES.some((p) => hostname === p || hostname.endsWith(`.${p}`))
  ) {
    throw fail('BAD_USER_INPUT', 'not a custom hostname')
  }
  return hostname
}

/** One Sanity `domainVerification` record, as the site mirrors it (#2207 phase 5). */
export type DomainMirrorInput = {
  hostname: string
  conferenceId: string
  method: string
  status: 'pending' | 'verified' | 'failing' | 'revoked'
  token?: string | null
  verifiedAt?: string | null
  lastSuccessAt?: string | null
  firstFailureAt?: string | null
  graceUntil?: string | null
  consecutiveFailures: number
  consecutiveSoftFailures: number
  lastError?: string | null
}

const fail = (code: string, message: string) =>
  createGraphQLError(message, { extensions: { code } })

/** Stable BAD_USER_INPUT reasons (kontroll#81); the gateway passes these on. */
type Reason =
  | 'SLUG_TAKEN'
  | 'DOMAIN_TAKEN'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'INVALID_INPUT'
  | 'COPY_FROM_NOT_IN_ORG'
  | 'COPY_FROM_NOT_REGISTERED'
  | 'PLATFORM_HOST_UNAVAILABLE'
  // setConferenceLifecycle (#2308).
  | 'LAST_ADDRESS'
  | 'HOLDS_SHORT_ADDRESS'
  | 'ONLY_LIVE_EDITION'
  | 'D1_WRITE_ON'
  | 'API_READ_WITHOUT_D1_WRITE'
  | 'EDITION_CHANGED'
  | 'EDITION_IS_DRAFT'
  | 'EDITION_NOT_PUBLISHED'
  | 'GO_LIVE_INCOMPLETE'
  | 'DRAFT_INCOMPLETE'
const refuse = (reason: Reason, message: string, field?: string) =>
  createGraphQLError(message, {
    extensions: { code: 'BAD_USER_INPUT', reason, ...(field && { field }) },
  })
const invalid = (field: string, message: string) =>
  refuse('INVALID_INPUT', message, field)

/** Sanity document ids: what the site mints for a conference. */
const SANITY_ID = /^[A-Za-z0-9._-]{1,128}$/

export interface ProvisionInput {
  idempotencyKey: string
  /** Sanity `_id`s minted by the site (src/lib/onboarding/provision.ts). */
  orgId: string
  orgSlug: string
  conferenceId: string
  /** The operator's user id, recorded on the receipt row (audit). */
  createdBy?: string
  /** Title and dates for the conference subgraph row (createOrganization). */
  edition?: { title: string; startDate: string; endDate: string }
}

/**
 * The only hosts createOrganization sends a signed assertion and an owner
 * email to: this website's own deployment. A SITE_URL elsewhere (konf.app is
 * a different, third-party site) is refused, never called.
 */
export const SITE_HOSTS = new Set(['auth.konf.app'])

/** createOrganization's input (RunKonf/kontroll#79). */
export interface CreateOrganizationInput {
  name: string
  slug: string
  conferenceTitle: string
  startDate: string
  endDate: string
  domain?: string | null
  ownerEmail: string
}

const DATE = /^\d{4}-\d{2}-\d{2}$/
// An impossible date (2027-13-01) parses to NaN; toISOString would throw.
const isDate = (s: string) => {
  const t = Date.parse(`${s}T00:00:00Z`)
  return (
    DATE.test(s) && !Number.isNaN(t) && new Date(t).toISOString().startsWith(s)
  )
}
const HOSTNAME =
  /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/** Every input rule, checked before anything is read or written. */
/** The rules createOrganization and provisionConference share. */
function validateEdition(
  e: { startDate: string; endDate: string; domain?: string | null },
  key: string,
) {
  // The site's Idempotency-Key rule (src/lib/provisioning/constants.ts).
  if (!/^[\x20-\x7e]{16,200}$/.test(key))
    throw invalid(
      'idempotencyKey',
      'idempotencyKey is 16-200 printable ASCII characters',
    )
  if (!isDate(e.startDate)) throw invalid('startDate', 'dates are YYYY-MM-DD')
  if (!isDate(e.endDate)) throw invalid('endDate', 'dates are YYYY-MM-DD')
  if (e.endDate < e.startDate)
    throw invalid('endDate', 'endDate is before startDate')
  if (
    e.domain != null &&
    (!HOSTNAME.test(e.domain) ||
      e.domain === PLATFORM_DOMAIN ||
      e.domain.endsWith(`.${PLATFORM_DOMAIN}`))
  )
    throw invalid(
      'domain',
      'domain must be a lowercase hostname outside the platform zone',
    )
}

/** Every input rule, checked before anything is read or written. */
function validateCreate(input: CreateOrganizationInput, key: string) {
  if (!input.name.trim() || input.name.length > 200)
    throw invalid('name', 'name is required')
  if (!input.conferenceTitle.trim() || input.conferenceTitle.length > 200)
    throw invalid('conferenceTitle', 'conferenceTitle is required')
  if (input.slug.length > 63 || !SLUG.test(input.slug))
    throw invalid('slug', 'slugs are lowercase a-z, 0-9 and -')
  if (RESERVED_SLUGS.has(input.slug))
    throw invalid('slug', `"${input.slug}" is reserved for a platform host`)
  validateEdition(input, key)
  if (input.ownerEmail.length > 254 || !EMAIL.test(input.ownerEmail))
    throw invalid('ownerEmail', 'ownerEmail is not an email address')
}

/** provisionConference's input (kontroll#85). */
export interface ProvisionConferenceInput {
  title: string
  startDate: string
  endDate: string
  domain?: string | null
  copyFrom?: string | null
}

/** Site refusal codes (the service routes' 400/409 `code`) to reasons. */
const SITE_REFUSALS: Record<string, [Reason, string?, string?]> = {
  idempotency_conflict: ['IDEMPOTENCY_KEY_REUSED', 'idempotencyKey'],
  slug_taken: ['SLUG_TAKEN', 'slug'],
  platform_host_taken: ['SLUG_TAKEN', 'slug'],
  domain_claimed: ['DOMAIN_TAKEN', 'domain'],
  copy_from_not_in_org: ['COPY_FROM_NOT_IN_ORG', 'copyFrom'],
  platform_host_unavailable: ['PLATFORM_HOST_UNAVAILABLE', 'domain'],
  last_address: [
    'LAST_ADDRESS',
    undefined,
    'the short address is the only address of the edition that has it now; give that edition another address first',
  ],
}
const siteRefusal = (code: string | undefined, status: number) => {
  const [reason, field, message] = SITE_REFUSALS[code ?? ''] ?? [
    'INVALID_INPUT',
  ]
  return refuse(
    reason,
    message ?? `refused by the site (${code ?? status})`,
    field,
  )
}

/** A refusal thrown in konf-conference arrives over RPC as a plain Error. */
const editions = async <T>(call: Promise<T>): Promise<T> => {
  try {
    return await call
  } catch (error) {
    const { message, extensions } = error as GraphQLError
    if (extensions?.code !== 'BAD_USER_INPUT') throw error
    throw createGraphQLError(message, { extensions })
  }
}

/** A tenant-directory assertion over `body` (src/lib/provisioning/service.ts). */
async function siteAssertion(jwkJson: string, sub: string, body: string) {
  const jwk = JSON.parse(jwkJson) as JWK
  if (!jwk.kid) throw new Error('PROVISIONING_SIGNING_KEY has no kid')
  const bh = btoa(
    String.fromCharCode(
      ...new Uint8Array(
        await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body)),
      ),
    ),
  )
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
  const now = Math.floor(Date.now() / 1000)
  return new SignJWT({ bh })
    .setProtectedHeader({ alg: 'EdDSA', kid: jwk.kid })
    .setIssuer('konf-tenant-directory')
    .setAudience('konf-site-provisioning')
    .setSubject(sub)
    .setIssuedAt(now)
    .setExpirationTime(now + 60)
    .sign(await importJWK(jwk, 'EdDSA'))
}

interface SanityTenant {
  org: { slug: string | null; name: string | null } | null
  conf: {
    orgRef: string | null
    title: string | null
    startDate: string | null
    domains: string[] | null
  } | null
}

// Published documents only: a draft id never equals a published `_id`, and
// the path filter says so explicitly.
const TENANT = `{
  "org": *[_type == "organization" && _id == $orgId && !(_id in path("drafts.**"))][0]{ "slug": slug.current, name },
  "conf": *[_type == "conference" && _id == $conferenceId && !(_id in path("drafts.**"))][0]{ "orgRef": organization._ref, title, startDate, domains }
}`

/** As identity's member sync. */
export const SANITY_TIMEOUT_MS = 5000

/** Raw GROQ, the same pattern as identity's member sync. Fails closed. */
async function sanityTenant(
  env: DataEnv,
  params: Record<string, string>,
): Promise<SanityTenant> {
  return sanityQuery(env, TENANT, params)
}

/** One GROQ read with the read token; fails closed on any error. */
async function sanityQuery<T>(
  env: DataEnv,
  query: string,
  params: Record<string, string | string[]>,
): Promise<T> {
  if (
    !env.SANITY_API_TOKEN_READ ||
    !env.SANITY_PROJECT_ID ||
    !env.SANITY_DATASET
  ) {
    throw fail('INTERNAL_SERVER_ERROR', 'Sanity read token is not configured')
  }
  let res: Response
  try {
    res = await fetch(
      `https://${env.SANITY_PROJECT_ID}.api.sanity.io/v2023-05-03/data/query/${env.SANITY_DATASET}`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${env.SANITY_API_TOKEN_READ}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ query, params }),
        // A hung read must not hold the provisioning call open (#1957).
        signal: AbortSignal.timeout(SANITY_TIMEOUT_MS),
      },
    )
  } catch {
    throw fail('INTERNAL_SERVER_ERROR', 'Sanity read failed')
  }
  if (!res.ok)
    throw fail('INTERNAL_SERVER_ERROR', `Sanity read failed (${res.status})`)
  const body = (await res.json().catch(() => null)) as {
    result?: T
  } | null
  if (body?.result == null)
    throw fail('INTERNAL_SERVER_ERROR', 'Sanity read failed')
  return body.result
}

const sha256 = async (s: string) =>
  [
    ...new Uint8Array(
      await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)),
    ),
  ]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')

type DomainRow = typeof domains.$inferSelect

/**
 * THE canonical host of one edition (#1977): its verified custom domain,
 * else its verified platform-edition host (`<org>-<year>`), else null. Never
 * a pending or failed row, never the moving `<org>` alias. `rows` must be
 * the edition's own org's (domainsByOrg scopes the read). Ties break by
 * hostname so the answer is stable.
 */
function primaryHost(
  rows: readonly DomainRow[],
  conferenceId: string,
): string | null {
  const ok = rows.filter(
    (d) => d.conferenceId === conferenceId && d.verification === 'verified',
  )
  for (const kind of ['custom', 'platform-edition'] as const) {
    const hit = ok
      .filter((d) => d.kind === kind)
      .map((d) => d.hostname)
      .sort()[0]
    if (hit) return hit
  }
  return null
}

/** 128 random bits as base-36 byte pairs, grouped for reading aloud. */
function newSignupCode() {
  const b = crypto.getRandomValues(new Uint8Array(16))
  const s = [...b].map((x) => x.toString(36).padStart(2, '0')).join('')
  return s.match(/.{1,8}/g)!.join('-')
}

/** SHA-256 hex. A code is random, so no salt or slow hash is needed. */
export async function hashSignupCode(code: string) {
  const d = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(code),
  )
  return [...new Uint8Array(d)]
    .map((x) => x.toString(16).padStart(2, '0'))
    .join('')
}

export function createData(
  env: DataEnv,
  hostnames: CustomHostnames = cloudflareHostnames(env),
) {
  const db = rawDb(env.DB)

  /** The configured site, only on an allowlisted https host. */
  const siteUrl = () => {
    const site = env.SITE_URL ? URL.parse(env.SITE_URL) : null
    if (
      !site ||
      site.protocol !== 'https:' ||
      !SITE_HOSTS.has(site.hostname) ||
      !env.PROVISIONING_SIGNING_KEY
    ) {
      throw fail('INTERNAL_SERVER_ERROR', 'site provisioning is not configured')
    }
    return site
  }

  /** POSTs `payload` to a site service route under a body-bound assertion. */
  const callSite = async (
    site: URL,
    path: string,
    payload: unknown,
    createdBy: string,
  ) => {
    const body = JSON.stringify(payload)
    let res: Response
    try {
      res = await fetch(new URL(path, site), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-konf-service': await siteAssertion(
            env.PROVISIONING_SIGNING_KEY!,
            createdBy,
            body,
          ),
        },
        body,
        signal: AbortSignal.timeout(30_000),
      })
    } catch {
      throw fail('INTERNAL_SERVER_ERROR', 'the site did not answer')
    }
    const out = ((await res.json().catch(() => null)) ?? {}) as {
      organizationId?: string
      conferenceId?: string
      domains?: unknown[]
      moved?: boolean
      code?: string
    }
    if (res.status === 400 || res.status === 409)
      throw siteRefusal(out.code, res.status)
    if (!res.ok)
      throw fail(
        'INTERNAL_SERVER_ERROR',
        `site provisioning failed (${res.status})`,
      )
    return out
  }

  const organization = (id: string) =>
    db.query.organizations.findFirst({ where: eq(organizations.id, id) })
  const conference = (id: string) =>
    db.query.conferences.findFirst({ where: eq(conferences.id, id) })

  // Domains by org, one D1 query per batch of orgs (#1977): every
  // primaryHost asked in the same tick shares it, and an org already loaded
  // in this request is not read again.
  const byOrg = new Map<string, Promise<DomainRow[]>>()
  let batch: Map<
    string,
    { resolve: (r: DomainRow[]) => void; reject: (e: unknown) => void }
  > | null = null
  const domainsByOrg = (orgId: string) => {
    let p = byOrg.get(orgId)
    if (!p) {
      if (!batch) {
        const b = (batch = new Map())
        queueMicrotask(() => {
          batch = null
          db.query.domains
            .findMany({
              where: inArray(domains.orgId, [...b.keys()]),
            })
            .then(
              (rows) =>
                b.forEach((w, org) =>
                  w.resolve(rows.filter((d) => d.orgId === org)),
                ),
              (e) => b.forEach((w) => w.reject(e)),
            )
        })
      }
      const b = batch
      p = new Promise((resolve, reject) => b.set(orgId, { resolve, reject }))
      byOrg.set(orgId, p)
    }
    return p
  }

  /**
   * #2207 phase 2: checks a DNS-TXT claim's token and writes the outcome.
   * Compare-and-swap on the token: if the claim was taken over (new token)
   * while we looked, nothing is written, so a takeover never inherits the
   * previous claim's proof.
   */
  async function verifyClaim(row: DomainRow, now: number): Promise<DomainRow> {
    const { token } = row
    if (row.kind !== 'custom' || row.method !== 'dns-txt' || !token) return row
    if (row.status === 'revoked') return row
    const outcome = await checkDomainChallengeDoh(row.hostname, token)
    const iso = (v: number | null) =>
      v == null ? null : new Date(v).toISOString()
    const ms = (v: string | null | undefined) =>
      v == null ? null : Date.parse(v)
    const status = row.status ?? 'pending'
    const patch = applyCheckOutcome(
      {
        _id: row.hostname,
        hostname: row.hostname,
        conferenceId: row.conferenceId,
        token,
        status,
        method: 'dns-txt',
        graceUntil: iso(row.graceUntil),
        verifiedAt: iso(row.verifiedAt),
        lastSuccessAt: iso(row.lastSuccessAt),
        lastCheckedAt: null,
        firstFailureAt: iso(row.firstFailureAt),
        consecutiveFailures: row.consecutiveFailures,
        consecutiveSoftFailures: row.consecutiveSoftFailures,
        lastError: row.lastError,
      },
      outcome,
      new Date(now),
    )
    const set: Partial<typeof domains.$inferInsert> = {
      lastErrorCode: outcome.kind === 'verified' ? null : outcome.kind,
    }
    // A never-proven claim stays pending, so the 72 h takeover still applies.
    if (patch.status && !(status === 'pending' && patch.status === 'failing'))
      set.status = patch.status
    if ('verifiedAt' in patch) set.verifiedAt = ms(patch.verifiedAt)
    if ('lastSuccessAt' in patch) set.lastSuccessAt = ms(patch.lastSuccessAt)
    if ('firstFailureAt' in patch) set.firstFailureAt = ms(patch.firstFailureAt)
    if ('graceUntil' in patch) set.graceUntil = ms(patch.graceUntil)
    if ('consecutiveFailures' in patch)
      set.consecutiveFailures = patch.consecutiveFailures
    if ('consecutiveSoftFailures' in patch)
      set.consecutiveSoftFailures = patch.consecutiveSoftFailures
    if ('lastError' in patch) set.lastError = patch.lastError
    const mine = and(
      eq(domains.hostname, row.hostname),
      eq(domains.orgId, row.orgId),
    )
    const [updated] = await db
      .update(domains)
      .set(set)
      .where(and(mine, eq(domains.token, token)))
      .returning()
    if (updated) return updated
    const current = await db.query.domains.findFirst({ where: mine })
    if (!current) throw fail('NOT_FOUND', 'no such hostname')
    return current
  }

  const api = {
    syncMembers: () => env.IDENTITY.syncMembers(),

    /** {@link primaryHost} of one edition; the caller decided it may see it. */
    primaryHostOf: async (orgId: string, conferenceId: string) =>
      primaryHost(await domainsByOrg(orgId), conferenceId),
    organization,

    /**
     * The orgs `userId` is a member of, by slug, each with the caller's role
     * and its conferences (#2036). Membership comes from identity; the org
     * ids it returns are the only ones read here.
     */
    async myOrganizations(userId: string) {
      const mine = await env.IDENTITY.memberships(userId)
      if (!mine.length) return []
      const ids = mine.map((m) => m.orgId)
      const role = new Map(mine.map((m) => [m.orgId, m.role]))
      // D1 caps bound parameters at 100: chunk in batches of 90 (#2043).
      const CHUNK_SIZE = 90
      const chunks: string[][] = []
      for (let i = 0; i < ids.length; i += CHUNK_SIZE) {
        chunks.push(ids.slice(i, i + CHUNK_SIZE))
      }
      const results = await Promise.all(
        chunks.map((batch) =>
          Promise.all([
            db.query.organizations.findMany({
              where: inArray(organizations.id, batch),
              orderBy: organizations.slug,
            }),
            db.query.conferences.findMany({
              where: inArray(conferences.orgId, batch),
              orderBy: conferences.id,
            }),
          ]),
        ),
      )
      const orgs = results.flatMap(([batchOrgs]) => batchOrgs)
      const confs = results.flatMap(([, batchConfs]) => batchConfs)
      orgs.sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0))
      return orgs.map((org) => ({
        id: org.id,
        name: org.name,
        role: role.get(org.id)!,
        editions: confs.filter((c) => c.orgId === org.id),
      }))
    },

    /** Every org, by slug, `first` after the `after` slug. Operator-only. */
    organizations: (first: number, after?: string | null) =>
      db.query.organizations.findMany({
        where: after ? gt(organizations.slug, after) : undefined,
        orderBy: organizations.slug,
        limit: first,
      }),

    /**
     * Every org's conferences joined to their org, by conference id, `first`
     * after the `after` id, optionally only one lifecycle or one flag on.
     * Operator-only (#1985).
     */
    allConferences: (
      first: number,
      after?: string | null,
      lifecycle?: 'draft' | 'live' | 'cancelled' | 'archived' | null,
      flag?: 'apiRead' | 'identityLogin' | 'd1Write' | 'd1Override' | null,
    ) =>
      db
        .select({ conf: conferences, org: organizations })
        .from(conferences)
        .innerJoin(organizations, eq(organizations.id, conferences.orgId))
        .where(
          and(
            after ? gt(conferences.id, after) : undefined,
            lifecycle ? eq(conferences.lifecycle, lifecycle) : undefined,
            flag ? eq(conferences[flag], true) : undefined,
          ),
        )
        .orderBy(conferences.id)
        .limit(first),

    /**
     * One of `orgId`'s conferences, by id. The org is part of the query, so
     * another org's id finds nothing (#1971).
     */
    conferenceOf: (orgId: string, id: string) =>
      db.query.conferences.findFirst({
        where: and(eq(conferences.id, id), eq(conferences.orgId, orgId)),
      }),

    /**
     * Sets or clears the lifecycle (#1997) of one of `orgId`'s conferences.
     * Clearing returns a cancelled or archived edition to `live`; a draft
     * stays draft. Null when the org has no such conference.
     *
     * While an edition is a draft, Sanity holds its settings; afterwards D1
     * does (#2308). So leaving `draft` first copies them, and going live is:
     * copy, the org's short address (#2119, unless an edition that starts
     * later has it) and the lifecycle here, publish the row, then drop the
     * site's caches. Each step repeats safely, so calling again after a
     * failure finishes the rest.
     *
     * Becoming a draft takes the row down first, so a stop leaves an edition
     * that is live but not public. Setting `draft` again finishes it, also on
     * an edition that is a draft already.
     */
    async setLifecycle(
      orgId: string,
      id: string,
      status: 'cancelled' | 'archived' | 'draft' | 'live' | null,
      userId: string,
      plan: unknown,
    ) {
      const where = and(eq(conferences.id, id), eq(conferences.orgId, orgId))
      const [conf, alias] = await Promise.all([
        db.query.conferences.findFirst({ where }),
        db.query.domains.findFirst({
          where: and(
            eq(domains.orgId, orgId),
            eq(domains.kind, 'platform-alias'),
          ),
        }),
      ])
      if (!conf) return null
      const wasDraft = conf.lifecycle === 'draft'
      const next =
        status ??
        (['draft', 'live'].includes(conf.lifecycle) ? conf.lifecycle : 'live')
      // Cancelled or archived is final once stored: a site that was not
      // refreshed is logged, and setting the same status again retries it.
      const refreshed = async <T>(row: T) => {
        try {
          await callSite(
            siteUrl(),
            '/api/provisioning/service/alias',
            { orgId, conferenceId: id },
            userId,
          )
        } catch (error) {
          console.error(
            `[tenant-directory] ${id} is ${next}, but the site was not refreshed`,
            error,
          )
        }
        return row
      }
      if (next === conf.lifecycle && status !== 'live' && status !== 'draft') {
        // Clearing the override does nothing on a live edition, so it must not
        // answer that all is well after an interrupted change (#2325).
        if (
          next === 'live' &&
          !(await editions(env.EDITIONS.isPublished(orgId, id)))
        )
          throw refuse(
            'EDITION_NOT_PUBLISHED',
            'the edition is live, but its settings are not published; set it to live to publish it, or to draft if it should not be public',
          )
        return status ? refreshed(conf) : conf
      }

      // Every write below holds only while what was checked here still does.
      const unchanged = and(
        where,
        inArray(conferences.lifecycle, [conf.lifecycle, next]),
        eq(conferences.apiRead, conf.apiRead),
        eq(conferences.d1Write, conf.d1Write),
      )
      const set = (...more: SQL[]) =>
        db
          .update(conferences)
          .set({ lifecycle: next })
          .where(and(unchanged, ...more))
          .returning()
      const changed = () =>
        refuse('EDITION_CHANGED', 'the edition changed meanwhile; try again')

      // D1 holds the settings of every edition that is no longer a draft.
      if (wasDraft && next !== 'draft' && conf.apiRead && !conf.d1Write)
        throw refuse(
          'API_READ_WITHOUT_D1_WRITE',
          'this edition reads its settings from the new database but does not save them there; a platform operator must turn on d1_write first',
        )

      if (next === 'draft') {
        if (!wasDraft && conf.d1Write)
          throw refuse(
            'D1_WRITE_ON',
            'this edition saves its settings in the new database, so it cannot become a draft again',
          )
        if (!wasDraft && alias?.conferenceId === id)
          throw refuse(
            'HOLDS_SHORT_ADDRESS',
            `this edition holds the short address ${alias.hostname}; take another edition live first`,
          )
        const wasLive = conf.lifecycle === 'live'
        if (
          wasLive &&
          !(await db.query.conferences.findFirst({
            where: and(
              eq(conferences.orgId, orgId),
              ne(conferences.id, id),
              eq(conferences.lifecycle, 'live'),
            ),
          }))
        )
          throw refuse(
            'ONLY_LIVE_EDITION',
            "this is the organization's only live edition; take another edition live first",
          )
        // Checked again at the write; a draft that stays one needs neither.
        const still = [
          ...(wasDraft
            ? []
            : [
                sql`NOT EXISTS (SELECT 1 FROM domains d WHERE d.conference_id = ${id} AND d.kind = 'platform-alias')`,
              ]),
          ...(wasLive
            ? [
                sql`EXISTS (SELECT 1 FROM conferences o WHERE o.org_id = ${orgId} AND o.id <> ${id} AND o.lifecycle = 'live')`,
              ]
            : []),
        ]
        try {
          await env.EDITIONS.unpublish(orgId, id)
          const [row] = await set(...still)
          if (row) return row
        } catch (error) {
          console.error(`[tenant-directory] draft of ${id} stopped`, error)
        }
        throw refuse(
          'DRAFT_INCOMPLETE',
          'the change to draft did not finish, and the edition may or may not be public now; set it to draft again, or go live to publish it',
        )
      }

      if (next !== 'live') {
        // Unpublished, so no plan is needed yet: setPublished asks for one.
        if (wasDraft)
          await editions(
            env.EDITIONS.prepareEdition(orgId, id, conf.lifecycle, 'pro'),
          )
        const [row] = await set()
        if (!row) throw changed()
        return refreshed(row)
      }

      // Before any write: without the site, going live cannot be finished.
      const site = siteUrl()
      if (!wasDraft)
        await editions(env.EDITIONS.requirePublishPlan(orgId, id, plan))
      const prepared = wasDraft
        ? await editions(
            env.EDITIONS.prepareEdition(orgId, id, conf.lifecycle, plan),
          )
        : null

      const onSite = (move: object) =>
        callSite(
          site,
          '/api/provisioning/service/alias',
          { orgId, conferenceId: id, ...move },
          userId,
        )
      let moved: boolean | undefined = false
      if (alias && alias.conferenceId !== id) {
        ;({ moved } = await onSite({
          host: alias.hostname,
          incumbentId: alias.conferenceId,
        }))
        if (typeof moved !== 'boolean')
          throw fail(
            'INTERNAL_SERVER_ERROR',
            'the site did not move the address',
          )
      }
      let row
      if (alias && moved) {
        // Only from the edition the site was asked about: another edition
        // going live in between wins, and neither row changes.
        ;[, [row]] = await db.batch([
          db
            .update(domains)
            .set({ conferenceId: id, ...PLATFORM_HOST })
            .where(
              and(
                eq(domains.hostname, alias.hostname),
                eq(domains.orgId, orgId),
                eq(domains.conferenceId, alias.conferenceId),
                exists(
                  db
                    .select({ id: conferences.id })
                    .from(conferences)
                    .where(unchanged),
                ),
              ),
            ),
          set(
            sql`EXISTS (SELECT 1 FROM domains d WHERE d.hostname = ${alias.hostname} AND d.conference_id = ${id})`,
          ),
        ])
      } else [row] = await set()
      if (!row) throw changed()

      // The edition is live here from now on: what fails below is reported,
      // and going live again finishes it.
      const finish = async (step: Promise<unknown>, message: string) => {
        try {
          await step
        } catch (error) {
          const { reason } = (error as GraphQLError).extensions ?? {}
          if (reason === 'PLAN_REQUIRED') throw error
          console.error(
            `[tenant-directory] go-live of ${id}: ${message}`,
            error,
          )
          throw refuse('GO_LIVE_INCOMPLETE', message)
        }
      }
      await finish(
        editions(env.EDITIONS.setPublished(orgId, id, plan)),
        'the edition is live, but its settings are not published yet; go live again to finish',
      )
      await finish(
        onSite({}),
        'the edition is live, but the website was not refreshed and may show old content; go live again to finish',
      )
      if (status !== 'live') return row
      return {
        ...row,
        // A repeat copies nothing, so it asks. Null is "unknown", not "none".
        bindingMismatch:
          prepared?.bindingMismatch ??
          (await env.EDITIONS.bindingMismatch(orgId, id).catch((error) => {
            console.error(
              `[tenant-directory] go-live of ${id}: binding not compared`,
              error,
            )
            return null
          })),
      }
    },

    /** Whether the edition sells tickets (`sellsTickets`). */
    ticketed: (orgId: string, id: string) => env.CONFERENCE.ticketed(orgId, id),

    /**
     * Sign-up slug check (#2129): format and reserved first (no read), then
     * an existing org slug or host. One answer for reserved and taken, so
     * the check reveals no more than the public hosts already do.
     */
    async signupSlugProblem(
      slug: string,
    ): Promise<'format' | 'unavailable' | null> {
      const pure = signupSlugProblem(slug)
      if (pure === 'format') return 'format'
      if (pure === 'reserved') return 'unavailable'
      const [org, host] = await Promise.all([
        db.query.organizations.findFirst({
          where: eq(organizations.slug, slug),
          columns: { id: true },
        }),
        db.query.domains.findFirst({
          where: eq(domains.hostname, aliasHost(slug)),
          columns: { hostname: true },
        }),
      ])
      return org || host ? 'unavailable' : null
    },

    /** Operator-only: a new code, returned once; only its hash is stored. */
    async createSignupCode(
      createdBy: string,
      note: string,
      maxUses: number,
      expiresAt: string,
    ) {
      const code = newSignupCode()
      const [row] = await db
        .insert(signupCodes)
        .values({
          id: crypto.randomUUID(),
          codeHash: await hashSignupCode(code),
          note,
          maxUses,
          expiresAt,
          createdBy,
          createdAt: new Date().toISOString(),
        })
        .returning()
      return { ...row, code }
    },

    /** Operator-only: every code, newest first, without hashes. */
    signupCodes: () =>
      db.query.signupCodes.findMany({
        orderBy: sql`${signupCodes.createdAt} DESC`,
      }),

    /** Operator-only: revokes a code; null for an unknown id. */
    async revokeSignupCode(id: string) {
      const [row] = await db
        .update(signupCodes)
        .set({
          revokedAt: sql`coalesce(${signupCodes.revokedAt}, ${new Date().toISOString()})`,
        })
        .where(eq(signupCodes.id, id))
        .returning()
      return row ?? null
    },

    /** One sign-up attempt per call, keyed on the user, never the code. */
    async signupAttempt(userId: string) {
      const { success } = await env.SIGNUP_LIMIT.limit({
        key: `signup|user:${userId}`,
      })
      return success
    },

    /** A signed `<issued ms>.<hmac>` for the invite form; null without a secret. */
    async inviteToken(now = Date.now()) {
      if (!env.INVITE_TOKEN_SECRET) return null
      return `${now}.${await hmac(env.INVITE_TOKEN_SECRET, String(now))}`
    },

    /** Milliseconds since a valid token was issued; null if forged or malformed. */
    async inviteTokenAge(token: string, now = Date.now()) {
      const [ts, sig, extra] = token.split('.')
      if (!env.INVITE_TOKEN_SECRET || !ts || !sig || extra !== undefined)
        return null
      if (!/^\d{1,15}$/.test(ts)) return null
      const expected = await hmac(env.INVITE_TOKEN_SECRET, ts)
      if (!timingSafeEqual(sig, expected)) return null
      return now - Number(ts)
    },

    /** One invite request attempt: both the IP and the email budget must allow it. */
    async inviteAttempt(ip: string, email: string) {
      const [byIp, byEmail] = await Promise.all([
        env.INVITE_LIMIT.limit({ key: `invite|ip:${ip}` }),
        env.INVITE_LIMIT.limit({ key: `invite|email:${email}` }),
      ])
      return byIp.success && byEmail.success
    },

    /** Stores a request; a second open one for the same email is dropped. */
    async requestInvite(input: {
      name: string
      email: string
      conference: string
      size: string
      ticketed: boolean
      message: string | null
    }) {
      await db
        .insert(inviteRequests)
        .values({
          id: crypto.randomUUID(),
          ...input,
          createdAt: new Date().toISOString(),
        })
        .onConflictDoNothing()
    },

    /** Operator-only: requests, newest first, optionally by status. */
    inviteRequests: (status?: InviteStatus | null) =>
      db.query.inviteRequests.findMany({
        where: status ? eq(inviteRequests.status, status) : undefined,
        orderBy: sql`${inviteRequests.createdAt} DESC`,
        limit: 500,
      }),

    /** Operator-only: sets a status (and code); null for an unknown id. */
    async resolveInviteRequest(
      id: string,
      status: InviteStatus,
      codeId: string | null,
    ) {
      const [row] = await db
        .update(inviteRequests)
        .set({
          status,
          codeId,
          resolvedAt: status === 'new' ? null : new Date().toISOString(),
        })
        .where(eq(inviteRequests.id, id))
        .returning()
      return row ?? null
    },

    /** Operator-only: deletes every request from an email; the number deleted. */
    async eraseInviteRequests(email: string) {
      const rows = await db
        .delete(inviteRequests)
        .where(eq(inviteRequests.email, email))
        .returning({ id: inviteRequests.id })
      return rows.length
    },

    /** Retention: 12 months after resolved_at, or after created_at if unresolved. */
    async purgeInviteRequests(now = new Date()) {
      const cutoff = new Date(now)
      cutoff.setUTCFullYear(cutoff.getUTCFullYear() - 1)
      const c = cutoff.toISOString()
      await db
        .delete(inviteRequests)
        .where(
          or(
            lt(inviteRequests.resolvedAt, c),
            and(
              isNull(inviteRequests.resolvedAt),
              lt(inviteRequests.createdAt, c),
            ),
          ),
        )
    },

    /** The id of a code that can still be spent; null otherwise. Read only. */
    async signupCodeId(code: string, now = new Date()) {
      const row = await db.query.signupCodes.findFirst({
        where: and(
          eq(signupCodes.codeHash, await hashSignupCode(code.trim())),
          isNull(signupCodes.revokedAt),
          gt(signupCodes.expiresAt, now.toISOString()),
          lt(signupCodes.uses, signupCodes.maxUses),
        ),
        columns: { id: true },
      })
      return row?.id ?? null
    },

    /**
     * Self-serve sign-up (#2163), after the resolver's checks. Steps and
     * what undoes them when a later one fails:
     * 1. spend the code (conditional UPDATE): losing a race on the last use
     *    refuses with `inviteCode`, nothing written;
     * 2. one D1 batch: the org (free, customer), its first draft edition and
     *    `<slug>.konf.run` (verified, platform cert), as provision() writes
     *    them; on failure (a slug race) the use is refunded;
     * 3. identity's signupOwner: org, OWNER membership and audit in one
     *    batch, and it fails if identity already has the org. On an error
     *    identity is asked whether the caller owns the org: yes (a lost
     *    reply) is success; no deletes the step-2 rows and refunds the use;
     *    no answer logs `signup.unresolved` with the org id and keeps both.
     * Returns after step 3, so membership is readable on the next request.
     */
    async signUp(userId: string, name: string, slug: string, code: string) {
      const codeId = await api.consumeSignupCode(code)
      if (!codeId) return null
      const refund = () =>
        db
          .update(signupCodes)
          .set({ uses: sql`${signupCodes.uses} - 1` })
          .where(eq(signupCodes.id, codeId))
      const orgId = `organization.${slug}`
      const host = aliasHost(slug)
      const conference = {
        id: `conference.${crypto.randomUUID()}`,
        orgId,
        slug: String(new Date().getUTCFullYear()),
        name,
        lifecycle: 'draft' as const,
      }
      try {
        await db.batch([
          db.insert(organizations).values({
            id: orgId,
            slug,
            name,
            status: 'active',
            plan: 'free',
            kind: 'customer',
            createdAt: new Date().toISOString(),
          }),
          db.insert(conferences).values(conference),
          db.insert(domains).values({
            hostname: host,
            kind: 'platform-alias',
            orgId,
            conferenceId: conference.id,
            ...PLATFORM_HOST,
          }),
        ])
      } catch (error) {
        console.error(error)
        await refund()
        throw invalid('slug', 'this slug is not available')
      }
      // Undo everything: the subgraph row first (it may have committed with
      // only the reply lost), then the directory rows and the code's use.
      // A failed delete is logged for the operator; sign-up still fails.
      const rollback = async () => {
        await env.EDITIONS.deleteEdition(orgId, conference.id).catch((e) =>
          console.error(
            JSON.stringify({
              event: 'signup.orphan_edition',
              orgId,
              conferenceId: conference.id,
              error: String(e),
            }),
          ),
        )
        await db.batch([
          db.delete(domains).where(eq(domains.orgId, orgId)),
          db.delete(conferences).where(eq(conferences.orgId, orgId)),
          db.delete(organizations).where(eq(organizations.id, orgId)),
          refund(),
        ])
      }
      try {
        await env.EDITIONS.createEdition(orgId, conference.id, name, null, null)
      } catch (error) {
        // Sign-up has no retry key: undo, as for a refused owner write.
        console.error(error)
        await rollback()
        throw fail('INTERNAL_SERVER_ERROR', 'sign-up failed; nothing was kept')
      }
      try {
        await env.IDENTITY.signupOwner(orgId, slug, name, userId, codeId)
      } catch (error) {
        console.error(error)
        // The write may have committed with only the reply lost: ask.
        const owned = await env.IDENTITY.isOwner(orgId, userId).catch(
          () => null,
        )
        if (owned === null) {
          console.error(JSON.stringify({ event: 'signup.unresolved', orgId }))
          throw fail('INTERNAL_SERVER_ERROR', 'sign-up state is unknown')
        }
        if (!owned) {
          await rollback()
          throw fail(
            'INTERNAL_SERVER_ERROR',
            'sign-up failed; nothing was kept',
          )
        }
      }
      return {
        organization: (await organization(orgId))!,
        conference,
        host,
      }
    },

    /**
     * Spends one use of a valid code in a single conditional UPDATE: not
     * revoked, not expired, uses left. The spent code's id, or null.
     */
    async consumeSignupCode(code: string, now = new Date()) {
      const rows = await db
        .update(signupCodes)
        .set({ uses: sql`${signupCodes.uses} + 1` })
        .where(
          and(
            eq(signupCodes.codeHash, await hashSignupCode(code.trim())),
            isNull(signupCodes.revokedAt),
            gt(signupCodes.expiresAt, now.toISOString()),
            lt(signupCodes.uses, signupCodes.maxUses),
          ),
        )
        .returning({ id: signupCodes.id })
      return rows[0]?.id ?? null
    },

    /**
     * Operator-only (#2129): grants `plan` until `until` (ISO 8601, null for
     * no end), or with `free` ends a grant. Records the change in identity's
     * audit_event, then writes. Null for an unknown org.
     */
    async setComplimentaryPlan(
      actorId: string,
      orgId: string,
      plan: Plan,
      until: string | null,
      reason: string,
    ) {
      const free = plan === 'free'
      // Audit first: a failed audit call leaves no unaudited change. An
      // unknown org is refused before either.
      if (!(await organization(orgId))) return null
      const event: OperatorAuditEvent = {
        type: 'operator.write',
        actorId,
        organizationId: orgId,
        conferenceId: null,
        fields: ['plan', 'plan_source', 'comp_until', 'comp_reason'],
      }
      await env.IDENTITY.audit(event)
      console.log(JSON.stringify({ event: 'billing.comp_plan', orgId, plan }))
      const [row] = await db
        .update(organizations)
        .set({
          plan,
          planSource: free ? 'default' : 'comp',
          compUntil: free ? null : until,
          compReason: free ? null : reason,
        })
        .where(eq(organizations.id, orgId))
        .returning()
      return row
    },

    /** One org's hostnames; the caller already decided it may see them. */
    domainsOf: (orgId: string) =>
      db.query.domains.findMany({
        where: eq(domains.orgId, orgId),
        orderBy: domains.hostname,
      }),

    /**
     * `trusted` (a PlatformContext) sees every row. Everyone else only gets
     * a verified hostname of an active Organization's non-draft Conference.
     */
    async resolveHost(input: string, trusted: boolean, conferenceId?: string) {
      const hostname = normalizeHost(input)
      if (!hostname) return null
      const [row] = await db
        .select({
          hostname: domains.hostname,
          kind: domains.kind,
          verification: domains.verification,
          orgId: domains.orgId,
          conferenceId: domains.conferenceId,
          orgStatus: organizations.status,
          lifecycle: conferences.lifecycle,
          plan: organizations.plan,
          planSource: organizations.planSource,
          subscriptionStatus: organizations.subscriptionStatus,
          currentPeriodEnd: organizations.currentPeriodEnd,
          compUntil: organizations.compUntil,
          orgKind: organizations.kind,
          apiRead: conferences.apiRead,
          identityLogin: conferences.identityLogin,
          d1Write: conferences.d1Write,
          d1Override: conferences.d1Override,
        })
        .from(domains)
        .innerJoin(organizations, eq(organizations.id, domains.orgId))
        .innerJoin(conferences, eq(conferences.id, domains.conferenceId))
        .where(eq(domains.hostname, hostname))
      if (!row) return null
      if (
        !trusted &&
        (row.verification !== 'verified' ||
          row.orgStatus !== 'active' ||
          row.lifecycle === 'draft')
      ) {
        return null
      }
      // #2150: the operator lane may name another edition of the host's org.
      // The org is part of the query, so another org's id resolves nothing.
      if (conferenceId) {
        const conf = await db.query.conferences.findFirst({
          where: and(
            eq(conferences.id, conferenceId),
            eq(conferences.orgId, row.orgId),
          ),
        })
        if (!conf) return null
        Object.assign(row, {
          conferenceId: conf.id,
          lifecycle: conf.lifecycle,
          apiRead: conf.apiRead,
          identityLogin: conf.identityLogin,
          d1Write: conf.d1Write,
          d1Override: conf.d1Override,
        })
      }
      const {
        apiRead,
        identityLogin,
        d1Write,
        d1Override,
        plan,
        planSource,
        subscriptionStatus,
        currentPeriodEnd,
        compUntil,
        orgKind,
        ...rest
      } = row
      return {
        ...rest,
        flags: { apiRead, identityLogin, d1Write, d1Override },
        // The gateway mints it into the envelope (#2129).
        plan: effectivePlan({
          plan,
          planSource,
          subscriptionStatus,
          currentPeriodEnd,
          compUntil,
          kind: orgKind,
        }),
        orgKind,
      }
    },

    /** The org holding a hostname, whatever its verification or lifecycle. */
    async hostOrg(input: string) {
      const hostname = normalizeHost(input)
      if (!hostname) return null
      const [row] = await db
        .select({ orgId: domains.orgId })
        .from(domains)
        .where(eq(domains.hostname, hostname))
      return row?.orgId ?? null
    },

    async conference(id: string, trusted: boolean) {
      const conf = await conference(id)
      if (!conf || trusted) return conf ?? null
      if (conf.lifecycle === 'draft') return null
      const org = await organization(conf.orgId)
      return org?.status === 'active' ? conf : null
    },

    /**
     * Registers a tenant the site already created in Sanity (#1924), under
     * the Sanity `_id`s. Every check runs before any D1 write; the hostname
     * primary key is the final guard. Same key and same arguments returns
     * the first Organization (a no-op); same key with other arguments is
     * refused. identity's ensure runs on every call, so a retry heals a
     * failed ensure.
     */
    async provision(input: ProvisionInput) {
      const { orgId, orgSlug, conferenceId } = input
      if (!input.idempotencyKey.trim()) {
        throw fail('BAD_USER_INPUT', 'idempotencyKey is required')
      }
      if (!SLUG.test(orgSlug)) {
        throw fail('BAD_USER_INPUT', 'slugs are lowercase a-z, 0-9 and -')
      }
      if (RESERVED_SLUGS.has(orgSlug)) {
        throw fail(
          'BAD_USER_INPUT',
          `"${orgSlug}" is reserved for a platform host`,
        )
      }
      // The site's id rule (provision.ts orgIdForSlug). Legacy orgs such as
      // `organization-cloud-native-days` fail this by design: they enter
      // the directory through scripts/backfill.ts only.
      if (orgId !== `organization.${orgSlug}`) {
        throw fail('BAD_USER_INPUT', 'orgId must be "organization.<orgSlug>"')
      }
      if (
        !SANITY_ID.test(conferenceId) ||
        conferenceId.startsWith('drafts.') ||
        conferenceId.startsWith('versions.')
      ) {
        throw fail(
          'BAD_USER_INPUT',
          'conferenceId is not a published Sanity id',
        )
      }

      // sha256(key), not the raw key. The site hashes with AUTH_SECRET;
      // tenant-directory has none, and the two hashes are never compared.
      const keyHash = await sha256(input.idempotencyKey)
      const earlier = () =>
        db.query.provisioningRequests.findFirst({
          where: eq(provisioningRequests.idempotencyKey, keyHash),
        })
      // The key's own arguments: its org, and its conference since 0006
      // (#1957; null on older rows, which keep the org-only check).
      const replay = async (
        orgOfKey: string,
        conferenceOfKey: string | null,
      ) => {
        const [org, conf] = await Promise.all([
          organization(orgOfKey),
          conference(conferenceId),
        ])
        if (
          (conferenceOfKey !== null && conferenceOfKey !== conferenceId) ||
          !org ||
          org.id !== orgId ||
          org.slug !== orgSlug ||
          conf?.orgId !== orgId
        ) {
          throw fail(
            'CONFLICT',
            'idempotencyKey was used with different arguments',
          )
        }
        await env.IDENTITY.ensure(org.id, org.slug, org.name ?? undefined)
        // Every call, replays too: a retry heals a missing subgraph row.
        await env.EDITIONS.createEdition(
          orgId,
          conferenceId,
          input.edition?.title ?? conf.name,
          input.edition?.startDate ?? null,
          input.edition?.endDate ?? null,
        )
        return org
      }
      const done = await earlier()
      if (done) return replay(done.orgId, done.conferenceId)

      const { org, conf } = await sanityTenant(env, { orgId, conferenceId })
      if (!org || org.slug !== orgSlug) {
        throw fail(
          'BAD_USER_INPUT',
          'no published Sanity organization with that id and slug',
        )
      }
      if (!conf || conf.orgRef !== orgId) {
        throw fail(
          'BAD_USER_INPUT',
          'no published Sanity conference with that id in this organization',
        )
      }
      if (!conf.startDate) {
        throw fail('BAD_USER_INPUT', 'the conference has no start date yet')
      }
      const sanityHosts = new Set(
        (conf.domains ?? []).map((d) => normalizeHost(d)),
      )
      // The edition year comes from the host the site minted, never from
      // startDate: the site does not re-derive hosts either.
      const dated = new RegExp(
        `^${orgSlug}-(\\d{4})\\.${PLATFORM_DOMAIN.replace('.', '\\.')}$`,
      )
      const editions = [...sanityHosts].flatMap(
        (h) => dated.exec(h ?? '')?.[1] ?? [],
      )
      if (editions.length !== 1) {
        throw fail(
          'BAD_USER_INPUT',
          `conference.domains needs exactly one ${orgSlug}-<year>.${PLATFORM_DOMAIN} host`,
        )
      }
      const year = editions[0]
      const hosts = [
        [editionHost(orgSlug, year), 'platform-edition'],
        [aliasHost(orgSlug), 'platform-alias'],
      ] as const
      for (const [h] of hosts) {
        if (!sanityHosts.has(h)) {
          throw fail('BAD_USER_INPUT', `${h} is not in conference.domains`)
        }
      }

      try {
        // One D1 batch: all rows land, or none do.
        await db.batch([
          db.insert(organizations).values({
            id: orgId,
            slug: orgSlug,
            name: org.name ?? orgSlug,
            status: 'active',
            plan: 'free',
            createdAt: new Date().toISOString(),
          }),
          db.insert(conferences).values({
            id: conferenceId,
            orgId,
            slug: year,
            name: conf.title ?? year,
            lifecycle: 'draft',
          }),
          ...hosts.map(([hostname, kind]) =>
            db.insert(domains).values({
              hostname,
              kind,
              orgId,
              conferenceId,
              ...PLATFORM_HOST,
            }),
          ),
          db.insert(provisioningRequests).values({
            idempotencyKey: keyHash,
            orgId,
            conferenceId,
            createdBy: input.createdBy ?? null,
          }),
        ])
      } catch (error) {
        // A concurrent request with the same key won the race.
        const raced = await earlier()
        if (raced) return replay(raced.orgId, raced.conferenceId)
        console.error(error)
        throw fail(
          'CONFLICT',
          'organization, conference or platform host is taken',
        )
      }
      return replay(orgId, conferenceId)
    },

    /**
     * kontroll#79: creates the tenant end to end. The site writes the Sanity
     * organization and conference (it owns that write and its idempotency
     * receipt), then provision() registers them in D1 and runs identity's
     * ensure. Both steps are idempotent on the same key, so a retry after a
     * failure between them completes without duplicates.
     */
    async createOrganization(
      input: CreateOrganizationInput,
      idempotencyKey: string,
      createdBy: string,
    ) {
      validateCreate(input, idempotencyKey)
      const site = siteUrl()
      const done = await db.query.provisioningRequests.findFirst({
        where: eq(
          provisioningRequests.idempotencyKey,
          await sha256(idempotencyKey),
        ),
      })
      if (!done) {
        // D1 holds claims Sanity does not (custom domains): refuse those
        // before the site writes anything.
        const [slugRow, domainRow] = await Promise.all([
          db.query.organizations.findFirst({
            where: eq(organizations.slug, input.slug),
          }),
          input.domain
            ? db.query.domains.findFirst({
                where: eq(domains.hostname, input.domain),
              })
            : undefined,
        ])
        if (slugRow) throw refuse('SLUG_TAKEN', 'that slug is taken', 'slug')
        if (domainRow)
          throw refuse('DOMAIN_TAKEN', 'that domain is claimed', 'domain')
      }
      const out = await callSite(
        site,
        '/api/provisioning/service/organizations',
        { idempotencyKey, input },
        createdBy,
      )
      if (!out.organizationId || !out.conferenceId) {
        throw fail('INTERNAL_SERVER_ERROR', 'site provisioning failed')
      }
      await api.provision({
        idempotencyKey,
        orgId: out.organizationId,
        orgSlug: input.slug,
        conferenceId: out.conferenceId,
        createdBy,
        edition: {
          title: input.conferenceTitle,
          startDate: input.startDate,
          endDate: input.endDate,
        },
      })
      return {
        organizationId: out.organizationId,
        conferenceId: out.conferenceId,
      }
    },

    /**
     * kontroll#85: a new edition of an existing org. The caller is already
     * authorised for `orgId` (src/subgraph.ts). Checks the input and
     * `copyFrom` against D1 before the site writes anything; the site writes
     * the Sanity conference (cloning `copyFrom`, or the org's latest edition
     * with nothing but its identity) under its own input-hashed receipt, then
     * the D1 row lands as a draft with this key's receipt.
     */
    async provisionConference(
      orgId: string,
      input: ProvisionConferenceInput,
      idempotencyKey: string,
      createdBy: string,
    ) {
      if (!input.title.trim() || input.title.length > 200)
        throw invalid('title', 'title is required')
      validateEdition(input, idempotencyKey)
      if (input.copyFrom != null && !SANITY_ID.test(input.copyFrom))
        throw invalid('copyFrom', 'copyFrom is not a conference id')
      const site = siteUrl()
      // Its own keyspace: a createOrganization key never replays here.
      const keyHash = await sha256(`conference|${idempotencyKey}`)
      const receipt = () =>
        db.query.provisioningRequests.findFirst({
          where: eq(provisioningRequests.idempotencyKey, keyHash),
        })
      const [org, source, done] = await Promise.all([
        organization(orgId),
        input.copyFrom ? conference(input.copyFrom) : undefined,
        receipt(),
      ])
      if (!org) throw invalid('orgId', 'no such organization')
      if (input.copyFrom && source?.orgId !== orgId) {
        // Refused either way; Sanity only tells the org's own edition that D1
        // does not know (#2119) apart. A missing and a foreign edition get the
        // same answer: no existence oracle.
        const { id } = await sanityQuery<{ id: string | null }>(
          env,
          `{"id": *[_type == "conference" && _id == $copyFrom && organization._ref == $orgId && !(_id in path("drafts.**"))][0]._id}`,
          { copyFrom: input.copyFrom, orgId },
        )
        throw id
          ? refuse(
              'COPY_FROM_NOT_REGISTERED',
              'copyFrom is an edition of this organization that is not registered in the API yet; ask the platform operator to register it',
              'copyFrom',
            )
          : refuse(
              'COPY_FROM_NOT_IN_ORG',
              'copyFrom is not an edition of this organization',
              'copyFrom',
            )
      }
      if (done && done.orgId !== orgId)
        throw refuse(
          'IDEMPOTENCY_KEY_REUSED',
          'idempotencyKey was used with different arguments',
          'idempotencyKey',
        )
      if (!done && input.domain) {
        const taken = await db.query.domains.findFirst({
          where: eq(domains.hostname, input.domain),
        })
        if (taken)
          throw refuse('DOMAIN_TAKEN', 'that domain is claimed', 'domain')
      }
      const year = input.startDate.slice(0, 4)
      const host = editionHost(org.slug, year)
      if (!done) {
        // The D1 rows below could never land, so refuse before the site
        // writes an edition that would be left in Sanity alone.
        const [sameYear, hostRow] = await Promise.all([
          db.query.conferences.findFirst({
            where: and(
              eq(conferences.orgId, orgId),
              eq(conferences.slug, year),
            ),
          }),
          db.query.domains.findFirst({ where: eq(domains.hostname, host) }),
        ])
        // Not when a twin with this key landed them since the first read.
        if ((sameYear || hostRow) && !(await receipt()))
          throw refuse(
            'DOMAIN_TAKEN',
            `this organization already has a ${year} edition, or ${host} is claimed`,
            'startDate',
          )
      }
      const out = await callSite(
        site,
        '/api/provisioning/service/conferences',
        { idempotencyKey, orgId, host, input },
        createdBy,
      )
      const conferenceId = out.conferenceId
      if (typeof conferenceId !== 'string' || !SANITY_ID.test(conferenceId))
        throw fail('INTERNAL_SERVER_ERROR', 'site provisioning failed')
      // After the D1 receipt, and on every replay: a retry with the same
      // key heals an edition whose subgraph row is missing.
      const subgraphRow = () =>
        env.EDITIONS.createEdition(
          orgId,
          conferenceId,
          input.title,
          input.startDate,
          input.endDate,
        )
      if (done) {
        if (done.conferenceId !== conferenceId)
          throw fail('INTERNAL_SERVER_ERROR', 'receipt mismatch')
        await subgraphRow()
        return { conferenceId }
      }
      // Rollout flags: on only where every other edition of the org has it
      // on, so a new edition never runs a path its siblings do not; the
      // column defaults (off) for an org with no editions in D1.
      const siblings = await db.query.conferences.findMany({
        where: eq(conferences.orgId, orgId),
      })
      const flags = Object.fromEntries(
        (['apiRead', 'identityLogin', 'd1Write', 'd1Override'] as const).map(
          (f) => [f, siblings.length > 0 && siblings.every((c) => c[f])],
        ),
      )
      const minted = (out.domains ?? []).some(
        (d: unknown) => typeof d === 'string' && normalizeHost(d) === host,
      )
      try {
        await db.batch([
          db.insert(conferences).values({
            id: conferenceId,
            orgId,
            slug: year,
            name: input.title,
            lifecycle: 'draft',
            ...flags,
          }),
          ...(minted
            ? [
                db.insert(domains).values({
                  hostname: host,
                  kind: 'platform-edition' as const,
                  orgId,
                  conferenceId,
                  ...PLATFORM_HOST,
                }),
              ]
            : []),
          db.insert(provisioningRequests).values({
            idempotencyKey: keyHash,
            orgId,
            conferenceId,
            createdBy,
          }),
        ])
      } catch (error) {
        // A concurrent request with the same key won the race.
        if ((await receipt())?.conferenceId === conferenceId) {
          await subgraphRow()
          return { conferenceId }
        }
        console.error(error)
        throw fail('CONFLICT', 'conference or platform host is taken')
      }
      await subgraphRow()
      return { conferenceId }
    },

    /**
     * Points the Organization's latest-edition alias at this Conference. D1
     * only, for operator repair: the site keeps its own copy in Sanity, so
     * the normal move is `setLifecycle` going live.
     */
    async repointAlias(conferenceId: string) {
      const conf = await conference(conferenceId)
      if (!conf) throw fail('NOT_FOUND', 'conference not found')
      // A draft's hosts answer nobody, so the public address would go dark.
      if (conf.lifecycle === 'draft')
        throw refuse(
          'EDITION_IS_DRAFT',
          'this edition is a draft; take it live to give it the short address',
        )
      const alias = and(
        eq(domains.orgId, conf.orgId),
        eq(domains.kind, 'platform-alias'),
      )
      const held = await db.query.domains.findFirst({ where: alias })
      if (!held) return conf
      const [moved] = await db
        .update(domains)
        // Also stamps aliases written before #2207 phase 3.
        .set({ conferenceId, ...PLATFORM_HOST })
        .where(
          and(
            alias,
            // Another operator or a go-live may have moved it since the read.
            inArray(domains.conferenceId, [held.conferenceId, conferenceId]),
            exists(
              db
                .select({ id: conferences.id })
                .from(conferences)
                .where(
                  and(
                    eq(conferences.id, conferenceId),
                    ne(conferences.lifecycle, 'draft'),
                  ),
                ),
            ),
          ),
        )
        .returning()
      if (!moved)
        throw refuse(
          'EDITION_CHANGED',
          'the edition or the short address changed meanwhile, so the address was not moved; check which edition has it, then try again',
        )
      return conf
    },

    /** Claims the hostname, then asks Cloudflare for a custom hostname. */
    async addCustomDomain(conferenceId: string, input: string) {
      const hostname = customHostname(input)
      const conf = await conference(conferenceId)
      if (!conf) throw fail('NOT_FOUND', 'conference not found')
      // The primary key is the routing claim: first writer wins.
      const [claimed] = await db
        .insert(domains)
        .values({
          hostname,
          kind: 'custom',
          orgId: conf.orgId,
          conferenceId,
          verification: 'pending',
        })
        .onConflictDoNothing()
        .returning()
      if (!claimed) throw fail('CONFLICT', 'hostname is already claimed')
      let cfId: string | undefined
      try {
        const created = await hostnames.create(hostname)
        cfId = created.id
        const [row] = await db
          .update(domains)
          .set({
            cfCustomHostnameId: created.id,
            verification: created.verification,
            checkedAt: Date.now(),
          })
          .where(eq(domains.hostname, hostname))
          .returning()
        return row
      } catch (error) {
        // Undo both sides so the hostname can be retried.
        if (cfId) {
          try {
            await hostnames.delete(cfId)
          } catch (cleanup) {
            // Orphaned on Cloudflare; the claim is still released below.
            console.error(cleanup)
          }
        }
        await db.delete(domains).where(eq(domains.hostname, hostname))
        throw error
      }
    },

    /**
     * #2207: the DNS records that route a custom host to the site. A CNAME
     * for a subdomain; A records for an apex (a CNAME cannot sit there).
     * Empty for platform hosts, and when the target var is unset.
     */
    routingRecords(hostname: string, kind: string) {
      if (kind !== 'custom') return []
      if (getDomain(hostname) !== hostname) {
        const target = env.DOMAIN_CNAME_TARGET?.trim()
        return target ? [{ type: 'CNAME', name: hostname, value: target }] : []
      }
      return (env.DOMAIN_APEX_A ?? '')
        .split(',')
        .map((v) => v.trim())
        .filter(Boolean)
        .map((value) => ({ type: 'A', name: hostname, value }))
    },

    /**
     * #2207: `orgId`'s hostnames of one of its conferences; null when the
     * org has no such conference, so a foreign id reads as a missing one.
     */
    async conferenceDomains(orgId: string, conferenceId: string) {
      if (!(await api.conferenceOf(orgId, conferenceId))) return null
      return db.query.domains.findMany({
        where: and(
          eq(domains.orgId, orgId),
          eq(domains.conferenceId, conferenceId),
        ),
        orderBy: domains.hostname,
      })
    },

    /**
     * #2207: a pending DNS-TXT claim with a fresh token. Writes only D1 and
     * never `verification = 'verified'`, so routing does not change.
     */
    async claimDomain(orgId: string, conferenceId: string, input: string) {
      const hostname = customHostname(input)
      if (!(await api.conferenceOf(orgId, conferenceId)))
        throw fail('NOT_FOUND', 'conference not found')
      // Until phase 6 Sanity is the routing truth: a host it already knows
      // (a verification record, or another conference's domains[]) is taken.
      // groq-global: hostnames are one global namespace.
      // Sanity entries are compared lower-cased, with or without a trailing
      // dot, and a `*.parent` wildcard there covers this one-label host.
      const parent = hostname.slice(hostname.indexOf('.') + 1)
      const names = [hostname, `*.${parent}`].flatMap((h) => [h, `${h}.`])
      const { n } = await sanityQuery<{ n: number }>(
        env,
        `{"n": count(*[(_type == "domainVerification" && lower(hostname) in $names) || (_type == "conference" && count(domains[lower(@) in $names]) > 0 && !(_id in [$conf, "drafts." + $conf]))])}`,
        { names, conf: conferenceId },
      )
      if (n > 0) throw fail('CONFLICT', 'hostname is already claimed')
      const now = Date.now()
      const fresh = {
        orgId,
        conferenceId,
        verification: 'pending' as const,
        method: 'dns-txt' as const,
        status: 'pending' as const,
        token: generateVerificationToken(),
        claimedAt: now,
      }
      // First writer wins; a pending claim never verified, never sent to
      // Cloudflare and older than CLAIM_EXPIRY_MS is taken over atomically.
      const [claimed] = await db
        .insert(domains)
        .values({ hostname, kind: 'custom', ...fresh })
        .onConflictDoUpdate({
          target: domains.hostname,
          set: { ...fresh, lastError: null, lastRecheckAt: null },
          setWhere: and(
            eq(domains.kind, 'custom'),
            eq(domains.verification, 'pending'),
            or(isNull(domains.status), eq(domains.status, 'pending')),
            isNull(domains.verifiedAt),
            isNull(domains.cfCustomHostnameId),
            lt(domains.claimedAt, now - CLAIM_EXPIRY_MS),
          ),
        })
        .returning()
      if (!claimed) throw fail('CONFLICT', 'hostname is already claimed')
      return claimed
    },

    /**
     * #2207: at most one recheck per hostname per RECHECK_LIMIT_MS, taken
     * atomically in SQL, then the DNS TXT check (DoH) and its write-back.
     */
    async recheckDomain(orgId: string, input: string, now = Date.now()) {
      const hostname = normalizeHost(input) ?? ''
      const mine = and(eq(domains.hostname, hostname), eq(domains.orgId, orgId))
      const [row] = await db
        .update(domains)
        .set({ lastRecheckAt: now })
        .where(
          and(
            mine,
            or(
              isNull(domains.lastRecheckAt),
              lt(domains.lastRecheckAt, now - RECHECK_LIMIT_MS),
            ),
          ),
        )
        .returning()
      if (row) return verifyClaim(row, now)
      if (await db.query.domains.findFirst({ where: mine }))
        throw fail('RATE_LIMITED', 'checked less than a minute ago')
      throw fail('NOT_FOUND', 'no such hostname')
    },

    /** #2207: removes one of `orgId`'s custom hostnames; platform hosts stay. */
    async removeDomain(orgId: string, input: string) {
      const hostname = normalizeHost(input) ?? ''
      const row = await db.query.domains.findFirst({
        where: and(eq(domains.hostname, hostname), eq(domains.orgId, orgId)),
      })
      if (!row) throw fail('NOT_FOUND', 'no such hostname')
      if (row.kind !== 'custom')
        throw fail('FORBIDDEN', 'a platform hostname cannot be removed')
      // Until the reader cutover (#2207 phase 6) a verified row may be live.
      if (row.status === 'verified' || row.verification === 'verified')
        throw fail(
          'FORBIDDEN',
          'a verified hostname cannot be removed here until the routing cutover',
        )
      // Conditional on what was read: a takeover or a verification landing
      // in between leaves the row alone (NOT_FOUND, like any foreign host).
      const [gone] = await db
        .delete(domains)
        .where(
          and(
            eq(domains.hostname, hostname),
            eq(domains.orgId, orgId),
            row.token === null
              ? isNull(domains.token)
              : eq(domains.token, row.token),
            sql`${domains.verification} != 'verified'`,
            or(isNull(domains.status), sql`${domains.status} != 'verified'`),
          ),
        )
        .returning()
      if (!gone) throw fail('NOT_FOUND', 'no such hostname')
      if (gone.cfCustomHostnameId)
        await hostnames.delete(gone.cfCustomHostnameId)
      return gone
    },

    /**
     * #2207 phase 6: verification rows across EVERY org, for the site's
     * readers (routing, the redirect allowlist, the sign-in destination).
     * Filters are ANDed; at least one is required. Rows without verification
     * state (status null) are never returned. Callers have passed
     * `can(p, 'domain.read_all')`.
     */
    async domainRecords(filter: {
      hostname?: string | null
      conferenceId?: string | null
      status?: 'pending' | 'verified' | 'failing' | 'revoked' | null
    }) {
      const where = [
        isNotNull(domains.status),
        filter.hostname != null &&
          eq(domains.hostname, normalizeHost(filter.hostname) ?? ''),
        filter.conferenceId != null &&
          eq(domains.conferenceId, filter.conferenceId),
        filter.status != null && eq(domains.status, filter.status),
      ].filter((c) => c !== false)
      if (where.length === 1)
        throw fail('BAD_USER_INPUT', 'name a hostname, conference or status')
      return db.query.domains.findMany({
        where: and(...where),
        orderBy: domains.hostname,
      })
    },

    /**
     * #2207 phase 5: copies one Sanity `domainVerification` record onto D1,
     * with the import's column rules (scripts/import-domain-verification.ts):
     * a row claimed in D1, or held by another conference, is left alone; the
     * legacy `verification` column (routing until phase 6) is never raised;
     * a platform host D1 has not minted is skipped. False when nothing was
     * written. Callers have passed `can(p, 'domain.mirror')`.
     */
    async mirrorDomain(orgId: string, input: DomainMirrorInput) {
      const ms = (v: string | null | undefined) => {
        if (v == null) return null
        const n = Date.parse(v)
        if (!Number.isFinite(n)) throw fail('BAD_USER_INPUT', 'bad timestamp')
        return n
      }
      if (
        !['dns-txt', 'grandfathered', 'platform-owned'].includes(input.method)
      )
        throw fail('BAD_USER_INPUT', 'unknown method')
      const platform = input.method === 'platform-owned'
      const hostname = platform
        ? (normalizeHost(input.hostname) ?? '')
        : customHostname(input.hostname)
      if (!hostname) throw fail('BAD_USER_INPUT', 'not a hostname')
      if (!(await api.conferenceOf(orgId, input.conferenceId)))
        throw fail('NOT_FOUND', 'conference not found')
      const state = {
        method: platform ? ('platform' as const) : ('dns-txt' as const),
        token: input.token || null,
        status: input.status,
        verifiedAt: ms(input.verifiedAt),
        lastSuccessAt: ms(input.lastSuccessAt),
        firstFailureAt: ms(input.firstFailureAt),
        graceUntil: ms(input.graceUntil),
        consecutiveFailures: input.consecutiveFailures,
        consecutiveSoftFailures: input.consecutiveSoftFailures,
        lastError: input.lastError ?? null,
      }
      const same = and(
        eq(domains.orgId, orgId),
        eq(domains.conferenceId, input.conferenceId),
        isNull(domains.claimedAt),
      )
      if (platform) {
        const rows = await db
          .update(domains)
          .set(state)
          .where(
            and(
              eq(domains.hostname, hostname),
              same,
              sql`${domains.kind} != 'custom'`,
            ),
          )
          .returning({ hostname: domains.hostname })
        return rows.length > 0
      }
      const rows = await db
        .insert(domains)
        .values({
          hostname,
          orgId,
          conferenceId: input.conferenceId,
          kind: 'custom',
          verification: 'pending',
          ...state,
        })
        .onConflictDoUpdate({
          target: domains.hostname,
          set: state,
          setWhere: and(same, eq(domains.kind, 'custom')),
        })
        .returning({ hostname: domains.hostname })
      return rows.length > 0
    },

    /** Deletes the Cloudflare custom hostname, then the routing claim. */
    async removeCustomDomain(input: string) {
      const hostname = normalizeHost(input) ?? ''
      const row = await db.query.domains.findFirst({
        where: and(eq(domains.hostname, hostname), eq(domains.kind, 'custom')),
      })
      if (!row) throw fail('NOT_FOUND', 'no custom hostname')
      if (row.cfCustomHostnameId) await hostnames.delete(row.cfCustomHostnameId)
      await db.delete(domains).where(eq(domains.hostname, hostname))
      return row
    },

    /** Mirrors Cloudflare's current status onto the domain row. */
    async refreshCustomDomain(input: string) {
      const hostname = normalizeHost(input) ?? ''
      const row = await db.query.domains.findFirst({
        where: eq(domains.hostname, hostname),
      })
      if (!row?.cfCustomHostnameId)
        throw fail('NOT_FOUND', 'no custom hostname')
      const [updated] = await db
        .update(domains)
        .set({
          verification: await hostnames.get(row.cfCustomHostnameId),
          checkedAt: Date.now(),
        })
        .where(eq(domains.hostname, hostname))
        .returning()
      return updated
    },

    /**
     * Custom domains due a status check: every pending one, and verified
     * ones not checked in the last hour (a moved or deleted hostname must
     * stop resolving).
     */
    async customDomainsToCheck(now = Date.now()) {
      const rows = await db
        .select({ hostname: domains.hostname })
        .from(domains)
        .where(
          and(
            eq(domains.kind, 'custom'),
            isNotNull(domains.cfCustomHostnameId),
            or(
              eq(domains.verification, 'pending'),
              and(
                eq(domains.verification, 'verified'),
                or(
                  isNull(domains.checkedAt),
                  lt(domains.checkedAt, now - RECHECK_VERIFIED_MS),
                ),
              ),
            ),
          ),
        )
      return rows.map((r) => r.hostname)
    },
  }
  return api
}

export type InviteStatus = 'new' | 'invited' | 'declined' | 'spam'

async function hmac(secret: string, msg: string) {
  const enc = new TextEncoder()
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(msg))
  return btoa(String.fromCharCode(...new Uint8Array(sig)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
}

function timingSafeEqual(a: string, b: string) {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

/** Cron Trigger: mirror Cloudflare status onto custom domains due a check. */
export async function scheduled(
  data: ReturnType<typeof createData>,
  scheduledTime: number,
) {
  for (const hostname of await data.customDomainsToCheck()) {
    // One failing hostname must not stop the rest; the next run retries it.
    await data.refreshCustomDomain(hostname).catch(console.error)
  }
  // Identity's membership sync rides this cron (the account allows 5 crons).
  // Gate on the scheduled minute, not the clock: a late or retried run keeps
  // its scheduledTime, so it neither skips nor repeats an hour. The sync is
  // insert-only, so a rare double run is harmless anyway.
  if (new Date(scheduledTime).getUTCMinutes() !== 0) return
  // Invite request retention (#2161) rides the 03:00 UTC run, once a day.
  if (new Date(scheduledTime).getUTCHours() === 3)
    await data.purgeInviteRequests(new Date(scheduledTime)).catch((e) =>
      console.error(
        JSON.stringify({
          event: 'invite_requests.purge_failed',
          error: e instanceof Error ? e.name : 'unknown',
        }),
      ),
    )
  try {
    await data.syncMembers()
  } catch (e) {
    console.error(
      JSON.stringify({
        event: 'identity.membership.sync_failed',
        reason: 'rpc',
        // Name only: an RPC error message is not ours to vet for emails.
        error: e instanceof Error ? e.name : 'unknown',
      }),
    )
  }
}
