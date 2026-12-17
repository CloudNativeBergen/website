'use client'

import { useState } from 'react'
import { PhotoIcon, TagIcon } from '@heroicons/react/24/outline'
import { GalleryModal } from '@/components/GalleryModal'
import type { GalleryImageWithSpeakers } from '@/lib/gallery/types'
import { galleryImageSrc } from '@/lib/sanity/client'
import { SPEAKER_TAGGED_ALBUM, type SpeakerAlbum } from '@/lib/gallery/folders'

/** The loaded pages of one album. */
export interface SpeakerAlbumPhotos {
  images: GalleryImageWithSpeakers[]
  hasMore: boolean
  isLoadingMore?: boolean
  /** The last next-page request failed. */
  loadMoreFailed?: boolean
}

interface SpeakerAlbumCardsProps {
  albums: SpeakerAlbum[]
  conferenceName: string
  /** Photos of each opened album, keyed by album id. */
  photos: Record<string, SpeakerAlbumPhotos | undefined>
  onOpenAlbum: (albumId: string) => void
  onLoadMore: (albumId: string) => void
  onImageUpdated?: () => void
  error?: string | null
  onRetry?: () => void
  /** Deep-linked album id to open on mount (e.g. from a tag notification). */
  initialAlbumId?: string | null
  /** Deep-linked image id to focus when `initialAlbumId` opens. */
  initialImageId?: string | null
}

export function SpeakerAlbumCards({
  albums,
  conferenceName,
  photos,
  onOpenAlbum,
  onLoadMore,
  onImageUpdated,
  error,
  onRetry,
  initialAlbumId = null,
  initialImageId = null,
}: SpeakerAlbumCardsProps) {
  const visible = albums.filter((a) => a.photoCount > 0)
  const [openId, setOpenId] = useState<string | null>(() =>
    initialAlbumId && visible.some((a) => a._id === initialAlbumId)
      ? initialAlbumId
      : null,
  )
  const open = openId ? albums.find((a) => a._id === openId) : undefined
  const openPhotos = openId ? photos[openId] : undefined
  const initialIndex =
    openPhotos && initialImageId && openId === initialAlbumId
      ? Math.max(
          0,
          openPhotos.images.findIndex((img) => img._id === initialImageId),
        )
      : 0

  if (visible.length === 0) {
    return (
      <p className="flex items-center gap-2 text-sm text-gray-500 dark:text-gray-400">
        <PhotoIcon className="size-5" aria-hidden="true" />
        No photos from {conferenceName} yet.
      </p>
    )
  }

  return (
    <div>
      {error && (
        <div className="mb-3">
          <div
            role="alert"
            className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300"
          >
            Could not load your photos.{' '}
            {onRetry && (
              <button
                type="button"
                onClick={onRetry}
                className="font-medium underline focus-visible:ring-2 focus-visible:ring-red-500 focus-visible:outline-none"
              >
                Try again
              </button>
            )}
          </div>
        </div>
      )}
      {openPhotos && openPhotos.images.length === 0 && (
        <p
          role="status"
          className="mb-3 text-sm text-gray-500 dark:text-gray-400"
        >
          No photos in this album.
        </p>
      )}
      <h4 className="mb-2 text-sm font-semibold text-gray-700 dark:text-gray-300">
        Photos
      </h4>
      <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        {visible.map((album) => {
          const name = album.name ?? 'Other photos'
          const cover = album.cover
            ? galleryImageSrc(album.cover, {
                width: 400,
                height: 300,
                fit: 'crop',
              })
            : ''
          const pending = album._id === openId && !openPhotos
          return (
            <li key={album._id}>
              <button
                type="button"
                aria-busy={pending}
                onClick={() => {
                  setOpenId(album._id)
                  onOpenAlbum(album._id)
                }}
                className="group w-full cursor-pointer overflow-hidden rounded-lg bg-white text-left shadow-xs ring-1 ring-gray-200 transition hover:shadow-md focus-visible:ring-2 focus-visible:ring-brand-cloud-blue focus-visible:outline-none dark:bg-gray-800 dark:ring-gray-700 dark:focus-visible:ring-blue-400"
              >
                <div className="relative aspect-4/3 bg-gray-200 dark:bg-gray-700">
                  {pending && !error && (
                    <span className="absolute inset-0 flex items-center justify-center bg-black/30">
                      <span className="size-6 animate-spin rounded-full border-2 border-white border-t-transparent" />
                      <span className="sr-only">Loading</span>
                    </span>
                  )}
                  {cover ? (
                    <img
                      src={cover}
                      alt=""
                      className="size-full object-cover"
                      loading="lazy"
                    />
                  ) : (
                    <PhotoIcon
                      className="mx-auto size-full p-6 text-gray-400"
                      aria-hidden="true"
                    />
                  )}
                </div>
                <div className="px-3 py-2">
                  <p className="flex items-center gap-1 truncate text-sm font-medium text-gray-900 dark:text-white">
                    {album._id === SPEAKER_TAGGED_ALBUM && (
                      <TagIcon
                        className="size-3.5 shrink-0 text-brand-cloud-blue dark:text-blue-400"
                        aria-hidden="true"
                      />
                    )}
                    <span className="truncate">{name}</span>
                  </p>
                  <p className="text-xs text-gray-500 dark:text-gray-400">
                    {album.photoCount}{' '}
                    {album.photoCount === 1 ? 'photo' : 'photos'}
                  </p>
                </div>
              </button>
            </li>
          )
        })}
      </ul>

      {open && openPhotos && openPhotos.images.length > 0 && (
        <GalleryModal
          isOpen
          onClose={() => setOpenId(null)}
          images={openPhotos.images}
          initialIndex={initialIndex}
          albumVisibility={open.visibility}
          totalCount={open.photoCount}
          hasMore={openPhotos.hasMore}
          isLoadingMore={openPhotos.isLoadingMore}
          loadMoreFailed={openPhotos.loadMoreFailed}
          onLoadMore={() => onLoadMore(open._id)}
          onImageUpdated={onImageUpdated}
        />
      )}
    </div>
  )
}
