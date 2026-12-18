import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { Context } from '@/server/trpc'

/**
 * Gallery albums (#2263): every folder id is client input and is proven to be
 * the request conference's BEFORE any photo is read or written. A foreign and
 * a missing album get the same NOT_FOUND.
 */

const getConferenceMock = vi.fn()
vi.mock('@/lib/conference/sanity', () => ({
  getConferenceForCurrentDomain: (...args: unknown[]) =>
    getConferenceMock(...args),
}))

type LooseAsyncMock = ReturnType<typeof vi.fn<(...args: unknown[]) => unknown>>
const getGalleryImageTenantMock: LooseAsyncMock = vi.fn()
const updateGalleryImageMock: LooseAsyncMock = vi.fn()
vi.mock('@/lib/gallery/sanity', () => ({
  getGalleryImages: vi.fn(async () => []),
  getGalleryImageCount: vi.fn(async () => 0),
  getGalleryImageTenant: (...a: unknown[]) => getGalleryImageTenantMock(...a),
  updateGalleryImage: (...a: unknown[]) => updateGalleryImageMock(...a),
  deleteGalleryImage: vi.fn(),
  untagSpeakerFromImage: vi.fn(),
}))

const f = {
  getGalleryFolderTenant: vi.fn() as LooseAsyncMock,
  listGalleryFolders: vi.fn() as LooseAsyncMock,
  createGalleryFolder: vi.fn() as LooseAsyncMock,
  updateGalleryFolder: vi.fn() as LooseAsyncMock,
  deleteGalleryFolder: vi.fn() as LooseAsyncMock,
  readGalleryImagesInConference: vi.fn() as LooseAsyncMock,
  moveGalleryImages: vi.fn() as LooseAsyncMock,
  setGalleryImagesFeatured: vi.fn() as LooseAsyncMock,
  expireGalleryCaches: vi.fn() as LooseAsyncMock,
  isSpeakerEdition: vi.fn() as LooseAsyncMock,
  getSpeakerAlbumPhotos: vi.fn() as LooseAsyncMock,
  SPEAKER_TAGGED_ALBUM: 'tagged',
}
vi.mock('@/lib/gallery/folders', () => ({
  getGalleryFolderTenant: (...a: unknown[]) => f.getGalleryFolderTenant(...a),
  listGalleryFolders: (...a: unknown[]) => f.listGalleryFolders(...a),
  createGalleryFolder: (...a: unknown[]) => f.createGalleryFolder(...a),
  updateGalleryFolder: (...a: unknown[]) => f.updateGalleryFolder(...a),
  deleteGalleryFolder: (...a: unknown[]) => f.deleteGalleryFolder(...a),
  readGalleryImagesInConference: (...a: unknown[]) =>
    f.readGalleryImagesInConference(...a),
  moveGalleryImages: (...a: unknown[]) => f.moveGalleryImages(...a),
  setGalleryImagesFeatured: (...a: unknown[]) =>
    f.setGalleryImagesFeatured(...a),
  expireGalleryCaches: (...a: unknown[]) => f.expireGalleryCaches(...a),
  isSpeakerEdition: (...a: unknown[]) => f.isSpeakerEdition(...a),
  getSpeakerAlbumPhotos: (...a: unknown[]) => f.getSpeakerAlbumPhotos(...a),
  SPEAKER_TAGGED_ALBUM: 'tagged',
}))

vi.mock('@/lib/gallery/editions', () => ({
  getPreviousEditions: vi.fn(async () => []),
}))

import { galleryRouter } from './gallery'

const CONFERENCE_ID = 'conf-1'
const ORG_ID = 'org-A'

function caller() {
  const speaker = { _id: 'sp-1', name: 'Org', organizerOrgIds: [ORG_ID] }
  return galleryRouter.createCaller({
    session: { speaker, user: { name: 'Org' } },
    speaker,
  } as unknown as Context)
}

const OWN_FOLDER = { conferenceId: CONFERENCE_ID, visibility: 'speakers' }
const FOREIGN_FOLDER = { conferenceId: 'conf-OTHER', visibility: 'public' }

beforeEach(() => {
  vi.clearAllMocks()
  getConferenceMock.mockResolvedValue({
    conference: {
      _id: CONFERENCE_ID,
      title: 'CND',
      startDate: '2026-10-01',
      organization: { _ref: ORG_ID },
    },
    error: null,
  })
  getGalleryImageTenantMock.mockResolvedValue({
    conferenceId: CONFERENCE_ID,
    orgId: ORG_ID,
    _rev: 'r1',
  })
  updateGalleryImageMock.mockResolvedValue({ image: { _id: 'img-1' } })
  f.getGalleryFolderTenant.mockResolvedValue(OWN_FOLDER)
  f.readGalleryImagesInConference.mockImplementation(async (ids) =>
    (ids as string[]).map((_id) => ({ _id, isPublic: _id !== 'img-private' })),
  )
  f.deleteGalleryFolder.mockResolvedValue('deleted')
  f.createGalleryFolder.mockResolvedValue({ _id: 'folder-new' })
  f.listGalleryFolders.mockResolvedValue({ folders: [], unfiledCount: 0 })
  f.isSpeakerEdition.mockResolvedValue(true)
  f.getSpeakerAlbumPhotos.mockResolvedValue([{ _id: 'img-0' }])
})

