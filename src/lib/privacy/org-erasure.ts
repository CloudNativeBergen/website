/**
 * The admin Privacy page's erasure (#1045, #1310): one organization handles
 * one person's erasure request, by email.
 *
 * NOT A SECOND ERASURE. Everything that touches a speaker goes through
 * `eraseSpeakerInPlace` (the core `pnpm erase-speaker` runs) and everything
 * that touches a sponsor send record through `eraseSponsorContactSendRecords`
 * (the core of `pnpm erase-sponsor-contact`). What this module adds is the
 * ORGANIZATION BOUNDARY around them, because the CLI is the platform operator
 * acting for the person everywhere and the page is one tenant:
 *
 *  - A speaker document is shared across organizations. It is erased in full
 *    only when the speaker is EXCLUSIVE to this organization — the same
 *    `requireSpeakerInCurrentOrg(id, { requireExclusive: true })` guard a
 *    merge must pass — AND no document the erasure would touch belongs to
 *    another organization. Otherwise the speaker is left exactly as it is, and
 *    the preview says so: the other organization (or the operator, with the
 *    CLI) handles it. There is no partial anonymisation of a shared speaker.
 *  - Co-speaker invitations and workshop signups for the address are deleted
 *    at this organization's conferences only. This is the path for a person
 *    with no speaker document at all (#1045 gap 3).
 *  - Sponsor send records: this organization's only.
 *  - The shared WorkOS login (#1310) is deleted only when the person has no
 *    workshop signup at another organization's conference. Otherwise this
 *    organization's signups go and the login stays.
 *
 * The plan is ALWAYS computed here, server-side, from the email alone: the
 * erase step re-runs it and never takes a plan from the client.
 *
 * WHAT THE PAGE MAY SHOW: document ids of this organization only. An id not
 * proven to be its own, and every error text from Sanity, D1, WorkOS or
 * Resend, goes to the server log (`logDetail`) and the page gets fixed words.
 */

import { TRPCError } from '@trpc/server'
import { getPublishedId } from '@sanity/client/csm'
import {
  mergeConferences,
  type ConferenceCandidate,
} from '@/lib/conference/merge'
import { groq } from 'next-sanity'
import { clientReadUncached, clientWrite } from '@/lib/sanity/client'
import { commitWasRejected, sanityStatus } from '@/lib/sanity/status'
import { versionsClient } from '@/lib/feedback/sanity'
import { maskAddresses, normalizeEmail } from '@/lib/speaker/email'
import {
  ERASED_NOT_VERIFIED,
  eraseSpeakerInPlace,
  type EraseSpeakerOptions,
  type ErasurePlan,
  type ErasureVerification,
} from '@/lib/speaker/erasure'
import {
  fetchSpeakerFeedbackInputs,
  planSpeakerFeedbackErasure,
} from '@/lib/speaker/erasure-feedback'
import { eraseSponsorContactSendRecords } from '@/lib/sponsor-crm/contact-erasure'
import { writePrivacyErasureLog } from './erasure-log'
import { removeFromSpeakerAudiences } from '@/lib/speaker/audience-erasure'
import { workshopWorkOS } from '@/lib/workshop/central-sign-in/workos'
import { requireSpeakerInCurrentOrg } from '@/server/tenancy'

/**
 * The refusals an organizer may read in words, when they are about this
 * organization's own conference. Every other one, and every kind added to the
 * core later, is only counted.
 */
const SHOWN_REFUSALS: ReadonlySet<string> = new Set(['soleOrganizer'])

/** More matches than this for one address is not one person; use the CLI. */
const MAX_SPEAKERS = 5

export type ErasureKind =
  | 'speaker'
  | 'talks'
  | 'heldSnapshots'
  | 'heldFeedback'
  | 'invitations'
  | 'sponsorContacts'
  | 'agreements'
  | 'workshops'
  | 'login'
  | 'other'

export interface ErasureItem {
  id: string
  label: string
}

export interface ErasureGroup {
  kind: ErasureKind
  title: string
  /** What happens: deleted or anonymised (`erase`), or left as it is. */
  action: 'erase' | 'keep'
  /** Why, when it is kept or what "erase" means here. */
  note?: string
  items: ErasureItem[]
}

export interface OrgErasurePreview {
  email: string
  groups: ErasureGroup[]
  /** What stays after the erasure, and who has to handle it. */
  remains: string[]
  /** Non-empty: the erasure cannot run from the page. */
  refusals: string[]
  nothingFound: boolean
}

interface SpeakerCandidate {
  id: string
  name: string
  /** The plan the CLI would run; `null` when the speaker is kept. */
  plan: ErasurePlan | null
  keepReason: string | null
  /** The plan's documents proven to be this organization's. */
  ownIds: ReadonlySet<string>
}

interface OrgErasurePlan {
  preview: OrgErasurePreview
  fullSpeakerIds: string[]
  /** A speaker matched and is not erased here, so their contact stays too. */
  speakerKept: boolean
  workosIds: string[]
  deleteLogin: boolean
  workosError: string | null
}

