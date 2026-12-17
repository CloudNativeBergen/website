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
  failTalks: false,
  failGallery: false,
  talkReads: 0,
  options: [] as unknown[],
}))

async function run(
  query: string,
  params: Record<string, unknown> = {},
  options?: unknown,
) {
  h.options.push(options)
  if (query.includes('_type == "talk"')) h.talkReads++
  if (h.failGallery && query.includes('"imageGallery"')) {
    throw new Error('Sanity unavailable')
  }
  if (h.failTalks && query.includes('_type == "talk"')) {
    throw new Error('Sanity unavailable')
  }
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
  isSpeakerEdition,
  countSpeakerOwnPhotos,
  getSpeakerDashboardPhotos,
} from './folders'
import { PUBLIC_SPEAKER_GALLERY } from '@/lib/proposal/public-groq'
import { isPublicPhoto } from './public-photo'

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
  h.failTalks = false
  h.failGallery = false
  h.talkReads = 0
  h.options = []
  h.dataset = [
    { _id: C, _type: 'conference', organization: ref('org-A') },
    { _id: 'conf-0', _type: 'conference', organization: ref('org-A') },
    { _id: 'conf-B', _type: 'conference', organization: ref('org-B') },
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
    expect(await albumCounts('sp-c')).toEqual({
      tagged: 1,
      'f-pub': 1,
      none: 1,
    })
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
      tagged: 4,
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
    expect(await isAssetInPrivateAlbum('asset-img-spk', 'org-A')).toBe(true)
    expect(await isAssetInPrivateAlbum('asset-img-tag-a', 'org-A')).toBe(true)
    expect(await isAssetInPrivateAlbum('asset-img-pub', 'org-A')).toBe(false)
    expect(await isAssetInPrivateAlbum('asset-img-unfiled', 'org-A')).toBe(
      false,
    )
  })

  it('a private photo of a PREVIOUS edition of the org counts; another org does not', async () => {
    h.dataset.push(
      {
        _id: 'f-old',
        _type: 'galleryFolder',
        conference: ref('conf-0'),
        visibility: 'speakers',
      },
      { ...img('img-old', 'f-old', []), conference: ref('conf-0') },
      {
        _id: 'f-b',
        _type: 'galleryFolder',
        conference: ref('conf-B'),
        visibility: 'speakers',
      },
      { ...img('img-b', 'f-b', []), conference: ref('conf-B') },
    )
    expect(await isAssetInPrivateAlbum('asset-img-old', 'org-A')).toBe(true)
    expect(await isAssetInPrivateAlbum('asset-img-b', 'org-A')).toBe(false)
  })
})

describe('fail closed on odd data', () => {
  it('a dangling album reference is not public', async () => {
    h.dataset.push(img('img-dangling', 'f-gone', ['sp-a']))
    expect(ids(await getGalleryImages({ conferenceId: C }))).toEqual(PUBLIC_IDS)
    const [row] = await getGalleryImages(
      { conferenceId: C, folder: 'f-gone' },
      { includePrivate: true },
    )
    expect(row.folder).toBeNull()
    expect(row.hasFolder).toBe(true)
    expect(isPublicPhoto(row)).toBe(false)
    expect(await isAssetInPrivateAlbum('asset-img-dangling', 'org-A')).toBe(
      true,
    )
  })

  it('an unknown visibility value is hidden from public and from accepted speakers', async () => {
    h.dataset.push(
      {
        _id: 'f-odd',
        _type: 'galleryFolder',
        _createdAt: '2026-01-04T00:00:00Z',
        name: 'odd',
        conference: ref(C),
        visibility: 'secret',
      },
      img('img-odd', 'f-odd', ['sp-a']),
    )
    expect(ids(await getGalleryImages({ conferenceId: C }))).toEqual(PUBLIC_IDS)
    expect((await getSpeakerAlbums('sp-a', C)).map((a) => a._id)).not.toContain(
      'f-odd',
    )
  })

  it('a speaker accepted only in ANOTHER conference sees public only here', async () => {
    h.dataset.push({
      _id: 't4',
      _type: 'talk',
      conference: ref('conf-0'),
      status: 'confirmed',
      speakers: [ref('sp-c')],
    })
    expect(
      (await getSpeakerAlbums('sp-c', C)).map((a) => a._id).sort(),
    ).toEqual(['f-pub', 'none', 'tagged'])
  })

  it('a failed accepted-status read counts as NOT accepted', async () => {
    h.failTalks = true
    expect(
      (await getSpeakerAlbums('sp-a', C)).map((a) => a._id).sort(),
    ).toEqual(['f-pub', 'none', 'tagged'])
    expect(
      ids(
        await getSpeakerAlbumPhotos('sp-a', C, 'f-tag', {
          offset: 0,
          limit: 50,
        }),
      ),
    ).toEqual([])
  })
})

