# @runkonf/api

The `api.konf.app` GraphQL gateway (epic #1772): Hive Gateway on a Cloudflare
Worker, serving `/graphql` from a supergraph composed at build time. Subgraphs
are reached over service bindings, never HTTP.

- `src/index.ts`: Worker entry
- `src/gateway.ts`: per request, drops any client envelope, resolves the tenant
  from `Origin` (tenant-directory, anonymous rules), verifies the bearer
  identity JWT against identity's JWKS, looks up `orgRole` live (identity
  `Membership`), and mints one 60-second envelope for the subgraphs. Masked
  errors, no HTTP batching, depth and alias limits at validation, and a cost
  limit on each subgraph request.
  Rate limit (`API_LIMITER`, 300 requests a minute) per caller: `user:<sub>`
  from the verified JWT, else `anon:<orgId>:<ip>`. The anonymous signed site
  lane is keyed `site:<verified host>` on its own `API_SITE_LIMITER` (3000 a
  minute, #2250): it is server traffic shared by every Vercel instance, so 10x
  the per-caller limit; an unverified assertion falls back to `anon`. All are
  checked before identity and
  `Membership` work, after a coarse `ip:<ip>` pre-check (`API_IP_LIMITER`,
  1200 a minute) before the tenant lookup. 429 `RATE_LIMITED` when spent.
- `src/response-cache.ts` (#1789): anonymous response cache, off until the var
  `API_CACHE_TTL_SECONDS` is set. Off in every environment for now: site
  writes go straight to Sanity and never purge it (#2192). Turning it on needs
  a site purge path first (#2212). Only the site's signed server lane without a
  session reads through it, after every guard above: the gateway calls the
  `CachedRead` entrypoint (`src/index.ts`) over `ctx.exports`, and Workers
  Caching (`exports.CachedRead.cache` in wrangler) stores clean `200`s. The
  tenant and its flags travel as `ctx.props`, so entries are per tenant;
  responses with `errors` are never stored; a mutation purges the tenant's
  `org:<id>` / `conf:<id>` tags. Responses carry `x-konf-cache: hit|miss`.
- `src/client-ip.ts`: the client IP, from the site's HMAC-signed
  `x-konf-client-ip` header (`CLIENT_IP_SECRET`) or `CF-Connecting-IP`
- `src/supergraph.ts`: composes the public contract of the subgraph schemas
  (no `@tag(internal)`, no unreachable types); `pnpm compose` writes
  `supergraph.graphql` (not committed; `dev` and `build` run it)

- `public-schema.graphql`: the schema clients see (public contract plus the
  gateway's own `health`, `rolloutFlags`, `memberAuthority` and
  `identityRoleSource`), checked in so schema changes show in PR diffs.
  `pnpm run schema:update` (repo root) rewrites it and the site's types; CI
  (`pnpm run schema:check`) fails when either is stale. It still includes
  `@tag(operator)` fields, which only a platform operator may call.

## Typed queries

The site types its gateway queries with [gql.tada](https://gql-tada.0no.co):
`src/lib/konf-api/graphql-env.d.ts` is generated from `public-schema.graphql`
(`pnpm run codegen`), and `ResultOf<typeof graphql(QUERY)>` gives a query's
`data` type. Query strings must be literals (`as const`) for this to work.

kontroll (`RunKonf/kontroll`) does not build against this repo. It consumes the
snapshot from `main` and generates its own types:

```sh
curl -fsSL https://raw.githubusercontent.com/CloudNativeBergen/website/main/api/public-schema.graphql -o schema.graphql
```

Point gql.tada (`schema` in its tsconfig plugin entry) or graphql-codegen
(`schema: schema.graphql`) at that file and commit both, so a gateway change
shows up as a diff there too. Fetching a pinned commit SHA instead of `main`
makes the update deliberate.

Domain code comes from the website's `src/lib` through the `@/*` path alias
(`tsconfig.json`). Never copy it here.

## Commands

```sh
mise run dev:api                      # gateway + every subgraph, seeded local D1 (see docs/PLATFORM.md)
mise run dev:token                    # local dev identity JWT for the operator lane
mise run dev:api:reset                # wipe local D1 state
pnpm --filter @runkonf/api dev        # this Worker alone, wrangler dev, local
pnpm --filter @runkonf/api test       # vitest (also part of root `pnpm test`)
pnpm --filter @runkonf/api typecheck  # also part of root `pnpm typecheck`
pnpm --filter @runkonf/api compose    # write supergraph.graphql
pnpm --filter @runkonf/api build      # compose, then wrangler deploy --dry-run to dist/
```

Run `pnpm compose` first, then deploy with `npx wrangler deploy --env preview` or `--env production` from
`api/`.

### Rolling back

The gateway asks the subgraphs for fields, and tenant-directory calls
konf-conference. Roll back the caller first:

1. The gateway (`konf-api`).
2. `konf-tenant-directory`.
3. `konf-conference`.

The gateway reads `lifecycle` when it looks up a tenant (#2308). A
tenant-directory from before that field fails every lookup, so never roll it
back while the newer gateway runs.

The gateway's operator lane also passes `includeDraft` (#2325). A
tenant-directory from before that argument fails every lookup on that lane;
the site and browser lanes do not send it and keep working. When you deploy, do
it in the opposite order: tenant-directory first, then the gateway.

## Environments

| Env          | Worker             | Host                           |
| ------------ | ------------------ | ------------------------------ |
| `preview`    | `konf-api-preview` | `*.workers.dev`                |
| `production` | `konf-api`         | `api.konf.app` (custom domain) |

## Secrets

The full inventory (every secret, who holds it, fnox key, rotation) is in [docs/SECRETS.md](../docs/SECRETS.md).

| Secret                 | Envs                | What                                                            |
| ---------------------- | ------------------- | --------------------------------------------------------------- |
| `ENVELOPE_PRIVATE_KEY` | preview, production | PKCS8 PEM (EdDSA) that signs envelopes                          |
| `SITE_PUBLIC_KEYS`     | preview, production | JSON `{ "<kid>": "<SPKI PEM>" }` of the site's server-lane keys |
| `CLIENT_IP_SECRET`     | preview, production | HMAC secret shared with the site for `x-konf-client-ip`         |

The site (Vercel, preview and production) holds the other halves:
`KONF_SITE_SIGNING_KEY`, a private Ed25519 JWK with a `kid`, and the same
`CLIENT_IP_SECRET`. With them the site's server lane sends `x-konf-service`, a
60-second EdDSA JWT `{ iss: "konf-site", aud: "konf-gateway", host, iat, exp,
jti }`, and the signed visitor IP. The gateway resolves the tenant from the
asserted host instead of `Origin` only when the assertion verifies against a
key in `SITE_PUBLIC_KEYS`; a missing, forged, stale or replayed (same `jti`,
per isolate) one is ignored. The assertion grants no role.
Every identity JWT, in both lanes, must carry an `origin` claim (the handoff
origin, #1803) whose host equals the resolved host (asserted host, else
`Origin`); a missing or different claim gets 401.
Unset secrets leave the old behaviour: anonymous, tenant from `Origin`.

Operator lane (kontroll, #1892 phase 4): set the var `OPERATOR_ORIGIN` (e.g.
`https://my.konf.app`): exact origins, comma-separated, in the same format as
identity's `OPERATOR_ORIGINS`. Keep the two lists equal (#1948). A request whose
`Origin` exactly equals an entry, with no site assertion, is an operator
request. It must carry an identity JWT whose `origin` claim is the same origin
(identity hands that token only to platform operators and organization members,
#1956); otherwise 401. The tenant header is resolved only after that JWT
verifies (#1954). Membership is re-read on every request.

- Platform operator, no `x-konf-operator-tenant`: a `PlatformContext`, which no
  Scoped repository accepts.
- Platform operator, `x-konf-operator-tenant: <tenant host>`: an ordinary
  tenant envelope for that tenant with the operator's own `orgRole` there
  (often null) and scope `platform:operator`. That scope may write conference
  settings without a role (each write logs `operator.write`, #1921), but not a
  draft edition's: those get scope `conference:draft` too and are refused with
  `EDITION_IS_DRAFT` (#2308); the workshop reminder's lock is refused there
  too (#2325). Other
  writes still need owner/admin. An unknown host gets 400.
- Member, naming a tenant host of an org they belong to: an ordinary tenant
  envelope with their own `orgRole` and no scope. A draft edition's host works
  here too, with scope `conference:draft` and nothing else (#2325). An org they
  do not belong to, draft or not, and an unknown host all get the same 403
  before any subgraph read.
- Member, no header (user lane): a `UserContext` (`typ: 'user'`) carrying their
  `userId` and no org, which reads `myOrganizations`. Plain members can manage
  their own push subscriptions on the user lane.

`organizations(first, after)` (#1973) lists every org, ordered by slug, with
`createdAt` (null for orgs provisioned before it existed). Only a
`PlatformContext` gets it; everyone else, operators with a tenant selected
included, gets FORBIDDEN before any D1 read. At most 100 per page: pass the
last slug as `after` for the next.

`conferences(first, after, lifecycle, flag)` (#1985) lists every org's
conferences, ordered by id, under the same rule: a `PlatformContext` only,
FORBIDDEN before any D1 read for everyone else. tenant-directory serves the
row (`id`, `lifecycleStatus`, `organization`, `flags`); `edition { title
startDate endDate primaryHost }` comes from the conference subgraph, whose
`ConferenceEdition` entity resolves any org's edition for a `PlatformContext`
only (`unscopedForPlatformOps`, logged as `operator.read`). `primaryHost` comes from
tenant-directory (see below). `lifecycle` and `flag` (that flag on) are enums. At most 100
per page: pass the last id as `after` for the next.

`ConferenceEdition.primaryHost` (#1977) is the edition's canonical host,
served by tenant-directory from its `domains` table: a verified `custom`
domain first, else the verified `platform-edition` host (`<org>-<year>`), else
null. Pending and failed rows, the moving `<org>` alias and another org's rows
never count; ties break by hostname. Visibility is `lifecycleStatus`'s. One D1
read per request covers every edition (batched by org).

`rolloutFlags` returns the selected tenant's flags to an operator or member who
got its envelope, else null. Unset turns the lane off.

`memberAuthority` (#2101) tells the site's signed server lane who owns the roles
of the asserted host's org, also for hosts `tenantByHost` hides; null for every
other caller, see docs/AUTHORIZATION.md §5.1.

`identityRoleSource(orgId)` (#2101) tells anyone whether identity owns that
org's roles, and nothing else. It is for development and preview sites, whose
hosts the directory does not hold; the production site uses `memberAuthority`.
`false` is the only "not switched": null (unknown org, or a gateway other than
production) and any error mean unknown. It is read from identity's D1 on every
call and never cached.

To rotate, add the new kid to `SITE_PUBLIC_KEYS`, switch
`KONF_SITE_SIGNING_KEY`, then drop the old kid. A key pair:

```sh
node -e 'const {generateKeyPairSync:g}=require("crypto");const k=g("ed25519");console.log(JSON.stringify({...k.privateKey.export({format:"jwk"}),kid:"site-1"}));console.log(k.publicKey.export({type:"spki",format:"pem"}))'
```

Subgraphs get the matching public key as `GATEWAY_PUBLIC_KEY`. The var
`IDENTITY_ISSUER` (in `wrangler.jsonc`, per env) is the identity JWT `iss`.
Identity signs with the same value, from its own `IDENTITY_ISSUER`; keep the
two equal per environment.
Secrets are never committed. Set
them per environment with `npx wrangler secret put <NAME> --env <env>`, and
never reuse a production value in `preview`. List each new secret here, with
the environments that need it, in the PR that adds it.

## Token endpoint (contract, #2115)

Not implemented yet. API clients exchange their credentials for a short-lived
access token (OAuth 2.1 client credentials). The principal model, scopes and
plan gating are in `docs/API_CLIENTS.md`.

Request, form-encoded, client authentication by HTTP Basic (`client_id:client_secret`)
or in the body:

```http
POST /oauth/token
Content-Type: application/x-www-form-urlencoded
Authorization: Basic base64(<client_id>:<konf_cs_...>)

grant_type=client_credentials&scope=conference:read%20program:read
```

`scope` is optional and may only narrow the client's granted scopes; omitted, the
token carries all of them. The org comes from the client record, never from the
request.

Success, `200`:

```json
{
  "access_token": "konf_at_<id>_<secret>",
  "token_type": "Bearer",
  "expires_in": 900,
  "scope": "conference:read program:read"
}
```

The token lives 15 minutes, carries the client's `token_version`, and is sent as
`Authorization: Bearer <token>` to `/graphql`. Revoking the client bumps
`token_version`, so outstanding tokens fail on the next request. There is no
refresh token.

Errors (RFC 6749 §5.2, `Cache-Control: no-store` on every response):

| Status | `error`                  | When                                                  |
| ------ | ------------------------ | ----------------------------------------------------- |
| 400    | `invalid_request`        | missing or repeated parameter, wrong content type     |
| 400    | `unsupported_grant_type` | anything but `client_credentials`                     |
| 400    | `invalid_scope`          | a scope the client was not granted, or unknown        |
| 401    | `invalid_client`         | unknown, revoked or wrong secret (one answer for all) |
| 429    | `rate_limited`           | per-client or per-org limit; `Retry-After` set        |
