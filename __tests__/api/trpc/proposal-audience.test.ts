/**
 * @vitest-environment node
 *
 * Who leaves the email audience when a confirmed talk is deleted or loses a
 * speaker outside a withdrawal (#2349). The routes, the delete and the lookup
 * run for real against an in-memory dataset; only Resend is a mock.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { VersionedSanityStore } from '../../helpers/versionedSanityStore'

const h = vi.hoisted(() => ({
  store: null as null | VersionedSanityStore,
  tasks: [] as (() => Promise<void>)[],
  expired: [] as { tag: string; profile: unknown; commits: number }[],
  getAudience: vi.fn(),
  remove: vi.fn(),
  getConferenceById: vi.fn(),
}))

vi.mock('@/lib/sanity/client', async () => {
  const { createVersionedSanityStore } =
    await import('../../helpers/versionedSanityStore')
  h.store = createVersionedSanityStore()
  return h.store.clients
})
vi.mock('next/cache', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  revalidateTag: (tag: string, profile: unknown) =>
    h.expired.push({ tag, profile, commits: h.store!.commits.length }),
}))
vi.mock('@/lib/auth', () => ({ getAuthSession: vi.fn() }))
vi.mock('@/server/runAfterResponse', () => ({
  runAfterResponse: (task: () => Promise<void>) => h.tasks.push(task),
}))
vi.mock('@/lib/conference/sanity', () => ({
  getConferenceForCurrentDomain: vi.fn(async () => ({
    conference: {
      _id: 'conf-1',
      title: 'Host',
      organization: { _type: 'reference', _ref: 'org-test' },
    },
    domain: 'host.test',
    error: null,
  })),
  getConferenceById: h.getConferenceById,
}))
vi.mock('@/lib/email/audience', () => ({
  getOrCreateConferenceAudience: h.getAudience,
  removeSpeakerFromAudience: h.remove,
  addSpeakerToAudience: vi.fn(),
  ListTruncatedError: class extends Error {},
}))
vi.mock('@/lib/email/config', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  delay: async () => {},
}))
vi.mock('@/lib/cospeaker/server', () => ({
  sendCoSpeakerAddedEmail: vi.fn(async () => true),
  sendCoSpeakerRemovedEmail: vi.fn(async () => true),
}))
vi.mock('@/lib/slack/notify')
vi.mock('@/lib/messaging/notify')
vi.mock('@/lib/messaging/sanity', () => ({
  ensureProposalConversation: vi.fn(async () => 'conv-1'),
  addMessage: vi.fn(async () => ({ _id: 'msg-1' })),
  getConversationById: vi.fn(async () => null),
  syncProposalConversationParticipants: vi.fn(async () => undefined),
}))
vi.mock('@/lib/notification/sanity', () => ({
  createNotifications: vi.fn(async () => undefined),
  deleteMessageNotificationsFor: vi.fn(async () => 0),
}))

import { conferenceTag, feedbackCodeIndexTag } from '@/lib/cache/tags'
import { notifySpeakerRemoved } from '@/lib/slack/notify'
import {
  createAdminCaller,
  createAuthenticatedCaller,
  speakers,
} from '../../helpers/trpc'

const store = () => h.store!
const ref = (id: string) => ({ _type: 'reference', _ref: id, _key: id })
const person = (id: string, email?: string | null) => ({
  _id: id,
  _type: 'speaker',
  name: `Name of ${id}`,
  organizations: [ref('org-test')],
  ...(email === undefined ? {} : { email }),
})
const talk = (id: string, who: string[], over: object = {}) => ({
  _id: id,
  _rev: `rev-of-${id}`,
  _type: 'talk',
  title: id,
  status: 'confirmed',
  conference: ref('conf-1'),
  speakers: who.map(ref),
  ...over,
})
const owner = speakers.find((s) => !s.isOrganizer)!._id!

/** Run what was put off until after the response. */
const settle = async () => {
  for (const task of h.tasks.splice(0)) await task()
}
const removed = () =>
  h.remove.mock.calls.map(([, audienceId, email]) => [audienceId, email])
const left = (...emails: string[]) =>
  emails.map((email) => ['audience of conf-1', email])

beforeEach(() => {
  vi.clearAllMocks()
  h.tasks = []
  h.expired = []
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  h.getConferenceById.mockImplementation(async (id: string) => ({
    conference: { _id: id, title: id },
    domain: `${id}.test`,
  }))
  h.getAudience.mockImplementation(async (conference: { _id: string }) => ({
    audienceId: `audience of ${conference._id}`,
    client: {},
  }))
  h.remove.mockResolvedValue({ success: true })
  store().reset([
    { _id: 'org-test', _type: 'organization' },
    { _id: 'conf-1', _type: 'conference', organization: ref('org-test') },
    { _id: 'conf-2', _type: 'conference', organization: ref('org-test') },
    person('ada', 'ada@x.test'),
    person('bo', 'bo@x.test'),
    person('cy', 'cy@x.test'),
    person(owner, 'owner@x.test'),
    talk('talk-1', ['ada', 'bo']),
  ])
})

