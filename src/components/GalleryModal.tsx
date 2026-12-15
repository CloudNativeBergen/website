'use client'

import React, { useState, useEffect, useRef } from 'react'
import { formatDate } from '@/lib/time'
import {
  Dialog,
  DialogPanel,
  DialogTitle,
  Transition,
  TransitionChild,
} from '@headlessui/react'
import {
  XMarkIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  UserMinusIcon,
  ArrowDownTrayIcon,
} from '@heroicons/react/24/outline'
import { useSession } from 'next-auth/react'
import { useImageCarousel } from '@/hooks/useImageCarousel'
import { GalleryImageWithSpeakers } from '@/lib/gallery/types'
import { cn } from '@/lib/utils'
import Link from 'next/link'
import { api } from '@/lib/trpc/client'
import { galleryImageSrc } from '@/lib/sanity/client'

interface GalleryModalProps {
  isOpen: boolean
  onClose: () => void
  images: GalleryImageWithSpeakers[]
  initialIndex?: number
  onImageUpdated?: () => void
  /** Album visibility; `tagged` gets the stronger "Remove Me" warning. */
  albumVisibility?: 'public' | 'speakers' | 'tagged'
  /** Total photos in the album when only a page is loaded. */
  totalCount?: number
  hasMore?: boolean
  isLoadingMore?: boolean
  /** The last next-page request failed; the tile retries it. */
  loadMoreFailed?: boolean
  onLoadMore?: () => void
}

/**
 * Full-size original (the asset url, no crop or resize), served as an
 * attachment with the asset's own extension.
 */
export function downloadHref(img: GalleryImageWithSpeakers): string {
  if (img.imageUrl?.startsWith('https://')) {
    const ext = new URL(img.imageUrl).pathname.match(/\.(\w+)$/)?.[1] ?? 'jpg'
    return `${img.imageUrl}?dl=${encodeURIComponent(`photo-${img._id}.${ext}`)}`
  }
  // Same data-URI guard as the rendered image.
  return galleryImageSrc(img, { width: 1920 })
}

