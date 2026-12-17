import { groq } from 'next-sanity'
import {
  clientWrite,
  clientReadCached,
  clientReadUncached,
} from '@/lib/sanity/client'
import { mergeConference, mergeConferences } from '@/lib/conference/merge'
import { deleteImageAssetIfOrphaned } from '@/lib/sanity/orphaned-asset'
import { createReference } from '@/lib/sanity/helpers'
import { logger } from '@/lib/logger'
import { GALLERY_CONSTANTS } from './constants'
import { publishSpeakerTaggedEvent } from './events'
import type {
  CreateGalleryImageInput,
  UpdateGalleryImageInput,
  GalleryImageWithSpeakers,
  GalleryImageFilter,
  GalleryImageResponse,
  Uploadable,
} from './types'
import { SPEAKER_IMAGE_URL } from '@/lib/speaker/image-groq'
import { PUBLIC_PHOTO } from './public-photo'

/**
 * Wrapper function for API parity - accepts file and data separately
 */
export function createGalleryImage(
  file: Uploadable,
  data: Omit<CreateGalleryImageInput, 'file'>,
): Promise<GalleryImageResponse>
/**
 * Upload image asset and create gallery image document
 */
export function createGalleryImage(
  input: CreateGalleryImageInput,
): Promise<GalleryImageResponse>
export async function createGalleryImage(
  fileOrInput: Uploadable | CreateGalleryImageInput,
  data?: Omit<CreateGalleryImageInput, 'file'>,
): Promise<GalleryImageResponse> {
  try {
    const input = data
      ? { file: fileOrInput as Uploadable, ...data }
      : (fileOrInput as CreateGalleryImageInput)

    const {
      file,
      photographer,
      date,
      location,
      conference,
      featured = false,
      speakers = [],
      imageAlt,
      folder,
    } = input

    if (!photographer || !date || !location || !conference) {
      const missingFields = []
      if (!photographer) missingFields.push('photographer')
      if (!date) missingFields.push('date')
      if (!location) missingFields.push('location')
      if (!conference) missingFields.push('conference')
      logger.error('Missing required fields for gallery image', {
        missingFields,
      })
      return {
        error: `Missing required fields: ${missingFields.join(', ')}`,
        status: 400,
      }
    }

    let assetRef
    if ((file as { _type?: string })?._type === 'reference') {
      assetRef = file as { _type: 'reference'; _ref: string }
    } else {
      try {
        const uploadedAsset = await clientWrite.assets.upload(
          'image',
          file as Uploadable,
          {
            filename: (file as File).name || 'image',
            contentType: (file as File).type || 'image/jpeg',
          },
        )
        assetRef = createReference(uploadedAsset._id)
      } catch (uploadError) {
        logger.error('Failed to upload asset to Sanity', {
          error:
            uploadError instanceof Error
              ? uploadError.message
              : 'Unknown error',
          filename: (file as File).name,
        })
        return {
          error: 'Failed to upload image to storage',
          status: 500,
        }
      }
    }

    const document = {
      _type: 'imageGallery',
      image: {
        _type: 'image',
        asset: assetRef,
        ...(imageAlt ? { alt: imageAlt } : {}),
      },
      photographer,
      date,
      location,
      conference: createReference(conference),
      ...(folder ? { folder: createReference(folder) } : {}),
      featured,
      speakers: Array.from(new Set(speakers))
        .filter(Boolean)
        .map((speakerId) => ({
          ...createReference(speakerId),
          _key: `speaker-${speakerId}`,
        })),
    }

    const created = await clientWrite.create(document)

    const image = await getGalleryImage(created._id, conference)

    if (image && speakers.length > 0) {
      await publishSpeakerTaggedEvent(image, speakers)
    }

    return { image: image || undefined }
  } catch (error) {
    logger.error('Error creating gallery image', {
      error: error instanceof Error ? error.message : 'Unknown error',
      stack: error instanceof Error ? error.stack : undefined,
    })
    return {
      error:
        error instanceof Error
          ? error.message
          : 'Failed to create gallery image',
      status: 500,
    }
  }
}

/**
 * Update an existing gallery image.
 *
 * TENANT SCOPING (#616): `conferenceId` is the REQUEST's conference, already
 * proven to own `id` by the router's `requireImageInConference` guard. The by-id
 * read below carries the predicate too — two independent controls, and a
 * foreign id refuses with the same 404 as a nonexistent one.
 */
