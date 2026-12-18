import { TRPCError } from '@trpc/server'
import {
  browsableGalleryEditions,
  requireCurrentConference,
  requireCurrentOrgId,
} from '@/server/tenancy'
import {
  adminProcedure,
  protectedProcedure,
  resolveConferenceId,
  router,
} from '../trpc'
import {
  galleryImageUpdateSchema,
  galleryImageFilterSchema,
  galleryImageDeleteSchema,
  galleryImageToggleFeaturedSchema,
  galleryImageUntagSelfSchema,
  galleryFolderListSchema,
  galleryFolderCreateSchema,
  galleryFolderUpdateSchema,
  galleryFolderDeleteSchema,
  galleryImageMoveSchema,
  galleryImageFeatureBulkSchema,
  galleryImageTagBulkSchema,
  speakerAlbumPhotosSchema,
} from '@/server/schemas/gallery'
import {
  createGalleryFolder,
  deleteGalleryFolder,
  expireGalleryCaches,
  getGalleryFolderTenant,
  getSpeakerAlbumPhotos,
  isSpeakerEdition,
  listGalleryFolders,
  moveGalleryImages,
  readGalleryImagesInConference,
  setGalleryImagesFeatured,
  SPEAKER_TAGGED_ALBUM,
  updateGalleryFolder,
} from '@/lib/gallery/folders'
import {
  getGalleryImages,
  getGalleryImageCount,
  getGalleryImageTenant,
  updateGalleryImage,
  bulkTagGalleryImages,
  deleteGalleryImage,
  untagSpeakerFromImage,
} from '@/lib/gallery/sanity'
import { requireSpeakersInCurrentOrg } from '../tenancy'
import type { GalleryScope } from '@/lib/gallery/sanity'

/**
 * Every gallery mutation takes an image id from CLIENT INPUT, so each one must
 * prove the image belongs to the caller's tenant before touching it — otherwise
 * an organizer of tenant A can edit or delete tenant B's photos by id. Admin
 * mutations require the CONFERENCE (the surface they manage); the speaker's
 * self-untag requires only the ORG, so it keeps working across editions.
 * Fails closed: a missing image, or one with no conference, is NOT_FOUND.
 */
async function requireImageInConference(
  imageId: string,
): Promise<{ conferenceId: string; _rev: string }> {
  const conferenceId = await resolveConferenceId()
  const tenant = await getGalleryImageTenant(imageId)
  if (!tenant?.conferenceId || tenant.conferenceId !== conferenceId) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Gallery image not found for this conference',
    })
  }
  return { conferenceId, _rev: tenant._rev }
}

async function requireImageInOrg(
  imageId: string,
): Promise<{ orgId: string; _rev: string }> {
  const orgId = await requireCurrentOrgId()
  const tenant = await getGalleryImageTenant(imageId)
  if (!tenant?.orgId || tenant.orgId !== orgId) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Gallery image not found',
    })
  }
  return { orgId, _rev: tenant._rev }
}

/**
 * A client-supplied album id must be the request conference's. A foreign and
 * a missing album get the SAME not-found, and this runs BEFORE any photo is
 * read or written (no existence oracle).
 */
export async function requireFolderInConference(
  folderId: string,
): Promise<{ conferenceId: string }> {
  const conferenceId = await resolveConferenceId()
  const tenant = await getGalleryFolderTenant(folderId)
  if (!tenant?.conferenceId || tenant.conferenceId !== conferenceId) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Album not found' })
  }
  return { conferenceId }
}

/**
 * Every id must be a photo of `conferenceId`; one foreign or missing id
 * refuses the whole call with NOT_FOUND.
 */
async function requireImagesInConference(ids: string[], conferenceId: string) {
  const unique = [...new Set(ids)]
  const found = await readGalleryImagesInConference(unique, conferenceId)
  if (found.length !== unique.length) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Gallery image not found for this conference',
    })
  }
  return found
}

/**
 * The READ scope for an admin gallery listing (#1191). No selector, or the
 * current conference, is the plain single-edition read. Any other selector
 * must be one of the organization's PREVIOUS editions — a set the server
 * resolves from the request's conference, never from the client — and is
 * refused with NOT_FOUND before any image query runs. A previous-edition scope
 * carries the organization too, so the GROQ predicate is a second, independent
 * control against a foreign conference id.
 */
