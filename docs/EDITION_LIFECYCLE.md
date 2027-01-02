# Edition Lifecycle: Next Edition, Archiving, and Triggers (#1990)

Status: Design doc (part of #1772, resolving #1990). Decisions ratified 2026-11-06.

## 1. Current State

Lifecycle state is split across stores:

- **Tenant-directory D1:** Stores `conferences.lifecycle` (`draft | live | cancelled | archived`, updated in PR #2015).
- **Sanity homepage override:** Sanity `lifecycleStatus` (`cancelled | archived`, `sanity/schemaTypes/conference.ts:2229-2248`) acts as a homepage presentation toggle (`src/lib/homepage/lifecycle.ts:25-50`). Tenant-directory D1 `lifecycle` is the authoritative source of truth.
- **Ended editions:** Editions whose `endDate` has passed remain `live` indefinitely until archived. There is no auto-archive timer.
- **Existing create-edition flow:** The new-edition wizard (`src/app/(admin)/admin/settings/new-edition/page.tsx`) calls `api.conference.createEdition` (`src/server/routers/conference.ts:1520-1685`), cloning Sanity settings into a new document with `visibility: 'unlisted'`. It does not provision tenant-directory D1 or conference D1 rows; the `provisionConference` mutation does (docs/PROVISIONING_API.md). Neither takes the short address from the live edition (#2119).
- **Tenant provisioning (#1924):** Inserts conferences with `lifecycle: 'draft'`, hiding them from the public API. Going live publishes them (#2308, see §2).

## 2. Lifecycle State Machine

```
               ┌─────────────┐
               │    Draft    │
               └──────┬──────┘
                      │ Publish (checks live-edition quota)
                      ▼
               ┌─────────────┐
        ┌─────►│    Live     ├─────┐
        │      └──────┬──────┘     │
        │             │            │ Start guided archive workflow
Manual  │             │ Cancel     │ (checklist + confirmation)
reopen  │             │            ▼
(op only)             │     ┌──────────────┐
        │             │     │   Archived   │
        │             │     └──────────────┘
        │             ▼
        │      ┌─────────────┐
        └──────┤  Cancelled  │
               └─────────────┘
```

- **States:**
  - `draft`: In preparation. The edition's own host does not resolve in the API, except on the operator lane, where platform operators and members of the organization can name it (#2325, see [AUTHORIZATION.md](AUTHORIZATION.md#4-role--action-matrix)). The website reads this state in two places: to skip drafts in the weekly Slack update (#2332), where an edition without a directory row still gets one, and to refuse the workshop reminder (#2325). The reminder mails attendees, so it is refused when the state cannot be read too, and for an edition without a directory row. A live edition is read from the hosts on its domain list, or from its own `<org>-<year>` or `<org>` address when the directory's row for that address names it; an edition with neither a verified domain nor such an address is refused. With [`KONF_API_DISABLED=1`](./PLATFORM.md) nothing is read: every reminder is refused and the weekly update is sent. A new organization's first edition is registered as a draft, so until it is taken live it gets no weekly update, even when its visibility is public. Anyone with the `<org>-<year>` address can open the pages, but they are `unlisted` (noindex, no sitemap). Registration closed; CFP closed until its dates are set.
  - `live`: Active edition. Publicly routed. Exactly one edition holds the bare `<org>.konf.run` alias unless extra concurrent live editions are licensed.
  - `archived`: Ended edition. Permanent historical record at `<org>-<year>.konf.run` and `<year>.<customDomain>`. Admin is read-only; programme and content frozen. That is the design: today Archive changes only the status, and `/admin` stays editable. Stores `archived_by` and `archived_at`.
  - `cancelled`: Explicit abort before or during event. Public homepage shows cancellation notice.
- **Transitions and Drivers:**
  - `draft -> live`: `setConferenceLifecycle` with the edition's id, see "Taking a draft live" below (#2308). Kontroll has a **Publish** button for it; `/admin` has none. Step by step: [EDITION_GO_LIVE_RUNBOOK.md](EDITION_GO_LIVE_RUNBOOK.md). The design adds guardrails: valid dates, contact email, verified domain, and quota check against the org's live-edition allowance. If ready, bare platform alias points here.
  - `live -> archived`: Deliberate guided workflow initiated by an organizer or operator in Kontroll or `/admin`. Never automatic. Requires completing a checklist and explicit confirmation. Records `archived_by` and `archived_at`.
  - `live -> cancelled` / `draft -> cancelled`: `setConferenceLifecycle` in the API, or `conference.updateLifecycleStatus` on the site. The design is a manual action with a type-to-confirm dialog, but no page shows that form today: `EditConferenceCard` with the `lifecycle` fieldset is only in Storybook.
  - `archived -> live`: Restricted to platform operators. Re-evaluates subscription live-edition quota before reopening. That is the design: today an owner or admin can publish the edition again.
- **Gap Period & Bare Host Routing:**
  - When an event ends, the bare `<org>.konf.run` host (and root custom domain) continues serving the ended edition with a "Conference ended — see you next year" banner until the next edition goes `live`.
  - The move happens in one place (#2119): `setConferenceLifecycle` putting an edition `live`. Tenant-directory asks the site to move the entry in `conference.domains[]`, then updates its own alias row together with the lifecycle. If the site cannot be reached, the edition stays unpublished. Publishing again finishes a move that stopped halfway. An edition that starts later keeps the address.
  - The move never takes an edition's last address. If the edition holding the short address has no other host of its own that the site serves (a wildcard entry does not count), the site refuses with `last_address`, nothing changes, and the new edition stays unpublished. Give the older edition a custom domain first. Its permanent `<org>-<year>` host works too, but only if the platform has already allocated it to that edition: the site admin refuses to add one that is not allocated.
  - After a move the site drops its caches for every host of both editions, not only the short address. When the address stays with a later edition, it drops them for the edition being published. For an edition of an organization without a short address, `POST /api/provisioning/service/alias` takes `{ orgId, conferenceId }` alone: it drops the caches for that edition's hosts and writes nothing. Tenant-directory sends that form last on every go-live, also when no address moved, and after every change to `cancelled` or `archived`. There a failed refresh is only logged, because the change itself is done. Setting the same status again tries the refresh again. A change to `draft` does not refresh the site. A lifecycle change made in the site's own admin drops the caches for the edition it is made on.
  - `conference.updateLifecycleStatus` on the site waits up to 40 seconds for a lifecycle change, and 5 seconds for other API calls. Without an answer it says that the outcome is unknown. Saving the same choice again finishes the change. No page on the site shows the lifecycle form today, so this covers direct calls only. Kontroll calls the API itself and has no limit of its own.
  - An edition without a `conferences` row in D1 (made by the wizard and not backfilled) cannot be published this way, so the address stays where it is. See "An edition D1 does not know" below.
  - Archiving edition N locks its content but keeps serving the ended-edition banner on the bare host until edition N+1 transitions from `draft` to `live`.

### An edition D1 does not know (#2312)

An edition can be in Sanity without a row in D1, for example when the wizard made it. The tenant-directory backfill registers it as a `draft`, unless Sanity says it is cancelled or archived: Sanity cannot tell a live edition from a new one. Until it is live, its hosts resolve in the API only on the operator lane, and it gets no weekly Slack update. Both also apply to an edition that was in use before the backfill.

To take it live:

1. Check in `/admin/settings` that its Visibility is what you want once it is live. Step 2 inserts the row unpublished, and step 3 publishes it. From then on, the public API lists an edition with public visibility on the organization's other hosts. To keep it off those lists, set it to "Unlisted".
2. Give it a row in the conference D1. `setConferenceLifecycle` refuses to take it live without one, with `EDITION_NOT_REGISTERED`, and changes nothing.
   - Generate the SQL: `fnox exec -- pnpm backfill:conference -- --only settings-phase3 --out tmp/backfill`. This inserts new rows with every column.
   - The file has one `INSERT` for every edition of every organization, and `--only settings-phase3` still overwrites the ticketing and workshop settings of the ones that have a row. Keep only the statement for this edition.
   - Never use `--all-columns`. It overwrites every setting of the existing rows with old Sanity values.
   - Apply the file, check and delete it as in [DATA_OWNERSHIP.md](DATA_OWNERSHIP.md#running-the-conference-backfill), steps 3 to 5.
3. Call `setConferenceLifecycle(status: live, conferenceId: "...")` from a host of the organization that resolves, as described below.
4. If the organization has no short address in D1, run the tenant-directory backfill again. It adds the address now that the edition is live.

If the organization has no other host that resolves, because this is its only edition, make the call on the operator lane from the draft's own host (#2325). Do not apply the backfill to such an organization if its edition is live today.

### Taking a draft live (#2308)

To do it, follow [EDITION_GO_LIVE_RUNBOOK.md](EDITION_GO_LIVE_RUNBOOK.md). This section explains how it works.

An owner or admin of the organization, or a platform operator, calls `setConferenceLifecycle(status: live, conferenceId: "...")` from a host of the organization that resolves. On the operator lane that can be the draft's own host (#2325); elsewhere it must be another edition's, such as the previous one's, because the draft's host does not resolve until the edition is live. `conferenceId` works only with `status: live`, for a draft or an edition that is already live. An id outside the organization answers `NOT_FOUND`, like an id that does not exist.

While the edition is a draft, Sanity holds its settings. Once it is live, D1 holds them. The steps, in order:

1. The conference service copies the settings from Sanity to the edition's D1 row.
2. The site moves the short address, unless a later edition has it.
3. Tenant-directory sets the edition `live`, together with its own copy of the short address.
4. The conference service publishes the row, and the public API shows the edition.
5. The site drops its caches for the edition's hosts.

A stop before step 3 leaves the edition a draft, but the site may already have moved the short address to it. A failure in step 4 or 5 answers `GO_LIVE_INCOMPLETE`: the edition is live, but not finished. In both cases, make the same call again, and do not leave it half done: until the call succeeds, the site and the API can disagree about the short address. A repeat on a live edition does not copy from Sanity, so edits made since are kept.

The answer's `bindingMismatch` names the ticketing settings that differ between Sanity and D1. They are never copied and never stop the go-live. Show them to whoever published. Null means they could not be compared. To repair a difference, a platform operator saves the Ticketing settings in `/admin/settings` without changing them: that copies the event IDs shown, which are Sanity's, to D1 and writes nothing else. It is refused when `d1_write` is off or when no event ID is shown, and a blank ID is never copied. If D1 has the right value and Sanity the old one, enter the right value and save instead. A save that changes another ticketing field leaves the event IDs in D1 alone, and so does every save by an organizer, because only an operator may change them. The exception: after a save that answered "Only partly saved", saving again in the same form also writes the event IDs that save changed, so typing the old value back undoes it in both.

Reopening a cancelled or archived edition skips step 1, and so does a repeat on a live one. Before the first write, the edition must have a row in the conference D1, and the plan is checked on the ticketing settings in Sanity. Step 4 checks the plan again, on the settings in both D1 and Sanity. `PLAN_REQUIRED` on an edition that is already live can mean that it is live but not published; if it was published before, it still is. Upgrade the plan and go live again.

**Setting `draft` again** takes the conference row down first and changes the lifecycle second. The edition then disappears from the public API. If either step fails the answer is `DRAFT_INCOMPLETE`: the change is not finished, and the edition may or may not be public. Set `draft` again to finish, or go live to publish it. If setting `draft` again is refused, set `live`. `draft` on an edition that is already a draft takes the row down again. Do not set `draft` and `live` on the same edition at the same time. If that happens, repeat the one you want.

**Clearing the override** (`status: null`) never finishes a stopped change. On a live edition whose settings are not published it is refused with `EDITION_NOT_PUBLISHED`: set `live` to publish the edition, or `draft` if it should not be public. It cannot see a failed step 5, so follow `GO_LIVE_INCOMPLETE` and go live again. Clearing the override in `/admin` still publishes the edition for an organization with `d1_write`, because that save writes the settings too.

**There is no supported undo.** `repointAlias` refuses a draft and changes D1 only, so moving the short address back also needs a manual edit in Sanity. What an operator can do is in [the runbook](EDITION_GO_LIVE_RUNBOOK.md#2-take-an-edition-down).

To roll back the Workers, follow the order in [api/README.md](../api/README.md#rolling-back).

Refusals are `BAD_USER_INPUT` with a `reason`:

| Reason                      | When                                                                                                                                                                                            |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `API_READ_WITHOUT_D1_WRITE` | A draft with `api_read` on and `d1_write` off goes live, or is cancelled or archived. Later saves would not reach the public API.                                                               |
| `LAST_ADDRESS`              | The short address is the only address of the edition that has it.                                                                                                                               |
| `EDITION_CHANGED`           | The edition, its flags or the short address changed during the call. Try again.                                                                                                                 |
| `GO_LIVE_INCOMPLETE`        | The edition is live, but publishing the row or refreshing the site failed. Go live again.                                                                                                       |
| `DRAFT_INCOMPLETE`          | The change to `draft` did not finish. Set `draft` again, or go live. If `draft` is refused, set `live`.                                                                                         |
| `D1_WRITE_ON`               | `draft` on an edition with `d1_write` on.                                                                                                                                                       |
| `HOLDS_SHORT_ADDRESS`       | `draft` on the edition that holds the short address.                                                                                                                                            |
| `ONLY_LIVE_EDITION`         | `draft` on the organization's only live edition.                                                                                                                                                |
| `EDITION_IS_DRAFT`          | An operator, owner or admin calls `updateConference` on a draft: going live would replace the edit with Sanity's value. Also the workshop reminder's lock and `repointAlias` on a draft.        |
| `EDITION_NOT_REGISTERED`    | The edition has no row in the conference D1, so it cannot be published, and a draft cannot be cancelled or archived. Nothing was changed. Add the row first, see "An edition D1 does not know". |
| `EDITION_NOT_PUBLISHED`     | `null` on a live edition whose settings are not published. Set `live` or `draft`.                                                                                                               |

A draft that is set to `cancelled` or `archived` has its settings copied first too, because D1 holds them from then on.

On the site, a save needs to know whether D1 holds the edition's settings. If that lookup fails, a remembered "no" is not trusted, because the edition may have gone live since. The save is refused and can be tried again.

If `PLATFORM_DOMAIN_SUFFIX` on the site is unset or names another zone, a move of the short address is refused with `PLATFORM_HOST_UNAVAILABLE` and nothing changes.

## 3. The 'Create Next Edition' Flow

A single idempotent operation callable by organizers or operators:

1. **Sanity write:** Creates `conference` document with `registrationEnabled: false`, `visibility: 'unlisted'`, and `lifecycleStatus: null`.
2. **Tenant-directory D1:** Inserts `conferences` row with `lifecycle: 'draft'`, `slug: <year>`, and inherits org rollout flags. Adds permanent edition domain `<org>-<year>.konf.run`. The bare alias `<org>.konf.run` stays on the previous edition until edition N+1 goes `live`.
3. **Conference D1:** Always inserts the core row, with `published = 0`, whatever `d1_write` is.
4. **Settings copied vs reset:**
   - _Copied:_ Branding, themes, organizers/roles, topics, formats, sponsor tiers, contract templates, and notification channels.
   - _Reset:_ Dates, ticket integrations, proposals, talks, schedule, messages, and reminders.
5. **Idempotency:** Accepts an `Idempotency-Key` stored in `provisioning_requests`.

## 4. Archiving Guided Workflow

Archiving is a deliberate, manual process rather than an automated cron job. An organizer or operator launches the workflow in Kontroll or `/admin` and steps through a mandatory checklist:

1. **Data exports:** Prompt to download attendee lists, financial reports, CFP submissions, and receipts.
2. **Retention clocks:** Triggers privacy cleanup timers (#254): reminder logs purged after 60 days (`docs/SPEAKER_REMINDERS.md:146`), persistent notifications purged after 90 days (`docs/MESSAGING_SYSTEM.md:517`), and talk reviews/messages purged after 24 months (`docs/SPEAKER_ERASURE_RUNBOOK.md:742`).
3. **Sponsor / CRM roll-over:** Opt-in action to copy sponsor contacts and lead statuses into edition N+1's CRM pipeline as renewal leads.
4. **Domain alias hand-over:** Confirms routing. If edition N+1 is already `live`, the bare `<org>.konf.run` alias moves to N+1; otherwise, the bare alias continues serving edition N with the "Conference ended" banner. Permanent year domain `<org>-<year>.konf.run` remains unchanged.
5. **Read-only freeze:** Locks settings, CFP submissions, speaker scoring, and ticket sales. Organizers retain view and export access; edits require operator intervention. Sets JSON-LD `eventStatus` to `EventEnded` and canonical URL to the permanent year host.
6. **Explicit confirmation:** Final confirmation step requiring explicit operator/organizer sign-off. Records `archived_by` (user ID) and `archived_at` (timestamp) in D1 and Sanity.

## 5. Billing Model & Transition Hooks

- **Subscription structure:** Per-organization subscription.
  - Unlimited archived editions included.
  - 1 concurrent `live` edition included.
  - Additional concurrent `live` editions require a paid subscription add-on.
- **Transition hooks:**
  - `draft -> live`: Validates active live editions for the org. If `live_count >= allowed_live_editions`, promotion is blocked until an existing live edition is archived or the org upgrades its plan.
  - `live -> archived`: Decrements active live-edition count, freeing capacity under the subscription quota.
  - `archived -> live`: Requires quota check before allowing an operator to restore an archived edition to `live`.

## 6. Phased Rollout

1. **Phase 1 (Data & Schema):** Enum updated in PR #2015 (`conferences.lifecycle` allows `draft | live | cancelled | archived`). Add `archived_by` and `archived_at` columns. Backfill past editions (CNDN 2024, 2025) to `archived`.
2. **Phase 2 (Create Flow Alignment):** Update `createEdition` to orchestrate Sanity, tenant-directory D1, and conference D1 atomically. Keep bare alias on edition N while N+1 is in `draft` (done for both the wizard and `provisionConference`, #2119); the wizard still writes Sanity only.
3. **Phase 3 (Guided Archiving Workflow):** Build the archiving wizard in Kontroll/admin with the checklist, audit fields (`archived_by`, `archived_at`), and retention clock triggers.
4. **Phase 4 (Billing Enforcement):** Hook concurrent live-edition quota checks into the `draft -> live` transition.
5. **Phase 5 (Gap Period Banner):** Render the "Conference ended — see you next year" banner on the bare host when an edition's `endDate` has passed or when archived without a successor.

## 7. Decisions (2026-11-06)

1. **Deliberate archiving process:** No auto-archive timer, cron job, or warning email cadence. Archiving is a guided workflow with a checklist and explicit confirmation, recording `archived_by` and `archived_at`.
2. **Gap period routing:** The bare `<org>` host keeps serving the last edition with a "Conference ended — see you next year" banner until the next edition is published `live`.
3. **Subscription billing:** Per-org subscription includes unlimited archived editions and 1 live edition; extra concurrent live editions cost extra. `draft -> live` enforces the active live-edition count.
4. **Lifecycle enum in D1:** Completed in PR #2015 (`draft | live | cancelled | archived`).

### Remaining Open Questions

1. **Retention clock start if archiving is deferred:** If an organizer delays the manual archiving workflow for several months post-event, should GDPR data retention clocks start automatically from `endDate`, or only upon explicit archiving?
2. **Gap banner customization:** Should the "Conference ended" banner be purely automatic, or should organizers be able to customize copy and attach an email signup form for the next edition?