const deleteTalk = (id = 'talk-1') =>
  createAdminCaller().proposal.admin.delete({ id })

describe('deleting a talk', () => {
  it('takes the speakers of a confirmed talk out of the audience', async () => {
    await deleteTalk()
    await settle()
    expect(store().doc('talk-1')).toBeUndefined()
    expect(removed()).toEqual(left('ada@x.test', 'bo@x.test'))
  })

  it('keeps a speaker with another confirmed talk', async () => {
    store().put(talk('talk-2', ['ada']))
    await deleteTalk()
    await settle()
    expect(removed()).toEqual(left('bo@x.test'))
  })

  it('leaves the audience alone for a talk that was not confirmed', async () => {
    store().put(talk('talk-1', ['ada', 'bo'], { status: 'accepted' }))
    await deleteTalk()
    await settle()
    expect(store().doc('talk-1')).toBeUndefined()
    expect(removed()).toEqual([])
    expect(h.expired.map((e) => e.tag)).toEqual([
      feedbackCodeIndexTag('conf-1'),
    ])
  })

  it('uses the audience of the talk’s own conference', async () => {
    store().put(talk('talk-1', ['ada'], { conference: ref('conf-2') }))
    store().put(talk('talk-2', ['ada']))
    await deleteTalk()
    await settle()
    expect(removed()).toEqual([['audience of conf-2', 'ada@x.test']])
  })

  it('copes with a speaker whose profile is gone', async () => {
    store().put(
      talk('talk-1', ['bo'], {
        speakers: [{ ...ref('gone'), _weak: true }, ref('bo')],
      }),
    )
    await deleteTalk()
    await settle()
    expect(removed()).toEqual(left('bo@x.test'))
  })

  it('expires the public pages at once, after the delete', async () => {
    await deleteTalk()
    const commits = store().commits.length
    expect(commits).toBeGreaterThan(0)
    expect(h.expired).toEqual([
      { tag: feedbackCodeIndexTag('conf-1'), profile: { expire: 0 }, commits },
      { tag: conferenceTag('conf-1'), profile: { expire: 0 }, commits },
    ])
  })

  it('touches nothing when the delete fails', async () => {
    store().failWrites()
    await expect(deleteTalk()).rejects.toMatchObject({
      message: 'Failed to delete proposal',
    })
    expect(h.tasks).toEqual([])
    expect(h.expired).toEqual([])
  })

  it.each([
    ['the conference cannot be read', () => h.getConferenceById],
    ['Resend cannot be reached', () => h.getAudience],
  ])('succeeds and logs when %s', async (_, failing) => {
    failing().mockRejectedValue(new Error('down'))
    await expect(deleteTalk()).resolves.toEqual({ success: true })
    await expect(settle()).resolves.toBeUndefined()
    expect(store().doc('talk-1')).toBeUndefined()
    expect(console.error).toHaveBeenCalledTimes(1)
  })

  it('warns when the conference is not found', async () => {
    h.getConferenceById.mockResolvedValue(null)
    await deleteTalk()
    await settle()
    expect(removed()).toEqual([])
    expect(console.warn).toHaveBeenCalledWith(expect.any(String), {
      conferenceId: 'conf-1',
      talkId: 'talk-1',
    })
  })

  it('covers the speaker route when the talk is confirmed by the time it goes', async () => {
    // `proposal.action` only deletes a draft; here it is confirmed after that
    // check and before the delete reads it.
    store().put(talk('talk-1', [owner], { status: 'draft' }))
    store().beforeEachRead(({ query }) => {
      if (query.includes('"conferenceId": conference._ref')) {
        store().put(talk('talk-1', [owner]))
      }
    })
    await createAuthenticatedCaller(owner).proposal.action({
      id: 'talk-1',
      action: 'delete' as never,
    })
    await settle()
    expect(store().doc('talk-1')).toBeUndefined()
    expect(removed()).toEqual(left('owner@x.test'))
  })
})

