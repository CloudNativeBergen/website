# Machine Provisioning API

`POST /api/provisioning/organizations` creates a tenant — one `organization`, its first `conference`, and the first organizer's membership — for a caller that is **not a signed-in platform operator**. It exists for `RunKonf/kontroll` (the control panel at my.konf.app), which is a separate application with no Konf session.

The same caller also **writes** `organization` documents directly, with its own Sanity token, and must be able to bust this app's caches afterwards. That is `POST /api/provisioning/cache/invalidate` — same bearer secret, documented at the end of this file.

## One transaction, three front doors

There is exactly **one** tenant-creation implementation: `provisionOrganization()` in `src/lib/onboarding/provision.ts`.

| Surface                                        | Caller                                                                                        | Authentication                                                            | Idempotency                                    |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ---------------------------------------------- |
| `onboarding.createOrganization` (tRPC)         | Platform operator, in-app                                                                     | Session + platform-org role                                               | none                                           |
| `POST /api/provisioning/organizations`         | RunKonf/kontroll (machine)                                                                    | Shared bearer secret                                                      | required key                                   |
| `POST /api/provisioning/service/organizations` | tenant-directory, for the gateway's operator-only `createOrganization` mutation (kontroll#79) | tenant-directory assertion over the body (`TENANT_DIRECTORY_PUBLIC_KEYS`) | required key, then the same key on the D1 step |

