// The api.konf.app gateway (epic #1772): Hive Gateway over a build-time
// supergraph, subgraphs reached over service bindings. Per request it drops any
// client envelope, resolves the tenant from Origin, verifies the identity JWT,
// looks up orgRole live, and mints the one envelope the subgraphs trust.
import { GATEWAY_TYPEDEFS } from './gateway-typedefs'
import {
  createGatewayRuntime,
  type GatewayPlugin,
  useCustomFetch as subgraphFetch,
} from '@graphql-hive/gateway-runtime'
import httpTransport from '@graphql-mesh/transport-http'
import { maxAliasesPlugin } from '@escape.tech/graphql-armor-max-aliases'
import { maxDepthPlugin } from '@escape.tech/graphql-armor-max-depth'
import { createRemoteJWKSet, customFetch, jwtVerify } from 'jose'
import {
  createSigner,
  CALLER_IP_HEADER,
  DRAFT_SCOPE,
  ENVELOPE_HEADER,
  isPlan,
  toOrgKind,
  type Envelope,
  type TenantEnvelope,
} from '@runkonf/tenancy'
import { getOperationAST, GraphQLError, parse, visit } from 'graphql'
import { clientIp } from './client-ip'
import { SITE_ASSERTION_HEADER, verifySiteAssertion } from './site-identity'
import {
  cacheableRead,
  cacheTtl,
  isMutation,
  loopback,
  readableBody,
  storable,
  tagsFor,
  toClient,
  type CacheProps,
} from './response-cache'

export interface Env {
  /** Anonymous response cache TTL in seconds (#1789); unset or 0 is off. */
  API_CACHE_TTL_SECONDS?: string
  /** wrangler secret put ENVELOPE_PRIVATE_KEY (PKCS8 PEM, EdDSA, per env) */
  ENVELOPE_PRIVATE_KEY: string
  /** identity's Better Auth base URL, the JWT `iss` (wrangler var, per env) */
  IDENTITY_ISSUER: string
  /** @override label -> orgIds that get the native subgraph (wrangler var, per env) */
  /** konf-tenant-directory: tenant lookup and its subgraph */
  DIRECTORY: Fetcher
  /** konf-content: Sanity-backed editorial data (#1835) */
  CONTENT: Fetcher
  /** konf-program: talks, schedule, public speakers (Sanity-backed, #1772) */
  PROGRAM: Fetcher
  /** konf-sponsors: public sponsors and tiers (Sanity-backed, #1772) */
  SPONSORS: Fetcher
  /** konf-cfp: public CFP options and confirmed talks (Sanity-backed, #2077) */
  CFP: Fetcher
  /** konf-ticketing: ticket sales in D1 (#2148) */
  TICKETING: Fetcher
  /** konf-conference: its subgraph */
  CONFERENCE: Fetcher
  /** konf-identity default entrypoint: only /api/auth/* (JWKS) answers */
  IDENTITY: Fetcher
  /** konf-identity `Graph` entrypoint: its subgraph (membership, #1923) */
  IDENTITY_GRAPH: Fetcher
  /** Per-request limit (Workers Rate Limiting), keyed per caller (#1790) */
  API_LIMITER: RateLimit
  /** Mutations only, MUTATION_LIMIT_PER_MINUTE per caller, on top of API_LIMITER (#1888) */
  API_MUTATION_LIMITER: RateLimit
  /** Coarse per-IP limit, checked before the tenant lookup */
  API_IP_LIMITER: RateLimit
  /** Anonymous signed site lane only, keyed `site:<verified host>` (#2250) */
  API_SITE_LIMITER: RateLimit
  /** wrangler secret put CLIENT_IP_SECRET: shared with the site to sign the client IP */
  CLIENT_IP_SECRET?: string
  /** wrangler secret put SITE_PUBLIC_KEYS: JSON `{ kid: SPKI PEM }` of the site's server-lane keys */
  SITE_PUBLIC_KEYS?: string
  /**
   * The operator lane's one origin, e.g. `https://my.konf.app` (wrangler var,
   * per env). Unset turns the lane off.
   */
  OPERATOR_ORIGIN?: string
  /** konf-identity `Membership` entrypoint (RPC) */
  MEMBERSHIP: {
    principal(
      userId: string,
      orgId: string,
    ): Promise<{ orgRole: string | null; platformOperator: boolean } | null>
    isIdentitySource(orgId: string): Promise<boolean>
    identityRoleSource(orgId: string): Promise<boolean | null>
  }
}

/** Supergraph subgraph name (URL host) -> service binding. */
export const BINDINGS = {
  'tenant-directory': 'DIRECTORY',
  content: 'CONTENT',
  program: 'PROGRAM',
  sponsors: 'SPONSORS',
  cfp: 'CFP',
  conference: 'CONFERENCE',
  ticketing: 'TICKETING',
  identity: 'IDENTITY_GRAPH',
} as const

const JWT_AUDIENCE = 'konf-gateway'
const JWT_MAX_SECONDS = 300
const ENVELOPE_TTL_SECONDS = 60