describe('a foreign album is refused like a missing one, before any fetch', () => {
  for (const [label, tenant] of [
    ['foreign', FOREIGN_FOLDER],
    ['missing', null],
  ] as const) {
    it(`admin.update with a ${label} folder: NOT_FOUND, photo never read`, async () => {
      f.getGalleryFolderTenant.mockResolvedValue(tenant)
      await expect(
        caller().admin.update({ id: 'img-1', folder: 'folder-x' }),
      ).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Album not found' })
      expect(getGalleryImageTenantMock).not.toHaveBeenCalled()
      expect(updateGalleryImageMock).not.toHaveBeenCalled()
    })

    it(`admin.move into a ${label} folder: NOT_FOUND, photos never read`, async () => {
      f.getGalleryFolderTenant.mockResolvedValue(tenant)
      await expect(
        caller().admin.move({ ids: ['img-1'], folder: 'folder-x' }),
      ).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Album not found' })
      expect(f.readGalleryImagesInConference).not.toHaveBeenCalled()
      expect(f.moveGalleryImages).not.toHaveBeenCalled()
    })

    it(`folders.update/delete of a ${label} folder: NOT_FOUND, no write`, async () => {
      f.getGalleryFolderTenant.mockResolvedValue(tenant)
      await expect(
        caller().folders.update({ id: 'folder-x', visibility: 'public' }),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' })
      await expect(
        caller().folders.delete({ id: 'folder-x' }),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' })
      expect(f.updateGalleryFolder).not.toHaveBeenCalled()
      expect(f.deleteGalleryFolder).not.toHaveBeenCalled()
    })
  }

  it('an own folder is accepted and the move writes it', async () => {
    await expect(
      caller().admin.move({ ids: ['img-1', 'img-2'], folder: 'folder-1' }),
    ).resolves.toEqual({ moved: 2 })
    expect(f.moveGalleryImages).toHaveBeenCalledWith(
      ['img-1', 'img-2'],
      CONFERENCE_ID,
      'folder-1',
    )
  })

  it('admin.update with an own folder writes it and expires the cache', async () => {
    await caller().admin.update({ id: 'img-1', folder: 'folder-1' })
    expect(updateGalleryImageMock).toHaveBeenCalledWith(
      'img-1',
      expect.objectContaining({ folder: 'folder-1' }),
      CONFERENCE_ID,
      'r1',
      'sp-1',
    )
    expect(f.expireGalleryCaches).toHaveBeenCalledWith(CONFERENCE_ID)
  })
})

describe('bulk writes refuse a foreign photo id', () => {
  it('move: one photo of another conference refuses the whole move', async () => {
    f.readGalleryImagesInConference.mockResolvedValue([
      { _id: 'img-1', isPublic: true },
    ])
    await expect(
      caller().admin.move({ ids: ['img-1', 'img-foreign'], folder: null }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(f.moveGalleryImages).not.toHaveBeenCalled()
  })
})

describe('setFeaturedBulk', () => {
  it('skips photos in non-public albums and reports the count', async () => {
    const res = await caller().admin.setFeaturedBulk({
      ids: ['img-1', 'img-private', 'img-2'],
      featured: true,
    })
    expect(res).toEqual({ updated: 2, skipped: 1 })
    expect(f.setGalleryImagesFeatured).toHaveBeenCalledWith(
      ['img-1', 'img-2'],
      CONFERENCE_ID,
      true,
    )
  })

  it('unfeaturing applies to every photo', async () => {
    const res = await caller().admin.setFeaturedBulk({
      ids: ['img-1', 'img-private'],
      featured: false,
    })
    expect(res).toEqual({ updated: 2, skipped: 0 })
  })
})

describe('toggleFeatured', () => {
  it('refuses featuring a photo in a non-public album', async () => {
    await expect(
      caller().admin.toggleFeatured({ id: 'img-private', featured: true }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    expect(updateGalleryImageMock).not.toHaveBeenCalled()
  })

  it('features a public photo and unfeatures any photo', async () => {
    await caller().admin.toggleFeatured({ id: 'img-1', featured: true })
    await caller().admin.toggleFeatured({ id: 'img-private', featured: false })
    expect(updateGalleryImageMock).toHaveBeenCalledTimes(2)
  })
})

describe('draft ids are refused', () => {
  it('folder and photo ids starting with drafts. are BAD_REQUEST', async () => {
    await expect(
      caller().admin.move({ ids: ['drafts.img-1'], folder: null }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    await expect(
      caller().admin.move({ ids: ['img-1'], folder: 'drafts.f-1' }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    await expect(
      caller().admin.update({ id: 'drafts.img-1', photographer: 'x' }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    expect(f.getGalleryFolderTenant).not.toHaveBeenCalled()
    expect(f.readGalleryImagesInConference).not.toHaveBeenCalled()
    expect(getGalleryImageTenantMock).not.toHaveBeenCalled()
  })
})

describe('folders', () => {
  it('delete of a non-empty album is CONFLICT', async () => {
    f.deleteGalleryFolder.mockResolvedValue('not-empty')
    await expect(
      caller().folders.delete({ id: 'folder-1' }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
  })

  it('create requires a visibility (no default)', async () => {
    await expect(
      // @ts-expect-error visibility is required
      caller().folders.create({ name: 'Dinner' }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    expect(f.createGalleryFolder).not.toHaveBeenCalled()
  })

  it('create writes to the resolved conference, never a client one', async () => {
    await caller().folders.create({
      name: 'Dinner',
      visibility: 'speakers',
      // @ts-expect-error not part of the input
      conferenceId: 'conf-OTHER',
    })
    expect(f.createGalleryFolder).toHaveBeenCalledWith(CONFERENCE_ID, {
      name: 'Dinner',
      visibility: 'speakers',
    })
  })
})

describe('admin reads opt in to private photos', () => {
  it('list and count pass includePrivate: true', async () => {
    const sanity = await import('@/lib/gallery/sanity')
    await caller().admin.list({ limit: 50, offset: 0 })
    await caller().admin.count({ limit: 50, offset: 0 })
    expect(sanity.getGalleryImages).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ includePrivate: true }),
    )
    expect(sanity.getGalleryImageCount).toHaveBeenCalledWith(
      expect.anything(),
      false,
      { includePrivate: true },
    )
  })
})

describe('speakerAlbumPhotos (#2266): edition and album checked before any photo read', () => {
  const page = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ _id: `img-${i}` }))

  it('checks the edition against the session speaker, org and current conference', async () => {
    await caller().speakerAlbumPhotos({ edition: 'conf-0', album: 'none' })
    expect(f.isSpeakerEdition).toHaveBeenCalledWith(
      'sp-1',
      'conf-0',
      ORG_ID,
      CONFERENCE_ID,
    )
    expect(f.getSpeakerAlbumPhotos).toHaveBeenCalledWith(
      'sp-1',
      'conf-0',
      'none',
      { offset: 0, limit: 49 },
    )
  })

  it('a foreign or unknown edition: NOT_FOUND "Album not found", photos never read', async () => {
    f.isSpeakerEdition.mockResolvedValue(false)
    await expect(
      caller().speakerAlbumPhotos({ edition: 'conf-B', album: 'none' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Album not found' })
    expect(f.getSpeakerAlbumPhotos).not.toHaveBeenCalled()
  })

  for (const [label, tenant] of [
    ['another conference’s', FOREIGN_FOLDER],
    ['a missing (dangling)', null],
    ['a conference-less', { conferenceId: null, visibility: 'public' }],
  ] as const) {
    it(`${label} album: the same NOT_FOUND, photos never read`, async () => {
      f.getGalleryFolderTenant.mockResolvedValue(tenant)
      await expect(
        caller().speakerAlbumPhotos({ edition: CONFERENCE_ID, album: 'f-x' }),
      ).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Album not found' })
      expect(f.getSpeakerAlbumPhotos).not.toHaveBeenCalled()
    })
  }

  it('an album of the current edition, read for ANOTHER own edition, is refused', async () => {
    f.getGalleryFolderTenant.mockResolvedValue(OWN_FOLDER)
    await expect(
      caller().speakerAlbumPhotos({ edition: 'conf-0', album: 'f-x' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(f.getSpeakerAlbumPhotos).not.toHaveBeenCalled()
  })

  it('pages past 100: cursor is the offset, nextCursor while more remain', async () => {
    f.getSpeakerAlbumPhotos.mockResolvedValue(page(101))
    const first = await caller().speakerAlbumPhotos({
      edition: CONFERENCE_ID,
      album: 'f-x',
      cursor: 100,
      limit: 100,
    })
    expect(f.getSpeakerAlbumPhotos).toHaveBeenCalledWith(
      'sp-1',
      CONFERENCE_ID,
      'f-x',
      { offset: 100, limit: 101 },
    )
    expect(first.images).toHaveLength(100)
    expect(first.nextCursor).toBe(200)

    f.getSpeakerAlbumPhotos.mockResolvedValue(page(3))
    const last = await caller().speakerAlbumPhotos({
      edition: CONFERENCE_ID,
      album: 'f-x',
      cursor: 200,
      limit: 100,
    })
    expect(last.images).toHaveLength(3)
    expect(last.nextCursor).toBeNull()
  })

  it('refuses a page size above 100', async () => {
    await expect(
      caller().speakerAlbumPhotos({
        edition: CONFERENCE_ID,
        album: 'none',
        limit: 101,
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
  })

  it('an album with nothing the speaker may see: the same NOT_FOUND as a missing one', async () => {
    f.getSpeakerAlbumPhotos.mockResolvedValue([])
    for (const album of ['f-x', 'none']) {
      await expect(
        caller().speakerAlbumPhotos({ edition: CONFERENCE_ID, album }),
      ).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Album not found' })
    }
  })
})
