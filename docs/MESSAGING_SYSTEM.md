# Messaging System Architecture

## Overview

The messaging system is a **private, per-conference speaker↔organizer conversation**
layer. It replaces the ad-hoc "CC the CFP inbox" email workflow with durable
threads that both sides can read, reply to, mute, archive and (organizer-side)
triage as lightweight tickets. Every notification channel the platform already
owns — the in-app hub, web push, transactional email and the organizer Slack
channel — is wired to it through a single, never-fail fan-out.

Two thread shapes exist:

- **`proposal` threads** hang off one proposal (talk). There is **at most one per
  proposal**, guaranteed by a deterministic document id
  (`conversation.proposal.<proposalId>`) written with `createIfNotExists`, so two
  people opening the thread at once converge on the same document.
- **`general` threads** are free-standing (`creator ↔ organizers`) with a random
  id. An organizer can start one _about/with_ a specific speaker (the
  `subjectSpeaker`); a speaker starting one is implicitly its own subject.

The system was built in milestones (`M1`–`M6`) plus a ticketing layer (`T1`/`T2`)
and a retention pass. The code lives under `src/lib/messaging/*` (server data
layer, fan-out, links, nudge, retention), `src/server/routers/message.ts`
(tRPC), `src/server/schemas/message.ts` (Zod), `sanity/schemaTypes/{conversation,
conversationPreference,notification}.ts` (schema) and
`src/components/messaging/*` (UI). It reuses the notification hub
(`src/lib/notification/*`) rather than reinventing a delivery store.

```text
┌───────────────────────────────────────────────────────────────────────┐
│                        Messaging System                               │
├───────────────────────────────────────────────────────────────────────┤
│  UI (src/components/messaging/*, src/components/admin/AdminActionBar)  │
│  ├── ProposalMessagesSection  → #messages embed on the CFP proposal    │
│  ├── MessagesInbox / ConversationList → /cfp/messages, /admin/messages │
│  ├── ConversationThread(View) → composer + prefs + organizer ticketing │
│  └── AdminActionBar (⌘M)      → proposal thread in /admin/messages     │
├───────────────────────────────────────────────────────────────────────┤
│  tRPC  (src/server/routers/message.ts, schemas/message.ts)             │
│  listConversations · getConversation · listMessages · send ·          │
│  setPreference · setStatus · setAssignee · setArchived                 │
├───────────────────────────────────────────────────────────────────────┤
│  Data layer (src/lib/messaging/sanity.ts + links.ts)                   │
│  deterministic ids · view predicates · recipient/authz resolution      │
├───────────────────────────────────────────────────────────────────────┤
│  Fan-out (src/lib/messaging/notify.ts, email.ts) — runAfterResponse    │
│  HUB+push (upsertMessageNotifications) · EMAIL (Resend) · SLACK        │
├───────────────────────────────────────────────────────────────────────┤
│  Jobs: nudge.ts (stale+escalate) · autoClose.ts (7d) · retention.ts    │
│        (24mo) · notification 90d purge                                 │
├───────────────────────────────────────────────────────────────────────┤
│  Sanity: conversation · message · conversationPreference · notification│
└───────────────────────────────────────────────────────────────────────┘
```

## Data model

Four document types participate. Only `message` and `conversation` are
messaging-owned; `conversationPreference` is messaging-owned but keyed to a
speaker, and `notification` is the shared hub document.

### `conversation` (`sanity/schemaTypes/conversation.ts`)

| Field                         | Notes                                                                                                                                                                                                                                                                                                                                                             |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `conference`                  | Required ref. The edition this thread belongs to (tenant scope).                                                                                                                                                                                                                                                                                                  |
| `conversationType`            | `'proposal'` \| `'general'` \| `'sponsor'` (the sponsor↔organizer party thread, G2b).                                                                                                                                                                                                                                                                             |
| `proposal`                    | **Weak** ref to the talk. Required for proposal threads; absent for general.                                                                                                                                                                                                                                                                                      |
| `createdBy`                   | **Weak** ref to the starter. Required for proposal/general; **optional** for sponsor threads (a portal-initiated sponsor thread has no speaker creator; an organizer-initiated one records the acting organizer).                                                                                                                                                 |
| `subjectSpeaker`              | **Weak** ref. Set only when an **organizer** starts a general thread targeting a speaker; unset on speaker-created threads (creator IS the subject).                                                                                                                                                                                                              |
| `subject`                     | Stored **explicitly** (proposal threads default it to the talk title at creation) so a thread renders without dereferencing the proposal, and a later title edit never rewrites history. Max 200.                                                                                                                                                                 |
| `messageCategory`             | Opening topic: `value`, `source` (`jev`, `system`, or `organizer`), `setAt`, optional Jev `confidence` or organizer `setBy`. Written once; existing categories win. Absent means unjudged; sponsor threads are excluded.                                                                                                                                          |
| `openedAt`                    | Read-only opening marker, set if missing in the message transaction. Opening claims use the document endpoint and parent revision; unmarked legacy threads also check stored messages. Plain delivery after retry exhaustion still marks the thread to prevent later replies being judged.                                                                        |
| `createdAt` / `lastMessageAt` | `lastMessageAt` is bumped in the **same transaction** that adds a message and drives inbox ordering.                                                                                                                                                                                                                                                              |
| `status`                      | `'open'` \| `'resolved'`. **Absent means open** — every read `coalesce(status, 'open')`, so pre-ticketing threads need no migration.                                                                                                                                                                                                                              |
| `assignedTo`                  | **Weak** ref to the responsible organizer. `null`/absent = unassigned.                                                                                                                                                                                                                                                                                            |
| `archivedAt`                  | Global organizer archive (timestamp semantics — see below).                                                                                                                                                                                                                                                                                                       |
| `archivedBy`                  | **Weak** ref to the organizer who set the global archive (audit trail). Set alongside `archivedAt` and unset with it; server-written, hidden/read-only in Studio.                                                                                                                                                                                                 |
| `lastStaleNudgeAt`            | Cron bookkeeping (hidden, read-only).                                                                                                                                                                                                                                                                                                                             |
| `participants[]`              | The **general party representation** (`conversationParticipant[]`): each proposal speaker / creator / subject speaker plus the `organizers` group, and for sponsor threads the `sponsor` party. Dual-written alongside the legacy `createdBy`/`subjectSpeaker`/`proposal` fields; server-written, read-only in Studio. See "Sponsor threads" for the party model. |