async function resolveGalleryReadScope(
  edition: string | undefined,
): Promise<GalleryScope & { conferenceId: string }> {
  const conference = await requireCurrentConference()
  if (!edition || edition === conference._id) {
    return { conferenceId: conference._id }
  }
  const { orgId, previous } = await browsableGalleryEditions(conference)
  if (!orgId || !previous.some((e) => e._id === edition)) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Gallery edition not found for this organization',
    })
  }
  return { conferenceId: edition, orgId }
}

export const galleryRouter = router({
  admin: router({
    list: adminProcedure
      .input(galleryImageFilterSchema)
      .query(async ({ input }) => {
        try {
          // `resolveConferenceId` THROWS on an unresolvable host. The previous
          // `if (!conference)` guard never fired — `getConferenceForDomain`
          // returns a truthy `{} as Conference` — so an unknown host reached the
          // query with `conferenceId: undefined` and read every tenant's images.
          const scope = await resolveGalleryReadScope(input.edition)

          const images = await getGalleryImages(
            {
              ...scope,
              featured: input.featured,
              speakerId: input.speakerId,
              untagged: input.untagged,
              dateFrom: input.dateFrom,
              dateTo: input.dateTo,
              photographerSearch: input.photographerSearch,
              locationSearch: input.locationSearch,
              folder: input.folder,
              limit: input.limit,
              offset: input.offset,
            },
            // Admin sees every album (#2263): an explicit opt-in.
            { useCache: false, includePrivate: true },
          )
          return images
        } catch (error) {
          if (error instanceof TRPCError) throw error
          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed to fetch gallery images',
            cause: error,
          })
        }
      }),

    update: adminProcedure
      .input(galleryImageUpdateSchema)
      .mutation(async ({ input, ctx }) => {
        try {
          const { id, ...updateData } = input
          // Guard before fetch: the album is checked before the photo is read.
          if (updateData.folder)
            await requireFolderInConference(updateData.folder)
          const { conferenceId, _rev } = await requireImageInConference(id)
          // A patch may not MOVE an image to another tenant's conference.
          if (updateData.conference && updateData.conference !== conferenceId) {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: 'Cannot reassign a gallery image to another conference',
            })
          }
          // REFERENCE INJECTION (#730): `speakers[]` is client input written
          // straight into a reference array, and a tag also pushes a "you were
          // tagged" notification into that person's hub. Only people this org
          // already has standing over may be tagged.
          if (updateData.speakers && updateData.speakers.length > 0) {
            await requireSpeakersInCurrentOrg(updateData.speakers)
          }
          const res = await updateGalleryImage(
            id,
            updateData,
            conferenceId,
            _rev,
            ctx.speaker._id,
          )
          if (!res.image) {
            throw new TRPCError({
              code: 'INTERNAL_SERVER_ERROR',
              message: res.error || 'Failed to update gallery image',
            })
          }
          if (updateData.folder !== undefined) expireGalleryCaches(conferenceId)
          return res.image
        } catch (error) {
          if (error instanceof TRPCError) throw error
          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed to update gallery image',
            cause: error,
          })
        }
      }),

    delete: adminProcedure
      .input(galleryImageDeleteSchema)
      .mutation(async ({ input }) => {
        try {
          const { conferenceId } = await requireImageInConference(input.id)
          const ok = await deleteGalleryImage(input.id, conferenceId)
          if (!ok) {
            throw new TRPCError({
              code: 'INTERNAL_SERVER_ERROR',
              message: 'Failed to delete gallery image',
            })
          }
          return { success: ok }
        } catch (error) {
          if (error instanceof TRPCError) throw error
          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed to delete gallery image',
            cause: error,
          })
        }
      }),

    toggleFeatured: adminProcedure
      .input(galleryImageToggleFeaturedSchema)
      .mutation(async ({ input }) => {
        try {
          const { conferenceId, _rev } = await requireImageInConference(
            input.id,
          )
          // Same rule as setFeaturedBulk: a non-public photo is never featured.
          if (input.featured) {
            const [photo] = await readGalleryImagesInConference(
              [input.id],
              conferenceId,
            )
            if (!photo?.isPublic) {
              throw new TRPCError({
                code: 'BAD_REQUEST',
                message: 'Photos in a non-public album cannot be featured',
              })
            }
          }
          const res = await updateGalleryImage(
            input.id,
            { featured: input.featured },
            conferenceId,
            _rev,
          )
          if (!res.image) {
            throw new TRPCError({
              code: 'INTERNAL_SERVER_ERROR',
              message: res.error || 'Failed to toggle featured status',
            })
          }
          return res.image
        } catch (error) {
          if (error instanceof TRPCError) throw error
          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed to toggle featured status',
            cause: error,
          })
        }
      }),

    /**
     * File photos into an album, or unfile them (`folder: null`, public). The
     * album is checked before any photo is read; one foreign photo id refuses
     * the whole move. Writes are one transaction.
     */
    move: adminProcedure
      .input(galleryImageMoveSchema)
      .mutation(async ({ input }) => {
        const conferenceId = input.folder
          ? (await requireFolderInConference(input.folder)).conferenceId
          : await resolveConferenceId()
        const found = await requireImagesInConference(input.ids, conferenceId)
        await moveGalleryImages(
          found.map((f) => f._id),
          conferenceId,
          input.folder,
        )
        return { moved: found.length }
      }),

    /**
     * Feature or unfeature many photos in one call. Featuring SKIPS photos in
     * a non-public album (they never show publicly) and reports how many.
     */
    setFeaturedBulk: adminProcedure
      .input(galleryImageFeatureBulkSchema)
      .mutation(async ({ input }) => {
        const conferenceId = await resolveConferenceId()
        const found = await requireImagesInConference(input.ids, conferenceId)
        const eligible = input.featured
          ? found.filter((f) => f.isPublic)
          : found
        await setGalleryImagesFeatured(
          eligible.map((f) => f._id),
          conferenceId,
          input.featured,
        )
        return {
          updated: eligible.length,
          skipped: found.length - eligible.length,
        }
      }),

    /**
     * Tag speakers (and optionally photographer/location) on many photos in
     * one transaction. Every photo id must belong to this conference and every
     * speaker id must belong to this org.
     */
    tagBulk: adminProcedure
      .input(galleryImageTagBulkSchema)
      .mutation(async ({ input, ctx }) => {
        try {
          const conferenceId = await resolveConferenceId()
          const found = await requireImagesInConference(input.ids, conferenceId)
          if (input.speakers.length > 0) {
            await requireSpeakersInCurrentOrg(input.speakers)
          }
          return await bulkTagGalleryImages(
            found.map((f) => f._id),
            {
              speakers: input.speakers,
              photographer: input.photographer,
              location: input.location,
              notifySpeakers: input.notifySpeakers,
            },
            conferenceId,
            ctx.speaker._id,
          )
        } catch (error) {
          if (error instanceof TRPCError) throw error
          const status = (error as { statusCode?: number })?.statusCode
          if (status === 409) {
            throw new TRPCError({
              code: 'CONFLICT',
              message:
                'One or more photos were modified concurrently. Refresh and try again.',
              cause: error,
            })
          }
          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed to bulk update gallery images',
            cause: error,
          })
        }
      }),

    /**
     * The editions an organizer may browse (#1191): the current conference and
     * the organization's previous ones, newest first. The ids are the ONLY
     * selectors `list`/`count` accept as `edition`.
     */
    editions: adminProcedure.query(async () => {
      const conference = await requireCurrentConference()
      const { previous } = await browsableGalleryEditions(conference)
      return {
        current: { _id: conference._id, title: conference.title },
        previous,
      }
    }),

    count: adminProcedure
      .input(galleryImageFilterSchema)
      .query(async ({ input }) => {
        try {
          // Fail closed on an unresolvable host — see `admin.list` above.
          const scope = await resolveGalleryReadScope(input.edition)

          const count = await getGalleryImageCount(
            {
              ...scope,
              featured: input.featured,
              speakerId: input.speakerId,
              untagged: input.untagged,
              dateFrom: input.dateFrom,
              dateTo: input.dateTo,
              photographerSearch: input.photographerSearch,
              locationSearch: input.locationSearch,
              folder: input.folder,
            },
            false,
            { includePrivate: true },
          )
          return count
        } catch (error) {
          if (error instanceof TRPCError) throw error
          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed to fetch gallery image count',
            cause: error,
          })
        }
      }),
  }),

  /**
   * Gallery albums (#2263), one level per conference. The conference always
   * comes from `resolveConferenceId()`; a folder id is client input and is
   * proven to be this conference's before use.
   */
  folders: router({
    /** Albums in creation order with counts; a previous edition is read-only. */
    list: adminProcedure
      .input(galleryFolderListSchema)
      .query(async ({ input }) => {
        const scope = await resolveGalleryReadScope(input.edition)
        return listGalleryFolders(scope.conferenceId)
      }),

    create: adminProcedure
      .input(galleryFolderCreateSchema)
      .mutation(async ({ input }) => {
        const conferenceId = await resolveConferenceId()
        return createGalleryFolder(conferenceId, input)
      }),

    /** A visibility change applies to every photo in the album at once. */
    update: adminProcedure
      .input(galleryFolderUpdateSchema)
      .mutation(async ({ input }) => {
        const { conferenceId } = await requireFolderInConference(input.id)
        await updateGalleryFolder(input.id, conferenceId, {
          name: input.name,
          visibility: input.visibility,
        })
        return { success: true }
      }),

    /** Refused with CONFLICT while the album holds any photo. */
    delete: adminProcedure
      .input(galleryFolderDeleteSchema)
      .mutation(async ({ input }) => {
        const { conferenceId } = await requireFolderInConference(input.id)
        const result = await deleteGalleryFolder(input.id, conferenceId)
        if (result === 'not-empty') {
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'Move or delete the photos in this album first',
          })
        }
        return { success: true }
      }),
  }),

  /**
   * One page of an album on the speaker dashboard (#2266). The edition is
   * client input and must be one of the speaker's own editions in this org;
   * the album must be that edition's. Both are checked BEFORE any photo is
   * read, and every refusal is the same NOT_FOUND (no existence oracle).
   */
  speakerAlbumPhotos: protectedProcedure
    .input(speakerAlbumPhotosSchema)
    .query(async ({ ctx, input }) => {
      const notFound = () =>
        new TRPCError({ code: 'NOT_FOUND', message: 'Album not found' })
      const speakerId = ctx.speaker._id
      const [orgId, currentConferenceId] = await Promise.all([
        requireCurrentOrgId(),
        resolveConferenceId(),
      ])
      if (
        !(await isSpeakerEdition(
          speakerId,
          input.edition,
          orgId,
          currentConferenceId,
        ))
      ) {
        throw notFound()
      }
      if (input.album !== 'none' && input.album !== SPEAKER_TAGGED_ALBUM) {
        const tenant = await getGalleryFolderTenant(input.album)
        if (tenant?.conferenceId !== input.edition) {
          throw notFound()
        }
      }
      const rows = await getSpeakerAlbumPhotos(
        speakerId,
        input.edition,
        input.album,
        { offset: input.cursor, limit: input.limit + 1 },
      )
      // Nothing the speaker may see (an emptied or private album, or a page
      // the client was never offered): the same answer as a missing album.
      if (rows.length === 0) throw notFound()
      return {
        images: rows.slice(0, input.limit),
        nextCursor:
          rows.length > input.limit ? input.cursor + input.limit : null,
      }
    }),

  untagSelf: protectedProcedure
    .input(galleryImageUntagSelfSchema)
    .mutation(async ({ ctx, input }) => {
      try {
        const { orgId, _rev } = await requireImageInOrg(input.imageId)
        const result = await untagSpeakerFromImage(
          input.imageId,
          ctx.speaker._id,
          orgId,
          _rev,
        )

        if (!result.success) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: result.error || 'Failed to untag yourself from photo',
          })
        }

        return { success: true }
      } catch (error) {
        if (error instanceof TRPCError) throw error
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to untag yourself from photo',
          cause: error,
        })
      }
    }),
})
