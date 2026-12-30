/**
 * @vitest-environment node
 *
 * CROSS-TENANT WRITE ISOLATION for the admin mutations that take a document id
 * from CLIENT INPUT (#730).
 *
 * `adminProcedure` proves the caller organizes the REQUEST's org. It says
 * nothing about the id in the payload. Before this change `topic.update`,
 * `topic.delete`, `staff.update`, `staff.delete`, `speaker.admin.update`,
 * `speaker.admin.delete`, `speaker.admin.merge` and `speaker.admin.updateEmail`
 * patched or deleted whatever id they were handed — with no tenant check and no
 * `_type` check, so an organizer of tenant A could retitle or delete tenant B's
 * `conference` document.
 *
 * These tests run the REAL routers through the REAL authz waist and the REAL
 * `src/server/tenancy.ts` guards; only the Sanity clients are faked, by a small
 * document store. That means the assertions are behavioural — "no write reached
 * Sanity" — rather than string checks on a query.
 *
 * TRIPWIRE (see the last describe block): the fake `clientWrite` records whether
 * the ownership probe ran before each write, and an `afterEach` fails ANY test
 * whose writes were unguarded. A future mutation added to these routers without
 * an ownership check therefore fails this suite as soon as it is exercised,
 * rather than depending on someone noticing it in review. A second tripwire pins
 * the SET of mutations each router exposes, so adding one is a deliberate act.
 */

vi.mock('@/lib/auth', () => ({
  getAuthSession: vi.fn().mockResolvedValue(null),
}))
vi.mock('@/lib/events/registry', () => ({}))
vi.mock('next/cache', () => ({
  revalidateTag: vi.fn(),
  cacheLife: vi.fn(),
  cacheTag: vi.fn(),
  unstable_cache: (fn: unknown) => fn,
}))

const h = vi.hoisted(() => ({
  getConference: vi.fn(),
  /** Every document the fake dataset holds, by `_id`. */
  docs: new Map<string, Record<string, unknown>>(),
  /** Writes that reached Sanity, with whether the ownership probe ran first. */
  writes: [] as { op: string; id: string; guarded: boolean }[],
  /** How many times the ownership probe has queried, this test. */
  probes: 0,
  /** How many documents OUTSIDE the request org reference the id under test. */
  foreignReferencingDocs: 0,
  /**
   * Narrow the two toggles above/below to ONE id. Left null they apply to every
   * probe, which makes a two-sided guard (the merge checks survivor AND loser)
   * untestable: whichever arm runs first trips, so deleting the other arm still
   * passes. Scoped to the survivor's id, only the survivor arm can refuse.
   */
  foreignReferencingScope: null as string | null,
  /** Make the participation probe throw, so fail-closed can be asserted. */
  failParticipationProbe: false,
  /** Same narrowing, for the participation probe. */
  failParticipationScope: null as string | null,
  updateSpeaker: vi.fn(),
  getSpeaker: vi.fn(),
  getSpeakerAdminDetail: vi.fn(),
  mergeSpeakers: vi.fn(),
  updateProfileEmail: vi.fn(),
  updateProposal: vi.fn(),
  createProposal: vi.fn(),
  deleteProposal: vi.fn(),
  syncParticipants: vi.fn(),
  removeFromSpeakerAudiences: vi.fn(async () => []),
}))

vi.mock('@/lib/speaker/audience-erasure', () => ({
  removeFromSpeakerAudiences: h.removeFromSpeakerAudiences,
}))

vi.mock('@/lib/conference/sanity', () => ({
  getConferenceForCurrentDomain: h.getConference,
  getConferenceForDomain: h.getConference,
}))

/**
 * A fake Sanity dataset. `fetch` answers by recognising the handful of queries
 * these paths emit; the two OWNERSHIP probes bump `h.probes` so the tripwire can
 * tell a guarded write from an unguarded one.
 */