### `message` (created in `src/lib/messaging/sanity.ts`)

`_id` `message.<nanoid>`, or `message.withdrawn.<proposalId>` (then `.2` to `.10`
after it) for the message a withdrawal posts, with `conversation` (strong ref), `author` (ref), `body`
(≤5000, trimmed), `createdAt`, optional `origin` (`person` or `system`; absent means
person). Proposal-action relays use `system` and supply their event category;
person openings are judged after delivery. `addMessage` creates the message **and** patches
the parent `lastMessageAt` in one transaction so the two can never drift. The
fixed withdrawal id means a talk's withdrawal is posted once: a second request
within 10 minutes gets `MessageExistsError`, and then neither the thread nor the
status alerts tell anyone again. If the stored message is older, or its age cannot
be read, the withdrawal is a new one (the talk was reopened in between): it is
posted as `message.withdrawn.<proposalId>.2`, then `.3` and so on, each with the
same 10 minutes, and everyone is told as usual. After `.10` `addMessage` throws and
posts nothing more for that talk. Older second withdrawals have a
`message.<nanoid>` id. Find a thread's messages by `conversation`, never by id. A
withdrawal through the API uses the same id ([below](#withdrawals-through-the-api)). Messages
carry **no per-document retention** — they are immortal until the whole conference
ages out (see Lifecycle).

### `conversationPreference` (`sanity/schemaTypes/conversationPreference.ts`)

Exactly **one document per `(conversation, speaker)` pair**, addressed by the
deterministic id `convpref.<conversationId>.<speakerId>` and written with
`createIfNotExists` + a follow-up patch. This doc-per-pair model exists precisely
to **avoid a read-modify-write race** on a shared preferences array: two
participants (or two devices) editing their own preference can never clobber each
other. Fields: `muted` (bool), `emailOverride` (`default`\|`on`\|`off`),
`archivedAt` (per-user archive).

### `notification` (`sanity/schemaTypes/notification.ts`)

The shared hub document, fanned out **one per recipient** so `readAt` is naturally
per-user. Messaging uses two of its types:

- **`message_received`** — the **collapse model** (M5): one **persistent** document
  per `(recipient, conversation)` with deterministic id
  `notification.message.<conversationId>.<recipientId>`. Every new message
  re-surfaces that one document instead of stacking a new one — `createdAt` bumps
  to now, `readAt` is unset, and `count` tracks how many unread messages it
  represents (unread accumulates; a read document resets to 1; **absent count = 1**,
  which also covers pre-collapse per-message docs).
- **`message_stale`** — emitted by the stale-nudge cron: at most twice per
  trailing message (the first nudge, then one ESCALATION for an assigned thread).

The hub's types are the `NotificationType` union in
`src/lib/notification/types.ts`. One of them outside messaging is written
differently from the rest and is described here because it shares the
deterministic-id technique:

- **`workshop_ticket_type_not_set`** — tells a conference's organizers that a
  ticket type has no workshop decision (`docs/WORKSHOP_TICKETS_SPEC.md` §8),
  linking to `/admin/workshops#workshop-tickets`. Raised by the Checkin
  ticket-sold webhook and by the portal refusal through
  `reportNotSetTicketTypes` (`src/lib/workshop/not-set-notice.ts`), and written
  by the `workshop.ticket-type.not-set` bus handler. It is **once-only**: one
  document per `(conference, ticket type, organizer)` with a deterministic id,
  written with `createIfNotExists` through `createNotificationsOnce` and
  **never patched**, so a repeat write changes nothing, read state included. A
  memo in front of it, one per process, keeps a type the process has raised in
  the last day from costing a read or a write; after a day the process raises
  it again, which is what lets a type still not set be notified again once the
  purge has removed its notification. One call raises one event however many
  types it names (one organizers read, one transaction), at most 10 types per
  call and 100 live claims per conference per process. Recipients are the
  conference's own `organizers[]`. It is **bell only**: no web push is sent. It
  stores the ticket type's name, cleaned for display, and no personal data. The
  90-day purge removes it like any other type, after which a type that is
  still not set is notified again, within a day of the next time it is met.
  The organizer is the id's last segment so that a speaker merge carries the
  document to the surviving account (`DETERMINISTIC_ID_PREFIXES` in
  `src/lib/speaker/merge.ts`); a survivor whose id is too long for a notice of
  their own gets none, and the merged account's is dropped.
- **`workshop_capacity`** — tells a conference's organizers that a workshop
  is 80% full (confirmed seats against capacity) or that its waitlist has
  started, with the seat counts, linking to `/admin/workshops`. Raised by
  `reportCapacityThresholds` (`src/lib/workshop/capacity-notice.ts`) after a
  seats write in `src/lib/workshop/seats.ts` commits and crosses a threshold,
  and written by the `workshop.capacity.threshold` bus handler. Once-only like
  the not-set notice: one document per `(conference, workshop, threshold,
organizer)` under `notification.workshop-capacity.<hash>.<organizerId>`, so
  a workshop that drops below and crosses again notifies no one twice. Bell
  only; the workshop's title and counts, no attendee data.
- **`session_feedback_summary`** — tells each speaker of a talk who is not
  erased that its Session Feedback Window has closed, with the totals per
  colour and the response and comment counts (never comment text), linking to
  `/cfp/proposal/<id>#session-feedback` (`docs/SPEAKER_FEEDBACK_SPEC.md`
  §11.1). Written by the daily `/api/cron/feedback-summary` run
  (`src/lib/feedback/summary.ts`) after it has claimed the talk
  (`feedbackSummarySentAt`), alongside one email. Once-only like the notices
  above, under `notification.feedback-summary.<talkId>.<speakerId>`, and bell
  only.
- **`session_feedback_flagged`** — tells a conference's organizers, except
  the speaker who flagged, that a speaker flagged a comment on their talk
  (`docs/SPEAKER_FEEDBACK_SPEC.md` §11.2), linking to `/admin/feedback`.
  Written inline by `sessionFeedback.flag` (`src/lib/feedback/flag.ts`)
  through `createNotifications`, only when `flaggedAt` goes from unset to set
  under a revision guard, so a Keep followed by a new flag notifies again and
  a second click does not. Recipients are the conference's `organizers[]`.
  It carries the talk's title and **never the comment text** (it would
  outlive Remove, the fold and erasure). Random ids. It goes through
  `createNotifications`, so today web push follows the recipient's
  `otherUpdates` preference; whether it should be bell only, as the spec's
  wording suggests, is an open question on PR #1469. A failed write is logged
  and never fails the flag.

### Deterministic-id schemes

| Id                                                    | Purpose                         | Race safety                                        |
| ----------------------------------------------------- | ------------------------------- | -------------------------------------------------- |
| `conversation.proposal.<proposalId>`                  | The single proposal thread      | `createIfNotExists` — concurrent starters converge |
| `conversation.sponsor.<sfcId>`                        | The single sponsor thread (G2b) | `createIfNotExists` — portal + organizer converge  |
| `convpref.<conversationId>.<speakerId>`               | One preference per participant  | doc-per-pair, no array RMW                         |
| `notification.message.<conversationId>.<recipientId>` | The one collapsed hub item      | `createIfNotExists` + patch                        |
| `notification.workshop-not-set.<hash>.<recipientId>`  | Not-set notice, per organizer   | `createIfNotExists`, no patch — repeats are no-ops |

`conversation.<nanoid>` (ordinary general threads) and `message.<nanoid>` are
random. Marketing outreach uses `conversation.marketing.<hash>` instead: the
hash binds the conference, Task, and speaker recipient so retries after a failed
send converge without reusing a previous recipient's thread. Outreach passes the
Task revision into `addMessage`; the message, conversation timestamp, and Task's
`messageId` commit in one transaction. Notification fan-out still runs after
commit and is best-effort, including when the commit response is lost.

### Weak references and GDPR

Every human-pointing reference is **weak** (`_weak: true`):
`conversation.createdBy`, `subjectSpeaker`, `assignedTo`, `proposal`, and the
hub's `recipient`, `actor`, `relatedProposal`. Weak refs let a speaker be **erased
for GDPR** (or a proposal deleted) without an orphan-block on the delete — a
dangling ref is tolerated. Reads that dereference a dangling ref simply yield
`null` (the GROQ projections coalesce to `'Speaker'` / `'Organizers'` labels).
`conversationPreference.conversation` and `message.conversation` are the only
**strong** refs, which is why the retention/cascade paths delete those documents
**before** the conversation they point at (a strong referrer would 409 the parent
delete).

### "Absent means X" conventions

The model leans on absence so pre-existing documents never need backfilling:

- **`status` absent → `'open'`** (coalesced on every read).
- **`count` absent → `1`** (the inbox sums `coalesce(count, 1)`).
- **`messagingEmailDefault` absent → email ON** for that speaker (only an explicit
  `false` disables the default-path email).
- **Preference absent → `{ muted: false, emailOverride: 'default' }`**
  (`DEFAULT_CONVERSATION_PREFERENCE`).
- **`archivedAt` absent → not archived**.
- **`readAt` absent → unread**.

### The TIMESTAMP-ARCHIVE trick

Both archive models — the **global** organizer archive (`conversation.archivedAt`)
and the **per-user** archive (`conversationPreference.archivedAt`) — use the same
rule:

> A thread is archived **iff `archivedAt >= lastMessageAt`.**

Archiving stamps `archivedAt = now` (which is ≥ the current `lastMessageAt`).
When a **new message** bumps `lastMessageAt` past `archivedAt`, the thread
**auto-resurfaces** with **zero fan-out writes** — no archived flag to flip, no
sweep. Un-archiving simply unsets the field. The inbox filter expresses this
directly as GROQ (`src/lib/messaging/sanity.ts`):

```groq
// global:   archived iff defined(archivedAt) && archivedAt >= lastMessageAt
// per-user: a correlated probe on convpref.<^._id>.<caller>
count(*[_id == 'convpref.' + ^._id + '.' + $speakerId
        && defined(archivedAt) && archivedAt >= ^.lastMessageAt]) > 0
```

The same comparison is recomputed in JS on each returned row to set the display
`archived` boolean, so filtering and rendering can never disagree.

## Ticketing layer

Ticketing is deliberately **lightweight** — a status flag, an assignee, and a set
of inbox views derived on the fly — not a full ticket entity. All state lives on
the `conversation` document; there is no separate ticket document.

### Status / assignee / needs-reply derivation

- **`status`** is `open`/`resolved`, organizer-set via `message.setStatus`.
  Resolving drops a thread out of the organizer `active`/`needs-reply` views and
  stops stale nudges.
- **`assignedTo`** is a weak ref to an organizer, validated against the organizer
  id set in the router. `null` unassigns.
- **CLAIM-ON-REPLY.** An ORGANIZER sending into a thread with **no** assignee
  becomes the assignee, as part of the same mutation (`claimConversationIfUnassigned`).
  The write is a `setIfMissing`, so two organizers replying at once cannot steal
  from each other — Sanity applies the first, and only that caller gets
  `claimed: true` back (the client turns that into a toast). A non-organizer
  never claims, and an owned thread is never re-owned.
- **`needsReply`** is **derived, never stored**: a thread needs an organizer reply
  when it is not resolved **and** its last message's author is not an organizer.
  The last-author projection (`LAST_AUTHOR_REF`) is **exported from one place** and
  imported by both the inbox filter and the stale-nudge job, so the two can never
  drift on "whose court is the ball in".

**The empty-organizer guard.** Both the GROQ filter (`count($organizerIds) > 0`)
and the JS derivation (`organizerSet.size > 0`) refuse to compute needs-reply when
the organizer set is empty. This is load-bearing: with an empty set, `author in
[]` is false, so `!(author in organizers)` is **vacuously true for every thread** —
a misconfigured conference (or a transient organizer-fetch failure) would flood the
needs-reply view and misroute nudges. No organizers means nobody can reply, so
needs-reply is empty. The organizer cache only stores **successful** reads for
exactly this reason (a failed fetch is never poisoned in as an empty set).

### The six views

Requested via `ListConversationsSchema.view`; semantics in
`src/lib/messaging/types.ts` and enforced in `buildViewPredicate`. Organizers may
use all six; a **speaker is restricted** to `active`/`archived`/`all`
(`SPEAKER_ALLOWED_VIEWS`) and the router rejects the organizer-only views with
`BAD_REQUEST` rather than silently coercing.

| View          | Organizer semantics                                              | Speaker semantics      |
| ------------- | ---------------------------------------------------------------- | ---------------------- |
| `active`      | open **and** not globally archived **and** not per-user archived | not per-user archived  |
| `needs-reply` | active **and** last author is not an organizer                   | _(rejected)_           |
| `mine`        | active **and** `assignedTo == caller`                            | _(rejected)_           |
| `resolved`    | resolved **and** not archived (global or per-user)               | _(rejected)_           |
| `archived`    | globally **or** per-user archived                                | per-user archived only |
| `all`         | everything, no filter                                            | everything, no filter  |

Global archive is an **organizer-side hide**, so a speaker keeps seeing a
globally-archived thread; only their **own** per-user archive hides it from them.
Every view filter is ANDed into the base predicate **before** the `order | slice`,
because per-user archive lives in a separate document — filtering after the slice
would silently shrink pages.

### Stale-nudge policy (`src/lib/messaging/nudge.ts`)

A daily cron nudges threads where the ball has sat in the organizers' court. A
conversation is nudged when it is **open**, **not globally archived**, its **last
message is from a non-organizer**, and it has had **no activity for
`STALE_AFTER_DAYS` (3) days**. The nudge is one `message_stale` hub notification
routed **to the assignee when set, else to the thread's team, else to every
organizer**, deep-linked to the admin thread. `lastStaleNudgeAt` is then stamped so
the thread is not nudged again **until a newer message arrives**
(`lastStaleNudgeAt < lastMessageAt` re-arms it).

**Escalation.** Routing to an assignee alone narrows the alarm to one person, so
an ASSIGNED thread still unanswered `ESCALATE_AFTER_DAYS` (3) later — 6 days quiet
in total — is nudged **once more**, to the assignee **plus** the routed team/all
set. Escalation only ever WIDENS; the owner never loses the alarm. It needs no
extra field: the escalated nudge stamps `lastStaleNudgeAt = now`, which is already
past `lastMessageAt + 6 days`, and the selection only re-offers an already-nudged
thread while its stamp is still **before** that bound — so it fires at most once
per trailing message. Both sides of that GROQ comparison are wrapped in
`dateTime()`; a Sanity datetime field is a **string** in GROQ, and `string <
datetime` evaluates to **null**, so an unwrapped comparison would silently never
match. Unassigned threads are unaffected (their first nudge already reaches the
team).
A thread with no resolvable conference, or no assignee **and** no organizers, is
skipped **without** stamping (so it retries once organizers exist). The run is
capped at `MAX_CONVERSATIONS_PER_RUN` (200), never throws, and isolates each
thread. The `message_stale` push rides the `messages` category
(`pushCategoryForNotificationType`), alongside `message_received` and
`conversation_assigned`.

### Auto-close policy (`src/lib/messaging/autoClose.ts`)

The nudge's exact complement, on the same daily cron. The nudge fires when the
last message is from a **non-organizer** (we owe them a reply); auto-close fires
when the last message is from an **organizer** and the non-organizer has not come
back for `AUTO_CLOSE_AFTER_DAYS` (7) days, and sets `status: 'resolved'` — the same
value the Resolve button writes. The two selections use the same `LAST_AUTHOR_REF`
projection with opposite polarity, so they are mutually exclusive by construction.

Closing is safe because it is **cheap to undo**: reopen-on-reply means the speaker
simply replying puts the thread back to `open`, so a thread closed too early heals
itself with no organizer action. The job is idempotent (it selects only `open`
threads and the sole write leaves that set), capped at 200 per run, and never
throws. Globally-archived threads are deliberately **not** excluded — archive is
an organizer-side hide, not a lifecycle state.

## Channel matrix (the delivery contract)

A committed message fans out through `notifyNewMessage`
(`src/lib/messaging/notify.ts`), **detached from the response path** via
`runAfterResponse` (A8): the message is already committed and returned before the
fan-out runs, so a large recipient set can never hang the Send button. The whole
fan-out is wrapped in the **never-fail envelope** — any failure is caught and
logged and can never fail the (already committed) write.

**Recipients** = every participant **except the actor** (actor exclusion mirrors
the hub rule — you are never notified about your own message). Participants are:
proposal threads → proposal speakers ∪ organizers; general threads → creator ∪
subjectSpeaker ∪ organizers.

**Team routing (TEAMS-2).** The `organizers` half of that recipient set is
expanded through the `cfp` team (`resolveRoutedOrganizerIds`,
`src/lib/teams/routing.ts`): when a conference configures a non-empty `cfp` team,
only its members receive the organizer fan-out; **with no team the set is exactly
all organizers, as before**. This is the routing column only — the speaker
participants, `canAccessConversation`, and inbox visibility are untouched (the
FULL organizer set still classifies who is an organizer for the email-default and
link columns below). Sponsor threads (`notifySponsorMessage`) route the same way
through the `sponsors` team; see the sponsor fan-out matrix. See
`docs/ORGANIZER_TEAMS.md` for the full routing map and the single fallback
contract.

### Contract table (per new message)

Columns are the recipient's per-conversation state. "hub", "push", "email",
"slack" are the channels.

| Recipient state                                                    | Hub | Push | Email                                                              | Slack                         |
| ------------------------------------------------------------------ | --- | ---- | ------------------------------------------------------------------ | ----------------------------- |
| **Actor** (message author)                                         | —   | —    | —                                                                  | see note                      |
| **Muted** (`preference.muted`)                                     | —   | —    | —                                                                  | n/a                           |
| Speaker, `emailOverride: default`, `messagingEmailDefault ≠ false` | ✔   | ✔    | ✔                                                                  | n/a                           |
| Speaker, `emailOverride: off`                                      | ✔   | ✔    | —                                                                  | n/a                           |
| Speaker, `emailOverride: on`                                       | ✔   | ✔    | ✔                                                                  | n/a                           |
| **Organizer**, `emailOverride: default`                            | ✔   | ✔    | **—** (off by default; one shared copy to the org-contact address) | n/a                           |
| Organizer, `emailOverride: on`                                     | ✔   | ✔    | ✔                                                                  | n/a                           |
| **Author is a speaker** (any recipient)                            | —   | —    | —                                                                  | **✔ one post to CFP channel** |
| **Author is an organizer**                                         | —   | —    | —                                                                  | **—**                         |

Notes on each channel:

- **HUB + push collapse.** Hub delivery is `upsertMessageNotifications`: **one
  collapsed document per (recipient, conversation)**, re-surfaced on every message,
  with a **per-recipient audience link** (organizers → `/admin`, speakers →
  `/cfp`). Web push rides inside the same upsert (category `messages`) with a
  **stable tag `msg:<convId>`** so successive pushes for a thread **replace** each
  other on the device instead of stacking N lock-screen notifications while the hub
  shows one collapsed item. Per-recipient upserts are chunked (10) and committed via
  `Promise.allSettled`, so one malformed recipient ref cannot fail the whole
  fan-out, and push fires only for chunks that actually committed. **Push carries an
  extra gate:** `deliverPushToRecipient` maps `message_received → 'messages'`
  (`pushCategoryForNotificationType`) and drops the push if the recipient turned
  that category off (`state.preferences['messages']`) — independent of the hub item,
  which still appears. Push is also a no-op when VAPID is unconfigured, and prunes
  `404`/`410` (gone) subscriptions.
- **EMAIL.** Sent to non-muted recipients whose **effective** email pref is ON.
  The default is **audience-split**: a **speaker** is on unless
  `emailOverride === 'off'` — `'on'`, or `'default'` **and**
  `messagingEmailDefault !== false` (absent-means-on) — while an **organizer** is
  **off by default** and receives a per-recipient email only on an explicit opt-in
  (`emailOverride === 'on'`, or `'default'` **and** `messagingEmailDefault === true`).
  Instead of N per-organizer emails, a **speaker-authored** message sends **one
  shared copy** to the conference `contactEmail` (fallback `cfpEmail`; skipped if
  neither is set), preserving an email trail without flooding every organizer's
  inbox. Delivery is bounded to `EMAIL_CONCURRENCY` (3) in-flight sends via a
  worker pool (`sendMessageEmails`), each `sendOne` is never-fail and wrapped in
  `retryWithBackoff` (absorbs Resend 429s). The per-recipient `replyUrl`
  (`absoluteEmailLink` → `conversationEmailLinkPath`) points at the recipient's
  **thread route** (`/admin/messages/<id>` — the three-pane workspace with that
  conversation selected — or `/cfp/messages/<id>`), not the proposal `#messages`
  fragment, and the body copy is audience-correct
  (`isOrganizer`).
- **SLACK.** Fires **only for speaker-authored** messages (`!authorIsOrganizer`),
  one post to the `cfp` team's Slack channel — `resolveTeamSlackChannel({ teamKey:
'cfp', kind: 'cfp' })`, which falls back to `conference.cfpNotificationChannel`
  (today's channel) when no team channel is set — and is **independent of every
  per-recipient preference** — muting your own hub/email does not silence the
  organizer channel. All interpolated fields are `escapeMrkdwn`-escaped. Slack is
  the one channel that is **mute-independent**.
- **Rate limits.** `message.send` is throttled per speaker
  (`SEND_MAX_IN_WINDOW = 10` per `SEND_WINDOW_MS = 60s`), claimed **only after**
  authz/validation (only a committed send triggers the Slack + N-email
  amplification). The map is size-capped (`MAX_RATE_ENTRIES = 10_000`). This is
  per warm serverless instance, with the email/Slack providers rate-limiting
  further downstream.

### Withdrawals through the API

A speaker who withdraws on the site goes through `proposal.action`, which does
everything itself. A withdrawal through the API is stored by `konf-cfp`, and
`konf-notifications` tells the routed organizers (the CFP team, otherwise all of
them) in the hub and on Slack. The rest is the site's code, which `konf-cfp`
reaches through `POST /api/cfp/service/proposal-effects` (#2302). A submission
through the API uses the same call, only for web push (#2220).

- **When.** After the change is stored and without delaying the answer:
  `submitted` for a new talk or a stored draft that is submitted, `withdrawn` for
  every withdrawal, `updated` for an edit of a confirmed talk.
  Production only.
- **Failure.** `konf-cfp` waits 10 seconds for an answer and tries once more after
  a network error, a timeout or a `5xx`. Then it logs `site_effects.failed`
  ([SECRETS.md](./SECRETS.md#cfp-effects-key)) and gives up; the speaker's change
  stands. A lost call means no push.
- **Request.** Header `x-konf-service`: a signed assertion over the exact body,
  verified with `CFP_PUBLIC_KEYS` ([SECRETS.md](./SECRETS.md#cfp-effects-key)).
  Its `sub` is the acting speaker. Body: `{ proposalId, event }` and nothing
  else, where `event` is `submitted`, `withdrawn` or `updated`.
- **Answers.** `200` (also when there was nothing to do), `400` for a body that
  does not fit, `401` without a valid assertion, `404` when the talk does not
  exist or the actor is not one of its speakers, `500` when something failed. A
  `500` can be retried, but see the lost answer below.
- **A repeated call** within 10 minutes of the talk's newest withdrawal message
  tells nobody again. A call after that counts as a new withdrawal while the talk
  is withdrawn: it posts under the next numbered id and tells people once. After
  ten messages for one talk the answer is `500` and nothing is posted.
- **Every accepted `withdrawn` or `updated` call** expires the conference's public
  reads and its Feedback Code index at once, as a withdrawal on the site does. A
  `submitted` call does not, because a submitted talk is not public. The next read goes through
  Sanity's CDN with `cacheMode: 'noStale'`. If it runs before Sanity has purged the
  CDN, `/program` can still show the old talk for up to an hour.
- **A conference without a domain** gets every effect. Its message emails carry no
  reply, event or preferences link, because the platform host cannot open them. A
  conference that has a domain but cannot be loaded answers `500`.
- **Web push to organizers.** For `submitted` and `withdrawn`, while the stored talk
  still has that status, the site sends push to the organizers `konf-notifications`
  picks, with the same text and each organizer's own push settings. It runs after
  the answer, and a failure is only logged. A withdrawal without a reason is
  included. The speaker who acted gets none; a co-speaker who is one of those
  organizers does, as on the site. The site writes no hub item here, because
  `konf-notifications` does that at about the same time, so the badge count can be
  one short. A repeated call sends the push again with the same `tag`
  (`proposal-<event>-<proposalId>`), and the device replaces the first one.
- **Only when `event` is `withdrawn` and the stored talk is withdrawn**, the
  speakers without another confirmed talk leave the email audience, and the
  reason is posted in the talk's thread as `message.withdrawn.<proposalId>`. No
  reason, no message, as on the site.
- **Fan-out.** Only the call that stored the message runs `notifyNewMessage`, with
  `organizersAlreadyNotified`: no Slack post, and no hub item or message push for the
  routed organizers. Their notice is the status item from `konf-notifications` and
  the push above. The
  inbox counts that item as one unread message once the thread has the withdrawal
  message (`WITHDRAWAL_ITEM` in `src/lib/messaging/links.ts`). There is no mark when
  the speaker who withdrew is also an organizer, and the mark goes when the item is
  deleted after 90 days. A co-speaker who is an organizer outside the CFP team still
  gets a hub item. Emails follow the table above, the org-contact copy included.

If the site stops after the message is stored, that fan-out is lost, not repeated.
The same happens when Sanity stores the message but its answer is lost: the call
answers `500`, and a retry within 10 minutes finds the message, answers `200` and
tells nobody. The query below does not list these talks, because the message exists.

**Finding lost calls.** This lists withdrawn talks whose thread never got the
withdrawal message. Run it in Vision with `$since` set to when the caller went
live, for example `"2027-01-15T00:00:00Z"`:

```groq
*[_type == "talk" && status == "withdrawn"
  && length(withdrawnReason) > 0
  && !(_id in path("drafts.**")) && !(_id in path("versions.**"))
  && _updatedAt > $since
  && count(*[_id == "message.withdrawn." + ^._id]) == 0
]{ _id, title, _updatedAt, "conference": conference->title }
```

A talk stores no time of withdrawal, so an older withdrawal that was edited after
`$since` is listed too, and so is one made by hand in Studio. A talk that was
reopened and withdrawn again keeps its first message, so a lost second call is not
listed. A lost call for an edit leaves no trace here; the caches expire by
themselves.

### Auto-mark-read

Opening a thread clears its `message_received` notifications for the bell:
`ConversationThread` calls `notification.markReadByLink` with **both** audience
link variants (a recipient only ever received one) once messages load, again on
regained focus, and again when the newest message id advances while the tab is
visible. It never fires while impersonating (that would corrupt the real
speaker's unread state). It also clears the status item of a withdrawal through the
API, because that item is the thread's unread mark for the routed organizers.

## Link contracts

The deep-link contract is a **pure** helper (`conversationLinkPath` in
`src/lib/messaging/links.ts`) deliberately kept **outside** the `server-only`
data layer so client components can derive links without pulling the server bundle
into the browser. It resolves an app-relative path from `(type, proposalId,
isOrganizer)`:

| Thread   | Organizer                          | Speaker                          |
| -------- | ---------------------------------- | -------------------------------- |
| proposal | `/admin/proposals/<id>#messages`   | `/cfp/proposal/<id>#messages`    |
| general  | `/admin/messages/<conversationId>` | `/cfp/messages/<conversationId>` |

