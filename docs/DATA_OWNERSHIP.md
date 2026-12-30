# Data ownership

Part of the federated API epic (#1772). This document says which system owns
each kind of data, how clients reach it, and how data moves between owners.

This document amends [CONTROL_MODEL.md](./CONTROL_MODEL.md). The model there,
one shared Sanity dataset that kontroll reads directly, is the starting point.
The target is kontroll on the API.

## Rules

1. **One owner per entity.** Editorial content (pages, rich text, images)
   stays in Sanity and is served by the content subgraph. Conference settings
   and tenants/domains live in D1. Users and memberships live in the D1 identity
   database. Organizer roles still come from Sanity `organizers[]`, copied to
   identity hourly, until an organization switches (#2101). Speakers move to
   identity D1 (#2022). Orders of the `konf` ticketing provider are in ticketing
   D1. Proposals and vendor tickets are undecided and get decided one entity at
   a time.
2. **The API is the only door.** The site and kontroll talk only to
   `api.konf.app`. Clients use no `@sanity/client` and no direct D1 access.
   Subgraph resolvers call a data-source adapter, either a Sanity adapter or a
   D1 adapter, and clients cannot tell which. New dual-write windows live in the
   subgraph adapter. Conference settings moved fields are written only to D1 for
   d1_write tenants, with Sanity copies frozen (#1997); non-moved fields still go
   to Sanity.
3. **Cutover is per entity and per tenant, behind the adapter.**
   1. The subgraph proxies Sanity and clients move to the API. The data does not
      move.
   2. Backfill into D1, then a short dual-write window with a parity sweep.
      Today that is the `d1_write` rollout flag plus the daily conference parity
      cron. The cron (`services/conference/src/data/parity.ts`, daily at
      04:17 UTC) reads the D1 table directly through the Worker's `DB` binding,
      not the gateway, so it validates D1 whether or not `d1_override` is on.
      It compares every row (published or not) with what Sanity maps to
      today, with the backfill's normalisation (trimmed, empty and absent are
      null, lists as JSON). It compares only the columns the site still
      writes to both stores (`PARITY_COLUMNS` in
      `services/conference/src/data/parity-core.ts`): D1 owns the other
      settings and may differ. `scripts/parity-d1.ts` compares every column.
      Sanity has no draft, so an unpublished draft shows as drift on
      `published`. That is expected until it goes live; do not repair it by
      publishing the row. It logs `conference.parity.drift` with the conference id
      and column names, never values, and one `conference.parity.sweep`
      summary with `status: in_sync | drift`. A failed or empty D1 or Sanity
      read logs `conference.parity.error` with `status: unknown`, never
      `in_sync`. At most 50 conferences per run; more rotate by day. If the
      optional secret `SLACK_CONFERENCE_PARITY_WEBHOOK_URL` is set, drift and
      unknown also post to Slack; unset, it logs only.
      What it proves: D1 matches what Sanity holds now, in those columns. It
      does not prove the gateway serves those rows (rerun
      `scripts/parity-conference.ts` after the #1879 flip for that), and a
      Sanity edit that skipped the dual write shows up as drift, not as a D1
      fault. See [Write path](./PLATFORM.md#write-path-d1_write).
   3. Flip reads to D1 (the `d1_override` rollout flag). Sanity becomes read-only for that
      entity, then the fields are deleted. The current read mechanism is in
      [Read path](./PLATFORM.md#read-path-api_read).

   Every dual-write window has an end date and a removal step. Windows last
   weeks, not years.

4. **Guard rails.**
   - An import-boundary lint extends #1800 to the site and kontroll, per
     entity.
   - The entity table below is kept current in this file. A CI check against it
     comes later.
   - The parity sweep runs only while a window is open. Every parity alert has a
     resolve-by date.
5. **Biggest risk now.** kontroll (`my.konf.app`) still uses Sanity for some
   of its reads and writes. Moving
   kontroll onto the API (phase 5) comes before any further data moves.

## Entity table

| Entity                                                   | Owner                                                                     | Adapter                                                                                                          | Write mode                                                                                                                                                                                                                             | Window end                                |
| -------------------------------------------------------- | ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| Conference settings                                      | D1                                                                        | D1 (the 4 conferences that existed on 2026-11-05 read from D1 since then; d1_override=1, parity was in_sync 4/4) | D1 only for d1_write tenants, and Sanity copies frozen (core 14 fields, 14 of the 18 in settings phase 1, all of phase 2, and `ticketCapacity` and `ticketTargets` from phase 3, #1997); the rest of phases 1 and 3 is written to both | Open for the fields still written to both |
| Tenants, domains and conference lifecycle (#1971, #2015) | D1 (tenant-directory)                                                     | D1; Sanity                                                                                                       | Organizations and editions are created in both. Domain records are written to Sanity and mirrored to D1, which routing reads (#2207)                                                                                                   | Open (#2207)                              |
| Identity (users, sessions, accounts)                     | D1 (identity)                                                             | D1                                                                                                               | D1 only                                                                                                                                                                                                                                | Done                                      |
| Memberships                                              | Sanity `organizers[]` until the organization switches; then D1 (identity) | D1                                                                                                               | Hourly sync from Sanity `organizers[]` runs from tenant-directory cron (grants for orgs that have not switched, drift check for `MEMBER_SOURCE_ORGS` #1947). No organization has switched                                              | Phase 5 (retire Sanity organizers[])      |
| Editorial content                                        | Sanity (content subgraph)                                                 | Sanity                                                                                                           | Sanity only                                                                                                                                                                                                                            | Permanent                                 |
| Proposals                                                | Sanity, behind the site seam (#1887)                                      | Sanity                                                                                                           | Sanity only                                                                                                                                                                                                                            | Undecided                                 |
| Speakers                                                 | Sanity, behind the site seam (#1876); target D1 (identity, #2022)         | Sanity                                                                                                           | Sanity only; the identity D1 tables are empty                                                                                                                                                                                          | Undecided                                 |
| Logos                                                    | Sanity                                                                    | Sanity                                                                                                           | Sanity only; R2 later (#1866)                                                                                                                                                                                                          | Not scheduled                             |
| Tickets                                                  | Vendor (Checkin, Tito); D1 (ticketing) for the `konf` provider            | Vendor; D1                                                                                                       | No double write                                                                                                                                                                                                                        | Undecided                                 |

Update the row in the same PR that changes an owner, an adapter or a write
mode.

## Tenant lifecycle and authoritative stores

Which store is authoritative for each tenant entity today and in the target architecture:

| Entity              | Store today                          | Store target                       | Authority & sync notes                                                                                                                                                                                                                                                                                                                                |
| ------------------- | ------------------------------------ | ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Organization        | D1 (tenant-directory)                | D1 (tenant-directory)              | Authoritative in D1. A Sanity copy is still written, and kontroll still uses it (rule 5).                                                                                                                                                                                                                                                             |
| Conference settings | D1 (conference / tenant-directory)   | D1 (conference / tenant-directory) | The 4 conferences that existed on 2026-11-05 have read and written D1 (`d1_override=1`) since then; there are six now. Core moved fields written to D1 only with Sanity copies frozen (#2013). Settings phases 1 to 3 are also written to D1; the phase table below says which of them are D1 only. `lifecycleStatus` is in tenant-directory (#2015). |
| Domains             | Sanity, mirrored to D1               | D1 (tenant-directory)              | Routing reads D1 since 2026-12-29 (#2207). The site writes Sanity first and then mirrors to the D1 `domains` table, best-effort. Hosts claimed through the API are written to D1. See the verification section below.                                                                                                                                 |
| Memberships         | Sanity `organizers[]` (copied to D1) | D1 (identity)                      | Sanity is the source of organizer roles until an organization switches (#2101); none has. Hourly sync from Sanity `organizers[]` runs from tenant-directory cron: grants missing `admin` rows for orgs that have not switched, drift check for `MEMBER_SOURCE_ORGS` (#1947). Target retires Sanity `organizers[]` (Phase 5).                          |

Tenants and domains reach kontroll through the public `organization` query
(#1968, #1969): the session's own org (id, name, plan, slug, status) and its
`domains { hostname verification kind }`. The org is always the gateway
envelope's org, never an argument. Org members with any role get it, on a
tenant host or on the operator lane with that tenant selected, and so do
platform operators acting for a selected tenant. Everyone else, anonymous
callers included, gets `null`.

The operator view of all orgs uses `organizations` (#1973), and of all their
conferences `conferences` (#1985), operator lane with no tenant selected only;
see `api/README.md`.

### Domain verification on `DOMAIN_VERIFICATION_SOURCE=d1`

The site reads domain verification from D1 through `src/lib/domain-verification/source.ts`
(#2207 phase 6). Two behaviours differ from the Sanity reader:

- Sanity docs with method `grandfathered` are mirrored into D1 as `dns-txt`
  (`scripts/import-domain-verification.ts:168`; the D1 CHECK in migration
  0013 allows only `dns-txt` and `platform`), so the grandfathered grace period
  (`inGrandfatherGrace`) never applies in d1 mode. Production had 3
  grandfathered rows at the flip: 2 past grace, 1 verified, so no live impact.
- `localhost:<port>` rows are unroutable in d1 mode. D1 strips the port, and
  the reader drops any row whose hostname is not exactly the host asked for
  (#2251). This affects local development only.

Wildcard `domains[]` entries (`*.vercel.app`) behave the same in both modes
(#2258). D1 has no row for them, because tenant-directory `normalizeHost`
rejects `*`, so `readDomainVerification` reads a wildcard entry from Sanity
even in d1 mode. Routing therefore gives the verdict of its Sanity record, as
before. The redirect allowlist never admits a wildcard (`isAllowlistEligible`),
so it needs no special case. The admin and system-status views
(`readConferenceDomainVerifications`) still read D1 only and show no record for
a wildcard entry in d1 mode.

## Members read (identity subgraph)

`members` and `invitations` (#1972) list the session org's members and pending
invitations for kontroll. The org is the envelope's, never an argument. The
subgraph decides access from the envelope before it reads anything.

| Caller                                    | `members`                        | `email` on a member | `invitations` (with email) |
| ----------------------------------------- | -------------------------------- | ------------------- | -------------------------- |
| Anonymous, or signed in but not a member  | null                             | -                   | null                       |
| Member with role `member`                 | user id, name, role, joined date | null                | null                       |
| Owner or admin                            | as above                         | yes                 | yes                        |
| Operator acting for the tenant (Kontroll) | as above                         | yes                 | yes                        |

No other person fields are exposed. Membership is checked live on every
request, so a removed member gets null on their next request.

## Conference fields: inventory and phasing

**65 of 131 fields in D1, 15 settings to move, 51 editorial.** The
per-field table is in [CONFERENCE_FIELDS.md](./CONFERENCE_FIELDS.md).

- **A, in D1 (16).** 14 in the conference D1 `conferences` table, served by
  the conference subgraph and written by `updateConference` (title, tagline,
  city, country, venue, dates, visibility, background pattern, two colours,
  registration link, social links). Two in tenant-directory D1:
  `organization` (`org_id`) and `domains`. The 4 conferences that existed on
  2026-11-05 have had `d1_override` on since then, and since #2013 writes go to
  D1 only with Sanity copies frozen.
- **B, settings (64).** Dates, links, contacts and channels, ticketing, CFP
  taxonomy and goals, organizer teams, feature flags and workshop job state.
  49 are in D1: settings phases 1 to 3, and `lifecycleStatus` in
  tenant-directory D1 (#2015). The phase table below says which of them still
  reach Sanity. The 15 in phases 4 and 5 are not moved.
- **C, editorial (51).** Description, logos, announcement, info-page text,
  `speakerInfo`, ticket and sponsor page copy, featured speakers and talks,
  schedules, homepage sections and the lifecycle banner copy.

### Phasing for group B

Each phase needs the same six things:

1. a D1 migration in `services/conference/migrations/`,
2. the mapping in `services/conference/scripts/backfill.ts` and the read in
   `scripts/backfill-conference.ts`,
3. subgraph fields and `ConferencePatch` input in
   `services/conference/src/subgraph.ts`, replacing the content subgraph's
   copy where it serves the field,
4. the write path: the keys in `src/lib/konf-api/conference-write.ts` (writes
   to D1; dual-writes to Sanity only until the read flip),
5. parity coverage in `services/conference/scripts/parity.ts`, reading D1 (see
   the caveat under rule 3),
6. the read flip per #1879: `d1_override` per tenant, then Sanity read-only
   for those fields, then delete them from the schema with a regenerated
   baseline.

| Phase | Fields                                                                                                                                                                  | Count | Shape                                                                                                                                                                                                                                                                                                         |
| ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1     | Dates (10), `travelSupportBudget`, `registrationEnabled`, `organizer*` (3), `socialHashtag`, `ticketCustomization.showVanityMetrics`, `analyticsPirschCode`             | 18    | Scalar columns on `conferences` (D1 write path in #2023). D1 only (#2019), except `travelSupportBudget`, `organizerAddress`, `organizerOrgNumber` and `analyticsPirschCode`, which are written to both. Most are already served by content subgraph. `lifecycleStatus` moved to tenant-directory D1 in #2015. |
| 2     | Sponsor, speaker and volunteer registration links; contact, CFP and sponsor emails; notification and Slack channels; Slack invite URLs                                  | 11    | Scalar columns on `conferences` (D1 write path in #2038). D1 only (#1997).                                                                                                                                                                                                                                    |
| 3     | Ticketing provider and ids, capacity, `ticketTargets.*`, `ticketTypeRoles`, `publicFreeTicketIds`, workshop registration windows and early-access types, reminder state | 19    | Columns on `conferences`; the four lists are JSON text (D1 write path in #2080). `ticketCapacity` and `ticketTargets.*` are D1 only (#1997); the rest, except the reminder state, is written to both.                                                                                                         |
| 4     | `formats`, `topics`, six CFP and sponsor goals, `crmInactivityThresholds`, `agentConfig.*`                                                                              | 12    | Child tables and long text columns.                                                                                                                                                                                                                                                                           |
| 5     | `organizers`, `teams`, `features`                                                                                                                                       | 3     | Identity memberships and roles, team tables, a features table.                                                                                                                                                                                                                                                |

"D1 only" holds for tenants with `d1_write` on. The others write Sanity only.
Clearing a D1-only field also unsets it in Sanity, because the read keeps
Sanity's value when D1 holds null.

When D1 cannot be read, pages fall back to the Sanity values, which are old for
these tenants. The admin editors of the phase 2 fields, capacity and sales
targets then show a notice instead of a form, and an edition cannot be copied,
so old values are not saved over the current ones.

Phase 1 comes first because its fields are scalar, most are already in the
patch inputs and the content subgraph already serves many of them. Phase 5
comes last because it touches access control.

### Running the conference backfill

Run `pnpm run doctor` first: it checks node, pnpm, fnox, the Sanity read
token, wrangler and gh.

1. Generate: `fnox exec -- pnpm backfill:conference -- --only settings-phase3 --out tmp/backfill`.
   The script stops early with a fix hint if `SANITY_API_TOKEN_READ` is not
   set, and creates `--out` if needed. Writing needs `--only <phase>` or
   `--all-columns`. `--all-columns` overwrites every column of existing rows
   except `published` with frozen Sanity values, which reverts D1-owned
   fields; avoid it.
2. Review the printed conference count and `ON CONFLICT UPDATE columns` list,
   and decide which statements to apply. The file has one `INSERT`
   statement for every edition of every organization:
   - An edition that already has a row gets the listed columns overwritten
     from Sanity. For `settings-phase3` those are all the ticketing and
     workshop columns, including when the workshop reminder was last sent.
     Edits that are only in D1 are lost. Every `settings-phase2` column, and
     capacity and sales targets in `settings-phase3`, are D1 only for
     `d1_write` tenants, so their Sanity values are old.
   - An edition without a row is inserted with every column, whichever phase
     you chose.

   To register one edition, delete every other statement from the file. Apply
   the whole file only if Sanity is right about those columns for every
   edition.

3. Apply: `wrangler d1 execute <conference-db> --remote --file tmp/backfill/conference.sql`.
4. Check: `pnpm tsx scripts/parity-conference.ts --all`.
5. Delete `tmp/backfill/conference.sql`. It can hold Slack invite URLs.

The backfill never publishes an edition and never takes one down (#2312).
Sanity cannot tell a draft from a live edition; the tenant directory's
`lifecycle` can. A new row is therefore inserted unpublished, also when the
edition is live today, and an existing row keeps its `published`.
`setConferenceLifecycle(status: live)` publishes the row, see
[EDITION_LIFECYCLE.md](EDITION_LIFECYCLE.md#an-edition-d1-does-not-know-2312).

### Importing domain verification

Epic #2207 phase 4. `scripts/import-domain-verification.ts` copies Sanity
`domainVerification` state into tenant-directory D1 `domains`. It reads Sanity
and a D1 dump you make, writes one SQL file, and never touches D1 itself. Its
header lists which side wins per column; in short, a row claimed in D1
(`claimed_at` set) is never changed. It never changes live routing either:
new rows get the legacy `verification` column as `pending`, because
`tenantByHost` routes on it until phase 6. Hosts where that column disagrees
with Sanity are printed as "routing cutover candidates (phase 6)" and are not
applied.

The Sanity read token comes from fnox (`SANITY_API_TOKEN_READ`).
The task pins the RunKonf account, keeps the dump and SQL in a temporary
directory under `tmp/` and deletes them on exit, since both hold tokens.

1. Dry run: `mise run domains:import -- production`.
2. Review the row count, every `skipped` line, the routing cutover candidates
   and the update columns.
3. Apply, only with owner approval: `mise run domains:import -- production --apply`.
   It dumps again, writes the SQL, applies it, dumps once more and runs
   `--verify`, which exits 1 on any routing or allowlist difference, and if
   `2026.cloudnativedays.no` is not verified on both sides. The routing
   cutover candidates section is informational until phase 6.
4. Check later without writing: `mise run domains:import -- production --verify`.

Phase 5 (dual write): every Sanity write of a `domainVerification` record
(`ensureDomainVerification`, `revokeDomainVerification` and
`patchDomainVerification` in `src/lib/domain-verification/sanity.ts`, reached
by the domain router, `sync.ts` and the daily check) is followed by the
tenant-directory `mirrorDomainVerification` mutation on the site server lane,
with the same column rules as the import. It is best-effort: a D1 failure is
logged and never fails the Sanity write. Sanity stays authoritative until
phase 6; `--verify` catches drift. Removing a host from an edition's domain
list is the exception, see below. Without `KONF_SITE_SIGNING_KEY` or a
gateway URL (previews) nothing is sent.

Removing a host (#2312): when an organizer saves a domain list without a host
that was on it, `syncDomainVerifications` revokes that host's record in both
stores. While the site reads D1 it reads the edition's own D1 rows as well as
Sanity, because a platform host can have a row in D1 only.

- An unlisted host is revoked only if this save removed it, or if Sanity has a
  record of it for this edition, which an earlier removal left behind. A D1 row
  alone is not enough: the tenant-directory backfill gives an edition platform
  hosts that were never on its list, and a save leaves those alone.
- For a removed platform host with a D1 row only, a revoked Sanity record is
  written before D1. The next save finds the host by it if the D1 write fails.
  Listing the host again restores both.
- It goes by the edition's list as Sanity has it at that moment. If that list
  cannot be read or is missing, nothing in D1 is revoked, and the organizer is
  told.
- It leaves alone a host that another edition holds in D1, or lists in its
  published Sanity document. Draft and version documents claim nothing.
- The write needs a host the gateway routes, and it routes none of a draft
  edition's, so the site also tries the hosts of the organization's other
  editions. If the organization has no routed host, the removed host stays
  active until an edition is live and the list is saved again.

If a record could not be revoked, the list is still saved, and the organizer is
told that the host may still be active and to save again. The next save tries
again. If the records could not be checked, a platform host with a D1 row only
has no Sanity record yet, so the message says to add it back, save and remove it
again.

It cannot release a host claimed through the API (`claimed_at` is set): the
organizer is told once, when the host is removed, and only the API can release
it. The site can keep serving a revoked host for up to 60 seconds (see phase 6).
The legacy `verification` column does not change, so the API still resolves the
host.

Phase 6 (reader switch): every reader of "is this host proven?" goes through
`src/lib/domain-verification/source.ts`: routing, the redirect allowlist (and
so the OAuth redirect guard), the sign-in destination, sign-in standing, the
admin and system-status views, and the check that a platform host saved in the
domain settings is allocated to that edition
(`findUnallocatedPlatformDomains`, a live read, never cached). `DOMAIN_VERIFICATION_SOURCE=d1` switches
them all at once to tenant-directory D1 through the gateway's
`siteDomainRecords` query (site server lane, `domain.read_all`); anything else,
the default, keeps Sanity. The d1 source also needs `KONF_SITE_SIGNING_KEY` and
`DOMAIN_VERIFICATION_D1_HOST`, a host `tenantByHost` resolves (any org's; the
query spans every org). It fails closed: a failed or impossible read throws,
which every caller treats as a refusal, and a missing row refuses. Per-host reads
are cached in memory: hits 60 seconds, misses 30, errors never, so a
revocation takes up to 60 seconds to reach the site. The cache is what keeps
routing under the gateway's anonymous rate limit (300 a minute per org and IP),
which the site lane counts against from a few Vercel egress IPs; no site-lane
call is exempt. `DOMAIN_VERIFICATION_D1_HOST` has no default; unset, the d1
source fails closed. Platform rows (method `platform`) read as
`platform-owned`, so they route and are allowlisted as before. Writers
(the domain router, `sync.ts`, the daily check) stay on Sanity with the phase 5
dual write.

Roll back with Vercel's instant rollback to `konf-e62gb6z2n`, the last build
from before the switch, then unset the variable. Unsetting alone changes nothing
until the next build, so redeploy the latest production deployment.
Vercel keeps the production domains on the rolled-back build, so promote the
next build by hand once it is ready.

Phase 6 (read flip, #2248) prerequisite: routing reads in
`DOMAIN_VERIFICATION_SOURCE=d1` mode go through the gateway's signed site
lane, which has its own rate-limit bucket (`site:<verified host>`,
`API_SITE_LIMITER`, 3000 a minute, #2250) instead of `anon:<org>:<ip>`. When
flipping, point `DOMAIN_VERIFICATION_D1_HOST` at a host whose org has no site
traffic, so routing reads never share that bucket with page renders. A spent
bucket fails routing for every custom host until the minute drains.

Flip, owner only: run `mise run domains:import -- production --verify` the same
day, then set `DOMAIN_VERIFICATION_D1_HOST` to a host whose org has no site
traffic (see the prerequisite above) and `DOMAIN_VERIFICATION_SOURCE=d1` in
production. The values take effect with the next production build.

Switched on in production 2026-12-29. Since the build of `ecfb743a` the lookup
host is `kontainerkonf-2026.konf.run`, an address that belongs to one edition and
never moves. Every custom domain depends on it, so that edition (KontainerKonf 2026) must never be set back to draft. The same build has
`PLATFORM_DOMAIN_SUFFIX=konf.run`, so the redirect guard, which runs in `enforce`
mode in production, trusts hosts under `konf.run`, and next-auth sign-in works on
them.

### Hard parts

- **References.** `organizers` and `teams[].members` point at `speaker`
  documents, and `topics` at `topic` documents, which stay in Sanity. D1 can
  store the ids, but nothing enforces them across stores. `organizers` should
  become identity memberships rather than a copied ref list.
- **Arrays of objects.** `ticketTypeRoles`, `ticketTargets.milestones`,
  `crmInactivityThresholds` and `teams` need child tables, or JSON columns with
  validation in the subgraph. The `_key` values must survive the dual-write
  window so Studio edits still apply.
- **kontroll reads Sanity directly.** The contract
  (`src/lib/conference/contract.ts`) reads `title`, `organization`, `city`,
  `country`, `startDate`, `endDate`, `domains`, `visibility` and
  `lifecycleStatus`. All are in D1 (`lifecycleStatus` as tenant-directory
  `lifecycle`, which holds `cancelled` since its migration 0005), but kontroll
  still reads Sanity without an identity session, so none of these may be
  deleted from Sanity until kontroll is fully on the API (rule 5).
- **GROQ filters across the site.** `organization._ref` (tenancy, ~100
  sites), `$domain in domains` (routing), `startDate` comparisons (previous
  and next edition), `$id in organizers[]._ref` (admin access) and
  `checkinEventId == $eventId` (check-in webhook lookup). Each one needs an
  API query or a D1 lookup before its field can leave Sanity.
- **Job state, not settings.** `workshopReminderLastSentAt`, `...Count` and
  `...ReservedAt` are written by `src/lib/workshop/reminder.ts`, and
  `ReservedAt` works as a lock. In D1 that lock needs a conditional `UPDATE`.
- **Possibly dead.** `analyticsPirschCode` has no consumer under `src/`;
  delete it rather than move it.
