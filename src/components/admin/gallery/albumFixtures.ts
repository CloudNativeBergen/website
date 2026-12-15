import type { GalleryAlbum } from './albums'

/** Story fixtures, shaped like `gallery.folders.list` in #2267. */
export const ALBUMS: GalleryAlbum[] = (
  [
    { _id: 'f-day1', name: 'Day 1', visibility: 'public', photoCount: 312 },
    { _id: 'f-day2', name: 'Day 2', visibility: 'public', photoCount: 287 },
    {
      _id: 'f-dinner',
      name: 'Speaker dinner',
      visibility: 'speakers',
      photoCount: 64,
    },
    { _id: 'f-heads', name: 'Headshots', visibility: 'tagged', photoCount: 41 },
    { _id: 'f-empty', name: 'Workshops', visibility: 'public', photoCount: 0 },
  ] as Omit<GalleryAlbum, '_createdAt'>[]
).map((a) => ({ ...a, _createdAt: '2026-01-01T00:00:00Z' }))

export const PUBLIC_ALBUMS = ALBUMS.filter((a) => a.visibility === 'public')
