/**
 * @vitest-environment node
 *
 * An opt-out follows a speaker to a new address (#2384). The audience is the
 * shared fake Resend account and the profiles are an in-memory Sanity dataset
 * that runs the real query, so every assertion is on who is in the audience
 * afterwards, and with which status.
 */
const h = vi.hoisted(() => ({
  resolveEmailSender: vi.fn(),
  fetch: vi.fn(),
}))

vi.mock('@/lib/email/config', () => ({
  resolveEmailSender: h.resolveEmailSender,
  retryWithBackoff: async (fn: () => unknown) => await fn(),
  delay: async () => {},
  isRateLimitError: () => false,
  EMAIL_CONFIG: { RATE_LIMIT_DELAY: 0, MAX_RETRIES: 3 },
}))
vi.mock('@/lib/sanity/client', () => ({
  clientReadUncached: { fetch: h.fetch },
}))

import { inspect } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Conference } from '@/lib/conference/types'
import {
  addSpeakerToAudience,
  removeContactFromAudience,
  syncConferenceAudience,
} from '@/lib/email/audience'
import { runGroq } from '../../helpers/sanityStore'
import { fakeAccount, type FakeAccount } from './fakeResendAccount'

const conference = { _id: 'conf-a', title: 'Alpha' } as Conference
const OLD = 'ada@old.test'
const NEW = 'ada@new.test'

interface Profile {
  _id: string
  name: string
  email: string
  [field: string]: unknown
}
const profile = (_id: string, email: string, more: object = {}): Profile => ({
  _id,
  _type: 'speaker',
  name: 'A Speaker',
  email,
  ...more,
})
const moved = (more: object = {}) =>
  profile('sp-ada', NEW, { knownEmails: [OLD, NEW], ...more })

let account: FakeAccount
let audienceId: string
let profiles: Profile[]
let errorLog: ReturnType<typeof vi.spyOn>
let warnLog: ReturnType<typeof vi.spyOn>

beforeEach(async () => {
  vi.clearAllMocks()
  errorLog = vi.spyOn(console, 'error').mockImplementation(() => {})
  warnLog = vi.spyOn(console, 'warn').mockImplementation(() => {})
  account = fakeAccount()
  h.resolveEmailSender.mockResolvedValue({ client: account.client })
  h.fetch.mockImplementation((query, params) =>
    runGroq(profiles, query, params),
  )
  audienceId = (await account.create({ name: 'Alpha Speakers [conf-a]' })).data
    .id
  account.fillWith(audienceId, [OLD], [OLD])
  profiles = [moved()]
})
afterEach(() => vi.restoreAllMocks())

const sync = (speakers: Profile[] = profiles) =>
  syncConferenceAudience(conference, speakers as never)
const add = (speaker: Profile = profiles[0]) =>
  addSpeakerToAudience(account.client, audienceId, speaker as never)

/** Address to `unsubscribed`, for everybody in the audience. */
const statuses = async () => {
  const { data } = await account.client.contacts.list({
    audienceId,
    limit: 100,
  })
  return Object.fromEntries(
    data!.data.map((c) => [c.email, c.unsubscribed ?? false]),
  )
}

describe.each([
  ['the sync', () => sync()],
  ['adding one speaker', () => add()],
])('%s', (_, run) => {
  it('adds the new address as unsubscribed', async () => {
    expect((await run()).success).toBe(true)
    expect(await statuses()).toEqual({ [OLD]: true, [NEW]: true })
  })

  it('compares addresses without case and spaces, and skips empty entries', async () => {
    account.fillWith(audienceId, [' Ada@Old.Test '], [' Ada@Old.Test '])
    profiles = [moved({ knownEmails: [null, 'ADA@old.test', NEW] })]

    expect((await run()).success).toBe(true)
    expect(await statuses()).toEqual({ ' Ada@Old.Test ': true, [NEW]: true })
  })

  it('subscribes a speaker whose old address is still subscribed', async () => {
    account.fillWith(audienceId, [OLD, 'x@a.test'], ['x@a.test'])

    await run()
    expect((await statuses())[NEW]).toBe(false)
  })

  it('leaves somebody who subscribed again at the new address subscribed', async () => {
    account.fillWith(audienceId, [OLD, NEW], [OLD])

    await run()
    await run()
    expect(await statuses()).toEqual({ [OLD]: true, [NEW]: false })
    // The fake refuses a second create. Resend does not promise that.
    expect(account.contactsCreate).not.toHaveBeenCalledWith(
      expect.objectContaining({ unsubscribed: true }),
    )
  })

  it('does not follow an address an organizer granted', async () => {
    profiles = [moved({ ticketEmailGrants: [{ email: ' Ada@OLD.test' }] })]

    await run()
    expect(await statuses()).toEqual({ [OLD]: true, [NEW]: false })
  })

  it.each([
    ['display address', { email: 'Ada@Old.test' }],
    ['sign-in address', { knownEmails: [OLD] }],
  ])(
    'does not follow an address that is the %s of another profile',
    async (_, other) => {
      const both = [moved(), profile('sp-bo', 'bo@a.test', other)]
      profiles = both

      await run()
      expect((await statuses())[NEW]).toBe(false)
      expect(warnLog).toHaveBeenCalledWith(expect.any(String), {
        speakerId: 'sp-ada',
      })
    },
  )

  it('follows an address that another profile only has as a grant', async () => {
    profiles = [
      moved(),
      profile('sp-bo', 'bo@a.test', {
        knownEmails: [OLD],
        ticketEmailGrants: [{ email: OLD }],
      }),
    ]

    await run()
    expect((await statuses())[NEW]).toBe(true)
  })

  it('does not count the draft of the same profile as another person', async () => {
    profiles = [moved(), { ...moved(), _id: 'drafts.sp-ada' }]

    await run()
    expect((await statuses())[NEW]).toBe(true)
  })

  it('adds nobody when the lookup fails, and logs no address', async () => {
    h.fetch.mockRejectedValue(new Error(`Sanity is down for ${OLD}`))

    expect((await run()).success).toBe(false)
    expect(await statuses()).toEqual({ [OLD]: true })
    expect(errorLog).toHaveBeenCalled()
    expect(inspect(errorLog.mock.calls, { depth: 9 })).not.toContain('@old')
  })

  it('does not add a speaker whose profile is not found', async () => {
    const [speaker] = profiles
    profiles = []

    const result = await (_ === 'the sync' ? sync([speaker]) : add(speaker))
    expect(result.success).toBe(false)
    expect(await statuses()).toEqual({ [OLD]: true })
  })
})