- **Audience derivation.** The recipient's audience is the **server-derived**
  organizer id set (`organizerSet.has(id)`) — never client input.
- **Per-recipient fan-out links.** Each hub item / email carries the link for
  **that** recipient's surface, so an organizer and a speaker on the same thread
  get different links to the same conversation.
- **`markReadByLink`.** The auto-clear matches on `link in $links` (bounded to 8),
  filtered by `recipient._ref == caller` — the recipient filter **is** the
  ownership guard, so a foreign link clears nothing but the caller's own matching
  notifications. Matching by link (both variants) is robust to whichever audience
  the recipient actually received.
- **Proposal `#messages` fragment**, answered differently per audience. On the
  SPEAKER page `ProposalMessagesSection` mounts under `id="messages"` with
  `scroll-mt-20`, so a link ending `…/#messages` scrolls to the thread card. On
  the ORGANIZER page there is no embed to scroll to: `ProposalMessagesRedirect`
  forwards to `/admin/messages/<conversationId>` (a `replace`, so Back does not
  bounce forward again). The stored link strings are unchanged either way —
  `conversationLinkPath` still emits `/admin/proposals/<id>#messages`, and must,
  because that exact string is matched by `link in $links`.
- **Audience-correct redirect ("C9").** A recipient can be handed the "wrong"
  audience's general-thread link (an organizer follows a `/cfp/messages/<id>` link,
  or a speaker a `/admin/…` one). The two standalone thread pages guard against
  this with a **Server-Component `redirect()`**: `/cfp/messages/[id]/page.tsx`
  redirects an organizer (**not** while impersonating) to `/admin/messages/<id>`,
  and `/admin/messages/[id]/page.tsx` redirects a non-organizer speaker to
  `/cfp/messages/<id>`. Impersonation is excluded so an organizer acting as a
  speaker still sees the speaker surface. (Read-marking is **not** done here — it
  happens client-side once `ConversationThread` mounts.) _("C9" is this document's
  label; the code carries no such marker.)_
