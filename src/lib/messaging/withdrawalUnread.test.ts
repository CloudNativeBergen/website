/**
 * @vitest-environment node
 *
 * #2357: `konf-notifications` tells the organizers about a withdrawal through
 * the API, and its item is also the thread's unread mark. The items are built by
 * the code that service runs, and the real GROQ is executed over them.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { evaluate, parse } from 'groq-js'

const h = vi.hoisted(() => ({
  docs: [] as Record<string, unknown>[],
  patched: [] as string[],
}))

vi.mock('@/lib/sanity/client', () => ({
  clientReadUncached: {
    fetch: async (query: string, params: Record<string, unknown>) =>
      (
        await evaluate(parse(query, { params }), { dataset: h.docs, params })
      ).get(),
  },
  clientWrite: {
    transaction: () => ({
      patch: (id: string) => h.patched.push(id),
      commit: async () => {},
    }),
  },
}))
vi.mock('@/lib/push/send', () => ({ sendPushForNotifications: vi.fn() }))
vi.mock('@/lib/teams', () => ({ getViewerTeamKeys: async () => [] }))
vi.mock('@/lib/authz/organizer', () => ({ isOrganizerForOrg: () => true }))

import {
  notificationDocument,
  organizerProposalItems,
  type ProposalAlertAction,
} from '@/lib/notification/proposal-copy'
import { markNotificationsReadByLinks } from '@/lib/notification/sanity'
import {
  getUnreadCountsByProposalIds,
  listConversationsForSpeaker,
} from './sanity'

const ref = (_ref: string) => ({ _type: 'reference', _ref })
const THREAD = 'conversation.proposal.talk-1'
const CALLER = { speakerId: 'org-1', conferenceId: 'conf-1' }

const item = (
  _id: string,
  action: ProposalAlertAction = 'withdraw',
  over: Record<string, unknown> = {},
) => ({
  ...notificationDocument(
    organizerProposalItems({
      action,
      organizerIds: ['org-1'],
      actorId: 'speaker-1',
      conferenceId: 'conf-1',
      proposalId: 'talk-1',
      title: 'A talk',
      reason: 'Cannot travel',
    })[0],
    '2027-01-15T10:00:00Z',
  ),
  _id,
  ...over,
})

/** The unread number of the thread in the inbox and in the proposal badge. */
const unread = async () => {
  const rows = await listConversationsForSpeaker({
    ...CALLER,
    isOrganizer: true,
    orgId: 'o-1',
  } as Parameters<typeof listConversationsForSpeaker>[0])
  const counts = await getUnreadCountsByProposalIds({
    ...CALLER,
    proposalIds: ['talk-1'],
  })
  return [
    rows.find((row) => row._id === THREAD)?.unreadCount,
    counts['talk-1'] ?? 0,
  ]
}
/** What opening the thread sends. */
const open = () =>
  markNotificationsReadByLinks({
    ...CALLER,
    links: [
      '/admin/proposals/talk-1#messages',
      '/cfp/proposal/talk-1#messages',
    ],
  })

beforeEach(() => {
  h.patched = []
  h.docs = [
    { _id: 'conf-1', _type: 'conference', organization: ref('o-1') },
    // Another edition of the same organization, and another organization.
    {
      _id: 'conf-0',
      _type: 'conference',
      organization: ref('o-1'),
      organizers: [ref('org-1'), ref('org-2')],
    },
    {
      _id: 'conf-x',
      _type: 'conference',
      organization: ref('o-x'),
      organizers: [ref('speaker-1')],
    },
    { _id: 'talk-1', _type: 'talk', title: 'A talk', status: 'withdrawn' },
    {
      _id: THREAD,
      _type: 'conversation',
      conversationType: 'proposal',
      conference: ref('conf-1'),
      proposal: ref('talk-1'),
      createdAt: '2027-01-01T10:00:00Z',
      lastMessageAt: '2027-01-15T10:00:00Z',
    },
    {
      _id: 'message.withdrawn.talk-1',
      _type: 'message',
      conversation: ref(THREAD),
      body: 'Withdrawn: Cannot travel',
      createdAt: '2027-01-15T10:00:00Z',
    },
  ]
})

describe('the unread mark after a withdrawal through the API', () => {
  it('marks the thread, and opening the thread reads the item', async () => {
    h.docs.push(item('n-1'))
    expect(await unread()).toEqual([1, 1])
    expect(await open()).toBe(1)
    expect(h.patched).toEqual(['n-1'])
  })

  it('adds up with later messages in the thread', async () => {
    h.docs.push(
      item('n-1'),
      item('n-2', 'withdraw', {
        notificationType: 'message_received',
        link: '/admin/proposals/talk-1#messages',
        count: 2,
      }),
    )
    expect(await unread()).toEqual([3, 3])
  })

  it('counts once when an organizer withdrew their own talk on the site', async () => {
    // The site then writes both items.
    h.docs.push(
      item('n-1', 'withdraw', { actor: ref('org-2') }),
      item('n-2', 'withdraw', {
        actor: ref('org-2'),
        notificationType: 'message_received',
        link: '/admin/proposals/talk-1#messages',
        count: 1,
      }),
    )
    expect(await unread()).toEqual([1, 1])
  })

  it.each<[string, Record<string, unknown>]>([
    ['a confirmation', item('n-1', 'confirm')],
    ['a new proposal', item('n-1', 'submit')],
    [
      'another type',
      item('n-1', 'withdraw', { notificationType: 'proposal_submitted' }),
    ],
    ['another organizer', item('n-1', 'withdraw', { recipient: ref('org-2') })],
    [
      'another conference',
      item('n-1', 'withdraw', { conference: ref('conf-2') }),
    ],
    [
      'another talk',
      item('n-1', 'withdraw', {
        link: '/admin/proposals/talk-2',
        relatedProposal: ref('talk-2'),
      }),
    ],
    [
      "a speaker's own status item",
      item('n-1', 'withdraw', { link: '/cfp/proposal/talk-1' }),
    ],
    [
      'a read item',
      item('n-1', 'withdraw', { readAt: '2027-01-15T11:00:00Z' }),
    ],
  ])('ignores the item of %s', async (_, doc) => {
    // So that only the item itself decides for the other talk.
    h.docs.push(doc, { _id: 'message.withdrawn.talk-2', _type: 'message' })
    expect(await unread()).toEqual([0, 0])
    expect(await open()).toBe(0)
  })

  it('ignores the item while the thread has no withdrawal message', async () => {
    h.docs = h.docs.filter((doc) => doc._type !== 'message')
    h.docs.push(item('n-1'))
    expect(await unread()).toEqual([0, 0])
    expect(await open()).toBe(0)
  })
})
