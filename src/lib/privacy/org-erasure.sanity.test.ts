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

const h = vi.hoisted(() => ({
  store: null as null | VersionedSanityStore,
  releaseState: 'active',
}))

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
            ? [{ _id: '_.releases.rel', state: h.releaseState }]
            : writer.fetch(query, ...rest)
        return { ...writer, fetch }
      },
    },
  }
})
const workos = vi.hoisted(() => ({
  users: [] as { id: string }[],
  listError: null as Error | null,
  deleteUser: vi.fn<(id: string) => Promise<void>>(async () => {}),
}))
vi.mock('@/lib/workshop/central-sign-in/workos', () => ({
  workshopWorkOS: () => ({
    userManagement: {
      listUsers: async () => {
        if (workos.listError) throw workos.listError
        return { data: workos.users }
      },
      deleteUser: workos.deleteUser,
    },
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
vi.mock('@/lib/speaker/erasure', async (importActual) => {
  const real = await importActual<typeof import('@/lib/speaker/erasure')>()
  return { ...real, eraseSpeakerInPlace: vi.fn(real.eraseSpeakerInPlace) }
})
// Exclusive by the published documents: the probe after it is under test.
vi.mock('@/server/tenancy', () => ({ requireSpeakerInCurrentOrg: vi.fn() }))

import { TRPCError } from '@trpc/server'
import { removeFromSpeakerAudiences } from '@/lib/speaker/audience-erasure'
import { eraseSpeakerInPlace } from '@/lib/speaker/erasure'
import { eraseSponsorContactSendRecords } from '@/lib/sponsor-crm/contact-erasure'
import { requireSpeakerInCurrentOrg } from '@/server/tenancy'
import { writePrivacyErasureLog } from './erasure-log'
import {
  OrgErasureConflictError,
  planOrgErasure,
  runOrgErasure,
} from './org-erasure'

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

const lineOf = (lines: string[], subject: string) =>
  lines.find((line) => line.startsWith(`${subject}:`))
const invitation = (id: string, conference = 'conf-a'): Doc => ({
  _id: id,
  _type: 'coSpeakerInvitation',
  invitedEmail: EMAIL,
  conference: ref(conference),
})
/** A second profile of the same person, erased after `ada`. */
const ada2: Doc = {
  _id: 'ada2',
  _type: 'speaker',
  _rev: 'rev-ada2',
  name: 'Ada Two',
  email: EMAIL,
  organizations: [ref('org-a')],
}
const http = (statusCode: number, message = 'boom') =>
  Object.assign(new Error(message), { statusCode })
const run = () => runOrgErasure(EMAIL, 'org-a', 'organizer:o')
const audit = vi.mocked(writePrivacyErasureLog)
const sponsorMock = vi.mocked(eraseSponsorContactSendRecords)
type SponsorResult = Awaited<ReturnType<typeof eraseSponsorContactSendRecords>>
/** The sponsor step of the run itself, not of the plan. */
const sponsorRun = (result: Partial<SponsorResult>) =>
  sponsorMock.mockImplementation(async ({ dryRun }) => {
    const none = { patches: [], revocations: [], residual: 0 }
    return { ...none, ...(dryRun ? {} : result) } as unknown as SponsorResult
  })
const logged = () =>
  JSON.stringify([
    ...vi.mocked(console.error).mock.calls,
    ...vi.mocked(console.warn).mock.calls,
  ])

beforeEach(() => {
  h.releaseState = 'active'
  audit.mockClear()
  workos.users = []
  workos.listError = null
  workos.deleteUser.mockReset()
  sponsorRun({})
  vi.mocked(removeFromSpeakerAudiences).mockReset().mockResolvedValue([])
  vi.mocked(requireSpeakerInCurrentOrg).mockReset()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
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

describe('the preview of a copy in a scheduled release', () => {
  it('lists the Feedback Code it cannot unset, and how to finish', async () => {
    h.releaseState = 'scheduled'
    const solo = { speakers: [ref('ada')], feedbackCode: 'CODE' }
    seed(
      talk('talk-solo', 'conf-a', solo),
      talk('versions.rel.talk-solo', 'conf-a', solo),
    )

    const { preview } = await planOrgErasure(EMAIL, 'org-a')

    expect(preview.groups.find((g) => g.kind === 'heldFeedback')).toMatchObject(
      {
        action: 'keep',
        items: [
          {
            id: 'versions.rel.talk-solo',
            label: expect.stringMatching(
              /^A talk: .*unschedule the release, run the erasure, and only then schedule or archive.*Do not archive it first/,
            ),
          },
        ],
      },
    )
  })

  it('lists it for two profiles of the person on one talk, as the run holds it', async () => {
    h.releaseState = 'scheduled'
    const both = {
      speakers: [ref('ada'), ref('ada2')],
      feedbackCode: 'CODE',
    }
    seed(
      ada2,
      talk('talk-both', 'conf-a', both),
      talk('versions.rel.talk-both', 'conf-a', both),
      // Bob stays on this one, so its feedback is theirs too and not held.
      talk('talk-bob', 'conf-a', {
        speakers: [ref('ada'), ref('ada2'), ref('bob')],
        feedbackCode: 'BOB',
      }),
      talk('versions.rel.talk-bob', 'conf-a', {
        speakers: [ref('ada'), ref('ada2'), ref('bob')],
        feedbackCode: 'BOB',
      }),
    )

    const { preview } = await planOrgErasure(EMAIL, 'org-a')

    const held = preview.groups.find((g) => g.kind === 'heldFeedback')
    expect(held?.items.map((i) => i.id)).toEqual(['versions.rel.talk-both'])

    // Without this, the run waits a minute for taps already in flight.
    const real = await vi.importActual<typeof import('@/lib/speaker/erasure')>(
      '@/lib/speaker/erasure',
    )
    const erase = vi.mocked(eraseSpeakerInPlace)
    const wrapped = erase.getMockImplementation()!
    erase.mockImplementation((options) =>
      real.eraseSpeakerInPlace({
        ...options,
        waitForInFlightSubmits: async () => {},
      }),
    )
    const { clean } = await run()
    erase.mockImplementation(wrapped)
    expect(clean).toBe(false)
    expect(store().doc('versions.rel.talk-both')).toHaveProperty('feedbackCode')
    expect(store().doc('talk-both')).not.toHaveProperty('feedbackCode')
    expect(store().doc('talk-bob')).toHaveProperty('feedbackCode', 'BOB')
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

describe('a run that stops', () => {
  it('before any write: throws, audited once as failed', async () => {
    seed()
    store().failWrites(http(400))

    await expect(run()).rejects.toThrow('boom')

    expect(store().doc('ada')?.name).toBe('Ada')
    expect(audit.mock.calls).toEqual([['org-a', 'organizer:o', 'failed', {}]])
  })

  it('at the planning itself: audited once as failed, with its own error', async () => {
    seed()
    const boom = new Error('planning broke')
    store().beforeEachRead(({ query }) => {
      if (query.includes('_type == "speaker" && (lower(email)')) throw boom
    })

    await expect(run()).rejects.toBe(boom)

    expect(audit.mock.calls).toEqual([['org-a', 'organizer:o', 'failed', {}]])
  })

  it('on a conflict before any write: asks for a new preview', async () => {
    seed()
    store().failWrites(http(409))

    await expect(run()).rejects.toBeInstanceOf(OrgErasureConflictError)
    expect(audit.mock.calls.map((c) => c[2])).toEqual(['failed'])
  })

  it('after the first speaker: names the erased one and the one not erased', async () => {
    seed(ada2)
    store().afterNextCommit(() => store().failWrites(http(409)))

    const result = await run()

    expect(store().doc('ada')?.name).toBe('Deleted speaker')
    expect(store().doc('ada2')?.name).toBe('Ada Two')
    expect(result.clean).toBe(false)
    expect(result.verification).toEqual([
      'Speaker ada: CLEAN',
      'Speaker ada2: NOT ERASED. This step failed. Run the preview again.',
      'Sponsor mailing list: NOT UPDATED. The run stopped before the address was removed, so it may still be on it. Ask the platform operator to remove it.',
      'Sponsor contacts: NOT CHECKED. The run stopped before this step was done, so data may be left. Run the preview again.',
      'Invitations and workshop signups at this organization: NOT CHECKED. The run stopped before this step was done, so data may be left. Run the preview again.',
    ])
    expect(audit.mock.calls).toEqual([
      [
        'org-a',
        'organizer:o',
        'residual',
        expect.objectContaining({ speakers: 1 }),
      ],
    ])
    expect(audit.mock.calls[0][3]).not.toHaveProperty('outcomeUnknown')
  })

  it('and is run again: finishes the profile that was left', async () => {
    seed(ada2, invitation('inv-1'))
    store().afterNextCommit(() => store().failWrites(http(503)))
    expect((await run()).clean).toBe(false)

    // The store cannot unset a write failure, so carry its documents over.
    store().reset(store().all() as Doc[])
    const second = await run()

    expect(second.clean).toBe(true)
    expect(second.counts.speakers).toBe(1)
    expect(lineOf(second.verification, 'Speaker ada2')).toContain('CLEAN')
    expect(store().doc('ada2')?.name).toBe('Deleted speaker')
    expect(store().doc('inv-1')).toBeUndefined()
  })

  it('on a commit whose answer is lost: says the outcome is unknown', async () => {
    seed()
    store().afterNextCommit(() => {
      throw new Error('socket hang up')
    })

    const result = await run()

    // It did land, and only the store knows.
    expect(store().doc('ada')?.name).toBe('Deleted speaker')
    expect(result.clean).toBe(false)
    expect(speakerLine(result.verification)).toContain('OUTCOME UNKNOWN')
    expect(result.counts).toMatchObject({ speakers: 0, outcomeUnknown: 1 })
    expect(audit.mock.calls.map((c) => c[2])).toEqual(['residual'])
  })

  it('after the commit, inside the erasure: says erased, not verified', async () => {
    seed()
    store().afterNextCommit(() => store().failReadsThat(() => true))

    const result = await run()

    expect(store().doc('ada')?.name).toBe('Deleted speaker')
    expect(result.clean).toBe(false)
    expect(result.counts).toMatchObject({ speakers: 1 })
    expect(result.counts).not.toHaveProperty('outcomeUnknown')
    expect(speakerLine(result.verification)).toContain('ERASED, NOT VERIFIED')
    expect(audit.mock.calls.map((c) => c[2])).toEqual(['residual'])
  })

  it('on a mailing list that throws: keeps the speaker line', async () => {
    seed()
    vi.mocked(removeFromSpeakerAudiences).mockRejectedValue(new Error('late'))

    const result = await run()

    expect(result.clean).toBe(false)
    expect(speakerLine(result.verification)).toBe('Speaker ada: CLEAN')
    expect(lineOf(result.verification, 'Speaker mailing list')).toContain(
      'NOT UPDATED. The run stopped',
    )
    expect(audit).toHaveBeenCalledTimes(1)
  })

  it('says nothing of the mailing list once the address is removed', async () => {
    seed()

    const result = await run()

    expect(result.clean).toBe(true)
    expect(result.verification.join()).not.toContain('mailing list')
  })

  it('removes every address of an erased speaker from the mailing list (#2374)', async () => {
    seed()
    store().put({
      ...store().doc('ada')!,
      knownEmails: [EMAIL, 'Ada@Old.example'],
    })

    await run()

    expect(vi.mocked(removeFromSpeakerAudiences).mock.calls).toEqual([
      [[EMAIL, 'ada@old.example'], 'org-a'],
    ])
  })

  it('finds an address that only the mailing list still holds (#2374)', async () => {
    seed()
    store().remove('ada')

    const result = await run()

    expect(result.clean).toBe(true)
    expect(vi.mocked(removeFromSpeakerAudiences).mock.calls).toEqual([
      [[EMAIL], 'org-a'],
    ])

    vi.mocked(removeFromSpeakerAudiences).mockResolvedValue(['conf-a: down'])
    const failed = await run()
    expect(failed.clean).toBe(false)
    expect(lineOf(failed.verification, 'Speaker mailing list')).toContain(
      'NOT UPDATED. 1 removal(s) failed',
    )
  })

  it('leaves the contact of a speaker who is kept, or the next sync would subscribe them (#2374)', async () => {
    seed()
    vi.mocked(requireSpeakerInCurrentOrg).mockRejectedValue(
      new TRPCError({ code: 'FORBIDDEN', message: 'shared' }),
    )

    const result = await run()

    expect(removeFromSpeakerAudiences).not.toHaveBeenCalled()
    expect(result.verification.join()).not.toContain('Speaker mailing list')
  })

  it('on the invitations: a lost answer is unknown, a refusal is not erased', async () => {
    const subject = 'Invitations and workshop signups at this organization'
    // Matched by address only, so the speaker erasure is not involved.
    const only = () => {
      seed(invitation('inv-1'))
      store().remove('ada')
    }
    only()
    store().afterNextCommit(() => {
      throw http(504)
    })
    const lost = await run()
    expect(lineOf(lost.verification, subject)).toContain('OUTCOME UNKNOWN')
    expect(lost.clean).toBe(false)

    only()
    store().failWrites(http(403))
    await expect(run()).rejects.toThrow('boom')
    expect(audit.mock.calls.map((c) => c[2])).toEqual(['residual', 'failed'])
  })

  it('on the sponsor contacts: keeps what the step says it wrote', async () => {
    seed()
    const patch = { id: 'act-1' } as SponsorResult['patches'][number]
    for (const [step, line, records] of [
      // The speaker's transaction may have taken the send records already.
      [{ err: http(400) }, 'NOT CHECKED. The run stopped', 0],
      [{ err: http(504), outcomeUnknown: true }, 'OUTCOME UNKNOWN', 0],
      [
        { err: http(400), committed: true, patches: [patch], residual: null },
        'ERASED, NOT VERIFIED',
        1,
      ],
    ] as const) {
      seed()
      sponsorRun(step as Partial<SponsorResult>)
      const result = await run()
      expect(result.clean).toBe(false)
      expect(speakerLine(result.verification)).toBe('Speaker ada: CLEAN')
      expect(lineOf(result.verification, 'Sponsor contacts')).toContain(line)
      expect(result.counts.sponsorRecords).toBe(records)
    }
  })

  it('on the workshop login: a lost answer is unknown', async () => {
    seed()
    workos.users = [{ id: 'user_1' }]
    workos.deleteUser.mockRejectedValue(new Error('socket hang up'))

    const result = await run()

    expect(result.clean).toBe(false)
    expect(lineOf(result.verification, 'Workshop login')).toContain(
      'OUTCOME UNKNOWN',
    )
  })

  it('at the read of the records: names the sponsor list, and calls nothing the speaker took not erased', async () => {
    seed(invitation('inv-1'))
    let lists = 0
    store().failReadsThat(
      // The plan's, and the one before the delete.
      ({ query }) => query.includes('"signups"') && ++lists === 2,
    )

    const result = await run()

    // The speaker's transaction took the invitation too.
    expect(store().doc('inv-1')).toBeUndefined()
    expect(lists).toBe(2)
    expect(result.clean).toBe(false)
    expect(result.verification).toEqual([
      'Speaker ada: CLEAN',
      'Sponsor mailing list: NOT UPDATED. The run stopped before the address was removed, so it may still be on it. Ask the platform operator to remove it.',
      'Sponsor contacts: NOT CHECKED. The run stopped before this step was done, so data may be left. Run the preview again.',
      'Invitations and workshop signups at this organization: NOT CHECKED. The run stopped before this step was done, so data may be left. Run the preview again.',
    ])
  })

  it('after the records only, with no speaker: is not failed, and the sponsor contacts are not erased', async () => {
    seed(invitation('inv-1'))
    store().remove('ada')
    sponsorRun({ err: http(400) })

    const result = await run()

    expect(store().doc('inv-1')).toBeUndefined()
    expect(result.clean).toBe(false)
    expect(result.counts.invitations).toBe(1)
    expect(lineOf(result.verification, 'Sponsor contacts')).toBe(
      'Sponsor contacts: NOT ERASED. This step failed. Run the preview again.',
    )
    expect(audit.mock.calls.map((c) => c[2])).toEqual(['residual'])
  })

  it('after the sponsor step only: is not failed, since the address left the lists', async () => {
    seed()
    store().remove('ada')
    let lists = 0
    store().failReadsThat(
      ({ query }) => query.includes('"signups"') && ++lists === 3,
    )

    const result = await run()

    expect(result.clean).toBe(false)
    expect(lineOf(result.verification, 'Sponsor contacts')).toContain('CLEAN')
    expect(lineOf(result.verification, 'Sponsor mailing list')).toBeUndefined()
    expect(audit.mock.calls.map((c) => c[2])).toEqual(['residual'])
  })

  it('on the last count: says the records were not verified', async () => {
    seed(invitation('inv-1'))
    let lists = 0
    store().failReadsThat(
      // The plan's, the one before the delete, and the one that verifies.
      ({ query }) => query.includes('"signups"') && ++lists === 3,
    )

    const result = await run()

    expect(lists).toBe(3)
    expect(result.clean).toBe(false)
    expect(speakerLine(result.verification)).toBe('Speaker ada: CLEAN')
    expect(
      lineOf(
        result.verification,
        'Invitations and workshop signups at this organization',
      ),
    ).toContain('NOT VERIFIED')
  })

  it('on the second workshop login: does not say that none is erased', async () => {
    seed()
    workos.users = [{ id: 'user_1' }, { id: 'user_2' }]
    workos.deleteUser
      .mockResolvedValueOnce()
      .mockRejectedValueOnce(
        Object.assign(new Error('forbidden'), { status: 403 }),
      )

    const result = await run()

    expect(result.counts.logins).toBe(1)
    expect(result.clean).toBe(false)
    expect(lineOf(result.verification, 'Workshop login')).toBe(
      'Workshop login: OUTCOME UNKNOWN. This step failed part-way, so the data may or may not be erased. Run the preview again.',
    )
  })

  describe('with a login that only a deleted signup named', () => {
    const LOGIN_LINE =
      'A new preview may not find the login. The platform operator finds its id in the server log and finishes.'
    const signup: Doc = {
      _id: 'signup-1',
      _type: 'workshopSignup',
      userEmail: EMAIL,
      userWorkOSId: 'user_other_address',
      conference: ref('conf-a'),
    }
    const left = () =>
      vi
        .mocked(console.warn)
        .mock.calls.filter(([what]) => what === '[privacy-erasure] logins left')
        .map(([, detail]) => detail)
    const expectOperator = (result: Awaited<ReturnType<typeof run>>) => {
      expect(store().doc('signup-1')).toBeUndefined()
      expect(result.clean).toBe(false)
      expect(lineOf(result.verification, 'Workshop login')).toContain(
        LOGIN_LINE,
      )
      expect(JSON.stringify(result)).not.toContain('user_other_address')
      expect(left()).toEqual([
        { orgId: 'org-a', workosIds: ['user_other_address'] },
      ])
    }

    it('logs the id and sends to the operator when the sponsor step fails', async () => {
      seed(signup)
      sponsorRun({ err: http(400) })
      expectOperator(await run())
      expect(workos.deleteUser).not.toHaveBeenCalled()
    })

    it('does so when the answer to the delete of the signups is lost', async () => {
      seed(signup)
      store().remove('ada')
      store().afterNextCommit(() => {
        throw http(504)
      })
      expectOperator(await run())
    })

    it('does so for the one login that was refused, not for a deleted one', async () => {
      seed(signup)
      workos.users = [{ id: 'user_1' }]
      workos.deleteUser
        .mockResolvedValueOnce()
        .mockRejectedValueOnce(
          Object.assign(new Error('forbidden'), { status: 403 }),
        )
      expectOperator(await run())
    })

    it('does so when WorkOS cannot be reached, and logs that error masked', async () => {
      seed(signup)
      workos.listError = new Error(
        'GET /users?email=ada%40example.com for old@example.net',
      )
      const result = await run()
      expectOperator(result)
      expect(lineOf(result.verification, 'Workshop login')).toContain(
        'NOT CHECKED. WorkOS could not be reached',
      )
      expect(console.error).toHaveBeenCalledWith(
        '[privacy-erasure] WorkOS lookup failed',
        { orgId: 'org-a', detail: 'GET /users?email=<address> for <address>' },
      )
    })

    it('says nothing of it once the login is deleted, or is in use elsewhere', async () => {
      seed(signup)
      const deleted = await run()
      expect(deleted.clean).toBe(true)
      expect(workos.deleteUser).toHaveBeenCalledWith('user_other_address')

      // The other organization's signup arrives after the plan.
      seed(signup)
      sponsorMock.mockImplementation(async ({ dryRun }) => {
        if (!dryRun) {
          store().put({
            ...signup,
            _id: 'signup-b',
            conference: ref('conf-b'),
          })
        }
        return {
          patches: [],
          revocations: [],
          residual: 0,
        } as unknown as SponsorResult
      })
      const kept = await run()
      expect(lineOf(kept.verification, 'Workshop login')).toContain('kept')
      expect(left()).toEqual([])
    })
  })

  it('is not clean when a mailing list still holds the address', async () => {
    seed()
    vi.mocked(removeFromSpeakerAudiences).mockResolvedValue([
      'conf-a: resend says ada@example.com',
    ])
    sponsorRun({ audienceFailures: ['conf-a: down'] })

    const result = await run()

    expect(result.clean).toBe(false)
    for (const kind of ['Speaker', 'Sponsor']) {
      expect(lineOf(result.verification, `${kind} mailing list`)).toContain(
        'NOT UPDATED. 1 removal(s) failed',
      )
    }
    expect(JSON.stringify(result)).not.toContain('resend says')
  })
})

describe("another organization's ids", () => {
  it('stay out of a refusal, and reach the log', async () => {
    seed({
      _id: 'conf-foreign',
      _type: 'conference',
      organization: ref('org-b'),
      organizers: [ref('ada')],
    })

    const { preview } = await planOrgErasure(EMAIL, 'org-a')

    expect(preview.refusals).toEqual([
      expect.stringContaining(
        'Speaker ada: the erasure is blocked for 1 reason(s) that can concern records outside this organization.',
      ),
    ])
    expect(JSON.stringify(preview)).not.toContain('conf-foreign')
    expect(logged()).toContain('conf-foreign')
  })

  const conference = (id: string, org: string, title: string): Doc => ({
    _id: id,
    _type: 'conference',
    organization: ref(org),
    organizers: [ref('ada')],
    title,
  })
  const counted = (n: number, other = '') =>
    expect.stringContaining(
      `Speaker ada: the erasure is blocked for ${n} ${other}reason(s) that can concern records outside this organization.`,
    )
  const soleOrganizerOf = (title: string) =>
    `Speaker ada: they are the only organizer of ${title}. Add another organizer to that conference, then run the preview again.`

  it('name the own conference they alone organize, and count the rest', async () => {
    seed(
      conference('conf-own', 'org-a', 'Our Day'),
      conference('drafts.conf-own', 'org-a', 'Our Day'),
      conference('conf-foreign', 'org-b', 'Their Day'),
    )

    const { preview } = await planOrgErasure(EMAIL, 'org-a')

    expect(preview.refusals).toEqual([
      soleOrganizerOf('Our Day'),
      counted(1, 'other '),
    ])
    expect(JSON.stringify(preview)).not.toMatch(/conf-foreign|Their Day/)
  })

  it('leave no count when every reason can be said', async () => {
    seed(conference('conf-own', 'org-a', 'Our Day'))

    const { preview } = await planOrgErasure(EMAIL, 'org-a')

    expect(preview.refusals).toEqual([soleOrganizerOf('Our Day')])
  })

  it('count a tagged reason whose kind is not on the allowlist', async () => {
    seed(conference('conf-own', 'org-a', 'Our Day'))
    const real = await vi.importActual<typeof import('@/lib/speaker/erasure')>(
      '@/lib/speaker/erasure',
    )
    const erase = vi.mocked(eraseSpeakerInPlace)
    erase.mockImplementationOnce(async (opts) => {
      const result = await real.eraseSpeakerInPlace(opts)
      for (const tag of result.plan!.refusalTags) {
        Object.assign(tag, { kind: 'aLaterKind' })
      }
      return result
    })

    const { preview } = await planOrgErasure(EMAIL, 'org-a')

    expect(preview.refusals).toEqual([counted(1)])
  })

  it('stay out of a failed read, whose address is masked in the log', async () => {
    seed()
    store().beforeEachRead(({ query }) => {
      if (query.includes('_id == $speakerId')) {
        throw new Error(
          `talk-elsewhere ?$email=${encodeURIComponent(EMAIL)}&$known=old@example.net`,
        )
      }
    })

    const { preview } = await planOrgErasure(EMAIL, 'org-a')

    expect(preview.refusals).toEqual([
      'Speaker ada: the records could not be read, so nothing is planned. Run the preview again.',
    ])
    expect(JSON.stringify(preview)).not.toContain('talk-elsewhere')
    expect(logged()).toContain(
      'talk-elsewhere ?$email=<address>&$known=<address>',
    )
    // The core logs the same error, also when the CLI runs it.
    const core = vi
      .mocked(console.error)
      .mock.calls.find(([what]) => what === 'Error erasing speaker:')
    expect(core?.[1]).toContain('talk-elsewhere')
    expect(logged()).not.toMatch(/example\.(com|net)/)
  })

  it('stay out of the ownership answer, whose own refusals still show', async () => {
    seed()
    vi.mocked(requireSpeakerInCurrentOrg).mockRejectedValue(
      new Error('talk-elsewhere timed out'),
    )
    const failed = await planOrgErasure(EMAIL, 'org-a')
    expect(failed.fullSpeakerIds).toEqual([])
    expect(JSON.stringify(failed.preview)).not.toContain('talk-elsewhere')
    expect(logged()).toContain('talk-elsewhere')

    vi.mocked(requireSpeakerInCurrentOrg).mockRejectedValue(
      new TRPCError({ code: 'BAD_REQUEST', message: 'Shared speaker.' }),
    )
    const shared = await planOrgErasure(EMAIL, 'org-a')
    expect(shared.preview.groups[0].items[0].label).toContain('Shared speaker.')
  })

  it('stay out of a failed sponsor read, whose own refusals still show', async () => {
    seed()
    const step = (result: object) =>
      sponsorMock.mockResolvedValue({
        patches: [],
        revocations: [],
        refusals: [],
        ...result,
      } as unknown as SponsorResult)
    step({ err: new Error('activity-elsewhere timed out') })
    const failed = await planOrgErasure(EMAIL, 'org-a')
    expect(failed.preview.refusals).toEqual([
      'Sponsor contacts: the records could not be read. Run the preview again.',
    ])
    expect(logged()).toContain('activity-elsewhere')

    step({ err: new Error('Refused: own'), refusals: ['own record'] })
    const refused = await planOrgErasure(EMAIL, 'org-a')
    expect(refused.preview.refusals).toEqual(['Sponsor contacts: own record'])
  })

  it('are not listed for a document whose owner is not proven', async () => {
    // A sign-in token has no owner; the invitation is this organization's.
    seed(invitation('inv-1'), {
      _id: 'token-1',
      _type: 'emailSignInToken',
      identifier: EMAIL,
    })

    const { preview } = await planOrgErasure(EMAIL, 'org-a')
    const items = preview.groups.flatMap((g) => g.items)

    expect(items.map((i) => i.id)).toContain('inv-1')
    expect(items.map((i) => i.id)).not.toContain('token-1')
    expect(items.some((i) => i.id === '')).toBe(true)
  })

  it('are counted in the verification and named in the log, drafts and versions too', async () => {
    seed(
      talk('talk-elsewhere', 'conf-b', { speakerSnapshot: snapshot() }),
      talk('drafts.talk-elsewhere', 'conf-b', { speakerSnapshot: snapshot() }),
    )

    const result = await run()

    const line = speakerLine(result.verification)
    expect(line).toContain('2 document(s) are not named here')
    expect(JSON.stringify(result)).not.toContain('talk-elsewhere')
    expect(logged()).toContain('"drafts.talk-elsewhere"')
  })
})
