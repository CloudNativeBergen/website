/**
 * @vitest-environment node
 */
const h = vi.hoisted(() => ({
  resolveEmailSender: vi.fn(),
  fetch: vi.fn(),
  rolloutFlags: vi.fn(),
  merge: vi.fn(),
}))

vi.mock('@/lib/email/config', () => ({
  resolveEmailSender: h.resolveEmailSender,
  retryWithBackoff: async (fn: () => unknown) => await fn(),
  delay: async () => {},
  isRateLimitError: () => false,
  EMAIL_CONFIG: { RATE_LIMIT_DELAY: 0, MAX_RETRIES: 3 },
}))
vi.mock('@/lib/conference/konf-api', () => ({
  rolloutFlags: h.rolloutFlags,
  mergeKonfApiConference: h.merge,
}))
vi.mock('@/lib/sanity/client', () => ({
  clientReadUncached: { fetch: h.fetch },
}))

import { describe, it, expect, vi } from 'vitest'
import { fakeAccount } from '../../../__tests__/lib/email/fakeResendAccount'
import { removeFromSpeakerAudiences } from './audience-erasure'

describe('removeFromSpeakerAudiences (#1715)', () => {
  it('removes an unsubscribed address from every speaker audience of the org', async () => {
    const account = fakeAccount()
    h.resolveEmailSender.mockResolvedValue({ client: account.client })
    h.fetch.mockResolvedValue([{ _id: 'c1', title: 'Alpha' }])
    const { data } = await account.create({ name: 'Alpha Speakers [c1]' })
    account.fillWith(data.id, ['keep@a.test', 'Gone@a.test'], ['Gone@a.test'])

    const failures = await removeFromSpeakerAudiences(['gone@a.test'], 'org-1')

    expect(failures).toEqual([])
    expect(h.fetch.mock.calls[0][1]).toEqual({ orgId: 'org-1' })
    expect(account.contactsIn(data.id)).toEqual(['keep@a.test'])
  })

  it('removes every address at every organization when no org is given (#2374)', async () => {
    const account = fakeAccount()
    h.resolveEmailSender.mockResolvedValue({ client: account.client })
    h.fetch.mockReset().mockResolvedValue([
      { _id: 'c1', title: 'Alpha' },
      { _id: 'c2', title: 'Beta' },
    ])
    const c1 = (await account.create({ name: 'Alpha Speakers [c1]' })).data.id
    const c2 = (await account.create({ name: 'Beta Speakers [c2]' })).data.id
    account.fillWith(c1, ['keep@a.test', 'old@a.test'], ['old@a.test'])
    account.fillWith(c2, ['new@a.test', 'old@a.test'], ['new@a.test'])

    expect(
      await removeFromSpeakerAudiences(['new@a.test', 'old@a.test'], null),
    ).toEqual([])

    expect(h.fetch.mock.calls[0][0]).not.toContain('$orgId')
    expect(account.contactsIn(c1)).toEqual(['keep@a.test'])
    expect(account.contactsIn(c2)).toEqual([])
  })

  it('still removes the other addresses when one removal fails', async () => {
    const account = fakeAccount()
    h.resolveEmailSender.mockResolvedValue({ client: account.client })
    h.fetch.mockResolvedValue([{ _id: 'c1', title: 'Alpha' }])
    const { data } = await account.create({ name: 'Alpha Speakers [c1]' })
    account.fillWith(data.id, ['a@a.test', 'b@a.test'])
    account.contactsRemove.mockResolvedValueOnce({
      data: null,
      error: { message: 'down' },
    })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    const failures = await removeFromSpeakerAudiences(
      ['a@a.test', 'b@a.test'],
      'org-1',
    )

    expect(failures).toEqual(['c1: Failed to remove contact: down'])
    expect(account.contactsIn(data.id)).toEqual(['a@a.test'])
    vi.restoreAllMocks()
  })

  it('D1 cannot change which audiences an erasure empties (#1997)', async () => {
    const account = fakeAccount()
    h.resolveEmailSender.mockResolvedValue({ client: account.client })
    h.rolloutFlags.mockResolvedValue({ apiRead: true })
    h.merge.mockImplementation(async (_host: string, c: object) => ({
      ...c,
      title: 'Renamed in D1',
      startDate: '2099-01-01',
      endDate: '2099-01-02',
    }))
    h.fetch.mockResolvedValue([
      {
        _id: 'c1',
        title: 'Alpha',
        domains: ['alpha.test'],
        organization: { _ref: 'org-1' },
      },
    ])
    const { data } = await account.create({ name: 'Alpha Speakers [c1]' })
    account.fillWith(data.id, ['keep@a.test', 'gone@a.test'], ['gone@a.test'])

    expect(await removeFromSpeakerAudiences(['gone@a.test'], 'org-1')).toEqual(
      [],
    )
    expect(h.merge).toHaveBeenCalled()
    // Matched on the `[c1]` key, not the D1 title: same audience emptied.
    expect(account.contactsIn(data.id)).toEqual(['keep@a.test'])
  })

  it('logs a failed removal without the address', async () => {
    h.rolloutFlags.mockResolvedValue({ apiRead: false })
    h.resolveEmailSender.mockRejectedValue(new Error('no gone@a.test today'))
    h.fetch.mockResolvedValue([{ _id: 'c1', title: 'Alpha' }])
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const failures = await removeFromSpeakerAudiences(['gone@a.test'], 'org-1')

    expect(failures).toHaveLength(1)
    expect(warn).toHaveBeenCalledWith(expect.any(String), {
      conferenceId: 'c1',
      reason: 'no <address> today',
    })
    vi.restoreAllMocks()
  })
})
