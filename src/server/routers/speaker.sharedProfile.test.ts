/**
 * @vitest-environment node
 *
 * A speaker who also belongs to another organization: an organizer may record
 * their photo and social-tag opt-outs but not edit the profile. The real
 * router and ownership guard over the versioned store.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { VersionedSanityStore } from '../../../__tests__/helpers/versionedSanityStore'

const h = vi.hoisted(() => ({ store: null as null | VersionedSanityStore }))
vi.mock('server-only', () => ({}))
vi.mock('@/lib/sanity/client', async () => {
  const { createVersionedSanityStore } =
    await import('../../../__tests__/helpers/versionedSanityStore')
  h.store = createVersionedSanityStore()
  return { ...h.store.clients, clientRead: h.store.clients.clientReadUncached }
})
vi.mock('next/cache', () => ({
  cacheLife: vi.fn(),
  cacheTag: vi.fn(),
  updateTag: vi.fn(),
  revalidateTag: vi.fn(),
}))
vi.mock('@/lib/conference/sanity', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getConferenceForCurrentDomain: async () => ({
    conference: { _id: 'conf-A', organization: ref('org-A') },
    domain: 'a.test',
    error: null,
  }),
}))

import type { Context } from '@/server/trpc'
import { speakerRouter } from './speaker'

function ref(id: string) {
  return { _type: 'reference', _ref: id }
}
const speaker = (id: string, ...orgs: string[]) => ({
  _id: id,
  _type: 'speaker',
  name: id,
  email: `${id}@example.com`,
  organizations: orgs.map(ref),
})

beforeEach(() => {
  vi.restoreAllMocks()
  h.store!.reset([
    { _id: 'org-A', _type: 'organization', name: 'A' },
    { _id: 'org-B', _type: 'organization', name: 'B' },
    { _id: 'conf-A', _type: 'conference', organization: ref('org-A') },
    speaker('admin-1', 'org-A'),
    speaker('sp-own', 'org-A'),
    speaker('sp-shared', 'org-A', 'org-B'),
    speaker('sp-foreign', 'org-B'),
  ])
})

function caller(id: string, organizer = false) {
  const s = {
    _id: id,
    name: id,
    isOrganizer: organizer,
    organizerOrgIds: organizer ? ['org-A'] : [],
  }
  return speakerRouter.createCaller({
    session: { speaker: s, user: { name: id } },
    speaker: s,
  } as unknown as Context)
}
const admin = () => caller('admin-1', true).admin
const doc = (id: string) => h.store!.doc(id) as Record<string, unknown>

describe('speaker.admin.update on a shared speaker', () => {
  it.each([
    { name: 'New' },
    { title: 'New' },
    { bio: 'New' },
    { bio: null },
    { image: 'image-abc-10x10-png' },
    { links: ['https://example.com'] },
    { consent: { publicProfile: { granted: true } } },
    { flags: [] },
    { gender: null },
    { country: 'Norway' },
    { slug: 'new' },
    { company: 'New' },
    { messagingEmailDefault: false },
    { name: 'New', socialTagOptOut: true },
  ])('refuses %j and writes nothing', async (data) => {
    const before = { ...doc('sp-shared') }
    await expect(
      admin().update({ id: 'sp-shared', data }),
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining(
        'also connected to another organization',
      ),
    })
    expect(doc('sp-shared')).toEqual(before)
  })

  it('records the opt-outs', async () => {
    await admin().update({
      id: 'sp-shared',
      data: { socialTagOptOut: true, talkPhotosOptOut: true },
    })
    expect(doc('sp-shared')).toMatchObject({
      name: 'sp-shared',
      socialTagOptOut: true,
      talkPhotosOptOut: true,
    })
  })

  it.each([{ socialTagOptOut: true }, { talkPhotosOptOut: true }, {}])(
    'refuses %j for a speaker of another organization only',
    async (data) => {
      const before = { ...doc('sp-foreign') }
      await expect(
        admin().update({ id: 'sp-foreign', data }),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' })
      expect(doc('sp-foreign')).toEqual(before)
    },
  )

  it('leaves a speaker held alone editable', async () => {
    await admin().update({ id: 'sp-own', data: { name: 'New' } })
    expect(doc('sp-own').name).toBe('New')
  })

  it('leaves the speaker able to edit their own profile', async () => {
    await caller('sp-shared').update({ name: 'New' })
    expect(doc('sp-shared').name).toBe('New')
  })

  it('refuses when the check cannot be made', async () => {
    const client = h.store!.clients.clientReadUncached as {
      fetch: (query: string, params?: unknown) => Promise<unknown>
    }
    const fetch = client.fetch.bind(client)
    vi.spyOn(client, 'fetch').mockImplementation(async (query, params) => {
      if (query.includes('references($speakerId)')) throw new Error('down')
      return fetch(query, params)
    })
    await expect(
      admin().update({ id: 'sp-own', data: { name: 'New' } }),
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining('Could not verify'),
    })
    expect(doc('sp-own').name).toBe('sp-own')
  })

  it.each(['references($speakerId)', 'count(*[(references($id)'])(
    'profileLock errors, not locks, when the %s read fails',
    async (broken) => {
      const client = h.store!.clients.clientReadUncached as {
        fetch: (query: string, params?: unknown) => Promise<unknown>
      }
      const fetch = client.fetch.bind(client)
      vi.spyOn(client, 'fetch').mockImplementation(async (query, params) => {
        if (query.includes(broken)) throw new Error('down')
        return fetch(query, params)
      })
      await expect(admin().profileLock({ id: 'sp-own' })).rejects.toMatchObject(
        { message: expect.stringContaining('Could not verify') },
      )
    },
  )

  it('profileLock reports which speakers are locked', async () => {
    expect(await admin().profileLock({ id: 'sp-shared' })).toEqual({
      locked: true,
    })
    expect(await admin().profileLock({ id: 'sp-own' })).toEqual({
      locked: false,
    })
  })
})