interface Scope {
  email: string
  orgId: string
}

async function findSpeakers({ email, orgId }: Scope) {
  return (
    (await clientReadUncached.fetch<{ _id: string; name?: string }[]>(
      // groq-global-scoped: speakers this org has standing over (membership ∨
      // participation, `SPEAKER_ORG_FILTER`) whose address matches.
      groq`*[_type == "speaker" && (lower(email) == $email || count(knownEmails[lower(@) == $email]) > 0) && ($orgId in coalesce(organizations, [])[]._ref || count(*[_type == "talk" && references(^._id) && conference->organization._ref == $orgId]) > 0)][0...$limit]{ _id, name }`,
      { email, orgId, limit: MAX_SPEAKERS + 1 },
      { cache: 'no-store' },
    )) ?? []
  )
}

/**
 * For the operator: what the page is not told. Addresses are masked, since a
 * failed request can quote its own URL, with every address of the person.
 */
export function logDetail(
  what: string,
  email: string,
  error: unknown,
  context: Record<string, unknown> = {},
) {
  let detail = error instanceof Error ? error.message : String(error)
  const address = normalizeEmail(email)
  for (const form of [address, encodeURIComponent(address)]) {
    detail = detail.replaceAll(form, '<address>')
  }
  console.error(`[privacy-erasure] ${what}`, {
    ...context,
    detail: maskAddresses(detail),
  })
}

/**
 * Why a full erasure would reach outside this org (`reason`, null when it
 * would not), and which of the plan's documents are proven to be this org's.
 */
async function ownership(
  speakerId: string,
  plan: ErasurePlan,
  { email, orgId }: Scope,
): Promise<{ reason: string | null; ownIds: Set<string> }> {
  const ownIds = new Set<string>()
  try {
    await requireSpeakerInCurrentOrg(speakerId, { requireExclusive: true })
  } catch (error) {
    // The guard's own refusals are fixed texts; anything else is a failed read.
    if (error instanceof TRPCError) return { reason: error.message, ownIds }
    logDetail('ownership check failed', email, error, { orgId, speakerId })
    return {
      reason:
        'Could not verify that this speaker belongs only to this organization. Try again.',
      ownIds,
    }
  }
  const ids = [
    ...new Set(
      [...plan.documentPatches, ...plan.documentDeletes].map((d) => d.id),
    ),
  ]
  if (ids.length === 0) return { reason: null, ownIds }
  // The plan may hold Content Release copies (`versions.**`), which the default
  // clients' API version does not return.
  const owners =
    (await versionsClient().fetch<
      {
        _id: string
        owner?: string | null
        members?: (string | null)[] | null
      }[]
    >(
      // groq-global: an ownership probe over the ids the erasure would write,
      // to REFUSE a write into another organization's documents.
      groq`*[_id in $ids]{ _id, "owner": coalesce(organization._ref, conference->organization._ref, sponsorForConference->conference->organization._ref, proposal->conference->organization._ref), "members": organizations[]._ref }`,
      { ids },
      { cache: 'no-store', perspective: 'raw' },
    )) ?? []
  // Raw ids, drafts and release versions included. A row the probe cannot
  // read is not proven ours, so it counts as foreign and the erase is refused.
  // So does a release copy with no owner: its conference may exist only in that
  // release. Other ownerless rows, such as sign-in tokens, are allowed.
  const seen = new Set(owners.map((o) => o._id))
  const foreign =
    ids.filter((id) => !seen.has(id)).length +
    owners.filter(
      (o) =>
        (o.owner && o.owner !== orgId) ||
        (!o.owner && !o.members?.length && o._id.startsWith('versions.')) ||
        (o.members ?? []).some((m) => m && m !== orgId),
    ).length
  for (const o of owners) {
    const holders = o.owner ? [o.owner] : (o.members ?? [])
    if (holders.length > 0 && holders.every((id) => id === orgId)) {
      ownIds.add(o._id)
    }
  }
  return {
    reason:
      foreign > 0
        ? 'Erasing this speaker would change documents this organization does not own.'
        : null,
    ownIds,
  }
}

/**
 * The refusals of a plan that the page may put in words, one line each, and how
 * many of its refusals are left to count.
 */
async function explainRefusals(
  { refusals, refusalTags }: ErasurePlan,
  speakerId: string,
  orgId: string,
): Promise<{ lines: string[]; unnamed: number }> {
  const shown = refusalTags.filter((t) => SHOWN_REFUSALS.has(t.kind))
  const own =
    shown.length === 0
      ? []
      : ((await versionsClient().fetch<
          (ConferenceCandidate & { title?: string | null })[]
        >(
          // groq-global-scoped: ids from the plan, narrowed to this organization.
          groq`*[_id in $ids && organization._ref == $orgId]{ _id, title, domains, organization }`,
          { ids: shown.map((t) => t.conferenceId), orgId },
          { cache: 'no-store', perspective: 'raw' },
        )) ?? [])
  const titles = new Map(
    (await mergeConferences(own)).map((c) => [c._id, c.title || c._id]),
  )
  const named = shown.filter((t) => titles.has(t.conferenceId))
  return {
    // A draft of a conference repeats its title: one line is enough.
    lines: [
      ...new Set(
        named.map(
          (t) =>
            `Speaker ${speakerId}: they are the only organizer of ${titles.get(t.conferenceId)}. Add another organizer to that conference, then run the preview again.`,
        ),
      ),
    ],
    unnamed: refusals.length - named.length,
  }
}