export async function updateGalleryImage(
  id: string,
  patch: UpdateGalleryImageInput,
  conferenceId: string,
  _rev: string,
  actorId?: string,
): Promise<GalleryImageResponse> {
  try {
    let originalSpeakerIds: string[] = []
    let untaggedSpeakerIds: string[] = []
    let allowedSpeakers: string[] = []
    if (patch.speakers !== undefined) {
      const original = await clientReadUncached.fetch<{
        speakers?: Array<{ _ref: string }>
        untaggedSpeakers?: Array<{ _ref: string }>
      } | null>(
        groq`*[_type == "imageGallery" && conference._ref == $conferenceId && _id == $id][0]{ speakers, untaggedSpeakers }`,
        { id, conferenceId },
      )
      if (!original) {
        // Foreign or nonexistent — indistinguishable by design.
        return { error: 'Gallery image not found', status: 404 }
      }
      originalSpeakerIds = (original.speakers || []).map((s) => s._ref)
      untaggedSpeakerIds = (original.untaggedSpeakers || []).map((s) => s._ref)
    }

    const updatePatch: Record<string, unknown> = {}

    if (patch.photographer !== undefined)
      updatePatch.photographer = patch.photographer
    if (patch.date !== undefined) updatePatch.date = patch.date
    if (patch.location !== undefined) updatePatch.location = patch.location
    if (patch.conference !== undefined)
      updatePatch.conference = createReference(patch.conference)
    if (patch.featured !== undefined) updatePatch.featured = patch.featured
    // `null` files the photo as unfiled (public); the router proved the folder
    // is this conference's before calling.
    if (patch.folder) updatePatch.folder = createReference(patch.folder)
    if (patch.speakers !== undefined) {
      const requestedSpeakers = Array.from(new Set(patch.speakers)).filter(
        Boolean,
      )

      // Filter out speakers who have previously untagged themselves from this image.
      // This respects user privacy choices - once a speaker untags themselves,
      // they cannot be re-tagged in that photo (GDPR "right to object").
      allowedSpeakers = requestedSpeakers.filter(
        (speakerId) => !untaggedSpeakerIds.includes(speakerId),
      )

      if (requestedSpeakers.length !== allowedSpeakers.length) {
        const blockedCount = requestedSpeakers.length - allowedSpeakers.length
        logger.warn('Some speakers blocked from being re-tagged', {
          imageId: id,
          blockedCount,
          requestedCount: requestedSpeakers.length,
        })
      }

      updatePatch.speakers = allowedSpeakers.map((speakerId) => ({
        ...createReference(speakerId),
        _key: `speaker-${speakerId}`,
      }))
    }

    if (patch.file) {
      const assetRef =
        (patch.file as { _type?: string })._type === 'reference'
          ? (patch.file as { _type: 'reference'; _ref: string })
          : createReference(
              (
                await clientWrite.assets.upload(
                  'image',
                  patch.file as Uploadable,
                  {
                    filename: (patch.file as File).name || 'image',
                    contentType: (patch.file as File).type || 'image/jpeg',
                  },
                )
              )._id,
            )

      updatePatch.image = {
        _type: 'image',
        asset: assetRef,
        ...(patch.imageAlt !== undefined ? { alt: patch.imageAlt } : {}),
        ...(patch.hotspot !== undefined ? { hotspot: patch.hotspot } : {}),
        ...(patch.crop !== undefined ? { crop: patch.crop } : {}),
      }
    } else {
      // Update alt text, hotspot, or crop without changing the asset
      if (patch.imageAlt !== undefined) {
        updatePatch['image.alt'] = patch.imageAlt
      }
      if (patch.hotspot !== undefined) {
        updatePatch['image.hotspot'] = patch.hotspot
      }
      if (patch.crop !== undefined) {
        updatePatch['image.crop'] = patch.crop
      }
    }
    const updated = await clientWrite
      .patch(id)
      .ifRevisionId(_rev)
      .set(updatePatch)
      .unset(patch.folder === null ? ['folder'] : [])
      .commit()

    const image = await getGalleryImage(updated._id, conferenceId)

    if (image && patch.speakers !== undefined) {
      // Only notify speakers that were actually allowed (never re-notify
      // speakers who previously untagged themselves).
      const newSpeakerIds = allowedSpeakers.filter(
        (id) => !originalSpeakerIds.includes(id),
      )

      if (newSpeakerIds.length > 0) {
        // Always emit for the in-app notification hub; email is opt-in via
        // `patch.notifySpeakers` and deduplicated per speaker per conference.
        await publishSpeakerTaggedEvent(image, newSpeakerIds, {
          taggedBy: actorId,
          sendEmail: Boolean(patch.notifySpeakers),
        })
      }
    }

    return { image: image || undefined }
  } catch (error) {
    logger.error('Error updating gallery image', {
      error: error instanceof Error ? error.message : 'Unknown error',
      imageId: id,
    })
    return {
      error:
        error instanceof Error
          ? error.message
          : 'Failed to update gallery image',
      status: 500,
    }
  }
}