export function GalleryModal({
  isOpen,
  onClose,
  images,
  initialIndex = 0,
  onImageUpdated,
  albumVisibility,
  totalCount,
  hasMore = false,
  isLoadingMore = false,
  loadMoreFailed = false,
  onLoadMore,
}: GalleryModalProps) {
  const { data: session } = useSession()
  const [untagError, setUntagError] = useState<string | null>(null)
  const [confirmingUntag, setConfirmingUntag] = useState(false)
  const removeMeRef = useRef<HTMLButtonElement>(null)
  const refocusRemoveMe = useRef(false)
  // Cancel returns focus to "Remove Me" (it unmounts while confirming).
  useEffect(() => {
    if (!confirmingUntag && refocusRemoveMe.current) {
      refocusRemoveMe.current = false
      removeMeRef.current?.focus()
    }
  }, [confirmingUntag])
  const [localImages, setLocalImages] = useState(images)
  const {
    currentIndex,
    goToNext,
    goToPrevious,
    goToIndex,
    handleTouchStart,
    handleTouchMove,
    handleTouchEnd,
  } = useImageCarousel({
    totalImages: localImages.length,
    initialIndex: initialIndex,
    enableKeyboard: isOpen,
    enableTouch: true,
    globalKeyboard: isOpen,
    onEscape: onClose,
  })

  // Sync localImages when images prop changes
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setLocalImages(images)
  }, [images])

  const untagMutation = api.gallery.untagSelf.useMutation({
    onSuccess: () => {
      setUntagError(null)
      // Optimistically update the local images array
      if (currentSpeakerId) {
        setLocalImages((prev) =>
          prev.map((img, idx) =>
            idx === currentIndex
              ? {
                  ...img,
                  speakers: img.speakers?.filter(
                    (s) => s._id !== currentSpeakerId,
                  ),
                }
              : img,
          ),
        )
      }
      onImageUpdated?.()
    },
    onError: (error) => {
      setUntagError(error.message || 'Failed to remove tag. Please try again.')
    },
  })

  // Reset mutation state and error when navigating to a different image
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setUntagError(null)
    setConfirmingUntag(false)
    untagMutation.reset()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- untagMutation is stable from tRPC
  }, [currentIndex])

  // Reaching the last loaded photo fetches the next page, once per page.
  const requestedAtLength = useRef(-1)
  useEffect(() => {
    if (
      isOpen &&
      hasMore &&
      !isLoadingMore &&
      currentIndex === localImages.length - 1 &&
      requestedAtLength.current !== localImages.length
    ) {
      requestedAtLength.current = localImages.length
      onLoadMore?.()
    }
  }, [
    isOpen,
    hasMore,
    isLoadingMore,
    currentIndex,
    localImages.length,
    onLoadMore,
  ])

  if (!localImages || localImages.length === 0) {
    return null
  }

  const currentImage = localImages[currentIndex]
  const currentSpeakerId = session?.speaker?._id
  const isCurrentSpeakerTagged =
    currentSpeakerId &&
    currentImage?.speakers?.some((s) => s._id === currentSpeakerId)

  const handleUntagSelf = async () => {
    if (!currentImage || !currentSpeakerId || untagMutation.isPending) return

    setUntagError(null)
    setConfirmingUntag(false)
    try {
      await untagMutation.mutateAsync({ imageId: currentImage._id })
    } catch {
      // Error is already handled by the mutation's onError callback
      // This catch prevents unhandled promise rejection
    }
  }

  return (
    <Transition show={isOpen}>
      <Dialog as="div" className="relative z-50" onClose={onClose}>
        <TransitionChild
          enter="ease-out duration-300"
          enterFrom="opacity-0"
          enterTo="opacity-100"
          leave="ease-in duration-200"
          leaveFrom="opacity-100"
          leaveTo="opacity-0"
        >
          <div className="fixed inset-0 bg-black/95 backdrop-blur-sm" />
        </TransitionChild>

        <div className="fixed inset-0 z-50 overflow-y-auto">
          <div className="flex min-h-full items-center justify-center">
            <TransitionChild
              enter="ease-out duration-300"
              enterFrom="opacity-0 scale-95"
              enterTo="opacity-100 scale-100"
              leave="ease-in duration-200"
              leaveFrom="opacity-100 scale-100"
              leaveTo="opacity-0 scale-95"
            >
              <DialogPanel className="relative h-screen w-screen bg-black">
                <div className="flex h-full flex-col">
                  <div className="flex items-center justify-between border-b border-gray-800 bg-black/50 px-4 py-3 backdrop-blur-sm sm:px-6">
                    <div className="flex items-center space-x-4">
                      <DialogTitle className="font-space-grotesk text-lg font-semibold text-white">
                        <span className="sr-only">Photo gallery, image </span>
                        {currentIndex + 1} of{' '}
                        {Math.max(totalCount ?? 0, localImages.length)}
                      </DialogTitle>
                      {currentImage?.location && (
                        <span className="hidden text-sm text-gray-300/90 sm:block">
                          {currentImage.location}
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-1">
                      {currentImage && downloadHref(currentImage) && (
                        <a
                          href={downloadHref(currentImage)}
                          download
                          aria-label="Download full-size photo"
                          title="Download full-size photo"
                          className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-gray-400 hover:bg-gray-800 hover:text-white focus:ring-2 focus:ring-white focus:outline-none"
                        >
                          <ArrowDownTrayIcon
                            className="h-6 w-6"
                            aria-hidden="true"
                          />
                        </a>
                      )}
                      <button
                        type="button"
                        aria-label="Close photo gallery"
                        className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-gray-400 hover:bg-gray-800 hover:text-white focus:ring-2 focus:ring-white focus:outline-none"
                        onClick={onClose}
                      >
                        <XMarkIcon className="h-6 w-6" aria-hidden="true" />
                      </button>
                    </div>
                  </div>

                  <div className="relative flex-1 overflow-hidden">
                    <div
                      className="flex h-full items-center justify-center"
                      onTouchStart={(e) => handleTouchStart(e.nativeEvent)}
                      onTouchMove={(e) => handleTouchMove(e.nativeEvent)}
                      onTouchEnd={handleTouchEnd}
                    >
                      {currentImage?.image && (
                        <div className="relative h-full w-full">
                          <img
                            src={galleryImageSrc(currentImage, {
                              width: 1920,
                              quality: 90,
                              fit: 'max',
                            })}
                            alt={
                              currentImage.imageAlt ??
                              (currentImage.photographer
                                ? `Photo by ${currentImage.photographer}`
                                : 'Gallery image')
                            }
                            className="h-full w-full object-contain"
                            loading={
                              isOpen && currentIndex === 0 ? 'eager' : 'lazy'
                            }
                          />
                        </div>
                      )}

                      {localImages.length > 1 && (
                        <>
                          <button
                            onClick={goToPrevious}
                            className={cn(
                              'absolute top-1/2 left-4 -translate-y-1/2 rounded-full bg-black/50 p-3',
                              'text-white backdrop-blur-sm transition-all hover:bg-black/70',
                              'focus:ring-2 focus:ring-white focus:ring-offset-2 focus:ring-offset-black focus:outline-none',
                            )}
                            aria-label="Previous image"
                          >
                            <ChevronLeftIcon className="h-6 w-6" />
                          </button>

                          <button
                            onClick={goToNext}
                            className={cn(
                              'absolute top-1/2 right-4 -translate-y-1/2 rounded-full bg-black/50 p-3',
                              'text-white backdrop-blur-sm transition-all hover:bg-black/70',
                              'focus:ring-2 focus:ring-white focus:ring-offset-2 focus:ring-offset-black focus:outline-none',
                            )}
                            aria-label="Next image"
                          >
                            <ChevronRightIcon className="h-6 w-6" />
                          </button>
                        </>
                      )}
                    </div>
                  </div>

                  <div className="border-t border-gray-800 bg-black/50 backdrop-blur-sm">
                    <div className="px-4 py-4 sm:px-6">
                      <div className="mb-4 space-y-2">
                        {currentImage?.location && (
                          <h3 className="font-space-grotesk text-xl font-semibold text-white">
                            {currentImage.location}
                          </h3>
                        )}
                        <div className="flex flex-wrap items-center gap-4 text-sm text-gray-300/90">
                          {currentImage?.photographer && (
                            <span>Photo by {currentImage.photographer}</span>
                          )}
                          {currentImage?.date &&
                            (() => {
                              const date = new Date(currentImage.date)
                              if (!isNaN(date.getTime())) {
                                return (
                                  <span>{formatDate(currentImage.date)}</span>
                                )
                              }
                              return null
                            })()}
                          {currentImage?.location && (
                            <span>{currentImage.location}</span>
                          )}
                        </div>
                        <div className="flex items-center justify-between gap-4 pt-2">
                          {currentImage?.speakers &&
                          currentImage.speakers.length > 0 ? (
                            <div className="flex flex-wrap gap-2">
                              {currentImage.speakers.map((speaker) =>
                                speaker.slug ? (
                                  <Link
                                    key={speaker._id}
                                    href={`/speaker/${speaker.slug}`}
                                    className="rounded-full bg-brand-cloud-blue/20 px-3 py-1 text-xs font-medium text-brand-cloud-blue transition-colors hover:bg-brand-cloud-blue/30"
                                  >
                                    {speaker.name}
                                  </Link>
                                ) : (
                                  <span
                                    key={speaker._id}
                                    className="rounded-full bg-brand-cloud-blue/20 px-3 py-1 text-xs font-medium text-brand-cloud-blue"
                                  >
                                    {speaker.name}
                                  </span>
                                ),
                              )}
                            </div>
                          ) : (
                            <div />
                          )}
                          {isCurrentSpeakerTagged && !confirmingUntag && (
                            <button
                              ref={removeMeRef}
                              type="button"
                              onClick={() => setConfirmingUntag(true)}
                              disabled={untagMutation.isPending}
                              className="flex shrink-0 cursor-pointer items-center gap-2 rounded-md bg-red-600/80 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-red-600 focus-visible:ring-2 focus-visible:ring-white focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50"
                              title="Remove yourself from this photo"
                            >
                              <UserMinusIcon className="h-4 w-4" />
                              {untagMutation.isPending
                                ? 'Removing...'
                                : 'Remove Me'}
                            </button>
                          )}
                        </div>
                        {isCurrentSpeakerTagged && confirmingUntag && (
                          <div
                            role="alertdialog"
                            aria-labelledby="untag-confirm-text"
                            className="flex flex-col gap-3 rounded-md border border-red-500/40 bg-red-950/60 p-3 sm:flex-row sm:items-center sm:justify-between"
                          >
                            <p
                              id="untag-confirm-text"
                              className="text-sm text-white"
                            >
                              {albumVisibility === 'tagged'
                                ? 'Remove yourself from this photo? It disappears from your view and you cannot be re-tagged in it.'
                                : 'Remove yourself from this photo? Your name will no longer be shown on it.'}
                            </p>
                            <div className="flex shrink-0 gap-2">
                              <button
                                type="button"
                                autoFocus
                                onClick={() => {
                                  refocusRemoveMe.current = true
                                  setConfirmingUntag(false)
                                }}
                                className="rounded-md px-3 py-1.5 text-xs font-medium text-gray-200 hover:bg-gray-800 focus-visible:ring-2 focus-visible:ring-white focus-visible:outline-none"
                              >
                                Cancel
                              </button>
                              <button
                                type="button"
                                onClick={handleUntagSelf}
                                disabled={untagMutation.isPending}
                                className="rounded-md bg-red-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-red-500 focus-visible:ring-2 focus-visible:ring-white focus-visible:outline-none disabled:opacity-50"
                              >
                                {untagMutation.isPending
                                  ? 'Removing...'
                                  : 'Yes, remove me'}
                              </button>
                            </div>
                          </div>
                        )}
                        {untagError && (
                          <p className="text-xs text-red-400">{untagError}</p>
                        )}
                        {untagMutation.isSuccess && (
                          <p className="text-xs text-green-400">
                            You&apos;ve been removed from this photo
                          </p>
                        )}
                      </div>

                      <div className="overflow-x-auto">
                        <div className="flex space-x-2 pb-2">
                          {localImages.map((image, index) => (
                            <button
                              key={image._id}
                              type="button"
                              aria-label={`Go to image ${index + 1}`}
                              aria-current={
                                index === currentIndex ? 'true' : undefined
                              }
                              onClick={() => goToIndex(index)}
                              className={cn(
                                'relative h-16 w-24 shrink-0 cursor-pointer overflow-hidden rounded',
                                'transition-all hover:opacity-100',
                                index === currentIndex
                                  ? 'ring-2 ring-white ring-offset-2 ring-offset-black'
                                  : 'opacity-50',
                              )}
                            >
                              {image.image && (
                                <img
                                  src={galleryImageSrc(image, {
                                    width: 192,
                                    height: 128,
                                    quality: 85,
                                    fit: 'crop',
                                  })}
                                  alt={
                                    image.imageAlt ||
                                    (image.photographer
                                      ? `Photo by ${image.photographer}`
                                      : '')
                                  }
                                  className="h-full w-full object-cover"
                                  loading="lazy"
                                />
                              )}
                            </button>
                          ))}
                          {hasMore && onLoadMore && (
                            <button
                              type="button"
                              onClick={onLoadMore}
                              disabled={isLoadingMore}
                              title={
                                loadMoreFailed
                                  ? 'Could not load your photos.'
                                  : undefined
                              }
                              className="flex h-16 w-24 shrink-0 items-center justify-center rounded border border-gray-700 text-xs font-medium text-gray-200 hover:bg-gray-800 focus-visible:ring-2 focus-visible:ring-white focus-visible:outline-none disabled:opacity-50"
                            >
                              {isLoadingMore
                                ? 'Loading…'
                                : loadMoreFailed
                                  ? 'Try again'
                                  : 'Load more'}
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </DialogPanel>
            </TransitionChild>
          </div>
        </div>
      </Dialog>
    </Transition>
  )
}