async function workosUserIds(email: string): Promise<string[]> {
  const page = await workshopWorkOS().userManagement.listUsers({ email })
  return page.data.map((user) => user.id)
}

async function orgRecords({ email, orgId }: Scope, workosIds: string[]) {
  const params = { email, orgId, workosIds }
  const records = (await clientReadUncached.fetch<{
    invitations: ErasureItem[]
    signups: (ErasureItem & {
      workosId?: string | null
      workshop?: string | null
      conference?: ConferenceCandidate & { title?: string | null }
    })[]
  }>(
    groq`{
        "invitations": *[_type == "coSpeakerInvitation" && lower(invitedEmail) == $email && conference->organization._ref == $orgId]{
          "id": _id, "label": coalesce(proposal->title, "Invitation") + " (" + coalesce(status, "unknown") + ")"
        },
        "signups": *[_type == "workshopSignup" && (lower(userEmail) == $email || userWorkOSId in $workosIds) && conference->organization._ref == $orgId]{
          "id": _id, "workshop": workshop->title, "conference": conference->{ _id, title, domains, organization }, "workosId": userWorkOSId
        }
      }`,
    params,
    { cache: 'no-store' },
  )) ?? { invitations: [], signups: [] }
  // The conference title is only a label in the erasure report: D1's when
  // the tenant is flagged (#1997). Which signups are erased stays Sanity's.
  // One merge per distinct conference, not per signup.
  const distinct = new Map<
    string,
    ConferenceCandidate & { title?: string | null }
  >()
  for (const { conference } of records.signups) {
    if (conference) distinct.set(conference._id, conference)
  }
  const merged = await mergeConferences([...distinct.values()])
  const titles = new Map(merged.map((c) => [c._id, c.title ?? '']))
  const signups = records.signups.map(({ workshop, conference, ...s }) => ({
    ...s,
    label: `${workshop ?? 'Workshop'} (${conference ? (titles.get(conference._id) ?? '') : ''})`,
  }))
  return { invitations: records.invitations, signups }
}

/**
 * Workshop signups at OTHER organizations for the address or any of the
 * login ids. Server-side only: decides whether the shared login may go, and
 * is never sent to the page. An unreadable answer counts as "in use".
 */
async function foreignSignupCount(
  { email, orgId }: Scope,
  workosIds: string[],
): Promise<number> {
  return (
    (await clientReadUncached.fetch<number>(
      // groq-global: a COUNT of other organizations' signups, to decide
      // whether the SHARED workshop login may be deleted (#1310).
      groq`count(*[_type == "workshopSignup" && (lower(userEmail) == $email || userWorkOSId in $workosIds) && coalesce(conference->organization._ref, "") != $orgId])`,
      { email, orgId, workosIds },
      { cache: 'no-store' },
    )) ?? 1
  )
}

async function talksOf(speakerIds: string[], orgId: string) {
  if (speakerIds.length === 0) return []
  return (
    (await clientReadUncached.fetch<{ _id: string; title?: string }[]>(
      groq`*[_type == "talk" && count((speakers[]._ref)[@ in $speakerIds]) > 0 && conference->organization._ref == $orgId]{ _id, title }`,
      { speakerIds, orgId },
      { cache: 'no-store' },
    )) ?? []
  )
}

const KIND_OF_TYPE: Record<string, ErasureKind> = {
  coSpeakerInvitation: 'invitations',
  sponsorActivity: 'sponsorContacts',
  talk: 'talks',
}

