import { groq } from 'next-sanity'
import { revalidateTag } from 'next/cache'
import { clientReadUncached, clientWrite } from '@/lib/sanity/client'
import { createReference } from '@/lib/sanity/helpers'
import { conferenceTag } from '@/lib/cache/tags'
import { fetchSpeakerTicketInputs } from '@/lib/speaker/ticketInputs'
import { SPEAKER_IMAGE_URL } from '@/lib/speaker/image-groq'
import { PUBLIC_PHOTO, type GalleryFolderVisibility } from './public-photo'
import type { GalleryImageWithSpeakers } from './types'

/** A gallery album with its photo count (admin). */
export interface GalleryFolder {
  _id: string
  _createdAt: string
  name: string
  visibility: GalleryFolderVisibility
  photoCount: number
}

/**
 * The conference a client-supplied folder id belongs to, or `null` when the
 * folder does not exist. The ownership check every folder write runs BEFORE
 * any photo is read or written.
 */
export async function getGalleryFolderTenant(
  id: string,
): Promise<{ conferenceId: string | null; visibility: string | null } | null> {
  return clientReadUncached.fetch(
    // groq-global: resolves the tenant OF a client-supplied folder id so the
    // caller can compare it with the request's tenant (an ownership check).
    groq`*[_type == "galleryFolder" && _id == $id][0]{ "conferenceId": conference._ref, visibility }`,
    { id },
    { cache: 'no-store' },
  )
}

/**
 * The conference's albums in creation order with photo counts, and the
 * unfiled count, in ONE query (no per-album round trip).
 */
export async function listGalleryFolders(
  conferenceId: string,
): Promise<{ folders: GalleryFolder[]; unfiledCount: number }> {
  const result = await clientReadUncached.fetch<{
    folders: GalleryFolder[] | null
    unfiledCount: number | null
  }>(
    groq`{
      "folders": *[_type == "galleryFolder" && conference._ref == $conferenceId] | order(_createdAt asc) {
        _id, _createdAt, name, visibility,
        "photoCount": count(*[_type == "imageGallery" && conference._ref == $conferenceId && folder._ref == ^._id])
      },
      "unfiledCount": count(*[_type == "imageGallery" && conference._ref == $conferenceId && !defined(folder)])
    }`,
    { conferenceId },
    { cache: 'no-store' },
  )
  return {
    folders: result?.folders ?? [],
    unfiledCount: result?.unfiledCount ?? 0,
  }
}

export async function createGalleryFolder(
  conferenceId: string,
  input: { name: string; visibility: GalleryFolderVisibility },
): Promise<{ _id: string }> {
  const created = await clientWrite.create({
    _type: 'galleryFolder',
    name: input.name,
    visibility: input.visibility,
    conference: createReference(conferenceId),
  })
  return { _id: created._id }
}

/** `id` was proven to be `conferenceId`'s by the router. */
export async function updateGalleryFolder(
  id: string,
  conferenceId: string,
  input: { name?: string; visibility?: GalleryFolderVisibility },
): Promise<void> {
  const set: Record<string, string> = {}
  if (input.name !== undefined) set.name = input.name
  if (input.visibility !== undefined) set.visibility = input.visibility
  await clientWrite
    .patch({
      query:
        '*[_type == "galleryFolder" && _id == $id && conference._ref == $conferenceId]',
      params: { id, conferenceId },
    })
    .set(set)
    .commit()
  // A visibility change applies to every photo in the album at once.
  if (input.visibility !== undefined) expireGalleryCaches(conferenceId)
}

/**
 * Delete an EMPTY album. Returns `'not-empty'` while any photo is filed in it.
 *
 * RACE: a move into the album can land between the count and the delete.
 * `imageGallery.folder` is a STRONG reference, so Sanity itself refuses to
 * delete a document that is still referenced; that refusal is mapped to
 * `'not-empty'` too. The count only gives the friendly answer early.
 */
