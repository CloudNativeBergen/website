/**
 * @vitest-environment node
 *
 * The organizer's erasure on the STORED DOCUMENTS of `versionedSanityStore`,
 * with the real speaker erasure: what the ownership probe sees of a Content
 * Release, and what the verification lines say.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { VersionedSanityStore } from '../../../__tests__/helpers/versionedSanityStore'

type Doc = Record<string, unknown> & { _id: string }
type Fetch = (query: string, ...rest: unknown[]) => Promise<unknown>
interface Writer {
  fetch: Fetch
  withConfig: (c: { apiVersion: string }) => Writer
}

const h = vi.hoisted(() => ({ store: null as null | VersionedSanityStore }))

vi.mock('@/lib/sanity/client', async () => {
  const { createVersionedSanityStore } =
    await import('../../../__tests__/helpers/versionedSanityStore')
  h.store = createVersionedSanityStore()
  const { clientWrite, clientReadUncached } = h.store.clients as {
    clientWrite: Writer
    clientReadUncached: Writer
  }
  // groq-js cannot parse a slice that ends in a parameter.
  const readUncached: Fetch = (query, ...rest) =>
    clientReadUncached.fetch(query.replace('[0...$limit]', '[0...6]'), ...rest)
  return {
    ...h.store.clients,
    clientReadUncached: { ...clientReadUncached, fetch: readUncached },
    clientWrite: {
      ...clientWrite,
      withConfig: (c: { apiVersion: string }) => {
        const writer = clientWrite.withConfig(c)
        const fetch: Fetch = async (query, ...rest) =>
          query.includes('releases::all()')
            ? [{ _id: '_.releases.rel', state: 'active' }]
            : writer.fetch(query, ...rest)
        return { ...writer, fetch }
      },
    },
  }
})
vi.mock('@/lib/workshop/central-sign-in/workos', () => ({
  workshopWorkOS: () => ({
    userManagement: { listUsers: async () => ({ data: [] }) },
  }),
}))
vi.mock('@/lib/sponsor-crm/contact-erasure', () => ({
  eraseSponsorContactSendRecords: vi.fn(async () => ({
    patches: [],
    revocations: [],
    residual: 0,
  })),
}))
vi.mock('@/lib/speaker/audience-erasure', () => ({
  removeFromSpeakerAudiences: vi.fn(async () => []),
}))
vi.mock('./erasure-log', () => ({ writePrivacyErasureLog: vi.fn() }))
// Exclusive by the published documents: the probe after it is under test.
vi.mock('@/server/tenancy', () => ({ requireSpeakerInCurrentOrg: vi.fn() }))

import { planOrgErasure, runOrgErasure } from './org-erasure'

const store = () => h.store!
const EMAIL = 'ada@example.com'
const ref = (id: string) => ({ _type: 'reference', _ref: id, _key: id })
const snapshot = (owner?: string) => ({
  ...(owner && { speaker: { ...ref(owner), _weak: true } }),
  name: 'Ada',
})
const talk = (id: string, conference: string, extra: object = {}): Doc => ({
  _id: id,
  _type: 'talk',
  _rev: `rev-${id}`,
  title: 'A talk',
  conference: ref(conference),
  // Two speakers: a talk of one waits a minute for its Session Feedback.
  speakers: [ref('ada'), ref('bob')],
  ...extra,
})
const seed = (...docs: Doc[]) =>
  store().reset([
    { _id: 'org-a', _type: 'organization' },
    { _id: 'org-b', _type: 'organization' },
    { _id: 'conf-a', _type: 'conference', organization: ref('org-a') },
    { _id: 'conf-b', _type: 'conference', organization: ref('org-b') },
    {
      _id: 'ada',
      _type: 'speaker',
      _rev: 'rev-ada',
      name: 'Ada',
      email: EMAIL,
      organizations: [ref('org-a')],
    },
    { _id: 'bob', _type: 'speaker', _rev: 'rev-bob', name: 'Bob' },
    talk('talk-1', 'conf-a'),
    ...docs,
  ])
const speakerLine = (lines: string[]) =>
  lines.find((line) => line.startsWith('Speaker ada:'))

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'info').mockImplementation(() => {})
})
afterEach(() => {
  vi.restoreAllMocks()
})

describe('the ownership probe and a copy in an active release', () => {
  it("erases a speaker whose release copy is this organization's own", async () => {
    seed(
      talk('versions.rel.talk-1', 'conf-a', {
        speakerSnapshot: snapshot('ada'),
      }),
    )

    const plan = await planOrgErasure(EMAIL, 'org-a')

    expect(plan.preview.groups.find((g) => g.kind === 'speaker')).toMatchObject(
      { action: 'erase', items: [{ id: 'ada', label: 'Ada' }] },
    )
    expect(plan.fullSpeakerIds).toEqual(['ada'])

    const { clean } = await runOrgErasure(EMAIL, 'org-a', 'organizer:o')
    expect(clean).toBe(true)
    expect(store().doc('versions.rel.talk-1')).not.toHaveProperty(
      'speakerSnapshot',
    )
  })

  it("keeps a speaker whose release copy is another organization's", async () => {
    seed(
      talk('versions.rel.talk-2', 'conf-b', {
        speakerSnapshot: snapshot('ada'),
      }),
    )

    const plan = await planOrgErasure(EMAIL, 'org-a')

    expect(plan.fullSpeakerIds).toEqual([])
  })

  it('keeps a speaker whose release copy has no owner the probe can read', async () => {
    // The other organization's new edition exists only in the release.
    seed(
      {
        _id: 'versions.rel.conf-new',
        _type: 'conference',
        organization: ref('org-b'),
      },
      talk('versions.rel.talk-2', 'conf-new', {
        speakerSnapshot: snapshot('ada'),
      }),
    )

    const plan = await planOrgErasure(EMAIL, 'org-a')

    expect(plan.fullSpeakerIds).toEqual([])
  })

  it('keeps a speaker when the probe cannot see a document of the plan', async () => {
    seed(
      talk('versions.rel.talk-1', 'conf-a', {
        speakerSnapshot: snapshot('ada'),
      }),
    )
    // Gone between the plan and the probe.
    store().beforeEachRead(({ query }) => {
      if (query.includes('"members": organizations')) {
        store().remove('versions.rel.talk-1')
      }
    })

    const plan = await planOrgErasure(EMAIL, 'org-a')

    expect(plan.fullSpeakerIds).toEqual([])
  })
})

describe('the verification line', () => {
  it("counts a snapshot left on another organization's talk, without its id", async () => {
    // Names nobody on a talk of two, so it is held and never patched.
    seed(talk('talk-elsewhere', 'conf-b', { speakerSnapshot: snapshot() }))

    const result = await runOrgErasure(EMAIL, 'org-a', 'organizer:o')

    expect(result.clean).toBe(false)
    expect(speakerLine(result.verification)).toContain('"talkSnapshots":1')
    expect(JSON.stringify(result)).not.toContain('talk-elsewhere')
  })

  it('says erased but not verified, with the speaker id, when the verification cannot be read', async () => {
    seed({
      _id: 'inv-1',
      _type: 'coSpeakerInvitation',
      invitedEmail: EMAIL,
      conference: ref('conf-a'),
    })
    store().afterNextCommit(() =>
      // Only the speaker erasure reads the merge trails.
      store().failReadsThat(({ query }) => query.includes('loserEmails')),
    )

    const result = await runOrgErasure(EMAIL, 'org-a', 'organizer:o')

    expect(store().doc('ada')?.name).toBe('Deleted speaker')
    expect(result.clean).toBe(false)
    expect(result.counts.speakers).toBe(1)
    const line = speakerLine(result.verification)
    expect(line).toContain('ERASED, NOT VERIFIED')
    expect(line).not.toContain('CLEAN')
    expect(line).not.toContain('not found')
  })
})
