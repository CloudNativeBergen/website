import type { GalleryFolder } from '@/lib/gallery/folders'
import type { GalleryFolderVisibility } from '@/lib/gallery/public-photo'
import type { GalleryFolderReference } from '@/lib/gallery/types'

/** Album (gallery folder) shapes for the admin UI (#2265), from #2267. */
export type AlbumVisibility = GalleryFolderVisibility
/** One `gallery.folders.list` entry. */
export type GalleryAlbum = GalleryFolder
/** The album a photo is in, as `gallery.admin.list` returns it; `null` = unfiled. */
export type PhotoAlbumRef = GalleryFolderReference

/** `?album=none` and the upload select's value for "no album". */
export const UNFILED = 'none'
export const UNFILED_LABEL = 'Unfiled (public)'

export const VISIBILITY_LABEL: Record<AlbumVisibility, string> = {
  public: 'Public',
  speakers: 'Speakers',
  tagged: 'Only tagged speaker',
}

export const VISIBILITY_HELP: Record<AlbumVisibility, string> = {
  public: 'Everyone: the public site, the API and all speakers.',
  speakers: 'Accepted speakers in this edition. Not on the public site.',
  tagged: 'Only the speakers tagged in each photo. Not on the public site.',
}

/** Who sees a level, for "N photos become visible to …" copy. */
export const VISIBILITY_AUDIENCE: Record<AlbumVisibility, string> = {
  public: 'everyone on the public site',
  speakers: 'all accepted speakers in this edition',
  tagged: 'the speakers tagged in them',
}

const RANK: Record<AlbumVisibility, number> = {
  tagged: 0,
  speakers: 1,
  public: 2,
}

/** Whether going from `from` to `to` shows photos to more people. */
export const isMoreOpen = (from: AlbumVisibility, to: AlbumVisibility) =>
  RANK[to] > RANK[from]

/** A dangling album reference (`hasFolder` without `folder`) is not public. */
export const photoVisibility = (photo: {
  folder?: PhotoAlbumRef | null
  hasFolder?: boolean
}): AlbumVisibility =>
  photo.folder?.visibility ?? (photo.hasFolder ? 'tagged' : 'public')

export const photos = (n: number) => `${n} ${n === 1 ? 'photo' : 'photos'}`