/** Compute what an erasure of `email` at `orgId` would do. Writes nothing. */
export async function planOrgErasure(
  rawEmail: string,
  orgId: string,
): Promise<OrgErasurePlan> {
  const email = normalizeEmail(rawEmail)
  const scope = { email, orgId }
  const refusals: string[] = []
  const remains: string[] = []

  let workosIds: string[] = []
  let workosError: string | null = null
  try {
    workosIds = await workosUserIds(email)
  } catch (error) {
    workosError = error instanceof Error ? error.message : String(error)
    logDetail('WorkOS lookup failed', email, error, { orgId })
  }

  const found = await findSpeakers(scope)
  if (found.length > MAX_SPEAKERS) {
    refusals.push(
      `More than ${MAX_SPEAKERS} speaker profiles match this address. Ask the platform operator to use the CLI.`,
    )
  }
  const speakers: SpeakerCandidate[] = []
  for (const s of found.slice(0, MAX_SPEAKERS)) {
    const dry = await eraseSpeakerInPlace({
      speakerId: s._id,
      actor: 'privacy-page-preview',
      dryRun: true,
    })
    // A reason can name any organization's document (a post, a slug's holder,
    // a merge trail), so the log gets every reason and the page gets a count,
    // apart from the allowlisted ones about this organization.
    const refuse = async (refused: ErasurePlan) => {
      logDetail('refused', email, refused.refusals.join('; '), {
        orgId,
        speakerId: s._id,
      })
      const { lines, unnamed } = await explainRefusals(refused, s._id, orgId)
      refusals.push(...lines)
      if (unnamed === 0) return
      refusals.push(
        `Speaker ${s._id}: the erasure is blocked for ${unnamed} ${lines.length > 0 ? 'other ' : ''}reason(s) that can concern records outside this organization. Send this line to the platform operator, who sees each reason with \`pnpm erase-speaker ${s._id}\`.`,
      )
    }
    if (dry.err || !dry.plan) {
      if (dry.plan?.refusals.length) await refuse(dry.plan)
      else {
        logDetail('planning failed', email, dry.err, {
          orgId,
          speakerId: s._id,
        })
        refusals.push(
          `Speaker ${s._id}: the records could not be read, so nothing is planned. Run the preview again.`,
        )
      }
      continue
    }
    const { reason: shared, ownIds } = await ownership(s._id, dry.plan, scope)
    if (!shared) {
      if (dry.plan.refusals.length > 0) await refuse(dry.plan)
      if (dry.plan.sharedByLinkOnly.length > 0) {
        refusals.push(
          `Speaker ${s._id}: a social handle of theirs is also listed by another speaker. The platform operator must decide this with the CLI (--accept-shared-handles).`,
        )
      }
    }
    speakers.push({
      id: s._id,
      name: s.name ?? s._id,
      plan: shared ? null : dry.plan,
      keepReason: shared,
      ownIds,
    })
  }

  const listed = await orgRecords(scope, workosIds)
  // This org's own signups name login ids too: collect them, then read again
  // with the union, so a signup keyed only by one of those ids is found.
  const allWorkosIds = [
    ...new Set([
      ...workosIds,
      ...listed.signups
        .map((s) => s.workosId)
        .filter((id): id is string => !!id),
    ]),
  ]
  const records =
    allWorkosIds.length > workosIds.length
      ? await orgRecords(scope, allWorkosIds)
      : listed
  const foreignSignups = await foreignSignupCount(scope, allWorkosIds)
  const talks = await talksOf(
    speakers.map((s) => s.id),
    orgId,
  )
  const sponsor = await eraseSponsorContactSendRecords({
    emails: [email],
    actor: 'privacy-page-preview',
    dryRun: true,
    organizationId: orgId,
  })
  if (sponsor.err) {
    logDetail('sponsor contacts not planned', email, sponsor.err, { orgId })
    // Its refusals name this organization's records only; an error may not.
    refusals.push(
      sponsor.refusals?.length
        ? `Sponsor contacts: ${sponsor.refusals.join('; ')}`
        : 'Sponsor contacts: the records could not be read. Run the preview again.',
    )
  }

  const full = speakers.filter((s) => s.plan)
  const kept = speakers.filter((s) => !s.plan)
  const groups: ErasureGroup[] = []

  if (speakers.length > 0) {
    groups.push({
      kind: 'speaker',
      title: 'Speaker profile',
      action: kept.length > 0 ? 'keep' : 'erase',
      note:
        kept.length > 0
          ? 'Not erased here: the profile is not this organization’s alone. The platform operator can erase it with `pnpm erase-speaker`.'
          : 'Anonymised in place: name becomes "Deleted speaker", email, photo, bio, links and logins are removed.',
      items: speakers.map((s) => ({
        id: s.id,
        label: s.keepReason ? `${s.name} — kept: ${s.keepReason}` : s.name,
      })),
    })
  }

  // The dependent writes of every full erasure, grouped by kind.
  const byKind = new Map<ErasureKind, ErasureItem[]>()
  for (const s of full) {
    for (const op of [...s.plan!.documentPatches, ...s.plan!.documentDeletes]) {
      const kind = KIND_OF_TYPE[op.type] ?? 'other'
      byKind.set(kind, [
        ...(byKind.get(kind) ?? []),
        {
          id: s.ownIds.has(op.id) ? op.id : '',
          label: `${op.type}: ${op.reason}`,
        },
      ])
    }
  }

  if (talks.length > 0) {
    groups.push({
      kind: 'talks',
      title: 'Talks and co-speaker links',
      action: kept.length > 0 ? 'keep' : 'erase',
      note:
        kept.length > 0
          ? 'Kept: they point at the shared speaker profile, which stays.'
          : 'The talks stay for the other speakers and the programme; the person is shown as "Deleted speaker".',
      items: [
        ...talks.map((t) => ({ id: t._id, label: t.title ?? t._id })),
        ...(byKind.get('talks') ?? []),
      ],
    })
  }

  // What the erasure leaves on a talk. Snapshots are reached through merged
  // duplicates too, so a talk not known to be this organization's is counted,
  // not named.
  const heldGroup = (
    kind: ErasureKind,
    title: string,
    note: string,
    held: { talkId: string; id: string; reason: string }[],
  ) => {
    if (held.length === 0) return
    const items = held.flatMap(({ talkId, id, reason }) => {
      const talk = talks.find((t) => getPublishedId(t._id) === talkId)
      return talk ? [{ id, label: `${talk.title ?? talk._id}: ${reason}` }] : []
    })
    const unnamed = held.length - items.length
    groups.push({
      kind,
      title,
      action: 'keep',
      note: `${note} Do what each line says, keep an unscheduled release unscheduled until the erasure is done, and run the preview again before you erase: afterwards only the platform operator can finish, with the CLI.`,
      items: [
        ...items,
        ...(unnamed > 0
          ? [
              {
                id: '',
                label: `${unnamed} on talks this page cannot name. Ask the platform operator, who sees them with the CLI.`,
              },
            ]
          : []),
      ],
    })
  }
  // `speaker/erasure-snapshots.ts`
  heldGroup(
    'heldSnapshots',
    'Profile copies on talks that cannot be cleared now',
    'A talk keeps a copy of the speaker’s profile from when it was submitted. These copies stay, and the verification will not say CLEAN.',
    full.flatMap((s) =>
      s.plan!.snapshotsHeld.map((h) => ({
        ...h,
        talkId: getPublishedId(h.id),
      })),
    ),
  )
  // `speaker/erasure-feedback.ts`. Each plan counts the other profiles as
  // speakers who stay; the run erases them in turn, so ask again as it will be.
  const feedbackHeld = full[0]?.plan!.feedbackHeld.slice() ?? []
  for (let i = 1; i < full.length; i++) {
    const { id } = full[i]
    const inputs = await fetchSpeakerFeedbackInputs(
      id,
      talks.map((t) => ({ ...t, _type: 'talk' })),
      full.slice(0, i).map((s) => s.id),
    )
    feedbackHeld.push(...planSpeakerFeedbackErasure(id, inputs).held)
  }
  heldGroup(
    'heldFeedback',
    'Session Feedback that cannot be cleared now',
    'On a talk with no other live speaker the erasure removes the Feedback Code and folds the responses into totals. It cannot finish these talks, and the verification will not say CLEAN.',
    feedbackHeld.map(({ talkId, versionIds, reason }) => ({
      talkId,
      id: versionIds.join(', ') || talkId,
      reason,
    })),
  )

  const invitationIds = new Set(records.invitations.map((i) => i.id))
  const invitations = [
    ...records.invitations,
    ...(byKind.get('invitations') ?? []).filter(
      (i) => !invitationIds.has(i.id),
    ),
  ]
  if (invitations.length > 0) {
    groups.push({
      kind: 'invitations',
      title: 'Co-speaker invitations',
      action: 'erase',
      note: 'Deleted.',
      items: invitations,
    })
  }

  const sponsorItems = full.length
    ? (byKind.get('sponsorContacts') ?? [])
    : sponsor.patches.map((p) => ({ id: p.id, label: p.reason }))
  if (sponsorItems.length > 0) {
    groups.push({
      kind: 'sponsorContacts',
      title: 'Sponsor contacts (sent emails)',
      action: 'erase',
      note: 'Name and address replaced by a marker; the business record stays.',
      items: sponsorItems,
    })
  }

  if (sponsor.revocations.length > 0) {
    groups.push({
      kind: 'agreements',
      title: 'Pending signature agreements',
      action: 'erase',
      note: 'Revoked: the signing link stops working. Signed contracts are not touched.',
      items: sponsor.revocations.map((r) => ({
        id: r.id,
        label: 'pending agreement addressed to the erased signer',
      })),
    })
  }

  if (records.signups.length > 0) {
    groups.push({
      kind: 'workshops',
      title: 'Workshop signups',
      action: 'erase',
      note: 'Deleted. The seat is freed; a waitlist is not promoted automatically, so tell the workshop host.',
      items: records.signups.map(({ id, label }) => ({ id, label })),
    })
  }

  const deleteLogin =
    workosError === null && foreignSignups === 0 && allWorkosIds.length > 0
  if (workosError) {
    groups.push({
      kind: 'login',
      title: 'Workshop login (WorkOS)',
      action: 'keep',
      note: 'Could not check WorkOS. The login is not deleted; try again later.',
      items: [],
    })
  } else if (allWorkosIds.length > 0) {
    groups.push({
      kind: 'login',
      title: 'Workshop login (WorkOS)',
      action: deleteLogin ? 'erase' : 'keep',
      note: deleteLogin
        ? 'Deleted. The login is shared by every conference on the platform.'
        : 'Kept: the login is shared by every conference on the platform and is still in use. Only this organization’s signups are deleted.',
      items: [],
    })
  }

  const otherItems = byKind.get('other') ?? []
  if (otherItems.length > 0) {
    groups.push({
      kind: 'other',
      title: 'Other references',
      action: 'erase',
      note: 'Patched or deleted as listed.',
      items: otherItems,
    })
  }

  // One fixed line: the page must not reveal whether other organizations
  // hold anything about the person.
  remains.push(
    'Data held by other organizations is neither shown nor touched here.',
  )

  return {
    preview: {
      email,
      groups,
      remains,
      refusals,
      nothingFound: groups.length === 0,
    },
    fullSpeakerIds: full.map((s) => s.id),
    speakerKept: kept.length > 0,
    workosIds: allWorkosIds,
    deleteLogin,
    workosError,
  }
}