const TENANT_QUERY =
  'query($host: String!, $conferenceId: ID) { tenantByHost(host: $host, conferenceId: $conferenceId) { orgId conferenceId flags { apiRead identityLogin d1Write d1Override } plan orgKind lifecycle } }'

/**
 * The operator lane's own lookup (#2325): it also finds a draft's host. Kept
 * apart from TENANT_QUERY, so a tenant-directory without `includeDraft`
 * fails this lane only, and no other lane ever resolves a draft.
 */
const OPERATOR_TENANT_QUERY =
  'query($host: String!, $conferenceId: ID) { tenantByHost(host: $host, conferenceId: $conferenceId, includeDraft: true) { orgId conferenceId flags { apiRead identityLogin d1Write d1Override } plan orgKind lifecycle } }'

/** Operator lane: the host of the tenant the operator acts for. */
export const OPERATOR_TENANT_HEADER = 'x-konf-operator-tenant'

/**
 * Operator lane, platform operators only (#2150): another Conference of the
 * named tenant's org, by id, for an edition with no verified host.
 */
export const OPERATOR_CONFERENCE_HEADER = 'x-konf-operator-conference'

/** Scope on a tenant envelope minted in the operator lane. */
export const OPERATOR_SCOPE = 'platform:operator'

/**
 * Scope on a tenant envelope minted for a verified site assertion: the
 * request came from the site's server, whose routers enforce rules the
 * subgraphs then trust (the ticketing binding, #745). Never from a header.
 */
export const SITE_SCOPE = 'site:server'

/** CORS for the operator lane; the default for everyone else. */
export function operatorCors(request: Request, env: Env) {
  const origin = request.headers.get('origin')
  if (isOperatorOrigin(env, origin))
    return {
      origin: [origin],
      credentials: true,
      methods: ['GET', 'POST'],
      allowedHeaders: [
        'authorization',
        'content-type',
        OPERATOR_TENANT_HEADER,
        OPERATOR_CONFERENCE_HEADER,
      ],
    }
  const asked = request.headers.get('access-control-request-headers') ?? ''
  if (
    asked
      .toLowerCase()
      .split(/\s*,\s*/)
      .some(
        (h) => h === OPERATOR_TENANT_HEADER || h === OPERATOR_CONFERENCE_HEADER,
      )
  )
    return false as const
  return {}
}

/**
 * Exact, case-sensitive match against OPERATOR_ORIGIN, a comma-separated list
 * in the same format as identity's OPERATOR_ORIGINS (#1948). Browsers send a
 * serialized Origin, so a non-canonical spelling is never an operator origin.
 */
function isOperatorOrigin(env: Env, origin: string | null): origin is string {
  return (
    !!origin &&
    (env.OPERATOR_ORIGIN ?? '').split(',').some((o) => o.trim() === origin)
  )
}

/** Identity JWT claim: the origin the session was handed off to (#1803). */
export const SESSION_ORIGIN_CLAIM = 'origin'

/** The normalised host of an origin URL, or null. */
function hostOf(origin: unknown): string | null {
  try {
    return typeof origin === 'string' ? new URL(origin).host || null : null
  } catch {
    return null
  }
}

/** Per-conference rollout flags from tenant-directory D1 (#1925). */
export type RolloutFlags = {
  apiRead: boolean
  identityLogin: boolean
  d1Write: boolean
  d1Override: boolean
}
type Tenant = {
  orgId: string
  conferenceId: string | null
  flags?: RolloutFlags | null
  /** The org's effective plan (#2129); verifyEnvelope caps it. */
  plan?: string | null
  /** `customer` or `demo` (#2150); verifyEnvelope caps it. */
  orgKind?: string | null
  lifecycle?: string | null
}

/**
 * Subgraph codes a public caller may see, with the message that replaces the
 * subgraph's. Only BAD_USER_INPUT keeps detail (see `inputDetail`). NOT_FOUND
 * is safe because every subgraph refuses FORBIDDEN before it looks a row up,
 * and looks it up within the envelope's own org: an id the caller names
 * (setConferenceLifecycle, claimDomain) answers the same for another org's
 * row as for no row.
 */
const SAFE_CODES: ReadonlyMap<string, string | null> = new Map([
  // A fixed message per code: the code is public already, so this leaks
  // nothing, and a refusal no longer reads like an outage.
  ['UNAUTHENTICATED', 'Not signed in.'],
  ['FORBIDDEN', 'Not allowed.'],
  ['BAD_USER_INPUT', null],
  ['NOT_FOUND', 'Not found.'],
  // A schema-first contract whose resolver is not built yet (#2115).
  ['NOT_IMPLEMENTED', 'Not implemented yet.'],
  // A subgraph's own attempt limit (signUpOrganization, #2163).
  ['RATE_LIMITED', 'Too many requests.'],
])

