/**
 * @vitest-environment node
 *
 * A workshop stored without a capacity has 30 seats for sign-up and waitlist.
 * The public card must say so too, not "NaN spots available". The query is
 * evaluated by `groq-js`, so this checks what it returns.
 */
import { describe, it, expect, vi } from 'vitest'
import { parse, evaluate } from 'groq-js'

const fetchMock = vi.fn()
vi.mock('@/lib/sanity/client', () => ({
  clientReadUncached: { fetch: (...a: unknown[]) => fetchMock(...a) },
  clientWrite: {},
}))

import { getWorkshops } from './sanity'
import { getCapacityStatusMessage } from '@/lib/workshop/capacity'
import type { ProposalWithWorkshopData } from '@/lib/workshop/types'

const ref = (id: string) => ({ _type: 'reference', _ref: id })
const talk = (id: string, capacity?: number) => ({
  _id: id,
  _type: 'talk',
  title: id,
  format: 'workshop_120',
  status: 'confirmed',
  conference: ref('conf-A'),
  speakers: [],
  ...(capacity !== undefined && { capacity }),
})
const dataset = [
  { _id: 'conf-A', _type: 'conference', startDate: '2026-10-01' },
  talk('ws-none'),
  talk('ws-12', 12),
  {
    _id: 'signup-1',
    _type: 'workshopSignup',
    status: 'confirmed',
    workshop: ref('ws-none'),
  },
]

describe('getWorkshops capacity', () => {
  it('is 30 when none is stored, and the stored number otherwise', async () => {
    fetchMock.mockImplementation(
      async (query: string, params: Record<string, unknown> = {}) =>
        await (await evaluate(parse(query), { dataset, params })).get(),
    )
    const { workshops } = await getWorkshops({ conferenceId: 'conf-A' })
    const messages = Object.fromEntries(
      (workshops as ProposalWithWorkshopData[]).map((w) => [
        w._id,
        getCapacityStatusMessage(w.capacity, w.signups),
      ]),
    )
    expect(messages).toEqual({
      'ws-none': '29 spots available',
      'ws-12': '12 spots available',
    })
  })
})