/**
 * Bulk-tag speakers (and optionally photographer/location) across many photos
 * in ONE Sanity transaction. Respects each photo's `untaggedSpeakers` opt-out
 * list and sends at most ONE notification per newly-tagged speaker across the
 * whole batch (instead of one email per photo).
 */
export async function bulkTagGalleryImages(
  ids: string[],
  input: {
    speakers: string[]
    photographer?: string
    location?: string
    notifySpeakers?: boolean
  },
  conferenceId: string,
  actorId?: string,
): Promise<{ updated: number; blockedSpeakers: number }> {
  const uniqueIds = Array.from(new Set(ids))
  const requestedSpeakers = Array.from(new Set(input.speakers)).filter(Boolean)

  const docs = await clientReadUncached.fetch<
    Array<{
      _id: string
      _rev: string
      speakers?: Array<{ _ref: string }>
      untaggedSpeakers?: Array<{ _ref: string }>
    }>
  >(
    groq`*[_type == "imageGallery" && conference._ref == $conferenceId && _id in $ids]{
      _id, _rev, speakers, untaggedSpeakers
    }`,
    { conferenceId, ids: uniqueIds },
    { cache: 'no-store' },
  )

  if (docs.length === 0) return { updated: 0, blockedSpeakers: 0 }

  let blockedSpeakers = 0
  // Track the first image each speaker is newly tagged in so each speaker gets
  // at most one notification for the whole bulk operation.
  const firstImageForNewSpeaker = new Map<string, string>()

  let patchedCount = 0
  const tx = clientWrite.transaction()
  for (const doc of docs) {
    const existingIds = (doc.speakers || []).map((s) => s._ref)
    const untaggedIds = new Set((doc.untaggedSpeakers || []).map((s) => s._ref))
    const allowedNew = requestedSpeakers.filter((id) => !untaggedIds.has(id))
    blockedSpeakers += requestedSpeakers.length - allowedNew.length

    const patch: Record<string, unknown> = {}
    if (requestedSpeakers.length > 0) {
      const merged = Array.from(new Set([...existingIds, ...allowedNew]))
      patch.speakers = merged.map((speakerId) => ({
        ...createReference(speakerId),
        _key: `speaker-${speakerId}`,
      }))
      for (const speakerId of allowedNew) {
        if (
          !existingIds.includes(speakerId) &&
          !firstImageForNewSpeaker.has(speakerId)
        ) {
          firstImageForNewSpeaker.set(speakerId, doc._id)
        }
      }
    }
    if (input.photographer) patch.photographer = input.photographer
    if (input.location) patch.location = input.location

    if (Object.keys(patch).length > 0) {
      tx.patch(doc._id, (p) => p.ifRevisionId(doc._rev).set(patch))
      patchedCount++
    }
  }

  if (patchedCount === 0) return { updated: 0, blockedSpeakers }
  await tx.commit()

  if (firstImageForNewSpeaker.size > 0) {
    // Group newly-tagged speakers by their representative image id and publish
    // one event per representative image (each speaker notified at most once).
    const speakersByImage = new Map<string, string[]>()
    for (const [speakerId, imageId] of firstImageForNewSpeaker) {
      const list = speakersByImage.get(imageId) || []
      list.push(speakerId)
      speakersByImage.set(imageId, list)
    }
    for (const [imageId, speakerIds] of speakersByImage) {
      const image = await getGalleryImage(imageId, conferenceId)
      if (image) {
        await publishSpeakerTaggedEvent(image, speakerIds, {
          taggedBy: actorId,
          sendEmail: Boolean(input.notifySpeakers),
        })
      }
    }
  }

  return { updated: docs.length, blockedSpeakers }
}