/** Stable BAD_USER_INPUT reasons a client may branch on (kontroll#81). */
export const INPUT_REASONS: ReadonlySet<string> = new Set([
  'SLUG_TAKEN',
  'DOMAIN_TAKEN',
  'IDEMPOTENCY_KEY_REUSED',
  'INVALID_INPUT',
  'COPY_FROM_NOT_IN_ORG',
  'COPY_FROM_NOT_REGISTERED',
  'PLATFORM_HOST_UNAVAILABLE',
  // API credentials (#2115, docs/API_CLIENTS.md).
  'PLAN_REQUIRED',
  'SCOPE_NOT_ALLOWED',
  'LIMIT_REACHED',
  // Edition lifecycle (#2308, docs/EDITION_LIFECYCLE.md).
  'LAST_ADDRESS',
  'HOLDS_SHORT_ADDRESS',
  'ONLY_LIVE_EDITION',
  'D1_WRITE_ON',
  'API_READ_WITHOUT_D1_WRITE',
  'EDITION_CHANGED',
  'EDITION_IS_DRAFT',
  'EDITION_NOT_PUBLISHED',
  'EDITION_NOT_REGISTERED',
  'GO_LIVE_INCOMPLETE',
  'DRAFT_INCOMPLETE',
  // Organizer role switch (#2309, docs/AUTHORIZATION.md 5.1).
  'UNKNOWN_ORGANIZATION',
  'TOO_MANY_ACCEPTED',
  'NO_RECENT_MEMBER_SYNC',
  'MEMBER_SYNC_FAILED',
  'ORGANIZATION_NOT_SYNCED',
  'MEMBER_SYNC_UNREADABLE',
  'MEMBER_SYNC_CHANGED',
  'MEMBER_DRIFT',
  'MISSING_ORGANIZERS_UNKNOWN',
  'MISSING_ORGANIZERS_NOT_ACCEPTED',
  'NO_MEMBERS',
  // A speaker's own drafts (#2302).
  'CFP_CLOSED',
  'LATE_LINK_INVALID',
  'FORMATS_NOT_ANNOUNCED',
  'PROPOSAL_CHANGED',
])

/** Plans a PLAN_REQUIRED refusal may name in `requiredPlan`. */
const PLANS: ReadonlySet<string> = new Set(['basic', 'pro'])

export const MAX_INPUT_MESSAGE = 300
const MAX_FIELD = 100
// A field is a schema name or input path, nothing else.
const FIELD_NAME = /^[A-Za-z_][\w.[\]]*$/

/**
 * A subgraph's validation message and field, capped. Nothing else of the
 * error (other extensions, originalError, cause, stack) is read.
 */
function inputDetail(gql: GraphQLError) {
  const field = gql.extensions?.field
  const reason = gql.extensions?.reason
  const plan = gql.extensions?.requiredPlan
  return {
    requiredPlan:
      reason === 'PLAN_REQUIRED' && typeof plan === 'string' && PLANS.has(plan)
        ? plan
        : undefined,
    reason:
      typeof reason === 'string' && INPUT_REASONS.has(reason)
        ? reason
        : undefined,
    message: gql.message.slice(0, MAX_INPUT_MESSAGE),
    field:
      typeof field === 'string' &&
      field.length <= MAX_FIELD &&
      FIELD_NAME.test(field)
        ? field
        : undefined,
  }
}

/**
 * Hive forwards subgraph errors as GraphQLErrors, which `maskedErrors: true`
 * lets through verbatim (message, serviceName, any extension). Those and any
 * non-GraphQL error become a generic message plus a safe code; the gateway's
 * own GraphQLErrors (validation, depth, aliases) pass unchanged.
 */
// By name, not instanceof: graphql loads as more than one module copy here.
const isGraphQLError = (e: unknown): e is GraphQLError =>
  e instanceof Error && e.name === 'GraphQLError'

// Like yoga's isOriginalGraphQLError: every link of the originalError chain is a GraphQLError.
const isOriginal = (e: unknown): boolean =>
  isGraphQLError(e) && (e.originalError == null || isOriginal(e.originalError))

/** One JSON line per event; the Grafana alerts match `event` (#1895). */
function logEvent(event: string, fields: Record<string, unknown>) {
  console.error(JSON.stringify({ event, ...fields }))
}

const MAX_LOGGED_CHARS = 64
const capped = (v: unknown) =>
  typeof v === 'string' && v ? v.slice(0, MAX_LOGGED_CHARS) : undefined

// Yoga logs the original whenever this returns a new error.
export function maskError(error: unknown, message: string): Error {
  const gql = isGraphQLError(error) ? error : null
  const fromSubgraph = gql?.extensions?.serviceName !== undefined
  if (gql && !fromSubgraph && isOriginal(gql)) return gql
  const code = gql?.extensions?.code
  const safe = typeof code === 'string' && SAFE_CODES.has(code)
  // Masked errors still answer 200, so a 5xx alert alone misses them.
  if (!safe)
    logEvent('gateway.error.masked', {
      subgraph: capped(gql?.extensions?.serviceName),
      path: capped(gql?.path?.join('.')),
      code: capped(code),
    })
  const detail = gql && code === 'BAD_USER_INPUT' ? inputDetail(gql) : null
  return new GraphQLError(
    detail?.message ?? (safe ? SAFE_CODES.get(code) : null) ?? message,
    {
      path: gql?.path,
      extensions: {
        code: safe ? code : 'INTERNAL_SERVER_ERROR',
        ...(detail?.reason ? { reason: detail.reason } : {}),
        ...(detail?.field ? { field: detail.field } : {}),
        ...(detail?.requiredPlan ? { requiredPlan: detail.requiredPlan } : {}),
        // As yoga's default: unexpected answers 500, an http status is kept.
        ...(safe ? {} : { unexpected: true }),
        // Not a subgraph's: yoga would apply its status and headers (#1877).
        ...(gql?.extensions?.http && !fromSubgraph
          ? { http: gql.extensions.http }
          : {}),
      },
    },
  )
}

