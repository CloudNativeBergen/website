/**
 * @vitest-environment node
 *
 * `workshop.list` needs no sign-in: it returns the fields the public page
 * shows and nothing else a talk, its speakers or its conference hold.
 */
import { expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ getWorkshops: vi.fn() }))
vi.mock('@/lib/proposal/server', () => ({ getWorkshops: h.getWorkshops }))
vi.mock('@/lib/conference/sanity', () => ({
  getConferenceForCurrentDomain: async () => ({
    conference: { _id: 'conf-a', organization: { _ref: 'org-a' } },
    domain: 'conf-a.example',
    error: null,
  }),
}))

import { workshopRouter } from './workshop'
import type { Context } from '@/server/trpc'

const shown = {
  _id: 'workshop-1',
  title: 'Hands-on',
  description: [{ _type: 'block', _key: 'b', children: [] }],
  format: 'workshop_120',
  capacity: 30,
  signups: 4,
  available: 26,
  waitlistCount: 0,
  date: '2026-10-26',
  startTime: '09:00',
  endTime: '11:00',
  room: 'Main',
  scheduleInfo: {
    date: '2026-10-26',
    timeSlot: { startTime: '09:00', endTime: '11:00' },
    room: 'Main',
  },
}
const speaker = {
  _id: 'speaker-1',
  name: 'Sam',
  title: 'Engineer',
  slug: 'sam',
  image: 'https://cdn.sanity.io/images/p/d/a-1x1.png',
}
const topic = { _id: 'topic-1', title: 'Security', color: '#000000' }

it('gives a visitor the fields the page shows and no others', async () => {
  h.getWorkshops.mockResolvedValue({
    workshopsError: null,
    workshops: [
      {
        ...shown,
        _rev: 'private',
        outline: 'private',
        reviewSummary: { count: 1 },
        coSpeakerInvitations: [{ invitedEmail: 'private@example.test' }],
        issuedSpeakerTickets: [{ email: 'private@example.test' }],
        conference: { _id: 'conf-a', cfpEmail: 'private@example.test' },
        speakers: [
          {
            ...speaker,
            email: 'private@example.test',
            providers: ['private'],
            flags: ['private'],
          },
          null,
        ],
        topics: [{ ...topic, description: 'private' }, null],
      },
      { ...shown, _id: 'workshop-2', speakers: null, topics: null },
    ],
  })

  const answer = await workshopRouter
    .createCaller({} as unknown as Context)
    .list({})

  expect(answer.data).toEqual([
    { ...shown, speakers: [speaker], topics: [topic] },
    { ...shown, _id: 'workshop-2', speakers: [], topics: [] },
  ])
  expect(JSON.stringify(answer)).not.toContain('private')
})