vi.mock('@/lib/sanity/client', () => {
  const fetch = async (query: string, params: Record<string, unknown> = {}) => {
    if (query.endsWith('[0]{ _id, _type, email, knownEmails }')) {
      return h.docs.get(String(params.id)) ?? null
    }
    // The ownership probe from `getDocumentTenant`.
    if (query.includes('"memberOrgIds"')) {
      h.probes++
      const doc = h.docs.get(String(params.id))
      if (!doc) return null
      return {
        _type: doc._type,
        orgId:
          (doc.organization as { _ref?: string } | undefined)?._ref ?? null,
        conferenceOrgId: null,
        memberOrgIds: (
          (doc.organizations as { _ref: string }[] | undefined) ?? []
        ).map((o) => o._ref),
      }
    }
    // The participation half of the speaker rule: which orgs own a conference
    // hosting a talk by this person. Derived from the fake dataset's talks so a
    // test can make participation real rather than asserted.
    if (query.includes('references($speakerId)')) {
      h.probes++
      const speakerId = String(params.speakerId)
      if (
        h.failParticipationProbe &&
        (h.failParticipationScope === null ||
          h.failParticipationScope === speakerId)
      ) {
        throw new Error('probe unavailable')
      }
      const orgIds = new Set<string>()
      for (const doc of h.docs.values()) {
        if (doc._type !== 'talk') continue
        const refs = (doc.speakers as { _ref: string }[] | undefined) ?? []
        if (!refs.some((r) => r._ref === speakerId)) continue
        const org = (doc as { organization?: { _ref?: string } }).organization
          ?._ref
        if (org) orgIds.add(org)
      }
      return Array.from(orgIds)
    }
    // The reference-graph half of the exclusivity check. Matched on its
    // unattributable-owner clause, not on `references($id)`: the probe also
    // matches ticket-marker-only talks, and a substring that names only the
    // reference arm would stop matching (and fall through to the catch-all
    // `return 0` below, i.e. fail OPEN in the harness) the next time that
    // predicate is widened.
    if (query.includes('_id != $id && (!defined(coalesce(')) {
      h.probes++
      return h.foreignReferencingScope === null ||
        h.foreignReferencingScope === String(params.id)
        ? h.foreignReferencingDocs
        : 0
    }
    // The plural speaker reference-injection guard.
    if (query.includes('_id in $ids && _type == "speaker"')) {
      h.probes++
      const ids = (params.ids as string[]) ?? []
      return ids.filter((id) => {
        const doc = h.docs.get(id)
        if (!doc || doc._type !== 'speaker') return false
        const orgs = (doc.organizations as { _ref: string }[] | undefined) ?? []
        if (orgs.some((o) => o._ref === String(params.orgId))) return true
        // participation fallback, same terms as the singular guard
        for (const other of h.docs.values()) {
          if (other._type !== 'talk') continue
          const refs = (other.speakers as { _ref: string }[] | undefined) ?? []
          const org = (other as { organization?: { _ref?: string } })
            .organization?._ref
          if (refs.some((r) => r._ref === id) && org === params.orgId) {
            return true
          }
        }
        return false
      }).length
    }
    // The plural ORG-DOCUMENT reference-injection guard (`topics[]`, #731 N2).
    if (query.includes('_id in $ids && _type == $expectedType')) {
      h.probes++
      const ids = (params.ids as string[]) ?? []
      return ids.filter((id) => {
        const doc = h.docs.get(id)
        if (!doc || doc._type !== params.expectedType) return false
        return (
          (doc.organization as { _ref?: string } | undefined)?._ref ===
          params.orgId
        )
      }).length
    }
    // The grandfathering read behind the `topics[]` guard: the ids ALREADY on
    // the talk, which may be re-sent unchecked.
    if (query.includes('.topics[]._ref')) {
      const doc = h.docs.get(String(params.id))
      if (!doc || doc._type !== 'talk') return null
      return ((doc.topics as { _ref: string }[] | undefined) ?? []).map(
        (t) => t._ref,
      )
    }
    // `deleteAttachmentHelper`'s own by-id read. Answered from the fake dataset
    // so that REMOVING the guard would let the mutation proceed to a write —
    // otherwise the helper's own NOT_FOUND would mask a missing guard.
    if (query.includes('_type == "talk" && _id == $id')) {
      const doc = h.docs.get(String(params.id))
      if (!doc || doc._type !== 'talk') return null
      return { _id: params.id, attachments: doc.attachments ?? [] }
    }
    // `topic.delete`'s reference guard, and `topic.create`'s slug probe.
    if (query.includes('references($id)')) return 0
    if (query.includes('slug.current == $slug')) return null
    return null
  }
  const record = (op: string, id: string) => {
    h.writes.push({ op, id, guarded: h.probes > 0 })
  }
  const patchChain = (id: string) => {
    record('patch', id)
    const chain = {
      set: () => chain,
      unset: () => chain,
      setIfMissing: () => chain,
      insert: () => chain,
      commit: async () => ({ _id: id }),
    }
    return chain
  }
  const client = {
    fetch,
    // Same reasoning as the `talk` branch of `fetch`: a real document here means
    // a deleted guard reaches the patch, so the mutation test can see it.
    getDocument: async (id: string) => {
      const doc = h.docs.get(id)
      return doc ? { _id: id, ...doc } : null
    },
    create: async (doc: Record<string, unknown>) => {
      record('create', String(doc._type))
      return { _id: 'created-1', ...doc }
    },
    patch: patchChain,
    delete: async (id: string) => {
      record('delete', id)
      return { results: [] }
    },
    assets: { upload: vi.fn() },
  }
  return {
    clientReadCached: client,
    clientReadUncached: client,
    clientWrite: client,
    sanityImage: () => ({ url: () => '' }),
    speakerImageUrl: () => '',
  }
})

vi.mock('@/lib/speaker/sanity', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>
  return {
    ...actual,
    getSpeaker: h.getSpeaker,
    getSpeakerAdminDetail: h.getSpeakerAdminDetail,
    updateSpeaker: h.updateSpeaker,
    generateUniqueSlug: async (name: string) => name.toLowerCase(),
  }
})
// The router reads through the seam (#1876); mock it there too, since a
// partial mock of `./sanity` is not seen by the seam's own import of it.
vi.mock('@/lib/speaker', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  getSpeaker: h.getSpeaker,
  getSpeakerAdminDetail: h.getSpeakerAdminDetail,
  updateSpeaker: h.updateSpeaker,
}))
vi.mock('@/lib/speaker/merge', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>
  return { ...actual, mergeSpeakers: h.mergeSpeakers }
})
vi.mock('@/lib/profile/sanity', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>
  return { ...actual, updateProfileEmail: h.updateProfileEmail }
})
vi.mock('@/lib/proposal/data/sanity', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>
  return {
    ...actual,
    updateProposal: h.updateProposal,
    createProposal: h.createProposal,
    deleteProposal: h.deleteProposal,
  }
})
vi.mock('@/lib/messaging/sanity', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>
  return {
    ...actual,
    syncProposalConversationParticipants: h.syncParticipants,
  }
})

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { initTRPC } from '@trpc/server'
import type { Context } from '@/server/trpc'
import { topicRouter } from './topic'
import { staffRouter } from './staff'
import { speakerRouter } from './speaker'
import { proposalRouter } from './proposal'

const t = initTRPC.context<Context>().create()
const callTopic = t.createCallerFactory(topicRouter)
const callStaff = t.createCallerFactory(staffRouter)
const callSpeaker = t.createCallerFactory(speakerRouter)
const callProposal = t.createCallerFactory(proposalRouter)

const ORG_A = 'org-A'
const ORG_B = 'org-B'
/** Fake, but it is the field #863 row 3 named — assert on it, not on an absence. */
const FOREIGN_SPEAKER_EMAIL = 'their-speaker@other.test'

/** A caller who is an organizer of ORG_A — the request org in every test. */
function ctx(): Context {
  const speaker = {
    _id: 'sp-admin',
    name: 'Admin',
    isOrganizer: true,
    organizerOrgIds: [ORG_A],
  }
  const user = { email: 'a@example.com', name: 'Admin', picture: '' }
  return {
    req: {
      headers: new Headers(),
      url: 'http://localhost:3000',
    } as unknown as Context['req'],
    session: {
      expires: new Date(Date.now() + 86_400_000).toISOString(),
      user,
      speaker,
    } as unknown as Context['session'],
    speaker: speaker as unknown as Context['speaker'],
    user,
    workosUser: null,
    ipAddress: '127.0.0.1',
  } as unknown as Context
}

const topic = () => callTopic(ctx())
const staff = () => callStaff(ctx())
const speaker = () => callSpeaker(ctx())
const proposal = () => callProposal(ctx())

/** The request host resolves to a conference owned by `orgId` (or to nothing). */
function host(orgId: string | null) {
  h.getConference.mockResolvedValue({
    conference: orgId
      ? { _id: 'conf-A', organization: { _ref: orgId } }
      : ({} as Record<string, unknown>),
    domain: 'localhost',
    error: orgId ? null : new Error('Conference not found for domain'),
  })
}