/**
 * The TENANT an image belongs to — its conference and that conference's org — or
 * `null` when the image does not exist. A by-id read whose ONLY purpose is to be
 * compared against the request's tenant before a mutation is allowed; every
 * gallery mutation takes an image id from client input, so without this check an
 * organizer of tenant A could edit or delete tenant B's photos.
 */
export async function getGalleryImageTenant(id: string): Promise<{
  conferenceId: string | null
  orgId: string | null
  _rev: string
} | null> {
  try {
    // groq-global: resolves the tenant OF a client-supplied image id so the
    // caller can compare it with the request's tenant (an ownership check, not
    // a listing).
    const query = groq`*[_type == "imageGallery" && _id == $id][0]{
      "conferenceId": conference._ref,
      "orgId": conference->organization._ref,
      _rev
    }`
    return await clientReadUncached.fetch(query, { id }, { cache: 'no-store' })
  } catch (error) {
    logger.error('Error resolving gallery image tenant', {
      error: error instanceof Error ? error.message : 'Unknown error',
      imageId: id,
    })
    // FAIL CLOSED: an unknown tenant must not authorize a mutation.
    return null
  }
}

/**
 * Get a single gallery image by ID, WITHIN one conference (#616): a foreign id
 * resolves to `null` exactly like a nonexistent one. Uses uncached client for
 * immediate consistency after mutations.
 */
export async function getGalleryImage(
  id: string,
  conferenceId: string,
): Promise<GalleryImageWithSpeakers | null> {
  try {
    const query = groq`
      *[_type == "imageGallery" && conference._ref == $conferenceId && _id == $id][0] {
        _id,
        _rev,
        _createdAt,
        _updatedAt,
        image{asset, alt, crop, hotspot},
        "imageUrl": image.asset->url,
        "imageAlt": image.alt,
        photographer,
        date,
        location,
        featured,
        "folder": folder->{_id, name, visibility},
        "hasFolder": defined(folder),
        conference->{
          _id,
          title,
          domains,
          organization
        },
        speakers[]-> {
          _id,
          name,
          "slug": slug.current,
          "image": ${SPEAKER_IMAGE_URL}
        }
      }
    `

    const image =
      await clientReadUncached.fetch<GalleryImageWithSpeakers | null>(query, {
        id,
        conferenceId,
      })
    if (!image) return null
    if (image.conference) {
      image.conference = await mergeConference(image.conference)
    }
    return image
  } catch (error) {
    logger.error('Error fetching gallery image', {
      error: error instanceof Error ? error.message : 'Unknown error',
      imageId: id,
    })
    return null
  }
}

/**
 * The TENANT SCOPE every gallery read must carry (#616): exactly one conference,
 * or exactly one organization (all of that org's conferences — what a speaker's
 * cross-edition "my photos" list needs). There is deliberately no "unscoped"
 * member: a gallery read that cannot name its tenant must not run.
 *
 * A conference scope MAY also name the organization (#1191): a previous-edition
 * read passes a sibling conference id the router already proved belongs to the
 * request's org, and the query carries the org clause too, so a foreign
 * conference id yields nothing even if that proof were bypassed.
 */
export type GalleryScope =
  | { conferenceId: string; orgId?: string }
  | { orgId: string; conferenceId?: undefined }

/**
 * Turn a {@link GalleryScope} into a GROQ predicate + params, or `null` when the
 * scope is blank/absent (fail CLOSED — callers must return empty, never query).
 */
function galleryScopeClause(
  scope: Partial<GalleryScope> | undefined,
): { clause: string; params: Record<string, string> } | null {
  if (scope?.conferenceId && scope.orgId) {
    return {
      clause:
        'conference._ref == $conferenceId && conference->organization._ref == $orgId',
      params: { conferenceId: scope.conferenceId, orgId: scope.orgId },
    }
  }
  if (scope?.conferenceId) {
    return {
      clause: 'conference._ref == $conferenceId',
      params: { conferenceId: scope.conferenceId },
    }
  }
  if (scope?.orgId) {
    return {
      clause: 'conference->organization._ref == $orgId',
      params: { orgId: scope.orgId },
    }
  }
  return null
}

/**
 * FAIL CLOSED (#2263): a read is public-only unless the caller opts in with
 * `includePrivate: true` (admin surfaces only). Public-only adds
 * {@link PUBLIC_PHOTO}, which hides photos in `speakers` and `tagged` albums.
 */