export async function deleteGalleryFolder(
  id: string,
  conferenceId: string,
): Promise<'deleted' | 'not-empty'> {
  const count = await clientReadUncached.fetch<number>(
    groq`count(*[_type == "imageGallery" && conference._ref == $conferenceId && folder._ref == $id])`,
    { id, conferenceId },
    { cache: 'no-store' },
  )
  if (count !== 0) return 'not-empty'
  try {
    await clientWrite.delete({
      query:
        '*[_type == "galleryFolder" && _id == $id && conference._ref == $conferenceId]',
      params: { id, conferenceId },
    })
  } catch (error) {
    if (isReferencedError(error)) return 'not-empty'
    throw error
  }
  expireGalleryCaches(conferenceId)
  return 'deleted'
}

function isReferencedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /referenc/i.test(message)
}

/**
 * The ids among `ids` that are photos of `conferenceId`, with whether each is
 * public. The caller refuses the whole call when any id is missing.
 */
export async function readGalleryImagesInConference(
  ids: string[],
  conferenceId: string,
): Promise<{ _id: string; isPublic: boolean }[]> {
  return (
    (await clientReadUncached.fetch<{ _id: string; isPublic: boolean }[]>(
      groq`*[_type == "imageGallery" && conference._ref == $conferenceId && _id in $ids]{ _id, "isPublic": ${PUBLIC_PHOTO} }`,
      { ids, conferenceId },
      { cache: 'no-store' },
    )) ?? []
  )
}

/** File photos (already proven to be `conferenceId`'s) in one transaction. */
export async function moveGalleryImages(
  ids: string[],
  conferenceId: string,
  folderId: string | null,
): Promise<void> {
  const tx = clientWrite.transaction()
  for (const id of ids) {
    tx.patch(id, (p) =>
      folderId
        ? p.set({ folder: createReference(folderId) })
        : p.unset(['folder']),
    )
  }
  await tx.commit()
  expireGalleryCaches(conferenceId)
}

/** Set `featured` on photos (already proven to be `conferenceId`'s). */
export async function setGalleryImagesFeatured(
  ids: string[],
  conferenceId: string,
  featured: boolean,
): Promise<void> {
  if (ids.length === 0) return
  const tx = clientWrite.transaction()
  for (const id of ids) tx.patch(id, (p) => p.set({ featured }))
  await tx.commit()
  expireGalleryCaches(conferenceId)
}

/**
 * Expire the conference's cached public pages (homepage, speaker pages) so a
 * photo moved into a private album stops showing at once. Sanity's API CDN
 * may still serve the old read for up to its own TTL.
 */
export function expireGalleryCaches(conferenceId: string): void {
  // expire: 0, not 'default': a stale-while-revalidate page would keep
  // serving a photo that just became private. The refill reads with
  // `cacheMode: 'noStale'`, so APICDN does not hand back the old list either.
  revalidateTag(conferenceTag(conferenceId), { expire: 0 })
  revalidateTag('content:speaker-detail', { expire: 0 })
}

// --- Speaker dashboard ---------------------------------------------------

/**
 * Whether the speaker has an accepted or confirmed talk in the conference,
 * computed on the server with the shared accepted/confirmed read. A failed
 * read counts as NOT accepted (fail closed).
 */
export async function isAcceptedSpeaker(
  speakerId: string,
  conferenceId: string,
): Promise<boolean> {
  const inputs = await fetchSpeakerTicketInputs(conferenceId)
  return inputs?.some((i) => i.speakerId === speakerId) ?? false
}

/**
 * The photos a speaker may see on their dashboard: public ones; and, only
 * for an accepted speaker, `speakers` albums and the `tagged` photos they are
 * tagged in. Needs `$speakerId` and `$isAccepted` bound.
 */
const SPEAKER_VISIBLE = `(${PUBLIC_PHOTO}
  || ($isAccepted && folder->visibility == "speakers")
  || ($isAccepted && folder->visibility == "tagged" && $speakerId in speakers[]._ref))`

const ALBUM_PHOTO_FIELDS = `_id, _rev, _createdAt, _updatedAt,
  image{asset, alt, crop, hotspot},
  "imageUrl": image.asset->url,
  "imageAlt": image.alt,
  photographer, date, location, featured,
  "folder": folder->{_id, name, visibility},
  "hasFolder": defined(folder),
  speakers[]->{ _id, name, "slug": slug.current, "image": ${SPEAKER_IMAGE_URL} }`