function seed() {
  h.docs.clear()
  // ORG_A's own documents — the single-tenant present.
  h.docs.set('topic-A', { _type: 'topic', organization: { _ref: ORG_A } })
  h.docs.set('staff-A', { _type: 'staff', organization: { _ref: ORG_A } })
  h.docs.set('speaker-A', {
    _type: 'speaker',
    organizations: [{ _ref: ORG_A }],
  })
  h.docs.set('speaker-A2', {
    _type: 'speaker',
    organizations: [{ _ref: ORG_A }],
  })
  // ANOTHER tenant's documents.
  h.docs.set('topic-B', { _type: 'topic', organization: { _ref: ORG_B } })
  h.docs.set('staff-B', { _type: 'staff', organization: { _ref: ORG_B } })
  h.docs.set('speaker-B', {
    _type: 'speaker',
    organizations: [{ _ref: ORG_B }],
  })
  // The worst case in #730: a CONFERENCE document reached through a topic or
  // staff endpoint. `patch.set` does not care about `_type`.
  h.docs.set('conf-B', { _type: 'conference', organization: { _ref: ORG_B } })
  h.docs.set('conf-A', { _type: 'conference', organization: { _ref: ORG_A } })
  // Owned by nobody — an unowned document belongs to no tenant.
  h.docs.set('topic-orphan', { _type: 'topic' })
  // A person who belongs to BOTH tenants.
  h.docs.set('speaker-shared', {
    _type: 'speaker',
    organizations: [{ _ref: ORG_A }, { _ref: ORG_B }],
  })
  // #742: a person ORG_A legitimately administers (they are a member here) who
  // ALSO has a talk at ORG_B. Ordinary standing admits them — which is the whole
  // point, ORG_A must be able to list and edit them — but ORG_B holds the same
  // identity, so ORG_A must not be able to re-point their login match key.
  h.docs.set('speaker-A-also-at-B', {
    _type: 'speaker',
    organizations: [{ _ref: ORG_A }],
  })
  h.docs.set('talk-B2', {
    _type: 'talk',
    organization: { _ref: ORG_B },
    speakers: [{ _ref: 'speaker-A-also-at-B' }],
  })
  // #731 F2: a person with a TALK at ORG_B but NO membership anywhere — the
  // population `ensureSpeakerOrgMembership`'s swallowed failures and the
  // pre-044 dataset produce. Exclusivity used to ignore them entirely.
  h.docs.set('speaker-B-participant', { _type: 'speaker', organizations: [] })
  h.docs.set('talk-B', {
    _type: 'talk',
    organization: { _ref: ORG_B },
    speakers: [{ _ref: 'speaker-B-participant' }],
    attachments: [{ _key: 'k', _type: 'urlAttachment' }],
  })
  // ORG_A's own talk, for the proposal reference-injection tests. It carries a
  // LEGACY org-less topic so the grandfathering path is exercised: re-saving
  // that id must keep working, adding a foreign one must not.
  h.docs.set('talk-A', {
    _type: 'talk',
    organization: { _ref: ORG_A },
    speakers: [{ _ref: 'speaker-A' }],
    topics: [{ _ref: 'topic-A' }, { _ref: 'topic-orphan' }],
    attachments: [{ _key: 'k', _type: 'urlAttachment' }],
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  h.writes.length = 0
  h.probes = 0
  h.foreignReferencingDocs = 0
  h.foreignReferencingScope = null
  h.failParticipationProbe = false
  h.failParticipationScope = null
  seed()
  host(ORG_A)
  h.getSpeaker.mockResolvedValue({ speaker: { _id: 'speaker-A' }, err: null })
  // The GLOBAL by-id detail read behind `speaker.admin.getById`. It answers for
  // ANY id in the dataset, as the real one does — so if the guard in front of it
  // is removed, the foreign person's record really does come back (#863 row 3).
  h.getSpeakerAdminDetail.mockImplementation(async (id: string) =>
    h.docs.has(id)
      ? {
          speaker: {
            _id: id,
            name: 'Person',
            email:
              id === 'speaker-B' ? FOREIGN_SPEAKER_EMAIL : 'ours@example.test',
          },
          err: null,
        }
      : { speaker: null, err: null },
  )
  h.updateSpeaker.mockImplementation(async (id: string) => {
    h.writes.push({ op: 'updateSpeaker', id, guarded: h.probes > 0 })
    return { speaker: { _id: id }, err: null }
  })
  h.updateProfileEmail.mockImplementation(
    async (_email: string, id: string) => {
      h.writes.push({ op: 'updateProfileEmail', id, guarded: h.probes > 0 })
      return { error: null }
    },
  )
  h.updateProposal.mockImplementation(async (id: string) => {
    h.writes.push({ op: 'updateProposal', id, guarded: h.probes > 0 })
    return { proposal: { _id: id }, err: null }
  })
  h.createProposal.mockImplementation(async () => {
    h.writes.push({ op: 'createProposal', id: 'new', guarded: h.probes > 0 })
    return { proposal: { _id: 'new' }, err: null }
  })
  h.deleteProposal.mockImplementation(async (id: string) => {
    h.writes.push({ op: 'deleteProposal', id, guarded: h.probes > 0 })
    return { err: null }
  })
  h.syncParticipants.mockResolvedValue(undefined)
  h.mergeSpeakers.mockImplementation(async (args: { loserId: string }) => {
    h.writes.push({ op: 'merge', id: args.loserId, guarded: h.probes > 0 })
    return { preview: {}, committed: true, err: null }
  })
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

/**
 * THE TRIPWIRE. Every write that reached Sanity in any test above must have been
 * preceded by an ownership probe. A new mutation added to these routers without
 * a `require*InCurrentOrg` guard fails here the moment a test touches it — no
 * reviewer has to spot it.
 */
afterEach(() => {
  const unguarded = h.writes.filter((w) => !w.guarded && w.op !== 'create')
  expect(unguarded, 'a write bypassed the ownership guard').toEqual([])
})

describe('topic mutations refuse a foreign or wrong-typed id (#730)', () => {
  it('update: another tenant’s topic is NOT_FOUND and nothing is written', async () => {
    await expect(
      topic().update({ id: 'topic-B', title: 'pwned' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(h.writes).toEqual([])
  })

  it('update: another tenant’s CONFERENCE document is refused', async () => {
    await expect(
      topic().update({ id: 'conf-B', title: 'pwned' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(h.writes).toEqual([])
  })

  it('update: OWN-tenant conference document is refused too — wrong `_type`', async () => {
    await expect(
      topic().update({ id: 'conf-A', title: 'pwned' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(h.writes).toEqual([])
  })

  it('update: an unowned (org-less) topic is refused — fail closed', async () => {
    await expect(
      topic().update({ id: 'topic-orphan', title: 'x' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(h.writes).toEqual([])
  })

  it('update: a missing id is refused — fail closed', async () => {
    await expect(
      topic().update({ id: 'nope', title: 'x' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(h.writes).toEqual([])
  })

  it('delete: another tenant’s topic is refused BEFORE the reference guard', async () => {
    await expect(topic().delete({ id: 'topic-B' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    })
    expect(h.writes).toEqual([])
  })

  it('delete: another tenant’s conference document is refused', async () => {
    await expect(topic().delete({ id: 'conf-B' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    })
    expect(h.writes).toEqual([])
  })

  it('the caller’s OWN topic still updates and deletes (behaviour unchanged)', async () => {
    await expect(
      topic().update({ id: 'topic-A', title: 'Renamed' }),
    ).resolves.toEqual({ success: true })
    await expect(topic().delete({ id: 'topic-A' })).resolves.toEqual({
      success: true,
    })
    expect(h.writes.map((w) => w.op)).toEqual(['patch', 'delete'])
  })
})

describe('staff mutations refuse a foreign or wrong-typed id (#730)', () => {
  it('update: another tenant’s staff member is refused', async () => {
    await expect(
      staff().update({ id: 'staff-B', name: 'pwned' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(h.writes).toEqual([])
  })

  it('update: another tenant’s CONFERENCE document is refused', async () => {
    await expect(
      staff().update({ id: 'conf-B', name: 'pwned' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(h.writes).toEqual([])
  })

  it('update: a topic id is refused through the staff endpoint — wrong `_type`', async () => {
    await expect(
      staff().update({ id: 'topic-A', name: 'pwned' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(h.writes).toEqual([])
  })

  it('delete: another tenant’s staff member is refused', async () => {
    await expect(staff().delete({ id: 'staff-B' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    })
    expect(h.writes).toEqual([])
  })

  it('the refusal is NOT_FOUND, not a masked 500', async () => {
    await expect(staff().delete({ id: 'staff-B' })).rejects.not.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
    })
  })

  it('the caller’s OWN staff member still updates and deletes', async () => {
    await expect(
      staff().update({ id: 'staff-A', name: 'Renamed' }),
    ).resolves.toEqual({ success: true })
    await expect(staff().delete({ id: 'staff-A' })).resolves.toEqual({
      success: true,
    })
    expect(h.writes.map((w) => w.op)).toEqual(['patch', 'delete'])
  })
})

describe('speaker admin mutations refuse a foreign id (#730)', () => {
  it('update: another tenant’s speaker is refused', async () => {
    await expect(
      speaker().admin.update({ id: 'speaker-B', data: { name: 'pwned' } }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(h.writes).toEqual([])
  })

  it('update: a non-speaker document is refused — wrong `_type`', async () => {
    await expect(
      speaker().admin.update({ id: 'conf-A', data: { name: 'pwned' } }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(h.writes).toEqual([])
  })

  it('sendTicketInvitation: another tenant’s speaker is refused', async () => {
    await expect(
      speaker().admin.sendTicketInvitation({ speakerId: 'speaker-B' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(h.writes).toEqual([])
  })

  it('sendTicketInvitation: a non-speaker document is refused — wrong `_type`', async () => {
    await expect(
      speaker().admin.sendTicketInvitation({ speakerId: 'conf-A' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(h.writes).toEqual([])
  })

  it('delete: another tenant’s speaker is refused', async () => {
    await expect(
      speaker().admin.delete({ id: 'speaker-B' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(h.writes).toEqual([])
  })

  it('delete: a SHARED person is refused — deleting them would hit the other tenant', async () => {
    await expect(
      speaker().admin.delete({ id: 'speaker-shared' }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    expect(h.writes).toEqual([])
  })

  it('updateEmail: another tenant’s speaker is refused', async () => {
    await expect(
      speaker().admin.updateEmail({ id: 'speaker-B', email: 'x@example.com' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(h.updateProfileEmail).not.toHaveBeenCalled()
    expect(h.writes).toEqual([])
  })

  it('merge: a foreign survivor or loser is refused, and nothing merges', async () => {
    await expect(
      speaker().admin.merge({ survivorId: 'speaker-A', loserId: 'speaker-B' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(
      speaker().admin.merge({ survivorId: 'speaker-B', loserId: 'speaker-A' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(h.writes).toEqual([])
  })

  it('mergePreview: refused on the same terms as the mutation', async () => {
    await expect(
      speaker().admin.mergePreview({
        survivorId: 'speaker-A',
        loserId: 'speaker-B',
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(h.mergeSpeakers).not.toHaveBeenCalled()
  })

  it('delete takes the speaker off this organization’s mailing lists (#2374)', async () => {
    Object.assign(h.docs.get('speaker-A')!, {
      email: 'a@example.com',
      knownEmails: ['a@example.com', 'A@old.example'],
    })
    await speaker().admin.delete({ id: 'speaker-A' })
    expect(h.removeFromSpeakerAudiences.mock.calls).toEqual([
      [['a@example.com', 'a@old.example'], ORG_A],
    ])
  })

  it('the caller’s OWN speaker still updates, merges and deletes', async () => {
    await expect(
      speaker().admin.update({ id: 'speaker-A', data: { name: 'Renamed' } }),
    ).resolves.toBeTruthy()
    await expect(
      speaker().admin.merge({ survivorId: 'speaker-A', loserId: 'speaker-A2' }),
    ).resolves.toMatchObject({ success: true })
    await expect(speaker().admin.delete({ id: 'speaker-A' })).resolves.toEqual({
      success: true,
    })
    expect(h.writes.map((w) => w.op)).toEqual([
      'updateSpeaker',
      'merge',
      'delete',
    ])
  })
})

/**
 * #863 row 3 — the READ sibling of the mutations above.
 *
 * `speaker.admin.getById` was a plain `adminProcedure` while `update`, `delete`,
 * `merge` and `updateEmail` in the same router all prove standing over the id
 * they are handed. `adminProcedure` proves only that the caller organizes SOME
 * org, so an organizer of tenant A could ask for tenant B's person and receive
 * them — through `getSpeaker`, whose bare `...` shipped their email, login
 * match-set, linked providers, gender, country and GDPR consent records.
 *
 * These run the REAL `requireSpeakerInCurrentOrg` against the same fake dataset,
 * and the detail read is mocked as the GLOBAL read it is, so removing the guard
 * fails them on the RECORD COMING BACK.
 */
describe('speaker.admin.getById is org-scoped (#863 row 3)', () => {
  async function settle<T>(p: Promise<T>) {
    try {
      return { value: await p, error: undefined as unknown }
    } catch (error) {
      return { value: undefined, error }
    }
  }

  it('does not return another tenant’s person', async () => {
    const outcome = await settle(speaker().admin.getById({ id: 'speaker-B' }))

    // Unguarded this RESOLVES with `{ _id: 'speaker-B', email: … }`, so the
    // first line fails on the document itself.
    expect(outcome.value).toBeUndefined()
    expect(JSON.stringify(outcome.value ?? '')).not.toContain(
      FOREIGN_SPEAKER_EMAIL,
    )
    expect(outcome.error).toMatchObject({ code: 'NOT_FOUND' })
  })

  it('refuses BEFORE the read — the foreign document never enters the request', async () => {
    await settle(speaker().admin.getById({ id: 'speaker-B' }))

    expect(h.getSpeakerAdminDetail).not.toHaveBeenCalled()
  })

  it('answers a foreign id exactly as it answers a nonexistent one', async () => {
    const foreign = await settle(speaker().admin.getById({ id: 'speaker-B' }))
    const missing = await settle(speaker().admin.getById({ id: 'no-such-id' }))

    expect(foreign.error).toMatchObject({
      code: 'NOT_FOUND',
      message: 'No speaker with that id for this request',
    })
    expect(missing.error).toMatchObject({
      code: 'NOT_FOUND',
      message: 'No speaker with that id for this request',
    })
  })

  it('refuses a non-speaker document — wrong `_type`', async () => {
    const outcome = await settle(speaker().admin.getById({ id: 'conf-A' }))

    expect(outcome.error).toMatchObject({ code: 'NOT_FOUND' })
    expect(h.getSpeakerAdminDetail).not.toHaveBeenCalled()
  })

  it('still returns a person this org holds — the guard is not a blanket deny', async () => {
    const outcome = await settle(speaker().admin.getById({ id: 'speaker-A' }))

    expect(outcome.error).toBeUndefined()
    expect(outcome.value).toMatchObject({ _id: 'speaker-A' })
  })

  it('reads through the NARROWED projection, not the self read', async () => {
    // `getSpeaker` is the SELF read and spreads the whole document. Row 3 is as
    // much about WHAT came back as about who could ask for it.
    await settle(speaker().admin.getById({ id: 'speaker-A' }))

    expect(h.getSpeakerAdminDetail).toHaveBeenCalledWith('speaker-A', ORG_A)
    expect(h.getSpeaker).not.toHaveBeenCalled()
  })
})

/**
 * #731 F1/F2 — the exploit chain the guard layer did NOT stop.
 *
 * `requireSpeakerInCurrentOrg` grants ownership by MEMBERSHIP OR PARTICIPATION,
 * and participation was CLIENT-WRITABLE: `proposal.admin.update` wrote
 * `speakers[]` from raw strings and only proved the TALK was yours. Attach
 * tenant B's speaker to your own talk → you now "own" them → rewrite their name,
 * slug, bio and GDPR consent, or merge them away, which repoints B's talks onto
 * your speaker and deletes the person.
 *
 * An ownership predicate must not be satisfiable by an action the attacker
 * controls, so the reference write is now guarded on the SAME terms as the
 * ownership check it feeds.
 */
describe('speaker ownership cannot be self-granted (#731 F1)', () => {
  it('proposal.admin.update refuses a foreign speaker id in speakers[]', async () => {
    await expect(
      proposal().admin.update({
        id: 'talk-A',
        data: { speakers: ['speaker-B'] },
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(h.updateProposal).not.toHaveBeenCalled()
    expect(h.syncParticipants).not.toHaveBeenCalled()
  })

  it('…including when mixed with an OWN speaker — all or nothing', async () => {
    await expect(
      proposal().admin.update({
        id: 'talk-A',
        data: { speakers: ['speaker-A', 'speaker-B'] },
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(h.updateProposal).not.toHaveBeenCalled()
  })

  it('proposal.admin.update still accepts our OWN speakers', async () => {
    await expect(
      proposal().admin.update({
        id: 'talk-A',
        data: { speakers: ['speaker-A', 'speaker-A2'] },
      }),
    ).resolves.toBeTruthy()
    expect(h.updateProposal).toHaveBeenCalled()
  })

  it('proposal.admin.create refuses a foreign speaker id too', async () => {
    await expect(
      proposal().admin.create({
        title: 'T',
        description: [{ _type: 'block', children: [] }],
        format: 'lightning_10',
        level: 'beginner',
        language: 'english',
        audiences: ['developer'],
        topics: [{ _type: 'reference', _ref: 'topic-A' }],
        tos: true,
        speakers: ['speaker-B'],
      } as never),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(h.createProposal).not.toHaveBeenCalled()
  })

  it('the whole chain: no foreign talk attachment means no ownership of the person', async () => {
    // Step 2 of the exploit is refused, so step 4 stays refused as well — the
    // foreign speaker never becomes editable through this org.
    await expect(
      proposal().admin.update({
        id: 'talk-A',
        data: { speakers: ['speaker-B'] },
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(
      speaker().admin.update({ id: 'speaker-B', data: { name: 'pwned' } }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(h.writes).toEqual([])
  })
})

/**
 * #731 N2. `talk.topics[]` is `z.array(ReferenceSchema)` written verbatim by a
 * bare `.patch().set()`, so it was the same reference-injection shape the PR
 * fixed one level up at `conference.updateTopics` — and reachable by any
 * authenticated speaker, not just an organizer. Impact is display pollution
 * (another tenant's taxonomy title and brand colour on this programme), not
 * privilege, but it is the same class.
 */
describe('talk.topics[] refuses a foreign or wrong-typed reference (#731 N2)', () => {
  const ref = (id: string) => ({ _type: 'reference' as const, _ref: id })

  it('admin.update refuses another tenant’s topic', async () => {
    await expect(
      proposal().admin.update({
        id: 'talk-A',
        data: { topics: [ref('topic-A'), ref('topic-B')] },
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(h.updateProposal).not.toHaveBeenCalled()
  })

  it('admin.update refuses a NON-topic document of our own org', async () => {
    await expect(
      proposal().admin.update({
        id: 'talk-A',
        data: { topics: [ref('conf-A')] },
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(h.updateProposal).not.toHaveBeenCalled()
  })

  it('admin.update accepts our own topics', async () => {
    await expect(
      proposal().admin.update({
        id: 'talk-A',
        data: { topics: [ref('topic-A')] },
      }),
    ).resolves.toBeTruthy()
    expect(h.updateProposal).toHaveBeenCalled()
  })

  it('GRANDFATHERING: an org-less topic already on the talk may be re-sent', async () => {
    // A legacy (pre-044) topic reference must not brick every save of an old
    // talk — it is already referenced, so re-sending it injects nothing.
    await expect(
      proposal().admin.update({
        id: 'talk-A',
        data: { topics: [ref('topic-A'), ref('topic-orphan')] },
      }),
    ).resolves.toBeTruthy()
    expect(h.updateProposal).toHaveBeenCalled()
  })

  it('…but a grandfathered id cannot be used to smuggle a NEW foreign one', async () => {
    await expect(
      proposal().admin.update({
        id: 'talk-A',
        data: { topics: [ref('topic-orphan'), ref('topic-B')] },
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(h.updateProposal).not.toHaveBeenCalled()
  })

  it('admin.create refuses a foreign topic (nothing is grandfathered)', async () => {
    await expect(
      proposal().admin.create({
        title: 'T',
        description: [{ _type: 'block', children: [] }],
        format: 'lightning_10',
        level: 'beginner',
        language: 'english',
        audiences: ['developer'],
        topics: [ref('topic-B')],
        tos: true,
        speakers: ['speaker-A'],
      } as never),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(h.createProposal).not.toHaveBeenCalled()
  })
})

/**
 * #731 F10. Every one of `proposal.admin.*`'s five guards survived the review's
 * mutation test — they could all be deleted with the suite green. One
 * NOT_FOUND-on-foreign-id test per guard, each asserting no write reached the
 * data layer.
 */
describe('proposal admin mutations refuse a foreign or wrong-typed id (#730)', () => {
  it('update: another tenant’s talk is refused', async () => {
    await expect(
      proposal().admin.update({ id: 'talk-B', data: { title: 'pwned' } }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(h.updateProposal).not.toHaveBeenCalled()
  })

  it('update: a non-talk document of our OWN org is refused — wrong `_type`', async () => {
    await expect(
      proposal().admin.update({ id: 'conf-A', data: { title: 'pwned' } }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(h.updateProposal).not.toHaveBeenCalled()
  })

  it('delete: another tenant’s talk is refused', async () => {
    await expect(
      proposal().admin.delete({ id: 'talk-B' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(h.deleteProposal).not.toHaveBeenCalled()
  })

  it('updateAudienceFeedback: another tenant’s talk is refused', async () => {
    await expect(
      proposal().admin.updateAudienceFeedback({
        id: 'talk-B',
        feedback: { greenCount: 1, yellowCount: 0, redCount: 0 },
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(h.writes).toEqual([])
  })

  it('updateAttachments: another tenant’s talk is refused', async () => {
    await expect(
      proposal().admin.updateAttachments({ id: 'talk-B', attachments: [] }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(h.updateProposal).not.toHaveBeenCalled()
  })

  it('deleteAttachment: another tenant’s talk is refused', async () => {
    await expect(
      proposal().admin.deleteAttachment({ id: 'talk-B', attachmentKey: 'k' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    // `talk-B` really does carry attachment `k` in the fake dataset, so without
    // the guard this reaches `updateProposal`.
    expect(h.updateProposal).not.toHaveBeenCalled()
  })

  it('the caller’s OWN talk still updates and deletes', async () => {
    await expect(
      proposal().admin.update({ id: 'talk-A', data: { title: 'Renamed' } }),
    ).resolves.toBeTruthy()
    await expect(
      proposal().admin.delete({ id: 'talk-A' }),
    ).resolves.toBeTruthy()
    expect(h.updateProposal).toHaveBeenCalled()
    expect(h.deleteProposal).toHaveBeenCalledWith('talk-A')
  })
})

describe('destructive speaker ops see participation, not just membership (#731 F2)', () => {
  it('merge refuses a loser with a talk at another tenant and NO membership there', async () => {
    // `speaker-B-participant` has `organizations: []`, so the old
    // membership-only exclusivity check passed them — and the merge would have
    // repointed ORG_B's talk onto ORG_A's speaker and deleted the person.
    await expect(
      speaker().admin.merge({
        survivorId: 'speaker-A',
        loserId: 'speaker-B-participant',
      }),
    ).rejects.toBeTruthy()
    expect(h.mergeSpeakers).not.toHaveBeenCalled()
    expect(h.writes).toEqual([])
  })

  it('delete refuses that same person', async () => {
    await expect(
      speaker().admin.delete({ id: 'speaker-B-participant' }),
    ).rejects.toBeTruthy()
    expect(h.writes).toEqual([])
  })

  it('merge refuses when another tenant’s document still references the loser', async () => {
    h.foreignReferencingDocs = 1
    await expect(
      speaker().admin.merge({ survivorId: 'speaker-A', loserId: 'speaker-A2' }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    expect(h.mergeSpeakers).not.toHaveBeenCalled()
  })

  it('mergePreview refuses on exactly the same terms', async () => {
    await expect(
      speaker().admin.mergePreview({
        survivorId: 'speaker-A',
        loserId: 'speaker-B-participant',
      }),
    ).rejects.toBeTruthy()
    expect(h.mergeSpeakers).not.toHaveBeenCalled()
  })

  it('mergePreview refuses a foreign SURVIVOR', async () => {
    // The survivor arm has its own guard; a refactor deleting it must fail here.
    await expect(
      speaker().admin.mergePreview({
        survivorId: 'speaker-B',
        loserId: 'speaker-A',
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(h.mergeSpeakers).not.toHaveBeenCalled()
  })
})

/**
 * #742 — rewriting a LOGIN MATCH KEY needs the exclusive standing, not the
 * ordinary one.
 *
 * `speaker.admin.updateEmail` sets the display `email`, and
 * `findSpeakersByEmails` resolves a sign-in against that field. The endpoint
 * deliberately does not make the organizer prove they own the address, so
 * "may administer this person" would otherwise read as "may become this
 * person": point the display email at an address you control, sign in with it,
 * and the login path links your provider account into their document.
 *
 * Ordinary standing is membership OR participation, and BOTH accrue to any
 * tenant the person merely signs into — `ensureSpeakerOrgMembership` stamps the
 * current org on every login. That made it a CROSS-TENANT escalation: an
 * organizer of A could take over anyone who had ever touched A, including an
 * organizer of B, inheriting their `organizerOrgIds`.
 *
 * These assertions must fail if `{ requireExclusive: true }` is weakened back to
 * plain `requireSpeakerInCurrentOrg(input.id)` — every subject below satisfies
 * the ordinary predicate and is refused only by exclusivity.
 */
describe('updateEmail needs EXCLUSIVE standing — it writes a login key (#742)', () => {
  it('refuses a person ORG_B also holds, even though ORG_A administers them', async () => {
    // Membership in ORG_A: the ordinary guard admits them. A talk at ORG_B: the
    // same identity answers to another tenant, so their login key is not ours
    // to re-point.
    await expect(
      speaker().admin.updateEmail({
        id: 'speaker-A-also-at-B',
        email: 'attacker@example.com',
      }),
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining(
        'also connected to another organization',
      ),
    })
    expect(h.updateProfileEmail).not.toHaveBeenCalled()
    expect(h.writes).toEqual([])
  })

  it('refuses a person who is an explicit member of BOTH tenants', async () => {
    await expect(
      speaker().admin.updateEmail({
        id: 'speaker-shared',
        email: 'attacker@example.com',
      }),
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining(
        'also connected to another organization',
      ),
    })
    expect(h.updateProfileEmail).not.toHaveBeenCalled()
    expect(h.writes).toEqual([])
  })

  /**
   * `admin.addTicketEmail` writes into `knownEmails` itself — the verified
   * match-set, not merely the display address — so it takes the SAME standing
   * for the same reason. Driven through the real guard against the same
   * dataset: this subject satisfies the ordinary predicate and is refused only
   * by exclusivity.
   */
  it('addTicketEmail refuses a person ORG_B also holds', async () => {
    await expect(
      speaker().admin.addTicketEmail({
        id: 'speaker-A-also-at-B',
        email: 'attacker@example.com',
      }),
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining(
        'also connected to another organization',
      ),
    })
    expect(h.writes).toEqual([])
  })

  /**
   * REVOCATION TAKES ORDINARY STANDING, deliberately — the mirror image of the
   * case above. Exclusivity is the right bar for handing out an identity;
   * requiring it to take one back would make a grant permanent the moment the
   * speaker signed into a second tenant. The refusal below therefore comes from
   * the document read that follows it (this fixture serves no speaker document
   * to that point read), NOT from exclusivity — which is the distinction the
   * message assertion pins. It still writes nothing.
   */
  it('removeTicketEmail admits a person ORG_B also holds — revocation is not gated on exclusivity', async () => {
    const refusal = await speaker()
      .admin.removeTicketEmail({
        id: 'speaker-A-also-at-B',
        email: 'attacker@example.com',
      })
      .then(() => null)
      .catch((error: { code: string; message: string }) => error)

    expect(refusal).not.toBeNull()
    expect(refusal!.message).not.toContain(
      'also connected to another organization',
    )
    expect(refusal!.code).toBe('NOT_FOUND')
    expect(h.writes).toEqual([])
  })

  it('refuses while another tenant’s documents still reference them', async () => {
    h.foreignReferencingDocs = 1
    await expect(
      speaker().admin.updateEmail({
        id: 'speaker-A',
        email: 'attacker@example.com',
      }),
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining('still reference this speaker'),
    })
    expect(h.updateProfileEmail).not.toHaveBeenCalled()
    expect(h.writes).toEqual([])
  })

  it('refuses when exclusivity cannot be PROVEN — fail closed', async () => {
    // The participation probe failing must not read as "belongs to nobody
    // else". `speakerParticipationOrgIds` returns null on a read error.
    h.failParticipationProbe = true
    await expect(
      speaker().admin.updateEmail({
        id: 'speaker-A',
        email: 'attacker@example.com',
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    expect(h.updateProfileEmail).not.toHaveBeenCalled()
    expect(h.writes).toEqual([])
  })

  it('still updates a speaker this org holds ALONE — the guard is not a blanket deny', async () => {
    await expect(
      speaker().admin.updateEmail({
        id: 'speaker-A',
        email: 'Fixed@Example.COM',
      }),
    ).resolves.toEqual({ success: true, email: 'fixed@example.com' })
    expect(h.updateProfileEmail).toHaveBeenCalledWith(
      'Fixed@Example.COM',
      'speaker-A',
    )
    expect(h.writes.map((w) => w.op)).toEqual(['updateProfileEmail'])
  })
})

/**
 * #742, survivor arm — the merge writes a LOGIN MATCH KEY onto the SURVIVOR.
 *
 * Per-field selection lets the merge take the loser's display `email` and write
 * it onto the survivor, and that field is one of the two keys
 * `findSpeakersByEmails` resolves a sign-in against. With only ORDINARY standing
 * on the survivor the chain was: create a throwaway speaker holding an
 * attacker-controlled address (exclusive to this org, so it passes trivially) →
 * pick as SURVIVOR an organizer of another tenant who once spoke here (ordinary
 * standing admits them) → merge with `fieldSelections: { email: 'loser' }` →
 * sign in with that address and `linkProviderToSpeaker` attaches the attacker's
 * provider to the victim's document, inheriting their `organizerOrgIds`.
 *
 * The guard is unconditional because the recommendation can resolve to the loser
 * with NO operator action (`has-linked-account`), so these subjects are refused
 * with and without `fieldSelections`.
 *
 * WHAT HOLDS THE SURVIVOR ARM: every test below except the last one puts the
 * failure on the SURVIVOR ALONE — the shared subjects satisfy the ordinary
 * predicate and the loser `speaker-A2` is exclusive, and the two probe-failure
 * tests scope their harness toggle to the survivor's id. Weaken the survivor
 * guard back to plain `requireSpeakerInCurrentOrg(input.survivorId)` and they
 * fail, because the loser arm has nothing left to refuse. The last test is the
 * exception and claims less: `speaker-B` fails the ordinary predicate too, so it
 * pins refusal PARITY (foreign answers as nonexistent), not the exclusive guard.
 */
describe('merge needs EXCLUSIVE standing on the SURVIVOR too (#742)', () => {
  async function settle<T>(p: Promise<T>) {
    try {
      return { value: await p, error: undefined as unknown }
    } catch (error) {
      return { value: undefined, error }
    }
  }

  const shared = ['speaker-A-also-at-B', 'speaker-shared'] as const

  it.each(shared)(
    'merge refuses %s as survivor — another tenant holds that identity',
    async (survivorId) => {
      await expect(
        speaker().admin.merge({
          survivorId,
          loserId: 'speaker-A2',
          fieldSelections: { email: 'loser' },
        }),
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: expect.stringContaining(
          'also connected to another organization',
        ),
      })
      expect(h.mergeSpeakers).not.toHaveBeenCalled()
      expect(h.writes).toEqual([])
    },
  )

  it.each(shared)(
    'mergePreview refuses %s as survivor on identical terms',
    async (survivorId) => {
      await expect(
        speaker().admin.mergePreview({
          survivorId,
          loserId: 'speaker-A2',
          fieldSelections: { email: 'loser' },
        }),
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: expect.stringContaining(
          'also connected to another organization',
        ),
      })
      expect(h.mergeSpeakers).not.toHaveBeenCalled()
    },
  )

  it('refuses with NO fieldSelections — the email can go to the loser by default', async () => {
    await expect(
      speaker().admin.merge({
        survivorId: 'speaker-A-also-at-B',
        loserId: 'speaker-A2',
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    expect(h.mergeSpeakers).not.toHaveBeenCalled()
    expect(h.writes).toEqual([])
  })

  it('refuses while another tenant’s documents still reference the survivor', async () => {
    // Scoped to the SURVIVOR: the loser's own exclusivity check passes, so only
    // the survivor arm can produce this refusal.
    h.foreignReferencingDocs = 1
    h.foreignReferencingScope = 'speaker-A'
    await expect(
      speaker().admin.merge({ survivorId: 'speaker-A', loserId: 'speaker-A2' }),
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining('still reference this speaker'),
    })
    expect(h.mergeSpeakers).not.toHaveBeenCalled()
  })

  it('refuses when exclusivity cannot be PROVEN — fail closed', async () => {
    // Scoped to the SURVIVOR, same reason as above.
    h.failParticipationProbe = true
    h.failParticipationScope = 'speaker-A'
    await expect(
      speaker().admin.merge({ survivorId: 'speaker-A', loserId: 'speaker-A2' }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    expect(h.mergeSpeakers).not.toHaveBeenCalled()
    expect(h.writes).toEqual([])
  })

  it('a FOREIGN survivor answers exactly as a nonexistent one — no existence oracle', async () => {
    const foreign = await settle(
      speaker().admin.merge({
        survivorId: 'speaker-B',
        loserId: 'speaker-A2',
      }),
    )
    const missing = await settle(
      speaker().admin.merge({
        survivorId: 'no-such-id',
        loserId: 'speaker-A2',
      }),
    )
    const preview = await settle(
      speaker().admin.mergePreview({
        survivorId: 'speaker-B',
        loserId: 'speaker-A2',
      }),
    )

    const refusal = {
      code: 'NOT_FOUND',
      message: 'No speaker with that id for this request',
    }
    expect(foreign.error).toMatchObject(refusal)
    expect(missing.error).toMatchObject(refusal)
    // The preview must not be the softer door into the same question.
    expect(preview.error).toMatchObject(refusal)
    expect(h.mergeSpeakers).not.toHaveBeenCalled()
    expect(h.writes).toEqual([])
  })

  it('still merges two speakers this org holds ALONE — not a blanket deny', async () => {
    await expect(
      speaker().admin.merge({
        survivorId: 'speaker-A',
        loserId: 'speaker-A2',
        fieldSelections: { email: 'loser' },
      }),
    ).resolves.toMatchObject({ success: true })
    expect(h.writes.map((w) => w.op)).toEqual(['merge'])
  })
})

describe('an unresolvable host writes nothing at all (#730)', () => {
  beforeEach(() => host(null))

  it('every guarded mutation refuses before touching Sanity', async () => {
    // The authz waist denies first on an unresolvable org; the ownership guard
    // is the second line. Either way NOTHING may be written.
    await expect(
      topic().update({ id: 'topic-A', title: 'x' }),
    ).rejects.toBeTruthy()
    await expect(topic().delete({ id: 'topic-A' })).rejects.toBeTruthy()
    await expect(
      staff().update({ id: 'staff-A', name: 'x' }),
    ).rejects.toBeTruthy()
    await expect(staff().delete({ id: 'staff-A' })).rejects.toBeTruthy()
    await expect(
      speaker().admin.update({ id: 'speaker-A', data: { name: 'x' } }),
    ).rejects.toBeTruthy()
    await expect(
      speaker().admin.delete({ id: 'speaker-A' }),
    ).rejects.toBeTruthy()
    expect(h.writes).toEqual([])
  })

  it('creates refuse too, rather than stranding an unowned document', async () => {
    await expect(topic().create({ title: 'x' })).rejects.toBeTruthy()
    await expect(
      staff().create({ name: 'x', role: 'r', link: 'https://e.example.com' }),
    ).rejects.toBeTruthy()
    expect(h.writes).toEqual([])
  })
})

/**
 * SURFACE TRIPWIRE. Pins the set of mutations each of these routers exposes. If
 * a new one is added, this fails — forcing whoever adds it to decide, explicitly,
 * whether its id comes from client input and therefore needs an ownership guard
 * plus a refusal test above.
 */
describe('the guarded mutation surface is pinned (#730)', () => {
  function mutationPaths(router: unknown) {
    const procedures = (
      router as {
        _def: { procedures: Record<string, { _def?: { type?: string } }> }
      }
    )._def.procedures
    return Object.entries(procedures)
      .filter(([, p]) => p._def?.type === 'mutation')
      .map(([path]) => path)
      .sort()
  }

  it('topic', () => {
    expect(mutationPaths(topicRouter)).toEqual(['create', 'delete', 'update'])
  })

  it('staff', () => {
    expect(mutationPaths(staffRouter)).toEqual(['create', 'delete', 'update'])
  })

  it('speaker', () => {
    expect(mutationPaths(speakerRouter)).toEqual([
      // Both take a client-supplied speaker id AND write a LOGIN MATCH KEY
      // (`knownEmails`), so both carry `requireSpeakerInCurrentOrg(...,
      // { requireExclusive: true })` — the same standing as `admin.updateEmail`
      // and for the same reason. See `speaker.ticketEmails.test.ts`.
      'admin.addTicketEmail',
      'admin.broadcastEmail',
      'admin.create',
      'admin.delete',
      'admin.merge',
      'admin.removeTicketEmail',
      // Takes a client-supplied `speakerId`; guarded by
      // `requireSpeakerInCurrentOrg` before anything is read, with refusal
      // tests above.
      'admin.sendTicketInvitation',
      'admin.sendTicketInvitations',
      'admin.syncAudience',
      'admin.update',
      'admin.updateEmail',
      'generateCliToken',
      // SELF-SCOPED (#1592): no id in the input; writes the caller's choice for
      // the domain conference, after checking a confirmed talk there.
      'setDinnerChoice',
      'setMessagingEmailDefault',
      // SELF-SCOPED BY CONSTRUCTION (#1148): the input is one boolean and no
      // id, and the write targets `ctx.speaker._id`, so there is no
      // client-supplied id for a tenancy guard to check. An organizer setting
      // the opt-out for somebody else goes through `admin.update`, which is
      // guarded — and which refuses to CLEAR it.
      'setSocialTagOptOut',
      // Same construction for the talk photos opt-out (talk photos spec §7.4).
      'setTalkPhotosOptOut',
      'update',
      'updateEmail',
    ])
  })
})
