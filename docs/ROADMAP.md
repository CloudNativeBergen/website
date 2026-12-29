# Roadmap

## Goal

A coherent multi-tenant SaaS. `api.konf.app` is the only door (site, Kontroll, CLI); D1 owns structured data; Sanity holds only editorial content; one identity login across all Konf services with any linked account (GitHub, LinkedIn); Kontroll is the self-service control plane for organizations, with an operator view.

## Where we are (as of 2026-12-29)

**Live:**

- The gateway and the identity, tenant-directory, content, conference, program, sponsors, cfp and ticketing subgraphs.
- `konf-notifications`, a separate Worker (phase 1).
- Most public reads on the site go through the API.
- Kontroll runs on identity login and the API.
- The site reads domain verification from D1 since 2026-12-29 (#2207).
- Conference settings phases 1 to 3 are in D1. Phases 4 and 5 remain (see [DATA_OWNERSHIP.md](./DATA_OWNERSHIP.md)).

**Not moved yet:**

- Organizer roles on the site still come from Sanity (#2101).
- Speakers' proposal writes and organizer review still use tRPC and Sanity (#2210, #2079).
- All 19 crons run on Vercel (#1769).

Migration work paused around 2026-11-10 and restarted on 2026-12-29 with the plan below.

## Work streams

```text
A Access      Workers part of #2128 -> production deploy -> #2128 (site) -> 1 week without drift -> switch orgs
                |        #2108 -> 1 week shadow -> #2110 reviewer roles --+
                +-> E API clients #2115 -> MCP, konfctl                   |
B CFP         #2120 + #2156 -> #2302 API gaps -> speaker editor #2210 -> #2079 organizer review
C Onboarding  #2119 -> 2027 edition        #2179 -> self-serve sign-up
              Stripe keys -> #2129 checkout
D Operations  alerts #1895 | Workers Paid #1929 -> crons #1769
F Data        settings phase 4, #2091, #1868
G Retire Sanity for structured data: needs A, B, D and F
```

A, B, C and D run in parallel. E starts when #2128 merges, because both change identity and `packages/tenancy/src/authz.ts`. F fills a free lane.

| Stream                 | Now                                                                    | Next                                                               | Waiting for                                          | Milestones         |
| ---------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------ | ---------------------------------------------------- | ------------------ |
| A. Access              | #2128: split so the Workers ship before the site, then security review | #2108 during the drift week, then #2110                            | Identity login on for each organization              | Platform 7         |
| B. CFP                 | #2120 and #2156                                                        | #2302, then submit, edit and withdraw together (#2210), then #2079 | Secrets for `konf-notifications`                     | Platform 8, 9      |
| C. Onboarding, revenue | #2119, top priority                                                    | 2027 edition, #2179, #2254, then checkout (#2129)                  | Dates for the next edition; Stripe keys for checkout | Platform 3, 10, 14 |
| D. Operations          | Uptime and Sanity-fallback alerts (#1895)                              | First cron moves (#1769)                                           | Workers Paid                                         | Platform 4, 5, 12  |
| E. API clients         | Not started                                                            | #2115, then MCP and konfctl                                        | #2128                                                | Platform 11        |
| F. Data                | Not started                                                            | Settings phase 4, #2091, #1868                                     | A free lane                                          | Platform 2, 13     |
| G. Retire Sanity       | Not started                                                            | Remove remaining structured reads and writes                       | A, B, D and F                                        | Platform 13        |

### Who does what

- **Øyvind (`randax`):** stream D (#1895, #1870, #2307, then #1769 after Workers Paid) and the remaining Sanity reads in stream F (#1868).
- **Hans (`Starefossen`):** streams A, B and C, then E. The rest of stream F has no owner yet.
- `services/identity`, `services/tenant-directory`, `services/cfp` and `api/src/gateway.ts` belong to streams A to C until #2303 and the Workers part of #2128 have merged.

### Where the streams meet

- The speaker editor does not need stream A. Organizer review can start on organization roles, but reviewers from outside the organization need #2110.
- The API still lacks drafts, late-submission links and other things the form relies on (#2302).
- The 2027 CFP opens on the current speaker editor, expected in late January. The editor moves to the API after that CFP closes.
- Web push for new and withdrawn proposals (#2220) ships before the editor moves.
- `api/public-schema.graphql`, `src/lib/konf-api/graphql-env.d.ts` and `pnpm-lock.yaml` conflict often. Merge one API contract PR at a time, and regenerate these files instead of merging them by hand.
- Only one stream at a time adds migrations to a given service database.
- All Workers share one production approval. Batch compatible merges, but deploy a role switch alone.

## Decisions taken

2026-12-29:

- Run streams A to D in parallel, in the order above.
- The 2027 CFP opens on the current speaker editor. Creating the 2027 edition comes first; it starts as a draft.
- If the API is down for more than 10 minutes, `/admin` refuses organizers, also in organizations that have not switched role source. There is no fallback to Sanity, because that could give removed organizers their access back.
- Keep both one-week waits in stream A. The aggressive mode from 2026-11-06 covers D1 data, not admin rights.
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