function visibilityClause(options?: { includePrivate?: boolean }): string {
  return options?.includePrivate === true ? '' : `&& ${PUBLIC_PHOTO}`
}

/**
 * Count gallery images within ONE tenant scope.
 *
 * TENANT SCOPING (#616): a {@link GalleryScope} is REQUIRED and its predicate is
 * unconditional — see {@link getGalleryImages} for why. A blank scope fails
 * CLOSED (returns 0) rather than counting the whole dataset.
 */
export async function getGalleryImageCount(
  filter: GalleryImageFilter & GalleryScope,
  useCache = true,
  options?: { includePrivate?: boolean },
): Promise<number> {
  const scope = galleryScopeClause(filter)
  if (!scope) {
    logger.error(
      'getGalleryImageCount called without a tenant scope; returning 0 (#616)',
    )
    return 0
  }
  const visibility = visibilityClause(options)
  try {
    // groq-global-scoped: `scope.clause` is galleryScopeClause() — always exactly
    // `conference._ref == $conferenceId`, `conference->organization._ref ==
    // $orgId`, or both (a previous-edition read, #1191), and a blank scope failed
    // CLOSED (returned 0) above the query.
    const query = groq`
      count(*[_type == "imageGallery"
        && ${scope.clause}
        && (!defined($featured) || featured == $featured)
        && (!defined($speakerId) || $speakerId in speakers[]._ref)
        && (!defined($untagged) || !$untagged || !defined(speakers) || count(speakers) == 0)
        && (!defined($dateFrom) || date >= $dateFrom)
        && (!defined($dateTo) || date <= $dateTo)
        && (!defined($photographerSearch) || photographer match $photographerSearch)
        && (!defined($locationSearch) || location match $locationSearch)
        && (!defined($folder) || ($folder == "none" && !defined(folder)) || folder._ref == $folder)
        ${visibility}
      ])
    `

    const queryParams: Record<string, unknown> = {
      ...scope.params,
      featured: filter?.featured ?? null,
      speakerId: filter?.speakerId ?? null,
      untagged: filter?.untagged ?? null,
      dateFrom: filter?.dateFrom ?? null,
      dateTo: filter?.dateTo ?? null,
      photographerSearch: filter?.photographerSearch
        ? `*${filter.photographerSearch}*`
        : null,
      locationSearch: filter?.locationSearch
        ? `*${filter.locationSearch}*`
        : null,
      folder: filter?.folder ?? null,
    }

    const client = useCache ? clientReadCached : clientReadUncached
    // noStale: a refill after expireGalleryCaches must not re-cache a stale
    // APICDN answer that still lists a now-private photo.
    return (
      (await client.fetch(query, queryParams, { cacheMode: 'noStale' })) || 0
    )
  } catch (error) {
    logger.error('Error fetching gallery image count', {
      error: error instanceof Error ? error.message : 'Unknown error',
    })
    return 0
  }
}

/**
 * Get gallery images within ONE tenant scope (a conference, or an org's
 * conferences).
 *
 * TENANT SCOPING (#616). A {@link GalleryScope} is REQUIRED and its predicate is
 * UNCONDITIONAL. Both properties are load-bearing; the previous filter read
 * `(!defined($conferenceId) || conference._ref == $conferenceId ||
 * !defined(conference))`, which
 *   1. returned the WHOLE dataset's images when no id was passed (the speaker
 *      "my photos" queries and the unknown-host branch of
 *      `getConferenceForDomain` both did exactly that), and
 *   2. leaked every conference-LESS image into every tenant's gallery via the
 *      `!defined(conference)` arm.
 * An image that references no conference now belongs to no tenant and is
 * returned to nobody; `createGalleryImage` has always required a conference, so
 * only documents hand-made in Studio can be in that state (they must be given a
 * conference to reappear).
 *
 * A blank scope fails CLOSED (returns []) rather than reading globally.
 */
