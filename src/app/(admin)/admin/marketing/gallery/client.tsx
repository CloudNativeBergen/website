'use client'

import { useState, useCallback } from 'react'
import { api } from '@/lib/trpc/client'
import { useNotification, AdminPageHeader } from '@/components/admin'
import {
  ImageUploadZone,
  ImageGrid,
  ImageMetadataModal,
  GalleryFilters,
  ManageAlbumsDialog,
  hasGalleryFilters,
  type GalleryFilterValues,
} from '@/components/admin/gallery'
import { UNFILED, photos } from '@/components/admin/gallery/albums'
import {
  PhotoIcon,
  ClockIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
} from '@heroicons/react/24/outline'
import type {
  GalleryImageWithSpeakers,
  SpeakerReference,
} from '@/lib/gallery/types'
import { waitForUpload } from './waitForUpload'

function GalleryPageContent() {
  const { showNotification } = useNotification()
  const utils = api.useUtils()
  const [filters, setFilters] = useState<GalleryFilterValues>({})
  const [selectedImage, setSelectedImage] =
    useState<GalleryImageWithSpeakers | null>(null)
  const [isMetadataModalOpen, setIsMetadataModalOpen] = useState(false)
  const [selectedImages, setSelectedImages] = useState<string[]>([])
  const [currentPage, setCurrentPage] = useState(1)
  const [isWaitingForUpload, setIsWaitingForUpload] = useState(false)
  const [manageAlbumsOpen, setManageAlbumsOpen] = useState(false)
  const [recentSpeakers, setRecentSpeakers] = useState<SpeakerReference[]>([])
  const itemsPerPage = 50

  // The editions this organizer may browse (#1191); the server lists them.
  const { data: editions } = api.gallery.admin.editions.useQuery()
  // READ-ONLY follows the SELECTOR, not the editions query: a deep link with
  // `?edition=` must never show upload/edit/delete controls on another
  // edition's pictures while the editions list is still loading.
  const readOnly =
    filters.edition !== undefined && filters.edition !== editions?.current._id
  const browsingPrevious = editions?.previous.find(
    (edition) => edition._id === filters.edition,
  )

  const {
    data: albums,
    error: albumsError,
    refetch: refetchAlbums,
  } = api.gallery.folders.list.useQuery({
    edition: filters.edition,
  })
  // `?album=` is client input: until the album list confirms it belongs to the
  // edition shown, nothing is listed for it and upload stays blocked.
  const albumKnown =
    filters.album === undefined ||
    filters.album === UNFILED ||
    !!albums?.folders.some((f) => f._id === filters.album)

  const {
    data: images,
    isLoading,
    error: listError,
  } = api.gallery.admin.list.useQuery(
    {
      edition: filters.edition,
      featured: filters.featured,
      speakerId: filters.speakerId,
      untagged: filters.untagged,
      dateFrom: filters.dateFrom,
      dateTo: filters.dateTo,
      photographerSearch: filters.photographerSearch,
      locationSearch: filters.locationSearch,
      folder: filters.album,
      limit: itemsPerPage,
      offset: (currentPage - 1) * itemsPerPage,
    },
    {
      enabled: albumKnown,
      staleTime: 0,
      refetchOnMount: true,
      refetchOnWindowFocus: false,
    },
  )

  const { data: filteredCount } = api.gallery.admin.count.useQuery(
    {
      edition: filters.edition,
      featured: filters.featured,
      speakerId: filters.speakerId,
      untagged: filters.untagged,
      dateFrom: filters.dateFrom,
      dateTo: filters.dateTo,
      photographerSearch: filters.photographerSearch,
      locationSearch: filters.locationSearch,
      folder: filters.album,
    },
    { enabled: albumKnown },
  )

  const invalidateGallery = useCallback(() => {
    utils.gallery.admin.list.invalidate()
    utils.gallery.admin.count.invalidate()
    utils.gallery.folders.list.invalidate()
  }, [utils])
  const onError = (fallback: string) => (error: { message: string }) =>
    showNotification({ title: error.message || fallback, type: 'error' })

  const createFolder = api.gallery.folders.create.useMutation({
    onSuccess: () => {
      showNotification({ title: 'Album created', type: 'success' })
      invalidateGallery()
    },
    onError: onError('Failed to create album'),
  })
  const updateFolder = api.gallery.folders.update.useMutation({
    onSuccess: () => {
      showNotification({ title: 'Album updated', type: 'success' })
      invalidateGallery()
    },
    onError: onError('Failed to update album'),
  })
  const deleteFolder = api.gallery.folders.delete.useMutation({
    onSuccess: () => {
      showNotification({ title: 'Album deleted', type: 'success' })
      invalidateGallery()
    },
    onError: onError('Failed to delete album'),
  })
  const moveMutation = api.gallery.admin.move.useMutation({
    onSuccess: ({ moved }) => {
      showNotification({ title: `Moved ${photos(moved)}`, type: 'success' })
      invalidateGallery()
    },
    onError: onError('Failed to move photos'),
  })
  const featureBulkMutation = api.gallery.admin.setFeaturedBulk.useMutation({
    onSuccess: ({ updated, skipped }, { featured }) => {
      showNotification({
        title: `${featured ? 'Featured' : 'Unfeatured'} ${photos(updated)}`,
        message:
          skipped > 0
            ? `${photos(skipped)} skipped: photos in a non-public album cannot be featured.`
            : undefined,
        type: skipped > 0 ? 'warning' : 'success',
      })
      invalidateGallery()
    },
    onError: onError('Failed to update featured status'),
  })

  const deleteMutation = api.gallery.admin.delete.useMutation({
    onSuccess: () => {
      showNotification({ title: 'Image deleted successfully', type: 'success' })
      invalidateGallery()
    },
    onError: (error) => {
      showNotification({
        title: error.message || 'Failed to delete image',
        type: 'error',
      })
    },
  })

  const toggleFeaturedMutation = api.gallery.admin.toggleFeatured.useMutation({
    onSuccess: () => {
      showNotification({ title: 'Featured status updated', type: 'success' })
      utils.gallery.admin.list.invalidate()
      utils.gallery.admin.count.invalidate()
    },
    onError: (error) => {
      showNotification({
        title: error.message || 'Failed to update featured status',
        type: 'error',
      })
    },
  })

  const handleUploadComplete = useCallback(
    async (uploadedCount: number) => {
      setIsWaitingForUpload(true)
      // The edition's total across all albums, not the active filter: the
      // upload may go to another album than the chip shows.
      const editionTotal = (a?: typeof albums) =>
        a ? a.unfiledCount + a.folders.reduce((n, f) => n + f.photoCount, 0) : 0
      await waitForUpload({
        startTotal: editionTotal(albums),
        uploaded: uploadedCount,
        fetchTotal: async () => editionTotal((await refetchAlbums()).data),
      })
      invalidateGallery()
      setIsWaitingForUpload(false)
    },
    [albums, refetchAlbums, invalidateGallery],
  )

  const handleFiltersChange = useCallback((newFilters: GalleryFilterValues) => {
    // A selection never survives a filter change: ids of pictures no longer
    // shown — another edition's above all — must not feed a bulk action.
    setSelectedImages([])
    setIsMetadataModalOpen(false)
    setSelectedImage(null)
    setFilters(newFilters)
    setCurrentPage(1)
  }, [])

  const selectedIndex =
    selectedImage && images
      ? images.findIndex((img) => img._id === selectedImage._id)
      : -1

  const handleNavigateImage = useCallback(
    (direction: 'prev' | 'next') => {
      if (!images || selectedIndex < 0) return
      const nextIndex =
        direction === 'prev' ? selectedIndex - 1 : selectedIndex + 1
      if (nextIndex >= 0 && nextIndex < images.length) {
        setSelectedImage(images[nextIndex])
      }
    },
    [images, selectedIndex],
  )

  const handleRecentSpeaker = useCallback((speaker: SpeakerReference) => {
    setRecentSpeakers((prev) =>
      [speaker, ...prev.filter((s) => s._id !== speaker._id)].slice(0, 6),
    )
  }, [])

  const handleImageUpdate = useCallback(
    (_updated?: GalleryImageWithSpeakers, advance?: boolean) => {
      utils.gallery.admin.list.invalidate()
      utils.gallery.admin.count.invalidate()
      if (
        advance &&
        images &&
        selectedIndex >= 0 &&
        selectedIndex + 1 < images.length
      ) {
        setSelectedImage(images[selectedIndex + 1])
      } else {
        setIsMetadataModalOpen(false)
        setSelectedImage(null)
      }
    },
    [utils, images, selectedIndex],
  )

  const handleImageDelete = useCallback(
    (imageId: string) => {
      deleteMutation.mutate({ id: imageId })
    },
    [deleteMutation],
  )

  const handleToggleFeatured = useCallback(
    async (imageId: string, featured: boolean) => {
      await toggleFeaturedMutation.mutateAsync({ id: imageId, featured })
    },
    [toggleFeaturedMutation],
  )

  const handleEditImage = useCallback((image: GalleryImageWithSpeakers) => {
    setSelectedImage(image)
    setIsMetadataModalOpen(true)
  }, [])

  const handleBulkTag = useCallback(() => {
    if (selectedImages.length === 0) return
    setIsMetadataModalOpen(true)
  }, [selectedImages])

  const handleBulkUpdate = useCallback(() => {
    utils.gallery.admin.list.invalidate()
    utils.gallery.admin.count.invalidate()
    setIsMetadataModalOpen(false)
    setSelectedImage(null)
    setSelectedImages([])
  }, [utils])

  const filteredTotal = filteredCount || 0
  const totalPages = Math.ceil(filteredTotal / itemsPerPage)

  // A move or delete can shrink the last page away: land on the new last one.
  if (totalPages > 0 && currentPage > totalPages) setCurrentPage(totalPages)

  const handlePageChange = (page: number) => {
    // Bulk actions act on the shown page only (#2270 review).
    setSelectedImages([])
    setCurrentPage(page)
    window.scrollTo({ top: 0, behavior: 'smooth' })
  }

  return (
    <div className="space-y-6">
      <AdminPageHeader
        icon={<PhotoIcon />}
        title="Gallery Management"
        description="Upload and manage event photos"
        backLink={{ href: '/admin/marketing', label: 'Back to Marketing' }}
      />

      {readOnly ? (
        <div
          role="status"
          className="flex items-start gap-3 rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-900/50 dark:bg-amber-950/40 dark:text-amber-200"
        >
          <ClockIcon className="mt-0.5 size-5 shrink-0" aria-hidden="true" />
          <p>
            Browsing pictures from{' '}
            <strong>{browsingPrevious?.title ?? 'a previous edition'}</strong>.
            They are read-only here: upload, edit, feature and delete them from
            that edition&apos;s admin.
          </p>
        </div>
      ) : (
        <div className="rounded-lg bg-white p-4 shadow dark:bg-gray-900 dark:ring-1 dark:ring-gray-800">
          {/* Mounted only once albums are known: the album select picks its
              default on mount, and a default made without them is unfiled. */}
          {albumsError ? (
            <p role="alert" className="text-sm text-red-700 dark:text-red-400">
              Albums could not be loaded, so upload is unavailable.{' '}
              {albumsError.message}
            </p>
          ) : albums ? (
            <ImageUploadZone
              onUploadComplete={handleUploadComplete}
              defaultMetadata={{
                photographer: '',
                location: '',
                featured: false,
              }}
              folders={albums.folders}
              folder={filters.album}
            />
          ) : (
            <p className="text-sm text-gray-500 dark:text-gray-400">
              Loading albums…
            </p>
          )}
        </div>
      )}

      <GalleryFilters
        filters={filters}
        editions={editions}
        onFiltersChange={handleFiltersChange}
        albums={albums}
        onManageAlbums={() => setManageAlbumsOpen(true)}
        readOnly={readOnly}
      />

      {albums && (
        <ManageAlbumsDialog
          isOpen={manageAlbumsOpen}
          onClose={() => setManageAlbumsOpen(false)}
          albums={albums.folders}
          onCreate={(input) => createFolder.mutate(input)}
          onUpdate={(input) => updateFolder.mutate(input)}
          onDelete={(id) => deleteFolder.mutate({ id })}
          readOnly={readOnly}
        />
      )}

      <div className="rounded-lg bg-white p-6 shadow dark:bg-gray-900 dark:ring-1 dark:ring-gray-800">
        {listError ? (
          <div
            role="alert"
            className="flex h-64 items-center justify-center text-sm text-red-700 dark:text-red-400"
          >
            {listError.data?.code === 'NOT_FOUND' && filters.edition
              ? 'That edition is not one this organization can browse.'
              : listError.message || 'Failed to load images'}
          </div>
        ) : filters.album && albumsError ? (
          <div
            role="alert"
            className="flex h-64 items-center justify-center text-sm text-red-700 dark:text-red-400"
          >
            Albums could not be loaded. {albumsError.message}
          </div>
        ) : isLoading || isWaitingForUpload || (filters.album && !albums) ? (
          <div className="flex h-64 items-center justify-center">
            <div className="text-gray-500 dark:text-gray-400">
              {isWaitingForUpload
                ? 'Processing uploaded images...'
                : filters.album && !albums
                  ? 'Loading albums…'
                  : 'Loading images...'}
            </div>
          </div>
        ) : images && images.length > 0 ? (
          <ImageGrid
            images={images}
            onImageUpdate={handleEditImage}
            onImageDelete={handleImageDelete}
            onToggleFeatured={handleToggleFeatured}
            selectedImages={selectedImages}
            onSelectionChange={setSelectedImages}
            onBulkTag={handleBulkTag}
            folders={albums?.folders}
            onBulkMove={(ids, folder) => moveMutation.mutate({ ids, folder })}
            onBulkFeature={(ids, featured) =>
              featureBulkMutation.mutate({ ids, featured })
            }
            readOnly={readOnly}
          />
        ) : (
          <div className="flex h-64 flex-col items-center justify-center gap-4">
            <PhotoIcon className="h-16 w-16 text-gray-300 dark:text-gray-600" />
            <div className="text-center">
              <p className="text-lg font-medium text-gray-900 dark:text-gray-100">
                {hasGalleryFilters(filters)
                  ? 'No matching images'
                  : 'No images yet'}
              </p>
              <p className="mt-2 text-sm text-gray-500 dark:text-gray-400">
                {readOnly ? (
                  <>
                    No pictures from {browsingPrevious?.title ?? 'that edition'}{' '}
                    match these filters
                  </>
                ) : hasGalleryFilters(filters) ? (
                  <>Try adjusting your filters to see more results</>
                ) : (
                  <>Upload your first conference photos using the form above</>
                )}
              </p>
            </div>
          </div>
        )}

        {!isLoading && totalPages > 1 && (
          <div className="mt-6 flex items-center justify-between border-t border-gray-200 px-4 pt-6 dark:border-gray-700">
            <div className="flex flex-1 justify-between sm:hidden">
              <button
                onClick={() => handlePageChange(currentPage - 1)}
                disabled={currentPage === 1}
                className="relative inline-flex items-center rounded-md border border-gray-300 bg-white px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700"
              >
                Previous
              </button>
              <button
                onClick={() => handlePageChange(currentPage + 1)}
                disabled={currentPage === totalPages}
                className="relative ml-3 inline-flex items-center rounded-md border border-gray-300 bg-white px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700"
              >
                Next
              </button>
            </div>
            <div className="hidden sm:flex sm:flex-1 sm:items-center sm:justify-between">
              <div>
                <p className="text-sm text-gray-700 dark:text-gray-300">
                  {(currentPage - 1) * itemsPerPage + 1}-
                  {Math.min(currentPage * itemsPerPage, filteredTotal)} of{' '}
                  {filteredTotal}
                </p>
              </div>
              <div>
                <nav
                  className="isolate inline-flex -space-x-px rounded-md shadow-xs"
                  aria-label="Pagination"
                >
                  <button
                    onClick={() => handlePageChange(currentPage - 1)}
                    disabled={currentPage === 1}
                    className="relative inline-flex items-center rounded-l-md px-2 py-2 text-gray-400 ring-1 ring-gray-300 ring-inset hover:bg-gray-50 focus:z-20 focus:outline-offset-0 disabled:cursor-not-allowed disabled:opacity-50 dark:text-gray-500 dark:ring-gray-700 dark:hover:bg-gray-800"
                  >
                    <span className="sr-only">Previous</span>
                    <ChevronLeftIcon className="size-5" aria-hidden="true" />
                  </button>
                  {[...Array(Math.min(5, totalPages))].map((_, i) => {
                    let pageNum: number
                    if (totalPages <= 5) {
                      pageNum = i + 1
                    } else if (currentPage <= 3) {
                      pageNum = i + 1
                    } else if (currentPage >= totalPages - 2) {
                      pageNum = totalPages - 4 + i
                    } else {
                      pageNum = currentPage - 2 + i
                    }
                    return (
                      <button
                        key={pageNum}
                        onClick={() => handlePageChange(pageNum)}
                        className={`relative inline-flex items-center px-4 py-2 text-sm font-semibold ${
                          pageNum === currentPage
                            ? 'z-10 bg-indigo-600 text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600'
                            : 'text-gray-900 ring-1 ring-gray-300 ring-inset hover:bg-gray-50 focus:z-20 focus:outline-offset-0 dark:text-gray-300 dark:ring-gray-700 dark:hover:bg-gray-800'
                        }`}
                      >
                        {pageNum}
                      </button>
                    )
                  })}
                  <button
                    onClick={() => handlePageChange(currentPage + 1)}
                    disabled={currentPage === totalPages}
                    className="relative inline-flex items-center rounded-r-md px-2 py-2 text-gray-400 ring-1 ring-gray-300 ring-inset hover:bg-gray-50 focus:z-20 focus:outline-offset-0 disabled:cursor-not-allowed disabled:opacity-50 dark:text-gray-500 dark:ring-gray-700 dark:hover:bg-gray-800"
                  >
                    <span className="sr-only">Next</span>
                    <ChevronRightIcon className="size-5" aria-hidden="true" />
                  </button>
                </nav>
              </div>
            </div>
          </div>
        )}
      </div>

      <ImageMetadataModal
        image={selectedImage || undefined}
        images={
          selectedImages.length > 0
            ? images?.filter((img) => selectedImages.includes(img._id))
            : undefined
        }
        isOpen={isMetadataModalOpen}
        onClose={() => {
          setIsMetadataModalOpen(false)
          setSelectedImage(null)
        }}
        onUpdate={
          selectedImages.length > 0 ? handleBulkUpdate : handleImageUpdate
        }
        onNavigate={
          selectedImages.length === 0 ? handleNavigateImage : undefined
        }
        hasPrev={selectedIndex > 0}
        hasNext={
          !!images && selectedIndex >= 0 && selectedIndex + 1 < images.length
        }
        recentSpeakers={recentSpeakers}
        onRecentSpeaker={handleRecentSpeaker}
      />
    </div>
  )
}

export default function GalleryPageClient() {
  return <GalleryPageContent />
}
