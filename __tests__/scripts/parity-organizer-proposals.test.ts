/**
 * @vitest-environment node
 *
 * What the comparison of organizer proposals prints (#2079): ids and field
 * names, never a value. Every personal value in the data contains SECRET.
 */
import { expect, it, vi } from 'vitest'
import { runGroq } from '../helpers/sanityStore'
import { ORGANIZER_LIST } from '../../services/cfp/src/data/organizer'

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ cacheLife: vi.fn(), cacheTag: vi.fn() }))

const ref = (_ref: string) => ({ _type: 'reference', _ref })
const conf = (id: string) => ({
  _id: id,
  _type: 'conference',
  title: 'Conf',
  organization: ref('org'),
})
const talk = (id: string, more: object = {}) => ({
  _id: id,
  _type: 'talk',
  _createdAt: '2026-01-01T00:00:00Z',
  conference: ref('conf-a'),
  status: 'submitted',
  title: 'SECRET title',
  outline: 'SECRET outline',
  speakers: [{ _key: 'k', ...ref('sp-1') }],
  ...more,
})
const DOCS = [
  { _id: 'org', _type: 'organization' },
  conf('conf-a'),
  conf('conf-b'),
  talk('talk-same'),
  talk('talk-differs', { prerequisites: 'SECRET prerequisites' }),
  {
    _id: 'sp-1',
    _type: 'speaker',
    name: 'SECRET name',
    email: 'SECRET@example.com',
  },
]

vi.mock('@/lib/sanity/client', () => {
  const fetch = async (q: string, p: Record<string, unknown> = {}) => {
    if (p.conferenceId === 'conf-b') throw new Error('SECRET in a message')
    const got = await runGroq(DOCS as never, q, p)
    if (q !== ORGANIZER_LIST) return got
    // The API's read: one row has other values.
    return (got as Record<string, unknown>[]).map((r) =>
      r._id === 'talk-differs'
        ? {
            ...r,
            prerequisites: null,
            speakers: [{ _id: 'sp-1', name: 'SECRET name', email: 'SECRET2' }],
          }
        : r,
    )
  }
  const client = { fetch }
  return {
    clientRead: client,
    clientReadCached: client,
    clientReadUncached: client,
    clientWrite: {},
  }
})

it('prints ids and field names, never a value', async () => {
  const printed: string[] = []
  for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const)
    vi.spyOn(console, m).mockImplementation((...a) => {
      printed.push(a.map(String).join(' '))
    })
  const argv = process.argv
  process.argv = ['node', 'parity', '--list-only']
  const code = await new Promise((done) => {
    vi.spyOn(process, 'exit').mockImplementation(((c: number) =>
      done(c)) as never)
    void import('../../scripts/parity-organizer-proposals')
  })
  process.argv = argv

  const text = printed.join('\n')
  // Only the changed row differs: a null prerequisites equals an absent one.
  expect(printed.filter((l) => l.includes('DIFF '))).toEqual([
    '  DIFF list talk-differs: prerequisites, speakers[].email',
  ])
  expect(text).toContain('conf-b: FAILED: Error')
  expect(text).not.toContain('SECRET')
  expect(code).toBe(2)
})