export interface OrgErasureResult {
  clean: boolean
  /** The verification lines, as the CLI prints them. */
  verification: string[]
  /** Counts for the audit line and the page. */
  counts: Record<string, number>
}

/**
 * Thrown when a write lost a revision race and NOTHING was written before it:
 * preview again and retry.
 */
export class OrgErasureConflictError extends Error {}

/** Thrown when the plan refuses. Its message is safe for the page. */
export class OrgErasureRefusedError extends Error {}

function isConflict(error: unknown): boolean {
  return (
    sanityStatus(error) === 409 ||
    (error instanceof Error && /revision/i.test(error.message))
  )
}

const NOT_REACHED =
  'NOT ERASED. The run stopped before this step. Run the preview again.'
const NOT_ERASED = 'NOT ERASED. This step failed. Run the preview again.'
const NOT_CHECKED =
  'NOT CHECKED. The run stopped before this step was done, so data may be left. Run the preview again.'
const notVerified = (erased: number) =>
  `${erased > 0 ? 'ERASED, ' : ''}NOT VERIFIED. The run stopped before the check, so data may be left. Run the preview again.`
const OUTCOME_UNKNOWN =
  'OUTCOME UNKNOWN. This step failed part-way, so the data may or may not be erased. Run the preview again.'
const SPEAKER_OUTCOME_UNKNOWN =
  'OUTCOME UNKNOWN. The erasure was sent but not confirmed, so the profile may or may not be erased. The platform operator re-runs the CLI with this speaker id (runbook, step 5).'

