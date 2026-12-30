import { inspect } from 'node:util'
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

import { ListTruncatedError as AbstractListTruncatedError } from '@/lib/email/audience'
import type { ProposalStatusChangeEvent } from '@/lib/events/types'
import { Action, Status } from '@/lib/proposal/types'
import type { Speaker } from '@/lib/speaker/types'
import { runGroq } from '../../../../__tests__/helpers/sanityStore'
import {
  handleAudienceUpdate,
  withoutOtherConfirmedTalk,
} from './audienceUpdate'

// The mock above, which takes a message.
const ListTruncatedError =
  AbstractListTruncatedError as unknown as ErrorConstructor
const conference = { _id: 'conf-1', title: 'Conf' }
const ada = { _id: 'sp-ada', name: 'Ada', email: 'ada@example.com' }
const bo = { _id: 'sp-bo', name: 'Bo', email: 'bo@example.com' }

const run = async (
  action: Action,
  previousStatus: Status,
  newStatus: Status,
  speakers: object[] = [ada, bo],
) => {
  const done = handleAudienceUpdate({
    eventType: 'proposal.status.changed',
    proposal: { _id: 'talk-1' },
    previousStatus,
    newStatus,
    action,
    conference,
    speakers,
  } as unknown as ProposalStatusChangeEvent)
  await vi.runAllTimersAsync()
  await done
}
const withdraw = () => run(Action.withdraw, Status.confirmed, Status.withdrawn)
const removed = () => h.remove.mock.calls.map(([, , email]) => email)

describe('handleAudienceUpdate', () => {
  let errorLog: ReturnType<typeof vi.spyOn>
  let infoLog: ReturnType<typeof vi.spyOn>
  let warnLog: ReturnType<typeof vi.spyOn>
  beforeEach(() => {
    vi.resetAllMocks()
    vi.useFakeTimers()
    infoLog = vi.spyOn(console, 'log').mockImplementation(() => {})
    warnLog = vi.spyOn(console, 'warn').mockImplementation(() => {})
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

  describe('the lookup, run on data', () => {
    const talk = (over: object = {}) => ({
      _id: 'talk-2',
      _type: 'talk',
      status: 'confirmed',
      conference: { _ref: 'conf-1' },
      speakers: [{ _ref: ada._id }],
      ...over,
    })
    const profile = (id: string, email?: string | null) => ({
      _id: id,
      _type: 'speaker',
      email,
    })
    const leaving = async (
      dataset: Parameters<typeof runGroq>[0],
      speakers: object[] = [ada, bo],
      remaining: object[] = [],
    ) => {
      h.fetch.mockImplementation(async (query, params) =>
        runGroq(dataset, query, params),
      )
      const result = await withoutOtherConfirmedTalk(
        'conf-1',
        speakers as Speaker[],
        'talk-1',
        remaining as Speaker[],
      )
      return result.map((s) => s._id)
    }

    it('keeps a speaker of another confirmed talk', async () => {
      expect(await leaving([talk()])).toEqual([bo._id])
    })

    it.each([
      ['the talk itself', { _id: 'talk-1' }],
      ['a talk that is not confirmed', { status: 'accepted' }],
      ['a draft', { _id: 'drafts.talk-2' }],
      ['a release copy', { _id: 'versions.r1.talk-2' }],
      ['a talk at another conference', { conference: { _ref: 'conf-2' } }],
      ['a document of another type', { _type: 'review' }],
      ['a talk without speakers', { speakers: undefined }],
    ])('does not count %s', async (_, over) => {
      expect(await leaving([talk(over)])).toEqual([ada._id, bo._id])
    })

    it('matches an address whatever its case and spacing', async () => {
      expect(
        await leaving([
          talk({ speakers: [{ _ref: 'ada-2' }] }),
          profile('ada-2', ' Ada@Example.com '),
        ]),
      ).toEqual([bo._id])
    })

    it.each([undefined, null, '', '  '])(
      'never matches one missing address (%j) with another',
      async (email) => {
        expect(
          await leaving(
            [talk({ speakers: [{ _ref: 'x' }] }), profile('x', email)],
            [{ _id: 'y', email }],
          ),
        ).toEqual(['y'])
      },
    )

    it('counts the speakers still on this talk', async () => {
      expect(
        await leaving(
          [],
          [ada, bo],
          [{ _id: 'ada-2', email: 'ADA@example.com' }],
        ),
      ).toEqual([bo._id])
    })

    it('is not cached', async () => {
      await leaving([])
      expect(h.fetch.mock.calls[0][2]).toEqual({ cache: 'no-store' })
    })
  })

  it.each([
    ['removal', withdraw, h.remove],
    [
      'addition',
      () => run(Action.confirm, Status.accepted, Status.confirmed),
      h.add,
    ],
  ])('logs a failed %s by id and code only', async (_, act, call) => {
    call.mockResolvedValueOnce({
      success: false,
      error: new Error('Failed: ada@localhost', {
        cause: {
          message: 'ada@localhost',
          name: 'validation_error',
          statusCode: 422,
        },
      }),
    })
    call.mockRejectedValueOnce(new Error('Bo bo@localhost'))
    await act()
    const text = inspect([errorLog.mock.calls, infoLog.mock.calls], {
      depth: 9,
    })
    expect(text).toContain(ada._id)
    expect(text).toContain('validation_error')
    expect(text).toContain('422')
    expect(text).toContain(bo._id)
    expect(text).not.toMatch(/localhost|example|Ada|Bo\b/)
  })

  it.each([
    ['done', { success: true }],
    ['rate limited', { success: false, error: new Error('Too many requests') }],
    ['refused', { success: false, error: new ListTruncatedError('Ada') }],
  ])('names nobody when a change is %s', async (_, result) => {
    h.add.mockResolvedValue(result)
    h.remove.mockResolvedValue(result)
    await withdraw()
    await run(Action.confirm, Status.accepted, Status.confirmed)
    const calls = [infoLog, warnLog, errorLog].flatMap((log) => log.mock.calls)
    const text = inspect(calls, { depth: 9 })
    expect(text.split(ada._id)).toHaveLength(3)
    expect(text).not.toMatch(/Ada|Bo\b|example/)
  })

  it.each([
    [{ success: true }, `Removed speaker ${ada._id} from audience`],
    [
      { success: true, skipped: 'unsubscribed' },
      `Kept unsubscribed speaker ${ada._id} in audience`,
    ],
    [
      { success: true, skipped: 'not-found' },
      `Speaker ${ada._id} was not in audience`,
    ],
  ])('logs what a removal did: %j', async (result, line) => {
    h.remove.mockResolvedValue(result)
    await withdraw()
    expect(infoLog).toHaveBeenCalledWith(line)
    expect(inspect(infoLog.mock.calls).split(ada._id)).toHaveLength(2)
  })

  it('names nobody when a speaker has no address', async () => {
    await run(Action.withdraw, Status.confirmed, Status.withdrawn, [
      { ...ada, email: '' },
    ])
    expect(inspect(infoLog.mock.calls)).toContain(ada._id)
    expect(inspect(infoLog.mock.calls)).not.toContain('Ada')
  })

  it('logs an unavailable audience without the provider message', async () => {
    h.getAudience.mockResolvedValue({
      audienceId: '',
      error: new Error('for ada@localhost'),
    })
    await withdraw()
    expect(errorLog).toHaveBeenCalledTimes(1)
    const text = inspect(errorLog.mock.calls)
    expect(text).toContain('conf-1')
    expect(text).not.toContain('localhost')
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
