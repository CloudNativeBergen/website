/**
 * Album (gallery folder) shapes for the admin UI (#2265). Local copies of the
 * `gallery.folders.list` output in #2267: swap for the router types once that
 * PR is on main.
 */
export type AlbumVisibility = 'public' | 'speakers' | 'tagged'

export interface GalleryAlbum {
  _id: string
  name: string
  visibility: AlbumVisibility
  photoCount: number
}

/** The album a photo is in, as `gallery.admin.list` returns it; `null` = unfiled. */
export type PhotoAlbumRef = Pick<GalleryAlbum, '_id' | 'name' | 'visibility'>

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

export const photoVisibility = (
  folder?: PhotoAlbumRef | null,
): AlbumVisibility => folder?.visibility ?? 'public'

export const photos = (n: number) => `${n} ${n === 1 ? 'photo' : 'photos'}`