const WORKOS_DOWN =
  'NOT CHECKED. WorkOS could not be reached. Run the preview again.'
const LOGIN_BY_OPERATOR =
  'A new preview may not find the login. The platform operator finds its id in the server log and finishes.'

const LIST_NOT_REACHED =
  'NOT UPDATED. The run stopped before the address was removed, so it may still be on it. Ask the platform operator to remove it.'

const SPEAKER_LIST = 'Speaker mailing list'
const SPONSOR_LIST = 'Sponsor mailing list'
const SPONSORS = 'Sponsor contacts'
const RECORDS = 'Invitations and workshop signups at this organization'
const LOGIN = 'Workshop login'

/**
 * A run in progress. Every subject starts as not reached and its line is
 * replaced as the run learns more, so a run that stops anywhere still says
 * what it did and never leaves a subject out.
 */
interface Run {
  /** Subject → what is known of it, in the order the page shows. */
  lines: Map<string, string>
  counts: Record<string, number>
  clean: boolean
  /** Login ids not known to be deleted. */
  loginsLeft: string[]
  /** Something was written, or may have been: never report plain "failed". */
  wrote: boolean
}

function startRun(plan: OrgErasurePlan): Run {
  return {
    lines: new Map([
      ...plan.fullSpeakerIds.map((id) => [`Speaker ${id}`, NOT_REACHED]),
      ...(plan.fullSpeakerIds.length > 0 || !plan.speakerKept
        ? [[SPEAKER_LIST, LIST_NOT_REACHED]]
        : []),
      [SPONSOR_LIST, LIST_NOT_REACHED],
      [SPONSORS, NOT_REACHED],
      [RECORDS, NOT_REACHED],
      ...(plan.workosError || plan.deleteLogin ? [[LOGIN, NOT_REACHED]] : []),
    ] as [string, string][]),
    counts: {
      speakers: 0,
      invitations: 0,
      signups: 0,
      sponsorRecords: 0,
      logins: 0,
      agreements: 0,
    },
    clean: true,
    loginsLeft: plan.workosError || plan.deleteLogin ? [...plan.workosIds] : [],
    wrote: false,
  }
}

/**
 * Correct the lines of what the run left, from what it has done: an earlier
 * step can have erased a later step's data, or the only way to find it again.
 */
