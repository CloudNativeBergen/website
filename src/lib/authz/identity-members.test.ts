/** @vitest-environment node */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ jwt: 'jwt' as string | null }))
vi.mock('next/headers', async (orig) => ({
  ...(await orig<object>()),
  cookies: async () => ({ get: () => undefined }),
}))
vi.mock('@/lib/konf-api/conference-write', async (orig) => ({
  ...(await orig<object>()),
  identityJwt: async () => h.jwt,
  identityToken: async () => h.jwt,
}))
import { orgAuthority, orgMembers } from './identity-members'

const answer = (body: unknown, status = 200) =>
  vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async () => Response.json(body, { status }))

beforeEach(() => {
  h.jwt = 'jwt'
  vi.stubEnv('KONF_API_URL', 'https://gateway.test/graphql')
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('orgMembers (#2101)', () => {
  it('returns the members, asked as the signed-in user', async () => {
    const members = [{ userId: 'u1', name: 'Ada', role: 'owner' }]
    const fetched = answer({ data: { members } })
    expect(await orgMembers('a.example')).toEqual(members)
    const headers = new Headers(fetched.mock.calls[0][1]?.headers)
    expect(headers.get('authorization')).toBe('Bearer jwt')
  })

  it.each([
    ['the gateway refuses', { data: { members: null } }, 200],
    ['the gateway is down', {}, 503],
    ['the gateway reports an error', { errors: [{ message: 'no' }] }, 200],
  ])('is null, never an empty list, when %s', async (_, body, status) => {
    answer(body, status)
    expect(await orgMembers('a.example')).toBeNull()
  })

  it('is null without a Konf session, and asks nothing', async () => {
    h.jwt = null
    const fetched = answer({ data: { members: [] } })
    expect(await orgMembers('a.example')).toBeNull()
    expect(fetched).not.toHaveBeenCalled()
  })
})

it('orgAuthority throws without a request host, so the source is unknown', async () => {
  const fetched = answer({
    data: {
      memberAuthority: { orgId: 'org-A', identitySource: false, role: null },
    },
  })
  await expect(orgAuthority('')).rejects.toThrow('no request host')
  expect(fetched).not.toHaveBeenCalled()
})

it('orgAuthority throws when the answer names no org, so nothing can match it', async () => {
  answer({ data: { memberAuthority: { identitySource: false, role: null } } })
  await expect(orgAuthority('a.example')).rejects.toThrow('no memberAuthority')
})