describe('adding one speaker', () => {
  it.each([
    ['fails', () => account.breakContactsList('Resend 500')],
    ['is not complete', () => account.breakContactCursor()],
  ])('adds nobody when the contact list %s', async (_, breakList) => {
    account.fill(audienceId, 150)
    breakList()

    expect((await add()).success).toBe(false)
    expect(account.contactsIn(audienceId)).not.toContain(NEW)
  })

  it('finds an opt-out past the first page', async () => {
    const many = Array.from({ length: 150 }, (_, i) => `s-${i}@a.test`)
    account.fillWith(audienceId, [...many, OLD], [OLD])

    await add()
    expect(account.contactsCreate.mock.calls[0][0]).toMatchObject({
      email: NEW,
      unsubscribed: true,
    })
  })
})

describe('the sync', () => {
  const cy = profile('sp-cy', 'cy@a.test')

  it('still handles the others when one speaker cannot be checked', async () => {
    account.fillWith(audienceId, [OLD, 'gone@a.test'], [OLD])
    profiles = [cy]

    expect((await sync([moved(), cy])).success).toBe(false)
    expect(await statuses()).toEqual({ [OLD]: true, 'cy@a.test': false })
  })

  it('reads the list and the profiles once, however many are added', async () => {
    profiles = [moved(), cy, profile('sp-di', 'di@a.test')]

    await sync()
    expect(await statuses()).toEqual({
      [OLD]: true,
      [NEW]: true,
      'cy@a.test': false,
      'di@a.test': false,
    })
    expect(h.fetch).toHaveBeenCalledTimes(1)
    // The one of the sync and the one of `statuses`.
    expect(account.contactsList).toHaveBeenCalledTimes(2)
  })

  it('needs no profiles when nobody has unsubscribed', async () => {
    account.fillWith(audienceId, [OLD])
    h.fetch.mockRejectedValue(new Error('down'))

    expect((await sync()).success).toBe(true)
    expect(await statuses()).toEqual({ [NEW]: false })
  })

  it.each([
    ['first', (ada: Profile, bo: Profile) => [ada, bo]],
    ['last', (ada: Profile, bo: Profile) => [bo, ada]],
  ])(
    'keeps the opt-out when two profiles have the new address, with theirs %s',
    async (_, order) => {
      profiles = order(moved(), profile('sp-bo', NEW))

      await sync()
      expect((await statuses())[NEW]).toBe(true)
    },
  )

  it('gives the same answer when two run at once', async () => {
    const results = await Promise.all([sync(), sync()])

    expect(results.map((r) => r.success)).toEqual([true, true])
    expect(await statuses()).toEqual({ [OLD]: true, [NEW]: true })
  })

  it('follows the opt-out when the address changes during the run', async () => {
    // Read with an address that the profile has left since, for the opted-out one.
    const before = profile('sp-ada', 'ada@first.test')
    profiles = [profile('sp-ada', OLD, { knownEmails: ['ada@first.test'] })]

    await sync([before])
    expect((await statuses())['ada@first.test']).toBe(true)
  })

  it('leaves both contacts for an erasure to delete', async () => {
    await sync()
    for (const email of [OLD, NEW]) {
      await removeContactFromAudience(account.client, audienceId, email)
    }
    expect(account.contactsIn(audienceId)).toEqual([])
  })
})