- **Service-worker tap-through.** `public/sw.js` stores the deep link in
  `notification.data.url` (sanitised to a same-origin app-relative path by
  `sanitizeNotificationUrl`) and, on `notificationclick`, **focuses a tab already
  on that URL, else navigates an open window to it, else opens a new one**. Routing
  uses `data.url` — **the `tag` (`msg:<convId>`) drives only OS-level
  collapse/replacement**, not the tap target. The push `tag`/`url` mirror the pure
  helper `src/lib/pwa/push-payload.ts` (kept in sync by a test).
- **Email → thread page.** `MessageNotificationTemplate` renders a "Reply in app"
  CTA at the per-recipient absolute `replyUrl` (`absoluteEmailLink` →
  `conversationEmailLinkPath`, audience-correct) plus a "Manage notification
  preferences" link at `/cfp/profile#notification-settings` (the same target for
  both audiences, since settings live on the CFP profile). A conference without a
  domain gets neither link. The email body links to
  the **standalone thread page** (not the proposal `#messages` fragment): a message
  email is frequently opened logged-out and the auth redirect drops the URL
  fragment, so the thread page gives both audiences a stable, fragment-free
  destination (the C9 audience redirect covers a wrong-audience link).

## Lifecycle

Two retention horizons and several cascades keep the data honest. All these jobs
run from **one daily cron route** — `src/app/api/cron/cleanup-notifications`
(`vercel.json`: `0 4 * * *`, Bearer `CRON_SECRET`) — in a deliberate order:
**90-day notification purge → 24-month messaging purge → stale nudge →
auto-close**. The messaging purge runs after the 90-day pass (so aged-out message
notifications are already gone); the nudge and the auto-close that mirrors it run
last and neither ever throws.