All land on the same reads, the same validation authority, and the same all-or-nothing Sanity transaction. **Do not add provisioning logic to the route handler.** A second copy would fork the per-field document enumeration in `buildOnboardingDocuments` and start silently dropping new conference fields on whichever path was forgotten (#752).

## Environment

| Variable                 | Required | Purpose                                                                                                                                                                    |
| ------------------------ | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PROVISIONING_API_TOKEN` | yes      | The shared bearer secret. **Minimum 32 characters.** Unset, empty or shorter ⇒ endpoint refuses everybody.                                                                 |
| `AUTH_SECRET`            | yes      | Already required app-wide. Salts the idempotency-receipt id and the rate-limit bucket ids so neither the caller's key nor a client IP is ever written to the content lake. |

Both are read lazily at request time, never at module load.

## Request

```http
POST /api/provisioning/organizations
Authorization: Bearer <PROVISIONING_API_TOKEN>
Idempotency-Key: <opaque, 16-200 printable ASCII characters>
Content-Type: application/json
```

```json
{
  "organization": {
    "name": "Cloud Native Oslo",
    "slug": "cloud-native-oslo",
    "contactEmail": "hello@cno.no",
    "billingEmail": "faktura@cno.no"
  },
  "conference": {
    "title": "Cloud Native Days Oslo 2027",
    "city": "Oslo",
    "country": "Norway",
    "startDate": "2027-06-01",
    "endDate": "2027-06-02"
  },
  "organizer": { "name": "Kari Nordmann", "email": "kari@cno.no" },
  "domains": ["oslo.cloudnativedays.no"]
}
```

The body is validated with `CreateOrganizationSchema` from `src/server/schemas/onboarding.ts` — **the same schema the operator wizard posts through**, not a looser copy. `billingEmail` is optional; `startDate`/`endDate` are optional but travel as a pair; `domains` is normally **omitted** — see below.

## The tenant's addresses

Provisioning **mints the new edition's hostnames** and claims them in the same
transaction. Without them a self-service tenant would exist at no address at
all: tenant resolution is by request `Host` against `conference.domains[]`, so a
conference that claims nothing is served by nothing and its organizer cannot
reach `/admin`.

```
acme.konf.run         the SHORT address of the org's latest live edition
acme-2026.konf.run    this edition's PERMANENT address
```

- **Both are a single label** under `PLATFORM_DOMAIN_SUFFIX`, which is what the
  live wildcard certificate covers — no per-tenant provider work, ever. A nested
  form (`2026.acme.konf.run`) is deliberately not produced; it does not work
  without a per-org wildcard and an aliased deployment.
- **The year is the edition's `startDate`.** With no dates yet the two collapse
  into the single bare host: a year is a factual claim about the event and the
  address is permanent, so an unknown year is never guessed at.
- **Reserved labels are refused** (`www`, `api`, `auth`, `admin`, …), checked on
  the org slug.
- **Renaming the org later does not move them.** The derivation runs once, at
  provisioning; nothing re-derives it at read time.
- The short address later **moves** to newer editions (see
  `docs/DOMAIN_VERIFICATION.md`); the dated one never does, so archive links keep
  resolving.
- Any `domains` the caller _does_ send are claimed **in addition**, after the
  minted hosts, and still have to prove themselves by DNS. The minted hosts route
  immediately, so they are what the organizer signs in on while a custom domain
  is still being verified.

Both minted hosts are allocated to the new conference as
`method: "platform-owned"` — see `docs/DOMAIN_VERIFICATION.md`. They are the
entries in `challenges` with no TXT record to publish.

## Responses

| Status | Body                                                                                              | Meaning                                                                                                                |
| ------ | ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `201`  | `{ organizationId, conferenceId, speakerId, speakerCreated, replayed: false, challenges: [...] }` | Tenant created.                                                                                                        |
| `200`  | same shape, `replayed: true`                                                                      | This key already provisioned; the **original** ids are returned and nothing was written.                               |
| `400`  | `{ error: "invalid_request", code, issues? }`                                                     | `idempotency_key_required`, `invalid_json`, or `schema_validation_failed` (with per-field `issues`).                   |
| `401`  | `{ error: "unauthorized" }`                                                                       | Any authentication failure. Uniform and detail-free.                                                                   |
| `409`  | `{ error: "conflict", code, slug? \| domains? \| host? }`                                         | `slug_taken`, `domain_claimed`, `ambiguous_organizer`, `platform_host_taken`, `reserved_slug`, `idempotency_conflict`. |
| `429`  | `{ error: "rate_limited" }` + `Retry-After`                                                       | Over a cap, or the limiter could not persist a hit.                                                                    |
| `500`  | `{ error: "internal_error", code? }`                                                              | The outcome is unknown: retry with the same key. With `platform_domain_unconfigured`, nothing was written.             |

`platform_host_taken` (with `host` and `slug`) means the slug is free but the address it mints is already claimed — the remedy is a different slug. `reserved_slug` means the slug would mint one of the platform's own hostnames. `platform_domain_unconfigured` is **not the caller's fault and not fixable by it**: no `PLATFORM_DOMAIN_SUFFIX` is set and no `domains` were sent, so the tenant would have no address; provisioning refuses rather than committing an unreachable one. Retrying will not help until the deployment is fixed.

`challenges` is a `DomainVerificationView[]` — one per claimed domain, carrying the TXT record the caller must publish (#683). Domains are **claims, not proofs**: a new conference routes nothing until its records verify.

`speakerCreated: false` means the organizer email matched a pre-existing speaker account, which was patched with the new org membership instead of duplicated. The match follows the sign-in rule: an address the account has proven, or the display email of an account with no proven address. An address held only through a ticket does not match.

`ambiguous_organizer` means the email does not name one account. Either several accounts match, or one account matches on its display email alone and already has a login. Merge the duplicates, or have the person sign in once with that address.

## Security model

**Fail closed on misconfiguration.** An unset, empty, whitespace-only or under-32-character `PROVISIONING_API_TOKEN` refuses every caller. "No secret configured" never collapses into "no authentication required" — that is how endpoints like this ship open on the day someone forgets an env var in a new environment.

**Constant-time comparison.** Both the presented and the configured secret are hashed to a fixed 32-byte digest before `crypto.timingSafeEqual`, so the comparison has no length-dependent branch at all — neither the secret's length nor its bytes leak. (Stricter than the length-equalising `safeEqual` in `src/lib/auth/email-link/token.ts`, which must preserve its callers' raw strings.)

**The token is never echoed** into a response, an error or a log line.

**Opacity is scoped to the unauthenticated.** Every authentication failure produces a byte-identical `401 {"error":"unauthorized"}`, so a prober cannot learn whether the endpoint is configured, whether their token shape was accepted, or whether a slug or domain exists. Once a caller has proven it holds the secret it is trusted platform infrastructure, and conflicts are named — the control panel legitimately has to render "that slug is taken".

**Two rate limits**, both durable (Sanity-backed, revision-conditioned CAS — an in-process counter is not a limit in a serverless deployment):

- `attempt`, bucketed by client IP, charged **before** the token is compared — 10/min, 60/hour, 300/day. This is the bound on brute-forcing the secret. A missing IP charges a shared `unknown` bucket rather than skipping the limit.
- `create`, a **single global** bucket, charged after authentication and after validation — 5/min, 30/hour, 100/day. This is the bound on bulk tenant minting if the secret leaks, and it is deliberately not keyed on anything the caller can rotate.

Both **fail closed** in either direction, unlike the email sign-in limiter (which fails open on a read outage because locking everybody out of sign-in is worse than an absent cap). Here the guarded operation is a rare privileged write, so refusing it during an outage costs a retry and nothing else.

**Edge rate limit (manual step, #776).** The per-IP `attempt` bucket costs one Sanity document per distinct `x-forwarded-for` value, and an unauthenticated caller picks that value. The app does not cap how many such documents a flood can create; the Vercel WAF does. Create this rule in the Vercel dashboard (Firewall → Rules → Rate limit):

- Path: equals `/api/provisioning/organizations` (and a second rule, or a path prefix of `/api/provisioning/`, for cache invalidation)
- Method: `POST`
- Key: client IP (the edge-observed address, not `x-forwarded-for`)
- Limit: 30 requests per 60 seconds, action `429`/deny

The real caller is kontroll, which provisions a handful of tenants a day and invalidates on organizer edits, so 30/min per IP stays well clear of it.

## Idempotency

`Idempotency-Key` is **required**. A machine caller that retries a timed-out request without one would create a second tenant — and the duplicate would already hold the domain claim.

The mechanism is a `provisioningRequest` receipt at a deterministic id, `sha256(key + AUTH_SECRET)`, **created inside the same transaction as the organization**. Sanity's `create` on an explicit id fails if the document exists, and the transaction is atomic, so a second request carrying the same key cannot commit an organization no matter how the two interleave.

This is a genuine compare-and-swap, not a read-then-write check. The pre-flight receipt read is only a fast path; the atomic create is the guarantee. Losing the race is indistinguishable from a commit failure, and so is a commit whose reply was lost. The handler therefore reads the receipt again before **every** refusal, after the check that refuses, and returns the original ids if the receipt now exists. If that read fails the answer is a `500`, never a conflict. A `409` means this key had created nothing when it was answered, except `idempotency_conflict`: there the key has already created an organization from a different body, so the caller must not undo or release anything.

The receipt also makes the retry **safe** rather than merely refused: a caller whose first response was lost gets the original ids back, so a timeout can never strand a tenant the control panel does not know about. Reusing a key with a different body writes nothing and answers `409 idempotency_conflict`. A replay also refreshes the cached answers for the tenant's hosts.

Receipts are purged 30 days after creation by the daily cleanup cron (`/api/cron/cleanup-notifications`), so **retention is the replay window**: past it, the same key would provision again.

Nothing about the caller's key is stored — only its salted hash, which is already the document id, so a reader of the content lake cannot confirm a guessed key and replay with it.

## The service route

`POST /api/provisioning/service/organizations` runs the same provisioning for tenant-directory. Its body is described in the route's header comment. Two optional input fields:

- `ownerVerified: true` says the person has proven `ownerEmail`. A newly created speaker then gets it as a proven address. An existing speaker is not changed. Omit it when somebody else typed the address.
- `contactEmail` is the organization's public contact address. Without it, `ownerEmail` is used.

Every refusal is a `409` with its `code`, `no_host_available` included. Only an unknown outcome is a `500`; retry it with the same key. One attempt is limited to 60 seconds.

## Residual risk

Slug uniqueness is a constraint: the organization's `_id` is `organization.<slug>`, so two requests with **different** idempotency keys racing on the same slug collide on Sanity's create-CAS and the loser gets `slug_taken` (#777). Organizations created before this keep their random ids; lookups go by slug, not id.

Exact domain uniqueness between provisions is also a constraint. The transaction creates a `provisioningDomainLock` at `provisioningDomainLock.<sha256(domain)>` for every domain it claims, so two requests with different slugs racing on the **same domain** collide and the loser gets `domain_claimed` (or `platform_host_taken`) (#777). The lock expires after ten minutes. By then the winner's conference holds the domain and the read check covers it, so no other path (domain edits, new editions, org erasure) has to release it. Expired locks are cleared before each provision and by the daily cleanup cron. Existing domains need no lock.

Still a read-then-write check:

- **Wildcard overlap.** A provision claiming `*.example.com` racing one claiming `sub.example.com` takes two different locks.
- **Other claim paths.** A provision racing an organizer adding the same domain in conference settings, or a new edition, is not locked. Those paths do not take the lock.

Both windows are milliseconds, and the only caller is kontroll.

---

## New editions: `provisionConference` (kontroll#85)

The gateway mutation `provisionConference(input, idempotencyKey, orgId?)`
creates a new edition of an existing organization. Who may call it:

- an org **owner or admin** on the tenant lane, for the envelope's org;
  `orgId` is refused there (FORBIDDEN);
- a platform **operator** on the operator lane (no tenant), who must pass
  `orgId`.

Members, per-conference organizers, operators acting through a tenant header
and anonymous callers are refused before anything is read
(docs/AUTHORIZATION.md, owner decision 3).

tenant-directory validates the input, checks `copyFrom` against its own
`conferences` row (`COPY_FROM_NOT_IN_ORG` for another org's edition or an
unknown id, `COPY_FROM_NOT_REGISTERED` for the org's own edition that is in
Sanity but not in D1; an operator registers it, see below) and a custom `domain` against its `domains` table, then calls
`POST /api/provisioning/service/conferences` under the same body-bound
assertion, `SITE_URL` allowlist and keys as `createOrganization`. The site
re-checks that `copyFrom` belongs to `orgId`, and runs the new-edition wizard's
write (`createEditionFromSource`, the body of `conference.createEdition`):
with `copyFrom`, every clone family from that edition; without it, nothing but
the identity of the org's latest edition. A `provisioningRequest` receipt in a
separate keyspace (`receiptDocId(key, 'edition')`) with an input hash makes a
retry return the first id and a changed input `IDEMPOTENCY_KEY_REUSED`.

To register an edition that only Sanity knows, an operator runs the
tenant-directory backfill; nothing does so by itself:

1. `fnox exec -- pnpm tsx scripts/backfill-tenant-directory.ts --out tmp/backfill`.
   It reads Sanity and writes `tenant-directory.sql` and `identity.sql`. The
   edition is registered as a draft, unless Sanity says it is cancelled or
   archived. The files cover every organization, so read the printed anomalies
   and docs/EDITION_LIFECYCLE.md, "An edition D1 does not know", first.
2. `wrangler d1 execute <tenant-directory-db> --remote --file tmp/backfill/tenant-directory.sql`.

An edition always has a host. tenant-directory names the `<org>-<year>` host it
will route, and without a custom `domain` the site refuses, before any write,
unless its own `PLATFORM_DOMAIN_SUFFIX` mints that same host
(`PLATFORM_HOST_UNAVAILABLE`). A second edition in one year is `DOMAIN_TAKEN` on
`startDate`, also before the site is called.

D1 then gets the edition as `draft`, its `<org>-<year>` host, and a receipt.
The short `<org>` address is not touched until the edition goes live
(docs/DOMAIN_VERIFICATION.md). Until then its settings are edited in Sanity; an
owner, admin or operator takes it live by id (docs/EDITION_LIFECYCLE.md §2).

A rollout flag is on only if every other edition of the org has it on, so a new
edition never runs a code path none of its siblings run; an org with no D1
editions gets the column defaults (off). The custom domain stays in Sanity,
unverified until DNS, as with `createOrganization`.

## Error reasons (kontroll#81)

`createOrganization` and `provisionConference` add `extensions.reason` to
every `BAD_USER_INPUT`, and `extensions.field` where one input is at fault:
`SLUG_TAKEN`, `DOMAIN_TAKEN`, `IDEMPOTENCY_KEY_REUSED`, `INVALID_INPUT`,
`COPY_FROM_NOT_IN_ORG`, `COPY_FROM_NOT_REGISTERED`,
`PLATFORM_HOST_UNAVAILABLE`. `setConferenceLifecycle` adds the same reasons when
the site refuses to move the short address, and has its own
(docs/EDITION_LIFECYCLE.md §2). The gateway's `maskError` passes
`reason` (only these values) and `field` for `BAD_USER_INPUT`, and no other
extension.

# Cache Invalidation API

`POST /api/provisioning/cache/invalidate` lets kontroll bust this app's caches after it has written a document. Tracked as RunKonf/platform#36.

## Why it exists

Two applications write the same Sanity dataset, and only one of them could invalidate the other's cache. `getOrganizationById` (`src/lib/organization/sanity.ts`) is `'use cache'` with `cacheLife('hours')` — revalidate 1h, **expire 24h** — over `name`, `slug` and `contactEmail`: exactly the fields kontroll writes when an organizer edits organization settings. The only `revalidateTag(organizationTag(...))` in this repo was a platform-operator tRPC mutation kontroll cannot reach.

So an organizer edited their organization in kontroll, saw a success message, and their conference site kept serving the old values for up to a day. Both applications behaved exactly as written, which is what made it miserable to diagnose.

## Request

```http
POST /api/provisioning/cache/invalidate
Authorization: Bearer <PROVISIONING_API_TOKEN>
Content-Type: application/json
```

```json
{
  "targets": [
    { "type": "organization", "id": "<organization _id>" },
    { "type": "conference", "id": "<conference _id>" },
    { "type": "domain", "domain": "oslo.example.com" }
  ]
}
```

- **1 to 20 targets** per call (`MAX_INVALIDATION_TARGETS`).
- The caller names a **document**, never a tag. Which cache tag that implies is this app's decision, so the tag structure stays ours to change — and the broad `content:*` tags (which bust every tenant at once) are not in the vocabulary and cannot be reached.
- A `conference` target busts that conference's tag and also **expires at once** (`{ expire: 0 }`) its Feedback Code index (`sanity:feedback-code-index-<id>`, `docs/SPEAKER_FEEDBACK_SPEC.md` §5.1), so the response lists two tags for it. Every other tag is revalidated with the `'default'` profile.
- Ids are validated by **shape only** (`[A-Za-z0-9._-]{1,200}`); hostnames are lowercased and validated with the same helper the `domains[]` editor uses, so the computed tag is byte-identical to the one the cached read registered.
- **No `Idempotency-Key`.** Invalidation is naturally idempotent — revalidating a tag twice is indistinguishable from once — so a key would add a required header and a stored receipt to protect nothing.

## Responses

| Status | Body                                          | Meaning                                                                   |
| ------ | --------------------------------------------- | ------------------------------------------------------------------------- |
| `200`  | `{ invalidated: number, tags: string[] }`     | Every named target was revalidated. `tags` echoes the caller's own input. |
| `400`  | `{ error: "invalid_request", code, issues? }` | `invalid_json` or `schema_validation_failed` (with per-field `issues`).   |
| `401`  | `{ error: "unauthorized" }`                   | Any authentication failure. Uniform and detail-free.                      |
| `429`  | `{ error: "rate_limited" }` + `Retry-After`   | Over a cap, or the limiter could not persist a hit.                       |
| `500`  | `{ error: "internal_error" }`                 | Unexpected failure. Some targets may already have been revalidated.       |

**A `500` is not "nothing happened" — it is "retry the whole batch".** Tags are revalidated one at a time, so a failure part-way through leaves the earlier targets already busted. That is safe to ignore and safe to repeat: revalidating a tag twice is indistinguishable from once, which is the same property that makes this endpoint idempotent and keyless. There is no partial-success body to inspect, and none is needed — resend the identical `targets` array.

**Invalidating something that does not exist is a no-op, not an error.** Nothing in this path reads Sanity: a tag is a pure function of the caller's input, so an unknown id revalidates a tag nothing is stored under and gets the same `200` as a real hit. There is no lookup, and therefore no existence oracle.

## Why it shares `PROVISIONING_API_TOKEN`

Same caller, same trust boundary, same rotation — and this endpoint is **strictly less powerful** than what that secret already grants. A holder can mint organizations, claim domains (which is also an OAuth redirect grant) and attach organizers; busting a cache entry is a subset of that blast radius. A second secret would protect nothing an attacker with the first one could not already do, while adding a rotation surface and one more environment variable to forget in a new environment — and a forgotten one fails closed, which for this endpoint means silent staleness.

If a caller ever legitimately needs invalidation **without** provisioning, split it then: `authenticateProvisioningRequest` is a pure function of the request headers and takes a different env name in one edit.

## Bounds — it must not become a stampede primitive

Two limits, both on the same durable, Sanity-backed limiter as provisioning but on **their own buckets**, so frequent invalidation traffic can never crowd out the rare, far more dangerous tenant-creation call:

- `invalidate-attempt`, bucketed by client IP, charged **before** the token is compared — 60/min, 600/hour, 3000/day. The bound on brute-forcing the secret.
- `invalidate`, a **single global** bucket, charged after authentication and after validation — 60/min, 600/hour, 5000/day. Not keyed on anything the caller can rotate, because `x-forwarded-for` is caller-controlled.

Together with the 20-target cap that is at most **2400 tag revalidations a minute, platform-wide** (60 calls × 20 targets × at most two tags, since a `conference` target also expires its Feedback Code index), no matter what is sent. Without both halves, a holder of the secret could drop every tenant's cached reads in a loop and turn the site into an uncached passthrough to Sanity.

Both fail **closed** on a limiter outage. When the limit does trip the cost is bounded and self-healing: the caller gets a `429`, and the entry it wanted to bust still revalidates on its own within the hour.

## What it is NOT for: authorization

Platform-operator standing is an authorization input, and it must not hinge on anything a tenant can edit. It used to key on `PLATFORM_ORG_SLUG`: the slug is a customer-writable field (edited through kontroll), resolved to an org id by an uncached Sanity lookup on `slug.current`. Production has one organization that is both the platform org and a tenant, so an admin editing its slug in kontroll could move operator standing out from under the platform — and while the slug lived, the gate paid a Sanity read on every evaluation.

Since RunKonf/platform#43 the contract is `PLATFORM_ORG_ID` — the platform org's **immutable document id**. `getPlatformOrgId()` (`src/lib/authz/platform.ts`) returns that configured id directly: pure env, **no Sanity read**, and every caller compares ids against it. There is no slug lookup to go stale and no mutable field a tenant could edit to gain or lose standing. This cache-invalidation endpoint exists for content, not for grants.