/** Must equal API_MUTATION_LIMITER's limit in wrangler.jsonc (a test checks). */
export const MUTATION_LIMIT_PER_MINUTE = 60

function reject(
  status: 400 | 401 | 403 | 429 | 503,
  code: string,
  message: string,
) {
  // A 5xx is logged once, by the fetch wrapper.
  if (status < 500) logEvent('gateway.rejected', { status, code })
  return Response.json(
    { errors: [{ message, extensions: { code } }] },
    { status },
  )
}

/**
 * Asks tenant-directory without an envelope, so it answers as for an
 * anonymous caller: only a verified domain of an active org resolves, and a
 * draft's only with OPERATOR_TENANT_QUERY.
 */
// TODO: cache lookups (KV or per-isolate memory).
async function resolveTenant(
  host: string | null,
  env: Env,
  conferenceId: string | null = null,
  query = TENANT_QUERY,
): Promise<Tenant | null> {
  if (!host) return null
  const res = await env.DIRECTORY.fetch(
    'https://tenant-directory.internal/graphql',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        query,
        variables: { host, conferenceId },
      }),
    },
  )
  if (!res.ok) throw new Error(`tenant lookup failed: ${res.status}`)
  const { data, errors } = (await res.json()) as {
    data?: { tenantByHost: Tenant | null }
    errors?: unknown[]
  }
  if (errors?.length || !data) throw new Error('tenant lookup failed')
  return data.tenantByHost
}

/**
 * `memberAuthority` (#2101). The org comes from `hostOrg`, which also answers
 * for hosts tenantByHost hides, so no envelope is minted from it and only a
 * verified site assertion reaches it. Any failure throws: unknown is never
 * "not switched".
 */
async function memberAuthority({ env, site }: GatewayContext) {
  if (!site) return null
  const res = await env.DIRECTORY.fetch(
    'https://tenant-directory.internal/graphql',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        query: 'query($host: String!) { hostOrg(host: $host) }',
        variables: { host: site.host },
      }),
    },
  )
  if (!res.ok) throw new Error(`host lookup failed: ${res.status}`)
  const { data, errors } = (await res.json()) as {
    data?: { hostOrg?: string | null }
    errors?: unknown[]
  }
  if (errors?.length || data?.hostOrg === undefined)
    throw new Error('host lookup failed')
  const orgId = data.hostOrg
  if (!orgId) return null
  const [identitySource, principal] = await Promise.all([
    env.MEMBERSHIP.isIdentitySource(orgId),
    site.userId ? env.MEMBERSHIP.principal(site.userId, orgId) : null,
  ])
  return { orgId, identitySource, role: principal?.orgRole ?? null }
}

const PRODUCTION_ISSUER = 'https://id.konf.app'

/**
 * `identityRoleSource` (#2101): public, by org id, a yes or no and nothing
 * else. Only production answers: another environment has its own
 * member_source table, whose "no" says nothing about an org switched in
 * production. A failure throws: unknown is never "not switched". The caller is
 * anyone, so an id too long to exist never reaches identity.
 */
async function identityRoleSource(env: Env, orgId: string) {
  if (env.IDENTITY_ISSUER !== PRODUCTION_ISSUER || orgId.length > 200)
    return null
  return env.MEMBERSHIP.identityRoleSource(orgId)
}

/** @override labels that d1_override switches to the native subgraph. */
export const D1_OVERRIDE_LABELS = new Set(['conference', 'conference-settings'])

/**
 * Progressive override per tenant: `conference` and `conference-settings`
 * are on when the resolved conference has d1_override, the only switch since
 * OVERRIDE_TENANTS was removed. The flags come from the host the envelope is
 * minted for, never from the caller. No flags (lookup failed) means off.
 */
export function progressiveOverride(label: string, context: unknown) {
  const { orgId, flags } = context as {
    orgId: string | null
    flags?: RolloutFlags | null
  }
  if (!orgId) return false
  return D1_OVERRIDE_LABELS.has(label) && flags?.d1Override === true
}

type GatewayContext = {
  env: Env
  orgId: string | null
  limitKey: string
  flags: RolloutFlags | null
  /** Set only for a verified site assertion: what `rolloutFlags` answers. */
  siteFlags: RolloutFlags | null
  /** Set only for a verified site assertion: what `memberAuthority` reads. */
  site?: { host: string; userId: string | null } | null
  /** A PlatformContext was minted: an operator with no tenant (#1961). */
  platform: boolean
  /** The caller's IP (clientIp), forwarded as CALLER_IP_HEADER (#2161). */
  ip?: string
}

