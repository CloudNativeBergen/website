'use client'

import { useState } from 'react'
import {
  PencilIcon,
  TrashIcon,
  StarIcon,
  CheckIcon,
  ArrowDownTrayIcon,
} from '@heroicons/react/24/outline'
import { StarIcon as StarIconSolid } from '@heroicons/react/24/solid'
import type { GalleryImageWithSpeakers } from '@/lib/gallery/types'
import { downloadHref } from '@/lib/gallery/download'
import { ConfirmationModal } from '../ConfirmationModal'
import { sanityImage } from '@/lib/sanity/client'
import { AdminButton } from '@/components/admin/AdminButton'
import { formatDateTimeSafe } from '@/lib/time'
import { ModalShell } from '@/components/ModalShell'
import { VisibilityIcon } from './AlbumChips'
import {
  type GalleryAlbum,
  UNFILED,
  UNFILED_LABEL,
  VISIBILITY_AUDIENCE,
  VISIBILITY_LABEL,
  isMoreOpen,
  photoVisibility,
  photos,
} from './albums'

interface ImageGridProps {
  images: GalleryImageWithSpeakers[]
  onImageUpdate: (image: GalleryImageWithSpeakers) => void
  onImageDelete: (imageId: string) => void
  onToggleFeatured: (imageId: string, featured: boolean) => Promise<void>
  selectedImages: string[]
  onSelectionChange: (selected: string[]) => void
  onBulkTag?: () => void
  /** Albums to move into; "Move to album…" needs both this and `onBulkMove`. */
  folders?: GalleryAlbum[]
  /** `folder: null` = unfiled. Hidden when `readOnly`. */
  onBulkMove?: (ids: string[], folder: string | null) => void
  /**
   * One call for "Feature Selected", after a confirmation. Without it the
   * grid falls back to one `onToggleFeatured` per photo.
   */
  onBulkFeature?: (ids: string[], featured: boolean) => void
  /**
   * Browsing a PREVIOUS edition (#1191): pictures are shown, never selected,
   * edited, featured or deleted from here, only downloaded — metadata belongs
   * to that edition.
   */
  readOnly?: boolean
}

