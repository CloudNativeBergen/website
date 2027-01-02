# Speaker Erasure Runbook (RunKonf/platform#52, Phase 1)

How a platform operator answers a **right-to-erasure request (GDPR Article 17)**
from a speaker. It covers who may run the operation, how identity is verified,
the exact steps, and — in its own section, because it is the part that is easy to
get wrong when replying to the person — **what this does not erase.**

**The model is anonymise in place.** The `speaker` document and every reference
to it survive; identifying fields are overwritten and the listed operational
records are deleted or scrubbed. Decided 2026-08-06 over two alternatives:
weakening references for a real delete (several consumers assume a speaker
resolves, so a missed read path becomes a public 500) and cascade delete
(destroys data belonging to people who requested nothing — a co-speaker's talk, a
reviewer's review).

> This runbook is the mechanism. `docs/PRIVACY_OPERATIONS.md` §5 is the
> surrounding DSR process (intake, 30-day deadline, appeal path to Datatilsynet);
> start there and come here when the request is an erasure from a speaker.

**Code:** `src/lib/speaker/erasure.ts` · **CLI:** `pnpm erase-speaker`

---

## The one sentence you may say, and the one you may not

**You may not say "we erased your data."** It would be false. Free text is left
to the retention clocks (owner decision, 2026-08-14), so a mention of an erased
person can survive **up to two years** in a review comment or a message body, and
**indefinitely** in a published talk abstract.

The accurate claim, which is available immediately and needs no caveating:

> We anonymise your speaker record and delete the operational records listed
> below. If you have a Konf login (`id.konf.app`), it is a separate account and
> remains.
> Free-text content authored by or referring to you — talk abstracts and
> outlines, review comments, message bodies — is governed by our stated
> retention periods rather than deleted on request, and some records are
> retained under a legal obligation. The full list is below.

Enumerate the surviving categories from
[what Phase 1 does not erase](#what-phase-1-does-not-erase) in the reply. Do not
summarise them as "some technical data".

---

## Who may run this

| Actor                  | May run it                                   | Why                                                                                                                                                      |
| ---------------------- | -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| An organizer           | **Yes, for their organization**, on the page | The admin Privacy page (`/admin/settings/privacy`). It erases a speaker in full only when the speaker belongs to that organization alone (see below).    |
| **Platform operator**  | **Yes**, with the CLI, after verification    | A speaker is a global, cross-organization person document, and the right belongs to the person. The CLI is the fallback for every case the page refuses. |
| The speaker themselves | Not yet                                      | Self-service (`speaker.eraseSelf`) is Phase 3. Until then a speaker's request is handled out of band.                                                    |

### The admin Privacy page (organizers)

**Admin → Settings → Privacy** (`/admin/settings/privacy`) runs the same core as
the CLI (`eraseSpeakerInPlace`, and `eraseSponsorContactSendRecords` for sponsor
send records; both in `src/lib/privacy/org-erasure.ts`). Verify identity first,
exactly as below. Then:

1. Search by the person's email address. The page shows a dry run, grouped by
   kind, with counts: speaker profile, talks and co-speaker links, co-speaker
   invitations (also those with no speaker document), sponsor contacts, workshop
   signups and the workshop login, and other references. It shows nothing about
   other organizations: "What remains" is always the one line "Data held by
   other organizations is neither shown nor touched here". A talk profile
   snapshot the run cannot clear (step 3e), and Session Feedback it cannot
   finish (step 3d), are listed as kept, with the reason.
2. Type the email address to confirm, and erase. The server plans again from the
   address; it never uses the plan the page showed.
3. File the verification it prints (`CLEAN`, or `NOT CLEAN` with what was found or
   not checked) with the DSR record, as with the CLI in step 5. If a speaker is
   not `CLEAN`, or `ERASED, NOT VERIFIED` (step 5), finish
   with the CLI and the speaker id in that line: the address is gone, so the page
   cannot find the person again.

**A run that stops half-way.** Once anything was written, or may have been, a
later failure ends the run as `NOT CLEAN`, never as failed. Every step keeps its
line:

- `NOT ERASED`: the step failed without writing, or was not reached. Run the
  preview again and erase what is left.
- `OUTCOME UNKNOWN`: the write was sent, but its answer was lost or was a server
  error. For a speaker, re-run the CLI with that speaker id (step 5). For any
  other line, run the preview again.
- `NOT CHECKED`: the step was not done, but an earlier step may have erased its
  data. Run the preview again and erase what is left.
- `NOT VERIFIED`: the check after the write did not run. For a speaker, re-run
  the CLI with that speaker id (step 5). For any other line, run the preview
  again.
- A `mailing list` line: some removals failed, or the run stopped before them, so
  the address may still be on a Resend audience. For failed removals, the
  `[speaker-erasure]` or `[contact-erasure]` log line names them. For a stopped
  run, check the speaker or sponsor audience (the line says which) of each of
  the organization's conferences. Remove the address there by hand.
  `pnpm erase-speaker --commit` cannot do it afterwards, because the erased
  profile no longer has the address. `pnpm erase-sponsor-contact --commit`
  removes it from the sponsor audiences, but of **every** organization, and it
  redacts the send records there too.
- A `Workshop login` line that sends you to the server log: the signups that
  named the login are deleted, or may be, so a new preview may not find it. The
  `[privacy-erasure] logins left` log line has the WorkOS user ids. Check that no
  workshop signup at any conference still has the id, then delete the user in
  WorkOS.

If the page says it got no answer from the server (for example after the
300-second limit), it does not know what was written. Look for the
`[privacy-erasure]` log lines, and re-run the CLI with the speaker id.

**Ids the page does not show.** A document that is not proven to belong to this
organization is counted, never named, and error texts are replaced by fixed
ones. The `[privacy-erasure]` log lines hold the ids and the reasons: `refused`,
`planning failed`, `WorkOS lookup failed`, `residual documents`, `logins left`,
`stopped after a write`. Collect the ids
under `residual documents` from the log: after the erasure the CLI may no longer
find a post by the person's name.

**The organization boundary.** The page acts for one organization only:

- The **speaker profile** is erased in full only when the speaker belongs to
  this organization alone (the same exclusivity rule a speaker merge must pass)
  and the erasure would write no document owned by another organization.
  Otherwise the profile, and the talks that point at it, are left exactly as
  they are, and the page says so. The other organization, or the platform
  operator with the CLI, has to erase it. There is no partial erasure of a
  shared profile.
- **Co-speaker invitations**, **workshop signups** and **sponsor send records**
  are erased at this organization's conferences only. The page does not say
  whether another organization holds any.
- The **workshop login** (WorkOS) is shared by every conference on the
  platform. The page deletes it only when the person has no workshop signup at
  another organization's conference; otherwise it deletes this organization's
  signups and keeps the login. A login WorkOS no longer has counts as deleted.
  A deleted signup frees the seat, but the waitlist is not promoted
  automatically: tell the workshop host.

**What the preview still reveals.** Whether the speaker profile and the
workshop login are kept or deleted. "Kept" tells the organizer that the person
has data somewhere else, but not where or how much. That much is needed to
answer the person honestly.

**Sign-in tokens are global, on purpose.** A full speaker erasure deletes the
person's `emailSignInToken` documents in every organization. They belong to the
person's address, not to a tenant, and a live token is a way into their account.

**Also on erase:** the address is removed from the speaker audiences (Resend)
of this organization's conferences, together with the person's other known
addresses. An unsubscribed contact is removed too. This is also done when no
speaker profile is found, because an opt-out stays on the list after the talk is
gone. It is not done when the only profile found is a shared one that is kept:
the next sync could add the person again, as subscribed. When one profile is
erased and another with the same address is kept, the address is removed. The erase runs at
`POST /api/admin/privacy/erase`, which has its own 300-second limit for the
Session Feedback wait.

**The page refuses**, and the operator uses the CLI, when the dry run has a
refusal, when a social handle of the person is also listed by another speaker
(`--accept-shared-handles`), or when more than five speaker profiles match the
address. The page puts one kind of refusal in words: the person is the only
organizer of a conference of this organization, which an organizer can fix by
adding another organizer. Every other refusal is only counted, and the CLI dry run
and the log show each one.

The audit record is a `privacyErasureLog` document: organizer id,
organization id, time, counts and outcome:
`clean`, `residual` (not clean, also for a run that stopped after a write),
`failed` (nothing was written, also when planning the run failed) or `refused`. A write whose outcome is unknown
adds the count `outcomeUnknown`.
It holds no address and no subject id, and the `cleanup-notifications` cron
deletes it after three years. The `[privacy-erasure] started` and `finished` (or
`failed`) log lines carry the same ids and counts. A run the platform kills
leaves only `started`, and no audit record. The `[speaker-erasure]` line is written
for each speaker as with the CLI.

### The CLI (platform operator)

The CLI is **global and never org-scoped**: it acts for the person in every
organization. The entry point is the CLI, run by someone with the production
write token.

## Verifying identity before you run anything

Erasure is irreversible. Verify **before** the first write, not after.

1. **Establish the requester controls an address in the document's match set.**
   The match set is the speaker's `email` plus every entry in `knownEmails`.
   Read it with the dry run in step 2 — the plan prints the document id, and the
   match set is what the email-keyed sweeps use.
2. **Reply from the platform to that address and require a reply**, or require
   the request to arrive from it. A request arriving from any other address is
   not verified, however convincing it is.
3. **If the speaker can still sign in,** having them send the request from an
   authenticated session (or confirm a magic link sent to the address on file)
   is stronger and is preferred.
4. **Record the verification method** in the DSR log — `docs/PRIVACY_OPERATIONS.md`
   Appendix C has the intake fields. The `erasedAt` timestamp on the document is
   the technical record; the DSR log is the legal one.
5. **Confirm scope with the requester.** They are asking for the speaker account.
   Attendee, workshop-signup and volunteer records live on a different identity
   rail and are **not** covered — see below.

**Do not proceed** if the requester cannot be tied to an address in the match
set. An erroneous erasure destroys another person's account.

---

## The steps

### 0. Preconditions

- You have the production Sanity **write** token in the environment
  (`SANITY_API_TOKEN_WRITE`) and `NEXT_PUBLIC_SANITY_*` set.
- For `--commit` you also have the production `RESEND_API_KEY`, and the email
  secret of every organization that has its own Resend account. Without the key
  the tool stops before it writes. Without an organization's secret it looks in
  the platform account instead and does not find that organization's contacts.
- Identity is verified and logged (above).
- You have the speaker's document `_id`. Find it without printing personal data
  into a shared channel:

  ```sh
  # `sanity documents query` has no --param flag; inline the literal.
  # Project ONLY the _id — never the whole document into a terminal you share.
  npx sanity documents query \
    '*[_type=="speaker" && "person@example.com" in knownEmails]{_id}'
  ```

  A bare `count()` prints an error from this CLI, so wrap any count as
  `{"n": count(...)}`. **Never paste banking values, emails or names into a
  ticket, a chat or a PR.**

### 1. Dry run, and read it

```sh
pnpm erase-speaker <speakerId> --actor "Your Name"
```

Dry run is the default; `--commit` is required to write anything. The output
lists every dependent patch and delete, the profile image asset id, and — the
part to read closely — **any travel-support record whose banking details will be
retained.**

Check the three things a dry run is for:

- **Refusals.** If the plan refuses, fix the cause and re-run (see
  [refusals](#refusals-and-what-to-do-about-them)). Nothing has been written.
- **Retained banking.** Every `travelSupport` record listed as retained will
  still hold beneficiary/IBAN/SWIFT afterwards. Paid records are retained under
  legal obligation and **must be named in your reply**. An `UNRECOGNISED STATUS`
  line means the fail-closed rule fired — check that record by hand before
  continuing.
- **Legacy off-schema fields.** Sanity is schemaless on write and GROQ cannot
  enumerate keys, so the field list cannot be derived from the document. Fetch
  the raw document and eyeball it for anything the erasure list does not name:

  ```sh
  npx sanity documents get <speakerId>
  ```

  If you find an identifying field that is not in `ERASURE_UNSET_FIELDS`, stop
  and add it to `src/lib/speaker/erasure.ts` — do not unset it by hand, or the
  next run will not know about it.

### 2. Commit

```sh
pnpm erase-speaker <speakerId> --actor "Your Name" --commit
```

Every document mutation goes in **one transaction, and every patch in it —
including the speaker's own — carries `ifRevisionId`**. If anyone edits an
affected document between the read and the commit (a speaker saving their own
profile is the likeliest case), the whole transaction fails with a 409 and
nothing lands. Re-run it: the operation is idempotent, so re-running is always
safe.

Right before the commit the tool prints the person's addresses. Keep them until
the run is done. After the commit it removes them from the speaker audiences on
Resend, for every organization's conferences, opt-outs included. If the run stops before it is done, remove the printed addresses by
hand. If it prints `NOT REMOVED from these speaker audiences`, remove the listed addresses
there by hand. The tool exits 1, and a re-run cannot do it: the erased profile no
longer has the addresses. After `OUTCOME UNKNOWN` it does not touch the
audiences. Re-run it, and if the re-run says `already erased`, remove the printed
addresses by hand.

### 3. Confirm the image asset was deleted

Unsetting `speaker.image` removes the pointer; the photograph stays live and
publicly fetchable on `cdn.sanity.io`. The script deletes the asset **after** the
transaction (Sanity refuses to delete an asset with a live reference) and only if
nothing else still points at it.

Read the `Image asset:` line:

- `deleted <id>` — done.
- `none` — the speaker had no uploaded image (an OAuth avatar URL is in
  `imageURL`, which is unset by the patch).
- `NOT deleted (… remainingReferences=N)` with **N > 0** — another document
  shares the asset. It is correct not to have deleted it; note it and move on.
- `NOT deleted (… remainingReferences=0)` or `-1` — the delete or the count
  failed. **Copy the asset id now** — the reference is gone, so a re-run cannot
  rediscover it — and delete it by hand once the cause is fixed:

  ```sh
  npx sanity documents delete <assetId>
  ```

### 3b. Confirm the marketing images were deleted (#1162)

Every image of the person the marketing tools hold goes — not through the
orphan check above, but **unconditionally**. The plan links:

- gallery assets (`marketingAsset`) whose subject is the speaker or a talk they
  give;
- and, for any `marketingTask` whose subject is either, every render the Task
  names: its `asset`, its `pendingStudioAsset`, and its `replacedRenders` — the
  earlier renders a re-render replaced that could not be deleted yet, usually
  because a post it was handed to still holds it. A replaced render is recorded
  there in the same save that replaces it, so the record cannot be lost.

Every document holding one of those files — found by the file's own
references, drafts and Content Release versions included — lets go of it in the
transaction: gallery entries are deleted, posts and their variants lose the
attachment (the post keeps its text), Tasks lose the render and the
`replacedRenders` entry, and saved studio videos (`videoProject`, #1181) lose
the background of each scene that shows it — a nested removal by scene key, the
scene falls back to its colour — and a linked music track. Then the files are
deleted. `--verify` counts a project still holding one as `videoProjects`.

The dry run lists them under `Marketing files`. The transaction records their
ids on the erased speaker (`erasedFileIds` — asset ids, no personal data),
because once their links are stripped nothing else leads to them. After the
commit, read the `Marketing files:` line. Any file `NOT deleted` is still
counted by `--verify` (from the record), and **a re-run retries it**: fix the
cause and re-run step 2. `--files <id,id>` adds ids to a verification by hand.

**The hole.** An image no subject and no Task names is linked to nobody and is
not found — including a scene background whose gallery asset was deleted before
the erasure (the project keeps the file, but no subject leads to it): a group photo or collage with no subject, a render saved from a Task
that had no subject, an image **attached to a post by hand** — even a post
about the speaker, since it may as easily be a sponsor's graphic — or a render
that outlived its **Task's deletion**. Deleting a Task sends every render it
names through the orphan check, and with the Task gone nothing links a
surviving file to the speaker. One survives when:

- **any** other document still references it — a post is the usual holder,
  but any document counts, a weak reference included;
- its reference count or delete **failed** — logged at error level as
  `Render <id> of a deleted Task could not be cleaned up`, with no retry
  record, so search the logs and delete it by hand;
- it was written to the Task **while** a Campaign or plan delete was running
  (the renders are read before the first chunk).
  `/privacy` tells people to tell us about such an image; when they do, delete it
  from the gallery by hand. Published posts on Bluesky or LinkedIn are outside
  our reach either way.

### 3c. Post variants that tag or name them (#1232)

A post variant records who it tags in `mentions[]` — the speaker reference,
the Bluesky handle, the DID and the speaker's **name**. The transaction removes
every record of the person from every `socialPostVariant`, drafts and Content
Release versions included: found by the reference in **any** tenant, and by a
handle or DID one of their records carries (the same account recorded under
another reference is still theirs), followed until nothing new turns up. If
their accounts keep chaining past 20 rounds the run refuses, writing nothing:
look at the mentions recorded for them by hand.

A body **not yet posted** — `draft`, `scheduled`, `awaiting-manual`, `failed`,
and every Studio draft or release copy whatever status it copied — loses their
handle wherever it stands (a tag, in quotes, in a profile link) and every
whole-word copy of their name and of the spellings their records stored: any
case (simple case folding — "STRASSE" does not match "Straße"), any whitespace, composed or decomposed letters, but never inside another
handle, a domain or a URL. A variant's own alt text is scrubbed the same way.
Each becomes **"a speaker"**, the words the publisher already posts for a gone
speaker. The name is looked for in the variants of every conference of the
person's organizations and of every conference they have a talk at, and in any
variant holding a record of theirs — not across other tenants, where the same
name is a stranger.

- A **co-speaker who shares a team account** with them (on a record anywhere,
  or in their profile links) keeps their own record and their own occurrence
  of the tag. A shared handle is scrubbed only where a tag is bound to the
  erased person's record, never in text that records nobody, and a variant
  reached only through it is not searched for the name.
- A handle of theirs that another live speaker only **lists in their profile
  links** (no record says whose it is) is **left** in unposted text: it may be
  a real team account, a co-speaker linking to them, or their own unmerged
  duplicate speaker document. **Decide at the dry run**, which prints it
  ("Handles LEFT in unposted text"), because after the commit their identity
  is gone and nothing can find these handles again: not a re-run, and not a
  later `--verify`. `--commit` therefore **refuses**, writing nothing, while
  the list is non-empty. Either:
  - it is theirs (a co-speaker's stray link, or their own duplicate): remove
    the link from the listing speaker, or merge/erase the duplicate, and
    dry-run again until the list is empty, then commit — the scrub then takes
    it; or
  - the account really is shared: commit with `--accept-shared-handles`,
    record the accepted handles (`acceptedSharedHandles` in the result) in the
    DSR, and clear the listed variant ids by hand if they should not keep it.
    The verification then reports them as `sharedByLinkOnly` and is not CLEAN
    — expected, and filed with the DSR.
- A **namesake** inside that scope — another person with exactly the same name
  — is neutralised too: the tool cannot tell two people apart by name. The dry
  run lists each variant it rewrites; read them.
- The neutral words are longer than a short name, so a **scheduled** Bluesky
  body already at its 300-character limit can end up over it. The publisher
  then rejects it and it shows as failed for the organizers to shorten. The
  erasure does not refuse over this.
- A **published** body is left as it went out. It is on the platform already,
  and deleting the post there is outside this tool. Its records are still
  removed. A live `submitted` (or `publishing`) variant holding them makes the
  run **refuse** instead — see Refusals — until the publisher has settled it.
- A variant **saved while the erasure ran** (before its final verification) can carry them again. A save landing AFTER the final verification is not seen. The commit's
  verification finds it with the name, handles and DIDs read before the
  erasure — the last moment those are known — and repairs it once, then
  verifies again. A variant it must leave (in flight) is listed by id in
  `postVariantIds`: **a re-run cannot find it again** (the name and accounts
  are gone by then), so once the publisher has settled it, open it and replace
  their name and handle by hand.
- `--verify` counts a variant still holding them as `postVariants`. A
  standalone `--verify` has only the reference (the name is the placeholder by
  then and the records are gone), like the email-keyed counts. File the
  verification the commit printed.

### 3d. Session Feedback on their talks (#1438)

Speaker feedback spec §12.3. For every talk whose **only non-erased speaker**
is the person (a co-speaker already erased counts as erased, and so does one
whose document is gone):

- the talk's `feedbackCode` is unset on the published talk, its draft and every
  version in an `active` release, **in the erasure transaction**, so the QR
  code stops taking answers at once;
- the run then **pauses a minute** (it says so), every run, a re-run of an
  old erasure too:
  an answer or a code mint started just before may still be on its way. After
  the pause it looks at the talks again, unsets any code that came back, and
  folds what is there, even on a talk that had no answers before. If that
  look changed anything it pauses and looks again, until a look finds nothing
  (at most 4 looks, so allow a few minutes); if it is still changing then,
  it says the talks are `failed` (or `held`, with the reason, for one a
  release holds) and the verification is not `CLEAN`: re-run;
- its Feedback Responses (colours and comments) are then **folded** into totals
  on the talk (`feedbackFolded`) and deleted, in chunks of 100, **after** the
  transaction, so a large talk cannot fail the erasure. Totals stay as they
  were; the comments are gone.

A talk with another live speaker keeps its code and its feedback. If a comment
on it names the person, an organizer removes it by hand (`/admin/feedback`).

Read the `Session Feedback:` lines:

- the dry run lists the talks it will fold;
- `HELD` names a talk with a version waiting in a release that is not `active`
  (Sanity locks it: patching it would fail the whole erasure, so it is never
  patched), or a run that could not list releases, whether the dry run saw it
  or the run found it only after its pause. The reachable versions
  still lose the code, but the locked copy keeps it and **the fold waits**.
  Unschedule the release, which makes it active again, re-run `--commit`, then
  schedule or archive it again. **Do not archive or publish it first.**
  Archiving deletes the release's documents from the dataset, so the re-run
  would not see the copy and could say `CLEAN`, while unarchiving brings it and
  its code back. Publishing it first brings the code back to the public talk
  (a re-run unsets it again). If the releases could not be listed, re-run
  `--commit` once they list again;
- `NOT finished` after the commit names a talk whose fold stopped part-way (a
  lost connection, an edit racing a chunk). The chunks before it stay folded;
  re-run `--commit` and it folds the rest, counting nothing twice.

Verify only after a full run: the verification a `--commit` prints at its
end, or a standalone `--verify` started after that run finished. One started
while a run is still pausing, or within a minute of a crashed one, can read
`CLEAN` before a late answer has landed. Even after a full run, a write
Sanity received just before the erasure but applied more than a minute later
(rare: Sanity applies in milliseconds) can still land; a later `--verify`
shows it, and a re-run folds or unsets it (spec §15).

The verification counts three things: `feedbackCodes` (a code still on such a
talk or any of its versions, a locked one included), `feedbackResponses`
(responses not folded yet) and `feedbackHeld` (talks the run could not finish:
a locked release version, or releases it could not list, where a release copy
may hold the code unseen). It is not `CLEAN` until all three are 0. `feedbackResponses` counts every
response of such a talk, also one written while the talk belonged to another
conference: the fold leaves those (spec §15), and no admin page lists them
(each is scoped to the talk's current conference), so they are removed with
the CLI. Run `npx sanity login` first: a query without a login answers `[]`,
which reads as "nothing to delete". Then list them (read-only), for each talk
the verification names:

```sh
npx sanity documents query '*[_type == "feedbackResponse" && talk._ref == "<talkId>" && !(_id in path("drafts.**")) && !(_id in path("versions.**")) && conference._ref != *[_id == "<talkId>"][0].conference._ref]{_id, "conference": conference._ref, colour, submittedAt}'
```

then delete exactly the ids it printed, and `--verify` again:

```sh
npx sanity documents delete <responseId> [<responseId> …]
```

`feedbackResponses` is counted through GROQ, which can still list a response
for about a second after the fold deleted it. A commit's own verification can
therefore report a few `feedbackResponses` that are already gone. Run
`--verify` a minute later: if they are 0 there, the fold finished; if not,
re-run `--commit`.

### 3e. The profile snapshot on their talks (#2078)

A talk submitted through the API holds a copy of the submitter's profile as it
was that day (`speakerSnapshot`: name, bio, links, photo key).
[Decision 8](./AUTHORIZATION.md) keeps a name and photo only with the speaker's
consent to archival, and no such consent is recorded, so the snapshot is cleared
whole **in the erasure transaction**: on the published talk, its draft and every
version in an `active` release, also one still kept under a duplicate that was
merged into the person. A co-speaker's snapshot is not touched.

The dry run lists what it cannot clear under
`Talk profile snapshots NOT cleared`:

- **a version in a release that is not `active`** (Sanity locks it): unschedule
  the release, which makes it active again, re-run `--commit`, then schedule or
  archive it again. **Do not archive or publish it first.** Archiving deletes the
  release's documents from the dataset, so the re-run would find nothing and say
  `CLEAN`, while Sanity still holds the copy and unarchiving brings it back.
  Publishing puts the snapshot on the public talk;
- **versions that could not be listed**: re-run `--commit` later;
- **a snapshot that names no known speaker, on a talk where the person is not the
  only speaker on every version.** It may be a co-speaker's, so the run leaves it.
  Open the talk in Studio and compare the snapshot with the people on it. If it is
  the erased person's, clear it. Run `npx sanity login` first: a query without a
  login answers `[]`, which reads as "no such document":

  ```sh
  npx sanity documents query '*[_id == "<documentId>"]{_id, _rev, speakerSnapshot}'
  ```

  then remove `speakerSnapshot` from that document with a patch. If it is the
  co-speaker's, leave it and write in the DSR record that you checked it: the
  verification keeps counting it, so it is never `CLEAN` for this person, and the
  bare ids below stay for good.

The verification counts `talkSnapshots` (snapshots left, a locked or unclear one
included, with their document ids in `talkSnapshotIds`) and
`talkSnapshotsUnlisted` (talks whose versions could not be listed, where a
snapshot would be unseen). It is not `CLEAN` until both are 0.

The transaction cuts `mergedWith` down to the bare ids of the duplicates merged
into the person, so that a re-run can still find a snapshot kept under one of
them. They are dropped as the last write of the run, once its verification finds
no snapshot. If it finds one, or that write fails, they stay, `speakerFields`
lists `mergedWith`, and the next `--commit` looks again.

Cases nothing finds. Check the talks by hand when they apply:

- **An archived release.** Its documents are not in the dataset, so a snapshot or
  a Feedback Code in one is not seen, cleared or counted, and unarchiving the
  release restores it.
  If a release that held one of the person's talks was archived earlier,
  unarchive it **before the first `--commit`** (an erasure from the admin page
  counts as one). If the person is already erased, unarchive it and re-run
  `--commit`. Archive it again only once the run says `CLEAN`, or once you have
  checked every snapshot it still lists, as in step 3e: archiving hides a
  copy that was not cleared, and the next run would then say `CLEAN` too.
  If they also had merged duplicates, check the talks in that release by hand:
  `CLEAN` does not cover them, because the ids of the duplicates are gone and a
  copy that names only a duplicate is not found.
- **The seconds around the run.** Sanity's queries can lag a write by about a
  second, so a snapshot written just before or during the run can be missed. Run
  `--verify` a minute later; it cannot look under a merged duplicate any more. A
  co-speaker added to another version of the talk between the read and the commit
  is not seen either, so a snapshot that names nobody can be cleared as the
  person's.
- **A snapshot that names nobody, on a talk that no longer points at the person**
  in any version. The API always writes the reference, so this takes an edit by
  hand.
- **A mis-merge.** If the dry run redacts an entry in **another** speaker's merge
  trail, a merge once folded the person's record into that speaker, and a
  snapshot of the person on a talk moved with it. It now names the other speaker.
- **More than 10 merges into one speaker.** The trail keeps the last 10. A release
  copy that still names an older duplicate, on a talk that does not point at the
  person, is not found.

The photo key only names the photo. The photo itself belongs to the identity
profile and is not deleted by this step.

### 4. Invalidate caches

`revalidateTag` needs a Next.js request scope, which the script has none of, so
it prints the tags rather than pretending. Invalidate them:

- `content:speakers`
- `content:speaker-detail`
- `sanity:conference-<id>` for each conference listed
- `sanity:feedback-code-index-<id>` for each conference listed (the attendee
  feedback page shows speaker names from it)

Use the existing cache-invalidation route
(`src/app/api/provisioning/cache/invalidate`) or a redeploy. A `conference`
target there covers both conference tags. Then check the
public profile in a **Safari Private tab** — a stale PWA service worker will
otherwise serve you an old bundle and you will report a failure that is not one.

Known and **not** fixed by this operation: `/speaker/<old-slug>` soft-404s with
HTTP 200 and no `noindex` (pre-existing, website#818), so the old URL may linger
in search indexes.

### 5. Verify

```sh
pnpm erase-speaker <speakerId> --verify
```

The commit in step 2 **already printed a verification**, and that is the one to
file with the DSR record: it is the only run that still had the person's
addresses and could therefore check the email-keyed sweeps. This standalone
`--verify` re-derives everything from the `_id`, so it is a genuine independent
check of the document fields, the image asset and every reference-borne
residual — but it cannot recount anything keyed on an address. See
[the limit](#the-limit---verify-on-its-own-cannot-recount-the-trail) before
quoting its `CLEAN` at anyone.

If the commit printed `ERASED, NOT VERIFIED`, the erasure was written but its
verification could not be read. Re-run step 2 with the same speaker id. That run
no longer has the person's addresses, name or accounts, so its `CLEAN` has the
same limit as a standalone `--verify`: check the email-keyed records and the post
variants by hand, and write in the DSR record that you did.

If the commit printed `OUTCOME UNKNOWN`, it was sent but not confirmed. Re-run
step 2 with the same speaker id: if it had landed, the same limit applies.

If it reports residual data, re-run step 2. A re-run finishes what a failed or
raced run left, but not what is held: for a non-zero `talkSnapshots` or
`talkSnapshotsUnlisted` do what step 3e says first, and for `feedbackHeld`
step 3d.

### 6. Prove the fixed point (first time, and after any change to the operation)

Run the commit **twice** and verify after each. The second run reports
`already erased — nothing to write`, and `erasedAt` still holds the **original**
timestamp. That is the property the whole design rests on: every value is derived
deterministically from `_id`, so a repeat is a no-op rather than a second,
different erasure.

### 7. Reply, and close the DSR record

Use the wording at the top of this document. Enumerate what survives. Record the
verification method, the `erasedAt` timestamp and the `CLEAN` verification.

---

## Refusals, and what to do about them

The plan refuses before writing anything. Every refusal is deliberate.

**"<type> <id> holds an image linked to the subject …; remove it by hand and
re-run."** A marketing file linked to the person is also held by a document the
erasure does not know how to strip — a photo-gallery frame or another speaker's
profile image with the same bytes (Sanity stores identical bytes once), or a
post attachment whose `_key` cannot be selected safely. The file cannot be
deleted while that document holds it, so nothing has been written. Decide what
that document should lose, change it by hand, then re-run.

**"Post variant X names the subject and is being published right now
(publishing | submitted)."** The publish cron, or the sweep confirming an
asynchronous publisher, holds that variant and will settle it with a
compare-and-set; an erasure write in between would lose the race for one of
the two. Nothing has been written. Wait a few minutes (a stale claim is failed
by the cron, never re-posted; a submission settles on the next confirm sweep)
and re-run. Only the live variant counts — a Studio draft or release copy is
scrubbed whatever status it copied.

**"Post variant X has … entries naming the subject that cannot be safely
selected."** A `mentions[]` or `attachments[]` entry has a `_key` that cannot
go in a selector. Clear that entry by hand and re-run.

**"X is the only organizer of conference Y."** `conference.organizers[]` is
`min(1)`, and an organization with no organizer cannot be administered by anyone
— the erasure would strand the tenant and everyone in it. **Appoint a replacement
organizer first**, then re-run. This is a scheduling delay, not a refusal of the
request; tell the requester the erasure is in progress.

**"Target slug is already used by Z."** The anonymised slug is
`deleted-<first 8 characters of _id>` and another document already holds it.
Investigate before forcing anything — two speakers on one public URL is worse
than a delayed erasure.

**"Speaker X has a mergedWith entry naming the subject whose `_key` … cannot be
safely selected; clear it by hand."** The merge trail is patched by addressing
one array entry (`mergedWith[_key=="…"]`), and this entry's `_key` is not a shape
that can be put in a selector safely. Nothing has been written. Fix the entry,
then re-run:

1. Read the trail and find the entry — it is named in the refusal:

   ```sh
   npx sanity documents get <thatSpeakerId>
   ```

2. Clear the personal parts of that one entry by hand in the Studio: empty
   `loserEmails`, and replace `snapshot` with the redacted shape the tool writes
   (below). Leave `mergedAt`, `actorId`, `survivorId` and `loserId` alone.
3. Re-run the dry run. The entry no longer matches, the refusal is gone, and the
   rest of the erasure proceeds normally.

Do **not** delete the whole entry and do not give it a new `_key` to get past the
refusal — the refusal exists because an entry we cannot address is an entry we
cannot promise is clean.

The operation also refuses a draft document, a document that is not a `speaker`,
and an `_id` with an unexpected shape.

---

## The merge trail (`mergedWith`)

A merge folds a duplicate speaker into a survivor and **deletes** the duplicate,
keeping a copy of it in an entry of the survivor's `mergedWith[]` array — the
only account of a deletion that has already happened, and the only way to undo
one by hand.

**Whose erasure this actually matters for.** A correct duplicate merge leaves the
person a live survivor document; a request from them lands on it and the whole
`mergedWith` array is unset with the rest of the profile. The case the sweep
exists for is the **mis-merge** — two different people folded together, so one
person's record now sits in **another person's** trail. Nothing points at it, and
GROQ cannot read inside the snapshot, so without a dedicated sweep the erasure
completes over a live copy of their name, address and bio. The merge writes
`loserEmails`, a normalised address list, as the handle that makes it findable.

**What erasure does to an entry: redacts, does not delete.** The structural
record survives and the values go:

| Kept                                                                                         | Dropped                                                                                                                  |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `mergedAt`, `actorId`, `survivorId`, `loserId`, and the snapshot's `fields` and `references` | `snapshot.loser` (the deleted document), `snapshot.survivorBefore` where it is the subject's, `loserEmails`, `actorName` |

A redacted snapshot carries `loserRedactedAt: <timestamp>` and nothing personal.
**An operator reading one should not read the gaps as data loss** — the merge is
still fully explained (when, by whom, which side each field came from, how many
documents were repointed); only the person in it is gone. An unparseable snapshot
is replaced outright with `{ loserRedactedAt, unreadable: true }`, because a blob
we cannot read is not a blob we can promise is clean. `actorId` is retained and
resolves to the anonymised placeholder, exactly like every other audit reference.

## Sent communications (`sponsorActivity`)

When an organizer emails a sponsor contact from the CRM (website#1261), the
send is recorded as an `email` activity carrying a **snapshot** of each
recipient — contact key, name, address, role — beside the subject and body
exactly as sent. The record is the organization's evidence of what it sent and
to whom, and the privacy page says it is kept for the life of the sponsor
record. A contact who is also a speaker is found here **by address**: nothing
references the person.

**What erasure does to an entry: redacts, does not delete** (website#1265).

| Kept                                                                                                                            | Replaced                                                                                                                                                                                                         |
| ------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `subject`, `body`, `template`, `attachments`, `providerMessageId`, `deliveryStatus`, `contactKey`, `role`, the other recipients | `recipients[].name` → `Erased contact`, `recipients[].email` → `erased@anonymous.invalid`, the name ending the generated `description` line, and the address wherever a failed send's provider `error` quotes it |

Only entries carrying one of the subject's addresses are touched; another
contact on the same record is left alone. A second run finds nothing to change.
**If you ever redact an entry by hand, redact the line and the error with it**:
once the entry carries the marker address the record is no longer selected by
the read, and the sweep cannot know the name the line still shows.
The verification counts `sentCommunicationRecipients` and needs the pre-erasure
match set like the merge trail does — a standalone `--verify` cannot recount it.

**What the speaker erasure does not reach.** A record is found only by an
address on the speaker's own profile (`email` + `knownEmails`). A contact
entry using an address they never had on their profile — a work address typed
into the sponsor's contact list — and a sponsor contact with no speaker
document at all are both reached by the sponsor-contact tool below instead.
The sponsor's own contact list (`sponsorForConference.contactPersons[]`) is
the organizer's to edit in the CRM and is not swept by either tool. A name
typed by hand into the subject or body, the subject copied into
`metadata.additionalData`, and a `description` an organizer has edited away
from its generated form are free text, which Phase 1 does not erase.

### A sponsor contact without a speaker document

Most sponsor contacts never had a speaker document, so `erase-speaker` has
nothing to run on. For them:

```bash
pnpm erase-sponsor-contact --email "<address>[,<other address>]" --actor "<you>"            # dry run
pnpm erase-sponsor-contact --email "<address>[,<other address>]" --actor "<you>" --commit   # writes
```

It runs the same planner over every send record carrying one of the addresses,
in any tenant, in one revision-guarded transaction, then re-reads and prints
`CLEAN` or the residual count. Give it every address the person used as a
contact; the match is by address only. Then remove their entry from the
sponsor's contact list in the CRM (the tool does not), and answer the request
naming the free text it leaves. With `--commit` it also takes the address out of
the sponsor audiences on Resend, even when there is no record to redact. If a
removal fails, it lists the audience and exits 1: remove the address by hand. A refusal writes nothing; a second run stages
nothing.

If the contact is the stored agreement signer, the tool also clears the signer
fields and revokes any pending signature agreement to them (signed contracts
are left alone). The signer is matched on the stored address lowercased, not
trimmed: a `signerEmail` saved with surrounding whitespace is not found, so
check the sponsor in the CRM by hand.

### An invitee without a speaker document (#1045)

A person who was only ever invited as a co-speaker has no speaker document, so
`erase-speaker` has nothing to run on. The admin Privacy page handles this: it
matches co-speaker invitations by address, deletes the organization's ones and
prints `CLEAN` once none are left. Invitations at another organization's
conferences are that organization's to delete; the page does not show them.

The page also handles a person who is only left as an unsubscribed contact in a
speaker audience. The preview finds no records, and erasing still removes the
address from the organization's speaker and sponsor audiences.

### The limit: no live speaker document, no erasure

The tool works from the subject's **live** `speaker` document. If they have none,
`pnpm erase-speaker` fails with **`Speaker not found`** before doing anything —
so a person whose only account was wrongly merged away, and who has not signed in
since, **cannot be reached by this tool at all.** This is a real gap, not a
technicality.

What to do instead:

1. Find the entry by address (the match key is normalised — lowercase it):

   ```sh
   npx sanity documents query \
     '*[_type=="speaker" && count(mergedWith[count(loserEmails[@ == "person@example.com"]) > 0]) > 0]{_id}'
   ```

2. Redact those entries by hand in the Studio, to the shape in the table above.
3. Record in the DSR log that the erasure was manual and why — there is no
   `erasedAt` timestamp to point at, and no `CLEAN` verification, so the DSR log
   is the only record that it happened.

If the person **can** sign in, having them do so first creates a fresh speaker
document and the normal flow applies — the sweep reaches the trail entry through
their address, not through the new document's id.

### The limit: `--verify` on its own cannot recount the trail

Step 5's standalone `--verify` re-derives everything from the `_id`, and after a
successful erasure the `_id` no longer leads to any address: `email` is the
placeholder and `knownEmails` is gone. Every **email-keyed** count therefore has
nothing to select on and comes back **0 whether or not anything is left** —
invitations, sign-in tokens, ticket entries, and the merge trail.

The ids of duplicates merged into the person go the same way, with
`mergedWith`, once a commit's verification has found no talk snapshot (step 3e).
After that, a standalone run misses a talk snapshot written later under such a
duplicate when nothing else on the talk, in any version, points at the person.

The verification that runs **as part of `--commit`** does not have this problem:
it is handed the match set and the merged ids read before the transaction. So:

- The `CLEAN` line printed by the **commit** run is the one to file with the DSR
  record. It covers the email-keyed residuals.
- A later standalone `--verify` proves the document fields, the image asset and
  the reference-borne residuals, and nothing more. Do not file it as evidence
  that the email-keyed sweeps succeeded.

---

## The blind spot to check whenever the schema changes

The sweep finds dependent data two ways: `*[references($speakerId)]`, which
follows references, and a **targeted read for documents that record a person by
their plaintext email address instead.**

**The second kind is invisible to the first.** There is no reference to follow —
and that is the _normal_ shape for an invitation, which exists precisely because
the person may not have an account yet. Miss one and this operation fails in its
worst possible way: the sweep completes, the verification query reports
**CLEAN**, and a document carrying the person's address (and, for an invitation,
a **live bearer token** to their mailbox) survives. We would have told them it
was gone.

It has already happened twice. `coSpeakerInvitation` was caught during
implementation. `organizerInvitation` shipped three days earlier (website#880)
and was missed — **and its production count was zero, so no test and no
production query could have found it.** A count of zero is the _dangerous_ case
here, not the safe one: an invite-gated launch means the first real use creates
the hole.

Currently swept: `coSpeakerInvitation.invitedEmail`,
`organizerInvitation.invitedEmail`, `emailSignInToken.identifier`,
`talk.issuedSpeakerTickets[].email`, `speaker.mergedWith[].loserEmails` (see
[the merge trail](#the-merge-trail-mergedwith)), and
`sponsorActivity.recipients[].email` (see
[sent communications](#sent-communications-sponsoractivity)). All matched
case-insensitively — `loserEmails` is written already normalised, so it needs no
`lower()`.

**If you add a document type with an email field**, decide whether it can hold a
speaker's address. If it can, add it to `EMAIL_KEYED_ERASURE_SITES` and to the
query in `fetchErasureInputs` (`src/lib/speaker/erasure.ts`).
`erasure.emailKeyed.test.ts` scans every schema and fails until the new field is
recorded with a disposition, so the next one is caught at review rather than by
an erasure that quietly under-delivered. Do not silence it — record the
disposition.

`emailSignInRateLimit` is deliberately not on the list: it stores only a salted
hash of the address, never the address itself.

## What Phase 1 does NOT erase

**Read this before replying to the person.** Each item survives the operation and
belongs in the reply.

### Free-text content — the big one

Owner decision, 2026-08-14: free text is **left to the retention clocks**, with
no erasure-time scan.

| Content                                                                     | What happens                                                                                                                                                                                       |
| --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Talk abstracts and outlines                                                 | **Retained indefinitely** as part of the conference record. A published abstract may name the person.                                                                                              |
| Review comments about the person                                            | Deleted **24 months** after the conference by the review fold (`src/lib/review/retention.ts`), not by this operation. Only counts and averages are kept on the talk.                               |
| Message bodies (speaker↔organizer)                                          | Purged **24 months** after the conference (`src/lib/messaging/retention.ts`).                                                                                                                      |
| Notification titles naming the person as the actor                          | Hard-deleted at **90 days** by the notification purge. The reference now resolves to "Deleted speaker"; the free text does not change.                                                             |
| Session Feedback comments on a talk they gave **with another live speaker** | Kept: the talk is theirs too. Folded into totals and deleted **24 months** after the conference, or earlier by an organizer's Remove. A comment may name the person.                               |
| Session Feedback a talk got **under an earlier conference** (it was moved)  | Not folded or deleted by the erasure (nor by the 24-month fold), and not shown in any `/admin/feedback`; verification counts them, so it is not `CLEAN`. Delete them with the commands in step 3d. |
| Session Feedback on a talk the run reported **HELD** (step 3d)              | A code on a release copy that is locked, or that the run could not list, and the talk's responses stay until a re-run after the release is unscheduled (step 3d), or the releases list again.      |

So: **a mention can survive up to two years, and indefinitely in an abstract.**
Say so.

### Records retained under another legal basis

- **Paid travel-support records and their banking details**, and all travel
  expense **receipts**. Retained under Norwegian bookkeeping obligations. These
  are **explicitly not anonymised** and must be named as surviving. (The
  retention _period_ is with the accountant; "retained under legal obligation;
  retention period under review" is accurate today.)
- **Invitation letters** (`invitationLetter`) — the audit trail of immigration
  letters actually issued.
- **Organizer audit references** — `sponsorActivity.createdBy`,
  `travelSupport.reviewedBy`, `invitationLetter.issuedBy` and similar. These now
  resolve to the placeholder, which is anonymise-in-place working as intended.

### Out of scope for Phase 1 by decision

- **Badges** (`speakerBadge`). `badgeJson` embeds the plaintext name and email
  inside a **signed** credential served publicly with no auth, so the signature
  means it cannot be edited out. Revocation is being built in platform#46; until
  then a badge survives erasure. **Tell the requester if they have one** — check
  with
  `npx sanity documents query '{"n": count(*[_type=="speakerBadge" && speaker._ref == "<speakerId>"])}'`.
- **The residual-mention scan.** No automated search for the person's name in
  free text, with one exception: post variants not yet posted (step 3c). The
  parent `socialPost` body, Task titles and instructions, and posted variant
  bodies are not scanned.
- **Self-service erasure.** Phase 3.
- **Gallery photographs.** Untagging removes findability, not the face. The
  photograph is retained: conference photography is group photography, and
  deleting the frame would destroy an image of other people who requested
  nothing. A **tombstone reference** stays in `untaggedSpeakers[]` — it is what
  stops an organizer re-tagging the person later, and it points at the
  anonymised document, not at a person.

### Different identity rail — not covered, and worth saying explicitly

`workshopSignup`, `volunteer` (name, email, **phone**, dietary restrictions) and
attendee/ticketing records are keyed on their own identities, not on the speaker
document. **A speaker erasure does not touch them.** If the requester also has
one of these, handle it as a separate DSR under
`docs/PRIVACY_OPERATIONS.md` §5. The admin Privacy page does delete the
organization's `workshopSignup` records and, when it may, the shared workshop
login (see [the admin Privacy page](#the-admin-privacy-page-organizers)).

### The Konf login — not covered (#2359)

The login at `id.konf.app` is an account of its own, in the identity service's
database. It holds the person's name, email address and picture, their linked
sign-in providers, their sessions (with IP address and browser), their
organization memberships, their browser push subscriptions and, if they made one,
a speaker profile. **A speaker erasure does not touch any of it**, and neither the admin Privacy
page nor the CLI can delete it. Tell the requester that the login remains. A
platform operator deletes it on request, with its own
[runbook](./LOGIN_DELETION_RUNBOOK.md) (#2359).

The service also keeps an audit log (`audit_event`): sign-ins, linked accounts,
changes to members and invitations, and what platform operators did. A row holds
ids, the time, the action and details such as a role, never a name or an email
address (#1310). A row for a switch of role source can also list the speaker ids
of organizers who had no Konf login. Rows are deleted two years after the event,
by the hourly member sync (#2330). Deleting the login does not delete them
earlier.

### The speaker copy in the identity service (#2022)

An hourly job can copy speakers from Sanity to `speaker_person` and
`speaker_record` in identity D1. It only counts today (`SPEAKER_COPY` is
`count` in `services/identity/service.cue`), so there is nothing to erase there.

Once it is `write`, the first complete run after an erasure clears the person's
text in every organization and sets `erased_at`, for good. The CLI's `--verify`
does not look there. After minute 30, check that
`job_status` row `identity.speaker_copy` has a `ran_at` later than the erasure
and is not `failed`, and that this returns 0 and 1:

```sql
SELECT
  (SELECT COUNT(*) FROM speaker_record WHERE speaker_id = '<speakerId>'
     AND (COALESCE(name, title, bio, photo_url, slug, contact_email) IS NOT NULL
       OR links <> '[]' OR flags <> '[]')) AS records_with_text,
  (SELECT COUNT(*) FROM speaker_person WHERE speaker_id = '<speakerId>'
     AND erased_at IS NOT NULL) AS erased;
```

A `failed` run clears nothing
([reasons](./OBSERVABILITY.md#identityspeaker_copyfailed)).

### Outside the dataset entirely

- **Sanity revision history.** Overwriting a field does not purge prior
  revisions. The retention window on our plan is **not yet verified with Sanity**
  — the outstanding pre-DPA check. Until it is answered, do not claim the
  previous values are gone.
- Operator-machine exports, Resend send logs, push endpoints held by browser
  vendors, and visitors' service-worker caches.

---

## What the operation does erase

For completeness, and so the reply can be specific.

**On the `speaker` document** — `name` becomes `"Deleted speaker"`, `slug`
becomes `deleted-<first 8 of _id>`, `email` becomes
`deleted-<first 8 of _id>@anonymous.invalid`. These three are **replaced, never
unset**: several code paths dereference them without a guard, so unsetting them
would turn admin lists and public pages into 500s. The `.invalid` domain is
RFC 2606 — undeliverable, and it can never be a verified OAuth email.

**Unset:** `knownEmails`, `providers`, `imageURL`, `image`, `links`, `bio`,
`title`, `flags`, `gender`, `genderSelfDescribe`, `country`,
`pushSubscriptions`, `pushPreferences`, `messagingEmailDefault`, `mergedWith`
(their own merge trail, dropped whole — it holds copies of other people's deleted
records; its bare ids go last, once no talk snapshot is found, step 3e),
`consent.dataProcessing.ipAddress`.

**Kept:** `_id` (referential identity — the point of the decision),
`organizations` (tenancy guards read it; unsetting makes the document
unmanageable), and the consent **proof** fields `granted` / `grantedAt` /
`privacyPolicyVersion`. Whether to keep the consent proof at all is an open
Phase 2 decision; retaining is the conservative side of it.

**Elsewhere:** the profile image **asset** is deleted from the CDN (not just its
reference); every marketing image linked to them is removed from the gallery,
posts, variants and Tasks and its file deleted (see step 3b); the person is untagged from gallery images; their notifications,
conversation preferences, dashboard configs and reminder logs are deleted;
co-speaker invitations **and organizer invitations** addressed to them, and
sign-in tokens for their addresses, are deleted; `issuedSpeakerTickets` entries carrying their email are removed from
talks; they are removed from `conference.organizers[]`, `featuredSpeakers[]` and
organizer teams; `bankingDetails` is deleted from **unpaid** travel-support
records; and any `mergedWith[]` entry in **another** speaker's merge trail that
carries them is redacted — personal values out, the record of the merge itself
left standing (see [the merge trail](#the-merge-trail-mergedwith)); every
sponsor send record naming them as a recipient has that entry's name and
address replaced, the email itself left standing (see
[sent communications](#sent-communications-sponsoractivity)); and every
post variant loses its records of them, and an unposted one their tag and
name (see step 3c); and a talk no other live speaker is left on loses its
Feedback Code, and its Session Feedback responses (colours and comments) are
folded into totals and deleted (see step 3d); and the profile snapshot on their
talks (name, bio, links, photo key) is cleared whole (see step 3e); and their
addresses are removed from the speaker audiences on Resend (see step 2).

### A property worth understanding before you answer questions about it

**The talk association survives by design, and it is externally
reconstructible.** Talk titles and abstracts are public and archived beyond our
control. Anyone who already knows who gave a particular talk can re-identify the
placeholder. Erasure-in-place removes _our_ copies of identifying data; it cannot
make the remainder unlinkable for someone holding outside knowledge. Say this
precisely if asked — do not claim anonymity that the public record defeats.

**Signing in again after erasure creates a new speaker record.** The Konf login
itself is not erased ([see above](#the-konf-login--not-covered-2359)). Matching is exclusively
`providers` and `email`/`knownEmails`, and all three are cleared, so the erased
document can never be re-attached. That is correct semantics, not a bug — but
tell the requester, so a later sign-in does not look like the erasure failed.
