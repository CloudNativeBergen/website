import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  fetch: vi.fn(),
  getAudience: vi.fn(),
  add: vi.fn(),
  remove: vi.fn(),
}))
vi.mock('@/lib/sanity/client', () => ({
  clientWrite: {},
  clientReadCached: {},
  clientReadUncached: { fetch: h.fetch },
}))
vi.mock('@/lib/email/audience', () => ({
  getOrCreateConferenceAudience: h.getAudience,
  addSpeakerToAudience: h.add,
  removeSpeakerFromAudience: h.remove,
  ListTruncatedError: class extends Error {},
}))

import type { ProposalStatusChangeEvent } from '@/lib/events/types'
import { Action, Status } from '@/lib/proposal/types'
import { handleAudienceUpdate } from './audienceUpdate'

const conference = { _id: 'conf-1', title: 'Conf' }
const ada = { _id: 'sp-ada', name: 'Ada', email: 'ada@example.com' }
const bo = { _id: 'sp-bo', name: 'Bo', email: 'bo@example.com' }

const run = async (
  action: Action,
  previousStatus: Status,
  newStatus: Status,
) => {
  const done = handleAudienceUpdate({
    eventType: 'proposal.status.changed',
    proposal: { _id: 'talk-1' },
    previousStatus,
    newStatus,
    action,
    conference,
    speakers: [ada, bo],
  } as unknown as ProposalStatusChangeEvent)
  await vi.runAllTimersAsync()
  await done
}
const withdraw = () => run(Action.withdraw, Status.confirmed, Status.withdrawn)
const removed = () => h.remove.mock.calls.map(([, , email]) => email)

describe('handleAudienceUpdate', () => {
  let errorLog: ReturnType<typeof vi.spyOn>
  beforeEach(() => {
    vi.resetAllMocks()
    vi.useFakeTimers()
    vi.spyOn(console, 'log').mockImplementation(() => {})
    errorLog = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.fetch.mockResolvedValue([])
    h.getAudience.mockResolvedValue({ audienceId: 'aud-1', client: {} })
    h.add.mockResolvedValue({ success: true })
    h.remove.mockResolvedValue({ success: true })
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it.each([
    [Action.withdraw, Status.withdrawn],
    [Action.cancel, Status.canceled],
    [Action.reject, Status.rejected],
  ])('%s of a confirmed talk removes its speakers', async (action, status) => {
    await run(action, Status.confirmed, status)
    expect(removed()).toEqual([ada.email, bo.email])
  })

  it('keeps a speaker who has another confirmed talk', async () => {
    h.fetch.mockResolvedValue([
      { speakers: [{ id: ada._id, email: 'new-address@example.com' }] },
    ])
    await withdraw()
    expect(removed()).toEqual([bo.email])
  })

  it('keeps an address that another profile has a confirmed talk with', async () => {
    h.fetch.mockResolvedValue([
      { speakers: [{ id: 'sp-ada-2', email: ' Ada@Example.com ' }] },
    ])
    await withdraw()
    expect(removed()).toEqual([bo.email])
  })

  it('does not call Resend when everybody stays', async () => {
    h.fetch.mockResolvedValue([{ speakers: [{ id: ada._id }, { id: bo._id }] }])
    await withdraw()
    expect(h.getAudience).not.toHaveBeenCalled()
  })

  it('removes nobody and logs once when the lookup fails', async () => {
    h.fetch.mockRejectedValue(new Error('down'))
    await withdraw()
    expect(h.getAudience).not.toHaveBeenCalled()
    expect(h.remove).not.toHaveBeenCalled()
    expect(errorLog).toHaveBeenCalledTimes(1)
  })

  it('looks up other published talks of this conference, uncached', async () => {
    await withdraw()
    const [query, params, options] = h.fetch.mock.calls[0]
    expect(query).toContain('conference._ref == $conferenceId && (')
    expect(query).toContain('status == "confirmed"')
    expect(query).toContain('_id != $talkId')
    expect(query).toContain('!(_id in path("drafts.**"))')
    expect(query).toContain('!(_id in path("versions.**"))')
    expect(params).toEqual({ conferenceId: 'conf-1', talkId: 'talk-1' })
    expect(options).toEqual({ cache: 'no-store' })
  })

  it('adds every speaker of a newly confirmed talk without a lookup', async () => {
    await run(Action.confirm, Status.accepted, Status.confirmed)
    expect(h.add).toHaveBeenCalledTimes(2)
    expect(h.fetch).not.toHaveBeenCalled()
  })

  it('ignores a change that never touches confirmed', async () => {
    await run(Action.withdraw, Status.accepted, Status.withdrawn)
    expect(h.fetch).not.toHaveBeenCalled()
    expect(h.getAudience).not.toHaveBeenCalled()
  })
})