describe.each([
  [
    'admin.removeSpeaker',
    (speakerId: string) =>
      createAdminCaller().proposal.admin.removeSpeaker({
        proposalId: 'talk-1',
        speakerId,
      }),
  ],
  [
    'removeCoSpeaker',
    (speakerId: string) =>
      createAdminCaller().proposal.removeCoSpeaker({
        proposalId: 'talk-1',
        speakerId,
      }),
  ],
  [
    'admin.update',
    (speakerId: string) =>
      createAdminCaller().proposal.admin.update({
        id: 'talk-1',
        data: {
          speakers: (store().doc('talk-1')!.speakers as { _ref: string }[])
            .map((s) => s._ref)
            .filter((id) => id !== speakerId),
        },
      }),
  ],
])('taking one speaker off a talk with %s', (_, takeOff) => {
  it('takes only that speaker out of the audience', async () => {
    await takeOff('ada')
    await settle()
    expect(store().doc('talk-1')!.speakers).toMatchObject([{ _ref: 'bo' }])
    expect(removed()).toEqual(left('ada@x.test'))
  })

  it('keeps a speaker with another confirmed talk', async () => {
    store().put(talk('talk-2', ['ada']))
    await takeOff('ada')
    await settle()
    expect(removed()).toEqual([])
  })

  it('keeps the address of someone still on this talk', async () => {
    store().put(person('bo', ' ADA@x.test'))
    await takeOff('ada')
    await settle()
    expect(removed()).toEqual([])
  })

  it('leaves the audience alone for a talk that is not confirmed', async () => {
    store().put(talk('talk-1', ['ada', 'bo'], { status: 'accepted' }))
    await takeOff('ada')
    await settle()
    expect(store().doc('talk-1')!.speakers).toHaveLength(1)
    expect(removed()).toEqual([])
  })

  it('succeeds and logs when the audience cannot be updated', async () => {
    h.getConferenceById.mockRejectedValue(new Error('down'))
    await takeOff('ada')
    await expect(settle()).resolves.toBeUndefined()
    expect(store().doc('talk-1')!.speakers).toHaveLength(1)
    expect(console.error).toHaveBeenCalledWith(
      'Failed to update the email audience:',
      expect.objectContaining({ conferenceId: 'conf-1', talkId: 'talk-1' }),
    )
  })
})

it('a failed read of the removed speakers removes nobody and is logged', async () => {
  store().failReadsThat(({ query }) =>
    query.includes('_id in $ids]{ _id, name, email }'),
  )
  await createAdminCaller().proposal.admin.update({
    id: 'talk-1',
    data: { speakers: ['bo'] },
  })
  await settle()
  expect(store().doc('talk-1')!.speakers).toHaveLength(1)
  expect(removed()).toEqual([])
  expect(console.error).toHaveBeenCalledWith(
    expect.stringContaining('the email audience was not updated'),
    { talkId: 'talk-1', error: expect.any(Error) },
  )
})

describe('the tickets to cancel follow the same rule', () => {
  const ticketsAfterRemoving = async (speakerId: string) => {
    await createAdminCaller().proposal.admin.removeSpeaker({
      proposalId: 'talk-1',
      speakerId,
      revokeTicket: true,
    })
    await settle()
    return vi.mocked(notifySpeakerRemoved).mock.calls[0][5]
  }
  const adaLeaves = {
    speakers: [{ name: 'Name of ada', email: 'ada@x.test' }],
    unfiltered: false,
  }

  it('lists a speaker without another confirmed talk', async () => {
    expect(await ticketsAfterRemoving('ada')).toEqual(adaLeaves)
  })

  it('leaves out an address that another profile has a confirmed talk with', async () => {
    store().put(person('ada-2', 'Ada@X.test'))
    store().put(talk('talk-2', ['ada-2']))
    expect(await ticketsAfterRemoving('ada')).toEqual({
      speakers: [],
      unfiltered: false,
    })
  })

  it('leaves out an address that is still on this talk', async () => {
    store().put(person('bo', 'Ada@X.test'))
    expect(await ticketsAfterRemoving('ada')).toEqual({
      speakers: [],
      unfiltered: false,
    })
  })

  it('does not count a confirmed talk that is only a draft document', async () => {
    store().put(talk('drafts.talk-2', ['ada']))
    expect(await ticketsAfterRemoving('ada')).toEqual(adaLeaves)
  })
})

describe('adding a new co-speaker profile', () => {
  it.each([
    ['confirmed', [conferenceTag('conf-1'), feedbackCodeIndexTag('conf-1')]],
    ['submitted', []],
  ])('on a %s talk expires %j, after the commit', async (status, tags) => {
    store().put(talk('talk-1', ['ada'], { status }))
    await createAdminCaller().proposal.addCoSpeakerProfile({
      proposalId: 'talk-1',
      name: 'New Person',
      email: 'new@x.test',
    })
    expect(store().doc('talk-1')!.speakers).toHaveLength(2)
    expect(h.expired).toEqual(
      tags.map((tag) => ({ tag, profile: { expire: 0 }, commits: 1 })),
    )
  })
})