export async function getGalleryImages(
  filter: GalleryImageFilter & GalleryScope,
  options?: { useCache?: boolean; includePrivate?: boolean },
): Promise<GalleryImageWithSpeakers[]> {
  const scope = galleryScopeClause(filter)
  if (!scope) {
    logger.error(
      'getGalleryImages called without a tenant scope; returning [] (#616)',
    )
    return []
  }
  const visibility = visibilityClause(options)
  try {
    const limit = filter?.limit || 100
    const offset = filter?.offset || 0
    const useCache = options?.useCache ?? true

    // groq-global-scoped: `scope.clause` is galleryScopeClause() — always exactly
    // `conference._ref == $conferenceId`, `conference->organization._ref ==
    // $orgId`, or both (a previous-edition read, #1191), and a blank scope failed
    // CLOSED (returned []) above the query.
    const query = groq`
      *[_type == "imageGallery"
        && ${scope.clause}
        && (!defined($featured) || featured == $featured)
        && (!defined($speakerId) || $speakerId in speakers[]._ref)
        && (!defined($untagged) || !$untagged || !defined(speakers) || count(speakers) == 0)
        && (!defined($dateFrom) || date >= $dateFrom)
        && (!defined($dateTo) || date <= $dateTo)
        && (!defined($photographerSearch) || photographer match $photographerSearch)
        && (!defined($locationSearch) || location match $locationSearch)
        && (!defined($folder) || ($folder == "none" && !defined(folder)) || folder._ref == $folder)
        ${visibility}
      ] | order(date asc) [$offset...$end] {
        _id,
        _rev,
        _createdAt,
        _updatedAt,
        image{asset, alt, crop, hotspot},
        "imageUrl": image.asset->url,
        "imageAlt": image.alt,
        photographer,
        date,
        location,
        featured,
        "folder": folder->{_id, name, visibility},
        "hasFolder": defined(folder),
        conference->{
          _id,
          title,
          domains,
          organization
        },
        speakers[]-> {
          _id,
          name,
          "slug": slug.current,
          "image": ${SPEAKER_IMAGE_URL}
        }
      }
    `

    const queryParams: Record<string, unknown> = {
      offset,
      end: offset + limit,
      ...scope.params,
      featured: filter?.featured ?? null,
      speakerId: filter?.speakerId ?? null,
      untagged: filter?.untagged ?? null,
      dateFrom: filter?.dateFrom ?? null,
      dateTo: filter?.dateTo ?? null,
      photographerSearch: filter?.photographerSearch
        ? `*${filter.photographerSearch}*`
        : null,
      locationSearch: filter?.locationSearch
        ? `*${filter.locationSearch}*`
        : null,
      folder: filter?.folder ?? null,
    }

    const client = useCache ? clientReadCached : clientReadUncached
    const images =
      (await client.fetch<GalleryImageWithSpeakers[]>(query, queryParams, {
        cacheMode: 'noStale',
      })) || []
    if (images.length === 0) return []
    const confCache = new Map<string, GalleryImageWithSpeakers['conference']>()
    for (const img of images) {
      if (img.conference && !confCache.has(img.conference._id)) {
        confCache.set(img.conference._id, img.conference)
      }
    }
    const mergedConfs = await mergeConferences(
      Array.from(confCache.values()).filter(
        (c): c is NonNullable<typeof c> => !!c,
      ),
    )
    const confMap = new Map(mergedConfs.map((c) => [c._id, c]))
    return images.map((img) => ({
      ...img,
      conference: img.conference
        ? ((confMap.get(img.conference._id) as typeof img.conference) ??
          img.conference)
        : img.conference,
    }))
  } catch (error) {
    logger.error('Error fetching gallery images', {
      error: error instanceof Error ? error.message : 'Unknown error',
    })
    return []
  }
}

/**
 * Get featured gallery images for ONE conference. `conferenceId` is REQUIRED
 * (tenant scoping, #616) — see {@link getGalleryImages}.
 *
 * An omitted `limit` means "the house default", NOT "everything". The previous
 * fallback of 1000 was effectively unbounded: the homepage never passes a limit
 * (`getConferenceForDomain({ gallery: { featuredOnly: true } })`), so a tenant
 * that features 60 photos would ship all 60 into the flight payload and render
 * 60 carousel dots. `GALLERY_CONSTANTS.LIMITS.FEATURED_IMAGES` is what the band
 * is designed around — `ImageGallery` already slices its own fallback to the
 * same 8 — so it is the default here too. Callers that genuinely want more
 * (admin marketing) pass an explicit limit.
 *
 * `options.useCache` defaults to TRUE (the public pages' behaviour, unchanged).
 * The homepage composer preview passes `false` so an organizer who just
 * featured a photo sees it immediately rather than up to an hour later.
 */
