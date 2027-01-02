import { describe, expect, it } from 'vitest'
import {
  type ApiOrganizerProposal,
  type ApiOrganizerProposalDetail,
  fromApiProposal,
  fromApiProposalDetail,
} from '@/lib/proposal/organizer-api'
import { summarizeReviews } from '@/lib/review/summary'

const conference = { _id: 'conf-1' } as Parameters<typeof fromApiProposal>[1]
const speaker = {
  id: 's1',
  name: 'Ada',
  email: null,
  image: null,
  flags: [],
  hasPreviousAcceptedTalk: true,
}
const api: ApiOrganizerProposal = {
  id: 'p1',
  title: 'Talk',
  status: 'submitted',
  createdAt: '2026-01-01T00:00:00Z',
  format: null,
  level: null,
  language: null,
  audiences: [],
  description: null,
  outline: null,
  prerequisites: null,
  topics: [],
  coSpeakerInvitations: [],
  attachments: [{ key: 'a1', kind: 'file' }],
  reviewStats: { count: 2, content: 4, relevance: 3, speaker: 5, total: 12 },
  reviewedByMe: null,
  speakers: [speaker, { ...speaker, id: 's2', hasPreviousAcceptedTalk: false }],
}
const detail: ApiOrganizerProposalDetail = {
  ...api,
  updatedAt: '2026-01-02T00:00:00Z',
  conferenceId: 'conf-1',
  withdrawnReason: null,
  speakers: [],
  reviews: [
    {
      id: 'r1',
      createdAt: '2026-01-02T00:00:00Z',
      updatedAt: '2026-01-02T00:00:00Z',
      comment: null,
      content: 5,
      relevance: 1,
      speaker: 5,
      reviewer: null,
    },
  ],
}

describe('organizer proposals from the API', () => {
  it('leaves out what the API has no value for', () => {
    const p = fromApiProposal(api, conference)
    for (const field of [
      'format',
      'level',
      'language',
      'outline',
      'prerequisites',
    ])
      expect(p).not.toHaveProperty(field)
    expect(p.speakers?.[0]).not.toHaveProperty('email')
  })

  it('carries the prerequisites', () => {
    const p = fromApiProposal({ ...api, prerequisites: 'Git' }, conference)
    expect(p.prerequisites).toBe('Git')
  })

  it('answers a blank title or name as an empty string', () => {
    const p = fromApiProposal(
      {
        ...api,
        title: null,
        topics: [{ id: 't1', title: null, description: null, color: null }],
        speakers: [{ ...speaker, name: null }],
      },
      conference,
    )
    expect([p.title, p.topics?.[0].title, p.speakers?.[0].name]).toEqual([
      '',
      '',
      '',
    ])
  })

  it('keeps every speaker and whether each has spoken before', () => {
    const p = fromApiProposal(api, conference)
    expect(
      p.speakers?.map((s) => [s._id, s.previousAcceptedTalks?.length]),
    ).toEqual([
      ['s1', 1],
      ['s2', 0],
    ])
  })

  it('counts the reviews in the list summary', () => {
    const p = fromApiProposal(api, conference)
    expect(p.reviews).toBeUndefined()
    expect(summarizeReviews([], p.reviewSummary)).toMatchObject({
      count: 2,
      total: 12,
    })
  })

  it('keeps an unknown reviewedByMe unknown', () => {
    expect(fromApiProposal(api, conference).reviewedByMe).toBeNull()
  })

  it('counts a live review in the detail once', () => {
    const p = fromApiProposalDetail(detail, conference)
    expect(p.reviewSummary).toMatchObject({
      count: 1,
      content: 3,
      relevance: 5,
      speaker: 5,
      total: 13,
    })
  })
})