- **90-day notification retention** (`deleteNotificationsOlderThan`,
  `src/lib/notification/sanity.ts`). A daily cron hard-deletes hub notifications
  older than 90 days — **including unread ones**, because the hub is not an
  archive. The **one exception** is an **unread `message_received`** notification:
  it is the only store of a conversation's per-recipient unread state (the messages
  themselves are immortal), so purging it would silently drop the unread signal.
  It is therefore **excluded** from the cutoff until read; once read it ages out
  normally.
- **24-month messaging purge** (`deleteExpiredMessagingData`,
  `src/lib/messaging/retention.ts`). Messages/conversations carry no per-document
  retention, so this horizon is the **only** thing that ever purges a wound-down
  edition. A daily cron deletes **all** messaging data — messages, conversations,
  preferences and the collapsed `message_received` notifications — for every
  conference whose `endDate` is more than `RETENTION_MONTHS` (24) months in the
  past. The privacy page documents this window.
- **Deletion order (strong refs first).** Per conference the delete runs
  `messages → conversationPreferences → conversations → message_received notifications`.
  Both messages **and** preferences strong-ref the conversation, so both must
  precede it or the conversation delete 409s. Notifications carry no stored ref
  and are matched by the conversation's deep link (**both** audience variants).
  Deletes are chunked (`DELETE_CHUNK_SIZE = 100`) under Sanity's per-transaction
  ceiling; each conference is isolated (`MAX_CONFERENCES_PER_RUN = 50`) so one
  edition's failure never blocks the rest.