export async function getFeaturedGalleryImages(
  limit: number | undefined,
  conferenceId: string,
  options?: { useCache?: boolean },
): Promise<GalleryImageWithSpeakers[]> {
  // Always public-only (#2263): a featured photo in a private album is hidden.
  return getGalleryImages(
    {
      featured: true,
      limit: limit ?? GALLERY_CONSTANTS.LIMITS.FEATURED_IMAGES,
      conferenceId,
    },
    { useCache: options?.useCache ?? true },
  )
}

/**
 * Delete a gallery image and clean up orphaned assets.
 *
 * TENANT SCOPING (#616): `conferenceId` is the REQUEST's conference, already
 * proven to own `id` by the router's `requireImageInConference` guard. The by-id
 * read below carries the predicate too and the delete is REFUSED when it finds
 * nothing — a foreign id fails exactly like a nonexistent one.
 */
export async function deleteGalleryImage(
  id: string,
  conferenceId: string,
): Promise<boolean> {
  try {
    const data = await clientReadUncached.fetch<{
      assetId?: string | null
    } | null>(
      groq`*[_type=="imageGallery" && conference._ref == $conferenceId && _id==$id][0]{ "assetId": image.asset->_id }`,
      { id, conferenceId },
    )

    if (!data) {
      // Foreign or nonexistent — either way, nothing this tenant may delete.
      return false
    }

    const deleteResult = await clientWrite.delete({
      query: groq`*[_type=="imageGallery" && conference._ref == $conferenceId && _id==$id]`,
      params: { id, conferenceId },
    })

    // If query matched nothing, the document was moved or deleted concurrently.
    if (
      !deleteResult ||
      !deleteResult.documentIds ||
      deleteResult.documentIds.length === 0
    ) {
      return false
    }

    // The shared check (#1200): a failed count keeps the asset, and it never
    // throws, so a gallery document already deleted still reports success.
    await deleteImageAssetIfOrphaned(data.assetId ?? null)

    return true
  } catch (error) {
    logger.error('Error deleting gallery image', {
      error: error instanceof Error ? error.message : 'Unknown error',
      imageId: id,
    })
    return false
  }
}

/**
 * Untag a speaker from a gallery image
 * This removes the speaker from the speakers array and adds them to untaggedSpeakers
 * to prevent future re-tagging
 *
 * TENANT SCOPING (#616): `orgId` is the REQUEST's org, already proven to own
 * `imageId` by the router's `requireImageInOrg` guard (org, not conference, so a
 * speaker can untag themselves across editions). The by-id read carries the
 * predicate too — a foreign id reads as 'Image not found', same as nonexistent.
 */
export async function untagSpeakerFromImage(
  imageId: string,
  speakerId: string,
  orgId: string,
  _rev: string,
): Promise<{ success: boolean; error?: string }> {
  try {
    const image = await clientReadUncached.fetch<{
      speakers?: Array<{ _ref: string; _key: string }>
      untaggedSpeakers?: Array<{ _ref: string; _key: string }>
    }>(
      groq`*[_type == "imageGallery" && conference->organization._ref == $orgId && _id == $imageId][0]{ speakers, untaggedSpeakers }`,
      { imageId, orgId },
    )

    if (!image) {
      return { success: false, error: 'Image not found' }
    }

    const currentSpeakers = image.speakers || []
    const currentUntagged = image.untaggedSpeakers || []

    const speakerToRemove = currentSpeakers.find((s) => s._ref === speakerId)
    if (!speakerToRemove) {
      return { success: false, error: 'Speaker is not tagged in this image' }
    }

    const isAlreadyUntagged = currentUntagged.some((s) => s._ref === speakerId)

    const patch = clientWrite
      .patch(imageId)
      .ifRevisionId(_rev)
      .unset([`speakers[_key=="${speakerToRemove._key}"]`])

    if (!isAlreadyUntagged) {
      patch.setIfMissing({ untaggedSpeakers: [] })
      patch.append('untaggedSpeakers', [
        {
          ...createReference(speakerId),
          _key: `untagged-${speakerId}`,
        },
      ])
    }

    await patch.commit()

    return { success: true }
  } catch (error) {
    logger.error('Error untagging speaker from image', {
      error: error instanceof Error ? error.message : 'Unknown error',
      imageId,
      speakerId,
    })
    return {
      success: false,
      error:
        error instanceof Error
          ? error.message
          : 'Failed to untag speaker from image',
    }
  }
}