function describeLeft(run: Run, plan: OrgErasurePlan, orgId: string) {
  const { lines, counts, loginsLeft } = run
  const is = (subject: string, ...statuses: string[]) =>
    statuses.includes(lines.get(subject) ?? '')

  // A speaker's transaction also takes their send records and invitations. It
  // is the first write, so a run that gets here has done it, or may have.
  if (plan.fullSpeakerIds.length > 0) {
    if (is(SPONSORS, NOT_REACHED, NOT_ERASED)) lines.set(SPONSORS, NOT_CHECKED)
    // NOT_ERASED stays: those records were read after the speakers.
    if (is(RECORDS, NOT_REACHED)) lines.set(RECORDS, NOT_CHECKED)
  }

  // A login under another address is found through its signup only.
  const signupsGone = counts.signups > 0 || is(RECORDS, OUTCOME_UNKNOWN)
  if (signupsGone && loginsLeft.length > 0) {
    console.warn('[privacy-erasure] logins left', {
      orgId,
      workosIds: loginsLeft,
    })
    lines.set(
      LOGIN,
      (lines.get(LOGIN) ?? '').replace(
        'Run the preview again.',
        LOGIN_BY_OPERATOR,
      ),
    )
  }
}

function speakerStatus(
  speakerId: string,
  orgId: string,
  v: ErasureVerification | null,
): string {
  if (!v) return ERASED_NOT_VERIFIED
  if (v.clean) return 'CLEAN'
  // Every list is counted, not named, unless it is known to hold no ids: an id
  // can be another organization's talk, post or speaker. After the erasure the
  // CLI cannot find a post by the name any more, so the operator gets these ids
  // from the log. A handle is personal data and stays out of it.
  const shown: Record<string, unknown> = {}
  const withheld: Record<string, unknown[]> = {}
  for (const [field, value] of Object.entries(v.residual)) {
    if (!Array.isArray(value) || field === 'speakerFields') {
      shown[field] = value
      continue
    }
    shown[field] = value.length
    withheld[field] = value.flatMap((entry) =>
      typeof entry === 'string'
        ? [entry]
        : [...entry.variantIds, ...entry.listedBy],
    )
  }
  const unnamed = new Set(Object.values(withheld).flat()).size
  if (unnamed > 0) {
    console.warn('[privacy-erasure] residual documents', {
      orgId,
      speakerId,
      ...withheld,
    })
  }
  return (
    `RESIDUAL DATA FOUND ${JSON.stringify(shown)}` +
    (unnamed > 0
      ? `. ${unnamed} document(s) are not named here, because they can be outside this organization. The platform operator finds their ids in the server log.`
      : '')
  )
}

/**
 * Run the erasure. Re-plans first: what runs is what the server finds now,
 * never what a client was shown.
 *
 * Throws only when nothing was written. Once something was, or may have been,
 * a failure stops the run and returns NOT CLEAN with every line so far.
 */
export async function runOrgErasure(
  rawEmail: string,
  orgId: string,
  actor: string,
  revalidate?: EraseSpeakerOptions['revalidate'],
): Promise<OrgErasureResult> {
  let plan: OrgErasurePlan
  try {
    plan = await planOrgErasure(rawEmail, orgId)
  } catch (error) {
    // The record is best effort, so it never replaces this error.
    await writePrivacyErasureLog(orgId, actor, 'failed', {})
    throw error
  }
  const { refusals, email } = plan.preview
  const planned = {
    speakers: plan.fullSpeakerIds.length,
    groups: Object.fromEntries(
      plan.preview.groups.map((g) => [g.kind, g.items.length]),
    ),
    deleteLogin: plan.deleteLogin,
  }
  if (refusals.length > 0) {
    // Counts only: the refusal texts name subject ids, so they stay out.
    await writePrivacyErasureLog(orgId, actor, 'refused', planned.groups)
    throw new OrgErasureRefusedError(`Refused: ${refusals.join('; ')}`)
  }

  // Before the first write, so a run killed half-way still left a trace.
  console.info('[privacy-erasure] started', { actor, orgId, ...planned })
  const run = startRun(plan)
  try {
    await runPlannedErasure(run, plan, orgId, actor, revalidate)
  } catch (error) {
    logDetail(run.wrote ? 'stopped after a write' : 'failed', email, error, {
      actor,
      orgId,
      ...run.counts,
    })
    if (!run.wrote) {
      await writePrivacyErasureLog(orgId, actor, 'failed', {})
      throw isConflict(error) ? new OrgErasureConflictError() : error
    }
    run.clean = false
  }
  describeLeft(run, plan, orgId)
  const { clean, counts } = run
  // Ids and counts only, like the speaker-erasure audit line: no address.
  console.info('[privacy-erasure] finished', {
    actor,
    orgId,
    clean,
    ...counts,
  })
  await writePrivacyErasureLog(
    orgId,
    actor,
    clean ? 'clean' : 'residual',
    counts,
  )
  return {
    clean,
    verification: [...run.lines].map(([what, status]) => `${what}: ${status}`),
    counts,
  }
}

