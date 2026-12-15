/**
 * @vitest-environment node
 *
 * Upload into an album (#2263): an unknown or foreign album is refused with
 * the same 404 before any file is stored. It never falls back to unfiled.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  createGalleryImage: vi.fn(),
  getGalleryFolderTenant: vi.fn(),
}))
vi.mock('@/lib/auth', () => ({
  getAuthSession: async () => ({ speaker: { _id: 'org-1' } }),
}))
vi.mock('@/lib/authz/organizer', () => ({
  isOrganizerForCurrentOrg: async () => true,
}))
vi.mock('@/lib/conference/sanity', () => ({
  getConferenceForCurrentDomain: async () => ({
    conference: { _id: 'conf-1', title: 'CND' },
  }),
}))
vi.mock('@/lib/conference/guard', () => ({ isUnknownHost: () => false }))
vi.mock('@/server/tenancy', () => ({
  requireSpeakersInCurrentOrg: async () => undefined,
}))
vi.mock('@/lib/gallery/sanity', () => ({
  createGalleryImage: h.createGalleryImage,
}))
vi.mock('@/lib/gallery/folders', () => ({
  getGalleryFolderTenant: h.getGalleryFolderTenant,
}))

import { POST } from './route'

function upload(metadata: Record<string, unknown>) {
  const form = new FormData()
  form.append('files', new File(['x'], 'a.jpg', { type: 'image/jpeg' }))
  form.append(
    'metadata',
    JSON.stringify({ photographer: 'P', location: 'L', ...metadata }),
  )
  return POST(
    new Request('http://localhost/api/admin/gallery/upload', {
      method: 'POST',
      body: form,
    }) as never,
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  h.createGalleryImage.mockResolvedValue({ image: { _id: 'img-1' } })
})

describe('upload with an album', () => {
  it.each([
    ['foreign', { conferenceId: 'conf-OTHER', visibility: 'public' }],
    ['unknown', null],
  ])('a %s album is 404 and nothing is stored', async (_label, tenant) => {
    h.getGalleryFolderTenant.mockResolvedValue(tenant)
    const res = await upload({ folder: 'folder-x' })
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'Album not found' })
    expect(h.createGalleryImage).not.toHaveBeenCalled()
  })

  it('an empty album id is refused, not filed as unfiled', async () => {
    const res = await upload({ folder: '' })
    expect(res.status).toBe(404)
    expect(h.createGalleryImage).not.toHaveBeenCalled()
  })

  it('an own album is written on the photo', async () => {
    h.getGalleryFolderTenant.mockResolvedValue({
      conferenceId: 'conf-1',
      visibility: 'speakers',
    })
    const res = await upload({ folder: 'folder-1' })
    expect(res.status).toBe(200)
    expect(h.createGalleryImage).toHaveBeenCalledWith(
      expect.objectContaining({ folder: 'folder-1', conference: 'conf-1' }),
    )
  })

  it('no album uploads unfiled, as before', async () => {
    await upload({})
    expect(h.getGalleryFolderTenant).not.toHaveBeenCalled()
    expect(h.createGalleryImage).toHaveBeenCalledWith(
      expect.objectContaining({ folder: undefined }),
    )
  })
})