/** One album card on the speaker dashboard. `_id` `'none'` is unfiled. */
export interface SpeakerAlbum {
  _id: string
  name: string | null
  visibility: GalleryFolderVisibility
  photoCount: number
  cover: GalleryImageWithSpeakers | null
}

/** Virtual album id for "Photos of you" (all visible photos the speaker is tagged in). */
export const SPEAKER_TAGGED_ALBUM = 'tagged'

/**
 * The albums a speaker may see in one conference: "Photos of you" first (when
 * the speaker is tagged in at least one visible photo), then albums in creation
 * order, then unfiled. Only albums with at least one visible photo.
 */
export async function getSpeakerAlbums(
  speakerId: string,
  conferenceId: string,
  /** From `isAcceptedSpeaker` for the same pair, to read it once per page. */
  accepted?: boolean,
): Promise<SpeakerAlbum[]> {
  const isAccepted =
    accepted ?? (await isAcceptedSpeaker(speakerId, conferenceId))
  // groq-global-scoped: an open root filter carrying `conference._ref ==
  // $conferenceId`; closed by each use below. SPEAKER_VISIBLE is a constant.
  const visible = `*[_type == "imageGallery" && conference._ref == $conferenceId && ${SPEAKER_VISIBLE}`
  const result = await clientReadUncached.fetch<{
    tagged: { photoCount: number; cover: GalleryImageWithSpeakers | null }
    folders: SpeakerAlbum[] | null
    unfiled: { photoCount: number; cover: GalleryImageWithSpeakers | null }
  }>(
    // groq-global-scoped: every root filter carries `conference._ref == $conferenceId`.
    `{
      "tagged": {
        "photoCount": count(${visible} && $speakerId in speakers[]._ref]),
        "cover": ${visible} && $speakerId in speakers[]._ref] | order(date asc, _id asc)[0]{ ${ALBUM_PHOTO_FIELDS} }
      },
      "folders": *[_type == "galleryFolder" && conference._ref == $conferenceId] | order(_createdAt asc) {
        _id, name, visibility,
        "photoCount": count(${visible} && folder._ref == ^._id]),
        "cover": ${visible} && folder._ref == ^._id] | order(date asc, _id asc)[0]{ ${ALBUM_PHOTO_FIELDS} }
      },
      "unfiled": {
        "photoCount": count(${visible} && !defined(folder)]),
        "cover": ${visible} && !defined(folder)] | order(date asc, _id asc)[0]{ ${ALBUM_PHOTO_FIELDS} }
      }
    }`,
    { conferenceId, speakerId, isAccepted },
    { cache: 'no-store' },
  )
  const albums = [
    {
      _id: SPEAKER_TAGGED_ALBUM,
      name: 'Photos of you',
      visibility: 'tagged' as const,
      ...(result?.tagged ?? { photoCount: 0, cover: null }),
    },
    ...(result?.folders ?? []),
    {
      _id: 'none',
      name: null,
      visibility: 'public' as const,
      ...(result?.unfiled ?? { photoCount: 0, cover: null }),
    },
  ]
  return albums.filter((a) => a.photoCount > 0)
}

/**
 * One page of an album's photos the speaker may see. `album` is a folder id,
 * `'none'` (unfiled), or `'tagged'` (all visible photos the speaker is tagged
 * in); a foreign folder id simply matches nothing.
 */
