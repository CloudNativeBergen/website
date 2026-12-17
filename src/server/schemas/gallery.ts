import { z } from 'zod'
import { GALLERY_FOLDER_VISIBILITIES } from '@/lib/gallery/public-photo'

const notDraft = (id: string) => !id.startsWith('drafts.')
const folderId = z
  .string()
  .min(1)
  .max(200)
  .refine(notDraft, 'Draft ids are not accepted')
const photoId = z.string().min(1).refine(notDraft, 'Draft ids are not accepted')
const visibility = z.enum(GALLERY_FOLDER_VISIBILITIES)
const imageIds = z.array(photoId).min(1).max(100)

export const galleryImageCreateSchema = z.object({
  photographer: z.string().min(1, 'Photographer name is required'),
  date: z.string().datetime('Date must be a valid ISO 8601 datetime'),
  location: z.string().min(1, 'Location is required'),
  conference: z.string().min(1, 'Conference is required'),
  featured: z.boolean().optional(),
  speakers: z.array(z.string()).optional(),
  imageAlt: z.string().optional(),
  folder: folderId.optional(),
})

export const galleryImageUpdateSchema = z.object({
  id: photoId,
  photographer: z.string().min(1).optional(),
  date: z
    .string()
    .datetime('Date must be a valid ISO 8601 datetime')
    .optional(),
  location: z.string().min(1).optional(),
  conference: z.string().min(1).optional(),
  featured: z.boolean().optional(),
  speakers: z.array(z.string()).optional(),
  imageAlt: z.string().optional(),
  /** A folder id of this conference, or `null` to unfile (public). */
  folder: folderId.nullable().optional(),
  notifySpeakers: z.boolean().optional().default(false),
  hotspot: z
    .object({
      x: z.number().min(0).max(1),
      y: z.number().min(0).max(1),
      width: z.number().min(0).max(1),
      height: z.number().min(0).max(1),
    })
    .optional(),
  crop: z
    .object({
      top: z.number().min(0).max(1),
      bottom: z.number().min(0).max(1),
      left: z.number().min(0).max(1),
      right: z.number().min(0).max(1),
    })
    .optional(),
})

export const galleryImageFilterSchema = z.object({
  /**
   * An OPAQUE edition selector (#1191): the id of one of the organization's
   * previous editions as listed by `gallery.admin.editions`, or the current
   * conference. The server validates it against the set it resolved itself;
   * it is never trusted as a scope on its own.
   */
  edition: z.string().min(1).max(200).optional(),
  featured: z.boolean().optional(),
  speakerId: z.string().optional(),
  untagged: z.boolean().optional(),
  dateFrom: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be in YYYY-MM-DD format')
    .optional(),
  dateTo: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be in YYYY-MM-DD format')
    .optional(),
  photographerSearch: z.string().optional(),
  locationSearch: z.string().optional(),
  /** A folder id, or `'none'` for unfiled photos. */
  folder: folderId.optional(),
  limit: z.number().max(100).default(50),
  offset: z.number().min(0).default(0),
})

export const galleryImageDeleteSchema = z.object({
  id: z.string().min(1, 'Image ID is required'),
})

export const galleryImageToggleFeaturedSchema = z.object({
  id: photoId,
  featured: z.boolean(),
})

export const galleryImageUntagSelfSchema = z.object({
  imageId: z.string().min(1, 'Image ID is required'),
})

export const galleryFolderListSchema = z.object({
  edition: z.string().min(1).max(200).optional(),
})

export const galleryFolderCreateSchema = z.object({
  name: z.string().trim().min(1).max(100),
  // Required, no default: the organizer must choose (#2263).
  visibility,
})

export const galleryFolderUpdateSchema = z.object({
  id: folderId,
  name: z.string().trim().min(1).max(100).optional(),
  visibility: visibility.optional(),
})

export const galleryFolderDeleteSchema = z.object({ id: folderId })

export const galleryImageMoveSchema = z.object({
  ids: imageIds,
  /** Target folder id, or `null` for unfiled (public). */
  folder: folderId.nullable(),
})

export const galleryImageFeatureBulkSchema = z.object({
  ids: imageIds,
  featured: z.boolean(),
})

export const galleryImageTagBulkSchema = z
  .object({
    ids: imageIds,
    speakers: z.array(z.string().min(1).max(200)).max(50).default([]),
    photographer: z.string().min(1).max(200).optional(),
    location: z.string().min(1).max(200).optional(),
    notifySpeakers: z.boolean().optional().default(false),
  })
  .refine(
    (v) => v.speakers.length > 0 || !!v.photographer || !!v.location,
    'Provide at least one field to update',
  )

/**
 * One page of a speaker dashboard album. `edition` is checked on the server
 * against the speaker's own editions; `album` is a folder id or `'none'`.
 * `cursor` is the offset (tRPC `useInfiniteQuery` fills it in).
 */
export const speakerAlbumPhotosSchema = z.object({
  edition: folderId,
  album: folderId,
  cursor: z.number().int().min(0).default(0),
  limit: z.number().int().min(1).max(100).default(48),
})
