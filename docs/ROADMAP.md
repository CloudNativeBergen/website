# Roadmap

## Goal

A coherent multi-tenant SaaS. `api.konf.app` is the only door (site, Kontroll, CLI); D1 owns structured data; Sanity holds only editorial content; one identity login across all Konf services with any linked account (GitHub, LinkedIn); Kontroll is the self-service control plane for organizations, with an operator view.

## Where we are (as of 2026-12-30)

**Live:**

- The gateway and the identity, tenant-directory, content, conference, program, sponsors, cfp and ticketing subgraphs.
- `konf-notifications`, a separate Worker (phase 1).
- Most public reads on the site go through the API.
- Kontroll runs on identity login and the API, but still uses Sanity for some reads and writes.
- The site reads domain verification from D1 since 2026-12-29 (#2207).
- The site asks the API which source an organization's roles come from before it opens `/admin` (#2305, #2314, #2128). No organization has switched.
- Erasing a speaker also clears the profile copies kept on talks (#2304).
- The API can take a draft edition live (#2316, #2318, #2321). Organization owners and admins do it in Kontroll (kontroll#131).
- The next edition is created as a draft on its own `konf.run` address, and the live edition keeps its addresses (#2303).
- Weekly Slack updates and the tenant directory backfill treat a draft edition as a draft (#2334).
- A draft edition sends no workshop reminders and cannot take the short address (#2343). Cancelling or archiving an edition refreshes the site (#2339), and removing a `konf.run` address switches it off in D1 (#2341).
- The API accepts proposal drafts, late-submission links and `utm` (#2336). Nothing uses them yet, and it refuses late links until `LATE_SUBMISSION_KEY` is set (SECRETS.md). It refuses session formats the conference does not offer (#2342, #2345).
- An organizer cannot edit the profile of a speaker who also belongs to another organization (#2404).
- The identity database has two empty speaker tables; nothing reads or writes them yet (#2022, #2398).
- Conference settings phases 1 to 3 are in D1. For `d1_write` tenants, phase 2 and the sales targets are written to D1 only (#2395). Phases 4 and 5 remain (see [DATA_OWNERSHIP.md](./DATA_OWNERSHIP.md)).

**Not moved yet:**

- Every organization still has Sanity as its source of organizer roles (#2101). The first one switches without the organizers who have no Konf account yet; the switch must first accept them by name (#2309), and somebody who can manage the organization must remain (#2335).
- Speakers' proposal writes and organizer review still use tRPC and Sanity (#2210, #2079). The API can answer the organizer reads (`proposals`, `proposal`), but nothing uses them yet. A comparison on production found one missing field, `prerequisites`, which #2410 added.
- All 19 crons run on Vercel (#1769).

Migration work paused around 2026-11-10 and restarted on 2026-12-29 with the plan below. Open pull requests, in the order they go live:

1. Sign-up: #2411 (members reach their own draft edition), safe creation of organizations, kontroll#140 (the start page leads to sign-up), then sign-in for anyone with a verified email address.
2. Organizer proposal reads: #2407, after the Worker rollout of #2410.

## Work streams

```text
A Access      2027 live (C) + 1 week without other drift -> switch orgs
                |        #2108 -> #2110 reviewer roles ------------------+
                +-> E API clients #2115 -> MCP, konfctl                   |
B CFP         rehearsal (#2308) + Slack bot token -> 2027 CFP closes -> speaker editor #2210 -> #2079 organizer review
C Onboarding  2027 draft -> go-live #2308 -> 2027 CFP (late January)
              #2179 -> self-serve sign-up
              Stripe keys -> #2129 checkout
D Operations  alerts #1895 | Workers Paid #1929 -> crons #1769
F Data        #2022 speakers, settings phase 4, #2091, #1868
G Retire Sanity for structured data: needs A, B, D and F
```

A, B, C and D run in parallel. E can start when a lane is free. F fills a free lane.

| Stream                 | Now                                                                                                                                          | Next                                                                                                      | Waiting for                                          | Milestones         |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- | ------------------ |
| A. Access              | #2108; the hourly drift check runs                                                                                                           | First organization switches (owner decides); #2110 after #2108                                            | The 2027 edition is live                             | Platform 7         |
| B. CFP                 | Rehearse a real submission and withdrawal (#2308); organizer proposal reads are live in the API (#2396)                                      | Submit, edit and withdraw together (#2210), then #2079                                                    | The 2027 CFP closes; Slack bot token                 | Platform 8, 9      |
| C. Onboarding, revenue | 2027 draft and #2308, top priority                                                                                                           | Sign-up (#2179, #2325 item 9), #2312, #2332, #2254, then checkout (#2129)                                 | Dates for the next edition; Stripe keys for checkout | Platform 3, 10, 14 |
| D. Operations          | Uptime and Sanity-fallback alerts (#1895)                                                                                                    | First cron moves (#1769)                                                                                  | Workers Paid                                         | Platform 4, 5, 12  |
| E. API clients         | Not started                                                                                                                                  | #2115, then MCP and konfctl                                                                               | A free lane                                          | Platform 11        |
| F. Data                | Speaker tables (#2398) and D1-only settings writes (#2395) are done; a scheduled speaker copy counts only and stores no speaker data (#2408) | Follow the counting runs, then the conditions for `write` listed in #2408; settings phase 4, #2091, #1868 | -                                                    | Platform 2, 13     |
| G. Retire Sanity       | Not started                                                                                                                                  | Remove remaining structured reads and writes                                                              | A, B, D and F; #2405                                 | Platform 13        |

### Who does what

- **Øyvind (`randax`):** stream D (#1895, #1870, #2307, then #1769 after Workers Paid) and the remaining Sanity reads in stream F (#1868).
- **Hans (`Starefossen`):** streams A, B and C, then E. The rest of stream F has no owner yet.
- Draft and go-live code in `services/conference` and `services/tenant-directory` belongs to #2308.

### Taking the 2027 edition live (#2308)

In this order, all before late January:

1. Done (#2316). Conference Worker: prepare and publish an edition.
2. Done (#2318). Site: refresh the caches of every address the edition has, and never remove an edition's last address.
3. Done (#2321). Tenant directory and gateway: take a draft live. Refuse to set an edition back to draft while it holds the organization's main address or is its only live edition.
4. Done (kontroll#131). Kontroll: the publish button.
5. The runbook is written ([EDITION_GO_LIVE_RUNBOOK.md](./EDITION_GO_LIVE_RUNBOOK.md)). The rehearsal on KontainerKonf remains.

Fallback: the site can open a CFP on the draft's own address. It is rehearsed on KontainerKonf too.

`DOMAIN_VERIFICATION_D1_HOST` is `kontainerkonf-2026.konf.run`. Domain checks for all organizations go through it, so KontainerKonf 2026 must never be set back to draft.

### Where the streams meet

- Cloud Native Days switches role source only after its 2027 edition is live. After a switch, nobody has an organizer role on the address of a draft (AUTHORIZATION.md §5.1), so organizers could not prepare the draft or see its proposals. The same goes for any organization that is preparing a draft.
- #2207 phase 7 waits until the 2027 CFP has opened.
- The speaker editor does not need stream A. Organizer review can start on organization roles, but reviewers from outside the organization need #2110.
- The API does not do everything that follows when a proposal is submitted, edited or withdrawn: web push to organizers, the message thread, co-speakers, the email audience and feedback codes. The site keeps that code, and `konf-cfp` calls it through a signed route (#2302). This has been live since 30 December 2026. A real submission and withdrawal through the API must still be tested before the speaker editor moves.
- The 2027 CFP opens on the current speaker editor, expected in late January. The editor moves to the API after that CFP closes.
- `konf-notifications` needs the platform Slack bot token in production before the editor moves. Without it, organizers get no Slack alerts for proposals sent through the API.
- `api/public-schema.graphql`, `src/lib/konf-api/graphql-env.d.ts` and `pnpm-lock.yaml` conflict often. Merge one API contract PR at a time, and regenerate these files instead of merging them by hand.
- Only one stream at a time adds migrations to a given service database.
- All Workers share one production approval. Batch compatible merges, but deploy a role switch alone.

## Decisions taken

2026-12-30:

- Anyone with a verified email address from GitHub or LinkedIn may sign in to Kontroll. Creating an organization still needs an invite code. This is not built yet.
- The sign-up form asks for title, dates and a public contact address. One complete sign-up is rehearsed in production before the first invite code is sent (#2179).
- Search in the speaker directory is for the Basic and Pro plans. This is not built yet, and must be live before the first organization on the Free plan.
- Organizer lists will not show people who have only signed in. Gender and country are not copied to the new speaker tables (#2022).

2026-12-29:

- Run streams A to D in parallel, in the order above.
- The 2027 CFP opens on the current speaker editor. Creating the 2027 edition comes first; it starts as a draft.
- If the API is down for more than 10 minutes, `/admin` refuses organizers, also in organizations that have not switched role source. There is no fallback to Sanity, because that could give removed organizers their access back.
- If settings such as the ticketing connection differ between Sanity and D1 when an edition goes live, it goes live anyway and the organizer sees which ones differ. A mismatch must not delay the CFP.
- An organization can switch role source without the organizers who have no Konf account. They lose `/admin` until they are invited in Kontroll (#2309).
- Going live has no self-service undo in January. An operator follows a written procedure: archive the edition, close its CFP and registration, and hide it. The short address stays on the new edition.
- The 2027 edition goes live before Cloud Native Days switches role source.
- The rehearsal takes KontainerKonf 2028 live. `kontainerkonf.konf.run` then stays on 2028.
- `/admin` on localhost and previews asks the production API which source an organization's roles come from (#2314), and refuses without an answer. That includes offline work.
- The 2027 edition starts with the placeholder dates 25-26 October 2027.
- Keep the one-week wait before an organization switches role source. The hourly drift check is the evidence. There is no shadow log of sign-ins (#2324 was closed), so someone whose Konf sign-in does not work finds out after the switch. The aggressive mode from 2026-11-06 covers D1 data, not admin rights.
- Not now: gateway response cache (#1789), logos in R2 (#1866), task management (#2159), and cron moves other than those Workers Paid unblocks.

2026-11-06:

- Workers Paid later
- Milestones plus ROADMAP for tracking
- Aggressive mode with revert path

## Decisions deferred

| Decision                    | Trigger to decide                           | Who   |
| --------------------------- | ------------------------------------------- | ----- |
| Delete frozen Sanity fields | Lint guard merged and one clean parity week | Owner |
| Workers Paid                | Before the first cron moves (#1929)         | Owner |
| Dates for the 2027 edition  | Before the edition goes live                | Owner |
| Retire next-auth            | Identity login covers all users             | Owner |

## How we work

A PR that changes the state of a stream updates this file in the same PR. Issues hold the details; this file holds the order and the dependencies.

See #1994 and related documentation:

- [PLATFORM.md](./PLATFORM.md)
- [DATA_OWNERSHIP.md](./DATA_OWNERSHIP.md)
- [AUTHORIZATION.md](./AUTHORIZATION.md)
- [OBSERVABILITY.md](./OBSERVABILITY.md)
- [CONFERENCE_FIELDS.md](./CONFERENCE_FIELDS.md)