- **Proposal-delete cascade** (`deleteProposal`, `src/lib/proposal/data/sanity.ts`).
  `conversation` and `notification` are **non-blocking types** (weak refs) so an
  active thread never blocks a proposal delete. The cascade removes, in the same
  strong-refs-first order, the proposal thread's messages → preferences →
  conversation → its `message_received` notifications (matched by deep link, both
  variants) → then invites/reviews/proposal atomically last. Hub notifications that
  merely carry a weak `relatedProposal` are **kept** (the dangling ref renders
  harmlessly).
- **Co-speaker cleanup.** When a co-speaker is removed from a proposal
  (`proposal.ts` removal mutation), `deleteMessageNotificationsFor` deletes their
  collapsed `message_received` notifications for those threads (both read and
  unread) — they would otherwise linger as **permanent phantom unread**: the bell
  keeps counting them, the deep link 403/404s once access is gone, and mark-read can
  never fire because they can no longer open the thread. It is never-fail (runs
  after the committed removal, must not fail it).

## Security model

Multi-tenant isolation and no-oracle authorization are the two pillars.

- **Server-derived identity, always.** No schema carries a `conferenceId` or a
  speaker id from the client — the conference is resolved from the domain, the
  actor is always `ctx.speaker._id`, and recipient/participant sets are derived
  from server-side refs (proposal speakers, organizer ids). A client can never
  target another user or another conference.
