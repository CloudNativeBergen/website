/**
 * @vitest-environment node
 *
 * `workshop.admin.sendReminder` (#1334): the organizer's reminder to the
 * workshop ticket holders who have not signed up, with an optional note. The
 * router, its input schema, its organizer waist and the workshops gate run for
 * real; the conference/organization documents and the send itself
 * (`reminder.test.ts`) are the boundaries.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  stubOwnTicketingSecret,
  stubPlatformTicketingAccount,
} from '../../../__tests__/helpers/ticketingSecrets'

const mockGetOrganizationById = vi.fn()
const mockGetConference = vi.fn()

vi.mock('@/lib/organization/sanity', () => ({
  getOrganizationById: (...args: unknown[]) => mockGetOrganizationById(...args),
  getOrganizationRefForCurrentConference: () => null,
}))
vi.mock('@/lib/conference/sanity', () => ({
  getConferenceForCurrentDomain: (...args: unknown[]) =>
    mockGetConference(...args),
}))
vi.mock('@/lib/sanity/client', () => ({
  clientReadUncached: { fetch: vi.fn(async () => null) },
}))

const remind =
  vi.fn<
    (conference: unknown, options: unknown, now: number) => Promise<unknown>
  >()
vi.mock('@/lib/workshop/reminder', () => ({
  sendWorkshopReminder: (conference: unknown, options: unknown, now: number) =>
    remind(conference, options, now),
}))

// THE TENANT the procedure sends for: the real one, unless a test resolves
// another. The waist resolves the organization on its own, so this decides
// nothing it decides.
const resolvedConferenceId = vi.fn<() => Promise<string | null>>(
  async () => null,
)
vi.mock('@/server/trpc', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/server/trpc')>()
  return {
    ...actual,
    resolveConferenceId: async () =>
      (await resolvedConferenceId()) ?? actual.resolveConferenceId(),
  }
})

import { workshopRouter } from './workshop'
import type { Context } from '@/server/trpc'

const ORG_ID = 'org-A'
const CONFERENCE = {
  _id: 'conf-1',
  title: 'CNDN',
  organization: { _ref: ORG_ID, _type: 'reference' },
}

function caller(
  speaker: Record<string, unknown> = {
    _id: 'organizer-1',
    organizerOrgIds: [ORG_ID],
  },
) {
  const session = { speaker, user: { email: 'organizer@example.test' } }
  return workshopRouter.createCaller({
    session,
    speaker,
    user: session.user,
  } as unknown as Context)
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.stubEnv('PLATFORM_ORG_ID', 'org-platform')
  stubPlatformTicketingAccount()
  stubOwnTicketingSecret(ORG_ID)
  mockGetConference.mockResolvedValue({ conference: CONFERENCE, error: null })
  mockGetOrganizationById.mockResolvedValue({
    _id: ORG_ID,
    name: 'Tenant A',
    slug: 'tenant-a',
    plan: 'pro',
  })
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.useRealTimers()
})

describe('workshop.admin.sendReminder', () => {
  it('reminds for the domain conference with the note, and reports the counts and when', async () => {
    vi.setSystemTime(Date.parse('2026-10-10T12:00:00Z'))
    remind.mockResolvedValue({
      kind: 'sent',
      sent: 12,
      failed: 1,
      unconfirmed: 3,
    })

    await expect(
      caller().admin.sendReminder({ note: '  Bring a laptop.  ' }),
    ).resolves.toEqual({
      sent: 12,
      failed: 1,
      unconfirmed: 3,
      sentAt: '2026-10-10T12:00:00.000Z',
    })
    expect(remind).toHaveBeenCalledWith(
      expect.objectContaining({ _id: 'conf-1' }),
      { note: 'Bring a laptop.' },
      Date.parse('2026-10-10T12:00:00Z'),
    )
  })

  it('takes no note at all', async () => {
    remind.mockResolvedValue({
      kind: 'sent',
      sent: 1,
      failed: 0,
      unconfirmed: 0,
    })

    await caller().admin.sendReminder({})

    expect(remind).toHaveBeenCalledWith(
      expect.anything(),
      { note: undefined },
      expect.any(Number),
    )
  })

  it('takes a note of exactly 1,000 characters', async () => {
    remind.mockResolvedValue({
      kind: 'sent',
      sent: 1,
      failed: 0,
      unconfirmed: 0,
    })

    await caller().admin.sendReminder({ note: 'x'.repeat(1000) })

    expect(remind).toHaveBeenCalledWith(
      expect.anything(),
      { note: 'x'.repeat(1000) },
      expect.any(Number),
    )
  })

  it('refuses a note over 1,000 characters before anything is sent', async () => {
    await expect(
      caller().admin.sendReminder({ note: 'x'.repeat(1001) }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    expect(remind).not.toHaveBeenCalled()
  })

  it.each([
    [
      'draft',
      { kind: 'draft' },
      'PRECONDITION_FAILED',
      /is a draft, so nothing was sent\. Take it live/,
    ],
    [
      'draft-unknown',
      { kind: 'draft-unknown' },
      'PRECONDITION_FAILED',
      /could not check whether this edition is live, so nothing was sent/,
    ],
    [
      'portal-unavailable',
      { kind: 'portal-unavailable' },
      'PRECONDITION_FAILED',
      /cannot sign in yet/,
    ],
    [
      'email-unavailable',
      { kind: 'email-unavailable' },
      'PRECONDITION_FAILED',
      /nothing was sent/,
    ],
    [
      'registration-closed',
      { kind: 'registration-closed' },
      'PRECONDITION_FAILED',
      /registration has closed/,
    ],
    [
      'ticketing-unavailable',
      { kind: 'ticketing-unavailable' },
      'PRECONDITION_FAILED',
      /ticket holders could not be read/,
    ],
    [
      'rate-limited',
      { kind: 'rate-limited', retryAfterMs: 30 * 60 * 1000 },
      'TOO_MANY_REQUESTS',
      /reminder went out less than an hour ago\. Try again in 30 minutes/,
    ],
  ])('answers %s as %s', async (_label, outcome, code, message) => {
    remind.mockResolvedValue(outcome)

    await expect(caller().admin.sendReminder({})).rejects.toMatchObject({
      code,
      message: expect.stringMatching(message),
    })
  })

  it('says "1 minute", not "1 minutes", when under a minute is left', async () => {
    remind.mockResolvedValue({ kind: 'rate-limited', retryAfterMs: 20_000 })

    await expect(caller().admin.sendReminder({})).rejects.toMatchObject({
      message: expect.stringMatching(/Try again in 1 minute\.$/),
    })
  })

  it('FORBIDs a tenant without workshops before anything is sent', async () => {
    mockGetOrganizationById.mockResolvedValue({
      _id: ORG_ID,
      name: 'Tenant A',
      slug: 'tenant-a',
      plan: 'community',
    })

    await expect(caller().admin.sendReminder({})).rejects.toMatchObject({
      code: 'FORBIDDEN',
    })
    expect(remind).not.toHaveBeenCalled()
  })

  // The domain moved between the tenant resolution and the document read: the
  // document is another conference's, and nobody of either is mailed.
  it('sends nothing when the conference read is not the resolved tenant', async () => {
    resolvedConferenceId.mockResolvedValueOnce('conf-other')
    remind.mockResolvedValue({
      kind: 'sent',
      sent: 1,
      failed: 0,
      unconfirmed: 0,
    })

    await expect(caller().admin.sendReminder({})).rejects.toMatchObject({
      code: 'NOT_FOUND',
    })
    expect(remind).not.toHaveBeenCalled()
  })

  it('refuses someone who is not an organizer of this conference', async () => {
    await expect(
      caller({
        _id: 'speaker-1',
        organizerOrgIds: [],
      }).admin.sendReminder({}),
    ).rejects.toMatchObject({
      code: expect.stringMatching(/FORBIDDEN|UNAUTHORIZED/),
    })
    expect(remind).not.toHaveBeenCalled()
  })
})