/**
 * Introspection (`__schema`, `__type`) only for an operator holding a
 * PlatformContext (#1961): the schema keeps @tag(operator) fields, so
 * everyone else would see them. `__typename` stays allowed. Execution is
 * unchanged; requirePlatform remains the runtime guard.
 */
const operatorIntrospection: GatewayPlugin<GatewayContext> = {
  // Not a validation rule: Yoga caches validation by document and rule names,
  // so a rule added per context lets one lane's cached pass serve another.
  onExecute({ args, setResultAndStopExecution }) {
    if ((args.contextValue as unknown as GatewayContext).platform) return
    let found = false
    visit(args.document, {
      Field(node) {
        if (node.name.value === '__schema' || node.name.value === '__type')
          found = true
      },
    })
    if (found)
      setResultAndStopExecution({
        errors: [
          new GraphQLError('GraphQL introspection is not allowed', {
            extensions: { code: 'FORBIDDEN', http: { status: 403 } },
          }),
        ],
      })
  },
}

/**
 * graphql-js validation appends `Did you mean "x"?` to unknown field and
 * argument errors, which would name @tag(operator) fields to anyone (#1961).
 * Stripped for every caller; validation results are cached per document.
 * Every error is rebuilt, not just ones with a suggestion, so status and
 * extensions cannot tell a near-miss name from nonsense.
 */
const blockFieldSuggestions: GatewayPlugin<GatewayContext> = {
  onValidate() {
    return ({ result, setResult }) => {
      if (!result.length) return
      setResult(
        result.map(
          (e) =>
            new GraphQLError(e.message.replace(/ Did you mean .*$/s, ''), {
              nodes: e.nodes,
            }),
        ),
      )
    }
  },
}

/**
 * Mutations spend their own budget (#1888). Classified from the params Yoga
 * parsed, whatever the content type, and the operation it will execute.
 * Unparseable or ambiguous documents are left to Yoga, which refuses them.
 */
const mutationBudget: GatewayPlugin<GatewayContext> = {
  async onParams({ params, context }) {
    let op
    try {
      op = getOperationAST(parse(params.query ?? ''), params.operationName)
    } catch {
      return
    }
    if (op?.operation !== 'mutation') return
    const { env, limitKey } = context as unknown as GatewayContext
    if (
      !(await env.API_MUTATION_LIMITER.limit({ key: `${limitKey}:mutation` }))
        .success
    ) {
      logEvent('gateway.rejected', {
        status: 429,
        code: 'RATE_LIMITED',
        limit: 'mutation',
      })
      throw new GraphQLError('too many requests', {
        extensions: { code: 'RATE_LIMITED', http: { status: 429 } },
      })
    }
  },
}

/** The CachedRead loopback (index.ts), if this runtime provides ctx.exports. */
type CachedReadStub = (opts: { props: CacheProps }) => {
  fetch(request: Request, init: { cf: { cacheKey: string } }): Promise<Response>
  purge(tags: string[]): Promise<unknown>
}
function cachedReadStub(ctx: ExecutionContext | undefined) {
  const exports = (
    ctx as { exports?: { CachedRead?: CachedReadStub } } | undefined
  )?.exports
  return exports?.CachedRead ?? null
}