export async function getSpeakerAlbumPhotos(
  speakerId: string,
  conferenceId: string,
  album: string,
  page: { offset: number; limit: number },
): Promise<GalleryImageWithSpeakers[]> {
  const isAccepted = await isAcceptedSpeaker(speakerId, conferenceId)
  return (
    (await clientReadUncached.fetch<GalleryImageWithSpeakers[]>(
      // groq-global-scoped: `conference._ref == $conferenceId` is literal here;
      // SPEAKER_VISIBLE and ALBUM_PHOTO_FIELDS are constants.
      `*[_type == "imageGallery" && conference._ref == $conferenceId && ${SPEAKER_VISIBLE}
        && (($album == "none" && !defined(folder))
            || ($album == "tagged" && $speakerId in speakers[]._ref)
            || folder._ref == $album)
      ] | order(date asc, _id asc) [$offset...$end] { ${ALBUM_PHOTO_FIELDS} }`,
      {
        conferenceId,
        speakerId,
        isAccepted,
        album,
        offset: page.offset,
        end: page.offset + page.limit,
      },
      { cache: 'no-store' },
    )) ?? []
  )
}

/**
 * How many photos the speaker is tagged in and may see in one conference (the
 * dashboard header count). Same visibility rule as the albums.
 */
export async function countSpeakerOwnPhotos(
  speakerId: string,
  conferenceId: string,
  /** From `isAcceptedSpeaker` for the same pair, to read it once per page. */
  accepted?: boolean,
): Promise<number> {
  const isAccepted =
    accepted ?? (await isAcceptedSpeaker(speakerId, conferenceId))
  return (
    (await clientReadUncached.fetch<number>(
      // groq-global-scoped: `conference._ref == $conferenceId` is literal here;
      // SPEAKER_VISIBLE is a constant.
      `count(*[_type == "imageGallery" && conference._ref == $conferenceId && $speakerId in speakers[]._ref && ${SPEAKER_VISIBLE}])`,
      { conferenceId, speakerId, isAccepted },
      { cache: 'no-store' },
    )) ?? 0
  )
}

/**
 * The dashboard's albums and header count for one edition, with ONE
 * accepted-status read. A failed read hides the photos, never the edition.
 */
export async function getSpeakerDashboardPhotos(
  speakerId: string,
  conferenceId: string,
): Promise<{ albums: SpeakerAlbum[]; ownPhotoCount: number }> {
  try {
    const accepted = await isAcceptedSpeaker(speakerId, conferenceId)
    const [albums, ownPhotoCount] = await Promise.all([
      getSpeakerAlbums(speakerId, conferenceId, accepted),
      countSpeakerOwnPhotos(speakerId, conferenceId, accepted),
    ])
    return { albums, ownPhotoCount }
  } catch (error) {
    console.error(`Could not read albums for ${conferenceId}`, error)
    return { albums: [], ownPhotoCount: 0 }
  }
}

/**
 * Whether `edition` is one of the speaker's editions in the organization: the
 * request's own edition, or one where a talk, photo, badge or travel support
 * names them (the same set `/cfp/list` lists). `edition` is client input.
 */
export async function isSpeakerEdition(
  speakerId: string,
  edition: string,
  orgId: string,
  currentConferenceId: string,
): Promise<boolean> {
  const n = await clientReadUncached.fetch<number>(
    // groq-global-scoped: `organization._ref == $orgId` is literal.
    groq`count(*[_type == "conference" && _id == $edition && organization._ref == $orgId && (
      _id == $currentConferenceId ||
      count(*[_type in ["talk", "imageGallery", "travelSupport", "speakerBadge"] && conference->organization._ref == $orgId && conference._ref == ^._id && references($speakerId)]) > 0
    )])`,
    { speakerId, edition, orgId, currentConferenceId },
    { cache: 'no-store' },
  )
  return n === 1
}

/**
 * Whether a photo of any edition of this organization in a non-public album holds the asset.
 * Social attach refuses such an asset (#2263). A failed read refuses too.
 */
export async function isAssetInPrivateAlbum(
  assetId: string,
  orgId: string,
): Promise<boolean> {
  try {
    const n = await clientReadUncached.fetch<number>(
      // groq-global-scoped: `conference->organization._ref == $orgId` is
      // literal; the interpolation is the PUBLIC_PHOTO constant.
      groq`count(*[_type == "imageGallery" && conference->organization._ref == $orgId && image.asset._ref == $assetId && !${PUBLIC_PHOTO}])`,
      { assetId, orgId },
      { cache: 'no-store' },
    )
    return n !== 0
  } catch {
    return true
  }
}
