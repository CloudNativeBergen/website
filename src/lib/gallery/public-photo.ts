/**
 * Gallery album visibility (#2263), as pure strings and plain functions so the
 * program subgraph (services/program) can share them verbatim.
 *
 * A photo is PUBLIC when it has no album, or its album is `public`. Every
 * public read path carries {@link PUBLIC_PHOTO} in its filter.
 */
export const PUBLIC_PHOTO =
  '(!defined(folder) || folder->visibility == "public")'

export const GALLERY_FOLDER_VISIBILITIES = [
  'public',
  'speakers',
  'tagged',
] as const

export type GalleryFolderVisibility =
  (typeof GALLERY_FOLDER_VISIBILITIES)[number]

/** The same rule as {@link PUBLIC_PHOTO}, for a photo already read. */
export function isPublicPhoto(image: {
  hasFolder?: boolean
  folder?: { visibility?: string | null } | null
}): boolean {
  // A dangling reference projects `folder: null` but `hasFolder: true`: not
  // public (fail closed), the same as PUBLIC_PHOTO.
  const filed = image.hasFolder ?? image.folder != null
  return !filed || image.folder?.visibility === 'public'
}