async function runPlannedErasure(
  run: Run,
  plan: OrgErasurePlan,
  orgId: string,
  actor: string,
  revalidate?: EraseSpeakerOptions['revalidate'],
): Promise<void> {
  const { email } = plan.preview
  const { lines, counts } = run
  const residual = (subject: string, left: number | null) => {
    lines.set(
      subject,
      left === 0 ? 'CLEAN' : `RESIDUAL DATA FOUND (${left ?? 'unknown'})`,
    )
    if (left !== 0) run.clean = false
  }
  /** A step whose write may have landed before it failed. */
  const unknown = (subject: string, status = OUTCOME_UNKNOWN) => {
    run.wrote = true
    counts.outcomeUnknown = (counts.outcomeUnknown ?? 0) + 1
    lines.set(subject, status)
  }
  const audienceDone = (list: string, failures: string[] | undefined) => {
    if (!failures?.length) {
      if (lines.get(list) === LIST_NOT_REACHED) lines.delete(list)
      return
    }
    // The reasons are Resend's words; the helper has logged them.
    lines.set(
      list,
      `NOT UPDATED. ${failures.length} removal(s) failed, so the address may still be on it. Ask the platform operator to remove it.`,
    )
    run.clean = false
  }

  for (const speakerId of plan.fullSpeakerIds) {
    const subject = `Speaker ${speakerId}`
    const result = await eraseSpeakerInPlace({
      speakerId,
      actor,
      dryRun: false,
      revalidate,
    })
    if (result.err && !result.committed) {
      if (result.outcomeUnknown) unknown(subject, SPEAKER_OUTCOME_UNKNOWN)
      else lines.set(subject, NOT_ERASED)
      throw result.err
    }
    run.wrote = true
    counts.speakers++
    lines.set(subject, speakerStatus(speakerId, orgId, result.verification))
    if (!result.verification?.clean) run.clean = false
    if (result.err) throw result.err
    // The speaker audience of this org's conferences on Resend. Best effort.
    const emails = [...new Set([email, ...(result.plan?.emails ?? [])])]
    audienceDone(SPEAKER_LIST, await removeFromSpeakerAudiences(emails, orgId))
  }

  // Whatever is still here after the speaker erasures: invitations to the
  // address (also those with no speaker document) and workshop signups.
  const records = await orgRecords({ email, orgId }, plan.workosIds)
  const deletes = [...records.invitations, ...records.signups]
  if (deletes.length > 0) {
    const tx = clientWrite.transaction()
    for (const doc of deletes) tx.delete(doc.id)
    try {
      await tx.commit()
    } catch (error) {
      if (commitWasRejected(error)) lines.set(RECORDS, NOT_ERASED)
      else unknown(RECORDS)
      throw error
    }
    run.wrote = true
    counts.invitations = records.invitations.length
    counts.signups = records.signups.length
  }
  lines.set(RECORDS, notVerified(deletes.length))

  const sponsor = await eraseSponsorContactSendRecords({
    emails: [email],
    actor,
    organizationId: orgId,
  })
  if (sponsor.err && !sponsor.committed) {
    if (sponsor.outcomeUnknown) unknown(SPONSORS)
    else lines.set(SPONSORS, NOT_ERASED)
    throw sponsor.err
  }
  // Also with nothing to redact: the address has left the mailing lists.
  run.wrote = true
  counts.sponsorRecords = sponsor.patches.length
  counts.agreements = sponsor.revocations.length
  audienceDone(SPONSOR_LIST, sponsor.audienceFailures)
  // An unsubscribed contact outlives the profile, so nothing here points at it.
  if (plan.fullSpeakerIds.length === 0 && !plan.speakerKept) {
    audienceDone(SPEAKER_LIST, await removeFromSpeakerAudiences([email], orgId))
  }
  if (sponsor.err) {
    lines.set(
      SPONSORS,
      notVerified(sponsor.patches.length + sponsor.revocations.length),
    )
    throw sponsor.err
  }
  residual(SPONSORS, sponsor.residual)

  // Count again right before the delete: a signup made at another
  // organization since the plan keeps the login.
  const deleteLogin =
    plan.deleteLogin &&
    (await foreignSignupCount({ email, orgId }, plan.workosIds)) === 0
  if (plan.deleteLogin && !deleteLogin) {
    lines.set(LOGIN, 'kept (now in use at another conference)')
    run.loginsLeft = []
  }
  if (deleteLogin) {
    for (const id of plan.workosIds) {
      try {
        await workshopWorkOS().userManagement.deleteUser(id)
      } catch (error) {
        // Already gone is what we wanted.
        const statusCode = (error as { status?: number }).status
        if (statusCode !== 404) {
          if (counts.logins === 0 && commitWasRejected({ statusCode })) {
            lines.set(LOGIN, NOT_ERASED)
          } else unknown(LOGIN)
          throw error
        }
      }
      counts.logins++
      run.loginsLeft = run.loginsLeft.filter((left) => left !== id)
    }
    lines.set(LOGIN, notVerified(counts.logins))
  }

  const after = await orgRecords({ email, orgId }, plan.workosIds)
  residual(RECORDS, after.invitations.length + after.signups.length)
  if (plan.workosError) {
    lines.set(LOGIN, WORKOS_DOWN)
    run.clean = false
  } else if (deleteLogin) {
    residual(LOGIN, (await workosUserIds(email)).length)
  }
}