- **Authz matrix** (`canAccessConversation`): any organizer; **or** a proposal
  thread where the speaker is on the proposal; **or** a general thread the speaker
  created or is the `subjectSpeaker` of. The organizer-only management mutations
  (`setStatus`/`setAssignee`/`setArchived`) additionally require
  `isOrganizer === true` via `loadManageableConversation`.
- **No existence oracle (A3).** `getConversation`/`listMessages`/`setPreference`
  and the management mutations collapse **absent**, **inaccessible**, and (for
  organizers-only mutations) **non-organizer** into a single `NOT_FOUND`. With
  deterministic proposal-thread ids, this is what prevents a response from
  revealing whether a thread the caller can't see exists.
- **Cross-conference guard (A4/A5).** Posting to a `conversationId` verifies
  `conferenceId` match (a wrong-edition thread would stamp messages with
  wrong-domain links). An organizer-initiated general thread requires the
  recipient to have **standing in this conference** (a talk here, or the organizer
  flag) — matching the admin speaker picker's population, not merely "exists
  somewhere".
- **Send throttle (A2)** as above — claimed only for genuine, committed sends.
- **Slack escaping.** Every interpolated field in a Slack block is passed through
  `escapeMrkdwn`.
- **GDPR.** Weak refs make speaker erasure non-blocking: the admin erase is a bare
  `clientWrite.delete(speakerId)` (`src/server/routers/speaker.ts`) that relies
  entirely on those weak refs — no messaging re-pointing. Erased-speaker docs
  survive with dangling refs (rendered as `Speaker`/`Organizers` labels) until the
  24-month purge or a proposal cascade removes them. Schema `weak: true` only fixes
  **new** writes, so migration **041** (`migrations/041-weak-messaging-refs/`)
  backfills `_weak: true` onto **existing** `message.author`,
  `conversation.createdBy`/`subjectSpeaker`, and `notification.recipient`/`actor`
  refs (idempotent, skips drafts). It is **committed but NOT run by default** — it
  runs via the `Run Sanity Migration` workflow after maintainer review. Until then,
  a speaker who messaged before the schema change can still be an erasure trap on
  those pre-existing strong refs. The 24-month purge is the documented retention
  window.