describe('public reads refill without stale APICDN answers', () => {
  it('list and count ask for noStale', async () => {
    await getGalleryImages({ conferenceId: C })
    await getGalleryImageCount({ conferenceId: C })
    expect(h.options).toEqual([
      { cacheMode: 'noStale' },
      { cacheMode: 'noStale' },
    ])
  })
})

describe('speaker dashboard edition and header count (#2266)', () => {
  it('an edition is the speaker’s only within the org and with activity (or current)', async () => {
    // sp-a has a talk in conf-1; nothing in conf-0; conf-B is another org.
    expect(await isSpeakerEdition('sp-a', C, 'org-A', 'conf-0')).toBe(true)
    expect(await isSpeakerEdition('sp-a', 'conf-0', 'org-A', C)).toBe(false)
    expect(await isSpeakerEdition('sp-a', 'conf-0', 'org-A', 'conf-0')).toBe(
      true,
    )
    expect(await isSpeakerEdition('sp-a', 'conf-B', 'org-A', 'conf-B')).toBe(
      false,
    )
    expect(await isSpeakerEdition('sp-a', 'nope', 'org-A', C)).toBe(false)
  })

  it('counts only the speaker’s own visible photos', async () => {
    // sp-a (accepted): unfiled, pub, spk, tag-a; never tag-b.
    expect(await countSpeakerOwnPhotos('sp-a', C)).toBe(4)
    // sp-c (not accepted): only the public unfiled photo, not one in a
    // speakers album they are tagged in.
    h.dataset.push(img('img-spk-c', 'f-spk', ['sp-c']))
    expect(await countSpeakerOwnPhotos('sp-c', C)).toBe(1)
  })
})

describe('speaker dashboard robustness (#2269 review)', () => {
  it('reads the accepted status ONCE for albums and header count', async () => {
    const { albums, ownPhotoCount } = await getSpeakerDashboardPhotos('sp-a', C)
    expect(h.talkReads).toBe(1)
    expect(ownPhotoCount).toBe(4)
    expect(albums.map((a) => a._id)).toContain('f-spk')
  })

  it('a failed photo read hides the photos, not the edition (no throw)', async () => {
    h.failGallery = true
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(getSpeakerDashboardPhotos('sp-a', C)).resolves.toEqual({
      albums: [],
      ownPhotoCount: 0,
    })
  })

  it('pages photos with the same date in a stable order (no repeats or gaps)', async () => {
    const same = (id: string) => ({
      ...img(id, 'f-pub', ['sp-a']),
      date: '2026-10-01T09:00:00Z',
    })
    // Dataset order is the reverse of the _id order.
    h.dataset.push(same('img-same-z'), same('img-same-m'), same('img-same-a'))
    const pages = []
    for (let offset = 0; offset < 4; offset++) {
      const [row] = await getSpeakerAlbumPhotos('sp-a', C, 'f-pub', {
        offset,
        limit: 1,
      })
      pages.push(row?._id)
    }
    expect(pages).toEqual(['img-same-a', 'img-same-m', 'img-same-z', 'img-pub'])
  })
})