export function createGateway(supergraph: string) {
  let signer: Awaited<ReturnType<typeof createSigner>> | undefined
  let jwks: ReturnType<typeof createRemoteJWKSet> | undefined

  async function verifyIdentity(token: string, env: Env) {
    // jose caches the key set and refetches on an unknown kid (rotation).
    jwks ??= createRemoteJWKSet(
      new URL('https://identity.internal/api/auth/jwks'),
      { [customFetch]: (url, init) => env.IDENTITY.fetch(url, init) },
    )
    const { payload } = await jwtVerify(token, jwks, {
      issuer: env.IDENTITY_ISSUER,
      audience: JWT_AUDIENCE,
      algorithms: ['EdDSA'],
      requiredClaims: ['sub', 'exp', 'iat'],
      maxTokenAge: JWT_MAX_SECONDS,
      clockTolerance: 5,
    })
    // maxTokenAge bounds age, not lifetime: refuse a token minted to outlive it.
    if (payload.exp! - payload.iat! > JWT_MAX_SECONDS) {
      throw new Error('identity token lifetime exceeds the maximum')
    }
    return payload
  }

  const runtime = createGatewayRuntime<GatewayContext>({
    supergraph,
    graphqlEndpoint: '/graphql',
    landingPage: false,
    graphiql: false,
    // Only an OPERATOR_ORIGIN entry may send the operator header, with credentials.
    // Every other origin keeps Yoga's default (reflect origin and headers).
    cors: (request, ctx) => operatorCors(request, (ctx as { env: Env }).env),
    // Unexpected and subgraph errors reach the client as "Unexpected error.".
    maskedErrors: { maskError },
    // One operation per request, so per-operation limits hold.
    batching: false,
    // Cost ceiling, checked per subgraph request (Hive demand control).
    // Depth and alias limits below run at validation. ponytail: flat defaults, tune
    // with @cost/@listSize in the subgraphs once real queries exist.
    demandControl: { maxCost: 1000, listSize: 20 },
    transports: { http: httpTransport },
    // One subgraph request per caller. The transport's own key for reusing a
    // request in flight does not include the envelope, which subgraphFetch adds.
    transportEntries: {
      '*.http': { options: { deduplicateInflightRequests: false } },
    },
    progressiveOverride: (label, context) =>
      progressiveOverride(label, context),
    // Kept from the skeleton: `{ health }` answers without any subgraph.
    // `rolloutFlags` (#1925): the resolved tenant's own flags, for the site's
    // signed server lane and for the tenant an authorized operator-lane caller
    // selected (#1956). Null for any other caller; it takes no argument.
    additionalTypeDefs: GATEWAY_TYPEDEFS,
    additionalResolvers: {
      Query: {
        health: () => 'ok',
        rolloutFlags: (_: unknown, __: unknown, ctx: GatewayContext) =>
          ctx.siteFlags,
        memberAuthority: (_: unknown, __: unknown, ctx: GatewayContext) =>
          memberAuthority(ctx),
        identityRoleSource: (
          _: unknown,
          { orgId }: { orgId: string },
          { env }: GatewayContext,
        ) => identityRoleSource(env, orgId),
      },
    },
    plugins: () => [
      maxDepthPlugin({ n: 10, ignoreIntrospection: false }),
      maxAliasesPlugin({ n: 15 }),
      blockFieldSuggestions,
      mutationBudget,
      operatorIntrospection,
      // TODO(#1772 req. 5): persisted queries from a build-time manifest.
      subgraphFetch((url, options, context) => {
        const name = new URL(url).host.replace(/\.internal$/, '')
        const binding = BINDINGS[name as keyof typeof BINDINGS]
        if (!binding) throw new Error(`no service binding for ${name}`)
        const env = (context as { env: Env }).env
        const headers = new Headers(options?.headers as HeadersInit)
        // The incoming request already had its client envelope replaced.
        const envelope = (context as { request: Request }).request.headers.get(
          ENVELOPE_HEADER,
        )
        if (envelope) headers.set(ENVELOPE_HEADER, envelope)
        // Always set from the gateway's own context (#2161), so the subgraph
        // never sees a client-chosen value.
        headers.set(CALLER_IP_HEADER, (context as GatewayContext).ip ?? '')
        return env[binding].fetch(url, {
          method: options?.method ?? 'POST',
          headers,
          body: options?.body as BodyInit,
        }) as never
      }),
    ],
  })

  const handler = {
    async fetch(request: Request, env: Env, ctx?: ExecutionContext) {
      // 1. A client never supplies the envelope.
      const forwarded = new Request(request)
      forwarded.headers.delete(ENVELOPE_HEADER)

      // Subgraphs trust the envelope, never the caller's token.
      forwarded.headers.delete('authorization')

      // Coarse per-IP pre-check, so a flood never reaches tenant-directory.
      const ip = await clientIp(request, env.CLIENT_IP_SECRET)
      if (!(await env.API_IP_LIMITER.limit({ key: `ip:${ip}` })).success)
        return reject(429, 'RATE_LIMITED', 'too many requests')

      // 2. Tenant from Origin, never from an argument. The site's server lane
      // asserts its host instead; that wins only when the assertion verifies.
      const siteHost = await verifySiteAssertion(
        request.headers.get(SITE_ASSERTION_HEADER),
        env.SITE_PUBLIC_KEYS,
      )
      forwarded.headers.delete(SITE_ASSERTION_HEADER)
      forwarded.headers.delete(OPERATOR_TENANT_HEADER)
      forwarded.headers.delete(OPERATOR_CONFERENCE_HEADER)
      const host = hostOf(
        siteHost ? `https://${siteHost}` : request.headers.get('origin'),
      )
      // Operator lane (#1892 phase 4): the browser Origin is exactly an
      // OPERATOR_ORIGIN entry and no site assertion is present. Its tenant is
      // only ever the one the operator names, never the Origin's.
      const operatorLane =
        !siteHost && isOperatorOrigin(env, request.headers.get('origin'))
      // A browser preflight carries no credentials: answer it with the CORS
      // policy before any auth, tenant or Membership work.
      if (operatorLane && request.method === 'OPTIONS')
        return runtime(forwarded, {
          env,
          ctx,
          orgId: null,
          limitKey: `ip:${ip}`,
        })
      // Guard before fetch: no anonymous tenant lookup in the operator lane.
      if (operatorLane && !request.headers.has('authorization'))
        return reject(401, 'UNAUTHENTICATED', 'operator lane needs a session')
      // The operator lane resolves its tenant only after the JWT verifies
      // (#1954): a bad token never costs a directory read.
      let tenant = null as Tenant | null
      const lookup = async () => {
        try {
          tenant = await resolveTenant(
            operatorLane ? request.headers.get(OPERATOR_TENANT_HEADER) : host,
            env,
            operatorLane
              ? request.headers.get(OPERATOR_CONFERENCE_HEADER)
              : null,
            operatorLane ? OPERATOR_TENANT_QUERY : TENANT_QUERY,
          )
          return true
        } catch {
          return false
        }
      }
      const unavailable = () =>
        reject(503, 'UNAVAILABLE', 'tenant lookup unavailable')
      if (!operatorLane && !(await lookup())) return unavailable()

      // 3. Rate limit (#1790) before the identity and Membership work for
      // anonymous callers; signed-in callers are keyed on the verified sub.
      // Mutations also spend their own budget, keyed the same (mutationBudget).
      let limitKey: string
      const limited = async (key: string, limiter = env.API_LIMITER) =>
        !(await limiter.limit({ key: (limitKey = key) })).success
      const tooMany = () => reject(429, 'RATE_LIMITED', 'too many requests')

      // 4. Identity: optional, but a header that is present must verify.
      let userId: string | null = null
      // A CLI token (identity cli-token.ts), carried so user-only actions refuse it.
      let cli = false
      const auth = request.headers.get('authorization')
      if (auth === null) {
        // The signed site lane is server traffic from shared egress IPs: it
        // gets its own bucket, keyed only on the VERIFIED host (#2250), so
        // it neither starves nor is starved by that org's anonymous callers.
        if (
          siteHost
            ? await limited(`site:${siteHost}`, env.API_SITE_LIMITER)
            : await limited(`anon:${tenant?.orgId ?? null}:${ip}`)
        )
          return tooMany()
      } else {
        const token = /^Bearer +(\S+)$/i.exec(auth.trim())?.[1]
        try {
          if (!token) throw new Error('malformed authorization header')
          const payload = await verifyIdentity(token, env)
          userId = payload.sub!
          cli = payload.cli === true
          // The session must have been handed off to this caller; a token
          // without the claim is refused. The operator lane compares exactly,
          // as the lane itself was chosen (identity mints that claim from an
          // OPERATOR_ORIGINS entry). Site lanes compare hosts: the server lane
          // asserts a host and has no Origin.
          const claim = payload[SESSION_ORIGIN_CLAIM]
          const claimed = hostOf(claim)
          if (
            operatorLane
              ? claim !== request.headers.get('origin')
              : !claimed || claimed !== host
          )
            throw new Error('host is not the session origin')
        } catch {
          return reject(401, 'UNAUTHENTICATED', 'invalid identity token')
        }
        if (await limited(`user:${userId}`)) return tooMany()
      }

      // 5 + 6. With a tenant: live orgRole, then one short-lived envelope.
      // Without one, subgraphs see an anonymous request with no envelope.
      let platform = false
      if (operatorLane) {
        if (!(await lookup())) return unavailable()
        // userId is set: anonymous callers were refused above. Kontroll admits
        // platform operators and organization members (#1956).
        const principal = await env.MEMBERSHIP.principal(
          userId!,
          tenant?.orgId ?? '',
        )
        const operator = !!principal?.platformOperator
        // A non-operator gets one refusal for an unknown host and for an org
        // they are not a member of, draft or not: no existence oracle, and the envelope that
        // would let a subgraph read the tenant is never minted.
        const notAuthorized = () =>
          reject(403, 'FORBIDDEN', 'not authorized for this tenant')
        // Naming a conference by id is for platform operators only.
        if (request.headers.has(OPERATOR_CONFERENCE_HEADER) && !operator)
          return notAuthorized()
        if (request.headers.has(OPERATOR_TENANT_HEADER) && !tenant)
          return operator
            ? reject(400, 'BAD_USER_INPUT', 'unknown tenant')
            : notAuthorized()
        if (tenant && !operator && !principal?.orgRole) return notAuthorized()
        // Acting for a tenant: an ordinary tenant envelope carrying the
        // caller's own live orgRole there. Only an operator's carries
        // OPERATOR_SCOPE, which lets conference settings be written without a
        // role (audited as operator.write, #1921); a member still needs
        // owner/admin. DRAFT_SCOPE marks a draft for both. Without a tenant: a
        // PlatformContext for an operator, which no Scoped repository accepts;
        // a UserContext (#2036) for anyone else identity knows: their userId
        // and no org, which only myOrganizations reads.
        const envelope: Envelope | null = tenant
          ? {
              typ: 'tenant',
              orgId: tenant.orgId,
              conferenceId: tenant.conferenceId,
              userId,
              orgRole: principal!.orgRole,
              scopes: [
                ...(operator ? [OPERATOR_SCOPE] : []),
                // Anything but a known other lifecycle counts as a draft.
                ...(['live', 'cancelled', 'archived'].includes(
                  tenant.lifecycle ?? '',
                )
                  ? []
                  : [DRAFT_SCOPE]),
              ],
              plan: isPlan(tenant.plan) ? tenant.plan : 'free',
              orgKind: toOrgKind(tenant.orgKind),
            }
          : operator
            ? { typ: 'platform', userId: userId!, platformRole: 'operator' }
            : principal
              ? { typ: 'user', userId: userId!, ...(cli && { cli: true }) }
              : null
        platform = envelope?.typ === 'platform'
        if (envelope) {
          signer ??= await createSigner(env.ENVELOPE_PRIVATE_KEY)
          forwarded.headers.set(
            ENVELOPE_HEADER,
            await signer.sign(envelope, ENVELOPE_TTL_SECONDS),
          )
        }
      } else if (tenant) {
        let orgRole: string | null = null
        if (userId) {
          const principal = await env.MEMBERSHIP.principal(userId, tenant.orgId)
          if (!principal) {
            return reject(401, 'UNAUTHENTICATED', 'unknown user')
          }
          orgRole = principal.orgRole
        }
        signer ??= await createSigner(env.ENVELOPE_PRIVATE_KEY)
        const envelope: TenantEnvelope = {
          typ: 'tenant',
          orgId: tenant.orgId,
          conferenceId: tenant.conferenceId,
          userId,
          orgRole,
          scopes: siteHost ? [SITE_SCOPE] : [],
          plan: isPlan(tenant.plan) ? tenant.plan : 'free',
          orgKind: toOrgKind(tenant.orgKind),
        }
        forwarded.headers.set(
          ENVELOPE_HEADER,
          await signer.sign(envelope, ENVELOPE_TTL_SECONDS),
        )
      }

      const context = {
        env,
        ctx,
        orgId: tenant?.orgId ?? null,
        limitKey: limitKey!,
        flags: tenant?.flags ?? null,
        // The site's own tenant, or the one an authorized Kontroll caller
        // selected (an unauthorized selection was refused above).
        siteFlags: ((siteHost || operatorLane) && tenant?.flags) || null,
        site: siteHost && host ? { host, userId } : null,
        platform,
        ip,
      }

      // Response cache (#1789), after every guard above. Only the site's
      // server lane with no session reads through it: no user data, and no
      // browser CORS headers to replay to another origin.
      const ttl = cacheTtl(env.API_CACHE_TTL_SECONDS)
      const cached = ttl ? cachedReadStub(ctx) : null
      const t = tenant as Tenant | null
      if (!cached || !t) return runtime(forwarded, context)
      const props: CacheProps = {
        orgId: t.orgId,
        conferenceId: t.conferenceId,
        flags: t.flags ?? null,
      }
      // Only a small JSON body with a declared length is read here, so a
      // large or streamed one still meets Yoga's body limit first.
      const body = readableBody(request) ? await forwarded.clone().text() : null
      const path = new URL(request.url).pathname
      if (
        siteHost &&
        auth === null &&
        body !== null &&
        (path === '/graphql' || path === '/graphql/')
      ) {
        const read = cacheableRead(body)
        const loop =
          read &&
          (await loopback(
            read,
            forwarded.headers.get(ENVELOPE_HEADER),
            await composition(),
          ))
        if (loop)
          return toClient(
            await cached({ props }).fetch(loop.request, {
              cf: { cacheKey: loop.cacheKey },
            }),
          )
      }
      const res = await runtime(forwarded, context)
      // A write through the gateway drops the tenant's cached reads. A purge
      // failure never fails the write; entries then expire within the TTL.
      // A POST whose body was not read (another content type, or too large)
      // may be a mutation too, so it purges as well.
      const write =
        request.method === 'POST' && (body === null || isMutation(body))
      if (res.status === 200 && write) {
        const tags = tagsFor(t)
        try {
          if (!tags) throw new Error('untaggable tenant')
          await cached({ props }).purge(tags)
        } catch {
          logEvent('gateway.cache.purge_failed', {})
        }
      }
      return res
    },
  }

  /** sha256 of the supergraph, so a new composition never reads old entries. */
  let compositionHash: Promise<string> | undefined
  const composition = () =>
    (compositionHash ??= crypto.subtle
      .digest('SHA-256', new TextEncoder().encode(supergraph))
      .then((d) =>
        [...new Uint8Array(d)]
          .slice(0, 8)
          .map((b) => b.toString(16).padStart(2, '0'))
          .join(''),
      ))

  return {
    /**
     * CachedRead's execution (index.ts): the request the gateway built after
     * its guards, run for the tenant in `props`. Never reachable from outside.
     */
    async cachedRead(
      request: Request,
      env: Env,
      ctx: ExecutionContext,
      props: CacheProps,
    ) {
      const flags = props.flags as RolloutFlags | null
      const res = await runtime(request, {
        env,
        ctx,
        orgId: props.orgId,
        limitKey: 'cache',
        flags,
        siteFlags: flags,
        platform: false,
      })
      return storable(res, cacheTtl(env.API_CACHE_TTL_SECONDS), tagsFor(props))
    },
    async fetch(request: Request, env: Env, ctx?: ExecutionContext) {
      let res: Response
      try {
        res = await handler.fetch(request, env, ctx)
      } catch (e) {
        // e.g. an unset ENVELOPE_PRIVATE_KEY: the runtime answers 500.
        logEvent('gateway.response.5xx', { status: 500, uncaught: true })
        throw e
      }
      if (res.status >= 500)
        logEvent('gateway.response.5xx', { status: res.status })
      return res
    },
  }
}
