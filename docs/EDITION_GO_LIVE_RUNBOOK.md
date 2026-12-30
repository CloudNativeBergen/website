# Edition Go-Live Runbook

How to take a draft edition live, what to do when it stops, how to take an edition down, and what to do if it cannot go live in time. The design is in [EDITION_LIFECYCLE.md](EDITION_LIFECYCLE.md#taking-a-draft-live-2308).

> **How sure is this?** The steps and messages were read from the code on 2026-12-29. No draft has been taken live in production yet. Lines marked **Rehearsal** are not settled by reading the code. Only the [rehearsal](#4-rehearsal) can show them.

**Words used here**

- **Short address:** `<org>.konf.run`. It moves from edition to edition.
- **Dated address:** `<org>-<year>.konf.run`. It belongs to one edition and never moves.
- **Old and new database:** Sanity and D1. A draft keeps its settings in the old one. Going live copies them to the new one.
- **Kontroll:** the control plane, [my.konf.app](https://my.konf.app). Its button is called **Publish**. The API calls the same thing "live".

**Two rules**

1. **Publishing has no undo button.** Read [section 2](#2-take-an-edition-down) before you publish.
2. **Never set KontainerKonf 2026 back to draft.** Domain checks for all organizations go through its address ([DATA_OWNERSHIP.md](DATA_OWNERSHIP.md)).

## 1. Take a draft live

**Who can do it:** an owner or admin of the organization, signed in to Kontroll. The API also accepts a platform operator who acts for the organization.

### Before you publish

Open `/admin/settings` on the **dated address of the draft**. Check that the title at the top is the new edition.

> **Organizer roles from Kontroll.** If the organization has switched its organizer roles to Kontroll ([AUTHORIZATION.md §5.1](AUTHORIZATION.md#51-phase-1b-runbook-switching-an-org-to-identity-2101)), nobody has an organizer role on a draft's address, so `/admin` refuses everyone there. No organization had switched on 2026-12-29. Do not switch one while it prepares a draft.

1. **Dates & Timeline.** Check Start Date and End Date. Set CFP Start Date, CFP End Date, CFP Notify Date and Program Release Date. Kontroll does not ask for these four when it creates an edition. The CFP is open from the start day to the end day, both included, in Oslo time.
2. **Topics & Formats.** At least one topic and one format. Without them the CFP page takes no proposals.
3. **Communication.** The new edition has copies of the earlier edition's email addresses and Slack channels. Change them **before you publish**, or decide to keep them. The weekly sales update goes out on Mondays at 09:00 UTC. A draft created in Kontroll does not get it, unless the site cannot read the edition's status that day. Once the edition is live, the update goes to the channel in Sales / Weekly Update Channel, also when that is still the earlier edition's. Messages about proposals and sponsors use the copied channels already while the edition is a draft.
4. **Ticketing and Registration.** Ticketing is not copied, and registration starts switched off. An edition that sells tickets needs a paid plan to go live. Only a platform operator can change the event IDs.
5. **Venue Information.** Venue and city are copies too.
6. **Visibility.** A new edition is "Unlisted". It stays unlisted after you publish, until you change it. Choose "Live — publicly listed and indexed" if search engines should find it.
7. **Addresses.** Open the dated address of the new edition **and** an own address of the earlier edition, see below. Both must work.

An operator also checks the edition's rollout flags ([PLATFORM.md](PLATFORM.md)). If `api_read` is on, `d1_write` must be on. If both are off, later changes in `/admin/settings` do not reach the public API.

#### The earlier edition must keep an address of its own

The short address leaves the earlier edition. That edition then needs another **verified** address, or the site refuses to move the short one.

1. Open `/admin/settings` on the earlier edition. Look under Domain Verification.
2. If it has a verified dated address or a verified custom domain, you are done.
3. If not, add a custom domain and verify it ([ONBOARDING_CHECKLIST.md 4.2 to 4.4](ONBOARDING_CHECKLIST.md#42-custom-domain--the-customer-claims-it--customer)). This needs a paid plan, a DNS record, and an operator who attaches the domain in Vercel. Start days before you publish.
4. Do not try to type in a dated `konf.run` address. The site refuses an address that the platform has not given to that edition.

### Publish

1. In Kontroll, open the organization and then the new edition. The page heading is "Conference settings".
2. Under **Lifecycle**, check "Current status: draft".
3. Click **Publish**. Read the text. Click **Yes, publish conference**.
4. Wait for the answer. Do not close the page. Only one person should publish at a time.
5. Look the answer up in [Answers](#answers-and-what-to-do).

### What happens, in order

1. The draft's settings are copied to the new database.
2. The site moves the short address to this edition. If another edition starts later, or starts on the same day, that edition keeps it.
3. The edition becomes `live`.
4. The settings are published, and the public API shows the edition.
5. The site drops its cached pages for the edition's addresses.

If it stops before step 3, the edition is still a draft, but the short address may already have moved on the site. If it stops later, the edition is live but not finished. **In both cases, publish again.** Publishing a live edition again copies nothing, so later edits are safe.

### Check afterwards

**First:** does another edition of the organization start on the same day or later, and already have the short address? Then that edition keeps it. This is not an error, and publishing again does not change it. Use the new edition's dated address in points 5 and 6, and skip point 2.

1. Reload the edition in Kontroll. It says "Current status: live".
2. Open the short address in a private window. It shows the new edition.
3. Open the new edition's dated address. It shows the new edition.
4. Open the earlier edition's own address. It still shows the earlier edition.
5. Open `/cfp` on the short address. Within the CFP dates it has the button "Submit your proposal".
6. Ask the public API, once with the short address and once with the dated address:

   ```sh
   curl -s https://api.konf.app/graphql \
     -H 'content-type: application/json' \
     -H 'origin: https://<org>.konf.run' \
     -d '{"query":"{ conferenceLifecycle conference { title startDate cfpStartDate cfpEndDate } }"}'
   ```

   It answers `live`, the new title and the right dates.

7. Change one small setting in `/admin/settings` and reload. The change is there. If the save is refused with "These settings cannot be saved right now. Wait a minute and try again.", do that. If it asks for a Konf sign-in, sign out and in again, then retry: a live edition can need that where the draft did not.

If point 2 or 6 shows the earlier edition, publish again. If it is still wrong, contact the platform operator.

### Answers and what to do

Kontroll shows these texts. The API's `reason` is in brackets, for operators.

| Answer                                                                                                                            | What it means                                                                       | What to do                                                                                                                                                         |
| --------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| "Conference published."                                                                                                           | Finished.                                                                           | Do the checks above.                                                                                                                                               |
| "The conference was published, but these ticketing settings differ …"                                                             | It is live. See [Mismatch warning](#mismatch-warning).                              | Do the checks above, then handle the mismatch.                                                                                                                     |
| "… the ticketing settings could not be compared …"                                                                                | It is live. The comparison failed.                                                  | Publish again to compare.                                                                                                                                          |
| "the edition is live, but its settings are not published yet; go live again to finish" (`GO_LIVE_INCOMPLETE`)                     | Step 4 failed. The public API may show no conference on the short address.          | Publish again **now**. If the same answer comes back, contact the operator.                                                                                        |
| "the edition is live, but the website was not refreshed and may show old content; go live again to finish" (`GO_LIVE_INCOMPLETE`) | Step 5 failed.                                                                      | Publish again.                                                                                                                                                     |
| "this edition has no settings in the new database, so this change cannot be made; …" (`EDITION_NOT_REGISTERED`)                   | The edition has no row in the new database. Nothing changed.                        | Contact the operator, who adds the row ([EDITION_LIFECYCLE.md](EDITION_LIFECYCLE.md#an-edition-d1-does-not-know-2312)). Then publish again.                        |
| "the edition changed meanwhile; try again" (`EDITION_CHANGED`)                                                                    | The edition, its flags or the short address changed during the call.                | Reload, check the status, publish again.                                                                                                                           |
| "the short address is the only address of the edition that has it now; give that edition another address first" (`LAST_ADDRESS`)  | The earlier edition would be left without an address. This edition is not live.     | Give the earlier edition [an address of its own](#the-earlier-edition-must-keep-an-address-of-its-own). Then publish again.                                        |
| "this edition reads its settings from the new database but does not save them there; …" (`API_READ_WITHOUT_D1_WRITE`)             | `api_read` is on and `d1_write` is off. Nothing changed.                            | **Needs the owner:** a flag is changed with SQL in the production database ([PLATFORM.md](PLATFORM.md)). Then publish again.                                       |
| "After you upgrade, publish again." (`PLAN_REQUIRED`)                                                                             | The edition sells tickets and the plan does not include that.                       | Reload and read the status. Upgrade the plan, then publish again. If the status is already "live", it may not be public yet.                                       |
| "endDate is before startDate", or a message about one field                                                                       | A setting in the draft is not valid. This edition is not live.                      | Correct it in `/admin/settings` on the dated address. Publish again.                                                                                               |
| "refused by the site (platform_host_unavailable)" (`PLATFORM_HOST_UNAVAILABLE`)                                                   | `PLATFORM_DOMAIN_SUFFIX` on the site is missing or wrong. This edition is not live. | The operator corrects it and redeploys ([ONBOARDING_CHECKLIST.md 0.2](ONBOARDING_CHECKLIST.md#02-platform_domain_suffixkonfrun-on-the-website-project--operator)). |
| "refused by the site (domain_claimed)" (`DOMAIN_TAKEN`)                                                                           | On the site, another organization has the short address. This edition is not live.  | Contact the operator. Repeating does not help.                                                                                                                     |
| "refused by the site (not_an_edition)" (`INVALID_INPUT`)                                                                          | The site does not know this edition in this organization. This edition is not live. | Contact the operator. Repeating does not help.                                                                                                                     |
| "Nothing was published. The status of this conference is … now, and the page showed another status."                              | Somebody changed the status after you opened the page.                              | Reload and read the status before you decide.                                                                                                                      |
| "This conference cannot be published here yet. That goes through another conference in the organization …"                        | The organization has no other edition that has left draft and has its own address.  | Contact the operator. An owner cannot publish an organization's only edition ([#2325](https://github.com/CloudNativeBergen/website/issues/2325)).                  |
| "You do not have permission to edit this conference."                                                                             | You are not an owner or admin here.                                                 | Ask an owner or admin to publish.                                                                                                                                  |
| "Changing conference lifecycle needs identity sign-in."                                                                           | Kontroll has no valid Konf sign-in for you.                                         | Sign out, sign in, publish again.                                                                                                                                  |
| "Conference not found."                                                                                                           | The edition is not in this organization, or it has no address.                      | Check that you opened the right organization. Then contact the operator.                                                                                           |
| "The conference API did not accept the change. Try again, …" or "Could not update lifecycle."                                     | A general error. **The outcome is unknown.**                                        | Reload, read the status, publish again. If it repeats, contact the operator with the time.                                                                         |

### Mismatch warning

The warning names one or more of: Checkin event ID, Tito account slug, Tito event slug. The old and the new database have different values. Going live never copies these three and never stops because of them.

1. Do not wait with the CFP. The mismatch does not affect it.
2. The website uses the value in the old database for tickets. Open `/admin/settings` on the edition, find **Ticketing**, and check that it is right.
3. Send the names from the warning to the operator.
4. The operator opens **Ticketing** in `/admin/settings` on the edition and checks the event IDs. The form shows the ones in the old database, so they can be the wrong ones, for example after a save that answered "Only partly saved".
   - **The event IDs shown are right:** click **Save** without changing anything. This copies them to the new database and replaces the ones there. Nothing else in the form is saved.
   - **They are wrong or old:** do not save the form unchanged, because that puts the old value back in the new database. Enter the right event ID and save. That writes both databases when `d1_write` is on for the edition. When it is off, it writes the old one only.

   Only a platform operator can do this. The unchanged save is refused when the form has no event ID, and when `d1_write` is off for the edition. Then nothing is saved. A blank ID is never copied. To remove an ID that only the new database has, enter it, save, clear it and save again (this needs `d1_write` on). Between the two saves the website uses that event, so **do not do this while tickets are on sale**.

5. Publish again. The warning is gone when the databases agree.

## 2. Take an edition down

There is no undo. What the code supports is: close what is open, put an "archived" notice on the homepage, and leave the short address where it is. Going back to draft or moving the short address back is not something an organizer or operator can do from the app.

**If only a date, text or address is wrong, do not take the edition down.** Correct it in `/admin/settings`.

### Steps

**Use the edition's own address in every step and check:** its dated address, or its own custom domain. The short address can belong to another edition, and then you would close the wrong CFP. Before each save, check that the title at the top of `/admin/settings` is the edition you take down.

1. **Tell people.** Decide who tells speakers, sponsors and ticket holders. Proposals already sent stay on this edition.
   _Check:_ one named person has this task.
2. **Archive.** In Kontroll, open the edition. Under Lifecycle, click **Archive**, then **Yes, archive conference**. This changes the status only. It does not close the CFP or registration.
   _Check:_ after a reload it says "Current status: archived", and the API query [above](#check-afterwards), with the edition's own address as `origin`, answers `archived` and the right title.
3. **Close the CFP.** In `/admin/settings`, under Dates & Timeline, set CFP End Date to yesterday. Set CFP Start Date to the same day or earlier.
   A late-submission link that an organizer has already sent keeps working until it expires: 3 days by default, 30 at most. It cannot be withdrawn. Ask the organizers who has sent one, and tell those who received it.
   _Check:_ `/cfp` no longer has the button "Submit your proposal".
4. **Stop registration.** Under Registration, switch off Registration Enabled. If tickets are on sale, also stop the sale at the ticket provider. The switch does not do that.
   _Check:_ the homepage and `/tickets` have no way to buy. The provider's own sales page is closed.
5. **Hide it from search engines.** Under Visibility, choose "Unlisted".
   _Check:_ the card shows "Unlisted" after a reload.
6. **Stop the weekly Slack update.** Under Communication, empty Sales / Weekly Update Channel. Archive does not stop the update.
   _Check:_ the field is empty after a reload.
7. **Stop scheduled social posts.** In `/admin/marketing/posts`, click **Unschedule** on every post that is scheduled. Archive does not stop them.
   _Check:_ after a reload, no post in the list is scheduled.
8. **Look at the homepage** in a private window. Archive refreshes the site's cached pages. If that fails, Kontroll does not say so. If the notice is missing, save something in `/admin/settings`: that refreshes them too. Without a refresh it can take up to 24 hours.
   _Check:_ the homepage shows the notice "<title> has ended" on the edition's own address, and on the short address if this edition has it. **Rehearsal:** how fast it shows, and which other pages still work.

Good to know:

- The notice says that the conference has ended. The page has no form for changing that text.
- The site reads the status from the API only when `api_read` is on for the edition. With the flag off, Archive does not change the website. Steps 3 to 7 still work.
- Kontroll shows the Archive button on a draft too, but it does not work there. For a draft, do steps 3 to 7 only.
- Daily reminders to speakers continue until the end date has passed. There is no switch for them. Tell the speakers first.
- `/volunteer` still accepts applications after Archive. There is no switch for it. Tell the people who handle volunteers.
- To open the edition again, click **Publish** in Kontroll. Then set the dates, registration, visibility and channel back by hand.

### Needs the owner

Stop here and ask the owner. Do not try these on your own, and do not invent a command.

| Wanted                                             | Why it needs the owner                                                                                                                                                                                                                                                                                                                      |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Give the short address back to the earlier edition | Publishing the earlier edition again does not do it: an edition that starts earlier never takes the address. The operator call `repointAlias` changes the new database only. The list of addresses in the old database must be changed by hand in the same operation, or the site and the API show different editions. No procedure exists. |
| Set the edition back to `draft`                    | Kontroll has no button. The API refuses it with `D1_WRITE_ON` when the edition saves its settings in the new database, with `HOLDS_SHORT_ADDRESS` while it holds the short address, and with `ONLY_LIVE_EDITION` when no other edition is live. A way round these refusals would write directly to a production database.                   |
| Mark the edition as "cancelled" and not "archived" | The API supports it, but neither Kontroll nor `/admin` has a button.                                                                                                                                                                                                                                                                        |
| Hide the edition from the public API               | An archived edition is still shown there, with the status `archived`. Only the change to `draft` takes it out.                                                                                                                                                                                                                              |

If a change to draft was made and stopped, the answer is `DRAFT_INCOMPLETE`: the edition may or may not be public. Set `draft` again to finish. If that is refused, set `live`.

## 3. Fallback: open the CFP on the draft

Use this when the edition cannot go live before the CFP must open. The website opens a CFP by its dates, not by the edition's status.

1. Do [Before you publish](#before-you-publish), points 1 to 3, on the draft. Set CFP Start Date to today or earlier.
2. Open `https://<org>-<year>.konf.run/cfp` in a private window. It has the button "Submit your proposal".
3. **Rehearsal:** sign in as a speaker who is not an organizer, send a proposal, and see it in `/admin`. Do this before you announce the address.
4. Announce the **full dated address**. It keeps working after the edition goes live.
5. Publish as soon as you can. The proposals belong to the edition, so they stay with it.

| Works on the draft's dated address                                           | Does not work                                                                                               |
| ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| The website's pages, for anyone who has the address                          | The short address. It still shows the earlier edition, and so do old links to its `/cfp`.                   |
| The CFP page and the proposal form                                           | The public API. It shows no conference and no CFP for the draft, so apps that use it cannot send proposals. |
| Settings in `/admin`, see the note on [organizer roles](#before-you-publish) | Search engines. The draft is unlisted.                                                                      |
| CFP messages in the draft's CFP Notification Channel                         | Changing the draft's settings through the API: `EDITION_IS_DRAFT`. Use `/admin/settings`.                   |
|                                                                              | The weekly sales update in Slack. It starts when the edition is live.                                       |

## 4. Rehearsal

On the demo organization KontainerKonf, with a 2028 edition. **That edition does not exist yet.** An owner creates it in Kontroll with "Create next edition".

Know this before you start:

- Going live moves `kontainerkonf.konf.run` to the 2028 edition. It does not come back. The owner accepted that on 2026-12-29.
- KontainerKonf 2026 keeps `kontainerkonf-2026.konf.run`. Do not change its status or its addresses.
- Do the steps in this order. The fallback can only be rehearsed while the edition is a draft.

Fill in the result with the date and what you saw. An empty result means "not tested".

| #   | Do                                                                                       | Expected                                                                          | Result |
| --- | ---------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | ------ |
| 1   | Create the 2028 edition. Do not enter a domain.                                          | "Next edition created." The status is draft.                                      |        |
| 2   | Open the short address and both dated addresses.                                         | The short one and 2026 show 2026. The 2028 one shows 2028.                        |        |
| 3   | Sign in to `/admin` on the 2028 address as an organizer.                                 | Sign-in works, and the settings are those of 2028.                                |        |
| 4   | Do [Before you publish](#before-you-publish). Change the title too. Open the CFP.        | Every save works. Channels and emails are not those of 2026.                      |        |
| 5   | Send a proposal on the 2028 address as a speaker who is not an organizer.                | It is received, and an organizer sees it in `/admin`.                             |        |
| 6   | Ask the public API with the 2028 address.                                                | `conference` is null, with an error.                                              |        |
| 7   | Open the 2028 edition in Kontroll as a member who is not an owner or admin.              | No Publish button.                                                                |        |
| 8   | Publish as an owner or admin. Note the time and the full answer.                         | "Conference published."                                                           |        |
| 9   | Do [Check afterwards](#check-afterwards), points 1 to 7. Note how long each change took. | All correct, with the title and dates from step 4.                                |        |
| 10  | Look for the proposal from step 5.                                                       | It is still there, for the speaker and the organizer.                             |        |
| 11  | Publish again.                                                                           | "Conference published." The edit from step 9 is kept.                             |        |
| 12  | Open `kontainerkonf-2026.konf.run`, and re-check a custom domain of any organization.    | 2026 is shown. The domain check works.                                            |        |
| 13  | Do [Take an edition down](#steps), steps 2 to 8. Look at more pages than the homepage.   | Every check passes. Note what the other pages show, and how long the notice took. |        |
| 14  | Publish again and set the settings back.                                                 | The homepage is back.                                                             |        |

The rehearsal does not show the refusals, a stopped go-live, a mismatch or a ticketed edition. Those stay read from the code.
