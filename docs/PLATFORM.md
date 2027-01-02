# The Konf API platform

A short developer overview of the GraphQL API at `api.konf.app` and the services behind it (epic #1772). The full architecture lives in the private RunKonf/infra repository (`docs/platform/ARCHITECTURE.md`).

## What it is

- `api/` is the gateway: Hive Gateway on a Cloudflare Worker, serving `/graphql`. It composes a supergraph at build time from the subgraph schemas (`api/src/supergraph.ts`) and reaches each subgraph over a Worker service binding (`api/src/gateway.ts`).
- `services/<name>` are the subgraphs, one Worker per domain, written with Pothos. On `main`: `tenant-directory` (which conference a host belongs to), `identity` (Better Auth; its `Graph` entrypoint is bound only by the gateway, as `IDENTITY_GRAPH`, and is not a public subgraph), `content` (editorial fields and homepage blocks, read from Sanity), `conference` (structured fields, D1), `program` (published program, Sanity), `sponsors` (sponsors, Sanity), `cfp` (call for papers and speakers' own proposals, Sanity) and `ticketing` (orders of the `konf` provider, D1). Logos come from `content`, not D1. More come per domain.
- `packages/tenancy` holds the code every subgraph uses to read the per-request tenant context and to keep data access scoped to one tenant.
- The site still reads most data from Sanity. Reads move to the API one module at a time, behind flags.

Fields are public unless they are tagged `@tag(internal)`; tagged fields are removed before composition.

## Add a subgraph

1. Create `services/<name>/service.cue`:

   ```cue
   package codegen

   service: #PlatformService & {name: "<name>"}
   ```

   Tenancy is on by default. The template is `services/platform-service.cue`.

2. Run `pnpm scaffold:service <name>`. It needs the `cue` binary (`mise install`). It writes `package.json`, `wrangler.jsonc`, `tsconfig.json`, `src/worker.ts` and `src/builder.ts`, and stubs `src/subgraph.ts`, `src/data/` and `migrations/0001_init.sql` if they are missing. Do not edit the generated files; change `service.cue` and scaffold again.
3. Write the schema in `src/subgraph.ts` and the data access in `src/data/`. Resolvers only see what `createData` returns.
4. Register it in the gateway: add the schema to `SUBGRAPHS` in `api/src/supergraph.ts`, the binding to `BINDINGS` in `api/src/gateway.ts`, and the service binding to each env in `api/wrangler.jsonc`.
5. Add the package to the deploy step in `.github/workflows/deploy-workers.yml`. Binding targets deploy before the gateway.
6. Ask a maintainer to create the D1 databases and set the Worker's per-environment settings.

`pnpm scaffold:check` (also run in CI) fails if a generated file has drifted from the template.

## Run the tests

```sh
pnpm test                              # everything, including api/ and services/
pnpm --filter @runkonf/api test        # the gateway only
pnpm --filter @runkonf/tenant-directory test
pnpm typecheck                         # root and every Worker package
pnpm --filter @runkonf/api compose     # fails if the subgraphs do not compose
pnpm --filter @runkonf/api dev         # compose, then wrangler dev
```

## Local development

`mise run dev:api` runs the gateway and five of the subgraphs (identity, tenant-directory, content, conference and program) in one `wrangler dev` (one `-c` per Worker, so service bindings resolve locally) on `http://localhost:8787/graphql`. It first runs `dev:api:setup`:

- generates local-only Ed25519 keys (gateway envelope and a dev identity key) into `.wrangler/dev-api/keys.json` and writes gitignored `.dev.vars` files for each Worker. No production secret is needed;
- applies the D1 migrations locally and seeds `scripts/dev-seed/*.sql`: two orgs, two conferences with hosts `cndn.konf.localhost` and `kk.konf.localhost`, one conference row, a member (`user-dev-member`) and a platform operator (`user-dev-operator`);
- composes the supergraph, then prints three example `curl` queries.

It runs the `preview` environment of each config, because the top-level configs share one placeholder `database_id` and local D1 would merge their databases. Everything stays local (`--local`, `--persist-to .wrangler/dev-api`).

`mise run dev:token -- [userId] [origin]` mints a 5-minute identity JWT, signed with the dev key, which is seeded into identity's `jwks` table. It defaults to the operator and the operator-lane origin `http://localhost:3000`. `mise run dev:api:reset` wipes the local D1 state; the keys stay.

Limits: content and program read Sanity's private dataset, so without `SANITY_API_TOKEN_READ` in your shell, Sanity-backed fields come back empty. Cron triggers do not fire on their own (use `/cdn-cgi/local/scheduled`). OAuth login does not work; use `dev:token`.

Identity tests run against a real local D1 through Miniflare. A cross-tenant test that walks the whole public schema with two tenants runs with them (#1837).

## Rollout flags

Each conference has four rollout flags in tenant-directory D1 (`conferences` table, #1925). They default to off. No GraphQL mutation writes them; an operator sets them with SQL:

| Column           | Effect                                                                                  |
| ---------------- | --------------------------------------------------------------------------------------- |
| `api_read`       | The site reads core conference fields from `api.konf.app`.                              |
| `identity_login` | The site signs in through identity (`id.konf.app`).                                     |
| `d1_write`       | The admin writes moved conference fields to D1 only (#1997).                            |
| `d1_override`    | The gateway routes the `conference` and `conference-settings` `@override` labels to D1. |

```sh
pnpm --filter @runkonf/tenant-directory exec wrangler d1 execute DB --remote --env production \
  --command "UPDATE conferences SET api_read = 1 WHERE id = '<conference id>'"
```

How they travel: `tenantByHost` returns them, and the gateway reads them with its tenant lookup on every request. `d1_override` applies at once. The site asks the gateway's `rolloutFlags` query, which answers only on the site's signed server lane and only for the asserted host, so it takes no argument and no other caller sees a tenant's flags. The site caches the answer per host for 5 minutes (stale up to an hour), so a change in D1 reaches the site within minutes. The site needs `KONF_SITE_SIGNING_KEY` to read them.

Fail safe: if the read fails or times out (2 s; a miss makes the page fall back to Sanity, and about 18% of flag reads missed the earlier 500 ms limit, measured 2026-12-30 on two hosts), the site uses the last flags it read for that host in the last 10 minutes (kept in memory per server instance). The age counts from when the gateway answered, not from a cache hit: a cached answer older than 10 minutes (the cache keeps serving one stale for up to an hour while revalidation fails) counts as a failed read. With none, API read and identity login are off for that request (the Sanity path), and a settings save that touches moved fields is refused with "try again" rather than written to Sanity alone (#1938). Fields that have not moved still save. Each failure is logged with the conference id.

Kill switch: `KONF_API_DISABLED=1` on Vercel turns all three site flags off for every tenant and stops identity sessions. The gateway has no switch; set `d1_override = 0` in D1 instead. While it is set, settings saves go to Sanity only, so D1 drifts. Before setting it, check whether any organization's member source is identity ([AUTHORIZATION.md §5.1](./AUTHORIZATION.md#51-phase-1b-runbook-switching-an-org-to-identity-2101)): on production, organizer roles are then read from Sanity for every organization, so compare `organizers[]` with the member list in Kontroll first. Before removing it, run `pnpm tsx scripts/parity-conference.ts --all` and fix every difference (it checks D1 only for tenants with `d1_override` on; see the caveat in [DATA_OWNERSHIP.md](./DATA_OWNERSHIP.md)). All six conferences have `d1_override = 1`. For any tenant with `d1_override` off, the script reads Sanity on both sides, so it cannot detect D1 drift; a clean result proves nothing about D1 there. Use the conference Worker's daily D1 sweep instead, which reads D1 directly (`conference.parity.sweep` logs; see [DATA_OWNERSHIP.md](./DATA_OWNERSHIP.md)). A save made after the switch is off goes to D1 first and does not repair fields edited during the outage.

Workshop reminders are refused for every edition while the switch is on: whether an edition is a draft is known only to the API, and the site does not guess from Sanity. The message says that nothing was sent. Send them after the switch is off. The weekly Slack update keeps its rule for an unknown state and is sent, so a draft with a Slack channel gets one too.

<a id="the-read-path-flag"></a>

### Read path (`api_read`)

`src/lib/conference/konf-api.ts` merges the API's conference fields over the Sanity conference. The result is cached with the same tags as the Sanity read. Any error, a timeout, a `null` answer or a conference id that does not match makes the site use the Sanity data for that request.

The organizers' proposal list (#2079) also needs `KONF_API_ORGANIZER_PROPOSALS=1` on Vercel, which is off by default. Without it, every organization's list is read from Sanity. With it, organizations with `api_read` on are read from the API, as the signed-in organizer. An error, an answer after 5 seconds, an incomplete answer, an answer for another conference or a caller without an identity session means Sanity for that request. Before turning it on, run `scripts/parity-organizer-proposals.ts`. To go back, remove the variable and redeploy.

<a id="the-write-path-flag"></a>

### Write path (`d1_write`)

`src/lib/konf-api/conference-write.ts` sends each settings save's moved fields to `updateConference` in D1 (#1881). For `d1_write` tenants, moved fields go ONLY to D1 and Sanity copies are frozen (#1997); non-moved fields still go to Sanity. Some fields that D1 also holds are not moved yet and are written to both ([DATA_OWNERSHIP.md](./DATA_OWNERSHIP.md#phasing-for-group-b)). If the D1 write fails, the save fails and Sanity is not touched. If Sanity fails after D1 succeeded, the error is logged and the save returns a warning. An organizer without an identity session cannot save moved fields, so turn `d1_write` on only together with `identity_login`. Run `pnpm tsx scripts/parity-conference.ts --all` again after turning `d1_write` on (all six conferences have both `d1_write` and `d1_override` on).

### The old env lists (removed)

The transition lists are gone (#1939). The site reads `api_read`, `identity_login` and `d1_write` only from D1 through `rolloutFlags`, and the gateway switches both `@override` labels, `conference` and `conference-settings` (#2019), only by `d1_override`. A failed flag read or tenant lookup means off: the Sanity path, never on. Without a gateway URL every site flag is off, identity login included.

Before the deploy, check in D1 that every conference of an organization that had `conference-settings` through `OVERRIDE_TENANTS` (`organization-cloud-native-days`, `kkdemo.org`) has `d1_override = 1`; a conference without it falls back to content for the settings fields. Verified 2026-11-07: all 4 conferences that existed then had `api_read`, `identity_login`, `d1_write` and `d1_override` set to 1.

After the site deploy, delete these from every Vercel environment. Nothing reads them:

- `KONF_API_TENANTS`
- `KONF_IDENTITY_TENANTS`
- `KONF_D1_WRITE_TENANTS`

`OVERRIDE_TENANTS` was a Worker var in `api/wrangler.jsonc`; the API deploy removes it, nothing to delete by hand.

## Production deploys

`deploy-workers.yml` deploys on every push to main that touches `api/`, `services/` or `packages/`. The job runs in the GitHub environment `workers-production`. With no required reviewers configured there, production deploys run automatically; with reviewers, each run waits for approval. The repository owner controls that setting. A first job cancels older runs that are still `waiting` or `queued`, so the newest run always deploys all of main and an unapproved run cannot block the queue. A run that is in progress (for example applying migrations) is never cancelled.

## Gateway URL

`KONF_API_URL` is the gateway the site calls, read in one place (`konfApiUrl()` in `src/lib/konf-api/client.ts`). Unset, it defaults to `https://api.konf.app/graphql` only when `VERCEL_ENV` is `production` or unset (local). On a Vercel preview or development deploy with it unset, the API is treated as off and the site reads and writes Sanity only, so a preview never reaches production, with one exception: development and preview builds ask the production API whether an organization's member source is identity ([AUTHORIZATION.md §5.1](./AUTHORIZATION.md#51-phase-1b-runbook-switching-an-org-to-identity-2101)). Any other non-Vercel runtime (Docker, `next start` in CI) counts as unset and defaults to production, so set `KONF_API_URL` there if you also set the tenant flags. Set it on Vercel Preview to the preview gateway: `https://konf-api-preview.<account>.workers.dev/graphql` (Worker `konf-api-preview`, `api/wrangler.jsonc` `env.preview`; the account subdomain is in the Cloudflare dashboard).

## Data ownership

Which system owns each entity, and how data moves between owners: [DATA_OWNERSHIP.md](./DATA_OWNERSHIP.md).

## Further reading

- [SECRETS.md](./SECRETS.md): every platform secret, where it lives, how to rotate it.
- `api/README.md`: gateway commands and environments.
- Private: RunKonf/infra `docs/platform/` (`ARCHITECTURE.md`, `SPEC.md`, `DECISIONS.md`) for the full design.