## Sponsor threads (party model, G2b)

A **third thread shape**, `conversationType: 'sponsor'`, extends the two speaker
shapes with a **sponsor↔organizer** thread. It reuses the whole machinery
(deterministic id, `participants[]` party model, hub/push/email/Slack fan-out,
`ConversationThread`) with these sponsor-specific rules. **Maintainer-locked:**
there is **one thread per `sponsorForConference`** as a UI guarantee — the model
stays multi-thread-general, and the single thread is simply the only id a sponsor
ever gets (`conversation.sponsor.<sfcId>`). No special-casing beyond deriving that
id.

- **Id scheme.** `conversation.sponsor.<sfcId>` (`sponsorConversationId` in
  `links.ts`), created via `ensureSponsorConversation` with `createIfNotExists`, so
  the portal-send and organizer-send paths converge on one document.
- **Participants.** `[{ sponsor: <sfcId> }, { group: 'organizers' }]`, written
  directly at creation (the sponsor party id is not expressible from the legacy
  fields, so `participants[]` is authoritative — `deriveParties` returns only the
  organizers group for a hypothetical participants-less sponsor doc).
- **Author model.** ORGANIZER authors keep the legacy `author` speaker ref +
  speaker `authorParty`. SPONSOR authors have **no speaker doc**: the message
  carries `authorParty = { sponsor }` + an `authorName` **string snapshot** (the
  contact person the portal sender picked) with `author` UNSET. The thread render
  shows `authorName` + a "Sponsor" badge for these.
- **Schema requiredness relaxations.** `conversation.createdBy` and
  `message.author` were **required → optional** (documented in the schema files) —
  a portal-initiated sponsor thread has no speaker creator, and a sponsor-authored
  message has no speaker author. An **organizer-initiated** thread still records the
  acting organizer as `createdBy` (the audit trail names a human when one exists).
  `message.authorName` was **added**. `conversation.conversationType` gained
  `'sponsor'`; `sponsorActivity.activityType` gained `'message'`.
- **Authorization.** The sponsor side is authed **only** by the portal token
  (`validateSponsorMessagingToken`, per-request GROQ on `registrationToken`) — never
  a speaker/organizer session. A SPEAKER accesses a sponsor thread **iff** organizer
  (the existing `canAccessConversation` short-circuit). Speaker-audience inbox
  queries never return sponsor threads: `SPEAKER_SCOPE_PREDICATE` keys on
  `createdBy`/`subjectSpeaker`/`proposal->speakers` (a sponsor thread has none) and
  **also** carries an explicit `conversationType != "sponsor"` guard as
  defence-in-depth. The organizer inbox has no type restriction, so it **includes**
  sponsor threads (amber "Sponsor" chip, counterpart = sponsor company name).
- **Portal API (public, token-authed, rate-limited).** `sponsorMessages.list
{ token }` → validate → thread messages + contact-person names for the author
  picker. `sponsorMessages.send { token, body, authorName }` → validate + rate limit
  - body 1..5000 trimmed + `authorName` **STRICT-matched** to a contact person →
    `ensureSponsorConversation` → `addMessage` (sponsor author) → fan-out. **No
    conversation id is accepted from the client — the token IS the thread selector.**
    Rate limits (module-Map, per-token, per-instance): validate **30/min**, send
    **5/min**.

### Sponsor fan-out matrix (`notifySponsorMessage`)

A sibling of `notifyNewMessage` (integrated, not forked — reuses
`upsertMessageNotifications`, bounded-concurrency email, `createSponsorActivity`).

| Author        | Hub (+push)                                                                                                                        | Email                                                                                                                                 | Slack                                                                                                   | Activity                     |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ---------------------------- |
| **Sponsor**   | the `sponsors` **team** (all organizers when unset), title `New message from <name> (Sponsor) — <subject>`, `/admin/messages/<id>` | — (no speaker/contact emails)                                                                                                         | **sales** channel (`sendSalesNotification` → `sponsors`/`sales` team channel, "💬 New sponsor message") | `message` (system)           |
| **Organizer** | the `sponsors` **team** minus the author (mute-respected)                                                                          | ALL `contactPersons` via `sponsorEmail` from-address, deep-linked to the portal (`buildPortalUrl` + `#messages`), bounded concurrency | — (no Slack)                                                                                            | `message` (acting organizer) |

**Preferences.** `conversationPreference` (mute/email) applies to the ORGANIZER
participants exactly as for speaker threads. **Sponsors have no preference
documents** (no speaker id to key one on) — they always receive the email.

**Hub routing note (TEAMS-2, implemented).** Sponsor hub notifications route
through the `sponsors` team via `resolveRoutedOrganizerIds`, falling back to
**ALL organizers** when that team is not configured (the single fallback
contract). Team routing is recipient-only and adds no access boundary — see
`docs/ORGANIZER_TEAMS.md`.

## Related documents

- **`MESSAGING_UX.md`** — surface map, user flows, the archive/mute precedence
  table, and the full decision log.
- **`AGENTS.md` → "In-app notifications"** — the never-fail / actor-exclusion /
  per-recipient / retention rules this system inherits.
- **`EMAIL_SYSTEM.md`**, **`TRPC_SERVER_ARCHITECTURE.md`**,
  **`PRIVACY_OPERATIONS.md`** — the subsystems messaging reuses.
