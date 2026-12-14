/**
 * @vitest-environment node
 *
 * Gallery album visibility (#2263), EXECUTED with groq-js against a fixture and
 * asserted on the ids that come back. The rule lives in the query text, so a
 * mocked reader could not prove it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { evaluate, parse } from 'groq-js'

vi.mock('next/cache', () => ({
  cacheLife: vi.fn(),
  cacheTag: vi.fn(),
  revalidateTag: vi.fn(),
}))

const h = vi.hoisted(() => ({
  dataset: [] as Record<string, unknown>[],
  deleteMock: vi.fn(),
}))

async function run(query: string, params: Record<string, unknown> = {}) {
  // groq-js refuses parametrised slices; inline the page params.
  const runnable = query.replace(
    '[$offset...$end]',
    `[${Number(params.offset)}...${Number(params.end)}]`,
  )
  const value = await evaluate(parse(runnable), { dataset: h.dataset, params })
  return value.get()
}

vi.mock('@/lib/sanity/client', () => ({
  clientReadCached: { fetch: run },
  clientReadUncached: { fetch: run },
  clientWrite: { delete: (...a: unknown[]) => h.deleteMock(...a) },
}))
vi.mock('@/lib/gallery/events', () => ({ publishSpeakerTaggedEvent: vi.fn() }))
vi.mock('@/lib/conference/merge', () => ({
  mergeConference: async (c: unknown) => c,
  mergeConferences: async (c: unknown) => c,
}))

import {
  getFeaturedGalleryImages,
  getGalleryImages,
  getGalleryImageCount,
} from './sanity'
import {
  deleteGalleryFolder,
  getSpeakerAlbumPhotos,
  getSpeakerAlbums,
  isAssetInPrivateAlbum,
} from './folders'
import { PUBLIC_SPEAKER_GALLERY } from '@/lib/proposal/public-groq'

const ref = (id: string) => ({ _type: 'reference', _ref: id })
const C = 'conf-1'

function img(id: string, folder: string | null, speakers: string[]) {
  return {
    _id: id,
    _type: 'imageGallery',
    _createdAt: '2026-01-01T00:00:00Z',
    conference: ref(C),
    date: `2026-10-01T10:00:${id.length.toString().padStart(2, '0')}Z`,
    featured: true,
    image: { asset: ref(`asset-${id}`) },
    ...(folder ? { folder: ref(folder) } : {}),
    speakers: speakers.map((s) => ({ ...ref(s), _key: s })),
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  h.dataset = [
    { _id: C, _type: 'conference' },
    { _id: 'sp-a', _type: 'speaker' },
    { _id: 'sp-b', _type: 'speaker' },
    { _id: 'sp-c', _type: 'speaker' },
    ...[
      ['f-pub', 'public', '2026-01-01'],
      ['f-spk', 'speakers', '2026-01-02'],
      ['f-tag', 'tagged', '2026-01-03'],
    ].map(([_id, visibility, d]) => ({
      _id,
      _type: 'galleryFolder',
      _createdAt: `${d}T00:00:00Z`,
      name: _id,
      visibility,
      conference: ref(C),
    })),
    img('img-unfiled', null, ['sp-a', 'sp-c']),
    img('img-pub', 'f-pub', ['sp-a']),
    img('img-spk', 'f-spk', ['sp-a']),
    img('img-tag-a', 'f-tag', ['sp-a']),
    img('img-tag-b', 'f-tag', ['sp-b']),
    // sp-a and sp-b accepted/confirmed; sp-c only submitted.
    {
      _id: 't1',
      _type: 'talk',
      conference: ref(C),
      status: 'accepted',
      speakers: [ref('sp-a')],
    },
    {
      _id: 't2',
      _type: 'talk',
      conference: ref(C),
      status: 'confirmed',
      speakers: [ref('sp-b')],
    },
    {
      _id: 't3',
      _type: 'talk',
      conference: ref(C),
      status: 'submitted',
      speakers: [ref('sp-c')],
    },
  ]
})

const ids = (rows: { _id: string }[]) => rows.map((r) => r._id).sort()
const PUBLIC_IDS = ['img-pub', 'img-unfiled']
const ALL_IDS = ['img-pub', 'img-spk', 'img-tag-a', 'img-tag-b', 'img-unfiled']

describe('public reads exclude speakers and tagged albums (PRD tests 1, 2)', () => {
  it('getGalleryImages with no option is public-only and keeps unfiled', async () => {
    expect(ids(await getGalleryImages({ conferenceId: C }))).toEqual(PUBLIC_IDS)
    expect(await getGalleryImageCount({ conferenceId: C })).toBe(2)
  })

  it('getFeaturedGalleryImages is public-only', async () => {
    expect(ids(await getFeaturedGalleryImages(50, C))).toEqual(PUBLIC_IDS)
  })

  it('PUBLIC_SPEAKER_GALLERY (site + program subgraph) is public-only', async () => {
    const rows = (await run(
      `*[_type == "speaker" && _id == "sp-a"][0]{ "g": ${PUBLIC_SPEAKER_GALLERY} }`,
      { conferenceId: C },
    )) as { g: { _id: string }[] }
    expect(ids(rows.g)).toEqual(PUBLIC_IDS)
  })

  it('admin opts in with includePrivate and sees everything', async () => {
    expect(
      ids(
        await getGalleryImages({ conferenceId: C }, { includePrivate: true }),
      ),
    ).toEqual(ALL_IDS)
    expect(
      await getGalleryImageCount({ conferenceId: C }, true, {
        includePrivate: true,
      }),
    ).toBe(5)
  })

  it('the folder filter: an id, and "none" for unfiled', async () => {
    const opt = { includePrivate: true }
    expect(
      ids(await getGalleryImages({ conferenceId: C, folder: 'f-tag' }, opt)),
    ).toEqual(['img-tag-a', 'img-tag-b'])
    expect(
      ids(await getGalleryImages({ conferenceId: C, folder: 'none' }, opt)),
    ).toEqual(['img-unfiled'])
  })
})

describe('speaker dashboard albums (PRD test 3)', () => {
  const albumCounts = async (speakerId: string) =>
    Object.fromEntries(
      (await getSpeakerAlbums(speakerId, C)).map((a) => [a._id, a.photoCount]),
    )

  it('a speaker without an accepted talk sees public albums only', async () => {
    expect(await albumCounts('sp-c')).toEqual({ 'f-pub': 1, none: 1 })
    expect(
      ids(
        await getSpeakerAlbumPhotos('sp-c', C, 'f-spk', {
          offset: 0,
          limit: 50,
        }),
      ),
    ).toEqual([])
    expect(
      ids(
        await getSpeakerAlbumPhotos('sp-c', C, 'f-tag', {
          offset: 0,
          limit: 50,
        }),
      ),
    ).toEqual([])
  })

  it('an accepted speaker sees speakers albums and only their own tagged photos', async () => {
    expect(await albumCounts('sp-a')).toEqual({
      'f-pub': 1,
      'f-spk': 1,
      'f-tag': 1,
      none: 1,
    })
    expect(
      ids(
        await getSpeakerAlbumPhotos('sp-a', C, 'f-tag', {
          offset: 0,
          limit: 50,
        }),
      ),
    ).toEqual(['img-tag-a'])
    expect(
      ids(
        await getSpeakerAlbumPhotos('sp-b', C, 'f-tag', {
          offset: 0,
          limit: 50,
        }),
      ),
    ).toEqual(['img-tag-b'])
  })

  it('a tagged album cover is never another speaker’s photo', async () => {
    const tag = (await getSpeakerAlbums('sp-b', C)).find(
      (a) => a._id === 'f-tag',
    )
    expect(tag?.cover?._id).toBe('img-tag-b')
  })

  it('pages album photos (no 100 cap)', async () => {
    h.dataset.push(
      ...Array.from({ length: 120 }, (_, i) =>
        img(`img-bulk-${i}`, 'f-pub', []),
      ),
    )
    const page2 = await getSpeakerAlbumPhotos('sp-c', C, 'f-pub', {
      offset: 100,
      limit: 100,
    })
    expect(page2).toHaveLength(21)
  })
})

describe('deleteGalleryFolder (PRD test 5)', () => {
  it('refuses while the album holds photos, without deleting', async () => {
    expect(await deleteGalleryFolder('f-spk', C)).toBe('not-empty')
    expect(h.deleteMock).not.toHaveBeenCalled()
  })

  it('RACE: a move landing after the count is refused by the strong reference', async () => {
    h.deleteMock.mockRejectedValue(
      new Error(
        'Document "f-x" cannot be deleted as there are references to it from "img-1"',
      ),
    )
    h.dataset.push({
      _id: 'f-x',
      _type: 'galleryFolder',
      conference: ref(C),
      visibility: 'public',
    })
    expect(await deleteGalleryFolder('f-x', C)).toBe('not-empty')
  })

  it('deletes an empty album', async () => {
    h.deleteMock.mockResolvedValue({ documentIds: ['f-x'] })
    h.dataset.push({
      _id: 'f-x',
      _type: 'galleryFolder',
      conference: ref(C),
      visibility: 'public',
    })
    expect(await deleteGalleryFolder('f-x', C)).toBe('deleted')
    expect(h.deleteMock).toHaveBeenCalledTimes(1)
  })
})

describe('social attach check (PRD test 6)', () => {
  it('an asset in a non-public album is private; a public one is not', async () => {
    expect(await isAssetInPrivateAlbum('asset-img-spk', C)).toBe(true)
    expect(await isAssetInPrivateAlbum('asset-img-tag-a', C)).toBe(true)
    expect(await isAssetInPrivateAlbum('asset-img-pub', C)).toBe(false)
    expect(await isAssetInPrivateAlbum('asset-img-unfiled', C)).toBe(false)
  })
})