export function ImageGrid({
  images,
  onImageUpdate,
  onImageDelete,
  onToggleFeatured,
  selectedImages,
  onSelectionChange,
  onBulkTag,
  folders,
  onBulkMove,
  onBulkFeature,
  readOnly = false,
}: ImageGridProps) {
  const [moveOpen, setMoveOpen] = useState(false)
  const [moveTarget, setMoveTarget] = useState('')
  const [featureConfirm, setFeatureConfirm] = useState<boolean | null>(null)
  // Bulk move/feature act on exactly the photos the warnings were computed
  // from: selected AND shown. An id from another page is never sent.
  const selected = images.filter((img) => selectedImages.includes(img._id))
  const selectedIds = selected.map((img) => img._id)
  const allFeatured = selected.every((img) => img.featured)
  const nonPublicSelected = selected.filter(
    (img) => photoVisibility(img) !== 'public',
  ).length
  const targetVisibility =
    moveTarget === UNFILED
      ? 'public'
      : folders?.find((f) => f._id === moveTarget)?.visibility
  const opening = targetVisibility
    ? selected.filter((img) =>
        isMoreOpen(photoVisibility(img), targetVisibility),
      )
    : []
  const openingFeatured = opening.filter((img) => img.featured).length

  const [hoveredImage, setHoveredImage] = useState<string | null>(null)
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null)
  const [loadingStates, setLoadingStates] = useState<Record<string, boolean>>(
    {},
  )

  const handleSelectImage = (imageId: string) => {
    if (selectedImages.includes(imageId)) {
      onSelectionChange(selectedImages.filter((id) => id !== imageId))
    } else {
      onSelectionChange([...selectedImages, imageId])
    }
  }

  const handleSelectAll = () => {
    if (selectedImages.length === images.length) {
      onSelectionChange([])
    } else {
      onSelectionChange(images.map((img) => img._id))
    }
  }

  const handleToggleFeatured = async (
    imageId: string,
    targetFeatured: boolean,
  ) => {
    setLoadingStates((prev) => ({ ...prev, [imageId]: true }))
    try {
      await onToggleFeatured(imageId, targetFeatured)
    } finally {
      setLoadingStates((prev) => ({ ...prev, [imageId]: false }))
    }
  }

  const handleDeleteConfirm = () => {
    if (deleteConfirmId === 'bulk') {
      selectedImages.forEach((imageId) => {
        onImageDelete(imageId)
      })
      onSelectionChange([])
      setDeleteConfirmId(null)
    } else if (deleteConfirmId) {
      onImageDelete(deleteConfirmId)
      setDeleteConfirmId(null)
    }
  }

  return (
    <>
      {!readOnly && (
        <div
          className={`mb-4 flex min-h-[2rem] flex-wrap items-center justify-between gap-2 transition-all ${
            selectedImages.length > 0
              ? 'sticky top-16 z-30 -mx-6 bg-white px-6 py-3 shadow-md dark:bg-gray-900'
              : ''
          }`}
        >
          <div className="flex items-center gap-4">
            <button
              onClick={handleSelectAll}
              className="flex items-center gap-2 text-sm text-gray-600 hover:text-gray-900 dark:text-gray-400 dark:hover:text-gray-200"
              aria-label={
                selectedImages.length === images.length
                  ? 'Deselect all images'
                  : 'Select all images'
              }
            >
              <div
                className={`flex size-4 items-center justify-center rounded border ${
                  selectedImages.length === images.length && images.length > 0
                    ? 'border-indigo-600 bg-indigo-600 dark:border-indigo-500 dark:bg-indigo-500'
                    : 'border-gray-300 dark:border-gray-600'
                }`}
              >
                {selectedImages.length === images.length &&
                  images.length > 0 && (
                    <CheckIcon className="size-3 text-white" />
                  )}
              </div>
              Select All
            </button>
            {selectedImages.length > 0 && (
              <span className="text-sm text-gray-600 dark:text-gray-400">
                {selectedImages.length} selected on this page
              </span>
            )}
          </div>
          {selectedImages.length > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              {onBulkTag && (
                <AdminButton size="xs" onClick={onBulkTag}>
                  Bulk Update
                </AdminButton>
              )}
              {folders && onBulkMove && (
                <AdminButton
                  size="xs"
                  variant="secondary"
                  onClick={() => {
                    setMoveTarget('')
                    setMoveOpen(true)
                  }}
                >
                  Move to album…
                </AdminButton>
              )}
              <AdminButton
                size="xs"
                variant="secondary"
                onClick={async () => {
                  if (onBulkFeature) {
                    setFeatureConfirm(!allFeatured)
                    return
                  }
                  for (const image of selected) {
                    await handleToggleFeatured(image._id, !allFeatured)
                  }
                  onSelectionChange([])
                }}
              >
                {allFeatured ? 'Unfeature Selected' : 'Feature Selected'}
              </AdminButton>
              <AdminButton
                color="red"
                size="xs"
                onClick={() => setDeleteConfirmId('bulk')}
              >
                Delete Selected
              </AdminButton>
            </div>
          )}
        </div>
      )}

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
        {images.map((image) => (
          <div
            key={image._id}
            className={`group relative overflow-hidden rounded-lg bg-gray-100 dark:bg-gray-800 ${
              selectedImages.length > 0 ? 'cursor-pointer' : ''
            }`}
            onMouseEnter={() => setHoveredImage(image._id)}
            onMouseLeave={() => setHoveredImage(null)}
            onClick={(e) => {
              if (
                !readOnly &&
                selectedImages.length > 0 &&
                e.currentTarget === e.target
              ) {
                handleSelectImage(image._id)
              }
            }}
          >
            {!readOnly && (
              <div className="absolute top-2 left-2 z-10">
                <button
                  onClick={(e) => {
                    e.stopPropagation()
                    handleSelectImage(image._id)
                  }}
                  aria-pressed={selectedImages.includes(image._id)}
                  aria-label={`Select ${image.imageAlt || image.photographer}`}
                  className="rounded bg-white/80 p-1 shadow-sm hover:bg-white dark:bg-gray-900/80 dark:hover:bg-gray-900"
                >
                  <div
                    className={`flex size-4 items-center justify-center rounded border ${
                      selectedImages.includes(image._id)
                        ? 'border-indigo-600 bg-indigo-600 dark:border-indigo-500 dark:bg-indigo-500'
                        : 'border-gray-400 dark:border-gray-500'
                    }`}
                  >
                    {selectedImages.includes(image._id) && (
                      <CheckIcon className="size-3 text-white" />
                    )}
                  </div>
                </button>
              </div>
            )}

            <div className="absolute top-2 right-2 z-10 flex items-center gap-1">
              {photoVisibility(image) !== 'public' && (
                <span className="rounded-full bg-gray-900/75 p-1 text-white">
                  <VisibilityIcon
                    visibility={photoVisibility(image)}
                    className="size-4"
                  />
                </span>
              )}
              {image.featured &&
                (photoVisibility(image) === 'public' ? (
                  <StarIconSolid className="h-6 w-6 text-yellow-400 drop-shadow-md" />
                ) : (
                  <span
                    title={`Not shown publicly: album is ${VISIBILITY_LABEL[photoVisibility(image)]}`}
                  >
                    <StarIconSolid
                      className="h-6 w-6 text-gray-400 drop-shadow-md"
                      aria-hidden="true"
                    />
                    <span className="sr-only">
                      Featured, but not shown publicly: album is{' '}
                      {VISIBILITY_LABEL[photoVisibility(image)]}
                    </span>
                  </span>
                ))}
            </div>

            <div
              className="relative aspect-video"
              onClick={() => {
                if (!readOnly && selectedImages.length > 0) {
                  handleSelectImage(image._id)
                }
              }}
            >
              {image.image ? (
                <img
                  src={sanityImage(image.image)
                    .width(800)
                    .height(450)
                    .fit('crop')
                    .quality(85)
                    .auto('format')
                    .url()}
                  alt={image.imageAlt || ''}
                  className="h-full w-full object-cover"
                  loading="lazy"
                />
              ) : (
                <div className="flex h-full items-center justify-center text-gray-400 dark:text-gray-500">
                  No image
                </div>
              )}
            </div>

            <div
              className={`absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/70 to-transparent p-3 transition-opacity ${
                hoveredImage === image._id
                  ? 'opacity-100'
                  : 'opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100'
              }`}
            >
              <div className="text-sm text-white">
                <p className="font-medium">{image.photographer}</p>
                <p className="text-xs opacity-90">{image.location}</p>
                <p className="text-xs opacity-90">
                  {formatDateTimeSafe(image.date)}
                </p>
                {image.speakers && image.speakers.length > 0 && (
                  <p className="mt-1 text-xs">
                    {image.speakers.map((s) => s.name).join(', ')}
                  </p>
                )}
              </div>
            </div>

            <div
              className={`pointer-events-none absolute inset-x-10 top-2 z-10 flex flex-wrap justify-center gap-1.5 transition-opacity ${
                hoveredImage === image._id
                  ? 'opacity-100'
                  : 'opacity-0 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100'
              }`}
            >
              {downloadHref(image) && (
                <a
                  href={downloadHref(image)}
                  download
                  onClick={(e) => e.stopPropagation()}
                  className="pointer-events-auto rounded-full bg-white p-2 text-gray-700 shadow-lg hover:bg-gray-100 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700"
                  title="Download full-size photo"
                  aria-label={`Download full-size photo: ${image.imageAlt || 'image'}`}
                >
                  <ArrowDownTrayIcon className="size-5" aria-hidden="true" />
                </a>
              )}
              {!readOnly && (
                <>
                  <button
                    onClick={(e) => {
                      e.stopPropagation()
                      onImageUpdate(image)
                    }}
                    className="pointer-events-auto rounded-full bg-white p-2 text-gray-700 shadow-lg hover:bg-gray-100 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700"
                    title="Edit metadata"
                    aria-label={`Edit metadata for ${image.imageAlt || 'image'}`}
                  >
                    <PencilIcon className="size-5" />
                  </button>
                  <button
                    onClick={(e) => {
                      e.stopPropagation()
                      handleToggleFeatured(image._id, !image.featured)
                    }}
                    disabled={loadingStates[image._id]}
                    className="pointer-events-auto rounded-full bg-white p-2 text-gray-700 shadow-lg hover:bg-gray-100 disabled:opacity-50 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700"
                    title={
                      image.featured
                        ? 'Remove from featured'
                        : 'Add to featured'
                    }
                    aria-label={`${image.featured ? 'Remove from featured' : 'Add to featured'}: ${image.imageAlt || 'image'}`}
                  >
                    {image.featured ? (
                      <StarIconSolid className="size-5 text-yellow-500" />
                    ) : (
                      <StarIcon className="size-5" />
                    )}
                  </button>
                  <button
                    onClick={(e) => {
                      e.stopPropagation()
                      setDeleteConfirmId(image._id)
                    }}
                    className="pointer-events-auto rounded-full bg-white p-2 text-red-600 shadow-lg hover:bg-red-50 dark:bg-gray-800 dark:text-red-400 dark:hover:bg-gray-700"
                    title="Delete image"
                    aria-label={`Delete ${image.imageAlt || 'image'}`}
                  >
                    <TrashIcon className="size-5" />
                  </button>
                </>
              )}
            </div>
          </div>
        ))}
      </div>

      <ConfirmationModal
        isOpen={!!deleteConfirmId}
        onClose={() => setDeleteConfirmId(null)}
        onConfirm={handleDeleteConfirm}
        variant="danger"
        title={
          deleteConfirmId === 'bulk'
            ? `Delete ${selectedImages.length} Images`
            : 'Delete Image'
        }
        message={
          deleteConfirmId === 'bulk'
            ? `Are you sure you want to delete ${selectedImages.length} selected images? This action cannot be undone.`
            : 'Are you sure you want to delete this image? This action cannot be undone.'
        }
        confirmButtonText="Delete"
      />

      <ConfirmationModal
        isOpen={featureConfirm !== null}
        onClose={() => setFeatureConfirm(null)}
        onConfirm={() => {
          onBulkFeature?.(selectedIds, !!featureConfirm)
          setFeatureConfirm(null)
          onSelectionChange([])
        }}
        variant="info"
        title={`${featureConfirm ? 'Feature' : 'Unfeature'} ${photos(selected.length)}?`}
        message={
          featureConfirm
            ? `Featured photos appear on the homepage.${
                nonPublicSelected > 0
                  ? ` ${photos(nonPublicSelected)} in non-public albums will be skipped.`
                  : ''
              }`
            : 'They will no longer appear on the homepage.'
        }
        confirmButtonText={featureConfirm ? 'Feature' : 'Unfeature'}
      />

      {folders && onBulkMove && !readOnly && (
        <ModalShell
          isOpen={moveOpen}
          onClose={() => setMoveOpen(false)}
          size="md"
          title="Move to album"
          subtitle={`${photos(selected.length)} selected on this page`}
        >
          <label
            htmlFor="move-album"
            className="mb-1 block text-sm font-medium text-gray-900 dark:text-white"
          >
            Album
          </label>
          <select
            id="move-album"
            value={moveTarget}
            onChange={(e) => setMoveTarget(e.target.value)}
            className="block h-9 w-full rounded-md border-0 px-3 text-sm text-gray-900 ring-1 ring-gray-300 ring-inset focus:ring-2 focus:ring-indigo-600 focus:ring-inset dark:bg-white/5 dark:text-white dark:ring-white/10"
          >
            <option value="" disabled>
              Choose an album…
            </option>
            <option value={UNFILED}>{UNFILED_LABEL}</option>
            {folders.map((f) => (
              <option key={f._id} value={f._id}>
                {f.visibility === 'public'
                  ? f.name
                  : `${f.name} (${VISIBILITY_LABEL[f.visibility]})`}
              </option>
            ))}
          </select>
          {targetVisibility && opening.length > 0 && (
            <p
              role="alert"
              className="mt-3 rounded-md bg-amber-50 p-3 text-sm text-amber-900 dark:bg-amber-950/40 dark:text-amber-200"
            >
              {photos(opening.length)}{' '}
              {opening.length === 1 ? 'becomes' : 'become'} visible to{' '}
              {VISIBILITY_AUDIENCE[targetVisibility]}.
              {targetVisibility === 'public' &&
                openingFeatured > 0 &&
                ` ${openingFeatured} of them ${openingFeatured === 1 ? 'is' : 'are'} featured and will appear on the homepage.`}
            </p>
          )}
          <div className="mt-6 flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
            <AdminButton
              variant="secondary"
              size="md"
              onClick={() => setMoveOpen(false)}
            >
              Cancel
            </AdminButton>
            <AdminButton
              size="md"
              disabled={!targetVisibility}
              onClick={() => {
                onBulkMove(
                  selectedIds,
                  moveTarget === UNFILED ? null : moveTarget,
                )
                setMoveOpen(false)
                onSelectionChange([])
              }}
            >
              {opening.length === 0
                ? 'Move'
                : targetVisibility === 'public'
                  ? 'Move and publish'
                  : 'Move and show'}
            </AdminButton>
          </div>
        </ModalShell>
      )}
    </>
  )
}
